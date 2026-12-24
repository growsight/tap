import type {
	OperationEffect,
	WireBody,
	WireContract,
	WireOperation,
	WireParam,
} from '@celados/tap-core'

import { operationRef } from '@celados/tap-core'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import type {
	ObjectPropertyIR,
	OperationIR,
	ParsedSpecIR,
	SchemaNode,
} from './ir.ts'

import { flattenWireContract } from './flatten.ts'
import { toCamelCase } from './naming.ts'

export type MetaEnumSpec = {
	name: string
	node?: string
	field_or_param?: string
	values: readonly (string | number | boolean)[]
}

export type MetaFieldSpec = {
	name: string
	type: string
}

export type MetaParamSpec = {
	name: string
	required?: boolean
	type: string
}

export type MetaApiSpec = {
	name?: string
	method: string
	endpoint?: string
	basePath?: string
	base_path?: string
	return?: string
	params?: readonly MetaParamSpec[]
}

export type MetaNodeSpec = {
	apis?: readonly MetaApiSpec[]
	fields?: readonly MetaFieldSpec[]
}

export type MetaSpecBundle = {
	version?: string
	enums: readonly MetaEnumSpec[]
	nodes: Readonly<Record<string, MetaNodeSpec>>
}

export type MetaParseOptions = {
	/** The site: every operation's id is its `OperationRef` under it. */
	lib: string
	/** Flat site: refs are `<lib>/<fn>`. */
	flat?: boolean
	baseUrl: string
}

export function loadMetaSpecBundleFromDir(specsDir: string): MetaSpecBundle {
	const versionPath = join(specsDir, 'version.txt')
	const version = existsSync(versionPath)
		? readFileSync(versionPath, 'utf8').trim()
		: undefined
	const enumsPath = join(specsDir, 'enum_types.json')
	const enums: MetaEnumSpec[] = existsSync(enumsPath)
		? (JSON.parse(readFileSync(enumsPath, 'utf8')) as MetaEnumSpec[])
		: []
	const nodes: Record<string, MetaNodeSpec> = {}
	const files = readdirSync(specsDir)
		.filter((f) => f.endsWith('.json') && f !== 'enum_types.json')
		.sort()
	for (const file of files) {
		const nodeName = basename(file, '.json')
		nodes[nodeName] = JSON.parse(
			readFileSync(join(specsDir, file), 'utf8'),
		) as MetaNodeSpec
	}
	return { version, enums, nodes }
}

function isFileType(rawType: string): boolean {
	const trimmed = rawType.trim()
	if (trimmed === 'file') return true
	if (trimmed.startsWith('list<') && trimmed.endsWith('>')) {
		return isFileType(trimmed.slice(5, -1))
	}
	return false
}

function trimGeneratedMethodPrefix(suffix: string, method: string): string {
	const lowerMethod = method.toLowerCase()
	const lowerSuffix = suffix.toLowerCase()
	if (lowerSuffix === lowerMethod) return ''
	if (lowerSuffix.startsWith(`${lowerMethod}_`)) {
		return suffix.slice(lowerMethod.length + 1)
	}
	if (
		lowerSuffix.startsWith(lowerMethod) &&
		suffix.length > lowerMethod.length &&
		/[A-Z]/.test(suffix[lowerMethod.length]!)
	) {
		return suffix.slice(lowerMethod.length)
	}
	return suffix
}

function deriveMetaFunctionName(api: MetaApiSpec, endpoint: string): string {
	const method = api.method.toUpperCase()
	const action =
		method === 'GET'
			? 'get'
			: method === 'HEAD'
				? 'head'
				: method === 'POST'
					? endpoint === ''
						? 'update'
						: 'create'
					: method === 'DELETE'
						? 'delete'
						: method === 'PUT'
							? 'update'
							: 'call'

	let suffix = endpoint.replace(/[^0-9A-Za-z_]+/g, '_').replace(/^_+|_+$/g, '')

	if (endpoint === '' && api.name?.startsWith('gen')) {
		suffix = trimGeneratedMethodPrefix(api.name.slice(3), method)
	}

	if (!suffix) return action
	return toCamelCase(`${action}_${suffix}`)
}

function buildMetaOperationPath(api: MetaApiSpec, endpoint: string): string {
	const basePath = (api.basePath ?? api.base_path ?? '').replace(
		/^\/+|\/+$/g,
		'',
	)
	const cleanEndpoint = endpoint
		.replace(/^\/+|\/+$/g, '')
		.replace(/\{([^}]+)\}/g, (_m, name: string) => `{${toCamelCase(name)}}`)
	if (basePath) {
		return cleanEndpoint
			? `/${basePath}/{id}/${cleanEndpoint}`
			: `/${basePath}/{id}`
	}
	return cleanEndpoint ? `/{id}/${cleanEndpoint}` : '/{id}'
}

function convertMetaType(
	rawType: string,
	enumMap: ReadonlyMap<string, readonly (string | number | boolean)[]>,
	context: 'param' | 'field',
	availableModels: ReadonlySet<string>,
): SchemaNode {
	const t = rawType.trim()
	if (!t) return { kind: 'unknown' }

	if (t === 'file') return { kind: 'file' }

	const enumValues = enumMap.get(t)
	if (enumValues && enumValues.length > 0) {
		return { kind: 'enum', values: enumValues }
	}

	if (t === 'list') {
		return { kind: 'array', items: { kind: 'unknown' } }
	}
	if (t.startsWith('list<') && t.endsWith('>')) {
		const inner = t.slice(5, -1)
		return {
			kind: 'array',
			items: convertMetaType(inner, enumMap, context, availableModels),
		}
	}

	if (t.startsWith('map<') && t.endsWith('>')) {
		const inner = t.slice(4, -1)
		const commaIdx = inner.indexOf(',')
		const valType = commaIdx >= 0 ? inner.slice(commaIdx + 1).trim() : 'Object'
		return {
			kind: 'object',
			properties: [],
			additionalProperties: convertMetaType(
				valType,
				enumMap,
				context,
				availableModels,
			),
		}
	}

	switch (t) {
		case 'string':
		case 'datetime':
			return { kind: 'string' }
		case 'int':
		case 'unsigned int':
		case 'int64':
		case 'unsigned int64':
			return { kind: 'number', integer: true }
		case 'float':
		case 'double':
			return { kind: 'number' }
		case 'bool':
		case 'boolean':
			return { kind: 'boolean' }
		case 'Object':
		case 'map':
			return { kind: 'object', properties: [], additionalProperties: true }
	}

	if (context === 'field' && availableModels.has(t)) {
		return { kind: 'ref', name: t }
	}
	// Request params referencing complex Graph models (e.g. Targeting, AdCreative) accept flexible objects.
	return { kind: 'object', properties: [], additionalProperties: true }
}

// The SDK spec describes Insights date ranges and filters as opaque objects.
const insightDateRange: SchemaNode = {
	kind: 'object',
	properties: ['since', 'until'].map((name) => ({
		name,
		required: true,
		schema: { kind: 'string' },
	})),
}
const insightsParams: Record<string, SchemaNode> = {
	time_range: insightDateRange,
	time_ranges: { kind: 'array', items: insightDateRange },
	filtering: {
		kind: 'array',
		items: {
			kind: 'object',
			properties: [
				{ name: 'field', required: true, schema: { kind: 'string' } },
				{ name: 'operator', required: true, schema: { kind: 'string' } },
				{ name: 'value', required: true, schema: { kind: 'unknown' } },
			],
		},
	},
}

const META_PAGING_SCHEMA: SchemaNode = {
	kind: 'object',
	properties: [
		{
			name: 'cursors',
			required: false,
			schema: {
				kind: 'object',
				properties: [
					{ name: 'before', required: false, schema: { kind: 'string' } },
					{ name: 'after', required: false, schema: { kind: 'string' } },
				],
			},
		},
		{ name: 'next', required: false, schema: { kind: 'string' } },
		{ name: 'previous', required: false, schema: { kind: 'string' } },
	],
}

// Identity of an API in the snapshot: some nodes declare the same method
// and endpoint under different base paths (IntegrityAppeal).
export function metaSourceId(node: string, api: MetaApiSpec): string {
	const base = (api.basePath ?? api.base_path ?? '').replace(/^\/+|\/+$/g, '')
	const endpoint = (api.endpoint ?? '').trim()
	return `${node} ${api.method.toUpperCase()} ${base ? `/${base}` : ''}/{id}${endpoint ? `/${endpoint}` : ''}`
}

export function parseMetaSpecToWire(
	bundle: MetaSpecBundle,
	options: MetaParseOptions,
): WireContract {
	const enumMap = new Map<string, readonly (string | number | boolean)[]>()
	for (const item of bundle.enums) {
		if (item.name && Array.isArray(item.values) && item.values.length > 0) {
			enumMap.set(item.name, item.values)
		}
	}

	const allNodeNames = Object.keys(bundle.nodes).sort()

	const namedSchemas: Record<string, SchemaNode> = {
		MetaPaging: META_PAGING_SCHEMA,
	}
	const namedEnums: Record<string, readonly (string | number | boolean)[]> = {}
	const registeredModels = new Set<string>()
	const pendingModels = new Set<string>()

	const ensureModelFieldEnum = (modelName: string): string | undefined => {
		const spec = bundle.nodes[modelName]
		const fields = spec?.fields ?? []
		if (fields.length === 0) return undefined
		const fieldNames = [...new Set(fields.map((f) => f.name))].sort()
		if (modelName === 'AdReportRun' && !fieldNames.includes('report_run_id')) {
			fieldNames.push('report_run_id')
			fieldNames.sort()
		}
		const enumName = `${modelName}Field`
		namedEnums[enumName] = fieldNames
		pendingModels.add(modelName)
		return enumName
	}

	const operations: WireOperation[] = []
	const usedIds = new Set<string>()
	let usesMetaPage = false

	for (const nodeName of allNodeNames) {
		const nodeSpec = bundle.nodes[nodeName]
		const apis = nodeSpec?.apis ?? []
		if (apis.length === 0) continue

		const domain = toCamelCase(nodeName)

		for (const api of apis) {
			const endpoint = (api.endpoint ?? '').trim()
			const rawParams = api.params ?? []
			const rawMethod = api.method.toUpperCase()
			const source = metaSourceId(nodeName, api)
			if (
				!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(rawMethod)
			)
				throw new Error(`${source}: unsupported HTTP method ${rawMethod}`)
			const method = rawMethod as OperationIR['method']
			const fileParams = rawParams
				.filter((p) => isFileType(p.type))
				.map((p) => p.name)
			if (fileParams.length > 0 && method !== 'POST')
				throw new Error(`${source}: file params on a ${method} request`)
			const path = buildMetaOperationPath(api, endpoint)
			const fnBase = deriveMetaFunctionName(api, endpoint)
			const ref = (d: string, f: string) =>
				operationRef(options.lib, d, f, options.flat)

			let fn = fnBase
			let id = ref(domain, fn)
			let suffix = 2
			while (usedIds.has(id)) {
				fn = `${fnBase}${suffix}`
				id = ref(domain, fn)
				suffix++
			}
			usedIds.add(id)

			const isEdge = endpoint !== ''
			const returnModel =
				typeof api.return === 'string' && api.return !== 'Object'
					? api.return
					: undefined
			const hasReturnModelFields = Boolean(
				returnModel && bundle.nodes[returnModel]?.fields?.length,
			)
			if (returnModel && hasReturnModelFields) {
				pendingModels.add(returnModel)
			}
			const returnFieldEnum =
				method === 'GET' && returnModel && hasReturnModelFields
					? ensureModelFieldEnum(returnModel)
					: undefined

			// POST /{id}/insights submits an async AdsInsights query returning AdReportRun.
			const isAsyncInsightsPost = method === 'POST' && endpoint === 'insights'
			const asyncInsightsFieldEnum = isAsyncInsightsPost
				? ensureModelFieldEnum('AdsInsights')
				: undefined

			const isQueryMethod =
				method === 'GET' || method === 'HEAD' || method === 'DELETE'

			const params: WireParam[] = [
				{
					name: 'id',
					in: 'path',
					required: true,
					schema: { kind: 'string' },
					description:
						nodeName === 'AdAccount'
							? 'Meta Ad Account ID (e.g. "act_123456789"; bare numeric IDs are automatically prefixed with "act_").'
							: `Meta ${nodeName} node ID.`,
				},
			]
			const seenPathParams = new Set<string>(['id'])
			// `{Dynamic}` endpoint segments are required path params.
			for (const match of endpoint.matchAll(/\{([^}]+)\}/g)) {
				const name = toCamelCase(match[1]!)
				if (seenPathParams.has(name))
					throw new Error(`${source}: path param "${name}" is declared twice`)
				seenPathParams.add(name)
				params.push({
					name,
					in: 'path',
					required: true,
					schema: { kind: 'string' },
					description: `Meta ${match[1]} path segment.`,
				})
			}

			const seenQueryParams = new Set<string>()
			const bodyProps: ObjectPropertyIR[] = []
			const seenBodyProps = new Set<string>()

			for (const p of rawParams) {
				if (!p.name) continue
				if (isQueryMethod) {
					if (seenQueryParams.has(p.name)) continue
					seenQueryParams.add(p.name)
				} else {
					if (seenBodyProps.has(p.name)) continue
					seenBodyProps.add(p.name)
				}

				// Conversions API (`POST /{pixel_id}/events`) accepts server event objects OR JSON strings in `data`.
				if (
					nodeName === 'AdsPixel' &&
					endpoint === 'events' &&
					p.name === 'data'
				) {
					bodyProps.push({
						name: 'data',
						required: p.required === true,
						schema: {
							kind: 'array',
							items: {
								kind: 'union',
								variants: [
									{
										kind: 'object',
										properties: [],
										additionalProperties: true,
									},
									{ kind: 'string' },
								],
							},
						},
						description:
							'Array of Conversions API server event objects (or JSON-encoded event strings).',
					})
					continue
				}

				if (p.name === 'fields') {
					const fieldEnum =
						method === 'GET'
							? returnFieldEnum
							: isAsyncInsightsPost
								? asyncInsightsFieldEnum
								: undefined
					const fieldSchema: SchemaNode = fieldEnum
						? { kind: 'array', items: { kind: 'enumRef', name: fieldEnum } }
						: { kind: 'array', items: { kind: 'string' } }
					if (isQueryMethod) {
						params.push({
							name: 'fields',
							in: 'query',
							required: p.required === true,
							schema: fieldSchema,
							description: 'Fields to return in the Graph API response.',
							serializeArray: 'comma',
						})
					} else {
						bodyProps.push({
							name: 'fields',
							required: p.required === true,
							schema: fieldSchema,
							description: 'Fields to return in the Graph API response.',
						})
					}
					continue
				}

				const paramSchema =
					(endpoint === 'insights' &&
					(returnModel === 'AdsInsights' || isAsyncInsightsPost)
						? insightsParams[p.name]
						: undefined) ??
					convertMetaType(p.type, enumMap, 'param', registeredModels)
				if (isQueryMethod) {
					params.push({
						name: p.name,
						in: 'query',
						required: p.required === true,
						schema: paramSchema,
						serializeArray: paramSchema.kind === 'array' ? 'json' : undefined,
					})
				} else {
					bodyProps.push({
						name: p.name,
						required: p.required === true,
						schema: paramSchema,
					})
				}
			}

			// Inject universal Graph API `fields` and edge cursor pagination params on GET operations.
			if (method === 'GET') {
				if (!seenPathParams.has('fields') && !seenQueryParams.has('fields')) {
					seenQueryParams.add('fields')
					const fieldSchema: SchemaNode = returnFieldEnum
						? {
								kind: 'array',
								items: { kind: 'enumRef', name: returnFieldEnum },
							}
						: { kind: 'array', items: { kind: 'string' } }
					params.push({
						name: 'fields',
						in: 'query',
						required: false,
						schema: fieldSchema,
						description: 'Fields to return in the Graph API response.',
						serializeArray: 'comma',
					})
				}
				if (isEdge) {
					if (!seenPathParams.has('limit') && !seenQueryParams.has('limit')) {
						seenQueryParams.add('limit')
						params.push({
							name: 'limit',
							in: 'query',
							required: false,
							schema: { kind: 'number', integer: true },
							description: 'Maximum number of results per page.',
						})
					}
					if (!seenPathParams.has('after') && !seenQueryParams.has('after')) {
						seenQueryParams.add('after')
						params.push({
							name: 'after',
							in: 'query',
							required: false,
							schema: { kind: 'string' },
							description:
								'Forward pagination cursor from paging.cursors.after.',
						})
					}
					if (!seenPathParams.has('before') && !seenQueryParams.has('before')) {
						seenQueryParams.add('before')
						params.push({
							name: 'before',
							in: 'query',
							required: false,
							schema: { kind: 'string' },
							description:
								'Backward pagination cursor from paging.cursors.before.',
						})
					}
				}
			}

			let wireBody: WireBody | undefined
			if (fileParams.length > 0) {
				wireBody = {
					kind: 'multipart',
					required: false,
					files: fileParams,
					schema: { kind: 'object', properties: bodyProps },
					properties: bodyProps,
				}
			} else if (bodyProps.length > 0) {
				wireBody = {
					kind: 'json',
					required: false,
					schema: { kind: 'object', properties: bodyProps },
					properties: bodyProps,
				}
			}

			let responseNode: SchemaNode
			let fieldNarrowing: OperationIR['fieldNarrowing']

			if (method === 'GET' && returnModel && returnFieldEnum) {
				fieldNarrowing = {
					modelName: returnModel,
					fieldTypeName: returnFieldEnum,
					...(isEdge ? { wrapInPage: true } : {}),
				}
				if (isEdge) usesMetaPage = true
				responseNode = { kind: 'ref', name: returnModel }
			} else if (method === 'GET' && isEdge) {
				usesMetaPage = true
				responseNode = {
					kind: 'object',
					properties: [
						{
							name: 'data',
							required: true,
							schema: {
								kind: 'array',
								items: {
									kind: 'object',
									properties: [],
									additionalProperties: true,
								},
							},
						},
						{
							name: 'paging',
							required: false,
							schema: { kind: 'ref', name: 'MetaPaging' },
						},
					],
				}
			} else if (returnModel && hasReturnModelFields) {
				responseNode = { kind: 'ref', name: returnModel }
			} else {
				responseNode = {
					kind: 'object',
					properties: [],
					additionalProperties: true,
				}
			}

			const effect: OperationEffect =
				method === 'GET' || method === 'HEAD' ? 'read' : 'write'

			const summary =
				nodeName === 'AdsPixel' && endpoint === 'events' && method === 'POST'
					? 'Send Conversions API server events to a Meta Pixel.'
					: endpoint === ''
						? `${method === 'GET' ? 'Read' : method === 'DELETE' ? 'Delete' : 'Update'} a ${nodeName} node.`
						: `${method === 'GET' ? 'List' : method === 'DELETE' ? 'Remove from' : 'Create in'} ${nodeName} ${endpoint.replaceAll('_', ' ')}${returnModel ? ` (${returnModel})` : ''}.`

			operations.push({
				id,
				domain,
				fn,
				method,
				path,
				effect,
				billable: false,
				summary,
				params,
				...(wireBody ? { body: wireBody } : {}),
				response: responseNode,
				...(fieldNarrowing ? { fieldNarrowing } : {}),
				source,
			})
		}
	}

	// Materialize all referenced model schemas (breadth-first up to 1 nested model hop so types stay clean and finite).
	const buildModelSchema = (
		modelName: string,
		resolveNestedModels: ReadonlySet<string>,
	): SchemaNode => {
		const spec = bundle.nodes[modelName]
		const properties: ObjectPropertyIR[] = []
		const seen = new Set<string>()
		for (const f of spec?.fields ?? []) {
			if (!f.name || seen.has(f.name)) continue
			seen.add(f.name)
			properties.push({
				name: f.name,
				required: false,
				schema: convertMetaType(f.type, enumMap, 'field', resolveNestedModels),
			})
		}
		if (modelName === 'AdReportRun' && !seen.has('report_run_id')) {
			properties.push({
				name: 'report_run_id',
				required: false,
				schema: { kind: 'string' },
				description:
					'Returned by POST /{id}/insights as the async report run identifier.',
			})
		}
		properties.sort((a, b) => a.name.localeCompare(b.name))
		return { kind: 'object', properties }
	}

	const modelSet = new Set<string>(pendingModels)
	for (const modelName of [...modelSet].sort()) {
		registeredModels.add(modelName)
	}
	for (const modelName of [...modelSet].sort()) {
		namedSchemas[modelName] = buildModelSchema(modelName, registeredModels)
	}

	const extraTypeDeclarations = usesMetaPage
		? [
				'export type MetaPage<T> = {\n\tdata: ReadonlyArray<T>\n\tpaging?: MetaPaging\n\tsummary?: Record<string, unknown>\n}',
			]
		: undefined

	// Ensure deterministic operation ordering per domain
	operations.sort((a, b) => a.id.localeCompare(b.id))

	return {
		format: 'meta',
		baseUrl: options.baseUrl,
		operations,
		namedSchemas,
		namedEnums,
		...(extraTypeDeclarations ? { extraTypeDeclarations } : {}),
	}
}

export function parseMetaSpec(
	bundle: MetaSpecBundle,
	options: MetaParseOptions,
): ParsedSpecIR {
	return flattenWireContract(parseMetaSpecToWire(bundle, options)).parsed
}
