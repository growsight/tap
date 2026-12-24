import type { OperationDef } from '../manifest.ts'
import type { ValidatorNode } from './plan.ts'

import { BINARY_INPUT_MESSAGE, isBinaryInput } from '../body.ts'
import {
	buildInvalidParamsError,
	type ValidationIssueRecord,
} from '../validation.ts'

/**
 * Compact runtime validator interpreter (zero Valibot dependency).
 * Covers all 11 SchemaNode/ValidatorNode primitives and matches Valibot's
 * normalized output, error paths, expected/received descriptions, unknown keys,
 * and did-you-mean diagnostics.
 */

export type CompactValidationResult =
	| { readonly success: true; readonly output: unknown }
	| {
			readonly success: false
			readonly issues: readonly ValidationIssueRecord[]
	  }

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

function stringifyLiteral(value: string | number | boolean): string {
	return typeof value === 'string' ? JSON.stringify(value) : String(value)
}

function describeReceived(value: unknown): string {
	const type = typeof value
	if (type === 'string') return JSON.stringify(value)
	if (type === 'number') return String(value)
	if (type === 'boolean') return String(value)
	if (value === null) return 'null'
	if (value === undefined) return 'undefined'
	if (type === 'bigint') return `${value}n`
	if (type === 'symbol') return 'symbol'
	if (type === 'function') return 'Function'
	if (Array.isArray(value)) return 'Array'
	const ctor = (value as { constructor?: { name?: string } }).constructor?.name
	return ctor || 'Object'
}

function expectedOf(
	node: ValidatorNode,
	validators: readonly ValidatorNode[],
	seen = new Set<number>(),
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
		case 'file':
			return 'unknown'
		case 'literal':
			return stringifyLiteral(node.value)
		case 'picklist': {
			const parts = node.values.map(stringifyLiteral)
			return parts.length === 1 ? parts[0]! : `(${parts.join(' | ')})`
		}
		case 'array':
			return 'Array'
		case 'record':
		case 'strictObject':
		case 'looseObject':
			return 'Object'
		case 'optional':
			return `(${expectedOf(node.inner, validators, seen)} | undefined)`
		case 'nullable':
			return `(${expectedOf(node.inner, validators, seen)} | null)`
		case 'union': {
			const parts = [
				...new Set(node.variants.map((vr) => expectedOf(vr, validators, seen))),
			]
			return parts.length === 1 ? parts[0]! : `(${parts.join(' | ')})`
		}
		case 'discriminatedUnion':
			return 'Object'
		case 'intersection': {
			const parts = [
				...new Set(node.members.map((m) => expectedOf(m, validators, seen))),
			]
			return parts.length === 1 ? parts[0]! : `(${parts.join(' & ')})`
		}
		case 'lazy': {
			if (seen.has(node.ref)) return 'unknown'
			seen.add(node.ref)
			const target = validators[node.ref]
			return target ? expectedOf(target, validators, seen) : 'unknown'
		}
	}
}

function mergeIntersect(
	a: unknown,
	b: unknown,
): { ok: true; value: unknown } | { ok: false } {
	if (a === b) return { ok: true, value: a }
	if (
		typeof a === 'object' &&
		a !== null &&
		typeof b === 'object' &&
		b !== null &&
		!Array.isArray(a) &&
		!Array.isArray(b)
	) {
		const merged: Record<string, unknown> = {
			...(a as Record<string, unknown>),
		}
		for (const [k, v] of Object.entries(b as Record<string, unknown>)) {
			if (k in merged) {
				const sub = mergeIntersect(merged[k], v)
				if (!sub.ok) return { ok: false }
				merged[k] = sub.value
			} else {
				merged[k] = v
			}
		}
		return { ok: true, value: merged }
	}
	if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
		const out: unknown[] = []
		for (let i = 0; i < a.length; i++) {
			const sub = mergeIntersect(a[i], b[i])
			if (!sub.ok) return { ok: false }
			out.push(sub.value)
		}
		return { ok: true, value: out }
	}
	return { ok: false }
}

function typeIssue(
	path: readonly (string | number)[],
	expected: string,
	value: unknown,
): ValidationIssueRecord {
	const received = describeReceived(value)
	return {
		path: [...path],
		expected,
		got: value,
		message: `Invalid type: Expected ${expected} but received ${received}`,
	}
}

export function runValidator(
	node: ValidatorNode,
	value: unknown,
	validators: readonly ValidatorNode[],
	path: readonly (string | number)[] = [],
): CompactValidationResult {
	switch (node.kind) {
		case 'string':
			return typeof value === 'string'
				? { success: true, output: value }
				: { success: false, issues: [typeIssue(path, 'string', value)] }

		case 'number':
			return typeof value === 'number' && !Number.isNaN(value)
				? { success: true, output: value }
				: { success: false, issues: [typeIssue(path, 'number', value)] }

		case 'boolean':
			return typeof value === 'boolean'
				? { success: true, output: value }
				: { success: false, issues: [typeIssue(path, 'boolean', value)] }

		case 'null':
			return value === null
				? { success: true, output: null }
				: { success: false, issues: [typeIssue(path, 'null', value)] }

		case 'unknown':
			return { success: true, output: value }

		case 'file':
			return isBinaryInput(value)
				? { success: true, output: value }
				: {
						success: false,
						issues: [
							{
								path: [...path],
								expected: 'unknown',
								got: value,
								message: BINARY_INPUT_MESSAGE,
							},
						],
					}

		case 'literal':
			return value === node.value
				? { success: true, output: value }
				: {
						success: false,
						issues: [typeIssue(path, stringifyLiteral(node.value), value)],
					}

		case 'picklist': {
			if (
				(typeof value === 'string' || typeof value === 'number') &&
				node.values.includes(value)
			) {
				return { success: true, output: value }
			}
			const expected = expectedOf(node, validators)
			return {
				success: false,
				issues: [typeIssue(path, expected, value)],
			}
		}

		case 'optional':
			if (value === undefined) return { success: true, output: undefined }
			return runValidator(node.inner, value, validators, path)

		case 'nullable':
			if (value === null) return { success: true, output: null }
			return runValidator(node.inner, value, validators, path)

		case 'array': {
			if (!Array.isArray(value)) {
				return { success: false, issues: [typeIssue(path, 'Array', value)] }
			}
			const out: unknown[] = []
			const issues: ValidationIssueRecord[] = []
			for (let i = 0; i < value.length; i++) {
				const itemRes = runValidator(node.items, value[i], validators, [
					...path,
					i,
				])
				if (itemRes.success) out.push(itemRes.output)
				else issues.push(...itemRes.issues)
			}
			return issues.length > 0
				? { success: false, issues }
				: { success: true, output: out }
		}

		case 'record': {
			if (typeof value !== 'object' || value === null) {
				return { success: false, issues: [typeIssue(path, 'Object', value)] }
			}
			const out: Record<string, unknown> = {}
			const issues: ValidationIssueRecord[] = []
			for (const [key, itemVal] of Object.entries(
				value as Record<string, unknown>,
			)) {
				if (FORBIDDEN_RECORD_KEYS.has(key)) continue
				const valRes = runValidator(node.value, itemVal, validators, [
					...path,
					key,
				])
				if (valRes.success) out[key] = valRes.output
				else issues.push(...valRes.issues)
			}
			return issues.length > 0
				? { success: false, issues }
				: { success: true, output: out }
		}

		case 'strictObject':
		case 'looseObject': {
			if (typeof value !== 'object' || value === null) {
				return { success: false, issues: [typeIssue(path, 'Object', value)] }
			}
			const inputObj = value as Record<string, unknown>
			const out: Record<string, unknown> = {}
			const issues: ValidationIssueRecord[] = []
			const knownKeys = new Set<string>()
			const isStrict = node.kind === 'strictObject'

			for (const prop of node.properties) {
				knownKeys.add(prop.name)
				const hasKey = prop.name in inputObj
				if (!hasKey) {
					if (prop.schema.kind === 'optional') continue
					issues.push({
						path: [...path, prop.name],
						expected: JSON.stringify(prop.name),
						got: undefined,
						message: `Invalid key: Expected ${JSON.stringify(prop.name)} but received undefined`,
					})
					continue
				}
				const propVal = inputObj[prop.name]
				const propRes = runValidator(prop.schema, propVal, validators, [
					...path,
					prop.name,
				])
				if (propRes.success) {
					out[prop.name] = propRes.output
				} else {
					issues.push(...propRes.issues)
				}
			}

			for (const key of Object.keys(inputObj)) {
				if (knownKeys.has(key)) continue
				if (isStrict) {
					issues.push({
						path: [...path, key],
						expected: 'never',
						got: key,
						unknownKey: key,
						message: `Invalid key: Expected never but received ${JSON.stringify(key)}`,
					})
					// Match Valibot strictObject: stop after reporting the first unknown key.
					break
				} else {
					out[key] = inputObj[key]
				}
			}

			return issues.length > 0
				? { success: false, issues }
				: { success: true, output: out }
		}

		case 'discriminatedUnion': {
			const discVal =
				typeof value === 'object' && value !== null && !Array.isArray(value)
					? (value as Record<string, unknown>)[node.key]
					: undefined
			for (const c of node.cases) {
				if (
					(typeof discVal === 'string' ||
						typeof discVal === 'number' ||
						typeof discVal === 'boolean') &&
					c.values.includes(discVal)
				) {
					return runValidator(c.variant, value, validators, path)
				}
			}
			// Fallback mirrors Valibot emit: looseObject({ [disc.key]: picklist/union(allValues) })
			const allStringOrNum = node.allValues.every(
				(v) => typeof v === 'string' || typeof v === 'number',
			)
			const discValidator: ValidatorNode =
				allStringOrNum && node.allValues.length > 0
					? {
							kind: 'picklist',
							values: node.allValues as readonly (string | number)[],
						}
					: {
							kind: 'union',
							variants: node.allValues.map((v) => ({
								kind: 'literal',
								value: v,
							})),
						}
			return runValidator(
				{
					kind: 'looseObject',
					properties: [{ name: node.key, schema: discValidator }],
				},
				value,
				validators,
				path,
			)
		}

		case 'union': {
			for (const variant of node.variants) {
				const res = runValidator(variant, value, validators, path)
				if (res.success) return res
			}
			const expected = expectedOf(node, validators)
			return {
				success: false,
				issues: [typeIssue(path, expected, value)],
			}
		}

		case 'intersection': {
			const outputs: unknown[] = []
			const issues: ValidationIssueRecord[] = []
			for (const member of node.members) {
				const res = runValidator(member, value, validators, path)
				if (res.success) outputs.push(res.output)
				else issues.push(...res.issues)
			}
			if (issues.length > 0) return { success: false, issues }
			let merged = outputs[0]
			for (let i = 1; i < outputs.length; i++) {
				const next = mergeIntersect(merged, outputs[i])
				if (!next.ok) {
					return {
						success: false,
						issues: [
							{
								path: [...path],
								expected: 'never',
								got: value,
								message:
									'Invalid type: Expected never but received ' +
									describeReceived(value),
							},
						],
					}
				}
				merged = next.value
			}
			return { success: true, output: merged }
		}

		case 'lazy': {
			const target = validators[node.ref]
			if (!target) return { success: true, output: value }
			return runValidator(target, value, validators, path)
		}
	}
}

export function validateWithCompactPlan(
	op: OperationDef,
	paramsValidator: ValidatorNode,
	validators: readonly ValidatorNode[],
	rawParams: unknown,
): Record<string, unknown> {
	const input = rawParams === undefined || rawParams === null ? {} : rawParams
	const res = runValidator(paramsValidator, input, validators)
	if (res.success) {
		return (res.output ?? {}) as Record<string, unknown>
	}
	throw buildInvalidParamsError(op, res.issues)
}
