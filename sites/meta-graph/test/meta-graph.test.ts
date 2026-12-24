import {
	createAuthedFetch,
	isTapError,
	Redactor,
	TapUpstreamError,
} from '@celados/tap-core'
import { describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { join, resolve } from 'node:path'

import { peekCatalog } from '../../../packages/cli/src/discovery/peek.ts'
import { searchCatalog } from '../../../packages/cli/src/discovery/search.ts'
import {
	createCallBudgetTracker,
	createManagedFetch,
} from '../../../packages/cli/src/fetch-host.ts'
import { linkedCatalog } from '../../../packages/cli/test/support/catalog.ts'
import { siteTestKit } from '../../../packages/core/test/support/site-sdk.ts'
import * as execute from '../gen/execute.ts'

const { adapter, auth, manifest } = execute
const { createSdk, operations } = siteTestKit(
	execute,
	join(import.meta.dir, '..'),
)

const SITE_DIR = resolve(import.meta.dir, '..')

describe('sites/meta-graph', () => {
	test('auth injects Bearer token + HMAC-SHA256 appsecret_proof and redacts derived proof', async () => {
		const token = 'EAA_test_token_secret_12345'
		const appSecret = 'meta_app_secret_98765'
		const expectedProof = createHmac('sha256', appSecret)
			.update(token)
			.digest('hex')
		const redactor = new Redactor()

		let seenUrl = ''
		let seenAuth = ''
		const authedFetch = createAuthedFetch({
			auth,
			allowedOrigins: manifest.allowedOrigins,
			lib: manifest.lib,
			credentials: { accessToken: token, appSecret },
			redactor,
			baseFetch: (async (input: string | URL | Request, init?: RequestInit) => {
				seenUrl = String(input)
				seenAuth = new Headers(init?.headers).get('authorization') ?? ''
				return new Response(
					JSON.stringify({
						account_id: '123456',
						name: 'Growth Account',
						currency: 'USD',
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } },
				)
			}) as unknown as typeof fetch,
		})

		const sdk = createSdk({ fetch: authedFetch })
		// Bare numeric ID on adAccount.* auto-prefixes with act_
		const acct = await sdk.adAccount.get({
			adAccountId: '123456',
			fields: ['account_id', 'name', 'currency'],
		})
		// Type-level check: narrowed return contains selected fields
		const narrowedName: string | undefined = acct.name
		expect(narrowedName).toBe('Growth Account')
		expect(acct.account_id).toBe('123456')

		const parsed = new URL(seenUrl)
		expect(parsed.origin).toBe('https://graph.facebook.com')
		expect(parsed.pathname).toBe('/v27.0/act_123456')
		expect(parsed.searchParams.get('fields')).toBe('account_id,name,currency')
		expect(parsed.searchParams.get('appsecret_proof')).toBe(expectedProof)
		expect(seenAuth).toBe(`Bearer ${token}`)
		expect(redactor.redactString(`proof=${expectedProof}`)).not.toContain(
			expectedProof,
		)
	})

	test('validates fields literal union locally, serializes Graph params, and supports CAPI write', async () => {
		const calls: Array<{ url: string; method: string; body?: string }> = []
		const sdk = createSdk({
			fetch: async (input, init) => {
				calls.push({
					url: input,
					method: init.method ?? 'GET',
					body: typeof init.body === 'string' ? init.body : undefined,
				})
				if (input.includes('/insights')) {
					return new Response(
						JSON.stringify({
							data: [{ account_id: '123', campaign_id: 'c1', spend: '42.50' }],
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } },
					)
				}
				if (input.includes('/events')) {
					return new Response(
						JSON.stringify({ events_received: 1, fbtrace_id: 'trace_capi_1' }),
						{ status: 200, headers: { 'content-type': 'application/json' } },
					)
				}
				return new Response(JSON.stringify({ data: [] }), {
					status: 200,
					headers: { 'content-type': 'application/json' },
				})
			},
		})

		// Invalid field name rejected locally with 0 HTTP calls
		await expect(
			sdk.campaign.get({
				id: '111',
				fields: ['nonexistent_field_xyz'],
			}),
		).rejects.toThrow(/Invalid parameter/)
		expect(calls.length).toBe(0)

		await expect(
			sdk.adAccount.getInsights({
				adAccountId: 'act_123',
				time_range: { since: '2026-11-01' },
			}),
		).rejects.toThrow(/Invalid parameter/)
		expect(calls).toHaveLength(0)

		// Insights GET matches plumb parameters
		const insights = await sdk.adAccount.getInsights({
			adAccountId: 'act_123',
			level: 'campaign',
			fields: ['account_id', 'campaign_id', 'spend'],
			breakdowns: ['country'],
			action_attribution_windows: ['7d_click', '1d_view'],
			time_range: { since: '2026-11-01', until: '2026-11-01' },
			time_increment: '1',
			limit: 500,
		})
		expect(insights.data[0]?.spend).toBe('42.50')
		const insUrl = new URL(calls[0]!.url)
		expect(insUrl.pathname).toBe('/v27.0/act_123/insights')
		expect(insUrl.searchParams.get('fields')).toBe(
			'account_id,campaign_id,spend',
		)
		expect(insUrl.searchParams.get('action_attribution_windows')).toBe(
			'["7d_click","1d_view"]',
		)
		expect(insUrl.searchParams.get('time_range')).toBe(
			'{"since":"2026-11-01","until":"2026-11-01"}',
		)

		// Conversions API POST /{pixel_id}/events is marked as write and accepts event objects
		const capiOp = operations.operations.find(
			(o) => o.id === 'meta/graph/adsPixel/createEvents',
		)
		expect(capiOp?.effect).toBe('write')
		expect(capiOp?.method).toBe('POST')
		expect(capiOp?.path).toBe('/{id}/events')

		const capiRes = await sdk.adsPixel.createEvents({
			pixelId: '987654321',
			data: [
				{
					event_name: 'Purchase',
					event_time: 1_733_400_000,
					action_source: 'website',
					user_data: { client_ip_address: '1.2.3.4' },
				},
			],
			test_event_code: 'TEST99',
		})
		expect(capiRes).toEqual({ events_received: 1, fbtrace_id: 'trace_capi_1' })
		expect(calls[1]!.method).toBe('POST')
		expect(JSON.parse(calls[1]!.body!)).toEqual({
			data: [
				{
					event_name: 'Purchase',
					event_time: 1_733_400_000,
					action_source: 'website',
					user_data: { client_ip_address: '1.2.3.4' },
				},
			],
			test_event_code: 'TEST99',
		})
	})

	test('$paginate follows paging.cursors.after + paging.next and $asyncTasks.insightsReport runs post -> poll -> fetch', async () => {
		let pollAttempts = 0
		const sdk = createSdk({
			fetch: async (input, init) => {
				const url = new URL(input)
				if (url.pathname === '/v27.0/act_1/campaigns') {
					const after = url.searchParams.get('after')
					if (!after) {
						return new Response(
							JSON.stringify({
								data: [{ id: 'c1', name: 'Camp 1' }],
								paging: {
									cursors: { after: 'cur_next' },
									next: 'https://graph.facebook.com/v27.0/act_1/campaigns?after=cur_next',
								},
							}),
							{ status: 200, headers: { 'content-type': 'application/json' } },
						)
					}
					return new Response(
						JSON.stringify({
							data: [{ id: 'c2', name: 'Camp 2' }],
							paging: { cursors: { after: 'cur_stale' } },
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } },
					)
				}
				if (
					init.method === 'POST' &&
					url.pathname === '/v27.0/act_1/insights'
				) {
					return new Response(JSON.stringify({ report_run_id: 'rr_100' }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				}
				if (init.method === 'GET' && url.pathname === '/v27.0/rr_100') {
					pollAttempts++
					return new Response(
						JSON.stringify({
							id: 'rr_100',
							async_status:
								pollAttempts === 1 ? 'Job Running' : 'Job Completed',
							async_percent_completion: pollAttempts === 1 ? 50 : 100,
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } },
					)
				}
				if (
					init.method === 'GET' &&
					url.pathname === '/v27.0/rr_100/insights'
				) {
					return new Response(
						JSON.stringify({
							data: [{ campaign_id: 'c1', spend: '100.00' }],
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } },
					)
				}
				return new Response(
					JSON.stringify({ error: { message: 'unexpected' } }),
					{
						status: 404,
					},
				)
			},
		})

		const paged = await sdk.$paginate('meta/graph/adAccount/getCampaigns', {
			adAccountId: 'act_1',
			fields: ['id', 'name'],
			limit: 1,
		})
		expect(paged).toEqual({
			items: [
				{ id: 'c1', name: 'Camp 1' },
				{ id: 'c2', name: 'Camp 2' },
			],
			pages: 2,
			truncated: false,
		})

		const asyncRes = await sdk.$asyncTasks.insightsReport({
			adAccountId: '1',
			level: 'campaign',
			fields: ['campaign_id', 'spend'],
			time_range: { since: '2026-11-01', until: '2026-11-30' },
		})
		expect(asyncRes.taskId).toBe('rr_100')
		expect(asyncRes.result).toEqual({
			items: [{ campaign_id: 'c1', spend: '100.00' }],
			pages: 1,
			truncated: false,
		})
	})

	test('maps Graph errors and retries rate-limit codes (4/17/613) with X-Business-Use-Case-Usage warning', async () => {
		const sdk = createSdk({
			fetch: async () =>
				new Response(
					JSON.stringify({
						error: {
							message: 'User request limit reached',
							type: 'OAuthException',
							code: 17,
							error_subcode: 2446079,
							fbtrace_id: 'AbCdEf123',
						},
					}),
					{ status: 400, headers: { 'content-type': 'application/json' } },
				),
		})

		try {
			await sdk.campaign.get({ id: '999', fields: ['id'] })
			expect.unreachable('should have thrown TapUpstreamError')
		} catch (err) {
			expect(err).toBeInstanceOf(TapUpstreamError)
			expect(isTapError(err)).toBe(true)
			if (err instanceof TapUpstreamError) {
				expect(err.retryable).toBe(true)
				expect(err.message).toContain('code=17')
				expect(err.message).toContain('subcode=2446079')
				expect(err.message).toContain('fbtrace_id=AbCdEf123')
				expect((err.body as Record<string, unknown>)['failureKind']).toBe(
					'rate_limited',
				)
			}
		}

		// End-to-end retry through CLI createManagedFetch on HTTP 400 code 17 + BUC header
		const abortController = new AbortController()
		const tracker = createCallBudgetTracker({ maxCalls: 10, abortController })
		const redactor = new Redactor()
		process.env['TEST_META_TOKEN'] = 'tok_retry_test'
		process.env['TEST_META_SECRET'] = 'sec_retry_test'
		let attempts = 0
		try {
			const managedFetch = createManagedFetch({
				manifest,
				auth,
				adapter,
				binding: {
					site: 'meta/graph',
					status: 'ready',
					credentials: {
						accessToken: 'env:TEST_META_TOKEN',
						appSecret: 'env:TEST_META_SECRET',
					},
					options: {},
					pins: {},
				},
				project: { name: 'test' },
				tracker,
				redactor,
				authCache: new Map(),
				underlyingFetch: (async () => {
					attempts++
					if (attempts === 1) {
						return new Response(
							JSON.stringify({
								error: { code: 17, message: 'Rate limited', fbtrace_id: 't1' },
							}),
							{
								status: 400,
								headers: {
									'content-type': 'application/json',
									'x-business-use-case-usage': JSON.stringify({
										'123': [
											{
												call_count: 92,
												total_cputime: 40,
												total_time: 35,
												type: 'ads_insights',
												estimated_time_to_regain_access: 0,
											},
										],
									}),
								},
							},
						)
					}
					return new Response(
						JSON.stringify({ id: '999', name: 'Recovered' }),
						{
							status: 200,
							headers: { 'content-type': 'application/json' },
						},
					)
				}) as unknown as typeof fetch,
			})

			const managedSdk = createSdk({ fetch: managedFetch })
			const res = await managedSdk.campaign.get({
				id: '999',
				fields: ['id', 'name'],
			})
			expect(res).toEqual({ id: '999', name: 'Recovered' })
			expect(attempts).toBe(2)
			expect(
				tracker.warnings.some((w) => w.id.startsWith('meta-buc-usage')),
			).toBe(true)
		} finally {
			delete process.env['TEST_META_TOKEN']
			delete process.env['TEST_META_SECRET']
		}
	})

	test('operation summaries read as prose, never a leading HTTP verb', async () => {
		const discovery = await import('../gen/discovery.ts')
		const ops = [...discovery.views().ops()]
		expect(ops.length).toBeGreaterThan(1000)
		const mechanical = ops
			.filter((op) => /^(GET|POST|PUT|PATCH|DELETE)\b/.test(op.summary))
			.map((op) => `${op.path}: ${op.summary}`)
		expect(mechanical).toEqual([])
		expect(
			ops.find((op) => op.path === 'meta/graph/adAccount/createAccountControls')
				?.summary,
		).toBe(
			'Create in AdAccount account controls (AdAccountBusinessConstraints).',
		)
	})

	test('search and peek resolve field-narrowed operations and their notes', async () => {
		const catalog = linkedCatalog([SITE_DIR])
		try {
			const found = await searchCatalog(catalog.store, {
				q: 'adAccount getCampaigns',
				kind: 'op',
				limit: 5,
			})
			expect(found.text.split('\n')[1]).toStartWith(
				'meta/graph/adAccount/getCampaigns,r,',
			)
			const peeked = await peekCatalog(
				catalog.store,
				{
					targets: [
						'meta/graph/adAccount/getCampaigns',
						'meta/graph/adsPixel/createEvents',
						'meta/graph/adAccount/getInsights',
					],
				},
				catalog.paths.cacheDir,
			)
			expect(peeked.text).toContain(
				'type Params<TFields extends CampaignField = CampaignField> = {',
			)
			expect(peeked.text).toContain('// Response: MetaPage<Campaign>')
			expect(peeked.text).toContain('// meta/graph/adsPixel/createEvents · w')
			expect(peeked.text).toContain("level: 'ad', fields:")
			// Pin reads are synchronous properties of the frozen project.
			expect(peeked.text).not.toMatch(/\$scope\.\w/)
			const insights = await peekCatalog(
				catalog.store,
				{ targets: ['meta/graph/adAccount/getInsights'] },
				catalog.paths.cacheDir,
			)
			expect(insights.text).toContain('usually means no ads delivered')
		} finally {
			catalog.dispose()
		}
	})
})
