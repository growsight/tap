// The released packages, not the workspace: `scripts/publish-packages.ts
// --pack` builds tap-core, `@celados/tap` and two sites into tarballs, which
// are unpacked into a clean app outside the repo. The DataForSEO site gets its
// own nested tap-core copy, so the app, the site runtime and the CLI each hold
// a different `TapUpstreamError` constructor: `instanceof` must still hold.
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
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveTapPaths } from '../src/paths.ts'
import { writeTapConfig } from './support/config.ts'
import {
	builtTap,
	createSession,
	exec,
	REPO_ROOT,
	tap,
	type RunOptions,
} from './support/tap.ts'

const ONLY = '@celados/tap,@celados/tap-site-dataforseo,@celados/tap-site-bing'
const PACKAGES = [
	'tap-core',
	'tap',
	'tap-site-dataforseo',
	'tap-site-bing',
] as const
const DFS_LOGIN = 'dfs-login-7777'
const DFS_PASSWORD = 'dfs-password-8888'
// HTTP 200 with a refusing envelope: DataForSEO's own code decides failure.
const REFUSAL = {
	status_code: 40_602,
	status_message: 'Task Handed. Wait for results.',
	tasks: null,
}

let work: string
let app: string
let reports: string[]
const errorOf = (run: {
	body: { $tap?: { error?: { code: string; data?: unknown } } }
}) => run.body.$tap?.error
const saved: Record<string, string | undefined> = {}
const ENV_KEYS = [
	'TAP_HOME',
	'TAP_CONFIG',
	'TEST_DFS_LOGIN',
	'TEST_DFS_PASSWORD',
]

function pack(out: string): string {
	const run = Bun.spawnSync(
		[
			process.execPath,
			join(REPO_ROOT, 'scripts/publish-packages.ts'),
			'--pack',
			out,
			'--only',
			ONLY,
		],
		{ cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
	)
	if (run.exitCode !== 0)
		throw new Error(`--pack failed:\n${run.stderr.toString()}`)
	return run.stdout.toString().trim()
}

function unpack(tarball: string, into: string) {
	mkdirSync(into, { recursive: true })
	const run = Bun.spawnSync(
		['tar', '-xzf', tarball, '-C', into, '--strip-components=1'],
		{ stdout: 'pipe', stderr: 'pipe' },
	)
	if (run.exitCode !== 0) throw new Error(run.stderr.toString())
}

const appRun = (...argv: string[]) =>
	Bun.spawnSync([process.execPath, ...argv], {
		cwd: app,
		stdout: 'pipe',
		stderr: 'pipe',
	})

beforeAll(() => {
	work = realpathSync(mkdtempSync(join(tmpdir(), 'tap-release-')))
	reports = [pack(join(work, 'a')), pack(join(work, 'b'))]

	app = join(work, 'app')
	const scope = join(app, 'node_modules/@celados')
	const tarballs = readdirSync(join(work, 'a'))
	for (const name of PACKAGES) {
		const file = tarballs.find((f) =>
			new RegExp(`^celados-${name}-\\d+\\.\\d+\\.\\d+\\.tgz$`).test(f),
		)
		if (!file) throw new Error(`no tarball for ${name} in ${tarballs}`)
		unpack(join(work, 'a', file), join(scope, name))
	}
	// The second tap-core: the site resolves its own copy first.
	cpSync(
		join(scope, 'tap-core'),
		join(scope, 'tap-site-dataforseo/node_modules/@celados/tap-core'),
		{ recursive: true },
	)
	// The generated client's one peer: the app's own valibot.
	symlinkSync(
		realpathSync(join(REPO_ROOT, 'packages/tap/node_modules/valibot')),
		join(app, 'node_modules/valibot'),
	)
	writeFileSync(
		join(app, 'package.json'),
		JSON.stringify({ name: 'release-app', private: true, type: 'module' }),
	)

	for (const key of ENV_KEYS) saved[key] = process.env[key]
	process.env['TAP_HOME'] = join(work, '.tap')
	delete process.env['TAP_CONFIG']
	process.env['TEST_DFS_LOGIN'] = DFS_LOGIN
	process.env['TEST_DFS_PASSWORD'] = DFS_PASSWORD
}, 180_000)

afterAll(() => {
	for (const key of ENV_KEYS) {
		if (saved[key] === undefined) delete process.env[key]
		else process.env[key] = saved[key]
	}
	rmSync(work, { recursive: true, force: true })
})

describe('released tarballs', () => {
	test('packing twice gives the same content hashes', () => {
		const [a, b] = reports.map((report) =>
			report
				.split('\n')
				.map((line) => line.split(' ').slice(0, 2).join(' '))
				.sort(),
		)
		expect(a).toHaveLength(PACKAGES.length)
		expect(a).toEqual(b!)
		for (const line of a!)
			expect(line).toMatch(/^@celados\/[\w-]+@\d+\.\d+\.\d+ [0-9a-f]{16,}$/)
	})

	test('the packed tap-sdk projects an app client whose errors stay TapUpstreamError across tap-core copies', () => {
		writeFileSync(
			join(app, 'tap.sdk.ts'),
			"export default { output: 'gen', targets: ['dataforseo/appendix/userData', 'bing/getQueryStats'] }\n",
		)
		const generate = appRun('node_modules/@celados/tap/dist/cli.js', 'generate')
		expect(generate.stderr.toString()).toBe('')
		expect(generate.exitCode).toBe(0)
		expect(generate.stdout.toString()).toMatch(
			/^wrote +gen\/dataforseo\.ts \(1 operations/m,
		)
		expect(generate.stdout.toString()).toMatch(
			/^wrote +gen\/bing\.ts \(1 operations/m,
		)

		writeFileSync(
			join(app, 'app.ts'),
			[
				"import { isTapError, TapUpstreamError } from '@celados/tap-core'",
				"import { dataforseo } from './gen/index.ts'",
				'const client = dataforseo.createClient({',
				`\tcredentials: { login: 'l', password: 'p' },`,
				`\tfetch: async () => Response.json(${JSON.stringify(REFUSAL)}),`,
				'})',
				'try {',
				'\tawait client.appendix.userData()',
				"\tconsole.log('resolved')",
				'} catch (error) {',
				'\tconst e = error as TapUpstreamError',
				'\tconsole.log(JSON.stringify({',
				'\t\tinstance: error instanceof TapUpstreamError,',
				'\t\tisTapError: isTapError(error),',
				'\t\tsameConstructor: e.constructor === TapUpstreamError,',
				'\t\tstatus: e.status,',
				'\t\tcode: e.code,',
				'\t\tretryable: e.retryable,',
				'\t}))',
				'}',
			].join('\n'),
		)
		const run = appRun('app.ts')
		expect(run.stderr.toString()).toBe('')
		expect(JSON.parse(run.stdout.toString())).toEqual({
			instance: true,
			isTapError: true,
			// Two copies really are in play.
			sameConstructor: false,
			status: 200,
			code: 40_602,
			retryable: false,
		})
		const dualCopy = readFileSync(
			join(
				app,
				'node_modules/@celados/tap-site-dataforseo/node_modules/@celados/tap-core/package.json',
			),
			'utf8',
		)
		expect(JSON.parse(dualCopy).name).toBe('@celados/tap-core')
	})

	test('the built CLI browses the unpacked sites: site.link, list, search, peek, query, site.rebuild', async () => {
		const env = { TAP_HOME: join(work, '.tap-built') }
		for (const site of ['tap-site-dataforseo', 'tap-site-bing']) {
			const linked = await builtTap(
				['site.link', join(app, 'node_modules/@celados', site)],
				{ env },
			)
			expect(linked.exitCode, linked.stdout + linked.stderr).toBe(0)
		}
		const root = await builtTap(['list'], { env })
		expect(root.exitCode, root.stderr).toBe(0)
		expect(root.stdout).toMatch(/^bing\/,1,62,/m)
		expect(root.stdout).toMatch(/^dataforseo\/,2,/m)

		const found = await builtTap(['search', 'user_data'], { env })
		expect(found.exitCode, found.stderr).toBe(0)
		expect(found.stdout).toContain('dataforseo/appendix/userData')

		const peeked = await builtTap(['peek', 'dataforseo/appendix/userData'], {
			env,
		})
		expect(peeked.exitCode, peeked.stderr).toBe(0)
		expect(peeked.stdout).toContain('userData')

		const sqlRes = await builtTap(
			[
				'query',
				"SELECT path, effect, billable FROM ops WHERE path = 'dataforseo/appendix/userData'",
				'--project',
				'params',
			],
			{ env },
		)
		expect(sqlRes.exitCode, sqlRes.stdout + sqlRes.stderr).toBe(0)
		expect(sqlRes.stdout).toContain('dataforseo/appendix/userData,r,0')
		expect(sqlRes.stdout).toContain('---\n')

		const rebuilt = await builtTap(['site.rebuild'], { env })
		expect(rebuilt.exitCode, rebuilt.stdout + rebuilt.stderr).toBe(0)
		expect(rebuilt.body.output).toMatchObject({
			rebuilt: true,
			sites: 2,
		})
	}, 15_000)

	test('call() through an unpacked site keeps the upstream refusal typed and redacted', async () => {
		const paths = resolveTapPaths()
		for (const site of ['tap-site-dataforseo', 'tap-site-bing']) {
			const linked = await tap([
				'site.link',
				join(app, 'node_modules/@celados', site),
			])
			expect(linked.exitCode, linked.stdout + linked.stderr).toBe(0)
		}
		writeTapConfig(paths, {
			org: {
				sites: {
					dataforseo: {
						account: {
							provider: 'dataforseo',
							credentials: {
								login: 'env:TEST_DFS_LOGIN',
								password: 'env:TEST_DFS_PASSWORD',
							},
						},
					},
				},
			},
		})
		const cwd = join(work, 'project')
		mkdirSync(cwd, { recursive: true })
		const seen: string[] = []
		const options: RunOptions = {
			cwd,
			fetch: async (input, init) => {
				seen.push(`${init?.method ?? 'GET'} ${String(input)}`)
				return Response.json(REFUSAL)
			},
		}
		const id = await createSession('org', options)
		const turn = await exec(
			id,
			"await call('dataforseo/appendix/userData')",
			options,
		)
		expect(seen).toEqual([
			'GET https://api.dataforseo.com/v3/appendix/user_data',
		])
		const error = turn.body.$tap?.error
		expect(error?.code, turn.stdout + turn.stderr).toBe('UPSTREAM_API_ERROR')
		expect(error?.message).toContain('40602')
		expect(error?.retryable).toBe(false)
		const text = turn.stdout + turn.stderr
		expect(text).not.toContain(DFS_LOGIN)
		expect(text).not.toContain(DFS_PASSWORD)
		expect(text).not.toContain(
			Buffer.from(`${DFS_LOGIN}:${DFS_PASSWORD}`).toString('base64'),
		)
	})

	test('site.install switches to a new version only after it verifies; a bad upgrade keeps the old one', async () => {
		// A throwaway npm registry serving the packed tap-core and bing.
		const packed = join(work, 'a')
		const tarballs = readdirSync(packed)
		const tarballOf = (name: string) =>
			join(
				packed,
				tarballs.find((f) => f.startsWith(`celados-${name}-`))!,
			)
		const releases = join(work, 'registry')
		const files = new Map<string, string>()
		const versions = new Map<string, Map<string, Record<string, unknown>>>()
		const publishTarball = (file: string, edit?: (dir: string) => void) => {
			const dir = mkdtempSync(join(releases, 'r-'))
			mkdirSync(join(dir, 'package'))
			unpack(file, join(dir, 'package'))
			edit?.(join(dir, 'package'))
			const manifest = JSON.parse(
				readFileSync(join(dir, 'package/package.json'), 'utf8'),
			) as Record<string, unknown> & { name: string; version: string }
			const name = `${manifest.name.replace('/', '-').slice(1)}-${manifest.version}.tgz`
			const out = join(releases, name)
			const tar = Bun.spawnSync(['tar', '-czf', out, '-C', dir, 'package'])
			if (tar.exitCode !== 0) throw new Error(tar.stderr.toString())
			files.set(name, out)
			const list = versions.get(manifest.name) ?? new Map()
			list.set(manifest.version, { ...manifest, dist: { tarball: name } })
			versions.set(manifest.name, list)
			return manifest.version
		}
		const bump =
			(version: string, manifestEdit?: (m: Record<string, unknown>) => void) =>
			(dir: string) => {
				const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
				pkg.version = version
				writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
				const path = join(dir, 'gen/manifest.json')
				const manifest = JSON.parse(readFileSync(path, 'utf8'))
				manifest.version = version
				manifestEdit?.(manifest)
				writeFileSync(path, JSON.stringify(manifest))
			}
		mkdirSync(releases)
		publishTarball(tarballOf('tap-core'))
		const good = publishTarball(tarballOf('tap-site-bing'))
		const latest = new Map([['@celados/tap-site-bing', good]])
		const server = Bun.serve({
			port: 0,
			fetch(request) {
				const url = new URL(request.url)
				const path = decodeURIComponent(url.pathname).slice(1)
				const file = files.get(path)
				if (file) return new Response(Bun.file(file))
				const list = versions.get(path)
				if (!list) return new Response('not found', { status: 404 })
				const tag = latest.get(path) ?? [...list.keys()].at(-1)!
				return Response.json({
					name: path,
					'dist-tags': { latest: tag },
					versions: Object.fromEntries(
						[...list].map(([version, manifest]) => [
							version,
							{
								...manifest,
								dist: {
									tarball: `${url.origin}/${(manifest['dist'] as { tarball: string }).tarball}`,
								},
							},
						]),
					),
				})
			},
		})
		const home = join(work, '.tap-install')
		const registryFile = join(home, 'libs/registry.json')
		const store = join(home, 'libs/_npm')
		let caches = 0
		const install = () =>
			tap(['site.install', 'bing'], {
				env: {
					TAP_HOME: home,
					TAP_SITE_REGISTRY: server.url.origin,
					// A fresh bun cache per install: no stale packument, and the
					// fake packages never reach the user's global cache.
					BUN_INSTALL_CACHE_DIR: join(work, `bun-cache-${caches++}`),
				},
			})
		const listBing = () => tap(['list', 'bing'], { env: { TAP_HOME: home } })
		try {
			const first = await install()
			expect(first.exitCode, first.stdout + first.stderr).toBe(0)
			expect(first.body.output).toMatchObject({
				site: 'bing',
				version: '0.3.0',
				source: 'install',
			})
			const installed = JSON.parse(readFileSync(registryFile, 'utf8'))
			const firstDir = installed.sites.bing.packageDir as string
			expect(readdirSync(store)).toHaveLength(1)

			latest.set(
				'@celados/tap-site-bing',
				publishTarball(
					tarballOf('tap-site-bing'),
					bump('0.3.1', (m) => {
						m['discoveryAbiVersion'] = 99
					}),
				),
			)
			const bad = await install()
			expect(errorOf(bad)?.code, bad.stdout + bad.stderr).toBe(
				'SITE_ABI_INCOMPATIBLE',
			)
			expect(errorOf(bad)?.data).toMatchObject({
				site: 'bing',
				siteVersion: 99,
			})
			expect(JSON.parse(readFileSync(registryFile, 'utf8'))).toEqual(installed)
			expect(readdirSync(store)).toHaveLength(1)
			const still = await listBing()
			expect(still.exitCode, still.stdout).toBe(0)
			expect(still.stdout).toMatch(/^getQueryStats,r,/m)

			latest.set(
				'@celados/tap-site-bing',
				publishTarball(tarballOf('tap-site-bing'), bump('0.3.2')),
			)
			const upgraded = await install()
			expect(upgraded.exitCode, upgraded.stdout + upgraded.stderr).toBe(0)
			expect(upgraded.body.output).toMatchObject({ version: '0.3.2' })
			const now = JSON.parse(readFileSync(registryFile, 'utf8'))
			expect(now.sites.bing.packageDir).not.toBe(firstDir)
			expect(existsSync(firstDir)).toBe(false)
			expect(readdirSync(store)).toHaveLength(1)
			expect((await listBing()).exitCode).toBe(0)

			const removed = await tap(['site.remove', 'bing'], {
				env: { TAP_HOME: home },
			})
			expect(removed.exitCode).toBe(0)
			expect(readdirSync(store)).toHaveLength(0)
		} finally {
			await server.stop(true)
		}
	}, 120_000)
})
