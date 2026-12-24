// Contracts from the plumb #302 review: a malformed success is an error, not
// data; secrets never follow a redirect, token exchanges included.
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'

import {
	createAuthedFetch,
	createOperationExecutor,
	googleOauth,
	isTapError,
	type OperationsRegistry,
	type TapFetch,
} from '../src/index.ts'
import { siteTestKit } from './support/site-sdk.ts'

const registry: OperationsRegistry = {
	lib: 'example',
	version: '0.1.0',
	baseUrl: 'https://api.example.com',
	operations: [
		{
			id: 'rows.query',
			domain: 'rows',
			fn: 'query',
			method: 'POST',
			path: '/rows',
			effect: 'read',
			billable: false,
			params: [],
		},
	],
}
const op = registry.operations[0]!

const answering =
	(body: string, contentType: string, status = 200): TapFetch =>
	async () =>
		new Response(body, {
			status,
			headers: contentType ? { 'content-type': contentType } : {},
		})

const failureOf = async (run: Promise<unknown>) =>
	run.then(
		() => null,
		(error: unknown) => error,
	)

describe('malformed successes', () => {
	test.each([
		[
			'an HTML page',
			'<html><body>Service unavailable</body></html>',
			'text/html; charset=utf-8',
		],
		['truncated JSON', '{"rows": [{"keys": ["2026-12-01"]', 'application/json'],
		['corrupt JSON without a content-type', '{rows:', ''],
	])(
		'%s on a 200 is MalformedResponse, never an empty result',
		async (_name, body, contentType) => {
			const execute = createOperationExecutor(registry, {
				fetch: answering(body, contentType),
			})
			const error = await failureOf(execute(op))
			expect(isTapError(error) && error.kind).toBe('MalformedResponse')
			expect(isTapError(error) && error.retryable).toBe(true)
		},
	)

	test('an empty 200 is null and a requested text body passes through', async () => {
		expect(
			await createOperationExecutor(registry, { fetch: answering('', '') })(op),
		).toBeNull()
		expect(
			await createOperationExecutor(registry, {
				fetch: answering('url,traffic\nhttps://a/,1\n', 'text/csv'),
			})(op),
		).toBe('url,traffic\nhttps://a/,1\n')
	})

	test('a declared CSV body passes through even when it starts with [', async () => {
		const csv = '[bracketed header],count\nrow,1\n'
		expect(
			await createOperationExecutor(registry, {
				fetch: answering(csv, 'text/csv; charset=utf-8'),
			})(op),
		).toBe(csv)
	})

	test('a non-JSON error body stays the upstream error', async () => {
		const error = await failureOf(
			createOperationExecutor(registry, {
				fetch: answering('<html>502</html>', 'text/html', 502),
			})(op),
		)
		expect(isTapError(error) && error.kind).toBe('UpstreamApiError')
	})
})

async function serviceAccountJson(): Promise<string> {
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
	const b64 = btoa(String.fromCharCode(...new Uint8Array(pkcs8)))
	return JSON.stringify({
		type: 'service_account',
		client_email: 'sa@example.iam.gserviceaccount.com',
		private_key: `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----`,
	})
}

describe('Google token exchanges refuse redirects', () => {
	test.each([
		['service_account (JWT assertion)', serviceAccountJson],
		[
			'authorized_user (refresh token)',
			async () =>
				JSON.stringify({
					type: 'authorized_user',
					client_id: 'client-id-1',
					client_secret: 'client-secret-1',
					refresh_token: 'refresh-token-secret-1',
				}),
		],
	])(
		'%s: a 307 from the token endpoint is refused, the secret goes nowhere else',
		async (_name, credential) => {
			const seen: { url: string; redirect: RequestInit['redirect'] }[] = []
			const authedFetch = createAuthedFetch({
				auth: googleOauth({
					scopes: ['https://www.googleapis.com/auth/webmasters'],
				}),
				allowedOrigins: ['https://searchconsole.googleapis.com'],
				lib: 'google/searchconsole',
				credentials: { serviceAccount: await credential() },
				baseFetch: (async (
					input: string | URL | Request,
					init?: RequestInit,
				) => {
					seen.push({ url: String(input), redirect: init?.redirect })
					return new Response(null, {
						status: 307,
						headers: { location: 'https://evil.example.net/collect' },
					})
				}) as unknown as typeof fetch,
			})
			const error = await failureOf(
				authedFetch(
					'https://searchconsole.googleapis.com/webmasters/v3/sites',
					{
						method: 'GET',
					},
				),
			)
			expect(isTapError(error) && error.kind).toBe('OriginDenied')
			// One request, to the token endpoint, asked not to follow redirects.
			expect(seen).toEqual([
				{ url: 'https://oauth2.googleapis.com/token', redirect: 'manual' },
			])
		},
	)
})

async function searchConsoleKit() {
	const execute =
		await import('../../../sites/google-searchconsole/gen/execute.ts')
	return siteTestKit(
		execute,
		resolve(import.meta.dir, '../../../sites/google-searchconsole'),
	)
}

describe('Google list answers', () => {
	test.each([
		['a JSON list', '[]'],
		['rows that are not a list', '{"rows": {}}'],
		['null', 'null'],
	])(
		'%s from Search Analytics is MalformedResponse, not an empty day',
		async (_name, body) => {
			const { createSdk } = await searchConsoleKit()
			const sdk = createSdk({ fetch: answering(body, 'application/json') })
			const error = await failureOf(
				sdk.searchAnalytics.query({ siteUrl: 'sc-domain:example.com' }),
			)
			expect(isTapError(error) && error.kind).toBe('MalformedResponse')
		},
	)

	test('an object without rows is an empty day', async () => {
		const { createSdk } = await searchConsoleKit()
		const sdk = createSdk({
			fetch: answering(
				'{"responseAggregationType":"byProperty"}',
				'application/json',
			),
		})
		expect(
			await sdk.searchAnalytics.query({ siteUrl: 'sc-domain:example.com' }),
		).toEqual({
			responseAggregationType: 'byProperty',
			rows: [],
		})
	})
})
