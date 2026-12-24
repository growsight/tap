import type { OperationDef, ParamMeta, RequestBody } from '../manifest.ts'
import type {
	CompositeTaskIR,
	FieldNarrowingIR,
	NoteIR,
	ObjectPropertyIR,
	OperationIR,
	ParamIR,
	SchemaNode,
	SiteContractIR,
} from './ir.ts'
import type {
	BodyPacking,
	ConstWireBinding,
	OperationLens,
	PinBinding,
	ResponseLens,
	SurfaceParamLens,
	WireTarget,
} from './lens.ts'
import type {
	CompositeTaskExecutionPlan,
	OperationExecutionPlan,
	RawWriteRoutePlan,
	SiteExecutionPlan,
	ValidatorNode,
} from './plan.ts'

import {
	buildNamedDepthMap,
	computeParamsComplexity,
	computeResponseComplexity,
} from './ir.ts'
import { deriveIdentityLens } from './lens.ts'

/**
 * Layer 3 (Compact Records Codec): the ONE module that owns the wire/disk
 * encoding of both `CompactExecuteCatalog` and `CompactDiscoveryCatalog`.
 *
 * Uses exact string/description deduplication pooling (`s: string[]`) and
 * compact integer-tagged tuple records so PostHog's execute catalog stays
 * sub-MB and parses in milliseconds while discovery descriptions drop ~70%.
 */

export const COMPACT_CODEC_VERSION = 2 as const

// --- Shared exact string deduplication pool ---

class StringPool {
	readonly values: string[] = []
	private readonly index = new Map<string, number>()

	intern(value: string): number {
		const hit = this.index.get(value)
		if (hit !== undefined) return hit
		const id = this.values.length
		this.values.push(value)
		this.index.set(value, id)
		return id
	}

	internOpt(value: string | undefined): number {
		return value === undefined ? -1 : this.intern(value)
	}
}

function readPool(pool: readonly string[], idx: number): string {
	return pool[idx]!
}

function readPoolOpt(
	pool: readonly string[],
	idx: number | undefined,
): string | undefined {
	return idx === undefined || idx < 0 ? undefined : pool[idx]
}

// ============================================================================
// 1. Execution Catalog Codec (`gen/exec-catalog.json`)
// ============================================================================

// ValidatorNode integer opcodes:
// 0=string, 1=number, 2=boolean, 3=null, 4=unknown, 5=file
// [6, value] = literal
// [7, values] = picklist (strings interned as indices or raw numbers)
// [8, items] = array
// [9, value] = record
// [10, props] = strictObject, props = [nameIdx, schema, ...] (flat pairs!)
// [11, props] = looseObject, props = [nameIdx, schema, ...] (flat pairs!)
// [12, inner] = optional
// [13, inner] = nullable
// [14, variants] = union
// [15, keyIdx, cases, allValues] = discriminatedUnion
// [16, members] = intersection
// [17, refIdx] = lazy
export type CompactValidator =
	| 0
	| 1
	| 2
	| 3
	| 4
	| 5
	| [6, string | number | boolean]
	| [7, readonly (string | number)[]]
	| [8, CompactValidator]
	| [9, CompactValidator]
	| [10, readonly unknown[]]
	| [11, readonly unknown[]]
	| [12, CompactValidator]
	| [13, CompactValidator]
	| [14, readonly CompactValidator[]]
	| [
			15,
			number,
			readonly (readonly [
				readonly (string | number | boolean)[],
				CompactValidator,
			])[],
			readonly (string | number | boolean)[],
	  ]
	| [16, readonly CompactValidator[]]
	| [17, number]

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
const LOCATIONS = ['path', 'query', 'body', 'header'] as const
const ARRAY_SERIALIZERS = ['comma', 'repeat', 'json'] as const

// Compact WireTarget: [locIdx, nameIdx] | [locIdx, nameIdx, serIdx(-1 if none), tplIdx?]
type CompactWireTarget =
	| readonly [number, number]
	| readonly [number, number, number]
	| readonly [number, number, number, number]

// Compact PinBinding: [0, keyIdx] (direct) | [1, keyIdx, tplIdx] (template)
type CompactPinBinding = readonly [0, number] | readonly [1, number, number]

// Compact SurfaceParamLens:
// - Identity fast path (locIdx >= 0): [nameIdx, locIdx, req(0|1), serIdx?]
// - General lens path (locIdx === -1): [nameIdx, -1, req(0|1), targets, codecIdx?, pin?]
type CompactExecParam =
	| readonly [number, number, 0 | 1]
	| readonly [number, number, 0 | 1, number]
	| readonly [number, -1, 0 | 1, readonly CompactWireTarget[]]
	| readonly [number, -1, 0 | 1, readonly CompactWireTarget[], number]
	| readonly [
			number,
			-1,
			0 | 1,
			readonly CompactWireTarget[],
			number,
			CompactPinBinding,
	  ]

type CompactConstBinding = readonly [CompactWireTarget, unknown]

type CompactResponseLens = {
	u?: number // unwrap pool idx
	e?: readonly number[] // defaultEmpty pool indices
}

type CompactLensOverlay = {
	p?: readonly CompactExecParam[]
	ct?: readonly CompactConstBinding[]
	bp?: readonly number[]
	rl?: CompactResponseLens
	pk?: 0 | 1 | 2 // 0=flat, 1=array-of-flat, 2=root
}

function encodeWireTarget(
	target: WireTarget,
	pool: StringPool,
): CompactWireTarget {
	const locIdx = LOCATIONS.indexOf(target.in)
	const nameIdx = pool.intern(target.name)
	if (target.serialize === undefined && target.template === undefined) {
		return [locIdx, nameIdx]
	}
	const serIdx =
		target.serialize !== undefined
			? ARRAY_SERIALIZERS.indexOf(target.serialize)
			: -1
	if (target.template === undefined) {
		return [locIdx, nameIdx, serIdx]
	}
	return [locIdx, nameIdx, serIdx, pool.intern(target.template)]
}

function decodeWireTarget(
	raw: CompactWireTarget,
	pool: readonly string[],
): WireTarget {
	const loc = LOCATIONS[raw[0]]!
	const name = readPool(pool, raw[1])
	const serIdx = raw.length > 2 ? raw[2] : undefined
	const tplIdx = raw.length > 3 ? raw[3] : undefined
	return {
		in: loc,
		name,
		...(serIdx !== undefined && serIdx >= 0
			? { serialize: ARRAY_SERIALIZERS[serIdx]! }
			: {}),
		...(tplIdx !== undefined ? { template: readPool(pool, tplIdx) } : {}),
	}
}

function encodePinBinding(
	pin: PinBinding,
	pool: StringPool,
): CompactPinBinding {
	if (pin.kind === 'direct') return [0, pool.intern(pin.key)]
	return [1, pool.intern(pin.key), pool.intern(pin.template)]
}

function decodePinBinding(
	raw: CompactPinBinding,
	pool: readonly string[],
): PinBinding {
	if (raw[0] === 0) return { kind: 'direct', key: readPool(pool, raw[1]) }
	return {
		kind: 'template',
		key: readPool(pool, raw[1]),
		template: readPool(pool, raw[2]),
	}
}

function encodeSurfaceParamLens(
	param: SurfaceParamLens,
	pool: StringPool,
): CompactExecParam {
	const nameIdx = pool.intern(param.name)
	const req: 0 | 1 = param.required ? 1 : 0
	const first = param.to[0]
	if (
		param.to.length === 1 &&
		first.name === param.name &&
		first.template === undefined &&
		param.codec === undefined &&
		param.pin === undefined
	) {
		const locIdx = LOCATIONS.indexOf(first.in)
		if (first.serialize !== undefined) {
			return [nameIdx, locIdx, req, ARRAY_SERIALIZERS.indexOf(first.serialize)]
		}
		return [nameIdx, locIdx, req]
	}
	const targets = param.to.map((t) => encodeWireTarget(t, pool))
	if (param.pin !== undefined) {
		return [
			nameIdx,
			-1,
			req,
			targets,
			pool.internOpt(param.codec),
			encodePinBinding(param.pin, pool),
		]
	}
	if (param.codec !== undefined) {
		return [nameIdx, -1, req, targets, pool.intern(param.codec)]
	}
	return [nameIdx, -1, req, targets]
}

function decodeSurfaceParamLens(
	raw: CompactExecParam,
	pool: readonly string[],
): SurfaceParamLens {
	const name = readPool(pool, raw[0])
	const locOrTag = raw[1]
	const required = raw[2] === 1
	if (locOrTag >= 0) {
		const serIdx = raw.length > 3 ? (raw[3] as number | undefined) : undefined
		const target: WireTarget = {
			in: LOCATIONS[locOrTag]!,
			name,
			...(serIdx !== undefined
				? { serialize: ARRAY_SERIALIZERS[serIdx]! }
				: {}),
		}
		return { name, required, to: [target] }
	}
	const rawTargets = raw[3] as readonly CompactWireTarget[]
	const targets = rawTargets.map((t) => decodeWireTarget(t, pool)) as [
		WireTarget,
		...WireTarget[],
	]
	const codec =
		raw.length > 4 ? readPoolOpt(pool, raw[4] as number | undefined) : undefined
	const pin =
		raw.length > 5 && raw[5] !== undefined
			? decodePinBinding(raw[5] as CompactPinBinding, pool)
			: undefined
	return {
		name,
		required,
		to: targets,
		...(codec !== undefined ? { codec } : {}),
		...(pin !== undefined ? { pin } : {}),
	}
}

function encodeResponseLens(
	response: ResponseLens,
	pool: StringPool,
): CompactResponseLens {
	return {
		...(response.unwrap !== undefined
			? { u: pool.intern(response.unwrap) }
			: {}),
		...(response.defaultEmpty !== undefined
			? { e: response.defaultEmpty.map((f) => pool.intern(f)) }
			: {}),
	}
}

function decodeResponseLens(
	raw: CompactResponseLens,
	pool: readonly string[],
): ResponseLens {
	return {
		...(raw.u !== undefined ? { unwrap: readPool(pool, raw.u) } : {}),
		...(raw.e !== undefined
			? { defaultEmpty: raw.e.map((idx) => readPool(pool, idx)) }
			: {}),
	}
}

function isSameLens(a: OperationLens, b: OperationLens): boolean {
	return JSON.stringify(a) === JSON.stringify(b)
}

// Compact ExecOp flags bitmask:
// bit 0: effect === 'write'
// bit 1: billable
// bit 2: bodyPacking === 'root' (bodyRoot)
// bit 3: bodyPacking === 'array-of-flat' (bodyWrap === 'array')
// bit 4: responseList
// bits 5-6: response (0=json, 1=text, 2=binary)
// bits 7-8: mediaDownload (0=none, 1=alt, 2=service)
type CompactExecOpExtra = {
	b?: number // baseUrl string pool idx
	c?: number // costHint string pool idx
	k?: RequestBody // non-JSON request body spec
	ct?: readonly CompactConstBinding[] // lens.consts
	bp?: readonly number[] // lens.blockedByPins pool indices
	rl?: CompactResponseLens // lens.response
}

// [id, domainIdx, fnIdx, methodIdx, pathIdx, flags, params, validator, extra?]
type CompactExecOp =
	| readonly [
			string,
			number,
			number,
			number,
			number,
			number,
			readonly CompactExecParam[],
			CompactValidator,
	  ]
	| readonly [
			string,
			number,
			number,
			number,
			number,
			number,
			readonly CompactExecParam[],
			CompactValidator,
			CompactExecOpExtra,
	  ]

// [id, domainIdx, fnIdx, flags(bit0=write, bit1=billable), taskIdx, submitOp, pollOp, resultOp?]
type CompactExecTask =
	| readonly [string, number, number, number, number, string, string]
	| readonly [string, number, number, number, number, string, string, string]

export type CompactExecuteCatalog = {
	v: typeof COMPACT_CODEC_VERSION
	/** Build generation fingerprint matching `manifest.contentHash`. */
	fp?: string
	lib: string
	ver: string
	base: string
	flat?: 1
	bill?: 1
	s: readonly string[]
	wr?: readonly (readonly [0 | 1, string])[]
	val: readonly CompactValidator[]
	ops: readonly CompactExecOp[]
	tasks?: readonly CompactExecTask[]
}

function encodeValidator(
	node: ValidatorNode,
	pool: StringPool,
): CompactValidator {
	switch (node.kind) {
		case 'string':
			return 0
		case 'number':
			return 1
		case 'boolean':
			return 2
		case 'null':
			return 3
		case 'unknown':
			return 4
		case 'file':
			return 5
		case 'literal':
			return [6, node.value]
		case 'picklist':
			return [7, node.values]
		case 'array':
			return [8, encodeValidator(node.items, pool)]
		case 'record':
			return [9, encodeValidator(node.value, pool)]
		case 'strictObject':
		case 'looseObject': {
			const flat: unknown[] = []
			for (const p of node.properties) {
				flat.push(pool.intern(p.name), encodeValidator(p.schema, pool))
			}
			return [node.kind === 'strictObject' ? 10 : 11, flat]
		}
		case 'optional':
			return [12, encodeValidator(node.inner, pool)]
		case 'nullable':
			return [13, encodeValidator(node.inner, pool)]
		case 'union':
			return [14, node.variants.map((vr) => encodeValidator(vr, pool))]
		case 'discriminatedUnion':
			return [
				15,
				pool.intern(node.key),
				node.cases.map((c) => [c.values, encodeValidator(c.variant, pool)]),
				node.allValues,
			]
		case 'intersection':
			return [16, node.members.map((m) => encodeValidator(m, pool))]
		case 'lazy':
			return [17, node.ref]
	}
}

function decodeValidator(
	compact: CompactValidator,
	pool: readonly string[],
): ValidatorNode {
	if (typeof compact === 'number') {
		switch (compact) {
			case 0:
				return { kind: 'string' }
			case 1:
				return { kind: 'number' }
			case 2:
				return { kind: 'boolean' }
			case 3:
				return { kind: 'null' }
			case 4:
				return { kind: 'unknown' }
			case 5:
				return { kind: 'file' }
		}
	}
	switch (compact[0]) {
		case 6:
			return { kind: 'literal', value: compact[1] }
		case 7:
			return { kind: 'picklist', values: compact[1] }
		case 8:
			return { kind: 'array', items: decodeValidator(compact[1], pool) }
		case 9:
			return { kind: 'record', value: decodeValidator(compact[1], pool) }
		case 10:
		case 11: {
			const flat = compact[1]
			const properties: Array<{ name: string; schema: ValidatorNode }> = []
			for (let i = 0; i < flat.length; i += 2) {
				properties.push({
					name: readPool(pool, flat[i] as number),
					schema: decodeValidator(flat[i + 1] as CompactValidator, pool),
				})
			}
			return {
				kind: compact[0] === 10 ? 'strictObject' : 'looseObject',
				properties,
			}
		}
		case 12:
			return { kind: 'optional', inner: decodeValidator(compact[1], pool) }
		case 13:
			return { kind: 'nullable', inner: decodeValidator(compact[1], pool) }
		case 14:
			return {
				kind: 'union',
				variants: compact[1].map((vr) => decodeValidator(vr, pool)),
			}
		case 15:
			return {
				kind: 'discriminatedUnion',
				key: readPool(pool, compact[1]),
				cases: compact[2].map(([values, variant]) => ({
					values,
					variant: decodeValidator(variant, pool),
				})),
				allValues: compact[3],
			}
		case 16:
			return {
				kind: 'intersection',
				members: compact[1].map((m) => decodeValidator(m, pool)),
			}
		case 17:
			return { kind: 'lazy', ref: compact[1] }
	}
}

export function encodeExecuteCatalog(
	plan: SiteExecutionPlan,
): CompactExecuteCatalog {
	const pool = new StringPool()
	const val = plan.validators.map((v) => encodeValidator(v, pool))
	const ops: CompactExecOp[] = plan.operations.map((entry) => {
		const def = entry.def
		const lens = entry.lens
		const packing: BodyPacking | undefined =
			lens.bodyPacking ??
			(def.bodyRoot
				? 'root'
				: def.bodyWrap === 'array'
					? 'array-of-flat'
					: undefined)
		let flags = 0
		if (def.effect === 'write') flags |= 1
		if (def.billable) flags |= 2
		if (packing === 'root') flags |= 4
		if (packing === 'array-of-flat') flags |= 8
		if (def.responseList) flags |= 16
		if (def.response === 'text') flags |= 1 << 5
		else if (def.response === 'binary') flags |= 2 << 5
		if (def.mediaDownload === 'alt') flags |= 1 << 7
		else if (def.mediaDownload === 'service') flags |= 2 << 7

		const params: CompactExecParam[] = lens.params.map((p) =>
			encodeSurfaceParamLens(p, pool),
		)

		const extra: CompactExecOpExtra = {}
		let hasExtra = false
		if (def.baseUrl) {
			extra.b = pool.intern(def.baseUrl)
			hasExtra = true
		}
		if (def.costHint) {
			extra.c = pool.intern(def.costHint)
			hasExtra = true
		}
		if (def.body) {
			extra.k = def.body
			hasExtra = true
		}
		if (lens.consts && lens.consts.length > 0) {
			extra.ct = lens.consts.map((c) => [encodeWireTarget(c.to, pool), c.value])
			hasExtra = true
		}
		if (lens.blockedByPins && lens.blockedByPins.length > 0) {
			extra.bp = lens.blockedByPins.map((k) => pool.intern(k))
			hasExtra = true
		}
		if (
			lens.response &&
			(lens.response.unwrap !== undefined ||
				(lens.response.defaultEmpty && lens.response.defaultEmpty.length > 0))
		) {
			extra.rl = encodeResponseLens(lens.response, pool)
			hasExtra = true
		}

		const encodedValidator = encodeValidator(entry.paramsValidator, pool)
		const baseTuple = [
			def.id,
			pool.intern(def.domain),
			pool.intern(def.fn),
			METHODS.indexOf(def.method),
			pool.intern(def.path),
			flags,
			params,
			encodedValidator,
		] as const
		return hasExtra ? [...baseTuple, extra] : baseTuple
	})

	const tasks: CompactExecTask[] = plan.tasks.map((t) => {
		const flags = (t.def.effect === 'write' ? 1 : 0) | (t.def.billable ? 2 : 0)
		const baseTuple = [
			t.def.id,
			pool.intern(t.def.domain),
			pool.intern(t.def.fn),
			flags,
			pool.intern(t.def.task),
			t.submitOp,
			t.pollOp,
		] as const
		return t.resultOp ? [...baseTuple, t.resultOp] : baseTuple
	})

	const wr: Array<readonly [0 | 1, string]> = plan.writeReads.map((r) => [
		r.method === 'HEAD' ? 1 : 0,
		r.pattern,
	])

	return {
		v: COMPACT_CODEC_VERSION,
		lib: plan.lib,
		ver: plan.version,
		base: plan.baseUrl,
		...(plan.flat ? { flat: 1 } : {}),
		...(plan.billable ? { bill: 1 } : {}),
		s: pool.values,
		...(wr.length > 0 ? { wr } : {}),
		val,
		ops,
		...(tasks.length > 0 ? { tasks } : {}),
	}
}

export function decodeExecuteCatalog(
	compact: CompactExecuteCatalog,
): SiteExecutionPlan {
	const pool = compact.s
	const validators = compact.val.map((v) => decodeValidator(v, pool))
	const operations: OperationExecutionPlan[] = compact.ops.map((tuple) => {
		const [
			id,
			domainIdx,
			fnIdx,
			methodIdx,
			pathIdx,
			flags,
			rawParams,
			rawValidator,
		] = tuple
		const extra = tuple.length > 8 ? tuple[8] : undefined
		const lensParams: SurfaceParamLens[] = rawParams.map((p) =>
			decodeSurfaceParamLens(p, pool),
		)
		const params: ParamMeta[] = lensParams.map((p) => ({
			name: p.name,
			in: p.to[0].in,
			required: p.required,
			...(p.to[0].serialize ? { serializeArray: p.to[0].serialize } : {}),
		}))
		const responseBits = (flags >> 5) & 3
		const mediaBits = (flags >> 7) & 3
		const bodyPacking: BodyPacking | undefined =
			flags & 4 ? 'root' : flags & 8 ? 'array-of-flat' : undefined
		const consts: ConstWireBinding[] | undefined = extra?.ct?.map(
			([rawTarget, value]) => ({
				to: decodeWireTarget(rawTarget, pool),
				value,
			}),
		)
		const blockedByPins = extra?.bp?.map((idx) => readPool(pool, idx))
		const responseLens = extra?.rl
			? decodeResponseLens(extra.rl, pool)
			: undefined
		const lens: OperationLens = {
			params: lensParams,
			...(consts && consts.length > 0 ? { consts } : {}),
			...(bodyPacking ? { bodyPacking } : {}),
			...(blockedByPins && blockedByPins.length > 0 ? { blockedByPins } : {}),
			...(responseLens ? { response: responseLens } : {}),
		}
		const def: OperationDef = {
			id,
			domain: readPool(pool, domainIdx),
			fn: readPool(pool, fnIdx),
			method: METHODS[methodIdx]!,
			path: readPool(pool, pathIdx),
			...(extra?.b !== undefined ? { baseUrl: readPool(pool, extra.b) } : {}),
			effect: (flags & 1) !== 0 ? 'write' : 'read',
			billable: (flags & 2) !== 0,
			...(extra?.c !== undefined ? { costHint: readPool(pool, extra.c) } : {}),
			params,
			...(bodyPacking === 'root' ? { bodyRoot: true } : {}),
			...(bodyPacking === 'array-of-flat' ? { bodyWrap: 'array' } : {}),
			...(flags & 16 ? { responseList: true } : {}),
			...(extra?.k ? { body: extra.k } : {}),
			...(responseBits === 1
				? { response: 'text' }
				: responseBits === 2
					? { response: 'binary' }
					: {}),
			...(mediaBits === 1
				? { mediaDownload: 'alt' }
				: mediaBits === 2
					? { mediaDownload: 'service' }
					: {}),
		}
		return {
			def,
			lens,
			paramsValidator: decodeValidator(rawValidator, pool),
		}
	})

	const tasks: CompositeTaskExecutionPlan[] = (compact.tasks ?? []).map(
		(tuple) => {
			const [id, domainIdx, fnIdx, flags, taskIdx, submitOp, pollOp] = tuple
			const resultOp = tuple.length > 7 ? tuple[7] : undefined
			return {
				def: {
					id,
					domain: readPool(pool, domainIdx),
					fn: readPool(pool, fnIdx),
					effect: (flags & 1) !== 0 ? 'write' : 'read',
					billable: (flags & 2) !== 0,
					task: readPool(pool, taskIdx),
				},
				submitOp,
				pollOp,
				...(resultOp ? { resultOp } : {}),
			}
		},
	)

	const writeReads: RawWriteRoutePlan[] = (compact.wr ?? []).map(
		([m, pattern]) => ({
			method: m === 1 ? 'HEAD' : 'GET',
			pattern,
		}),
	)

	return {
		lib: compact.lib,
		version: compact.ver,
		baseUrl: compact.base,
		...(compact.flat ? { flat: true } : {}),
		billable: compact.bill === 1,
		writeReads,
		validators,
		operations,
		tasks,
	}
}

// ============================================================================
// 2. Discovery Catalog Codec (`gen/discovery-catalog.json`)
// ============================================================================

// CompactSchema integer opcodes:
// Bare integers (no description/format/constraints):
//   0=string, 1=number, 2=boolean, 3=null, 4=unknown, 5=file
// Tuple forms:
//   [0, descIdx, fmtIdx?] = string with metadata
//   [1, descIdx, intFlag?, min?, max?] = number with metadata
//   [2, descIdx] = boolean with description
//   [4, descIdx] = unknown with description
//   [5, descIdx] = file with description
//   [6, values, descIdx?] = enum (string values interned? keep raw primitives for direct readability or pool!)
//   [7, items, descIdx?] = array
// [8, props, addl?, descIdx?] = object; props = [nameIdx, schema, req(0|1), descIdx?][]
//   addl: omitted/-1 = undefined, -2 = false, -3 = true, or CompactSchema (0..5 / tuple)
//   Negative sentinels guarantee zero collision with bare schema opcodes 0 (string) / 1 (number).
const ADDL_UNDEFINED = -1
const ADDL_FALSE = -2
const ADDL_TRUE = -3
//   [9, variants, descIdx?] = union
//   [10, members, descIdx?] = intersection
//   [11, schemaIdx, descIdx?] = ref (integer index into `ns` table!)
//   [12, enumIdx, descIdx?] = enumRef (integer index into `ne` table!)
export type CompactSchema = number | readonly unknown[]

// [nameIdx, schema, req(0|1), descIdx?]
type CompactProp =
	| readonly [number, CompactSchema, 0 | 1]
	| readonly [number, CompactSchema, 0 | 1, number]

// [nameIdx, locIdx, req(0|1), schema, descIdx?, serIdx?]
type CompactDiscParam = readonly unknown[]

type CompactDiscOpExtra = {
	b?: number // baseUrl pool idx
	fp?: number // flatPath pool idx
	c?: number // costHint pool idx
	s?: number // summary pool idx
	k?: RequestBody
	fn?: readonly [number, number, 0 | 1] // fieldNarrowing: [modelNameIdx, fieldTypeNameIdx, wrapInPage]
	v?: 1 // variant === 'media'
	l?: CompactLensOverlay // non-identity OperationLens overlay
}

// [id, domainIdx, fnIdx, methodIdx, pathIdx, flags, inDepth, inTypes, outDepth, outTypes, params, response, sourceIdx, extra?]
// flags:
// bit 0: write, bit 1: billable, bit 2: bodyRoot, bit 3: bodyWrap=array,
// bits 4-5: responseKind (0=json, 1=text, 2=binary),
// bits 6-7: mediaDownload (0=none, 1=alt, 2=service),
// bit 8: deprecated
type CompactDiscOp = readonly unknown[]

// [id, domainIdx, fnIdx, flags(bit0=write, bit1=billable), taskIdx, submitOp, pollOp, resultOpIdx(-1 if none), summaryIdx(-1 if none), resultItemsPathIdx?(-1 if none)]
type CompactDiscTask =
	| readonly [
			string,
			number,
			number,
			number,
			number,
			string,
			string,
			number,
			number,
	  ]
	| readonly [
			string,
			number,
			number,
			number,
			number,
			string,
			string,
			number,
			number,
			number,
	  ]

export type CompactDiscoveryCatalog = {
	v: typeof COMPACT_CODEC_VERSION
	/** Build generation fingerprint matching `manifest.contentHash`. */
	fp?: string
	lib: string
	ver: string
	base: string
	flat?: 1
	/** Exact deduplicated string & description pool. */
	s: readonly string[]
	/** Named schemas: [nameIdx, CompactSchema][] */
	ns: readonly (readonly [number, CompactSchema])[]
	/** Named enums: [nameIdx, values][] */
	ne?: readonly (readonly [number, readonly (string | number | boolean)[]])[]
	/** Shared enums: [nameIdx, values][] */
	se?: readonly (readonly [number, readonly (string | number | boolean)[]])[]
	/** Extra TS declarations (pool indices). */
	ex?: readonly number[]
	/** Operations with precomputed complexity metrics. */
	ops: readonly CompactDiscOp[]
	/** Composite async tasks. */
	tasks?: readonly CompactDiscTask[]
	/** Notes: [scopeIdx, contentIdx][] */
	notes?: readonly (readonly [number, number])[]
}

export type DecodedOperationComplexity = {
	readonly inDepth: number
	readonly inTypes: number
	readonly outDepth: number
	readonly outTypes: number
}

export type DecodedDiscoveryCatalog = SiteContractIR & {
	readonly complexities: ReadonlyMap<string, DecodedOperationComplexity>
}

function encodeSchemaNode(
	node: SchemaNode,
	pool: StringPool,
	schemaIndex: ReadonlyMap<string, number>,
	enumIndex: ReadonlyMap<string, number>,
): CompactSchema {
	switch (node.kind) {
		case 'string': {
			if (node.description === undefined && node.format === undefined) return 0
			const d = pool.internOpt(node.description)
			return node.format !== undefined
				? [0, d, pool.intern(node.format)]
				: [0, d]
		}
		case 'number': {
			if (
				node.description === undefined &&
				node.integer === undefined &&
				node.minimum === undefined &&
				node.maximum === undefined
			) {
				return 1
			}
			const arr: unknown[] = [1, pool.internOpt(node.description)]
			if (
				node.integer !== undefined ||
				node.minimum !== undefined ||
				node.maximum !== undefined
			) {
				arr.push(node.integer ? 1 : 0)
			}
			if (node.minimum !== undefined || node.maximum !== undefined) {
				arr.push(node.minimum ?? null)
			}
			if (node.maximum !== undefined) {
				arr.push(node.maximum)
			}
			return arr
		}
		case 'boolean':
			return node.description === undefined
				? 2
				: [2, pool.intern(node.description)]
		case 'null':
			return 3
		case 'unknown':
			return node.description === undefined
				? 4
				: [4, pool.intern(node.description)]
		case 'file':
			return node.description === undefined
				? 5
				: [5, pool.intern(node.description)]
		case 'enum':
			return node.description === undefined
				? [6, node.values]
				: [6, node.values, pool.intern(node.description)]
		case 'array': {
			const items = encodeSchemaNode(node.items, pool, schemaIndex, enumIndex)
			return node.description === undefined
				? [7, items]
				: [7, items, pool.intern(node.description)]
		}
		case 'object': {
			const props: CompactProp[] = node.properties.map((p) => {
				const nameIdx = pool.intern(p.name)
				const s = encodeSchemaNode(p.schema, pool, schemaIndex, enumIndex)
				const req: 0 | 1 = p.required ? 1 : 0
				return p.description !== undefined
					? [nameIdx, s, req, pool.intern(p.description)]
					: [nameIdx, s, req]
			})
			const addl =
				node.additionalProperties === undefined
					? undefined
					: node.additionalProperties === false
						? ADDL_FALSE
						: node.additionalProperties === true
							? ADDL_TRUE
							: encodeSchemaNode(
									node.additionalProperties,
									pool,
									schemaIndex,
									enumIndex,
								)
			if (node.description !== undefined) {
				return [8, props, addl ?? ADDL_UNDEFINED, pool.intern(node.description)]
			}
			return addl !== undefined ? [8, props, addl] : [8, props]
		}
		case 'union': {
			const variants = node.variants.map((vr) =>
				encodeSchemaNode(vr, pool, schemaIndex, enumIndex),
			)
			return node.description === undefined
				? [9, variants]
				: [9, variants, pool.intern(node.description)]
		}
		case 'intersection': {
			const members = node.members.map((m) =>
				encodeSchemaNode(m, pool, schemaIndex, enumIndex),
			)
			return node.description === undefined
				? [10, members]
				: [10, members, pool.intern(node.description)]
		}
		case 'ref': {
			const idx = schemaIndex.get(node.name)
			// If ref points to an unknown schema name, keep name via negative offset or string.
			const target = idx !== undefined ? idx : node.name
			return node.description === undefined
				? [11, target]
				: [11, target, pool.intern(node.description)]
		}
		case 'enumRef': {
			const idx = enumIndex.get(node.name)
			const target = idx !== undefined ? idx : node.name
			return node.description === undefined
				? [12, target]
				: [12, target, pool.intern(node.description)]
		}
	}
}

function decodeSchemaNode(
	compact: CompactSchema,
	pool: readonly string[],
	schemaNames: readonly string[],
	enumNames: readonly string[],
): SchemaNode {
	if (typeof compact === 'number') {
		switch (compact) {
			case 0:
				return { kind: 'string' }
			case 1:
				return { kind: 'number' }
			case 2:
				return { kind: 'boolean' }
			case 3:
				return { kind: 'null' }
			case 4:
				return { kind: 'unknown' }
			case 5:
				return { kind: 'file' }
			default:
				return { kind: 'unknown' }
		}
	}
	const tag = compact[0] as number
	switch (tag) {
		case 0: {
			const desc = readPoolOpt(pool, compact[1] as number)
			const fmt = readPoolOpt(pool, compact[2] as number | undefined)
			return {
				kind: 'string',
				...(fmt !== undefined ? { format: fmt } : {}),
				...(desc !== undefined ? { description: desc } : {}),
			}
		}
		case 1: {
			const desc = readPoolOpt(pool, compact[1] as number)
			const intFlag = compact[2] as number | undefined
			const min = compact[3] as number | null | undefined
			const max = compact[4] as number | undefined
			return {
				kind: 'number',
				...(intFlag === 1 ? { integer: true } : {}),
				...(typeof min === 'number' ? { minimum: min } : {}),
				...(typeof max === 'number' ? { maximum: max } : {}),
				...(desc !== undefined ? { description: desc } : {}),
			}
		}
		case 2:
			return {
				kind: 'boolean',
				description: readPool(pool, compact[1] as number),
			}
		case 4:
			return {
				kind: 'unknown',
				description: readPool(pool, compact[1] as number),
			}
		case 5:
			return { kind: 'file', description: readPool(pool, compact[1] as number) }
		case 6: {
			const desc = readPoolOpt(pool, compact[2] as number | undefined)
			return {
				kind: 'enum',
				values: compact[1] as readonly (string | number | boolean)[],
				...(desc !== undefined ? { description: desc } : {}),
			}
		}
		case 7: {
			const desc = readPoolOpt(pool, compact[2] as number | undefined)
			return {
				kind: 'array',
				items: decodeSchemaNode(
					compact[1] as CompactSchema,
					pool,
					schemaNames,
					enumNames,
				),
				...(desc !== undefined ? { description: desc } : {}),
			}
		}
		case 8: {
			const rawProps = compact[1] as readonly CompactProp[]
			const properties: ObjectPropertyIR[] = rawProps.map((p) => {
				const desc = p.length > 3 ? readPoolOpt(pool, p[3]) : undefined
				return {
					name: readPool(pool, p[0]),
					schema: decodeSchemaNode(p[1], pool, schemaNames, enumNames),
					required: p[2] === 1,
					...(desc !== undefined ? { description: desc } : {}),
				}
			})
			const rawAddl = compact[2]
			let additionalProperties: boolean | SchemaNode | undefined
			if (rawAddl === ADDL_FALSE) additionalProperties = false
			else if (rawAddl === ADDL_TRUE) additionalProperties = true
			else if (rawAddl !== undefined && rawAddl !== ADDL_UNDEFINED) {
				additionalProperties = decodeSchemaNode(
					rawAddl as CompactSchema,
					pool,
					schemaNames,
					enumNames,
				)
			}
			const desc = readPoolOpt(pool, compact[3] as number | undefined)
			return {
				kind: 'object',
				properties,
				...(additionalProperties !== undefined ? { additionalProperties } : {}),
				...(desc !== undefined ? { description: desc } : {}),
			}
		}
		case 9: {
			const desc = readPoolOpt(pool, compact[2] as number | undefined)
			return {
				kind: 'union',
				variants: (compact[1] as readonly CompactSchema[]).map((vr) =>
					decodeSchemaNode(vr, pool, schemaNames, enumNames),
				),
				...(desc !== undefined ? { description: desc } : {}),
			}
		}
		case 10: {
			const desc = readPoolOpt(pool, compact[2] as number | undefined)
			return {
				kind: 'intersection',
				members: (compact[1] as readonly CompactSchema[]).map((m) =>
					decodeSchemaNode(m, pool, schemaNames, enumNames),
				),
				...(desc !== undefined ? { description: desc } : {}),
			}
		}
		case 11: {
			const target = compact[1]
			const name =
				typeof target === 'number' ? schemaNames[target]! : String(target)
			const desc = readPoolOpt(pool, compact[2] as number | undefined)
			return {
				kind: 'ref',
				name,
				...(desc !== undefined ? { description: desc } : {}),
			}
		}
		case 12: {
			const target = compact[1]
			const name =
				typeof target === 'number' ? enumNames[target]! : String(target)
			const desc = readPoolOpt(pool, compact[2] as number | undefined)
			return {
				kind: 'enumRef',
				name,
				...(desc !== undefined ? { description: desc } : {}),
			}
		}
		default:
			return { kind: 'unknown' }
	}
}

export function encodeDiscoveryCatalog(
	contract: SiteContractIR,
): CompactDiscoveryCatalog {
	const pool = new StringPool()
	const sortedSchemaNames = Object.keys(contract.namedSchemas).sort()
	const schemaIndex = new Map<string, number>()
	sortedSchemaNames.forEach((name, idx) => schemaIndex.set(name, idx))

	const namedEnums = contract.namedEnums ?? {}
	const sortedEnumNames = Object.keys(namedEnums).sort()
	const enumIndex = new Map<string, number>()
	sortedEnumNames.forEach((name, idx) => enumIndex.set(name, idx))

	const ns: Array<readonly [number, CompactSchema]> = sortedSchemaNames.map(
		(name) => [
			pool.intern(name),
			encodeSchemaNode(
				contract.namedSchemas[name]!,
				pool,
				schemaIndex,
				enumIndex,
			),
		],
	)

	const ne: Array<readonly [number, readonly (string | number | boolean)[]]> =
		sortedEnumNames.map((name) => [pool.intern(name), namedEnums[name]!])

	const sharedEnums = contract.sharedEnums ?? {}
	const se: Array<readonly [number, readonly (string | number | boolean)[]]> =
		Object.keys(sharedEnums)
			.sort()
			.map((name) => [pool.intern(name), sharedEnums[name]!])

	const ex = (contract.extraTypeDeclarations ?? []).map((d) => pool.intern(d))

	const namedDepthMap = buildNamedDepthMap(contract.namedSchemas)
	const ops: CompactDiscOp[] = contract.operations.map((op) => {
		let flags = 0
		if (op.effect === 'write') flags |= 1
		if (op.billable) flags |= 2
		if (op.bodyRoot) flags |= 4
		if (op.bodyWrap === 'array') flags |= 8
		if (op.responseKind === 'text') flags |= 1 << 4
		else if (op.responseKind === 'binary') flags |= 2 << 4
		if (op.mediaDownload === 'alt') flags |= 1 << 6
		else if (op.mediaDownload === 'service') flags |= 2 << 6
		if (op.deprecated) flags |= 1 << 8

		const inC = computeParamsComplexity(
			op.params,
			contract.namedSchemas,
			namedEnums,
			namedDepthMap,
		)
		const outC = computeResponseComplexity(
			op,
			contract.namedSchemas,
			namedEnums,
			namedDepthMap,
		)

		const params: CompactDiscParam[] = op.params.map((p) => {
			const base = [
				pool.intern(p.name),
				LOCATIONS.indexOf(p.in),
				p.required ? 1 : 0,
				encodeSchemaNode(p.schema, pool, schemaIndex, enumIndex),
			]
			if (p.description !== undefined || p.serializeArray !== undefined) {
				base.push(pool.internOpt(p.description))
			}
			if (p.serializeArray !== undefined) {
				base.push(ARRAY_SERIALIZERS.indexOf(p.serializeArray))
			}
			return base
		})

		const extra: CompactDiscOpExtra = {}
		let hasExtra = false
		if (op.baseUrl) {
			extra.b = pool.intern(op.baseUrl)
			hasExtra = true
		}
		if (op.flatPath) {
			extra.fp = pool.intern(op.flatPath)
			hasExtra = true
		}
		if (op.costHint) {
			extra.c = pool.intern(op.costHint)
			hasExtra = true
		}
		if (op.summary) {
			extra.s = pool.intern(op.summary)
			hasExtra = true
		}
		if (op.body) {
			extra.k = op.body
			hasExtra = true
		}
		if (op.fieldNarrowing) {
			extra.fn = [
				pool.intern(op.fieldNarrowing.modelName),
				pool.intern(op.fieldNarrowing.fieldTypeName),
				op.fieldNarrowing.wrapInPage ? 1 : 0,
			]
			hasExtra = true
		}
		if (op.variant === 'media') {
			extra.v = 1
			hasExtra = true
		}
		if (op.lens) {
			const defaultLens = deriveIdentityLens({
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
			if (!isSameLens(op.lens, defaultLens)) {
				const overlay: CompactLensOverlay = {
					p: op.lens.params.map((p) => encodeSurfaceParamLens(p, pool)),
					...(op.lens.consts && op.lens.consts.length > 0
						? {
								ct: op.lens.consts.map((c) => [
									encodeWireTarget(c.to, pool),
									c.value,
								]),
							}
						: {}),
					...(op.lens.blockedByPins && op.lens.blockedByPins.length > 0
						? { bp: op.lens.blockedByPins.map((k) => pool.intern(k)) }
						: {}),
					...(op.lens.response
						? { rl: encodeResponseLens(op.lens.response, pool) }
						: {}),
					...(op.lens.bodyPacking !== undefined
						? {
								pk:
									op.lens.bodyPacking === 'flat'
										? 0
										: op.lens.bodyPacking === 'array-of-flat'
											? 1
											: 2,
							}
						: {}),
				}
				extra.l = overlay
				hasExtra = true
			}
		}

		const resp = encodeSchemaNode(op.response, pool, schemaIndex, enumIndex)
		const tuple: unknown[] = [
			op.id,
			pool.intern(op.domain),
			pool.intern(op.fn),
			METHODS.indexOf(op.method),
			pool.intern(op.path),
			flags,
			inC.depth,
			inC.types,
			outC.depth,
			outC.types,
			params,
			resp,
			pool.intern(op.source),
		]
		if (hasExtra) tuple.push(extra)
		return tuple
	})

	const tasks: CompactDiscTask[] = (contract.tasks ?? []).map((t) => {
		const base = [
			t.id,
			pool.intern(t.domain),
			pool.intern(t.fn),
			(t.effect === 'write' ? 1 : 0) | (t.billable ? 2 : 0),
			pool.intern(t.task),
			t.submitOp,
			t.pollOp,
			pool.internOpt(t.resultOp),
			pool.internOpt(t.summary),
		] as const
		return t.resultPagination
			? [...base, pool.intern(t.resultPagination.itemsPath)]
			: base
	})

	const notes = (contract.notes ?? []).map(
		(n) => [pool.intern(n.scope), pool.intern(n.content)] as const,
	)

	return {
		v: COMPACT_CODEC_VERSION,
		lib: contract.lib,
		ver: contract.version,
		base: contract.baseUrl,
		...(contract.flat ? { flat: 1 } : {}),
		s: pool.values,
		ns,
		...(ne.length > 0 ? { ne } : {}),
		...(se.length > 0 ? { se } : {}),
		...(ex.length > 0 ? { ex } : {}),
		ops,
		...(tasks.length > 0 ? { tasks } : {}),
		...(notes.length > 0 ? { notes } : {}),
	}
}

export function decodeDiscoveryCatalog(
	compact: CompactDiscoveryCatalog,
): DecodedDiscoveryCatalog {
	const pool = compact.s
	const schemaNames = compact.ns.map(([nameIdx]) => readPool(pool, nameIdx))
	const enumNames = (compact.ne ?? []).map(([nameIdx]) =>
		readPool(pool, nameIdx),
	)

	const namedSchemas: Record<string, SchemaNode> = {}
	for (let i = 0; i < compact.ns.length; i++) {
		const [, rawSchema] = compact.ns[i]!
		namedSchemas[schemaNames[i]!] = decodeSchemaNode(
			rawSchema,
			pool,
			schemaNames,
			enumNames,
		)
	}

	const namedEnums: Record<string, readonly (string | number | boolean)[]> = {}
	for (const [nameIdx, values] of compact.ne ?? []) {
		namedEnums[readPool(pool, nameIdx)] = values
	}

	const sharedEnums: Record<string, readonly (string | number | boolean)[]> = {}
	for (const [nameIdx, values] of compact.se ?? []) {
		sharedEnums[readPool(pool, nameIdx)] = values
	}

	const extraTypeDeclarations = (compact.ex ?? []).map((idx) =>
		readPool(pool, idx),
	)

	const complexities = new Map<string, DecodedOperationComplexity>()
	const operations: OperationIR[] = compact.ops.map((tuple) => {
		const id = tuple[0] as string
		const domain = readPool(pool, tuple[1] as number)
		const fn = readPool(pool, tuple[2] as number)
		const method = METHODS[tuple[3] as number]!
		const path = readPool(pool, tuple[4] as number)
		const flags = tuple[5] as number
		const inDepth = tuple[6] as number
		const inTypes = tuple[7] as number
		const outDepth = tuple[8] as number
		const outTypes = tuple[9] as number
		const rawParams = tuple[10] as readonly CompactDiscParam[]
		const rawResponse = tuple[11] as CompactSchema
		const source = readPool(pool, tuple[12] as number)
		const extra = tuple[13] as CompactDiscOpExtra | undefined

		complexities.set(id, { inDepth, inTypes, outDepth, outTypes })

		const params: ParamIR[] = rawParams.map((p) => {
			const desc = readPoolOpt(pool, p[4] as number | undefined)
			const serIdx = p[5] as number | undefined
			return {
				name: readPool(pool, p[0] as number),
				in: LOCATIONS[p[1] as number]!,
				required: p[2] === 1,
				schema: decodeSchemaNode(
					p[3] as CompactSchema,
					pool,
					schemaNames,
					enumNames,
				),
				...(desc !== undefined ? { description: desc } : {}),
				...(serIdx !== undefined
					? { serializeArray: ARRAY_SERIALIZERS[serIdx]! }
					: {}),
			}
		})

		const responseBits = (flags >> 4) & 3
		const mediaBits = (flags >> 6) & 3
		let fieldNarrowing: FieldNarrowingIR | undefined
		if (extra?.fn) {
			fieldNarrowing = {
				modelName: readPool(pool, extra.fn[0]),
				fieldTypeName: readPool(pool, extra.fn[1]),
				...(extra.fn[2] === 1 ? { wrapInPage: true } : {}),
			}
		}

		const bodyRoot = (flags & 4) !== 0
		const bodyWrap = (flags & 8) !== 0 ? ('array' as const) : undefined
		const mediaDownload =
			mediaBits === 1
				? ('alt' as const)
				: mediaBits === 2
					? ('service' as const)
					: undefined
		let lens: OperationLens
		if (extra?.l) {
			const overlay = extra.l
			const lensParams: SurfaceParamLens[] = overlay.p
				? overlay.p.map((p) => decodeSurfaceParamLens(p, pool))
				: params.map((p) => ({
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
			const consts = overlay.ct?.map(([rawTarget, value]) => ({
				to: decodeWireTarget(rawTarget, pool),
				value,
			}))
			const blockedByPins = overlay.bp?.map((idx) => readPool(pool, idx))
			const responseLens = overlay.rl
				? decodeResponseLens(overlay.rl, pool)
				: undefined
			const bodyPacking: BodyPacking | undefined =
				overlay.pk === 0
					? 'flat'
					: overlay.pk === 1
						? 'array-of-flat'
						: overlay.pk === 2
							? 'root'
							: undefined
			lens = {
				params: lensParams,
				...(consts && consts.length > 0 ? { consts } : {}),
				...(bodyPacking ? { bodyPacking } : {}),
				...(blockedByPins && blockedByPins.length > 0 ? { blockedByPins } : {}),
				...(responseLens ? { response: responseLens } : {}),
			}
		} else {
			lens = deriveIdentityLens({
				params: params.map((p) => ({
					name: p.name,
					in: p.in,
					required: p.required,
					...(p.serializeArray ? { serializeArray: p.serializeArray } : {}),
				})),
				...(bodyRoot ? { bodyRoot: true } : {}),
				...(bodyWrap ? { bodyWrap } : {}),
				...(mediaDownload ? { mediaDownload } : {}),
			})
		}

		return {
			id,
			domain,
			fn,
			method,
			path,
			...(extra?.fp !== undefined
				? { flatPath: readPool(pool, extra.fp) }
				: {}),
			...(extra?.b !== undefined ? { baseUrl: readPool(pool, extra.b) } : {}),
			effect: (flags & 1) !== 0 ? 'write' : 'read',
			billable: (flags & 2) !== 0,
			...(extra?.c !== undefined ? { costHint: readPool(pool, extra.c) } : {}),
			...(extra?.s !== undefined ? { summary: readPool(pool, extra.s) } : {}),
			params,
			response: decodeSchemaNode(rawResponse, pool, schemaNames, enumNames),
			...(fieldNarrowing ? { fieldNarrowing } : {}),
			...(bodyRoot ? { bodyRoot: true } : {}),
			...(bodyWrap ? { bodyWrap } : {}),
			...(extra?.k ? { body: extra.k } : {}),
			...(responseBits === 1
				? { responseKind: 'text' }
				: responseBits === 2
					? { responseKind: 'binary' }
					: {}),
			...(mediaDownload ? { mediaDownload } : {}),
			...(flags & 256 ? { deprecated: true } : {}),
			source,
			...(extra?.v === 1 ? { variant: 'media' } : {}),
			lens,
		}
	})

	const tasks: CompositeTaskIR[] = (compact.tasks ?? []).map((tuple) => {
		const [
			id,
			domainIdx,
			fnIdx,
			flags,
			taskIdx,
			submitOp,
			pollOp,
			resultOpIdx,
			summaryIdx,
		] = tuple
		const resultOp = readPoolOpt(pool, resultOpIdx)
		const summary = readPoolOpt(pool, summaryIdx)
		const itemsPath = tuple.length > 9 ? readPoolOpt(pool, tuple[9]) : undefined
		return {
			id,
			domain: readPool(pool, domainIdx),
			fn: readPool(pool, fnIdx),
			effect: (flags & 1) !== 0 ? 'write' : 'read',
			billable: (flags & 2) !== 0,
			...(summary !== undefined ? { summary } : {}),
			task: readPool(pool, taskIdx),
			submitOp,
			pollOp,
			...(resultOp !== undefined ? { resultOp } : {}),
			...(itemsPath !== undefined ? { resultPagination: { itemsPath } } : {}),
		}
	})

	const notes: NoteIR[] = (compact.notes ?? []).map(
		([scopeIdx, contentIdx]) => ({
			scope: readPool(pool, scopeIdx),
			content: readPool(pool, contentIdx),
		}),
	)

	return {
		lib: compact.lib,
		version: compact.ver,
		baseUrl: compact.base,
		...(compact.flat ? { flat: true } : {}),
		operations,
		...(tasks.length > 0 ? { tasks } : {}),
		namedSchemas,
		...(Object.keys(namedEnums).length > 0 ? { namedEnums } : {}),
		...(Object.keys(sharedEnums).length > 0 ? { sharedEnums } : {}),
		...(extraTypeDeclarations.length > 0 ? { extraTypeDeclarations } : {}),
		...(notes.length > 0 ? { notes } : {}),
		complexities,
	}
}
