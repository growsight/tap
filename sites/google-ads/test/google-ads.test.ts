import { isTapError, TapUpstreamError } from '@celados/tap-core'
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { siteTestKit } from '../../../packages/core/test/support/site-sdk.ts'
import * as execute from '../gen/execute.ts'

const { createSdk } = siteTestKit(execute, join(import.meta.dir, '..'))

describe('sites/google-ads', () => {
	test('rejects removed SearchGoogleAdsRequest.pageSize locally before calling upstream', async () => {
		let fetched = 0
		const sdk = createSdk({
			fetch: () => {
				fetched++
				return Promise.resolve(Response.json({ results: [] }))
			},
		})

		let caught: unknown
		try {
			await sdk.customers.googleAdsSearch({
				customerId: '123-456-7890',
				query: 'SELECT customer.id FROM customer',
				pageSize: 100,
			} as never)
		} catch (err) {
			caught = err
		}

		expect(fetched).toBe(0)
		expect(isTapError(caught) && caught.kind === 'InvalidParams').toBe(true)
	})

	test('types searchStream as an array of batches and extracts array error envelopes', async () => {
		const sdk = createSdk({
			fetch: (input) => {
				const url = String(input)
				if (url.includes('/customers/1111111111/')) {
					return Promise.resolve(
						Response.json([
							{
								results: [{ customer: { id: '1111111111' } }],
								fieldMask: 'customer.id',
							},
						]),
					)
				}
				return Promise.resolve(
					new Response(
						JSON.stringify([
							{
								error: {
									code: 400,
									message: 'Request contains an invalid argument.',
									status: 'INVALID_ARGUMENT',
								},
							},
						]),
						{ status: 400, headers: { 'content-type': 'application/json' } },
					),
				)
			},
		})

		const batches = await sdk.customers.googleAdsSearchStream({
			customerId: '111-111-1111',
			query: 'SELECT customer.id FROM customer',
		})
		expect(Array.isArray(batches)).toBe(true)
		expect(batches[0]?.results?.[0]?.customer?.id).toBe('1111111111')

		let caught: unknown
		try {
			await sdk.customers.googleAdsSearchStream({
				customerId: '222-222-2222',
				query: 'SELECT bad FROM customer',
			})
		} catch (err) {
			caught = err
		}

		expect(caught).toBeInstanceOf(TapUpstreamError)
		expect((caught as TapUpstreamError).status).toBe(400)
		expect((caught as TapUpstreamError).message).toContain(
			'Request contains an invalid argument.',
		)
	})
})

test('campaign mutate rejects output-only campaign IDs before fetch', async () => {
	let fetched = 0
	const sdk = createSdk({
		fetch: () => {
			fetched++
			return Promise.resolve(Response.json({}))
		},
	})
	const create = { resourceName: 'customers/123/campaigns/-1', id: '42' }
	await expect(
		sdk.customers.campaignsMutate({
			customerId: '123',
			operations: [{ create }],
		}),
	).rejects.toMatchObject({ kind: 'InvalidParams' })
	expect(fetched).toBe(0)

	await sdk.customers.campaignsMutate({
		customerId: '123',
		operations: [{ create: { resourceName: create.resourceName } }],
	})
	expect(fetched).toBe(1)
})
