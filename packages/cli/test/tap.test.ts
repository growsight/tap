// End-to-end: tap's CLI over managed sites, driven in-process (`tap`,
// `createSession`, `exec` with a mocked upstream `fetch`) and as the built
// bundle (`builtTap`) where a test needs `--help`, `@doc.*`, a second process
// or a concurrent turn. Session storage, TTL and the lock protocol belong to
// argc-repl; what is tested here is what tap adds: `tap.config.ts` projects,
// pins, accounts, billing, redaction, the effects journal and the file boundary.
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from 'bun:test'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

import {
	linkLocalSite,
	listInstalledSites,
	resolveSitePackageName,
} from '../src/installed-sites.ts'
import { resolveTapPaths, type TapPaths } from '../src/paths.ts'
import { checkProjects } from '../src/project-check.ts'
import {
	type TestAccount,
	type TestProjects,
	writeTapConfig,
} from './support/config.ts'
import {
	buildTap,
	builtTap,
	createSession,
	exec,
	REPO_ROOT,
	SITES,
	tap,
	type RunOptions,
	type TapRun,
} from './support/tap.ts'

type Fetch = NonNullable<RunOptions['fetch']>

const AHREFS_SITE = join(SITES, 'ahrefs')
const BING_SITE = join(SITES, 'bing')
const DATAFORSEO_SITE = join(SITES, 'dataforseo')
const GADS_SITE = join(SITES, 'google-ads')
const GA_SITE = join(SITES, 'google-analytics')
const GPLAY_SITE = join(SITES, 'google-play')
const GSC_SITE = join(SITES, 'google-searchconsole')
const META_SITE = join(SITES, 'meta-graph')

const AHREFS_SECRET = 'super-secret-ahrefs-token-9999'
const GOOGLE_SECRET = 'super-secret-google-token-8888'

const AHREFS_ACCOUNT: TestAccount = {
	provider: 'ahrefs',
	credentials: { apiKey: 'env:TEST_AHREFS_KEY' },
}
const GOOGLE_ACCOUNT: TestAccount = {
	provider: 'google',
	credentials: { serviceAccount: 'env:TEST_GOOGLE_TOKEN' },
}

/** The result value: top level without a `$tap` header, else under `output`. */
function outputOf(run: TapRun): unknown {
	const text = run.stdout || run.stderr
	if (!text.trim()) return undefined
	const value = parseYaml(text) as unknown
	// `$tap` is the header only when it is an object.
	if (
		value &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		typeof (value as { $tap?: unknown }).$tap === 'object'
	)
		return (value as { output?: unknown }).output
	return value
}

function errorOf(run: TapRun) {
	return run.body.$tap?.error
}

/** `$tap.notices` plus `$tap.warnings`: everything the turn had to say. */
function notesOf(run: TapRun): string[] {
	return [...(run.body.$tap?.notices ?? []), ...(run.body.$tap?.warnings ?? [])]
}

function json(body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { 'content-type': 'application/json', ...headers },
	})
}

test('documentation, skill and site examples use a final expression for REPL output', async () => {
	for (const pattern of [
		'README.md',
		'docs/**/*.md',
		'packages/cli/src/docs/*.md',
		'sites/*/notes/*.md',
	]) {
		for (const file of new Bun.Glob(pattern).scanSync({ cwd: REPO_ROOT })) {
			const text = await Bun.file(join(REPO_ROOT, file)).text()
			expect(text, file).not.toMatch(/^\s*return\b|`return\s+[^`]+`/im)
		}
	}
})

describe('tap end-to-end', () => {
	let workDir: string
	let tapHome: string
	let paths: TapPaths
	let projects: TestProjects
	const origEnv: Record<string, string | undefined> = {}
	const ENV_KEYS = [
		'TAP_HOME',
		'TAP_CONFIG',
		'TAP_PROFILE',
		'TAP_PROJECT',
		'TAP_MAX_CALLS',
		'TAP_TIMEOUT_MS',
		'TEST_AHREFS_KEY',
		'TEST_GOOGLE_TOKEN',
	]

	/** Per-run environment: this test's home and cache, no inherited TAP_* overrides. */
	function env(extra: Record<string, string | undefined> = {}) {
		return {
			TAP_HOME: tapHome,
			TAP_CONFIG: undefined,
			TAP_PROFILE: undefined,
			TAP_PROJECT: undefined,
			TAP_MAX_CALLS: undefined,
			TAP_TIMEOUT_MS: undefined,
			...extra,
		}
	}

	function opts(options: RunOptions = {}): RunOptions {
		return { cwd: workDir, ...options, env: env(options.env) }
	}

	function saveProjects(next: TestProjects = projects) {
		projects = next
		writeTapConfig(paths, projects)
	}

	const cli = (argv: string[], options?: RunOptions) => tap(argv, opts(options))
	const open = (project: string, options?: RunOptions & { purpose?: string }) =>
		createSession(project, opts(options))
	const run = (id: string, code: string, options?: RunOptions) =>
		exec(id, code, opts(options))
	/** `repl.create` + one `repl.exec`, for a turn that needs a fresh session. */
	async function once(project: string, code: string, options?: RunOptions) {
		return run(await open(project, options), code, options)
	}
	/** The bundle, with this test's home and any extra environment. */
	const built = (
		argv: string[],
		extra: Record<string, string | undefined> = {},
		stdin?: string,
	) =>
		builtTap(argv, {
			cwd: workDir,
			env: {
				TAP_HOME: tapHome,
				TAP_CONFIG: undefined,
				TEST_AHREFS_KEY: AHREFS_SECRET,
				TEST_GOOGLE_TOKEN: GOOGLE_SECRET,
				...extra,
			},
			stdin,
		})

	function ok(result: TapRun) {
		expect(result.exitCode, result.stdout + result.stderr).toBe(0)
	}

	beforeEach(() => {
		workDir = realpathSync(mkdtempSync(join(tmpdir(), 'tap-test-')))
		tapHome = join(workDir, '.tap')
		for (const key of ENV_KEYS) origEnv[key] = process.env[key]
		process.env['TAP_HOME'] = tapHome
		for (const key of [
			'TAP_CONFIG',
			'TAP_PROFILE',
			'TAP_PROJECT',
			'TAP_MAX_CALLS',
			'TAP_TIMEOUT_MS',
		])
			delete process.env[key]
		process.env['TEST_AHREFS_KEY'] = AHREFS_SECRET
		process.env['TEST_GOOGLE_TOKEN'] = GOOGLE_SECRET

		paths = resolveTapPaths()
		linkLocalSite(paths, AHREFS_SITE)
		linkLocalSite(paths, GSC_SITE)

		saveProjects({
			celados: {
				description: 'Test project',
				sites: {
					ahrefs: { account: AHREFS_ACCOUNT },
					'google/searchconsole': { account: GOOGLE_ACCOUNT },
				},
			},
		})
	})

	afterEach(() => {
		for (const [key, value] of Object.entries(origEnv)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
		rmSync(workDir, { recursive: true, force: true })
	})

	describe('config and projects', () => {
		test('project.check validates offline, probes credentials (including DataForSEO HTTP 200 errors), and marks sites without probe as unverified', async () => {
			linkLocalSite(paths, DATAFORSEO_SITE)
			linkLocalSite(paths, GPLAY_SITE)
			process.env['TEST_DFS_LOGIN_R'] = 'dfs-reg@example.com'
			process.env['TEST_DFS_PASS_R'] = 'dfs-reg-secret'
			try {
				saveProjects({
					...projects,
					'celados/seo': {
						description: 'SEO tools',
						sites: {
							ahrefs: { account: AHREFS_ACCOUNT },
							dataforseo: {
								account: {
									provider: 'dataforseo',
									credentials: {
										login: 'env:TEST_DFS_LOGIN_R',
										password: 'env:TEST_DFS_PASS_R',
									},
								},
							},
							'google/play': { account: GOOGLE_ACCOUNT },
						},
					},
				})

				// No-arg offline validation makes zero network calls.
				const offline = await checkProjects({}, (() => {
					throw new Error('offline check must not call fetch')
				}) as unknown as typeof fetch)
				expect(offline.ok).toBe(true)
				expect(offline.projects.map((p) => p.project)).toEqual([
					'celados',
					'celados/seo',
				])

				// DataForSEO HTTP 200 business error 40100 fails the probe; 20000 passes.
				const checkDfs = (body: unknown) =>
					checkProjects(
						{ project: 'celados/seo', site: 'dataforseo', probe: true },
						(async () => json(body)) as unknown as typeof fetch,
					)
				const denied = await checkDfs({
					status_code: 40100,
					status_message: 'You are not authorized to access this resource.',
				})
				expect(denied.ok).toBe(false)
				expect(denied.projects[0]?.probe?.['dataforseo']).toMatchObject({
					status: 'error',
					httpStatus: 200,
					error: expect.stringContaining('40100'),
				})
				const granted = await checkDfs({
					status_code: 20000,
					tasks: [{ status_code: 20000, result: [{ login: 'ok' }] }],
				})
				expect(granted.ok).toBe(true)
				expect(granted.projects[0]?.probe?.['dataforseo']).toMatchObject({
					status: 'ok',
					httpStatus: 200,
				})

				// Sites without a probe (google/play) report `unverified` and do not fail `ok`.
				const playProbe = await checkProjects(
					{ project: 'celados/seo', site: 'google/play', probe: true },
					(() => {
						throw new Error('google/play has no probe')
					}) as unknown as typeof fetch,
				)
				expect(playProbe.ok).toBe(true)
				expect(playProbe.projects[0]?.probe?.['google/play']).toMatchObject({
					status: 'unverified',
				})

				// Ahrefs shared across two projects probes once and sends the Bearer key.
				let ahrefsCalls = 0
				const sharedProbe = await checkProjects(
					{ site: 'ahrefs', probe: true },
					(async (_url: unknown, init: RequestInit) => {
						ahrefsCalls++
						expect(new Headers(init.headers).get('authorization')).toBe(
							'Bearer ' + AHREFS_SECRET,
						)
						return Response.json({})
					}) as typeof fetch,
				)
				expect(sharedProbe.ok).toBe(true)
				expect(ahrefsCalls).toBe(1)

				await expect(
					checkProjects({ project: 'celados/missing' }),
				).rejects.toThrow('No project "celados/missing"')
			} finally {
				delete process.env['TEST_DFS_LOGIN_R']
				delete process.env['TEST_DFS_PASS_R']
			}
		})

		test('project.check { discover: true } follows GA4 pages, canonicalizes pins, marks pinned/unpinned, and redacts errors', async () => {
			linkLocalSite(paths, GA_SITE)
			saveProjects({
				'celados/one': {
					description: 'Primary GA4',
					sites: {
						'google/analytics': {
							account: GOOGLE_ACCOUNT,
							pins: { property: '123' },
						},
					},
				},
				'celados/two': {
					sites: {
						'google/analytics': {
							account: GOOGLE_ACCOUNT,
							pins: { property: 'properties/456' },
						},
					},
				},
			})

			let calls = 0
			const report = await checkProjects(
				{ project: 'celados/one', site: 'google/analytics', discover: true },
				(async (url: unknown) => {
					calls++
					const next = new URL(String(url)).searchParams.get('pageToken')
					return Response.json({
						accountSummaries: [
							{
								propertySummaries: [
									{
										property: next ? 'properties/456' : 'properties/123',
										displayName: next ? 'Second' : 'First',
									},
									...(next
										? [
												{
													property: 'properties/789',
													displayName: 'Unbound',
												},
											]
										: []),
								],
							},
						],
						...(!next ? { nextPageToken: 'abc' } : {}),
					})
				}) as typeof fetch,
			)
			expect(report.ok).toBe(true)
			expect(calls).toBe(2)
			expect(report.projects[0]?.discover?.['google/analytics']).toEqual([
				{
					pin: 'property',
					id: '123',
					name: 'First',
					pinned: true,
				},
				{
					pin: 'property',
					id: '456',
					name: 'Second',
					pinned: false,
					projects: ['celados/two'],
				},
				{
					pin: 'property',
					id: '789',
					name: 'Unbound',
					pinned: false,
				},
			])

			// Upstream error during discover is redacted and marks ok: false.
			const failed = await checkProjects(
				{ project: 'celados/one', site: 'google/analytics', discover: true },
				(async () =>
					new Response(JSON.stringify({ error: { message: GOOGLE_SECRET } }), {
						status: 503,
						headers: { 'content-type': 'application/json' },
					})) as unknown as typeof fetch,
			)
			expect(failed.ok).toBe(false)
			const entry = failed.projects[0]?.discover?.['google/analytics']
			expect(entry).toMatchObject({ status: 'error' })
			expect(JSON.stringify(entry)).not.toContain(GOOGLE_SECRET)
		})

		test('site.install package mapping prevents GitHub shorthand supply-chain injection', () => {
			expect(resolveSitePackageName('ahrefs')).toBe('@celados/tap-site-ahrefs')
			expect(resolveSitePackageName('google/searchconsole')).toBe(
				'@celados/tap-site-google-searchconsole',
			)
			expect(resolveSitePackageName('@celados/tap-site-bing')).toBe(
				'@celados/tap-site-bing',
			)
			expect(() => resolveSitePackageName('@evil/pkg')).toThrow(/untrusted/)
			expect(() => resolveSitePackageName('github:evil/repo')).toThrow(
				/untrusted/,
			)
		})

		test('linked sites register from their manifests alone', () => {
			expect(listInstalledSites(paths).map((s) => s.lib)).toEqual([
				'ahrefs',
				'google/searchconsole',
			])
		})

		test('cold start: an unresolvable credential fails ACCOUNT_NOT_CONFIGURED without leaking the env var name', async () => {
			saveProjects({
				celados: {
					sites: {
						ahrefs: {
							account: {
								provider: 'ahrefs',
								credentials: { apiKey: 'env:TEST_TAP_UNSET_KEY' },
							},
						},
					},
				},
			})
			const res = await once(
				'celados',
				`await call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-01' })`,
			)
			expect(res.exitCode).toBe(1)
			const error = errorOf(res)!
			expect(error.code).toBe('ACCOUNT_NOT_CONFIGURED')
			expect(error.message).toContain('"apiKey" of the ahrefs account (ahrefs)')
			expect(error.message).not.toContain('TEST_TAP_UNSET_KEY')
			expect(error.hint).toContain('tap project.get "{ project: \'celados\' }"')
			expect(error.hint).toContain("tap @doc.peek 'config.d.ts'")
			expect(error.data).toMatchObject({
				lib: 'ahrefs',
				field: 'apiKey',
				provider: 'ahrefs',
				project: 'celados',
				scheme: 'env',
			})
		})

		test('external TAP_CONFIG allows env:/file: references (no isSharedConfig restriction) and is protected by fs-guard', async () => {
			const tokenFile = join(workDir, 'ahrefs-token.txt')
			writeFileSync(tokenFile, `${AHREFS_SECRET}\n`)
			const externalConfig = join(workDir, 'shared.config.ts')
			writeTapConfig(externalConfig, {
				'team/app': {
					description: 'External config using env: and file:',
					sites: {
						ahrefs: {
							account: {
								provider: 'ahrefs',
								credentials: { apiKey: `file:${tokenFile}` },
							},
						},
						'google/searchconsole': { account: GOOGLE_ACCOUNT },
					},
				},
			})
			const options = { env: { TAP_CONFIG: externalConfig } }
			const listed = await cli(['project.list'], options)
			ok(listed)
			expect(outputOf(listed)).toEqual({
				projects: [
					{
						project: 'team/app',
						description: 'External config using env: and file:',
						sites: ['ahrefs', 'google/searchconsole'],
					},
				],
			})

			const seenAuth: Array<string | null> = []
			const called = await once(
				'team/app',
				`await call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-06' })`,
				{
					...options,
					fetch: async (_url, init) => {
						seenAuth.push(new Headers(init?.headers).get('authorization'))
						return json({ domain_rating: 55 })
					},
				},
			)
			ok(called)
			expect(seenAuth).toEqual(['Bearer ' + AHREFS_SECRET])

			// Guest file() cannot read, write or delete the active TAP_CONFIG.
			const sessionId = await open('team/app', options)
			for (const code of [
				`await file('shared.config.ts').read()`,
				`await file('shared.config.ts').write('x')`,
				`await file('shared.config.ts').rm({ force: true })`,
			]) {
				const blocked = await run(sessionId, code, options)
				expect(blocked.exitCode, code).toBe(1)
				expect(errorOf(blocked), code).toMatchObject({ code: 'PATH_DENIED' })
			}
		})
	})

	describe('REPL turns', () => {
		test('persistent state, parallel sessions, failed turns keep the previous state, list and close', async () => {
			const created = await cli([
				'repl.create',
				"{ project: 'celados', purpose: 'analysis' }",
			])
			ok(created)
			expect(created.body).toEqual({
				id: expect.stringMatching(/^rep_[0-9a-f]{12}$/),
				expires: expect.any(String),
				project: 'celados',
			})
			const id = created.body['id'] as string

			const result = await run(
				id,
				'const xs = [4,5]; await Promise.resolve(xs)',
			)
			ok(result)
			// A clean turn prints its value alone: no `$tap` header.
			expect(result.stdout).not.toContain('$tap')
			expect(outputOf(result)).toEqual([4, 5])

			const logged = await run(id, 'console.log("ok")')
			ok(logged)
			expect(outputOf(logged)).toBeUndefined()
			expect(logged.body.$tap?.logs).toEqual([{ level: 'log', args: ['ok'] }])

			expect(outputOf(await run(id, '_[1]'))).toBe(5)
			expect(outputOf(await run(id, 'null'))).toBeNull()
			expect(outputOf(await run(id, 'xs'))).toEqual([4, 5])

			const failures = [
				{ code: 'throw new Error("failed")', exit: 1, error: 'GUEST_ERROR' },
				{ code: 'const !!!', exit: 64, error: 'SYNTAX_ERROR' },
				{ code: 'const tap = 1', exit: 64, error: 'LINT_DENIED' },
			]
			for (const item of failures) {
				const failed = await run(id, item.code)
				expect(failed.exitCode).toBe(item.exit)
				expect(errorOf(failed)).toMatchObject({ code: item.error })
			}
			// A failing turn keeps the state (and never exposes a partial one).
			expect(outputOf(await run(id, 'xs'))).toEqual([4, 5])

			// Parallel sessions on one project have distinct ids and isolated bindings.
			const parallel = await open('celados', { purpose: 'analysis' })
			expect(parallel).not.toBe(id)
			expect(outputOf(await run(parallel, 'typeof xs'))).toBe('undefined')

			const listed = await cli(['repl.list'])
			ok(listed)
			expect(listed.body as unknown).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						id,
						project: 'celados',
						purpose: 'analysis',
					}),
					expect.objectContaining({ id: parallel }),
				]),
			)

			const closed = await cli(['repl.close', '--id', parallel])
			ok(closed)
			expect(closed.body).toEqual({ closed: true })
			expect(outputOf(await cli(['repl.close', '--id', parallel]))).toEqual({
				closed: false,
			})
			const gone = await run(parallel, '1')
			expect(gone.exitCode).toBe(1)
			expect(errorOf(gone)).toMatchObject({ code: 'REPL_NOT_FOUND' })
		})

		test('final object blocks produce values and ambiguous continuations fail before execution', async () => {
			const id = await open('celados')
			expect(outputOf(await run(id, 'const a=1,b=2\n{ a, b }'))).toEqual({
				a: 1,
				b: 2,
			})
			expect(outputOf(await run(id, '{ total: a+b }'))).toEqual({ total: 3 })
			const blockOnly = await run(id, '{ const local = 1 }')
			ok(blockOnly)
			expect(blockOnly.stdout.trim()).toBe('')
			for (const tail of ['(x)', '[0]', '`x`']) {
				const result = await run(id, 'const x = [1]\n' + tail)
				expect(result.exitCode).toBe(64)
				expect(errorOf(result)).toMatchObject({
					code: 'LINT_DENIED',
					message: expect.stringContaining('lines 1 and 2'),
					hint: expect.stringContaining(';'),
				})
			}
			expect(outputOf(await run(id, 'Math.max([1, 2][0], 0)'))).toBe(1)
			const blankLineCont = await run(id, 'const data = [1]\n\n[0]')
			expect(blankLineCont.exitCode).toBe(64)
			expect(errorOf(blankLineCont)).toMatchObject({
				code: 'LINT_DENIED',
				message: expect.stringContaining('lines 1 and 3'),
			})
			const parenObj = await run(id, 'const ga = Math.max(1,2)\n({ga})')
			expect(parenObj.exitCode).toBe(64)
			expect(errorOf(parenObj)).toMatchObject({
				code: 'LINT_DENIED',
				message: expect.stringContaining('const ga = Math.max(1,2) / ({ga})'),
				hint: expect.stringContaining(';({ga})'),
			})
			expect(outputOf(await run(id, 'const data=[3];\n[...data]'))).toEqual([3])
		})

		test('a trailing multi-key object is an expression only at a top-level statement boundary', async () => {
			const id = await open('celados')
			const result = await run(
				id,
				`const x = { a: [1] }
{ project: tap.project, first: x.a[0]?.toString(), nested: { text: '}', brace: /}/.test('}') } }`,
			)
			ok(result)
			expect(outputOf(result)).toEqual({
				project: 'celados',
				first: '1',
				nested: { text: '}', brace: true },
			})
			expect(
				outputOf(await run(id, '{ one: x.a[0], another: { text: "}" } }')),
			).toEqual({ one: 1, another: { text: '}' } })
			for (const code of [
				'if(false) { a:1, b:2 }',
				'function inner(){ a:1, b:2 }',
				'{ a:1, broken: }',
				'{ a:1, b:2 }; 7',
			]) {
				const invalid = await run(id, code)
				expect(invalid.exitCode).toBe(64)
				expect(errorOf(invalid)).toMatchObject({ code: 'SYNTAX_ERROR' })
			}
		})

		test('protected bindings are refused, shadowing in a scope is fine, the globals cannot be replaced', async () => {
			const id = await open('celados')
			for (const code of [
				'const tap = 5',
				'const call = 1',
				'function file(){}',
				'function tap(){}',
				'class tap {}',
				'const {a:[tap=1]}={a:[]}',
				'const _ = 999',
			]) {
				const res = await run(id, code)
				expect(res.exitCode, code).toBe(64)
				expect(errorOf(res), code).toMatchObject({ code: 'LINT_DENIED' })
			}
			expect(
				outputOf(
					await run(
						id,
						'function local(tap){return tap}; const {tap: n}={tap:3}; local(n)',
					),
				),
			).toBe(3)
			// The project object is frozen and `call` cannot be patched.
			await run(
				id,
				'try { tap.readOnly = true } catch {}; try { call.raw = 1 } catch {}; 1',
			)
			expect(
				outputOf(await run(id, '[tap.readOnly ?? false, typeof call.raw]')),
			).toEqual([false, 'function'])
			// `_` survived the rejected redeclaration.
			await run(id, '7')
			expect(outputOf(await run(id, '_'))).toBe(7)
			expect(
				outputOf(
					await run(
						id,
						'typeof process + typeof fetch + typeof read + typeof _out',
					),
				),
			).toBe('undefinedundefinedundefinedundefined')
		})

		test('lint: imports are denied with the right hint, tap.scopes is denied with migration hint, JSON.stringify slicing is denied', async () => {
			const id = await open('celados')
			for (const code of [
				"await import('google/searchconsole')",
				"import * as api from 'google/searchconsole'",
				"require('google/searchconsole')",
			]) {
				const res = await run(id, code)
				expect(res.exitCode, code).toBe(64)
				expect(errorOf(res), code).toMatchObject({
					code: 'LINT_DENIED',
					hint: expect.stringContaining(
						"call('google/searchconsole/<domain>/<fn>'",
					),
				})
			}
			for (const code of [
				"await import('node:child_process')",
				"import fs from 'node:fs'",
				"require('node:http')",
			]) {
				const res = await run(id, code)
				expect(res.exitCode, code).toBe(64)
				expect(errorOf(res), code).toMatchObject({
					code: 'LINT_DENIED',
					hint: expect.stringContaining('file(path)'),
				})
			}
			const scopes = await run(id, 'tap.scopes.ahrefs')
			expect(scopes.exitCode).toBe(64)
			expect(errorOf(scopes)).toMatchObject({
				code: 'LINT_DENIED',
				hint: expect.stringContaining('tap.pins'),
			})
			const stringifySlice = await run(
				id,
				'JSON.stringify({ a: 1 }).slice(0, 5)',
			)
			expect(stringifySlice.exitCode).toBe(64)
			expect(errorOf(stringifySlice)?.code).toBe('LINT_DENIED')
			const logSlice = await run(
				id,
				'console.log(JSON.stringify({ a: 1 }).slice(0, 5))',
			)
			expect(logSlice.exitCode).toBe(64)
			expect(errorOf(logSlice)?.code).toBe('LINT_DENIED')
			const helper = await run(
				id,
				'function preview(x) { return JSON.stringify(x).slice(0, 5) }\n[1, 2, 3].slice(0, 2)',
			)
			ok(helper)
			expect(outputOf(helper)).toEqual([1, 2])
		})

		test('the project follows tap.config.ts live: pins, mounted sites, SITE_NOT_IN_PROJECT, and removed project apply at the next turn', async () => {
			linkLocalSite(paths, GADS_SITE)
			const gadsAccount: TestAccount = {
				provider: 'google',
				credentials: {
					serviceAccount: 'env:TEST_GOOGLE_TOKEN',
					developerToken: 'env:TEST_AHREFS_KEY',
				},
			}
			saveProjects({
				'celados/partial': {
					description: 'Partial project',
					sites: {
						ahrefs: { account: AHREFS_ACCOUNT },
						'google/searchconsole': { account: GOOGLE_ACCOUNT },
					},
				},
				'celados/ads': {
					sites: {
						'google/ads': { account: gadsAccount },
					},
				},
			})
			const id = await open('celados/partial')
			const first = await run(id, 'tap')
			ok(first)
			expect(outputOf(first)).toEqual({
				project: 'celados/partial',
				description: 'Partial project',
				sites: ['ahrefs', 'google/searchconsole'],
				pins: { ahrefs: {}, 'google/searchconsole': {} },
			})
			// An installed site not mounted in this project fails SITE_NOT_IN_PROJECT naming other projects + config hints.
			const denied = await run(
				id,
				`await call('google/ads/customers/googleAdsSearch', {customerId:'1',query:'SELECT campaign.id FROM campaign'})`,
			)
			expect(denied.exitCode).toBe(1)
			const deniedHint = errorOf(denied)?.hint
			expect(deniedHint).toContain('celados/ads')
			expect(deniedHint).toContain(paths.configPath)
			expect(deniedHint).toContain("tap @doc.peek 'config.d.ts'")
			expect(errorOf(denied)).toMatchObject({
				code: 'SITE_NOT_IN_PROJECT',
				message: expect.stringContaining(
					'Mounted and ready: ahrefs, google/searchconsole',
				),
			})

			const undefGlobal = await run(id, 'google')
			expect(undefGlobal.exitCode).toBe(1)
			expect(errorOf(undefGlobal)).toMatchObject({
				code: 'GUEST_ERROR',
				message: expect.stringContaining('google'),
			})
			const unknownProp = await run(id, 'tap.foo.bar()')
			expect(unknownProp.exitCode).toBe(64)
			expect(errorOf(unknownProp)).toMatchObject({
				code: 'LINT_DENIED',
				hint: expect.stringContaining("call('foo/bar', params)"),
			})
			expect(outputOf(await run(id, 'typeof google_searchconsole'))).toBe(
				'undefined',
			)
			expect(outputOf(await run(id, 'const google=1; google'))).toBe(1)

			// Removing a site or adding a pin applies to the very next turn.
			saveProjects({
				'celados/partial': {
					sites: {
						ahrefs: { account: AHREFS_ACCOUNT },
					},
				},
			})
			const shrunk = await run(id, 'tap')
			ok(shrunk)
			expect(outputOf(shrunk)).toEqual({
				project: 'celados/partial',
				sites: ['ahrefs'],
				pins: { ahrefs: {} },
			})
			expect(outputOf(await run(id, 'google'))).toBe(1)

			saveProjects({
				'celados/partial': {
					sites: {
						ahrefs: { account: AHREFS_ACCOUNT },
						'google/searchconsole': {
							account: GOOGLE_ACCOUNT,
							pins: { siteUrl: 'sc-domain:EXAMPLE.ORG' },
						},
					},
				},
			})
			// Canonical pin values are always readonly string[].
			expect(
				outputOf(await run(id, 'tap.pins["google/searchconsole"]')),
			).toEqual({
				siteUrl: ['sc-domain:example.org'],
			})

			// Removing the project stops the session with a rebuild hint.
			saveProjects({
				celados: { sites: { ahrefs: { account: AHREFS_ACCOUNT } } },
			})
			const removed = await run(id, '1')
			expect(removed.exitCode).toBe(1)
			expect(errorOf(removed)).toMatchObject({
				code: 'PROJECT_UNAVAILABLE',
				hint: expect.stringContaining('tap repl.create'),
			})
			expect(outputOf(await cli(['repl.close', '--id', id]))).toEqual({
				closed: true,
			})
		})

		test('installing a site needs no new session: the next turn can call it', async () => {
			saveProjects({
				'celados/example': {
					sites: {
						ahrefs: { account: AHREFS_ACCOUNT },
					},
				},
			})
			const id = await open('celados/example')
			expect(outputOf(await run(id, 'const preserved=9; preserved'))).toBe(9)
			linkLocalSite(paths, BING_SITE)
			saveProjects({
				'celados/example': {
					sites: {
						ahrefs: { account: AHREFS_ACCOUNT },
						bing: {
							account: {
								provider: 'bing',
								credentials: { apiKey: 'env:TEST_AHREFS_KEY' },
							},
						},
					},
				},
			})
			const same = await run(id, '[preserved, tap.sites.includes("bing")]')
			ok(same)
			expect(outputOf(same)).toEqual([9, true])
		})

		test('an exec on an unknown or malformed session fails with the right exit code', async () => {
			const unknown = await cli([
				'repl.exec',
				'--id',
				'rep_000000000000',
				'--code',
				'1',
			])
			expect(unknown.exitCode).toBe(1)
			expect(unknown.stdout).toBe('')
			expect(errorOf(unknown)).toMatchObject({ code: 'REPL_NOT_FOUND' })
			const badInput = await cli(['repl.exec', '{ bad_json5'])
			expect(badInput.exitCode).toBe(64)
			expect(badInput.stderr).toBe('')
			const missingCode = await cli(['repl.exec', '--id', 'rep_000000000000'])
			expect(missingCode.exitCode).toBe(64)
			expect(errorOf(missingCode)).toMatchObject({ code: 'INVALID_INPUT' })
			const id = await open('celados')
			const emptyCode = await cli(['repl.exec', '--id', id, '--code', ' \t\n'])
			expect(emptyCode.exitCode).toBe(64)
			expect(errorOf(emptyCode)).toMatchObject({
				code: 'INVALID_INPUT',
				message: expect.stringContaining('non-empty JavaScript'),
			})
			const evalErr = await run(id, 'throw new Error("boom")')
			expect(evalErr.exitCode).toBe(1)
			expect(evalErr.stdout).toBe('')
			expect(errorOf(evalErr)).toMatchObject({
				code: 'GUEST_ERROR',
				message: expect.stringContaining('boom'),
				data: { commit: 'unchanged' },
			})
		})
	})

	describe('processes (built bundle)', () => {
		beforeAll(async () => {
			await buildTap()
		})

		test('session id, project and state survive across CLI processes with zero node_modules; stdin carries the code', async () => {
			// Verify temp workDir has zero node_modules and compiled bundle loads tap.config.ts cleanly.
			expect(existsSync(join(workDir, 'node_modules'))).toBe(false)
			expect(existsSync(join(tapHome, 'node_modules'))).toBe(false)
			saveProjects({
				'celados/store': {
					description: 'Store analytics',
					sites: {
						ahrefs: { account: AHREFS_ACCOUNT },
						'google/searchconsole': {
							account: GOOGLE_ACCOUNT,
							pins: { siteUrl: 'sc-domain:store.example' },
						},
					},
				},
			})

			const missingProject = await built(['repl.create'])
			expect(missingProject.exitCode).toBe(64)
			expect(missingProject.stderr).toBe('')
			expect(errorOf(missingProject)).toMatchObject({ code: 'INVALID_INPUT' })
			const legacyFlag = await built(['repl.create', '--profile', 'celados'])
			expect(legacyFlag.exitCode).toBe(64)
			expect(legacyFlag.stderr).toBe('')
			const legacyContext = await built([
				'repl.create',
				"{ context: 'celados/store' }",
			])
			expect(legacyContext.exitCode).toBe(64)
			expect(legacyContext.stderr).toBe('')

			const created = await built([
				'repl.create',
				"{ project: 'celados/store' }",
			])
			expect(created.exitCode).toBe(0)
			expect(created.stderr).toBe('')
			expect(created.body).toEqual({
				id: expect.stringMatching(/^rep_[0-9a-f]{12}$/),
				expires: expect.any(String),
				project: 'celados/store',
			})
			const id = created.body['id'] as string
			expect(
				(await built(['repl.create', "{profile:'celados',project:'store'}"]))
					.exitCode,
			).toBe(64)
			expect((await built(['repl.close', '--repl', id])).exitCode).toBe(64)
			const help = await built(['repl.exec', '--help'])
			expect(help.exitCode).toBe(0)
			expect(help.stdout).toContain(
				"tap repl.exec --id rep_0123456789ab --code - <<'EOF'",
			)

			const args = ['repl.exec', '--id', id, '--code', '-']
			const implicitStdin = await built(['repl.exec', '--id', id], {}, '1\n')
			expect(implicitStdin.exitCode).toBe(64)
			expect(errorOf(implicitStdin)).toMatchObject({ code: 'INVALID_INPUT' })
			for (const empty of ['', ' \t\n']) {
				const res = await built(args, {}, empty)
				expect(res.exitCode).toBe(64)
				expect(res.stderr).toBe('')
				expect(errorOf(res)).toMatchObject({
					code: 'INVALID_INPUT',
					message: expect.stringContaining('non-empty JavaScript'),
				})
			}
			const unknownFlag = await built([...args, '--project', 'other'], {}, '1')
			expect(unknownFlag.exitCode).toBe(64)
			expect(errorOf(unknownFlag)).toMatchObject({ code: 'INVALID_INPUT' })

			// The second process restores the result of the first.
			const evaluated = await built(
				args,
				{},
				'const selected = tap;\n({project:selected.project, pin:selected.pins["google/searchconsole"].siteUrl, n:3})\n',
			)
			ok(evaluated)
			expect(evaluated.stderr).toBe('')
			expect(outputOf(evaluated)).toEqual({
				project: 'celados/store',
				pin: ['sc-domain:store.example'],
				n: 3,
			})
			expect(
				outputOf(
					await built(['repl.exec', '--id=' + id, '--code=-'], {}, '_.n + 1'),
				),
			).toBe(4)
			const silent = await built(args, {}, 'const marker = true\n')
			ok(silent)
			expect(silent.stdout.trim()).toBe('')
			const failure = await built(
				args,
				{},
				'console.log("before failure");\nthrow new Error("boom")\n',
			)
			expect(failure.exitCode).toBe(1)
			expect(failure.stdout).toBe('')
			expect(errorOf(failure)).toMatchObject({
				code: 'GUEST_ERROR',
				message: expect.stringContaining('boom'),
				data: { commit: 'unchanged' },
			})
			expect(failure.body.$tap?.logs).toEqual(['before failure'])
			saveProjects({
				celados: { sites: { ahrefs: { account: AHREFS_ACCOUNT } } },
			})
			const removed = await built(args, {}, '1')
			expect(removed.exitCode).toBe(1)
			expect(errorOf(removed)).toMatchObject({
				code: 'PROJECT_UNAVAILABLE',
				hint: expect.stringContaining('tap repl.create'),
			})
			const closed = await built(['repl.close', '--id', id])
			ok(closed)
			expect(closed.body).toEqual({ closed: true })
		})

		test('secrets never reach the session store, side files or output', async () => {
			// The bundle runs under a preload that answers every upstream call.
			const preload = join(workDir, 'mock-upstream.ts')
			writeFileSync(
				preload,
				`globalThis.fetch = async () =>
	new Response(
		JSON.stringify({
			domain_rating: 62,
			echoed: ${JSON.stringify(AHREFS_SECRET)},
			rows: Array.from({ length: 700 }, (_, i) => ({ i, echoed: ${JSON.stringify(AHREFS_SECRET)} })),
		}),
		{ status: 200, headers: { 'content-type': 'application/json' } },
	)
`,
			)
			const bun = { BUN_OPTIONS: `--preload ${preload}` }
			const created = await built(
				['repl.create', "{ project: 'celados' }"],
				bun,
			)
			ok(created)
			const id = created.body['id'] as string
			const turn = (code: string) =>
				built(['repl.exec', '--id', id, '--code', code], bun)
			const first = await turn(
				`const dr = await call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-06' })\n;({ echoed: dr.echoed, first: dr.rows[0].echoed, n: dr.rows.length })`,
			)
			ok(first)
			expect(outputOf(first)).toEqual({
				echoed: '[secret]',
				first: '[secret]',
				n: 700,
			})
			const folded = await turn('dr.rows')
			ok(folded)
			const rawOut = folded.body.$tap?.io?.out
			expect(rawOut).toBeTruthy()
			const outFile = resolve(workDir, rawOut!)
			expect(existsSync(outFile)).toBe(true)
			expect(readFileSync(outFile, 'utf8')).not.toContain(AHREFS_SECRET)
			expect(
				first.stdout + first.stderr + folded.stdout + folded.stderr,
			).not.toContain(AHREFS_SECRET)
			// `dr` lives in the snapshot of the session: it holds the masked value.
			expect(outputOf(await turn('dr.echoed'))).toBe('[secret]')
			let scanned = 0
			for (const root of [tapHome].filter((dir) => existsSync(dir)))
				for (const entry of readdirSync(root, {
					recursive: true,
					withFileTypes: true,
				})) {
					if (!entry.isFile()) continue
					const bytes = readFileSync(
						join(entry.parentPath, entry.name),
					).toString('latin1')
					scanned++
					expect(bytes, entry.name).not.toContain(AHREFS_SECRET)
					expect(bytes, entry.name).not.toContain(GOOGLE_SECRET)
				}
			expect(scanned).toBeGreaterThan(2)
		})

		test('a running turn holds the session: a second turn gets REPL_BUSY (retryable) and the session survives', async () => {
			saveProjects({
				'celados/busy': {
					sites: { ahrefs: { account: AHREFS_ACCOUNT } },
				},
			})
			const created = await built([
				'repl.create',
				"{ project: 'celados/busy' }",
			])
			ok(created)
			const id = created.body['id'] as string
			const bin = await buildTap()
			const slow = Bun.spawn(
				[
					process.execPath,
					bin,
					'repl.exec',
					'--id',
					id,
					'--code',
					'await file("slow-started.txt").write("1")\nconst end = Date.now() + 4000; while (Date.now() < end) {}\n"slow done"',
				],
				{
					cwd: workDir,
					env: {
						...process.env,
						TAP_HOME: tapHome,
						NO_COLOR: '1',
						ARGC_HARNESS: 'none',
					},
					stdout: 'pipe',
					stderr: 'pipe',
				},
			)
			try {
				// The turn holds the lock before it runs its first line.
				const deadline = Date.now() + 10_000
				while (
					!existsSync(join(workDir, 'slow-started.txt')) &&
					Date.now() < deadline
				)
					await Bun.sleep(25)
				expect(existsSync(join(workDir, 'slow-started.txt'))).toBe(true)
				const busy = await built(['repl.exec', '--id', id, '--code', '1'])
				expect(busy.exitCode).toBe(1)
				expect(errorOf(busy)).toMatchObject({
					code: 'REPL_BUSY',
					retryable: true,
				})
			} finally {
				const [code, out, err] = await Promise.all([
					slow.exited,
					new Response(slow.stdout).text(),
					new Response(slow.stderr).text(),
				])
				expect(code, out + err).toBe(0)
				expect(out).toContain('slow done')
			}
			// The rejected caller never clobbered the holder; the session is usable.
			expect(
				outputOf(await built(['repl.exec', '--id', id, '--code', '"after"'])),
			).toBe('after')
		}, 30_000)

		test('--help, @doc and project.* replace account.* and context.*', async () => {
			const top = await built(['--help'])
			ok(top)
			expect(top.stdout).toContain('repl.create')
			expect(top.stdout).toContain('@doc.list')
			expect(top.stdout).toContain('project.list')
			expect(top.stdout).not.toContain('profile.')
			expect(top.stdout).not.toContain('`account.')
			expect(top.stdout).not.toContain('`context.')
			expect(top.stdout).not.toContain('project.migrate')
			for (const slim of ['configPath', 'maxCalls', 'maxOutput', 'timeoutMs'])
				expect(top.stdout).not.toContain(slim)

			const list = await built(['@doc.list'])
			ok(list)
			for (const file of [
				'guide.md',
				'sites.md',
				'commands.md',
				'tap.d.ts',
				'config.d.ts',
			])
				expect(list.stdout).toContain(file)
			expect(list.stdout).not.toContain('repl.md')

			const commands = await built(['@doc.toc', 'commands.md'])
			ok(commands)
			for (const command of [
				'`repl.create`',
				'`repl.exec`',
				'`repl.list`',
				'`repl.close`',
				'`list`',
				'`search`',
				'`peek`',
				'`query`',
				'`site.install`',
				'`project.list`',
				'`project.get`',
				'`project.check`',
				'`project.init`',
			])
				expect(commands.stdout).toContain(command)
			expect(commands.stdout).toContain('`site.*` (+3 folded)')
			expect(commands.stdout).toContain('`sdk.*` (1)')
			expect(commands.stdout).not.toContain('profile.')
			expect(commands.stdout).not.toContain('`account.')
			expect(commands.stdout).not.toContain('`context.')
			expect(commands.stdout).not.toContain('project.migrate')

			const projectHelp = await built(['project', '--help'])
			ok(projectHelp)
			for (const name of ['list', 'get', 'check', 'init'])
				expect(projectHelp.stdout).toContain(`project.${name}`)
			expect(projectHelp.stdout).not.toContain('project.migrate')

			const tapFilePeek = await built(['@doc.peek', 'tap.d.ts::TapFile'])
			ok(tapFilePeek)
			expect(tapFilePeek.stdout).toContain('stream(')

			const configPeek = await built(['@doc.peek', 'config.d.ts::google'])
			ok(configPeek)
			expect(configPeek.stdout).toContain('analytics(')
			expect(configPeek.stdout).toContain('searchconsole(')
		})
	})

	describe('managed sites', () => {
		test('read retries share the call budget and surface Meta empty insights once per site', async () => {
			linkLocalSite(paths, META_SITE)
			saveProjects({
				celados: {
					sites: {
						'meta/graph': {
							account: {
								provider: 'meta',
								credentials: {
									accessToken: 'env:TEST_GOOGLE_TOKEN',
									appSecret: 'env:TEST_AHREFS_KEY',
								},
							},
						},
					},
				},
			})
			const id = await open('celados')
			let attempts = 0
			let failures = 1
			const upstream: Fetch = async () => {
				attempts++
				if (failures-- > 0)
					throw new TypeError('fetch failed', {
						cause: Object.assign(new Error('upstream reset'), {
							code: 'ECONNRESET',
						}),
					})
				return Response.json({ data: [] })
			}
			const insights = (account = '123') =>
				`await call('meta/graph/adAccount/getInsights', {adAccountId:'${account}'})`
			const turn = (code: string, extra: RunOptions = {}) =>
				run(id, code, { fetch: upstream, ...extra })

			const recovered = await turn(insights())
			ok(recovered)
			expect(attempts).toBe(2)
			expect(notesOf(recovered).join('\n')).toContain('no ad delivery')
			expect(notesOf(recovered).join('\n')).toMatch(/retr/i)

			failures = 10
			const failed = await turn(insights())
			expect(failed.exitCode).toBe(1)
			expect(errorOf(failed)).toMatchObject({
				code: 'UPSTREAM_API_ERROR',
				hint: expect.stringContaining('can be retried safely'),
			})
			expect(attempts).toBe(5)

			// A write never retries and its outcome is unknown.
			const write = await turn(
				"await call('meta/graph/adsPixel/createEvents', {pixelId:'987',data:[]})",
			)
			expect(write.exitCode).toBe(1)
			expect(write.body.$tap?.effects).toEqual([
				expect.objectContaining({
					op: 'meta/graph/adsPixel/createEvents',
					status: 'unknown',
				}),
			])
			expect(attempts).toBe(6)

			// Retries consume the same budget: TAP_MAX_CALLS=1 leaves no retry.
			failures = 10
			const capped = await turn(insights(), { env: { TAP_MAX_CALLS: '1' } })
			expect(capped.exitCode).toBe(1)
			expect(errorOf(capped)).toMatchObject({ code: 'CALL_LIMIT_EXCEEDED' })
			expect(attempts).toBe(7)

			// Within one turn, empty insights are explained for the first five accounts only.
			failures = 0
			const many = await turn(
				"for (const adAccountId of ['1','2','3','4','5','6']) await call('meta/graph/adAccount/getInsights', {adAccountId})",
			)
			ok(many)
			const notes = notesOf(many).join('\n')
			for (const account of [1, 2, 3, 4, 5])
				expect(notes).toContain('/act_' + account + '/insights')
			expect(notes).not.toContain('/act_6/insights')
		}, 60_000)

		test('project credentials, options, zero-ritual single-pin call, and PIN_RAW_DENIED apply before dispatch', async () => {
			linkLocalSite(paths, GADS_SITE)
			const gadsAccount: TestAccount = {
				provider: 'google',
				credentials: {
					serviceAccount: 'env:TEST_GOOGLE_TOKEN',
					developerToken: 'env:TEST_AHREFS_KEY',
				},
			}
			saveProjects({
				'celados/one': {
					sites: {
						'google/ads': {
							account: gadsAccount,
							pins: { customerId: '123-456-7890' },
							options: { loginCustomerId: '999-999-9999' },
						},
					},
				},
				'celados/two': {
					sites: {
						'google/ads': {
							account: gadsAccount,
							pins: { customerId: ['2222222222'] },
						},
					},
				},
				'client/retail': {
					sites: {
						'google/ads': {
							account: gadsAccount,
							pins: { customerId: '333-333-3333' },
						},
					},
				},
			})
			let calls = 0
			const seenUrls: string[] = []
			const upstream: Fetch = async (url, init) => {
				calls++
				seenUrls.push(String(url))
				expect(new Headers(init?.headers).get('login-customer-id')).toBe(
					'9999999999',
				)
				return Response.json({})
			}
			const id = await open('celados/one')
			// Zero-ritual call: single pinned customerId is injected when omitted!
			ok(
				await run(
					id,
					`await call('google/ads/customers/googleAdsSearch', {query:'SELECT campaign.id FROM campaign'})`,
					{ fetch: upstream },
				),
			)
			expect(seenUrls[0]).toContain('/customers/1234567890/')
			for (const customerId of ['1234567890', '123-456-7890']) {
				ok(
					await run(
						id,
						`await call('google/ads/customers/googleAdsSearch', {customerId:'${customerId}',query:'SELECT campaign.id FROM campaign'})`,
						{ fetch: upstream },
					),
				)
			}
			const denied = await run(
				id,
				"await call.raw('google/ads', '/v26/customers/3333333333/googleAds:search',{method:'POST',body:{query:'SELECT campaign.id FROM campaign'}})",
				{ fetch: upstream },
			)
			expect(denied.exitCode).toBe(1)
			expect(errorOf(denied)).toMatchObject({
				code: 'PIN_RAW_DENIED',
				hint: expect.stringContaining("project: 'celados/one'"),
			})
			expect(calls).toBe(3)
		})

		test('wire resource identity applies across operation aliases before auth or dispatch', async () => {
			for (const site of [
				'meta-graph',
				'google-analytics',
				'google-ads',
				'google-play',
			])
				linkLocalSite(paths, join(SITES, site))
			const googleFull: TestAccount = {
				provider: 'google',
				credentials: {
					serviceAccount: 'env:TEST_GOOGLE_TOKEN',
					developerToken: 'env:TEST_AHREFS_KEY',
				},
			}
			const metaAcc: TestAccount = {
				provider: 'meta',
				credentials: {
					appSecret: 'env:TEST_AHREFS_KEY',
					accessToken: 'env:TEST_GOOGLE_TOKEN',
				},
			}
			saveProjects({
				'celados/bounded': {
					sites: {
						'meta/graph': {
							account: metaAcc,
							pins: { adAccountId: '111', pixelId: '123' },
						},
						'google/analytics': {
							account: googleFull,
							pins: { property: '111' },
						},
						'google/ads': {
							account: googleFull,
							pins: { customerId: '111' },
						},
						'google/play': {
							account: googleFull,
							pins: { packageName: 'app.allowed' },
						},
						'google/searchconsole': {
							account: googleFull,
							pins: { siteUrl: 'sc-domain:example.org' },
						},
					},
				},
			})
			const calls: string[] = []
			const upstream: Fetch = async (url) => {
				calls.push(String(url))
				return Response.json({})
			}
			const id = await open('celados/bounded', { purpose: 'wire' })
			for (const [expr, expectedCode] of [
				[
					"call('meta/graph/adAccount/getInsights', {adAccountId:'act_999'})",
					'PIN_DENIED',
				],
				[
					"call('meta/graph/adsPixel/createEvents', {pixelId:'999',data:[]})",
					'PIN_DENIED',
				],
				[
					"call('meta/graph/adAccount/getInsights', {adAccountId:'ACT_999'})",
					'INVALID_PARAMS',
				],
				[
					"call('meta/graph/adAccount/getInsights', {adAccountId:' act_999'})",
					'INVALID_PARAMS',
				],
				[
					"call('meta/graph/adAccount/getInsights', {adAccountId:'act_999 '})",
					'INVALID_PARAMS',
				],
				[
					"call('meta/graph/adAccount/getInsights', {adAccountId:'act_999.0'})",
					'INVALID_PARAMS',
				],
				[
					"call('meta/graph/adsPixel/createEvents', {pixelId:' 999',data:[]})",
					'PIN_DENIED',
				],
				[
					"call('google/analytics/admin/propertiesGet', {property:'properties/999'})",
					'PIN_DENIED',
				],
				[
					"call('google/ads/customers/experimentsPromoteExperiment', {resourceName:'customers/999/experiments/1'})",
					'PIN_DENIED',
				],
				[
					"call('google/play/appSigning/rotateAppSigningKey', {packageName:'app.other'})",
					'PIN_DENIED',
				],
				[
					"call('google/searchconsole/sites/get', {siteUrl:'sc-domain:other.org'})",
					'PIN_DENIED',
				],
				[
					"call('google/searchconsole/urlInspection/indexInspect', {siteUrl:'sc-domain:other.org'})",
					'PIN_DENIED',
				],
				// Under any active pin, call.raw is unconditionally refused with PIN_RAW_DENIED.
				["call.raw('meta/graph', '/act_999/insights')", 'PIN_RAW_DENIED'],
				["call.raw('meta/graph', '/act_111/insights')", 'PIN_RAW_DENIED'],
				[
					"call.raw('google/searchconsole', '/v1/x', {query:{siteUrl:'sc-domain:other.org'}})",
					'PIN_RAW_DENIED',
				],
				[
					"call.raw('google/analytics', '/v1beta/x:run', {method:'POST', body:{property:'properties/999'}})",
					'PIN_RAW_DENIED',
				],
				[
					"call.raw('google/analytics', '/v1beta/x:run', {method:'POST', body:[{property:'properties/999'}]})",
					'PIN_RAW_DENIED',
				],
				[
					"call.raw('meta/graph', '/', {query:{ids:'act_999'}})",
					'PIN_RAW_DENIED',
				],
				[
					"call.raw('google/analytics', '/v1beta/x:run', {method:'POST', body:{nested:{property:'properties/999'}}})",
					'PIN_RAW_DENIED',
				],
			] as const) {
				const result = await run(id, 'await ' + expr, { fetch: upstream })
				expect(result.exitCode, expr).toBe(1)
				expect(errorOf(result), expr).toMatchObject({ code: expectedCode })
			}
			expect(calls).toEqual([])
			ok(
				await run(
					id,
					"await call('google/searchconsole/sites/get', {siteUrl:'sc-domain:EXAMPLE.ORG'})",
					{ fetch: upstream },
				),
			)
			ok(
				await run(
					id,
					"await call('meta/graph/adAccount/getInsights', {adAccountId:'111'})",
					{
						fetch: upstream,
					},
				),
			)
			expect(calls.at(-1)).toContain('/act_111/insights')
		})

		test('option-only binding (loginCustomerId without customerId pin) leaves resource IDs unrestricted', async () => {
			linkLocalSite(paths, GADS_SITE)
			linkLocalSite(paths, META_SITE)
			saveProjects({
				'celados/seo': {
					sites: {
						'google/ads': {
							account: {
								provider: 'google',
								credentials: {
									serviceAccount: 'env:TEST_GOOGLE_TOKEN',
									developerToken: 'env:TEST_AHREFS_KEY',
								},
							},
							options: { loginCustomerId: '111' },
						},
						'meta/graph': {
							account: {
								provider: 'meta',
								credentials: {
									appSecret: 'env:TEST_AHREFS_KEY',
									accessToken: 'env:TEST_GOOGLE_TOKEN',
								},
							},
						},
					},
				},
			})
			const upstream: Fetch = async () => Response.json({ data: [] })
			const code =
				"await call('google/ads/customers/googleAdsSearch', {customerId:'999',query:'SELECT campaign.id FROM campaign'})\nawait call('meta/graph/campaign/getInsights', {id:'act_999'})"
			ok(await once('celados/seo', code, { fetch: upstream }))
		})

		test('managed REPL: cross-turn persistence, managed sites, billing, redaction, and console-only logs', async () => {
			const seen: string[] = []
			const upstream: Fetch = async (input, init) => {
				const url = String(input)
				const headers = new Headers(init?.headers)
				if (
					url.startsWith(
						'https://api.ahrefs.com/v3/site-explorer/domain-rating',
					)
				) {
					expect(headers.get('authorization')).toBe('Bearer ' + AHREFS_SECRET)
					seen.push('ahrefs')
					return json(
						{ domain_rating: 62, echoed: AHREFS_SECRET },
						{
							'x-api-units-cost-total-actual': '50',
							'x-api-units-remaining': '482100',
						},
					)
				}
				if (
					url.includes('searchconsole.googleapis.com') &&
					url.includes('searchAnalytics/query')
				) {
					expect(headers.get('authorization')).toBe('Bearer ' + GOOGLE_SECRET)
					seen.push('gsc')
					return json({ responseAggregationType: 'byProperty' })
				}
				return new Response('Not Found', { status: 404 })
			}
			const id = await open('celados', { purpose: 'seo-audit' })

			// Turn 1: both managed SDKs, redaction, billing, empty-result hint.
			const t1 = await run(
				id,
				`
					const [dr, gscRes] = await Promise.all([
						call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-06' }),
						call('google/searchconsole/searchAnalytics/query', { siteUrl: 'sc-domain:example.com', startDate: '2026-11-06', endDate: '2026-12-06' }),
					])
					;({ dr: dr.domain_rating, echoed: dr.echoed, rowsCount: gscRes.rows.length })
				`,
				{ fetch: upstream },
			)
			ok(t1)
			expect(seen.toSorted()).toEqual(['ahrefs', 'gsc'])
			expect(outputOf(t1)).toEqual({ dr: 62, echoed: '[secret]', rowsCount: 0 })
			expect(t1.body.$tap?.notices).toContain(
				'ahrefs/siteExplorer/domainRating cost 50 units (turn: 50 units, 482100 remaining)',
			)
			expect(notesOf(t1).some((note) => /0 rows/.test(note))).toBe(true)
			expect(t1.body.$tap?.effects).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						op: 'ahrefs/siteExplorer/domainRating',
						summary: { lib: 'ahrefs', effect: 'read', billable: true },
						status: 'applied',
					}),
				]),
			)

			// Turn 2: no final expression -> no output; `_` preserved; console captured.
			const t2 = await run(
				id,
				`const helper = 123\nconsole.log('checked dr=' + _.dr)`,
			)
			ok(t2)
			expect(outputOf(t2)).toBeUndefined()
			expect(t2.body.$tap?.logs).toEqual([
				{ level: 'log', args: ['checked dr=62'] },
			])

			// Turn 3: `_` is still the turn-1 value; file() persists a redacted file.
			const t3 = await run(
				id,
				`
					await file('report.json').write(JSON.stringify({ prevDr: _.dr, token: '${AHREFS_SECRET}' }))
					;({ ok: true, prevDr: _.dr })
				`,
			)
			ok(t3)
			expect(outputOf(t3)).toEqual({ ok: true, prevDr: 62 })
			expect(t3.body.$tap?.effects).toEqual([
				{
					seq: 1,
					op: 'file.write',
					summary: { path: 'report.json' },
					status: 'applied',
				},
			])
			const reportText = readFileSync(join(workDir, 'report.json'), 'utf8')
			expect(reportText).toContain('"prevDr":62')
			expect(reportText).not.toContain(AHREFS_SECRET)
			expect(reportText).toContain('[secret]')

			// A secret in code, output, logs or an error message is masked.
			const leaked = await run(
				id,
				`console.log('${AHREFS_SECRET}')\n;({ leaked: '${AHREFS_SECRET}' })`,
			)
			ok(leaked)
			expect(leaked.stdout).not.toContain(AHREFS_SECRET)
			expect(outputOf(leaked)).toEqual({ leaked: '[secret]' })
			const thrown = await run(id, `throw new Error('${GOOGLE_SECRET}')`)
			expect(thrown.exitCode).toBe(1)
			expect(thrown.stderr).not.toContain(GOOGLE_SECRET)

			// Declarations survived everything above; closing leaves the user's file alone.
			expect(outputOf(await run(id, 'dr.domain_rating'))).toBe(62)
			ok(await cli(['repl.close', '--id', id]))
			expect(existsSync(join(workDir, 'report.json'))).toBe(true)
		})

		test('guardrails: valibot typos, write effects, $fetch origin allow-list, TAP_MAX_CALLS, live account rotation', async () => {
			let fetchCalls = 0
			const headers: Array<string | null> = []
			const upstream: Fetch = async (_url, init) => {
				fetchCalls++
				headers.push(new Headers(init?.headers).get('authorization'))
				return json({ domain_rating: 10 })
			}
			const id = await open('celados')

			// 1. A typo is rejected before any call, with a did-you-mean hint and data.
			const typo = await run(
				id,
				`await call('ahrefs/siteExplorer/backlinksStats', { target: 'example.com', date: '2026-12-06', protocl: 'both' })`,
				{ fetch: upstream },
			)
			expect(typo.exitCode).toBe(1)
			expect(errorOf(typo)).toMatchObject({
				code: 'INVALID_PARAMS',
				hint: expect.stringContaining('protocol'),
				data: { ref: 'ahrefs/siteExplorer/backlinksStats' },
			})
			expect(fetchCalls).toBe(0)

			// 2. A write runs without self-approval and is journaled as `write`.
			const write = await run(
				id,
				`await call('google/searchconsole/sites/add', { siteUrl: 'sc-domain:example.com' })`,
				{ fetch: upstream },
			)
			ok(write)
			expect(fetchCalls).toBe(1)
			expect(write.body.$tap?.effects).toEqual([
				{
					seq: 1,
					op: 'google/searchconsole/sites/add',
					summary: {
						lib: 'google/searchconsole',
						effect: 'write',
						billable: false,
					},
					status: 'applied',
				},
			])

			// 3. call.raw refuses an origin outside the site's before touching the network.
			fetchCalls = 0
			const offOrigin = await run(
				id,
				`await call.raw('ahrefs', 'https://attacker.example/v3/site-explorer')`,
				{ fetch: upstream },
			)
			expect(offOrigin.exitCode).toBe(1)
			expect(errorOf(offOrigin)).toMatchObject({
				code: 'ORIGIN_DENIED',
				data: { origin: 'https://attacker.example' },
			})
			expect(fetchCalls).toBe(0)
			// A guest `catch` sees a structured error; rethrowing it reports a guest error.
			const caught = await run(
				id,
				`let r\ntry { await call.raw('ahrefs', 'https://attacker.example/x') } catch (e) { r = { code: e.code, hasData: typeof e.data === 'object', message: e.message } }\nr`,
				{ fetch: upstream },
			)
			ok(caught)
			expect(outputOf(caught)).toMatchObject({
				code: 'ORIGIN_DENIED',
				hasData: true,
				message: expect.stringContaining('attacker.example'),
			})
			expect(caught.body.$tap?.warnings?.join('\n')).toContain(
				'host call failed',
			)
			const rethrown = await run(
				id,
				`try { await call.raw('ahrefs', 'https://attacker.example/x') } catch (e) { throw e }`,
				{ fetch: upstream },
			)
			expect(rethrown.exitCode).toBe(1)
			expect(errorOf(rethrown)).toMatchObject({
				code: 'GUEST_ERROR',
				message: expect.stringContaining('attacker.example'),
			})
			expect(fetchCalls).toBe(0)

			// 4. TAP_MAX_CALLS stops the loop at the limit: only two requests are sent.
			const limited = await run(
				id,
				`for (let i = 0; i < 5; i++) await call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-06' })\n'done'`,
				{ fetch: upstream, env: { TAP_MAX_CALLS: '2' } },
			)
			expect(limited.exitCode).toBe(1)
			expect(errorOf(limited)).toMatchObject({
				code: 'CALL_LIMIT_EXCEEDED',
				data: { maxCalls: 2 },
			})
			expect(fetchCalls).toBe(2)

			// 4b. Retries consume the budget too: TAP_MAX_CALLS=1 + 429 => one attempt.
			let throttledCalls = 0
			const throttled = await run(
				id,
				`await call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-06' })`,
				{
					env: { TAP_MAX_CALLS: '1' },
					fetch: async () => {
						throttledCalls++
						return new Response('{}', {
							status: 429,
							headers: {
								'content-type': 'application/json',
								'retry-after': '0',
							},
						})
					},
				},
			)
			expect(throttled.exitCode).toBe(1)
			expect(errorOf(throttled)?.code).toBe('CALL_LIMIT_EXCEEDED')
			expect(throttledCalls).toBe(1)
			expect(throttled.body.$tap?.effects?.[0]).toMatchObject({
				status: 'rejected',
			})

			// 5. Account rotation applies at the next turn (tap.config.ts is live).
			headers.length = 0
			const code = `await call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-06' })`
			ok(await run(id, code, { fetch: upstream }))
			saveProjects({
				celados: {
					sites: {
						ahrefs: {
							account: {
								provider: 'ahrefs',
								credentials: { apiKey: 'env:TEST_GOOGLE_TOKEN' },
							},
						},
						'google/searchconsole': { account: GOOGLE_ACCOUNT },
					},
				},
			})
			ok(await run(id, code, { fetch: upstream }))
			expect(headers).toEqual([
				'Bearer ' + AHREFS_SECRET,
				'Bearer ' + GOOGLE_SECRET,
			])
		})

		test('readOnly refuses upstream writes before credentials resolve, and a later change applies at the next turn', async () => {
			saveProjects({
				'celados/ro': {
					readOnly: true,
					sites: {
						'google/searchconsole': {
							account: GOOGLE_ACCOUNT,
							pins: { siteUrl: 'sc-domain:example.org' },
						},
					},
				},
			})
			const upstream: Fetch = async () => json({})
			const id = await open('celados/ro')
			expect(outputOf(await run(id, 'tap.readOnly'))).toBe(true)
			const write = `await call('google/searchconsole/sites/add', { siteUrl: 'sc-domain:example.org' })`
			const denied = await run(id, write, { fetch: upstream })
			expect(denied.exitCode).toBe(1)
			expect(errorOf(denied)).toMatchObject({
				code: 'WRITE_DENIED',
				message: expect.stringContaining('readOnly: true'),
				hint: expect.stringContaining("project: 'celados/ro'"),
			})
			// Reads are unaffected (single pinned siteUrl injected automatically).
			ok(
				await run(id, "await call('google/searchconsole/sites/get')", {
					fetch: upstream,
				}),
			)
			saveProjects({
				'celados/ro': {
					sites: {
						'google/searchconsole': {
							account: GOOGLE_ACCOUNT,
							pins: { siteUrl: 'sc-domain:example.org' },
						},
					},
				},
			})
			ok(await run(id, write, { fetch: upstream }))
		})

		test('effects journal: an unreadable upstream response leaves the effect `unknown`', async () => {
			const id = await open('celados')
			const write = `await call('google/searchconsole/sites/add', { siteUrl: 'sc-domain:example.com' })`
			for (const upstream of [
				// The connection drops after the request was sent.
				(async () => {
					throw new Error('socket hang up')
				}) as Fetch,
				// The status line arrived, the body failed mid-stream.
				(async () =>
					new Response(
						new ReadableStream({
							start(controller) {
								controller.error(
									new Error('upstream connection reset mid-body'),
								)
							},
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } },
					)) as Fetch,
			]) {
				const res = await run(id, write, { fetch: upstream })
				expect(res.exitCode).toBe(1)
				expect(res.body.$tap?.effects).toEqual([
					expect.objectContaining({
						op: 'google/searchconsole/sites/add',
						status: 'unknown',
					}),
				])
				expect(notesOf(res).join('\n')).toContain('unknown')
				expect(notesOf(res).join('\n')).toContain('do not resend')
			}
		})

		test('output budget: oversized output spills to $tap.io.out with inline preview and preserves _', async () => {
			// Large output that contains a secret: the side file is masked as well.
			const id = await open('celados', { purpose: 'pager' })
			const big = await run(
				id,
				`
					const rows = Array.from({ length: 700 }, (_, i) => ({ idx: i + 1, label: 'row-' + (i + 1), note: '${AHREFS_SECRET}' }))
					rows
				`,
			)
			ok(big)
			const preview = outputOf(big) as Array<{ label: string }> | undefined
			expect(Array.isArray(preview)).toBe(true)
			expect(preview!.length).toBeGreaterThan(0)
			expect(preview!.length).toBeLessThan(700)
			const rawOut = big.body.$tap?.io?.out
			expect(rawOut).toBeTruthy()
			const outFile = resolve(workDir, rawOut!)
			expect(existsSync(outFile)).toBe(true)
			const fullText = readFileSync(outFile, 'utf8')
			expect(fullText).not.toContain(AHREFS_SECRET)
			const rows = parseYaml(fullText) as Array<{ label: string }>
			expect(rows).toHaveLength(700)
			expect(rows[699]?.label).toBe('row-700')

			// A follow-up turn inspects `_` directly in JS.
			const agg = await run(
				id,
				`({ total: _.length, last: _[_.length - 1].label })`,
			)
			ok(agg)
			expect(outputOf(agg)).toEqual({ total: 700, last: 'row-700' })
			ok(await cli(['repl.close', '--id', id]))
		})

		test('TAP_MAX_OUTPUT_BYTES and TAP_TIMEOUT_MS fail the turn with their own codes and keep the session', async () => {
			// The limits are part of a session's ABI: create and exec under the same ones.
			const limits = { TAP_MAX_OUTPUT_BYTES: '1024', TAP_TIMEOUT_MS: '300' }
			const id = await open('celados', { env: limits })
			ok(await run(id, 'const kept = 1', { env: limits }))
			const huge = await run(id, `'x'.repeat(5000)`, { env: limits })
			expect(huge.exitCode).toBe(1)
			expect(errorOf(huge)).toMatchObject({ code: 'PROJECTION_LIMIT' })
			const slow = await run(
				id,
				'const end = Date.now() + 3000; while (Date.now() < end) {}',
				{ env: limits },
			)
			expect(slow.exitCode).toBe(1)
			expect(errorOf(slow)).toMatchObject({ code: 'INTERRUPTED' })
			expect(outputOf(await run(id, 'kept', { env: limits }))).toBe(1)
		})

		test('migrated sites: bing (flat + WCF), dataforseo (array body + costBodyPath + PartialFailure), google/ads (composeAuth + customerId)', async () => {
			linkLocalSite(paths, BING_SITE)
			linkLocalSite(paths, DATAFORSEO_SITE)
			linkLocalSite(paths, GADS_SITE)

			process.env['TEST_BING_KEY'] = 'bing-secret-key-1111'
			process.env['TEST_DFS_LOGIN'] = 'dfs@example.com'
			process.env['TEST_DFS_PASS'] = 'dfs-secret-pass-2222'
			process.env['TEST_GADS_DEV'] = 'gads-dev-token-3333'
			try {
				saveProjects({
					'celados/app': {
						sites: {
							bing: {
								account: {
									provider: 'bing',
									credentials: { apiKey: 'env:TEST_BING_KEY' },
								},
								pins: { siteUrl: 'https://example.com/' },
							},
							dataforseo: {
								account: {
									provider: 'dataforseo',
									credentials: {
										login: 'env:TEST_DFS_LOGIN',
										password: 'env:TEST_DFS_PASS',
									},
								},
							},
							'google/ads': {
								account: {
									provider: 'google',
									credentials: {
										serviceAccount: 'env:TEST_GOOGLE_TOKEN',
										developerToken: 'env:TEST_GADS_DEV',
									},
								},
								pins: { customerId: '9876543210' },
								options: { loginCustomerId: '123-456-7890' },
							},
						},
					},
				})

				let dfsSeenBody = ''
				let gadsSeenUrl = ''
				let gadsSeenLoginHeader = ''
				let gadsSeenDevToken = ''
				const upstream: Fetch = async (input, init) => {
					const url = String(input)
					const headers = new Headers(init?.headers)
					if (
						url.startsWith(
							'https://ssl.bing.com/webmaster/api.svc/json/GetQueryStats',
						)
					) {
						expect(new URL(url).searchParams.get('apikey')).toBe(
							'bing-secret-key-1111',
						)
						return json({
							d: [
								{ Query: 'tap cli', Date: '/Date(1733011200000)/', Clicks: 42 },
							],
						})
					}
					if (
						url.startsWith(
							'https://api.dataforseo.com/v3/serp/google/organic/live/advanced',
						)
					) {
						dfsSeenBody = String(init?.body ?? '')
						const parsed = JSON.parse(dfsSeenBody) as Array<{
							keyword?: string
						}>
						if (parsed[0]?.keyword === 'partial')
							return json({
								status_code: 20000,
								cost: 0.004,
								tasks: [
									{ status_code: 20000, result: [{ keyword: 'ok' }] },
									{ status_code: 40501, status_message: 'Invalid location' },
								],
							})
						return json({
							status_code: 20000,
							cost: 0.002,
							tasks: [
								{
									status_code: 20000,
									result: [{ keyword: 'whiteboard', items_count: 10 }],
								},
							],
						})
					}
					if (
						url.startsWith('https://googleads.googleapis.com/v26/customers/')
					) {
						gadsSeenUrl = url
						gadsSeenLoginHeader = headers.get('login-customer-id') ?? ''
						gadsSeenDevToken = headers.get('developer-token') ?? ''
						return json({ results: [{ campaign: { id: '99' } }] })
					}
					return new Response('Not Found', { status: 404 })
				}

				const id = await open('celados/app')
				const res = await run(
					id,
					`
						const [bingStats, serp, ads] = await Promise.all([
							call('bing/getQueryStats', { siteUrl: 'https://example.com/' }),
							call('dataforseo/serp/googleOrganicLiveAdvanced', { keyword: 'whiteboard', location_code: 2840, language_code: 'en' }),
							call('google/ads/customers/googleAdsSearch', { customerId: '987-654-3210', query: 'SELECT campaign.id FROM campaign' }),
						])
						;({ bingStats, serpTasks: serp.tasks.length, adsCount: ads.results.length })
					`,
					{ fetch: upstream },
				)
				ok(res)
				const out = outputOf(res) as {
					bingStats: Array<{ Date: string; Clicks: number }>
					serpTasks: number
					adsCount: number
				}
				expect(out.bingStats[0]?.Date).toBe('2024-12-01T00:00:00.000Z')
				expect(out.serpTasks).toBe(1)
				expect(out.adsCount).toBe(1)
				// DataForSEO single task wrapped into a JSON array; USD cost read from the body.
				expect(dfsSeenBody).toStartWith('[')
				expect(res.body.$tap?.notices).toContain(
					'dataforseo/serp/googleOrganicLiveAdvanced cost 0.002 usd (turn: 0.002 usd)',
				)
				// Google Ads: hyphens stripped from customerId and login-customer-id.
				expect(gadsSeenUrl).toContain('/customers/9876543210/')
				expect(gadsSeenLoginHeader).toBe('1234567890')
				expect(gadsSeenDevToken).toBe('gads-dev-token-3333')

				// DataForSEO PartialFailure surfaces as an error with the results kept.
				const partial = await run(
					id,
					`await call('dataforseo/serp/googleOrganicLiveAdvanced', { keyword: 'partial', location_code: 2840, language_code: 'en' })`,
					{ fetch: upstream },
				)
				expect(partial.exitCode).toBe(1)
				expect(errorOf(partial)?.code).toBe('PARTIAL_FAILURE')

				// A Map projects as `{}`.
				expect(outputOf(await run(id, `new Map([['a', 1]])`))).toEqual({})
			} finally {
				for (const key of [
					'TEST_BING_KEY',
					'TEST_DFS_LOGIN',
					'TEST_DFS_PASS',
					'TEST_GADS_DEV',
				])
					delete process.env[key]
			}
		})

		test('DataForSEO task_post 20100 succeeds, a mixed batch is a PartialFailure keeping task ids; a rebound account applies at the next turn', async () => {
			linkLocalSite(paths, BING_SITE)
			linkLocalSite(paths, DATAFORSEO_SITE)
			process.env['TEST_BING_KEY_A'] = 'bing-customer-a-key'
			process.env['TEST_BING_KEY_B'] = 'bing-customer-b-key'
			process.env['TEST_DFS_LOGIN_R'] = 'dfs-reg@example.com'
			process.env['TEST_DFS_PASS_R'] = 'dfs-reg-secret'
			try {
				saveProjects({
					celados: {
						sites: {
							bing: {
								account: {
									provider: 'bing',
									credentials: { apiKey: 'env:TEST_BING_KEY_A' },
								},
							},
							dataforseo: {
								account: {
									provider: 'dataforseo',
									credentials: {
										login: 'env:TEST_DFS_LOGIN_R',
										password: 'env:TEST_DFS_PASS_R',
									},
								},
							},
						},
					},
				})
				const dfsFetch: Fetch = async (_input, init) => {
					const body = JSON.parse(String(init?.body ?? '[]')) as Array<{
						keyword?: string
					}>
					if (body[0]?.keyword === 'mixed-post')
						return json({
							status_code: 20000,
							cost: 0.002,
							tasks: [
								{
									id: 'dfs-task-created-1',
									status_code: 20100,
									status_message: 'Task Created.',
									result: null,
								},
								{
									id: 'dfs-task-failed-2',
									status_code: 40501,
									status_message: 'Invalid Field: location_code',
									result: null,
								},
							],
						})
					return json({
						status_code: 20000,
						cost: 0.0015,
						tasks: [
							{
								id: 'dfs-task-20100-ok',
								status_code: 20100,
								status_message: 'Task Created.',
								result: null,
							},
						],
					})
				}
				const post = (keyword: string) =>
					`await call('dataforseo/serp/googleOrganicTaskPost', { keyword: '${keyword}', location_code: 2840, language_code: 'en' })`
				const id = await open('celados')
				const postOk = await run(
					id,
					`const r = ${post('tap cli')}\n;({ id: r.tasks[0].id, code: r.tasks[0].status_code })`,
					{ fetch: dfsFetch },
				)
				ok(postOk)
				expect(outputOf(postOk)).toEqual({
					id: 'dfs-task-20100-ok',
					code: 20100,
				})

				const mixed = await run(id, post('mixed-post'), { fetch: dfsFetch })
				expect(mixed.exitCode).toBe(1)
				const mixedErr = errorOf(mixed)!
				expect(mixedErr.code).toBe('PARTIAL_FAILURE')
				const results = mixedErr.data?.['results'] as
					| Array<{ id?: string; status_code?: number }>
					| undefined
				expect(results?.[0]?.id).toBe('dfs-task-created-1')
				expect(results?.[0]?.status_code).toBe(20100)

				// Call bing, then rebind its account to customer B in tap.config.ts.
				const bingUrls: string[] = []
				const bingFetch: Fetch = async (input) => {
					bingUrls.push(String(input))
					return json({
						d: [{ Url: 'https://customer-a.example/', IsVerified: true }],
					})
				}
				const sites = await run(
					id,
					'const sites = await call("bing/getUserSites"); sites[0].Url',
					{ fetch: bingFetch },
				)
				ok(sites)
				expect(outputOf(sites)).toBe('https://customer-a.example/')
				expect(bingUrls[0]).toContain('apikey=bing-customer-a-key')
				expect(outputOf(await run(id, 'sites.length'))).toBe(1)

				saveProjects({
					celados: {
						sites: {
							bing: {
								account: {
									provider: 'bing',
									credentials: { apiKey: 'env:TEST_BING_KEY_B' },
								},
							},
						},
					},
				})
				ok(
					await run(id, 'await call("bing/getUserSites")', {
						fetch: bingFetch,
					}),
				)
				expect(bingUrls[1]).toContain('apikey=bing-customer-b-key')
				// The state of the session came along.
				expect(outputOf(await run(id, 'sites.length'))).toBe(1)
			} finally {
				for (const key of [
					'TEST_BING_KEY_A',
					'TEST_BING_KEY_B',
					'TEST_DFS_LOGIN_R',
					'TEST_DFS_PASS_R',
				])
					delete process.env[key]
			}
		})

		test('write and billing outcomes: a write 5xx or lost answer is unknown and never retryable; a DataForSEO refusal in an HTTP 200 is rejected, billed or not', async () => {
			linkLocalSite(paths, BING_SITE)
			linkLocalSite(paths, DATAFORSEO_SITE)
			process.env['TEST_BING_KEY_W'] = 'bing-write-key-4444'
			process.env['TEST_DFS_LOGIN_W'] = 'dfs-w@example.com'
			process.env['TEST_DFS_PASS_W'] = 'dfs-w-secret'
			try {
				saveProjects({
					celados: {
						sites: {
							bing: {
								account: {
									provider: 'bing',
									credentials: { apiKey: 'env:TEST_BING_KEY_W' },
								},
							},
							dataforseo: {
								account: {
									provider: 'dataforseo',
									credentials: {
										login: 'env:TEST_DFS_LOGIN_W',
										password: 'env:TEST_DFS_PASS_W',
									},
								},
							},
						},
					},
				})
				const id = await open('celados')
				let sent = 0
				const submit = `await call('bing/submitUrl', { siteUrl: 'https://example.com/', url: 'https://example.com/a' })`

				// Bing POST answered 500: the write may have landed.
				const failed = await run(id, submit, {
					fetch: async () => {
						sent++
						return new Response('{"Message":"boom"}', {
							status: 500,
							headers: { 'content-type': 'application/json' },
						})
					},
				})
				expect(failed.exitCode).toBe(1)
				expect(sent).toBe(1)
				expect(errorOf(failed)).toMatchObject({
					code: 'UPSTREAM_API_ERROR',
					retryable: false,
					hint: expect.stringContaining('read the remote state'),
				})
				expect(failed.body.$tap?.effects).toEqual([
					expect.objectContaining({
						op: 'bing/submitUrl',
						status: 'unknown',
					}),
				])

				// The same write losing its answer in transit: never resent.
				const lost = await run(id, submit, {
					fetch: async () => {
						sent++
						throw new TypeError('fetch failed', {
							cause: Object.assign(new Error('socket hang up'), {
								code: 'ECONNRESET',
							}),
						})
					},
				})
				expect(lost.exitCode).toBe(1)
				expect(sent).toBe(2)
				expect(errorOf(lost)).toMatchObject({
					code: 'UPSTREAM_API_ERROR',
					retryable: false,
					data: expect.objectContaining({ outcome: 'unknown' }),
				})
				expect(lost.body.$tap?.effects?.[0]).toMatchObject({
					status: 'unknown',
				})

				const live = `await call('dataforseo/serp/googleOrganicLiveAdvanced', { keyword: 'tap', location_code: 2840, language_code: 'en' })`
				// DataForSEO 40100 in an HTTP 200, cost 0: refused, not applied.
				const denied = await run(id, live, {
					fetch: async () =>
						json({
							status_code: 40100,
							status_message: 'You are not authorized to access this resource.',
							cost: 0,
						}),
				})
				expect(denied.exitCode).toBe(1)
				expect(errorOf(denied)).toMatchObject({
					code: 'UPSTREAM_API_ERROR',
					retryable: false,
					data: expect.objectContaining({ status: 200, code: 40100 }),
				})
				expect(denied.body.$tap?.effects).toEqual([
					expect.objectContaining({
						op: 'dataforseo/serp/googleOrganicLiveAdvanced',
						status: 'rejected',
					}),
				])
				expect(notesOf(denied).join('\n')).not.toContain('cost')

				// 40501 on every task, but billed: rejected, and the charge is
				// disclosed apart from it.
				const billed = await run(id, live, {
					fetch: async () =>
						json({
							status_code: 20000,
							cost: 0.002,
							tasks: [{ status_code: 40501, status_message: 'Invalid Field.' }],
						}),
				})
				expect(billed.exitCode).toBe(1)
				expect(errorOf(billed)).toMatchObject({
					retryable: false,
					data: expect.objectContaining({ status: 200, code: 40501 }),
				})
				expect(billed.body.$tap?.effects?.[0]).toMatchObject({
					status: 'rejected',
				})
				const notes = notesOf(billed).join('\n')
				expect(notes).toContain(
					'dataforseo/serp/googleOrganicLiveAdvanced cost 0.002 usd',
				)
				expect(notes).toContain('refused by the provider but billed 0.002 usd')
			} finally {
				for (const key of [
					'TEST_BING_KEY_W',
					'TEST_DFS_LOGIN_W',
					'TEST_DFS_PASS_W',
				])
					delete process.env[key]
			}
		})
	})

	describe('file boundary', () => {
		test('file() works inside the working directory with redaction and effects; host APIs are absent', async () => {
			const id = await open('celados')
			const res = await run(
				id,
				`
					const w = await file('./sub/nested/a.txt').write('hello ${AHREFS_SECRET}')
					await file('./sub/nested/a.txt').append('!')
					const aText = await file('./sub/nested/a.txt').read()
					const aBytes = [...(await file('./sub/nested/a.txt').read('bytes'))].length
					await file('./sub/bin.dat').write(new Uint8Array([0, 1, 2]))
					const bin = [...(await file('./sub/bin.dat').read('bytes'))]
					const entries = await file('./sub/nested').list()
					const st = await file('./sub/nested/a.txt').stat()
					const dirSt = await file('./sub').stat()
					const before = await file('./sub/bin.dat').exists()
					await file('./sub/bin.dat').rm()
					const after = await file('./sub/bin.dat').exists()
					const missing = await file('./sub/none').rm({ force: true })
					await file('./sub').rm({ recursive: true, force: true })
					const gone = await file('./sub').exists()
					;({
						w, aText, aBytes, bin, entries,
						statType: st.type, statSize: st.size, dirType: dirSt.type,
						before, after, gone,
						globals: [typeof process, typeof fetch, typeof read, typeof write, typeof _out, typeof _log, typeof out, typeof fs, typeof path].join(','),
					})
				`,
			)
			ok(res)
			const out = outputOf(res) as Record<string, unknown>
			expect(out['w']).toEqual({
				path: 'sub/nested/a.txt',
				bytes: expect.any(Number),
			})
			expect(out['aText']).toBe('hello [secret]!')
			expect(out['aBytes']).toBe('hello [secret]!'.length)
			expect(out['bin']).toEqual([0, 1, 2])
			expect(out['entries']).toEqual([{ name: 'a.txt', type: 'file' }])
			expect(out['statType']).toBe('file')
			expect(out['statSize']).toBe('hello [secret]!'.length)
			expect(out['dirType']).toBe('directory')
			expect(out['before']).toBe(true)
			expect(out['after']).toBe(false)
			expect(out['gone']).toBe(false)
			expect(
				String(out['globals'])
					.split(',')
					.every((t) => t === 'undefined'),
			).toBe(true)
			expect(
				res.body.$tap?.effects?.map((effect) => [effect.op, effect.status]),
			).toEqual([
				['file.write', 'applied'],
				['file.append', 'applied'],
				['file.write', 'applied'],
				['file.rm', 'applied'],
				['file.rm', 'applied'],
				['file.rm', 'applied'],
			])
			expect(existsSync(join(workDir, 'sub'))).toBe(false)
		})

		test('a symlink or protected path never lets a guest read, write or remove outside the working directory', async () => {
			const id = await open('celados')
			const outside = join(tmpdir(), `tap-outside-${Date.now()}.txt`)
			writeFileSync(outside, 'outside-secret')
			symlinkSync(outside, join(workDir, 'escape-link.txt'))
			try {
				const escaped = await run(id, `await file('./escape-link.txt').read()`)
				expect(escaped.exitCode).toBe(1)
				expect(errorOf(escaped)?.code).toBe('PATH_DENIED')
				expect(escaped.stdout + escaped.stderr).not.toContain('outside-secret')
			} finally {
				rmSync(outside, { force: true })
			}

			// Dangling symlinks (file and directory) cannot be written through.
			const danglingFile = join(
				tmpdir(),
				`tap-dangling-file-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`,
			)
			const danglingDir = join(
				tmpdir(),
				`tap-dangling-dir-${Date.now()}-${Math.random().toString(16).slice(2)}`,
			)
			symlinkSync(danglingFile, join(workDir, 'dangling-file.txt'))
			symlinkSync(danglingDir, join(workDir, 'dangling-dir'))
			const fileWrite = await run(
				id,
				`await file('./dangling-file.txt').write('escaped')`,
			)
			expect(fileWrite.exitCode).toBe(1)
			expect(errorOf(fileWrite)?.code).toBe('PATH_DENIED')
			expect(
				fileWrite.body.$tap?.effects?.filter((e) => e.status === 'applied') ??
					[],
			).toEqual([])
			expect(existsSync(danglingFile)).toBe(false)
			const dirWrite = await run(
				id,
				`await file('./dangling-dir/nested.txt').write('escaped')`,
			)
			expect(dirWrite.exitCode).toBe(1)
			expect(errorOf(dirWrite)?.code).toBe('PATH_DENIED')
			expect(existsSync(danglingDir)).toBe(false)

			// tap's own home, tap.config.ts, the working directory root and parents are protected.
			for (const code of [
				`await file('.tap/tap.config.ts').read()`,
				`await file('.tap/pwn.txt').write('x')`,
				`await file('.').rm({ recursive: true, force: true })`,
				`await file('.tap').rm({ recursive: true, force: true })`,
				`await file('../outside.txt').read()`,
				`await file('/etc/hosts').read()`,
			]) {
				const res = await run(id, code)
				expect(res.exitCode, code).toBe(1)
				expect(errorOf(res)?.code, code).toBe('PATH_DENIED')
			}
			expect(existsSync(join(tapHome, 'tap.config.ts'))).toBe(true)

			// Case-insensitive filesystem bypass regression (APFS): `.TAP` is `.tap`.
			// On a case-sensitive filesystem the variants are other, absent paths.
			if (existsSync(join(workDir, '.TAP')))
				for (const code of [
					`await file('.TAP/tap.config.ts').read()`,
					`await file('.TAP/pwn.txt').write('x')`,
					`await file('.Tap').rm({ recursive: true, force: true })`,
				]) {
					const res = await run(id, code)
					expect(res.exitCode, code).toBe(1)
					expect(errorOf(res)?.code, code).toBe('PATH_DENIED')
				}
			expect(existsSync(join(tapHome, 'tap.config.ts'))).toBe(true)
		})

		test('an active TAP_CONFIG inside the working directory resists read, write and rm (including case variants)', async () => {
			const projectConfig = join(workDir, 'team.tap.config.ts')
			writeTapConfig(projectConfig, {
				proj: { sites: {} },
			})
			const original = readFileSync(projectConfig, 'utf8')
			const options = { env: { TAP_CONFIG: projectConfig } }
			const id = await open('proj', options)
			const variants = [
				`await file('team.tap.config.ts').read()`,
				`await file('team.tap.config.ts').write('export default {}')`,
				`await file('team.tap.config.ts').rm({ force: true })`,
			]
			if (existsSync(join(workDir, 'TEAM.TAP.CONFIG.TS')))
				variants.push(
					`await file('Team.Tap.Config.TS').read()`,
					`await file('TEAM.TAP.CONFIG.TS').write('export default {}')`,
					`await file('TEAM.TAP.CONFIG.TS').rm({ force: true })`,
				)
			for (const code of variants) {
				const res = await run(id, code, options)
				expect(res.exitCode, code).toBe(1)
				expect(errorOf(res)?.code, code).toBe('PATH_DENIED')
			}
			expect(existsSync(projectConfig)).toBe(true)
			expect(readFileSync(projectConfig, 'utf8')).toBe(original)
		})

		test('uploads are plain-data references: file() stats inside cwd and refuses paths outside', async () => {
			mkdirSync(join(workDir, 'media'))
			writeFileSync(join(workDir, 'media', 'a.png'), Buffer.from([1, 2, 3, 4]))
			const id = await open('celados')
			const res = await run(id, `file('media/a.png')`)
			ok(res)
			expect(outputOf(res)).toEqual({
				$file: true,
				path: 'media/a.png',
				bytes: 4,
				contentType: 'image/png',
			})
			const typed = await run(
				id,
				`file('media/a.png', { contentType: 'image/x-test' })`,
			)
			expect(outputOf(typed)).toMatchObject({ contentType: 'image/x-test' })
			const outside = await run(id, `file('../a.png')`)
			expect(outside.exitCode).toBe(1)
			expect(errorOf(outside)?.code).toBe('PATH_DENIED')
		})
	})
})
