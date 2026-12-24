// P-0008 configuration authoring, strict runtime validation, fault isolation,
// sanitized error boundary, IDE type scaffolding, project.* CLI commands,
// and REPL tap.project / tap.pins / legacy session handling.
import {
	DISCOVERY_ABI_VERSION,
	EXECUTE_ABI_VERSION,
	type TapManifest,
} from '@celados/tap-core'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

import { loadTapConfig } from '../src/config/loader.ts'
import { renderConfigDts } from '../src/config/types.ts'
import { linkLocalSite } from '../src/installed-sites.ts'
import { resolveTapPaths, type TapPaths } from '../src/paths.ts'
import { openTurn } from '../src/repl/turn.ts'
import {
	builtTap,
	createSession,
	exec,
	REPO_ROOT,
	SITES,
	tap,
	type RunOptions,
	type TapRun,
} from './support/tap.ts'

function outputOf(run: TapRun): unknown {
	const text = run.stdout || run.stderr
	if (!text.trim()) return undefined
	const value = parseYaml(text) as unknown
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

test('packages/cli/src/docs/config.d.ts stays in sync with renderConfigDts over all first-party sites', () => {
	const manifests: TapManifest[] = []
	for (const entry of readdirSync(SITES, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue
		const manifestPath = join(SITES, entry.name, 'gen', 'manifest.json')
		if (!existsSync(manifestPath)) continue
		manifests.push(
			JSON.parse(readFileSync(manifestPath, 'utf8')) as TapManifest,
		)
	}
	expect(manifests.length).toBeGreaterThanOrEqual(12)
	const expected = renderConfigDts(manifests)
	const committed = readFileSync(
		join(REPO_ROOT, 'packages/cli/src/docs/config.d.ts'),
		'utf8',
	)
	expect(committed).toBe(expected)
})

describe('P-0008 tap.config.ts and project.* CLI', () => {
	let workDir: string
	let tapHome: string
	let paths: TapPaths
	const origEnv: Record<string, string | undefined> = {}
	const ENV_KEYS = [
		'TAP_HOME',
		'TAP_CONFIG',
		'TEST_GOOGLE_SA',
		'TEST_GOOGLE_DEV',
		'TEST_AHREFS',
		'TEST_POSTHOG',
	]

	function env(extra: Record<string, string | undefined> = {}) {
		return {
			TAP_HOME: tapHome,
			TAP_CONFIG: undefined,
			TEST_GOOGLE_SA: 'secret-google-sa-1111',
			TEST_GOOGLE_DEV: 'secret-google-dev-2222',
			TEST_AHREFS: 'secret-ahrefs-3333',
			TEST_POSTHOG: 'secret-posthog-4444',
			...extra,
		}
	}

	const cli = (argv: string[], options: RunOptions = {}) =>
		tap(argv, { cwd: workDir, ...options, env: env(options.env) })

	const built = (
		argv: string[],
		extra: Record<string, string | undefined> = {},
	) => builtTap(argv, { cwd: workDir, env: env(extra) })

	beforeEach(() => {
		workDir = realpathSync(mkdtempSync(join(tmpdir(), 'tap-cfg-')))
		tapHome = join(workDir, '.tap')
		for (const key of ENV_KEYS) origEnv[key] = process.env[key]
		process.env['TAP_HOME'] = tapHome
		delete process.env['TAP_CONFIG']
		process.env['TEST_GOOGLE_SA'] = 'secret-google-sa-1111'
		process.env['TEST_GOOGLE_DEV'] = 'secret-google-dev-2222'
		process.env['TEST_AHREFS'] = 'secret-ahrefs-3333'
		process.env['TEST_POSTHOG'] = 'secret-posthog-4444'
		paths = resolveTapPaths()
		for (const site of [
			'ahrefs',
			'google-ads',
			'google-analytics',
			'google-searchconsole',
			'pagespeed',
			'posthog',
		])
			linkLocalSite(paths, join(SITES, site))
	})

	afterEach(() => {
		for (const [key, value] of Object.entries(origEnv)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
		rmSync(workDir, { recursive: true, force: true })
	})

	test('compiled CLI loads idiomatic tap.config.ts in a zero-node_modules directory via Bun.plugin builder.module()', async () => {
		expect(existsSync(join(workDir, 'node_modules'))).toBe(false)
		expect(existsSync(join(tapHome, 'node_modules'))).toBe(false)

		writeFileSync(
			paths.configPath,
			`import {
	defineTap,
	project,
	google,
	ahrefs,
	pagespeed,
	posthog,
} from '@celados/tap/config'

const celadosGoogle = google.account({
	serviceAccount: 'env:TEST_GOOGLE_SA',
	developerToken: 'env:TEST_GOOGLE_DEV',
})
const celadosAhrefs = ahrefs.account({ apiKey: 'env:TEST_AHREFS' })
const phEu = posthog.account({ apiKey: 'env:TEST_POSTHOG', region: 'eu' })

// Idiom A: shared base array
const common = [ahrefs(celadosAhrefs), pagespeed()] as const

// Idiom B: factory function
const product = (opts: {
	description: string
	property: string | readonly string[]
	siteUrl: string
}) =>
	project({
		description: opts.description,
		sites: [
			...common,
			google.analytics(celadosGoogle, { property: opts.property }),
			google.searchconsole(celadosGoogle, { siteUrl: opts.siteUrl }),
		],
	})

export default defineTap({
	'celados/whiteboard': project({
		description: 'whiteboard.so growth & analytics',
		sites: [
			...common,
			google.analytics(celadosGoogle, { property: 'properties/111' }),
			google.searchconsole(celadosGoogle, { siteUrl: 'sc-domain:Whiteboard.SO' }),
			google.ads(celadosGoogle, {
				customerId: '123-456-7890',
				loginCustomerId: '999-888-7777',
			}),
			posthog(phEu, { projectId: '42' }),
		],
	}),
	'celados/ontype': product({
		description: 'ontype.ai SEO & GA4',
		property: ['222', 'properties/223'],
		siteUrl: 'sc-domain:ontype.ai',
	}),
	'celados/quick': [...common],
	'acme/audit': project({
		description: 'Acme read-only SEO audit',
		readOnly: true,
		sites: [google.analytics(celadosGoogle, { property: '999' })],
	}),
})
`,
		)

		const listed = await built(['project.list'])
		expect(listed.exitCode, listed.stdout + listed.stderr).toBe(0)
		// Zero accounts or credentials anywhere in project.list output.
		expect(listed.stdout).not.toContain('env:')
		expect(listed.stdout).not.toContain('TEST_GOOGLE_SA')
		expect(listed.stdout).not.toContain('celadosGoogle')
		expect(listed.stdout).not.toContain('developerToken')
		expect(outputOf(listed)).toEqual({
			projects: [
				{
					project: 'acme/audit',
					description: 'Acme read-only SEO audit',
					sites: ['google/analytics'],
				},
				{
					project: 'celados/ontype',
					description: 'ontype.ai SEO & GA4',
					sites: [
						'ahrefs',
						'google/analytics',
						'google/searchconsole',
						'pagespeed',
					],
				},
				{
					project: 'celados/quick',
					sites: ['ahrefs', 'pagespeed'],
				},
				{
					project: 'celados/whiteboard',
					description: 'whiteboard.so growth & analytics',
					sites: [
						'ahrefs',
						'google/ads',
						'google/analytics',
						'google/searchconsole',
						'pagespeed',
						'posthog',
					],
				},
			],
		})
		expect(listed.body.$tap?.notices?.join('\n')).toContain('tap repl.create')

		// q filters by loose pin value (`properties/223` finds canonical `223`) and description.
		const byPin = await built(['project.list', "{ q: 'properties/223' }"])
		expect(byPin.exitCode).toBe(0)
		expect(outputOf(byPin)).toEqual({
			projects: [expect.objectContaining({ project: 'celados/ontype' })],
		})

		const byDesc = await built(['project.list', "{ q: 'read-only SEO' }"])
		expect(byDesc.exitCode).toBe(0)
		expect(outputOf(byDesc)).toEqual({
			projects: [expect.objectContaining({ project: 'acme/audit' })],
		})

		// project.get shows canonical pins, options, readiness, config hints, and ZERO accounts/credentials.
		const got = await built([
			'project.get',
			"{ project: 'celados/whiteboard' }",
		])
		expect(got.exitCode, got.stdout + got.stderr).toBe(0)
		expect(got.stdout).not.toContain('env:')
		expect(got.stdout).not.toContain('TEST_GOOGLE_SA')
		expect(outputOf(got)).toEqual({
			project: 'celados/whiteboard',
			description: 'whiteboard.so growth & analytics',
			readOnly: false,
			status: 'ok',
			config: paths.configPath,
			sites: {
				ahrefs: { status: 'ready', pins: 'none' },
				'google/ads': {
					status: 'ready',
					pins: { customerId: ['1234567890'] },
					options: { loginCustomerId: '999-888-7777' },
				},
				'google/analytics': {
					status: 'ready',
					pins: { property: ['111'] },
				},
				'google/searchconsole': {
					status: 'ready',
					pins: { siteUrl: ['sc-domain:whiteboard.so'] },
				},
				pagespeed: { status: 'ready', pins: 'none' },
				posthog: {
					status: 'ready',
					pins: { projectId: ['42'] },
					options: { region: 'eu' },
				},
			},
		})
		expect(got.body.$tap?.notices?.join('\n')).toContain(paths.configPath)
		expect(got.body.$tap?.notices?.join('\n')).toContain(
			"tap @doc.peek 'config.d.ts'",
		)

		// Credential projection isolation: google/searchconsole gets only serviceAccount,
		// while google/ads gets both serviceAccount and developerToken.
		const loaded = await loadTapConfig(paths)
		const wb = loaded.projects.find((p) => p.name === 'celados/whiteboard')!
		expect(
			wb.bindings.find((b) => b.site === 'google/searchconsole')?.credentials,
		).toEqual({ serviceAccount: 'env:TEST_GOOGLE_SA' })
		expect(
			wb.bindings.find((b) => b.site === 'google/ads')?.credentials,
		).toEqual({
			serviceAccount: 'env:TEST_GOOGLE_SA',
			developerToken: 'env:TEST_GOOGLE_DEV',
		})

		// Offline project.check passes.
		const checked = await built(['project.check'])
		expect(checked.exitCode).toBe(0)
		expect(outputOf(checked)).toMatchObject({ ok: true })
	})

	test('strictObject runtime checks: did-you-mean typos, DUPLICATE_SITE hints, misplaced keys, plaintext secrets, and no account.id / non-project readOnly', async () => {
		const secret = 'sk_live_PLAINTEXT_SHOULD_NOT_ECHO_42'
		writeFileSync(
			paths.configPath,
			`import { defineTap, project, google, ahrefs, posthog } from '@celados/tap/config'

const g = google.account({ serviceAccount: 'env:TEST_GOOGLE_SA' })
const a = ahrefs.account({ apiKey: 'env:TEST_AHREFS' })
const ph = posthog.account({ apiKey: 'env:TEST_POSTHOG' })
const badId = ahrefs.account({ id: 'my-acc', apiKey: 'env:TEST_AHREFS' } as any)
const badReadOnlyAcc = ahrefs.account({ readOnly: true, apiKey: 'env:TEST_AHREFS' } as any)
const plaintextAcc = ahrefs.account({ apiKey: '${secret}' })

export default defineTap({
	'team/healthy': [ahrefs(a)],
	'team/typo': [google.analytics(g, { propety: '111' } as any)],
	'team/duplicate': [google.analytics(g, { property: '1' }), google.analytics(g, { property: '2' })],
	'team/misplaced': [
		posthog(ph, { region: 'eu' } as any),
		ahrefs(a, { apiKey: 'env:TEST_AHREFS' } as any),
	],
	'team/empty-pin': [google.analytics(g, { property: [] })],
	'team/wrong-provider': [google.analytics(a as any, { property: '1' })],
	'team/missing-cred': [google.ads(g, { customerId: '123' })],
	'team/account-id': [ahrefs(badId)],
	'team/account-ro': [ahrefs(badReadOnlyAcc)],
	'team/binding-ro': [ahrefs(a, { readOnly: true } as any)],
	'team/plaintext': [ahrefs(plaintextAcc)],
})
`,
		)

		const listed = await cli(['project.list'])
		expect(listed.exitCode).toBe(0)
		const items = (
			outputOf(listed) as {
				projects: Array<{ project: string; sites?: string[]; error?: string }>
			}
		).projects
		// Healthy project is completely unaffected by all 10 broken sibling projects!
		expect(items.find((p) => p.project === 'team/healthy')).toEqual({
			project: 'team/healthy',
			sites: ['ahrefs'],
		})
		for (const broken of [
			'team/typo',
			'team/duplicate',
			'team/misplaced',
			'team/empty-pin',
			'team/wrong-provider',
			'team/missing-cred',
			'team/account-id',
			'team/account-ro',
			'team/binding-ro',
			'team/plaintext',
		]) {
			expect(
				items.find((p) => p.project === broken)?.error,
				broken,
			).toBeDefined()
		}

		// Plaintext secret MUST NEVER be echoed in project.list or project.check.
		const checked = await cli(['project.check'])
		expect(checked.exitCode).toBe(0)
		expect(checked.stdout + checked.stderr).not.toContain(secret)
		expect(listed.stdout + listed.stderr).not.toContain(secret)

		const report = outputOf(checked) as {
			ok: boolean
			projects: Array<{ project: string; status: string; issues?: string[] }>
		}
		expect(report.ok).toBe(false)
		const issuesOf = (name: string) =>
			report.projects.find((p) => p.project === name)?.issues?.join('\n') ?? ''

		expect(issuesOf('team/typo')).toContain('Unknown option "propety"')
		expect(issuesOf('team/typo')).toContain('Did you mean "property"?')

		// DUPLICATE_SITE names both base-array and factory-function idioms.
		const dup = issuesOf('team/duplicate')
		expect(dup).toContain('DUPLICATE_SITE')
		expect(dup).toContain('base array')
		expect(dup).toContain('factory function')

		expect(issuesOf('team/misplaced')).toContain('account option of posthog')
		expect(issuesOf('team/misplaced')).toContain('is a credential')
		expect(issuesOf('team/empty-pin')).toContain('empty array')
		expect(issuesOf('team/wrong-provider')).toContain(
			'takes a google account, not a ahrefs one',
		)
		expect(issuesOf('team/missing-cred')).toContain('developerToken')
		expect(issuesOf('team/account-id')).toContain('Unknown key "id"')
		expect(issuesOf('team/account-ro')).toContain('Unknown key "readOnly"')
		expect(issuesOf('team/binding-ro')).toContain('Unknown option "readOnly"')
		expect(issuesOf('team/plaintext')).toContain(
			'plaintext secrets are refused',
		)
		expect(issuesOf('team/plaintext')).not.toContain(secret)

		// Healthy project can still open and execute a session cleanly!
		const id = await createSession('team/healthy', { cwd: workDir, env: env() })
		const okTurn = await exec(id, 'tap.project', { cwd: workDir, env: env() })
		expect(okTurn.exitCode).toBe(0)
		expect(outputOf(okTurn)).toBe('team/healthy')
	})

	test('per-binding fault isolation: missing site and incompatible execute ABI mark only that binding not-ready', async () => {
		// Create a fake installed site with an incompatible execute ABI.
		const badSiteDir = join(workDir, 'bad-abi-site')
		mkdirSync(join(badSiteDir, 'gen'), { recursive: true })
		writeFileSync(
			join(badSiteDir, 'gen', 'manifest.json'),
			JSON.stringify({
				schemaVersion: 1,
				lib: 'acme/stale',
				provider: 'acme',
				version: '0.1.0',
				description: 'Stale ABI site',
				baseUrl: 'https://api.acme.example',
				authName: 'bearer',
				readme: 'README.md',
				allowedOrigins: ['https://api.acme.example'],
				requiredCredentials: ['apiKey'],
				domains: [],
				discoveryAbiVersion: DISCOVERY_ABI_VERSION,
				executeAbiVersion: EXECUTE_ABI_VERSION + 99,
			}),
		)
		const registryPath = join(paths.libsDir, 'registry.json')
		const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as {
			version: 1
			sites: Record<string, { packageDir: string; source: 'link' | 'install' }>
		}
		registry.sites['acme/stale'] = { packageDir: badSiteDir, source: 'link' }
		writeFileSync(registryPath, JSON.stringify(registry))

		writeFileSync(
			paths.configPath,
			`import { defineTap, project, ahrefs, acme, google } from '@celados/tap/config'
const a = ahrefs.account({ apiKey: 'env:TEST_AHREFS' })
const g = google.account({ serviceAccount: 'env:TEST_GOOGLE_SA' })
const ac = acme.account({ apiKey: 'env:TEST_AHREFS' })

export default defineTap({
	'team/mixed': project({
		description: 'Healthy + missing + stale ABI',
		sites: [
			ahrefs(a),
			google.play(g), // not installed
			acme.stale(ac), // ABI incompatible
		],
	}),
})
`,
		)

		const listed = await cli(['project.list'])
		expect(listed.exitCode).toBe(0)
		expect(outputOf(listed)).toEqual({
			projects: [
				{
					project: 'team/mixed',
					description: 'Healthy + missing + stale ABI',
					sites: ['ahrefs'],
					notReady: ['google/play', 'acme/stale'],
				},
			],
		})

		const got = await cli(['project.get', "{ project: 'team/mixed' }"])
		expect(got.exitCode).toBe(0)
		expect(outputOf(got)).toMatchObject({
			project: 'team/mixed',
			status: 'ok',
			sites: {
				ahrefs: { status: 'ready', pins: 'none' },
				'google/play': {
					status: 'not-ready',
					reason: expect.stringContaining('not installed'),
				},
				'acme/stale': {
					status: 'not-ready',
					reason: expect.stringContaining('executeAbiVersion='),
				},
			},
		})

		// Healthy site on the same project still runs in REPL!
		const id = await createSession('team/mixed', { cwd: workDir, env: env() })
		const turn = await exec(id, 'tap.sites', { cwd: workDir, env: env() })
		expect(turn.exitCode).toBe(0)
		expect(outputOf(turn)).toEqual(['ahrefs'])
	})

	test('sanitized config error boundary never leaks syntax lineText, runtime error messages, stacks, console logs, or secrets', async () => {
		const syntaxSecret = 'sk_live_SYNTAX_LEAK_99999'
		writeFileSync(
			paths.configPath,
			`import { defineTap } from '@celados/tap/config'
const leaked = "${syntaxSecret}" @@@ broken syntax
export default defineTap({})
`,
		)
		const syntaxRes = await built(['project.list'])
		expect(syntaxRes.exitCode).toBe(1)
		expect(syntaxRes.stdout + syntaxRes.stderr).not.toContain(syntaxSecret)
		expect(syntaxRes.stdout + syntaxRes.stderr).not.toContain('@@@ broken')
		expect(errorOf(syntaxRes)).toMatchObject({
			code: 'CONFIG_INVALID',
			message: expect.stringContaining(':2:'),
		})
		expect(errorOf(syntaxRes)?.hint).toContain("tap @doc.peek 'config.d.ts'")

		const runtimeSecret = 'sk_live_RUNTIME_LEAK_88888'
		writeFileSync(
			paths.configPath,
			`import { defineTap } from '@celados/tap/config'
throw new Error("boom ${runtimeSecret}")
export default defineTap({})
`,
		)
		const runtimeRes = await built(['project.list'])
		expect(runtimeRes.exitCode).toBe(1)
		expect(runtimeRes.stdout + runtimeRes.stderr).not.toContain(runtimeSecret)
		expect(runtimeRes.stdout + runtimeRes.stderr).not.toContain('boom')
		expect(errorOf(runtimeRes)).toMatchObject({
			code: 'CONFIG_INVALID',
			message: expect.stringContaining('threw Error'),
		})

		const consoleSecret = 'sk_live_CONSOLE_LEAK_77777'
		const stdoutSecret = 'sk_live_STDOUT_LEAK_66666'
		const stderrSecret = 'sk_live_STDERR_LEAK_55555'
		writeFileSync(
			paths.configPath,
			`import { defineTap } from '@celados/tap/config'
console.log("${consoleSecret}")
console.error("${consoleSecret}")
process.stdout.write("${stdoutSecret}\\n")
process.stderr.write("${stderrSecret}\\n")
export default defineTap({ 'team/ok': [] })
`,
		)
		const silentRes = await built(['project.list'])
		expect(silentRes.exitCode).toBe(0)
		expect(silentRes.stdout + silentRes.stderr).not.toContain(consoleSecret)
		expect(silentRes.stdout + silentRes.stderr).not.toContain(stdoutSecret)
		expect(silentRes.stdout + silentRes.stderr).not.toContain(stderrSecret)
		expect(outputOf(silentRes)).toEqual({
			projects: [{ project: 'team/ok', sites: [] }],
		})

		// Missing named export from @celados/tap/config gives an actionable hint.
		writeFileSync(
			paths.configPath,
			`import { defineTap, nonexistent } from '@celados/tap/config'
export default defineTap({ 'team/ok': [nonexistent()] })
`,
		)
		const missingExport = await built(['project.list'])
		expect(missingExport.exitCode).toBe(1)
		expect(errorOf(missingExport)).toMatchObject({
			code: 'CONFIG_INVALID',
			message: expect.stringContaining('imports "nonexistent"'),
			hint: expect.stringContaining('tap site.install nonexistent/<site>'),
		})

		// Missing tap.config.ts -> CONFIG_NOT_FOUND with project.init and config.d.ts hints.
		rmSync(paths.configPath, { force: true })
		const missingConfig = await cli(['project.list'])
		expect(missingConfig.exitCode).toBe(1)
		expect(errorOf(missingConfig)?.code).toBe('CONFIG_NOT_FOUND')
		expect(errorOf(missingConfig)?.hint).toContain('tap project.init')
		expect(errorOf(missingConfig)?.hint).toContain(
			"tap @doc.peek 'config.d.ts'",
		)
	})

	test('project.init creates starter config, tsconfig.json and .types/config.d.ts, refuses overwrite, and auto-refreshes on site.link / site.remove', async () => {
		const init = await cli(['project.init'])
		expect(init.exitCode, init.stdout + init.stderr).toBe(0)
		const typesFile = join(tapHome, '.types', 'config.d.ts')
		const tsconfigFile = join(tapHome, 'tsconfig.json')
		expect(existsSync(paths.configPath)).toBe(true)
		expect(existsSync(tsconfigFile)).toBe(true)
		expect(existsSync(typesFile)).toBe(true)

		const tsconfig = JSON.parse(readFileSync(tsconfigFile, 'utf8')) as {
			compilerOptions: { paths: Record<string, string[]> }
		}
		expect(tsconfig.compilerOptions.paths['@celados/tap/config']).toEqual([
			'./.types/config.d.ts',
		])

		const initialTypes = readFileSync(typesFile, 'utf8')
		expect(initialTypes).toContain('export declare const google:')
		expect(initialTypes).not.toContain('export declare const bing:')

		// Second init refuses overwrite.
		const again = await cli(['project.init'])
		expect(again.exitCode).toBe(1)
		expect(errorOf(again)).toMatchObject({
			code: 'INVALID_PARAMS',
			message: expect.stringContaining('already exists'),
		})

		// site.link refreshes .types/config.d.ts automatically.
		const linked = await cli(['site.link', join(SITES, 'bing')])
		expect(linked.exitCode, linked.stdout + linked.stderr).toBe(0)
		expect(readFileSync(typesFile, 'utf8')).toContain(
			'export declare const bing:',
		)

		// site.remove refreshes .types/config.d.ts automatically.
		const removed = await cli(['site.remove', 'bing'])
		expect(removed.exitCode, removed.stdout + removed.stderr).toBe(0)
		expect(readFileSync(typesFile, 'utf8')).not.toContain(
			'export declare const bing:',
		)
	})

	test('REPL zero-ritual single-pin call, multi-value PIN_AMBIGUOUS + tap.pins iteration, PIN_DENIED, and legacy session rebuild hint', async () => {
		writeFileSync(
			paths.configPath,
			`import { defineTap, project, google } from '@celados/tap/config'
const g = google.account({ serviceAccount: 'env:TEST_GOOGLE_SA' })

export default defineTap({
	'team/single': project({
		description: 'Single pin',
		sites: [
			google.analytics(g, { property: 'properties/111' }),
			google.searchconsole(g, { siteUrl: 'sc-domain:single.example' }),
		],
	}),
	'team/multi': project({
		description: 'Multi pin',
		sites: [google.analytics(g, { property: ['222', '333'] })],
	}),
})
`,
		)

		const seenUrls: string[] = []
		const upstream: RunOptions['fetch'] = async (url) => {
			seenUrls.push(String(url))
			return Response.json({ name: 'properties/111', rows: [] })
		}

		// Single pin: zero-ritual call omits `property` / `siteUrl` completely.
		const singleId = await createSession('team/single', {
			cwd: workDir,
			env: env(),
		})
		const singleTurn = await exec(
			singleId,
			`const p = await call('google/analytics/admin/propertiesGet')
const s = await call('google/searchconsole/sites/get')
;({ p: p.name, pins: tap.pins })`,
			{ cwd: workDir, env: env(), fetch: upstream },
		)
		expect(singleTurn.exitCode, singleTurn.stdout + singleTurn.stderr).toBe(0)
		expect(seenUrls[0]).toContain('/properties/111')
		expect(seenUrls[1]).toContain('sc-domain%3Asingle.example')
		expect(outputOf(singleTurn)).toEqual({
			p: 'properties/111',
			pins: {
				'google/analytics': { property: ['111'] },
				'google/searchconsole': { siteUrl: ['sc-domain:single.example'] },
			},
		})

		// Value outside pin -> PIN_DENIED naming the other project that pins it.
		const denied = await exec(
			singleId,
			`await call('google/analytics/admin/propertiesGet', { property: 'properties/222' })`,
			{ cwd: workDir, env: env(), fetch: upstream },
		)
		expect(denied.exitCode).toBe(1)
		expect(errorOf(denied)).toMatchObject({
			code: 'PIN_DENIED',
			hint: expect.stringContaining('team/multi'),
		})

		// Multi-value pin -> omitted param fails PIN_AMBIGUOUS; iterating tap.pins works cleanly.
		const multiId = await createSession('team/multi', {
			cwd: workDir,
			env: env(),
		})
		const ambig = await exec(
			multiId,
			`await call('google/analytics/admin/propertiesGet')`,
			{ cwd: workDir, env: env(), fetch: upstream },
		)
		expect(ambig.exitCode).toBe(1)
		expect(errorOf(ambig)).toMatchObject({
			code: 'PIN_AMBIGUOUS',
		})

		seenUrls.length = 0
		const looped = await exec(
			multiId,
			`const ids = []
for (const prop of tap.pins['google/analytics'].property) {
	await call('google/analytics/admin/propertiesGet', { property: prop })
	ids.push(prop)
}
ids`,
			{ cwd: workDir, env: env(), fetch: upstream },
		)
		expect(looped.exitCode, looped.stdout + looped.stderr).toBe(0)
		expect(outputOf(looped)).toEqual(['222', '333'])
		expect(seenUrls[0]).toContain('/properties/222')
		expect(seenUrls[1]).toContain('/properties/333')

		// Legacy session written with `{ context: 'team/single' }` instead of `{ project }`
		// fails with PROJECT_REQUIRED and a rebuild hint naming `tap repl.create`.
		let legacyErr: unknown
		try {
			await openTurn({
				signal: new AbortController().signal,
				session: {
					id: 'rep_legacy000001',
					context: { context: 'team/single' },
				},
			})
		} catch (error) {
			legacyErr = error
		}
		expect(legacyErr).toMatchObject({
			code: 'PROJECT_REQUIRED',
			details: expect.objectContaining({
				hint: expect.stringContaining(
					'tap repl.create "{ project: \'team/single\' }"',
				),
			}),
		})
	})
})
