// The tap REPL host end to end, in-process: lifecycle, the guest's files and
// sites, effects journal, billing, redaction, guardrails and the live project.
// Engine behaviour (snapshots, closures, Map/Set, drain mechanics) belongs to
// argc-repl; these tests pin what tap's host adds on top.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'

import { linkLocalSite } from '../src/installed-sites.ts'
import { resolveTapPaths, type TapPaths } from '../src/paths.ts'
import { redactor } from '../src/repl/turn.ts'
import {
	type TestProjects,
	type TestSite,
	writeTapConfig,
} from './support/config.ts'
import {
	createSession,
	exec,
	SITES,
	tap,
	type RunOptions,
	type TapRun,
} from './support/tap.ts'

const AHREFS_KEY = 'synthetic-ahrefs-secret-9988'
const META_TOKEN = 'synthetic-meta-token-7766'
const META_SECRET = 'synthetic-meta-secret-5544'
const POSTHOG_KEY = 'synthetic-posthog-key-3322'

function ahrefsResponse(rating: number, headers: Record<string, string> = {}) {
	return new Response(
		JSON.stringify({
			domain_rating: { domain_rating: rating, ahrefs_rank: 1234 },
		}),
		{
			status: 200,
			headers: {
				'content-type': 'application/json',
				'x-api-units-cost-total-actual': '50',
				'x-api-units-remaining': '9950',
				...headers,
			},
		},
	)
}

/** The turn's result: under `output:` beside a `$tap` header, bare otherwise. */
function value(result: TapRun): unknown {
	const doc = parse(result.stdout) as unknown
	return doc && typeof doc === 'object' && '$tap' in doc
		? (doc as { output?: unknown }).output
		: doc
}

const DOMAIN_RATING = `{ target: 'example.com', date: '2026-12-01' }`

describe('tap REPL host', () => {
	let workDir: string
	let cwdDir: string
	let paths: TapPaths
	let env: Record<string, string | undefined>
	const saved: Record<string, string | undefined> = {}
	const trackedKeys = [
		'TAP_HOME',
		'TAP_CONFIG',
		'TAP_MAX_CALLS',
		'TAP_TIMEOUT_MS',
		'TAP_MAX_SNAPSHOT_BYTES',
		'TAP_MAX_OUTPUT_BYTES',
	]

	let projects: TestProjects

	/** Changes this test's projects and rewrites its tap.config.ts. */
	function reconfigure(work: (projects: TestProjects) => void) {
		work(projects)
		writeTapConfig(paths, projects)
	}

	function run(options: RunOptions = {}): RunOptions {
		return { cwd: cwdDir, ...options, env: { ...env, ...options.env } }
	}

	function open(project: string, options: RunOptions = {}): Promise<string> {
		return createSession(project, run(options))
	}

	function turn(
		id: string,
		code: string,
		options: RunOptions = {},
	): Promise<TapRun> {
		return exec(id, code, run(options))
	}

	beforeEach(() => {
		workDir = realpathSync(mkdtempSync(join(tmpdir(), 'tap-repl-host-')))
		cwdDir = join(workDir, 'cwd')
		mkdirSync(cwdDir)
		env = {
			TAP_HOME: join(workDir, '.tap'),
			TAP_CONFIG: undefined,
			TEST_AHREFS_KEY: AHREFS_KEY,
			TEST_META_TOKEN: META_TOKEN,
			TEST_META_SECRET: META_SECRET,
			TEST_POSTHOG_KEY: POSTHOG_KEY,
		}
		for (const key of trackedKeys) saved[key] = process.env[key]
		process.env['TAP_HOME'] = env['TAP_HOME']
		delete process.env['TAP_CONFIG']
		paths = resolveTapPaths()
		for (const site of ['ahrefs', 'meta-graph', 'posthog'])
			linkLocalSite(paths, join(SITES, site))
		for (const key of trackedKeys) {
			if (saved[key] === undefined) delete process.env[key]
			else process.env[key] = saved[key]
		}
		const celados: Record<string, TestSite> = {
			ahrefs: {
				account: {
					provider: 'ahrefs',
					credentials: { apiKey: 'env:TEST_AHREFS_KEY' },
				},
			},
			'meta/graph': {
				account: {
					provider: 'meta',
					credentials: {
						accessToken: 'env:TEST_META_TOKEN',
						appSecret: 'env:TEST_META_SECRET',
					},
				},
			},
			posthog: {
				account: {
					provider: 'posthog',
					credentials: { apiKey: 'env:TEST_POSTHOG_KEY' },
				},
				pins: { projectId: '101' },
			},
		}
		projects = {
			'celados/ro': {
				description: 'Read-only leaf',
				readOnly: true,
				sites: celados,
			},
			'celados/rw': { description: 'Writable leaf', sites: celados },
		}
		writeTapConfig(paths, projects)
	})

	afterEach(() => {
		rmSync(workDir, { recursive: true, force: true })
	})

	test('lifecycle: create, list, empty turn, `_`, introspection, close', async () => {
		const created = await tap(
			['repl.create', `{ project: 'celados/ro', purpose: 'first' }`],
			run(),
		)
		expect(created.exitCode).toBe(0)
		const id = created.body['id'] as string
		expect(id).toMatch(/^rep_[0-9a-f]{12}$/)
		expect(created.body['project']).toBe('celados/ro')

		const other = await open('celados/ro')
		expect(other).not.toBe(id)
		const listed = await tap(['repl.list'], run())
		expect(listed.exitCode).toBe(0)
		expect(listed.stdout).toContain(id)
		expect(listed.stdout).toContain(other)

		// A clean turn with no value says nothing at all.
		const empty = await turn(id, 'const x = 41')
		expect(empty.exitCode).toBe(0)
		expect(empty.stdout.trim()).toBe('')

		const second = await turn(id, '{ answer: x + 1 }')
		expect(second.exitCode).toBe(0)
		expect(value(second)).toEqual({ answer: 42 })
		expect(value(await turn(id, '_.answer * 2'))).toBe(84)

		const intro = await turn(id, 'tap')
		expect(intro.exitCode).toBe(0)
		expect(value(intro)).toMatchObject({
			project: 'celados/ro',
			readOnly: true,
			sites: expect.arrayContaining(['ahrefs']),
			pins: expect.objectContaining({
				ahrefs: {},
				posthog: { projectId: ['101'] },
			}),
		})

		const closed = await tap(['repl.close', '--id', id], run())
		expect(closed.exitCode).toBe(0)
		expect(closed.body['closed']).toBe(true)
		const again = await tap(['repl.close', '--id', id], run())
		expect(again.body['closed']).toBe(false)

		const afterClose = await turn(id, '1 + 1')
		expect(afterClose.exitCode).toBe(1)
		expect(afterClose.body.$tap?.error?.code).toBe('REPL_NOT_FOUND')
	})

	test('files go through file(): confined, redacted, listed as effects', async () => {
		const id = await open('celados/ro')
		const res = await turn(
			id,
			`
await file('sub/note.txt').write('token=${AHREFS_KEY}')
const readBack = await file('sub/note.txt').read()
const st = await file('sub/note.txt').stat()
const names = (await file('sub').list()).map((e) => e.name)
console.log('leaked?', '${AHREFS_KEY}')
{ readBack, type: st.type, names, here: await file('sub').exists() }
`,
		)
		expect(res.exitCode).toBe(0)
		const out = value(res) as Record<string, unknown>
		expect(out['type']).toBe('file')
		expect(out['names']).toEqual(['note.txt'])
		expect(out['here']).toBe(true)
		expect(String(out['readBack'])).not.toContain(AHREFS_KEY)
		// Redacted in output, logs and on disk.
		expect(res.stdout + res.stderr).not.toContain(AHREFS_KEY)
		expect(readFileSync(join(cwdDir, 'sub/note.txt'), 'utf8')).not.toContain(
			AHREFS_KEY,
		)
		const ops = res.body.$tap?.effects?.map((e) => [e.op, e.status])
		expect(ops).toEqual([['file.write', 'applied']])

		const escape = await turn(id, `await file('../escape.txt').write('nope')`)
		expect(escape.exitCode).toBe(1)
		expect(escape.body.$tap?.error?.code).toBe('PATH_DENIED')
		expect(existsSync(join(workDir, 'escape.txt'))).toBe(false)
		expect(
			escape.body.$tap?.effects?.some((e) => e.status === 'unknown') ?? false,
		).toBe(false)
	})

	test('a file failure without its own hint points at TapFile in tap.d.ts', async () => {
		const id = await open('celados/ro')
		const res = await turn(id, `await file('missing.txt').read()`)
		expect(res.exitCode).toBe(1)
		// The guard's own refusal stays INVALID_PARAMS; a raw errno keeps its code.
		expect(res.body.$tap?.error?.code).toBe('INVALID_PARAMS')
		expect(res.body.$tap?.error?.hint).toBe(`tap @doc.peek 'tap.d.ts::TapFile'`)

		const isDir = await turn(
			id,
			`await file('d/x.txt').write('x'); await file('d').read()`,
		)
		expect(isDir.body.$tap?.error?.code).toBe('EISDIR')
		const dir = await turn(id, `await file('d').rm()`)
		expect(dir.body.$tap?.error?.code).toBe('EISDIR')
		// A local syscall that failed applied nothing: no `unknown` effect.
		expect(dir.body.$tap?.effects).toEqual([
			expect.objectContaining({ op: 'file.rm', status: 'rejected' }),
		])
	})

	test('billing: cost notices and effect seq per billed call; guest catches structured errors', async () => {
		const id = await open('celados/rw')
		const ok = await turn(
			id,
			`
const [a, b] = await Promise.all([
	call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-01' }),
	call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-02' }),
])
{ drA: a.domain_rating.domain_rating, drB: b.domain_rating.domain_rating }
`,
			{ fetch: async () => ahrefsResponse(75) },
		)
		expect(ok.exitCode).toBe(0)
		expect(value(ok)).toEqual({ drA: 75, drB: 75 })
		const effects = ok.body.$tap?.effects ?? []
		expect(effects.map((e) => e.seq).sort()).toEqual([1, 2])
		expect(effects.every((e) => e.status === 'applied')).toBe(true)
		const costs = (ok.body.$tap?.notices ?? []).filter((n) =>
			n.startsWith('ahrefs/siteExplorer/domainRating cost 50 units'),
		)
		expect(costs.at(-1)).toContain('turn: 100 units, 9950 remaining')

		const caught = await turn(
			id,
			`
try {
	await call('posthog/query/create', { project_id: '999', query: { kind: 'HogQLQuery', query: 'SELECT 1' } })
} catch (e) {
	return { code: e.code, hint: typeof e.hint, data: typeof e.data }
}
`,
			{
				fetch: async () => {
					throw new Error('must not reach the network on PinDenied')
				},
			},
		)
		expect(caught.exitCode).toBe(0)
		expect(value(caught)).toMatchObject({ code: 'PIN_DENIED' })
	})

	// Source bug: each billed call slices `tracker.calls` from its own start, so
	// overlapping calls each re-announce the other's cost (4 notices for 2 calls).
	test('parallel billed calls announce each cost exactly once', async () => {
		const id = await open('celados/rw')
		const res = await turn(
			id,
			`
await Promise.all([
	call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-01' }),
	call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-02' }),
])
`,
			{ fetch: async () => ahrefsResponse(75) },
		)
		const costs = (res.body.$tap?.notices ?? []).filter((n) =>
			n.includes(' cost 50 units'),
		)
		expect(costs).toHaveLength(2)
	})

	test('a site op or helper failure without its own hint points at the docs', async () => {
		const id = await open('celados/rw')
		const notFound = async () =>
			new Response('{"error":"nope"}', {
				status: 404,
				headers: { 'content-type': 'application/json' },
			})
		const op = await turn(
			id,
			`await call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})`,
			{ fetch: notFound },
		)
		expect(op.exitCode).toBe(1)
		expect(op.body.$tap?.error?.code).toBe('UPSTREAM_API_ERROR')
		expect(op.body.$tap?.error?.hint).toBe(
			'tap peek ahrefs/siteExplorer/domainRating#params',
		)

		// `call.raw` has no peek contract: its own is `call` in tap.d.ts.
		const helper = await turn(id, `await call.raw('ahrefs', '/missing')`, {
			fetch: notFound,
		})
		expect(helper.body.$tap?.error?.hint).toBe("tap @doc.peek 'tap.d.ts::call'")
	})

	test('TAP_TIMEOUT_MS interrupts a hanging call and keeps its effect as unknown', async () => {
		const id = await open('celados/ro')
		await turn(id, 'const kept = "before"; kept')
		const res = await turn(
			id,
			`
const dropped = 'should-not-commit'
await call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})
`,
			{
				env: { TAP_TIMEOUT_MS: '300' },
				fetch: (_url, init) =>
					new Promise((_resolve, reject) => {
						init?.signal?.addEventListener('abort', () =>
							reject(new DOMException('Aborted', 'AbortError')),
						)
					}),
			},
		)
		expect(res.exitCode).toBe(1)
		expect(res.body.$tap?.error?.code).toBe('INTERRUPTED')
		expect(res.body.$tap?.effects).toEqual([
			expect.objectContaining({
				op: 'ahrefs/siteExplorer/domainRating',
				status: 'unknown',
			}),
		])

		const after = await turn(id, '{ kept, dropped: typeof dropped }')
		expect(value(after)).toEqual({ kept: 'before', dropped: 'undefined' })
	})

	test('readOnly blocks writes before credentials and applies at the next turn', async () => {
		const id = await open('celados/ro')
		let fetched = false
		const denied = await turn(
			id,
			`await call('posthog/featureFlags/create', { project_id: '101', key: 'flag-x' })`,
			{
				fetch: async () => {
					fetched = true
					return new Response('{}')
				},
			},
		)
		expect(denied.exitCode).toBe(1)
		expect(fetched).toBe(false)
		expect(denied.body.$tap?.error?.code).toBe('WRITE_DENIED')

		// Toggled off: the next turn on the same session sees it.
		reconfigure((projects) => {
			delete projects['celados/ro']!.readOnly
		})
		expect(value(await turn(id, 'tap.readOnly'))).toBeFalsy()

		// Toggled on mid-turn: the second write is denied before the network.
		const rw = await open('celados/rw')
		let requests = 0
		const res = await turn(
			rw,
			`
await call.raw('meta/graph', '/v22.0/act_1/campaigns', { method: 'POST', body: {} })
await call.raw('meta/graph', '/v22.0/act_1/campaigns', { method: 'POST', body: {} })
`,
			{
				fetch: async () => {
					requests++
					return new Response('{}', {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				},
			},
		)
		// readOnly is re-read per turn, not per call: both writes pass in one turn.
		expect(res.exitCode).toBe(0)
		expect(requests).toBe(2)
		reconfigure((projects) => {
			projects['celados/rw']!.readOnly = true
		})
		const next = await turn(
			rw,
			`await call.raw('meta/graph', '/v22.0/act_1/campaigns', { method: 'POST', body: {} })`,
			{
				fetch: async () => {
					requests++
					return new Response('{}')
				},
			},
		)
		expect(next.body.$tap?.error?.code).toBe('WRITE_DENIED')
		expect(requests).toBe(2)
	})

	test('a removed project fails the next turn with PROJECT_UNAVAILABLE and a rebuild hint', async () => {
		const id = await open('celados/rw')
		expect((await turn(id, '1')).exitCode).toBe(0)
		reconfigure((projects) => {
			delete projects['celados/rw']
		})
		const res = await turn(id, '1')
		expect(res.exitCode).toBe(1)
		expect(res.body.$tap?.error?.code).toBe('PROJECT_UNAVAILABLE')
		expect(res.body.$tap?.error?.hint).toContain('tap project.list')
		expect(res.body.$tap?.error?.hint).toContain(
			`tap repl.create "{ project: '<project>' }"`,
		)
	})

	test('a project that breaks fails the next turn with PROJECT_INVALID and its issues', async () => {
		const id = await open('celados/rw')
		expect((await turn(id, '1')).exitCode).toBe(0)
		reconfigure((projects) => {
			projects['celados/rw']!.sites = {
				...projects['celados/rw']!.sites,
				posthog: {
					...projects['celados/rw']!.sites['posthog']!,
					pins: { projectid: '101' },
				},
			}
		})
		const res = await turn(id, '1')
		expect(res.exitCode).toBe(1)
		expect(res.body.$tap?.error).toMatchObject({
			code: 'PROJECT_INVALID',
			message: expect.stringContaining('Did you mean "projectId"?'),
			hint: expect.stringContaining(
				`tap project.check "{ project: 'celados/rw' }"`,
			),
		})
		// The healthy project next to it still runs.
		expect((await turn(await open('celados/ro'), '1')).exitCode).toBe(0)
	})

	test('an unknown project only fails at the first turn', async () => {
		const id = await open('no/such')
		const res = await turn(id, '1')
		expect(res.exitCode).toBe(1)
		expect(res.body.$tap?.error?.code).toBe('PROJECT_UNAVAILABLE')
	})

	test('a short credential, registered after hundreds of others, is masked as a whole value in output, logs, errors and side files; numbers equal to it stay', async () => {
		// A long-lived host keeps registering secrets: none is ever dropped.
		for (let i = 0; i < 300; i++)
			redactor.add(`filler-secret-${i}-${'z'.repeat(8)}`)
		const SHORT = '7319'
		reconfigure((projects) => {
			projects['short'] = {
				sites: {
					ahrefs: {
						account: {
							provider: 'ahrefs',
							credentials: { apiKey: 'env:TEST_SHORT_KEY' },
						},
					},
				},
			}
		})
		const options = { env: { TEST_SHORT_KEY: SHORT } }
		const id = await open('short', options)
		const echo = async () =>
			new Response(
				JSON.stringify({
					domain_rating: { domain_rating: 7, ahrefs_rank: 7319 },
					echoed: SHORT,
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			)
		const res = await turn(
			id,
			`const dr = await call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})
console.log('${SHORT}')
;({ echoed: dr.echoed, rank: dr.domain_rating.ahrefs_rank, url: 'https://x.test/?key=${SHORT}&a=1', word: 'a${SHORT}b' })`,
			{ ...options, fetch: echo },
		)
		expect(res.exitCode, res.stdout + res.stderr).toBe(0)
		expect(value(res)).toEqual({
			echoed: '[secret]',
			rank: 7319,
			url: 'https://x.test/?key=[secret]&a=1',
			word: `a${SHORT}b`,
		})
		expect(res.body.$tap?.logs).toEqual([{ level: 'log', args: ['[secret]'] }])

		// An upstream error that echoes it keeps it out of `data`.
		const denied = await turn(
			id,
			`await call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})`,
			{
				...options,
				fetch: async () =>
					new Response(JSON.stringify({ error: 'bad key', key: SHORT }), {
						status: 401,
						headers: { 'content-type': 'application/json' },
					}),
			},
		)
		expect(denied.exitCode).toBe(1)
		expect(denied.body.$tap?.error?.data).toMatchObject({
			body: { key: '[secret]' },
		})

		// A side file is masked the same way.
		const big = await turn(
			id,
			`Array.from({ length: 700 }, (_, i) => ({ idx: i, label: 'row-' + i + '-' + 'x'.repeat(20), n: 7319, k: '${SHORT}' }))`,
			options,
		)
		const outFile = big.body.$tap?.truncated?.outFile
		expect(outFile).toBeTruthy()
		// The record also keeps the code as typed; the value it returned is masked.
		const text = readFileSync(outFile!, 'utf8').split('\noutput:')[1]
		expect(text).toContain('row-699')
		expect(text).toContain('n: 7319')
		expect(text).not.toMatch(/k: ['"]?7319/)
	})

	test('a 25 KB HTML error body is cut to a preview after redaction', async () => {
		const id = await open('celados/rw')
		const page = `<html><body>${AHREFS_KEY} ${'<p>upstream outage</p>'.repeat(1200)}</body></html>`
		const res = await turn(
			id,
			`await call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})`,
			{
				fetch: async () =>
					new Response(page, {
						status: 503,
						headers: { 'content-type': 'text/html' },
					}),
			},
		)
		expect(res.exitCode).toBe(1)
		const error = res.body.$tap?.error
		expect(error?.code).toBe('UPSTREAM_API_ERROR')
		const body = (error?.data as { body?: unknown } | undefined)?.body
		expect(typeof body).toBe('string')
		expect(body as string).toContain('[truncated: ')
		expect(JSON.stringify(error).length).toBeLessThan(4096)
		expect(res.stdout + res.stderr).not.toContain(AHREFS_KEY)
	})

	test('INVALID_PARAMS names the peek command with the OperationRef; a write creates missing directories', async () => {
		const id = await open('celados/rw')
		const typo = await turn(
			id,
			`await call('ahrefs/siteExplorer/domainRating', { targt: 'example.com', date: '2026-12-01' })`,
		)
		expect(typo.body.$tap?.error?.code).toBe('INVALID_PARAMS')
		expect(typo.body.$tap?.error?.data?.['ref']).toBe(
			'ahrefs/siteExplorer/domainRating',
		)
		const hint = typo.body.$tap?.error?.hint ?? ''
		expect(hint).toContain('Did you mean "target"')
		expect(hint).toContain('tap peek ahrefs/siteExplorer/domainRating#params')

		const deep = await turn(id, `await file('out/deep/a.txt').write('x')`)
		expect(deep.exitCode, deep.stdout + deep.stderr).toBe(0)
		expect(value(deep)).toEqual({ path: 'out/deep/a.txt', bytes: 1 })
	})

	test('write and append report the bytes on disk after redaction', async () => {
		const id = await open('celados/rw')
		const res = await turn(
			id,
			`const w = await file('k.txt').write('key=${AHREFS_KEY}')
const a = await file('k.txt').append(' ${AHREFS_KEY}')
;({ w: w.bytes, a: a.bytes })`,
		)
		expect(res.exitCode, res.stdout + res.stderr).toBe(0)
		const onDisk = readFileSync(join(cwdDir, 'k.txt'), 'utf8')
		expect(onDisk).toBe('key=[secret] [secret]')
		expect(value(res)).toEqual({
			w: Buffer.byteLength('key=[secret]'),
			a: Buffer.byteLength(' [secret]'),
		})
	})

	test('long output folds into a redacted side file; `_` keeps the full value', async () => {
		const id = await open('celados/ro')
		const big = await turn(
			id,
			`Array.from({ length: 700 }, (_, i) => ({ idx: i, label: 'row-' + i + '-' + 'x'.repeat(20), k: i === 699 ? '${AHREFS_KEY}' : '' }))`,
		)
		expect(big.exitCode).toBe(0)
		const truncated = big.body.$tap?.truncated
		expect(truncated?.parts).toContain('output')
		const outFile = truncated?.outFile
		expect(outFile).toBeTruthy()
		const text = readFileSync(outFile!, 'utf8')
		expect(text).toContain('row-699')
		expect(text).not.toContain(AHREFS_KEY)

		const followUp = await turn(
			id,
			'({ count: _.length, last: _[_.length - 1].label })',
		)
		expect(value(followUp)).toMatchObject({
			count: 700,
			last: expect.stringContaining('row-699'),
		})
	})

	test('domain lint exits 64 and preserves the session', async () => {
		const id = await open('celados/ro')
		await turn(id, 'const keep = 5')

		const slice = await turn(
			id,
			`const x = { a: 1 }; JSON.stringify(x).slice(0, 10)`,
		)
		expect(slice.exitCode).toBe(64)
		expect(slice.body.$tap?.error?.code).toBe('LINT_DENIED')

		const managed = await turn(id, `import ahrefs from 'ahrefs'; ahrefs`)
		expect(managed.exitCode).toBe(64)
		expect(managed.body.$tap?.error).toMatchObject({
			code: 'LINT_DENIED',
			hint: expect.stringContaining('call('),
		})

		expect(value(await turn(id, 'keep'))).toBe(5)
	})

	test('TAP_MAX_SNAPSHOT_BYTES refuses the commit and keeps the previous state', async () => {
		const limit = { TAP_MAX_SNAPSHOT_BYTES: '4000000' }
		const id = await open('celados/ro', { env: limit })
		expect(
			(await turn(id, 'const keep = 123; keep', { env: limit })).exitCode,
		).toBe(0)

		const tooBig = await turn(id, `const huge = 'a'.repeat(5000000); 'ok'`, {
			env: limit,
		})
		expect(tooBig.exitCode).toBe(1)
		expect(tooBig.body.$tap?.error?.code).toBe('SNAPSHOT_FAILED')

		const verify = await turn(id, '{ keep, hasHuge: typeof huge, prev: _ }', {
			env: limit,
		})
		expect(value(verify)).toEqual({
			keep: 123,
			hasHuge: 'undefined',
			prev: 123,
		})
	})

	test('TAP_MAX_OUTPUT_BYTES maps to PROJECTION_LIMIT', async () => {
		const id = await open('celados/ro')
		const env = { TAP_MAX_OUTPUT_BYTES: '2048' }
		const res = await turn(id, `'z'.repeat(4096)`, { env })
		expect(res.exitCode).toBe(1)
		expect(res.body.$tap?.error?.code).toBe('PROJECTION_LIMIT')
	})

	test('installing or removing a site never invalidates a session', async () => {
		const id = await open('celados/ro')
		expect((await turn(id, 'const kept = 7; kept')).exitCode).toBe(0)

		process.env['TAP_HOME'] = env['TAP_HOME']
		try {
			linkLocalSite(paths, join(SITES, 'bing'))
		} finally {
			delete process.env['TAP_HOME']
		}
		const added = await turn(id, 'kept + 1')
		expect(added.exitCode, added.stdout + added.stderr).toBe(0)
		expect(value(added)).toBe(8)

		rmSync(join(paths.libsDir, 'bing'), { recursive: true, force: true })
		rmSync(join(paths.libsDir, 'posthog'), { recursive: true, force: true })
		const removed = await turn(id, 'kept + 2')
		expect(removed.exitCode, removed.stdout + removed.stderr).toBe(0)
		expect(value(removed)).toBe(9)
	})

	test('file() uploads resolve inside cwd at send time', async () => {
		writeFileSync(join(cwdDir, 'clip.mp4'), 'synthetic-video-payload')
		const id = await open('celados/rw')
		let uploaded: unknown
		const res = await turn(
			id,
			`
const handle = file('clip.mp4')
const out = await call('meta/graph/adAccount/createAdvideos', { adAccountId: 'act_1', source: handle, title: 'Launch' })
{ handle, videoId: out.id }
`,
			{
				fetch: async (_url, init) => {
					uploaded = init?.body
					return new Response(JSON.stringify({ id: 'v_42' }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				},
			},
		)
		expect(res.exitCode).toBe(0)
		expect(value(res)).toMatchObject({
			handle: { $file: true, path: 'clip.mp4', bytes: 23 },
			videoId: 'v_42',
		})
		expect(uploaded).toBeDefined()
	})

	test('TAP_MAX_CALLS blocks upstream calls past the budget, even after a caught error', async () => {
		const env = { TAP_MAX_CALLS: '1' }
		const id = await open('celados/ro', { env })
		await turn(id, 'let checkpoint = 1; checkpoint', { env })
		let calls = 0
		const res = await turn(
			id,
			`
await call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})
const codes = []
for (let i = 0; i < 2; i++) {
	try {
		await call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})
	} catch (e) {
		codes.push(e.code)
	}
}
checkpoint = 2
codes
`,
			{
				env,
				fetch: async () => {
					calls++
					return new Response('{}', { status: 200 })
				},
			},
		)
		expect(calls).toBe(1)
		expect(value(res)).toEqual(['CALL_LIMIT_EXCEEDED', 'CALL_LIMIT_EXCEEDED'])
		expect(
			res.body.$tap?.effects?.filter((e) => e.status === 'applied'),
		).toHaveLength(1)
		expect(value(await turn(id, 'checkpoint', { env }))).toBe(2)

		// Uncaught, it fails the turn and the state is not committed.
		const failed = await turn(
			id,
			`
checkpoint = 3
await call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})
await call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})
`,
			{ env, fetch: async () => new Response('{}', { status: 200 }) },
		)
		expect(failed.exitCode).toBe(1)
		expect(failed.body.$tap?.error?.code).toBe('CALL_LIMIT_EXCEEDED')
		expect(value(await turn(id, 'checkpoint', { env }))).toBe(2)
	})

	test('header billing survives billed 429 retries and broken bodies', async () => {
		const id = await open('celados/ro')
		let attempt = 0
		const retried = await turn(
			id,
			`await call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})`,
			{
				fetch: async () =>
					new Response('{}', {
						status: ++attempt === 1 ? 429 : 200,
						headers: {
							'retry-after': '0.001',
							'x-api-units-cost-total-actual': attempt === 1 ? '15' : '20',
						},
					}),
			},
		)
		expect(retried.exitCode).toBe(0)
		expect(retried.body.$tap?.effects).toEqual([
			expect.objectContaining({ seq: 1, status: 'applied' }),
			expect.objectContaining({ seq: 2, status: 'applied' }),
		])
		expect(retried.body.$tap?.notices?.join('\n')).toMatch(/cost 15/)
		expect(retried.body.$tap?.notices?.join('\n')).toMatch(/cost 20/)

		const broken = await turn(
			id,
			`await call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})`,
			{
				fetch: async () =>
					new Response(
						new ReadableStream({
							start(controller) {
								controller.error(new Error('broken body'))
							},
						}),
						{ status: 200, headers: { 'x-api-units-cost-total-actual': '15' } },
					),
			},
		)
		expect(broken.exitCode).toBe(1)
		const effects = broken.body.$tap?.effects ?? []
		expect(effects).toHaveLength(1)
		expect(effects[0]!.status).not.toBe('rejected')
		expect(broken.body.$tap?.notices?.join('\n')).toMatch(/cost 15/)

		// A billed 429 that hits the call budget during retry backoff still
		// reports its cost once.
		const capped = await turn(
			id,
			`await call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})`,
			{
				env: { TAP_MAX_CALLS: '1' },
				fetch: async () =>
					new Response('{}', {
						status: 429,
						headers: {
							'retry-after': '0.001',
							'x-api-units-cost-total-actual': '15',
						},
					}),
			},
		)
		expect(capped.exitCode).toBe(1)
		expect(capped.body.$tap?.error?.code).toBe('CALL_LIMIT_EXCEEDED')
		expect(capped.body.$tap?.effects).toEqual([
			expect.objectContaining({ seq: 1, status: 'applied' }),
		])
		expect(
			(capped.body.$tap?.notices ?? []).filter((n) => /cost 15/.test(n)),
		).toHaveLength(1)
	})

	test('an unawaited site call drains before commit and warns about the missing await', async () => {
		let completed = false
		const id = await open('celados/ro')
		const res = await turn(
			id,
			`
const marker = 'after-drain'
const pending = call('ahrefs/siteExplorer/domainRating', ${DOMAIN_RATING})
42
`,
			{
				fetch: async () => {
					await new Promise((r) => setTimeout(r, 60))
					completed = true
					return ahrefsResponse(81)
				},
			},
		)
		expect(completed).toBe(true)
		expect(res.exitCode).toBe(0)
		expect(value(res)).toBe(42)
		expect(res.body.$tap?.warnings?.join('\n')).toContain('missing await')
		expect(res.body.$tap?.effects).toEqual([
			expect.objectContaining({
				op: 'ahrefs/siteExplorer/domainRating',
				status: 'applied',
			}),
		])
		expect(value(await turn(id, 'marker'))).toBe('after-drain')
	})

	test('an unawaited file().write settles before commit and is listed', async () => {
		const id = await open('celados/ro')
		const res = await turn(
			id,
			`
file('unawaited.txt').write('hello-quiescent')
'ok'
`,
		)
		expect(res.exitCode).toBe(0)
		expect(value(res)).toBe('ok')
		expect(res.body.$tap?.effects).toContainEqual(
			expect.objectContaining({ op: 'file.write', status: 'applied' }),
		)
		expect(readFileSync(join(cwdDir, 'unawaited.txt'), 'utf8')).toBe(
			'hello-quiescent',
		)
	})
})
