import {
	assertSafeLibName,
	type BillingConfig,
	type CompositeTaskIR,
	type ProbeConfig,
	type SiteContractIR,
	type SiteRuntime,
	type TapManifest,
	type WireBody,
	type WireContract,
	type WireOperation,
} from '@celados/tap-core'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

import type { OperationIR, ParsedSpecIR, SchemaNode } from './ir.ts'
import type {
	MultiDiscoverySpecEntry,
	MultiOpenApiSpecEntry,
	SiteDefinition,
} from './site.ts'

import {
	assertFullCoverage,
	discoverySourceIds,
	metaSourceIds,
	openApiSourceIds,
} from './coverage.ts'
import { parseDiscoverySpecToWire } from './discovery.ts'
import { emitSitePackage } from './emit.ts'
import {
	loadMetaSpecBundleFromDir,
	type MetaSpecBundle,
	parseMetaSpecToWire,
} from './meta.ts'
import { toCamelCase, toPascalCase } from './naming.ts'
import { parseOpenApiSpecToWire } from './openapi.ts'
import { verifyContractInvariants } from './oracle.ts'
import { compileWireWithTransform } from './transform.ts'

function findClosestOpIds(target: string, opIds: readonly string[]): string[] {
	const needle = target.toLowerCase()
	return opIds
		.filter((id) => {
			const lower = id.toLowerCase()
			return lower.includes(needle) || needle.includes(lower.split('/').at(-1)!)
		})
		.slice(0, 3)
}

function assertValidOpId(
	siteLib: string,
	field: string,
	opId: string,
	opMap: ReadonlyMap<string, OperationIR>,
): OperationIR {
	const found = opMap.get(opId)
	if (!found) {
		const suggestions = findClosestOpIds(opId, [...opMap.keys()])
		const hint =
			suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : ''
		throw new Error(
			`[${siteLib}] Unknown operation "${opId}" referenced in ${field}.${hint}`,
		)
	}
	return found
}

/**
 * The runtime's async tasks as composite operations at
 * `<lib>/tasks/<name>`: every sub-operation must exist, and the task's
 * effect and billing are their upper bound (one write sub-operation makes
 * the task a write, which a read-only context refuses before it submits).
 */
function compositeTasks(
	site: SiteDefinition,
	runtime: SiteRuntime,
	opMap: ReadonlyMap<string, OperationIR>,
): CompositeTaskIR[] {
	return Object.entries(runtime.asyncTasks ?? {})
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, config]) => {
			const field = `runtime.asyncTasks.${name}`
			const steps = [
				config.submitOp,
				config.pollOp,
				...(config.resultOp ? [config.resultOp] : []),
			].map((id) => assertValidOpId(site.lib, field, id, opMap))
			const id = `${site.lib}/tasks/${name}`
			if (opMap.has(id))
				throw new Error(
					`[${site.lib}] ${field}: ${id} is already an operation.`,
				)
			return {
				id,
				domain: 'tasks',
				fn: name,
				effect: steps.some((op) => op.effect === 'write') ? 'write' : 'read',
				billable: steps.some((op) => op.billable),
				summary: `Async task: submits ${config.submitOp}, polls ${config.pollOp} until done${config.resultOp ? `, then reads ${config.resultOp}` : ''}.`,
				task: name,
				submitOp: config.submitOp,
				pollOp: config.pollOp,
				...(config.resultOp ? { resultOp: config.resultOp } : {}),
				...(config.resultPagination
					? {
							resultPagination: {
								itemsPath: config.resultPagination.itemsPath,
							},
						}
					: {}),
			}
		})
}

function loadDomainNotes(siteDir: string): Record<string, string> {
	const notesDir = join(siteDir, 'notes')
	if (!existsSync(notesDir)) return {}
	const out: Record<string, string> = {}
	for (const entry of readdirSync(notesDir)) {
		if (!entry.endsWith('.md')) continue
		const stem = entry.slice(0, -3)
		const domain = toCamelCase(stem)
		out[domain] = readFileSync(join(notesDir, entry), 'utf8').trim()
	}
	return out
}

function readSpecDocument(
	specPath: string,
	siteLib: string,
): Record<string, unknown> {
	if (!existsSync(specPath)) {
		throw new Error(`[${siteLib}] Spec snapshot not found at ${specPath}`)
	}
	const specText = readFileSync(specPath, 'utf8')
	return (
		specPath.endsWith('.yaml') || specPath.endsWith('.yml')
			? parseYaml(specText)
			: JSON.parse(specText)
	) as Record<string, unknown>
}

function remapSchemaRefs(
	node: SchemaNode,
	renameMap: ReadonlyMap<string, string>,
): SchemaNode {
	if (renameMap.size === 0) return node
	switch (node.kind) {
		case 'ref': {
			const renamed = renameMap.get(node.name)
			return renamed ? { ...node, name: renamed } : node
		}
		case 'array':
			return { ...node, items: remapSchemaRefs(node.items, renameMap) }
		case 'object':
			return {
				...node,
				properties: node.properties.map((p) => ({
					...p,
					schema: remapSchemaRefs(p.schema, renameMap),
				})),
				additionalProperties:
					typeof node.additionalProperties === 'object'
						? remapSchemaRefs(node.additionalProperties, renameMap)
						: node.additionalProperties,
			}
		case 'union':
			return {
				...node,
				variants: node.variants.map((v) => remapSchemaRefs(v, renameMap)),
			}
		case 'intersection':
			return {
				...node,
				members: node.members.map((m) => remapSchemaRefs(m, renameMap)),
			}
		default:
			return node
	}
}

export function mergeParsedSpecs(
	parts: ReadonlyArray<{
		parsed: ParsedSpecIR
		prefixHint: string
		explicitBaseUrl?: string
	}>,
	siteBaseUrl?: string,
): ParsedSpecIR {
	const primaryBaseUrl = siteBaseUrl ?? parts[0]?.parsed.baseUrl ?? ''
	const operations: OperationIR[] = []
	const namedSchemas: Record<string, SchemaNode> = {}
	const namedEnums: Record<string, readonly (string | number | boolean)[]> = {}
	const extraTypeDeclarations: string[] = []
	const usedIds = new Set<string>()

	for (const part of parts) {
		const renameMap = new Map<string, string>()
		const prefix = toPascalCase(part.prefixHint)
		const allocated = new Set<string>([
			...Object.keys(namedSchemas),
			...Object.keys(part.parsed.namedSchemas),
		])
		const allocateRenamed = (origName: string): string => {
			let targetName = `${prefix}${origName}`
			let suffix = 2
			while (allocated.has(targetName)) {
				targetName = `${prefix}${origName}${suffix}`
				suffix++
			}
			allocated.add(targetName)
			return targetName
		}

		// Reuse structurally identical shared schemas across multi-file specs
		// (e.g. HubSpot CRM specs sharing SimplePublicObject, Paging, Filter).
		// Iterate to a fixed point so reusing A requires all refs A depends on to match too.
		const reused = new Set<string>()
		for (const [name, schema] of Object.entries(part.parsed.namedSchemas)) {
			if (name in namedSchemas) {
				if (JSON.stringify(schema) === JSON.stringify(namedSchemas[name])) {
					reused.add(name)
				} else {
					renameMap.set(name, allocateRenamed(name))
				}
			} else {
				allocated.add(name)
			}
		}

		let changed = true
		while (changed) {
			changed = false
			for (const name of [...reused]) {
				const remapped = remapSchemaRefs(
					part.parsed.namedSchemas[name]!,
					renameMap,
				)
				if (JSON.stringify(remapped) !== JSON.stringify(namedSchemas[name])) {
					reused.delete(name)
					renameMap.set(name, allocateRenamed(name))
					changed = true
				}
			}
		}

		for (const [origName, schema] of Object.entries(part.parsed.namedSchemas)) {
			if (reused.has(origName)) continue
			const finalName = renameMap.get(origName) ?? origName
			namedSchemas[finalName] = remapSchemaRefs(schema, renameMap)
		}

		if (part.parsed.namedEnums) {
			for (const [k, vals] of Object.entries(part.parsed.namedEnums)) {
				namedEnums[k] = vals
			}
		}
		if (part.parsed.extraTypeDeclarations) {
			for (const decl of part.parsed.extraTypeDeclarations) {
				if (!extraTypeDeclarations.includes(decl)) {
					extraTypeDeclarations.push(decl)
				}
			}
		}

		const partBaseUrl = part.explicitBaseUrl ?? part.parsed.baseUrl
		const needsPerOpBaseUrl =
			partBaseUrl.length > 0 && partBaseUrl !== primaryBaseUrl

		for (const op of part.parsed.operations) {
			let fn = op.fn
			let id = op.id
			let suffix = 2
			// The ref ends with the function name: rename that last segment.
			const stem = op.id.slice(0, op.id.length - op.fn.length)
			while (usedIds.has(id)) {
				fn = `${op.fn}${suffix}`
				id = `${stem}${fn}`
				suffix++
			}
			usedIds.add(id)
			operations.push({
				...op,
				fn,
				id,
				...(needsPerOpBaseUrl ? { baseUrl: partBaseUrl } : {}),
				params: op.params.map((p) => ({
					...p,
					schema: remapSchemaRefs(p.schema, renameMap),
				})),
				response: remapSchemaRefs(op.response, renameMap),
			})
		}
	}

	return {
		baseUrl: primaryBaseUrl,
		operations,
		namedSchemas,
		...(Object.keys(namedEnums).length > 0 ? { namedEnums } : {}),
		...(extraTypeDeclarations.length > 0 ? { extraTypeDeclarations } : {}),
	}
}

function remapWireBodyRefs(
	body: WireBody | undefined,
	renameMap: ReadonlyMap<string, string>,
): WireBody | undefined {
	if (!body || renameMap.size === 0) return body
	switch (body.kind) {
		case 'binary':
			return { ...body, schema: remapSchemaRefs(body.schema, renameMap) }
		case 'media':
			return {
				...body,
				...(body.metadataSchema
					? {
							metadataSchema: remapSchemaRefs(body.metadataSchema, renameMap),
						}
					: {}),
				...(body.metadataProperties
					? {
							metadataProperties: body.metadataProperties.map((p) => ({
								...p,
								schema: remapSchemaRefs(p.schema, renameMap),
							})),
						}
					: {}),
			}
		case 'json':
		case 'form':
		case 'multipart':
			return {
				...body,
				schema: remapSchemaRefs(body.schema, renameMap),
				...(body.properties
					? {
							properties: body.properties.map((p) => ({
								...p,
								schema: remapSchemaRefs(p.schema, renameMap),
							})),
						}
					: {}),
			}
	}
}

export function mergeWireContracts(
	parts: ReadonlyArray<{
		wire: WireContract
		prefixHint: string
		explicitBaseUrl?: string
	}>,
	siteBaseUrl?: string,
): WireContract {
	const format = parts[0]?.wire.format ?? 'openapi'
	const primaryBaseUrl = siteBaseUrl ?? parts[0]?.wire.baseUrl ?? ''
	const operations: WireOperation[] = []
	const namedSchemas: Record<string, SchemaNode> = {}
	const namedEnums: Record<string, readonly (string | number | boolean)[]> = {}
	const extraTypeDeclarations: string[] = []
	const usedIds = new Set<string>()

	for (const part of parts) {
		const renameMap = new Map<string, string>()
		const prefix = toPascalCase(part.prefixHint)
		const allocated = new Set<string>([
			...Object.keys(namedSchemas),
			...Object.keys(part.wire.namedSchemas),
		])
		const allocateRenamed = (origName: string): string => {
			let targetName = `${prefix}${origName}`
			let suffix = 2
			while (allocated.has(targetName)) {
				targetName = `${prefix}${origName}${suffix}`
				suffix++
			}
			allocated.add(targetName)
			return targetName
		}

		const reused = new Set<string>()
		for (const [name, schema] of Object.entries(part.wire.namedSchemas)) {
			if (name in namedSchemas) {
				if (JSON.stringify(schema) === JSON.stringify(namedSchemas[name])) {
					reused.add(name)
				} else {
					renameMap.set(name, allocateRenamed(name))
				}
			} else {
				allocated.add(name)
			}
		}

		let changed = true
		while (changed) {
			changed = false
			for (const name of [...reused]) {
				const remapped = remapSchemaRefs(
					part.wire.namedSchemas[name]!,
					renameMap,
				)
				if (JSON.stringify(remapped) !== JSON.stringify(namedSchemas[name])) {
					reused.delete(name)
					renameMap.set(name, allocateRenamed(name))
					changed = true
				}
			}
		}

		for (const [origName, schema] of Object.entries(part.wire.namedSchemas)) {
			if (reused.has(origName)) continue
			const finalName = renameMap.get(origName) ?? origName
			namedSchemas[finalName] = remapSchemaRefs(schema, renameMap)
		}

		if (part.wire.namedEnums) {
			for (const [k, vals] of Object.entries(part.wire.namedEnums)) {
				namedEnums[k] = vals
			}
		}
		if (part.wire.extraTypeDeclarations) {
			for (const decl of part.wire.extraTypeDeclarations) {
				if (!extraTypeDeclarations.includes(decl)) {
					extraTypeDeclarations.push(decl)
				}
			}
		}

		const partBaseUrl = part.explicitBaseUrl ?? part.wire.baseUrl
		const needsPerOpBaseUrl =
			partBaseUrl.length > 0 && partBaseUrl !== primaryBaseUrl

		for (const op of part.wire.operations) {
			let fn = op.fn
			let id = op.id
			let suffix = 2
			const stem = op.id.slice(0, op.id.length - op.fn.length)
			while (usedIds.has(id)) {
				fn = `${op.fn}${suffix}`
				id = `${stem}${fn}`
				suffix++
			}
			usedIds.add(id)
			operations.push({
				...op,
				fn,
				id,
				...(needsPerOpBaseUrl ? { baseUrl: partBaseUrl } : {}),
				params: op.params.map((p) => ({
					...p,
					schema: remapSchemaRefs(p.schema, renameMap),
				})),
				...(op.body ? { body: remapWireBodyRefs(op.body, renameMap) } : {}),
				response: remapSchemaRefs(op.response, renameMap),
			})
		}
	}

	return {
		format,
		baseUrl: primaryBaseUrl,
		operations,
		namedSchemas,
		...(Object.keys(namedEnums).length > 0 ? { namedEnums } : {}),
		...(extraTypeDeclarations.length > 0 ? { extraTypeDeclarations } : {}),
	}
}

type SiteSpecWireResult = { wire: WireContract; sourceIds: string[] }

function qualifyWire(file: string, wire: WireContract): WireContract {
	return {
		...wire,
		operations: wire.operations.map((op) => ({
			...op,
			source: `${file}#${op.source}`,
		})),
	}
}

function qualifyIds(file: string, ids: readonly string[]): string[] {
	return ids.map((id) => `${file}#${id}`)
}

function withSourceContext<T>(lib: string, file: string, run: () => T): T {
	try {
		return run()
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		throw new Error(
			message.startsWith(`[${lib}]`) ? message : `[${lib}] ${file}: ${message}`,
		)
	}
}

function parseSiteSpecToWire(
	absDir: string,
	site: SiteDefinition,
): SiteSpecWireResult {
	const spec = site.spec
	if (spec.format === 'meta') {
		let bundle: MetaSpecBundle
		const file = spec.dir ?? spec.file
		if (spec.dir) {
			const dirPath = resolve(absDir, spec.dir)
			if (!existsSync(dirPath)) {
				throw new Error(
					`[${site.lib}] Meta spec directory not found at ${dirPath}`,
				)
			}
			bundle = loadMetaSpecBundleFromDir(dirPath)
		} else if (spec.file) {
			const specPath = resolve(absDir, spec.file)
			bundle = readSpecDocument(specPath, site.lib) as unknown as MetaSpecBundle
		} else {
			throw new Error(
				`[${site.lib}] Meta spec config must specify either "file" or "dir".`,
			)
		}
		const wire = withSourceContext(site.lib, file!, () =>
			parseMetaSpecToWire(bundle, {
				lib: site.lib,
				flat: site.flat,
				baseUrl: spec.baseUrl,
			}),
		)
		return {
			wire: qualifyWire(file!, wire),
			sourceIds: qualifyIds(file!, metaSourceIds(bundle)),
		}
	}

	if (spec.format === 'openapi') {
		const entries: readonly MultiOpenApiSpecEntry[] =
			spec.files && spec.files.length > 0
				? spec.files
				: spec.file
					? [{ file: spec.file }]
					: []
		if (entries.length === 0) {
			throw new Error(
				`[${site.lib}] OpenAPI spec config must specify "file" or "files".`,
			)
		}
		const multi = Boolean(spec.files && spec.files.length > 0)
		const sourceIds: string[] = []
		const parts = entries.map((entry, idx) => {
			const rawSpec = readSpecDocument(resolve(absDir, entry.file), site.lib)
			sourceIds.push(...qualifyIds(entry.file, openApiSourceIds(rawSpec)))
			const wire = withSourceContext(site.lib, entry.file, () =>
				parseOpenApiSpecToWire(rawSpec, {
					lib: site.lib,
					flat: site.flat,
					baseUrl: entry.baseUrl ?? spec.baseUrl,
					defaultBillable: site.billing?.default === 'billable',
					flatDomain:
						entry.domain ??
						(site.flat ? site.lib.replaceAll('/', '_') : undefined),
				}),
			)
			return {
				wire: qualifyWire(entry.file, wire),
				prefixHint: entry.domain ?? `spec${idx + 1}`,
				explicitBaseUrl: entry.baseUrl,
			}
		})
		return {
			wire: multi ? mergeWireContracts(parts, spec.baseUrl) : parts[0]!.wire,
			sourceIds,
		}
	}

	// format === 'discovery'
	const entries: readonly MultiDiscoverySpecEntry[] =
		spec.files && spec.files.length > 0
			? spec.files
			: spec.file
				? [{ file: spec.file }]
				: []
	if (entries.length === 0) {
		throw new Error(
			`[${site.lib}] Discovery spec config must specify "file" or "files".`,
		)
	}
	const multi = Boolean(spec.files && spec.files.length > 0)
	const sourceIds: string[] = []
	const parts = entries.map((entry, idx) => {
		const rawSpec = readSpecDocument(resolve(absDir, entry.file), site.lib)
		sourceIds.push(...qualifyIds(entry.file, discoverySourceIds(rawSpec)))
		const wire = withSourceContext(site.lib, entry.file, () =>
			parseDiscoverySpecToWire(rawSpec, {
				lib: site.lib,
				flat: site.flat,
				baseUrl: entry.baseUrl ?? spec.baseUrl,
				fixedDomain: entry.domain,
			}),
		)
		return {
			wire: qualifyWire(entry.file, wire),
			prefixHint: entry.domain ?? `api${idx + 1}`,
			explicitBaseUrl: entry.baseUrl ?? wire.baseUrl,
		}
	})
	return {
		wire: multi ? mergeWireContracts(parts, spec.baseUrl) : parts[0]!.wire,
		sourceIds,
	}
}

export type GenerateSiteOptions = {
	/** Deterministic source-input fingerprint recorded in `gen/.build-stamp.json`. */
	readonly inputHash?: string
	/** Suppress codegen progress logs (used by `ensureSiteBuilt`). */
	readonly quiet?: boolean
	/** Alternate parent directory whose `gen/` receives the output (default: `siteDir`). */
	readonly outDir?: string
}

export type GenerateSiteResult = {
	readonly lib: string
	readonly manifest: TapManifest
	readonly contract: SiteContractIR
	readonly operationsCount: number
	readonly domainsCount: number
	readonly readCount: number
	readonly writeCount: number
}

export async function generateSiteFromDir(
	siteDir: string,
	options?: GenerateSiteOptions,
): Promise<GenerateSiteResult> {
	const absDir = resolve(siteDir)
	const siteConfigPath = join(absDir, 'site.ts')
	const runtimePath = join(absDir, 'runtime.ts')
	if (!existsSync(siteConfigPath)) {
		throw new Error(`Missing site.ts in ${absDir}`)
	}
	if (!existsSync(runtimePath)) {
		throw new Error(
			`Missing runtime.ts in ${absDir} (must export \`export const runtime = defineRuntime({ auth: ... })\`)`,
		)
	}

	const siteMtime = statSync(siteConfigPath).mtimeMs
	const runtimeMtime = statSync(runtimePath).mtimeMs
	const siteMod = (await import(`${siteConfigPath}?m=${siteMtime}`)) as {
		site?: SiteDefinition
	}
	if (!siteMod.site) {
		throw new Error(
			`${siteConfigPath} must export \`export const site = defineSite(...)\``,
		)
	}
	const runtimeMod = (await import(`${runtimePath}?m=${runtimeMtime}`)) as {
		runtime?: SiteRuntime
	}
	if (!runtimeMod.runtime?.auth) {
		throw new Error(
			`${runtimePath} must export \`export const runtime = defineRuntime({ auth: ... })\``,
		)
	}

	const site = siteMod.site
	const siteRuntime = runtimeMod.runtime
	assertSafeLibName(site.lib)

	const pkg = JSON.parse(
		readFileSync(join(absDir, 'package.json'), 'utf8'),
	) as {
		version?: string
	}
	const version = pkg.version ?? '0.1.0'

	const source = parseSiteSpecToWire(absDir, site)
	const compiled = compileWireWithTransform({
		lib: site.lib,
		flat: site.flat,
		wire: source.wire,
		transform: site.transform,
	})
	const parsed: ParsedSpecIR = {
		...compiled.parsed,
		operations: assertFullCoverage(
			site.lib,
			source.sourceIds,
			compiled.parsed.operations,
			compiled.exclusions,
		),
	}

	verifyContractInvariants({
		lib: site.lib,
		wire: compiled.wire,
		surface: parsed,
		codecs: siteRuntime.codecs,
		pins: site.pins,
		options: site.options,
		unscopedByPin: compiled.unscopedByPin,
	})

	const opMap = new Map<string, OperationIR>(
		parsed.operations.map((op) => [op.id, op]),
	)

	for (const [key, field] of Object.entries(site.pins ?? {})) {
		if (field.discover) {
			const discoverOp = assertValidOpId(
				site.lib,
				`pins.${key}.discover.operationId`,
				field.discover.operationId,
				opMap,
			)
			if (discoverOp.effect !== 'read') {
				throw new Error(
					`[${site.lib}] Discovery requires a read operation: ${field.discover.operationId}`,
				)
			}
		}
	}

	for (const [key, field] of Object.entries(site.options ?? {})) {
		if (site.pins && key in site.pins) {
			throw new Error(
				`[${site.lib}] Field "${key}" cannot be declared in both pins and options.`,
			)
		}
		if (
			field.values &&
			field.default !== undefined &&
			!field.values.includes(field.default)
		) {
			throw new Error(
				`[${site.lib}] Option "${key}" default "${field.default}" is not in allowed values [${field.values.join(', ')}].`,
			)
		}
	}

	let probe: ProbeConfig | undefined
	if (site.probe) {
		if ('operation' in site.probe) {
			const op = assertValidOpId(
				site.lib,
				'probe.operation',
				site.probe.operation,
				opMap,
			)
			if (op.method !== 'GET' && op.method !== 'POST') {
				throw new Error(
					`[${site.lib}] probe operation "${op.id}" must be GET or POST.`,
				)
			}
			probe = {
				operationId: op.id,
				method: op.method,
				path: op.path,
			}
		} else {
			probe = site.probe
		}
	}

	const notesByDomain = loadDomainNotes(absDir)
	const domainSet = new Set(parsed.operations.map((op) => op.domain))
	for (const noteDomain of Object.keys(notesByDomain)) {
		if (!domainSet.has(noteDomain)) {
			throw new Error(
				`[${site.lib}] notes/${noteDomain}.md does not match any generated domain (${[...domainSet].sort().join(', ')}).`,
			)
		}
	}

	const derivedOrigins = new Set<string>()
	if (parsed.baseUrl) derivedOrigins.add(new URL(parsed.baseUrl).origin)
	for (const op of parsed.operations) {
		if (op.baseUrl) derivedOrigins.add(new URL(op.baseUrl).origin)
	}
	const allowedOrigins =
		site.allowedOrigins && site.allowedOrigins.length > 0
			? [...site.allowedOrigins]
			: [...derivedOrigins].sort()

	const billing: BillingConfig | undefined = site.billing
		? {
				unit: site.billing.unit,
				...(site.billing.costHeader
					? { costHeader: site.billing.costHeader }
					: {}),
				...(site.billing.remainingHeader
					? { remainingHeader: site.billing.remainingHeader }
					: {}),
				...(site.billing.costBodyPath
					? { costBodyPath: site.billing.costBodyPath }
					: {}),
			}
		: undefined

	const tasks = compositeTasks(site, siteRuntime, opMap)

	// Adapter tables are keyed by OperationRef: a key no operation has is a
	// typo that would silently never apply.
	for (const ref of Object.keys(siteRuntime.adapter?.emptyResultHints ?? {}))
		assertValidOpId(site.lib, 'runtime.adapter.emptyResultHints', ref, opMap)

	const emitted = emitSitePackage({
		outDir: options?.outDir ? resolve(options.outDir) : absDir,
		operations: parsed.operations,
		namedSchemas: parsed.namedSchemas,
		namedEnums: parsed.namedEnums,
		extraTypeDeclarations: parsed.extraTypeDeclarations,
		notesByDomain,
		manifest: {
			lib: site.lib,
			description: site.description,
			provider: site.provider ?? site.lib.split('/')[0] ?? site.lib,
			version,
			baseUrl: parsed.baseUrl,
			allowedOrigins,
			authName: siteRuntime.auth.name,
			requiredCredentials: [...siteRuntime.auth.requiredCredentials],
			...(site.optionalCredentials && site.optionalCredentials.length > 0
				? { optionalCredentials: [...site.optionalCredentials] }
				: {}),
			...(site.pins && Object.keys(site.pins).length > 0
				? { pins: site.pins }
				: {}),
			...(site.options && Object.keys(site.options).length > 0
				? { options: site.options }
				: {}),
			...(probe ? { probe } : {}),
			...(billing ? { billing } : {}),
			...(site.flat ? { flat: true } : {}),
			...(siteRuntime.pagination ? { hasPagination: true } : {}),
		},
		tasks,
		...(options?.inputHash ? { inputHash: options.inputHash } : {}),
	})

	const ops = emitted.contract.operations
	const writeCount = ops.filter((o) => o.effect === 'write').length
	return {
		lib: emitted.manifest.lib,
		manifest: emitted.manifest,
		contract: emitted.contract,
		operationsCount: ops.length,
		domainsCount: emitted.manifest.domains.length,
		readCount: ops.length - writeCount,
		writeCount,
	}
}
