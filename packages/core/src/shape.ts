import type { OperationDef } from './manifest.ts'

import { TapError } from './errors.ts'

// An answer that is not what the operation returns. Retryable: an upstream
// that sends an HTML page or a cut-off body instead of its JSON usually
// recovers. Never read such an answer as data: as data it looks empty.
export function malformedResponse(
	lib: string,
	op: OperationDef,
	status: number,
	detail: string,
): TapError {
	return new TapError({
		kind: 'MalformedResponse',
		message: `${lib} ${op.method} ${op.path} answered ${status} with a malformed body: ${detail.slice(0, 300)}`,
		retryable: true,
		data: {
			lib,
			operationId: op.id,
			status,
			endpoint: `${op.method} ${op.path}`,
		},
	})
}

// A list answer whose list field the API omits when it is empty (Google's
// `rows`): a JSON object whose `field` is absent (→ []) or a list. Anything
// else is malformed, not "no rows".
export function withListField(
	lib: string,
	op: OperationDef,
	payload: unknown,
	field: string,
): unknown {
	if (
		typeof payload !== 'object' ||
		payload === null ||
		Array.isArray(payload)
	) {
		throw malformedResponse(
			lib,
			op,
			200,
			`expected a JSON object, got ${JSON.stringify(payload)}`,
		)
	}
	const value = (payload as Record<string, unknown>)[field]
	if (value === undefined)
		return { ...(payload as Record<string, unknown>), [field]: [] }
	if (!Array.isArray(value)) {
		throw malformedResponse(
			lib,
			op,
			200,
			`expected \`${field}\` to be a list, got ${JSON.stringify(value)}`,
		)
	}
	return payload
}

// An answer wrapped in an envelope key (Bing's WCF `{ d: ... }`): the value
// under `key`, which must be a list when the operation answers a list
// (`responseList`). `{ d: [] }` is an empty list; a bare list, a missing key
// or a non-list `d` is malformed. An empty body (null) is a void answer,
// except where a list was due.
export function unwrapEnvelope(
	lib: string,
	op: OperationDef,
	payload: unknown,
	key: string,
	status = 200,
): unknown {
	if (payload === null && !op.responseList) return null
	if (
		typeof payload !== 'object' ||
		payload === null ||
		Array.isArray(payload) ||
		!(key in payload)
	) {
		throw malformedResponse(
			lib,
			op,
			status,
			`expected a { ${key} } envelope, got ${JSON.stringify(payload)}`,
		)
	}
	const value = (payload as Record<string, unknown>)[key]
	if (op.responseList && !Array.isArray(value)) {
		throw malformedResponse(
			lib,
			op,
			status,
			`expected \`${key}\` to be a list, got ${JSON.stringify(value)}`,
		)
	}
	return value
}
