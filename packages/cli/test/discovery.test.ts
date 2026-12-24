// P-0007 discovery stories through the CLI: `tap list` (1), `tap search`,
// `tap peek` within budget (2a) or spilled to a file (2b), symbol and path
// errors (3a/3b), an ABI-incompatible installed site (8), and the
// `site.*` / `sdk.generate` commands around them.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LIST_BUDGET_BYTES } from '../src/discovery/format.ts'
import { linkLocalSite } from '../src/installed-sites.ts'
import { resolveTapPaths, type TapPaths } from '../src/paths.ts'
import { SITES, tap, type TapRun } from './support/tap.ts'

const LINKED = [
	'ahrefs',
	'bing',
	'google-analytics',
	'google-play',
	'meta-graph',
	'posthog',
] as const

let work: string
let paths: TapPaths
const saved: Record<string, string | undefined> = {}
const ENV_KEYS = ['TAP_HOME', 'TAP_CONFIG', 'TAP_CACHE_DIR']

const bytes = (text: string) => Buffer.byteLength(text, 'utf8')
const csvOf = (run: TapRun) => run.stdout.split('---\n').at(-1) ?? ''
const errorOf = (run: TapRun) => run.body.$tap?.error
const noticesOf = (run: TapRun) => run.body.$tap?.notices ?? []
const continueOf = (run: TapRun) =>
	(run.body.$tap as { continue?: string } | undefined)?.continue

beforeAll(() => {
	work = realpathSync(mkdtempSync(join(tmpdir(), 'tap-discovery-')))
	for (const key of ENV_KEYS) saved[key] = process.env[key]
	process.env['TAP_HOME'] = join(work, '.tap')
	delete process.env['TAP_CONFIG']
	delete process.env['TAP_CACHE_DIR']
	paths = resolveTapPaths()
})

afterAll(() => {
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key]
		else process.env[key] = saved[key]
	}
	rmSync(work, { recursive: true, force: true })
})

describe('discovery on an empty catalog', () => {
	test('tap list says no site is installed and how to add one', async () => {
		const run = await tap(['list'])
		expect(run.exitCode).toBe(0)
		expect(noticesOf(run).join('\n')).toContain('No sites installed')
	})
})

describe('discovery stories', () => {
	beforeAll(() => {
		for (const site of LINKED) linkLocalSite(paths, join(SITES, site))
	})

	describe('Story 1: tap list walks the tree', () => {
		test('the root lists namespaces and sites with depth and op counts', async () => {
			const run = await tap(['list'])
			expect(run.exitCode).toBe(0)
			const csv = csvOf(run)
			expect(csv.split('\n')[0]).toBe('entry,depth,ops,description')
			expect(csv).toMatch(/^google\/,\d,\d+,"?2 sites: analytics, play/m)
			expect(csv).toMatch(/^meta\/,\d,1568,"?graph: /m)
			expect(csv).toMatch(/^bing\/,1,\d+,/m)
			expect(csv).toMatch(/^posthog\/,2,\d+,/m)
		})

		test('a namespace lists its sites; a flat site lists its operations', async () => {
			const google = await tap(['list', 'google'])
			expect(csvOf(google)).toMatch(/^analytics\/,2,\d+,/m)
			expect(csvOf(google)).toMatch(/^play\/,2,\d+,/m)

			const bing = await tap(['list', 'bing'])
			expect(bing.exitCode).toBe(0)
			const csv = csvOf(bing)
			expect(csv.split('\n')[0]).toBe('op,effect,in,out,summary')
			expect(csv).toMatch(/^getQueryStats,r,/m)
		})

		test('a large site pages its domains within the list budget, with a continue command and site facts', async () => {
			const first = await tap(['list', 'meta/graph'])
			expect(first.exitCode).toBe(0)
			expect(bytes(first.stdout)).toBeLessThanOrEqual(LIST_BUDGET_BYTES)
			expect(csvOf(first).split('\n')[0]).toBe('entry,ops,rw')
			expect(continueOf(first)).toBe('tap list meta/graph --offset=50')
			const notices = noticesOf(first).join('\n')
			expect(notices).toMatch(
				/Showing 1-50\/\d+ domains\. Narrow with: tap search 'meta\/graph\/\*\*\/<pattern>'/,
			)
			expect(notices).toMatch(
				/meta\/graph v\d+\.\d+\.\d+ \(1568 ops\) \| creds: accessToken, appSecret/,
			)

			const second = await tap(['list', 'meta/graph', '--offset=50'])
			expect(noticesOf(second).join('\n')).toMatch(
				/Showing 51-100\/\d+ domains/,
			)
			const firstRows = new Set(csvOf(first).split('\n').slice(1))
			for (const row of csvOf(second).split('\n').slice(1).filter(Boolean))
				expect(firstRows.has(row)).toBe(false)
		})

		test('--depth=2 on a site lists every operation as domain/op rows', async () => {
			const run = await tap(['list', 'posthog', '--depth=2'])
			expect(run.exitCode).toBe(0)
			expect(bytes(run.stdout)).toBeLessThanOrEqual(LIST_BUDGET_BYTES)
			const csv = csvOf(run)
			expect(csv.split('\n')[0]).toBe('op,effect,in,out,summary')
			expect(csv).toMatch(/^[a-zA-Z]+\/[a-zA-Z]+,[rw]\$?,/m)
			expect(continueOf(run)).toMatch(
				/^tap list posthog --depth=2 --offset=\d+$/,
			)
		})

		test('a domain lists its operations with effect and in/out complexity', async () => {
			const run = await tap(['list', 'posthog/alerts'])
			expect(csvOf(run)).toMatch(/^create,w,d\d+(\(\d+t\))?,d\d+/m)
			expect(csvOf(run)).toMatch(/^list,r,/m)
		})

		test('a typo is UNKNOWN_PATH with a suggestion; an operation is NOT_A_DIRECTORY', async () => {
			const typo = await tap(['list', 'posthg'])
			expect(typo.exitCode).not.toBe(0)
			expect(errorOf(typo)?.code).toBe('UNKNOWN_PATH')
			expect(errorOf(typo)?.hint).toBe(
				'Did you mean "posthog"? tap list posthog',
			)

			const op = await tap(['list', 'posthog/query/create'])
			expect(errorOf(op)?.code).toBe('NOT_A_DIRECTORY')
			expect(errorOf(op)?.hint).toBe('tap peek posthog/query/create')
		})
	})

	describe('tap search', () => {
		test('a field name finds the operations that take it', async () => {
			const run = await tap(['search', 'breakdown_limit', '--limit=3'])
			expect(run.exitCode).toBe(0)
			const csv = csvOf(run)
			expect(csv.split('\n')[0]).toBe('kind,target,effect,in,out,summary')
			expect(csv).toMatch(
				/^field,posthog#BreakdownFilter\.breakdown_limit,,,,"used by posthog\/query\/create/m,
			)
			expect(continueOf(run)).toBe(
				'tap search breakdown_limit --limit=3 --offset=3',
			)
			expect(noticesOf(run).join('\n')).toMatch(
				/Inspect: tap peek posthog#BreakdownFilter/,
			)
		})

		test('a path glob lists matching operations only', async () => {
			const run = await tap(['search', 'posthog/alerts/*'])
			expect(run.exitCode).toBe(0)
			const lines = csvOf(run).split('\n').filter(Boolean)
			expect(lines[0]).toBe('path,effect,in,out,summary')
			for (const row of lines.slice(1))
				expect(row).toMatch(/^posthog\/alerts\/[a-zA-Z]+,/)
			expect(
				lines.slice(1).some((r) => r.startsWith('posthog/alerts/create,w')),
			).toBe(true)
		})

		test('--effect=w and --kind=op narrow a keyword search', async () => {
			const run = await tap([
				'search',
				'alert',
				'--kind=op',
				'--effect=w',
				'--path=posthog/**',
			])
			const rows = csvOf(run).split('\n').filter(Boolean).slice(1)
			expect(rows.length).toBeGreaterThan(0)
			for (const row of rows) expect(row).toMatch(/^posthog\/[^,]+,w/)
		})

		test('a glob that matches nothing points back to tap list', async () => {
			const run = await tap(['search', 'posthog/**/zzzz*'])
			expect(run.exitCode).toBe(0)
			expect(noticesOf(run).join('\n')).toContain(
				'Browse instead: tap list posthog',
			)
		})
	})

	describe('Story 2: tap peek within budget', () => {
		test('2a: a huge params type stops at the 12 KB depth-3 budget and lists what remains', async () => {
			const run = await tap([
				'peek',
				'posthog/query/create#params',
				'--depth=3',
			])
			expect(run.exitCode).toBe(0)
			expect(bytes(run.stdout)).toBeLessThanOrEqual(12 * 1024)
			const notices = noticesOf(run).join('\n')
			expect(notices).toMatch(
				/Reached 12 KB budget \(\d+\/\d{3,} types shown\)\. Drill specific branches: tap peek posthog#\w+ posthog#\w+ --depth=3/,
			)
			const remaining =
				(run.body.$tap as { remaining?: string[] }).remaining ?? []
			expect(remaining).toHaveLength(21)
			expect(remaining.at(-1)).toMatch(/^\.\.\. \(\+\d+ more\)$/)
			expect(run.stdout).toContain('// posthog/query/create#params')
		})

		test('2b: one declaration larger than the budget spills to a file and shows a preview', async () => {
			const run = await tap(['peek', 'ahrefs#SiteAuditPageExplorerResponse'])
			expect(run.exitCode).toBe(0)
			const truncated = run.body.$tap?.truncated as {
				bytes: number
				lines: number
				outFile: string
			}
			expect(
				truncated.outFile.startsWith(join(paths.homeDir, 'cache/spill/')),
			).toBe(true)
			expect(truncated.outFile).toMatch(/\.d\.ts$/)
			expect(statSync(truncated.outFile).size).toBe(truncated.bytes)
			expect(truncated.bytes).toBeGreaterThan(12 * 1024)
			expect(bytes(run.stdout)).toBeLessThan(4 * 1024)
			expect(readFileSync(truncated.outFile, 'utf8')).toContain(
				'type SiteAuditPageExplorerResponse = {',
			)
			expect(noticesOf(run).join('\n')).toContain(
				`rg '<field>' ${truncated.outFile}`,
			)
		})

		test('several targets share one budget; skipped ones are named', async () => {
			const run = await tap([
				'peek',
				'posthog/query/create#params',
				'bing/getQueryStats',
				'--depth=3',
			])
			expect(run.exitCode).toBe(0)
			expect(bytes(run.stdout)).toBeLessThanOrEqual(12 * 1024)
			expect(noticesOf(run).join('\n')).toContain(
				'Budget spent before bing/getQueryStats',
			)
		})
	})

	describe('Story 3: peek errors carry the next command', () => {
		test('3a: a bare type name shared by sites is AMBIGUOUS_SYMBOL; a typo is UNKNOWN_SYMBOL', async () => {
			const ambiguous = await tap(['peek', 'User'])
			expect(errorOf(ambiguous)?.code).toBe('AMBIGUOUS_SYMBOL')
			expect(errorOf(ambiguous)?.hint).toContain('meta/graph#User')
			expect(errorOf(ambiguous)?.hint).toContain('posthog#User')

			const typo = await tap(['peek', 'Usr'])
			expect(errorOf(typo)?.code).toBe('UNKNOWN_SYMBOL')
			expect(
				errorOf(typo)?.did_you_mean ?? errorOf(typo)?.data?.['didYouMean'],
			).toContain('posthog#User')
		})

		test('3b: an unknown operation suggests the nearest and lists its siblings', async () => {
			const run = await tap(['peek', 'posthog/alerts/creat'])
			expect(errorOf(run)?.code).toBe('UNKNOWN_OPERATION')
			expect(errorOf(run)?.hint).toBe(
				'Did you mean "posthog/alerts/create"? tap peek posthog/alerts/create',
			)
			const siblings = errorOf(run)?.data?.['siblings'] as string[]
			expect(siblings).toContain('posthog/alerts/list')
			expect(siblings.length).toBeLessThanOrEqual(20)
		})

		test('a directory is NOT_A_TARGET and points at tap list', async () => {
			const run = await tap(['peek', 'posthog/alerts'])
			expect(errorOf(run)?.code).toBe('NOT_A_TARGET')
			expect(errorOf(run)?.hint).toContain('tap list posthog/alerts')
		})
	})

	describe('budgets count the whole printed reply', () => {
		const pages: [string, string[]][] = [
			[
				'list posthog --depth=2',
				['list', 'posthog', '--depth=2', '--limit=100'],
			],
			['search meta/graph/**', ['search', 'meta/graph/**', '--limit=100']],
			[
				'list meta/graph/adAccount',
				['list', 'meta/graph/adAccount', '--limit=100'],
			],
		]
		for (const [name, argv] of pages)
			test(`${name} --limit=100 fits 8 KB and continues where it stopped`, async () => {
				const run = await tap(argv)
				expect(run.exitCode).toBe(0)
				expect(bytes(run.stdout)).toBeLessThanOrEqual(LIST_BUDGET_BYTES)
				const rows = csvOf(run).split('\n').filter(Boolean).length - 1
				expect(rows).toBeGreaterThan(10)
				expect(rows).toBeLessThan(100)
				expect(continueOf(run)).toEndWith(`--offset=${rows}`)
				expect(noticesOf(run).join('\n')).toContain(`Showing 1-${rows}/`)
			})

		const TEN = [
			'posthog/query/create#params',
			'posthog/insights/create#params',
			'posthog/alerts/create',
			'meta/graph/adAccount/getInsights',
			'ahrefs/siteExplorer/domainRating',
			'google/analytics/data/runReport',
			'google/play/edits/insert',
			'bing/getQueryStats',
			'posthog/experiments/create',
			'meta/graph/campaign/get',
		]
		for (const [depth, budget] of [
			[2, 10 * 1024],
			[3, 12 * 1024],
		] as const)
			test(`ten peek targets at depth ${depth} fit ${budget / 1024} KB`, async () => {
				const run = await tap(['peek', ...TEN, `--depth=${depth}`])
				expect(run.exitCode, run.stdout).toBe(0)
				expect(bytes(run.stdout)).toBeLessThanOrEqual(budget)
				expect(noticesOf(run).join('\n')).toContain('Budget spent before')
			})
	})

	describe('paging past the end and query forms', () => {
		test('an offset past the last row says so, with no reversed range or did-you-mean', async () => {
			const list = await tap(['list', 'posthog/alerts', '--offset=17'])
			expect(list.exitCode).toBe(0)
			expect(noticesOf(list)).toEqual([
				'Offset 17 is past the last of 17 ops. First page: tap list posthog/alerts',
			])
			expect(continueOf(list)).toBeUndefined()

			const search = await tap([
				'search',
				'google/analytics/data/runReport',
				'--offset=1',
			])
			expect(noticesOf(search)).toEqual([
				'Offset 1 is past the last of 1 matches. First page: tap search google/analytics/data/runReport',
			])
		})

		test('/pattern/flags is a regex even though it holds slashes', async () => {
			const run = await tap(['search', '/runReport$/i', '--kind=op'])
			expect(run.exitCode).toBe(0)
			expect(csvOf(run)).toMatch(/^google\/analytics\/data\/runReport,r,/m)
		})

		test('--path scopes field hits and their used-by list to the operations it names', async () => {
			const elsewhere = await tap([
				'search',
				'breakdown_limit',
				'--kind=field',
				'--path=posthog/alerts/destinationsDeleteCreate',
			])
			expect(csvOf(elsewhere)).not.toContain('breakdown_limit')

			const scoped = await tap([
				'search',
				'breakdown_limit',
				'--kind=field',
				'--path=posthog/query/create',
			])
			expect(csvOf(scoped)).toContain(
				'field,posthog#BreakdownFilter.breakdown_limit,,,,used by posthog/query/create\n',
			)
		})

		test('a path glob honors --kind', async () => {
			for (const kind of ['field', 'type'] as const) {
				const run = await tap([
					'search',
					'posthog/alerts/**',
					`--kind=${kind}`,
					'--limit=5',
				])
				const rows = csvOf(run).split('\n').filter(Boolean).slice(1)
				expect(rows.length).toBe(5)
				for (const row of rows)
					expect(row.startsWith(`${kind},posthog#`)).toBe(true)
			}
		})
	})
})

describe('Story 8 and site.*', () => {
	let home: string

	beforeAll(() => {
		home = join(work, '.tap-sites')
	})

	const run = (argv: string[], cwd?: string) =>
		tap(argv, { env: { TAP_HOME: home }, ...(cwd ? { cwd } : {}) })

	test('site.link reports operations; site.remove takes the site out of the catalog', async () => {
		const linked = await run(['site.link', join(SITES, 'bing')])
		expect(linked.exitCode, linked.stdout + linked.stderr).toBe(0)
		expect(linked.body.output).toMatchObject({
			site: 'bing',
			source: 'link',
			operations: { read: expect.any(Number), write: expect.any(Number) },
		})
		expect(linked.stdout).toContain('tap list bing')
		expect(csvOf(await run(['list']))).toMatch(/^bing\//m)

		const removed = await run(['site.remove', 'bing'])
		expect(removed.exitCode, removed.stdout + removed.stderr).toBe(0)
		expect(noticesOf(await run(['list'])).join('\n')).toContain(
			'No sites installed',
		)

		const again = await run(['site.remove', 'bing'])
		expect(again.exitCode).not.toBe(0)
		expect(errorOf(again)?.code).toBe('INVALID_PARAMS')
	})

	test('a site.link that fails verification leaves the installed site working', async () => {
		const good = await run(['site.link', join(SITES, 'bing')])
		expect(good.exitCode, good.stdout + good.stderr).toBe(0)
		const registry = join(home, 'libs/registry.json')
		const before = readFileSync(registry, 'utf8')

		// Same lib, a manifest that passes and a ./discovery built for ABI 99.
		const bad = join(work, 'bing-bad')
		cpSync(join(SITES, 'bing'), bad, {
			recursive: true,
			filter: (src) => !src.includes('node_modules'),
		})
		symlinkSync(join(SITES, 'bing/node_modules'), join(bad, 'node_modules'))
		writeFileSync(
			join(bad, 'gen/discovery.ts'),
			`export * from ${JSON.stringify(join(SITES, 'bing/gen/discovery.ts'))}\nexport const discoveryAbiVersion = 99\n`,
		)
		// And one whose manifest declares another execute ABI.
		const badManifest = join(work, 'bing-bad-manifest')
		cpSync(bad, badManifest, { recursive: true, verbatimSymlinks: true })
		cpSync(
			join(SITES, 'bing/gen/discovery.ts'),
			join(badManifest, 'gen/discovery.ts'),
		)
		const manifest = JSON.parse(
			readFileSync(join(badManifest, 'gen/manifest.json'), 'utf8'),
		)
		manifest.executeAbiVersion = 99
		writeFileSync(
			join(badManifest, 'gen/manifest.json'),
			JSON.stringify(manifest),
		)

		for (const [dir, axis] of [
			[bad, 'discovery'],
			[badManifest, 'execute'],
		] as const) {
			const failed = await run(['site.link', dir])
			expect(errorOf(failed)?.code).toBe('SITE_ABI_INCOMPATIBLE')
			expect(errorOf(failed)?.data).toMatchObject({
				site: 'bing',
				axis,
				siteVersion: 99,
			})
			expect(readFileSync(registry, 'utf8')).toBe(before)
		}
		const list = await run(['list', 'bing'])
		expect(list.exitCode, list.stdout).toBe(0)
		expect(csvOf(list)).toMatch(/^getQueryStats,r,/m)
		const peek = await run(['peek', 'bing/getQueryStats'])
		expect(peek.exitCode, peek.stdout).toBe(0)
		expect(peek.stdout).toContain('// bing/getQueryStats')
		await run(['site.remove', 'bing'])
	})

	test('8: an installed site built for another discovery ABI fails closed with an upgrade hint', async () => {
		const copy = join(work, 'posthog-old')
		mkdirSync(join(copy, 'gen'), { recursive: true })
		writeFileSync(
			join(copy, 'package.json'),
			readFileSync(join(SITES, 'posthog/package.json')),
		)
		const manifest = JSON.parse(
			readFileSync(join(SITES, 'posthog/gen/manifest.json'), 'utf8'),
		) as Record<string, unknown>
		manifest['discoveryAbiVersion'] = 999
		writeFileSync(join(copy, 'gen/manifest.json'), JSON.stringify(manifest))
		const registry = join(home, 'libs/registry.json')
		mkdirSync(join(home, 'libs'), { recursive: true })
		writeFileSync(
			registry,
			JSON.stringify({
				version: 1,
				sites: { posthog: { packageDir: copy, source: 'install' } },
			}),
		)

		for (const argv of [
			['list', 'posthog'],
			['peek', 'posthog/alerts/create'],
		]) {
			const out = await run(argv)
			expect(out.exitCode).not.toBe(0)
			expect(errorOf(out)?.code).toBe('SITE_ABI_INCOMPATIBLE')
			expect(errorOf(out)?.hint).toBe(
				'Upgrade the site package: tap site.install posthog',
			)
			expect(errorOf(out)?.data).toMatchObject({
				site: 'posthog',
				axis: 'discovery',
				siteVersion: 999,
			})
		}
		rmSync(registry)
	})

	test('sdk.generate projects a project config and reports drift with --check', async () => {
		const project = join(work, 'app')
		mkdirSync(join(project, 'node_modules/@celados'), { recursive: true })
		symlinkSync(
			join(SITES, 'bing'),
			join(project, 'node_modules/@celados/tap-site-bing'),
		)
		writeFileSync(
			join(project, 'tap.sdk.ts'),
			"export default { output: 'gen', targets: ['bing/getQueryStats'] }\n",
		)
		const stale = await run(['sdk.generate', '--check'], project)
		expect(stale.exitCode).not.toBe(0)
		expect(errorOf(stale)?.code).toBe('SDK_DRIFT')
		expect(existsSync(join(project, 'gen'))).toBe(false)

		const wrote = await run(['sdk.generate'], project)
		expect(wrote.exitCode, wrote.stdout + wrote.stderr).toBe(0)
		expect(wrote.body.output).toMatchObject({
			sites: [
				{ site: 'bing', file: 'gen/bing.ts', operations: 1, changed: true },
			],
		})
		const fresh = await run(['sdk.generate', '--check'], project)
		expect(fresh.exitCode, fresh.stdout + fresh.stderr).toBe(0)

		const typo = await run(['sdk.generate', '--config=missing.sdk.ts'], project)
		expect(typo.exitCode).not.toBe(0)
		expect(errorOf(typo)?.code).toMatch(/^[A-Z_]+$/)
	})
})
