// Contract: every Bing answer is a WCF `{ d }` envelope and a list
// endpoint's `d` is a list. A bare `[]` must never read as "no rows".
import { isTapError } from '@celados/tap-core'
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { siteTestKit } from '../../../packages/core/test/support/site-sdk.ts'
import * as execute from '../gen/execute.ts'

const { createSdk } = siteTestKit(execute, join(import.meta.dir, '..'))

const answering = (body: string) =>
	createSdk({
		fetch: async () =>
			new Response(body, {
				status: 200,
				headers: { 'content-type': 'application/json; charset=utf-8' },
			}),
		normalize: false,
	})

const failureOf = async (run: Promise<unknown>) =>
	run.then(
		() => null,
		(error: unknown) => error,
	)

describe('sites/bing envelope', () => {
	test.each([
		['a bare list', '[]'],
		['an object without d', '{"Message":"oops"}'],
		['a d that is not a list', '{"d":{"Url":"x"}}'],
		['a null d', '{"d":null}'],
		['an empty body', ''],
	])('%s from a list endpoint is MalformedResponse', async (_name, body) => {
		const error = await failureOf(
			answering(body).getQueryStats({ siteUrl: 'https://a.example/' }),
		)
		expect(isTapError(error) && error.kind).toBe('MalformedResponse')
	})

	test('{ d: [] } is an empty list and rows come back as sent', async () => {
		expect(
			await answering('{"d":[]}').getQueryStats({
				siteUrl: 'https://a.example/',
			}),
		).toEqual([])
		const row = {
			__type: 'QueryStats',
			AvgClickPosition: 4,
			AvgImpressionPosition: 6.5,
			Clicks: 2,
			Date: '/Date(1733011200000)/',
			Impressions: 40,
			Query: 'q',
		}
		expect(
			await answering(JSON.stringify({ d: [row] })).getQueryStats({
				siteUrl: 'https://a.example/',
			}),
		).toEqual([row])
	})

	test('a void method answers { d: null } or nothing', async () => {
		expect(
			await answering('{"d":null}').submitUrl({
				siteUrl: 'https://a.example/',
				url: 'https://a.example/x',
			}),
		).toBeNull()
		expect(
			await answering('').submitUrl({
				siteUrl: 'https://a.example/',
				url: 'https://a.example/x',
			}),
		).toBeNull()
	})
})
