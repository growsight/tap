import type { DecodedDiscoveryCatalog } from './compact.ts'
import type { CompositeTaskIR, OperationIR, ParamIR, SchemaNode } from './ir.ts'
import type { OperationLens } from './lens.ts'

import { TapError } from '../errors.ts'
import {
	computeParamsComplexity,
	computeResponseComplexity,
	effectiveOperationResponseSchema,
	effectiveTaskResponseSchema,
	formatComplexity,
	resolveSchemaThroughRefs,
} from './ir.ts'

export const DEFAULT_RENDER_BUDGET_BYTES = 10 * 1024
export const DEEP_RENDER_BUDGET_BYTES = 12 * 1024

export type RenderTsOptions = {
	/** 0..4; default 2. */
	depth?: 0 | 1 | 2 | 3 | 4
	/** Override built-in budget (default 10 KB, or 12 KB for depth >= 3). */
	budgetBytes?: number
	/** Override view for an operation path (used by `tap query --project`). */
	view?: 'def' | 'params' | 'response'
}

export type RenderTsResult = {
	readonly text: string
	readonly bytes: number
	readonly budgetBytes: number
	readonly remaining: readonly string[]
	readonly shownTypes: number
	readonly totalTypes: number
	readonly spilledSingleDecl: boolean
}

const textEncoder = new TextEncoder()

function utf8Bytes(text: string): number {
	return textEncoder.encode(text).byteLength
}

function formatPropKey(name: string): string {
	return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) ? name : JSON.stringify(name)
}

function effectBadge(effect: 'read' | 'write', billable: boolean): string {
	return `${effect === 'write' ? 'w' : 'r'}${billable ? '$' : ''}`
}

function sanitizeComment(text: string): string {
	return text
		.replace(/\r?\n+/g, ' ')
		.replace(/\*\//g, '* /')
		.trim()
}

function renderSchemaType(
	node: SchemaNode,
	refsOut: Set<string>,
	indent: string,
	inlineDepth = 0,
): string {
	switch (node.kind) {
		case 'string':
			return 'string'
		case 'number':
			return 'number'
		case 'boolean':
			return 'boolean'
		case 'null':
			return 'null'
		case 'unknown':
			return 'unknown'
		case 'file':
			return 'TapFile'
		case 'enum':
			return node.values.map((v) => JSON.stringify(v)).join(' | ')
		case 'array': {
			const itemTs = renderSchemaType(
				node.items,
				refsOut,
				indent,
				inlineDepth + 1,
			)
			return `ReadonlyArray<${itemTs}>`
		}
		case 'object': {
			if (node.properties.length === 0) {
				if (
					node.additionalProperties &&
					typeof node.additionalProperties === 'object'
				) {
					const valTs = renderSchemaType(
						node.additionalProperties,
						refsOut,
						indent,
						inlineDepth + 1,
					)
					return `{ [key: string]: ${valTs} }`
				}
				return node.additionalProperties === false
					? 'Record<string, never>'
					: 'Record<string, unknown>'
			}
			const nextIndent = `${indent}\t`
			const lines: string[] = ['{']
			for (const prop of node.properties) {
				if (prop.description && inlineDepth === 0) {
					lines.push(`${nextIndent}/** ${sanitizeComment(prop.description)} */`)
				}
				const opt = prop.required ? '' : '?'
				const propTs = renderSchemaType(
					prop.schema,
					refsOut,
					nextIndent,
					inlineDepth + 1,
				)
				lines.push(`${nextIndent}${formatPropKey(prop.name)}${opt}: ${propTs}`)
			}
			// A loose object (the interpreter's `looseObject`) keeps unknown keys.
			if (node.additionalProperties !== false)
				lines.push(`${nextIndent}[key: string]: unknown`)
			lines.push(`${indent}}`)
			return lines.join('\n')
		}
		case 'union': {
			const parts = node.variants.map((vr) => {
				const rendered = renderSchemaType(vr, refsOut, indent, inlineDepth + 1)
				return vr.kind === 'intersection' ? `(${rendered})` : rendered
			})
			return [...new Set(parts)].join(' | ')
		}
		case 'intersection': {
			const parts = node.members.map((m) => {
				const rendered = renderSchemaType(m, refsOut, indent, inlineDepth + 1)
				return m.kind === 'union' ? `(${rendered})` : rendered
			})
			return parts.length === 1 ? parts[0]! : parts.join(' & ')
		}
		case 'ref':
		case 'enumRef':
			refsOut.add(node.name)
			return node.name
	}
}

/** Shallow 1-level rendering for default operation view's Response preview. */
function renderShallowNode(node: SchemaNode): string {
	switch (node.kind) {
		case 'string':
			return 'string'
		case 'number':
			return 'number'
		case 'boolean':
			return 'boolean'
		case 'null':
			return 'null'
		case 'unknown':
			return 'unknown'
		case 'file':
			return 'TapFile'
		case 'enum':
			return node.values.length <= 6
				? node.values.map((v) => JSON.stringify(v)).join(' | ')
				: `${node.values
						.slice(0, 5)
						.map((v) => JSON.stringify(v))
						.join(' | ')} | ... (${node.values.length} values)`
		case 'array':
			return `ReadonlyArray<${renderShallowNode(node.items)}>`
		case 'object': {
			if (node.properties.length === 0) {
				return node.additionalProperties === false
					? 'Record<string, never>'
					: 'Record<string, unknown>'
			}
			const preview = node.properties
				.slice(0, 4)
				.map((p) => `${formatPropKey(p.name)}${p.required ? '' : '?'}`)
				.join('; ')
			const more =
				node.properties.length > 4
					? `; ... (+${node.properties.length - 4})`
					: ''
			return `{ ${preview}${more} }`
		}
		case 'union': {
			const parts = [...new Set(node.variants.map(renderShallowNode))]
			return parts.length <= 5
				? parts.join(' | ')
				: `${parts.slice(0, 4).join(' | ')} | ... (+${parts.length - 4})`
		}
		case 'intersection': {
			const parts = node.members.map(renderShallowNode)
			return parts.length === 1 ? parts[0]! : parts.join(' & ')
		}
		case 'ref':
		case 'enumRef':
			return node.name
	}
}

function renderParamsDecl(
	lib: string,
	params: readonly ParamIR[],
	lens: OperationLens | undefined,
	refsOut: Set<string>,
	fieldNarrowing?: OperationIR['fieldNarrowing'],
): string {
	if (params.length === 0) return 'type Params = Record<string, never>'
	const pinByParam = new Map(
		(lens?.params ?? []).flatMap((lp) => (lp.pin ? [[lp.name, lp.pin]] : [])),
	)
	const lines: string[] = [
		fieldNarrowing
			? `type Params<TFields extends ${fieldNarrowing.fieldTypeName} = ${fieldNarrowing.fieldTypeName}> = {`
			: 'type Params = {',
	]
	if (fieldNarrowing) refsOut.add(fieldNarrowing.fieldTypeName)
	for (const p of params) {
		if (p.description) {
			lines.push(`\t/** ${sanitizeComment(p.description)} */`)
		}
		const pin = pinByParam.get(p.name)
		if (pin) {
			lines.push(
				pin.kind === 'direct'
					? `\t// pin ${lib}.${pin.key} (auto-filled when project pins one value)`
					: `\t// pin ${lib}.${pin.key} (checked against project pin)`,
			)
		}
		const opt = p.required ? '' : '?'
		const propTs =
			fieldNarrowing && p.name === 'fields'
				? 'ReadonlyArray<TFields>'
				: renderSchemaType(p.schema, refsOut, '\t', 1)
		lines.push(`\t${formatPropKey(p.name)}${opt}: ${propTs}`)
	}
	lines.push('}')
	return lines.join('\n')
}

function renderResponseDecl(
	op: OperationIR,
	catalog: DecodedDiscoveryCatalog,
	refsOut: Set<string>,
): { decl: string; bareRef?: string } {
	if (op.responseKind === 'text') return { decl: 'type Response = string' }
	if (op.responseKind === 'binary') return { decl: 'type Response = TapFile' }
	if (op.fieldNarrowing) {
		refsOut.add(op.fieldNarrowing.modelName)
		refsOut.add(op.fieldNarrowing.fieldTypeName)
		if (op.fieldNarrowing.wrapInPage) {
			if ('MetaPaging' in catalog.namedSchemas) refsOut.add('MetaPaging')
			const metaPageDecl = catalog.extraTypeDeclarations?.find((d) =>
				d.includes('MetaPage'),
			)
			const pagingLine =
				'MetaPaging' in catalog.namedSchemas
					? '\tpaging?: MetaPaging'
					: '\tpaging?: Record<string, unknown>'
			const decl = metaPageDecl
				? `type Response<TFields extends ${op.fieldNarrowing.fieldTypeName} = ${op.fieldNarrowing.fieldTypeName}> = MetaPage<Pick<${op.fieldNarrowing.modelName}, TFields>>\n\n${metaPageDecl}`
				: `type Response<TFields extends ${op.fieldNarrowing.fieldTypeName} = ${op.fieldNarrowing.fieldTypeName}> = {\n\tdata: ReadonlyArray<Pick<${op.fieldNarrowing.modelName}, TFields>>\n${pagingLine}\n\tsummary?: Record<string, unknown>\n}`
			return { decl }
		}
		return {
			decl: `type Response<TFields extends ${op.fieldNarrowing.fieldTypeName} = ${op.fieldNarrowing.fieldTypeName}> = Pick<${op.fieldNarrowing.modelName}, TFields>`,
		}
	}
	const bareRef = op.response.kind === 'ref' ? op.response.name : undefined
	const body = renderSchemaType(op.response, refsOut, '', 0)
	return { decl: `type Response = ${body}`, ...(bareRef ? { bareRef } : {}) }
}

function renderResponseSummary(
	op: OperationIR,
	catalog: DecodedDiscoveryCatalog,
): string {
	const c =
		catalog.complexities.get(op.id) ??
		(() => {
			const comp = computeResponseComplexity(
				op,
				catalog.namedSchemas,
				catalog.namedEnums,
			)
			return {
				inDepth: 0,
				inTypes: 0,
				outDepth: comp.depth,
				outTypes: comp.types,
			}
		})()
	const badge = formatComplexity(c.outDepth, c.outTypes)

	if (op.responseKind === 'text') {
		return `// Response (${badge}):\ntype Response = string`
	}
	if (op.responseKind === 'binary') {
		return `// Response (${badge}): TapFile download\ntype Response = TapFile`
	}

	const drillDepth = Math.min(4, Math.max(2, Math.min(3, c.outDepth)))
	const drillLine =
		c.outDepth > 1 || c.outTypes > 0
			? `\t// drill: tap peek ${op.id}#response --depth ${drillDepth}`
			: undefined

	const effectiveResp = effectiveOperationResponseSchema(
		op,
		catalog.namedSchemas,
	)
	const labelName = op.fieldNarrowing?.wrapInPage
		? `MetaPage<${op.fieldNarrowing.modelName}>`
		: (op.fieldNarrowing?.modelName ??
			(op.response.kind === 'ref' ? op.response.name : undefined))
	const resolved = resolveSchemaThroughRefs(effectiveResp, catalog.namedSchemas)

	if (
		resolved &&
		resolved.kind === 'object' &&
		resolved.properties.length > 0
	) {
		const header = labelName
			? `// Response: ${labelName} (${badge}) — top-level fields:`
			: `// Response (${badge}) — top-level fields:`
		const maxFields = 24
		const lines = [header, 'type Response = {']
		for (const prop of resolved.properties.slice(0, maxFields)) {
			const opt = prop.required ? '' : '?'
			lines.push(
				`\t${formatPropKey(prop.name)}${opt}: ${renderShallowNode(prop.schema)}`,
			)
		}
		if (resolved.properties.length > maxFields) {
			lines.push(
				`\t// ... (+${resolved.properties.length - maxFields} more fields)`,
			)
		}
		if (drillLine) lines.push(drillLine)
		lines.push('}')
		return lines.join('\n')
	}

	const shallow = renderShallowNode(effectiveResp)
	const lines = [`// Response (${badge}):`, `type Response = ${shallow}`]
	if (c.outDepth > 1 || c.outTypes > 0) {
		lines.push(`// drill: tap peek ${op.id}#response --depth ${drillDepth}`)
	}
	return lines.join('\n')
}

function renderNamedDecl(
	name: string,
	catalog: DecodedDiscoveryCatalog,
	refsOut: Set<string>,
): string | undefined {
	const schema = catalog.namedSchemas[name]
	if (schema) {
		const body = renderSchemaType(schema, refsOut, '', 0)
		return `type ${name} = ${body}`
	}
	const enumValues = catalog.namedEnums?.[name] ?? catalog.sharedEnums?.[name]
	if (enumValues) {
		return `type ${name} = ${enumValues.map((v) => JSON.stringify(v)).join(' | ')}`
	}
	return undefined
}

function describeOpTransfer(op: OperationIR): string | undefined {
	const body = op.body
	if (body?.kind === 'media') {
		return `// Upload${body.optional ? ' (optional)' : ''}: ${body.param}: file(path) (accept ${body.accept.join(', ') || 'any'}${body.maxSize ? `; max ${body.maxSize} bytes` : ''})`
	}
	if (body?.kind === 'multipart') {
		return `// Upload: multipart/form-data${body.files.length ? ` (files: ${body.files.map((f) => `${f}: file(path)`).join(', ')})` : ''}`
	}
	if (body?.kind === 'binary') {
		return `// Upload: ${body.param} sent as raw body`
	}
	if (body?.kind === 'form') {
		return '// Body: application/x-www-form-urlencoded'
	}
	if (op.responseKind === 'binary') {
		return "// Download: returns TapFile (copy elsewhere via `await file('relative/path').write(result)`)"
	}
	return undefined
}

function collectOpNotes(
	catalog: DecodedDiscoveryCatalog,
	op: Pick<OperationIR, 'id' | 'domain'>,
): string[] {
	if (!catalog.notes || catalog.notes.length === 0) return []
	const domainScope = catalog.flat ? catalog.lib : `${catalog.lib}/${op.domain}`
	const out: string[] = []
	for (const note of catalog.notes) {
		if (note.scope === domainScope || note.scope === op.id) {
			for (const line of note.content.split('\n')) {
				const trimmed = line.trim()
				if (trimmed) out.push(`// Note: ${trimmed}`)
			}
		}
	}
	return out
}

type BfsPackOptions = {
	catalog: DecodedDiscoveryCatalog
	headerLines: readonly string[]
	rootBlock: string
	seedRefs: ReadonlySet<string>
	/** Immediate root type name(s) that are part of the target itself (never returned in `remaining`). */
	excludeFromRemaining?: ReadonlySet<string>
	/** Optional mandatory root ref (e.g. bare `type Response = HugeType` should expand `HugeType` at depth 0). */
	rootUnwrapRef?: string
	footerBlock?: string
	footerFallbackLine?: string
	maxDepth: number
	budgetBytes: number
}

function packBfsDeclarations(opts: BfsPackOptions): RenderTsResult {
	const {
		catalog,
		headerLines,
		rootBlock,
		seedRefs,
		excludeFromRemaining,
		rootUnwrapRef,
		footerBlock,
		footerFallbackLine,
		maxDepth,
		budgetBytes,
	} = opts

	const blocks: string[] = []
	if (headerLines.length > 0) blocks.push(headerLines.join('\n'))
	blocks.push(rootBlock)

	const emitted = new Set<string>(excludeFromRemaining ?? [])
	const queued = new Set<string>(emitted)
	const queue: Array<{ name: string; level: number }> = []

	const enqueue = (name: string, level: number) => {
		if (level > maxDepth) return
		if (queued.has(name)) return
		if (
			!(name in catalog.namedSchemas) &&
			!(catalog.namedEnums && name in catalog.namedEnums) &&
			!(catalog.sharedEnums && name in catalog.sharedEnums)
		) {
			return
		}
		queued.add(name)
		queue.push({ name, level })
	}

	// If root was a bare alias `type Response = Foo` (single target ref), render
	// `Foo` as the primary declaration right away (and spill if `Foo` itself > budget).
	let primarySpilled = false
	if (rootUnwrapRef && !emitted.has(rootUnwrapRef)) {
		const childRefs = new Set<string>()
		const decl = renderNamedDecl(rootUnwrapRef, catalog, childRefs)
		if (decl) {
			emitted.add(rootUnwrapRef)
			queued.add(rootUnwrapRef)
			blocks.push(decl)
			for (const ref of childRefs) enqueue(ref, 1)
			const currentBytes = utf8Bytes(blocks.join('\n\n'))
			if (currentBytes > budgetBytes) {
				primarySpilled = true
			}
		}
	}

	if (!primarySpilled) {
		const baseBytes = utf8Bytes(blocks.join('\n\n'))
		if (baseBytes > budgetBytes) {
			primarySpilled = true
		}
	}

	if (primarySpilled) {
		const text = blocks.join('\n\n')
		return {
			text,
			bytes: utf8Bytes(text),
			budgetBytes,
			remaining: [],
			shownTypes: emitted.size,
			totalTypes: emitted.size,
			spilledSingleDecl: true,
		}
	}

	for (const ref of seedRefs) {
		enqueue(ref, 1)
	}

	// Reserve space for the top-level Response summary footer in default
	// operation views whenever root + footer fits within budget, so BFS param
	// types never crowd out the Response preview.
	const footerBytes = footerBlock ? utf8Bytes(`\n\n${footerBlock}`) : 0
	const fallbackFooterBytes = footerFallbackLine
		? utf8Bytes(`\n\n${footerFallbackLine}`)
		: 0
	const currentJoined = () => blocks.join('\n\n')
	const keepFullFooter =
		Boolean(footerBlock) &&
		utf8Bytes(currentJoined()) + footerBytes <= budgetBytes
	const reservedFooter = keepFullFooter ? footerBytes : fallbackFooterBytes

	let shownTypes = rootUnwrapRef && emitted.has(rootUnwrapRef) ? 1 : 0
	const remaining: string[] = []
	let budgetExhausted = false

	let cursor = 0
	while (cursor < queue.length) {
		const item = queue[cursor++]!
		const childRefs = new Set<string>()
		const decl = renderNamedDecl(item.name, catalog, childRefs)
		if (!decl) continue

		// Discover next-hop refs within `maxDepth` even if budget is exhausted so
		// `totalTypes` reflects the full depth-bounded closure cleanly.
		if (item.level < maxDepth) {
			for (const ref of childRefs) enqueue(ref, item.level + 1)
		}

		if (budgetExhausted) {
			remaining.push(`${catalog.lib}#${item.name}`)
			continue
		}

		const candidate = `${currentJoined()}\n\n${decl}`
		if (utf8Bytes(candidate) + reservedFooter > budgetBytes) {
			budgetExhausted = true
			remaining.push(`${catalog.lib}#${item.name}`)
			continue
		}

		blocks.push(decl)
		emitted.add(item.name)
		shownTypes++
	}

	if (footerBlock) {
		const withFooter = `${currentJoined()}\n\n${footerBlock}`
		if (utf8Bytes(withFooter) <= budgetBytes) {
			blocks.push(footerBlock)
		} else if (footerFallbackLine) {
			const withFallback = `${currentJoined()}\n\n${footerFallbackLine}`
			if (utf8Bytes(withFallback) <= budgetBytes) {
				blocks.push(footerFallbackLine)
			}
		}
	}

	const text = blocks.join('\n\n')
	return {
		text,
		bytes: utf8Bytes(text),
		budgetBytes,
		remaining,
		shownTypes,
		totalTypes: shownTypes + remaining.length,
		spilledSingleDecl: false,
	}
}

function renderTask(
	catalog: DecodedDiscoveryCatalog,
	task: CompositeTaskIR,
	slot: 'def' | 'params' | 'response',
	maxDepth: number,
	budgetBytes: number,
): RenderTsResult {
	const opMap = new Map(catalog.operations.map((o) => [o.id, o]))
	const submitOp = opMap.get(task.submitOp)
	const taskRespSchema = effectiveTaskResponseSchema(
		task,
		opMap,
		catalog.namedSchemas,
	)
	const badge = effectBadge(task.effect, task.billable)
	const headerLines = [
		`// ${task.id}${slot === 'def' ? '' : `#${slot}`} · ${badge} (async task)`,
		...(task.summary ? [`// ${sanitizeComment(task.summary)}`] : []),
	]

	if (slot === 'response') {
		const refsOut = new Set<string>()
		const body = renderSchemaType(taskRespSchema, refsOut, '', 0)
		const rootBlock = `type Response = ${body}`
		return packBfsDeclarations({
			catalog,
			headerLines,
			rootBlock,
			seedRefs: refsOut,
			maxDepth,
			budgetBytes,
		})
	}

	const refsOut = new Set<string>()
	const rootBlock = submitOp
		? renderParamsDecl(
				catalog.lib,
				submitOp.params,
				submitOp.lens,
				refsOut,
				submitOp.fieldNarrowing,
			)
		: 'type Params = Record<string, unknown>'

	if (slot === 'params') {
		return packBfsDeclarations({
			catalog,
			headerLines,
			rootBlock,
			seedRefs: refsOut,
			maxDepth,
			budgetBytes,
		})
	}

	const respRefs = new Set<string>()
	const respBody =
		taskRespSchema.kind === 'object'
			? `{\n${taskRespSchema.properties
					.map((p) => {
						const valTs =
							p.schema.kind === 'object'
								? renderSchemaType(p.schema, respRefs, '\t', 1)
								: renderShallowNode(p.schema)
						return `\t${formatPropKey(p.name)}${p.required ? '' : '?'}: ${valTs}`
					})
					.join('\n')}\n\t// drill: tap peek ${task.id}#response --depth 2\n}`
			: renderShallowNode(taskRespSchema)
	const resSummary = `// Response (async task result):\ntype Response = ${respBody}`

	return packBfsDeclarations({
		catalog,
		headerLines,
		rootBlock,
		seedRefs: refsOut,
		footerBlock: resSummary,
		footerFallbackLine: `// Response: drill tap peek ${task.id}#response`,
		maxDepth,
		budgetBytes,
	})
}

/**
 * Single `renderTs` kernel for P-0007: renders bounded TypeScript contract
 * declarations directly from a site's Compact Discovery Catalog.
 *
 * Accepts:
 * - `<op>` (operation default view: params at `depth=2` + top-level response summary)
 * - `<op>#params` / `<op>#response` (fixed slots)
 * - `<site>#<Type>` or bare `<Type>` (named schema or enum)
 */
export function renderTs(
	catalog: DecodedDiscoveryCatalog,
	ref: string,
	options?: RenderTsOptions,
): RenderTsResult {
	const depth = options?.depth ?? 2
	const budgetBytes =
		options?.budgetBytes ??
		(depth >= 3 ? DEEP_RENDER_BUDGET_BYTES : DEFAULT_RENDER_BUDGET_BYTES)

	const hashIdx = ref.indexOf('#')
	if (hashIdx >= 0) {
		const left = ref.slice(0, hashIdx)
		const anchor = ref.slice(hashIdx + 1)

		// Case 1: `<site>#<Type>`
		if (left === catalog.lib) {
			const refsOut = new Set<string>()
			const decl = renderNamedDecl(anchor, catalog, refsOut)
			if (!decl) {
				throw new TapError({
					kind: 'UnknownOperation',
					message: `Unknown type "${anchor}" in site "${catalog.lib}".`,
					data: { ref, site: catalog.lib, symbol: anchor },
				})
			}
			const result = packBfsDeclarations({
				catalog,
				headerLines: [`// ${catalog.lib}#${anchor}`],
				rootBlock: decl,
				seedRefs: refsOut,
				excludeFromRemaining: new Set([anchor]),
				maxDepth: depth,
				budgetBytes,
			})
			return {
				...result,
				shownTypes: result.spilledSingleDecl ? 1 : result.shownTypes + 1,
				totalTypes: result.spilledSingleDecl ? 1 : result.totalTypes + 1,
			}
		}

		// Case 2: `<op>#params` or `<op>#response`
		if (anchor === 'params' || anchor === 'response') {
			const op = catalog.operations.find((o) => o.id === left)
			if (op) {
				return renderOperationSlot(catalog, op, anchor, depth, budgetBytes)
			}
			const task = catalog.tasks?.find((t) => t.id === left)
			if (task) {
				return renderTask(catalog, task, anchor, depth, budgetBytes)
			}
			throw new TapError({
				kind: 'UnknownOperation',
				message: `Unknown operation "${left}" in site "${catalog.lib}".`,
				data: { ref, path: left, site: catalog.lib },
			})
		}

		throw new TapError({
			kind: 'InvalidParams',
			message: `Invalid anchor "#${anchor}" in "${ref}". Expected "#params", "#response", or "<site>#<Type>".`,
			data: { ref },
		})
	}

	// Case 3: Operation path `<op>`
	const op = catalog.operations.find((o) => o.id === ref)
	if (op) {
		const view = options?.view ?? 'def'
		return renderOperationSlot(catalog, op, view, depth, budgetBytes)
	}

	// Case 4: Composite task path `<site>/tasks/<name>`
	const task = catalog.tasks?.find((t) => t.id === ref)
	if (task) {
		const view = options?.view ?? 'def'
		return renderTask(catalog, task, view, depth, budgetBytes)
	}

	// Case 5: Bare `<Type>` name within this site
	if (!ref.includes('/')) {
		const refsOut = new Set<string>()
		const decl = renderNamedDecl(ref, catalog, refsOut)
		if (decl) {
			const result = packBfsDeclarations({
				catalog,
				headerLines: [`// ${catalog.lib}#${ref}`],
				rootBlock: decl,
				seedRefs: refsOut,
				excludeFromRemaining: new Set([ref]),
				maxDepth: depth,
				budgetBytes,
			})
			return {
				...result,
				shownTypes: result.spilledSingleDecl ? 1 : result.shownTypes + 1,
				totalTypes: result.spilledSingleDecl ? 1 : result.totalTypes + 1,
			}
		}
	}

	throw new TapError({
		kind: 'UnknownOperation',
		message: `Unknown target "${ref}" in site "${catalog.lib}".`,
		data: { ref, site: catalog.lib },
	})
}

function renderOperationSlot(
	catalog: DecodedDiscoveryCatalog,
	op: OperationIR,
	slot: 'def' | 'params' | 'response',
	maxDepth: number,
	budgetBytes: number,
): RenderTsResult {
	const badge = effectBadge(op.effect, op.billable)
	const transfer = describeOpTransfer(op)
	const headerLines: string[] = [
		`// ${op.id}${slot === 'def' ? '' : `#${slot}`} · ${badge}`,
		...(op.summary ? [`// ${sanitizeComment(op.summary)}`] : []),
		...(op.deprecated ? ['// @deprecated Deprecated upstream.'] : []),
		...(transfer ? [transfer] : []),
		...(slot === 'def' ? collectOpNotes(catalog, op) : []),
	]

	if (slot === 'response') {
		const refsOut = new Set<string>()
		const { decl, bareRef } = renderResponseDecl(op, catalog, refsOut)
		return packBfsDeclarations({
			catalog,
			headerLines,
			rootBlock: decl,
			seedRefs: refsOut,
			...(bareRef ? { rootUnwrapRef: bareRef } : {}),
			maxDepth,
			budgetBytes,
		})
	}

	const refsOut = new Set<string>()
	const rootBlock = renderParamsDecl(
		catalog.lib,
		op.params,
		op.lens,
		refsOut,
		op.fieldNarrowing,
	)

	if (slot === 'params') {
		return packBfsDeclarations({
			catalog,
			headerLines,
			rootBlock,
			seedRefs: refsOut,
			maxDepth,
			budgetBytes,
		})
	}

	// Default view: params expanded at `depth` + shallow Response top-level summary
	const c = catalog.complexities.get(op.id) ?? {
		...computeParamsComplexity(
			op.params,
			catalog.namedSchemas,
			catalog.namedEnums,
		),
		outDepth: 0,
		outTypes: 0,
	}
	const outDepth =
		'outDepth' in c
			? c.outDepth
			: computeResponseComplexity(op, catalog.namedSchemas, catalog.namedEnums)
					.depth
	const footerBlock = renderResponseSummary(op, catalog)
	const drillDepth = Math.min(4, Math.max(2, Math.min(3, outDepth)))

	return packBfsDeclarations({
		catalog,
		headerLines,
		rootBlock,
		seedRefs: refsOut,
		footerBlock,
		footerFallbackLine: `// Response: drill tap peek ${op.id}#response --depth ${drillDepth}`,
		maxDepth,
		budgetBytes,
	})
}
