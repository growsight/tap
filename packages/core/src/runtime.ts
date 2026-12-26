import type { AuthMiddleware } from './auth.ts'
import type { CodecRegistry } from './contract/codec.ts'
import type {
	BuiltLensRequest,
	OperationLens,
	PinCallContext,
} from './contract/lens.ts'
import type { OperationDef, OperationsRegistry, PinField } from './manifest.ts'
import type { StandardSchemaV1 } from './validation.ts'

import {
	applyResponseLens,
	buildRequestWithLens,
	decodeParamsWithLens,
	deriveIdentityLens,
	enforcePinBindings,
	prepareParamsWithPinGuard,
} from './contract/lens.ts'
import { TapError, TapUpstreamError } from './errors.ts'
import { uploadMedia } from './media.ts'
import { Redactor } from './redaction.ts'
import { malformedResponse } from './shape.ts'
import { type FetchLike, withoutRedirects } from './transport.ts'
import { validateWithStandardSchema } from './validation.ts'

export type ProtocolRequest = {
	url: string
	method: OperationDef['method']
	headers: Record<string, string>
	body?: string | Blob | FormData
	// The body params as structured values when `body` is not a JSON string
	// (form, multipart, media metadata), so guards need not decode it.
	tapBody?: Record<string, unknown>
	operation: OperationDef
}

export type RetryClassification = {
	retryable: boolean
	retryAfterMs?: number
	warning?: {
		id: string
		message: string
		hint?: string
	}
}

type EmptyResultHints<Id extends string> = Partial<
	Record<
		Id,
		{
			field: string
			missingIsEmpty?: boolean
			message: string
		}
	>
>

export type ProtocolAdapter = {
	emptyResultHints?: EmptyResultHints<string>
	transformParams?: (
		op: OperationDef,
		params: Record<string, unknown>,
	) => Record<string, unknown>
	transformRequest?: (req: ProtocolRequest) => ProtocolRequest
	transformResponse?: (
		op: OperationDef,
		payload: unknown,
		response: Response,
	) => unknown
	// Value-level rewriting for readers (e.g. Bing's WCF `/Date(ms)/` to ISO),
	// after transformResponse. Lossy for callers that store upstream values
	// as they were sent: they turn it off with `normalize: false`.
	normalizeResponse?: (op: OperationDef, payload: unknown) => unknown
	transformError?: (
		op: OperationDef,
		status: number,
		payload: unknown,
		endpoint: string,
	) => TapUpstreamError | undefined
	classifyRetry?: (
		op: OperationDef,
		response: Response,
		bodyText: string,
	) => RetryClassification | undefined
	// A 2xx answer that reports a refusal in its body (DataForSEO's 40501):
	// `rejected` lets the host record the call as refused instead of applied.
	// Cost the body reports is billed and disclosed either way.
	classifyOutcome?: (
		op: OperationDef,
		response: Response,
		bodyText: string,
	) => 'rejected' | undefined
}

export type SiteAdapterSpec<TOpId extends string = string> = {
	emptyResultHints?: EmptyResultHints<TOpId>
	params?: Partial<
		Record<
			TOpId,
			(
				params: Record<string, unknown>,
				op: OperationDef,
			) => Record<string, unknown>
		>
	>
	request?: Partial<Record<TOpId, (req: ProtocolRequest) => ProtocolRequest>>
	response?: Partial<
		Record<
			TOpId,
			(payload: unknown, response: Response, op: OperationDef) => unknown
		>
	>
	error?: Partial<
		Record<
			TOpId,
			(
				status: number,
				payload: unknown,
				endpoint: string,
				op: OperationDef,
			) => TapUpstreamError
		>
	>
	fallback?: ProtocolAdapter
}

export function defineAdapter<TOpId extends string = string>(
	spec: SiteAdapterSpec<TOpId>,
): ProtocolAdapter {
	const adapter: ProtocolAdapter = {
		emptyResultHints: {
			...spec.fallback?.emptyResultHints,
			...spec.emptyResultHints,
		},
		transformParams(op, params) {
			const fn = spec.params?.[op.id as TOpId]
			const next = fn ? fn(params, op) : params
			return spec.fallback?.transformParams
				? spec.fallback.transformParams(op, next)
				: next
		},
		transformRequest(req) {
			const fn = spec.request?.[req.operation.id as TOpId]
			const next = fn ? fn(req) : req
			return spec.fallback?.transformRequest
				? spec.fallback.transformRequest(next)
				: next
		},
		transformResponse(op, payload, response) {
			const fn = spec.response?.[op.id as TOpId]
			const next = fn ? fn(payload, response, op) : payload
			return spec.fallback?.transformResponse
				? spec.fallback.transformResponse(op, next, response)
				: next
		},
	}
	if (spec.fallback?.normalizeResponse) {
		adapter.normalizeResponse = spec.fallback.normalizeResponse
	}
	if (spec.error || spec.fallback?.transformError) {
		adapter.transformError = (op, status, payload, endpoint) => {
			const fn = spec.error?.[op.id as TOpId]
			if (fn) return fn(status, payload, endpoint, op)
			return spec.fallback?.transformError?.(op, status, payload, endpoint)
		}
	}
	if (spec.fallback?.classifyRetry) {
		adapter.classifyRetry = (op, response, bodyText) =>
			spec.fallback?.classifyRetry?.(op, response, bodyText)
	}
	if (spec.fallback?.classifyOutcome) {
		adapter.classifyOutcome = (op, response, bodyText) =>
			spec.fallback?.classifyOutcome?.(op, response, bodyText)
	}
	return adapter
}

export function composeAdapters(
	first: ProtocolAdapter | undefined,
	second: ProtocolAdapter | undefined,
): ProtocolAdapter | undefined {
	if (!first) return second
	if (!second) return first
	return {
		emptyResultHints: { ...first.emptyResultHints, ...second.emptyResultHints },
		transformParams(op, params) {
			const p1 = first.transformParams
				? first.transformParams(op, params)
				: params
			return second.transformParams ? second.transformParams(op, p1) : p1
		},
		transformRequest(req) {
			const r1 = first.transformRequest ? first.transformRequest(req) : req
			return second.transformRequest ? second.transformRequest(r1) : r1
		},
		transformResponse(op, payload, response) {
			const res1 = first.transformResponse
				? first.transformResponse(op, payload, response)
				: payload
			return second.transformResponse
				? second.transformResponse(op, res1, response)
				: res1
		},
		normalizeResponse(op, payload) {
			const res1 = first.normalizeResponse
				? first.normalizeResponse(op, payload)
				: payload
			return second.normalizeResponse
				? second.normalizeResponse(op, res1)
				: res1
		},
		transformError(op, status, payload, endpoint) {
			return (
				second.transformError?.(op, status, payload, endpoint) ??
				first.transformError?.(op, status, payload, endpoint)
			)
		},
		classifyRetry(op, response, bodyText) {
			return (
				second.classifyRetry?.(op, response, bodyText) ??
				first.classifyRetry?.(op, response, bodyText)
			)
		},
		classifyOutcome(op, response, bodyText) {
			return (
				second.classifyOutcome?.(op, response, bodyText) ??
				first.classifyOutcome?.(op, response, bodyText)
			)
		},
	}
}

export type TapFetch = (
	input: string,
	init: RequestInit & {
		tapOperation?: OperationDef
		tapBody?: Record<string, unknown>
	},
) => Promise<Response>

export type SdkRuntimeOptions = {
	fetch: TapFetch
	baseUrl?: string
	provider?: string
	codecs?: CodecRegistry
	pins?: Readonly<Record<string, PinField>>
	callContext?: PinCallContext
	adapter?: ProtocolAdapter
	// false skips the adapters' normalizeResponse: values come back as the
	// upstream sent them (protocol envelopes are still unwrapped).
	normalize?: boolean
}

/** The parameter schema of an operation; generated sites build them on first use. */
export type OperationSchemas = (
	op: OperationDef,
) => StandardSchemaV1 | undefined

/** Optional custom parameter validator (used by the compact runtime interpreter). */
export type OperationParamValidator = (
	op: OperationDef,
	rawParams: unknown,
) => Record<string, unknown>

/** Optional OperationLens lookup (used by both `./execute` and App SDK clients). */
export type OperationLensResolver = (
	op: OperationDef,
) => OperationLens | undefined

export type SiteFetchOptions = {
	method?: OperationDef['method']
	// Arrays repeat the key; objects are sent as JSON.
	query?: Record<string, unknown>
	headers?: Record<string, string>
	// Sent as JSON.
	body?: unknown
}

/**
 * A request to a route of the site that no generated function covers. `path`
 * is relative to the site's base URL, or an absolute URL on one of its
 * origins. It runs through the same executor as the generated functions
 * (credentials, origin allow-list, adapters, the unified error), with no
 * parameter validation; GET and HEAD count as reads, every other method as a
 * write.
 */
export type SiteFetch = (
	path: string,
	options?: SiteFetchOptions,
) => Promise<unknown>

/**
 * The domain of a raw request (`call.raw`, the SDK's `$fetch`): its
 * `OperationRef` is `<site>/$raw`.
 */
export const RAW_DOMAIN = '$raw'

export function isRawOperation(op: Pick<OperationDef, 'domain'>): boolean {
	return op.domain === RAW_DOMAIN
}

export function createAuthedFetch(options: {
	auth: AuthMiddleware
	allowedOrigins: readonly string[]
	lib: string
	credentials: Readonly<Record<string, string>>
	options?: Readonly<Record<string, string>>
	baseFetch?: FetchLike
	redactor?: Redactor
	cache?: Map<string, string>
}): TapFetch {
	// Resource requests and the auth middleware's own requests (token
	// exchanges) share one transport that refuses redirects.
	const baseFetch = withoutRedirects(options.lib, options.baseFetch)
	const redactor = options.redactor ?? new Redactor()
	const cache = options.cache ?? new Map<string, string>()

	return async (input, init) => {
		const parsedUrl = new URL(input)
		if (!options.allowedOrigins.includes(parsedUrl.origin)) {
			throw new TapError({
				kind: 'OriginDenied',
				message: `Refused to send credentials to disallowed origin "${parsedUrl.origin}" for ${options.lib}.`,
				data: {
					lib: options.lib,
					origin: parsedUrl.origin,
					allowedOrigins: options.allowedOrigins,
				},
			})
		}
		const headers = new Headers(init.headers)
		const controller = new AbortController()
		await options.auth.apply({
			url: parsedUrl,
			headers,
			credentials: options.credentials,
			options: options.options ?? {},
			redactor,
			signal: init.signal ?? controller.signal,
			cache,
			fetch: baseFetch,
		})
		// `redirect: 'error'` is what we mean, but Workers only implement
		// 'follow' and 'manual'; refuse the redirect here instead, so
		// credentials never follow a Location header anywhere.
		return baseFetch(parsedUrl.toString(), {
			method: init.method,
			headers,
			body: init.body,
			signal: init.signal,
		})
	}
}

// The executor asks for JSON. A success declared or sniffed as JSON that
// does not parse, or an HTML page, is a malformed answer, never data: read
// as data it would look like an empty result. Other declared types (CSV an
// operation was asked for, even one starting with `[`) pass through as text;
// an empty body (204) is null. Error bodies are kept as text. Operations
// declared `text` return the text as is; `binary` ones a Blob.
async function parseResponseBody(
	lib: string,
	op: OperationDef,
	response: Response,
): Promise<unknown> {
	if (response.ok && op.response === 'binary') {
		const blob = await response.blob()
		const type = response.headers.get('content-type')
		return type && !blob.type ? blob.slice(0, blob.size, type) : blob
	}
	const contentType = response.headers.get('content-type') ?? ''
	const text = await response.text()
	if (response.ok && op.response === 'text') return text
	if (text.length === 0) return null
	const malformed = () =>
		malformedResponse(
			lib,
			op,
			response.status,
			`not JSON (${contentType || 'no content-type'}): ${text.slice(0, 200)}`,
		)
	// The declared media type decides; JSON is sniffed only when there is
	// none, or a generic one (text/plain, application/octet-stream).
	const mediaType = contentType.split(';')[0]!.trim().toLowerCase()
	const isJson = mediaType === 'application/json' || mediaType.endsWith('+json')
	const undeclared =
		mediaType === '' ||
		mediaType === 'text/plain' ||
		mediaType === 'application/octet-stream'
	if (
		isJson ||
		(undeclared && (text.startsWith('{') || text.startsWith('[')))
	) {
		try {
			return JSON.parse(text)
		} catch {
			if (response.ok) throw malformed()
			return text
		}
	}
	if (response.ok && mediaType === 'text/html') throw malformed()
	return text
}

export function createOperationExecutor(
	registry: OperationsRegistry,
	options: SdkRuntimeOptions,
	schemas?: OperationSchemas,
	validateParams?: OperationParamValidator,
	resolveLens?: OperationLensResolver,
): (
	op: OperationDef,
	rawParams?: unknown,
	explicitRawBody?: unknown,
) => Promise<unknown> {
	const baseUrl = options.baseUrl ?? registry.baseUrl
	const provider =
		options.provider ?? registry.lib.split('/')[0] ?? registry.lib
	const adapter = options.adapter
	// Unbound, for the same Workers reason as createAuthedFetch.
	const doFetch = options.fetch

	const send = async (
		op: OperationDef,
		built: BuiltLensRequest,
		effectiveBaseUrl: string,
		explicitRawBody: unknown,
	): Promise<Response> => {
		if (
			op.body?.kind === 'media' &&
			explicitRawBody === undefined &&
			!(op.body.optional && built.fields[op.body.param] === undefined)
		)
			return uploadMedia({
				lib: registry.lib,
				op,
				body: op.body,
				origin: new URL(effectiveBaseUrl).origin,
				resolvePath: built.resolvePath,
				query: built.query,
				headers: built.headers,
				fields: built.fields,
				fetch: doFetch,
			})
		let req: ProtocolRequest = {
			url: built.url,
			method: built.method,
			headers: built.headers,
			body: built.body,
			...(built.tapBody ? { tapBody: built.tapBody } : {}),
			operation: op,
		}
		if (adapter?.transformRequest) req = adapter.transformRequest(req)
		return doFetch(req.url, {
			method: req.method,
			headers: req.headers,
			body: req.body,
			tapOperation: op,
			...(req.tapBody ? { tapBody: req.tapBody } : {}),
		})
	}

	return async (
		op: OperationDef,
		rawParams?: unknown,
		explicitRawBody?: unknown,
	): Promise<unknown> => {
		const lens = resolveLens?.(op) ?? deriveIdentityLens(op)
		// Step 1: pin guard (blockedByPins + direct pin auto-injection / PinAmbiguous).
		const preparedParams = isRawOperation(op)
			? rawParams
			: prepareParamsWithPinGuard(
					registry.lib,
					op,
					lens,
					rawParams,
					options.codecs,
					options.pins,
					options.callContext,
				)
		// Step 2: spec2 parameter validation (errors use surface param names).
		const validated = validateParams
			? validateParams(op, preparedParams)
			: validateWithStandardSchema(op, schemas?.(op), preparedParams)
		// Step 3: unconditional codec decode + direct/template pin enforcement.
		const decoded = decodeParamsWithLens(op, lens, validated, options.codecs)
		if (!isRawOperation(op)) {
			enforcePinBindings(
				registry.lib,
				op,
				lens,
				decoded,
				options.codecs,
				options.pins,
				options.callContext,
			)
		}
		const transformedParams = adapter?.transformParams
			? adapter.transformParams(op, decoded)
			: decoded
		// An absolute `$fetch` URL names its origin; a base URL override does not
		// redirect it.
		const effectiveBaseUrl =
			isRawOperation(op) && op.baseUrl
				? op.baseUrl
				: (options.baseUrl ?? op.baseUrl ?? baseUrl)
		const built = buildRequestWithLens(
			effectiveBaseUrl,
			op,
			lens,
			transformedParams,
			explicitRawBody,
			options.codecs,
		)
		try {
			return await settle(
				op,
				lens,
				await send(op, built, effectiveBaseUrl, explicitRawBody),
			)
		} catch (error) {
			// Whoever raised it (adapter or executor), a failed write is judged
			// as one: its outcome is unknown, so it is never retryable.
			// Duck-typed: a site bundle may carry its own copy of the class.
			const upstream = error as Partial<TapUpstreamError> | undefined
			throw typeof upstream?.forEffect === 'function'
				? upstream.forEffect(op.effect)
				: error
		}
	}

	async function settle(
		op: OperationDef,
		lens: OperationLens,
		response: Response,
	): Promise<unknown> {
		const payload = await parseResponseBody(registry.lib, op, response)
		if (!response.ok) {
			if (adapter?.transformError) {
				const mapped = adapter.transformError(
					op,
					response.status,
					payload,
					`${op.method} ${op.path}`,
				)
				if (mapped) throw mapped
			}
			const envelope = Array.isArray(payload) ? payload[0] : payload
			// The message stays one line long; the whole answer is `data.body`.
			const detail = (
				typeof envelope === 'object' && envelope !== null && 'error' in envelope
					? JSON.stringify((envelope as Record<string, unknown>)['error'])
					: typeof payload === 'string'
						? payload
						: response.statusText
			).slice(0, 300)
			throw new TapUpstreamError({
				provider,
				lib: registry.lib,
				operationId: op.id,
				status: response.status,
				endpoint: `${op.method} ${op.path}`,
				message: `${registry.lib} ${op.method} ${op.path} failed (${response.status}): ${detail}`,
				effect: op.effect,
				body: payload,
			})
		}
		if (payload instanceof Blob) return payload

		const afterAdapter = adapter?.transformResponse
			? adapter.transformResponse(op, payload, response)
			: payload
		const afterLens = applyResponseLens(
			registry.lib,
			op,
			lens,
			afterAdapter,
			response.status,
		)
		return options.normalize !== false && adapter?.normalizeResponse
			? adapter.normalizeResponse(op, afterLens)
			: afterLens
	}
}

const FETCH_METHODS: readonly string[] = [
	'GET',
	'HEAD',
	'POST',
	'PUT',
	'PATCH',
	'DELETE',
]

// `{name}` is one segment, `{+name}` any; a trailing slash is optional.
// Only the path is matched: a site serves the same routes on every allowed
// origin (PostHog US and EU), and the executor enforces the origin allow-list.
function routePattern(baseUrl: string, template: string): RegExp {
	const basePath = new URL(baseUrl).pathname.replace(/\/$/, '')
	const full = `${basePath}${template}`.replace(/\/$/, '')
	const source = full
		.split(/(\{\+?[^}]+\})/)
		.map((part) =>
			part.startsWith('{+')
				? '.+'
				: part.startsWith('{')
					? '[^/]+'
					: part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
		)
		.join('')
	return new RegExp(`^${source}/?$`, 'i')
}

function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value)
	} catch {
		return value
	}
}

function appendQuery(path: string, query: Record<string, unknown>): string {
	const search = new URLSearchParams()
	for (const [name, value] of Object.entries(query)) {
		if (value === undefined) continue
		if (Array.isArray(value))
			for (const item of value) search.append(name, String(item))
		else if (typeof value === 'object' && value !== null)
			search.set(name, JSON.stringify(value))
		else search.set(name, String(value))
	}
	const qs = search.toString()
	if (!qs) return path
	return `${path}${path.includes('?') ? '&' : '?'}${qs}`
}

export function buildRawOperation(
	lib: string,
	defaultBaseUrl: string,
	billable: boolean,
	writeReads: ReadonlyArray<{ method: string; route: RegExp }>,
	input: string,
	options?: SiteFetchOptions,
): OperationDef {
	const method = options?.method ?? 'GET'
	if (!FETCH_METHODS.includes(method))
		throw new TapError({
			kind: 'InvalidParams',
			message: `${lib}/${RAW_DOMAIN} method must be one of ${FETCH_METHODS.join(', ')}, got "${String(method)}".`,
			data: { ref: `${lib}/${RAW_DOMAIN}`, path: 'method' },
		})
	// A fragment is never sent; dropping it keeps `query` in the request.
	let path = input.split('#')[0]!
	let baseUrl: string | undefined
	if (/^[a-z][a-z0-9+.-]*:/i.test(input)) {
		const url = new URL(input)
		baseUrl = url.origin
		path = `${url.pathname}${url.search}`
	} else if (!input.startsWith('/')) {
		throw new TapError({
			kind: 'InvalidParams',
			message: `${lib}/${RAW_DOMAIN} takes a path starting with "/" or an absolute URL, got "${input}".`,
			data: { ref: `${lib}/${RAW_DOMAIN}`, got: input },
		})
	}
	const headers = options?.headers ?? {}
	const targetUrl = new URL(
		`${(baseUrl ?? defaultBaseUrl).replace(/\/$/, '')}${path}`,
	)
	const sent = targetUrl.pathname
	const decoded = safeDecode(sent)
	const isDeclaredWrite = writeReads.some(
		(w) => w.method === method && (w.route.test(sent) || w.route.test(decoded)),
	)
	const read = (method === 'GET' || method === 'HEAD') && !isDeclaredWrite
	return {
		id: `${lib}/${RAW_DOMAIN}`,
		domain: RAW_DOMAIN,
		fn: 'raw',
		method,
		path: appendQuery(path, options?.query ?? {}),
		...(baseUrl ? { baseUrl } : {}),
		effect: read ? 'read' : 'write',
		billable,
		params: Object.keys(headers).map((name) => ({
			name,
			in: 'header' as const,
			required: true,
		})),
	}
}

export function createSiteFetch(
	registry: OperationsRegistry,
	execute: (
		op: OperationDef,
		rawParams?: unknown,
		explicitRawBody?: unknown,
	) => Promise<unknown>,
): SiteFetch {
	// A site that bills any operation may bill an unlisted route too.
	let billable: boolean | undefined
	// GET and HEAD read, except on a route the registry declares a write
	// (PostHog's OAuth authorize, 2FA setup).
	let writeReads: { method: string; route: RegExp }[] | undefined
	return async (input, options) => {
		writeReads ??= registry.operations
			.filter(
				(op) =>
					(op.method === 'GET' || op.method === 'HEAD') &&
					op.effect === 'write',
			)
			.map((op) => ({
				method: op.method,
				route: routePattern(op.baseUrl ?? registry.baseUrl, op.path),
			}))
		const op = buildRawOperation(
			registry.lib,
			registry.baseUrl,
			(billable ??= registry.operations.some((entry) => entry.billable)),
			writeReads,
			input,
			options,
		)
		return execute(op, options?.headers ?? {}, options?.body)
	}
}
