// First-class semantic contract baseline per site (P-0007 §3.5 / §6.2 PR 3).
// Stored in Git at `sites/<dir>/contract-baseline.json` while `sites/*/gen/`
// stays ignored: `bun run codegen:check` verifies every site compiles with
// zero semantic drift against its baseline and identical content hashes on
// repeat builds.
import {
	buildNamedDepthMap,
	collectAllTypeRefs,
	computeParamsComplexity,
	computeResponseComplexity,
	computeSchemaComplexity,
	deriveIdentityLens,
	effectiveOperationResponseSchema,
	effectiveTaskResponseSchema,
	type CompositeTaskIR,
	type OperationIR,
	type SchemaNode,
	type SiteContractIR,
	type TapManifest,
} from '@celados/tap-core'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const BASELINE_FILENAME = 'contract-baseline.json'

export type OperationBaseline = {
	readonly path: string
	readonly effect: 'r' | 'w'
	readonly billable: boolean
	readonly baseUrl: string
	readonly summary: string
	readonly in_depth: number
	readonly in_types: number
	readonly out_depth: number
	readonly out_types: number
	readonly response_kind: 'json' | 'text' | 'binary'
	readonly paramsHash: string
	readonly responseHash: string
	readonly lensHash?: string
}

export type PinBaselineSummary = {
	readonly codec?: string
	readonly unpinned?: 'require-explicit' | 'allow'
	readonly discover?: string
}

export type OptionBaselineSummary = {
	readonly on: 'account' | 'binding'
	readonly default?: string
	readonly values?: readonly string[]
	readonly codec?: string
}

export type SiteContractBaseline = {
	readonly schemaVersion: 1
	readonly lib: string
	readonly version: string
	readonly baseUrl: string
	readonly flat?: true
	readonly discoveryAbiVersion: number
	readonly executeAbiVersion: number
	readonly requiredCredentials: readonly string[]
	readonly optionalCredentials?: readonly string[]
	readonly pins?: Readonly<Record<string, PinBaselineSummary>>
	readonly options?: Readonly<Record<string, OptionBaselineSummary>>
	readonly operationsCount: number
	readonly readCount: number
	readonly writeCount: number
	readonly domainsCount: number
	readonly operations: readonly OperationBaseline[]
}

function sha256Short(payload: unknown): string {
	return createHash('sha256')
		.update(JSON.stringify(payload))
		.digest('hex')
		.slice(0, 16)
}

function collectClosure(
	seedNamed: ReadonlySet<string>,
	seedEnums: ReadonlySet<string>,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	namedEnums: Readonly<Record<string, readonly (string | number | boolean)[]>>,
): {
	schemas: Record<string, SchemaNode>
	enums: Record<string, readonly (string | number | boolean)[]>
} {
	const reachedSchemas = new Set<string>()
	const reachedEnums = new Set<string>(seedEnums)
	const queue: string[] = []
	for (const name of seedNamed) {
		if (name in namedSchemas && !reachedSchemas.has(name)) {
			reachedSchemas.add(name)
			queue.push(name)
		}
	}
	while (queue.length > 0) {
		const name = queue.pop()!
		const node = namedSchemas[name]!
		const nextNamed = new Set<string>()
		const nextEnums = new Set<string>()
		collectAllTypeRefs(node, nextNamed, nextEnums)
		for (const ref of nextNamed) {
			if (ref in namedSchemas && !reachedSchemas.has(ref)) {
				reachedSchemas.add(ref)
				queue.push(ref)
			}
		}
		for (const ref of nextEnums) reachedEnums.add(ref)
	}
	const schemas: Record<string, SchemaNode> = {}
	for (const name of [...reachedSchemas].sort())
		schemas[name] = namedSchemas[name]!
	const enums: Record<string, readonly (string | number | boolean)[]> = {}
	for (const name of [...reachedEnums].sort()) {
		if (name in namedEnums) enums[name] = namedEnums[name]!
	}
	return { schemas, enums }
}

function hashParams(
	op: OperationIR,
	effectiveBaseUrl: string,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	namedEnums: Readonly<Record<string, readonly (string | number | boolean)[]>>,
): string {
	const named = new Set<string>()
	const enums = new Set<string>()
	for (const param of op.params) collectAllTypeRefs(param.schema, named, enums)
	if (op.fieldNarrowing) enums.add(op.fieldNarrowing.fieldTypeName)
	const closure = collectClosure(named, enums, namedSchemas, namedEnums)
	return sha256Short({
		baseUrl: effectiveBaseUrl,
		method: op.method,
		path: op.path,
		params: op.params.map((p) => ({
			name: p.name,
			in: p.in,
			required: p.required,
			serializeArray: p.serializeArray ?? null,
			schema: p.schema,
		})),
		body: op.body ?? null,
		bodyRoot: op.bodyRoot ?? false,
		bodyWrap: op.bodyWrap ?? null,
		...closure,
	})
}

function hashResponse(
	response: SchemaNode,
	meta: {
		responseKind?: 'json' | 'text' | 'binary'
		mediaDownload?: 'alt' | 'service'
		fieldNarrowing?: OperationIR['fieldNarrowing']
	},
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	namedEnums: Readonly<Record<string, readonly (string | number | boolean)[]>>,
): string {
	const named = new Set<string>()
	const enums = new Set<string>()
	collectAllTypeRefs(response, named, enums)
	if (meta.fieldNarrowing) {
		named.add(meta.fieldNarrowing.modelName)
		enums.add(meta.fieldNarrowing.fieldTypeName)
	}
	const closure = collectClosure(named, enums, namedSchemas, namedEnums)
	return sha256Short({
		response,
		responseKind: meta.responseKind ?? 'json',
		mediaDownload: meta.mediaDownload ?? null,
		fieldNarrowing: meta.fieldNarrowing ?? null,
		...closure,
	})
}

function hashLens(op: OperationIR): string | undefined {
	if (!op.lens) return undefined
	const identity = deriveIdentityLens({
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
	if (JSON.stringify(op.lens) === JSON.stringify(identity)) return undefined
	return sha256Short(op.lens)
}

function operationBaseline(
	op: OperationIR,
	siteBaseUrl: string,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	namedEnums: Readonly<Record<string, readonly (string | number | boolean)[]>>,
	depths: ReadonlyMap<string, number>,
): OperationBaseline {
	const effectiveBaseUrl = op.baseUrl ?? siteBaseUrl
	const inC = computeParamsComplexity(
		op.params,
		namedSchemas,
		namedEnums,
		depths,
	)
	const outC = computeResponseComplexity(op, namedSchemas, namedEnums, depths)
	const effectiveResp = effectiveOperationResponseSchema(op, namedSchemas)
	const lensHash = hashLens(op)
	return {
		path: op.id,
		effect: op.effect === 'write' ? 'w' : 'r',
		billable: op.billable,
		baseUrl: effectiveBaseUrl,
		summary: op.summary ?? '',
		in_depth: inC.depth,
		in_types: inC.types,
		out_depth: outC.depth,
		out_types: outC.types,
		response_kind: op.responseKind ?? 'json',
		paramsHash: hashParams(op, effectiveBaseUrl, namedSchemas, namedEnums),
		responseHash: hashResponse(
			effectiveResp,
			{
				...(op.responseKind ? { responseKind: op.responseKind } : {}),
				...(op.mediaDownload ? { mediaDownload: op.mediaDownload } : {}),
				...(op.fieldNarrowing ? { fieldNarrowing: op.fieldNarrowing } : {}),
			},
			namedSchemas,
			namedEnums,
		),
		...(lensHash ? { lensHash } : {}),
	}
}

function taskBaseline(
	task: CompositeTaskIR,
	siteBaseUrl: string,
	opById: ReadonlyMap<string, OperationIR>,
	namedSchemas: Readonly<Record<string, SchemaNode>>,
	namedEnums: Readonly<Record<string, readonly (string | number | boolean)[]>>,
	depths: ReadonlyMap<string, number>,
): OperationBaseline {
	const submitOp = opById.get(task.submitOp)
	const effectiveBaseUrl = submitOp?.baseUrl ?? siteBaseUrl
	const inC = submitOp
		? computeParamsComplexity(submitOp.params, namedSchemas, namedEnums, depths)
		: { depth: 0, types: 0 }
	const taskResp = effectiveTaskResponseSchema(task, opById, namedSchemas)
	const outC = computeSchemaComplexity(
		taskResp,
		namedSchemas,
		namedEnums,
		depths,
	)
	return {
		path: task.id,
		effect: task.effect === 'write' ? 'w' : 'r',
		billable: task.billable,
		baseUrl: effectiveBaseUrl,
		summary: task.summary ?? '',
		in_depth: inC.depth,
		in_types: inC.types,
		out_depth: outC.depth,
		out_types: outC.types,
		response_kind: 'json',
		paramsHash: submitOp
			? hashParams(submitOp, effectiveBaseUrl, namedSchemas, namedEnums)
			: sha256Short({
					baseUrl: effectiveBaseUrl,
					task: task.task,
					submitOp: task.submitOp,
				}),
		responseHash: hashResponse(taskResp, {}, namedSchemas, namedEnums),
	}
}

export function computeContractBaseline(
	contract: SiteContractIR,
	manifest: TapManifest,
): SiteContractBaseline {
	const namedSchemas = contract.namedSchemas
	const namedEnums = contract.namedEnums ?? {}
	const depths = buildNamedDepthMap(namedSchemas)
	const opById = new Map(contract.operations.map((op) => [op.id, op]))

	const ops: OperationBaseline[] = [
		...contract.operations.map((op) =>
			operationBaseline(op, contract.baseUrl, namedSchemas, namedEnums, depths),
		),
		...(contract.tasks ?? []).map((task) =>
			taskBaseline(
				task,
				contract.baseUrl,
				opById,
				namedSchemas,
				namedEnums,
				depths,
			),
		),
	].sort((a, b) => a.path.localeCompare(b.path))

	const writeCount = ops.filter((o) => o.effect === 'w').length
	const pinsSummary: Record<string, PinBaselineSummary> | undefined =
		manifest.pins && Object.keys(manifest.pins).length > 0
			? Object.fromEntries(
					Object.entries(manifest.pins)
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([k, field]) => [
							k,
							{
								...(field.codec !== undefined ? { codec: field.codec } : {}),
								...(field.unpinned !== undefined
									? { unpinned: field.unpinned }
									: {}),
								...(field.discover !== undefined
									? { discover: field.discover.operationId }
									: {}),
							},
						]),
				)
			: undefined
	const optionsSummary: Record<string, OptionBaselineSummary> | undefined =
		manifest.options && Object.keys(manifest.options).length > 0
			? Object.fromEntries(
					Object.entries(manifest.options)
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([k, field]) => [
							k,
							{
								on: field.on,
								...(field.default !== undefined
									? { default: field.default }
									: {}),
								...(field.values !== undefined
									? { values: [...field.values] }
									: {}),
								...(field.codec !== undefined ? { codec: field.codec } : {}),
							},
						]),
				)
			: undefined
	return {
		schemaVersion: 1,
		lib: manifest.lib,
		version: manifest.version,
		baseUrl: manifest.baseUrl,
		...(manifest.flat ? { flat: true } : {}),
		discoveryAbiVersion: manifest.discoveryAbiVersion ?? 1,
		executeAbiVersion: manifest.executeAbiVersion ?? 1,
		requiredCredentials: [...manifest.requiredCredentials],
		...(manifest.optionalCredentials && manifest.optionalCredentials.length > 0
			? { optionalCredentials: [...manifest.optionalCredentials] }
			: {}),
		...(pinsSummary ? { pins: pinsSummary } : {}),
		...(optionsSummary ? { options: optionsSummary } : {}),
		operationsCount: ops.length,
		readCount: ops.length - writeCount,
		writeCount,
		domainsCount: manifest.domains.length,
		operations: ops,
	}
}

export function formatContractBaseline(baseline: SiteContractBaseline): string {
	const headerEntries: [string, unknown][] = [
		['schemaVersion', baseline.schemaVersion],
		['lib', baseline.lib],
		['version', baseline.version],
		['baseUrl', baseline.baseUrl],
		...(baseline.flat ? ([['flat', true]] as [string, unknown][]) : []),
		['discoveryAbiVersion', baseline.discoveryAbiVersion],
		['executeAbiVersion', baseline.executeAbiVersion],
		['requiredCredentials', baseline.requiredCredentials],
		...(baseline.optionalCredentials
			? ([['optionalCredentials', baseline.optionalCredentials]] as [
					string,
					unknown,
				][])
			: []),
		...(baseline.pins
			? ([['pins', baseline.pins]] as [string, unknown][])
			: []),
		...(baseline.options
			? ([['options', baseline.options]] as [string, unknown][])
			: []),
		['operationsCount', baseline.operationsCount],
		['readCount', baseline.readCount],
		['writeCount', baseline.writeCount],
		['domainsCount', baseline.domainsCount],
	]
	const headerLines = headerEntries.map(
		([key, value]) => `\t${JSON.stringify(key)}: ${JSON.stringify(value)},`,
	)
	const opLines = baseline.operations.map(
		(op, index) =>
			`\t\t${JSON.stringify(op)}${index + 1 < baseline.operations.length ? ',' : ''}`,
	)
	return [
		'{',
		...headerLines,
		'\t"operations": [',
		...opLines,
		'\t]',
		'}',
		'',
	].join('\n')
}

export function readContractBaseline(
	siteDir: string,
): SiteContractBaseline | undefined {
	const file = join(siteDir, BASELINE_FILENAME)
	if (!existsSync(file)) return undefined
	return JSON.parse(readFileSync(file, 'utf8')) as SiteContractBaseline
}

export function writeContractBaseline(
	siteDir: string,
	baseline: SiteContractBaseline,
): void {
	writeFileSync(
		join(siteDir, BASELINE_FILENAME),
		formatContractBaseline(baseline),
	)
}

export function diffContractBaseline(
	expected: SiteContractBaseline,
	actual: SiteContractBaseline,
): string[] {
	const diffs: string[] = []
	const metaKeys = [
		'schemaVersion',
		'lib',
		'version',
		'baseUrl',
		'flat',
		'discoveryAbiVersion',
		'executeAbiVersion',
		'operationsCount',
		'readCount',
		'writeCount',
		'domainsCount',
	] as const
	for (const key of metaKeys) {
		if (expected[key] !== actual[key]) {
			diffs.push(
				`meta.${key}: expected ${JSON.stringify(expected[key])}, got ${JSON.stringify(actual[key])}`,
			)
		}
	}
	for (const key of [
		'requiredCredentials',
		'optionalCredentials',
		'pins',
		'options',
	] as const) {
		if (JSON.stringify(expected[key]) !== JSON.stringify(actual[key])) {
			diffs.push(
				`meta.${key}: expected ${JSON.stringify(expected[key])}, got ${JSON.stringify(actual[key])}`,
			)
		}
	}

	const expectedOps = new Map(expected.operations.map((op) => [op.path, op]))
	const actualOps = new Map(actual.operations.map((op) => [op.path, op]))

	for (const [path, op] of actualOps) {
		const prev = expectedOps.get(path)
		if (!prev) {
			diffs.push(`+ ${path}`)
			continue
		}
		if (JSON.stringify(prev) !== JSON.stringify(op)) {
			const changedFields: string[] = []
			for (const field of [
				'effect',
				'billable',
				'baseUrl',
				'summary',
				'in_depth',
				'in_types',
				'out_depth',
				'out_types',
				'response_kind',
				'paramsHash',
				'responseHash',
				'lensHash',
			] as const) {
				if (prev[field] !== op[field]) {
					changedFields.push(
						`${field}: ${String(prev[field])} -> ${String(op[field])}`,
					)
				}
			}
			diffs.push(`~ ${path} (${changedFields.join(', ')})`)
		}
	}
	for (const path of expectedOps.keys()) {
		if (!actualOps.has(path)) diffs.push(`- ${path}`)
	}
	return diffs
}
