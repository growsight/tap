import type {
	OperationDef,
	OperationEffect,
	OperationRef,
	ParamLocation,
	RequestBody,
	TaskDef,
} from '../manifest.ts'
import type { OperationLens } from './lens.ts'

export type ObjectPropertyIR = {
	name: string
	schema: SchemaNode
	required: boolean
	description?: string
}

export type SchemaNode =
	| { kind: 'string'; format?: string; description?: string }
	| {
			kind: 'number'
			integer?: boolean
			minimum?: number
			maximum?: number
			description?: string
	  }
	| { kind: 'boolean'; description?: string }
	| { kind: 'null' }
	| { kind: 'unknown'; description?: string }
	| {
			kind: 'enum'
			values: readonly (string | number | boolean)[]
			description?: string
	  }
	| { kind: 'array'; items: SchemaNode; description?: string }
	| {
			kind: 'object'
			properties: readonly ObjectPropertyIR[]
			additionalProperties?: boolean | SchemaNode
			description?: string
	  }
	| { kind: 'union'; variants: readonly SchemaNode[]; description?: string }
	| {
			kind: 'intersection'
			members: readonly SchemaNode[]
			description?: string
	  }
	| { kind: 'ref'; name: string; description?: string }
	| { kind: 'enumRef'; name: string; description?: string }
	// File content: `file(path)` in the REPL, Blob / Uint8Array in code.
	| { kind: 'file'; description?: string }

export type ParamIR = {
	name: string
	in: ParamLocation
	required: boolean
	schema: SchemaNode
	description?: string
	serializeArray?: 'comma' | 'repeat' | 'json'
}

export type FieldNarrowingIR = {
	modelName: string
	fieldTypeName: string
	wrapInPage?: boolean
}

export type OperationIR = {
	id: OperationRef
	domain: string
	fn: string
	method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
	path: string
	flatPath?: string
	baseUrl?: string
	effect: OperationEffect
	billable: boolean
	costHint?: string
	summary?: string
	params: readonly ParamIR[]
	response: SchemaNode
	fieldNarrowing?: FieldNarrowingIR
	bodyRoot?: boolean
	bodyWrap?: 'array'
	// Absent: JSON body.
	body?: RequestBody
	// Absent: JSON response.
	responseKind?: NonNullable<OperationDef['response']>
	mediaDownload?: OperationDef['mediaDownload']
	deprecated?: boolean
	// Stable identity of the operation in its source contract (for coverage
	// and exclusions): `METHOD /path` (OpenAPI), the Discovery method id, or
	// `Node METHOD endpoint` (Meta).
	source: string
	// Second operation generated from the same source method (Discovery
	// methods that answer JSON metadata or the bytes with alt=media).
	variant?: 'media'
	/** Compiled OperationLens mapping surface params/consts/bodyPacking to wire slots (P-0009). */
	lens?: OperationLens
}

export type CompositeTaskIR = TaskDef & {
	submitOp: OperationRef
	pollOp: OperationRef
	resultOp?: OperationRef
	/** Present when `resultOp` is collected via cursor pagination (`{ items, pages, nextCursor?, truncated }`). */
	resultPagination?: {
		readonly itemsPath: string
	}
}

export type NoteIR = {
	/** '<site>' | '<site>/<domain>' | '<site>/<domain>/<fn>' */
	scope: string
	content: string
}

export type SiteContractIR = {
	lib: string
	version: string
	baseUrl: string
	flat?: boolean
	operations: readonly OperationIR[]
	tasks?: readonly CompositeTaskIR[]
	namedSchemas: Readonly<Record<string, SchemaNode>>
	namedEnums?: Readonly<Record<string, readonly (string | number | boolean)[]>>
	sharedEnums?: Readonly<Record<string, readonly (string | number | boolean)[]>>
	extraTypeDeclarations?: readonly string[]
	notes?: readonly NoteIR[]
}

export type ResolvedSiteContract = {
	lib: string
	version: string
	baseUrl: string
	flat?: boolean
	unmatchedTargets: readonly string[]
	operations: readonly OperationIR[]
	tasks: readonly CompositeTaskIR[]
	privateOperations: readonly OperationIR[]
	namedSchemas: Readonly<Record<string, SchemaNode>>
	namedEnums: Readonly<Record<string, readonly (string | number | boolean)[]>>
	extraTypeDeclarations: readonly string[]
}

export function collectSchemaRefs(node: SchemaNode, out: Set<string>): void {
	switch (node.kind) {
		case 'ref':
			out.add(node.name)
			return
		case 'array':
			collectSchemaRefs(node.items, out)
			return
		case 'object':
			for (const prop of node.properties) collectSchemaRefs(prop.schema, out)
			if (typeof node.additionalProperties === 'object') {
				collectSchemaRefs(node.additionalProperties, out)
			}
			return
		case 'union':
			for (const vr of node.variants) collectSchemaRefs(vr, out)
			return
		case 'intersection':
			for (const m of node.members) collectSchemaRefs(m, out)
			return
		default:
			return
	}
}

export function collectAllTypeRefs(
	node: SchemaNode,
	namedRefs: Set<string>,
	enumRefs: Set<string>,
): void {
	switch (node.kind) {
		case 'ref':
			namedRefs.add(node.name)
			return
		case 'enumRef':
			enumRefs.add(node.name)
			return
		case 'array':
			collectAllTypeRefs(node.items, namedRefs, enumRefs)
			return
		case 'object':
			for (const prop of node.properties) {
				collectAllTypeRefs(prop.schema, namedRefs, enumRefs)
			}
			if (typeof node.additionalProperties === 'object') {
				collectAllTypeRefs(node.additionalProperties, namedRefs, enumRefs)
			}
			return
		case 'union':
			for (const vr of node.variants) {
				collectAllTypeRefs(vr, namedRefs, enumRefs)
			}
			return
		case 'intersection':
			for (const m of node.members) {
				collectAllTypeRefs(m, namedRefs, enumRefs)
			}
			return
		default:
			return
	}
}

export function resolveSchemaThroughRefs(
	node: SchemaNode,
	namedSchemas: Readonly<Record<string, SchemaNode>> | undefined,
): SchemaNode | undefined {
	let current: SchemaNode | undefined = node
	const seen = new Set<string>()
	while (current?.kind === 'ref') {
		if (!namedSchemas || seen.has(current.name)) return undefined
		seen.add(current.name)
		current = namedSchemas[current.name]
	}
	return current
}

export function isListResponseSchema(
	node: SchemaNode,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
): boolean {
	return resolveSchemaThroughRefs(node, namedSchemas)?.kind === 'array'
}

export type SchemaComplexity = {
	depth: number
	types: number
}

export function formatComplexity(depth: number, types: number): string {
	if (depth === 0 && types === 0) return 'd0'
	return types > 0 ? `d${depth}(${types}t)` : `d${depth}`
}

/**
 * Extracts the item schema for a cursor-paginated `resultOp` given `itemsPath`
 * (e.g. `'data'` on Meta's `fieldNarrowing.wrapInPage` or a regular object response).
 */
export function resolvePaginatedItemSchema(
	op: OperationIR | undefined,
	itemsPath: string,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
): SchemaNode {
	if (!op) return { kind: 'unknown' }
	if (op.fieldNarrowing?.wrapInPage && itemsPath === 'data') {
		return { kind: 'ref', name: op.fieldNarrowing.modelName }
	}
	let cursor: SchemaNode | undefined = op.response
	for (const seg of itemsPath.split('.')) {
		if (!seg || !cursor) return { kind: 'unknown' }
		const resolved = resolveSchemaThroughRefs(cursor, namedSchemas)
		if (!resolved || resolved.kind !== 'object') return { kind: 'unknown' }
		const prop = resolved.properties.find((p) => p.name === seg)
		if (!prop) return { kind: 'unknown' }
		cursor = prop.schema
	}
	if (!cursor) return { kind: 'unknown' }
	const finalNode = resolveSchemaThroughRefs(cursor, namedSchemas)
	if (finalNode?.kind === 'array') return finalNode.items
	return { kind: 'unknown' }
}

/**
 * The effective top-level response schema of an operation as returned at
 * runtime — accounts for `MetaPage<T>` (`{ data, paging?, summary? }`) when
 * `fieldNarrowing.wrapInPage` is true.
 */
export function effectiveOperationResponseSchema(
	op: Pick<OperationIR, 'response' | 'fieldNarrowing'>,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
): SchemaNode {
	if (op.fieldNarrowing?.wrapInPage) {
		const pagingSchema: SchemaNode =
			'MetaPaging' in namedSchemas
				? { kind: 'ref', name: 'MetaPaging' }
				: { kind: 'object', properties: [] }
		return {
			kind: 'object',
			properties: [
				{
					name: 'data',
					required: true,
					schema: {
						kind: 'array',
						items: { kind: 'ref', name: op.fieldNarrowing.modelName },
					},
				},
				{
					name: 'paging',
					required: false,
					schema: pagingSchema,
				},
				{
					name: 'summary',
					required: false,
					schema: { kind: 'object', properties: [] },
				},
			],
		}
	}
	if (op.fieldNarrowing) {
		return { kind: 'ref', name: op.fieldNarrowing.modelName }
	}
	return op.response
}

/**
 * The effective runtime response schema of a composite async task:
 * `{ taskId: string, result: CursorCollectResult<Item> | ResultOpResponse }`.
 */
export function effectiveTaskResponseSchema(
	task: CompositeTaskIR,
	opById: ReadonlyMap<string, OperationIR>,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
): SchemaNode {
	const resultOp = task.resultOp
		? opById.get(task.resultOp)
		: opById.get(task.pollOp)
	const resultSchema: SchemaNode = task.resultPagination
		? {
				kind: 'object',
				properties: [
					{
						name: 'items',
						required: true,
						schema: {
							kind: 'array',
							items: resolvePaginatedItemSchema(
								resultOp,
								task.resultPagination.itemsPath,
								namedSchemas,
							),
						},
					},
					{ name: 'pages', required: true, schema: { kind: 'number' } },
					{ name: 'nextCursor', required: false, schema: { kind: 'string' } },
					{ name: 'truncated', required: true, schema: { kind: 'boolean' } },
				],
			}
		: resultOp
			? effectiveOperationResponseSchema(resultOp, namedSchemas)
			: { kind: 'unknown' }

	return {
		kind: 'object',
		properties: [
			{ name: 'taskId', required: true, schema: { kind: 'string' } },
			{ name: 'result', required: true, schema: resultSchema },
		],
	}
}

/**
 * Deterministic, operation-order-independent nesting depth for every named
 * schema using Tarjan's SCC over sorted schema names. Intra-SCC cyclic edges
 * contribute fixed depth 1, and cross-SCC edges read finalized lower SCC depths.
 */
export function buildNamedDepthMap(
	namedSchemas: Readonly<Record<string, SchemaNode>>,
): Map<string, number> {
	const names = Object.keys(namedSchemas).sort()
	const adj = new Map<string, string[]>()
	for (const name of names) {
		const refs = new Set<string>()
		collectSchemaRefs(namedSchemas[name]!, refs)
		adj.set(name, [...refs].filter((r) => r in namedSchemas).sort())
	}

	let nextIndex = 0
	const index = new Map<string, number>()
	const lowlink = new Map<string, number>()
	const onStack = new Set<string>()
	const stack: string[] = []
	const sccs: string[][] = []

	function strongConnect(v: string): void {
		index.set(v, nextIndex)
		lowlink.set(v, nextIndex)
		nextIndex++
		stack.push(v)
		onStack.add(v)

		for (const w of adj.get(v) ?? []) {
			if (!index.has(w)) {
				strongConnect(w)
				lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!))
			} else if (onStack.has(w)) {
				lowlink.set(v, Math.min(lowlink.get(v)!, index.get(w)!))
			}
		}

		if (lowlink.get(v) === index.get(v)) {
			const component: string[] = []
			for (;;) {
				const w = stack.pop()!
				onStack.delete(w)
				component.push(w)
				if (w === v) break
			}
			sccs.push(component)
		}
	}

	for (const name of names) {
		if (!index.has(name)) strongConnect(name)
	}

	const depthMap = new Map<string, number>()

	function nodeDepth(
		node: SchemaNode,
		currentScc: ReadonlySet<string>,
	): number {
		switch (node.kind) {
			case 'null':
			case 'string':
			case 'number':
			case 'boolean':
			case 'unknown':
			case 'enum':
			case 'enumRef':
			case 'file':
				return 0
			case 'array':
				return nodeDepth(node.items, currentScc)
			case 'object': {
				if (node.properties.length === 0) {
					if (typeof node.additionalProperties === 'object') {
						return 1 + nodeDepth(node.additionalProperties, currentScc)
					}
					return node.additionalProperties === false ? 0 : 1
				}
				let best = 0
				for (const prop of node.properties) {
					const d = nodeDepth(prop.schema, currentScc)
					if (d > best) best = d
				}
				if (typeof node.additionalProperties === 'object') {
					const d = nodeDepth(node.additionalProperties, currentScc)
					if (d > best) best = d
				}
				return 1 + best
			}
			case 'union': {
				let best = 0
				for (const vr of node.variants) {
					const d = nodeDepth(vr, currentScc)
					if (d > best) best = d
				}
				return best
			}
			case 'intersection': {
				let best = 0
				for (const m of node.members) {
					const d = nodeDepth(m, currentScc)
					if (d > best) best = d
				}
				return best
			}
			case 'ref': {
				if (currentScc.has(node.name)) return 1
				return depthMap.get(node.name) ?? 0
			}
		}
	}

	// Tarjan emits SCCs in reverse topological order: every cross-SCC target is
	// already in `depthMap`.
	for (const scc of sccs) {
		const sccSet = new Set(scc)
		for (const name of scc) {
			depthMap.set(name, nodeDepth(namedSchemas[name]!, sccSet))
		}
	}

	return depthMap
}

/**
 * Computes structural nesting depth and distinct reachable named type count
 * for a schema (cycle-safe, O(V + E), strictly independent of operation order).
 */
export function computeSchemaComplexity(
	root: SchemaNode,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	namedEnums?: Readonly<Record<string, readonly (string | number | boolean)[]>>,
	namedDepthMap?: ReadonlyMap<string, number>,
): SchemaComplexity {
	const reachable = new Set<string>()

	function collectReachable(node: SchemaNode): void {
		switch (node.kind) {
			case 'ref': {
				if (reachable.has(node.name)) return
				if (!(node.name in namedSchemas)) return
				reachable.add(node.name)
				collectReachable(namedSchemas[node.name]!)
				return
			}
			case 'enumRef': {
				if (namedEnums && node.name in namedEnums) reachable.add(node.name)
				return
			}
			case 'array':
				collectReachable(node.items)
				return
			case 'object':
				for (const prop of node.properties) collectReachable(prop.schema)
				if (typeof node.additionalProperties === 'object') {
					collectReachable(node.additionalProperties)
				}
				return
			case 'union':
				for (const vr of node.variants) collectReachable(vr)
				return
			case 'intersection':
				for (const m of node.members) collectReachable(m)
				return
			default:
				return
		}
	}

	const depths = namedDepthMap ?? buildNamedDepthMap(namedSchemas)

	function maxDepth(node: SchemaNode): number {
		switch (node.kind) {
			case 'null':
			case 'string':
			case 'number':
			case 'boolean':
			case 'unknown':
			case 'enum':
			case 'enumRef':
			case 'file':
				return 0
			case 'array':
				return maxDepth(node.items)
			case 'object': {
				if (node.properties.length === 0) {
					if (typeof node.additionalProperties === 'object') {
						return 1 + maxDepth(node.additionalProperties)
					}
					return node.additionalProperties === false ? 0 : 1
				}
				let best = 0
				for (const prop of node.properties) {
					const d = maxDepth(prop.schema)
					if (d > best) best = d
				}
				if (typeof node.additionalProperties === 'object') {
					const d = maxDepth(node.additionalProperties)
					if (d > best) best = d
				}
				return 1 + best
			}
			case 'union': {
				let best = 0
				for (const vr of node.variants) {
					const d = maxDepth(vr)
					if (d > best) best = d
				}
				return best
			}
			case 'intersection': {
				let best = 0
				for (const m of node.members) {
					const d = maxDepth(m)
					if (d > best) best = d
				}
				return best
			}
			case 'ref':
				return depths.get(node.name) ?? 0
		}
	}

	collectReachable(root)
	const depth = maxDepth(root)
	return { depth, types: reachable.size }
}

export function computeParamsComplexity(
	params: readonly ParamIR[],
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	namedEnums?: Readonly<Record<string, readonly (string | number | boolean)[]>>,
	namedDepthMap?: ReadonlyMap<string, number>,
): SchemaComplexity {
	if (params.length === 0) return { depth: 0, types: 0 }
	const synthetic: SchemaNode = {
		kind: 'object',
		properties: params.map((p) => ({
			name: p.name,
			schema: p.schema,
			required: p.required,
		})),
		additionalProperties: false,
	}
	return computeSchemaComplexity(
		synthetic,
		namedSchemas,
		namedEnums,
		namedDepthMap,
	)
}

export function computeResponseComplexity(
	op: Pick<OperationIR, 'response' | 'responseKind' | 'fieldNarrowing'>,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	namedEnums?: Readonly<Record<string, readonly (string | number | boolean)[]>>,
	namedDepthMap?: ReadonlyMap<string, number>,
): SchemaComplexity {
	if (op.responseKind === 'binary' || op.responseKind === 'text') {
		return { depth: 1, types: 0 }
	}
	if (op.fieldNarrowing) {
		const effective = effectiveOperationResponseSchema(op, namedSchemas)
		return computeSchemaComplexity(
			effective,
			namedSchemas,
			namedEnums,
			namedDepthMap,
		)
	}
	if (op.response.kind === 'null') return { depth: 0, types: 0 }
	if (
		op.response.kind === 'object' &&
		op.response.properties.length === 0 &&
		op.response.additionalProperties === false
	) {
		return { depth: 0, types: 0 }
	}
	const c = computeSchemaComplexity(
		op.response,
		namedSchemas,
		namedEnums,
		namedDepthMap,
	)
	// A non-null scalar/array response (e.g. string[] or unknown) is d1, not d0.
	if (c.depth === 0 && op.response.kind !== 'unknown') {
		return { depth: 1, types: c.types }
	}
	return c
}

/**
 * Compiles an operation target glob (`*`, `**`, `{a,b}`, `(a|b)`) into a RegExp
 * matching full `OperationRef` strings.
 */
export function compileTargetGlob(pattern: string): RegExp {
	let src = '^'
	let i = 0
	while (i < pattern.length) {
		const ch = pattern[i]!
		if (ch === '*') {
			if (pattern[i + 1] === '*') {
				if (pattern[i + 2] === '/') {
					src += '(?:.*/)?'
					i += 3
				} else {
					src += '.*'
					i += 2
				}
			} else {
				src += '[^/]*'
				i++
			}
		} else if (ch === '?') {
			src += '[^/]'
			i++
		} else if (ch === '{') {
			const close = pattern.indexOf('}', i + 1)
			if (close > i) {
				const parts = pattern
					.slice(i + 1, close)
					.split(',')
					.map((p) => p.replace(/[.+^${}()|[\]\\*?]/g, '\\$&'))
				src += `(?:${parts.join('|')})`
				i = close + 1
			} else {
				src += '\\{'
				i++
			}
		} else if (ch === '(') {
			const close = pattern.indexOf(')', i + 1)
			if (close > i) {
				const parts = pattern
					.slice(i + 1, close)
					.split('|')
					.map((p) => p.replace(/[.+^${}()|[\]\\*?]/g, '\\$&'))
				src += `(?:${parts.join('|')})`
				i = close + 1
			} else {
				src += '\\('
				i++
			}
		} else if ('.+^$}|[]\\)'.includes(ch)) {
			src += `\\${ch}`
			i++
		} else {
			src += ch
			i++
		}
	}
	src += '$'
	return new RegExp(src)
}

export function isGlobTarget(target: string): boolean {
	return /[*?{(]/.test(target)
}
