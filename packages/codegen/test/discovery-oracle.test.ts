// Discovery/execute ABI oracle over the generated site catalogs (P-0007 §6.1):
// - `renderTs` across typical ops, `posthog/query/create#params` 12 KB BFS stop
//   + `remaining`, and `ahrefs#SiteAuditPageExplorerResponse` `spilledSingleDecl`
// - `resolveContract(['meta/graph/tasks/insightsReport'])` composite task closure
// - `./discovery` views + reverse-lookup indexes, `./execute` `resolveRaw`
// - `./runtime` zero-catalog purity across all 12 sites
// The generated-Valibot vs compact-interpreter differential lives in
// packages/tap/test/oracle-3.test.ts.
import {
	type CompactDiscoveryCatalog,
	decodeDiscoveryCatalog,
	DISCOVERY_ABI_VERSION,
	encodeDiscoveryCatalog,
	EXECUTE_ABI_VERSION,
	type SiteDiscoveryModule,
	type SiteExecuteModule,
	type TapManifest,
} from '@celados/tap-core'
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const SITES_DIR = resolve(import.meta.dir, '../../../sites')

const ALL_SITE_DIRS = readdirSync(SITES_DIR, { withFileTypes: true })
	.filter(
		(d) => d.isDirectory() && existsSync(join(SITES_DIR, d.name, 'site.ts')),
	)
	.map((d) => d.name)
	.sort()

describe('renderTs kernel, ./discovery views, resolveContract & ./execute ABI', () => {
	test('renderTs covers typical ops, posthog/query/create 12 KB BFS stop, and ahrefs 24 KB spilledSingleDecl', async () => {
		const posthogDisc = (await import(
			join(SITES_DIR, 'posthog/gen/discovery.ts')
		)) as SiteDiscoveryModule
		expect(posthogDisc.discoveryAbiVersion).toBe(DISCOVERY_ABI_VERSION)

		// Typical operation default view (params depth=2 + top-level response summary + dN(Mt))
		const alertsDef = posthogDisc.renderTs('posthog/alerts/create')
		expect(alertsDef.spilledSingleDecl).toBe(false)
		expect(alertsDef.bytes).toBeLessThanOrEqual(10 * 1024)
		expect(alertsDef.text).toContain('// posthog/alerts/create · w')
		expect(alertsDef.text).toContain('type Params = {')
		expect(alertsDef.text).toContain('type Response = {')
		expect(alertsDef.text).toContain('tap peek posthog/alerts/create#response')

		// Fixed slots #params & #response
		const alertsParams = posthogDisc.renderTs('posthog/alerts/create#params', {
			depth: 3,
		})
		expect(alertsParams.spilledSingleDecl).toBe(false)
		expect(alertsParams.text).toContain('// posthog/alerts/create#params · w')
		expect(alertsParams.text).toContain('type Params = {')

		const alertsResp = posthogDisc.renderTs('posthog/alerts/create#response', {
			depth: 1,
		})
		expect(alertsResp.spilledSingleDecl).toBe(false)
		expect(alertsResp.text).toContain('// posthog/alerts/create#response · w')
		expect(alertsResp.text).toContain('type Response =')

		// Named type anchor <site>#<Type>
		const hogql = posthogDisc.renderTs('posthog#HogQLQuery', { depth: 1 })
		expect(hogql.spilledSingleDecl).toBe(false)
		expect(hogql.text).toContain('// posthog#HogQLQuery')
		expect(hogql.text).toContain('type HogQLQuery =')

		// Story 2a: posthog/query/create#params at depth=3 hits 12 KB BFS budget cleanly
		const giantQuery = posthogDisc.renderTs('posthog/query/create#params', {
			depth: 3,
		})
		expect(giantQuery.spilledSingleDecl).toBe(false)
		expect(giantQuery.budgetBytes).toBe(12 * 1024)
		expect(giantQuery.bytes).toBeLessThanOrEqual(12 * 1024)
		expect(giantQuery.remaining.length).toBeGreaterThan(500)
		expect(giantQuery.totalTypes).toBeGreaterThan(600)
		expect(giantQuery.remaining.every((r) => r.startsWith('posthog#'))).toBe(
			true,
		)
		// Full transitive closure for posthog/query/create spans ~950+ named types.
		const giantContract = posthogDisc.resolveContract(['posthog/query/create'])
		expect(Object.keys(giantContract.namedSchemas).length).toBeGreaterThan(800)
		// Never cuts a declaration in half: every emitted block is balanced.
		expect(
			giantQuery.text.trimEnd().endsWith('}') ||
				giantQuery.text.trimEnd().endsWith("'"),
		).toBe(true)

		// Story 2b: ahrefs#SiteAuditPageExplorerResponse (>24 KB single decl) spills cleanly without looping
		const ahrefsDisc = (await import(
			join(SITES_DIR, 'ahrefs/gen/discovery.ts')
		)) as SiteDiscoveryModule
		const spilled = ahrefsDisc.renderTs(
			'ahrefs#SiteAuditPageExplorerResponse',
			{ depth: 2 },
		)
		expect(spilled.spilledSingleDecl).toBe(true)
		expect(spilled.bytes).toBeGreaterThan(12 * 1024)
		expect(spilled.remaining).toEqual([])
		expect(spilled.text).toContain('type SiteAuditPageExplorerResponse = {')
		expect(spilled.text.trimEnd().endsWith('}')).toBe(true)
		expect(spilled.remaining).not.toContain(
			'ahrefs#SiteAuditPageExplorerResponse',
		)

		// P2-8: tight budgets never exceed budgetBytes unless spilledSingleDecl is true
		for (const budget of [992, 950, 900, 1024, 1100]) {
			const tight = posthogDisc.renderTs('posthog/alerts/list', {
				budgetBytes: budget,
			})
			expect(
				tight.spilledSingleDecl || tight.bytes <= budget,
				`budget=${budget}, bytes=${tight.bytes}, spilled=${tight.spilledSingleDecl}`,
			).toBe(true)
		}

		// P1-1: google/workspace/drive/channelsStop params keeps additionalProperties: string (not false)
		const gwsDisc = (await import(
			join(SITES_DIR, 'google-workspace/gen/discovery.ts')
		)) as SiteDiscoveryModule
		const stopContract = gwsDisc.resolveContract([
			'google/workspace/drive/channelsStop',
		])
		const stopParams = stopContract.operations[0]!.params.find(
			(p) => p.name === 'params',
		)
		expect(stopParams?.schema).toMatchObject({
			kind: 'object',
			additionalProperties: { kind: 'string' },
		})
		const stopRendered = gwsDisc.renderTs('google/workspace/drive/channelsStop')
		expect(stopRendered.text).toContain('params?: { [key: string]: string }')
		expect(stopRendered.text).not.toContain('params?: Record<string, never>')
	})

	test('resolveContract & renderTs/views for Meta paged ops and insightsReport preserve MetaPaging and real runtime shapes (P1-2, P1-3)', async () => {
		const metaDisc = (await import(
			join(SITES_DIR, 'meta-graph/gen/discovery.ts')
		)) as SiteDiscoveryModule

		// P1-2: resolveContract on Meta paginated op AND insightsReport both include MetaPaging
		for (const target of [
			'meta/graph/adAccount/getCampaigns',
			'meta/graph/tasks/insightsReport',
		]) {
			const res = metaDisc.resolveContract([target])
			expect(res.unmatchedTargets).toEqual([])
			expect(
				res.extraTypeDeclarations.some((d) => d.includes('MetaPage')),
			).toBe(true)
			expect(res.namedSchemas['MetaPaging']).toBeDefined()
		}

		const resolved = metaDisc.resolveContract([
			'meta/graph/tasks/insightsReport',
		])
		expect(resolved.unmatchedTargets).toEqual([])
		expect(resolved.operations).toEqual([])
		expect(resolved.tasks).toHaveLength(1)
		expect(resolved.tasks[0]).toMatchObject({
			id: 'meta/graph/tasks/insightsReport',
			effect: 'read',
			billable: false,
			submitOp: 'meta/graph/adAccount/createInsights',
			pollOp: 'meta/graph/adReportRun/get',
			resultOp: 'meta/graph/adReportRun/getInsights',
			resultPagination: { itemsPath: 'data' },
		})
		expect(resolved.privateOperations.map((o) => o.id)).toEqual([
			'meta/graph/adAccount/createInsights',
			'meta/graph/adReportRun/get',
			'meta/graph/adReportRun/getInsights',
		])
		expect(Object.keys(resolved.namedSchemas).length).toBeGreaterThan(0)

		// P1-3: Meta paginated op default view, op_fields, and schema_edges reflect MetaPage envelope
		const campaignsDef = metaDisc.renderTs('meta/graph/adAccount/getCampaigns')
		expect(campaignsDef.text).toContain('Response: MetaPage<Campaign>')
		expect(campaignsDef.text).toContain('data: ReadonlyArray<Campaign>')
		expect(campaignsDef.text).toContain('paging?: MetaPaging')

		const metaViews = metaDisc.views()
		const campaignOutFields = [...metaViews.op_fields()]
			.filter(
				(f) =>
					f.path === 'meta/graph/adAccount/getCampaigns' && f.dir === 'out',
			)
			.map((f) => f.field)
		expect(campaignOutFields).toEqual(['data', 'paging', 'summary'])

		const metaEdges = [...metaViews.schema_edges()]
		expect(
			metaEdges.some(
				(e) =>
					e.from_ref === 'meta/graph/adAccount/getCampaigns' &&
					e.to_ref === 'meta/graph#MetaPaging',
			),
		).toBe(true)

		// P1-3: tasks/insightsReport default view, #response, op_fields, and schema_edges reflect { taskId, result: { items, pages, nextCursor?, truncated } }
		for (const ref of [
			'meta/graph/tasks/insightsReport',
			'meta/graph/tasks/insightsReport#response',
		]) {
			const rendered = metaDisc.renderTs(ref)
			expect(rendered.text).toContain('taskId: string')
			expect(rendered.text).toContain('items: ReadonlyArray<AdsInsights>')
			expect(rendered.text).toContain('pages: number')
			expect(rendered.text).toContain('truncated: boolean')
		}
		const taskOutFields = [...metaViews.op_fields()]
			.filter(
				(f) => f.path === 'meta/graph/tasks/insightsReport' && f.dir === 'out',
			)
			.map((f) => f.field)
		expect(taskOutFields).toEqual(['taskId', 'result'])
		expect(
			metaEdges.some(
				(e) =>
					e.from_ref === 'meta/graph/tasks/insightsReport' &&
					e.to_ref === 'meta/graph#AdsInsights',
			),
		).toBe(true)

		// Also verify glob target resolution & unmatched reporting.
		const globbed = metaDisc.resolveContract([
			'meta/graph/adAccount/*Insights',
			'meta/graph/nope/missing',
		])
		expect(globbed.operations.length).toBeGreaterThan(0)
		expect(globbed.unmatchedTargets).toEqual(['meta/graph/nope/missing'])
	})

	test('recursive schema depth is invariant to operation ordering (P2-5)', () => {
		const rawMeta = JSON.parse(
			readFileSync(
				join(SITES_DIR, 'meta-graph/gen/discovery-catalog.json'),
				'utf8',
			),
		) as CompactDiscoveryCatalog
		const decoded = decodeDiscoveryCatalog(rawMeta)

		const forward = decodeDiscoveryCatalog(encodeDiscoveryCatalog(decoded))
		const reversed = decodeDiscoveryCatalog(
			encodeDiscoveryCatalog({
				...decoded,
				operations: [...decoded.operations].reverse(),
			}),
		)

		for (const op of decoded.operations) {
			expect(reversed.complexities.get(op.id), op.id).toEqual(
				forward.complexities.get(op.id),
			)
		}
		expect(
			forward.complexities.get('meta/graph/ad/getAdrulesGoverned'),
		).toEqual(reversed.complexities.get('meta/graph/ad/getAdrulesGoverned'))
	})

	test('./discovery 4 standard views + internal reverse-lookup indexes & ./execute ABI across all 12 sites', async () => {
		let opsCount = 0
		for (const siteDirName of ALL_SITE_DIRS) {
			const siteDir = join(SITES_DIR, siteDirName)
			const manifest = JSON.parse(
				readFileSync(join(siteDir, 'gen/manifest.json'), 'utf8'),
			) as TapManifest
			expect(manifest.discoveryAbiVersion).toBe(DISCOVERY_ABI_VERSION)
			expect(manifest.executeAbiVersion).toBe(EXECUTE_ABI_VERSION)
			expect(manifest.contentHash).toMatch(/^[0-9a-f]{64}$/)

			// ./runtime is pure ESM with zero catalog dependency
			const runtimeSource = readFileSync(join(siteDir, 'runtime.ts'), 'utf8')
			expect(runtimeSource).not.toContain('catalog')
			expect(runtimeSource).not.toContain('valibot')

			const disc = (await import(
				join(siteDir, 'gen/discovery.ts')
			)) as SiteDiscoveryModule
			expect(disc.discoveryAbiVersion).toBe(DISCOVERY_ABI_VERSION)
			const v = disc.views()
			const ops = [...v.ops()]
			const realOps = ops.filter((o) => o.method !== 'TASK')
			opsCount += realOps.length

			if (manifest.flat) {
				expect(realOps.every((o) => o.domain === '')).toBe(true)
			}

			const exec = (await import(
				join(siteDir, 'gen/execute.ts')
			)) as SiteExecuteModule
			expect(exec.executeAbiVersion).toBe(EXECUTE_ABI_VERSION)
			expect(exec.listOperations().length).toBe(ops.length)
		}
		expect(opsCount).toBe(7670)

		// Verify reverse-lookup index finds BreakdownFilter.breakdown_limit -> posthog/query/create
		const posthogDisc = (await import(
			join(SITES_DIR, 'posthog/gen/discovery.ts')
		)) as SiteDiscoveryModule
		const pv = posthogDisc.views()
		const breakdownFields = [...pv.schema_fields()].filter(
			(r) =>
				r.ref === 'posthog#BreakdownFilter' && r.field === 'breakdown_limit',
		)
		expect(breakdownFields).toHaveLength(1)
		const edges = [...pv.schema_edges()]
		expect(edges.some((e) => e.to_ref === 'posthog#BreakdownFilter')).toBe(true)

		// Verify PostHog ./execute resolveRaw blocks GET-write routes on both US and EU origins
		const posthogExec = (await import(
			join(SITES_DIR, 'posthog/gen/execute.ts')
		)) as SiteExecuteModule
		for (const url of [
			'/api/projects/1/mcp_server_installations/authorize/',
			'https://us.posthog.com/api/projects/1/mcp_server_installations/authorize/',
			'https://eu.posthog.com/api/projects/1/mcp_server_installations/authorize/',
			'https://eu.posthog.com/api/projects/1/mcp_server_installations/%61uthorize/',
		]) {
			expect(posthogExec.resolveRaw(url, 'GET').opMeta.effect, url).toBe(
				'write',
			)
		}
		expect(
			posthogExec.resolveRaw(
				'https://eu.posthog.com/api/projects/1/alerts/',
				'GET',
			).opMeta.effect,
		).toBe('read')
	})
})
