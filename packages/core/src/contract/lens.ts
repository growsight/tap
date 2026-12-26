import type { OperationDef, ParamLocation, PinField } from '../manifest.ts'
import type { ProtocolRequest } from '../runtime.ts'
import type { Codec, CodecRegistry } from './codec.ts'

import { encodeBody } from '../body.ts'
import { isTapError, TapError } from '../errors.ts'
import { unwrapEnvelope, withListField } from '../shape.ts'

/**
 * OperationLens data model and shared request-reconstruction interpreter
 * (P-0009 §5.3 & §5.4). Shared by both `./execute` (`createSiteExecute`) and
 * `@celados/tap` App SDK clients (`createSiteClient`).
 */

export type WireTarget = {
	readonly in: ParamLocation
	readonly name: string
	readonly serialize?: 'comma' | 'repeat' | 'json'
	/** Fixed prefix/suffix wrapper around `{value}`, e.g. `'properties/{value}/metadata'`. */
	readonly template?: string
}

export type PinBinding =
	| { readonly kind: 'direct'; readonly key: string }
	| {
			readonly kind: 'template'
			readonly key: string
			readonly template: string
	  }

export type SurfaceParamLens = {
	readonly name: string
	readonly required: boolean
	/** 1:N fan-out from one surface param to one or more wire slots. */
	readonly to: readonly [WireTarget, ...WireTarget[]]
	readonly codec?: string
	readonly pin?: PinBinding
}

export type ResponseLens = {
	readonly unwrap?: string
	readonly defaultEmpty?: readonly string[]
}

export type ConstWireBinding = {
	readonly to: WireTarget
	readonly value: unknown
}

export type BodyPacking = 'flat' | 'array-of-flat' | 'root'

export type OperationLens = {
	readonly params: readonly SurfaceParamLens[]
	readonly consts?: readonly ConstWireBinding[]
	readonly bodyPacking?: BodyPacking
	readonly blockedByPins?: readonly string[]
	readonly response?: ResponseLens
}

export type BuiltLensRequest = ProtocolRequest & {
	/** Applies the reconstructed path params to another template of the same operation (Google media upload paths). */
	readonly resolvePath: (template: string) => string
	readonly query: URLSearchParams
	readonly fields: Record<string, unknown>
}

export function deriveIdentityLens(
	op: Pick<OperationDef, 'params' | 'bodyRoot' | 'bodyWrap' | 'mediaDownload'>,
): OperationLens {
	const params: SurfaceParamLens[] = op.params.map((p) => ({
		name: p.name,
		required: p.required,
		to: [
			{
				in: p.in,
				name: p.name,
				...(p.serializeArray ? { serialize: p.serializeArray } : {}),
			},
		],
	}))
	const consts: ConstWireBinding[] = op.mediaDownload
		? [{ to: { in: 'query', name: 'alt' }, value: 'media' }]
		: []
	const bodyPacking: BodyPacking | undefined = op.bodyRoot
		? 'root'
		: op.bodyWrap === 'array'
			? 'array-of-flat'
			: undefined
	return {
		params,
		...(consts.length > 0 ? { consts } : {}),
		...(bodyPacking ? { bodyPacking } : {}),
	}
}

function assertSafePathSegment(
	opId: string,
	name: string,
	value: string,
): void {
	if (
		value === '..' ||
		value.includes('/../') ||
		value.startsWith('../') ||
		value.endsWith('/..')
	) {
		throw new TapError({
			kind: 'InvalidParams',
			message: `Path parameter "${name}" in ${opId} cannot contain path traversal segments ("..").`,
			data: { ref: opId, path: name },
		})
	}
	// An empty or "." value collapses into a neighbouring segment
	// (`/projects//query/`, `/projects/./query/`), so the URL no longer names the
	// resource the caller passed and path-based scope guards cannot see it.
	if (value === '' || value === '.') {
		throw new TapError({
			kind: 'InvalidParams',
			message: `Path parameter "${name}" in ${opId} must be a non-empty resource ID.`,
			data: { ref: opId, path: name },
		})
	}
}

function replacePathTemplate(
	op: OperationDef,
	template: string,
	name: string,
	rawValue: string,
): string {
	assertSafePathSegment(op.id, name, rawValue)
	// Support RFC 6570 reserved expansion `{+name}` (Google Ads / GA4 resource names) and standard `{name}`.
	if (template.includes(`{+${name}}`)) {
		const encoded = rawValue
			.split('/')
			.map((seg) => encodeURIComponent(seg))
			.join('/')
		return template.replace(`{+${name}}`, encoded)
	}
	return template.replace(`{${name}}`, encodeURIComponent(rawValue))
}

function serializeQueryTarget(
	query: URLSearchParams,
	target: WireTarget,
	val: unknown,
): void {
	if (Array.isArray(val)) {
		if (target.serialize === 'repeat') {
			for (const item of val) query.append(target.name, String(item))
		} else if (target.serialize === 'json') {
			query.set(target.name, JSON.stringify(val))
		} else {
			query.set(target.name, val.map(String).join(','))
		}
	} else if (typeof val === 'object' && val !== null) {
		query.set(target.name, JSON.stringify(val))
	} else {
		query.set(target.name, String(val))
	}
}

function findRootBodyTarget(lens: OperationLens): WireTarget | undefined {
	for (const param of lens.params) {
		for (const target of param.to) {
			if (target.in === 'body') return target
		}
	}
	for (const binding of lens.consts ?? []) {
		if (binding.to.in === 'body') return binding.to
	}
	return undefined
}

function encodeLensRequestBody(
	op: OperationDef,
	lens: OperationLens,
	fields: Record<string, unknown>,
	hasBodyFields: boolean,
	headers: Record<string, string>,
	explicitRawBody: unknown,
): Pick<ProtocolRequest, 'body' | 'tapBody'> {
	const json = (value: unknown) => {
		headers['content-type'] = 'application/json'
		return { body: JSON.stringify(value) }
	}
	if (explicitRawBody !== undefined) return json(explicitRawBody)
	if (op.body?.kind === 'media') {
		// Media uploads are sent by uploadMedia; without a file this is plain JSON.
		if (!op.body.optional || fields[op.body.param] !== undefined) return {}
		return hasBodyFields ? json(fields) : {}
	}
	if (op.body) {
		if (!hasBodyFields) return {}
		const encoded = encodeBody(op, op.body, fields)
		if (encoded.contentType) headers['content-type'] = encoded.contentType
		return { body: encoded.body, tapBody: fields }
	}
	const packing: BodyPacking =
		lens.bodyPacking ??
		(op.bodyRoot ? 'root' : op.bodyWrap === 'array' ? 'array-of-flat' : 'flat')
	if (packing === 'root') {
		const root = findRootBodyTarget(lens)
		const value = root ? fields[root.name] : undefined
		return value === undefined ? {} : json(value)
	}
	if (hasBodyFields)
		return json(packing === 'array-of-flat' ? [fields] : fields)
	if (packing === 'array-of-flat' && op.method === 'POST') return json([{}])
	return {}
}

export type PinDeniedSuggestionContext = {
	readonly lib: string
	readonly opId: string
	readonly pinKey: string
	readonly attemptedValue?: string
}

export type PinCallContext = {
	readonly pins?: Readonly<Record<string, readonly string[]>>
	readonly pinDeniedSuggestions?: (
		info: PinDeniedSuggestionContext,
	) => readonly string[]
}

const pinTemplateRegexCache = new Map<string, RegExp>()

/**
 * Compiles a PinBinding template (e.g. `properties/{pin}/**`,
 * `developers/*\/users/*\/grants/{pin}`) into a strict anchored RegExp whose
 * capture group 1 is the `{pin}` segment.
 */
export function compilePinTemplate(template: string): RegExp {
	const cached = pinTemplateRegexCache.get(template)
	if (cached) return cached
	const parts = template.split(/(\{pin\}|\*\*|\*)/)
	let pinCount = 0
	const src = parts
		.map((part) => {
			if (part === '{pin}') {
				pinCount++
				return '([^/]+)'
			}
			if (part === '**') return '(?:.+)'
			if (part === '*') return '(?:[^/]+)'
			return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		})
		.join('')
	if (pinCount !== 1) {
		throw new Error(
			`Invalid pin template "${template}": expected exactly one "{pin}" placeholder, found ${pinCount}.`,
		)
	}
	const re = new RegExp(`^${src}$`)
	pinTemplateRegexCache.set(template, re)
	return re
}

/**
 * Percent-encoded `.`, `/` and `\` (any case): an upstream that decodes them
 * would see a traversal segment the literal check below cannot.
 */
const ENCODED_TRAVERSAL = /%(?:2e|2f|5c)/i

/**
 * Extracts the `{pin}` segment from a composite resource name using a
 * `PinBinding` template. A name with a `.` / `..` segment anywhere, or a
 * percent-encoded dot, slash or backslash, matches nothing.
 */
export function extractPinFromTemplate(
	template: string,
	value: string,
): string | undefined {
	if (ENCODED_TRAVERSAL.test(value)) return undefined
	if (value.split('/').some((seg) => seg === '.' || seg === '..'))
		return undefined
	const match = compilePinTemplate(template).exec(value)
	return match?.[1] || undefined
}

function unwrapUniformTargetTemplate(
	spec: SurfaceParamLens,
	value: string,
): string {
	const first = spec.to[0].template
	if (first === undefined) return value
	if (!spec.to.every((t) => t.template === first)) return value
	const token = '{value}'
	const idx = first.indexOf(token)
	if (idx < 0) return value
	const prefix = first.slice(0, idx)
	const suffix = first.slice(idx + token.length)
	if (
		value.startsWith(prefix) &&
		value.endsWith(suffix) &&
		value.length >= prefix.length + suffix.length
	) {
		return value.slice(prefix.length, value.length - suffix.length)
	}
	return value
}

function resolveCodec(
	op: OperationDef,
	paramName: string,
	codecName: string,
	codecs: CodecRegistry | undefined,
): Codec {
	const codec = codecs?.[codecName]
	if (!codec) {
		throw new TapError({
			kind: 'ExecutionError',
			message: `Operation ${op.id} parameter "${paramName}" references missing codec "${codecName}" in runtime.codecs.`,
			data: { ref: op.id, path: paramName, codec: codecName },
		})
	}
	return codec
}

function decodeCodecParam(
	op: OperationDef,
	spec: SurfaceParamLens,
	codecName: string,
	rawValue: unknown,
	codecs: CodecRegistry | undefined,
): string {
	const codec = resolveCodec(op, spec.name, codecName, codecs)
	if (typeof rawValue !== 'string') {
		throw new TapError({
			kind: 'InvalidParams',
			message: `Parameter "${spec.name}" in ${op.id} must be a string for codec "${codecName}".`,
			data: { ref: op.id, path: spec.name, codec: codecName },
		})
	}
	const candidate = unwrapUniformTargetTemplate(spec, rawValue)
	try {
		return codec.decode(candidate)
	} catch (error) {
		if (isTapError(error)) {
			throw new TapError({
				kind: error.kind,
				message: `${op.id} parameter "${spec.name}": ${error.message}`,
				...(error.suggestions.length > 0
					? { suggestions: error.suggestions }
					: {}),
				data: {
					...(typeof error.data === 'object' && error.data !== null
						? (error.data as Record<string, unknown>)
						: {}),
					ref: op.id,
					path: spec.name,
					codec: codecName,
				},
			})
		}
		throw error
	}
}

function resolveAllowedCanonicalPins(
	lib: string,
	pinKey: string,
	rawAllowed: readonly string[],
	codecName: string | undefined,
	codecs: CodecRegistry | undefined,
): readonly string[] {
	const codec = codecName !== undefined ? codecs?.[codecName] : undefined
	if (codecName !== undefined && !codec) {
		throw new TapError({
			kind: 'ExecutionError',
			message: `Pin "${lib}.${pinKey}" references missing codec "${codecName}" in runtime.codecs.`,
			data: { lib, pinKey, codec: codecName },
		})
	}
	const deduped = new Set<string>()
	for (const raw of rawAllowed) {
		if (!codec) {
			deduped.add(raw)
			continue
		}
		try {
			deduped.add(codec.decode(raw))
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error)
			throw new TapError({
				kind: 'InvalidParams',
				message: `Invalid pinned value "${raw}" for ${lib}.${pinKey}: ${detail}`,
				data: { lib, pinKey, codec: codecName },
			})
		}
	}
	return [...deduped]
}

/**
 * Step 1 of the P-0009 §5.4 runtime pipeline (before spec2 validation):
 * - Rejects operations listed in `lens.blockedByPins` for any active pin.
 * - Rejects non-plain-object `rawParams` cleanly.
 * - Auto-injects omitted `direct` pin params when the active pin resolves to a
 *   single canonical value, or throws `PinAmbiguous` / `PinDenied` otherwise.
 */
export function prepareParamsWithPinGuard(
	lib: string,
	op: OperationDef,
	lens: OperationLens,
	rawParams: unknown,
	codecs?: CodecRegistry,
	pinDefs?: Readonly<Record<string, PinField>>,
	callContext?: PinCallContext,
): unknown {
	const activePins = callContext?.pins
	if (!activePins) return rawParams

	for (const pinKey of lens.blockedByPins ?? []) {
		if (Object.hasOwn(activePins, pinKey) && activePins[pinKey] !== undefined) {
			const suggestions =
				callContext.pinDeniedSuggestions?.({ lib, opId: op.id, pinKey }) ?? []
			throw new TapError({
				kind: 'PinDenied',
				message: `${op.id} is blocked while ${lib}.${pinKey} is pinned.`,
				...(suggestions.length > 0 ? { suggestions } : {}),
				data: { lib, ref: op.id, pinKey, reason: 'blocked_by_pin' },
			})
		}
	}

	if (
		rawParams !== undefined &&
		(typeof rawParams !== 'object' ||
			rawParams === null ||
			Array.isArray(rawParams))
	) {
		throw new TapError({
			kind: 'InvalidParams',
			message: `${op.id} expects a plain params object.`,
			data: { ref: op.id },
		})
	}

	const base = (rawParams ?? {}) as Record<string, unknown>
	let out: Record<string, unknown> | undefined

	for (const spec of lens.params) {
		if (spec.pin?.kind !== 'direct') continue
		const pinKey = spec.pin.key
		const rawAllowed = activePins[pinKey]
		if (rawAllowed === undefined) continue
		if (base[spec.name] !== undefined) continue

		const codecName = spec.codec ?? pinDefs?.[pinKey]?.codec
		const allowed = resolveAllowedCanonicalPins(
			lib,
			pinKey,
			rawAllowed,
			codecName,
			codecs,
		)
		if (allowed.length === 0) {
			const suggestions =
				callContext.pinDeniedSuggestions?.({ lib, opId: op.id, pinKey }) ?? []
			throw new TapError({
				kind: 'PinDenied',
				message: `${op.id} cannot run because ${lib}.${pinKey} has no allowed pinned values.`,
				...(suggestions.length > 0 ? { suggestions } : {}),
				data: { lib, ref: op.id, pinKey, allowed: [] },
			})
		}
		if (allowed.length === 1) {
			out ??= { ...base }
			out[spec.name] = allowed[0]
			continue
		}
		const preview = allowed.slice(0, 10)
		const more =
			allowed.length > preview.length
				? ` (+${allowed.length - preview.length} more)`
				: ''
		throw new TapError({
			kind: 'PinAmbiguous',
			message: `${op.id} parameter "${spec.name}" was omitted, but ${lib}.${pinKey} pins ${allowed.length} values (${preview.join(', ')}${more}). Pass "${spec.name}" explicitly.`,
			suggestions: [
				`Pass { ${spec.name}: ${JSON.stringify(allowed[0])} } explicitly, or iterate over the pinned values.`,
			],
			data: {
				lib,
				ref: op.id,
				path: spec.name,
				pinKey,
				candidates: allowed,
			},
		})
	}

	return out ?? rawParams
}

/**
 * Step 3a of the P-0009 §5.4 runtime pipeline: unconditionally decodes every
 * present surface parameter that declares a codec into its canonical form.
 */
export function decodeParamsWithLens(
	op: OperationDef,
	lens: OperationLens,
	params: Record<string, unknown>,
	codecs?: CodecRegistry,
): Record<string, unknown> {
	let out: Record<string, unknown> | undefined
	for (const spec of lens.params) {
		if (spec.codec === undefined) continue
		const val = params[spec.name]
		if (val === undefined) continue
		const canonical = decodeCodecParam(op, spec, spec.codec, val, codecs)
		if (canonical !== val) {
			out ??= { ...params }
			out[spec.name] = canonical
		}
	}
	return out ?? params
}

/**
 * Step 3b of the P-0009 §5.4 runtime pipeline: enforces all active `direct`
 * and `template` pin bindings against the decoded surface parameters.
 */
export function enforcePinBindings(
	lib: string,
	op: OperationDef,
	lens: OperationLens,
	decodedParams: Record<string, unknown>,
	codecs?: CodecRegistry,
	pinDefs?: Readonly<Record<string, PinField>>,
	callContext?: PinCallContext,
): void {
	const activePins = callContext?.pins
	if (!activePins) return

	for (const spec of lens.params) {
		const binding = spec.pin
		if (!binding) continue
		const pinKey = binding.key
		const rawAllowed = activePins[pinKey]
		if (rawAllowed === undefined) continue

		const codecName = spec.codec ?? pinDefs?.[pinKey]?.codec
		const allowedList = resolveAllowedCanonicalPins(
			lib,
			pinKey,
			rawAllowed,
			codecName,
			codecs,
		)
		const allowedSet = new Set(allowedList)
		const val = decodedParams[spec.name]

		const deny = (attemptedValue?: string): never => {
			const suggestions =
				callContext.pinDeniedSuggestions?.({
					lib,
					opId: op.id,
					pinKey,
					...(attemptedValue !== undefined ? { attemptedValue } : {}),
				}) ?? []
			throw new TapError({
				kind: 'PinDenied',
				message: `Resource for ${op.id} parameter "${spec.name}" is outside pinned ${lib}.${pinKey}.`,
				...(suggestions.length > 0 ? { suggestions } : {}),
				data: {
					lib,
					ref: op.id,
					path: spec.name,
					pinKey,
					...(attemptedValue !== undefined ? { value: attemptedValue } : {}),
				},
			})
		}

		if (typeof val !== 'string') {
			deny()
		}

		if (binding.kind === 'direct') {
			let canonical = val as string
			if (spec.codec === undefined && codecName !== undefined) {
				const codec = codecs?.[codecName]
				if (codec) {
					try {
						canonical = codec.decode(canonical)
					} catch {
						deny(canonical)
					}
				}
			}
			if (!allowedSet.has(canonical)) {
				deny(canonical)
			}
			continue
		}

		// binding.kind === 'template'
		const segment = extractPinFromTemplate(binding.template, val as string)
		if (segment === undefined) {
			deny(val as string)
		}
		let canonicalSegment = segment as string
		if (codecName !== undefined) {
			const codec = codecs?.[codecName]
			if (codec) {
				try {
					canonicalSegment = codec.decode(canonicalSegment)
				} catch {
					deny(val as string)
				}
			}
		}
		if (!allowedSet.has(canonicalSegment)) {
			deny(canonicalSegment)
		}
	}
}

/**
 * Applies `OperationLens.response` (`unwrap` then `defaultEmpty`) to a parsed
 * upstream JSON response body (P-0009 §5.4 step 5).
 */
export function applyResponseLens(
	lib: string,
	op: OperationDef,
	lens: OperationLens,
	payload: unknown,
	status = 200,
): unknown {
	const responseLens = lens.response
	if (!responseLens) return payload
	let current = payload
	if (responseLens.unwrap !== undefined) {
		current = unwrapEnvelope(lib, op, current, responseLens.unwrap, status)
	}
	if (responseLens.defaultEmpty && responseLens.defaultEmpty.length > 0) {
		for (const field of responseLens.defaultEmpty) {
			current = withListField(lib, op, current, field)
		}
	}
	return current
}

/**
 * Reconstructs wire HTTP request parts from validated surface parameters using
 * an operation's `OperationLens` (codec decode/encode, 1..N WireTargets, fixed
 * templates, consts, and bodyPacking).
 */
export function buildRequestWithLens(
	baseUrl: string,
	op: OperationDef,
	lens: OperationLens,
	params: Record<string, unknown>,
	explicitRawBody?: unknown,
	codecs?: CodecRegistry,
): BuiltLensRequest {
	const pathParams: [string, string][] = []
	const query = new URLSearchParams()
	const headers: Record<string, string> = {
		accept: op.response === 'binary' ? '*/*' : 'application/json',
	}
	const fields: Record<string, unknown> = {}
	let hasBodyFields = false

	const applyTarget = (target: WireTarget, rawVal: unknown) => {
		const val =
			target.template !== undefined
				? target.template.replace('{value}', String(rawVal))
				: rawVal
		if (target.in === 'path') {
			pathParams.push([target.name, String(val)])
		} else if (target.in === 'query') {
			serializeQueryTarget(query, target, val)
		} else if (target.in === 'header') {
			headers[target.name] = String(val)
		} else {
			fields[target.name] = val
			hasBodyFields = true
		}
	}

	for (const spec of lens.params) {
		const rawVal = params[spec.name]
		if (rawVal === undefined) continue
		const decodedVal =
			spec.codec !== undefined
				? decodeCodecParam(op, spec, spec.codec, rawVal, codecs)
				: rawVal
		const encodedVal =
			spec.codec !== undefined
				? resolveCodec(op, spec.name, spec.codec, codecs).encode(
						decodedVal as string,
					)
				: rawVal
		for (const target of spec.to) {
			applyTarget(
				target,
				target.template !== undefined ? decodedVal : encodedVal,
			)
		}
	}

	for (const binding of lens.consts ?? []) {
		if (binding.value === undefined) continue
		applyTarget(binding.to, binding.value)
	}

	if (op.mediaDownload && !query.has('alt')) {
		query.set('alt', 'media')
	}

	const resolvePath = (template: string) => {
		let path = template
		for (const [name, value] of pathParams) {
			path = replacePathTemplate(op, path, name, value)
		}
		return path.startsWith('/') ? path : `/${path}`
	}

	const normalizedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
	const target = new URL(`${normalizedBase}${resolvePath(op.path)}`)
	// useMediaDownloadService: the bytes are served under /download.
	if (op.mediaDownload === 'service') {
		target.pathname = `/download${target.pathname}`
	}
	const qs = query.toString()
	const url = qs ? `${target.toString()}?${qs}` : target.toString()

	return {
		url,
		method: op.method,
		headers,
		...encodeLensRequestBody(
			op,
			lens,
			fields,
			hasBodyFields,
			headers,
			explicitRawBody,
		),
		operation: op,
		resolvePath,
		query,
		fields,
	}
}
