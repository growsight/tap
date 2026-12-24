import { describe, expect, test } from 'bun:test'

import { extractPinFromTemplate } from '../src/contract/lens.ts'
import {
	DISCOVERY_ABI_VERSION,
	EXECUTE_ABI_VERSION,
	parseTapManifest,
} from '../src/manifest.ts'

function baseManifest(overrides: Record<string, unknown> = {}) {
	return {
		schemaVersion: 1,
		lib: 'acme/demo',
		provider: 'acme',
		version: '1.0.0',
		description: 'Demo site',
		baseUrl: 'https://api.acme.example',
		authName: 'bearer',
		readme: 'README.md',
		allowedOrigins: ['https://api.acme.example'],
		requiredCredentials: ['apiKey'],
		domains: [],
		discoveryAbiVersion: DISCOVERY_ABI_VERSION,
		executeAbiVersion: EXECUTE_ABI_VERSION,
		...overrides,
	}
}

describe('parseTapManifest strict PinField and OptionField validation', () => {
	test('accepts valid pins and options definitions', () => {
		const res = parseTapManifest(
			baseManifest({
				optionalCredentials: ['extraKey'],
				pins: {
					property: {
						description: 'GA4 property',
						codec: 'gaProperty',
						unpinned: 'require-explicit',
						discover: {
							operationId: 'acme/demo/properties/list',
							itemsPath: 'items',
							idPath: 'id',
							namePath: 'displayName',
							params: { pageSize: 50 },
							pagination: {
								cursorPath: 'nextPageToken',
								cursorParam: 'pageToken',
								hasMorePath: 'hasMore',
							},
						},
					},
					siteUrl: {
						description: 'Site URL',
						unpinned: 'allow',
					},
				},
				options: {
					region: {
						description: 'Cloud region',
						on: 'account',
						values: ['us', 'eu'],
						default: 'us',
					},
					loginCustomerId: {
						description: 'Manager account ID',
						on: 'binding',
						codec: 'adsCustomerId',
					},
				},
			}),
		)
		expect(res.success).toBe(true)
	})

	test('rejects malformed PinField entries', () => {
		const badPins: Array<[string, unknown, string]> = [
			['non-object pin', { property: 'bad' }, 'must be an object'],
			[
				'missing description',
				{ property: { codec: 'x' } },
				'description must be a string',
			],
			[
				'non-string codec',
				{ property: { description: 'p', codec: 123 } },
				'codec must be a string',
			],
			[
				'invalid unpinned mode',
				{ property: { description: 'p', unpinned: 'strict' } },
				'unpinned must be',
			],
			[
				'non-object discover',
				{ property: { description: 'p', discover: true } },
				'discover must be an object',
			],
			[
				'missing discover.operationId',
				{
					property: {
						description: 'p',
						discover: { itemsPath: 'a', idPath: 'b' },
					},
				},
				'discover.operationId must be a string',
			],
			[
				'missing discover.itemsPath',
				{
					property: {
						description: 'p',
						discover: { operationId: 'op', idPath: 'b' },
					},
				},
				'discover.itemsPath must be a string',
			],
			[
				'missing discover.idPath',
				{
					property: {
						description: 'p',
						discover: { operationId: 'op', itemsPath: 'a' },
					},
				},
				'discover.idPath must be a string',
			],
			[
				'non-string discover.namePath',
				{
					property: {
						description: 'p',
						discover: {
							operationId: 'op',
							itemsPath: 'a',
							idPath: 'b',
							namePath: 42,
						},
					},
				},
				'discover.namePath must be a string',
			],
			[
				'non-object discover.params',
				{
					property: {
						description: 'p',
						discover: {
							operationId: 'op',
							itemsPath: 'a',
							idPath: 'b',
							params: 'bad',
						},
					},
				},
				'discover.params must be an object',
			],
			[
				'bad discover.pagination',
				{
					property: {
						description: 'p',
						discover: {
							operationId: 'op',
							itemsPath: 'a',
							idPath: 'b',
							pagination: { cursorPath: 'next' },
						},
					},
				},
				'discover.pagination must be',
			],
			[
				'unknown key on PinField',
				{ property: { description: 'p', bogus: 1 } },
				'has unknown key "bogus"',
			],
			[
				'unknown key on discover',
				{
					property: {
						description: 'p',
						discover: {
							operationId: 'op',
							itemsPath: 'a',
							idPath: 'b',
							extra: true,
						},
					},
				},
				'discover has unknown key "extra"',
			],
			[
				'unknown key on discover.pagination',
				{
					property: {
						description: 'p',
						discover: {
							operationId: 'op',
							itemsPath: 'a',
							idPath: 'b',
							pagination: {
								cursorPath: 'next',
								cursorParam: 'cursor',
								extraPage: 1,
							},
						},
					},
				},
				'discover.pagination has unknown key "extraPage"',
			],
		]
		for (const [label, pins, expected] of badPins) {
			const res = parseTapManifest(baseManifest({ pins }))
			expect(res.success, label).toBe(false)
			if (!res.success) expect(res.message, label).toContain(expected)
		}
	})

	test('rejects malformed OptionField entries', () => {
		const badOptions: Array<[string, unknown, string]> = [
			['non-object option', { region: 'us' }, 'must be an object'],
			[
				'missing description',
				{ region: { on: 'account' } },
				'description must be a string',
			],
			[
				'invalid on target',
				{ region: { description: 'r', on: 'project' } },
				'on must be "account" or "binding"',
			],
			[
				'non-string default',
				{ region: { description: 'r', on: 'account', default: 1 } },
				'default must be a string',
			],
			[
				'non-string codec',
				{ region: { description: 'r', on: 'binding', codec: true } },
				'codec must be a string',
			],
			[
				'empty values array',
				{ region: { description: 'r', on: 'account', values: [] } },
				'values must be a non-empty string array',
			],
			[
				'default not in values',
				{
					region: {
						description: 'r',
						on: 'account',
						values: ['us', 'eu'],
						default: 'ap',
					},
				},
				'default must be one of values',
			],
			[
				'unknown key on OptionField',
				{
					region: {
						description: 'r',
						on: 'account',
						bogus: 1,
					},
				},
				'has unknown key "bogus"',
			],
		]
		for (const [label, options, expected] of badOptions) {
			const res = parseTapManifest(baseManifest({ options }))
			expect(res.success, label).toBe(false)
			if (!res.success) expect(res.message, label).toContain(expected)
		}
	})
})

describe('extractPinFromTemplate traversal rejection', () => {
	test('extracts clean segments and rejects literal and percent-encoded traversal', () => {
		const tpl = 'properties/{pin}/dataStreams/*'
		expect(extractPinFromTemplate(tpl, 'properties/123/dataStreams/456')).toBe(
			'123',
		)
		expect(extractPinFromTemplate('properties/{pin}', 'properties/123')).toBe(
			'123',
		)

		const attacks = [
			'properties/../456',
			'properties/./123',
			'properties/123/dataStreams/..',
			'properties/123%2f..%2f999/dataStreams/456',
			'properties/123%2F..%2F999/dataStreams/456',
			'properties/%2e%2e/dataStreams/456',
			'properties/%2E%2E/dataStreams/456',
			'properties/123%5c..%5c999/dataStreams/456',
			'properties/123%5C999/dataStreams/456',
			'properties/123/dataStreams/456%2f..',
		]
		for (const attack of attacks) {
			expect(extractPinFromTemplate(tpl, attack), attack).toBeUndefined()
			expect(
				extractPinFromTemplate('properties/{pin}', attack),
				attack,
			).toBeUndefined()
		}
	})
})
