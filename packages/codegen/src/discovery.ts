import type {
	OperationEffect,
	RequestBody,
	WireBody,
	WireBodyProperty,
	WireContract,
	WireOperation,
	WireParam,
	WireParamLocation,
} from '@celados/tap-core'

import { operationRef } from '@celados/tap-core'

import type {
	ObjectPropertyIR,
	OperationIR,
	ParsedSpecIR,
	SchemaNode,
} from './ir.ts'

import { flattenWireContract } from './flatten.ts'
import { sanitizeDocLine, toCamelCase, toSafeTypeName } from './naming.ts'

export type DiscoveryParseOptions = {
	/** The site: every operation's id is its `OperationRef` under it. */
	lib: string
	/** Flat site: refs are `<lib>/<fn>`. */
	flat?: boolean
	baseUrl?: string
	fixedDomain?: string
}

type JsonObject = Record<string, unknown>

const READ_LIKE_POST_NAMES = new Set([
	'query',
	'inspect',
	'search',
	'searchStream',
	'list',
	'get',
])

type Direction = 'request' | 'response'

function convertDiscoverySchema(
	rawSchema: JsonObject | undefined,
	registerNamedSchema: (refName: string, direction: Direction) => SchemaNode,
	direction: Direction,
): SchemaNode {
	if (!rawSchema) return { kind: 'unknown' }
	if (typeof rawSchema['$ref'] === 'string') {
		return registerNamedSchema(rawSchema['$ref'], direction)
	}

	const description = sanitizeDocLine(
		typeof rawSchema['description'] === 'string'
			? rawSchema['description']
			: undefined,
	)

	if (Array.isArray(rawSchema['enum'])) {
		const values = rawSchema['enum'].filter(
			(v): v is string | number | boolean =>
				typeof v === 'string' ||
				typeof v === 'number' ||
				typeof v === 'boolean',
		)
		if (values.length > 0) {
			return { kind: 'enum', values, description }
		}
	}

	const t = rawSchema['type']
	if (t === 'integer' || t === 'number') {
		return { kind: 'number', integer: t === 'integer', description }
	}
	if (t === 'boolean') return { kind: 'boolean', description }
	if (t === 'array') {
		const items = convertDiscoverySchema(
			rawSchema['items'] as JsonObject | undefined,
			registerNamedSchema,
			direction,
		)
		return { kind: 'array', items, description }
	}
	if (
		t === 'object' ||
		(typeof rawSchema['properties'] === 'object' &&
			rawSchema['properties'] !== null)
	) {
		const properties: ObjectPropertyIR[] = []
		let omittedReadOnly = false
		if (
			typeof rawSchema['properties'] === 'object' &&
			rawSchema['properties'] !== null
		) {
			for (const [propName, propRaw] of Object.entries(
				rawSchema['properties'] as Record<string, JsonObject>,
			)) {
				if (direction === 'request' && propRaw['readOnly'] === true) {
					omittedReadOnly = true
					continue
				}
				const propSchema = convertDiscoverySchema(
					propRaw,
					registerNamedSchema,
					direction,
				)
				properties.push({
					name: propName,
					schema: propSchema,
					required: propRaw['required'] === true,
					description: sanitizeDocLine(
						typeof propRaw['description'] === 'string'
							? propRaw['description']
							: undefined,
					),
				})
			}
		}
		const addl = rawSchema['additionalProperties'] as JsonObject | undefined
		const additionalProperties = addl
			? convertDiscoverySchema(addl, registerNamedSchema, direction)
			: omittedReadOnly
				? false
				: undefined
		return { kind: 'object', properties, additionalProperties, description }
	}
	if (t === 'string') {
		return {
			kind: 'string',
			format:
				typeof rawSchema['format'] === 'string'
					? rawSchema['format']
					: undefined,
			description,
		}
	}
	return { kind: 'unknown', description }
}

type MediaBody = Extract<RequestBody, { kind: 'media' }>

// Discovery media upload: `mediaUpload.protocols.{simple,resumable}.path` are
// absolute from the API root; `maxSize` is a decimal string.
function mediaUpload(
	source: string,
	methodObj: JsonObject,
): MediaBody | undefined {
	if (methodObj['supportsMediaUpload'] !== true) return undefined
	const upload = methodObj['mediaUpload'] as JsonObject | undefined
	const protocols = (upload?.['protocols'] ?? {}) as Record<
		string,
		JsonObject | undefined
	>
	const pathOf = (name: string) => {
		const path = protocols[name]?.['path']
		return typeof path === 'string'
			? path.startsWith('/')
				? path
				: `/${path}`
			: undefined
	}
	const simplePath = pathOf('simple')
	const resumablePath = pathOf('resumable')
	if (!simplePath && !resumablePath)
		throw new Error(`${source}: media upload declares no upload protocol`)
	const maxSize = Number(upload?.['maxSize'])
	const accept = Array.isArray(upload?.['accept'])
		? upload['accept'].filter((a): a is string => typeof a === 'string')
		: []
	return {
		kind: 'media',
		param: 'media',
		...(simplePath ? { simplePath } : {}),
		...(resumablePath ? { resumablePath } : {}),
		accept,
		...(Number.isFinite(maxSize) && maxSize > 0 ? { maxSize } : {}),
	}
}

export function parseDiscoverySpecToWire(
	spec: JsonObject,
	options: DiscoveryParseOptions,
): WireContract {
	const rootUrl = typeof spec['rootUrl'] === 'string' ? spec['rootUrl'] : ''
	const servicePath =
		typeof spec['servicePath'] === 'string' ? spec['servicePath'] : ''
	const baseUrl =
		options.baseUrl ??
		`${rootUrl.replace(/\/$/, '')}/${servicePath.replace(/^\//, '')}`.replace(
			/\/$/,
			'',
		)

	const schemas = (spec['schemas'] ?? {}) as Record<string, JsonObject>
	const fieldsParam = (spec['parameters'] as JsonObject | undefined)?.[
		'fields'
	] as JsonObject | undefined
	const operations: WireOperation[] = []
	const usedIds = new Set<string>()
	const namedSchemas: Record<string, SchemaNode> = {}
	const refNameMap = new Map<string, string>()
	const usedTypeNames = new Set<string>()
	const resolving = new Set<string>()

	function isArraySchema(node: SchemaNode): boolean {
		let current: SchemaNode | undefined = node
		const seenRefs = new Set<string>()
		while (current) {
			if (current.kind === 'array') return true
			if (current.kind === 'ref') {
				if (seenRefs.has(current.name)) return false
				seenRefs.add(current.name)
				current = namedSchemas[current.name]
				continue
			}
			if (current.kind === 'union') {
				const nonNull = current.variants.filter((v) => v.kind !== 'null')
				if (nonNull.length === 1) {
					current = nonNull[0]
					continue
				}
			}
			return false
		}
		return false
	}

	const directional = new Map<string, boolean>()

	function isDirectional(ref: string): boolean {
		const known = directional.get(ref)
		if (known !== undefined) return known

		// Cache only the root result. A cycle can hide a readOnly property
		// from a nested visit that encounters an ancestor already on the stack.
		const visited = new Set<string>([ref])
		function visit(node: JsonObject | undefined): boolean {
			if (!node) return false
			const target = node['$ref']
			if (typeof target === 'string') {
				if (visited.has(target)) return false
				visited.add(target)
				return visit(schemas[target])
			}
			const properties = (node['properties'] ?? {}) as Record<
				string,
				JsonObject
			>
			return (
				Object.values(properties).some(
					(property) => property['readOnly'] === true || visit(property),
				) ||
				visit(node['items'] as JsonObject | undefined) ||
				visit(node['additionalProperties'] as JsonObject | undefined)
			)
		}
		const result = visit(schemas[ref])
		directional.set(ref, result)
		return result
	}

	function registerNamedSchema(
		rawRefName: string,
		direction: Direction,
	): SchemaNode {
		let currentRef = rawRefName
		const aliasVisited = new Set<string>()
		let target = schemas[currentRef]
		while (
			target &&
			typeof target['$ref'] === 'string' &&
			Object.keys(target).every((k) => k === '$ref' || k === 'description')
		) {
			if (aliasVisited.has(currentRef)) return { kind: 'unknown' }
			aliasVisited.add(currentRef)
			currentRef = target['$ref']
			target = schemas[currentRef]
		}
		if (!target) return { kind: 'unknown' }
		const input = direction === 'request' && isDirectional(currentRef)
		const key = input ? `${currentRef}#input` : currentRef
		let typeName = refNameMap.get(key)
		if (!typeName) {
			const base = toSafeTypeName(input ? `${currentRef}Input` : currentRef)
			typeName = base
			let suffix = 2
			while (usedTypeNames.has(typeName)) {
				typeName = `${base}${suffix}`
				suffix++
			}
			usedTypeNames.add(typeName)
			refNameMap.set(key, typeName)
		}
		if (!(typeName in namedSchemas) && !resolving.has(key)) {
			resolving.add(key)
			namedSchemas[typeName] = convertDiscoverySchema(
				target,
				registerNamedSchema,
				direction,
			)
			resolving.delete(key)
		}
		return { kind: 'ref', name: typeName }
	}

	function resolveDiscoveryTarget(
		raw: JsonObject | undefined,
	): JsonObject | undefined {
		if (!raw) return undefined
		let current: JsonObject | undefined = raw
		const visited = new Set<string>()
		while (current && typeof current['$ref'] === 'string') {
			const refName: string = current['$ref']
			if (visited.has(refName)) return undefined
			visited.add(refName)
			current = schemas[refName]
		}
		return current
	}

	function walkResource(resourcePath: string[], resourceObj: JsonObject): void {
		const methods = (resourceObj['methods'] ?? {}) as Record<string, JsonObject>
		for (const [methodName, methodObj] of Object.entries(methods)) {
			const source =
				typeof methodObj['id'] === 'string'
					? methodObj['id']
					: [...resourcePath, methodName].join('.')
			const rawHttp =
				typeof methodObj['httpMethod'] === 'string'
					? methodObj['httpMethod'].toUpperCase()
					: 'GET'
			if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(rawHttp))
				throw new Error(`${source}: unsupported HTTP method ${rawHttp}`)
			const method = rawHttp as OperationIR['method']

			// Prefer `path` (supports `{+name}` RFC 6570 reserved expansion for Google Ads/GA4), fall back to `flatPath`.
			const rawPath =
				typeof methodObj['path'] === 'string'
					? methodObj['path']
					: typeof methodObj['flatPath'] === 'string'
						? methodObj['flatPath']
						: ''
			const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`

			const topResource = toCamelCase(resourcePath[0] ?? 'general')
			let domain: string
			let fnBase: string
			if (options.fixedDomain) {
				domain = options.fixedDomain
				fnBase = toCamelCase([...resourcePath, methodName].join('_'))
			} else {
				domain = topResource
				const subPrefix = resourcePath.slice(1).join('_')
				fnBase = toCamelCase(
					subPrefix ? `${subPrefix}_${methodName}` : methodName,
				)
			}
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

			const params: WireParam[] = []
			const seenWireParams = new Set<string>()

			const methodParams = (methodObj['parameters'] ?? {}) as Record<
				string,
				JsonObject
			>
			for (const [paramName, paramObj] of Object.entries(methodParams)) {
				seenWireParams.add(paramName)
				const loc: WireParamLocation =
					paramObj['location'] === 'path' ? 'path' : 'query'
				const itemSchema = convertDiscoverySchema(
					paramObj,
					registerNamedSchema,
					'response',
				)
				// Discovery marks multi-value query params `repeated: true` (sent as
				// `?category=A&category=B`) instead of declaring an array type.
				const paramSchema: SchemaNode =
					paramObj['repeated'] === true && loc === 'query'
						? { kind: 'array', items: itemSchema }
						: itemSchema
				params.push({
					name: paramName,
					in: loc,
					required: loc === 'path' || paramObj['required'] === true,
					schema: paramSchema,
					description: sanitizeDocLine(
						typeof paramObj['description'] === 'string'
							? paramObj['description']
							: undefined,
					),
					serializeArray: isArraySchema(paramSchema) ? 'repeat' : undefined,
				})
			}

			// Lossless body extraction: preserve the full request schema (supporting
			// `$ref` object/non-object and inline schemas) plus all top-level object
			// properties including colliding and `readOnly` fields (default flatten
			// filters `readOnly` and handles collisions).
			const reqObj =
				typeof methodObj['request'] === 'object' &&
				methodObj['request'] !== null
					? (methodObj['request'] as JsonObject)
					: undefined
			const requestSchema = reqObj
				? convertDiscoverySchema(reqObj, registerNamedSchema, 'request')
				: undefined
			const resolvedReq = resolveDiscoveryTarget(reqObj)
			const bodyProps: WireBodyProperty[] = []
			if (
				resolvedReq &&
				typeof resolvedReq['properties'] === 'object' &&
				resolvedReq['properties'] !== null
			) {
				for (const [propName, propRaw] of Object.entries(
					resolvedReq['properties'] as Record<string, JsonObject>,
				)) {
					const propSchema = convertDiscoverySchema(
						propRaw,
						registerNamedSchema,
						'request',
					)
					bodyProps.push({
						name: propName,
						required: propRaw['required'] === true,
						schema: propSchema,
						description: sanitizeDocLine(
							typeof propRaw['description'] === 'string'
								? propRaw['description']
								: undefined,
						),
						...(propRaw['readOnly'] === true
							? { readOnly: true as const }
							: {}),
					})
				}
			}

			const media = mediaUpload(source, methodObj)
			let wireBody: WireBody | undefined
			if (media) {
				wireBody = {
					kind: 'media',
					// A method with a JSON request also answers at its plain path: Gmail
					// sends `raw`, Drive creates a folder, with no file at all. An
					// `upload…` method exists for the file alone.
					media:
						requestSchema && !/^upload/i.test(methodName)
							? { ...media, optional: true }
							: media,
					...(requestSchema ? { metadataSchema: requestSchema } : {}),
					...(bodyProps.length > 0 ? { metadataProperties: bodyProps } : {}),
				}
			} else if (requestSchema !== undefined) {
				wireBody = {
					kind: 'json',
					required: false,
					schema: requestSchema,
					...(bodyProps.length > 0 ? { properties: bodyProps } : {}),
				}
			}

			const respObj = methodObj['response'] as JsonObject | undefined
			// The document-level `fields` selector (partial response) applies to
			// every JSON method; Drive needs it (`about.get` requires it, `files.list`
			// returns few fields without it). Other global params are transport
			// (`alt`, `key`, `oauth_token`) and stay out of the SDK.
			if (
				fieldsParam &&
				respObj?.['$ref'] !== undefined &&
				!seenWireParams.has('fields')
			) {
				params.push({
					name: 'fields',
					in: 'query',
					required: false,
					schema: { kind: 'string' },
					description: sanitizeDocLine(
						typeof fieldsParam['description'] === 'string'
							? `${fieldsParam['description']} E.g. \`nextPageToken,files(id,name)\`.`
							: undefined,
					),
					isGlobalParam: true,
				})
			}
			const respRef =
				typeof respObj?.['$ref'] === 'string' ? respObj['$ref'] : undefined
			const responseNode: SchemaNode = respRef
				? registerNamedSchema(respRef, 'response')
				: { kind: 'unknown' }

			const downloads =
				methodObj['supportsMediaDownload'] === true ||
				methodObj['useMediaDownloadService'] === true
			// A method that answers either JSON metadata or the bytes (alt=media),
			// e.g. Drive `files.get`, is split during flattening into `<fn>` and `<fn>Media`.
			const dualMode = downloads && respRef !== undefined
			const mediaDownload = downloads
				? methodObj['useMediaDownloadService'] === true
					? ('service' as const)
					: ('alt' as const)
				: undefined

			const effect: OperationEffect =
				method === 'GET' ||
				(method === 'POST' && READ_LIKE_POST_NAMES.has(methodName))
					? 'read'
					: 'write'

			operations.push({
				id,
				domain,
				fn,
				method,
				path,
				flatPath:
					typeof methodObj['flatPath'] === 'string'
						? '/' + methodObj['flatPath'].replace(/^\//, '')
						: undefined,
				effect,
				billable: false,
				summary: sanitizeDocLine(
					typeof methodObj['description'] === 'string'
						? methodObj['description']
						: undefined,
				),
				params,
				...(wireBody ? { body: wireBody } : {}),
				response: responseNode,
				...(mediaDownload ? { mediaDownload } : {}),
				...(dualMode ? { dualMediaDownload: true } : {}),
				source,
			})
		}

		const subResources = (resourceObj['resources'] ?? {}) as Record<
			string,
			JsonObject
		>
		for (const [subName, subObj] of Object.entries(subResources)) {
			walkResource([...resourcePath, subName], subObj)
		}
	}

	const rootResources = (spec['resources'] ?? {}) as Record<string, JsonObject>
	for (const [resName, resObj] of Object.entries(rootResources)) {
		walkResource([resName], resObj)
	}

	return { format: 'discovery', baseUrl, operations, namedSchemas }
}

export function parseDiscoverySpec(
	spec: JsonObject,
	options: DiscoveryParseOptions,
): ParsedSpecIR {
	return flattenWireContract(parseDiscoverySpecToWire(spec, options)).parsed
}
