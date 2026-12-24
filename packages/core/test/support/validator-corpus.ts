// Sample corpus shared by the validation differential oracles: synthesizes
// valid and mutated params for any compact `ValidatorNode` and captures the
// outcome of a validator as comparable data.
import { isTapError, type ValidatorNode } from '../../src/index.ts'

/** Synthesizes a valid sample value for any ValidatorNode (cycle-safe). */
function synthesizeValid(
	node: ValidatorNode,
	validators: readonly ValidatorNode[],
	includeOptional: boolean,
	depth = 0,
	visiting = new Set<number>(),
): unknown {
	switch (node.kind) {
		case 'string':
			return 'sample'
		case 'number':
			return 1
		case 'boolean':
			return true
		case 'null':
			return null
		case 'unknown':
			return { ok: true }
		case 'file':
			return new Uint8Array([1, 2, 3])
		case 'literal':
			return node.value
		case 'picklist':
			return node.values[0]
		case 'optional':
			return includeOptional
				? synthesizeValid(
						node.inner,
						validators,
						includeOptional,
						depth,
						visiting,
					)
				: undefined
		case 'nullable':
			return includeOptional
				? synthesizeValid(
						node.inner,
						validators,
						includeOptional,
						depth,
						visiting,
					)
				: null
		case 'array':
			if (depth > 3) return []
			return [
				synthesizeValid(
					node.items,
					validators,
					includeOptional,
					depth + 1,
					visiting,
				),
			]
		case 'record':
			if (depth > 3) return {}
			return {
				k: synthesizeValid(
					node.value,
					validators,
					includeOptional,
					depth + 1,
					visiting,
				),
			}
		case 'strictObject':
		case 'looseObject': {
			const obj: Record<string, unknown> = {}
			for (const prop of node.properties) {
				if (
					prop.schema.kind === 'optional' &&
					(!includeOptional || depth > 2)
				) {
					continue
				}
				const val = synthesizeValid(
					prop.schema,
					validators,
					includeOptional,
					depth + 1,
					visiting,
				)
				if (val !== undefined) obj[prop.name] = val
			}
			return obj
		}
		case 'discriminatedUnion': {
			const firstCase = node.cases[0]
			if (!firstCase) return {}
			return synthesizeValid(
				firstCase.variant,
				validators,
				includeOptional,
				depth + 1,
				visiting,
			)
		}
		case 'union': {
			// Prefer non-recursive / scalar variants first when deep.
			const ordered =
				depth > 2
					? [...node.variants].sort(
							(a, b) =>
								Number(a.kind === 'lazy' || a.kind === 'strictObject') -
								Number(b.kind === 'lazy' || b.kind === 'strictObject'),
						)
					: node.variants
			for (const vr of ordered) {
				if (vr.kind === 'lazy' && visiting.has(vr.ref)) continue
				return synthesizeValid(
					vr,
					validators,
					includeOptional,
					depth + 1,
					visiting,
				)
			}
			return synthesizeValid(
				node.variants[0]!,
				validators,
				includeOptional,
				depth + 1,
				visiting,
			)
		}
		case 'intersection': {
			let merged: Record<string, unknown> = {}
			for (const member of node.members) {
				const part = synthesizeValid(
					member,
					validators,
					includeOptional,
					depth + 1,
					visiting,
				)
				if (typeof part === 'object' && part !== null && !Array.isArray(part)) {
					merged = { ...merged, ...(part as Record<string, unknown>) }
				} else {
					return part
				}
			}
			return merged
		}
		case 'lazy': {
			if (visiting.has(node.ref)) return {}
			const target = validators[node.ref]
			if (!target) return {}
			const nextVisiting = new Set(visiting)
			nextVisiting.add(node.ref)
			return synthesizeValid(
				target,
				validators,
				includeOptional,
				depth + 1,
				nextVisiting,
			)
		}
	}
}

/** Picks a value that violates `node` when possible (returns undefined for `unknown`). */
function synthesizeWrongType(
	node: ValidatorNode,
	validators: readonly ValidatorNode[],
	seen = new Set<number>(),
): unknown | undefined {
	switch (node.kind) {
		case 'optional':
			return synthesizeWrongType(node.inner, validators, seen)
		case 'nullable':
			return synthesizeWrongType(node.inner, validators, seen)
		case 'string':
			return 98765
		case 'number':
			return 'not-a-number'
		case 'boolean':
			return 'not-a-boolean'
		case 'null':
			return 'not-null'
		case 'unknown':
			return undefined
		case 'file':
			return 'not-binary-file'
		case 'literal':
			return '__wrong_literal_sentinel__'
		case 'picklist':
			return '__invalid_picklist_sentinel__'
		case 'array':
			return 'not-an-array'
		case 'record':
		case 'strictObject':
		case 'looseObject':
		case 'discriminatedUnion':
			return 12345
		case 'union': {
			const hasString = node.variants.some((v) => v.kind === 'string')
			const hasNumber = node.variants.some((v) => v.kind === 'number')
			const hasBoolean = node.variants.some((v) => v.kind === 'boolean')
			const hasUnknown = node.variants.some((v) => v.kind === 'unknown')
			if (hasUnknown) return undefined
			if (!hasBoolean) return false
			if (!hasNumber) return 999999
			if (!hasString) return '__wrong_union__'
			return Symbol('wrong')
		}
		case 'intersection':
			return synthesizeWrongType(node.members[0]!, validators, seen)
		case 'lazy': {
			if (seen.has(node.ref)) return undefined
			seen.add(node.ref)
			const target = validators[node.ref]
			return target ? synthesizeWrongType(target, validators, seen) : undefined
		}
	}
}

function makeTypoKey(name: string): string {
	if (name.length >= 4) {
		// Drop second-to-last character: edit distance 1 (always triggers did-you-mean).
		return name.slice(0, name.length - 2) + name.slice(name.length - 1)
	}
	return `${name}x`
}

type CapturedOutcome =
	| { ok: true; output: unknown }
	| {
			ok: false
			kind: string
			path: unknown
			expected: unknown
			ref: unknown
			suggestions: readonly string[]
	  }

export function captureValidation(
	run: () => Record<string, unknown>,
): CapturedOutcome {
	try {
		return { ok: true, output: run() }
	} catch (err) {
		if (!isTapError(err)) throw err
		return {
			ok: false,
			kind: err.kind,
			path: err.data?.['path'],
			expected: err.data?.['expected'],
			ref: err.data?.['ref'],
			suggestions: err.suggestions,
		}
	}
}

type CorpusCase = { label: string; sample: unknown }

/** Valid, missing, wrong-type, typo and bad-discriminator samples for one params validator. */
export function paramsCorpus(
	params: ValidatorNode,
	validators: readonly ValidatorNode[],
): CorpusCase[] {
	const cases: CorpusCase[] = []
	const validMin = synthesizeValid(params, validators, false) as Record<
		string,
		unknown
	>
	cases.push({ label: 'valid-min', sample: validMin })
	cases.push({
		label: 'valid-full',
		sample: synthesizeValid(params, validators, true),
	})
	cases.push({
		label: 'unknown-extra',
		sample: { ...validMin, __unknown_extra_zzz__: 1 },
	})
	const props = params.kind === 'strictObject' ? params.properties : []
	const firstRequired = props.find((p) => p.schema.kind !== 'optional')
	if (firstRequired) {
		const missing = { ...validMin }
		delete missing[firstRequired.name]
		cases.push({ label: `missing-${firstRequired.name}`, sample: missing })
	}
	for (const prop of props) {
		const wrong = synthesizeWrongType(prop.schema, validators)
		if (wrong !== undefined)
			cases.push({
				label: `wrong-type-${prop.name}`,
				sample: { ...validMin, [prop.name]: wrong },
			})
	}
	const typoTargets = props.filter((p) => p.name.length >= 4)
	const first = typoTargets[0]
	if (first) {
		const typoKey = makeTypoKey(first.name)
		if (!props.some((p) => p.name === typoKey)) {
			const mutated = { ...validMin }
			delete mutated[first.name]
			mutated[typoKey] = validMin[first.name] ?? 'x'
			cases.push({ label: `typo-${first.name}`, sample: mutated })
		}
	}
	const second = typoTargets[1]
	if (first && second) {
		const typoA = makeTypoKey(first.name)
		const typoB = makeTypoKey(second.name)
		if (
			typoA !== typoB &&
			!props.some((p) => p.name === typoA || p.name === typoB)
		) {
			cases.push({
				label: `multi-typo-${first.name}-${second.name}`,
				sample: {
					...validMin,
					[typoA]: validMin[first.name] ?? 'x',
					[typoB]: validMin[second.name] ?? 'x',
				},
			})
		}
	}
	let nested = 0
	for (const prop of props) {
		if (nested === 3) break
		const value = withNestedExtra(prop.schema, validators)
		if (value === undefined) continue
		nested++
		cases.push({
			label: `nested-extra-${prop.name}`,
			sample: { ...validMin, [prop.name]: value },
		})
	}
	for (const prop of props) {
		const inner =
			prop.schema.kind === 'optional' ? prop.schema.inner : prop.schema
		const disc = inner.kind === 'nullable' ? inner.inner : inner
		if (disc.kind !== 'discriminatedUnion') continue
		cases.push({
			label: `bad-disc-${prop.name}`,
			sample: {
				...validMin,
				[prop.name]: { [disc.key]: '__no_such_variant__' },
			},
		})
		break
	}
	return cases
}

/**
 * A valid value of `node` whose outermost object carries one unknown key
 * (strict objects must reject it, loose ones keep it), or undefined when the
 * value holds no object outside a union.
 */
function withNestedExtra(
	node: ValidatorNode,
	validators: readonly ValidatorNode[],
	seen = new Set<number>(),
): unknown {
	switch (node.kind) {
		case 'optional':
		case 'nullable':
			return withNestedExtra(node.inner, validators, seen)
		case 'lazy': {
			if (seen.has(node.ref)) return undefined
			seen.add(node.ref)
			return withNestedExtra(validators[node.ref]!, validators, seen)
		}
		case 'array': {
			const item = withNestedExtra(node.items, validators, seen)
			return item === undefined ? undefined : [item]
		}
		case 'strictObject':
		case 'looseObject':
			return {
				...(synthesizeValid(node, validators, false) as Record<
					string,
					unknown
				>),
				__nested_extra_zzz__: 42,
			}
		default:
			return undefined
	}
}

/** Returns a description of the first difference between two outcomes, or undefined. */
export function outcomeDifference(
	expected: CapturedOutcome,
	actual: CapturedOutcome,
): string | undefined {
	if (expected.ok !== actual.ok)
		return `accept mismatch expected=${expected.ok} actual=${actual.ok}`
	if (expected.ok && actual.ok) {
		return Bun.deepEquals(expected.output, actual.output)
			? undefined
			: `output mismatch\n  expected=${JSON.stringify(expected.output)}\n  actual=${JSON.stringify(actual.output)}`
	}
	return JSON.stringify(expected) === JSON.stringify(actual)
		? undefined
		: `diagnostic mismatch\n  expected=${JSON.stringify(expected)}\n  actual=${JSON.stringify(actual)}`
}
