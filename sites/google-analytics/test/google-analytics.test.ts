import { createAuthedFetch } from '@celados/tap-core'
import { describe, expect, test } from 'bun:test'
import { join, resolve } from 'node:path'

import { peekCatalog } from '../../../packages/cli/src/discovery/peek.ts'
import { searchCatalog } from '../../../packages/cli/src/discovery/search.ts'
import { linkedCatalog } from '../../../packages/cli/test/support/catalog.ts'
import { siteTestKit } from '../../../packages/core/test/support/site-sdk.ts'
import * as execute from '../gen/execute.ts'

const { auth, manifest } = execute
const { createSdk, operations } = siteTestKit(
	execute,
	join(import.meta.dir, '..'),
)

const SITE_DIR = resolve(import.meta.dir, '..')

async function makeTestServiceAccountJson(): Promise<string> {
	const pair = await crypto.subtle.generateKey(
		{
			name: 'RSASSA-PKCS1-v1_5',
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: 'SHA-256',
		},
		true,
		['sign', 'verify'],
	)
	const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey)
	const b64 = Buffer.from(pkcs8).toString('base64')
	const lines = b64.match(/.{1,64}/g)?.join('\n') ?? b64
	const pem = `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`
	return JSON.stringify({
		type: 'service_account',
		client_email: 'ga4-test@example.iam.gserviceaccount.com',
		private_key: pem,
		token_uri: 'https://oauth2.googleapis.com/token',
	})
}

describe('sites/google-analytics', () => {
	test('routes data and admin to separate Google origins, normalizes property & rows, and scopes OAuth by API', async () => {
		const saJson = await makeTestServiceAccountJson()
		const seenScopes: string[] = []
		const seenUrls: string[] = []

		const makeBaseFetch = () =>
			(async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input)
				if (url === 'https://oauth2.googleapis.com/token') {
					const body = new URLSearchParams(String(init?.body ?? ''))
					const assertion = body.get('assertion') ?? ''
					const payloadPart = assertion.split('.')[1] ?? ''
					const claims = JSON.parse(
						Buffer.from(payloadPart, 'base64url').toString('utf8'),
					) as { scope?: string }
					seenScopes.push(claims.scope ?? '')
					return new Response(
						JSON.stringify({ access_token: `tok_${seenScopes.length}` }),
						{ status: 200, headers: { 'content-type': 'application/json' } },
					)
				}
				seenUrls.push(url)
				if (url.includes(':runReport')) {
					return new Response(JSON.stringify({ rowCount: 0 }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				}
				return new Response(
					JSON.stringify({
						accountSummaries: [
							{ name: 'accountSummaries/1', displayName: 'Celados' },
						],
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } },
				)
			}) as unknown as typeof fetch

		// Default mode: Data API uses analytics.readonly, Admin API uses readonly + edit
		const sdk = createSdk({
			fetch: createAuthedFetch({
				auth,
				allowedOrigins: manifest.allowedOrigins,
				lib: manifest.lib,
				credentials: { serviceAccount: saJson },
				baseFetch: makeBaseFetch(),
			}),
		})

		const report = await sdk.data.runReport({
			property: '123456789',
			dateRanges: [{ startDate: '7daysAgo', endDate: 'yesterday' }],
			metrics: [{ name: 'activeUsers' }],
		})
		expect(report.rows).toEqual([])
		expect(seenUrls[0]).toBe(
			'https://analyticsdata.googleapis.com/v1beta/properties/123456789:runReport',
		)
		expect(seenScopes[0]).toBe(
			'https://www.googleapis.com/auth/analytics.readonly',
		)

		const summaries = await sdk.admin.accountSummariesList()
		expect(summaries.accountSummaries?.[0]?.displayName).toBe('Celados')
		expect(seenUrls[1]).toBe(
			'https://analyticsadmin.googleapis.com/v1beta/accountSummaries',
		)
		expect(seenScopes[1]).toBe(
			'https://www.googleapis.com/auth/analytics.readonly https://www.googleapis.com/auth/analytics.edit',
		)
	})

	test('classifies read vs write operations and supports lib.search & lib.peek', async () => {
		const byId = new Map(operations.operations.map((o) => [o.id, o]))
		expect(byId.get('google/analytics/data/runReport')?.effect).toBe('read')
		expect(byId.get('google/analytics/data/checkCompatibility')?.effect).toBe(
			'read',
		)
		expect(
			byId.get('google/analytics/data/audienceExportsCreate')?.effect,
		).toBe('write')
		expect(
			byId.get('google/analytics/admin/accountSummariesList')?.effect,
		).toBe('read')
		expect(
			byId.get('google/analytics/admin/accountsRunAccessReport')?.effect,
		).toBe('read')
		expect(byId.get('google/analytics/admin/propertiesCreate')?.effect).toBe(
			'write',
		)

		const catalog = linkedCatalog([SITE_DIR])
		try {
			const found = await searchCatalog(catalog.store, {
				q: 'run report',
				limit: 5,
			})
			expect(found.text).toContain('google/analytics/data/runReport,r')
			const peeked = await peekCatalog(
				catalog.store,
				{
					targets: [
						'google/analytics/data/runReport',
						'google/analytics/admin/accountSummariesList',
					],
				},
				catalog.paths.cacheDir,
			)
			expect(peeked.text).toContain(
				"call('google/analytics/data/runReport', { property",
			)
			expect(peeked.text).toContain('RunReportResponse')
			// runReport spends the budget: the second target is named, not cut.
			expect(peeked.notices[0]).toContain(
				'Budget spent before google/analytics/admin/accountSummariesList',
			)
			expect(peeked.text).toContain(
				"startDate: '7daysAgo', endDate: 'yesterday'",
			)
		} finally {
			catalog.dispose()
		}
	})
})

test('subproperty sync PATCH sends the readOnly name in the path and the update mask in the query', async () => {
	const name = 'properties/1/subpropertySyncConfigs/2'
	const requests: Request[] = []
	const sdk = createSdk({
		fetch: (input, init) => {
			requests.push(new Request(input, init))
			return Promise.resolve(Response.json({ name }))
		},
	})
	const response = await sdk.adminAlpha.propertiesSubpropertySyncConfigsPatch({
		name,
		updateMask: 'customDimensionAndMetricSyncMode',
		customDimensionAndMetricSyncMode: 'ALL',
	})

	expect(response.name).toBe(name)
	expect(requests).toHaveLength(1)
	const request = requests[0]!
	expect(request.method).toBe('PATCH')
	expect(request.url).toBe(
		`https://analyticsadmin.googleapis.com/v1alpha/${name}?updateMask=customDimensionAndMetricSyncMode`,
	)
	expect(await request.json()).toEqual({
		customDimensionAndMetricSyncMode: 'ALL',
	})
})

test('unifies direct property parameter as `property` across name, parent, entity, and fixed-suffix ops', async () => {
	const seenUrls: string[] = []
	const sdk = createSdk({
		fetch: (input) => {
			seenUrls.push(String(input))
			return Promise.resolve(Response.json({}))
		},
	})

	await sdk.admin.propertiesGet({ property: '123456' })
	await sdk.admin.propertiesDataStreamsList({ property: 'properties/123456' })
	await sdk.admin.propertiesRunAccessReport({ property: '123456' })
	await sdk.data.getMetadata({ property: '123456' })

	expect(seenUrls).toEqual([
		'https://analyticsadmin.googleapis.com/v1beta/properties/123456',
		'https://analyticsadmin.googleapis.com/v1beta/properties/123456/dataStreams',
		'https://analyticsadmin.googleapis.com/v1beta/properties/123456:runAccessReport',
		'https://analyticsdata.googleapis.com/v1beta/properties/123456/metadata',
	])
})
