import { createAuthedFetch } from '@celados/tap-core'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { peekCatalog } from '../../../packages/cli/src/discovery/peek.ts'
import { searchCatalog } from '../../../packages/cli/src/discovery/search.ts'
import { linkLocalSite } from '../../../packages/cli/src/installed-sites.ts'
import {
	resolveTapPaths,
	type TapPaths,
} from '../../../packages/cli/src/paths.ts'
import { checkProjects } from '../../../packages/cli/src/project-check.ts'
import { linkedCatalog } from '../../../packages/cli/test/support/catalog.ts'
import {
	createSession,
	exec,
	type TapRun,
} from '../../../packages/cli/test/support/tap.ts'
import { siteTestKit } from '../../../packages/core/test/support/site-sdk.ts'
import * as execute from '../gen/execute.ts'

const { auth, manifest } = execute
const { createSdk, operations } = siteTestKit(
	execute,
	join(import.meta.dir, '..'),
)

const SITE_DIR = resolve(import.meta.dir, '..')
const API_KEY = 'phx_test_secret_personal_api_key_123'

type Call = { method: string; url: string; auth: string; body?: string }

function recordingFetch(
	calls: Call[],
	respond: (url: URL) => unknown = () => ({ results: [] }),
) {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input))
		calls.push({
			method: init?.method ?? 'GET',
			url: url.toString(),
			auth: new Headers(init?.headers).get('authorization') ?? '',
			body: typeof init?.body === 'string' ? init.body : undefined,
		})
		return Response.json(respond(url))
	}) as unknown as typeof fetch
}

describe('sites/posthog', () => {
	test('runs HogQL through query.create with a Bearer personal API key on the US host', async () => {
		const calls: Call[] = []
		const sdk = createSdk({
			fetch: createAuthedFetch({
				auth,
				allowedOrigins: manifest.allowedOrigins,
				lib: manifest.lib,
				credentials: { apiKey: API_KEY },
				baseFetch: recordingFetch(calls, () => ({
					columns: ['event', 'count()'],
					results: [['satellite_pageview', 42]],
				})),
			}),
		})

		const res = await sdk.query.create({
			project_id: '123',
			query: {
				kind: 'HogQLQuery',
				query:
					"SELECT event, count() FROM events WHERE timestamp > now() - INTERVAL 1 DAY AND event = 'satellite_pageview' GROUP BY event",
			},
		})
		expect(res).toMatchObject({ results: [['satellite_pageview', 42]] })
		expect(calls[0]).toMatchObject({
			method: 'POST',
			url: 'https://us.posthog.com/api/projects/123/query/',
			auth: `Bearer ${API_KEY}`,
		})
		expect(JSON.parse(calls[0]!.body!)).toMatchObject({
			query: { kind: 'HogQLQuery' },
		})
	})

	test('routes calls to the scope region host and rejects unknown regions', async () => {
		const calls: Call[] = []
		const make = (region: string) =>
			createSdk({
				fetch: createAuthedFetch({
					auth,
					allowedOrigins: manifest.allowedOrigins,
					lib: manifest.lib,
					credentials: { apiKey: API_KEY },
					options: { region },
					baseFetch: recordingFetch(calls),
				}),
			})

		await make('eu').insights.list({ project_id: '7', limit: 5 })
		expect(calls[0]?.url).toBe(
			'https://eu.posthog.com/api/projects/7/insights/?limit=5',
		)
		for (const region of ['ap', 'toString', '__proto__', 'constructor'])
			await expect(make(region).organizations.list()).rejects.toMatchObject({
				kind: 'InvalidParams',
			})
		expect(calls).toHaveLength(1)
	})

	test('an invalid enum value lists the allowed ones', async () => {
		const calls: Call[] = []
		const sdk = createSdk({
			fetch: createAuthedFetch({
				auth,
				allowedOrigins: manifest.allowedOrigins,
				lib: manifest.lib,
				credentials: { apiKey: API_KEY },
				baseFetch: recordingFetch(calls),
			}),
		})
		const err = await sdk.codeReview
			.approvalsReviewerRoutingList({
				project_id: '1',
				outcome: 'INVALID' as never,
			})
			.catch((e: unknown) => e)
		expect(err).toMatchObject({
			kind: 'InvalidParams',
			data: {
				path: 'outcome',
				expected: expect.stringContaining('"requested"'),
			},
		})
		expect(calls).toHaveLength(0)
	})

	test('exposes the full contract; GETs and query.create are the reads', () => {
		const byId = new Map(operations.operations.map((o) => [o.id, o]))
		expect(operations.operations.length).toBeGreaterThan(2_500)
		expect(
			operations.operations
				.filter((o) => o.method !== 'GET' && o.effect === 'read')
				.map((o) => o.id),
		).toEqual(['posthog/query/create'])
		expect(byId.get('posthog/featureFlags/create')?.effect).toBe('write')
		// GETs that start an OAuth/2FA flow or mint a link are writes.
		for (const id of [
			'posthog/mcpServerInstallations/authorizeRetrieve',
			'posthog/integrations/authorizeRetrieve',
			'posthog/users/start2faSetupRetrieve',
			'posthog/externalDataSources/connectLinkRetrieve',
		])
			expect(byId.get(id)?.effect).toBe('write')
		for (const id of [
			'posthog/organizations/list',
			'posthog/organizations/projectsList',
			'posthog/users/retrieve',
			'posthog/events/list',
			'posthog/insights/list',
			'posthog/insights/retrieve',
			'posthog/dashboards/list',
			'posthog/eventDefinitions/list',
		])
			expect(byId.get(id)?.effect).toBe('read')
		expect(manifest.allowedOrigins).toEqual([
			'https://us.posthog.com',
			'https://eu.posthog.com',
		])
		expect(manifest.requiredCredentials).toEqual(['apiKey'])
	})

	test('$fetch keeps every declared GET write a write on both regional origins', async () => {
		const seen: { url: string; effect?: string }[] = []
		const sdk = createSdk({
			fetch: async (url, init) => {
				seen.push({ url, effect: init.tapOperation?.effect })
				return Response.json({})
			},
		})
		const writes = operations.operations.filter(
			(o) => o.method === 'GET' && o.effect === 'write',
		)
		expect(writes).toHaveLength(8)
		for (const origin of manifest.allowedOrigins)
			for (const op of writes) {
				const path = op.path.replace(/\{[^}]+\}/g, '1')
				await sdk.$fetch(`${origin}${path}`)
				expect(seen.at(-1)).toEqual({
					url: `${origin}${path}`,
					effect: 'write',
				})
			}
		await sdk.$fetch('https://eu.posthog.com/api/users/@me/')
		expect(seen.at(-1)!.effect).toBe('read')
	})

	test('query.create validates every query kind and names the bad field', async () => {
		const calls: Call[] = []
		const sdk = createSdk({
			fetch: createAuthedFetch({
				auth,
				allowedOrigins: manifest.allowedOrigins,
				lib: manifest.lib,
				credentials: { apiKey: API_KEY },
				baseFetch: recordingFetch(calls),
			}),
		})
		// A misspelled field inside a known kind points at that field.
		const typo = await sdk.query
			.create({
				project_id: '123',
				query: { kind: 'HogQLQuery', qeury: 'SELECT 1' } as never,
			})
			.catch((error: unknown) => error)
		expect(JSON.stringify(typo)).toContain('qeury')
		// Unknown kinds are refused before the upstream call.
		await expect(
			sdk.query.create({
				project_id: '123',
				query: { kind: 'NoSuchQuery' } as never,
			}),
		).rejects.toMatchObject({ kind: 'InvalidParams' })
		expect(calls).toHaveLength(0)
	})

	test('search and peek cover the site through the catalog', async () => {
		const catalog = linkedCatalog([SITE_DIR])
		try {
			const found = await searchCatalog(catalog.store, {
				q: 'insights list',
				limit: 5,
			})
			expect(found.text).toContain('posthog/insights/list,r')
			const peeked = await peekCatalog(
				catalog.store,
				{ targets: ['posthog/query/create'] },
				catalog.paths.cacheDir,
			)
			expect(peeked.text).toContain('// posthog/query/create · r')
			// The query-kind union names its members instead of inlining them.
			expect(peeked.text).toContain('HogQLQuery')
			expect(peeked.text).toContain('LogsQuery')
			// The built-in budget keeps it readable in an agent context window.
			expect(peeked.text.length).toBeLessThan(10 * 1024)
		} finally {
			catalog.dispose()
		}
	})
})

/** A posthog account on the EU region: `celados` unpinned, `celados/site-a` pinned to 101. */
function writeConfig(path: string, siteA = '') {
	writeFileSync(
		path,
		`import { defineTap, project, posthog } from '@celados/tap/config'
const eu = posthog.account({ apiKey: 'env:TEST_POSTHOG_KEY', region: 'eu' })
export default defineTap({
	celados: [posthog(eu)],
	'celados/site-a': project({ ${siteA}sites: [posthog(eu, { projectId: '101' })] }),
})
`,
	)
}

describe('sites/posthog projects', () => {
	let workDir: string
	let paths: TapPaths
	const saved: Record<string, string | undefined> = {}

	beforeEach(() => {
		workDir = mkdtempSync(join(tmpdir(), 'tap-posthog-ctx-'))
		for (const name of ['TAP_HOME', 'TAP_CONFIG', 'TEST_POSTHOG_KEY'])
			saved[name] = process.env[name]
		process.env['TAP_HOME'] = join(workDir, '.tap')
		delete process.env['TAP_CONFIG']
		process.env['TEST_POSTHOG_KEY'] = API_KEY
		paths = resolveTapPaths()
		linkLocalSite(paths, SITE_DIR)
		writeConfig(paths.configPath)
	})

	afterEach(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name]
			else process.env[name] = value
		}
		rmSync(workDir, { recursive: true, force: true })
	})

	test('project.check { discover } lists the organization projects via users/@me and names the projects pinning them', async () => {
		const calls: Call[] = []
		const report = await checkProjects(
			{ project: 'celados', discover: true },
			recordingFetch(calls, () => ({
				team: { id: 101, name: 'Site A' },
				organization: {
					id: 'org-1',
					projects: [
						{ id: 101, name: 'Site A' },
						{ id: 202, name: 'Site B' },
					],
				},
			})),
		)
		expect(calls).toHaveLength(1)
		expect(calls[0]).toMatchObject({
			url: 'https://eu.posthog.com/api/users/%40me/',
			auth: `Bearer ${API_KEY}`,
		})
		expect(report.projects[0]!.discover!['posthog']).toEqual([
			{
				pin: 'projectId',
				id: '101',
				name: 'Site A',
				pinned: false,
				projects: ['celados/site-a'],
			},
			{ pin: 'projectId', id: '202', name: 'Site B', pinned: false },
		])
	})

	test('project.check { probe } probes users/@me on the account region, once for both projects', async () => {
		const calls: Call[] = []
		const report = await checkProjects({ probe: true }, recordingFetch(calls))
		expect(report.ok).toBe(true)
		expect(report.projects.map((p) => p.probe)).toEqual([
			{ posthog: { status: 'ok', httpStatus: 200 } },
			{ posthog: { status: 'ok', httpStatus: 200 } },
		])
		// Same site, account and options: one probe serves both projects.
		expect(calls).toHaveLength(1)
		expect(calls[0]?.url).toBe('https://eu.posthog.com/api/users/@me/')
	})

	// One fresh session on the pinned project per turn; upstream is `fetch`.
	async function run(
		calls: Call[],
		code: string,
		project = 'celados/site-a',
	): Promise<TapRun> {
		const options = { fetch: recordingFetch(calls) }
		return exec(await createSession(project, options), code, options)
	}

	function errorCode(result: TapRun) {
		return result.body.$tap?.error?.code
	}

	test('a project pinned to a PostHog project denies other project IDs before the upstream call', async () => {
		const calls: Call[] = []
		const query = (projectId: string) =>
			`await call('posthog/query/create', { project_id: '${projectId}', query: { kind: 'HogQLQuery', query: 'SELECT 1' } })`

		expect((await run(calls, query('101'))).exitCode).toBe(0)
		expect(calls[0]?.url).toBe('https://eu.posthog.com/api/projects/101/query/')

		for (const [other, code] of [
			['202', 'PIN_DENIED'],
			['@current', 'PIN_DENIED'],
			// Blank or "." IDs would collapse to /api/projects//query/ or
			// /api/query/ and slip past the path guard; they never get that far.
			['', 'PIN_DENIED'],
			['.', 'PIN_DENIED'],
		]) {
			const denied = await run(calls, query(other!))
			expect(denied.exitCode).toBe(1)
			expect(errorCode(denied)).toBe(code)
		}
		expect(calls).toHaveLength(1)
		expect(JSON.stringify(calls)).not.toContain('env:TEST_POSTHOG_KEY')
	})

	test('a pinned project cannot reach sibling projects through organization paths', async () => {
		const calls: Call[] = []
		const denied = await run(
			calls,
			`await call('posthog/organizations/projectsList', { organization_id: '@current' })`,
		)
		expect(errorCode(denied)).toBe('PIN_DENIED')
		expect(calls).toHaveLength(0)
	})

	test('a pinned project denies organization-wide and body-selected projects', async () => {
		const calls: Call[] = []
		for (const code of [
			// Cross-project aggregate read on an organization route.
			`await call('posthog/organizations/teamsDataFreshnessRetrieve', { id: '@current' })`,
			// Organization route that picks the project in its body.
			`await call('posthog/organizations/crossProjectDashboardsTilesCreate', { organization_id: '@current', dashboard_id: '1', project_id: 202, insight_id: 1 })`,
		]) {
			const denied = await run(calls, code)
			expect(errorCode(denied)).toBe('PIN_DENIED')
		}
		expect(calls).toHaveLength(0)
		// Listing the key's organizations is explicitly unscoped.
		expect(
			(await run(calls, `await call('posthog/organizations/list')`)).exitCode,
		).toBe(0)
		expect(calls).toHaveLength(1)
	})

	test('a readOnly project never sends a GET that starts an OAuth flow', async () => {
		writeConfig(paths.configPath, 'readOnly: true, ')
		const calls: Call[] = []
		const denied = await run(
			calls,
			`await call('posthog/mcpServerInstallations/authorizeRetrieve', { project_id: '101' })`,
		)
		expect(denied.exitCode).toBe(1)
		expect(errorCode(denied)).toBe('WRITE_DENIED')
		expect(calls).toHaveLength(0)
	})
})
