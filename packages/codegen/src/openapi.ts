import type {
	OperationEffect,
	WireBody,
	WireContract,
	WireOperation,
	WireParam,
	WireParamLocation,
} from '@celados/tap-core'

import { operationRef } from '@celados/tap-core'

import type {
	ObjectPropertyIR,
	OperationIR,
	ParsedSpecIR,
	SchemaNode,
} from './ir.ts'

import { flattenWireContract } from './flatten.ts'
import {
	sanitizeDocLine,
	toCamelCase,
	toPascalCase,
	toSafeTypeName,
} from './naming.ts'

export type OpenApiParseOptions = {
	/** The site: every operation's id is its `OperationRef` under it. */
	lib: string
	/** Flat site: refs are `<lib>/<fn>`. */
	flat?: boolean
	baseUrl?: string
	defaultBillable?: boolean
	flatDomain?: string
}

type JsonObject = Record<string, unknown>

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete'])
const UNSUPPORTED_METHODS = new Set(['head', 'options', 'trace'])

const REQUEST_MEDIA_TYPES = [
	'application/json',
	'multipart/form-data',
	'application/x-www-form-urlencoded',
	'application/octet-stream',
]
const TEXT_MEDIA_TYPES =
	/^(?:text\/|application\/(?:x-ndjson|xml|javascript|yaml|x-yaml)$)/

function pickRequestMediaType(source: string, mediaTypes: string[]): string {
	const normalized = new Map(
		mediaTypes.map((t) => [t.split(';')[0]!.trim().toLowerCase(), t]),
	)
	const chosen =
		REQUEST_MEDIA_TYPES.find((t) => normalized.has(t)) ??
		[...normalized.keys()].find((t) => TEXT_MEDIA_TYPES.test(t))
	if (!chosen)
		throw new Error(
			`${source}: unsupported request body media types ${mediaTypes.join(', ')}`,
		)
	return normalized.get(chosen)!
}

// Whether a multipart field carries bytes: `format: binary` (or an array of
// such), the OpenAPI 3.0 spelling of a file part.
function binaryField(root: JsonObject, raw: unknown): 'none' | 'one' | 'list' {
	const schema = resolveRef(root, raw)
	if (!schema) return 'none'
	if (schema['format'] === 'binary') return 'one'
	if (schema['type'] === 'array')
		return binaryField(root, schema['items']) === 'one' ? 'list' : 'none'
	return 'none'
}

function resolveRef(root: JsonObject, node: unknown): JsonObject | undefined {
	if (typeof node !== 'object' || node === null) return undefined
	const obj = node as JsonObject
	if (typeof obj['$ref'] !== 'string') return obj
	const ref = obj['$ref']
	if (!ref.startsWith('#/')) return undefined
	const parts = ref.slice(2).split('/')
	let current: unknown = root
	for (const part of parts) {
		if (typeof current !== 'object' || current === null) return undefined
		const key = part.replace(/~1/g, '/').replace(/~0/g, '~')
		current = (current as JsonObject)[key]
	}
	return typeof current === 'object' && current !== null
		? (current as JsonObject)
		: undefined
}

// Requests omit `readOnly` properties (server-assigned ids, timestamps) and
// responses omit `writeOnly` ones (passwords, secrets).
type Direction = 'request' | 'response'

type OpenApiSchemaContext = {
	root: JsonObject
	direction: Direction
	namedSchemas: Record<string, SchemaNode>
	refToTypeName: Map<string, string>
	usedTypeNames: Set<string>
	resolving: Set<string>
	// Whether a component's closure has readOnly/writeOnly properties, i.e.
	// needs a separate request view.
	directional: Map<string, boolean>
}

function omittedIn(
	root: JsonObject,
	raw: unknown,
	direction: Direction,
): boolean {
	const flag = direction === 'request' ? 'readOnly' : 'writeOnly'
	if (typeof raw !== 'object' || raw === null) return false
	const obj = raw as JsonObject
	if (obj[flag] === true) return true
	const target =
		typeof obj['$ref'] === 'string' ? resolveRef(root, obj) : undefined
	return target?.[flag] === true
}

function isDirectional(ctx: OpenApiSchemaContext, ref: string): boolean {
	const known = ctx.directional.get(ref)
	if (known !== undefined) return known
	ctx.directional.set(ref, false) // cycles resolve through the other members
	const visit = (node: unknown): boolean => {
		if (typeof node !== 'object' || node === null) return false
		if (Array.isArray(node)) return node.some(visit)
		const obj = node as JsonObject
		if (typeof obj['$ref'] === 'string') return isDirectional(ctx, obj['$ref'])
		const props = obj['properties']
		if (typeof props === 'object' && props !== null)
			for (const prop of Object.values(props as JsonObject)) {
				const p = prop as JsonObject | null
				if (p && (p['readOnly'] === true || p['writeOnly'] === true))
					return true
				if (visit(prop)) return true
			}
		return ['items', 'additionalProperties', 'allOf', 'oneOf', 'anyOf'].some(
			(key) => visit(obj[key]),
		)
	}
	const result = visit(resolveRef(ctx.root, { $ref: ref }))
	ctx.directional.set(ref, result)
	return result
}

function extractComponentSchemaName(ref: string): string | undefined {
	const prefix = ref.startsWith('#/components/schemas/')
		? '#/components/schemas/'
		: ref.startsWith('#/definitions/')
			? '#/definitions/'
			: undefined
	if (!prefix) return undefined
	const tail = ref.slice(prefix.length)
	if (!tail || tail.includes('/')) return undefined
	return tail.replace(/~1/g, '/').replace(/~0/g, '~')
}

function countRefUsages(spec: JsonObject): Map<string, number> {
	const counts = new Map<string, number>()
	function walk(node: unknown): void {
		if (!node || typeof node !== 'object') return
		if (Array.isArray(node)) {
			for (const item of node) walk(item)
			return
		}
		const obj = node as JsonObject
		if (typeof obj['$ref'] === 'string') {
			const ref = obj['$ref']
			counts.set(ref, (counts.get(ref) ?? 0) + 1)
		}
		for (const val of Object.values(obj)) {
			walk(val)
		}
	}
	const paths = (spec['paths'] ?? {}) as Record<string, JsonObject>
	for (const pathItem of Object.values(paths)) {
		if (!pathItem || typeof pathItem !== 'object') continue
		walk(pathItem['parameters'])
		for (const [methodKey, rawOp] of Object.entries(pathItem)) {
			if (!HTTP_METHODS.has(methodKey.toLowerCase())) continue
			if (!rawOp || typeof rawOp !== 'object') continue
			const opObj = rawOp as JsonObject
			walk(opObj['parameters'])
			const reqBody = resolveRef(spec, opObj['requestBody'])
			const reqContent = reqBody?.['content'] as JsonObject | undefined
			walk(
				(reqContent?.['application/json'] as JsonObject | undefined)?.[
					'schema'
				],
			)
			const responses = opObj['responses'] as JsonObject | undefined
			if (responses && typeof responses === 'object') {
				const successKey = ['200', '201', '202', 'default'].find(
					(k) => k in responses,
				)
				if (successKey) {
					const respObj = resolveRef(spec, responses[successKey])
					const content = respObj?.['content'] as JsonObject | undefined
					const jsonContent =
						(content?.['application/json'] as JsonObject | undefined) ??
						(content?.['*/*'] as JsonObject | undefined)
					walk(jsonContent?.['schema'])
				}
			}
		}
	}
	walk((spec['components'] as JsonObject | undefined)?.['schemas'])
	walk(spec['definitions'])
	return counts
}

// A type `X` also owns the valibot schema name `XSchema`; a component
// literally named `XSchema` (PostHog has some) must not take it.
function allocateTypeName(rawName: string, usedTypeNames: Set<string>): string {
	const base = toSafeTypeName(rawName)
	let candidate = base
	let suffix = 2
	while (
		usedTypeNames.has(candidate) ||
		usedTypeNames.has(`${candidate}Schema`)
	) {
		candidate = `${base}${suffix}`
		suffix++
	}
	usedTypeNames.add(candidate)
	usedTypeNames.add(`${candidate}Schema`)
	return candidate
}

function registerNamedRef(
	ref: string,
	ctx: OpenApiSchemaContext,
	inlineStack: Set<string>,
	outerDescription?: string,
): SchemaNode {
	// Follow chained pure-$ref aliases while guarding against direct cycles.
	let currentRef = ref
	const aliasVisited = new Set<string>()
	let target = resolveRef(ctx.root, { $ref: currentRef })
	while (
		target &&
		typeof target['$ref'] === 'string' &&
		Object.keys(target).every((k) => k === '$ref' || k === 'description')
	) {
		if (aliasVisited.has(currentRef)) return { kind: 'unknown' }
		aliasVisited.add(currentRef)
		currentRef = target['$ref']
		target = resolveRef(ctx.root, { $ref: currentRef })
	}
	if (!target) return { kind: 'unknown' }

	const rawName = extractComponentSchemaName(currentRef)
	if (!rawName) {
		if (inlineStack.has(currentRef)) return { kind: 'unknown' }
		const nextInline = new Set(inlineStack)
		nextInline.add(currentRef)
		return convertOpenApiSchemaBody(target, ctx, nextInline)
	}

	// A component with readOnly/writeOnly fields has two views: `X` for
	// responses and `XInput` for requests.
	const input = ctx.direction === 'request' && isDirectional(ctx, currentRef)
	const key = input ? `${currentRef}#input` : currentRef
	let typeName = ctx.refToTypeName.get(key)
	if (!typeName) {
		typeName = allocateTypeName(
			input ? `${rawName}Input` : rawName,
			ctx.usedTypeNames,
		)
		ctx.refToTypeName.set(key, typeName)
	}
	if (!(typeName in ctx.namedSchemas) && !ctx.resolving.has(key)) {
		ctx.resolving.add(key)
		ctx.namedSchemas[typeName] = convertOpenApiSchemaBody(
			target,
			ctx,
			new Set(),
		)
		ctx.resolving.delete(key)
	}

	const description =
		outerDescription ??
		sanitizeDocLine(
			typeof target['description'] === 'string'
				? target['description']
				: undefined,
		)
	return description
		? { kind: 'ref', name: typeName, description }
		: { kind: 'ref', name: typeName }
}

function convertOpenApiSchema(
	rawNode: unknown,
	ctx: OpenApiSchemaContext,
	inlineStack: Set<string>,
): SchemaNode {
	if (typeof rawNode !== 'object' || rawNode === null) {
		return { kind: 'unknown' }
	}
	const rawObj = rawNode as JsonObject
	if (typeof rawObj['$ref'] === 'string') {
		const outerDesc = sanitizeDocLine(
			typeof rawObj['description'] === 'string'
				? rawObj['description']
				: undefined,
		)
		return registerNamedRef(rawObj['$ref'], ctx, inlineStack, outerDesc)
	}
	return convertOpenApiSchemaBody(rawObj, ctx, inlineStack)
}

function convertOpenApiSchemaBody(
	schema: JsonObject,
	ctx: OpenApiSchemaContext,
	inlineStack: Set<string>,
): SchemaNode {
	const description = sanitizeDocLine(
		typeof schema['description'] === 'string'
			? schema['description']
			: undefined,
	)

	// Handle oneOf / anyOf (unwrap single-variant wrapper like DataForSEO's `oneOf: [{ $ref }]`).
	const unionSrc = Array.isArray(schema['oneOf'])
		? schema['oneOf']
		: Array.isArray(schema['anyOf'])
			? schema['anyOf']
			: undefined
	if (unionSrc && unionSrc.length > 0) {
		const variants = unionSrc.map((v) =>
			convertOpenApiSchema(v, ctx, inlineStack),
		)
		const nullable = schema['nullable'] === true
		if (variants.length === 1) {
			const single = variants[0]!
			if (nullable && single.kind !== 'null') {
				return {
					kind: 'union',
					variants: [single, { kind: 'null' }],
					description,
				}
			}
			return description && !('description' in single && single.description)
				? ({ ...single, description } as SchemaNode)
				: single
		}
		return {
			kind: 'union',
			variants: nullable ? [...variants, { kind: 'null' }] : variants,
			description,
		}
	}

	// Handle allOf: keep named $ref bases as intersection members so inheritance
	// (e.g. DataForSEO BaseResponseInfo + { tasks }) stays compact and non-duplicative.
	if (Array.isArray(schema['allOf']) && schema['allOf'].length > 0) {
		const parts = schema['allOf']
			.map((part) => convertOpenApiSchema(part, ctx, inlineStack))
			.filter(
				(part) =>
					part.kind !== 'unknown' &&
					!(
						part.kind === 'object' &&
						part.properties.length === 0 &&
						!part.additionalProperties
					),
			)
		if (parts.length === 1) {
			const only = parts[0]!
			return schema['nullable'] === true && only.kind !== 'null'
				? { kind: 'union', variants: [only, { kind: 'null' }], description }
				: only
		}
		if (parts.length > 1) {
			const allPlainObjects = parts.every((p) => p.kind === 'object')
			let composed: SchemaNode
			if (allPlainObjects) {
				const mergedProps: ObjectPropertyIR[] = []
				const seenPropNames = new Set<string>()
				for (const part of parts) {
					if (part.kind !== 'object') continue
					for (const prop of part.properties) {
						if (!seenPropNames.has(prop.name)) {
							seenPropNames.add(prop.name)
							mergedProps.push(prop)
						}
					}
				}
				composed = { kind: 'object', properties: mergedProps, description }
			} else {
				composed = { kind: 'intersection', members: parts, description }
			}
			return schema['nullable'] === true
				? { kind: 'union', variants: [composed, { kind: 'null' }], description }
				: composed
		}
	}

	// `const` (OpenAPI 3.1) is a one-value enum: discriminators such as
	// PostHog's `kind: { const: 'HogQLQuery' }` rely on it.
	const constValue = schema['const']
	if (
		typeof constValue === 'string' ||
		typeof constValue === 'number' ||
		typeof constValue === 'boolean'
	)
		return { kind: 'enum', values: [constValue], description }

	// Handle enum literals
	if (Array.isArray(schema['enum'])) {
		const values = schema['enum'].filter(
			(v): v is string | number | boolean =>
				typeof v === 'string' ||
				typeof v === 'number' ||
				typeof v === 'boolean',
		)
		const hasNull = schema['enum'].includes(null) || schema['nullable'] === true
		if (values.length > 0) {
			const enumNode: SchemaNode = { kind: 'enum', values, description }
			return hasNull
				? { kind: 'union', variants: [enumNode, { kind: 'null' }], description }
				: enumNode
		}
	}

	const rawType = schema['type']
	const isNullableArray = Array.isArray(rawType) && rawType.includes('null')
	const nullable = schema['nullable'] === true || isNullableArray
	const schemaType = Array.isArray(rawType)
		? rawType.find((t) => t !== 'null')
		: rawType

	let baseNode: SchemaNode
	if (schemaType === 'integer' || schemaType === 'number') {
		baseNode = {
			kind: 'number',
			integer: schemaType === 'integer',
			minimum:
				typeof schema['minimum'] === 'number' ? schema['minimum'] : undefined,
			maximum:
				typeof schema['maximum'] === 'number' ? schema['maximum'] : undefined,
			description,
		}
	} else if (schemaType === 'boolean') {
		baseNode = { kind: 'boolean', description }
	} else if (schemaType === 'array') {
		const items = convertOpenApiSchema(schema['items'], ctx, inlineStack)
		baseNode = { kind: 'array', items, description }
	} else if (
		schemaType === 'object' ||
		(typeof schema['properties'] === 'object' && schema['properties'] !== null)
	) {
		const requiredSet = new Set(
			Array.isArray(schema['required'])
				? schema['required'].filter((r): r is string => typeof r === 'string')
				: [],
		)
		const properties: ObjectPropertyIR[] = []
		if (
			typeof schema['properties'] === 'object' &&
			schema['properties'] !== null
		) {
			for (const [propName, propVal] of Object.entries(
				schema['properties'] as JsonObject,
			)) {
				if (omittedIn(ctx.root, propVal, ctx.direction)) continue
				const propSchema = convertOpenApiSchema(propVal, ctx, inlineStack)
				properties.push({
					name: propName,
					schema: propSchema,
					required: requiredSet.has(propName),
					description:
						'description' in propSchema &&
						typeof propSchema.description === 'string'
							? propSchema.description
							: undefined,
				})
			}
		}
		const addl = schema['additionalProperties']
		const additionalProperties =
			typeof addl === 'boolean'
				? addl
				: typeof addl === 'object' && addl !== null
					? convertOpenApiSchema(addl, ctx, inlineStack)
					: undefined
		baseNode = { kind: 'object', properties, additionalProperties, description }
	} else if (schemaType === 'string') {
		baseNode = {
			kind: 'string',
			format:
				typeof schema['format'] === 'string' ? schema['format'] : undefined,
			description,
		}
	} else if (schemaType === 'null') {
		baseNode = { kind: 'null' }
	} else {
		baseNode = { kind: 'unknown', description }
	}

	if (nullable && baseNode.kind !== 'null') {
		return {
			kind: 'union',
			variants: [baseNode, { kind: 'null' }],
			description,
		}
	}
	return baseNode
}

function unwrapRawSchema(
	root: JsonObject,
	rawNode: unknown,
	seen: Set<string>,
): JsonObject | undefined {
	if (typeof rawNode !== 'object' || rawNode === null) return undefined
	const obj = rawNode as JsonObject
	if (typeof obj['$ref'] === 'string') {
		if (seen.has(obj['$ref'])) return undefined
		const nextSeen = new Set(seen)
		nextSeen.add(obj['$ref'])
		const resolved = resolveRef(root, obj)
		return resolved ? unwrapRawSchema(root, resolved, nextSeen) : undefined
	}
	const unionSrc = Array.isArray(obj['oneOf'])
		? obj['oneOf']
		: Array.isArray(obj['anyOf'])
			? obj['anyOf']
			: undefined
	if (unionSrc && unionSrc.length === 1) {
		return unwrapRawSchema(root, unionSrc[0], seen)
	}
	return obj
}

function extractRawBodyObjectProps(
	rawSchema: unknown,
	ctx: OpenApiSchemaContext,
	seen: Set<string>,
): ObjectPropertyIR[] | undefined {
	const resolved = unwrapRawSchema(ctx.root, rawSchema, seen)
	if (!resolved) return undefined

	if (Array.isArray(resolved['allOf']) && resolved['allOf'].length > 0) {
		const merged: ObjectPropertyIR[] = []
		const seenNames = new Set<string>()
		for (const part of resolved['allOf']) {
			const partProps = extractRawBodyObjectProps(part, ctx, seen)
			if (!partProps) continue
			for (const prop of partProps) {
				if (!seenNames.has(prop.name)) {
					seenNames.add(prop.name)
					merged.push(prop)
				}
			}
		}
		return merged.length > 0 ? merged : undefined
	}

	if (
		typeof resolved['properties'] === 'object' &&
		resolved['properties'] !== null
	) {
		const requiredSet = new Set(
			Array.isArray(resolved['required'])
				? resolved['required'].filter((r): r is string => typeof r === 'string')
				: [],
		)
		const props: ObjectPropertyIR[] = []
		for (const [propName, propVal] of Object.entries(
			resolved['properties'] as JsonObject,
		)) {
			if (omittedIn(ctx.root, propVal, ctx.direction)) continue
			const propSchema = convertOpenApiSchema(propVal, ctx, new Set())
			props.push({
				name: propName,
				schema: propSchema,
				required: requiredSet.has(propName),
				description:
					'description' in propSchema &&
					typeof propSchema.description === 'string'
						? propSchema.description
						: undefined,
			})
		}
		return props
	}
	return undefined
}

function normalizeHttpPathOperationId(
	rawOpId: string,
	path: string,
	method: string,
	domain: string,
): string {
	// Extract optional semantic action suffix from HubSpot-style `get-/crm/v3/objects/contacts_getPage`.
	let actionSuffix = ''
	const underscoreIdx = rawOpId.lastIndexOf('_')
	if (underscoreIdx > 0) {
		const candidate = rawOpId.slice(underscoreIdx + 1)
		if (candidate && !candidate.includes('/')) {
			actionSuffix = candidate
		}
	}

	const domainKebab = domain
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.toLowerCase()
	const domainFlat = domain.toLowerCase()
	const rawSegments = path
		.split('/')
		.filter((s) => s.length > 0 && !s.startsWith('{'))
	// Strip leading namespace/version/domain segments (`crm`, `marketing`, `v3`, `v4`, `2026-03`, `objects`, `<domain>`).
	let idx = 0
	const noise = new Set(['crm', 'marketing', 'objects', 'account-info'])
	while (idx < rawSegments.length) {
		const seg = rawSegments[idx]!.toLowerCase()
		if (
			noise.has(seg) ||
			/^v\d+$/.test(seg) ||
			/^\d{4}-\d{2}/.test(seg) ||
			/^\d+-\d+$/.test(seg) ||
			seg === domainKebab ||
			seg.replace(/[^a-z0-9]/g, '') === domainFlat
		) {
			idx++
		} else {
			break
		}
	}
	const tail = rawSegments.slice(idx)
	const tailCamel = tail.length > 0 ? toCamelCase(tail.join('_')) : ''

	if (actionSuffix) {
		const cleanSuffix = actionSuffix.replace(/^do([A-Z])/, '$1')
		const suffixCamel = toCamelCase(cleanSuffix)
		if (!tailCamel) return suffixCamel
		const tailLower = tailCamel.toLowerCase()
		const suffixLower = suffixCamel.toLowerCase()
		// Avoid duplication like `batchReadRead` or `searchSearch` or `batchCreateBatchCreate`.
		if (tailLower.endsWith(suffixLower) || suffixLower.startsWith(tailLower)) {
			return suffixLower.length >= tailLower.length ? suffixCamel : tailCamel
		}
		if (
			suffixLower === 'getpage' ||
			suffixLower === 'getbyid' ||
			suffixLower === 'getall'
		) {
			return toCamelCase(`${tail.join('_')}_${cleanSuffix}`)
		}
		return toCamelCase(`${tail.join('_')}_${cleanSuffix}`)
	}

	if (tail.length > 0) {
		return toCamelCase(`${method}_${tail.join('_')}`)
	}
	return toCamelCase(method === 'get' ? 'list' : method)
}

function deriveDomainAndFn(
	path: string,
	method: string,
	opObj: JsonObject,
	options: {
		flatDomain?: string
	},
): { domain: string; fn: string } {
	const tags = Array.isArray(opObj['tags'])
		? opObj['tags'].filter((t): t is string => typeof t === 'string')
		: []
	const segments = path
		.split('/')
		.filter((s) => s.length > 0 && !s.startsWith('{'))

	const rawDomain = options.flatDomain ?? tags[0] ?? segments[0] ?? 'general'
	const domain = toCamelCase(rawDomain)

	let rawFn =
		typeof opObj['operationId'] === 'string' ? opObj['operationId'] : ''
	if (/^(?:get|post|put|patch|delete)-\//i.test(rawFn)) {
		return {
			domain,
			fn: normalizeHttpPathOperationId(rawFn, path, method, domain),
		}
	}
	if (rawFn.includes('.')) {
		rawFn = rawFn.split('.').slice(1).join('_')
	}
	if (!rawFn) {
		rawFn =
			segments.length > 1
				? segments.slice(1).join('_')
				: `${method}_${segments[0] ?? 'call'}`
	}

	const fn = toCamelCase(rawFn)
	return { domain, fn }
}

function isArraySchema(
	node: SchemaNode,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
): boolean {
	let current: SchemaNode | undefined = node
	const seen = new Set<string>()
	while (current) {
		if (current.kind === 'array') return true
		if (current.kind === 'ref') {
			if (seen.has(current.name)) return false
			seen.add(current.name)
			current = namedSchemas[current.name]
			continue
		}
		if (current.kind === 'union') {
			const nonNull = current.variants.filter((v) => v.kind !== 'null')
			if (nonNull.length === 1) {
				current = nonNull[0]
				continue
			}
		}
		return false
	}
	return false
}

function resolveRefAliasChain(
	root: JsonObject,
	initialRef: string,
): { finalRef: string; target: JsonObject } | undefined {
	let currentRef = initialRef
	const aliasVisited = new Set<string>()
	let target = resolveRef(root, { $ref: currentRef })
	while (
		target &&
		typeof target['$ref'] === 'string' &&
		Object.keys(target).every((k) => k === '$ref' || k === 'description')
	) {
		if (aliasVisited.has(currentRef)) return undefined
		aliasVisited.add(currentRef)
		currentRef = target['$ref']
		target = resolveRef(root, { $ref: currentRef })
	}
	return target ? { finalRef: currentRef, target } : undefined
}

// What a success answers when it declares no JSON: text for textual types
// (CSV, NDJSON, SSE, HTML, diffs), otherwise bytes.
function successResponseKind(
	root: JsonObject,
	opObj: JsonObject,
): 'text' | 'binary' | undefined {
	const responses = opObj['responses'] as JsonObject | undefined
	if (!responses || typeof responses !== 'object') return undefined
	const successKey = ['200', '201', '202', 'default'].find(
		(k) => k in responses,
	)
	const types = Object.keys(
		(resolveRef(root, responses[successKey ?? ''])?.['content'] ??
			{}) as JsonObject,
	)
	if (types.length === 0) return undefined
	if (
		types.some(
			(t) =>
				t === '*/*' ||
				t.split(';')[0] === 'application/json' ||
				t.split(';')[0]!.endsWith('+json'),
		)
	)
		return undefined
	return types.some((t) => TEXT_MEDIA_TYPES.test(t)) ? 'text' : 'binary'
}

function extractSuccessResponseSchema(
	opObj: JsonObject,
	ctx: OpenApiSchemaContext,
	refCounts: ReadonlyMap<string, number>,
): SchemaNode {
	const responses = opObj['responses'] as JsonObject | undefined
	if (!responses || typeof responses !== 'object') return { kind: 'unknown' }
	const successKey = ['200', '201', '202', 'default'].find(
		(k) => k in responses,
	)
	if (!successKey) return { kind: 'unknown' }
	const respObj = resolveRef(ctx.root, responses[successKey])
	if (!respObj) return { kind: 'unknown' }
	const content = respObj['content'] as JsonObject | undefined
	const jsonType = Object.keys(content ?? {}).find(
		(t) =>
			t === '*/*' ||
			t.split(';')[0] === 'application/json' ||
			t.split(';')[0]!.endsWith('+json'),
	)
	const jsonContent = jsonType
		? (content?.[jsonType] as JsonObject | undefined)
		: undefined
	const rawSchema = jsonContent?.['schema']
	if (!rawSchema || typeof rawSchema !== 'object') return { kind: 'unknown' }

	const rawObj = rawSchema as JsonObject
	if (typeof rawObj['$ref'] === 'string') {
		const resolved = resolveRefAliasChain(ctx.root, rawObj['$ref'])
		if (!resolved) return { kind: 'unknown' }
		if (
			extractComponentSchemaName(resolved.finalRef) &&
			(refCounts.get(resolved.finalRef) ?? 0) <= 1
		) {
			// Single-use direct $ref response: unwrap outer body so parseOpenApiSpec
			// names it `${Domain}${Fn}Response` without emitting a duplicate alias.
			return convertOpenApiSchemaBody(resolved.target, ctx, new Set())
		}
		return registerNamedRef(resolved.finalRef, ctx, new Set())
	}

	return convertOpenApiSchema(rawSchema, ctx, new Set())
}

export function parseOpenApiSpecToWire(
	spec: JsonObject,
	options: OpenApiParseOptions,
): WireContract {
	const servers = Array.isArray(spec['servers']) ? spec['servers'] : []
	const firstServer = servers[0]
	const serverUrl =
		typeof firstServer === 'object' &&
		firstServer !== null &&
		typeof (firstServer as JsonObject)['url'] === 'string'
			? ((firstServer as JsonObject)['url'] as string)
			: ''
	const baseUrl = options.baseUrl ?? serverUrl

	const paths = (spec['paths'] ?? {}) as Record<string, JsonObject>
	const operations: WireOperation[] = []
	const usedIds = new Set<string>()
	const refCounts = countRefUsages(spec)
	// Both views share the named-schema tables.
	const ctx: OpenApiSchemaContext = {
		root: spec,
		direction: 'request',
		namedSchemas: {},
		refToTypeName: new Map(),
		usedTypeNames: new Set(),
		resolving: new Set(),
		directional: new Map(),
	}
	const responseCtx: OpenApiSchemaContext = { ...ctx, direction: 'response' }

	for (const [pathKey, pathItem] of Object.entries(paths)) {
		if (!pathItem || typeof pathItem !== 'object') continue
		const sharedParams = Array.isArray(pathItem['parameters'])
			? pathItem['parameters']
			: []

		for (const [methodKey, rawOp] of Object.entries(pathItem)) {
			const lowerMethod = methodKey.toLowerCase()
			const source = `${lowerMethod.toUpperCase()} ${pathKey}`
			if (UNSUPPORTED_METHODS.has(lowerMethod))
				throw new Error(`${source}: unsupported HTTP method`)
			if (!HTTP_METHODS.has(lowerMethod)) continue
			if (!rawOp || typeof rawOp !== 'object') continue
			const opObj = rawOp as JsonObject
			const method = lowerMethod.toUpperCase() as OperationIR['method']

			const derived = deriveDomainAndFn(pathKey, lowerMethod, opObj, {
				flatDomain: options.flatDomain,
			})
			const ref = (d: string, f: string) =>
				operationRef(options.lib, d, f, options.flat)
			const domain = derived.domain
			let fn = derived.fn
			let id = ref(domain, fn)
			if (usedIds.has(id)) {
				fn = toCamelCase(`${lowerMethod}_${fn}`)
				id = ref(domain, fn)
			}
			let suffix = 2
			while (usedIds.has(id)) {
				fn = `${fn}${suffix}`
				id = ref(domain, fn)
				suffix++
			}
			usedIds.add(id)

			const params: WireParam[] = []
			const seenParams = new Set<string>()
			const opParams = [
				...sharedParams,
				...(Array.isArray(opObj['parameters']) ? opObj['parameters'] : []),
			]

			for (const rawParam of opParams) {
				const param = resolveRef(spec, rawParam)
				if (!param) continue
				const name = typeof param['name'] === 'string' ? param['name'] : ''
				const loc = param['in']
				if (loc === 'cookie')
					throw new Error(`${source}: cookie param "${name}" is not supported`)
				if (!name || (loc !== 'path' && loc !== 'query' && loc !== 'header'))
					continue
				if (seenParams.has(name)) continue
				seenParams.add(name)

				const paramSchema = convertOpenApiSchema(
					param['schema'],
					ctx,
					new Set(),
				)
				const serializeArray = isArraySchema(paramSchema, ctx.namedSchemas)
					? param['explode'] === true
						? 'repeat'
						: 'comma'
					: undefined

				params.push({
					name,
					in: loc as WireParamLocation,
					required: loc === 'path' || param['required'] === true,
					schema: paramSchema,
					description: sanitizeDocLine(
						typeof param['description'] === 'string'
							? param['description']
							: undefined,
					),
					serializeArray,
				})
			}

			// Lossless request body extraction: keep the wire body strictly separate
			// from path/query/header params without flattening or dropping colliding fields.
			let wireBody: WireBody | undefined
			const reqBody = resolveRef(spec, opObj['requestBody'])
			const content = (reqBody?.['content'] ?? {}) as Record<
				string,
				JsonObject | undefined
			>
			const mediaTypes = Object.keys(content)
			if (mediaTypes.length > 0) {
				const chosen = pickRequestMediaType(source, mediaTypes)
				const chosenType = chosen.split(';')[0]!.trim().toLowerCase()
				const rawSchema = content[chosen]?.['schema']
				const bodyRequired = reqBody?.['required'] === true

				if (TEXT_MEDIA_TYPES.test(chosenType)) {
					wireBody = {
						kind: 'binary',
						required: bodyRequired,
						contentTypes: [chosen],
						schema: { kind: 'string' },
						description: `Request body (${chosen}).`,
					}
				} else if (chosenType === 'application/octet-stream') {
					wireBody = {
						kind: 'binary',
						required: bodyRequired,
						contentTypes: [chosen],
						schema: { kind: 'file' },
						description: 'File content sent as the request body.',
					}
				} else {
					const resolvedRawBody = unwrapRawSchema(spec, rawSchema, new Set())
					const objectProps = extractRawBodyObjectProps(
						resolvedRawBody,
						ctx,
						new Set(),
					)
					const itemProps =
						!objectProps &&
						chosenType === 'application/json' &&
						resolvedRawBody?.['type'] === 'array'
							? extractRawBodyObjectProps(
									resolvedRawBody['items'],
									ctx,
									new Set(),
								)
							: undefined
					const props = objectProps ?? itemProps ?? []
					if (chosenType === 'application/json') {
						if (rawSchema !== undefined) {
							wireBody = {
								kind: 'json',
								required: bodyRequired,
								schema: convertOpenApiSchema(rawSchema, ctx, new Set()),
								...(props.length > 0 ? { properties: props } : {}),
								...(itemProps ? { wrapArray: true } : {}),
							}
						}
					} else {
						const files: string[] = []
						const fieldSchemas = (resolvedRawBody?.['properties'] ??
							{}) as JsonObject
						const normalizedProps: ObjectPropertyIR[] = []
						for (const prop of props) {
							const binary = binaryField(spec, fieldSchemas[prop.name])
							if (binary === 'none') {
								normalizedProps.push(prop)
								continue
							}
							if (chosenType !== 'multipart/form-data')
								throw new Error(
									`${source}: binary field "${prop.name}" in ${chosen}`,
								)
							files.push(prop.name)
							normalizedProps.push({
								...prop,
								schema:
									binary === 'list'
										? { kind: 'array', items: { kind: 'file' } }
										: { kind: 'file' },
							})
						}
						const schema: SchemaNode =
							rawSchema !== undefined
								? convertOpenApiSchema(rawSchema, ctx, new Set())
								: { kind: 'object', properties: normalizedProps }
						wireBody =
							chosenType === 'multipart/form-data'
								? {
										kind: 'multipart',
										required: bodyRequired,
										files,
										schema,
										...(normalizedProps.length > 0
											? { properties: normalizedProps }
											: {}),
									}
								: {
										kind: 'form',
										required: bodyRequired,
										schema,
										...(normalizedProps.length > 0
											? { properties: normalizedProps }
											: {}),
									}
					}
				}
			}

			const effect: OperationEffect = method === 'GET' ? 'read' : 'write'
			const billable = options.defaultBillable ?? false

			const responseKind = successResponseKind(spec, opObj)
			const responseSchema = extractSuccessResponseSchema(
				opObj,
				responseCtx,
				refCounts,
			)
			let responseNode: SchemaNode = responseSchema
			const shouldNameResponse =
				(responseSchema.kind === 'object' &&
					responseSchema.properties.length > 0) ||
				responseSchema.kind === 'intersection' ||
				(responseSchema.kind === 'array' &&
					((responseSchema.items.kind === 'object' &&
						responseSchema.items.properties.length > 0) ||
						responseSchema.items.kind === 'ref' ||
						responseSchema.items.kind === 'union' ||
						responseSchema.items.kind === 'intersection'))
			if (shouldNameResponse) {
				const respTypeName = allocateTypeName(
					`${toPascalCase(domain)}${toPascalCase(fn)}Response`,
					ctx.usedTypeNames,
				)
				ctx.namedSchemas[respTypeName] = responseSchema
				responseNode = { kind: 'ref', name: respTypeName }
			}

			operations.push({
				id,
				domain,
				fn,
				method,
				path: pathKey,
				effect,
				billable,
				summary: sanitizeDocLine(
					typeof opObj['summary'] === 'string'
						? opObj['summary']
						: typeof opObj['description'] === 'string'
							? opObj['description'].split('\n')[0]
							: undefined,
				),
				params,
				...(wireBody ? { body: wireBody } : {}),
				response: responseNode,
				...(responseKind ? { responseKind } : {}),
				...(opObj['deprecated'] === true ? { deprecated: true } : {}),
				source,
			})
		}
	}

	return {
		format: 'openapi',
		baseUrl,
		operations,
		namedSchemas: ctx.namedSchemas,
	}
}

export function parseOpenApiSpec(
	spec: JsonObject,
	options: OpenApiParseOptions,
): ParsedSpecIR {
	return flattenWireContract(parseOpenApiSpecToWire(spec, options)).parsed
}
