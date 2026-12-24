// Permanent Oracle 2 (P-0007 §6.1): End-to-End Request Contract.
// Standalone — depends ONLY on @celados/tap-core (zero valibot, zero legacy
// generated site code). Permanently verifies input -> HTTP method, URL,
// headers, body, effect, billable, responseList, binary download, multipart
// upload, cursor pagination, composite async task closure, and resolveRaw
// across regional origins.
import { describe, expect, test } from 'bun:test'

import {
	bearer,
	compileExecutionPlan,
	createSiteClient,
	createSiteExecute,
	decodeDiscoveryCatalog,
	decodeExecuteCatalog,
	defineAdapter,
	defineCursorPagination,
	defineRuntime,
	DISCOVERY_ABI_VERSION,
	encodeDiscoveryCatalog,
	encodeExecuteCatalog,
	EXECUTE_ABI_VERSION,
	isTapError,
	type OperationLens,
	type SiteContractIR,
	type TapFetch,
	type TapManifest,
	unwrapEnvelope,
} from '../src/index.ts'

type RecordedRequest = {
	url: string
	method: string
	headers: Record<string, string>
	body: unknown
	opId?: string
	effect?: string
	billable?: boolean
}

function makeFixtureSite() {
	const contract: SiteContractIR = {
		lib: 'acme/api',
		version: '1.0.0',
		baseUrl: 'https://us.acme.test/v1',
		operations: [
			{
				id: 'acme/api/items/list',
				domain: 'items',
				fn: 'list',
				method: 'GET',
				path: '/projects/{projectId}/items',
				effect: 'read',
				billable: false,
				params: [
					{
						name: 'projectId',
						in: 'path',
						required: true,
						schema: { kind: 'string' },
					},
					{
						name: 'tags',
						in: 'query',
						required: false,
						serializeArray: 'repeat',
						schema: { kind: 'array', items: { kind: 'string' } },
					},
					{
						name: 'after',
						in: 'query',
						required: false,
						schema: { kind: 'string' },
					},
					{
						name: 'x-trace',
						in: 'header',
						required: false,
						schema: { kind: 'string' },
					},
				],
				response: { kind: 'array', items: { kind: 'unknown' } },
				source: 'GET /projects/{projectId}/items',
			},
			{
				id: 'acme/api/oauth/authorize',
				domain: 'oauth',
				fn: 'authorize',
				method: 'GET',
				path: '/projects/{projectId}/oauth/authorize/',
				effect: 'write',
				billable: false,
				params: [
					{
						name: 'projectId',
						in: 'path',
						required: true,
						schema: { kind: 'string' },
					},
				],
				response: { kind: 'unknown' },
				source: 'GET /projects/{projectId}/oauth/authorize/',
			},
			{
				id: 'acme/api/media/upload',
				domain: 'media',
				fn: 'upload',
				method: 'POST',
				path: '/media/upload',
				effect: 'write',
				billable: true,
				params: [
					{
						name: 'title',
						in: 'body',
						required: true,
						schema: { kind: 'string' },
					},
					{
						name: 'file',
						in: 'body',
						required: true,
						schema: { kind: 'file' },
					},
				],
				body: { kind: 'multipart', files: ['file'] },
				response: { kind: 'unknown' },
				source: 'POST /media/upload',
			},
			{
				id: 'acme/api/exports/download',
				domain: 'exports',
				fn: 'download',
				method: 'GET',
				path: '/exports/{id}',
				effect: 'read',
				billable: false,
				params: [
					{
						name: 'id',
						in: 'path',
						required: true,
						schema: { kind: 'string' },
					},
				],
				responseKind: 'binary',
				response: { kind: 'unknown' },
				source: 'GET /exports/{id}',
			},
			{
				id: 'acme/api/reports/submit',
				domain: 'reports',
				fn: 'submit',
				method: 'POST',
				path: '/reports',
				effect: 'read',
				billable: false,
				params: [
					{
						name: 'metric',
						in: 'body',
						required: true,
						schema: { kind: 'string' },
					},
				],
				response: { kind: 'unknown' },
				source: 'POST /reports',
			},
			{
				id: 'acme/api/reports/status',
				domain: 'reports',
				fn: 'status',
				method: 'GET',
				path: '/reports/{id}',
				effect: 'read',
				billable: false,
				params: [
					{
						name: 'id',
						in: 'path',
						required: true,
						schema: { kind: 'string' },
					},
				],
				response: { kind: 'unknown' },
				source: 'GET /reports/{id}',
			},
			{
				id: 'acme/api/reports/result',
				domain: 'reports',
				fn: 'result',
				method: 'GET',
				path: '/reports/{id}/rows',
				effect: 'read',
				billable: false,
				params: [
					{
						name: 'id',
						in: 'path',
						required: true,
						schema: { kind: 'string' },
					},
					{
						name: 'after',
						in: 'query',
						required: false,
						schema: { kind: 'string' },
					},
				],
				response: { kind: 'unknown' },
				source: 'GET /reports/{id}/rows',
			},
		],
		tasks: [
			{
				id: 'acme/api/tasks/fullReport',
				domain: 'tasks',
				fn: 'fullReport',
				effect: 'read',
				billable: false,
				task: 'fullReport',
				submitOp: 'acme/api/reports/submit',
				pollOp: 'acme/api/reports/status',
				resultOp: 'acme/api/reports/result',
			},
		],
		namedSchemas: {},
	}

	const pagination = defineCursorPagination({
		itemsPath: 'data',
		cursorPath: 'paging.after',
		cursorParam: 'after',
	})

	const runtime = defineRuntime({
		auth: bearer(),
		pagination,
		asyncTasks: {
			fullReport: {
				name: 'acme/api/tasks/fullReport',
				submitOp: 'acme/api/reports/submit',
				pollOp: 'acme/api/reports/status',
				resultOp: 'acme/api/reports/result',
				taskIdPaths: ['job_id'],
				statusPath: 'state',
				completedValues: ['DONE'],
				failedValues: ['FAILED'],
				resultPagination: pagination,
			},
		},
		adapter: defineAdapter({
			response: {
				'acme/api/items/list': (payload, response, op) =>
					unwrapEnvelope('acme/api', op, payload, 'd', response.status),
			},
		}),
	})

	const manifest: TapManifest = {
		schemaVersion: 1,
		discoveryAbiVersion: DISCOVERY_ABI_VERSION,
		executeAbiVersion: EXECUTE_ABI_VERSION,
		lib: 'acme/api',
		provider: 'acme',
		version: '1.0.0',
		baseUrl: 'https://us.acme.test/v1',
		allowedOrigins: ['https://us.acme.test', 'https://eu.acme.test'],
		authName: 'bearer',
		requiredCredentials: ['apiKey'],
		domains: ['exports', 'items', 'media', 'oauth', 'reports'],
		hasPagination: true,
		readme: 'README.md',
	}

	const compact = encodeExecuteCatalog(compileExecutionPlan(contract))
	const exec = createSiteExecute(
		JSON.parse(JSON.stringify(compact)),
		manifest,
		runtime,
	)
	return exec
}

function makeRecorder(handler: (req: RecordedRequest) => Response) {
	const sent: RecordedRequest[] = []
	const fetch: TapFetch = async (input, init) => {
		const rec: RecordedRequest = {
			url: input,
			method: String(init.method),
			headers: { ...(init.headers as Record<string, string>) },
			body: init.body,
			opId: init.tapOperation?.id,
			effect: init.tapOperation?.effect,
			billable: init.tapOperation?.billable,
		}
		sent.push(rec)
		return handler(rec)
	}
	return { sent, fetch }
}

describe('Permanent Oracle 2: end-to-end request contract via ./execute ABI', () => {
	test('maps path, repeated query, header, responseList envelope and rejects malformed list', async () => {
		const exec = makeFixtureSite()
		const resolved = exec.resolve('acme/api/items/list')!
		expect(resolved.opMeta).toMatchObject({
			kind: 'operation',
			effect: 'read',
			billable: false,
		})

		const { sent, fetch } = makeRecorder(() =>
			Response.json({ d: [{ id: 1 }, { id: 2 }] }),
		)
		const rows = await resolved.execute(
			{ projectId: 'p1', tags: ['a', 'b'], 'x-trace': 'tr-9' },
			{ fetch },
		)
		expect(rows).toEqual([{ id: 1 }, { id: 2 }])
		expect(sent[0]!.url).toBe(
			'https://us.acme.test/v1/projects/p1/items?tags=a&tags=b',
		)
		expect(sent[0]!.headers['x-trace']).toBe('tr-9')
		expect(sent[0]!.opId).toBe('acme/api/items/list')

		// responseList: non-array inside { d } is MalformedResponse, never data.
		const bad = makeRecorder(() => Response.json({ d: { notAList: true } }))
		const err = await resolved
			.execute({ projectId: 'p1' }, { fetch: bad.fetch })
			.catch((e: unknown) => e)
		expect(isTapError(err) && err.kind).toBe('MalformedResponse')
	})

	test('multipart upload sends BinaryInput and marks effect/billable; binary download returns Blob', async () => {
		const exec = makeFixtureSite()
		const upload = exec.resolve('acme/api/media/upload')!
		expect(upload.opMeta).toMatchObject({ effect: 'write', billable: true })

		const upRec = makeRecorder(() => Response.json({ ok: true }))
		const file = new File([new Uint8Array([9, 8, 7])], 'clip.bin', {
			type: 'application/octet-stream',
		})
		await upload.execute({ title: 'Demo', file }, { fetch: upRec.fetch })
		expect(upRec.sent[0]!.method).toBe('POST')
		expect(upRec.sent[0]!.effect).toBe('write')
		expect(upRec.sent[0]!.billable).toBe(true)
		expect(upRec.sent[0]!.body).toBeInstanceOf(FormData)
		const uploadedFile = (upRec.sent[0]!.body as FormData).get('file') as File
		expect(uploadedFile.name).toBe('clip.bin')

		const dl = exec.resolve('acme/api/exports/download')!
		expect(dl.opMeta.response).toBe('binary')
		const dlRec = makeRecorder(
			() =>
				new Response(new Uint8Array([1, 2, 3, 4]), {
					headers: { 'content-type': 'application/pdf' },
				}),
		)
		const blob = (await dl.execute(
			{ id: 'exp-1' },
			{ fetch: dlRec.fetch },
		)) as Blob
		expect(blob).toBeInstanceOf(Blob)
		expect(blob.type).toBe('application/pdf')
		expect(blob.size).toBe(4)
	})

	test('composite async task executes submit -> poll -> paginated result through private closure', async () => {
		const exec = makeFixtureSite()
		const task = exec.resolve('acme/api/tasks/fullReport')!
		expect(task.opMeta).toMatchObject({
			kind: 'task',
			effect: 'read',
			billable: false,
		})

		let polls = 0
		const rec = makeRecorder((req) => {
			if (req.method === 'POST' && req.url.endsWith('/reports')) {
				return Response.json({ job_id: 'job-42' })
			}
			if (req.url.endsWith('/reports/job-42')) {
				polls++
				return Response.json({ state: polls >= 2 ? 'DONE' : 'RUNNING' })
			}
			if (req.url.includes('/reports/job-42/rows')) {
				return req.url.includes('after=p2')
					? Response.json({ data: [{ v: 2 }] })
					: Response.json({ data: [{ v: 1 }], paging: { after: 'p2' } })
			}
			return new Response('unexpected', { status: 404 })
		})

		const out = await task.execute(
			{ metric: 'clicks' },
			{ fetch: rec.fetch },
			{ paginate: { maxPages: 3 } },
		)
		expect(out).toEqual({
			taskId: 'job-42',
			result: {
				items: [{ v: 1 }, { v: 2 }],
				pages: 2,
				truncated: false,
			},
		})
		expect(
			rec.sent.map((r) => `${r.method} ${new URL(r.url).pathname}`),
		).toEqual([
			'POST /v1/reports',
			'GET /v1/reports/job-42',
			'GET /v1/reports/job-42',
			'GET /v1/reports/job-42/rows',
			'GET /v1/reports/job-42/rows',
		])
	})

	test('resolveRaw enforces precompiled GET-write routes across all regional origins (raw and encoded)', async () => {
		const exec = makeFixtureSite()

		// Normal GET read
		const readRaw = exec.resolveRaw('/projects/1/items', 'GET')
		expect(readRaw.opMeta).toMatchObject({
			kind: 'raw',
			id: 'acme/api/$raw',
			effect: 'read',
			billable: true, // site has a billable op -> unlisted route marked billable
		})

		// Declared GET write intercepted on relative path, US origin, EU origin, and percent-encoded path!
		for (const input of [
			'/projects/1/oauth/authorize',
			'/projects/1/oauth/authorize/',
			'https://us.acme.test/v1/projects/1/oauth/authorize/',
			'https://eu.acme.test/v1/projects/1/oauth/authorize/',
			'https://eu.acme.test/v1/projects/1/oauth/%61uthorize/',
		]) {
			const writeRaw = exec.resolveRaw(input, 'GET')
			expect(writeRaw.opMeta.effect, input).toBe('write')
			const rec = makeRecorder(() => Response.json({ ok: true }))
			await writeRaw.execute({ method: 'GET' }, { fetch: rec.fetch })
			expect(rec.sent[0]!.effect, input).toBe('write')
		}

		// P2-7: resolveRaw pins the resolved HTTP method; overriding method at execute time fails closed.
		const overrideRec = makeRecorder(() => Response.json({ ok: true }))
		const mismatch = await readRaw
			.execute({ method: 'POST' }, { fetch: overrideRec.fetch })
			.catch((e: unknown) => e)
		expect(isTapError(mismatch) && mismatch.kind).toBe('InvalidParams')
		expect(overrideRec.sent).toHaveLength(0)
	})

	test('OperationLens round-trips through compact codecs and reconstructs identical wire requests via ./execute and createSiteClient', async () => {
		const lens: OperationLens = {
			params: [
				{
					name: 'app',
					required: true,
					to: [
						{ in: 'path', name: 'packageName' },
						{ in: 'body', name: 'packageName' },
					],
					codec: 'appId',
					pin: { kind: 'direct', key: 'packageName' },
				},
				{
					name: 'resource',
					required: true,
					to: [
						{
							in: 'query',
							name: 'target',
							template: 'properties/{value}/metadata',
						},
					],
					pin: {
						kind: 'template',
						key: 'property',
						template: 'properties/{pin}/**',
					},
				},
				{
					name: 'tags',
					required: false,
					to: [{ in: 'query', name: 'tag', serialize: 'repeat' }],
				},
			],
			consts: [{ to: { in: 'header', name: 'x-mode' }, value: 'strict' }],
			blockedByPins: ['orgId'],
			response: { unwrap: 'd', defaultEmpty: ['rows'] },
		}

		const contract: SiteContractIR = {
			lib: 'acme/lens',
			version: '1.0.0',
			baseUrl: 'https://us.acme.test/v1',
			operations: [
				{
					id: 'acme/lens/apps/patch',
					domain: 'apps',
					fn: 'patch',
					method: 'PATCH',
					path: '/apps/{packageName}',
					effect: 'write',
					billable: false,
					params: [
						{
							name: 'app',
							in: 'path',
							required: true,
							schema: { kind: 'string' },
						},
						{
							name: 'resource',
							in: 'query',
							required: true,
							schema: { kind: 'string' },
						},
						{
							name: 'tags',
							in: 'query',
							required: false,
							serializeArray: 'repeat',
							schema: { kind: 'array', items: { kind: 'string' } },
						},
					],
					response: { kind: 'unknown' },
					source: 'PATCH /apps/{packageName}',
					lens,
				},
			],
			namedSchemas: {},
		}

		// 1. Round-trip through CompactExecuteCatalog and CompactDiscoveryCatalog.
		const execCompact = JSON.parse(
			JSON.stringify(encodeExecuteCatalog(compileExecutionPlan(contract))),
		)
		const decodedExec = decodeExecuteCatalog(execCompact)
		expect(decodedExec.operations[0]!.lens).toEqual(lens)

		const discCompact = JSON.parse(
			JSON.stringify(encodeDiscoveryCatalog(contract)),
		)
		const decodedDisc = decodeDiscoveryCatalog(discCompact)
		expect(decodedDisc.operations[0]!.lens).toEqual(lens)

		// 2. Execute through BOTH createSiteExecute and createSiteClient and verify identical wire output and ResponseLens projection.
		const runtime = defineRuntime({
			auth: bearer(),
			codecs: {
				appId: {
					decode: (input) => input.trim(),
					encode: (canonical) => canonical,
					examples: ['com.acme.app'],
				},
			},
		})
		const manifest: TapManifest = {
			schemaVersion: 1,
			discoveryAbiVersion: DISCOVERY_ABI_VERSION,
			executeAbiVersion: EXECUTE_ABI_VERSION,
			lib: 'acme/lens',
			provider: 'acme',
			version: '1.0.0',
			baseUrl: 'https://us.acme.test/v1',
			allowedOrigins: ['https://us.acme.test'],
			authName: 'bearer',
			requiredCredentials: ['apiKey'],
			domains: ['apps'],
			readme: 'README.md',
		}
		const exec = createSiteExecute(execCompact, manifest, runtime)
		const execRec = makeRecorder(() => Response.json({ d: { ok: true } }))
		const execOut = await exec
			.resolve('acme/lens/apps/patch')!
			.execute(
				{ app: ' com.acme.app ', resource: '123', tags: ['a', 'b'] },
				{ fetch: execRec.fetch },
			)
		expect(execOut).toEqual({ ok: true, rows: [] })

		const sdkSent: Array<{
			url: string
			method: string
			xMode: string | null
			body: unknown
		}> = []
		const call = createSiteClient(
			{
				site: {
					lib: manifest.lib,
					version: manifest.version,
					baseUrl: manifest.baseUrl,
					allowedOrigins: manifest.allowedOrigins,
					provider: manifest.provider,
				},
				runtime,
				operations: [decodedExec.operations[0]!.def],
				lenses: { 'acme/lens/apps/patch': decodedExec.operations[0]!.lens },
				schemas: {},
			},
			{
				credentials: { apiKey: 'secret_tok' },
				fetch: async (input, init) => {
					const hdrs = new Headers(init?.headers)
					sdkSent.push({
						url: String(input),
						method: String(init?.method ?? 'GET'),
						xMode: hdrs.get('x-mode'),
						body: init?.body,
					})
					return Response.json({ d: { ok: true } })
				},
			},
		)
		const sdkOut = await call('acme/lens/apps/patch', {
			app: ' com.acme.app ',
			resource: '123',
			tags: ['a', 'b'],
		})
		expect(sdkOut).toEqual({ ok: true, rows: [] })

		expect(execRec.sent[0]!.url).toBe(
			'https://us.acme.test/v1/apps/com.acme.app?target=properties%2F123%2Fmetadata&tag=a&tag=b',
		)
		expect(execRec.sent[0]!.headers['x-mode']).toBe('strict')
		expect(execRec.sent[0]!.body).toBe(
			JSON.stringify({ packageName: 'com.acme.app' }),
		)

		expect(sdkSent).toEqual([
			{
				url: execRec.sent[0]!.url,
				method: execRec.sent[0]!.method,
				xMode: 'strict',
				body: execRec.sent[0]!.body,
			},
		])
	})
})
