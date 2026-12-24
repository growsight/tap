import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { siteTestKit } from '../../../packages/core/test/support/site-sdk.ts'
import * as execute from '../gen/execute.ts'

const { createSdk } = siteTestKit(execute, join(import.meta.dir, '..'))

describe('sites/google-searchconsole', () => {
	test('accepts generativeAi scope, brandedClassification, webMultimodal, and filterLists', async () => {
		const bodies: unknown[] = []
		const sdk = createSdk({
			fetch: (_input, init) => {
				if (typeof init.body === 'string') bodies.push(JSON.parse(init.body))
				return Promise.resolve(
					Response.json({
						rows: [{ keys: ['2026-12-20'], clicks: 42, impressions: 1000 }],
						responseAggregationType: 'byProperty',
					}),
				)
			},
		})

		const ai = await sdk.searchAnalytics.query({
			siteUrl: 'sc-domain:example.com',
			startDate: '2026-12-01',
			endDate: '2026-12-20',
			type: 'webMultimodal',
			scope: 'generativeAi',
			dimensions: ['date', 'brandedClassification'],
			dimensionFilterGroups: [
				{
					groupType: 'and',
					filters: [
						{
							dimension: 'brandedClassification',
							operator: 'equals',
							expression: 'NON_BRANDED',
						},
					],
					filterLists: [
						{
							dimension: 'country',
							expressions: ['usa', 'can'],
						},
					],
				},
			],
		})
		expect(ai.rows).toHaveLength(1)
		expect(ai.rows[0]?.clicks).toBe(42)
		expect(bodies[0]).toMatchObject({
			type: 'webMultimodal',
			scope: 'generativeAi',
			dimensions: ['date', 'brandedClassification'],
		})
	})

	test('accepts lowercase platformProperty.platform in sites.list responses', async () => {
		const sdk = createSdk({
			fetch: () =>
				Promise.resolve(
					Response.json({
						siteEntry: [
							{
								siteUrl: 'sc-creator-profile:youtube.com/@example',
								permissionLevel: 'siteOwner',
								platformProperty: {
									platform: 'youtube',
									handle: '@example',
								},
							},
						],
					}),
				),
		})

		const res = await sdk.sites.list()
		expect(res.siteEntry?.[0]?.platformProperty).toEqual({
			platform: 'youtube',
			handle: '@example',
		})
	})
})
