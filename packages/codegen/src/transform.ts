// Whole-site selector-driven `transform(t)` compiler (P-0009 §5.1–5.3).
//
// `transform(t)` is a pure declarative builder that records two ordered phases:
// 1. Upstream fixes (`fixEnum`, `removeProperty`, `streamResponse`, `fixParam`)
//    applied immutably to `WireContract` BEFORE default flattening, with strict
//    `from` / existence staleness checks.
// 2. Surface transforms (`rename`, `renameDomains`, `effect`, `billing`,
//    `param`, `response`, `exclude`) applied immutably to the flattened
//    `(SurfaceContract, OperationLens[])`, enforcing `matches >= 1` on every
//    selector and sub-pattern.
import {
	collectSchemaRefs,
	compilePinTemplate,
	compileTargetGlob,
	deriveIdentityLens,
	operationRef,
	resolveSchemaThroughRefs,
	type ObjectPropertyIR,
	type OperationEffect,
	type OperationIR,
	type OperationLens,
	type ParamIR,
	type PinBinding,
	type SchemaNode,
	type SurfaceParamLens,
	type WireBody,
	type WireBodyProperty,
	type WireContract,
	type WireOperation,
	type WireTarget,
} from '@celados/tap-core'

import type { ParsedSpecIR } from './ir.ts'
import type { SiteExclusion } from './site.ts'

import { flattenWireContract } from './flatten.ts'
import { toCamelCase, toPascalCase } from './naming.ts'

export type OpSelectorObject = {
	readonly op?: string | readonly string[]
	readonly spec?: string | readonly string[]
	readonly domain?: string | readonly string[]
	readonly method?: OperationIR['method'] | readonly OperationIR['method'][]
	readonly path?: string | readonly string[]
	readonly flatPath?: string | readonly string[]
	readonly source?: string | readonly string[]
	readonly hasParam?: string
	readonly except?: string | readonly string[]
	readonly where?: (op: Readonly<OperationIR>) => boolean
}

export type OpSelector = string | readonly string[] | OpSelectorObject

export type RenameTarget = {
	readonly domain?: string
	readonly fn?: string
}

export type RenameMapper =
	| RenameTarget
	| ((op: Readonly<OperationIR>) => RenameTarget)

export type ParamTransformOptions<
	TCodec extends string = string,
	TPin extends string = string,
> = {
	readonly as?: string
	readonly codec?: TCodec
	readonly template?: string
	readonly mirrorTo?: readonly WireTarget[]
	readonly pin?: TPin
}

export type PinTemplateOptions<TPin extends string = string> = {
	readonly pin: TPin
	readonly template: string
}

export type BlockWhenPinnedOptions = {
	readonly except?: string | readonly string[]
}

export type ResponseTransformOptions = {
	readonly unwrap?: string
	readonly defaultEmpty?: readonly string[]
}

export type EnumFixOptions = {
	readonly from: readonly string[]
	readonly to: readonly string[]
	readonly reason: string
}

export type PropertyRemovalOptions = {
	readonly reason: string
}

export type StreamResponseOptions = {
	readonly response: string
	readonly reason: string
}

export type ParamTypeFixOptions = {
	readonly from: 'string' | 'number' | 'boolean' | 'unknown'
	readonly to: 'file' | 'string' | 'number' | 'boolean'
	readonly reason: string
}

export type BillingOptions = {
	readonly costHint?: string
}

export type TransformBuilder<
	TCodec extends string = string,
	TPin extends string = string,
> = {
	// --- Upstream WireContract fixes (run before default flatten) ---
	readonly fixEnum: (
		schema: string,
		property: string,
		fix: EnumFixOptions,
	) => void
	readonly removeProperty: (
		schema: string,
		property: string,
		fix: PropertyRemovalOptions,
	) => void
	readonly streamResponse: (method: string, fix: StreamResponseOptions) => void
	readonly fixParam: (
		source: string,
		param: string,
		fix: ParamTypeFixOptions,
	) => void

	// --- Surface transforms (run after default flatten) ---
	readonly rename: (selector: OpSelector, mapper: RenameMapper) => void
	readonly renameDomains: (aliases: Readonly<Record<string, string>>) => void
	readonly effect: (selector: OpSelector, effect: OperationEffect) => void
	readonly billing: (
		selector: OpSelector,
		billable: boolean,
		options?: BillingOptions,
	) => void
	readonly param: (
		selector: OpSelector,
		names: string | readonly string[],
		options: ParamTransformOptions<TCodec, TPin>,
	) => void
	readonly pinTemplate: (
		selector: OpSelector,
		names: string | readonly string[],
		options: PinTemplateOptions<TPin>,
	) => void
	readonly blockWhenPinned: (
		pinKey: TPin,
		selector: OpSelector,
		options?: BlockWhenPinnedOptions,
	) => void
	readonly unscoped: (pinKey: TPin, selector: OpSelector) => void
	readonly response: (
		selector: OpSelector,
		options: ResponseTransformOptions,
	) => void
	readonly exclude: (
		sourceOp: string,
		options: { readonly reason: string },
	) => void
}

export type SiteTransformFn<
	TCodec extends string = string,
	TPin extends string = string,
> = (t: TransformBuilder<TCodec, TPin>) => void

type WireFixInstruction =
	| {
			readonly kind: 'fixEnum'
			readonly schema: string
			readonly property: string
			readonly fix: EnumFixOptions
	  }
	| {
			readonly kind: 'removeProperty'
			readonly schema: string
			readonly property: string
			readonly fix: PropertyRemovalOptions
	  }
	| {
			readonly kind: 'streamResponse'
			readonly method: string
			readonly fix: StreamResponseOptions
	  }
	| {
			readonly kind: 'fixParam'
			readonly source: string
			readonly param: string
			readonly fix: ParamTypeFixOptions
	  }

type SurfaceInstruction =
	| {
			readonly kind: 'rename'
			readonly selector: OpSelector
			readonly mapper: RenameMapper
	  }
	| {
			readonly kind: 'renameDomains'
			readonly aliases: Readonly<Record<string, string>>
	  }
	| {
			readonly kind: 'effect'
			readonly selector: OpSelector
			readonly effect: OperationEffect
	  }
	| {
			readonly kind: 'billing'
			readonly selector: OpSelector
			readonly billable: boolean
			readonly options?: BillingOptions
	  }
	| {
			readonly kind: 'param'
			readonly selector: OpSelector
			readonly names: readonly string[]
			readonly options: ParamTransformOptions
	  }
	| {
			readonly kind: 'pinTemplate'
			readonly selector: OpSelector
			readonly names: readonly string[]
			readonly options: PinTemplateOptions
	  }
	| {
			readonly kind: 'blockWhenPinned'
			readonly pinKey: string
			readonly selector: OpSelector
			readonly options?: BlockWhenPinnedOptions
	  }
	| {
			readonly kind: 'unscoped'
			readonly pinKey: string
			readonly selector: OpSelector
	  }
	| {
			readonly kind: 'response'
			readonly selector: OpSelector
			readonly options: ResponseTransformOptions
	  }

export type CollectedTransform = {
	readonly wireFixes: readonly WireFixInstruction[]
	readonly surfaceOps: readonly SurfaceInstruction[]
	readonly exclusions: readonly SiteExclusion[]
}

/** Strips a leading camelCase top-level resource prefix (e.g. `propertiesRunReport` -> `runReport`). */
export function stripResourcePrefix(fn: string, resource: string): string {
	const prefix = toCamelCase(resource)
	if (
		fn.startsWith(prefix) &&
		fn.length > prefix.length &&
		/[A-Z]/.test(fn[prefix.length]!)
	) {
		return fn[prefix.length]!.toLowerCase() + fn.slice(prefix.length + 1)
	}
	return fn
}

/** Derives a camelCase domain from the `index`-th non-parameter segment of a URL path. */
export function domainFromPathSegment(path: string, index: number): string {
	const segments = path
		.split('/')
		.filter((s) => s.length > 0 && !s.startsWith('{'))
	return toCamelCase(segments[index] ?? segments[0] ?? 'general')
}

export function collectTransform(
	transformFn: SiteTransformFn | undefined,
): CollectedTransform {
	const wireFixes: WireFixInstruction[] = []
	const surfaceOps: SurfaceInstruction[] = []
	const exclusions: SiteExclusion[] = []

	if (!transformFn) {
		return { wireFixes, surfaceOps, exclusions }
	}

	const builder: TransformBuilder = {
		fixEnum(schema, property, fix) {
			wireFixes.push({ kind: 'fixEnum', schema, property, fix })
		},
		removeProperty(schema, property, fix) {
			wireFixes.push({ kind: 'removeProperty', schema, property, fix })
		},
		streamResponse(method, fix) {
			wireFixes.push({ kind: 'streamResponse', method, fix })
		},
		fixParam(source, param, fix) {
			wireFixes.push({ kind: 'fixParam', source, param, fix })
		},
		rename(selector, mapper) {
			surfaceOps.push({ kind: 'rename', selector, mapper })
		},
		renameDomains(aliases) {
			surfaceOps.push({ kind: 'renameDomains', aliases })
		},
		effect(selector, effect) {
			surfaceOps.push({ kind: 'effect', selector, effect })
		},
		billing(selector, billable, options) {
			surfaceOps.push({ kind: 'billing', selector, billable, options })
		},
		param(selector, names, options) {
			const list = typeof names === 'string' ? [names] : [...names]
			surfaceOps.push({ kind: 'param', selector, names: list, options })
		},
		pinTemplate(selector, names, options) {
			const list = typeof names === 'string' ? [names] : [...names]
			surfaceOps.push({ kind: 'pinTemplate', selector, names: list, options })
		},
		blockWhenPinned(pinKey, selector, options) {
			surfaceOps.push({ kind: 'blockWhenPinned', pinKey, selector, options })
		},
		unscoped(pinKey, selector) {
			surfaceOps.push({ kind: 'unscoped', pinKey, selector })
		},
		response(selector, options) {
			surfaceOps.push({ kind: 'response', selector, options })
		},
		exclude(sourceOp, options) {
			exclusions.push({ op: sourceOp, reason: options.reason })
		},
	}

	transformFn(builder)
	return { wireFixes, surfaceOps, exclusions }
}

// ============================================================================
// Stage 2: Upstream WireContract Fixes (immutable, with staleness checks)
// ============================================================================

function isFileSchemaNode(node: SchemaNode): boolean {
	if (node.kind === 'file') return true
	if (node.kind === 'array') return isFileSchemaNode(node.items)
	return false
}

function patchEnumInProperty(
	prop: ObjectPropertyIR,
	from: readonly string[],
	to: readonly string[],
	context: string,
): ObjectPropertyIR {
	if (prop.schema.kind === 'array') {
		const items = prop.schema.items
		if (
			items.kind !== 'enum' ||
			JSON.stringify(items.values) !== JSON.stringify(from)
		) {
			throw new Error(
				`${context} expects ${JSON.stringify(from)}, the contract has ${JSON.stringify(items.kind === 'enum' ? items.values : items.kind)}. Re-verify it against the live API.`,
			)
		}
		return {
			...prop,
			schema: {
				...prop.schema,
				items: { ...items, values: [...to] },
			},
		}
	}
	if (
		prop.schema.kind !== 'enum' ||
		JSON.stringify(prop.schema.values) !== JSON.stringify(from)
	) {
		throw new Error(
			`${context} expects ${JSON.stringify(from)}, the contract has ${JSON.stringify(prop.schema.kind === 'enum' ? prop.schema.values : prop.schema.kind)}. Re-verify it against the live API.`,
		)
	}
	return {
		...prop,
		schema: { ...prop.schema, values: [...to] },
	}
}

function matchesSourceId(opSource: string, target: string): boolean {
	return opSource === target || opSource.endsWith(`#${target}`)
}

function bodyReferencesSchema(
	body: WireBody | undefined,
	schemaNames: ReadonlySet<string>,
): boolean {
	if (!body) return false
	if (body.kind === 'media') {
		return (
			body.metadataSchema?.kind === 'ref' &&
			schemaNames.has(body.metadataSchema.name)
		)
	}
	return body.schema.kind === 'ref' && schemaNames.has(body.schema.name)
}

function updateWireBodyProperties(
	body: WireBody,
	updater: (props: readonly WireBodyProperty[]) => readonly WireBodyProperty[],
): WireBody {
	if (body.kind === 'media') {
		return {
			...body,
			...(body.metadataProperties
				? { metadataProperties: updater(body.metadataProperties) }
				: {}),
		}
	}
	if (body.kind === 'binary') return body
	return {
		...body,
		...(body.properties ? { properties: updater(body.properties) } : {}),
	}
}

export function applyWireFixes(
	wire: WireContract,
	fixes: readonly WireFixInstruction[],
	siteLib: string,
): WireContract {
	if (fixes.length === 0) return wire
	let operations: WireOperation[] = [...wire.operations]
	const namedSchemas: Record<string, SchemaNode> = { ...wire.namedSchemas }

	for (const inst of fixes) {
		switch (inst.kind) {
			case 'fixEnum': {
				const candidateNames = new Set<string>([
					inst.schema,
					`${inst.schema}Input`,
				])
				const context = `[${siteLib}] Enum fix ${inst.schema}.${inst.property}`
				let matched = false

				for (const name of candidateNames) {
					const schema = namedSchemas[name]
					if (!schema || schema.kind !== 'object') continue
					const idx = schema.properties.findIndex(
						(p) => p.name === inst.property,
					)
					if (idx < 0) continue
					matched = true
					const nextProps = [...schema.properties]
					nextProps[idx] = patchEnumInProperty(
						nextProps[idx]!,
						inst.fix.from,
						inst.fix.to,
						context,
					)
					namedSchemas[name] = { ...schema, properties: nextProps }
				}

				operations = operations.map((op) => {
					if (!bodyReferencesSchema(op.body, candidateNames) || !op.body) {
						return op
					}
					return {
						...op,
						body: updateWireBodyProperties(op.body, (props) =>
							props.map((prop) => {
								if (prop.name !== inst.property) return prop
								matched = true
								return {
									...patchEnumInProperty(
										prop,
										inst.fix.from,
										inst.fix.to,
										context,
									),
									...(prop.readOnly ? { readOnly: true as const } : {}),
								}
							}),
						),
					}
				})

				if (!matched) {
					throw new Error(
						`${context} expects ${JSON.stringify(inst.fix.from)}, but ${inst.schema}.${inst.property} was not found in the contract. Re-verify it against the live API.`,
					)
				}
				break
			}

			case 'removeProperty': {
				const candidateNames = new Set<string>([
					inst.schema,
					`${inst.schema}Input`,
				])
				let matched = false

				for (const name of candidateNames) {
					const schema = namedSchemas[name]
					if (!schema || schema.kind !== 'object') continue
					if (!schema.properties.some((p) => p.name === inst.property)) continue
					matched = true
					namedSchemas[name] = {
						...schema,
						properties: schema.properties.filter(
							(p) => p.name !== inst.property,
						),
					}
				}

				operations = operations.map((op) => {
					if (!bodyReferencesSchema(op.body, candidateNames) || !op.body) {
						return op
					}
					return {
						...op,
						body: updateWireBodyProperties(op.body, (props) => {
							if (props.some((p) => p.name === inst.property)) matched = true
							return props.filter((p) => p.name !== inst.property)
						}),
					}
				})

				if (!matched) {
					throw new Error(
						`[${siteLib}] Property removal ${inst.schema}.${inst.property} expects property to exist, but it is missing from the contract. Re-verify it against the live API.`,
					)
				}
				break
			}

			case 'streamResponse': {
				let matched = false
				operations = operations.map((op) => {
					if (!matchesSourceId(op.source, inst.method)) return op
					const respRef =
						op.response.kind === 'ref' ? op.response.name : undefined
					if (respRef !== inst.fix.response) {
						throw new Error(
							`[${siteLib}] Stream response fix ${inst.method} expects response ${inst.fix.response}, the contract has ${JSON.stringify(respRef)}. Re-verify it against the live API.`,
						)
					}
					matched = true
					return {
						...op,
						response: { kind: 'array', items: op.response },
					}
				})
				if (!matched) {
					throw new Error(
						`[${siteLib}] Stream response fix ${inst.method} expects response ${inst.fix.response}, but method was not found in the contract. Re-verify it against the live API.`,
					)
				}
				break
			}

			case 'fixParam': {
				let matched = false
				operations = operations.map((op) => {
					if (!matchesSourceId(op.source, inst.source)) return op
					const paramIdx = op.params.findIndex((p) => p.name === inst.param)
					if (paramIdx >= 0) {
						const target = op.params[paramIdx]!
						if (target.schema.kind !== inst.fix.from) {
							throw new Error(
								`[${siteLib}] Param fix ${inst.source} ${inst.param} expects type "${inst.fix.from}", the contract has "${target.schema.kind}". Re-verify it against the live API.`,
							)
						}
						matched = true
						const nextParams = [...op.params]
						nextParams[paramIdx] = {
							...target,
							schema: { kind: inst.fix.to },
						}
						return { ...op, params: nextParams }
					}
					const body = op.body
					if (
						body &&
						(body.kind === 'json' ||
							body.kind === 'form' ||
							body.kind === 'multipart')
					) {
						const props = body.properties ?? []
						const propIdx = props.findIndex((p) => p.name === inst.param)
						if (propIdx >= 0) {
							const target = props[propIdx]!
							if (target.schema.kind !== inst.fix.from) {
								throw new Error(
									`[${siteLib}] Param fix ${inst.source} ${inst.param} expects type "${inst.fix.from}", the contract has "${target.schema.kind}". Re-verify it against the live API.`,
								)
							}
							matched = true
							const nextProps = [...props]
							nextProps[propIdx] = {
								...target,
								schema: { kind: inst.fix.to },
							}
							const nextSchema: SchemaNode =
								body.schema.kind === 'object'
									? { ...body.schema, properties: nextProps }
									: body.schema
							const nextFiles = nextProps
								.filter((p) => isFileSchemaNode(p.schema))
								.map((p) => p.name)
							const nextBody: WireBody =
								nextFiles.length > 0
									? {
											kind: 'multipart',
											required: body.required,
											files: nextFiles,
											schema: nextSchema,
											properties: nextProps,
										}
									: {
											...body,
											schema: nextSchema,
											properties: nextProps,
										}
							return { ...op, body: nextBody }
						}
					}
					throw new Error(
						`[${siteLib}] Param fix ${inst.source} ${inst.param} expects type "${inst.fix.from}", but parameter was not found on ${op.source}. Re-verify it against the live API.`,
					)
				})
				if (!matched) {
					throw new Error(
						`[${siteLib}] Param fix ${inst.source} ${inst.param} matched 0 operations. Re-verify it against the live API.`,
					)
				}
				break
			}
		}
	}

	return {
		...wire,
		operations,
		namedSchemas,
	}
}

// ============================================================================
// Stage 4: Whole-Site Selector Matching & Surface Transforms
// ============================================================================

function relativeOpPath(lib: string, opId: string): string {
	const prefix = `${lib}/`
	return opId.startsWith(prefix) ? opId.slice(prefix.length) : opId
}

function sourceSpecFile(source: string): string {
	const hashIdx = source.indexOf('#')
	return hashIdx >= 0 ? source.slice(0, hashIdx) : ''
}

function sourceTail(source: string): string {
	const hashIdx = source.indexOf('#')
	return hashIdx >= 0 ? source.slice(hashIdx + 1) : source
}

function matchGlobAgainstOp(lib: string, pattern: string, op: OperationIR) {
	const re = compileTargetGlob(pattern)
	return re.test(relativeOpPath(lib, op.id)) || re.test(op.id)
}

function toStringArray(value: string | readonly string[]): readonly string[] {
	return typeof value === 'string' ? [value] : value
}

function compilePathGlob(pattern: string): RegExp {
	// URL path/flatPath templates contain literal `{param}` / `{+param}` placeholders;
	// only `{a,b}` with a comma is brace alternation, while single `{param}` matches literally.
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
			const inner = close > i ? pattern.slice(i + 1, close) : undefined
			if (inner !== undefined && inner.includes(',')) {
				const parts = inner
					.split(',')
					.map((p) => p.replace(/[.+^${}()|[\]\\*?]/g, '\\$&'))
				src += `(?:${parts.join('|')})`
				i = close + 1
			} else {
				src += '\\{'
				i++
			}
		} else if ('.+^$}|[]()\\'.includes(ch)) {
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

function selectOperationIndices(
	siteLib: string,
	ruleLabel: string,
	selector: OpSelector,
	operations: readonly OperationIR[],
): number[] {
	if (typeof selector === 'string' || Array.isArray(selector)) {
		const patterns = toStringArray(selector as string | readonly string[])
		if (patterns.length === 0) {
			throw new Error(
				`[${siteLib}] ${ruleLabel}: empty selector array matched 0 operations.`,
			)
		}
		const matched = new Set<number>()
		for (const pattern of patterns) {
			let patternHits = 0
			for (let i = 0; i < operations.length; i++) {
				if (matchGlobAgainstOp(siteLib, pattern, operations[i]!)) {
					matched.add(i)
					patternHits++
				}
			}
			if (patternHits === 0) {
				throw new Error(
					`[${siteLib}] ${ruleLabel}: selector pattern "${pattern}" matched 0 operations.`,
				)
			}
		}
		return [...matched].sort((a, b) => a - b)
	}

	const sel = selector as OpSelectorObject
	const opPatterns = sel.op !== undefined ? toStringArray(sel.op) : undefined
	const specPatterns =
		sel.spec !== undefined ? toStringArray(sel.spec) : undefined
	const domainPatterns =
		sel.domain !== undefined ? toStringArray(sel.domain) : undefined
	const methods =
		sel.method !== undefined ? new Set(toStringArray(sel.method)) : undefined
	const pathRegexes =
		sel.path !== undefined
			? toStringArray(sel.path).map((p) => compilePathGlob(p))
			: undefined
	const flatPathRegexes =
		sel.flatPath !== undefined
			? toStringArray(sel.flatPath).map((p) => compilePathGlob(p))
			: undefined
	const sourceRegexes =
		sel.source !== undefined
			? toStringArray(sel.source).map((p) => compilePathGlob(p))
			: undefined

	const specRegexes = specPatterns?.map((p) => compileTargetGlob(p))
	const domainRegexes = domainPatterns?.map((p) => compileTargetGlob(p))

	const opHits = opPatterns ? new Array<number>(opPatterns.length).fill(0) : []
	const preExcept: number[] = []

	for (let i = 0; i < operations.length; i++) {
		const op = operations[i]!
		if (specRegexes) {
			const file = sourceSpecFile(op.source)
			if (!specRegexes.some((re) => re.test(file))) continue
		}
		if (domainRegexes) {
			if (!domainRegexes.some((re) => re.test(op.domain))) continue
		}
		if (methods && !methods.has(op.method)) continue
		if (pathRegexes && !pathRegexes.some((re) => re.test(op.path))) continue
		if (flatPathRegexes) {
			if (!op.flatPath || !flatPathRegexes.some((re) => re.test(op.flatPath!)))
				continue
		}
		if (sourceRegexes) {
			const tail = sourceTail(op.source)
			if (!sourceRegexes.some((re) => re.test(op.source) || re.test(tail)))
				continue
		}
		if (
			sel.hasParam !== undefined &&
			!op.params.some((p) => p.name === sel.hasParam)
		) {
			continue
		}
		if (sel.where && !sel.where(op)) continue

		if (opPatterns) {
			let hitAny = false
			for (let p = 0; p < opPatterns.length; p++) {
				if (matchGlobAgainstOp(siteLib, opPatterns[p]!, op)) {
					opHits[p]!++
					hitAny = true
				}
			}
			if (!hitAny) continue
		}
		preExcept.push(i)
	}

	if (opPatterns) {
		for (let p = 0; p < opPatterns.length; p++) {
			if (opHits[p] === 0) {
				throw new Error(
					`[${siteLib}] ${ruleLabel}: selector op pattern "${opPatterns[p]}" matched 0 operations.`,
				)
			}
		}
	}

	if (preExcept.length === 0) {
		throw new Error(
			`[${siteLib}] ${ruleLabel}: selector ${JSON.stringify(sel)} matched 0 operations.`,
		)
	}

	if (sel.except === undefined) return preExcept

	const exceptPatterns = toStringArray(sel.except)
	const excluded = new Set<number>()
	for (const pattern of exceptPatterns) {
		let hits = 0
		for (const idx of preExcept) {
			if (matchGlobAgainstOp(siteLib, pattern, operations[idx]!)) {
				excluded.add(idx)
				hits++
			}
		}
		if (hits === 0) {
			throw new Error(
				`[${siteLib}] ${ruleLabel}: except pattern "${pattern}" matched 0 operations.`,
			)
		}
	}

	const final = preExcept.filter((idx) => !excluded.has(idx))
	if (final.length === 0) {
		throw new Error(
			`[${siteLib}] ${ruleLabel}: selector matched 0 operations after except exclusions.`,
		)
	}
	return final
}

function findPropertySchema(
	schema: SchemaNode,
	propName: string,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	seen: Set<string>,
): SchemaNode | undefined {
	if (schema.kind === 'object') {
		return schema.properties.find((p) => p.name === propName)?.schema
	}
	if (schema.kind === 'ref') {
		if (seen.has(schema.name)) return undefined
		seen.add(schema.name)
		const target = namedSchemas[schema.name]
		return target
			? findPropertySchema(target, propName, namedSchemas, seen)
			: undefined
	}
	if (schema.kind === 'intersection') {
		for (const member of schema.members) {
			const found = findPropertySchema(member, propName, namedSchemas, seen)
			if (found) return found
		}
	}
	return undefined
}

function shouldNameResponseSchema(schema: SchemaNode): boolean {
	return (
		(schema.kind === 'object' && schema.properties.length > 0) ||
		schema.kind === 'intersection' ||
		(schema.kind === 'array' &&
			((schema.items.kind === 'object' && schema.items.properties.length > 0) ||
				schema.items.kind === 'ref' ||
				schema.items.kind === 'union' ||
				schema.items.kind === 'intersection'))
	)
}

function isNamedSchemaShared(
	targetName: string,
	ownerOpIndex: number,
	operations: readonly OperationIR[],
	namedSchemas: Readonly<Record<string, SchemaNode>>,
): boolean {
	for (let i = 0; i < operations.length; i++) {
		const op = operations[i]!
		for (const p of op.params) {
			const refs = new Set<string>()
			collectSchemaRefs(p.schema, refs)
			if (refs.has(targetName)) return true
		}
		if (i !== ownerOpIndex) {
			const refs = new Set<string>()
			collectSchemaRefs(op.response, refs)
			if (refs.has(targetName)) return true
			if (op.fieldNarrowing?.modelName === targetName) return true
		}
	}
	for (const [name, schema] of Object.entries(namedSchemas)) {
		if (name === targetName) continue
		const refs = new Set<string>()
		collectSchemaRefs(schema, refs)
		if (refs.has(targetName)) return true
	}
	return false
}

function allocateSchemaName(
	base: string,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
): string {
	let candidate = base
	let suffix = 2
	while (candidate in namedSchemas) {
		candidate = `${base}${suffix}`
		suffix++
	}
	return candidate
}

function ensureOpLens(op: OperationIR): OperationLens {
	return (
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
	)
}

function mergeSelectorWithExcept(
	selector: OpSelector,
	except: string | readonly string[] | undefined,
): OpSelector {
	if (except === undefined) return selector
	const extra = toStringArray(except)
	if (typeof selector === 'string' || Array.isArray(selector)) {
		return { op: selector as string | readonly string[], except: extra }
	}
	const sel = selector as OpSelectorObject
	const prev = sel.except !== undefined ? toStringArray(sel.except) : []
	return { ...sel, except: [...prev, ...extra] }
}

function mergePinBinding(
	siteLib: string,
	opId: string,
	paramName: string,
	existing: PinBinding | undefined,
	next: PinBinding,
): PinBinding {
	if (existing && JSON.stringify(existing) !== JSON.stringify(next)) {
		throw new Error(
			`[${siteLib}] Conflicting pin bindings on ${opId} param "${paramName}": ${JSON.stringify(existing)} vs ${JSON.stringify(next)}.`,
		)
	}
	return next
}

function applySurfaceInstructions(
	siteLib: string,
	flat: boolean,
	parsed: ParsedSpecIR,
	instructions: readonly SurfaceInstruction[],
): {
	readonly parsed: ParsedSpecIR
	readonly unscopedByPin: Readonly<Record<string, readonly string[]>>
} {
	if (instructions.length === 0) {
		return { parsed, unscopedByPin: {} }
	}

	const operations: OperationIR[] = parsed.operations.map((op) => ({
		...op,
		params: [...op.params],
		lens: ensureOpLens(op),
	}))
	const namedSchemas: Record<string, SchemaNode> = { ...parsed.namedSchemas }
	const unscopedIndicesByPin = new Map<string, Set<number>>()

	for (const inst of instructions) {
		switch (inst.kind) {
			case 'rename': {
				const indices = selectOperationIndices(
					siteLib,
					'transform.rename',
					inst.selector,
					operations,
				)
				for (const idx of indices) {
					const op = operations[idx]!
					const next =
						typeof inst.mapper === 'function' ? inst.mapper(op) : inst.mapper
					const domain = next.domain ?? op.domain
					const fn = next.fn ?? op.fn
					const id = operationRef(siteLib, domain, fn, flat)
					operations[idx] = { ...op, domain, fn, id }
				}
				break
			}

			case 'renameDomains': {
				const entries = Object.entries(inst.aliases)
				if (entries.length === 0) {
					throw new Error(
						`[${siteLib}] transform.renameDomains: empty alias map matched 0 operations.`,
					)
				}
				for (const [fromDomain, toDomain] of entries) {
					let hits = 0
					for (let i = 0; i < operations.length; i++) {
						const op = operations[i]!
						if (op.domain !== fromDomain) continue
						hits++
						const id = operationRef(siteLib, toDomain, op.fn, flat)
						operations[i] = { ...op, domain: toDomain, id }
					}
					if (hits === 0) {
						throw new Error(
							`[${siteLib}] transform.renameDomains: domain "${fromDomain}" matched 0 operations.`,
						)
					}
				}
				break
			}

			case 'effect': {
				const indices = selectOperationIndices(
					siteLib,
					`transform.effect(${inst.effect})`,
					inst.selector,
					operations,
				)
				for (const idx of indices) {
					operations[idx] = { ...operations[idx]!, effect: inst.effect }
				}
				break
			}

			case 'billing': {
				const indices = selectOperationIndices(
					siteLib,
					`transform.billing(${inst.billable ? 'billable' : 'free'})`,
					inst.selector,
					operations,
				)
				for (const idx of indices) {
					const op = operations[idx]!
					operations[idx] = {
						...op,
						billable: inst.billable,
						...(inst.options?.costHint !== undefined
							? { costHint: inst.options.costHint }
							: {}),
					}
				}
				break
			}

			case 'param': {
				const indices = selectOperationIndices(
					siteLib,
					`transform.param(${inst.names.join(', ')})`,
					inst.selector,
					operations,
				)
				const hitsByName = new Map<string, number>(
					inst.names.map((name) => [name, 0]),
				)
				for (const idx of indices) {
					const op = operations[idx]!
					const lens = ensureOpLens(op)
					let changed = false
					const nextParams: ParamIR[] = [...op.params]
					const nextLensParams: SurfaceParamLens[] = [...lens.params]

					for (const targetName of inst.names) {
						const pIdx = nextParams.findIndex((p) => p.name === targetName)
						if (pIdx < 0) continue
						hitsByName.set(targetName, (hitsByName.get(targetName) ?? 0) + 1)
						changed = true

						const param = nextParams[pIdx]!
						const newName = inst.options.as ?? param.name
						if (
							newName !== param.name &&
							nextParams.some((p, j) => j !== pIdx && p.name === newName)
						) {
							throw new Error(
								`[${siteLib}] transform.param in ${op.id}: cannot rename "${param.name}" to "${newName}" because "${newName}" already exists.`,
							)
						}
						nextParams[pIdx] = { ...param, name: newName }

						const lIdx = nextLensParams.findIndex((p) => p.name === targetName)
						if (lIdx < 0) {
							throw new Error(
								`[${siteLib}] transform.param in ${op.id}: missing lens entry for param "${targetName}".`,
							)
						}
						const prevLensParam = nextLensParams[lIdx]!
						let nextTargets: WireTarget[] = prevLensParam.to.map((t) =>
							inst.options.template !== undefined
								? { ...t, template: inst.options.template }
								: t,
						)
						if (inst.options.mirrorTo && inst.options.mirrorTo.length > 0) {
							nextTargets = [...nextTargets, ...inst.options.mirrorTo]
						}
						const nextPin =
							inst.options.pin !== undefined
								? mergePinBinding(siteLib, op.id, newName, prevLensParam.pin, {
										kind: 'direct',
										key: inst.options.pin,
									})
								: prevLensParam.pin
						nextLensParams[lIdx] = {
							...prevLensParam,
							name: newName,
							to: nextTargets as [WireTarget, ...WireTarget[]],
							...(inst.options.codec !== undefined
								? { codec: inst.options.codec }
								: {}),
							...(nextPin !== undefined ? { pin: nextPin } : {}),
						}
					}

					if (changed) {
						operations[idx] = {
							...op,
							params: nextParams,
							lens: { ...lens, params: nextLensParams },
						}
					}
				}

				for (const [name, count] of hitsByName) {
					if (count === 0) {
						throw new Error(
							`[${siteLib}] transform.param: parameter "${name}" matched 0 operations in selector.`,
						)
					}
				}
				break
			}

			case 'pinTemplate': {
				compilePinTemplate(inst.options.template)
				const indices = selectOperationIndices(
					siteLib,
					`transform.pinTemplate(${inst.options.pin}, ${inst.names.join(', ')})`,
					inst.selector,
					operations,
				)
				const hitsByName = new Map<string, number>(
					inst.names.map((name) => [name, 0]),
				)
				for (const idx of indices) {
					const op = operations[idx]!
					const lens = ensureOpLens(op)
					let changed = false
					const nextLensParams: SurfaceParamLens[] = [...lens.params]

					for (const targetName of inst.names) {
						const lIdx = nextLensParams.findIndex((p) => p.name === targetName)
						if (lIdx < 0) continue
						hitsByName.set(targetName, (hitsByName.get(targetName) ?? 0) + 1)
						changed = true

						const prevLensParam = nextLensParams[lIdx]!
						const nextPin = mergePinBinding(
							siteLib,
							op.id,
							targetName,
							prevLensParam.pin,
							{
								kind: 'template',
								key: inst.options.pin,
								template: inst.options.template,
							},
						)
						nextLensParams[lIdx] = {
							...prevLensParam,
							pin: nextPin,
						}
					}

					if (changed) {
						operations[idx] = {
							...op,
							lens: { ...lens, params: nextLensParams },
						}
					}
				}

				for (const [name, count] of hitsByName) {
					if (count === 0) {
						throw new Error(
							`[${siteLib}] transform.pinTemplate: parameter "${name}" matched 0 operations in selector.`,
						)
					}
				}
				break
			}

			case 'blockWhenPinned': {
				const combinedSelector = mergeSelectorWithExcept(
					inst.selector,
					inst.options?.except,
				)
				const indices = selectOperationIndices(
					siteLib,
					`transform.blockWhenPinned(${inst.pinKey})`,
					combinedSelector,
					operations,
				)
				for (const idx of indices) {
					const op = operations[idx]!
					const lens = ensureOpLens(op)
					const blocked = new Set(lens.blockedByPins ?? [])
					blocked.add(inst.pinKey)
					operations[idx] = {
						...op,
						lens: {
							...lens,
							blockedByPins: [...blocked].sort(),
						},
					}
				}
				break
			}

			case 'unscoped': {
				const indices = selectOperationIndices(
					siteLib,
					`transform.unscoped(${inst.pinKey})`,
					inst.selector,
					operations,
				)
				let set = unscopedIndicesByPin.get(inst.pinKey)
				if (!set) {
					set = new Set<number>()
					unscopedIndicesByPin.set(inst.pinKey, set)
				}
				for (const idx of indices) {
					set.add(idx)
				}
				break
			}

			case 'response': {
				const indices = selectOperationIndices(
					siteLib,
					'transform.response',
					inst.selector,
					operations,
				)
				for (const idx of indices) {
					let op = operations[idx]!
					let lens = ensureOpLens(op)

					if (inst.options.unwrap !== undefined) {
						const key = inst.options.unwrap
						const unwrapped = findPropertySchema(
							op.response,
							key,
							namedSchemas,
							new Set(),
						)
						if (!unwrapped) {
							throw new Error(
								`[${siteLib}] transform.response: unwrap key "${key}" not found on ${op.id} response schema.`,
							)
						}
						let nextResponse: SchemaNode
						if (shouldNameResponseSchema(unwrapped)) {
							if (
								op.response.kind === 'ref' &&
								!isNamedSchemaShared(
									op.response.name,
									idx,
									operations,
									namedSchemas,
								)
							) {
								namedSchemas[op.response.name] = unwrapped
								nextResponse = op.response
							} else {
								const base = `${toPascalCase(op.domain)}${toPascalCase(op.fn)}Response`
								const name = allocateSchemaName(base, namedSchemas)
								namedSchemas[name] = unwrapped
								nextResponse = { kind: 'ref', name }
							}
						} else {
							nextResponse = unwrapped
						}
						lens = {
							...lens,
							response: {
								...lens.response,
								unwrap: key,
							},
						}
						op = { ...op, response: nextResponse, lens }
					}

					if (
						inst.options.defaultEmpty &&
						inst.options.defaultEmpty.length > 0
					) {
						const fields = inst.options.defaultEmpty
						const resolved = resolveSchemaThroughRefs(op.response, namedSchemas)
						if (!resolved || resolved.kind !== 'object') {
							throw new Error(
								`[${siteLib}] transform.response: defaultEmpty requires an object response schema on ${op.id}.`,
							)
						}
						const fieldSet = new Set(fields)
						for (const field of fields) {
							const prop = resolved.properties.find((p) => p.name === field)
							if (!prop) {
								throw new Error(
									`[${siteLib}] transform.response: defaultEmpty field "${field}" not found on ${op.id} response schema.`,
								)
							}
							const propResolved = resolveSchemaThroughRefs(
								prop.schema,
								namedSchemas,
							)
							if (propResolved?.kind !== 'array') {
								throw new Error(
									`[${siteLib}] transform.response: defaultEmpty field "${field}" on ${op.id} must be an array schema, got "${propResolved?.kind ?? 'undefined'}".`,
								)
							}
						}

						const updatedObject: SchemaNode = {
							...resolved,
							properties: resolved.properties.map((p) =>
								fieldSet.has(p.name) ? { ...p, required: true } : p,
							),
						}

						let nextResponse: SchemaNode
						if (op.response.kind === 'ref') {
							if (
								!isNamedSchemaShared(
									op.response.name,
									idx,
									operations,
									namedSchemas,
								)
							) {
								namedSchemas[op.response.name] = updatedObject
								nextResponse = op.response
							} else {
								const name = allocateSchemaName(
									`${op.response.name}Normalized`,
									namedSchemas,
								)
								namedSchemas[name] = updatedObject
								nextResponse = { kind: 'ref', name }
							}
						} else {
							nextResponse = updatedObject
						}

						lens = {
							...lens,
							response: {
								...lens.response,
								defaultEmpty: [...fields],
							},
						}
						op = { ...op, response: nextResponse, lens }
					}

					operations[idx] = op
				}
				break
			}
		}
	}

	// Verify unique OperationRefs after all renames.
	const seenIds = new Set<string>()
	for (const op of operations) {
		if (seenIds.has(op.id)) {
			throw new Error(
				`[${siteLib}] Duplicate OperationRef "${op.id}" produced by transform(t).`,
			)
		}
		seenIds.add(op.id)
	}

	const unscopedByPin: Record<string, readonly string[]> = {}
	for (const [pinKey, idxs] of [...unscopedIndicesByPin.entries()].sort(
		([a], [b]) => a.localeCompare(b),
	)) {
		unscopedByPin[pinKey] = [...idxs]
			.map((i) => operations[i]!.id)
			.sort((a, b) => a.localeCompare(b))
	}

	return {
		parsed: {
			...parsed,
			operations,
			namedSchemas,
		},
		unscopedByPin,
	}
}

export type CompiledTransformResult = {
	readonly wire: WireContract
	readonly parsed: ParsedSpecIR
	readonly exclusions: readonly SiteExclusion[]
	readonly unscopedByPin: Readonly<Record<string, readonly string[]>>
}

/**
 * Runs the P-0009 §5.1 compile pipeline twice and asserts identical IR output
 * (determinism gate):
 * `WireContract` -> upstream fixes -> default flatten -> whole-site `transform(t)`.
 */
export function compileWireWithTransform(options: {
	readonly lib: string
	readonly flat?: boolean
	readonly wire: WireContract
	readonly transform?: SiteTransformFn
}): CompiledTransformResult {
	const runOnce = (): CompiledTransformResult => {
		const collected = collectTransform(options.transform)
		const fixedWire = applyWireFixes(
			options.wire,
			collected.wireFixes,
			options.lib,
		)
		const flattened = flattenWireContract(fixedWire)
		const applied = applySurfaceInstructions(
			options.lib,
			options.flat === true,
			flattened.parsed,
			collected.surfaceOps,
		)
		return {
			wire: fixedWire,
			parsed: applied.parsed,
			exclusions: collected.exclusions,
			unscopedByPin: applied.unscopedByPin,
		}
	}

	const first = runOnce()
	if (options.transform) {
		const second = runOnce()
		if (
			JSON.stringify(first.parsed) !== JSON.stringify(second.parsed) ||
			JSON.stringify(first.unscopedByPin) !==
				JSON.stringify(second.unscopedByPin)
		) {
			throw new Error(
				`[${options.lib}] Non-deterministic transform(t): two runs on the same WireContract produced different SurfaceContract/OperationLens outputs.`,
			)
		}
	}
	return first
}
