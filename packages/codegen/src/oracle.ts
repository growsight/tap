// P-0009 §5.7 Codegen Invariant Gates & Round-Trip Oracle:
// 1. Codec existence & codec laws (`decode(encode(c)) === c` across canonical + loose inputs).
// 2. 1:1 or 1:N operation split only (never merge; unique OperationRefs).
// 3. Injective WireTarget mapping (no two surface params or consts write to the same slot).
// 4. Wire required coverage (every wire required field has a required surface param or const).
// 5. Round-Trip Oracle: synthesize canonical surface input using codec examples +
//    schema, reverse-transform to wire request, validate against WireContract,
//    and assert read-back equals canonical input (plus loose codec equivalence).
import {
	buildRequestWithLens,
	compilePinTemplate,
	deriveIdentityLens,
	extractPinFromTemplate,
	resolveSchemaThroughRefs,
	verifyCodecLaws,
	type CodecRegistry,
	type OperationDef,
	type OperationIR,
	type OperationLens,
	type OptionField,
	type PinField,
	type SchemaNode,
	type SurfaceParamLens,
	type WireContract,
	type WireOperation,
	type WireTarget,
} from '@celados/tap-core'

import type { ParsedSpecIR } from './ir.ts'

export type VerifyContractInput = {
	readonly lib: string
	readonly wire: WireContract
	readonly surface: ParsedSpecIR
	readonly codecs?: CodecRegistry
	readonly pins?: Readonly<Record<string, PinField>>
	readonly options?: Readonly<Record<string, OptionField>>
	readonly unscopedByPin?: Readonly<Record<string, readonly string[]>>
}

export type RoundTripOracleSummary = {
	readonly operationsChecked: number
	readonly looseCodecChecks: number
}

function slotKey(target: WireTarget): string {
	return `${target.in}:${target.name}`
}

function toRuntimeDef(op: OperationIR): OperationDef {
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
		...(op.body ? { body: op.body } : {}),
		...(op.responseKind ? { response: op.responseKind } : {}),
		...(op.mediaDownload ? { mediaDownload: op.mediaDownload } : {}),
	}
}

function synthSchemaValue(
	node: SchemaNode,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	namedEnums: Readonly<Record<string, readonly (string | number | boolean)[]>>,
	depth = 0,
	seen = new Set<string>(),
): unknown {
	switch (node.kind) {
		case 'string':
			return 'val_1'
		case 'number':
			return node.minimum !== undefined ? Math.max(1, node.minimum) : 42
		case 'boolean':
			return true
		case 'null':
			return null
		case 'unknown':
			return 'any_1'
		case 'file':
			return new File([new Uint8Array([1, 2, 3, 4])], 'sample.bin', {
				type: 'application/octet-stream',
			})
		case 'enum':
			return node.values[0] ?? 'a'
		case 'enumRef': {
			const values = namedEnums[node.name]
			return values?.[0] ?? 'a'
		}
		case 'array':
			if (depth > 0) return []
			return [
				synthSchemaValue(node.items, namedSchemas, namedEnums, depth + 1, seen),
			]
		case 'object': {
			const out: Record<string, unknown> = {}
			for (const prop of node.properties) {
				if (depth > 0 && !prop.required) continue
				if (depth > 12) continue
				out[prop.name] = synthSchemaValue(
					prop.schema,
					namedSchemas,
					namedEnums,
					depth + 1,
					seen,
				)
			}
			if (
				depth === 0 &&
				node.properties.length === 0 &&
				typeof node.additionalProperties === 'object'
			) {
				out['k'] = synthSchemaValue(
					node.additionalProperties,
					namedSchemas,
					namedEnums,
					depth + 1,
					seen,
				)
			}
			return out
		}
		case 'union': {
			const nonNull = node.variants.find((v) => v.kind !== 'null')
			return synthSchemaValue(
				nonNull ?? node.variants[0]!,
				namedSchemas,
				namedEnums,
				depth,
				seen,
			)
		}
		case 'intersection': {
			const merged: Record<string, unknown> = {}
			for (const member of node.members) {
				const v = synthSchemaValue(
					member,
					namedSchemas,
					namedEnums,
					depth,
					seen,
				)
				if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
					Object.assign(merged, v)
				}
			}
			return merged
		}
		case 'ref': {
			if (seen.has(node.name) || depth > 12) return {}
			const target = namedSchemas[node.name]
			if (!target) return {}
			const nextSeen = new Set(seen)
			nextSeen.add(node.name)
			return synthSchemaValue(target, namedSchemas, namedEnums, depth, nextSeen)
		}
	}
}

function buildPathExtractor(
	baseUrl: string,
	pathTemplate: string,
	mediaDownload: OperationIR['mediaDownload'],
): {
	readonly regex: RegExp
	readonly names: readonly { name: string; reserved: boolean }[]
} {
	const basePath = new URL(baseUrl).pathname.replace(/\/$/, '')
	const downloadPrefix = mediaDownload === 'service' ? '/download' : ''
	const fullTemplate = `${downloadPrefix}${basePath}${pathTemplate.startsWith('/') ? pathTemplate : `/${pathTemplate}`}`
	const names: Array<{ name: string; reserved: boolean }> = []
	const parts = fullTemplate.split(/(\{\+?[^}]+\})/)
	const src = parts
		.map((part) => {
			if (part.startsWith('{+') && part.endsWith('}')) {
				names.push({ name: part.slice(2, -1), reserved: true })
				return '(.+?)'
			}
			if (part.startsWith('{') && part.endsWith('}')) {
				names.push({ name: part.slice(1, -1), reserved: false })
				return '([^/]+)'
			}
			return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		})
		.join('')
	return { regex: new RegExp(`^${src}$`), names }
}

function extractPathParams(
	url: string,
	baseUrl: string,
	pathTemplate: string,
	mediaDownload: OperationIR['mediaDownload'],
): Map<string, string> | undefined {
	const pathname = new URL(url).pathname
	const { regex, names } = buildPathExtractor(
		baseUrl,
		pathTemplate,
		mediaDownload,
	)
	const match = regex.exec(pathname)
	if (!match) return undefined
	const out = new Map<string, string>()
	for (let i = 0; i < names.length; i++) {
		const spec = names[i]!
		const raw = match[i + 1]!
		const decoded = spec.reserved
			? raw
					.split('/')
					.map((seg) => decodeURIComponent(seg))
					.join('/')
			: decodeURIComponent(raw)
		out.set(spec.name, decoded)
	}
	return out
}

function unwrapTemplate(
	opId: string,
	paramName: string,
	template: string,
	wireVal: string,
): string {
	const token = '{value}'
	const idx = template.indexOf(token)
	if (idx < 0) return wireVal
	const prefix = template.slice(0, idx)
	const suffix = template.slice(idx + token.length)
	if (!wireVal.startsWith(prefix) || !wireVal.endsWith(suffix)) {
		throw new Error(
			`Round-trip mismatch in ${opId} param "${paramName}": wire value "${wireVal}" does not match template "${template}".`,
		)
	}
	return wireVal.slice(prefix.length, wireVal.length - suffix.length)
}

function readBackTargetValue(
	target: WireTarget,
	paramSchema: SchemaNode,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	op: OperationIR,
	lens: OperationLens,
	pathValues: ReadonlyMap<string, string>,
	query: URLSearchParams,
	headers: Record<string, string>,
	parsedJsonBody: unknown,
	fields: Record<string, unknown>,
	isJsonBody: boolean,
): unknown {
	if (target.in === 'path') {
		return pathValues.get(target.name)
	}
	if (target.in === 'header') {
		return headers[target.name]
	}
	if (target.in === 'query') {
		if (target.serialize === 'repeat') {
			return query.getAll(target.name)
		}
		const raw = query.get(target.name)
		if (raw === null) return undefined
		if (target.serialize === 'json') {
			return JSON.parse(raw)
		}
		if (target.serialize === 'comma') {
			return raw === '' ? [] : raw.split(',')
		}
		const resolved = resolveSchemaThroughRefs(paramSchema, namedSchemas)
		if (resolved?.kind === 'object' || resolved?.kind === 'intersection') {
			return JSON.parse(raw)
		}
		if (
			resolved?.kind === 'union' &&
			resolved.variants.some((v) => {
				const rv = resolveSchemaThroughRefs(v, namedSchemas)
				return rv?.kind === 'object' || rv?.kind === 'intersection'
			})
		) {
			try {
				return JSON.parse(raw)
			} catch {
				return raw
			}
		}
		return raw
	}
	// target.in === 'body'
	if (!isJsonBody) {
		return fields[target.name]
	}
	const packing =
		lens.bodyPacking ??
		(op.bodyRoot ? 'root' : op.bodyWrap === 'array' ? 'array-of-flat' : 'flat')
	if (packing === 'root') {
		return parsedJsonBody
	}
	if (packing === 'array-of-flat') {
		if (!Array.isArray(parsedJsonBody) || parsedJsonBody.length !== 1) {
			throw new Error(
				`Round-trip mismatch in ${op.id}: expected 1-element array body for array-of-flat.`,
			)
		}
		return (parsedJsonBody[0] as Record<string, unknown>)[target.name]
	}
	return (parsedJsonBody as Record<string, unknown>)[target.name]
}

function normalizeForComparison(
	location: WireTarget['in'],
	expected: unknown,
): unknown {
	if (location === 'path' || location === 'header') {
		return String(expected)
	}
	if (location === 'query') {
		if (Array.isArray(expected)) return expected.map(String)
		if (typeof expected === 'object' && expected !== null) return expected
		return String(expected)
	}
	return expected
}

function valuesEqual(actual: unknown, expected: unknown): boolean {
	if (actual === expected) return true
	if (actual instanceof File && expected instanceof File) {
		return (
			actual.name === expected.name &&
			actual.size === expected.size &&
			actual.type === expected.type
		)
	}
	return JSON.stringify(actual) === JSON.stringify(expected)
}

function validateTargetAgainstWire(
	lib: string,
	op: OperationIR,
	wireOp: WireOperation,
	lens: OperationLens,
	target: WireTarget,
	isMediaDownloadAltConst: boolean,
): void {
	if (isMediaDownloadAltConst) return

	if (target.in === 'path' || target.in === 'query' || target.in === 'header') {
		const exists = wireOp.params.some(
			(p) => p.in === target.in && p.name === target.name,
		)
		if (!exists) {
			throw new Error(
				`[${lib}] Invalid WireTarget in ${op.id}: ${slotKey(target)} does not exist in WireContract parameters.`,
			)
		}
		return
	}

	// target.in === 'body'
	const wireBody = wireOp.body
	if (!wireBody) {
		throw new Error(
			`[${lib}] Invalid WireTarget in ${op.id}: ${slotKey(target)} targets a request body, but WireContract declares no body.`,
		)
	}
	if (wireBody.kind === 'binary') {
		const expectedName = op.body?.kind === 'binary' ? op.body.param : 'body'
		if (target.name !== expectedName) {
			throw new Error(
				`[${lib}] Invalid WireTarget in ${op.id}: binary body target "${target.name}" does not match "${expectedName}".`,
			)
		}
		return
	}
	if (wireBody.kind === 'media') {
		const valid =
			target.name === wireBody.media.param ||
			(wireBody.metadataProperties ?? []).some((p) => p.name === target.name)
		if (!valid) {
			throw new Error(
				`[${lib}] Invalid WireTarget in ${op.id}: media body target "${target.name}" does not exist in WireContract.`,
			)
		}
		return
	}

	const packing =
		lens.bodyPacking ??
		(op.bodyRoot ? 'root' : op.bodyWrap === 'array' ? 'array-of-flat' : 'flat')
	if (packing === 'root') return

	const props = wireBody.properties ?? []
	if (!props.some((p) => p.name === target.name)) {
		throw new Error(
			`[${lib}] Invalid WireTarget in ${op.id}: body field "${target.name}" does not exist in WireContract body properties.`,
		)
	}
}

function validateValueAgainstWireSchema(
	value: unknown,
	node: SchemaNode,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	namedEnums: Readonly<Record<string, readonly (string | number | boolean)[]>>,
	path: string,
	depth = 0,
): string | undefined {
	if (depth > 16) return undefined
	switch (node.kind) {
		case 'unknown':
			return undefined
		case 'null':
			return value === null ? undefined : `${path}: expected null`
		case 'string':
			return typeof value === 'string' ? undefined : `${path}: expected string`
		case 'number':
			return typeof value === 'number' && Number.isFinite(value)
				? undefined
				: `${path}: expected number`
		case 'boolean':
			return typeof value === 'boolean'
				? undefined
				: `${path}: expected boolean`
		case 'file':
			return value instanceof Blob || value instanceof Uint8Array
				? undefined
				: `${path}: expected binary/file`
		case 'enum':
			return node.values.includes(value as string | number | boolean)
				? undefined
				: `${path}: value ${JSON.stringify(value)} not in enum`
		case 'enumRef': {
			const values = namedEnums[node.name]
			if (!values) return undefined
			return values.includes(value as string | number | boolean)
				? undefined
				: `${path}: value ${JSON.stringify(value)} not in enum ${node.name}`
		}
		case 'array': {
			if (!Array.isArray(value)) return `${path}: expected array`
			for (let i = 0; i < value.length; i++) {
				const err = validateValueAgainstWireSchema(
					value[i],
					node.items,
					namedSchemas,
					namedEnums,
					`${path}[${i}]`,
					depth + 1,
				)
				if (err) return err
			}
			return undefined
		}
		case 'object': {
			if (typeof value !== 'object' || value === null || Array.isArray(value)) {
				return `${path}: expected object`
			}
			const obj = value as Record<string, unknown>
			const propMap = new Map(node.properties.map((p) => [p.name, p]))
			for (const prop of node.properties) {
				if (prop.required && !(prop.name in obj)) {
					return `${path}.${prop.name}: missing required property`
				}
			}
			for (const [k, v] of Object.entries(obj)) {
				const prop = propMap.get(k)
				if (prop) {
					const err = validateValueAgainstWireSchema(
						v,
						prop.schema,
						namedSchemas,
						namedEnums,
						`${path}.${k}`,
						depth + 1,
					)
					if (err) return err
				} else if (node.additionalProperties === false) {
					return `${path}.${k}: unexpected property (additionalProperties: false)`
				} else if (typeof node.additionalProperties === 'object') {
					const err = validateValueAgainstWireSchema(
						v,
						node.additionalProperties,
						namedSchemas,
						namedEnums,
						`${path}.${k}`,
						depth + 1,
					)
					if (err) return err
				}
			}
			return undefined
		}
		case 'union': {
			for (const variant of node.variants) {
				if (
					validateValueAgainstWireSchema(
						value,
						variant,
						namedSchemas,
						namedEnums,
						path,
						depth + 1,
					) === undefined
				) {
					return undefined
				}
			}
			return `${path}: value matched no union variant`
		}
		case 'intersection': {
			for (const member of node.members) {
				const err = validateValueAgainstWireSchema(
					value,
					member,
					namedSchemas,
					namedEnums,
					path,
					depth + 1,
				)
				if (err) return err
			}
			return undefined
		}
		case 'ref': {
			const target = namedSchemas[node.name]
			if (!target) return undefined
			return validateValueAgainstWireSchema(
				value,
				target,
				namedSchemas,
				namedEnums,
				path,
				depth + 1,
			)
		}
	}
}

function synthTemplatePinValue(template: string, pinExample: string): string {
	return template
		.replace('{pin}', pinExample)
		.replaceAll('**', 'sub/123')
		.replaceAll('*', 'seg')
}

function checkOperationRoundTrip(
	lib: string,
	baseUrl: string,
	op: OperationIR,
	wireOp: WireOperation,
	wire: WireContract,
	lens: OperationLens,
	surface: ParsedSpecIR,
	codecs: CodecRegistry | undefined,
	pins: Readonly<Record<string, PinField>> | undefined,
): number {
	const def = toRuntimeDef(op)
	const effectiveBaseUrl = op.baseUrl ?? baseUrl
	const namedSchemas = surface.namedSchemas
	const namedEnums = surface.namedEnums ?? {}
	const lensByParam = new Map<string, SurfaceParamLens>(
		lens.params.map((p) => [p.name, p]),
	)
	const paramByName = new Map(op.params.map((p) => [p.name, p]))

	// 1. Synthesize canonical surface input (codec examples + schema).
	const canonicalInput: Record<string, unknown> = {}
	for (const param of op.params) {
		const paramLens = lensByParam.get(param.name)!
		if (paramLens.codec !== undefined) {
			const codec = codecs![paramLens.codec]!
			canonicalInput[param.name] = codec.examples[0]
			continue
		}
		if (paramLens.pin?.kind === 'template' && param.schema.kind === 'string') {
			const pinCodecName = pins?.[paramLens.pin.key]?.codec
			const pinExample =
				(pinCodecName ? codecs?.[pinCodecName]?.examples[0] : undefined) ??
				'seg_123'
			const synthesized = synthTemplatePinValue(
				paramLens.pin.template,
				pinExample,
			)
			const extracted = extractPinFromTemplate(
				paramLens.pin.template,
				synthesized,
			)
			if (extracted !== pinExample) {
				throw new Error(
					`[${lib}] Pin template round-trip failed for ${op.id} param "${param.name}": template "${paramLens.pin.template}" did not extract "${pinExample}" from "${synthesized}".`,
				)
			}
			canonicalInput[param.name] = synthesized
			continue
		}
		const firstTarget = paramLens.to[0]
		if (firstTarget.in === 'path' && param.schema.kind === 'string') {
			canonicalInput[param.name] = wireOp.path.includes(
				`{+${firstTarget.name}}`,
			)
				? 'items/12345'
				: 'seg_123'
			continue
		}
		canonicalInput[param.name] = synthSchemaValue(
			param.schema,
			namedSchemas,
			namedEnums,
			0,
		)
	}

	// 2. Reverse-transform to wire request.
	const built = buildRequestWithLens(
		effectiveBaseUrl,
		def,
		lens,
		canonicalInput,
		undefined,
		codecs,
	)

	// 3. Validate reconstructed request against WireOperation.
	const pathname = new URL(built.url).pathname
	if (/\{[^}]+\}/.test(pathname)) {
		throw new Error(
			`[${lib}] Round-trip Oracle failed for ${op.id}: unresolved path template in "${pathname}".`,
		)
	}
	const pathValues = extractPathParams(
		built.url,
		effectiveBaseUrl,
		wireOp.path,
		op.mediaDownload,
	)
	if (!pathValues) {
		throw new Error(
			`[${lib}] Round-trip Oracle failed for ${op.id}: built URL "${built.url}" does not match wire path template "${wireOp.path}".`,
		)
	}
	for (const wireParam of wireOp.params) {
		if (!wireParam.required) continue
		if (wireParam.in === 'path' && !pathValues.has(wireParam.name)) {
			throw new Error(
				`[${lib}] Round-trip Oracle failed for ${op.id}: missing required wire path param "${wireParam.name}".`,
			)
		}
		if (wireParam.in === 'query' && !built.query.has(wireParam.name)) {
			throw new Error(
				`[${lib}] Round-trip Oracle failed for ${op.id}: missing required wire query param "${wireParam.name}".`,
			)
		}
		if (
			wireParam.in === 'header' &&
			built.headers[wireParam.name] === undefined
		) {
			throw new Error(
				`[${lib}] Round-trip Oracle failed for ${op.id}: missing required wire header "${wireParam.name}".`,
			)
		}
	}

	const isJsonBody = !op.body
	const parsedJsonBody =
		isJsonBody && typeof built.body === 'string'
			? JSON.parse(built.body)
			: undefined

	if (isJsonBody && parsedJsonBody !== undefined) {
		if (!wireOp.body || wireOp.body.kind !== 'json') {
			throw new Error(
				`[${lib}] Round-trip Oracle failed for ${op.id}: reconstructed a JSON body, but WireContract declares ${wireOp.body ? wireOp.body.kind : 'no body'}.`,
			)
		}
		const bodyErr = validateValueAgainstWireSchema(
			parsedJsonBody,
			wireOp.body.schema,
			wire.namedSchemas,
			wire.namedEnums ?? {},
			'body',
		)
		if (bodyErr) {
			throw new Error(
				`[${lib}] Round-trip Oracle failed for ${op.id}: reconstructed JSON body violates WireContract schema (${bodyErr}).`,
			)
		}
	}

	// 4. Verify read-back equals canonical input across EVERY WireTarget.
	for (const paramLens of lens.params) {
		const expected = canonicalInput[paramLens.name]
		if (expected === undefined) continue
		const param = paramByName.get(paramLens.name)!

		for (const target of paramLens.to) {
			let readVal = readBackTargetValue(
				target,
				param.schema,
				namedSchemas,
				op,
				lens,
				pathValues,
				built.query,
				built.headers,
				parsedJsonBody,
				built.fields,
				isJsonBody,
			)
			if (readVal === undefined) {
				throw new Error(
					`[${lib}] Round-trip Oracle failed for ${op.id}: param "${paramLens.name}" missing from wire slot ${slotKey(target)}.`,
				)
			}
			if (target.template !== undefined) {
				readVal = unwrapTemplate(
					op.id,
					paramLens.name,
					target.template,
					String(readVal),
				)
			}
			if (paramLens.codec !== undefined) {
				const codec = codecs![paramLens.codec]!
				readVal = codec.decode(String(readVal))
				if (readVal !== expected) {
					throw new Error(
						`[${lib}] Round-trip Oracle failed for ${op.id}: codec "${paramLens.codec}" param "${paramLens.name}" read back ${JSON.stringify(readVal)}, expected ${JSON.stringify(expected)}.`,
					)
				}
			} else {
				const normalizedExpected =
					target.in === 'query' && target.serialize === 'json'
						? expected
						: normalizeForComparison(target.in, expected)
				if (!valuesEqual(readVal, normalizedExpected)) {
					throw new Error(
						`[${lib}] Round-trip Oracle failed for ${op.id}: param "${paramLens.name}" slot ${slotKey(target)} read back ${JSON.stringify(readVal)}, expected ${JSON.stringify(normalizedExpected)}.`,
					)
				}
			}
		}
	}

	// 5. Verify loose codec inputs normalize to the exact same wire request as their canonical form.
	let looseChecks = 0
	for (const paramLens of lens.params) {
		if (paramLens.codec === undefined) continue
		const codec = codecs![paramLens.codec]!
		for (const loose of codec.looseExamples ?? []) {
			looseChecks++
			const canonical = codec.decode(loose)
			const looseReq = buildRequestWithLens(
				effectiveBaseUrl,
				def,
				lens,
				{ ...canonicalInput, [paramLens.name]: loose },
				undefined,
				codecs,
			)
			const canonicalReq = buildRequestWithLens(
				effectiveBaseUrl,
				def,
				lens,
				{ ...canonicalInput, [paramLens.name]: canonical },
				undefined,
				codecs,
			)
			if (
				looseReq.url !== canonicalReq.url ||
				looseReq.method !== canonicalReq.method ||
				JSON.stringify(looseReq.headers) !==
					JSON.stringify(canonicalReq.headers) ||
				(typeof looseReq.body === 'string' &&
					looseReq.body !== canonicalReq.body)
			) {
				throw new Error(
					`[${lib}] Round-trip Oracle failed for ${op.id}: loose input "${loose}" for codec "${paramLens.codec}" produced a different wire request than canonical "${canonical}".`,
				)
			}
		}
	}

	return looseChecks
}

/**
 * Enforces all P-0009 §5.7 codegen invariants + Round-Trip Oracle for a site.
 */
export function verifyContractInvariants(
	input: VerifyContractInput,
): RoundTripOracleSummary {
	const { lib, wire, surface, codecs, pins, options, unscopedByPin } = input

	// 1. Codec laws for all declared runtime codecs, plus manifest pin/option codec refs.
	for (const [name, codec] of Object.entries(codecs ?? {})) {
		verifyCodecLaws(`${lib}.${name}`, codec)
	}
	for (const [pinKey, field] of Object.entries(pins ?? {})) {
		if (field.codec !== undefined && (!codecs || !(field.codec in codecs))) {
			throw new Error(
				`[${lib}] Pin "${pinKey}" references missing codec "${field.codec}" in runtime.codecs.`,
			)
		}
	}
	for (const [optKey, field] of Object.entries(options ?? {})) {
		if (field.codec !== undefined && (!codecs || !(field.codec in codecs))) {
			throw new Error(
				`[${lib}] Option "${optKey}" references missing codec "${field.codec}" in runtime.codecs.`,
			)
		}
	}
	const declaredPins = new Set(Object.keys(pins ?? {}))
	for (const pinKey of Object.keys(unscopedByPin ?? {})) {
		if (!declaredPins.has(pinKey)) {
			throw new Error(
				`[${lib}] transform.unscoped references undeclared pin "${pinKey}".`,
			)
		}
	}
	const unscopedSetByPin = new Map<string, Set<string>>(
		Object.entries(unscopedByPin ?? {}).map(([k, ids]) => [k, new Set(ids)]),
	)
	const boundOpsByPin = new Map<string, Set<string>>(
		[...declaredPins].map((k) => [k, new Set<string>()]),
	)
	const blockedOpsByPin = new Map<string, Set<string>>(
		[...declaredPins].map((k) => [k, new Set<string>()]),
	)

	// 2. Index WireOperations by source (1:1 or 1:N split only, never merge).
	const wireBySource = new Map<string, WireOperation>()
	for (const wireOp of wire.operations) {
		wireBySource.set(wireOp.source, wireOp)
	}

	const seenOpIds = new Set<string>()
	const seenSourceVariants = new Set<string>()
	let looseCodecChecks = 0

	for (const op of surface.operations) {
		if (seenOpIds.has(op.id)) {
			throw new Error(`[${lib}] Duplicate OperationRef "${op.id}".`)
		}
		seenOpIds.add(op.id)

		const svKey = `${op.source}#${op.variant ?? ''}`
		if (seenSourceVariants.has(svKey)) {
			throw new Error(
				`[${lib}] Duplicate surface operation for wire source "${op.source}" (variant="${op.variant ?? ''}").`,
			)
		}
		seenSourceVariants.add(svKey)

		const wireOp = wireBySource.get(op.source)
		if (!wireOp) {
			throw new Error(
				`[${lib}] Surface operation "${op.id}" has no WireOperation for source "${op.source}".`,
			)
		}

		const lens =
			op.lens ??
			deriveIdentityLens({
				params: op.params.map((p) => ({
					name: p.name,
					in: p.in,
					required: p.required,
					...(p.serializeArray ? { serializeArray: p.serializeArray } : {}),
				})),
				...(op.bodyRoot ? { bodyRoot: true } : {}),
				...(op.bodyWrap ? { bodyWrap: op.bodyWrap } : {}),
				...(op.mediaDownload ? { mediaDownload: op.mediaDownload } : {}),
			})

		// 3. Lens/param alignment, codec existence, and injective WireTarget mapping.
		const surfaceParamMap = new Map(op.params.map((p) => [p.name, p]))
		if (lens.params.length !== op.params.length) {
			throw new Error(
				`[${lib}] Operation "${op.id}" lens has ${lens.params.length} params, expected ${op.params.length}.`,
			)
		}

		const seenSlots = new Set<string>()
		const coveredRequiredSlots = new Set<string>()
		let hasRequiredBodyTarget = false

		for (const paramLens of lens.params) {
			const surfaceParam = surfaceParamMap.get(paramLens.name)
			if (!surfaceParam) {
				throw new Error(
					`[${lib}] Operation "${op.id}" lens references unknown surface param "${paramLens.name}".`,
				)
			}
			if (paramLens.required !== surfaceParam.required) {
				throw new Error(
					`[${lib}] Operation "${op.id}" param "${paramLens.name}" requiredness mismatch between SurfaceContract and OperationLens.`,
				)
			}
			if (paramLens.codec !== undefined) {
				if (!codecs || !(paramLens.codec in codecs)) {
					throw new Error(
						`[${lib}] Operation "${op.id}" param "${paramLens.name}" references missing codec "${paramLens.codec}" in runtime.codecs.`,
					)
				}
			}
			if (paramLens.pin !== undefined) {
				const pinKey = paramLens.pin.key
				if (!declaredPins.has(pinKey)) {
					throw new Error(
						`[${lib}] Operation "${op.id}" param "${paramLens.name}" binds undeclared pin "${pinKey}".`,
					)
				}
				if (paramLens.pin.kind === 'template') {
					compilePinTemplate(paramLens.pin.template)
				}
				boundOpsByPin.get(pinKey)!.add(op.id)
			}
			for (const target of paramLens.to) {
				validateTargetAgainstWire(lib, op, wireOp, lens, target, false)
				const key = slotKey(target)
				if (seenSlots.has(key)) {
					throw new Error(
						`[${lib}] Injective violation in ${op.id}: multiple sources write to wire slot ${key}.`,
					)
				}
				seenSlots.add(key)
				if (paramLens.required) {
					coveredRequiredSlots.add(key)
					if (target.in === 'body') hasRequiredBodyTarget = true
				}
			}
		}

		for (const binding of lens.consts ?? []) {
			const isMediaDownloadAlt =
				Boolean(op.mediaDownload) &&
				binding.to.in === 'query' &&
				binding.to.name === 'alt'
			validateTargetAgainstWire(
				lib,
				op,
				wireOp,
				lens,
				binding.to,
				isMediaDownloadAlt,
			)
			const key = slotKey(binding.to)
			if (seenSlots.has(key)) {
				throw new Error(
					`[${lib}] Injective violation in ${op.id}: const binding collides with wire slot ${key}.`,
				)
			}
			seenSlots.add(key)
			coveredRequiredSlots.add(key)
			if (binding.to.in === 'body') hasRequiredBodyTarget = true
		}

		// 4. Wire required coverage.
		for (const wireParam of wireOp.params) {
			if (!wireParam.required) continue
			const key = `${wireParam.in}:${wireParam.name}`
			if (!coveredRequiredSlots.has(key)) {
				throw new Error(
					`[${lib}] Wire required coverage violation in ${op.id}: required wire param ${key} has no required surface param or const source.`,
				)
			}
		}

		const wireBody = wireOp.body
		if (wireBody) {
			if (wireBody.kind === 'binary') {
				if (wireBody.required && !hasRequiredBodyTarget) {
					throw new Error(
						`[${lib}] Wire required coverage violation in ${op.id}: required binary body has no required surface param.`,
					)
				}
			} else if (wireBody.kind === 'media') {
				if (
					!wireBody.media.optional &&
					!coveredRequiredSlots.has(`body:${wireBody.media.param}`)
				) {
					throw new Error(
						`[${lib}] Wire required coverage violation in ${op.id}: media upload param "${wireBody.media.param}" has no required surface param.`,
					)
				}
			} else {
				const packing =
					lens.bodyPacking ??
					(op.bodyRoot
						? 'root'
						: op.bodyWrap === 'array'
							? 'array-of-flat'
							: 'flat')
				if (packing === 'root') {
					if (wireBody.required && !hasRequiredBodyTarget) {
						throw new Error(
							`[${lib}] Wire required coverage violation in ${op.id}: required root body has no required surface param.`,
						)
					}
				} else {
					for (const prop of wireBody.properties ?? []) {
						if (!prop.required || prop.readOnly) continue
						const key = `body:${prop.name}`
						if (!coveredRequiredSlots.has(key)) {
							throw new Error(
								`[${lib}] Wire required coverage violation in ${op.id}: required wire body field "${prop.name}" has no required surface param or const source.`,
							)
						}
					}
				}
			}
		}

		for (const pinKey of lens.blockedByPins ?? []) {
			if (!declaredPins.has(pinKey)) {
				throw new Error(
					`[${lib}] Operation "${op.id}" blockedByPins references undeclared pin "${pinKey}".`,
				)
			}
			blockedOpsByPin.get(pinKey)!.add(op.id)
		}

		// 5. Round-Trip Oracle.
		looseCodecChecks += checkOperationRoundTrip(
			lib,
			surface.baseUrl,
			op,
			wireOp,
			wire,
			lens,
			surface,
			codecs,
			pins,
		)
	}

	// 6. Closed pin classification & exhaustiveness gate (P-0009 §5.7 #6).
	for (const [pinKey, field] of Object.entries(pins ?? {})) {
		const bound = boundOpsByPin.get(pinKey)!
		const blocked = blockedOpsByPin.get(pinKey)!
		const unscoped = unscopedSetByPin.get(pinKey) ?? new Set<string>()

		if (bound.size === 0) {
			throw new Error(
				`[${lib}] Stale pin "${pinKey}": must have at least one direct or template binding.`,
			)
		}

		const unclassified: string[] = []
		for (const op of surface.operations) {
			const categories: string[] = []
			if (bound.has(op.id)) categories.push('bound')
			if (blocked.has(op.id)) categories.push('blocked')
			if (unscoped.has(op.id)) categories.push('unscoped')
			if (categories.length > 1) {
				throw new Error(
					`[${lib}] Operation "${op.id}" has conflicting pin classifications for "${pinKey}": ${categories.join(' + ')}.`,
				)
			}
			if (categories.length === 0 && field.unpinned === 'require-explicit') {
				unclassified.push(op.id)
			}
		}

		if (unclassified.length > 0) {
			const sample = unclassified.slice(0, 10).join(', ')
			const more =
				unclassified.length > 10 ? ` (+${unclassified.length - 10} more)` : ''
			throw new Error(
				`[${lib}] Pin "${pinKey}" (unpinned: 'require-explicit') has ${unclassified.length} unclassified operation(s): ${sample}${more}.`,
			)
		}
	}

	return {
		operationsChecked: surface.operations.length,
		looseCodecChecks,
	}
}
