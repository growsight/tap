// Contract: a CSV record's size is its raw UTF-8 bytes, quotes and quoted
// line breaks included, the record's own line break (LF or CRLF) excluded.
import { describe, expect, test } from 'bun:test'

import { createCsvParser } from '../src/repl/csv.ts'

const MAX = 4 * 1024 * 1024

function push(text: string) {
	const parser = createCsvParser({
		maxRecordBytes: MAX,
		tooLarge: () => {
			throw new Error('too large')
		},
	})
	return () => [...parser.push(text), ...parser.end()]
}

describe('createCsvParser record limit', () => {
	test('a quoted line break counts; the CRLF after the closing quote does not', () => {
		// 4,194,301 + 2 quoted LFs + 2 quotes = 4,194,305 bytes.
		const over = `"${'a'.repeat(MAX - 3)}\n\n"`
		expect(Buffer.byteLength(over)).toBe(MAX + 1)
		expect(push(`${over}\r\n`)).toThrow('too large')
		// 4,194,302 + 2 quotes = exactly 4,194,304 bytes.
		const edge = `"${'a'.repeat(MAX - 2)}"`
		expect(Buffer.byteLength(edge)).toBe(MAX)
		expect(push(`${edge}\r\n`)()).toHaveLength(1)
		expect(push(`${edge}\n`)()).toHaveLength(1)
	})

	test('multi-byte characters count by UTF-8 bytes', () => {
		// 1,398,102 × 3 bytes = 4,194,306 bytes, under MAX code units.
		expect(push(`${'中'.repeat(1_398_102)}\n`)).toThrow('too large')
		expect(push(`${'中'.repeat(1_398_101)}\n`)()).toHaveLength(1)
	})
})
