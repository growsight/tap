// P-0007 acceptance for the three-global REPL: `call(path)` effects (plain,
// billable, GET-write, composite tasks), `file()` transfers and streaming,
// the operation-path identity (UNKNOWN_OPERATION, prefix-free sites), lint
// of `tap.*` misuse, and the loading boundary (a turn that calls no site
// reads no `operations.json`).
import { DISCOVERY_ABI_VERSION, EXECUTE_ABI_VERSION } from '@celados/tap-core'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
	closeSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
	writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
	assertCompatibleSiteManifestAbi,
	getInstalledSite,
	linkLocalSite,
	loadSiteDiscovery,
} from '../src/installed-sites.ts'
import { resolveTapPaths, type TapPaths } from '../src/paths.ts'
import { type TestSite, writeTapConfig } from './support/config.ts'
import {
	createSession,
	exec,
	SITES,
	type RunOptions,
	type TapRun,
} from './support/tap.ts'

const SECRETS = {
	TEST_AHREFS_KEY: 'ahrefs-key-1111',
	TEST_META_TOKEN: 'meta-token-2222',
	TEST_META_SECRET: 'meta-secret-3333',
	TEST_POSTHOG_KEY: 'phx_posthog-key-4444',
	TEST_HUBSPOT_TOKEN: 'hubspot-token-5555',
}
const KEYS = [
	'TAP_HOME',
	'TAP_CONFIG',
	'TAP_TIMEOUT_MS',
	...Object.keys(SECRETS),
]

type Seen = { url: URL; method: string; body: unknown; signal?: AbortSignal }
type Fetch = NonNullable<RunOptions['fetch']>

const json = (value: unknown, headers: Record<string, string> = {}) =>
	Response.json(value, { headers })

/** Open file descriptors of this process. */
const openFds = () => readdirSync('/dev/fd').length

const POSTHOG = {
	provider: 'posthog',
	credentials: { apiKey: 'env:TEST_POSTHOG_KEY' },
}
const BING: TestSite = {
	account: { provider: 'bing', credentials: { apiKey: 'env:TEST_AHREFS_KEY' } },
}
const ORG_SITES: Record<string, TestSite> = {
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
	posthog: { account: POSTHOG, pins: { projectId: '1' } },
	hubspot: {
		account: {
			provider: 'hubspot',
			credentials: { accessToken: 'env:TEST_HUBSPOT_TOKEN' },
		},
	},
}

describe('the three-global REPL (P-0007)', () => {
	let workDir: string
	let cwd: string
	let paths: TapPaths
	const saved: Record<string, string | undefined> = {}

	/** `org/ro` (read-only) and `org/rw` mount the same `sites`. */
	function configure(sites: Record<string, TestSite> = ORG_SITES) {
		writeTapConfig(paths, {
			'org/ro': { readOnly: true, sites },
			'org/rw': { sites },
		})
	}

	beforeEach(() => {
		workDir = realpathSync(mkdtempSync(join(tmpdir(), 'tap-globals-')))
		cwd = join(workDir, 'project')
		mkdirSync(cwd)
		for (const name of KEYS) saved[name] = process.env[name]
		process.env['TAP_HOME'] = join(workDir, '.tap')
		delete process.env['TAP_CONFIG']
		delete process.env['TAP_TIMEOUT_MS']
		Object.assign(process.env, SECRETS)
		paths = resolveTapPaths()
		for (const site of ['ahrefs', 'meta-graph', 'posthog', 'hubspot'])
			linkLocalSite(paths, join(SITES, site))
		configure()
	})

	afterEach(() => {
		for (const name of KEYS) {
			if (saved[name] === undefined) delete process.env[name]
			else process.env[name] = saved[name]
		}
		rmSync(workDir, { recursive: true, force: true })
	})

	/** Records every upstream request and answers it with `answer`. */
	function upstream(answer: (seen: Seen) => Response | Promise<Response>) {
		const seen: Seen[] = []
		const fetch = (async (
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			const entry: Seen = {
				url: new URL(String(input)),
				method: init?.method ?? 'GET',
				body: init?.body,
				...(init?.signal ? { signal: init.signal } : {}),
			}
			seen.push(entry)
			return answer(entry)
		}) as Fetch
		return { seen, fetch }
	}

	function session(project: string, fetch?: Fetch) {
		const options: RunOptions = { cwd, ...(fetch ? { fetch } : {}) }
		const id = createSession(project, options)
		return {
			run: async (code: string, extra: RunOptions = {}): Promise<TapRun> =>
				exec(await id, code, { ...options, ...extra }),
		}
	}

	const errorOf = (run: TapRun) => run.body.$tap?.error

	/** A copy of a site package that still resolves its dependencies. */
	function siteCopy(site: string, name: string): string {
		const copy = join(workDir, name)
		cpSync(join(SITES, site), copy, {
			recursive: true,
			filter: (src) => !src.includes('node_modules'),
		})
		symlinkSync(join(SITES, site, 'node_modules'), join(copy, 'node_modules'))
		return copy
	}

	function editJson(
		path: string,
		edit: (value: Record<string, unknown>) => void,
	) {
		const value = JSON.parse(readFileSync(path, 'utf8')) as Record<
			string,
			unknown
		>
		edit(value)
		writeFileSync(path, JSON.stringify(value))
	}

	describe('Story 7: effects of call()', () => {
		test('a plain read leaves no receipt; a billable read leaves one with its cost', async () => {
			const { fetch } = upstream((req) =>
				req.url.hostname === 'api.ahrefs.com'
					? json(
							{ domain_rating: { domain_rating: 70, ahrefs_rank: 1 } },
							{
								'x-api-units-cost-total-actual': '50',
								'x-api-units-remaining': '950',
							},
						)
					: json({ results: [{ id: 1 }], next: null }),
			)
			const s = session('org/ro', fetch)
			const plain = await s.run(
				"(await call('posthog/alerts/list', { project_id: '1' })).results.length",
			)
			expect(plain.exitCode, plain.stdout + plain.stderr).toBe(0)
			expect(plain.body.$tap).toBeUndefined()
			expect(plain.body.output ?? plain.body).toBe(1)

			const billed = await s.run(
				"(await call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-01' })).domain_rating.domain_rating",
			)
			expect(billed.exitCode, billed.stdout + billed.stderr).toBe(0)
			expect(billed.body.$tap?.effects).toEqual([
				expect.objectContaining({
					op: 'ahrefs/siteExplorer/domainRating',
					status: 'applied',
					summary: expect.objectContaining({ billable: true, effect: 'read' }),
				}),
			])
			expect(billed.body.$tap?.notices).toContain(
				'ahrefs/siteExplorer/domainRating cost 50 units (turn: 50 units, 950 remaining)',
			)
		})

		test('a GET that writes is refused in a read-only context, by call and by call.raw', async () => {
			const { seen, fetch } = upstream(() => json({}))
			const s = session('org/ro', fetch)
			const callDenied = await s.run(
				"await call('posthog/mcpServerInstallations/authorizeRetrieve', { project_id: '1' })",
			)
			expect(callDenied.exitCode).toBe(1)
			expect(errorOf(callDenied)).toMatchObject({ code: 'WRITE_DENIED' })
			// Under active projectId pin, call.raw is refused with PIN_RAW_DENIED.
			const rawPinned = await s.run(
				"await call.raw('posthog', '/api/projects/1/mcp_server_installations/authorize/')",
			)
			expect(rawPinned.exitCode).toBe(1)
			expect(errorOf(rawPinned)).toMatchObject({ code: 'PIN_RAW_DENIED' })
			// Without pins, call.raw on a declared GET-write route is refused with WRITE_DENIED.
			configure({ ...ORG_SITES, posthog: { account: POSTHOG } })
			const rawUnpinned = await s.run(
				"await call.raw('posthog', '/api/projects/1/mcp_server_installations/authorize/')",
			)
			expect(rawUnpinned.exitCode).toBe(1)
			expect(errorOf(rawUnpinned)).toMatchObject({ code: 'WRITE_DENIED' })
			expect(seen).toHaveLength(0)
		})

		test('the insightsReport task is a read: it runs in a read-only project and answers { taskId, result }', async () => {
			const { seen, fetch } = upstream((req) => {
				if (req.method === 'POST') return json({ report_run_id: '777' })
				if (req.url.pathname === '/v27.0/777')
					return json({
						id: '777',
						async_status: 'Job Completed',
						async_percent_completion: 100,
					})
				return json({ data: [{ impressions: '5' }], paging: {} })
			})
			const s = session('org/ro', fetch)
			const report = await s.run(
				"await call('meta/graph/tasks/insightsReport', { adAccountId: 'act_1', level: 'account', fields: ['impressions'] }, { paginate: { maxPages: 2 } })",
			)
			expect(report.exitCode, report.stdout + report.stderr).toBe(0)
			expect(report.body.output ?? report.body).toMatchObject({
				taskId: '777',
				result: { items: [{ impressions: '5' }], pages: 1 },
			})
			expect(seen.map((r) => `${r.method} ${r.url.pathname}`)).toEqual([
				'POST /v27.0/act_1/insights',
				'GET /v27.0/777',
				'GET /v27.0/777/insights',
			])
		})

		test('a write task is refused read-only, and keeps its submit receipt when polling times out', async () => {
			// The same task over a submit that writes: the task is a write.
			const copy = siteCopy('meta-graph', 'meta-write-task')
			editJson(join(copy, 'gen/exec-catalog.json'), (catalog) => {
				const ops = catalog['ops'] as unknown[][]
				const submit = ops.find(
					(op) => op[0] === 'meta/graph/adAccount/createInsights',
				)!
				submit[5] = (submit[5] as number) | 1 // bit 0 = write
				const tasks = catalog['tasks'] as unknown[][]
				tasks[0]![3] = (tasks[0]![3] as number) | 1 // bit 0 = write
			})
			linkLocalSite(paths, copy)
			const { seen, fetch } = upstream((req) =>
				req.method === 'POST'
					? json({ report_run_id: '888' })
					: json({ id: '888', async_status: 'Job Running' }),
			)
			const task =
				"await call('meta/graph/tasks/insightsReport', { adAccountId: 'act_1', fields: ['impressions'] })"

			const denied = await session('org/ro', fetch).run(task)
			expect(errorOf(denied)).toMatchObject({ code: 'WRITE_DENIED' })
			expect(seen).toHaveLength(0)

			const timedOut = await session('org/rw', fetch).run(task, {
				env: { TAP_TIMEOUT_MS: '3500' },
			})
			expect(timedOut.exitCode).toBe(1)
			expect(errorOf(timedOut)).toMatchObject({
				code: 'EXECUTION_TIMEOUT',
				data: expect.objectContaining({ taskId: '888' }),
			})
			// The submit went out: its receipt survives the failed turn.
			expect(timedOut.body.$tap?.effects).toEqual([
				expect.objectContaining({
					op: 'meta/graph/adAccount/createInsights',
					status: 'applied',
				}),
			])
			expect(seen[0]).toMatchObject({ method: 'POST' })
		})

		test('cursor pagination walks pages through call options', async () => {
			const { seen, fetch } = upstream((req) =>
				req.url.searchParams.get('after') === 'p2'
					? json({ results: [{ id: '2' }] })
					: json({ results: [{ id: '1' }], paging: { next: { after: 'p2' } } }),
			)
			const s = session('org/ro', fetch)
			const paged = await s.run(
				"await call('hubspot/contacts/getPage', { limit: 1 }, { paginate: true })",
			)
			expect(paged.exitCode, paged.stdout + paged.stderr).toBe(0)
			expect(paged.body.output ?? paged.body).toMatchObject({
				items: [{ id: '1' }, { id: '2' }],
				pages: 2,
				truncated: false,
			})
			expect(seen).toHaveLength(2)

			const bad = await s.run(
				"await call('hubspot/contacts/getPage', {}, { paginate: true, $saveTo: 'x' })",
			)
			expect(errorOf(bad)?.message).toContain('Unknown call option "$saveTo"')
			expect(errorOf(bad)?.hint).toContain('await file(path).write(result)')

			const badSaveTo = await s.run(
				"await call('hubspot/contacts/getPage', {}, { saveTo: 'out/x.json' })",
			)
			expect(errorOf(badSaveTo)?.code).toBe('INVALID_PARAMS')
			expect(errorOf(badSaveTo)?.message).toContain(
				'Unknown call option "saveTo"',
			)
			expect(errorOf(badSaveTo)?.hint).toContain(
				'await file(path).write(result)',
			)
		})
	})

	describe('Story 7: files', () => {
		test('a download is a TapFile read on demand, copied via file(p).write(d), and relayed to another site as an upload', async () => {
			const csv = 'query,clicks\nshoes,10\nboots,4\n'
			let uploaded: File | undefined
			const { fetch } = upstream(async (req) => {
				if (req.url.hostname.endsWith('posthog.com'))
					return new Response(csv, { headers: { 'content-type': 'text/csv' } })
				uploaded = (req.body as FormData).get('source') as File
				return json({ id: 'v1' })
			})
			const s = session('org/rw', fetch)
			const rows = await s.run(
				"const shot = await call('posthog/heatmapScreenshots/contentRetrieve', { project_id: '1', id: '7' })\nawait file('in/q.csv').write(shot)\nawait file('in/q.csv').read('csv')",
			)
			expect(rows.exitCode, rows.stdout + rows.stderr).toBe(0)
			expect(rows.body.output).toEqual([
				{ query: 'shoes', clicks: '10' },
				{ query: 'boots', clicks: '4' },
			])
			const relay = await s.run(
				"await call('meta/graph/adAccount/createAdvideos', { adAccountId: 'act_1', source: file('in/q.csv'), title: 'relay' })",
			)
			expect(relay.exitCode, relay.stdout + relay.stderr).toBe(0)
			expect(uploaded?.name).toBe('q.csv')
			expect(await uploaded?.text()).toBe(csv)
		})

		test('a 50 MB, 1M-row CSV streams in batches of 200 with no call budget and no leaked fd', async () => {
			const fd = openSync(join(cwd, 'big.csv'), 'w')
			writeSync(fd, 'id,name,value\n')
			const filler = 'x'.repeat(28)
			for (let start = 0; start < 1_000_000; start += 50_000) {
				let chunk = ''
				for (let i = start; i < start + 50_000; i++)
					chunk += `${i},name-${filler}-${i},${i * 3}\n`
				writeSync(fd, chunk)
			}
			closeSync(fd)
			const fds = openFds()
			const s = session('org/ro')
			const streamed = await s.run(
				`let rows = 0, batches = 0, last
for await (const batch of file('big.csv').stream('csv', { batchSize: 200 })) {
	rows += batch.length
	batches++
	last = batch[batch.length - 1]
}
;({ rows, batches, last })`,
			)
			expect(streamed.exitCode, streamed.stdout + streamed.stderr).toBe(0)
			expect(streamed.body.output ?? streamed.body).toMatchObject({
				rows: 1_000_000,
				batches: 5_000,
				last: { id: '999999', value: '2999997' },
			})
			expect(openFds()).toBe(fds)

			// break and throw close the stream too; a cursor never outlives its turn.
			const early = await s.run(
				`let n = 0
for await (const lines of file('big.csv').stream('lines')) { n += lines.length; if (n > 1000) break }
try { for await (const b of file('big.csv').stream('bytes')) throw new Error('stop') } catch {}
n`,
			)
			expect(early.exitCode, early.stdout + early.stderr).toBe(0)
			expect(openFds()).toBe(fds)
		}, 60_000)

		test("stream('bytes') ends cleanly, on a non-empty and on an empty file", async () => {
			const s = session('org/rw')
			const run = await s.run(
				`await file('abc.bin').write('abc')
await file('empty.bin').write('')
const sizes = []
for await (const chunk of file('abc.bin').stream('bytes', { chunkBytes: 2 })) sizes.push(chunk.length)
let empty = 0
for await (const chunk of file('empty.bin').stream('bytes')) empty++
;({ sizes, empty })`,
			)
			expect(run.exitCode, run.stdout + run.stderr).toBe(0)
			expect(run.body.output).toEqual({ sizes: [2, 1], empty: 0 })
		})

		test('CSV append keeps the header column order; a blank single-column cell keeps its row', async () => {
			const s = session('org/rw')
			const appended = await s.run(
				`const f = file('t.csv')
await f.write([{ a: 1, b: 2 }])
await f.append({ b: 3, a: 4 })
await f.append([{ a: 5 }])
await f.read('csv')`,
			)
			expect(appended.exitCode, appended.stdout + appended.stderr).toBe(0)
			expect(appended.body.output).toEqual([
				{ a: '1', b: '2' },
				{ a: '4', b: '3' },
				{ a: '5', b: '' },
			])
			const before = readFileSync(join(cwd, 't.csv'), 'utf8')
			const unknown = await s.run("await file('t.csv').append({ a: 6, c: 7 })")
			expect(errorOf(unknown)?.code).toBe('INVALID_PARAMS')
			expect(errorOf(unknown)?.message).toContain('"c"')
			expect(readFileSync(join(cwd, 't.csv'), 'utf8')).toBe(before)

			const unterminated = await s.run(
				`await file('x.csv').write('a,b\\n1,2', { format: 'text' })
await file('x.csv').append({ a: 3, b: 4 })
await file('x.jsonl').write('{"n":1}')
await file('x.jsonl').append({ n: 2 })
await file('x.txt').write('a')
await file('x.txt').append('b')
;[await file('x.csv').read('csv'), await file('x.jsonl').read(), await file('x.txt').read()]`,
			)
			expect(
				unterminated.exitCode,
				unterminated.stdout + unterminated.stderr,
			).toBe(0)
			expect(unterminated.body.output).toEqual([
				[
					{ a: '1', b: '2' },
					{ a: '3', b: '4' },
				],
				'{"n":1}\n{"n":2}\n',
				'ab',
			])

			const blank = await s.run(
				`const one = file('one.csv')
await one.write([{ a: '' }, { a: 'a' }])
await one.append({ a: '' })
const rows = await one.read('csv')
const streamed = []
for await (const batch of one.stream('csv')) streamed.push(...batch)
;({ rows, streamed })`,
			)
			expect(blank.exitCode, blank.stdout + blank.stderr).toBe(0)
			const rows = [{ a: '' }, { a: 'a' }, { a: '' }]
			expect(blank.body.output).toEqual({ rows, streamed: rows })
		})

		test('a stream cursor is refused in a later turn, even for batches the guest already holds', async () => {
			writeFileSync(join(cwd, 'abc.txt'), 'a\nb\nc\n')
			const s = session('org/ro')
			const first = await s.run(
				`const it = file('abc.txt').stream('lines', { batchSize: 1 })
const one = await it.next()
one.value`,
			)
			expect(first.exitCode, first.stdout + first.stderr).toBe(0)
			expect(first.body.output ?? first.body).toEqual(['a'])
			const later = await s.run('await it.next()')
			expect(later.exitCode).toBe(1)
			expect(errorOf(later)?.message).toContain('This stream is closed')
		})

		test('a line or CSV record over 4 MiB of UTF-8 fails the stream, ASCII or multi-byte', async () => {
			const MAX = 4 * 1024 * 1024
			writeFileSync(join(cwd, 'edge.txt'), `${'x'.repeat(MAX)}\nok\n`)
			writeFileSync(join(cwd, 'ascii.txt'), `${'x'.repeat(MAX + 1)}\nok\n`)
			// 1.5M CJK characters: 4,500,000 bytes, 1.5M UTF-16 code units.
			writeFileSync(join(cwd, 'cjk.txt'), `${'中'.repeat(1_500_000)}\nok\n`)
			writeFileSync(join(cwd, 'ascii.csv'), `a\n${'x'.repeat(MAX + 1)}\nok\n`)
			writeFileSync(
				join(cwd, 'cjk.csv'),
				`a\n"${'中'.repeat(1_500_000)}"\nok\n`,
			)
			const s = session('org/ro')
			const count = (path: string, kind: string) =>
				s.run(
					`let n = 0
for await (const batch of file('${path}').stream('${kind}')) n += batch.length
n`,
				)
			const edge = await count('edge.txt', 'lines')
			expect(edge.exitCode, edge.stdout + edge.stderr).toBe(0)
			expect(edge.body.output ?? edge.body).toBe(2)
			for (const [path, kind] of [
				['ascii.txt', 'lines'],
				['cjk.txt', 'lines'],
				['ascii.csv', 'csv'],
				['cjk.csv', 'csv'],
			] as const) {
				const run = await count(path, kind)
				expect(run.exitCode, `${path}: ${run.stdout}`).toBe(1)
				expect(errorOf(run)?.message).toContain('larger than 4194304 bytes')
			}
		}, 30_000)

		test('an aborted turn settles its concurrent calls and streams, and the session goes on', async () => {
			writeFileSync(join(cwd, 'rows.txt'), 'a\nb\nc\n'.repeat(10_000))
			const fds = openFds()
			let aborted = false
			const { fetch } = upstream(
				(req) =>
					new Promise<Response>((_, reject) => {
						req.signal?.addEventListener('abort', () => {
							aborted = true
							reject(req.signal?.reason)
						})
					}),
			)
			const s = session('org/ro', fetch)
			const hung = await s.run(
				`const kept = 1
await Promise.all([
	call('posthog/alerts/list', { project_id: '1' }),
	(async () => { for await (const b of file('rows.txt').stream('lines', { batchSize: 1 })) await call('posthog/alerts/list', { project_id: '1' }) })(),
])`,
				{ env: { TAP_TIMEOUT_MS: '1500' } },
			)
			expect(hung.exitCode).toBe(1)
			expect(errorOf(hung)?.code).toBe('INTERRUPTED')
			expect(aborted).toBe(true)
			expect(openFds()).toBe(fds)
			const after = await s.run('1 + 1')
			expect(after.body.output ?? after.body).toBe(2)
		})
	})

	describe('operation paths', () => {
		test('an unknown path names its nearest match, its siblings and the peek to read', async () => {
			const s = session('org/ro')
			const unknown = await s.run("await call('posthog/alerts/creat', {})")
			expect(unknown.exitCode).toBe(1)
			const error = errorOf(unknown)!
			expect(error.code).toBe('UNKNOWN_OPERATION')
			expect(error.data).toMatchObject({
				path: 'posthog/alerts/creat',
				didYouMean: 'posthog/alerts/create',
			})
			expect(error.data?.['siblings']).toEqual(
				expect.arrayContaining([
					'posthog/alerts/create',
					'posthog/alerts/list',
				]),
			)
			expect(error.hint).toContain('tap peek posthog/alerts/create')
		})

		test('a site whose name prefixes an installed one is refused at link, before the registry changes', () => {
			const registry = () =>
				readFileSync(join(paths.libsDir, 'registry.json'), 'utf8')
			const before = registry()
			for (const [lib, overlaps] of [
				['posthog/extra', 'posthog'],
				['meta', 'meta/graph'],
			] as const) {
				const copy = siteCopy('pagespeed', `pagespeed-${lib.replace('/', '-')}`)
				editJson(join(copy, 'gen/manifest.json'), (value) => {
					value['lib'] = lib
				})
				expect(() => linkLocalSite(paths, copy)).toThrow(
					/site names must not prefix one another/,
				)
				expect(() => linkLocalSite(paths, copy)).toThrow(`"${overlaps}"`)
				expect(registry()).toEqual(before)
			}
		})
	})

	describe('lint of tap.* misuse', () => {
		test('tap is the project, not a namespace: LINT_DENIED with line, column and the call to make', async () => {
			const s = session('org/ro')
			for (const [code, line, col, hint] of [
				[
					"const n = 1\nawait tap.posthog.alerts.list({ project_id: '1' })",
					2,
					7,
					"call('posthog/alerts/list', params)",
				],
				[
					"await tap.call('posthog/alerts/list')",
					1,
					7,
					'call is a top-level global',
				],
				["await tap.fs.readFile('a.txt')", 1, 7, 'file(path)'],
			] as const) {
				const denied = await s.run(code)
				expect(denied.exitCode, code).toBe(64)
				expect(errorOf(denied), code).toMatchObject({
					code: 'LINT_DENIED',
					line,
					col,
					hint: expect.stringContaining(hint),
				})
			}
			const fine = await s.run(
				'[tap.project, tap.readOnly, tap.sites.length > 0, tap.pins.posthog.projectId]',
			)
			expect(fine.body.output ?? fine.body).toEqual([
				'org/ro',
				true,
				true,
				['1'],
			])
			// The removed `tap.scopes` gets its own hint: omit pinned params, read tap.pins.
			const scopes = await s.run('tap.scopes.posthog.projectId')
			expect(scopes.exitCode).toBe(64)
			expect(errorOf(scopes)).toMatchObject({
				code: 'LINT_DENIED',
				hint: expect.stringContaining('tap.pins'),
			})
		})

		test('a local tap binding is not the project; computed keys under a context field are linted', async () => {
			const s = session('org/rw')
			for (const code of [
				"((tap) => tap.name)({ name: 'ok' })",
				"(function (x, tap) { return tap.name })(0, { name: 'ok' })",
				"[{ name: 'ok' }].map(function (tap) { return tap.name })[0]",
			]) {
				const run = await s.run(code)
				expect(run.exitCode, `${code}: ${run.stdout}`).toBe(0)
				expect(run.body.output ?? run.body, code).toBe('ok')
			}
			// The project is still linted next to (and inside) a shadowing scope.
			const outer = await s.run(
				"const f = (tap) => tap.name\nawait tap.call('posthog/alerts/list')",
			)
			expect(errorOf(outer)?.code).toBe('LINT_DENIED')
			const computed = await s.run(
				"await file('side-effect.txt').write('x')\ntap.pins[tap.call()]",
			)
			expect(computed.exitCode).toBe(64)
			expect(errorOf(computed)).toMatchObject({
				code: 'LINT_DENIED',
				line: 2,
				col: 10,
			})
			expect(existsSync(join(cwd, 'side-effect.txt'))).toBe(false)
		})
	})

	describe('loading boundary', () => {
		test('a turn that calls no site never reads operations.json', async () => {
			const copy = siteCopy('bing', 'bing-broken')
			linkLocalSite(paths, copy)
			configure({ ...ORG_SITES, bing: BING })
			// Corrupt after linking: only a call to bing may notice.
			writeFileSync(join(copy, 'gen/operations.json'), '{ not json')
			writeFileSync(join(copy, 'gen/exec-catalog.json'), '{ not json')
			const { fetch } = upstream(() => json({ results: [], next: null }))
			const s = session('org/rw', fetch)
			const plain = await s.run(
				"await file('out/a.txt').write('x')\n;[1 + 2, tap.sites.includes('bing')]",
			)
			expect(plain.exitCode, plain.stdout + plain.stderr).toBe(0)
			expect(plain.body.output).toEqual([3, true])
			const other = await s.run(
				"(await call('posthog/alerts/list', { project_id: '1' })).results",
			)
			expect(other.exitCode, other.stdout + other.stderr).toBe(0)
			const broken = await s.run("await call('bing/getUserSites')")
			expect(broken.exitCode).toBe(1)
		})

		test('dual-axis ABI fails closed on link/install and enforces each axis independently at load time (P1-4)', async () => {
			// 1. linkLocalSite rejects incompatible discoveryAbiVersion or executeAbiVersion before touching registry/docs.
			const docsBefore = readdirSync(paths.libsDir, { recursive: true })
				.map(String)
				.sort()
			for (const [field, axis] of [
				['discoveryAbiVersion', 'discovery'],
				['executeAbiVersion', 'execute'],
			] as const) {
				const badCopy = siteCopy('bing', `bing-bad-${axis}`)
				editJson(join(badCopy, 'gen/manifest.json'), (m) => {
					m[field] = 999
				})
				let caught: unknown
				try {
					linkLocalSite(paths, badCopy)
				} catch (e) {
					caught = e
				}
				const expectedAbi =
					axis === 'discovery' ? DISCOVERY_ABI_VERSION : EXECUTE_ABI_VERSION
				expect(caught).toMatchObject({
					kind: 'SiteAbiIncompatible',
					data: {
						site: 'bing',
						axis,
						siteVersion: 999,
						requiredVersion: expectedAbi,
					},
				})
				expect(
					(caught as { suggestions?: string[] }).suggestions?.[0],
				).toContain('bun run codegen')
				expect(
					readdirSync(paths.libsDir, { recursive: true }).map(String).sort(),
				).toEqual(docsBefore)

				// Also verify install source gives `tap site.install` hint.
				const badManifest = JSON.parse(
					readFileSync(join(badCopy, 'gen/manifest.json'), 'utf8'),
				)
				let installErr: unknown
				try {
					assertCompatibleSiteManifestAbi(badManifest, 'install')
				} catch (e) {
					installErr = e
				}
				expect(installErr).toMatchObject({
					kind: 'SiteAbiIncompatible',
					data: {
						site: 'bing',
						axis,
						siteVersion: 999,
						requiredVersion: expectedAbi,
					},
				})
				expect(
					(installErr as { suggestions?: string[] }).suggestions?.[0],
				).toContain('tap site.install bing')
			}

			// 2. Link a valid site, then test dual-axis runtime independence + module export check.
			const copy = siteCopy('bing', 'bing-abi-runtime')
			linkLocalSite(paths, copy)
			configure({ ...ORG_SITES, bing: BING })

			// Bump ONLY executeAbiVersion -> call() fails closed, while ./discovery still loads.
			editJson(join(copy, 'gen/manifest.json'), (m) => {
				m['executeAbiVersion'] = 999
			})
			const s = session('org/ro', upstream(() => json({ d: [] })).fetch)
			const execFail = await s.run("await call('bing/getUserSites')")
			expect(execFail.exitCode).toBe(1)
			expect(errorOf(execFail)).toMatchObject({
				code: 'SITE_ABI_INCOMPATIBLE',
				data: expect.objectContaining({
					site: 'bing',
					axis: 'execute',
					siteVersion: 999,
					requiredVersion: EXECUTE_ABI_VERSION,
				}),
			})
			const discOk = await loadSiteDiscovery(getInstalledSite(paths, 'bing'))
			expect(discOk.discoveryAbiVersion).toBe(DISCOVERY_ABI_VERSION)

			// Restore executeAbiVersion and bump ONLY discoveryAbiVersion -> loadSiteDiscovery fails closed, while call() succeeds.
			editJson(join(copy, 'gen/manifest.json'), (m) => {
				m['executeAbiVersion'] = EXECUTE_ABI_VERSION
				m['discoveryAbiVersion'] = 999
			})
			const discFail = await loadSiteDiscovery(
				getInstalledSite(paths, 'bing'),
			).catch((e: unknown) => e)
			expect(discFail).toMatchObject({
				kind: 'SiteAbiIncompatible',
				data: {
					site: 'bing',
					axis: 'discovery',
					siteVersion: 999,
					requiredVersion: DISCOVERY_ABI_VERSION,
				},
			})
			const execOk = await s.run("await call('bing/getUserSites')")
			expect(execOk.exitCode, execOk.stdout + execOk.stderr).toBe(0)
		})
	})
})
