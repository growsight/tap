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
		client_email: 'play-test@example.iam.gserviceaccount.com',
		private_key: pem,
		token_uri: 'https://oauth2.googleapis.com/token',
	})
}

describe('sites/google-play', () => {
	test('authenticates with androidpublisher scope and invokes reviews.list, users.list, and edits lifecycle', async () => {
		const saJson = await makeTestServiceAccountJson()
		const seenScopes: string[] = []
		const calls: Array<{ method: string; url: string }> = []

		const sdk = createSdk({
			fetch: createAuthedFetch({
				auth,
				allowedOrigins: manifest.allowedOrigins,
				lib: manifest.lib,
				credentials: { serviceAccount: saJson },
				baseFetch: (async (
					input: string | URL | Request,
					init?: RequestInit,
				) => {
					const url = String(input)
					if (url === 'https://oauth2.googleapis.com/token') {
						const body = new URLSearchParams(String(init?.body ?? ''))
						const payloadPart =
							(body.get('assertion') ?? '').split('.')[1] ?? ''
						const claims = JSON.parse(
							Buffer.from(payloadPart, 'base64url').toString('utf8'),
						) as { scope?: string }
						seenScopes.push(claims.scope ?? '')
						return new Response(
							JSON.stringify({ access_token: 'play_tok_1' }),
							{
								status: 200,
								headers: { 'content-type': 'application/json' },
							},
						)
					}
					calls.push({ method: init?.method ?? 'GET', url })
					if (url.includes('/reviews')) {
						return new Response(
							JSON.stringify({
								reviews: [{ reviewId: 'rev_1', authorName: 'Alice' }],
							}),
							{ status: 200, headers: { 'content-type': 'application/json' } },
						)
					}
					if (url.includes('/users')) {
						return new Response(
							JSON.stringify({
								users: [{ email: 'ops@example.com' }],
							}),
							{ status: 200, headers: { 'content-type': 'application/json' } },
						)
					}
					return new Response(JSON.stringify({ id: 'edit_1' }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				}) as unknown as typeof fetch,
			}),
		})

		const reviews = await sdk.reviews.list({
			packageName: 'com.celados.app',
			maxResults: 10,
		})
		expect(reviews.reviews?.[0]?.reviewId).toBe('rev_1')
		expect(calls[0]).toEqual({
			method: 'GET',
			url: 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.celados.app/reviews?maxResults=10',
		})

		const users = await sdk.users.list({ parent: 'developers/1234567890' })
		expect(users.users?.[0]?.email).toBe('ops@example.com')
		expect(calls[1]?.url).toBe(
			'https://androidpublisher.googleapis.com/androidpublisher/v3/developers/1234567890/users',
		)

		const edit = await sdk.edits.insert({ packageName: 'com.celados.app' })
		expect(edit.id).toBe('edit_1')
		expect(seenScopes).toEqual([
			'https://www.googleapis.com/auth/androidpublisher',
		])
	})

	test('exposes the full 149-op surface, media up/download included, with accurate read/write effects and lib.search/lib.peek', async () => {
		expect(operations.operations.length).toBe(149)
		const byId = new Map(operations.operations.map((o) => [o.id, o]))
		expect(byId.get('google/play/edits/bundlesUpload')?.body).toMatchObject({
			kind: 'media',
			param: 'media',
			simplePath:
				'/upload/androidpublisher/v3/applications/{packageName}/edits/{editId}/bundles',
			resumablePath:
				'/resumable/upload/androidpublisher/v3/applications/{packageName}/edits/{editId}/bundles',
		})
		expect(byId.get('google/play/generatedApks/download')).toMatchObject({
			response: 'binary',
			mediaDownload: 'service',
		})
		expect(byId.get('google/play/reviews/list')?.effect).toBe('read')
		expect(byId.get('google/play/edits/validate')?.effect).toBe('read')
		expect(
			byId.get('google/play/monetization/convertRegionPrices')?.effect,
		).toBe('read')
		expect(byId.get('google/play/edits/commit')?.effect).toBe('write')
		expect(byId.get('google/play/purchases/subscriptionsv2Get')?.effect).toBe(
			'read',
		)

		const catalog = linkedCatalog([SITE_DIR])
		try {
			const found = await searchCatalog(catalog.store, {
				q: 'subscriptionsv2 get',
				limit: 5,
			})
			expect(found.text).toContain('google/play/purchases/subscriptionsv2Get,r')
			const peeked = await peekCatalog(
				catalog.store,
				{ targets: ['google/play/reviews/list', 'google/play/edits/validate'] },
				catalog.paths.cacheDir,
			)
			expect(peeked.text).toContain('// google/play/reviews/list · r')
			expect(peeked.text).toContain('// google/play/edits/validate · r')
			expect(peeked.text).toContain('ReviewsListResponse')
		} finally {
			catalog.dispose()
		}
	})
})

test('edits.insert keeps output-only AppEdit fields on the response', async () => {
	const sdk = createSdk({
		fetch: () =>
			Promise.resolve(
				Response.json({ id: 'edit-1', expiryTimeSeconds: '123' }),
			),
	})
	const params = { packageName: 'com.example.app', id: 'edit-1' }
	await expect(sdk.edits.insert(params)).rejects.toMatchObject({
		kind: 'InvalidParams',
	})
	expect(await sdk.edits.insert({ packageName: params.packageName })).toEqual({
		id: 'edit-1',
		expiryTimeSeconds: '123',
	})
})

test('unifies direct packageName parameter across appSigning, appStoreCatalog, and externalTransactions', async () => {
	const seenUrls: string[] = []
	const sdk = createSdk({
		fetch: (input) => {
			seenUrls.push(String(input))
			return Promise.resolve(Response.json({}))
		},
	})

	await sdk.appSigning.enrollApp({ packageName: 'com.example.app' })
	await sdk.appSigning.rotateAppSigningKey({ packageName: 'com.example.app' })
	await sdk.appStoreCatalog.recentappviewsGet({
		appStorePackageName: 'com.store.app',
		packageName: 'com.example.app',
	})
	await sdk.externalTransactions.createexternaltransaction({
		packageName: 'com.example.app',
	})

	expect(seenUrls).toEqual([
		'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.example.app/appSigning:enrollApp',
		'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.example.app/appSigning:rotateAppSigningKey',
		'https://androidpublisher.googleapis.com/androidpublisher/v3/appstorecatalog/com.store.app/recentAppViews/com.example.app',
		'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/com.example.app/externalTransactions',
	])
})
