// Tap's failures on the wire: a `TapError` kind (`PathDenied`) becomes an
// UPPER_SNAKE code (`PATH_DENIED`) with its first suggestion as the hint,
// every text redacted before it leaves the host.
import type { Redactor } from '@celados/tap-core'

import { ReplError } from '@celados/argc-repl'
import { isTapError } from '@celados/tap-core'

import { budgetErrorData } from '../error-budget.ts'

/** `AccountNotConfigured` → `ACCOUNT_NOT_CONFIGURED`. */
export function errorCode(kind: string): string {
	return kind
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
		.toUpperCase()
}

export function describeTapError(
	cause: unknown,
	redactor: Redactor,
): ReplError | undefined {
	if (cause instanceof ReplError) return cause
	if (isTapError(cause)) {
		const rec = cause.toRecord()
		const suggestions = rec.suggestions?.map((s) => redactor.redactString(s))
		// The OperationRef the failure belongs to: without a hint of its
		// own, the reply points at its contract (`host.docHint`).
		const ref = rec.data?.['ref']
		return new ReplError(
			errorCode(rec.kind),
			redactor.redactString(rec.message),
			{
				...(typeof ref === 'string' ? { ref } : {}),
				...(suggestions?.length ? { hint: suggestions.join('\n') } : {}),
				...(rec.retryable ? { retryable: true } : {}),
				...(rec.data !== undefined
					? { data: budgetErrorData(redactor.redactValue(rec.data)) }
					: {}),
			},
		)
	}
	// A filesystem errno (`ENOENT`, `EISDIR`, `EEXIST`) keeps its code and
	// message instead of an opaque HOST_ERROR.
	// Node's own checks name theirs `ERR_FS_EISDIR`: the errno is the tail.
	const code = (cause as { code?: unknown } | undefined)?.code
	const errno =
		typeof code === 'string'
			? /^(?:ERR_FS_)?(E[A-Z]+)$/.exec(code)?.[1]
			: undefined
	if (cause instanceof Error && errno)
		return new ReplError(errno, redactor.redactString(cause.message))
	return undefined
}
