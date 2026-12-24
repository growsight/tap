// RFC 4180 CSV for `file(path)`: a resumable record parser (fed window by
// window by `stream('csv')`, or once by `read('csv')`) and the encoder of
// `write(rows, { format: 'csv' })`. The first record is the header; every
// later record becomes an object keyed by it.
import { TapError } from '@celados/tap-core'

type CsvParser = {
	/** Records completed by `chunk`; a record cut by the window waits for the next one. */
	push(chunk: string): string[][]
	/** The record left at end of input. */
	end(): string[][]
}

/** UTF-8 bytes of one UTF-16 code unit (a surrogate pair is 2 + 2). */
function utf8Bytes(code: number): number {
	return code < 0x80
		? 1
		: code < 0x800 || (code >= 0xd800 && code < 0xe000)
			? 2
			: 3
}

/**
 * `maxRecordBytes`: the raw UTF-8 size (quotes included, line break not) a
 * record may reach, finished or not; `tooLarge` is called past it.
 */
export function createCsvParser(
	limit:
		| { maxRecordBytes: number; tooLarge: () => never }
		| undefined = undefined,
): CsvParser {
	let field = ''
	let row: string[] = []
	let quoted = false
	// After a closing quote: `"` is an escaped quote, anything else ends it.
	let quoteSeen = false
	let started = false
	let recordBytes = 0

	const finishRow = (out: string[][]) => {
		row.push(field)
		out.push(row)
		row = []
		field = ''
		started = false
		recordBytes = 0
	}

	const feed = (chunk: string, out: string[][]) => {
		for (let i = 0; i < chunk.length; i++) {
			const c = chunk[i]!
			// A line break inside quotes is data; outside (also right after a
			// closing quote) it ends the record and is not counted.
			const data = (quoted && !quoteSeen) || (c !== '\n' && c !== '\r')
			if (data && limit) {
				recordBytes += utf8Bytes(c.charCodeAt(0))
				if (recordBytes > limit.maxRecordBytes) limit.tooLarge()
			}
			if (quoteSeen) {
				quoteSeen = false
				if (c === '"') {
					field += '"'
					continue
				}
				quoted = false
			}
			if (quoted) {
				if (c === '"') quoteSeen = true
				else field += c
				continue
			}
			if (c === '"' && field === '') {
				quoted = true
				started = true
			} else if (c === ',') {
				row.push(field)
				field = ''
				started = true
			} else if (c === '\n') {
				if (started || field !== '' || row.length) finishRow(out)
			} else if (c === '\r') {
				// CRLF: the `\n` ends the record.
			} else {
				field += c
				started = true
			}
		}
	}

	return {
		push(chunk) {
			const out: string[][] = []
			feed(chunk, out)
			return out
		},
		end() {
			const out: string[][] = []
			if (quoteSeen) {
				quoteSeen = false
				quoted = false
			}
			if (started || field !== '' || row.length) finishRow(out)
			return out
		},
	}
}

/** Header row → keys; every later record → an object (missing cells are ''). */
export function csvObjects(
	header: readonly string[],
	records: readonly string[][],
): Record<string, string>[] {
	return records.map((record) => {
		const out: Record<string, string> = {}
		for (const [i, key] of header.entries()) out[key] = record[i] ?? ''
		return out
	})
}

export function parseCsv(text: string): Record<string, string>[] {
	const parser = createCsvParser()
	const records = [...parser.push(text), ...parser.end()]
	const [header, ...rows] = records
	return header ? csvObjects(header, rows) : []
}

function cell(value: unknown): string {
	if (value === undefined || value === null) return ''
	const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
	return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** A record of cells; an empty one is `""`, not a blank line the parser skips. */
function record(cells: readonly string[]): string {
	const line = cells.join(',')
	return line === '' && cells.length ? '""' : line
}

/**
 * Rows as CSV text. `columns` continues an existing file: no header, cells
 * in its column order, and a key it has no column for is refused (it would
 * otherwise land under another column's header).
 */
export function encodeCsv(
	rows: readonly unknown[],
	columns: readonly string[] | undefined = undefined,
): string {
	const objects = rows.map((row) =>
		row !== null && typeof row === 'object' && !Array.isArray(row)
			? (row as Record<string, unknown>)
			: { value: row },
	)
	const keys: string[] = columns ? [...columns] : []
	const seen = new Set<string>(keys)
	for (const row of objects)
		for (const key of Object.keys(row))
			if (!seen.has(key)) {
				if (columns)
					throw new TapError({
						kind: 'InvalidParams',
						message: `append(): column "${key}" is not in the CSV header (${columns.join(', ')}).`,
						suggestions: [
							'Append rows with the existing columns, or write() the file again with the new header.',
						],
					})
				seen.add(key)
				keys.push(key)
			}
	const lines = objects.map((row) => record(keys.map((key) => cell(row[key]))))
	if (!columns && keys.length) lines.unshift(record(keys.map(cell)))
	return lines.length ? `${lines.join('\r\n')}\r\n` : ''
}
