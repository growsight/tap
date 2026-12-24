export const TAP_ERROR_BRAND = Symbol.for('celados.tap.error')
const TAP_ERROR_INSTANCE = Symbol.for('@celados/tap-core/TapError')
const TAP_UPSTREAM_ERROR_INSTANCE = Symbol.for(
	'@celados/tap-core/TapUpstreamError',
)
const PARTIAL_FAILURE_ERROR_INSTANCE = Symbol.for(
	'@celados/tap-core/PartialFailureError',
)

export type TapErrorKind =
	| 'InvalidParams'
	| 'CallLimitExceeded'
	| 'AccountNotConfigured'
	| 'OriginDenied'
	| 'PinDenied'
	| 'PinAmbiguous'
	| 'PinRawDenied'
	| 'WriteDenied'
	| 'UnknownOperation'
	| 'SiteNotInProject'
	| 'ProjectNotFound'
	| 'ProjectInvalid'
	| 'ConfigNotFound'
	| 'ConfigInvalid'
	| 'SiteAbiIncompatible'
	| 'UpstreamApiError'
	| 'MalformedResponse'
	| 'PartialFailure'
	| 'ReplBusy'
	| 'ReplExpired'
	| 'PathDenied'
	| 'LintDenied'
	| 'SnapshotTooLarge'
	| 'OutputLimitExceeded'
	| 'ExecutionTimeout'
	| 'ExecutionError'

export type TapErrorRecord = {
	kind: TapErrorKind
	message: string
	suggestions?: readonly string[]
	retryable?: boolean
	data?: Readonly<Record<string, unknown>>
}

export type TapErrorLike = Error & {
	readonly [TAP_ERROR_BRAND]: true
	readonly kind: TapErrorKind
	readonly suggestions: readonly string[]
	readonly retryable: boolean
	readonly data: Readonly<Record<string, unknown>> | undefined
	toRecord: () => TapErrorRecord
}

function hasCoreTapErrorShape(value: unknown, brand: symbol): boolean {
	if (typeof value !== 'object' || value === null) return false
	const obj = value as Record<PropertyKey, unknown>
	return (
		obj[brand] === true &&
		typeof obj['kind'] === 'string' &&
		typeof obj['message'] === 'string' &&
		typeof obj['toRecord'] === 'function'
	)
}

export function isTapError(err: unknown): err is TapErrorLike {
	return hasCoreTapErrorShape(err, TAP_ERROR_BRAND)
}

export class TapError extends Error implements TapErrorLike {
	declare readonly [TAP_ERROR_BRAND]: true
	declare readonly [TAP_ERROR_INSTANCE]: true
	readonly kind: TapErrorKind
	readonly suggestions: readonly string[]
	readonly retryable: boolean
	readonly data: Readonly<Record<string, unknown>> | undefined

	static [Symbol.hasInstance](value: unknown): boolean {
		if (this !== TapError) {
			return Function.prototype[Symbol.hasInstance].call(this, value)
		}
		return hasCoreTapErrorShape(value, TAP_ERROR_INSTANCE)
	}

	constructor(record: TapErrorRecord) {
		super(record.message)
		this.name = 'TapError'
		this.kind = record.kind
		this.suggestions = record.suggestions ?? []
		this.retryable = record.retryable ?? false
		this.data = record.data
	}

	toRecord(): TapErrorRecord {
		const out: TapErrorRecord = {
			kind: this.kind,
			message: this.message,
		}
		if (this.suggestions.length > 0) out.suggestions = this.suggestions
		if (this.retryable) out.retryable = true
		if (this.data !== undefined) out.data = this.data
		return out
	}
}

export type UpstreamErrorOptions = {
	provider: string
	lib: string
	operationId?: string
	// The HTTP status of the answer; 0 when none arrived or it was unreadable.
	status: number
	// A provider's own result code inside a 2xx or error body (DataForSEO's
	// 40501, Graph's 190), kept apart from the HTTP status: it never decides
	// retryability by its magnitude.
	code?: number | string
	endpoint: string
	message: string
	retryable?: boolean
	// A write whose answer was a 5xx or never arrived may have been applied:
	// it is never retryable, whatever the provider says.
	effect?: 'read' | 'write'
	suggestions?: readonly string[]
	body?: unknown
}

// A write is only safe to resend when the upstream confirmed it refused it
// before applying (429); any other failure leaves its outcome unknown.
function upstreamRetryable(options: UpstreamErrorOptions): boolean {
	const status = options.status
	const retryable = options.retryable ?? (status === 429 || status >= 500)
	if (!retryable) return false
	return options.effect !== 'write' || status === 429
}

export class TapUpstreamError extends TapError {
	declare readonly [TAP_UPSTREAM_ERROR_INSTANCE]: true
	readonly provider: string
	readonly lib: string
	readonly status: number
	readonly code: number | string | undefined
	readonly endpoint: string
	readonly body: unknown
	readonly options: UpstreamErrorOptions

	static override [Symbol.hasInstance](value: unknown): boolean {
		if (this !== TapUpstreamError) {
			return Function.prototype[Symbol.hasInstance].call(this, value)
		}
		return (
			hasCoreTapErrorShape(value, TAP_UPSTREAM_ERROR_INSTANCE) &&
			typeof (value as Record<string, unknown>)['forEffect'] === 'function'
		)
	}

	constructor(options: UpstreamErrorOptions) {
		const retryable = upstreamRetryable(options)
		const data: Record<string, unknown> = {
			provider: options.provider,
			lib: options.lib,
			status: options.status,
			endpoint: options.endpoint,
		}
		if (options.code !== undefined) data['code'] = options.code
		if (options.operationId !== undefined)
			data['operationId'] = options.operationId
		if (options.body !== undefined) data['body'] = options.body
		const suggestions = [...(options.suggestions ?? [])]
		if (
			options.effect === 'write' &&
			(options.status === 0 || options.status >= 500)
		)
			suggestions.push(
				'The write may have been applied: read the remote state before sending it again.',
			)
		super({
			kind: 'UpstreamApiError',
			message: options.message,
			retryable,
			...(suggestions.length ? { suggestions } : {}),
			data,
		})
		this.name = 'TapUpstreamError'
		this.provider = options.provider
		this.lib = options.lib
		this.status = options.status
		this.code = options.code
		this.endpoint = options.endpoint
		this.body = options.body
		this.options = options
	}

	/** The same failure, judged for an operation of the given effect. */
	forEffect(effect: 'read' | 'write'): TapUpstreamError {
		if (this.options.effect === effect) return this
		return new TapUpstreamError({ ...this.options, effect })
	}
}

export type PartialFailureItem = {
	index: number
	code: number | string
	message: string
	item?: unknown
}

export class PartialFailureError<T = unknown> extends TapError {
	declare readonly [PARTIAL_FAILURE_ERROR_INSTANCE]: true
	readonly results: readonly T[]
	readonly failures: readonly PartialFailureItem[]

	static override [Symbol.hasInstance](value: unknown): boolean {
		if (this !== PartialFailureError) {
			return Function.prototype[Symbol.hasInstance].call(this, value)
		}
		return (
			hasCoreTapErrorShape(value, PARTIAL_FAILURE_ERROR_INSTANCE) &&
			Array.isArray((value as Record<string, unknown>)['results']) &&
			Array.isArray((value as Record<string, unknown>)['failures'])
		)
	}

	constructor(options: {
		message: string
		results: readonly T[]
		failures: readonly PartialFailureItem[]
	}) {
		super({
			kind: 'PartialFailure',
			message: options.message,
			retryable: false,
			data: {
				succeededCount: options.results.length,
				failedCount: options.failures.length,
				results: options.results,
				failures: options.failures,
			},
		})
		this.name = 'PartialFailureError'
		this.results = options.results
		this.failures = options.failures
	}
}

// Non-enumerable prototype brands: `{ ...err }` and `Object.assign({}, err)`
// never copy them, while real instances across module copies inherit them.
Object.defineProperty(TapError.prototype, TAP_ERROR_BRAND, {
	value: true,
	enumerable: false,
})
Object.defineProperty(TapError.prototype, TAP_ERROR_INSTANCE, {
	value: true,
	enumerable: false,
})
Object.defineProperty(TapUpstreamError.prototype, TAP_UPSTREAM_ERROR_INSTANCE, {
	value: true,
	enumerable: false,
})
Object.defineProperty(
	PartialFailureError.prototype,
	PARTIAL_FAILURE_ERROR_INSTANCE,
	{
		value: true,
		enumerable: false,
	},
)
