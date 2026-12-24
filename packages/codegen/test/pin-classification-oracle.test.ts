// P-0009 PR 3A: Closed 4-Way Pin Classification, Manifest Split, Exhaustiveness
// Gate, and `tap peek` Pin Annotation Oracle.
import {
	decodeDiscoveryCatalog,
	prefixCodec,
	renderTs,
	type CompactDiscoveryCatalog,
	type TapManifest,
	type WireContract,
} from '@celados/tap-core'
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { verifyContractInvariants } from '../src/oracle.ts'
import { compileWireWithTransform } from '../src/transform.ts'

const SITES_DIR = resolve(import.meta.dir, '../../../sites')

function makeSampleWire(): WireContract {
	return {
		format: 'openapi',
		baseUrl: 'https://api.example.test/v1',
		namedSchemas: {},
		operations: [
			{
				id: 'acme/items/get',
				domain: 'items',
				fn: 'get',
				method: 'GET',
				path: '/projects/{projectId}/items/{id}',
				effect: 'read',
				billable: false,
				params: [
					{
						name: 'projectId',
						in: 'path',
						required: true,
						schema: { kind: 'string' },
					},
					{
						name: 'id',
						in: 'path',
						required: true,
						schema: { kind: 'string' },
					},
				],
				response: { kind: 'unknown' },
				source: 'spec.json#GET /projects/{projectId}/items/{id}',
			},
			{
				id: 'acme/resources/get',
				domain: 'resources',
				fn: 'get',
				method: 'GET',
				path: '/{+name}',
				flatPath: '/projects/{projectsId}/resources/{resourcesId}',
				effect: 'read',
				billable: false,
				params: [
					{
						name: 'name',
						in: 'path',
						required: true,
						schema: { kind: 'string' },
					},
				],
				response: { kind: 'unknown' },
				source: 'spec.json#GET /{+name}',
			},
			{
				id: 'acme/org/delete',
				domain: 'org',
				fn: 'delete',
				method: 'DELETE',
				path: '/org',
				effect: 'write',
				billable: false,
				params: [],
				response: { kind: 'unknown' },
				source: 'spec.json#DELETE /org',
			},
			{
				id: 'acme/me/get',
				domain: 'me',
				fn: 'get',
				method: 'GET',
				path: '/me',
				effect: 'read',
				billable: false,
				params: [],
				response: { kind: 'unknown' },
				source: 'spec.json#GET /me',
			},
		],
	}
}

describe('P-0009 PR 3A: Manifest split & 7-site closed pin classification', () => {
	test('all 12 site manifests use pins/options/optionalCredentials with zero legacy scope fields', () => {
		const siteDirs = readdirSync(SITES_DIR, { withFileTypes: true })
			.filter(
				(d) =>
					d.isDirectory() && existsSync(join(SITES_DIR, d.name, 'site.ts')),
			)
			.map((d) => d.name)
			.sort()
		expect(siteDirs).toHaveLength(12)

		const manifests = new Map<string, TapManifest>()
		for (const dir of siteDirs) {
			const raw = JSON.parse(
				readFileSync(join(SITES_DIR, dir, 'gen/manifest.json'), 'utf8'),
			) as Record<string, unknown>
			expect(raw['scope']).toBeUndefined()
			manifests.set(String(raw['lib']), raw as unknown as TapManifest)
		}

		// Dead shell scopes removed completely.
		for (const lib of ['ahrefs', 'dataforseo', 'hubspot']) {
			expect(manifests.get(lib)?.pins).toBeUndefined()
			expect(manifests.get(lib)?.options).toBeUndefined()
		}

		// Optional credentials declared on pagespeed.
		expect(manifests.get('pagespeed')?.optionalCredentials).toEqual(['apiKey'])

		// Exact options split (P-0008 §2.2).
		expect(manifests.get('posthog')?.options).toEqual({
			region: {
				description: expect.any(String),
				on: 'account',
				default: 'us',
				values: ['us', 'eu'],
			},
		})
		expect(manifests.get('google/ads')?.options).toEqual({
			loginCustomerId: {
				description: expect.any(String),
				on: 'binding',
				codec: 'adsCustomer',
			},
		})
		expect(manifests.get('google/workspace')?.options).toEqual({
			subject: {
				description: expect.any(String),
				on: 'binding',
			},
		})
	})

	test('all 7 pinned sites classify operations cleanly with exact closed counts', () => {
		const expected: Record<
			string,
			Record<
				string,
				{
					direct: number
					template: number
					blocked: number
					unscoped: number
				}
			>
		> = {
			bing: {
				siteUrl: { direct: 58, template: 0, blocked: 0, unscoped: 4 },
			},
			'google-ads': {
				customerId: { direct: 142, template: 22, blocked: 0, unscoped: 13 },
			},
			'google-analytics': {
				property: { direct: 103, template: 114, blocked: 27, unscoped: 4 },
			},
			'google-play': {
				packageName: { direct: 139, template: 5, blocked: 5, unscoped: 0 },
			},
			'google-searchconsole': {
				siteUrl: { direct: 9, template: 0, blocked: 0, unscoped: 2 },
			},
			'meta-graph': {
				adAccountId: { direct: 115, template: 0, blocked: 0, unscoped: 1452 },
				pixelId: { direct: 1, template: 0, blocked: 0, unscoped: 1566 },
			},
			posthog: {
				projectId: { direct: 2779, template: 0, blocked: 281, unscoped: 5 },
			},
		}

		for (const [dir, pinExpectations] of Object.entries(expected)) {
			const catalog = decodeDiscoveryCatalog(
				JSON.parse(
					readFileSync(
						join(SITES_DIR, dir, 'gen/discovery-catalog.json'),
						'utf8',
					),
				) as CompactDiscoveryCatalog,
			)
			for (const [pinKey, counts] of Object.entries(pinExpectations)) {
				let direct = 0
				let template = 0
				let blocked = 0
				let unscoped = 0
				for (const op of catalog.operations) {
					const pinParams =
						op.lens?.params.filter((p) => p.pin?.key === pinKey) ?? []
					const isDirect = pinParams.some((p) => p.pin?.kind === 'direct')
					const isTemplate = pinParams.some((p) => p.pin?.kind === 'template')
					const isBlocked = Boolean(op.lens?.blockedByPins?.includes(pinKey))
					// No operation may be both bound and blocked for the same pin.
					expect(isBlocked && (isDirect || isTemplate), op.id).toBe(false)
					if (isDirect) direct++
					else if (isTemplate) template++
					else if (isBlocked) blocked++
					else unscoped++
				}
				expect(
					{ direct, template, blocked, unscoped },
					`${dir}.${pinKey}`,
				).toEqual(counts)
			}
		}
	})
})

describe('P-0009 §5.7 #6: Codegen exhaustiveness & staleness gates', () => {
	const projCodec = prefixCodec('projects/', /^\d+$/, ['42'], {
		name: 'project',
	})

	test('fails codegen when unpinned="require-explicit" has an unclassified operation', () => {
		const wire = makeSampleWire()
		const compiled = compileWireWithTransform({
			lib: 'acme',
			wire,
			transform(t) {
				t.param('items/get', 'projectId', {
					codec: 'project',
					pin: 'projectId',
				})
				t.pinTemplate('resources/get', 'name', {
					pin: 'projectId',
					template: 'projects/{pin}/**',
				})
				t.blockWhenPinned('projectId', 'org/delete')
				// Intentionally omit `me/get`!
			},
		})

		expect(() =>
			verifyContractInvariants({
				lib: 'acme',
				wire: compiled.wire,
				surface: compiled.parsed,
				codecs: { project: projCodec },
				pins: {
					projectId: {
						description: 'Project',
						codec: 'project',
						unpinned: 'require-explicit',
					},
				},
				unscopedByPin: compiled.unscopedByPin,
			}),
		).toThrow(/unclassified operation.*acme\/me\/get/)
	})

	test('passes codegen when every operation is classified into direct/template/blocked/unscoped', () => {
		const wire = makeSampleWire()
		const compiled = compileWireWithTransform({
			lib: 'acme',
			wire,
			transform(t) {
				t.param('items/get', 'projectId', {
					codec: 'project',
					pin: 'projectId',
				})
				t.pinTemplate('resources/get', 'name', {
					pin: 'projectId',
					template: 'projects/{pin}/**',
				})
				t.blockWhenPinned('projectId', 'org/delete')
				t.unscoped('projectId', 'me/get')
			},
		})

		const summary = verifyContractInvariants({
			lib: 'acme',
			wire: compiled.wire,
			surface: compiled.parsed,
			codecs: { project: projCodec },
			pins: {
				projectId: {
					description: 'Project',
					codec: 'project',
					unpinned: 'require-explicit',
				},
			},
			unscopedByPin: compiled.unscopedByPin,
		})
		expect(summary.operationsChecked).toBe(4)
	})

	test('fails codegen on stale pin with 0 direct or template bindings', () => {
		const wire = makeSampleWire()
		const compiled = compileWireWithTransform({
			lib: 'acme',
			wire,
			transform(t) {
				t.blockWhenPinned('projectId', 'org/delete')
				t.unscoped('projectId', ['items/get', 'resources/get', 'me/get'])
			},
		})

		expect(() =>
			verifyContractInvariants({
				lib: 'acme',
				wire: compiled.wire,
				surface: compiled.parsed,
				pins: {
					projectId: {
						description: 'Stale pin',
						unpinned: 'require-explicit',
					},
				},
				unscopedByPin: compiled.unscopedByPin,
			}),
		).toThrow(/Stale pin "projectId"/)
	})

	test('fails codegen on conflicting classifications (bound + blocked, bound + unscoped, blocked + unscoped)', () => {
		const wire = makeSampleWire()
		const compiled = compileWireWithTransform({
			lib: 'acme',
			wire,
			transform(t) {
				t.param('items/get', 'projectId', { pin: 'projectId' })
				t.blockWhenPinned('projectId', 'items/get')
			},
		})

		expect(() =>
			verifyContractInvariants({
				lib: 'acme',
				wire: compiled.wire,
				surface: compiled.parsed,
				pins: {
					projectId: { description: 'Project', unpinned: 'allow' },
				},
				unscopedByPin: compiled.unscopedByPin,
			}),
		).toThrow(/conflicting pin classifications/)
	})

	test('enforces selector >= 1 and invalid pin template rejection in transform(t)', () => {
		const wire = makeSampleWire()

		expect(() =>
			compileWireWithTransform({
				lib: 'acme',
				wire,
				transform(t) {
					t.pinTemplate('resources/get', 'name', {
						pin: 'projectId',
						template: 'projects/no-placeholder/**',
					})
				},
			}),
		).toThrow(/Invalid pin template/)

		expect(() =>
			compileWireWithTransform({
				lib: 'acme',
				wire,
				transform(t) {
					t.blockWhenPinned('projectId', 'nonexistent/*')
				},
			}),
		).toThrow(/matched 0 operations/)

		expect(() =>
			compileWireWithTransform({
				lib: 'acme',
				wire,
				transform(t) {
					t.blockWhenPinned('projectId', 'org/*', {
						except: ['org/missing'],
					})
				},
			}),
		).toThrow(/except pattern "org\/missing" matched 0 operations/)

		expect(() =>
			compileWireWithTransform({
				lib: 'acme',
				wire,
				transform(t) {
					t.unscoped('projectId', 'missing/*')
				},
			}),
		).toThrow(/matched 0 operations/)
	})
})

describe('P-0009 PR 3A: tap peek (renderTs) pin annotations', () => {
	function loadCatalog(dir: string) {
		return decodeDiscoveryCatalog(
			JSON.parse(
				readFileSync(
					join(SITES_DIR, dir, 'gen/discovery-catalog.json'),
					'utf8',
				),
			) as CompactDiscoveryCatalog,
		)
	}

	test('annotates direct and template pin parameters in renderTs output', () => {
		const ga = loadCatalog('google-analytics')
		expect(
			renderTs(ga, 'google/analytics/data/runReport#params').text,
		).toContain(
			'// pin google/analytics.property (auto-filled when project pins one value)',
		)
		expect(
			renderTs(ga, 'google/analytics/data/getMetadata#params').text,
		).toContain(
			'// pin google/analytics.property (auto-filled when project pins one value)',
		)
		expect(
			renderTs(ga, 'google/analytics/admin/propertiesDataStreamsGet#params')
				.text,
		).toContain(
			'// pin google/analytics.property (checked against project pin)',
		)

		const ads = loadCatalog('google-ads')
		expect(
			renderTs(ads, 'google/ads/customers/googleAdsSearch#params').text,
		).toContain(
			'// pin google/ads.customerId (auto-filled when project pins one value)',
		)
		expect(
			renderTs(ads, 'google/ads/customers/experimentsPromoteExperiment#params')
				.text,
		).toContain('// pin google/ads.customerId (checked against project pin)')

		const play = loadCatalog('google-play')
		expect(renderTs(play, 'google/play/grants/delete#params').text).toContain(
			'// pin google/play.packageName (checked against project pin)',
		)

		const meta = loadCatalog('meta-graph')
		expect(
			renderTs(meta, 'meta/graph/tasks/insightsReport#params').text,
		).toContain(
			'// pin meta/graph.adAccountId (auto-filled when project pins one value)',
		)
	})
})
