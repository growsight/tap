import { describe, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	assertPrefixFreeSites,
	assertSafeLibName,
	basic,
	bearer,
	collectCursorPages,
	composeAdapters,
	composeAuth,
	createAsyncTaskRunner,
	createAuthedFetch,
	createCursorPaginator,
	createOperationExecutor,
	createSiteFetch,
	defineAdapter,
	defineAsyncTask,
	defineAuth,
	defineCursorPagination,
	extraHeaders,
	googleOauth,
	isTapError,
	operationRef,
	type OperationsRegistry,
	PartialFailureError,
	queryKey,
	Redactor,
	runAsyncTask,
	type StandardSchemaV1,
	TAP_ERROR_BRAND,
	TapError,
	type TapFetch,
	TapUpstreamError,
	validateWithStandardSchema,
} from '../src/index.ts'

async function makeEphemeralRsaPem(): Promise<string> {
	const pair = await crypto.subtle.generateKey(
		{
			name: 'RSASSA-PKCS1-v1_5',
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: 'SHA-256',
		},
		true,
		['sign', 'verify'],
	)
	const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey)
	const b64 = Buffer.from(pkcs8).toString('base64')
	const lines = b64.match(/.{1,64}/g)?.join('\n') ?? b64
	return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`
}

describe('sdk-core', () => {
	test('operation paths name one site: site names never prefix one another', () => {
		expect(operationRef('posthog', 'alerts', 'list')).toBe(
			'posthog/alerts/list',
		)
		expect(operationRef('bing', 'bing', 'getUserSites', true)).toBe(
			'bing/getUserSites',
		)
		expect(() =>
			assertPrefixFreeSites([
				'google/ads',
				'google/searchconsole',
				'meta/graph',
			]),
		).not.toThrow()
		expect(() =>
			assertPrefixFreeSites(['google', 'google-ads', 'google/ads']),
		).toThrow('overlaps site "google"')
		expect(() =>
			assertPrefixFreeSites(['meta/graph', 'meta/graph/v2']),
		).toThrow('overlaps site "meta/graph"')
		expect(() => assertPrefixFreeSites(['ahrefs', 'ahrefs'])).toThrow('twice')
		// Context field names are no longer reserved: the REPL has no site tree.
		expect(assertSafeLibName('context')).toBe('context')
	})
	test('isTapError recognizes branded errors across module instances', () => {
		const fakeCrossInstance = Object.assign(new Error('cross-realm boom'), {
			[TAP_ERROR_BRAND]: true as const,
			kind: 'InvalidParams' as const,
			suggestions: [],
			retryable: false,
			data: undefined,
			toRecord: () => ({
				kind: 'InvalidParams' as const,
				message: 'cross-realm boom',
			}),
		})
		expect(isTapError(fakeCrossInstance)).toBe(true)
		expect(
			isTapError(new TapError({ kind: 'InvalidParams', message: 'real' })),
		).toBe(true)
		expect(isTapError(new Error('plain'))).toBe(false)
	})

	test('Redactor masks raw, percent-encoded, form-encoded (+ space) strings and Uint8Array bytes', () => {
		const redactor = new Redactor()
		redactor.add('my secret+key/123')
		const text =
			'raw=my secret+key/123 uri=my%20secret%2Bkey%2F123 form=my+secret%2Bkey%2F123'
		const redacted = redactor.redactString(text)
		expect(redacted).toBe('raw=[secret] uri=[secret] form=[secret]')

		const rawBin = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff])
		expect(redactor.redactBytes(rawBin)).toBe(rawBin)
		const secretBuf = new Uint8Array(
			Buffer.from('hdr:my secret+key/123:end', 'utf8'),
		)
		expect(Buffer.from(redactor.redactBytes(secretBuf)).toString('utf8')).toBe(
			'hdr:[secret]:end',
		)
	})

	test('Redactor keeps every secret however many are registered', () => {
		const redactor = new Redactor()
		for (let i = 0; i < 1000; i++) redactor.add(`rotated-token-${i}-abcdef`)
		expect(redactor.redactString('a rotated-token-999-abcdef b')).toBe(
			'a [secret] b',
		)
		expect(redactor.redactString('rotated-token-0-abcdef')).toBe('[secret]')
	})

	test('Redactor masks a short credential only as a whole value, keeping JSON valid', () => {
		const redactor = new Redactor()
		redactor.add('7319')
		const body =
			'{"key":"7319","rank":7319,"id":"a7319b","url":"/x?k=7319&a=1"}'
		const redacted = redactor.redactString(body)
		expect(JSON.parse(redacted)).toEqual({
			key: '[secret]',
			rank: 7319,
			id: 'a7319b',
			url: '/x?k=[secret]&a=1',
		})
		expect(redactor.redactString('7319')).toBe('[secret]')
		expect(
			redactor.redactValue({ a: '7319', b: ['x', '7319'], n: 7319 }),
		).toEqual({ a: '[secret]', b: ['x', '[secret]'], n: 7319 })
		// Bytes match long secrets only.
		const bytes = new Uint8Array(Buffer.from('7319'))
		expect(redactor.redactBytes(bytes)).toBe(bytes)
	})

	test('TapUpstreamError: a provider code never reads as a 5xx; a write 5xx is never retryable', () => {
		const base = {
			provider: 'p',
			lib: 'p',
			endpoint: 'POST /x',
			message: 'failed',
		}
		const refused = new TapUpstreamError({ ...base, status: 200, code: 40501 })
		expect(refused.retryable).toBe(false)
		expect(refused.data).toMatchObject({ status: 200, code: 40501 })
		const read = new TapUpstreamError({ ...base, status: 503, effect: 'read' })
		expect(read.retryable).toBe(true)
		const write = read.forEffect('write')
		expect(write.retryable).toBe(false)
		expect(write.suggestions.join(' ')).toContain('may have been applied')
		// The provider's own verdict cannot make an unknown write retryable.
		expect(
			new TapUpstreamError({
				...base,
				status: 503,
				retryable: true,
				effect: 'write',
			}).retryable,
		).toBe(false)
		// A 429 refused the write before it ran: safe to resend.
		expect(
			new TapUpstreamError({ ...base, status: 429, effect: 'write' }).retryable,
		).toBe(true)
	})

	test('composable Hono-style auth middlewares (bearer, queryKey, basic, extraHeaders, custom)', async () => {
		const redactor = new Redactor()
		const mw = composeAuth(
			bearer({ credentialKey: 'token' }),
			queryKey({ param: 'k', credentialKey: 'qKey' }),
			extraHeaders({
				'x-dev-token': { credentialKey: 'devTok' },
				'x-customer': { optionKey: 'customerId' },
			}),
			defineAuth({
				name: 'custom-sig',
				requiredCredentials: ['hmacSecret'],
				apply(ctx) {
					ctx.headers.set(
						'x-sig',
						`signed:${ctx.credentials['hmacSecret']?.length}`,
					)
				},
			}),
		)
		expect(mw.requiredCredentials).toEqual([
			'token',
			'qKey',
			'devTok',
			'hmacSecret',
		])

		let seenUrl = ''
		let seenHeaders: Headers | undefined
		const authedFetch = createAuthedFetch({
			auth: mw,
			allowedOrigins: ['https://api.example.com'],
			lib: 'example',
			credentials: {
				token: 'tok-secret-111',
				qKey: 'q-secret-222',
				devTok: 'dev-secret-333',
				hmacSecret: 'hmac-secret-444',
			},
			options: { customerId: '123456' },
			redactor,
			baseFetch: (async (input: string | URL | Request, init?: RequestInit) => {
				seenUrl = String(input)
				seenHeaders = new Headers(init?.headers)
				return new Response('ok', { status: 200 })
			}) as unknown as typeof fetch,
		})

		await authedFetch('https://api.example.com/v1/items', { method: 'GET' })
		expect(seenUrl).toBe('https://api.example.com/v1/items?k=q-secret-222')
		expect(seenHeaders?.get('authorization')).toBe('Bearer tok-secret-111')
		expect(seenHeaders?.get('x-dev-token')).toBe('dev-secret-333')
		expect(seenHeaders?.get('x-customer')).toBe('123456')
		expect(seenHeaders?.get('x-sig')).toBe('signed:15')

		// Origin check refuses disallowed host
		await expect(
			authedFetch('https://evil.example.net/steal', { method: 'GET' }),
		).rejects.toThrow(/disallowed origin/)

		// Basic auth registers base64 pair in redactor
		const basicMw = basic()
		const url = new URL('https://api.example.com')
		const hdrs = new Headers()
		await basicMw.apply({
			url,
			headers: hdrs,
			credentials: { login: 'alice', password: 'super-password-99' },
			options: {},
			redactor,
			signal: new AbortController().signal,
			cache: new Map(),
			fetch,
		})
		expect(hdrs.get('authorization')).toStartWith('Basic ')
		expect(redactor.redactString(hdrs.get('authorization') ?? '')).toBe(
			'Basic [secret]',
		)
	})

	test('googleOauth exchanges service_account JWT, refreshes authorized_user, and rejects bad token_uri', async () => {
		const pem = await makeEphemeralRsaPem()
		const saJson = JSON.stringify({
			type: 'service_account',
			client_email: 'bot@example.iam.gserviceaccount.com',
			private_key: pem,
			token_uri: 'https://oauth2.googleapis.com/token',
		})

		let tokenCalls = 0
		const mockFetch = (async (
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			tokenCalls++
			expect(String(input)).toBe('https://oauth2.googleapis.com/token')
			const body = String(init?.body ?? '')
			expect(body).toContain('grant_type=')
			return new Response(
				JSON.stringify({ access_token: 'ya29.mock-access-token-xyz' }),
				{
					status: 200,
					headers: { 'content-type': 'application/json' },
				},
			)
		}) as unknown as typeof fetch

		const mw = googleOauth({
			scopes: ['https://www.googleapis.com/auth/webmasters'],
		})
		const redactor = new Redactor()
		const cache = new Map<string, string>()
		const headers = new Headers()
		await mw.apply({
			url: new URL('https://searchconsole.googleapis.com/webmasters/v3/sites'),
			headers,
			credentials: { serviceAccount: saJson },
			options: {},
			redactor,
			signal: new AbortController().signal,
			cache,
			fetch: mockFetch,
		})
		expect(headers.get('authorization')).toBe(
			'Bearer ya29.mock-access-token-xyz',
		)
		expect(tokenCalls).toBe(1)
		expect(redactor.redactString('ya29.mock-access-token-xyz')).toBe('[secret]')

		// Disallowed token_uri origin is rejected before signing/sending
		const evilSa = JSON.stringify({
			type: 'service_account',
			client_email: 'bot@example.iam.gserviceaccount.com',
			private_key: pem,
			token_uri: 'https://attacker.invalid/token',
		})
		await expect(
			mw.apply({
				url: new URL(
					'https://searchconsole.googleapis.com/webmasters/v3/sites',
				),
				headers: new Headers(),
				credentials: { serviceAccount: evilSa },
				options: {},
				redactor: new Redactor(),
				signal: new AbortController().signal,
				cache: new Map(),
				fetch: mockFetch,
			}),
		).rejects.toThrow(/disallowed token_uri origin/)
	})

	test('TapError, TapUpstreamError, and PartialFailureError support instanceof across independent module copies', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'tap-core-dual-'))
		try {
			const src = new URL('../src/errors.ts', import.meta.url).pathname
			const fileA = join(dir, 'errors-a.ts')
			const fileB = join(dir, 'errors-b.ts')
			cpSync(src, fileA)
			cpSync(src, fileB)
			const copyA = (await import(fileA)) as typeof import('../src/errors.ts')
			const copyB = (await import(fileB)) as typeof import('../src/errors.ts')

			// Confirm two distinct class instances were loaded independently.
			expect(copyA.TapError).not.toBe(copyB.TapError)
			expect(copyA.TapUpstreamError).not.toBe(copyB.TapUpstreamError)
			expect(copyA.PartialFailureError).not.toBe(copyB.PartialFailureError)

			const errA = new copyA.TapError({
				kind: 'InvalidParams',
				message: 'bad',
			})
			const upstreamA = new copyA.TapUpstreamError({
				provider: 'dataforseo',
				lib: 'dataforseo',
				status: 200,
				code: 40602,
				endpoint: 'POST /serp',
				message: 'Task In Queue',
			})
			const partialA = new copyA.PartialFailureError({
				message: 'partial',
				results: [1],
				failures: [{ index: 1, code: 40501, message: 'bad' }],
			})

			// Cross-copy instanceof matches exact class and base TapError, never siblings.
			expect(errA instanceof copyB.TapError).toBe(true)
			expect(errA instanceof copyB.TapUpstreamError).toBe(false)
			expect(errA instanceof copyB.PartialFailureError).toBe(false)

			expect(upstreamA instanceof copyB.TapUpstreamError).toBe(true)
			expect(upstreamA instanceof copyB.TapError).toBe(true)
			expect(upstreamA instanceof copyB.PartialFailureError).toBe(false)

			expect(partialA instanceof copyB.PartialFailureError).toBe(true)
			expect(partialA instanceof copyB.TapError).toBe(true)
			expect(partialA instanceof copyB.TapUpstreamError).toBe(false)

			// Also matches static imports in this module.
			expect(upstreamA instanceof TapUpstreamError).toBe(true)
			expect(partialA instanceof PartialFailureError).toBe(true)
			expect(new Error('plain') instanceof TapError).toBe(false)
			expect(new Error('plain') instanceof TapUpstreamError).toBe(false)
			expect(new Error('plain') instanceof PartialFailureError).toBe(false)

			// Spread / shallow-copied plain objects must NEVER pass instanceof or isTapError (P2-9).
			for (const instance of [errA, upstreamA, partialA]) {
				// oxlint-disable-next-line typescript/no-misused-spread -- intentional P2-9 regression test verifying spread plain objects never spoof instanceof
				const spread = { ...instance }
				const assigned = Object.assign({}, instance)
				for (const clone of [spread, assigned]) {
					expect(clone instanceof copyB.TapError).toBe(false)
					expect(clone instanceof copyB.TapUpstreamError).toBe(false)
					expect(clone instanceof copyB.PartialFailureError).toBe(false)
					expect(clone instanceof TapError).toBe(false)
					expect(clone instanceof TapUpstreamError).toBe(false)
					expect(clone instanceof PartialFailureError).toBe(false)
					expect(isTapError(clone)).toBe(false)
				}
			}
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})

	test('validateWithStandardSchema catches strictObject typos with did-you-mean suggestions', () => {
		const schema: StandardSchemaV1 = {
			'~standard': {
				version: 1,
				vendor: 'test',
				validate(value) {
					const obj = value as Record<string, unknown>
					if ('protocl' in obj) {
						return {
							issues: [
								{
									type: 'strict_object',
									received: '"protocl"',
									expected: 'never',
									input: 'protocl',
									path: [{ key: 'protocl' }],
									message: 'Invalid key: Expected never but received "protocl"',
								},
							],
						}
					}
					return { value: obj }
				},
			},
		}
		const op = {
			id: 'ahrefs/siteExplorer/domainRating',
			domain: 'siteExplorer',
			fn: 'domainRating',
			method: 'GET' as const,
			path: '/site-explorer/domain-rating',
			effect: 'read' as const,
			billable: true,
			params: [
				{ name: 'target', in: 'query' as const, required: true },
				{ name: 'protocol', in: 'query' as const, required: false },
			],
		}
		try {
			validateWithStandardSchema(op, schema, {
				target: 'example.com',
				protocl: 'both',
			})
			expect.unreachable('should have rejected typo')
		} catch (err) {
			expect(isTapError(err)).toBe(true)
			if (isTapError(err)) {
				expect(err.kind).toBe('InvalidParams')
				expect(
					err.suggestions.some((s) => s.includes('Did you mean "protocol"')),
				).toBe(true)
			}
		}
	})

	test('createOperationExecutor supports {+name}, reject path traversal, enforce locations, and compose adapters', async () => {
		const registry: OperationsRegistry = {
			lib: 'google/ads',
			version: '0.1.0',
			baseUrl: 'https://googleads.googleapis.com',
			operations: [
				{
					id: 'customers.get',
					domain: 'customers',
					fn: 'get',
					method: 'GET',
					path: '/v25/{+resourceName}',
					effect: 'read',
					billable: false,
					params: [
						{ name: 'resourceName', in: 'path', required: true },
						{ name: 'fields', in: 'query', required: false },
					],
				},
			],
		}

		let seenUrl = ''
		const baseAdapter = defineAdapter({
			response: {
				'customers.get': (p) => ({
					...(p as Record<string, unknown>),
					fromBase: true,
				}),
			},
		})
		const userAdapter = defineAdapter({
			response: {
				'customers.get': (p) => ({
					...(p as Record<string, unknown>),
					fromUser: true,
				}),
			},
		})
		const exec = createOperationExecutor(registry, {
			adapter: composeAdapters(baseAdapter, userAdapter),
			fetch: async (input) => {
				seenUrl = input
				return new Response(JSON.stringify({ id: '1' }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				})
			},
		})

		const res = await exec(registry.operations[0]!, {
			resourceName: 'customers/12345',
		})
		expect(seenUrl).toBe('https://googleads.googleapis.com/v25/customers/12345')
		expect(res).toEqual({ id: '1', fromBase: true, fromUser: true })

		// Path traversal rejected
		await expect(
			exec(registry.operations[0]!, { resourceName: '../admin/secret' }),
		).rejects.toThrow(/path traversal/)
		// Empty and "." values collapse the URL past the named resource
		for (const resourceName of ['', '.'])
			await expect(
				exec(registry.operations[0]!, { resourceName }),
			).rejects.toMatchObject({ kind: 'InvalidParams' })
	})

	test('declarative cursor pagination handles Meta hasMorePath, HubSpot paging.next.after, maxItems, and cycle guards', async () => {
		const metaPaging = defineCursorPagination({
			itemsPath: 'data',
			cursorPath: 'paging.cursors.after',
			hasMorePath: 'paging.next',
			cursorParam: 'after',
		})

		const seenCursors: Array<string | undefined> = []
		const metaPages: Record<string, unknown> = {
			__first__: {
				data: [{ id: '1' }, { id: '2' }],
				paging: {
					cursors: { after: 'cur_2' },
					next: 'https://graph.facebook.com/v26.0/act_1/campaigns?after=cur_2',
				},
			},
			// Last page still includes cursors.after, but omits paging.next -> must stop!
			cur_2: {
				data: [{ id: '3' }],
				paging: { cursors: { after: 'cur_3_unused' } },
			},
		}

		const metaResult = await collectCursorPages(
			async (params: { after?: string }) => {
				seenCursors.push(params.after)
				return metaPages[params.after ?? '__first__']
			},
			{},
			metaPaging,
		)
		expect(seenCursors).toEqual([undefined, 'cur_2'])
		expect(metaResult).toEqual({
			items: [{ id: '1' }, { id: '2' }, { id: '3' }],
			pages: 2,
			truncated: false,
		})

		// HubSpot style: paging.next.after + maxItems truncation
		const hubspotPaging = defineCursorPagination({
			itemsPath: 'results',
			cursorPath: 'paging.next.after',
			cursorParam: 'after',
		})
		const hsResult = await collectCursorPages(
			async (params: { after?: string }) => {
				if (!params.after) {
					return {
						results: [{ id: 'c1' }, { id: 'c2' }],
						paging: { next: { after: 'hs_2' } },
					}
				}
				return {
					results: [{ id: 'c3' }, { id: 'c4' }],
					paging: { next: { after: 'hs_3' } },
				}
			},
			{},
			hubspotPaging,
			{ maxItems: 3 },
		)
		// Whole pages are kept so resuming from nextCursor never skips items.
		expect(hsResult).toEqual({
			items: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }],
			pages: 2,
			nextCursor: 'hs_3',
			truncated: true,
		})

		// createCursorPaginator rejects unknown operations
		const emptyRegistry: OperationsRegistry = {
			lib: 'meta/graph',
			version: '0.1.0',
			baseUrl: 'https://graph.facebook.com/v26.0',
			operations: [],
		}
		const paginator = createCursorPaginator(
			emptyRegistry,
			async () => ({}),
			metaPaging,
		)
		expect(() => paginator('missing.op')).toThrow(/Unknown operation/)
	})

	test('generic async-task strategy supports submit -> poll -> fetchResult, failure classification, and timeout', async () => {
		let pollCount = 0
		const progressEvents: number[] = []
		const strategy = defineAsyncTask<
			{ accountId: string },
			{ report_run_id: string },
			{ async_status: string; async_percent_completion: number },
			{ rows: string[] }
		>({
			name: 'insightsReport',
			submit: async () => ({ report_run_id: 'run_42' }),
			extractTaskId: (r) => r.report_run_id,
			poll: async () => {
				pollCount++
				return pollCount < 3
					? {
							async_status: 'Job Running',
							async_percent_completion: pollCount * 40,
						}
					: { async_status: 'Job Completed', async_percent_completion: 100 }
			},
			classifyStatus: (p) => {
				if (p.async_status === 'Job Completed') {
					return { status: 'completed', progress: p.async_percent_completion }
				}
				if (p.async_status === 'Job Failed') {
					return { status: 'failed', errorMessage: 'job failed' }
				}
				return { status: 'pending', progress: p.async_percent_completion }
			},
			fetchResult: async (id) => ({ rows: [`row-for-${id}`] }),
		})

		const res = await runAsyncTask(
			strategy,
			{ accountId: 'act_1' },
			{
				pollIntervalMs: 1,
				sleep: async () => {},
				onProgress: (ev) => {
					if (ev.progress !== undefined) progressEvents.push(ev.progress)
				},
			},
		)
		expect(res.taskId).toBe('run_42')
		expect(res.attempts).toBe(3)
		expect(res.result).toEqual({ rows: ['row-for-run_42'] })
		expect(progressEvents).toEqual([40, 80, 100])

		// Declarative async task runner with paginated result fetch
		const registry: OperationsRegistry = {
			lib: 'meta/graph',
			version: '0.1.0',
			baseUrl: 'https://graph.facebook.com/v26.0',
			operations: [
				{
					id: 'adAccount.createInsights',
					domain: 'adAccount',
					fn: 'createInsights',
					method: 'POST',
					path: '/{id}/insights',
					effect: 'write',
					billable: false,
					params: [{ name: 'id', in: 'path', required: true }],
				},
				{
					id: 'adReportRun.get',
					domain: 'adReportRun',
					fn: 'get',
					method: 'GET',
					path: '/{id}',
					effect: 'read',
					billable: false,
					params: [{ name: 'id', in: 'path', required: true }],
				},
				{
					id: 'adReportRun.getInsights',
					domain: 'adReportRun',
					fn: 'getInsights',
					method: 'GET',
					path: '/{id}/insights',
					effect: 'read',
					billable: false,
					params: [
						{ name: 'id', in: 'path', required: true },
						{ name: 'after', in: 'query', required: false },
					],
				},
			],
		}

		let runnerPolls = 0
		const runner = createAsyncTaskRunner(
			registry,
			async (op, rawParams) => {
				const params = (rawParams ?? {}) as Record<string, unknown>
				if (op.id === 'adAccount.createInsights') {
					return { report_run_id: 'rr_99' }
				}
				if (op.id === 'adReportRun.get') {
					runnerPolls++
					return runnerPolls === 1
						? {
								id: 'rr_99',
								async_status: 'Job Running',
								async_percent_completion: 50,
							}
						: {
								id: 'rr_99',
								async_status: 'Job Completed',
								async_percent_completion: 100,
							}
				}
				if (op.id === 'adReportRun.getInsights') {
					return params['after'] === 'p2'
						? { data: [{ spend: '20' }] }
						: {
								data: [{ spend: '10' }],
								paging: {
									cursors: { after: 'p2' },
									next: 'https://graph.facebook.com/v26.0/rr_99/insights?after=p2',
								},
							}
				}
				throw new Error(`unexpected op ${op.id}`)
			},
			{
				name: 'insightsReport',
				submitOp: 'adAccount.createInsights',
				pollOp: 'adReportRun.get',
				resultOp: 'adReportRun.getInsights',
				taskIdPaths: ['report_run_id', 'id'],
				statusPath: 'async_status',
				completedValues: ['Job Completed'],
				failedValues: ['Job Failed', 'Job Skipped'],
				progressPath: 'async_percent_completion',
				resultPagination: {
					itemsPath: 'data',
					cursorPath: 'paging.cursors.after',
					hasMorePath: 'paging.next',
					cursorParam: 'after',
				},
			},
		)

		const runOut = await runner(
			{ id: 'act_1' },
			{ pollIntervalMs: 1, sleep: async () => {} },
		)
		expect(runOut.taskId).toBe('rr_99')
		expect(runOut.attempts).toBe(2)
		expect(runOut.result).toEqual({
			items: [{ spend: '10' }, { spend: '20' }],
			pages: 2,
			truncated: false,
		})

		// Terminal failure propagates as UpstreamApiError
		const failStrategy = defineAsyncTask({
			name: 'failJob',
			submit: async () => ({ id: 'bad_1' }),
			extractTaskId: (r) => r.id,
			poll: async () => ({ status: 'FAILED' }),
			classifyStatus: () => ({
				status: 'failed',
				errorMessage: 'upstream failed',
			}),
		})
		await expect(
			runAsyncTask(
				failStrategy,
				{},
				{ pollIntervalMs: 1, sleep: async () => {} },
			),
		).rejects.toThrow(/upstream failed/)

		// Deadline bounds an in-flight poll and the error keeps taskId for resuming.
		const slowStrategy = defineAsyncTask({
			name: 'slowJob',
			submit: async () => ({ id: 'slow_1' }),
			extractTaskId: (r) => r.id,
			poll: () =>
				new Promise<{ status: string }>((r) =>
					setTimeout(() => r({ status: 'DONE' }), 80),
				),
			classifyStatus: () => ({ status: 'completed' }),
		})
		const slowErr = await runAsyncTask(
			slowStrategy,
			{},
			{ timeoutMs: 10 },
		).catch((e: unknown) => e)
		expect(isTapError(slowErr) && slowErr.kind).toBe('ExecutionTimeout')
		expect(isTapError(slowErr) && slowErr.data?.['taskId']).toBe('slow_1')

		// Non-timeout failures after submission are re-wrapped with taskId.
		const brokenStrategy = defineAsyncTask({
			name: 'brokenJob',
			submit: async () => ({ id: 'broken_1' }),
			extractTaskId: (r) => r.id,
			poll: async (): Promise<{ status: string }> => {
				throw new Error('network down')
			},
			classifyStatus: () => ({ status: 'completed' }),
		})
		const brokenErr = await runAsyncTask(brokenStrategy, {}).catch(
			(e: unknown) => e,
		)
		expect(isTapError(brokenErr) && brokenErr.data?.['taskId']).toBe('broken_1')
	})

	test('$fetch sends a request no operation covers through the executor', async () => {
		const registry: OperationsRegistry = {
			lib: 'example/api',
			version: '0.1.0',
			baseUrl: 'https://api.example.com/v2',
			operations: [
				{
					id: 'reports.run',
					domain: 'reports',
					fn: 'run',
					method: 'POST',
					path: '/reports',
					effect: 'read',
					billable: true,
					params: [],
				},
				{
					id: 'oauth.authorize',
					domain: 'oauth',
					fn: 'authorize',
					method: 'GET',
					path: '/oauth/{client}/authorize/',
					effect: 'write',
					billable: false,
					params: [{ name: 'client', in: 'path', required: true }],
				},
			],
		}
		const sent: Array<{
			url: string
			init: Parameters<TapFetch>[1]
		}> = []
		const exec = createOperationExecutor(registry, {
			fetch: async (url, init) => {
				sent.push({ url, init })
				return url.includes('/missing')
					? new Response('{"error":"no"}', { status: 404 })
					: new Response('{"ok":true}', {
							headers: { 'content-type': 'application/json' },
						})
			},
		})
		const $fetch = createSiteFetch(registry, exec)

		expect(
			await $fetch('/items?kind=a', {
				query: { id: ['1', '2'], filter: { x: 1 }, skip: undefined },
				headers: { 'x-trace': 't' },
			}),
		).toEqual({ ok: true })
		expect(sent[0]!.url).toBe(
			'https://api.example.com/v2/items?kind=a&id=1&id=2&filter=%7B%22x%22%3A1%7D',
		)
		expect(new Headers(sent[0]!.init.headers).get('x-trace')).toBe('t')
		expect(sent[0]!.init.tapOperation).toMatchObject({
			id: 'example/api/$raw',
			method: 'GET',
			effect: 'read',
			// The site bills an operation, so an unlisted route may be billed too.
			billable: true,
		})

		await $fetch('https://upload.example.com/files', {
			method: 'POST',
			body: [{ name: 'a' }],
		})
		expect(sent[1]!.url).toBe('https://upload.example.com/files')
		expect(sent[1]!.init.body).toBe('[{"name":"a"}]')
		expect(sent[1]!.init.tapOperation).toMatchObject({ effect: 'write' })

		// A GET the registry declares a write stays a write, as sent or encoded.
		for (const path of [
			'/oauth/c1/authorize',
			'/oauth/c1/authorize/?x=1',
			'/oauth/c1/%61uthorize/',
		]) {
			await $fetch(path)
			expect(sent.at(-1)!.init.tapOperation).toMatchObject({ effect: 'write' })
		}
		await $fetch('/oauth/c1/token/')
		expect(sent.at(-1)!.init.tapOperation).toMatchObject({ effect: 'read' })
		// A fragment is not sent, and does not swallow `query`.
		await $fetch('/items#top', { query: { a: '1' } })
		expect(sent.at(-1)!.url).toBe('https://api.example.com/v2/items?a=1')
		// A base URL override does not redirect an absolute URL.
		const overridden = createSiteFetch(
			registry,
			createOperationExecutor(registry, {
				baseUrl: 'https://gateway.example.com/prefix',
				fetch: async (url, init) => {
					sent.push({ url, init })
					return Response.json({})
				},
			}),
		)
		await overridden('https://upload.example.com/files')
		expect(sent.at(-1)!.url).toBe('https://upload.example.com/files')
		const before = sent.length

		// A failure is the unified upstream error.
		await expect($fetch('/missing')).rejects.toMatchObject({
			status: 404,
			endpoint: 'GET /missing',
		})

		for (const [path, method] of [
			['items', 'GET'],
			['/items', 'TRACE'],
		] as const)
			expect(
				await $fetch(path, { method: method as 'GET' }).catch(
					(e: unknown) => isTapError(e) && e.kind,
				),
			).toBe('InvalidParams')
		expect(sent).toHaveLength(before + 1)
	})

	test('basic auth encodes UTF-8 credentials as standard base64', async () => {
		const headers = new Headers()
		await basic().apply({
			url: new URL('https://api.example.com'),
			headers,
			credentials: { login: 'ålice', password: 'pässwörd-99' },
			options: {},
			redactor: new Redactor(),
			signal: new AbortController().signal,
			cache: new Map(),
			fetch,
		})
		expect(headers.get('authorization')).toBe(
			`Basic ${Buffer.from('ålice:pässwörd-99', 'utf8').toString('base64')}`,
		)
	})

	test('createAuthedFetch refuses redirects instead of re-sending credentials', async () => {
		let seenRedirect: RequestInit['redirect']
		const authedFetch = createAuthedFetch({
			auth: bearer(),
			allowedOrigins: ['https://api.example.com'],
			lib: 'example',
			credentials: { apiKey: 'redirect-secret-1' },
			baseFetch: (async (
				_input: string | URL | Request,
				init?: RequestInit,
			) => {
				seenRedirect = init?.redirect
				return new Response(null, {
					status: 302,
					headers: { location: 'https://evil.example.net/' },
				})
			}) as unknown as typeof fetch,
		})
		const err = await authedFetch('https://api.example.com/v1', {
			method: 'GET',
		}).catch((e: unknown) => e)
		// Workers implement only 'follow' and 'manual'.
		expect(seenRedirect).toBe('manual')
		expect(isTapError(err) && err.kind).toBe('OriginDenied')
	})

	test('createAuthedFetch calls the global fetch unbound', async () => {
		const original = globalThis.fetch
		let receiver: unknown = 'unset'
		globalThis.fetch = function (this: unknown) {
			receiver = this
			return Promise.resolve(new Response('{}', { status: 200 }))
		} as unknown as typeof fetch
		try {
			const authedFetch = createAuthedFetch({
				auth: bearer(),
				allowedOrigins: ['https://api.example.com'],
				lib: 'example',
				credentials: { apiKey: 'unbound-secret-1' },
			})
			await authedFetch('https://api.example.com/v1', { method: 'GET' })
		} finally {
			globalThis.fetch = original
		}
		// Workers throw "Illegal invocation" when fetch runs as another object's method.
		expect(receiver).toBeUndefined()
	})

	test('normalize: false skips normalizeResponse but keeps transformResponse', async () => {
		const registry: OperationsRegistry = {
			lib: 'wcf',
			version: '0.1.0',
			baseUrl: 'https://api.example.com',
			operations: [
				{
					id: 'stats.get',
					domain: 'stats',
					fn: 'get',
					method: 'GET',
					path: '/stats',
					effect: 'read',
					billable: false,
					params: [],
				},
			],
		}
		const adapter = defineAdapter({
			fallback: {
				transformResponse: (_op, payload) => (payload as { d: unknown }).d,
				normalizeResponse: (_op, payload) => ({
					...(payload as Record<string, unknown>),
					Date: '2024-12-01T00:00:00.000Z',
				}),
			},
		})
		const fetchStats: TapFetch = async () =>
			new Response(JSON.stringify({ d: { Date: '/Date(1733011200000)/' } }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			})
		const op = registry.operations[0]!
		const read = createOperationExecutor(registry, {
			fetch: fetchStats,
			adapter,
		})
		const raw = createOperationExecutor(registry, {
			fetch: fetchStats,
			adapter,
			normalize: false,
		})
		expect(await read(op)).toEqual({ Date: '2024-12-01T00:00:00.000Z' })
		expect(await raw(op)).toEqual({ Date: '/Date(1733011200000)/' })
	})
})
