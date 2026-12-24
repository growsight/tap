import type { OperationDef, OperationRef, TaskDef } from '../manifest.ts'
import type {
	CompositeTaskIR,
	OperationIR,
	ParamIR,
	SchemaNode,
	SiteContractIR,
} from './ir.ts'
import type { OperationLens } from './lens.ts'

import {
	collectSchemaRefs,
	isListResponseSchema,
	resolveSchemaThroughRefs,
} from './ir.ts'
import { deriveIdentityLens } from './lens.ts'

/**
 * Layer 2 (Execution Plan): explicit validation AST covering all 11 schema
 * primitives, plus execution metadata, composite task closures, and raw
 * GET-write route patterns.
 */
export type ValidatorProperty = {
	readonly name: string
	readonly schema: ValidatorNode
}

export type DiscriminatedCase = {
	readonly values: readonly (string | number | boolean)[]
	readonly variant: ValidatorNode
}

export type ValidatorNode =
	| { readonly kind: 'string' }
	| { readonly kind: 'number' }
	| { readonly kind: 'boolean' }
	| { readonly kind: 'null' }
	| { readonly kind: 'unknown' }
	| { readonly kind: 'literal'; readonly value: string | number | boolean }
	| { readonly kind: 'picklist'; readonly values: readonly (string | number)[] }
	| { readonly kind: 'array'; readonly items: ValidatorNode }
	| { readonly kind: 'record'; readonly value: ValidatorNode }
	| {
			readonly kind: 'strictObject'
			readonly properties: readonly ValidatorProperty[]
	  }
	| {
			readonly kind: 'looseObject'
			readonly properties: readonly ValidatorProperty[]
	  }
	| { readonly kind: 'optional'; readonly inner: ValidatorNode }
	| { readonly kind: 'nullable'; readonly inner: ValidatorNode }
	| { readonly kind: 'union'; readonly variants: readonly ValidatorNode[] }
	| {
			readonly kind: 'discriminatedUnion'
			readonly key: string
			readonly cases: readonly DiscriminatedCase[]
			readonly allValues: readonly (string | number | boolean)[]
	  }
	| {
			readonly kind: 'intersection'
			readonly members: readonly ValidatorNode[]
	  }
	| { readonly kind: 'lazy'; readonly ref: number }
	| { readonly kind: 'file' }

export type OperationExecutionPlan = {
	readonly def: OperationDef
	readonly lens: OperationLens
	readonly paramsValidator: ValidatorNode
}

export type CompositeTaskExecutionPlan = {
	readonly def: TaskDef
	readonly submitOp: OperationRef
	readonly pollOp: OperationRef
	readonly resultOp?: OperationRef
}

export type RawWriteRoutePlan = {
	readonly method: 'GET' | 'HEAD'
	/** RegExp source (matched case-insensitively against URL pathname). */
	readonly pattern: string
}

export type SiteExecutionPlan = {
	readonly lib: string
	readonly version: string
	readonly baseUrl: string
	readonly flat?: boolean
	readonly billable: boolean
	readonly writeReads: readonly RawWriteRoutePlan[]
	/** Named validator table referenced by `{ kind: 'lazy', ref: index }`. */
	readonly validators: readonly ValidatorNode[]
	readonly operations: readonly OperationExecutionPlan[]
	readonly tasks: readonly CompositeTaskExecutionPlan[]
}

type DiscriminatedUnionMatch = {
	key: string
	cases: Array<{
		values: readonly (string | number | boolean)[]
		variant: SchemaNode
	}>
	allValues: Array<string | number | boolean>
}

export function findUnionDiscriminator(
	variants: readonly SchemaNode[],
	namedSchemas: Readonly<Record<string, SchemaNode>> | undefined,
): DiscriminatedUnionMatch | undefined {
	if (variants.length < 2) return undefined
	const resolvedObjects: Array<{
		variant: SchemaNode
		props: ReadonlyMap<string, { required: boolean; schema: SchemaNode }>
	}> = []
	for (const variant of variants) {
		const resolved = resolveSchemaThroughRefs(variant, namedSchemas)
		if (!resolved || resolved.kind !== 'object') return undefined
		resolvedObjects.push({
			variant,
			props: new Map(
				resolved.properties.map((p) => [
					p.name,
					{ required: p.required, schema: p.schema },
				]),
			),
		})
	}

	const firstProps = resolvedObjects[0]!.props
	for (const [key, firstProp] of firstProps.entries()) {
		if (!firstProp.required) continue
		const firstEnum = resolveSchemaThroughRefs(firstProp.schema, namedSchemas)
		if (
			!firstEnum ||
			firstEnum.kind !== 'enum' ||
			firstEnum.values.length === 0
		)
			continue

		const seenValues = new Set<string | number | boolean>()
		const cases: Array<{
			values: readonly (string | number | boolean)[]
			variant: SchemaNode
		}> = []
		const allValues: Array<string | number | boolean> = []
		let valid = true

		for (const item of resolvedObjects) {
			const prop = item.props.get(key)
			if (!prop?.required) {
				valid = false
				break
			}
			const resolvedEnum = resolveSchemaThroughRefs(prop.schema, namedSchemas)
			if (
				!resolvedEnum ||
				resolvedEnum.kind !== 'enum' ||
				resolvedEnum.values.length === 0
			) {
				valid = false
				break
			}
			for (const val of resolvedEnum.values) {
				if (seenValues.has(val)) {
					valid = false
					break
				}
				seenValues.add(val)
				allValues.push(val)
			}
			if (!valid) break
			cases.push({ values: resolvedEnum.values, variant: item.variant })
		}

		if (valid) return { key, cases, allValues }
	}
	return undefined
}

export function compileRawRoutePattern(
	baseUrl: string,
	template: string,
): string {
	const basePath = new URL(baseUrl).pathname.replace(/\/$/, '')
	const full = `${basePath}${template}`.replace(/\/$/, '')
	const source = full
		.split(/(\{\+?[^}]+\})/)
		.map((part) =>
			part.startsWith('{+')
				? '.+'
				: part.startsWith('{')
					? '[^/]+'
					: part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
		)
		.join('')
	return `^${source}/?$`
}

function compileEnumValidator(
	values: readonly (string | number | boolean)[],
): ValidatorNode {
	const allStringOrNumber = values.every(
		(v) => typeof v === 'string' || typeof v === 'number',
	)
	if (allStringOrNumber && values.length > 0) {
		return { kind: 'picklist', values: values as readonly (string | number)[] }
	}
	if (values.length === 1) {
		return { kind: 'literal', value: values[0]! }
	}
	return {
		kind: 'union',
		variants: values.map((value) => ({ kind: 'literal', value })),
	}
}

function compileSchemaToValidator(
	node: SchemaNode,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	namedEnums: Readonly<Record<string, readonly (string | number | boolean)[]>>,
	refToIndex: ReadonlyMap<string, number>,
	enumToIndex: ReadonlyMap<string, number>,
	insideIntersection: boolean,
): ValidatorNode {
	switch (node.kind) {
		case 'string':
			return { kind: 'string' }
		case 'number':
			return { kind: 'number' }
		case 'boolean':
			return { kind: 'boolean' }
		case 'null':
			return { kind: 'null' }
		case 'unknown':
			return { kind: 'unknown' }
		case 'file':
			return { kind: 'file' }
		case 'enum':
			return compileEnumValidator(node.values)
		case 'array':
			return {
				kind: 'array',
				items: compileSchemaToValidator(
					node.items,
					namedSchemas,
					namedEnums,
					refToIndex,
					enumToIndex,
					false,
				),
			}
		case 'object': {
			if (node.properties.length === 0 && node.additionalProperties !== false) {
				if (
					node.additionalProperties &&
					typeof node.additionalProperties === 'object'
				) {
					return {
						kind: 'record',
						value: compileSchemaToValidator(
							node.additionalProperties,
							namedSchemas,
							namedEnums,
							refToIndex,
							enumToIndex,
							false,
						),
					}
				}
				return { kind: 'record', value: { kind: 'unknown' } }
			}
			const properties: ValidatorProperty[] = node.properties.map((prop) => {
				const inner = compileSchemaToValidator(
					prop.schema,
					namedSchemas,
					namedEnums,
					refToIndex,
					enumToIndex,
					false,
				)
				return {
					name: prop.name,
					schema: prop.required ? inner : { kind: 'optional', inner },
				}
			})
			return {
				kind:
					node.additionalProperties === false && !insideIntersection
						? 'strictObject'
						: 'looseObject',
				properties,
			}
		}
		case 'union': {
			const nonNull = node.variants.filter((vr) => vr.kind !== 'null')
			const hasNull = nonNull.length < node.variants.length
			if (nonNull.length === 1 && hasNull) {
				return {
					kind: 'nullable',
					inner: compileSchemaToValidator(
						nonNull[0]!,
						namedSchemas,
						namedEnums,
						refToIndex,
						enumToIndex,
						false,
					),
				}
			}
			const disc = findUnionDiscriminator(nonNull, namedSchemas)
			if (disc) {
				const discNode: ValidatorNode = {
					kind: 'discriminatedUnion',
					key: disc.key,
					cases: disc.cases.map((c) => ({
						values: c.values,
						variant: compileSchemaToValidator(
							c.variant,
							namedSchemas,
							namedEnums,
							refToIndex,
							enumToIndex,
							false,
						),
					})),
					allValues: disc.allValues,
				}
				return hasNull ? { kind: 'nullable', inner: discNode } : discNode
			}
			const variants = node.variants.map((vr) =>
				compileSchemaToValidator(
					vr,
					namedSchemas,
					namedEnums,
					refToIndex,
					enumToIndex,
					false,
				),
			)
			return variants.length === 1 ? variants[0]! : { kind: 'union', variants }
		}
		case 'intersection': {
			const members = node.members.map((m) =>
				compileSchemaToValidator(
					m,
					namedSchemas,
					namedEnums,
					refToIndex,
					enumToIndex,
					true,
				),
			)
			return members.length === 1
				? members[0]!
				: { kind: 'intersection', members }
		}
		case 'ref': {
			const idx = refToIndex.get(node.name)
			if (idx === undefined) return { kind: 'unknown' }
			return { kind: 'lazy', ref: idx }
		}
		case 'enumRef': {
			const idx = enumToIndex.get(node.name)
			if (idx !== undefined) return { kind: 'lazy', ref: idx }
			const values = namedEnums[node.name]
			return values ? compileEnumValidator(values) : { kind: 'unknown' }
		}
	}
}

function compileParamsValidator(
	params: readonly ParamIR[],
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	namedEnums: Readonly<Record<string, readonly (string | number | boolean)[]>>,
	refToIndex: ReadonlyMap<string, number>,
	enumToIndex: ReadonlyMap<string, number>,
): ValidatorNode {
	if (params.length === 0) {
		return { kind: 'strictObject', properties: [] }
	}
	return {
		kind: 'strictObject',
		properties: params.map((p) => {
			const inner = compileSchemaToValidator(
				p.schema,
				namedSchemas,
				namedEnums,
				refToIndex,
				enumToIndex,
				false,
			)
			return {
				name: p.name,
				schema: p.required ? inner : { kind: 'optional', inner },
			}
		}),
	}
}

function toRuntimeOperationDef(
	op: OperationIR,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
): OperationDef {
	return {
		id: op.id,
		domain: op.domain,
		fn: op.fn,
		method: op.method,
		path: op.path,
		...(op.baseUrl ? { baseUrl: op.baseUrl } : {}),
		effect: op.effect,
		billable: op.billable,
		...(op.costHint ? { costHint: op.costHint } : {}),
		params: op.params.map((p) => ({
			name: p.name,
			in: p.in,
			required: p.required,
			...(p.serializeArray ? { serializeArray: p.serializeArray } : {}),
		})),
		...(op.bodyRoot ? { bodyRoot: true } : {}),
		...(op.bodyWrap ? { bodyWrap: op.bodyWrap } : {}),
		...(isListResponseSchema(op.response, namedSchemas)
			? { responseList: true }
			: {}),
		...(op.body ? { body: op.body } : {}),
		...(op.responseKind ? { response: op.responseKind } : {}),
		...(op.mediaDownload ? { mediaDownload: op.mediaDownload } : {}),
	}
}

function collectEnumRefs(node: SchemaNode, out: Set<string>): void {
	switch (node.kind) {
		case 'enumRef':
			out.add(node.name)
			return
		case 'array':
			collectEnumRefs(node.items, out)
			return
		case 'object':
			for (const p of node.properties) collectEnumRefs(p.schema, out)
			if (typeof node.additionalProperties === 'object') {
				collectEnumRefs(node.additionalProperties, out)
			}
			return
		case 'union':
			for (const v of node.variants) collectEnumRefs(v, out)
			return
		case 'intersection':
			for (const m of node.members) collectEnumRefs(m, out)
			return
		default:
			return
	}
}

/**
 * Compiles a Normalized Contract (`SiteContractIR`) into a self-contained
 * `SiteExecutionPlan` (param-only validators, runtime OperationDefs, composite
 * task closures, and precompiled raw GET-write route patterns).
 */
export function compileExecutionPlan(
	contract: SiteContractIR,
): SiteExecutionPlan {
	const namedSchemas = contract.namedSchemas
	const namedEnums = contract.namedEnums ?? {}

	// Collect ONLY schemas and enums reachable from operation params (zero response schemas!).
	const paramSchemaNames = new Set<string>()
	const paramEnumNames = new Set<string>()
	const queue: string[] = []

	for (const op of contract.operations) {
		for (const p of op.params) {
			const refs = new Set<string>()
			collectSchemaRefs(p.schema, refs)
			for (const r of refs) {
				if (r in namedSchemas && !paramSchemaNames.has(r)) {
					paramSchemaNames.add(r)
					queue.push(r)
				}
			}
			collectEnumRefs(p.schema, paramEnumNames)
		}
	}
	while (queue.length > 0) {
		const name = queue.pop()!
		const schema = namedSchemas[name]!
		collectEnumRefs(schema, paramEnumNames)
		const refs = new Set<string>()
		collectSchemaRefs(schema, refs)
		for (const r of refs) {
			if (r in namedSchemas && !paramSchemaNames.has(r)) {
				paramSchemaNames.add(r)
				queue.push(r)
			}
		}
	}

	const sortedSchemaNames = [...paramSchemaNames].sort()
	const sortedEnumNames = [...paramEnumNames]
		.filter((n) => n in namedEnums)
		.sort()

	const refToIndex = new Map<string, number>()
	const enumToIndex = new Map<string, number>()
	let nextIdx = 0
	for (const name of sortedSchemaNames) refToIndex.set(name, nextIdx++)
	for (const name of sortedEnumNames) enumToIndex.set(name, nextIdx++)

	const validators: ValidatorNode[] = []
	for (const name of sortedSchemaNames) {
		validators.push(
			compileSchemaToValidator(
				namedSchemas[name]!,
				namedSchemas,
				namedEnums,
				refToIndex,
				enumToIndex,
				false,
			),
		)
	}
	for (const name of sortedEnumNames) {
		validators.push(compileEnumValidator(namedEnums[name]!))
	}

	const operations: OperationExecutionPlan[] = contract.operations.map((op) => {
		const def = toRuntimeOperationDef(op, namedSchemas)
		return {
			def,
			lens: op.lens ?? deriveIdentityLens(def),
			paramsValidator: compileParamsValidator(
				op.params,
				namedSchemas,
				namedEnums,
				refToIndex,
				enumToIndex,
			),
		}
	})

	const writeReads: RawWriteRoutePlan[] = contract.operations
		.filter(
			(op) =>
				(op.method === 'GET' || op.method === 'HEAD') && op.effect === 'write',
		)
		.map((op) => ({
			method: op.method as 'GET' | 'HEAD',
			pattern: compileRawRoutePattern(op.baseUrl ?? contract.baseUrl, op.path),
		}))

	const tasks: CompositeTaskExecutionPlan[] = (contract.tasks ?? []).map(
		(t: CompositeTaskIR) => ({
			def: {
				id: t.id,
				domain: t.domain,
				fn: t.fn,
				effect: t.effect,
				billable: t.billable,
				...(t.summary ? { summary: t.summary } : {}),
				task: t.task,
			},
			submitOp: t.submitOp,
			pollOp: t.pollOp,
			...(t.resultOp ? { resultOp: t.resultOp } : {}),
		}),
	)

	return {
		lib: contract.lib,
		version: contract.version,
		baseUrl: contract.baseUrl,
		...(contract.flat ? { flat: true } : {}),
		billable: contract.operations.some((op) => op.billable),
		writeReads,
		validators,
		operations,
		tasks,
	}
}
