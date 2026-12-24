import { TapError } from './errors.ts'
import { type OperationDef, peekCommand } from './manifest.ts'

/** Minimal structural subset of Standard Schema v1 (zero runtime dependencies). */
export type StandardSchemaPathSegment =
	| PropertyKey
	| { readonly key: PropertyKey }

export type StandardSchemaIssue = {
	readonly message: string
	readonly path?: readonly StandardSchemaPathSegment[]
	// Valibot / rich-validator optional fields preserved when present:
	readonly type?: string
	readonly received?: unknown
	readonly expected?: unknown
	readonly input?: unknown
}

export type StandardSchemaResult<Output = unknown> =
	| { readonly value: Output; readonly issues?: undefined }
	| { readonly issues: readonly StandardSchemaIssue[] }

export type StandardSchemaV1<Input = unknown, Output = Input> = {
	readonly '~standard': {
		readonly version: 1
		readonly vendor: string
		readonly validate: (
			value: unknown,
		) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>
	}
}

export function formatIssuePath(
	path: readonly StandardSchemaPathSegment[] | undefined,
): string {
	if (!path || path.length === 0) return '(root)'
	return path
		.map((item, idx) => {
			const key =
				typeof item === 'object' && item !== null && 'key' in item
					? item.key
					: item
			if (typeof key === 'number') return `[${key}]`
			return idx === 0 ? String(key) : `.${String(key)}`
		})
		.join('')
}

function levenshtein(a: string, b: string): number {
	const m = a.length
	const n = b.length
	const dp: number[][] = Array.from({ length: m + 1 }, () =>
		Array<number>(n + 1).fill(0),
	)
	for (let i = 0; i <= m; i++) dp[i]![0] = i
	for (let j = 0; j <= n; j++) dp[0]![j] = j
	for (let i = 1; i <= m; i++) {
		for (let j = 1; j <= n; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1
			dp[i]![j] = Math.min(
				dp[i - 1]![j]! + 1,
				dp[i]![j - 1]! + 1,
				dp[i - 1]![j - 1]! + cost,
			)
		}
	}
	return dp[m]![n]!
}

export function suggestParamName(
	unknownKey: string,
	knownKeys: readonly string[],
): string | undefined {
	let best: string | undefined
	let bestDist = Infinity
	for (const known of knownKeys) {
		const dist = levenshtein(unknownKey.toLowerCase(), known.toLowerCase())
		if (dist < bestDist && dist <= Math.max(2, Math.floor(known.length / 2))) {
			best = known
			bestDist = dist
		}
	}
	return best
}

export type ValidationIssueRecord = {
	readonly path: readonly (string | number)[]
	readonly message: string
	readonly expected?: string
	readonly got?: unknown
	readonly unknownKey?: string
}

export function buildInvalidParamsError(
	op: Pick<OperationDef, 'id' | 'params'>,
	issues: readonly ValidationIssueRecord[],
): TapError {
	const first = issues[0]!
	const path = formatIssuePath(first.path)
	const suggestions: string[] = []

	// A misspelled key fails twice: the required name is missing (reported
	// first) and the typo is unknown. Every unknown key gets a did-you-mean.
	const knownNames = op.params.map((p) => p.name)
	const unknownKeys = issues
		.map((issue) => issue.unknownKey)
		.filter((k): k is string => typeof k === 'string' && k.length > 0)
	for (const badKey of unknownKeys) {
		const match = suggestParamName(badKey, knownNames)
		if (match)
			suggestions.push(`Did you mean "${match}" instead of "${badKey}"?`)
	}
	if (
		unknownKeys.length > 0 &&
		suggestions.length === 0 &&
		knownNames.length > 0
	) {
		suggestions.push(
			`Allowed parameters: ${knownNames.slice(0, 12).join(', ')}`,
		)
	}

	// The contract to correct the call against: the same command the guide
	// promises.
	suggestions.push(`Check the params: ${peekCommand(op.id)}`)

	const expected =
		typeof first.expected === 'string' && first.expected.length > 160
			? `${first.expected.slice(0, 150)}...`
			: first.expected

	return new TapError({
		kind: 'InvalidParams',
		message: `Invalid parameter at "${path}" for ${op.id}: ${first.message}`,
		suggestions,
		data: {
			ref: op.id,
			path,
			got: first.got,
			expected,
		},
	})
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
	return (
		typeof value === 'object' &&
		value !== null &&
		'then' in value &&
		typeof (value as { then?: unknown }).then === 'function'
	)
}

function normalizePath(
	path: readonly StandardSchemaPathSegment[] | undefined,
): (string | number)[] {
	if (!path) return []
	return path.map((seg) => {
		const key =
			typeof seg === 'object' && seg !== null && 'key' in seg ? seg.key : seg
		return typeof key === 'number' ? key : String(key)
	})
}

export function validateWithStandardSchema(
	op: OperationDef,
	schema: StandardSchemaV1 | undefined,
	rawParams: unknown,
): Record<string, unknown> {
	const input = rawParams === undefined || rawParams === null ? {} : rawParams
	if (!schema) {
		if (typeof input !== 'object' || Array.isArray(input)) {
			throw new TapError({
				kind: 'InvalidParams',
				message: `${op.id} expects a parameter object.`,
				suggestions: [`Check the params: ${peekCommand(op.id)}`],
				data: { ref: op.id, got: typeof rawParams, expected: 'object' },
			})
		}
		return input as Record<string, unknown>
	}

	const result = schema['~standard'].validate(input)
	if (isThenable(result)) {
		throw new TapError({
			kind: 'ExecutionError',
			message: `Async Standard Schema is not supported for parameter validation of ${op.id}.`,
			data: { ref: op.id },
		})
	}
	if (!result.issues) {
		return (result.value ?? {}) as Record<string, unknown>
	}

	const records: ValidationIssueRecord[] = result.issues.map((issue) => {
		const isUnknownKey =
			issue.type === 'strict_object' &&
			issue.expected === 'never' &&
			typeof issue.received === 'string' &&
			issue.received !== 'undefined'
		return {
			path: normalizePath(issue.path),
			message: issue.message,
			...(typeof issue.expected === 'string'
				? { expected: issue.expected }
				: {}),
			got: issue.input,
			...(isUnknownKey
				? { unknownKey: (issue.received as string).replace(/^"|"$/g, '') }
				: {}),
		}
	})
	throw buildInvalidParamsError(op, records)
}
