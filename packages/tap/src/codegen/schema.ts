// SchemaNode → TypeScript types and Valibot expressions for a projected SDK.
//
// Valibot schemas are top-level `const`s in dependency order (P-0007 §3.5):
// Tarjan's SCCs come out callees-first, so every non-recursive schema is
// declared after what it references and keeps its full inferred type
// (`v.pick`, `v.InferInput`, `@orpc/valibot` see the real `StrictObjectSchema`).
// Only schemas inside a recursive SCC carry a `v.GenericSchema<T>` annotation,
// and only their back-references inside the SCC go through `v.lazy`. The
// validation semantics match the CLI's compact interpreter exactly (Oracle 3):
// strict objects reject unknown keys, a discriminated union dispatches on its
// tag, and `file` accepts what `isBinaryInput` accepts.
import { findUnionDiscriminator, type SchemaNode } from '@celados/tap-core'

type Named = Readonly<Record<string, SchemaNode>>
type Enums = Readonly<Record<string, readonly (string | number | boolean)[]>>

export const BINARY_SCHEMA = 'BinaryInputSchema'

export function formatPropKey(name: string): string {
	return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) ? name : JSON.stringify(name)
}

export function sanitizeComment(text: string): string {
	return text
		.replace(/\r?\n+/g, ' ')
		.replace(/\*\//g, '* /')
		.trim()
}

export function schemaConst(name: string): string {
	return `${name}Schema`
}

/** Named schemas and enums a node references directly. */
export function directRefs(node: SchemaNode, out: Set<string>): void {
	switch (node.kind) {
		case 'ref':
		case 'enumRef':
			out.add(node.name)
			return
		case 'array':
			directRefs(node.items, out)
			return
		case 'object':
			for (const prop of node.properties) directRefs(prop.schema, out)
			if (typeof node.additionalProperties === 'object')
				directRefs(node.additionalProperties, out)
			return
		case 'union':
			for (const variant of node.variants) directRefs(variant, out)
			return
		case 'intersection':
			for (const member of node.members) directRefs(member, out)
			return
		default:
			return
	}
}

export function usesFile(node: SchemaNode): boolean {
	switch (node.kind) {
		case 'file':
			return true
		case 'array':
			return usesFile(node.items)
		case 'object':
			return (
				node.properties.some((p) => usesFile(p.schema)) ||
				(typeof node.additionalProperties === 'object' &&
					usesFile(node.additionalProperties))
			)
		case 'union':
			return node.variants.some(usesFile)
		case 'intersection':
			return node.members.some(usesFile)
		default:
			return false
	}
}

/** Every named schema/enum reachable from `roots` (names known to the contract). */
export function closure(
	roots: Iterable<string>,
	named: Named,
	enums: Enums,
): Set<string> {
	const seen = new Set<string>()
	const queue = [...roots]
	while (queue.length > 0) {
		const name = queue.pop()!
		if (seen.has(name)) continue
		if (!(name in named) && !(name in enums)) continue
		seen.add(name)
		const schema = named[name]
		if (!schema) continue
		const refs = new Set<string>()
		directRefs(schema, refs)
		for (const ref of refs) if (!seen.has(ref)) queue.push(ref)
	}
	return seen
}

// ---- TypeScript

export function renderTsType(
	node: SchemaNode,
	indent = '',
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
			return 'BinaryInput'
		case 'enum':
			return node.values.map((v) => JSON.stringify(v)).join(' | ')
		case 'array':
			return `ReadonlyArray<${renderTsType(node.items, indent, inlineDepth + 1)}>`
		case 'object': {
			if (node.properties.length === 0) {
				if (
					node.additionalProperties &&
					typeof node.additionalProperties === 'object'
				)
					return `{ [key: string]: ${renderTsType(node.additionalProperties, indent, inlineDepth + 1)} }`
				return node.additionalProperties === false
					? 'Record<string, never>'
					: 'Record<string, unknown>'
			}
			const next = `${indent}\t`
			const lines = ['{']
			for (const prop of node.properties) {
				if (prop.description && inlineDepth === 0)
					lines.push(`${next}/** ${sanitizeComment(prop.description)} */`)
				lines.push(
					`${next}${formatPropKey(prop.name)}${prop.required ? '' : '?'}: ${renderTsType(prop.schema, next, inlineDepth + 1)}`,
				)
			}
			// A loose object (validated by `v.looseObject`) keeps unknown keys.
			if (node.additionalProperties !== false)
				lines.push(`${next}[key: string]: unknown`)
			lines.push(`${indent}}`)
			return lines.join('\n')
		}
		case 'union': {
			const parts = node.variants.map((variant) => {
				const rendered = renderTsType(variant, indent, inlineDepth + 1)
				return variant.kind === 'intersection' ? `(${rendered})` : rendered
			})
			return [...new Set(parts)].join(' | ')
		}
		case 'intersection': {
			const parts = node.members.map((member) => {
				const rendered = renderTsType(member, indent, inlineDepth + 1)
				return member.kind === 'union' ? `(${rendered})` : rendered
			})
			return parts.length === 1 ? parts[0]! : parts.join(' & ')
		}
		case 'ref':
		case 'enumRef':
			return node.name
	}
}

export function renderEnumTs(values: readonly (string | number | boolean)[]) {
	return values.map((v) => JSON.stringify(v)).join(' | ')
}

// ---- Valibot

function renderEnumValibot(
	values: readonly (string | number | boolean)[],
): string {
	if (
		values.length > 0 &&
		values.every((v) => typeof v === 'string' || typeof v === 'number')
	)
		return `v.picklist([${values.map((v) => JSON.stringify(v)).join(', ')}])`
	return `v.union([${values.map((v) => `v.literal(${JSON.stringify(v)})`).join(', ')}])`
}

type ValibotContext = {
	readonly named: Named
	readonly enums: Enums
	/** References that must be deferred (`v.lazy`): the current recursive SCC. */
	readonly deferred: ReadonlySet<string>
	readonly insideIntersection?: boolean
	/** Inside a lazy dispatch body: every reference is safe to read directly. */
	readonly insideLazy?: boolean
}

export function renderValibot(node: SchemaNode, ctx: ValibotContext): string {
	const nested = ctx.insideIntersection
		? { ...ctx, insideIntersection: false }
		: ctx
	switch (node.kind) {
		case 'string':
			return 'v.string()'
		case 'number':
			return 'v.number()'
		case 'boolean':
			return 'v.boolean()'
		case 'null':
			return 'v.null()'
		case 'unknown':
			return 'v.unknown()'
		case 'file':
			return BINARY_SCHEMA
		case 'enum':
			return renderEnumValibot(node.values)
		case 'array':
			return `v.array(${renderValibot(node.items, nested)})`
		case 'object': {
			if (node.properties.length === 0 && node.additionalProperties !== false) {
				return typeof node.additionalProperties === 'object'
					? `v.record(v.string(), ${renderValibot(node.additionalProperties, nested)})`
					: 'v.record(v.string(), v.unknown())'
			}
			const entries = node.properties.map((prop) => {
				const inner = renderValibot(prop.schema, nested)
				return `${formatPropKey(prop.name)}: ${prop.required ? inner : `v.optional(${inner})`}`
			})
			const fn =
				node.additionalProperties === false && !ctx.insideIntersection
					? 'v.strictObject'
					: 'v.looseObject'
			return `${fn}({ ${entries.join(', ')} })`
		}
		case 'union': {
			const nonNull = node.variants.filter((variant) => variant.kind !== 'null')
			const hasNull = nonNull.length < node.variants.length
			if (nonNull.length === 1 && hasNull)
				return `v.nullable(${renderValibot(nonNull[0]!, nested)})`
			const disc = findUnionDiscriminator(nonNull, ctx.named)
			if (disc) {
				const inLazy = { ...nested, insideLazy: true }
				const cases = disc.cases
					.map(
						(c) =>
							`${c.values.map((val) => `case ${JSON.stringify(val)}:`).join(' ')} return ${renderValibot(c.variant, inLazy)}`,
					)
					.join('; ')
				// Reached only by a tag no case has: it always fails.
				const fallback = `v.looseObject({ ${formatPropKey(disc.key)}: ${renderEnumValibot(disc.allValues)} }) as unknown as v.GenericSchema<never>`
				const dispatch = `v.lazy((input) => { switch (typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>)[${JSON.stringify(disc.key)}] : undefined) { ${cases}; default: return ${fallback} } })`
				return hasNull ? `v.nullable(${dispatch})` : dispatch
			}
			const parts = node.variants.map((variant) =>
				renderValibot(variant, nested),
			)
			return parts.length === 1 ? parts[0]! : `v.union([${parts.join(', ')}])`
		}
		case 'intersection': {
			const parts = node.members.map((member) =>
				renderValibot(member, { ...ctx, insideIntersection: true }),
			)
			return parts.length === 1
				? parts[0]!
				: `v.intersect([${parts.join(', ')}])`
		}
		case 'ref':
			if (!(node.name in ctx.named)) return 'v.unknown()'
			return !ctx.insideLazy && ctx.deferred.has(node.name)
				? `v.lazy(() => ${schemaConst(node.name)})`
				: schemaConst(node.name)
		case 'enumRef':
			return node.name in ctx.enums ? schemaConst(node.name) : 'v.unknown()'
	}
}

/**
 * Tarjan's strongly connected components of the named-schema graph, in the
 * order the algorithm completes them: every component after the components
 * it references (callees first). Deterministic for sorted input.
 */
export function stronglyConnected(
	names: readonly string[],
	edges: (name: string) => readonly string[],
): string[][] {
	const index = new Map<string, number>()
	const low = new Map<string, number>()
	const onStack = new Set<string>()
	const stack: string[] = []
	const out: string[][] = []
	let next = 0

	// Iterative to survive deep reference chains (PostHog's query graph).
	for (const root of names) {
		if (index.has(root)) continue
		const work: Array<{ node: string; children: string[]; i: number }> = []
		const enter = (node: string) => {
			index.set(node, next)
			low.set(node, next)
			next++
			stack.push(node)
			onStack.add(node)
			work.push({ node, children: [...edges(node)], i: 0 })
		}
		enter(root)
		while (work.length > 0) {
			const frame = work.at(-1)!
			if (frame.i < frame.children.length) {
				const child = frame.children[frame.i++]!
				if (!index.has(child)) enter(child)
				else if (onStack.has(child))
					low.set(frame.node, Math.min(low.get(frame.node)!, index.get(child)!))
				continue
			}
			work.pop()
			const parent = work.at(-1)
			if (parent)
				low.set(
					parent.node,
					Math.min(low.get(parent.node)!, low.get(frame.node)!),
				)
			if (low.get(frame.node) === index.get(frame.node)) {
				const component: string[] = []
				let member: string
				do {
					member = stack.pop()!
					onStack.delete(member)
					component.push(member)
				} while (member !== frame.node)
				out.push(component.sort())
			}
		}
	}
	return out
}
