// The base every tap command shares: valibot inputs, `TapError` kinds as
// UPPER_SNAKE domain codes, and follow-up hints as `$tap.notices`.
import type { RuntimeIO } from '@celados/argc'

import { defineBase, domainError } from '@celados/argc'
import { isTapError } from '@celados/tap-core'
import { toJsonSchema } from '@valibot/to-json-schema'
import * as v from 'valibot'

import { errorCode } from '../repl/errors.ts'

type HintLine = string | false | undefined

export const base = defineBase({
	jsonSchema: (schema) =>
		toJsonSchema(schema as v.GenericSchema, { errorMode: 'ignore' }) as Record<
			string,
			unknown
		>,
	mapError: (err) =>
		isTapError(err)
			? domainError(errorCode(err.kind), err.message, {
					...(err.suggestions.length
						? { hint: err.suggestions.join('\n') }
						: {}),
					...(err.retryable ? { retryable: true } : {}),
					...(err.data !== undefined ? { data: err.data } : {}),
				})
			: undefined,
})

/** The result, with each applicable follow-up line as a `$tap.notices` entry. */
export function reply<T>(
	io: RuntimeIO,
	payload: T,
	lines: readonly HintLine[],
) {
	for (const line of lines)
		if (line) io.notice(line, { once: `hint:${hash(line)}` })
	return payload
}

function hash(text: string) {
	let h = 0
	for (const c of text) h = (Math.imul(h, 31) + c.codePointAt(0)!) | 0
	return (h >>> 0).toString(36)
}
