// P-0009 PR 1 Oracles & Gates:
// 1. Lossless WireContract: Discovery & OpenAPI parsers preserve colliding body
//    fields (Google Play, GA Admin, Google Workspace, PostHog, HubSpot) before
//    the default flatten pass runs.
// 2. 12-site Byte-Identical Request Oracle (all 7,394 operations):
//    OperationLens request reconstruction matches legacy `buildRequest`
//    byte-for-byte on `(url, method, headers, body, tapBody)` for every op.
// 3. Dual-end Lens parity: non-identity OperationLens (1:N fan-out, templates,
//    consts) round-trips through both CompactExecuteCatalog (`./execute`) and
//    CompactDiscoveryCatalog -> App SDK projection (`createSiteClient`).
// 4. Directory-based build fingerprint (P-0009 §5.8): hashes local helpers and
//    ignores gen/dist/node_modules/scripts/test/staging/contract-baseline.json.
import {
	buildRequestWithLens,
	compileExecutionPlan,
	createSiteDiscovery,
	createSiteExecute,
	decodeExecuteCatalog,
	defineRuntime,
	DISCOVERY_ABI_VERSION,
	encodeDiscoveryCatalog,
	encodeExecuteCatalog,
	EXECUTE_ABI_VERSION,
	type CodecRegistry,
	type CompactDiscoveryCatalog,
	type CompactExecuteCatalog,
	type OperationDef,
	type OperationLens,
	type SiteContractIR,
	type SiteRuntime,
	type TapFetch,
	type TapManifest,
	type ValidatorNode,
	type WireContract,
	bearer,
} from '@celados/tap-core'
import { describe, expect, test } from 'bun:test'
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { encodeBody } from '../../core/src/body.ts'
import { emitSite } from '../../tap/src/codegen/emit.ts'
import {
	computeSiteInputHash,
	flattenWireContract,
	parseDiscoverySpecToWire,
	parseMetaSpecToWire,
	parseOpenApiSpecToWire,
} from '../src/index.ts'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const SITES_DIR = join(REPO_ROOT, 'sites')

// --- Independent Legacy `buildRequest` Reference Oracle (pre-P-0009) ---

function legacyReplacePathTemplate(
	template: string,
	name: string,
	rawValue: string,
): string {
	if (template.includes(`{+${name}}`)) {
		const encoded = rawValue
			.split('/')
			.map((seg) => encodeURIComponent(seg))
			.join('/')
		return template.replace(`{+${name}}`, encoded)
	}
	return template.replace(`{${name}}`, encodeURIComponent(rawValue))
}

function legacySerializeQuery(
	query: URLSearchParams,
	spec: OperationDef['params'][number],
	val: unknown,
): void {
	if (Array.isArray(val)) {
		if (spec.serializeArray === 'repeat') {
			for (const item of val) query.append(spec.name, String(item))
		} else if (spec.serializeArray === 'json') {
			query.set(spec.name, JSON.stringify(val))
		} else {
			query.set(spec.name, val.map(String).join(','))
		}
	} else if (typeof val === 'object' && val !== null) {
		query.set(spec.name, JSON.stringify(val))
	} else {
		query.set(spec.name, String(val))
	}
}

type ComparableRequest = {
	readonly url: string
	readonly method: OperationDef['method']
	readonly headers: Record<string, string>
	readonly body?: string | Blob | FormData
	readonly tapBody?: Record<string, unknown>
	readonly resolvePath: (template: string) => string
}

function legacyBuildRequest(
	baseUrl: string,
	op: OperationDef,
	params: Record<string, unknown>,
): ComparableRequest {
	const pathParams: [string, string][] = []
	const query = new URLSearchParams()
	const headers: Record<string, string> = {
		accept: op.response === 'binary' ? '*/*' : 'application/json',
	}
	const fields: Record<string, unknown> = {}
	let hasBodyFields = false

	for (const spec of op.params) {
		const val = params[spec.name]
		if (val === undefined) continue
		if (spec.in === 'path') pathParams.push([spec.name, String(val)])
		else if (spec.in === 'query') legacySerializeQuery(query, spec, val)
		else if (spec.in === 'header') headers[spec.name] = String(val)
		else {
			fields[spec.name] = val
			hasBodyFields = true
		}
	}
	const resolvePath = (template: string) => {
		let path = template
		for (const [name, value] of pathParams) {
			path = legacyReplacePathTemplate(path, name, value)
		}
		return path.startsWith('/') ? path : `/${path}`
	}
	if (op.mediaDownload) query.set('alt', 'media')

	const normalizedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
	const target = new URL(`${normalizedBase}${resolvePath(op.path)}`)
	if (op.mediaDownload === 'service') {
		target.pathname = `/download${target.pathname}`
	}
	const qs = query.toString()
	const url = qs ? `${target.toString()}?${qs}` : target.toString()

	const json = (value: unknown) => {
		headers['content-type'] = 'application/json'
		return { body: JSON.stringify(value) }
	}
	let encodedBody: {
		body?: string | Blob | FormData
		tapBody?: Record<string, unknown>
	} = {}
	if (op.body?.kind === 'media') {
		encodedBody = {}
	} else if (op.body) {
		if (hasBodyFields) {
			const encoded = encodeBody(op, op.body, fields)
			if (encoded.contentType) headers['content-type'] = encoded.contentType
			encodedBody = { body: encoded.body, tapBody: fields }
		}
	} else if (op.bodyRoot) {
		const root = op.params.find((p) => p.in === 'body')
		const value = root ? fields[root.name] : undefined
		encodedBody = value === undefined ? {} : json(value)
	} else if (hasBodyFields) {
		encodedBody = json(op.bodyWrap === 'array' ? [fields] : fields)
	} else if (op.bodyWrap === 'array' && op.method === 'POST') {
		encodedBody = json([{}])
	}

	return {
		url,
		method: op.method,
		headers,
		...encodedBody,
		resolvePath,
	}
}

// --- Deterministic Input Synthesizer from ValidatorNode AST ---

function synthValue(
	node: ValidatorNode,
	validators: readonly ValidatorNode[],
	depth = 0,
	seen = new Set<number>(),
): unknown {
	switch (node.kind) {
		case 'string':
			return 'val_1'
		case 'number':
			return 42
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
		case 'literal':
			return node.value
		case 'picklist':
			return node.values[0] ?? 'a'
		case 'optional':
			return synthValue(node.inner, validators, depth, seen)
		case 'nullable':
			return synthValue(node.inner, validators, depth, seen)
		case 'array':
			if (depth > 2) return []
			return [
				synthValue(node.items, validators, depth + 1, seen),
				synthValue(node.items, validators, depth + 1, seen),
			]
		case 'record':
			if (depth > 2) return {}
			return { k: synthValue(node.value, validators, depth + 1, seen) }
		case 'strictObject':
		case 'looseObject': {
			const out: Record<string, unknown> = {}
			for (const prop of node.properties) {
				if (depth > 2 && prop.schema.kind === 'optional') continue
				out[prop.name] = synthValue(prop.schema, validators, depth + 1, seen)
			}
			return out
		}
		case 'union':
			return synthValue(node.variants[0]!, validators, depth, seen)
		case 'discriminatedUnion':
			return synthValue(node.cases[0]!.variant, validators, depth, seen)
		case 'intersection': {
			const merged: Record<string, unknown> = {}
			for (const member of node.members) {
				const v = synthValue(member, validators, depth + 1, seen)
				if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
					Object.assign(merged, v)
				}
			}
			return merged
		}
		case 'lazy': {
			if (seen.has(node.ref) || depth > 2) return {}
			const target = validators[node.ref]
			if (!target) return {}
			const nextSeen = new Set(seen)
			nextSeen.add(node.ref)
			return synthValue(target, validators, depth + 1, nextSeen)
		}
	}
}

function synthParams(
	op: OperationDef,
	lens: OperationLens,
	validator: ValidatorNode,
	validators: readonly ValidatorNode[],
	includeOptional: boolean,
	codecs: CodecRegistry | undefined,
): {
	readonly surface: Record<string, unknown>
	readonly wire: Record<string, unknown>
} {
	const propValidators = new Map<string, ValidatorNode>()
	if (validator.kind === 'strictObject' || validator.kind === 'looseObject') {
		for (const p of validator.properties) propValidators.set(p.name, p.schema)
	}
	const lensByName = new Map(lens.params.map((p) => [p.name, p]))
	const surface: Record<string, unknown> = {}
	const wire: Record<string, unknown> = {}
	for (const param of op.params) {
		if (!includeOptional && !param.required) continue
		const paramLens = lensByName.get(param.name)
		const targets = paramLens?.to ?? [{ in: param.in, name: param.name }]
		if (paramLens?.codec) {
			const codec = codecs![paramLens.codec]!
			const canonical = codec.examples[0]
			surface[param.name] = canonical
			for (const target of targets) {
				wire[target.name] =
					target.template !== undefined
						? target.template.replace('{value}', canonical)
						: codec.encode(canonical)
			}
			continue
		}
		const schema = propValidators.get(param.name)
		let val = schema ? synthValue(schema, validators, 0) : 'val_1'
		const primaryTarget = targets[0]!
		if (primaryTarget.in === 'path') {
			val = op.path.includes(`{+${primaryTarget.name}}`)
				? 'properties/12345'
				: 'seg_123'
		}
		surface[param.name] = val
		for (const target of targets) {
			wire[target.name] =
				target.template !== undefined
					? target.template.replace('{value}', String(val))
					: val
		}
	}
	return { surface, wire }
}

async function normalizeBodyForCompare(
	body: string | Blob | FormData | undefined,
): Promise<unknown> {
	if (body === undefined || typeof body === 'string') return body
	if (body instanceof Blob) {
		return {
			kind: 'blob',
			type: body.type,
			bytes: [...new Uint8Array(await body.arrayBuffer())],
		}
	}
	if (body instanceof FormData) {
		const entries: Array<[string, unknown]> = []
		for (const [k, rawVal] of body.entries()) {
			const v: unknown = rawVal
			if (typeof v === 'string') {
				entries.push([k, v])
			} else if (v instanceof Blob) {
				entries.push([
					k,
					{
						kind: 'file',
						name: v instanceof File ? v.name : '',
						type: v.type,
						bytes: [...new Uint8Array(await v.arrayBuffer())],
					},
				])
			}
		}
		return { kind: 'formData', entries }
	}
	return body
}

function countCollidingBodyFields(wire: WireContract): {
	opsWithCollisions: number
	totalCollidingFields: number
	examples: Array<{ source: string; fields: string[] }>
} {
	let opsWithCollisions = 0
	let totalCollidingFields = 0
	const examples: Array<{ source: string; fields: string[] }> = []

	for (const op of wire.operations) {
		const paramNames = new Set(
			op.params.filter((p) => !p.isGlobalParam).map((p) => p.name),
		)
		const bodyProps =
			op.body?.kind === 'json' ||
			op.body?.kind === 'form' ||
			op.body?.kind === 'multipart'
				? (op.body.properties ?? [])
				: op.body?.kind === 'media'
					? (op.body.metadataProperties ?? [])
					: []
		const colliding = bodyProps
			.filter((p) => paramNames.has(p.name))
			.map((p) => p.name)
		if (colliding.length > 0) {
			opsWithCollisions++
			totalCollidingFields += colliding.length
			examples.push({ source: op.source, fields: colliding })
		}
	}

	return { opsWithCollisions, totalCollidingFields, examples }
}

describe('P-0009 PR 1: Lossless WireContract', () => {
	test('Discovery parser preserves colliding path/body fields in Google Play, GA Admin, and Workspace before default flatten', () => {
		const playSpec = JSON.parse(
			readFileSync(
				join(SITES_DIR, 'google-play/spec/androidpublisher.v3.json'),
				'utf8',
			),
		) as Record<string, unknown>
		const playWire = parseDiscoverySpecToWire(playSpec, { lib: 'google/play' })
		const playCollisions = countCollidingBodyFields(playWire)
		expect(playCollisions.totalCollidingFields).toBeGreaterThanOrEqual(50)
		// Specifically verify a known Google Play path/body collision (packageName).
		const playSample = playWire.operations.find((op) => {
			const hasPathPkg = op.params.some(
				(p) => p.in === 'path' && p.name === 'packageName',
			)
			const bodyProps =
				op.body?.kind === 'json'
					? (op.body.properties ?? [])
					: op.body?.kind === 'media'
						? (op.body.metadataProperties ?? [])
						: []
			return hasPathPkg && bodyProps.some((p) => p.name === 'packageName')
		})
		expect(playSample).toBeDefined()

		// Default flatten pass drops the colliding body field for PR 1 parity.
		const playFlattened = flattenWireContract(playWire)
		const flatOp = playFlattened.parsed.operations.find(
			(op) => op.id === playSample!.id,
		)!
		expect(
			flatOp.params.filter((p) => p.name === 'packageName').map((p) => p.in),
		).toEqual(['path'])

		// GA Admin v1beta colliding path/body fields
		const gaAdminSpec = JSON.parse(
			readFileSync(
				join(SITES_DIR, 'google-analytics/spec/analyticsadmin.v1beta.json'),
				'utf8',
			),
		) as Record<string, unknown>
		const gaAdminWire = parseDiscoverySpecToWire(gaAdminSpec, {
			lib: 'google/analytics',
		})
		const gaCollisions = countCollidingBodyFields(gaAdminWire)
		expect(gaCollisions.totalCollidingFields).toBeGreaterThanOrEqual(8)

		// Google Workspace colliding path/body fields across its Discovery specs
		const workspaceSpecDir = join(SITES_DIR, 'google-workspace/spec')
		let workspaceTotal = 0
		for (const file of readdirSync(workspaceSpecDir).filter((f) =>
			f.endsWith('.json'),
		)) {
			const doc = JSON.parse(
				readFileSync(join(workspaceSpecDir, file), 'utf8'),
			) as Record<string, unknown>
			const wire = parseDiscoverySpecToWire(doc, { lib: 'google/workspace' })
			workspaceTotal += countCollidingBodyFields(wire).totalCollidingFields
		}
		expect(workspaceTotal).toBeGreaterThanOrEqual(8)
	})

	test('OpenAPI parser preserves colliding body fields in PostHog and HubSpot before default flatten downgrades to bodyRoot', () => {
		const posthogSpec = JSON.parse(
			readFileSync(join(SITES_DIR, 'posthog/spec/posthog.json'), 'utf8'),
		) as Record<string, unknown>
		const posthogWire = parseOpenApiSpecToWire(posthogSpec, { lib: 'posthog' })
		const phCollisions = countCollidingBodyFields(posthogWire)
		expect(phCollisions.opsWithCollisions).toBeGreaterThanOrEqual(6)

		// Confirm default flatten converts those colliding OpenAPI ops to bodyRoot
		const phFlat = flattenWireContract(posthogWire)
		const sampleSource = phCollisions.examples[0]!.source
		const flatCollidingOp = phFlat.parsed.operations.find(
			(op) => op.source === sampleSource,
		)!
		expect(flatCollidingOp.bodyRoot).toBe(true)
		expect(flatCollidingOp.lens?.bodyPacking).toBe('root')

		// HubSpot specs
		const hubspotSpecDir = join(SITES_DIR, 'hubspot/spec')
		let hubspotOpsWithCollisions = 0
		for (const file of readdirSync(hubspotSpecDir).filter(
			(f) => f.endsWith('.json') && f !== 'index.json',
		)) {
			const doc = JSON.parse(
				readFileSync(join(hubspotSpecDir, file), 'utf8'),
			) as Record<string, unknown>
			if (typeof doc['paths'] !== 'object' || doc['paths'] === null) continue
			const wire = parseOpenApiSpecToWire(doc, { lib: 'hubspot' })
			hubspotOpsWithCollisions +=
				countCollidingBodyFields(wire).opsWithCollisions
		}
		expect(hubspotOpsWithCollisions).toBeGreaterThanOrEqual(6)
	})

	test('Meta parser separates path params from colliding body fields in WireContract', () => {
		const wire = parseMetaSpecToWire(
			{
				version: 'v26.0',
				enums: [],
				nodes: {
					AdAccount: {
						fields: [{ name: 'id', type: 'string' }],
						apis: [
							{
								method: 'POST',
								endpoint: 'campaigns',
								params: [
									{ name: 'id', type: 'string' },
									{ name: 'name', type: 'string', required: true },
								],
							},
						],
					},
				},
			},
			{ lib: 'meta/graph', baseUrl: 'https://graph.facebook.com/v26.0' },
		)
		const op = wire.operations[0]!
		expect(op.params.map((p) => [p.name, p.in])).toEqual([['id', 'path']])
		expect(op.body?.kind).toBe('json')
		expect(
			op.body?.kind === 'json' ? op.body.properties?.map((p) => p.name) : [],
		).toEqual(['id', 'name'])

		const flat = flattenWireContract(wire)
		expect(
			flat.parsed.operations[0]!.params.map((p) => [p.name, p.in]),
		).toEqual([
			['id', 'path'],
			['name', 'body'],
		])
	})

	test('P0-1: Discovery WireContract preserves non-object $ref, inline request schemas, and top-level readOnly fields before flatten', () => {
		const wire = parseDiscoverySpecToWire(
			{
				rootUrl: 'https://example.googleapis.com/',
				servicePath: '',
				schemas: {
					ThingList: {
						type: 'array',
						items: { type: 'string' },
					},
					ItemWithReadOnly: {
						type: 'object',
						properties: {
							serverId: { type: 'string', readOnly: true },
							title: { type: 'string', required: true },
						},
					},
				},
				resources: {
					things: {
						methods: {
							replaceAll: {
								id: 'example.things.replaceAll',
								httpMethod: 'PUT',
								path: 'v1/things',
								request: { $ref: 'ThingList' },
							},
							pushInline: {
								id: 'example.things.pushInline',
								httpMethod: 'POST',
								path: 'v1/things:inline',
								request: {
									type: 'object',
									properties: {
										computed: { type: 'string', readOnly: true },
										label: { type: 'string', required: true },
									},
								},
							},
							pushInlineArray: {
								id: 'example.things.pushInlineArray',
								httpMethod: 'POST',
								path: 'v1/things:batch',
								request: {
									type: 'array',
									items: { type: 'integer' },
								},
							},
							createItem: {
								id: 'example.things.createItem',
								httpMethod: 'POST',
								path: 'v1/items',
								request: { $ref: 'ItemWithReadOnly' },
							},
						},
					},
				},
			},
			{ lib: 'test' },
		)

		const byFn = new Map(wire.operations.map((op) => [op.fn, op]))

		// Non-object $ref request body is preserved (never undefined).
		const replaceAll = byFn.get('replaceAll')!
		expect(replaceAll.body).toEqual({
			kind: 'json',
			required: false,
			schema: { kind: 'ref', name: 'ThingList' },
		})
		expect(wire.namedSchemas['ThingList']).toEqual({
			kind: 'array',
			items: { kind: 'string', format: undefined, description: undefined },
			description: undefined,
		})

		// Inline non-object request schema is preserved.
		const pushInlineArray = byFn.get('pushInlineArray')!
		expect(pushInlineArray.body).toEqual({
			kind: 'json',
			required: false,
			schema: {
				kind: 'array',
				items: { kind: 'number', integer: true, description: undefined },
				description: undefined,
			},
		})

		// Inline object request schema and top-level readOnly properties are preserved in WireContract.
		const pushInline = byFn.get('pushInline')!
		expect(pushInline.body?.kind).toBe('json')
		expect(
			pushInline.body?.kind === 'json'
				? pushInline.body.properties?.map((p) => [p.name, Boolean(p.readOnly)])
				: [],
		).toEqual([
			['computed', true],
			['label', false],
		])

		// $ref object top-level readOnly properties are preserved in WireContract and filtered in flatten.
		const createItem = byFn.get('createItem')!
		expect(
			createItem.body?.kind === 'json'
				? createItem.body.properties?.map((p) => [p.name, Boolean(p.readOnly)])
				: [],
		).toEqual([
			['serverId', true],
			['title', false],
		])

		const flat = flattenWireContract(wire)
		const flatByFn = new Map(flat.parsed.operations.map((op) => [op.fn, op]))
		expect(flatByFn.get('pushInline')!.params.map((p) => p.name)).toEqual([
			'label',
		])
		expect(flatByFn.get('createItem')!.params.map((p) => p.name)).toEqual([
			'title',
		])
	})

	test('P0-2: OpenAPI form and multipart WireBody.schema preserves additionalProperties and combinators', () => {
		const wire = parseOpenApiSpecToWire(
			{
				servers: [{ url: 'https://api.example.com' }],
				components: {
					schemas: {
						BaseMeta: {
							type: 'object',
							properties: { title: { type: 'string' } },
						},
					},
				},
				paths: {
					'/upload': {
						post: {
							tags: ['Files'],
							operationId: 'files.upload',
							requestBody: {
								required: true,
								content: {
									'multipart/form-data': {
										schema: {
											type: 'object',
											properties: {
												file: { type: 'string', format: 'binary' },
												tag: { type: 'string' },
											},
											required: ['file'],
											additionalProperties: { type: 'string' },
										},
									},
								},
							},
						},
					},
					'/form': {
						post: {
							tags: ['Forms'],
							operationId: 'forms.submit',
							requestBody: {
								required: true,
								content: {
									'application/x-www-form-urlencoded': {
										schema: {
											allOf: [
												{ $ref: '#/components/schemas/BaseMeta' },
												{
													type: 'object',
													properties: { code: { type: 'string' } },
													additionalProperties: true,
												},
											],
										},
									},
								},
							},
						},
					},
				},
			},
			{ lib: 'test' },
		)

		const upload = wire.operations.find((op) => op.fn === 'upload')!
		expect(upload.body?.kind).toBe('multipart')
		if (upload.body?.kind === 'multipart') {
			expect(upload.body.files).toEqual(['file'])
			expect(upload.body.schema).toMatchObject({
				kind: 'object',
				additionalProperties: { kind: 'string' },
			})
			expect(
				upload.body.properties?.find((p) => p.name === 'file')?.schema,
			).toEqual({ kind: 'file' })
		}

		const submit = wire.operations.find((op) => op.fn === 'submit')!
		expect(submit.body?.kind).toBe('form')
		if (submit.body?.kind === 'form') {
			expect(submit.body.schema).toMatchObject({
				kind: 'intersection',
				members: [
					{ kind: 'ref', name: 'BaseMeta' },
					{ kind: 'object', additionalProperties: true },
				],
			})
			expect(submit.body.properties?.map((p) => p.name)).toEqual([
				'title',
				'code',
			])
		}
	})
})

describe('P-0009 PR 1: 12-Site Byte-Identical Request Oracle (7,394 operations)', () => {
	test('OperationLens interpreter matches legacy buildRequest byte-for-byte on every op of all 12 sites', async () => {
		const siteDirs = readdirSync(SITES_DIR, { withFileTypes: true })
			.filter(
				(d) =>
					d.isDirectory() && existsSync(join(SITES_DIR, d.name, 'site.ts')),
			)
			.map((d) => d.name)
			.sort()

		expect(siteDirs).toHaveLength(12)

		let totalOps = 0
		let totalCases = 0
		const mismatches: string[] = []

		for (const siteDir of siteDirs) {
			const compact = JSON.parse(
				readFileSync(join(SITES_DIR, siteDir, 'gen/exec-catalog.json'), 'utf8'),
			) as CompactExecuteCatalog
			const runtimeMod = (await import(
				join(SITES_DIR, siteDir, 'runtime.ts')
			)) as { runtime: SiteRuntime }
			const codecs = runtimeMod.runtime.codecs
			const plan = decodeExecuteCatalog(compact)

			for (const entry of plan.operations) {
				totalOps++
				const effectiveBaseUrl = entry.def.baseUrl ?? plan.baseUrl
				const lensByName = new Map(entry.lens.params.map((p) => [p.name, p]))
				const wireDef: OperationDef = {
					...entry.def,
					params: entry.def.params.flatMap((spec) => {
						const paramLens = lensByName.get(spec.name)
						if (!paramLens) return [spec]
						return paramLens.to.map((target) => ({
							...spec,
							name: target.name,
							in: target.in,
							...(target.serialize ? { serializeArray: target.serialize } : {}),
						}))
					}),
				}
				for (const includeOptional of [false, true]) {
					totalCases++
					const { surface, wire } = synthParams(
						entry.def,
						entry.lens,
						entry.paramsValidator,
						plan.validators,
						includeOptional,
						codecs,
					)
					const legacy = legacyBuildRequest(effectiveBaseUrl, wireDef, wire)
					const lensBuilt = buildRequestWithLens(
						effectiveBaseUrl,
						entry.def,
						entry.lens,
						surface,
						undefined,
						codecs,
					)

					const label = `${entry.def.id} [${includeOptional ? 'full' : 'required'}]`
					if (lensBuilt.url !== legacy.url) {
						mismatches.push(`${label} url: ${lensBuilt.url} !== ${legacy.url}`)
						continue
					}
					if (lensBuilt.method !== legacy.method) {
						mismatches.push(
							`${label} method: ${lensBuilt.method} !== ${legacy.method}`,
						)
						continue
					}
					if (
						JSON.stringify(lensBuilt.headers) !== JSON.stringify(legacy.headers)
					) {
						mismatches.push(
							`${label} headers: ${JSON.stringify(lensBuilt.headers)} !== ${JSON.stringify(legacy.headers)}`,
						)
						continue
					}
					const [lensBody, legacyBody] = await Promise.all([
						normalizeBodyForCompare(lensBuilt.body),
						normalizeBodyForCompare(legacy.body),
					])
					if (JSON.stringify(lensBody) !== JSON.stringify(legacyBody)) {
						mismatches.push(`${label} body mismatch`)
						continue
					}
					if (
						JSON.stringify(lensBuilt.tapBody) !== JSON.stringify(legacy.tapBody)
					) {
						mismatches.push(`${label} tapBody mismatch`)
						continue
					}
					if (entry.def.body?.kind === 'media') {
						if (entry.def.body.simplePath) {
							const a = lensBuilt.resolvePath(entry.def.body.simplePath)
							const b = legacy.resolvePath(entry.def.body.simplePath)
							if (a !== b) mismatches.push(`${label} simplePath: ${a} !== ${b}`)
						}
						if (entry.def.body.resumablePath) {
							const a = lensBuilt.resolvePath(entry.def.body.resumablePath)
							const b = legacy.resolvePath(entry.def.body.resumablePath)
							if (a !== b)
								mismatches.push(`${label} resumablePath: ${a} !== ${b}`)
						}
					}
				}
			}
		}

		expect(mismatches.slice(0, 20)).toEqual([])
		expect(totalOps).toBe(7670)
		expect(totalCases).toBe(7670 * 2)
	}, 60_000)

	test('non-identity OperationLens (1:N fan-out, template, consts) works identically across ./execute and App SDK emit', async () => {
		const lens: OperationLens = {
			params: [
				{
					name: 'app',
					required: true,
					to: [
						{ in: 'path', name: 'packageName' },
						{ in: 'body', name: 'packageName' },
					],
				},
				{
					name: 'propertyId',
					required: true,
					to: [
						{
							in: 'query',
							name: 'resource',
							template: 'properties/{value}/metadata',
						},
					],
				},
			],
			consts: [{ to: { in: 'query', name: 'alt' }, value: 'json' }],
			bodyPacking: 'flat',
		}

		const contract: SiteContractIR = {
			lib: 'demo/lens',
			version: '1.0.0',
			baseUrl: 'https://api.demo.test/v1',
			operations: [
				{
					id: 'demo/lens/apps/update',
					domain: 'apps',
					fn: 'update',
					method: 'POST',
					path: '/apps/{packageName}',
					effect: 'write',
					billable: false,
					params: [
						{
							name: 'app',
							in: 'path',
							required: true,
							schema: { kind: 'string' },
						},
						{
							name: 'propertyId',
							in: 'query',
							required: true,
							schema: { kind: 'string' },
						},
					],
					response: { kind: 'unknown' },
					source: 'POST /apps/{packageName}',
					lens,
				},
			],
			namedSchemas: {},
		}

		const manifest: TapManifest = {
			schemaVersion: 1,
			discoveryAbiVersion: DISCOVERY_ABI_VERSION,
			executeAbiVersion: EXECUTE_ABI_VERSION,
			lib: 'demo/lens',
			provider: 'demo',
			version: '1.0.0',
			baseUrl: 'https://api.demo.test/v1',
			allowedOrigins: ['https://api.demo.test'],
			authName: 'bearer',
			requiredCredentials: ['apiKey'],
			domains: ['apps'],
			readme: 'README.md',
		}

		// 1. Round-trip via CompactExecuteCatalog -> createSiteExecute
		const execCompact = JSON.parse(
			JSON.stringify(encodeExecuteCatalog(compileExecutionPlan(contract))),
		) as CompactExecuteCatalog
		const exec = createSiteExecute(
			execCompact,
			manifest,
			defineRuntime({ auth: bearer() }),
		)
		const execSent: Array<{ url: string; body: unknown }> = []
		const execFetch: TapFetch = async (input, init) => {
			execSent.push({ url: input, body: init.body })
			return Response.json({ ok: true })
		}
		await exec
			.resolve('demo/lens/apps/update')!
			.execute(
				{ app: 'com.acme.app', propertyId: '98765' },
				{ fetch: execFetch },
			)

		expect(execSent).toEqual([
			{
				url: 'https://api.demo.test/v1/apps/com.acme.app?resource=properties%2F98765%2Fmetadata&alt=json',
				body: JSON.stringify({ packageName: 'com.acme.app' }),
			},
		])

		// 2. Round-trip via CompactDiscoveryCatalog -> resolveContract -> emitSite (App SDK)
		const discCompact = JSON.parse(
			JSON.stringify(encodeDiscoveryCatalog(contract)),
		) as CompactDiscoveryCatalog
		const discovery = createSiteDiscovery(discCompact, manifest)
		const resolved = discovery.resolveContract(['demo/lens/apps/update'])
		expect(resolved.operations[0]!.lens).toEqual(lens)

		const emitted = emitSite({
			packageName: '@celados/tap-site-demo-lens',
			manifest,
			contract: resolved,
			responseSchemas: new Set(),
		})
		expect(emitted.source).toContain(
			'const lenses: Record<string, OperationLens>',
		)
		expect(emitted.source).toContain('properties/{value}/metadata')
		expect(emitted.source).not.toContain('bun:')
	})
})

describe('P-0009 §5.8: directory-based build fingerprint', () => {
	test('hashes local site helper files and ignores excluded dirs and contract-baseline.json', () => {
		const tmp = mkdtempSync(join(tmpdir(), 'tap-fp-test-'))
		try {
			const siteCopy = join(tmp, 'bing')
			cpSync(join(SITES_DIR, 'bing'), siteCopy, {
				recursive: true,
				filter: (src) => !src.includes('/gen') && !src.includes('node_modules'),
			})

			const baseHash = computeSiteInputHash(siteCopy)

			// Adding a local helper file inside the site directory MUST change the fingerprint.
			writeFileSync(join(siteCopy, 'codecs.ts'), 'export const helper = 1\n')
			const withHelperHash = computeSiteInputHash(siteCopy)
			expect(withHelperHash).not.toBe(baseHash)

			// Modifying the local helper MUST change the fingerprint again.
			writeFileSync(join(siteCopy, 'codecs.ts'), 'export const helper = 2\n')
			const withEditedHelperHash = computeSiteInputHash(siteCopy)
			expect(withEditedHelperHash).not.toBe(withHelperHash)

			// Changes in excluded dirs (`gen`, `dist`, `node_modules`, `scripts`, `test`, `.gen-tmp-*`)
			// and `contract-baseline.json` MUST NOT affect the fingerprint.
			for (const dir of [
				'gen',
				'dist',
				'node_modules',
				'scripts',
				'test',
				'.gen-tmp-1234',
			]) {
				mkdirSync(join(siteCopy, dir), { recursive: true })
				writeFileSync(join(siteCopy, dir, 'noise.txt'), 'ignored')
			}
			writeFileSync(
				join(siteCopy, 'contract-baseline.json'),
				'{"changed":true}',
			)
			expect(computeSiteInputHash(siteCopy)).toBe(withEditedHelperHash)
		} finally {
			rmSync(tmp, { recursive: true, force: true })
		}
	})

	test('P1: follows symlinked helpers, handles symlink cycles and broken links safely, and excludes symlinked node_modules', () => {
		const tmp = mkdtempSync(join(tmpdir(), 'tap-fp-symlink-'))
		try {
			const siteCopy = join(tmp, 'bing')
			cpSync(join(SITES_DIR, 'bing'), siteCopy, {
				recursive: true,
				filter: (src) => !src.includes('/gen') && !src.includes('node_modules'),
			})
			const externalDir = join(tmp, 'shared')
			mkdirSync(externalDir, { recursive: true })
			const sharedHelper = join(externalDir, 'codec.ts')
			writeFileSync(sharedHelper, 'export const v = 1\n')

			const baseHash = computeSiteInputHash(siteCopy)

			// Symlinked helper file inside site directory is hashed.
			symlinkSync(sharedHelper, join(siteCopy, 'codec-link.ts'))
			const withSymlinkHash = computeSiteInputHash(siteCopy)
			expect(withSymlinkHash).not.toBe(baseHash)

			// Editing the symlink target invalidates the fingerprint.
			writeFileSync(sharedHelper, 'export const v = 2\n')
			const afterTargetEditHash = computeSiteInputHash(siteCopy)
			expect(afterTargetEditHash).not.toBe(withSymlinkHash)

			// Symlinked excluded dir (`node_modules`) MUST remain ignored.
			const fakeNodeModules = join(tmp, 'fake-nm')
			mkdirSync(fakeNodeModules, { recursive: true })
			writeFileSync(join(fakeNodeModules, 'pkg.js'), 'export default 1\n')
			symlinkSync(fakeNodeModules, join(siteCopy, 'node_modules'))
			expect(computeSiteInputHash(siteCopy)).toBe(afterTargetEditHash)

			// Symlink directory cycle (`loop -> .`) terminates cleanly without infinite recursion.
			symlinkSync(siteCopy, join(siteCopy, 'loop'))
			const withCycleHash = computeSiteInputHash(siteCopy)
			expect(withCycleHash).toBe(afterTargetEditHash)

			// Broken symlink does not throw and is deterministically included in the fingerprint.
			symlinkSync(join(tmp, 'missing-target.ts'), join(siteCopy, 'broken.ts'))
			const withBrokenHash = computeSiteInputHash(siteCopy)
			expect(withBrokenHash).not.toBe(withCycleHash)
			expect(computeSiteInputHash(siteCopy)).toBe(withBrokenHash)
		} finally {
			rmSync(tmp, { recursive: true, force: true })
		}
	})
})
