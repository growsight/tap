// P-0007 PR 3 acceptance gates ⑦, ⑧ and ⑨:
//   ⑦ Database independence & interleaving safety (Story 6): execution never
//      touches SQLite; concurrent cold builds have zero SQLITE_BUSY and no WAL;
//      `search × site.rebuild` anti-interleaving discards drifted builds; 60s
//      grace GC never deletes fresh concurrent snapshots; corrupt/truncated DBs
//      self-heal automatically.
//   ⑧ Discovery & SQL stress acceptance (Story 5 + `site.rebuild`): runaway
//      SQL capped to 20 rows / 10 projected paths within 10/12 KB stdout;
//      wrong table hints inline all 4 public view DDLs; read-only authorizer
//      rejects ATTACH/DELETE/UPDATE/INSERT/DROP/PRAGMA/multi-stmt/private
//      tables with SQL_READONLY_VIOLATION; slow Cartesian join triggers Worker
//      termination (SQL_TIMEOUT); `site.rebuild` syncs linked dev checkouts.
//   ⑨ Cold worktree no-gen dev flow: `ensureSiteBuilt` & `tap site.link` work
//      on clean checkouts without `gen/`, concurrent builds are safe, and
//      semantic contract baseline detects drift cleanly.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import {
	computeContractBaseline,
	diffContractBaseline,
	ensureSiteBuilt,
	readContractBaseline,
} from '../../codegen/src/index.ts'
import {
	buildCatalogSnapshot,
	catalogDbDir,
	catalogDbPath,
	computeCatalogFingerprint,
	pruneCatalogSnapshots,
} from '../src/catalog-db.ts'
import { LIST_BUDGET_BYTES } from '../src/discovery/format.ts'
import { linkLocalSite, scanInstalledSites } from '../src/installed-sites.ts'
import { resolveTapPaths, type TapPaths } from '../src/paths.ts'
import { writeTapConfig } from './support/config.ts'
import {
	builtTap,
	createSession,
	exec,
	REPO_ROOT,
	SITES,
	tap,
	type TapRun,
} from './support/tap.ts'

const bytes = (text: string) => Buffer.byteLength(text, 'utf8')
const csvOf = (run: TapRun) => run.stdout.split('---\n').at(-1) ?? ''
const errorOf = (run: TapRun) => run.body.$tap?.error
const noticesOf = (run: TapRun) => run.body.$tap?.notices ?? []

describe('Gate ⑦: SQLite independence, concurrency, interleaving and self-healing (Story 6)', () => {
	let work: string
	let home: string
	let cache: string
	let env: Record<string, string>
	let paths: TapPaths
	const saved: Record<string, string | undefined> = {}
	const ENV_KEYS = ['TAP_HOME', 'TAP_CONFIG', 'TAP_CACHE_DIR', 'TEST_BING_KEY']

	beforeAll(() => {
		work = realpathSync(mkdtempSync(join(tmpdir(), 'tap-gate7-')))
		home = join(work, '.tap')
		cache = join(work, '.cache')
		env = { TAP_HOME: home, TAP_CACHE_DIR: cache, TEST_BING_KEY: 'bing-secret' }
		for (const k of ENV_KEYS) saved[k] = process.env[k]
		Object.assign(process.env, env)
		delete process.env['TAP_CONFIG']
		paths = resolveTapPaths()
		linkLocalSite(paths, join(SITES, 'bing'))
		linkLocalSite(paths, join(SITES, 'ahrefs'))
		linkLocalSite(paths, join(SITES, 'posthog'))
		writeTapConfig(paths, {
			org: {
				sites: {
					bing: {
						account: {
							provider: 'bing',
							credentials: { apiKey: 'env:TEST_BING_KEY' },
						},
						pins: { siteUrl: 'https://example.com' },
					},
				},
			},
		})
	})

	afterAll(() => {
		for (const k of ENV_KEYS) {
			if (saved[k] === undefined) delete process.env[k]
			else process.env[k] = saved[k]
		}
		rmSync(work, { recursive: true, force: true })
	})

	test('6a: deleting the entire cache dir leaves call(), --help, project.* and repl.exec 100% functional without creating SQLite', async () => {
		rmSync(cache, { recursive: true, force: true })
		expect(existsSync(cache)).toBe(false)

		const cwd = join(work, 'exec-cwd')
		mkdirSync(cwd, { recursive: true })
		const seen: string[] = []
		const id = await createSession('org', { cwd, env })
		const turn = await exec(
			id,
			"await call('bing/getQueryStats', { siteUrl: 'https://example.com' })",
			{
				cwd,
				env,
				fetch: async (input) => {
					seen.push(String(input))
					return Response.json({ d: [{ Query: 'tap', Clicks: 42 }] })
				},
			},
		)
		expect(turn.exitCode, turn.stdout + turn.stderr).toBe(0)
		expect(seen).toHaveLength(1)
		expect(existsSync(catalogDbDir(paths))).toBe(false)

		// Built CLI execution/metadata commands must not even load catalog-db.
		const builtCreated = await builtTap(
			['repl.create', "{ project: 'org', purpose: 'gate7' }"],
			{ cwd, env },
		)
		expect(
			builtCreated.exitCode,
			builtCreated.stdout + builtCreated.stderr,
		).toBe(0)
		const builtId = builtCreated.body['id'] as string
		for (const argv of [
			['--help'],
			['project.list'],
			['repl.list'],
			['repl.exec', '--id', builtId, '--code', '1 + 2'],
		]) {
			const res = await builtTap(argv, { cwd, env })
			expect(res.exitCode, res.stdout + res.stderr).toBe(0)
			expect(res.loaded).not.toContain('catalog')
			expect(res.loaded).not.toContain('catalog-db')
		}
		expect(existsSync(catalogDbDir(paths))).toBe(false)
	})

	test('6b: concurrent cold discovery builds produce zero SQLITE_BUSY, no WAL sidecars, and consistent results', async () => {
		rmSync(cache, { recursive: true, force: true })
		const runs = await Promise.all([
			builtTap(['list'], { env }),
			builtTap(['search', 'posthog/alerts/*'], { env }),
			builtTap(['peek', 'bing/getQueryStats'], { env }),
			builtTap(
				[
					'query',
					'SELECT site, COUNT(*) AS n FROM ops GROUP BY site ORDER BY site',
				],
				{ env },
			),
		])
		for (const run of runs) {
			expect(run.exitCode, run.stdout + run.stderr).toBe(0)
			expect(run.stderr).not.toContain('SQLITE_BUSY')
		}
		expect(csvOf(runs[3]!)).toContain('bing,62')
		expect(csvOf(runs[3]!)).toContain('posthog,3065')

		const files = readdirSync(catalogDbDir(paths))
		expect(files.filter((f) => f.endsWith('.db'))).toHaveLength(1)
		expect(files.some((f) => f.endsWith('-wal') || f.endsWith('-shm'))).toBe(
			false,
		)
		expect(files.some((f) => f.startsWith('.tmp-'))).toBe(false)
	})

	test('6b: search × site.rebuild interleaving discards stale temp DB and never writes new data into old fingerprint', async () => {
		const isoHome = join(work, '.tap-interleave')
		const isoCache = join(work, '.cache-interleave')
		const isoPaths: TapPaths = {
			homeDir: isoHome,
			configPath: join(isoHome, 'tap.config.ts'),
			libsDir: join(isoHome, 'libs'),
			cacheDir: isoCache,
		}
		linkLocalSite(isoPaths, join(SITES, 'bing'))
		const fpBefore = computeCatalogFingerprint(
			scanInstalledSites(isoPaths).sites,
		)
		const seenAttempts: string[] = []

		const result = await buildCatalogSnapshot(isoPaths, {
			onBeforePublish: ({ fingerprint, attempt }) => {
				seenAttempts.push(`${attempt}:${fingerprint}`)
				if (attempt === 1) {
					// Simulate concurrent site.link / site.rebuild changing the site set mid-hydration.
					linkLocalSite(isoPaths, join(SITES, 'pagespeed'))
				}
			},
		})

		const fpAfter = computeCatalogFingerprint(
			scanInstalledSites(isoPaths).sites,
		)
		expect(fpAfter).not.toBe(fpBefore)
		expect(seenAttempts).toHaveLength(2)
		expect(result.fingerprint).toBe(fpAfter)
		expect(result.sites.map((s) => s.lib)).toEqual(['bing', 'pagespeed'])
		// Old fingerprint DB must NOT have been published with drifted data.
		expect(existsSync(catalogDbPath(isoPaths, fpBefore))).toBe(false)
		expect(existsSync(catalogDbPath(isoPaths, fpAfter))).toBe(true)
		expect(
			readdirSync(catalogDbDir(isoPaths)).filter((f) => f.startsWith('.tmp-')),
		).toEqual([])
	})

	test('6b: safe GC deletes only expired snapshots (>60s) and preserves fresh concurrent snapshots', async () => {
		const dir = catalogDbDir(paths)
		mkdirSync(dir, { recursive: true })
		const activeFp = computeCatalogFingerprint(scanInstalledSites(paths).sites)
		const oldSnap = join(dir, '0000000000000001.db')
		const freshSnap = join(dir, '0000000000000002.db')
		const oldTmp = join(dir, '.tmp-stale-123.db')
		writeFileSync(oldSnap, 'stale')
		writeFileSync(freshSnap, 'fresh')
		writeFileSync(oldTmp, 'stale-tmp')
		const twoMinutesAgo = new Date(Date.now() - 120_000)
		utimesSync(oldSnap, twoMinutesAgo, twoMinutesAgo)
		utimesSync(oldTmp, twoMinutesAgo, twoMinutesAgo)

		const pruned = pruneCatalogSnapshots(paths, activeFp)
		expect(pruned).toBe(1)
		expect(existsSync(oldSnap)).toBe(false)
		expect(existsSync(oldTmp)).toBe(false)
		expect(existsSync(freshSnap)).toBe(true)
		expect(existsSync(catalogDbPath(paths, activeFp))).toBe(true)
		rmSync(freshSnap, { force: true })
	})

	test('State 4: corrupt, truncated, and 0-byte DB files self-heal automatically on list and query', async () => {
		const activeFp = computeCatalogFingerprint(scanInstalledSites(paths).sites)
		const dbFile = catalogDbPath(paths, activeFp)
		expect(existsSync(dbFile)).toBe(true)
		const validBytes = readFileSync(dbFile)

		const corruptions: [string, Uint8Array | string][] = [
			['garbage bytes', 'not a sqlite file at all!!!'],
			['truncated 128B header', validBytes.subarray(0, 128)],
			['0-byte empty file', ''],
		]

		for (const [_label, payload] of corruptions) {
			writeFileSync(dbFile, payload)
			const listRun = await builtTap(['list', 'bing'], { env })
			expect(listRun.exitCode, listRun.stdout + listRun.stderr).toBe(0)
			expect(csvOf(listRun)).toMatch(/^getQueryStats,r,/m)

			writeFileSync(dbFile, payload)
			const sqlRun = await builtTap(
				['query', "SELECT COUNT(*) AS n FROM ops WHERE site = 'bing'"],
				{ env },
			)
			expect(sqlRun.exitCode, sqlRun.stdout + sqlRun.stderr).toBe(0)
			expect(csvOf(sqlRun)).toContain('n\n62\n')
		}
	}, 15_000)
})

describe('Gate ⑧: tap query, Story 5 stress tests, eager warmup & site.rebuild', () => {
	let work: string
	let home: string
	let cache: string
	let env: Record<string, string>
	let paths: TapPaths

	beforeAll(() => {
		work = realpathSync(mkdtempSync(join(tmpdir(), 'tap-gate8-')))
		home = join(work, '.tap')
		cache = join(work, '.cache')
		env = { TAP_HOME: home, TAP_CACHE_DIR: cache }
		paths = {
			homeDir: home,
			configPath: join(home, 'tap.config.ts'),
			libsDir: join(home, 'libs'),
			cacheDir: cache,
		}
		for (const dir of [
			'ahrefs',
			'bing',
			'dataforseo',
			'meta-graph',
			'posthog',
		]) {
			linkLocalSite(paths, join(SITES, dir))
		}
	})

	afterAll(() => {
		rmSync(work, { recursive: true, force: true })
	})

	test('tap query --help inlines all 4 public views DDL, stdin flag, and heredoc examples', async () => {
		const help = await builtTap(['query', '--help'], { env })
		expect(help.exitCode).toBe(0)
		for (const needle of [
			'CREATE VIEW ops',
			'CREATE VIEW op_fields',
			'CREATE VIEW schemas',
			'CREATE VIEW notes',
			'stdin: `--sql -`',
			"tap query --sql - <<'SQL'",
			"tap query --project params --sql - <<'SQL'",
		]) {
			expect(help.stdout).toContain(needle)
		}
	})

	test('tap query supports --sql - stdin/heredoc pipe with --project params and short positional one-liners', async () => {
		const piped = await builtTap(
			['query', '--project', 'params', '--sql', '-'],
			{
				env,
				stdin: [
					'-- multi-line heredoc SQL with single quotes',
					'SELECT o.path, f.field, f.type_name',
					'FROM ops o',
					'JOIN op_fields f ON f.path = o.path',
					"WHERE o.site = 'bing' AND f.dir = 'in'",
					'ORDER BY o.path, f.field',
					'LIMIT 3',
					'',
				].join('\n'),
			},
		)
		expect(piped.exitCode, piped.stdout + piped.stderr).toBe(0)
		expect(piped.stdout).toContain('path,field,type_name')
		expect(piped.stdout).toContain('bing/')
		expect(piped.stdout).toContain('---\n')

		const pipedPure = await builtTap(['query', '--sql', '-'], {
			env,
			stdin:
				"SELECT site, COUNT(*) AS n FROM ops WHERE site = 'bing' GROUP BY site\n",
		})
		expect(pipedPure.exitCode, pipedPure.stdout + pipedPure.stderr).toBe(0)
		expect(csvOf(pipedPure)).toBe('site,n\nbing,62\n')

		const oneLiner = await builtTap(
			[
				'query',
				'SELECT site, COUNT(*) AS n FROM ops GROUP BY site ORDER BY site',
			],
			{ env },
		)
		expect(oneLiner.exitCode, oneLiner.stdout + oneLiner.stderr).toBe(0)
		expect(csvOf(oneLiner)).toContain('bing,62')
		expect(csvOf(oneLiner)).toContain('posthog,3065')
	})

	test('5a: query without LIMIT + --project def caps to <=20 rows, <=10 distinct paths, and stays within stdout budget', async () => {
		const run = await builtTap(
			['query', 'SELECT path FROM ops', '--project', 'def'],
			{ env },
		)
		expect(run.exitCode, run.stdout + run.stderr).toBe(0)
		expect(bytes(run.stdout)).toBeLessThanOrEqual(10 * 1024)
		expect(run.stdout).toContain('---\n')
		const notices = noticesOf(run).join('\n')
		expect(notices).toMatch(
			/Truncated to \d+ rows \(projected first \d+ of \d+ distinct paths\)/,
		)
		// At most 10 projected operation headers (`// <op> ·`).
		const body = run.stdout.split('---\n').at(-1) ?? ''
		const projectedHeaders = body.match(/^\/\/ [A-Za-z0-9/-]+ ·/gm) ?? []
		expect(projectedHeaders.length).toBeGreaterThan(0)
		expect(projectedHeaders.length).toBeLessThanOrEqual(10)

		// Pure CSV within limit prints zero `$tap:` header and stays <= 8 KB.
		const pure = await builtTap(
			[
				'query',
				"SELECT path, billable, in_depth FROM ops WHERE site = 'bing' ORDER BY path LIMIT 3",
			],
			{ env },
		)
		expect(pure.exitCode).toBe(0)
		expect(pure.stdout).not.toContain('$tap:')
		expect(pure.stdout.split('\n')[0]).toBe('path,billable,in_depth')
		expect(pure.stdout.split('\n').filter(Boolean)).toHaveLength(4)

		// Runaway pure CSV without LIMIT caps at 20 rows and <= 8 KB.
		const runaway = await builtTap(['query', 'SELECT * FROM ops'], { env })
		expect(runaway.exitCode).toBe(0)
		expect(bytes(runaway.stdout)).toBeLessThanOrEqual(LIST_BUDGET_BYTES)
		expect(noticesOf(runaway).join('\n')).toContain('Truncated to')
	})

	test('5b: wrong table name returns SQL_ERROR with all 4 public views DDL and heredoc examples in hint', async () => {
		const run = await builtTap(['query', 'SELECT * FROM operations LIMIT 5'], {
			env,
		})
		expect(run.exitCode).not.toBe(0)
		const err = errorOf(run)
		expect(err?.code).toBe('SQL_ERROR')
		expect(err?.message).toContain('operations')
		for (const needle of [
			'CREATE VIEW ops',
			'CREATE VIEW op_fields',
			'CREATE VIEW schemas',
			'CREATE VIEW notes',
			'Examples:',
			"tap query --sql - <<'SQL'",
		]) {
			expect(err?.hint).toContain(needle)
		}
	})

	test('5c: ATTACH, DELETE, UPDATE, INSERT, DROP, PRAGMA, multi-statement and private tables fail with SQL_READONLY_VIOLATION', async () => {
		const forbidden = [
			"ATTACH DATABASE ':memory:' AS stolen",
			'DELETE FROM ops',
			"UPDATE ops SET summary = 'x'",
			"INSERT INTO ops (path) VALUES ('x')",
			'DROP VIEW ops',
			'PRAGMA table_info(ops)',
			'SELECT path FROM ops LIMIT 1; DELETE FROM ops',
			'SELECT 1; SELECT 2',
			'SELECT * FROM _ops LIMIT 1',
			'SELECT * FROM _schema_fields LIMIT 1',
			'SELECT * FROM sqlite_master LIMIT 1',
		]
		for (const query of forbidden) {
			const run = await builtTap(['query', query], { env })
			expect(run.exitCode, query).not.toBe(0)
			expect(errorOf(run)?.code, query).toBe('SQL_READONLY_VIOLATION')
		}

		// CTEs, EXISTS and COUNT(*) over public views still work.
		const cte = await builtTap(
			[
				'query',
				"WITH b AS (SELECT path FROM ops WHERE site = 'bing') SELECT COUNT(*) AS n FROM b WHERE EXISTS (SELECT 1 FROM ops WHERE site = 'bing')",
			],
			{ env },
		)
		expect(cte.exitCode, cte.stdout + cte.stderr).toBe(0)
		expect(csvOf(cte)).toContain('n\n62\n')
	})

	test('5c: slow Cartesian join terminates the SQL worker on timeout (SQL_TIMEOUT)', async () => {
		const started = performance.now()
		const run = await builtTap(
			[
				'query',
				"SELECT a.path FROM ops a, ops b, ops c WHERE a.summary || b.summary || c.summary LIKE '%unlikely_cartesian_needle_xyz%'",
			],
			{ env: { ...env, TAP_SQL_TIMEOUT_MS: '150' } },
		)
		const elapsed = performance.now() - started
		expect(run.exitCode).not.toBe(0)
		expect(errorOf(run)?.code).toBe('SQL_TIMEOUT')
		expect(errorOf(run)?.retryable).toBe(true)
		expect(errorOf(run)?.hint).toContain('WHERE')
		expect(elapsed).toBeLessThan(5_000)
	})

	test('State 2 & State 3: site.link warms snapshot eagerly; site.rebuild syncs linked dev site and prunes expired snapshots', async () => {
		const devHome = join(work, '.tap-dev')
		const devCache = join(work, '.cache-dev')
		const devEnv = { TAP_HOME: devHome, TAP_CACHE_DIR: devCache }

		// Copy bing checkout without gen/ (also tests cold site.link auto-build!).
		const devBing = join(work, 'dev-bing')
		cpSync(join(SITES, 'bing'), devBing, {
			recursive: true,
			filter: (src) => !src.includes('/gen') && !src.includes('node_modules'),
		})
		symlinkSync(join(SITES, 'bing/node_modules'), join(devBing, 'node_modules'))
		expect(existsSync(join(devBing, 'gen'))).toBe(false)

		const linked = await builtTap(['site.link', devBing], { env: devEnv })
		expect(linked.exitCode, linked.stdout + linked.stderr).toBe(0)
		expect(existsSync(join(devBing, 'gen/manifest.json'))).toBe(true)
		// State 2 Eager Warmup: snapshot already exists before any discovery command runs!
		const catalogDir = join(devCache, 'catalog')
		expect(
			readdirSync(catalogDir).filter((f) => f.endsWith('.db')),
		).toHaveLength(1)

		// Plant an expired snapshot (>60s old) and modify the linked site's notes/.
		const expiredSnap = join(catalogDir, 'deadbeef00000001.db')
		writeFileSync(expiredSnap, 'old')
		const past = new Date(Date.now() - 120_000)
		utimesSync(expiredSnap, past, past)

		const notesPath = join(devBing, 'notes/bing.md')
		writeFileSync(
			notesPath,
			`${readFileSync(notesPath, 'utf8')}\n\nRebuild marker: unique-rebuild-sentinel-7741\n`,
		)

		const rebuilt = await builtTap(['site.rebuild', 'bing'], { env: devEnv })
		expect(rebuilt.exitCode, rebuilt.stdout + rebuilt.stderr).toBe(0)
		expect(rebuilt.body.output).toMatchObject({
			rebuilt: true,
			sites: 1,
			operations: 62,
			prunedSnapshots: 1,
		})
		expect(existsSync(expiredSnap)).toBe(false)

		const noteCheck = await builtTap(
			['query', "SELECT content FROM notes WHERE scope = 'bing'"],
			{ env: devEnv },
		)
		expect(noteCheck.exitCode).toBe(0)
		expect(noteCheck.stdout).toContain('unique-rebuild-sentinel-7741')
	})

	test('P2-4: site.rebuild recovers linked dev site even after its gen/ directory is deleted', async () => {
		const missingHome = join(work, '.tap-missing-gen')
		const missingCache = join(work, '.cache-missing-gen')
		const missingEnv = { TAP_HOME: missingHome, TAP_CACHE_DIR: missingCache }

		const devBing = join(work, 'dev-bing-missing-gen')
		cpSync(join(SITES, 'bing'), devBing, {
			recursive: true,
			filter: (src) => !src.includes('/gen') && !src.includes('node_modules'),
		})
		symlinkSync(join(SITES, 'bing/node_modules'), join(devBing, 'node_modules'))
		const linked = await builtTap(['site.link', devBing], { env: missingEnv })
		expect(linked.exitCode, linked.stdout + linked.stderr).toBe(0)

		// Delete gen/ completely, then recover via targeted `site.rebuild bing`.
		rmSync(join(devBing, 'gen'), { recursive: true, force: true })
		expect(existsSync(join(devBing, 'gen'))).toBe(false)

		const single = await builtTap(['site.rebuild', 'bing'], { env: missingEnv })
		expect(single.exitCode, single.stdout + single.stderr).toBe(0)
		expect(single.body.output).toMatchObject({
			rebuilt: true,
			sites: 1,
			operations: 62,
		})
		expect(existsSync(join(devBing, 'gen/manifest.json'))).toBe(true)

		// Delete gen/ again, then recover via full `site.rebuild`.
		rmSync(join(devBing, 'gen'), { recursive: true, force: true })
		const full = await builtTap(['site.rebuild'], { env: missingEnv })
		expect(full.exitCode, full.stdout + full.stderr).toBe(0)
		expect(full.body.output).toMatchObject({
			rebuilt: true,
			sites: 1,
			operations: 62,
		})
		const list = await builtTap(['list', 'bing'], { env: missingEnv })
		expect(list.exitCode).toBe(0)
		expect(list.stdout).toContain('getQueryStats')

		// Partial deletion: removing only `gen/bundles/` (leaving top-level manifest & stamp)
		// must still be detected as stale by both `ensureSiteBuilt` and `site.rebuild`.
		rmSync(join(devBing, 'gen/bundles'), { recursive: true, force: true })
		expect(existsSync(join(devBing, 'gen/manifest.json'))).toBe(true)
		expect(existsSync(join(devBing, 'gen/bundles'))).toBe(false)

		const partialRebuild = await builtTap(['site.rebuild', 'bing'], {
			env: missingEnv,
		})
		expect(
			partialRebuild.exitCode,
			partialRebuild.stdout + partialRebuild.stderr,
		).toBe(0)
		expect(existsSync(join(devBing, 'gen/bundles'))).toBe(true)
		const afterPartial = await builtTap(['list', 'bing'], { env: missingEnv })
		expect(afterPartial.exitCode).toBe(0)
		expect(afterPartial.stdout).toContain('getQueryStats')

		rmSync(join(devBing, 'gen/bundles'), { recursive: true, force: true })
		const ensured = await ensureSiteBuilt(devBing)
		expect(ensured.rebuilt).toBe(true)
		expect(existsSync(join(devBing, 'gen/bundles'))).toBe(true)
	})

	test('P2-5: oversized single-row SQL spills to $tap.io.out within strict 8 KB / 10 KB stdout budget', async () => {
		// Pure CSV aggregation (>100 KB single row) must spill and keep stdout <= 8 KB.
		const agg = await builtTap(
			[
				'query',
				"SELECT group_concat(path) AS all_paths FROM ops WHERE site = 'posthog'",
			],
			{ env },
		)
		expect(agg.exitCode, agg.stdout + agg.stderr).toBe(0)
		expect(bytes(agg.stdout)).toBeLessThanOrEqual(LIST_BUDGET_BYTES)
		const aggOut = agg.body.$tap?.io?.out
		expect(aggOut).toBeDefined()
		expect(aggOut).toMatch(/\.out\.txt$/)
		expect(existsSync(aggOut!)).toBe(true)
		expect(statSync(aggOut!).size).toBeGreaterThan(80_000)
		expect(readFileSync(aggOut!, 'utf8')).toContain('posthog/alerts/create')

		// Projected SQL with an oversized single row must also stay <= 10 KB, spill full output,
		// and preserve the inline TypeScript projection via `out.fit`.
		const proj = await builtTap(
			[
				'query',
				"SELECT 'posthog/alerts/create' AS path, group_concat(path) AS all_paths FROM ops WHERE site = 'posthog'",
				'--project',
				'def',
			],
			{ env },
		)
		expect(proj.exitCode, proj.stdout + proj.stderr).toBe(0)
		expect(bytes(proj.stdout)).toBeLessThanOrEqual(10 * 1024)
		const projOut = proj.body.$tap?.io?.out
		expect(projOut).toBeDefined()
		expect(projOut).toMatch(/\.out\.txt$/)
		expect(existsSync(projOut!)).toBe(true)
		expect(statSync(projOut!).size).toBeGreaterThan(80_000)
		expect(readFileSync(projOut!, 'utf8')).toContain('posthog/alerts/create')
		expect(proj.stdout).toContain('// posthog/alerts/create')
	})

	test('P2-6: multi-line CSV fields never cause --project to project operations omitted from CSV', async () => {
		const run = await builtTap(
			[
				'query',
				"SELECT o.path, n.content FROM ops o CROSS JOIN notes n WHERE o.site = 'posthog' AND length(n.content) > 200 ORDER BY o.path LIMIT 20",
				'--project',
				'def',
			],
			{ env },
		)
		expect(run.exitCode, run.stdout + run.stderr).toBe(0)
		expect(bytes(run.stdout)).toBeLessThanOrEqual(10 * 1024)

		// Parse RFC 4180 CSV records from the CSV section (between header `---` and projection `---`).
		const parseCsvRecords = (csv: string): string[][] => {
			const rows: string[][] = []
			let row: string[] = []
			let cell = ''
			let inQuotes = false
			for (let i = 0; i < csv.length; i++) {
				const ch = csv[i]!
				if (inQuotes) {
					if (ch === '"' && csv[i + 1] === '"') {
						cell += '"'
						i++
					} else if (ch === '"') {
						inQuotes = false
					} else {
						cell += ch
					}
					continue
				}
				if (ch === '"') {
					inQuotes = true
				} else if (ch === ',') {
					row.push(cell)
					cell = ''
				} else if (ch === '\n') {
					row.push(cell)
					if (row.length > 1 || row[0] !== '') rows.push(row)
					row = []
					cell = ''
				} else if (ch !== '\r') {
					cell += ch
				}
			}
			if (cell !== '' || row.length > 0) {
				row.push(cell)
				rows.push(row)
			}
			return rows
		}

		const parts = run.stdout.split('\n---\n')
		// parts[0] = $tap header, parts[1] = CSV section, parts[2] = TS projections
		expect(parts.length).toBeGreaterThanOrEqual(3)
		const csvRecords = parseCsvRecords(parts[1]!)
		const dataRecords = csvRecords.slice(1) // drop header row
		const shownPaths = new Set(dataRecords.map((r) => r[0]!))
		expect(shownPaths.size).toBeGreaterThan(0)

		const projectedPaths = [
			...parts[2]!.matchAll(/^\/\/ ([A-Za-z0-9/-]+) ·/gm),
		].map((m) => m[1]!)
		expect(projectedPaths.length).toBeGreaterThan(0)
		for (const p of projectedPaths) {
			expect(shownPaths.has(p)).toBe(true)
		}
		// Notice row count must match exact logical CSV record count (never raw `\n` count).
		expect(noticesOf(run).join('\n')).toContain(
			`Truncated to ${dataRecords.length} rows`,
		)
	})
})

describe('Gate ⑨: cold worktree ensureSiteBuilt and semantic contract baseline', () => {
	let work: string

	beforeAll(() => {
		work = realpathSync(mkdtempSync(join(tmpdir(), 'tap-gate9-')))
	})

	afterAll(() => {
		rmSync(work, { recursive: true, force: true })
	})

	test('ensureSiteBuilt builds a cold checkout without gen/, is idempotent, concurrency-safe, and detects baseline drift', async () => {
		const copy = join(work, 'bing-cold')
		cpSync(join(SITES, 'bing'), copy, {
			recursive: true,
			filter: (src) => !src.includes('/gen') && !src.includes('node_modules'),
		})
		symlinkSync(join(SITES, 'bing/node_modules'), join(copy, 'node_modules'))
		expect(existsSync(join(copy, 'gen'))).toBe(false)

		// Concurrent cold builds serialize cleanly and produce valid gen/.
		const results = await Promise.all([
			ensureSiteBuilt(copy),
			ensureSiteBuilt(copy),
			ensureSiteBuilt(copy),
		])
		expect(results.filter((r) => r.rebuilt)).toHaveLength(1)
		expect(existsSync(join(copy, 'gen/manifest.json'))).toBe(true)
		expect(existsSync(join(copy, 'gen/.build-stamp.json'))).toBe(true)

		// Subsequent ensureSiteBuilt is a fast no-op.
		const cached = await ensureSiteBuilt(copy)
		expect(cached.rebuilt).toBe(false)
		expect(cached.skipped).toBe(false)

		// Baseline matches with zero drift, and detects a semantic mutation.
		const built = results.find((r) => r.generated)!.generated!
		const baseline = computeContractBaseline(built.contract, built.manifest)
		const expected = readContractBaseline(copy)!
		expect(diffContractBaseline(expected, baseline)).toEqual([])

		const mutated = {
			...baseline,
			operations: baseline.operations.map((op, idx) =>
				idx === 0
					? {
							...op,
							effect: op.effect === 'r' ? ('w' as const) : ('r' as const),
						}
					: op,
			),
		}
		const diffs = diffContractBaseline(expected, mutated)
		expect(diffs.length).toBeGreaterThan(0)
		expect(diffs[0]).toContain('effect:')
	})

	test('P1-1 & P1-3: torn generation never pollutes old fingerprint DB; same-process retry after in-place rebuild succeeds on attempt 2', async () => {
		const isoWork = join(work, 'p1-generation')
		const devBing = join(isoWork, 'dev-bing')
		cpSync(join(SITES, 'bing'), devBing, {
			recursive: true,
			filter: (src) => !src.includes('/gen') && !src.includes('node_modules'),
		})
		symlinkSync(join(SITES, 'bing/node_modules'), join(devBing, 'node_modules'))
		await ensureSiteBuilt(devBing, { force: true })

		// 1. P1-3: same-process retry after in-place notes edit + rebuild succeeds on attempt 2 with new notes.
		const retryPaths: TapPaths = {
			homeDir: join(isoWork, '.tap-retry'),
			configPath: join(isoWork, '.tap-retry/tap.config.ts'),
			libsDir: join(isoWork, '.tap-retry/libs'),
			cacheDir: join(isoWork, '.cache-retry'),
		}
		linkLocalSite(retryPaths, devBing)
		const fpV1 = computeCatalogFingerprint(scanInstalledSites(retryPaths).sites)
		const attempts: number[] = []
		const sentinel = 'same-process-retry-sentinel-9921'

		const built = await buildCatalogSnapshot(retryPaths, {
			onBeforePublish: async ({ attempt }) => {
				attempts.push(attempt)
				if (attempt === 1) {
					const notesPath = join(devBing, 'notes/bing.md')
					writeFileSync(
						notesPath,
						`${readFileSync(notesPath, 'utf8')}\n\n${sentinel}\n`,
					)
					await ensureSiteBuilt(devBing, { force: true })
				}
			},
		})
		const fpV2 = computeCatalogFingerprint(scanInstalledSites(retryPaths).sites)
		expect(fpV2).not.toBe(fpV1)
		expect(attempts).toEqual([1, 2])
		expect(built.fingerprint).toBe(fpV2)
		expect(existsSync(catalogDbPath(retryPaths, fpV1))).toBe(false)
		expect(existsSync(catalogDbPath(retryPaths, fpV2))).toBe(true)
		const db = new DatabaseSync(built.dbPath, { readOnly: true })
		try {
			const note = db
				.prepare("SELECT content FROM notes WHERE scope = 'bing'")
				.get() as { content: string }
			expect(note.content).toContain(sentinel)
		} finally {
			db.close()
		}

		// 2. P1-1: mixed-generation tear (V2 catalog bytes under V1 manifest) must NEVER publish V1 `.db`.
		const tornDir = join(isoWork, 'torn-bing')
		cpSync(join(SITES, 'bing'), tornDir, {
			recursive: true,
			filter: (src) => !src.includes('/gen') && !src.includes('node_modules'),
		})
		symlinkSync(join(SITES, 'bing/node_modules'), join(tornDir, 'node_modules'))
		await ensureSiteBuilt(tornDir, { force: true })
		const v1Manifest = JSON.parse(
			readFileSync(join(tornDir, 'gen/manifest.json'), 'utf8'),
		) as { contentHash: string }
		const v1BundleId = v1Manifest.contentHash.slice(0, 16)
		// Overwrite V1's discovery-catalog.json with V2's catalog (carrying fp = V2 hash).
		const v2Catalog = readFileSync(
			join(devBing, 'gen/discovery-catalog.json'),
			'utf8',
		)
		writeFileSync(
			join(tornDir, 'gen/bundles', v1BundleId, 'discovery-catalog.json'),
			v2Catalog,
		)
		writeFileSync(join(tornDir, 'gen/discovery-catalog.json'), v2Catalog)

		const tornPaths: TapPaths = {
			homeDir: join(isoWork, '.tap-torn'),
			configPath: join(isoWork, '.tap-torn/tap.config.ts'),
			libsDir: join(isoWork, '.tap-torn/libs'),
			cacheDir: join(isoWork, '.cache-torn'),
		}
		linkLocalSite(tornPaths, tornDir)
		const tornFp = computeCatalogFingerprint(
			scanInstalledSites(tornPaths).sites,
		)
		await expect(buildCatalogSnapshot(tornPaths)).rejects.toThrow(
			/changed continuously/,
		)
		expect(existsSync(catalogDbPath(tornPaths, tornFp))).toBe(false)

		// 3. Legacy discovery entry missing `catalogFingerprint` (`undefined`) while
		//    manifest declares `contentHash` must also be rejected (never skip check).
		const legacyDir = join(isoWork, 'legacy-missing-fp')
		cpSync(join(SITES, 'bing'), legacyDir, {
			recursive: true,
			filter: (src) => !src.includes('/gen') && !src.includes('node_modules'),
		})
		symlinkSync(
			join(SITES, 'bing/node_modules'),
			join(legacyDir, 'node_modules'),
		)
		await ensureSiteBuilt(legacyDir, { force: true })
		writeFileSync(
			join(legacyDir, 'gen/discovery.ts'),
			`import { createSiteDiscovery, type CompactDiscoveryCatalog, type TapManifest } from '@celados/tap-core'
import rawCatalog from './discovery-catalog.json'
import rawManifest from './manifest.json'
const { fp: _omitted, ...legacyCatalog } = rawCatalog as Record<string, unknown>
const discovery = createSiteDiscovery(legacyCatalog as unknown as CompactDiscoveryCatalog, rawManifest as unknown as TapManifest)
export const discoveryAbiVersion = discovery.discoveryAbiVersion
export const manifest = discovery.manifest
export const views = discovery.views
export const renderTs = discovery.renderTs
export const resolveContract = discovery.resolveContract
`,
		)
		const legacyPaths: TapPaths = {
			homeDir: join(isoWork, '.tap-legacy'),
			configPath: join(isoWork, '.tap-legacy/tap.config.ts'),
			libsDir: join(isoWork, '.tap-legacy/libs'),
			cacheDir: join(isoWork, '.cache-legacy'),
		}
		linkLocalSite(legacyPaths, legacyDir)
		const legacyFp = computeCatalogFingerprint(
			scanInstalledSites(legacyPaths).sites,
		)
		await expect(buildCatalogSnapshot(legacyPaths)).rejects.toThrow(
			/changed continuously/,
		)
		expect(existsSync(catalogDbPath(legacyPaths, legacyFp))).toBe(false)
	})

	test('P2-3: publish/GC lock protects live active snapshot even when a stale caller passes an outdated activeFingerprint', async () => {
		const gcWork = join(work, 'p2-gc-lock')
		const gcPaths: TapPaths = {
			homeDir: join(gcWork, '.tap'),
			configPath: join(gcWork, '.tap/tap.config.ts'),
			libsDir: join(gcWork, '.tap/libs'),
			cacheDir: join(gcWork, '.cache'),
		}
		linkLocalSite(gcPaths, join(SITES, 'bing'))
		const snap = await buildCatalogSnapshot(gcPaths)
		// Backdate snapshot mtime past 60s grace period, then run GC with a STALE activeFingerprint.
		const oldTime = new Date(Date.now() - 120_000)
		utimesSync(snap.dbPath, oldTime, oldTime)

		const pruned = pruneCatalogSnapshots(gcPaths, 'stale-old-fingerprint')
		expect(pruned).toBe(0)
		// Live current fingerprint is re-read inside the publish/GC lock, so it survives!
		expect(existsSync(snap.dbPath)).toBe(true)

		// Parallel publish + GC never delete or corrupt the active snapshot.
		await Promise.all([
			buildCatalogSnapshot(gcPaths, { force: true }),
			Promise.resolve().then(() =>
				pruneCatalogSnapshots(gcPaths, 'stale-old-fingerprint'),
			),
			buildCatalogSnapshot(gcPaths, { force: true }),
		])
		expect(existsSync(snap.dbPath)).toBe(true)
	})

	test('P1-2: semantic baseline catches multi-API baseUrl drift and summary drift end-to-end', async () => {
		// 1. End-to-end `codegen --check` catches Google Analytics Admin API baseUrl drift.
		const gaDrift = join(work, 'ga-baseurl-drift')
		cpSync(join(SITES, 'google-analytics'), gaDrift, {
			recursive: true,
			filter: (src) => !src.includes('/gen') && !src.includes('node_modules'),
		})
		symlinkSync(
			join(SITES, 'google-analytics/node_modules'),
			join(gaDrift, 'node_modules'),
		)
		const gaSiteTs = join(gaDrift, 'site.ts')
		writeFileSync(
			gaSiteTs,
			readFileSync(gaSiteTs, 'utf8').replace(
				"baseUrl: 'https://analyticsadmin.googleapis.com'",
				"baseUrl: 'https://analyticsdata.googleapis.com'",
			),
		)
		const gaCheck = Bun.spawnSync(
			[
				process.execPath,
				join(REPO_ROOT, 'packages/codegen/src/cli.ts'),
				'--check',
				gaDrift,
			],
			{ cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
		)
		expect(gaCheck.exitCode).not.toBe(0)
		expect(gaCheck.stderr.toString()).toContain('BASELINE DRIFT')
		expect(gaCheck.stderr.toString()).toContain('baseUrl:')

		// 2. End-to-end `codegen --check` catches Bing operation summary drift with non-zero exit.
		const bingDrift = join(work, 'bing-summary-drift')
		cpSync(join(SITES, 'bing'), bingDrift, {
			recursive: true,
			filter: (src) => !src.includes('/gen') && !src.includes('node_modules'),
		})
		symlinkSync(
			join(SITES, 'bing/node_modules'),
			join(bingDrift, 'node_modules'),
		)
		const specPath = join(bingDrift, 'spec/bing.json')
		const specText = readFileSync(specPath, 'utf8')
		const specObj = JSON.parse(specText) as {
			paths: Record<string, Record<string, { summary?: string }>>
		}
		const firstPath = Object.keys(specObj.paths)[0]!
		const firstMethod = Object.keys(specObj.paths[firstPath]!)[0]!
		specObj.paths[firstPath]![firstMethod]!.summary =
			'Drifted summary for regression test'
		writeFileSync(specPath, JSON.stringify(specObj, null, '\t'))

		const checkProc = Bun.spawnSync(
			[
				process.execPath,
				join(REPO_ROOT, 'packages/codegen/src/cli.ts'),
				'--check',
				bingDrift,
			],
			{ cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
		)
		expect(checkProc.exitCode).not.toBe(0)
		expect(checkProc.stderr.toString()).toContain('BASELINE DRIFT')
		expect(checkProc.stderr.toString()).toContain('summary:')
	})

	test('benchmark sanity: all 12 sites cold build and warm SQL query complete rapidly', async () => {
		const benchHome = join(work, '.tap-bench')
		const benchCache = join(work, '.cache-bench')
		const benchEnv = { TAP_HOME: benchHome, TAP_CACHE_DIR: benchCache }
		const benchPaths: TapPaths = {
			homeDir: benchHome,
			configPath: join(benchHome, 'tap.config.ts'),
			libsDir: join(benchHome, 'libs'),
			cacheDir: benchCache,
		}
		for (const name of readdirSync(SITES).sort()) {
			if (existsSync(join(SITES, name, 'site.ts'))) {
				linkLocalSite(benchPaths, join(SITES, name))
			}
		}

		const coldStart = performance.now()
		const cold = await buildCatalogSnapshot(benchPaths)
		const coldMs = performance.now() - coldStart
		expect(cold.built).toBe(true)
		expect(cold.sites).toHaveLength(12)
		expect(cold.operations).toBe(7671)
		expect(coldMs).toBeLessThan(15_000)

		const warmStart = performance.now()
		const warm = await tap(
			[
				'query',
				'SELECT site, COUNT(*) AS ops FROM ops GROUP BY site ORDER BY ops DESC LIMIT 12',
			],
			{ env: benchEnv },
		)
		const warmMs = performance.now() - warmStart
		expect(warm.exitCode, warm.stdout + warm.stderr).toBe(0)
		expect(warm.stdout).toContain('posthog,3065')
		expect(warmMs).toBeLessThan(3_000)
	})
})
