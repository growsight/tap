import type { OperationIR } from './ir.ts'
import type { SiteExclusion } from './site.ts'

import { metaSourceId, type MetaSpecBundle } from './meta.ts'

type JsonObject = Record<string, unknown>

// Every method an OpenAPI path item can declare: a method codegen cannot
// generate must fail codegen, not disappear from the count.
const OPENAPI_METHODS = [
	'get',
	'put',
	'post',
	'delete',
	'options',
	'head',
	'patch',
	'trace',
]

// Source identities counted straight from a contract, independently of the
// parser, so a parser (or a sync script) that drops an operation fails the
// coverage gate. They match `OperationIR.source`.
export function openApiSourceIds(spec: JsonObject): string[] {
	const ids: string[] = []
	for (const [path, item] of Object.entries(
		(spec['paths'] ?? {}) as Record<string, JsonObject>,
	)) {
		// The parser reads only inline path items; a referenced one would hide
		// its operations from both sides of the gate.
		if (item && '$ref' in item)
			throw new Error(
				`Path item $ref at ${path} is not supported; inline it in the spec sync script.`,
			)
		for (const method of OPENAPI_METHODS)
			if (item && method in item) ids.push(`${method.toUpperCase()} ${path}`)
	}
	return ids
}

export function discoverySourceIds(spec: JsonObject): string[] {
	const ids: string[] = []
	const walk = (resource: JsonObject, path: string[]) => {
		for (const [name, method] of Object.entries(
			(resource['methods'] ?? {}) as Record<string, JsonObject>,
		))
			ids.push(
				typeof method['id'] === 'string'
					? method['id']
					: [...path, name].join('.'),
			)
		for (const [name, child] of Object.entries(
			(resource['resources'] ?? {}) as Record<string, JsonObject>,
		))
			walk(child, [...path, name])
	}
	walk(spec, [])
	return ids
}

export function metaSourceIds(bundle: MetaSpecBundle): string[] {
	return Object.entries(bundle.nodes).flatMap(([node, spec]) =>
		(spec.apis ?? []).map((api) => metaSourceId(node, api)),
	)
}

// Generated + excluded must equal the contract, operation by operation.
export function assertFullCoverage(
	lib: string,
	sourceIds: readonly string[],
	operations: readonly OperationIR[],
	exclusions: readonly SiteExclusion[],
): OperationIR[] {
	const excluded = new Set(exclusions.map((e) => e.op))
	const sources = new Set<string>()
	for (const id of sourceIds) {
		if (sources.has(id))
			throw new Error(`[${lib}] Duplicate source operation ${id}`)
		sources.add(id)
	}
	for (const e of exclusions) {
		if (!sources.has(e.op))
			throw new Error(`[${lib}] Exclusion ${e.op} matches no source operation`)
		if (!e.reason.trim())
			throw new Error(`[${lib}] Exclusion ${e.op} needs a reason`)
	}
	const kept = operations.filter((op) => !excluded.has(op.source))
	const generated = new Set<string>()
	for (const op of kept) {
		const key = op.variant ? `${op.source} (${op.variant})` : op.source
		if (generated.has(key)) throw new Error(`[${lib}] ${key} generated twice`)
		if (!sources.has(op.source))
			throw new Error(
				`[${lib}] ${op.id} has no source operation (${op.source})`,
			)
		generated.add(key)
	}
	const missing = [...sources].filter(
		(id) => !generated.has(id) && !excluded.has(id),
	)
	if (missing.length > 0)
		throw new Error(
			`[${lib}] ${missing.length} source operations are neither generated nor excluded: ${missing.slice(0, 10).join(', ')}`,
		)
	return kept
}
