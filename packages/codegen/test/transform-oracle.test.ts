// P-0009 PR 2 Oracles & Gates:
// 1. Codec constructors (`prefixCodec`, `digitsCodec`) & `verifyCodecLaws`.
// 2. Dual-end execution parity (`./execute` AND App SDK `createSiteClient`) for
//    both `Codec`s (step 3/4) and `ResponseLens` (`unwrap` + `defaultEmpty` +
//    interaction with lossy `normalizeResponse` and `normalize: false`).
// 3. Whole-site selector-driven `transform(t)`: staleness enforcement
//    (`matches >= 1`), upstream wire fixes (`fixEnum`, `removeProperty`,
//    `streamResponse`, `fixParam`), shared-schema copy-on-write for
//    `defaultEmpty`, and determinism check.
// 4. P-0009 §5.7 invariant failure gates (missing codec, broken codec law,
//    non-injective WireTarget, wire required coverage, duplicate OperationRef).
// 5. 12-Site Round-Trip Oracle (all 7,394 operations + loose codec equivalence).
import {
	bearer,
	compileExecutionPlan,
	createSiteClient,
	createSiteDiscovery,
	createSiteExecute,
	defineAdapter,
	defineRuntime,
	digitsCodec,
	DISCOVERY_ABI_VERSION,
	encodeDiscoveryCatalog,
	encodeExecuteCatalog,
	EXECUTE_ABI_VERSION,
	isTapError,
	prefixCodec,
	verifyCodecLaws,
	type Codec,
	type CompactDiscoveryCatalog,
	type CompactExecuteCatalog,
	type SiteContractIR,
	type SiteRuntime,
	type StandardSchemaV1,
	type TapFetch,
	type TapManifest,
} from '@celados/tap-core'
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { emitSite } from '../../tap/src/codegen/emit.ts'
import {
	compileWireWithTransform,
	parseDiscoverySpecToWire,
	parseMetaSpecToWire,
	parseOpenApiSpecToWire,
	verifyContractInvariants,
	type SiteDefinition,
} from '../src/index.ts'
import { generateSiteFromDir } from '../src/runner.ts'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const SITES_DIR = join(REPO_ROOT, 'sites')

describe('P-0009 PR 2: Codec system & laws', () => {
	test('prefixCodec and digitsCodec normalize loose inputs, round-trip canonical values, and reject invalid values', () => {
		const ga = prefixCodec('properties/', /^\d+$/, ['123456789'], {
			name: 'gaProperty',
		})
		verifyCodecLaws('gaProperty', ga)
		expect(ga.decode('123456789')).toBe('123456789')
		expect(ga.decode('properties/123456789')).toBe('123456789')
		expect(ga.encode('123456789')).toBe('properties/123456789')
		expect(() => ga.decode('properties/abc')).toThrow(/Invalid gaProperty/)
		expect(() => ga.decode('accounts/123')).toThrow(/Invalid gaProperty/)

		const ads = digitsCodec(['1234567890'], {
			stripPrefixes: ['customers/'],
			stripChars: ['-'],
			name: 'adsCustomer',
		})
		verifyCodecLaws('adsCustomer', ads)
		expect(ads.decode('123-456-7890')).toBe('1234567890')
		expect(ads.decode('customers/123-456-7890')).toBe('1234567890')
		expect(ads.encode('1234567890')).toBe('1234567890')
		expect(() => ads.decode('abc-123')).toThrow(/Invalid adsCustomer/)
	})

	test('verifyCodecLaws rejects codecs that violate round-trip or canonical idempotence', () => {
		const broken: Codec = {
			decode: (s) => s.toLowerCase(),
			encode: (c) => `X_${c}`,
			examples: ['abc'],
		}
		expect(() => verifyCodecLaws('broken', broken)).toThrow(
			/violates decode\(encode\(c\)\) === c/,
		)

		const nonCanonicalExample: Codec = {
			decode: (s) => s.replace(/^pre_/, ''),
			encode: (c) => `pre_${c}`,
			examples: ['pre_123'],
		}
		expect(() => verifyCodecLaws('nonCanonical', nonCanonicalExample)).toThrow(
			/is not canonical/,
		)
	})

	test('prefixCodec rejects stateful /g and /y regex flags at construction time', () => {
		expect(() => prefixCodec('act_', /^\d+$/g, ['123'])).toThrow(
			/must not use stateful "g" or "y" flags/,
		)
		expect(() => prefixCodec('act_', /^\d+$/y, ['123'])).toThrow(
			/must not use stateful "g" or "y" flags/,
		)
	})
})

describe('P-0009 PR 2: Dual-end Codec & ResponseLens execution (./execute and App SDK)', () => {
	test('Codec + ResponseLens (unwrap + defaultEmpty + normalizeResponse) work identically via ./execute and createSiteClient', async () => {
		const wire = parseOpenApiSpecToWire(
			{
				servers: [{ url: 'https://api.lens.test' }],
				paths: {
					'/v1/{+property}:report': {
						post: {
							tags: ['Reports'],
							operationId: 'reports.run',
							parameters: [
								{
									name: 'property',
									in: 'path',
									required: true,
									schema: { type: 'string' },
								},
							],
							responses: {
								'200': {
									content: {
										'application/json': {
											schema: {
												type: 'object',
												properties: {
													d: {
														type: 'object',
														properties: {
															total: { type: 'integer' },
															updatedAt: { type: 'string' },
															rows: {
																type: 'array',
																items: { type: 'string' },
															},
														},
														required: ['total'],
													},
												},
												required: ['d'],
											},
										},
									},
								},
							},
						},
					},
				},
			},
			{ lib: 'demo/lens' },
		)

		const { parsed } = compileWireWithTransform({
			lib: 'demo/lens',
			wire,
			transform(t) {
				t.param('reports/run', 'property', { codec: 'gaProperty' })
				t.response('reports/run', { unwrap: 'd', defaultEmpty: ['rows'] })
			},
		})

		const runtime = defineRuntime({
			auth: bearer(),
			codecs: {
				gaProperty: prefixCodec('properties/', /^\d+$/, ['123456'], {
					name: 'gaProperty',
				}),
			},
			adapter: defineAdapter({
				fallback: {
					normalizeResponse(_op, payload) {
						if (
							typeof payload === 'object' &&
							payload !== null &&
							'updatedAt' in payload
						) {
							return {
								...(payload as Record<string, unknown>),
								updatedAt: '2026-01-01T00:00:00.000Z',
							}
						}
						return payload
					},
				},
			}),
		})

		// Verify spec2 promoted `rows` to required: true after unwrap + defaultEmpty
		const runOp = parsed.operations[0]!
		const respRef = runOp.response
		expect(respRef.kind).toBe('ref')
		const respSchema =
			respRef.kind === 'ref' ? parsed.namedSchemas[respRef.name] : undefined
		expect(respSchema?.kind).toBe('object')
		if (respSchema?.kind === 'object') {
			expect(
				respSchema.properties.find((p) => p.name === 'rows')?.required,
			).toBe(true)
		}

		// Verify invariants + Round-Trip Oracle pass
		const oracle = verifyContractInvariants({
			lib: 'demo/lens',
			wire,
			surface: parsed,
			codecs: runtime.codecs,
		})
		expect(oracle.operationsChecked).toBe(1)
		expect(oracle.looseCodecChecks).toBe(2)

		const contract: SiteContractIR = {
			lib: 'demo/lens',
			version: '1.0.0',
			baseUrl: 'https://api.lens.test',
			operations: parsed.operations,
			namedSchemas: parsed.namedSchemas,
		}
		const manifest: TapManifest = {
			schemaVersion: 1,
			discoveryAbiVersion: DISCOVERY_ABI_VERSION,
			executeAbiVersion: EXECUTE_ABI_VERSION,
			lib: 'demo/lens',
			provider: 'demo',
			version: '1.0.0',
			baseUrl: 'https://api.lens.test',
			allowedOrigins: ['https://api.lens.test'],
			authName: 'bearer',
			requiredCredentials: ['apiKey'],
			domains: ['reports'],
			readme: 'README.md',
		}

		// 1. ./execute path
		const execCompact = JSON.parse(
			JSON.stringify(encodeExecuteCatalog(compileExecutionPlan(contract))),
		) as CompactExecuteCatalog
		const exec = createSiteExecute(execCompact, manifest, runtime)
		expect(exec.codecs).toBe(runtime.codecs)

		const seenUrls: string[] = []
		const mockFetch: TapFetch = async (input) => {
			seenUrls.push(input)
			return Response.json({
				d: { total: 5, updatedAt: '/Date(1767225600000)/' },
			})
		}

		const execRes = await exec
			.resolve('demo/lens/reports/run')!
			.execute({ property: '987654' }, { fetch: mockFetch })
		expect(seenUrls[0]).toBe(
			'https://api.lens.test/v1/properties/987654:report',
		)
		// Unwrapped `d`, filled missing `rows: []` in place without stripping `total`, and normalized date
		expect(execRes).toEqual({
			total: 5,
			updatedAt: '2026-01-01T00:00:00.000Z',
			rows: [],
		})

		// normalize: false still runs ResponseLens (unwrap + defaultEmpty), skips normalizeResponse
		const execRaw = await exec
			.resolve('demo/lens/reports/run')!
			.execute(
				{ property: 'properties/987654' },
				{ fetch: mockFetch, normalize: false },
			)
		expect(execRaw).toEqual({
			total: 5,
			updatedAt: '/Date(1767225600000)/',
			rows: [],
		})

		// Invalid codec input is rejected before HTTP fetch
		let badExecErr: unknown
		try {
			await exec
				.resolve('demo/lens/reports/run')!
				.execute({ property: 'not-numeric' }, { fetch: mockFetch })
		} catch (err) {
			badExecErr = err
		}
		expect(isTapError(badExecErr) && badExecErr.kind === 'InvalidParams').toBe(
			true,
		)
		expect(seenUrls).toHaveLength(2)

		// Missing envelope is rejected with MalformedResponse
		const badEnvFetch: TapFetch = async () => Response.json({ total: 5 })
		let badEnvErr: unknown
		try {
			await exec
				.resolve('demo/lens/reports/run')!
				.execute({ property: '123' }, { fetch: badEnvFetch })
		} catch (err) {
			badEnvErr = err
		}
		expect(
			isTapError(badEnvErr) && badEnvErr.kind === 'MalformedResponse',
		).toBe(true)

		// 2. App SDK (`createSiteClient`) path via CompactDiscoveryCatalog
		const discCompact = JSON.parse(
			JSON.stringify(encodeDiscoveryCatalog(contract)),
		) as CompactDiscoveryCatalog
		const discovery = createSiteDiscovery(discCompact, manifest)
		const resolved = discovery.resolveContract(['demo/lens/reports/run'])
		const emitted = emitSite({
			packageName: '@celados/tap-site-demo-lens',
			manifest,
			contract: resolved,
			responseSchemas: new Set(),
		})
		expect(emitted.source).toContain('"codec":"gaProperty"')
		expect(emitted.source).toContain('"unwrap":"d"')
		expect(emitted.source).toContain('"defaultEmpty":["rows"]')

		const plan = compileExecutionPlan({
			...contract,
			operations: resolved.operations,
			namedSchemas: resolved.namedSchemas,
		})
		const propertyParamsSchema: StandardSchemaV1 = {
			'~standard': {
				version: 1,
				vendor: 'test',
				validate(value) {
					if (
						typeof value === 'object' &&
						value !== null &&
						typeof (value as Record<string, unknown>)['property'] === 'string'
					) {
						return { value }
					}
					return {
						issues: [
							{ message: 'expected string property', path: ['property'] },
						],
					}
				},
			},
		}
		const sdkUrls: string[] = []
		const call = createSiteClient(
			{
				site: manifest,
				runtime,
				operations: plan.operations.map((o) => o.def),
				lenses: Object.fromEntries(
					plan.operations.map((o) => [o.def.id, o.lens]),
				),
				schemas: {
					'demo/lens/reports/run': propertyParamsSchema,
				},
			},
			{
				credentials: { apiKey: 'secret' },
				fetch: async (input) => {
					sdkUrls.push(String(input))
					return Response.json({
						d: { total: 7, updatedAt: '/Date(1767225600000)/' },
					})
				},
			},
		)

		const sdkRes = await call('demo/lens/reports/run', { property: '555' })
		expect(sdkUrls[0]).toBe('https://api.lens.test/v1/properties/555:report')
		expect(sdkRes).toEqual({
			total: 7,
			updatedAt: '2026-01-01T00:00:00.000Z',
			rows: [],
		})

		let badSdkErr: unknown
		try {
			await call('demo/lens/reports/run', { property: 'bad' })
		} catch (err) {
			badSdkErr = err
		}
		expect(isTapError(badSdkErr) && badSdkErr.kind === 'InvalidParams').toBe(
			true,
		)
		expect(sdkUrls).toHaveLength(1)
	})
})

describe('P-0009 PR 2: transform(t) staleness, determinism & §5.7 invariant gates', () => {
	const sampleOpenApi = {
		servers: [{ url: 'https://api.example.com' }],
		paths: {
			'/items/{id}': {
				post: {
					tags: ['Items'],
					operationId: 'items.update',
					parameters: [
						{
							name: 'id',
							in: 'path',
							required: true,
							schema: { type: 'string' },
						},
					],
					requestBody: {
						required: true,
						content: {
							'application/json': {
								schema: {
									type: 'object',
									properties: {
										title: { type: 'string' },
										tag: { type: 'string' },
									},
									required: ['title'],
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
										properties: {
											items: { type: 'array', items: { type: 'string' } },
										},
									},
								},
							},
						},
					},
				},
			},
		},
	}

	test('fails loudly on stale selectors, stale sub-patterns, stale except, and stale param names', () => {
		const wire = parseOpenApiSpecToWire(sampleOpenApi, { lib: 'acme' })

		expect(() =>
			compileWireWithTransform({
				lib: 'acme',
				wire,
				transform(t) {
					t.effect('nonexistent/*', 'read')
				},
			}),
		).toThrow(/matched 0 operations/)

		expect(() =>
			compileWireWithTransform({
				lib: 'acme',
				wire,
				transform(t) {
					t.effect(['items/update', 'items/ghost'], 'read')
				},
			}),
		).toThrow(/items\/ghost.*matched 0 operations/)

		expect(() =>
			compileWireWithTransform({
				lib: 'acme',
				wire,
				transform(t) {
					t.effect({ domain: 'items', except: ['items/ghost'] }, 'read')
				},
			}),
		).toThrow(/except pattern "items\/ghost" matched 0 operations/)

		expect(() =>
			compileWireWithTransform({
				lib: 'acme',
				wire,
				transform(t) {
					t.param('**', 'typoParam', { codec: 'myCodec' })
				},
			}),
		).toThrow(/parameter "typoParam" matched 0 operations/)

		expect(() =>
			compileWireWithTransform({
				lib: 'acme',
				wire,
				transform(t) {
					t.renameDomains({ staleDomain: 'renamed' })
				},
			}),
		).toThrow(/domain "staleDomain" matched 0 operations/)
	})

	test('fails loudly on non-deterministic transform(t)', () => {
		const wire = parseOpenApiSpecToWire(sampleOpenApi, { lib: 'acme' })
		let runCount = 0
		expect(() =>
			compileWireWithTransform({
				lib: 'acme',
				wire,
				transform(t) {
					runCount++
					t.effect('items/update', runCount === 1 ? 'read' : 'write')
				},
			}),
		).toThrow(/Non-deterministic transform/)
	})

	test('enforces missing codec, injective WireTargets, and wire required coverage gates', () => {
		const wire = parseOpenApiSpecToWire(sampleOpenApi, { lib: 'acme' })

		// 1. Missing codec
		const { parsed: withMissingCodec } = compileWireWithTransform({
			lib: 'acme',
			wire,
			transform(t) {
				t.param('items/update', 'id', { codec: 'ghostCodec' })
			},
		})
		expect(() =>
			verifyContractInvariants({
				lib: 'acme',
				wire,
				surface: withMissingCodec,
				codecs: {},
			}),
		).toThrow(/missing codec "ghostCodec"/)

		// 2. Non-injective WireTarget (two surface params writing to body:title)
		const { parsed: nonInjective } = compileWireWithTransform({
			lib: 'acme',
			wire,
			transform(t) {
				t.param('items/update', 'tag', {
					mirrorTo: [{ in: 'body', name: 'title' }],
				})
			},
		})
		expect(() =>
			verifyContractInvariants({
				lib: 'acme',
				wire,
				surface: nonInjective,
			}),
		).toThrow(/Injective violation.*body:title/)

		// 3. Wire required coverage violation (dropping required wire param from lens)
		const baseOp = withMissingCodec.operations[0]!
		const brokenSurface = {
			...withMissingCodec,
			operations: [
				{
					...baseOp,
					params: baseOp.params.filter((p) => p.name !== 'title'),
					lens: {
						params: baseOp
							.lens!.params.filter((p) => p.name !== 'title')
							.map((p) => ({ name: p.name, required: p.required, to: p.to })),
					},
				},
			],
		}
		expect(() =>
			verifyContractInvariants({
				lib: 'acme',
				wire,
				surface: brokenSurface,
			}),
		).toThrow(/Wire required coverage violation.*title/)

		// 4. Bogus optional WireTarget on an op with NO wire.body fails verifyContractInvariants
		const noBodyWire = parseOpenApiSpecToWire(
			{
				servers: [{ url: 'https://api.example.com' }],
				paths: {
					'/items/{id}': {
						get: {
							tags: ['Items'],
							operationId: 'items.get',
							parameters: [
								{
									name: 'id',
									in: 'path',
									required: true,
									schema: { type: 'string' },
								},
							],
						},
					},
				},
			},
			{ lib: 'acme' },
		)
		const { parsed: noBodyParsed } = compileWireWithTransform({
			lib: 'acme',
			wire: noBodyWire,
		})
		const getOp = noBodyParsed.operations[0]!
		expect(() =>
			verifyContractInvariants({
				lib: 'acme',
				wire: noBodyWire,
				surface: {
					...noBodyParsed,
					operations: [
						{
							...getOp,
							params: [
								...getOp.params,
								{
									name: 'bogus',
									in: 'body',
									required: false,
									schema: { kind: 'string' },
								},
							],
							lens: {
								params: [
									...getOp.lens!.params,
									{
										name: 'bogus',
										required: false,
										to: [{ in: 'body', name: 'bogus' }],
									},
								],
							},
						},
					],
				},
			}),
		).toThrow(/Invalid WireTarget.*body:bogus.*declares no body/)

		// 5. Unknown optional query param target fails verifyContractInvariants
		expect(() =>
			verifyContractInvariants({
				lib: 'acme',
				wire: noBodyWire,
				surface: {
					...noBodyParsed,
					operations: [
						{
							...getOp,
							params: [
								...getOp.params,
								{
									name: 'ghostQuery',
									in: 'query',
									required: false,
									schema: { kind: 'string' },
								},
							],
							lens: {
								params: [
									...getOp.lens!.params,
									{
										name: 'ghostQuery',
										required: false,
										to: [{ in: 'query', name: 'ghostQuery' }],
									},
								],
							},
						},
					],
				},
			}),
		).toThrow(
			/Invalid WireTarget.*query:ghostQuery.*does not exist in WireContract/,
		)

		// 6. Unknown body property target on an op WITH a JSON body fails verifyContractInvariants
		const { parsed: withBodyParsed } = compileWireWithTransform({
			lib: 'acme',
			wire,
		})
		const postOp = withBodyParsed.operations[0]!
		expect(() =>
			verifyContractInvariants({
				lib: 'acme',
				wire,
				surface: {
					...withBodyParsed,
					operations: [
						{
							...postOp,
							params: [
								...postOp.params,
								{
									name: 'ghostField',
									in: 'body',
									required: false,
									schema: { kind: 'string' },
								},
							],
							lens: {
								params: [
									...postOp.lens!.params,
									{
										name: 'ghostField',
										required: false,
										to: [{ in: 'body', name: 'ghostField' }],
									},
								],
							},
						},
					],
				},
			}),
		).toThrow(
			/Invalid WireTarget.*body field "ghostField" does not exist in WireContract/,
		)

		// 7. Unknown const header target fails verifyContractInvariants
		expect(() =>
			verifyContractInvariants({
				lib: 'acme',
				wire: noBodyWire,
				surface: {
					...noBodyParsed,
					operations: [
						{
							...getOp,
							lens: {
								...getOp.lens!,
								consts: [{ to: { in: 'header', name: 'x-ghost' }, value: '1' }],
							},
						},
					],
				},
			}),
		).toThrow(/Invalid WireTarget.*header:x-ghost.*does not exist/)
	})

	test('Meta fixParam enforces `from` staleness check and promotes multipart files', () => {
		const wire = parseMetaSpecToWire(
			{
				version: 'v26.0',
				enums: [],
				nodes: {
					AdAccount: {
						fields: [{ name: 'id', type: 'string' }],
						apis: [
							{
								method: 'POST',
								endpoint: 'advideos',
								params: [
									{ name: 'source', type: 'string' },
									{ name: 'title', type: 'string' },
								],
							},
						],
					},
				},
			},
			{ lib: 'meta/graph', baseUrl: 'https://graph.facebook.com/v26.0' },
		)

		const { parsed } = compileWireWithTransform({
			lib: 'meta/graph',
			wire,
			transform(t) {
				t.fixParam('AdAccount POST /{id}/advideos', 'source', {
					from: 'string',
					to: 'file',
					reason: 'multipart upload',
				})
			},
		})
		expect(parsed.operations[0]!.body).toEqual({
			kind: 'multipart',
			files: ['source'],
		})

		expect(() =>
			compileWireWithTransform({
				lib: 'meta/graph',
				wire,
				transform(t) {
					t.fixParam('AdAccount POST /{id}/advideos', 'source', {
						from: 'number',
						to: 'file',
						reason: 'stale',
					})
				},
			}),
		).toThrow(/expects type "number", the contract has "string"/)
	})

	test('Discovery fixEnum enforces `from` staleness check and updates both named schema and body param', () => {
		const wire = parseDiscoverySpecToWire(
			{
				rootUrl: 'https://example.googleapis.com/',
				servicePath: '',
				schemas: {
					QueryReq: {
						type: 'object',
						properties: {
							mode: { type: 'string', enum: ['OLD_A', 'OLD_B'] },
						},
					},
				},
				resources: {
					search: {
						methods: {
							query: {
								id: 'example.search.query',
								httpMethod: 'POST',
								path: 'v1/search',
								request: { $ref: 'QueryReq' },
							},
						},
					},
				},
			},
			{ lib: 'example' },
		)

		const { parsed } = compileWireWithTransform({
			lib: 'example',
			wire,
			transform(t) {
				t.fixEnum('QueryReq', 'mode', {
					from: ['OLD_A', 'OLD_B'],
					to: ['oldA', 'oldB'],
					reason: 'live REST uses lowerCamel',
				})
			},
		})
		expect(parsed.operations[0]!.params[0]!.schema).toMatchObject({
			kind: 'enum',
			values: ['oldA', 'oldB'],
		})

		expect(() =>
			compileWireWithTransform({
				lib: 'example',
				wire,
				transform(t) {
					t.fixEnum('QueryReq', 'mode', {
						from: ['WRONG'],
						to: ['oldA'],
						reason: 'stale',
					})
				},
			}),
		).toThrow(/Enum fix QueryReq\.mode expects/)
	})
})

describe('P-0009 PR 2: 12-Site Round-Trip Oracle & Codec Laws', () => {
	test('every operation across all 12 sites passes transform determinism, codec laws, invariants, and Round-Trip Oracle', async () => {
		const siteDirs = readdirSync(SITES_DIR, { withFileTypes: true })
			.filter(
				(d) =>
					d.isDirectory() && existsSync(join(SITES_DIR, d.name, 'site.ts')),
			)
			.map((d) => join(SITES_DIR, d.name))
			.sort()

		expect(siteDirs).toHaveLength(12)

		let totalOps = 0
		let codecSites = 0
		for (const dir of siteDirs) {
			const siteMod = (await import(join(dir, 'site.ts'))) as {
				site: SiteDefinition
			}
			const runtimeMod = (await import(join(dir, 'runtime.ts'))) as {
				runtime: SiteRuntime
			}
			if (runtimeMod.runtime.codecs) {
				codecSites++
				for (const [name, codec] of Object.entries(runtimeMod.runtime.codecs)) {
					verifyCodecLaws(`${siteMod.site.lib}.${name}`, codec)
				}
			}
			// generateSiteFromDir runs compileWireWithTransform (determinism) +
			// assertFullCoverage + verifyContractInvariants (Round-Trip Oracle).
			const result = await generateSiteFromDir(dir, { quiet: true })
			totalOps += result.operationsCount
		}

		expect(codecSites).toBe(5) // bing, google-ads, google-analytics, google-searchconsole, meta-graph
		expect(totalOps).toBe(7670)
	}, 60_000)
})
