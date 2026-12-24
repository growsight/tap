// P-0009 PR 3A: Differential Guard Parity Oracle & Pin Auto-Injection Suite.
// Proves every cross-tenant denial scenario previously guarded by `scope.ts` is
// equally or more strictly denied with 0 upstream HTTP calls, verifies
// single-value auto-injection across all 7 pinned sites (including fixed-suffix
// templates, body ops, composite tasks, and cursor pagination), verifies
// `PIN_AMBIGUOUS` / `PIN_DENIED` / `PIN_RAW_DENIED`, and verifies that
// `project.check { discover }` canonicalizes discovered IDs with each codec.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { linkLocalSite } from '../src/installed-sites.ts'
import { resolveTapPaths, type TapPaths } from '../src/paths.ts'
import { checkProjects } from '../src/project-check.ts'
import {
	type TestAccount,
	type TestProjects,
	type TestSite,
	writeTapConfig,
} from './support/config.ts'
import { createSession, exec, type TapRun } from './support/tap.ts'

const GOOGLE: TestAccount = {
	provider: 'google',
	credentials: {
		serviceAccount: 'env:TEST_GOOGLE_SA',
		developerToken: 'env:TEST_GADS_DEV',
	},
}
const META: TestAccount = {
	provider: 'meta',
	credentials: {
		accessToken: 'env:TEST_META_TOKEN',
		appSecret: 'env:TEST_META_SECRET',
	},
}
const BING: TestAccount = {
	provider: 'bing',
	credentials: { apiKey: 'env:TEST_BING_KEY' },
}
const posthog = (region: string): TestAccount => ({
	provider: 'posthog',
	credentials: { apiKey: 'env:TEST_POSTHOG_KEY' },
	options: { region },
})

/** Every pinned site mounted unpinned; a project overrides what it pins. */
const UNPINNED: Record<string, TestSite> = {
	'google/analytics': { account: GOOGLE },
	'google/ads': { account: GOOGLE },
	'google/play': { account: GOOGLE },
	'google/searchconsole': { account: GOOGLE },
	posthog: { account: posthog('us') },
	'meta/graph': { account: META },
	bing: { account: BING },
}

function projects(
	single: Partial<Record<string, TestSite>> = {},
): TestProjects {
	return {
		'org/single': {
			sites: {
				...UNPINNED,
				'google/analytics': { account: GOOGLE, pins: { property: '111' } },
				'google/ads': {
					account: GOOGLE,
					pins: { customerId: '123-456-7890' },
					options: { loginCustomerId: '999-888-7777' },
				},
				'google/play': {
					account: GOOGLE,
					pins: { packageName: 'com.allowed.app' },
				},
				'google/searchconsole': {
					account: GOOGLE,
					pins: { siteUrl: 'sc-domain:example.org' },
				},
				bing: { account: BING, pins: { siteUrl: 'https://example.com' } },
				'meta/graph': {
					account: META,
					pins: { adAccountId: 'act_111', pixelId: '222' },
				},
				posthog: { account: posthog('eu'), pins: { projectId: '101' } },
				...(single as Record<string, TestSite>),
			},
		},
		'org/multi': {
			sites: {
				...UNPINNED,
				'google/analytics': {
					account: GOOGLE,
					pins: { property: ['111', 'properties/222'] },
				},
				posthog: {
					account: posthog('us'),
					pins: { projectId: ['101', '202'] },
				},
			},
		},
		'org/dedup': {
			sites: {
				...UNPINNED,
				'google/analytics': {
					account: GOOGLE,
					pins: { property: ['111', 'properties/111'] },
				},
			},
		},
	}
}

const SITES = resolve(import.meta.dir, '../../../sites')

const ENV_KEYS = [
	'TAP_HOME',
	'TAP_CONFIG',
	'TEST_GOOGLE_SA',
	'TEST_GADS_DEV',
	'TEST_POSTHOG_KEY',
	'TEST_META_TOKEN',
	'TEST_META_SECRET',
	'TEST_BING_KEY',
] as const

function errorOf(run: TapRun) {
	return run.body.$tap?.error
}

type SeenReq = {
	readonly method: string
	readonly url: string
	readonly body: string | undefined
}

describe('P-0009 PR 3A: Differential Guard Parity & Pin Interpreter Oracle', () => {
	let workDir: string
	let paths: TapPaths
	const saved: Record<string, string | undefined> = {}

	beforeEach(() => {
		workDir = realpathSync(mkdtempSync(join(tmpdir(), 'tap-pin-oracle-')))
		for (const key of ENV_KEYS) saved[key] = process.env[key]
		process.env['TAP_HOME'] = join(workDir, '.tap')
		delete process.env['TAP_CONFIG']
		process.env['TEST_GOOGLE_SA'] = 'test-google-access-token'
		process.env['TEST_GADS_DEV'] = 'test-dev-token'
		process.env['TEST_POSTHOG_KEY'] = 'phx_test_key'
		process.env['TEST_META_TOKEN'] = 'meta_test_token'
		process.env['TEST_META_SECRET'] = 'meta_test_secret'
		process.env['TEST_BING_KEY'] = 'bing_test_key'

		paths = resolveTapPaths()
		for (const dir of [
			'google-analytics',
			'google-ads',
			'google-play',
			'google-searchconsole',
			'bing',
			'meta-graph',
			'posthog',
		]) {
			linkLocalSite(paths, join(SITES, dir))
		}

		writeTapConfig(paths, projects())
	})

	afterEach(() => {
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key]
			else process.env[key] = saved[key]
		}
		rmSync(workDir, { recursive: true, force: true })
	})

	test('cross-tenant & blocked routes across all 7 pinned sites deny with 0 upstream HTTP calls', async () => {
		const seen: SeenReq[] = []
		const noUpstream = (async (
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			seen.push({
				method: init?.method ?? 'GET',
				url: String(input),
				body: typeof init?.body === 'string' ? init.body : undefined,
			})
			return Response.json({})
		}) as unknown as typeof fetch

		const sessionId = await createSession('org/single', { fetch: noUpstream })
		const cases: ReadonlyArray<readonly [string, string]> = [
			// --- PostHog ---
			[
				"call('posthog/query/create', { project_id: '202', query: { kind: 'HogQLQuery', query: 'SELECT 1' } })",
				'PIN_DENIED',
			],
			[
				"call('posthog/query/create', { project_id: '@current', query: { kind: 'HogQLQuery', query: 'SELECT 1' } })",
				'PIN_DENIED',
			],
			[
				"call('posthog/organizations/projectsList', { organization_id: '@current' })",
				'PIN_DENIED',
			],
			[
				"call('posthog/organizations/teamsDataFreshnessRetrieve', { id: '@current' })",
				'PIN_DENIED',
			],
			[
				"call('posthog/organizations/crossProjectDashboardsTilesCreate', { organization_id: '@current', dashboard_id: '1', project_id: 202, insight_id: 1 })",
				'PIN_DENIED',
			],
			["call('posthog/billing/list')", 'PIN_DENIED'],
			["call('posthog/users/destroy', { uuid: '@me' })", 'PIN_DENIED'],
			[
				"call.raw('posthog', '/api/projects/101/query/', { method: 'POST', body: {} })",
				'PIN_RAW_DENIED',
			],

			// --- Google Analytics ---
			[
				"call('google/analytics/data/runReport', { property: '999' })",
				'PIN_DENIED',
			],
			[
				"call('google/analytics/data/getMetadata', { property: '999' })",
				'PIN_DENIED',
			],
			[
				"call('google/analytics/data/getMetadata', { property: 'properties/999/metadata' })",
				'PIN_DENIED',
			],
			[
				"call('google/analytics/admin/accountsSearchChangeHistoryEvents', { account: 'accounts/1', property: 'properties/999' })",
				'PIN_DENIED',
			],
			[
				"call('google/analytics/admin/propertiesDataStreamsGet', { name: 'properties/999/dataStreams/1' })",
				'PIN_DENIED',
			],
			[
				"call('google/analytics/admin/propertiesDataStreamsGet', { name: 'accounts/111/dataStreams/1' })",
				'PIN_DENIED',
			],
			[
				"call('google/analytics/admin/accountsDelete', { name: 'accounts/1' })",
				'PIN_DENIED',
			],
			[
				"call('google/analytics/admin/propertiesCreate', { displayName: 'New' })",
				'PIN_DENIED',
			],
			[
				"call.raw('google/analytics', '/v1beta/properties/111:runReport', { method: 'POST', body: {} })",
				'PIN_RAW_DENIED',
			],

			// --- Google Ads ---
			[
				"call('google/ads/customers/googleAdsSearch', { customerId: '999-999-9999', query: 'SELECT campaign.id FROM campaign' })",
				'PIN_DENIED',
			],
			[
				"call('google/ads/v26/generateConversionRates', { customerId: '9999999999' })",
				'PIN_DENIED',
			],
			[
				"call('google/ads/customers/experimentsPromoteExperiment', { resourceName: 'customers/9999999999/experiments/1' })",
				'PIN_DENIED',
			],
			[
				"call('google/ads/customers/experimentsPromoteExperiment', { resourceName: 'other/1234567890/experiments/1' })",
				'PIN_DENIED',
			],
			[
				"call.raw('google/ads', '/v26/customers/1234567890/googleAds:search', { method: 'POST', body: {} })",
				'PIN_RAW_DENIED',
			],

			// --- Google Play (including media upload, body, template, and blocked ops) ---
			[
				"call('google/play/edits/insert', { packageName: 'com.other.app' })",
				'PIN_DENIED',
			],
			[
				"call('google/play/edits/bundlesUpload', { packageName: 'com.other.app', editId: 'e1', media: file('fake.aab') })",
				'PIN_DENIED',
			],
			[
				"call('google/play/appStoreAppsReview/createappstorehostedapp', { appStorePackageName: 'com.store', packageName: 'com.other.app' })",
				'PIN_DENIED',
			],
			[
				"call('google/play/grants/create', { parent: 'developers/1/users/u@e.com', packageName: 'com.other.app' })",
				'PIN_DENIED',
			],
			[
				"call('google/play/grants/patch', { name: 'developers/1/users/u@e.com/grants/com.other.app' })",
				'PIN_DENIED',
			],
			[
				"call('google/play/grants/delete', { name: 'developers/1/users/u@e.com/grants/com.other.app' })",
				'PIN_DENIED',
			],
			[
				"call('google/play/externalTransactions/getexternaltransaction', { name: 'applications/com.other.app/externalTransactions/tx1' })",
				'PIN_DENIED',
			],
			[
				"call('google/play/externalTransactions/createexternaltransaction', { packageName: 'com.other.app' })",
				'PIN_DENIED',
			],
			[
				"call('google/play/applications/tracksReleasesList', { parent: 'applications/com.other.app/tracks/prod' })",
				'PIN_DENIED',
			],
			[
				"call('google/play/appSigning/enrollApp', { packageName: 'com.other.app' })",
				'PIN_DENIED',
			],
			[
				"call('google/play/appStoreCatalog/recentappviewsGet', { appStorePackageName: 'com.store', packageName: 'com.other.app' })",
				'PIN_DENIED',
			],
			[
				"call('google/play/users/list', { parent: 'developers/1' })",
				'PIN_DENIED',
			],
			[
				"call('google/play/appStoreCatalog/recentupdateeventsList', { appStorePackageName: 'com.store' })",
				'PIN_DENIED',
			],
			[
				"call.raw('google/play', '/androidpublisher/v3/applications/com.allowed.app/edits')",
				'PIN_RAW_DENIED',
			],

			// --- Google Search Console ---
			[
				"call('google/searchconsole/sites/get', { siteUrl: 'sc-domain:other.org' })",
				'PIN_DENIED',
			],
			[
				"call('google/searchconsole/urlInspection/indexInspect', { siteUrl: 'sc-domain:other.org', inspectionUrl: 'https://other.org/' })",
				'PIN_DENIED',
			],
			[
				"call.raw('google/searchconsole', '/webmasters/v3/sites')",
				'PIN_RAW_DENIED',
			],

			// --- Bing ---
			[
				"call('bing/getQueryStats', { siteUrl: 'https://other.example/' })",
				'PIN_DENIED',
			],
			[
				"call('bing/submitUrl', { siteUrl: 'https://other.example/', url: 'https://other.example/a' })",
				'PIN_DENIED',
			],
			[
				"call.raw('bing', '/json/GetQueryStats', { query: { siteUrl: 'https://example.com/' } })",
				'PIN_RAW_DENIED',
			],

			// --- Meta Graph ---
			[
				"call('meta/graph/adAccount/getInsights', { adAccountId: 'act_999' })",
				'PIN_DENIED',
			],
			[
				"call('meta/graph/adAccount/getInsights', { adAccountId: '999' })",
				'PIN_DENIED',
			],
			[
				"call('meta/graph/adsPixel/createEvents', { pixelId: '999', data: [] })",
				'PIN_DENIED',
			],
			[
				"call('meta/graph/tasks/insightsReport', { adAccountId: 'act_999' })",
				'PIN_DENIED',
			],
			["call.raw('meta/graph', '/act_111/insights')", 'PIN_RAW_DENIED'],
		]

		// Write dummy file for Play media upload test so file('fake.aab') exists locally.
		await exec(sessionId, "await file('fake.aab').write('dummy')", {
			cwd: workDir,
			fetch: noUpstream,
		})

		for (const [expr, expectedCode] of cases) {
			const res = await exec(sessionId, `await ${expr}`, {
				cwd: workDir,
				fetch: noUpstream,
			})
			expect(res.exitCode, expr).toBe(1)
			expect(errorOf(res), expr).toMatchObject({ code: expectedCode })
		}
		expect(seen).toEqual([])
	})

	test('single-value pin auto-injection works across all 7 pinned sites, fixed-suffix templates, body ops, tasks, and pagination', async () => {
		const seen: SeenReq[] = []
		const mockFetch = (async (
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			const url = String(input)
			const body = typeof init?.body === 'string' ? init.body : undefined
			seen.push({ method: init?.method ?? 'GET', url, body })

			if (url.includes('ssl.bing.com')) {
				return Response.json({ d: [] })
			}
			if (
				url.includes('graph.facebook.com/v27.0/act_111/insights') &&
				init?.method === 'POST'
			) {
				return Response.json({ report_run_id: 'run_9' })
			}
			if (url.includes('graph.facebook.com/v27.0/run_9/insights')) {
				return Response.json({ data: [{ impressions: '100' }] })
			}
			if (url.includes('graph.facebook.com/v27.0/run_9')) {
				return Response.json({ id: 'run_9', async_status: 'Job Completed' })
			}
			if (url.includes('graph.facebook.com/v27.0/act_111/campaigns')) {
				const parsed = new URL(url)
				const after = parsed.searchParams.get('after')
				if (!after) {
					return Response.json({
						data: [{ id: 'c1' }],
						paging: {
							cursors: { after: 'cur2' },
							next: 'https://graph.facebook.com/v27.0/act_111/campaigns?after=cur2',
						},
					})
				}
				return Response.json({ data: [{ id: 'c2' }] })
			}
			return Response.json({ ok: true })
		}) as unknown as typeof fetch

		const sessionId = await createSession('org/single', { fetch: mockFetch })
		const res = await exec(
			sessionId,
			`
			await call('google/analytics/data/runReport', { metrics: [{ name: 'activeUsers' }] })
			await call('google/analytics/data/getMetadata')
			await call('google/analytics/data/getMetadata', { property: 'properties/111/metadata' })
			await call('google/analytics/admin/accountsSearchChangeHistoryEvents', { account: 'accounts/1' })
			await call('google/ads/customers/googleAdsSearch', { query: 'SELECT campaign.id FROM campaign' })
			await call('google/ads/v26/generateConversionRates', {})
			await call('posthog/query/create', { query: { kind: 'HogQLQuery', query: 'SELECT 1' } })
			await call('meta/graph/adAccount/getInsights', {})
			await call('meta/graph/adsPixel/createEvents', { data: [] })
			const report = await call('meta/graph/tasks/insightsReport', {})
			const paged = await call('meta/graph/adAccount/getCampaigns', {}, { paginate: { maxPages: 2 } })
			await call('google/searchconsole/searchAnalytics/query', { startDate: '2026-12-01', endDate: '2026-12-02' })
			await call('google/searchconsole/urlInspection/indexInspect', { inspectionUrl: 'https://example.org/' })
			await call('bing/getQueryStats')
			await call('bing/submitUrl', { url: 'https://example.com/a' })
			await call('google/play/edits/insert')
			await call('google/play/appStoreAppsReview/createappstorehostedapp', { appStorePackageName: 'com.store' })
			await call('google/play/grants/create', { parent: 'developers/1/users/u@e.com' })
			await call('google/play/appSigning/enrollApp')
			await call('google/play/externalTransactions/createexternaltransaction')
			;({ taskId: report.taskId, campaignIds: paged.items.map((x) => x.id) })
			`,
			{ fetch: mockFetch },
		)
		expect(res.exitCode, res.stdout + res.stderr).toBe(0)

		const urls = seen.map((s) => `${s.method} ${s.url}`)
		expect(urls).toContain(
			'POST https://analyticsdata.googleapis.com/v1beta/properties/111:runReport',
		)
		expect(
			urls.filter(
				(u) =>
					u ===
					'GET https://analyticsdata.googleapis.com/v1beta/properties/111/metadata',
			),
		).toHaveLength(2)

		const changeHist = seen.find((s) =>
			s.url.includes(':searchChangeHistoryEvents'),
		)
		expect(JSON.parse(changeHist!.body!)).toEqual({
			property: 'properties/111',
		})

		expect(urls).toContain(
			'POST https://googleads.googleapis.com/v26/customers/1234567890/googleAds:search',
		)
		const convRates = seen.find((s) =>
			s.url.includes(':generateConversionRates'),
		)
		expect(JSON.parse(convRates!.body!)).toEqual({
			customerId: '1234567890',
		})

		expect(urls).toContain(
			'POST https://eu.posthog.com/api/projects/101/query/',
		)

		expect(
			seen.some(
				(s) =>
					s.method === 'GET' &&
					s.url.startsWith('https://graph.facebook.com/v27.0/act_111/insights'),
			),
		).toBe(true)
		expect(
			seen.some(
				(s) =>
					s.method === 'POST' &&
					s.url.startsWith('https://graph.facebook.com/v27.0/222/events'),
			),
		).toBe(true)
		// Pagination page 1 & page 2 both used auto-injected `act_111`.
		const campaignCalls = seen.filter((s) =>
			s.url.startsWith('https://graph.facebook.com/v27.0/act_111/campaigns'),
		)
		expect(campaignCalls).toHaveLength(2)
		expect(campaignCalls[1]!.url).toContain('after=cur2')

		expect(urls).toContain(
			'POST https://searchconsole.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.org/searchAnalytics/query',
		)
		const inspect = seen.find((s) =>
			s.url.includes('urlInspection/index:inspect'),
		)
		expect(JSON.parse(inspect!.body!)).toMatchObject({
			siteUrl: 'sc-domain:example.org',
		})

		expect(
			seen.some(
				(s) =>
					s.method === 'GET' &&
					s.url.includes('GetQueryStats') &&
					s.url.includes('siteUrl=https%3A%2F%2Fexample.com%2F'),
			),
		).toBe(true)
		const bingSubmit = seen.find((s) => s.url.includes('SubmitUrl'))
		expect(JSON.parse(bingSubmit!.body!)).toMatchObject({
			siteUrl: 'https://example.com/',
		})

		expect(urls).toContain(
			'POST https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.allowed.app/edits',
		)
		const hosted = seen.find((s) => s.url.includes('apps:create'))
		expect(JSON.parse(hosted!.body!)).toMatchObject({
			packageName: 'com.allowed.app',
		})
		const grant = seen.find((s) => s.url.includes('/grants'))
		expect(JSON.parse(grant!.body!)).toMatchObject({
			packageName: 'com.allowed.app',
		})
		expect(urls).toContain(
			'POST https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.allowed.app/externalTransactions',
		)
		expect(urls).toContain(
			'POST https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.allowed.app/appSigning:enrollApp',
		)
	})

	test('multi-value omission throws PIN_AMBIGUOUS, deduplicated canonical pin auto-injects, and unscoped ops pass', async () => {
		const seen: string[] = []
		const mockFetch = (async (input: string | URL | Request) => {
			seen.push(String(input))
			return Response.json({})
		}) as unknown as typeof fetch

		// 1. Multi-value pin -> omission raises PIN_AMBIGUOUS listing candidates (0 HTTP calls).
		const multiSession = await createSession('org/multi', { fetch: mockFetch })
		const ambig = await exec(
			multiSession,
			"await call('google/analytics/data/runReport', { metrics: [{ name: 'activeUsers' }] })",
			{ fetch: mockFetch },
		)
		expect(ambig.exitCode).toBe(1)
		expect(errorOf(ambig)).toMatchObject({
			code: 'PIN_AMBIGUOUS',
			data: expect.objectContaining({
				pinKey: 'property',
				candidates: ['111', '222'],
			}),
		})
		expect(seen).toEqual([])

		// Explicit allowed value in multi-value pin succeeds; out-of-pin fails.
		const okMulti = await exec(
			multiSession,
			"await call('google/analytics/data/runReport', { property: '222' })",
			{ fetch: mockFetch },
		)
		expect(okMulti.exitCode).toBe(0)
		expect(seen.at(-1)).toBe(
			'https://analyticsdata.googleapis.com/v1beta/properties/222:runReport',
		)

		const deniedMulti = await exec(
			multiSession,
			"await call('google/analytics/data/runReport', { property: '333' })",
			{ fetch: mockFetch },
		)
		expect(deniedMulti.exitCode).toBe(1)
		expect(errorOf(deniedMulti)).toMatchObject({ code: 'PIN_DENIED' })

		// Unscoped endpoints pass while pins are active.
		for (const expr of [
			"await call('google/analytics/admin/accountSummariesList')",
			"await call('posthog/users/retrieve', { uuid: '@me' })",
			"await call('posthog/organizations/list')",
		]) {
			const res = await exec(multiSession, expr, { fetch: mockFetch })
			expect(res.exitCode, expr).toBe(0)
		}

		// 2. Deduplicated canonical pin (`['111', 'properties/111']`) resolves to 1 canonical value -> auto-injects!
		const dedupSession = await createSession('org/dedup', { fetch: mockFetch })
		const okDedup = await exec(
			dedupSession,
			"await call('google/analytics/data/getMetadata')",
			{ fetch: mockFetch },
		)
		expect(okDedup.exitCode).toBe(0)
		expect(seen.at(-1)).toBe(
			'https://analyticsdata.googleapis.com/v1beta/properties/111/metadata',
		)
	})

	test('project.check { discover } canonicalizes discovered IDs via runtime codecs across google/ads, google/analytics, meta/graph, and google/searchconsole', async () => {
		writeTapConfig(
			paths,
			projects({
				'google/ads': { account: GOOGLE, pins: { customerId: '123-456-7890' } },
				'google/analytics': {
					account: GOOGLE,
					pins: { property: 'properties/111' },
				},
				'meta/graph': { account: META, pins: { adAccountId: '111' } },
			}),
		)
		const discover = async (site: string, body: unknown) => {
			const report = await checkProjects(
				{ project: 'org/single', site, discover: true },
				(async () => Response.json(body)) as unknown as typeof fetch,
			)
			return report.projects[0]!.discover![site]
		}

		expect(
			await discover('google/ads', {
				resourceNames: ['customers/1234567890', 'customers/9999999999'],
			}),
		).toEqual([
			{ pin: 'customerId', id: '1234567890', pinned: true },
			{ pin: 'customerId', id: '9999999999', pinned: false },
		])

		expect(
			await discover('google/analytics', {
				accountSummaries: [
					{
						propertySummaries: [
							{ property: 'properties/111', displayName: 'Main' },
						],
					},
				],
			}),
		).toEqual([
			{
				pin: 'property',
				id: '111',
				name: 'Main',
				pinned: true,
				projects: ['org/dedup', 'org/multi'],
			},
		])

		expect(
			await discover('meta/graph', {
				data: [{ id: 'act_111', name: 'Primary Ad Account' }],
			}),
		).toEqual([
			{
				pin: 'adAccountId',
				id: '111',
				name: 'Primary Ad Account',
				pinned: true,
			},
		])

		expect(
			await discover('google/searchconsole', {
				siteEntry: [{ siteUrl: 'sc-domain:EXAMPLE.ORG' }],
			}),
		).toEqual([{ pin: 'siteUrl', id: 'sc-domain:example.org', pinned: true }])
	})
})
