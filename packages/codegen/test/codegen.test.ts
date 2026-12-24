import {
	type CompactDiscoveryCatalog,
	type CompactExecuteCatalog,
	createSiteDiscovery,
	decodeExecuteCatalog,
	type OperationDef,
	type SiteDiscoveryModule,
	type TapManifest,
} from '@celados/tap-core'
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { emitSite } from '../../tap/src/codegen/emit.ts'
import {
	compileWireWithTransform,
	emitSitePackage,
	mergeParsedSpecs,
	parseDiscoverySpec,
	parseDiscoverySpecToWire,
	parseMetaSpec,
	parseOpenApiSpec,
	parseOpenApiSpecToWire,
} from '../src/index.ts'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

/** A generated site's runtime operation definitions (its execute catalog). */
function siteOperations(site: string): OperationDef[] {
	return decodeExecuteCatalog(
		JSON.parse(
			readFileSync(
				join(REPO_ROOT, 'sites', site, 'gen/exec-catalog.json'),
				'utf8',
			),
		) as CompactExecuteCatalog,
	).operations.map((o) => o.def)
}

async function siteDiscovery(site: string): Promise<SiteDiscoveryModule> {
	return (await import(
		join(REPO_ROOT, 'sites', site, 'gen/discovery.ts')
	)) as SiteDiscoveryModule
}

/** One named type's TypeScript; `depth` 0 leaves its references unexpanded. */
function typeText(
	discovery: SiteDiscoveryModule,
	ref: string,
	depth: 0 | 4 = 0,
): string {
	return discovery.renderTs(ref, { depth }).text
}

/** What a package emitted: its discovery entry and the downstream SDK source. */
function emitted(outDir: string, manifest: TapManifest) {
	const discovery = createSiteDiscovery(
		JSON.parse(
			readFileSync(join(outDir, 'gen/discovery-catalog.json'), 'utf8'),
		) as CompactDiscoveryCatalog,
		manifest,
	)
	const sdk = emitSite({
		packageName: `@celados/tap-site-${manifest.lib}`,
		manifest,
		contract: discovery.resolveContract(
			[...discovery.views().ops()].map((op) => op.path),
		),
		responseSchemas: new Set(),
	}).source
	return { discovery, sdk }
}

describe('codegen', () => {
	test('parseDiscoverySpec prefers path with {+name} reserved templates and extracts response schemas', () => {
		const spec = {
			rootUrl: 'https://analyticsdata.googleapis.com/',
			servicePath: '',
			schemas: {
				RunReportRequest: {
					type: 'object',
					properties: {
						dateRanges: {
							type: 'array',
							items: {
								type: 'object',
								properties: {
									startDate: { type: 'string' },
									endDate: { type: 'string' },
								},
							},
						},
					},
				},
				RunReportResponse: {
					type: 'object',
					properties: {
						rowCount: { type: 'integer' },
					},
				},
			},
			resources: {
				properties: {
					methods: {
						runReport: {
							httpMethod: 'POST',
							path: 'v1beta/{+property}:runReport',
							flatPath: 'v1beta/properties/{propertiesId}:runReport',
							parameters: {
								property: { type: 'string', location: 'path', required: true },
							},
							request: { $ref: 'RunReportRequest' },
							response: { $ref: 'RunReportResponse' },
						},
					},
				},
			},
		}

		const parsed = parseDiscoverySpec(spec, { lib: 'test' })
		expect(parsed.operations.length).toBe(1)
		const op = parsed.operations[0]!
		expect(op.path).toBe('/v1beta/{+property}:runReport')
		expect(op.response).toEqual({ kind: 'ref', name: 'RunReportResponse' })
		expect(parsed.namedSchemas['RunReportResponse']).toBeDefined()
	})

	test('parseOpenApiSpec applies effect glob rules and extracts 200 response schema', () => {
		const spec = {
			servers: [{ url: 'https://api.example.com/v1' }],
			components: {
				schemas: {
					ReportResp: {
						type: 'object',
						properties: { total: { type: 'integer' } },
					},
				},
			},
			paths: {
				'/analytics/query': {
					post: {
						tags: ['Analytics'],
						operationId: 'analytics.query',
						responses: {
							'200': {
								content: {
									'application/json': {
										schema: { $ref: '#/components/schemas/ReportResp' },
									},
								},
							},
						},
					},
				},
				'/management/delete-project': {
					delete: {
						tags: ['Management'],
						operationId: 'management.delete-project',
					},
				},
			},
		}

		const { parsed } = compileWireWithTransform({
			lib: 'test',
			wire: parseOpenApiSpecToWire(spec, { lib: 'test' }),
			transform(t) {
				t.effect('analytics/*', 'read')
			},
		})
		const queryOp = parsed.operations.find(
			(o) => o.id === 'test/analytics/query',
		)
		const delOp = parsed.operations.find(
			(o) => o.id === 'test/management/deleteProject',
		)
		expect(queryOp?.effect).toBe('read')
		expect(queryOp?.response).toEqual({
			kind: 'ref',
			name: 'AnalyticsQueryResponse',
		})
		expect(delOp?.effect).toBe('write')
	})

	test('generated job submissions are writes and the Search Console mobile-friendly test is a read', () => {
		for (const [site, id, effect] of [
			['google-ads', 'google/ads/customers/batchJobsRun', 'write'],
			['google-ads', 'google/ads/customers/offlineUserDataJobsRun', 'write'],
			[
				'google-searchconsole',
				'google/searchconsole/urlTestingTools/mobileFriendlyTestRun',
				'read',
			],
		] as const) {
			expect(siteOperations(site).find((op) => op.id === id)).toMatchObject({
				method: 'POST',
				effect,
			})
		}
	})

	test('golden invariant: ahrefs write operations only contain real mutations (management/* & socialMedia/*)', () => {
		const operations = siteOperations('ahrefs')
		const writes = operations.filter((o) => o.effect === 'write')
		expect(writes.length).toBe(23)
		for (const op of writes) {
			expect(['management', 'socialMedia']).toContain(op.domain)
		}
		// Ensure analytics POSTs are classified as read
		const batch = operations.find(
			(o) => o.id === 'ahrefs/batchAnalysis/batchAnalysis',
		)
		const contentGap = operations.find(
			(o) => o.id === 'ahrefs/competitiveAnalysis/contentGap',
		)
		expect(batch?.effect).toBe('read')
		expect(contentGap?.effect).toBe('read')
	})

	test('transform response unwrap unwraps WCF envelope types and Bing types reflect unwrapped return values', async () => {
		const { parsed } = compileWireWithTransform({
			lib: 'test',
			wire: parseOpenApiSpecToWire(
				{
					servers: [{ url: 'https://ssl.bing.com/webmaster/api.svc' }],
					paths: {
						'/json/GetSites': {
							get: {
								operationId: 'GetSites',
								responses: {
									'200': {
										content: {
											'application/json': {
												schema: {
													type: 'object',
													properties: {
														d: {
															type: 'array',
															items: {
																type: 'object',
																properties: { Url: { type: 'string' } },
																required: ['Url'],
															},
														},
													},
												},
											},
										},
									},
								},
							},
						},
						'/json/Verify': {
							post: {
								operationId: 'Verify',
								responses: {
									'200': {
										content: {
											'application/json': {
												schema: {
													type: 'object',
													properties: { d: { type: 'boolean' } },
												},
											},
										},
									},
								},
							},
						},
					},
				},
				{ lib: 'test', flatDomain: 'bing' },
			),
			transform(t) {
				t.response('**', { unwrap: 'd' })
			},
		})

		const getSites = parsed.operations.find((o) => o.fn === 'getSites')
		expect(getSites?.response).toEqual({
			kind: 'ref',
			name: 'BingGetSitesResponse',
		})
		expect(parsed.namedSchemas['BingGetSitesResponse']?.kind).toBe('array')

		const verify = parsed.operations.find((o) => o.fn === 'verify')
		expect(verify?.response).toEqual({ kind: 'boolean' })

		// Golden check on the generated bing catalog.
		const bing = await siteDiscovery('bing')
		expect(typeText(bing, 'bing#BingGetUserSitesResponse')).toContain(
			'type BingGetUserSitesResponse = ReadonlyArray<Site>',
		)
		expect(typeText(bing, 'bing#Site')).toContain('type Site = {')
		expect(typeText(bing, 'bing/verifySite#response')).toContain(
			'type Response = boolean',
		)
	})

	test('parseMetaSpec builds node-centric operations, fieldNarrowing, enums, file uploads and {Dynamic} paths', () => {
		const parsed = parseMetaSpec(
			{
				version: 'v26.0',
				enums: [{ name: 'status_enum', values: ['ACTIVE', 'PAUSED'] }],
				nodes: {
					AdAccount: {
						fields: [
							{ name: 'account_id', type: 'string' },
							{ name: 'name', type: 'string' },
						],
						apis: [
							{ name: '#get', method: 'GET', return: 'AdAccount', params: [] },
							{
								method: 'GET',
								endpoint: 'campaigns',
								return: 'Campaign',
								params: [
									{ name: 'effective_status', type: 'list<status_enum>' },
								],
							},
							{
								method: 'POST',
								endpoint: 'adimages',
								return: 'AdImage',
								params: [{ name: 'bytes', type: 'file', required: true }],
							},
							{
								method: 'DELETE',
								endpoint: 'subscriptions/{Dynamic}',
								return: 'Object',
								params: [],
							},
						],
					},
					Campaign: {
						fields: [
							{ name: 'id', type: 'string' },
							{ name: 'name', type: 'string' },
							{ name: 'status', type: 'status_enum' },
						],
						apis: [
							{ name: '#get', method: 'GET', return: 'Campaign', params: [] },
							{
								name: '#update',
								method: 'POST',
								return: 'Campaign',
								params: [{ name: 'name', type: 'string' }],
							},
						],
					},
				},
			},
			{ lib: 'test', baseUrl: 'https://graph.facebook.com/v26.0' },
		)

		// Nothing is skipped: file uploads are multipart, {Dynamic} a path param.
		expect(parsed.operations.map((o) => o.id)).toEqual([
			'test/adAccount/createAdimages',
			'test/adAccount/deleteSubscriptionsDynamic',
			'test/adAccount/get',
			'test/adAccount/getCampaigns',
			'test/campaign/get',
			'test/campaign/update',
		])
		const upload = parsed.operations.find(
			(o) => o.id === 'test/adAccount/createAdimages',
		)!
		expect(upload.body).toEqual({ kind: 'multipart', files: ['bytes'] })
		expect(upload.params.find((p) => p.name === 'bytes')?.schema).toEqual({
			kind: 'file',
		})
		const dynamic = parsed.operations.find(
			(o) => o.id === 'test/adAccount/deleteSubscriptionsDynamic',
		)!
		expect(dynamic.path).toBe('/{id}/subscriptions/{dynamic}')
		expect(
			dynamic.params.filter((p) => p.in === 'path').map((p) => p.name),
		).toEqual(['id', 'dynamic'])
		const getCamps = parsed.operations.find(
			(o) => o.id === 'test/adAccount/getCampaigns',
		)!
		expect(getCamps.effect).toBe('read')
		expect(getCamps.fieldNarrowing).toEqual({
			modelName: 'Campaign',
			fieldTypeName: 'CampaignField',
			wrapInPage: true,
		})
		expect(
			getCamps.params.find((p) => p.name === 'fields')?.serializeArray,
		).toBe('comma')
		expect(
			getCamps.params.find((p) => p.name === 'effective_status')
				?.serializeArray,
		).toBe('json')
		expect(parsed.namedEnums?.['CampaignField']).toEqual([
			'id',
			'name',
			'status',
		])
		const campUpdate = parsed.operations.find(
			(o) => o.id === 'test/campaign/update',
		)!
		expect(campUpdate.effect).toBe('write')
	})

	test('emits named type aliases for deep, shared, and recursive OpenAPI $refs without collapsing to unknown', () => {
		const spec = {
			servers: [{ url: 'https://api.example.com' }],
			components: {
				schemas: {
					BaseResp: {
						type: 'object',
						properties: { status_code: { type: 'integer' } },
					},
					DeepResp: {
						type: 'object',
						allOf: [
							{ $ref: '#/components/schemas/BaseResp' },
							{
								type: 'object',
								properties: {
									tasks: {
										type: 'array',
										items: {
											type: 'object',
											oneOf: [{ $ref: '#/components/schemas/TaskInfo' }],
											nullable: true,
										},
									},
								},
							},
						],
					},
					TaskInfo: {
						type: 'object',
						properties: {
							result: {
								type: 'array',
								items: { $ref: '#/components/schemas/ResultLevel1' },
							},
						},
					},
					ResultLevel1: {
						type: 'object',
						properties: {
							level2: { $ref: '#/components/schemas/ResultLevel2' },
						},
					},
					ResultLevel2: {
						type: 'object',
						properties: {
							level3: { $ref: '#/components/schemas/ResultLevel3' },
						},
					},
					ResultLevel3: {
						type: 'object',
						properties: {
							leaf: { type: 'string' },
						},
					},
					FilterNode: {
						type: 'object',
						properties: {
							field: { type: 'string' },
							children: {
								type: 'array',
								items: { $ref: '#/components/schemas/FilterNode' },
							},
						},
					},
				},
			},
			paths: {
				'/search/run': {
					post: {
						tags: ['Search'],
						operationId: 'search.run',
						requestBody: {
							content: {
								'application/json': {
									schema: {
										type: 'object',
										properties: {
											filter: { $ref: '#/components/schemas/FilterNode' },
										},
									},
								},
							},
						},
						responses: {
							'200': {
								content: {
									'application/json': {
										schema: {
											type: 'object',
											oneOf: [{ $ref: '#/components/schemas/DeepResp' }],
											nullable: true,
										},
									},
								},
							},
						},
					},
				},
			},
		}

		const parsed = parseOpenApiSpec(spec, { lib: 'test' })
		const op = parsed.operations[0]!
		expect(op.response).toEqual({
			kind: 'union',
			variants: [{ kind: 'ref', name: 'DeepResp' }, { kind: 'null' }],
			description: undefined,
		})
		expect(parsed.namedSchemas['DeepResp']).toMatchObject({
			kind: 'intersection',
			members: [{ kind: 'ref', name: 'BaseResp' }, { kind: 'object' }],
		})
		expect(parsed.namedSchemas['ResultLevel3']).toMatchObject({
			kind: 'object',
			properties: [{ name: 'leaf', schema: { kind: 'string' } }],
		})
		expect(parsed.namedSchemas['FilterNode']).toMatchObject({
			kind: 'object',
			properties: [
				{ name: 'field', schema: { kind: 'string' } },
				{
					name: 'children',
					schema: {
						kind: 'array',
						items: { kind: 'ref', name: 'FilterNode' },
					},
				},
			],
		})

		const outDir = mkdtempSync(join(tmpdir(), 'tap-codegen-refs-'))
		try {
			const { manifest } = emitSitePackage({
				outDir,
				operations: parsed.operations,
				namedSchemas: parsed.namedSchemas,
				manifest: {
					lib: 'example',
					description: 'Example API.',
					provider: 'example',
					version: '0.1.0',
					baseUrl: 'https://api.example.com',
					allowedOrigins: ['https://api.example.com'],
					authName: 'none',
					requiredCredentials: [],
				},
			})
			const { discovery, sdk } = emitted(outDir, manifest)
			const deep = typeText(discovery, 'example#DeepResp', 4)
			expect(deep).toContain('type DeepResp = BaseResp & {')
			expect(deep).toContain('leaf?: string')
			// Loose objects keep unknown keys; no property collapses to unknown.
			expect(deep).toContain('\t[key: string]: unknown\n}')
			expect(deep.replaceAll('[key: string]: unknown', '')).not.toContain(
				'unknown',
			)
			// Only a recursive SCC member is annotated; its back edge goes through v.lazy.
			expect(sdk).toContain(
				'export const FilterNodeSchema: v.GenericSchema<FilterNode> = v.looseObject({',
			)
			expect(sdk).toContain('v.array(v.lazy(() => FilterNodeSchema))')
		} finally {
			rmSync(outDir, { recursive: true, force: true })
		}
	})

	test('transform wire fixes enforce removeProperty and streamResponse and fail loudly on mismatch', () => {
		const makeDoc = () => ({
			rootUrl: 'https://example.googleapis.com/',
			servicePath: '',
			schemas: {
				SearchRequest: {
					type: 'object',
					properties: {
						query: { type: 'string' },
						pageSize: { type: 'integer' },
					},
				},
				StreamBatch: {
					type: 'object',
					properties: {
						rows: { type: 'array', items: { $ref: 'Row' } },
					},
				},
				Row: {
					type: 'object',
					properties: {
						keys: { type: 'array', items: { type: 'string' } },
					},
				},
			},
			resources: {
				items: {
					methods: {
						search: {
							id: 'example.items.search',
							httpMethod: 'POST',
							path: 'v1/items:search',
							request: { $ref: 'SearchRequest' },
							response: { $ref: 'StreamBatch' },
						},
						searchStream: {
							id: 'example.items.searchStream',
							httpMethod: 'POST',
							path: 'v1/items:searchStream',
							request: { $ref: 'SearchRequest' },
							response: { $ref: 'StreamBatch' },
						},
					},
				},
			},
		})

		const { parsed } = compileWireWithTransform({
			lib: 'test',
			wire: parseDiscoverySpecToWire(makeDoc(), { lib: 'test' }),
			transform(t) {
				t.removeProperty('SearchRequest', 'pageSize', { reason: 'rejected' })
				t.streamResponse('example.items.searchStream', {
					response: 'StreamBatch',
					reason: 'REST returns array of batches',
				})
			},
		})
		const search = parsed.operations.find((o) => o.id === 'test/items/search')!
		const stream = parsed.operations.find(
			(o) => o.id === 'test/items/searchStream',
		)!

		expect(search.params.map((p) => p.name)).toEqual(['query'])
		expect(stream.response).toEqual({
			kind: 'array',
			items: { kind: 'ref', name: 'StreamBatch' },
		})
		expect(parsed.namedSchemas['Row']).toMatchObject({
			kind: 'object',
			properties: [
				{
					name: 'keys',
					schema: { kind: 'array', items: { kind: 'string' } },
				},
			],
		})

		expect(() =>
			compileWireWithTransform({
				lib: 'example',
				wire: parseDiscoverySpecToWire(makeDoc(), { lib: 'example' }),
				transform(t) {
					t.removeProperty('SearchRequest', 'missingProp', { reason: 'stale' })
				},
			}),
		).toThrow(/Property removal SearchRequest\.missingProp/)

		expect(() =>
			compileWireWithTransform({
				lib: 'example',
				wire: parseDiscoverySpecToWire(makeDoc(), { lib: 'example' }),
				transform(t) {
					t.streamResponse('example.items.searchStream', {
						response: 'WrongBatch',
						reason: 'stale',
					})
				},
			}),
		).toThrow(/Stream response fix example\.items\.searchStream/)
	})

	test('golden regressions: DataForSEO tasks[], GSC keys, and Google Ads fixups', async () => {
		const gsc = await siteDiscovery('google-searchconsole')
		const row = typeText(gsc, 'google/searchconsole#ApiDataRow')
		expect(row).toContain('type ApiDataRow = {')
		expect(row).toContain('keys?: ReadonlyArray<string>')
		expect(row).not.toContain('keys?: ReadonlyArray<unknown>')
		expect(typeText(gsc, 'google/searchconsole#AmpInspectionResult')).toContain(
			'ampUrl?: string',
		)

		const dfs = await siteDiscovery('dataforseo')
		expect(
			typeText(dfs, 'dataforseo/serp/googleOrganicLiveAdvanced#response'),
		).toContain(
			'type Response = SerpGoogleOrganicLiveAdvancedResponseInfo | null',
		)
		const info = typeText(
			dfs,
			'dataforseo#SerpGoogleOrganicLiveAdvancedResponseInfo',
		)
		expect(info).toContain(
			'type SerpGoogleOrganicLiveAdvancedResponseInfo = BaseResponseInfo & {',
		)
		expect(info).toContain(
			'tasks?: ReadonlyArray<SerpGoogleOrganicLiveAdvancedTaskInfo | null> | null',
		)
		expect(
			typeText(dfs, 'dataforseo#SerpGoogleOrganicLiveAdvancedTaskInfo'),
		).toContain(
			'result?: ReadonlyArray<SerpGoogleOrganicLiveAdvancedResultInfo | null> | null',
		)

		const ads = await siteDiscovery('google-ads')
		expect(
			typeText(ads, 'google/ads/customers/googleAdsSearch#params'),
		).not.toContain('pageSize')
		expect(
			typeText(ads, 'google/ads/customers/googleAdsSearchStream#response'),
		).toContain(
			'type Response = ReadonlyArray<GoogleAdsGoogleadsV26Services__SearchGoogleAdsStreamResponse>',
		)
		const streamOp = siteOperations('google-ads').find(
			(o) => o.id === 'google/ads/customers/googleAdsSearchStream',
		)
		expect(streamOp?.responseList).toBe(true)
	})

	test('handles review edge cases: array $ref serialization, recursive dictionaries, alias chains, allOf strict children, and allOf envelope unwrap', () => {
		const openApiSpec = {
			servers: [{ url: 'https://api.example.com' }],
			components: {
				schemas: {
					StringList: { type: 'array', items: { type: 'string' } },
					Tree: {
						type: 'object',
						additionalProperties: { $ref: '#/components/schemas/Tree' },
					},
					StrictChild: {
						type: 'object',
						properties: { a: { type: 'string' } },
						additionalProperties: false,
					},
					ComposedInput: {
						allOf: [
							{
								type: 'object',
								properties: {
									inlineStrict: {
										type: 'object',
										properties: { x: { type: 'string' } },
										additionalProperties: false,
									},
									refStrict: { $ref: '#/components/schemas/StrictChild' },
								},
							},
							{
								type: 'object',
								properties: { extra: { type: 'number' } },
							},
						],
					},
					Payload: {
						type: 'object',
						properties: { ok: { type: 'boolean' } },
					},
					Alias: { $ref: '#/components/schemas/Payload' },
					BaseEnvelope: {
						type: 'object',
						properties: {
							d: {
								type: 'array',
								items: { $ref: '#/components/schemas/Payload' },
							},
						},
					},
					WrappedAllOf: {
						allOf: [
							{ $ref: '#/components/schemas/BaseEnvelope' },
							{ type: 'object', properties: { meta: { type: 'string' } } },
						],
					},
				},
			},
			paths: {
				'/items/search': {
					post: {
						tags: ['Items'],
						operationId: 'items.search',
						parameters: [
							{
								name: 'tags',
								in: 'query',
								explode: true,
								schema: { $ref: '#/components/schemas/StringList' },
							},
						],
						requestBody: {
							content: {
								'application/json': {
									schema: {
										type: 'object',
										properties: {
											composed: { $ref: '#/components/schemas/ComposedInput' },
											tree: { $ref: '#/components/schemas/Tree' },
										},
									},
								},
							},
						},
						responses: {
							'200': {
								content: {
									'application/json': {
										schema: { $ref: '#/components/schemas/Alias' },
									},
								},
							},
						},
					},
				},
			},
		}

		const parsed = parseOpenApiSpec(openApiSpec, { lib: 'test' })
		const op = parsed.operations[0]!
		expect(op.params.find((p) => p.name === 'tags')?.serializeArray).toBe(
			'repeat',
		)
		// Alias -> Payload (Payload is also referenced in BaseEnvelope, so it emits named ref Payload)
		expect(op.response).toEqual({
			kind: 'ref',
			name: 'Payload',
		})
		expect(parsed.namedSchemas['Payload']).toMatchObject({
			kind: 'object',
			properties: [{ name: 'ok', schema: { kind: 'boolean' } }],
		})

		// Truly single-use Alias -> SinglePayload resolves through the alias chain instead of collapsing to unknown
		const singleAliasParsed = parseOpenApiSpec(
			{
				servers: [{ url: 'https://api.example.com' }],
				components: {
					schemas: {
						SinglePayload: {
							type: 'object',
							properties: { ok: { type: 'boolean' } },
						},
						SingleAlias: { $ref: '#/components/schemas/SinglePayload' },
					},
				},
				paths: {
					'/single': {
						get: {
							tags: ['Items'],
							operationId: 'items.single',
							responses: {
								'200': {
									content: {
										'application/json': {
											schema: { $ref: '#/components/schemas/SingleAlias' },
										},
									},
								},
							},
						},
					},
				},
			},
			{ lib: 'test' },
		)
		expect(singleAliasParsed.operations[0]?.response).toEqual({
			kind: 'ref',
			name: 'ItemsSingleResponse',
		})
		expect(singleAliasParsed.namedSchemas['ItemsSingleResponse']).toMatchObject(
			{
				kind: 'object',
				properties: [{ name: 'ok', schema: { kind: 'boolean' } }],
			},
		)

		const outDir = mkdtempSync(join(tmpdir(), 'tap-codegen-edge-'))
		try {
			const { manifest } = emitSitePackage({
				outDir,
				operations: parsed.operations,
				namedSchemas: parsed.namedSchemas,
				manifest: {
					lib: 'edge',
					description: 'Edge-case API.',
					provider: 'edge',
					version: '0.1.0',
					baseUrl: 'https://api.example.com',
					allowedOrigins: ['https://api.example.com'],
					authName: 'none',
					requiredCredentials: [],
				},
			})
			const { discovery, sdk } = emitted(outDir, manifest)
			// Self-referential dictionary uses index signature (avoids TS2456)
			expect(typeText(discovery, 'edge#Tree')).toContain(
				'type Tree = { [key: string]: Tree }',
			)
			// Inline strict child inside allOf stays v.strictObject
			expect(sdk).toContain('inlineStrict: v.optional(v.strictObject(')
		} finally {
			rmSync(outDir, { recursive: true, force: true })
		}

		// transform.response unwrap finds `d` inside an allOf base
		const { parsed: wrappedParsed } = compileWireWithTransform({
			lib: 'test',
			wire: parseOpenApiSpecToWire(
				{
					servers: [{ url: 'https://api.example.com' }],
					components: openApiSpec.components,
					paths: {
						'/wrapped': {
							get: {
								tags: ['Items'],
								operationId: 'items.wrapped',
								responses: {
									'200': {
										content: {
											'application/json': {
												schema: { $ref: '#/components/schemas/WrappedAllOf' },
											},
										},
									},
								},
							},
						},
					},
				},
				{ lib: 'test' },
			),
			transform(t) {
				t.response('**', { unwrap: 'd' })
			},
		})
		expect(wrappedParsed.namedSchemas['ItemsWrappedResponse']).toMatchObject({
			kind: 'array',
			items: { kind: 'ref', name: 'Payload' },
		})

		// Discovery array $ref keeps serializeArray: 'repeat' and pure alias cycle terminates safely
		const discParsed = parseDiscoverySpec(
			{
				rootUrl: 'https://example.googleapis.com/',
				servicePath: '',
				schemas: {
					TagList: { type: 'array', items: { type: 'string' } },
					CycleA: { $ref: 'CycleB' },
					CycleB: { $ref: 'CycleA' },
				},
				resources: {
					items: {
						methods: {
							list: {
								id: 'example.items.list',
								httpMethod: 'GET',
								path: 'v1/items',
								parameters: {
									tags: { $ref: 'TagList', location: 'query' },
								},
								response: { $ref: 'CycleA' },
							},
						},
					},
				},
			},
			{ lib: 'test' },
		)
		expect(discParsed.operations[0]?.params[0]?.serializeArray).toBe('repeat')
		expect(discParsed.operations[0]?.response).toEqual({ kind: 'unknown' })
	})

	test('mergeParsedSpecs does not overwrite local schema when a prefixed rename collides with an existing local name', () => {
		const part1 = {
			baseUrl: 'https://api.example.com',
			operations: [
				{
					id: 'test/first/getA',
					domain: 'first',
					fn: 'getA',
					method: 'GET' as const,
					path: '/first/a',
					source: 'GET /first/a',
					effect: 'read' as const,
					billable: false,
					params: [],
					response: { kind: 'ref' as const, name: 'A' },
				},
			],
			namedSchemas: {
				A: {
					kind: 'object' as const,
					properties: [
						{
							name: 'fromFirst',
							schema: { kind: 'string' as const },
							required: true,
						},
					],
				},
			},
		}
		const part2 = {
			baseUrl: 'https://api.example.com',
			operations: [
				{
					id: 'test/next/getA',
					domain: 'next',
					fn: 'getA',
					method: 'GET' as const,
					path: '/next/a',
					source: 'GET /next/a',
					effect: 'read' as const,
					billable: false,
					params: [],
					response: { kind: 'ref' as const, name: 'A' },
				},
				{
					id: 'test/next/getNextA',
					domain: 'next',
					fn: 'getNextA',
					method: 'GET' as const,
					path: '/next/next-a',
					source: 'GET /next/next-a',
					effect: 'read' as const,
					billable: false,
					params: [],
					response: { kind: 'ref' as const, name: 'NextA' },
				},
			],
			namedSchemas: {
				A: {
					kind: 'object' as const,
					properties: [
						{
							name: 'fromSecondA',
							schema: { kind: 'number' as const },
							required: true,
						},
					],
				},
				NextA: {
					kind: 'object' as const,
					properties: [
						{
							name: 'fromSecondNextA',
							schema: { kind: 'boolean' as const },
							required: true,
						},
					],
				},
			},
		}

		const merged = mergeParsedSpecs([
			{ parsed: part1, prefixHint: 'first' },
			{ parsed: part2, prefixHint: 'next' },
		])
		const nextGetA = merged.operations.find((o) => o.id === 'test/next/getA')!
		const nextGetNextA = merged.operations.find(
			(o) => o.id === 'test/next/getNextA',
		)!
		expect(nextGetA.response).toEqual({ kind: 'ref', name: 'NextA2' })
		expect(nextGetNextA.response).toEqual({ kind: 'ref', name: 'NextA' })
		expect(merged.namedSchemas['A']).toMatchObject({
			properties: [{ name: 'fromFirst' }],
		})
		expect(merged.namedSchemas['NextA2']).toMatchObject({
			properties: [{ name: 'fromSecondA' }],
		})
		expect(merged.namedSchemas['NextA']).toMatchObject({
			properties: [{ name: 'fromSecondNextA' }],
		})
	})
})
