import { createAuthedFetch, isTapError } from '@celados/tap-core'
import { describe, expect, test } from 'bun:test'
import { join, resolve } from 'node:path'

import { peekCatalog } from '../../../packages/cli/src/discovery/peek.ts'
import { searchCatalog } from '../../../packages/cli/src/discovery/search.ts'
import { linkedCatalog } from '../../../packages/cli/test/support/catalog.ts'
import { siteTestKit } from '../../../packages/core/test/support/site-sdk.ts'
import * as execute from '../gen/execute.ts'
import specIndex from '../spec/index.json'

const { auth, manifest } = execute
const { createSdk, operations } = siteTestKit(
	execute,
	join(import.meta.dir, '..'),
)

const SITE_DIR = resolve(import.meta.dir, '..')

describe('sites/hubspot', () => {
	test('authenticates with Private App Bearer accessToken and supports CRM objects, search, and v4 associations', async () => {
		const token = 'pat-na1-test-secret-token-123'
		const calls: Array<{
			method: string
			url: string
			auth: string
			body?: string
		}> = []

		const sdk = createSdk({
			fetch: createAuthedFetch({
				auth,
				allowedOrigins: manifest.allowedOrigins,
				lib: manifest.lib,
				credentials: { accessToken: token },
				baseFetch: (async (
					input: string | URL | Request,
					init?: RequestInit,
				) => {
					const url = String(input)
					const authHeader =
						new Headers(init?.headers).get('authorization') ?? ''
					calls.push({
						method: init?.method ?? 'GET',
						url,
						auth: authHeader,
						body: typeof init?.body === 'string' ? init.body : undefined,
					})
					if (url.endsWith('/account-info/v3/details')) {
						return new Response(
							JSON.stringify({ portalId: 12345678, timeZone: 'US/Eastern' }),
							{ status: 200, headers: { 'content-type': 'application/json' } },
						)
					}
					if (url.includes('/crm/v3/objects/contacts/search')) {
						return new Response(
							JSON.stringify({
								total: 1,
								results: [
									{ id: '101', properties: { email: 'a@example.com' } },
								],
							}),
							{ status: 200, headers: { 'content-type': 'application/json' } },
						)
					}
					if (
						url.includes('/crm/v4/associations/contacts/companies/batch/read')
					) {
						return new Response(
							JSON.stringify({
								status: 'COMPLETE',
								results: [{ from: { id: '101' }, to: [{ toObjectId: 201 }] }],
							}),
							{ status: 200, headers: { 'content-type': 'application/json' } },
						)
					}
					return new Response(JSON.stringify({ results: [] }), {
						status: 200,
						headers: { 'content-type': 'application/json' },
					})
				}) as unknown as typeof fetch,
			}),
		})

		const details = await sdk.accountInfo.getDetails()
		expect(details.portalId).toBe(12345678)
		expect(calls[0]?.auth).toBe(`Bearer ${token}`)

		const searchRes = await sdk.contacts.search({
			after: '0',
			filterGroups: [],
			limit: 50,
			properties: ['email'],
			sorts: [],
		})
		expect(searchRes.total).toBe(1)
		expect(calls[1]?.method).toBe('POST')
		expect(calls[1]?.url).toBe(
			'https://api.hubapi.com/crm/v3/objects/contacts/search',
		)

		const assoc = await sdk.associations.batchReadGetPage({
			fromObjectType: 'contacts',
			toObjectType: 'companies',
			inputs: [{ id: '101' }],
		})
		expect(assoc.status).toBe('COMPLETE')
		expect(calls[2]?.url).toBe(
			'https://api.hubapi.com/crm/v4/associations/contacts/companies/batch/read',
		)
	})

	test('$paginate reuses sdk-core cursor pagination over paging.next.after', async () => {
		const seenAfters: Array<string | null> = []
		const sdk = createSdk({
			fetch: async (input) => {
				const url = new URL(input)
				const after = url.searchParams.get('after')
				seenAfters.push(after)
				if (!after) {
					return new Response(
						JSON.stringify({
							results: [{ id: '1' }, { id: '2' }],
							paging: { next: { after: 'cur_2' } },
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } },
					)
				}
				return new Response(
					JSON.stringify({
						results: [{ id: '3' }],
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } },
				)
			},
		})

		const res = await sdk.$paginate('hubspot/contacts/getPage', { limit: 2 })
		expect(seenAfters).toEqual([null, 'cur_2'])
		expect(res).toEqual({
			items: [{ id: '1' }, { id: '2' }, { id: '3' }],
			pages: 2,
			truncated: false,
		})
	})

	test('merges every catalog contract into one domain each, with accurate read/write effects and lib.search/lib.peek', async () => {
		expect(manifest.domains.length).toBe(specIndex.length)
		expect(manifest.domains).toContain('files')
		expect(manifest.domains).toContain('sequences')
		expect(manifest.hasPagination).toBe(true)
		const byId = new Map(operations.operations.map((o) => [o.id, o]))
		expect(byId.get('hubspot/accountInfo/getDetails')?.effect).toBe('read')
		expect(byId.get('hubspot/contacts/search')?.effect).toBe('read')
		expect(byId.get('hubspot/contacts/batchRead')?.effect).toBe('read')
		expect(byId.get('hubspot/contacts/create')?.effect).toBe('write')
		expect(byId.get('hubspot/deals/getPage')?.effect).toBe('read')
		expect(byId.get('hubspot/associations/batchReadGetPage')?.effect).toBe(
			'read',
		)
		expect(byId.get('hubspot/properties/getAll')?.effect).toBe('read')
		expect(byId.get('hubspot/owners/list')?.effect).toBe('read')
		expect(byId.get('hubspot/pipelines/getAll')?.effect).toBe('read')

		const catalog = linkedCatalog([SITE_DIR])
		try {
			const found = await searchCatalog(catalog.store, {
				q: 'deals search',
				limit: 5,
			})
			expect(found.text).toContain('hubspot/deals/search,r')
			const peeked = await peekCatalog(
				catalog.store,
				{
					targets: [
						'hubspot/contacts/getPage',
						'hubspot/accountInfo/getDetails',
					],
				},
				catalog.paths.cacheDir,
			)
			expect(peeked.text).toContain('// hubspot/contacts/getPage · r')
			expect(peeked.text).toContain('// hubspot/accountInfo/getDetails · r')
		} finally {
			catalog.dispose()
		}
	})

	test('validates deep recursive list filter trees in milliseconds without union backtracking', async () => {
		const sdk = createSdk({
			fetch: () => Promise.resolve(Response.json({})),
		})

		type Branch = {
			filterBranchType: 'OR' | 'AND'
			filterBranchOperator: string
			filterBranches: Branch[]
			filters: never[]
		}
		let tree: Branch = {
			filterBranchType: 'AND',
			filterBranchOperator: 'AND',
			filterBranches: [],
			filters: [],
		}
		for (let i = 0; i < 12; i++) {
			tree = {
				filterBranchType: i % 2 === 0 ? 'OR' : 'AND',
				filterBranchOperator: i % 2 === 0 ? 'OR' : 'AND',
				filterBranches: [tree],
				filters: [],
			}
		}

		const started = performance.now()
		const res = await sdk.lists.putUpdateListFilters({
			listId: '1',
			filterBranch: tree,
		})
		const elapsedMs = performance.now() - started
		expect(res).toEqual({})
		expect(elapsedMs).toBeLessThan(200)

		let caught: unknown
		try {
			await sdk.lists.putUpdateListFilters({
				listId: '1',
				filterBranch: {
					...tree,
					filterBranchType: 'BOGUS' as never,
				},
			})
		} catch (err) {
			caught = err
		}
		expect(isTapError(caught) && caught.kind === 'InvalidParams').toBe(true)
	})
})
