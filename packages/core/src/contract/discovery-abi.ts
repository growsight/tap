import type { TapManifest } from '../manifest.ts'
import type {
	CompactDiscoveryCatalog,
	DecodedDiscoveryCatalog,
} from './compact.ts'
import type {
	CompositeTaskIR,
	OperationIR,
	ResolvedSiteContract,
	SchemaNode,
} from './ir.ts'
import type { RenderTsOptions, RenderTsResult } from './render-ts.ts'

import { DISCOVERY_ABI_VERSION } from '../manifest.ts'
import { decodeDiscoveryCatalog } from './compact.ts'
import {
	buildNamedDepthMap,
	collectAllTypeRefs,
	compileTargetGlob,
	computeParamsComplexity,
	computeResponseComplexity,
	computeSchemaComplexity,
	effectiveOperationResponseSchema,
	effectiveTaskResponseSchema,
	isGlobTarget,
	resolveSchemaThroughRefs,
} from './ir.ts'
import { renderTs } from './render-ts.ts'

export type OpsViewRow = {
	readonly path: string
	readonly site: string
	readonly domain: string
	readonly fn: string
	readonly effect: 'r' | 'w'
	readonly billable: 0 | 1
	readonly in_depth: number
	readonly in_types: number
	readonly out_depth: number
	readonly out_types: number
	readonly response_kind: 'json' | 'text' | 'binary'
	readonly method: string
	readonly endpoint: string
	readonly summary: string
}

export type OpFieldViewRow = {
	readonly path: string
	readonly dir: 'in' | 'out'
	readonly field: string
	readonly required: 0 | 1
	readonly type_name: string
}

export type SchemaViewRow = {
	readonly ref: string
	readonly site: string
	readonly name: string
	readonly kind: 'object' | 'enum' | 'union' | 'alias'
	readonly summary: string
}

export type NoteViewRow = {
	readonly scope: string
	readonly content: string
}

export type SchemaFieldIndexRow = {
	readonly ref: string
	readonly field: string
}

export type SchemaEdgeIndexRow = {
	readonly from_ref: string
	readonly to_ref: string
}

export type SiteDiscoveryViews = {
	readonly ops: () => Iterable<OpsViewRow>
	readonly op_fields: () => Iterable<OpFieldViewRow>
	readonly schemas: () => Iterable<SchemaViewRow>
	readonly notes: () => Iterable<NoteViewRow>
	readonly schema_fields: () => Iterable<SchemaFieldIndexRow>
	readonly schema_edges: () => Iterable<SchemaEdgeIndexRow>
}

export type SiteDiscoveryModule = {
	readonly discoveryAbiVersion: typeof DISCOVERY_ABI_VERSION
	/** Embedded build fingerprint from the compact discovery catalog (`fp`), matching `manifest.contentHash`. */
	readonly catalogFingerprint?: string
	readonly manifest: TapManifest
	readonly views: () => SiteDiscoveryViews
	readonly renderTs: (ref: string, opts?: RenderTsOptions) => RenderTsResult
	readonly resolveContract: (targets: readonly string[]) => ResolvedSiteContract
}

function fieldTypeName(site: string, node: SchemaNode): string {
	switch (node.kind) {
		case 'ref':
		case 'enumRef':
			return `${site}#${node.name}`
		case 'array':
			return `${fieldTypeName(site, node.items)}[]`
		case 'union': {
			const nonNull = node.variants.filter((v) => v.kind !== 'null')
			if (nonNull.length === 1 && nonNull.length < node.variants.length) {
				return `${fieldTypeName(site, nonNull[0]!)} | null`
			}
			return 'union'
		}
		case 'intersection':
			return 'intersection'
		case 'file':
			return 'TapFile'
		default:
			return node.kind
	}
}

function classifySchemaKind(
	node: SchemaNode,
): 'object' | 'enum' | 'union' | 'alias' {
	switch (node.kind) {
		case 'object':
			return 'object'
		case 'enum':
			return 'enum'
		case 'union':
			return 'union'
		default:
			return 'alias'
	}
}

function buildViews(catalog: DecodedDiscoveryCatalog): SiteDiscoveryViews {
	const site = catalog.lib
	const opById = new Map(catalog.operations.map((o) => [o.id, o]))

	function* ops(): Generator<OpsViewRow> {
		let namedDepthMap: Map<string, number> | undefined
		const depths = () =>
			(namedDepthMap ??= buildNamedDepthMap(catalog.namedSchemas))

		for (const op of catalog.operations) {
			const c = catalog.complexities.get(op.id)
			const inC = c
				? { depth: c.inDepth, types: c.inTypes }
				: computeParamsComplexity(
						op.params,
						catalog.namedSchemas,
						catalog.namedEnums,
						depths(),
					)
			const outC = c
				? { depth: c.outDepth, types: c.outTypes }
				: computeResponseComplexity(
						op,
						catalog.namedSchemas,
						catalog.namedEnums,
						depths(),
					)
			yield {
				path: op.id,
				site,
				domain: catalog.flat ? '' : op.domain,
				fn: op.fn,
				effect: op.effect === 'write' ? 'w' : 'r',
				billable: op.billable ? 1 : 0,
				in_depth: inC.depth,
				in_types: inC.types,
				out_depth: outC.depth,
				out_types: outC.types,
				response_kind: op.responseKind ?? 'json',
				method: op.method,
				endpoint: op.path,
				summary: op.summary ?? '',
			}
		}
		for (const task of catalog.tasks ?? []) {
			const submitOp = opById.get(task.submitOp)
			const inC = submitOp
				? computeParamsComplexity(
						submitOp.params,
						catalog.namedSchemas,
						catalog.namedEnums,
						depths(),
					)
				: { depth: 0, types: 0 }
			const taskRespSchema = effectiveTaskResponseSchema(
				task,
				opById,
				catalog.namedSchemas,
			)
			const outC = computeSchemaComplexity(
				taskRespSchema,
				catalog.namedSchemas,
				catalog.namedEnums,
				depths(),
			)
			yield {
				path: task.id,
				site,
				domain: task.domain,
				fn: task.fn,
				effect: task.effect === 'write' ? 'w' : 'r',
				billable: task.billable ? 1 : 0,
				in_depth: inC.depth,
				in_types: inC.types,
				out_depth: outC.depth,
				out_types: outC.types,
				response_kind: 'json',
				method: 'TASK',
				endpoint: submitOp?.path ?? '',
				summary: task.summary ?? '',
			}
		}
	}

	function* op_fields(): Generator<OpFieldViewRow> {
		const emitOpFields = function* (
			path: string,
			op: OperationIR,
		): Generator<OpFieldViewRow> {
			for (const p of op.params) {
				yield {
					path,
					dir: 'in',
					field: p.name,
					required: p.required ? 1 : 0,
					type_name: fieldTypeName(site, p.schema),
				}
			}
			const effectiveResp = effectiveOperationResponseSchema(
				op,
				catalog.namedSchemas,
			)
			const respNode = resolveSchemaThroughRefs(
				effectiveResp,
				catalog.namedSchemas,
			)
			if (respNode && respNode.kind === 'object') {
				for (const prop of respNode.properties) {
					yield {
						path,
						dir: 'out',
						field: prop.name,
						required: prop.required ? 1 : 0,
						type_name: fieldTypeName(site, prop.schema),
					}
				}
			}
		}

		for (const op of catalog.operations) {
			yield* emitOpFields(op.id, op)
		}
		for (const task of catalog.tasks ?? []) {
			const submitOp = opById.get(task.submitOp)
			if (submitOp) {
				for (const p of submitOp.params) {
					yield {
						path: task.id,
						dir: 'in',
						field: p.name,
						required: p.required ? 1 : 0,
						type_name: fieldTypeName(site, p.schema),
					}
				}
			}
			const taskResp = effectiveTaskResponseSchema(
				task,
				opById,
				catalog.namedSchemas,
			)
			if (taskResp.kind === 'object') {
				for (const prop of taskResp.properties) {
					yield {
						path: task.id,
						dir: 'out',
						field: prop.name,
						required: prop.required ? 1 : 0,
						type_name: fieldTypeName(site, prop.schema),
					}
				}
			}
		}
	}

	function* schemas(): Generator<SchemaViewRow> {
		for (const [name, node] of Object.entries(catalog.namedSchemas)) {
			const summary =
				'description' in node && typeof node.description === 'string'
					? node.description
					: ''
			yield {
				ref: `${site}#${name}`,
				site,
				name,
				kind: classifySchemaKind(node),
				summary,
			}
		}
		for (const name of Object.keys(catalog.namedEnums ?? {})) {
			yield {
				ref: `${site}#${name}`,
				site,
				name,
				kind: 'enum',
				summary: '',
			}
		}
	}

	function* notes(): Generator<NoteViewRow> {
		for (const note of catalog.notes ?? []) {
			yield { scope: note.scope, content: note.content }
		}
	}

	function* schema_fields(): Generator<SchemaFieldIndexRow> {
		for (const [name, node] of Object.entries(catalog.namedSchemas)) {
			if (node.kind !== 'object') continue
			const ref = `${site}#${name}`
			for (const prop of node.properties) {
				yield { ref, field: prop.name }
			}
		}
	}

	function* schema_edges(): Generator<SchemaEdgeIndexRow> {
		const knownTypes = new Set([
			...Object.keys(catalog.namedSchemas),
			...Object.keys(catalog.namedEnums ?? {}),
		])
		const emitEdges = function* (
			fromRef: string,
			refs: ReadonlySet<string>,
		): Generator<SchemaEdgeIndexRow> {
			for (const target of refs) {
				if (!knownTypes.has(target)) continue
				yield { from_ref: fromRef, to_ref: `${site}#${target}` }
			}
		}

		for (const op of catalog.operations) {
			const named = new Set<string>()
			const enums = new Set<string>()
			for (const p of op.params) collectAllTypeRefs(p.schema, named, enums)
			collectAllTypeRefs(
				effectiveOperationResponseSchema(op, catalog.namedSchemas),
				named,
				enums,
			)
			if (op.fieldNarrowing) {
				named.add(op.fieldNarrowing.modelName)
				enums.add(op.fieldNarrowing.fieldTypeName)
			}
			const combined = new Set([...named, ...enums])
			yield* emitEdges(op.id, combined)
		}

		for (const task of catalog.tasks ?? []) {
			const submitOp = opById.get(task.submitOp)
			const named = new Set<string>()
			const enums = new Set<string>()
			if (submitOp) {
				for (const p of submitOp.params)
					collectAllTypeRefs(p.schema, named, enums)
			}
			collectAllTypeRefs(
				effectiveTaskResponseSchema(task, opById, catalog.namedSchemas),
				named,
				enums,
			)
			yield* emitEdges(task.id, new Set([...named, ...enums]))
		}

		for (const [name, node] of Object.entries(catalog.namedSchemas)) {
			const named = new Set<string>()
			const enums = new Set<string>()
			collectAllTypeRefs(node, named, enums)
			yield* emitEdges(`${site}#${name}`, new Set([...named, ...enums]))
		}
	}

	return { ops, op_fields, schemas, notes, schema_fields, schema_edges }
}

function resolveSiteContract(
	catalog: DecodedDiscoveryCatalog,
	targets: readonly string[],
): ResolvedSiteContract {
	const opById = new Map(catalog.operations.map((o) => [o.id, o]))
	const taskById = new Map((catalog.tasks ?? []).map((t) => [t.id, t]))

	const selectedOpIds = new Set<string>()
	const selectedTaskIds = new Set<string>()
	const unmatchedTargets: string[] = []

	for (const target of targets) {
		if (!isGlobTarget(target)) {
			if (opById.has(target)) {
				selectedOpIds.add(target)
			} else if (taskById.has(target)) {
				selectedTaskIds.add(target)
			} else {
				unmatchedTargets.push(target)
			}
			continue
		}
		const re = compileTargetGlob(target)
		let matched = false
		for (const op of catalog.operations) {
			if (re.test(op.id)) {
				selectedOpIds.add(op.id)
				matched = true
			}
		}
		for (const task of catalog.tasks ?? []) {
			if (re.test(task.id)) {
				selectedTaskIds.add(task.id)
				matched = true
			}
		}
		if (!matched) unmatchedTargets.push(target)
	}

	const operations: OperationIR[] = [...selectedOpIds]
		.sort()
		.map((id) => opById.get(id)!)
	const tasks: CompositeTaskIR[] = [...selectedTaskIds]
		.sort()
		.map((id) => taskById.get(id)!)

	// Include private sub-operation execution closure for every selected composite task.
	const privateOpIds = new Set<string>()
	for (const task of tasks) {
		for (const subId of [
			task.submitOp,
			task.pollOp,
			...(task.resultOp ? [task.resultOp] : []),
		]) {
			if (!selectedOpIds.has(subId) && opById.has(subId)) {
				privateOpIds.add(subId)
			}
		}
	}
	const privateOperations: OperationIR[] = [...privateOpIds]
		.sort()
		.map((id) => opById.get(id)!)

	// Compute minimal transitive schema + enum closure for selected + private ops.
	const reachableSchemas = new Set<string>()
	const reachableEnums = new Set<string>()
	const queue: string[] = []
	let needsMetaPage = false

	const seedFromOp = (op: OperationIR) => {
		const named = new Set<string>()
		const enums = new Set<string>()
		for (const p of op.params) collectAllTypeRefs(p.schema, named, enums)
		collectAllTypeRefs(op.response, named, enums)
		if (op.fieldNarrowing) {
			named.add(op.fieldNarrowing.modelName)
			enums.add(op.fieldNarrowing.fieldTypeName)
			if (op.fieldNarrowing.wrapInPage) needsMetaPage = true
		}
		for (const n of named) {
			if (n in catalog.namedSchemas && !reachableSchemas.has(n)) {
				reachableSchemas.add(n)
				queue.push(n)
			}
		}
		for (const e of enums) reachableEnums.add(e)
	}

	for (const op of operations) seedFromOp(op)
	for (const op of privateOperations) seedFromOp(op)

	const extraTypeDeclarations = (catalog.extraTypeDeclarations ?? []).filter(
		(decl) => needsMetaPage || !decl.includes('MetaPage'),
	)
	// Seed any named schema/enum referenced inside included extra type
	// declarations (e.g., `MetaPage<T>` referencing `MetaPaging`).
	for (const decl of extraTypeDeclarations) {
		for (const match of decl.matchAll(/\b[A-Z][A-Za-z0-9_]*\b/g)) {
			const ident = match[0]
			if (ident in catalog.namedSchemas && !reachableSchemas.has(ident)) {
				reachableSchemas.add(ident)
				queue.push(ident)
			}
			if (
				(catalog.namedEnums && ident in catalog.namedEnums) ||
				(catalog.sharedEnums && ident in catalog.sharedEnums)
			) {
				reachableEnums.add(ident)
			}
		}
	}

	while (queue.length > 0) {
		const name = queue.pop()!
		const schema = catalog.namedSchemas[name]!
		const named = new Set<string>()
		const enums = new Set<string>()
		collectAllTypeRefs(schema, named, enums)
		for (const n of named) {
			if (n in catalog.namedSchemas && !reachableSchemas.has(n)) {
				reachableSchemas.add(n)
				queue.push(n)
			}
		}
		for (const e of enums) reachableEnums.add(e)
	}

	const namedSchemas: Record<string, SchemaNode> = {}
	for (const name of [...reachableSchemas].sort()) {
		namedSchemas[name] = catalog.namedSchemas[name]!
	}

	const namedEnums: Record<string, readonly (string | number | boolean)[]> = {}
	for (const name of [...reachableEnums].sort()) {
		const values = catalog.namedEnums?.[name] ?? catalog.sharedEnums?.[name]
		if (values) namedEnums[name] = values
	}

	return {
		lib: catalog.lib,
		version: catalog.version,
		baseUrl: catalog.baseUrl,
		...(catalog.flat ? { flat: true } : {}),
		unmatchedTargets,
		operations,
		tasks,
		privateOperations,
		namedSchemas,
		namedEnums,
		extraTypeDeclarations,
	}
}

export function createSiteDiscovery(
	compact: CompactDiscoveryCatalog,
	manifest: TapManifest,
): SiteDiscoveryModule {
	let decoded: DecodedDiscoveryCatalog | undefined
	const getCatalog = (): DecodedDiscoveryCatalog =>
		(decoded ??= decodeDiscoveryCatalog(compact))

	return {
		discoveryAbiVersion: DISCOVERY_ABI_VERSION,
		...(compact.fp ? { catalogFingerprint: compact.fp } : {}),
		manifest,
		views: () => buildViews(getCatalog()),
		renderTs: (ref, opts) => renderTs(getCatalog(), ref, opts),
		resolveContract: (targets) => resolveSiteContract(getCatalog(), targets),
	}
}
