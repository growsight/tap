// The host side of the guest's `TapFile` (`file(path)`): whole-file reads and
// writes over fsGuard (confined to the working directory, written bytes
// redacted, every write a `$tap.effects` receipt), and `stream()` cursors.
//
// A stream never holds a file descriptor between host calls: each
// `stream.next` opens the file, reads one bounded window (256 KiB) at the
// cursor's offset and closes it, so `break`, a throw, an interrupted turn or
// the end of the turn can never leak one. The cursor (offset, decoder,
// partial record) lives in the turn (`TapTurn.streams`): it closes on
// `return()`, is dropped when the turn's signal aborts, and is unknown to any
// later turn.
import { ReplError } from '@celados/argc-repl'
import { TapError } from '@celados/tap-core'
import { randomUUID } from 'node:crypto'
import {
	closeSync,
	fstatSync,
	constants as fsConstants,
	openSync,
	readSync,
} from 'node:fs'

import type { TapTurn } from './turn.ts'

import { isFileMarker } from '../transfer.ts'
import { createCsvParser, csvObjects, encodeCsv, parseCsv } from './csv.ts'

/** Bytes one `stream.next` reads from disk. */
const STREAM_WINDOW = 256 * 1024
/** A single line or CSV record larger than this fails the stream. */
const MAX_RECORD = 4 * 1024 * 1024
const DEFAULT_BATCH = 200
const MAX_BATCH = 10_000

type StreamKind = 'lines' | 'csv' | 'bytes'

type Cursor = {
	path: string
	identity: string
	kind: StreamKind
	offset: number
	chunkBytes: number
	decoder: TextDecoder
	rest: string
	csv?: ReturnType<typeof createCsvParser>
	header?: string[]
	batchSize: number
	/** Records past the last whole batch, sent with the next window. */
	carry: unknown[]
	done: boolean
}

/** Open stream cursors of one turn. */
export type StreamCursors = Map<string, Cursor>

type EntryType = 'file' | 'directory' | 'symlink' | 'other'

function typeOf(kind: {
	isFile: boolean
	isDirectory: boolean
	isSymbolicLink: boolean
}): EntryType {
	if (kind.isSymbolicLink) return 'symlink'
	if (kind.isFile) return 'file'
	if (kind.isDirectory) return 'directory'
	return 'other'
}

function invalid(message: string): TapError {
	return new TapError({ kind: 'InvalidParams', message })
}

function pathArg(path: unknown): string {
	if (typeof path !== 'string' || !path)
		throw invalid('file(path) needs a path inside the working directory.')
	return path
}

function optionsArg(options: unknown): Record<string, unknown> {
	return typeof options === 'object' && options !== null
		? (options as Record<string, unknown>)
		: {}
}

function bytesOf(data: unknown): Uint8Array | undefined {
	if (data instanceof Uint8Array) return data
	if (ArrayBuffer.isView(data))
		return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
	if (data instanceof ArrayBuffer) return new Uint8Array(data)
	return undefined
}

/** Rows written to a `.csv` path default to CSV, never JSON. */
function formatOf(path: string, format: unknown): unknown {
	return format ?? (path.toLowerCase().endsWith('.csv') ? 'csv' : undefined)
}

/** `write(data, { format })`: text as is, bytes as is, other values as JSON or CSV. */
function encodeWrite(data: unknown, format: unknown): string | Uint8Array {
	const bytes = bytesOf(data)
	if (bytes) return bytes
	if (format === 'csv') {
		if (!Array.isArray(data))
			throw invalid("write(rows, { format: 'csv' }) takes an array of rows.")
		return encodeCsv(data)
	}
	if (format === 'json') return `${JSON.stringify(data, null, 2)}\n`
	if (format === 'text' || typeof data === 'string') return String(data)
	if (format !== undefined)
		throw invalid(`Unknown write format "${String(format)}": text, json, csv.`)
	return `${JSON.stringify(data, null, 2)}\n`
}

/**
 * `append(data, { format })`: text as is, values as JSON lines or CSV rows
 * (`columns`: the header of the CSV file appended to, if it has one).
 */
function encodeAppend(
	data: unknown,
	format: unknown,
	columns: () => readonly string[] | undefined,
): string | Uint8Array {
	const bytes = bytesOf(data)
	if (bytes) return bytes
	const rows = Array.isArray(data) ? data : [data]
	if (format === 'csv') return encodeCsv(rows, columns())
	if (format === 'text' || (format === undefined && typeof data === 'string'))
		return String(data)
	if (format !== undefined && format !== 'jsonl')
		throw invalid(
			`Unknown append format "${String(format)}": text, jsonl, csv.`,
		)
	return rows.map((row) => `${JSON.stringify(row)}\n`).join('')
}

/** `read(as)`: the whole file as text, JSON, CSV rows or bytes. */
function readAs(turn: TapTurn, path: string, as: unknown): unknown {
	const kind = as ?? 'text'
	if (kind === 'bytes')
		return new Uint8Array(turn.fsGuard.readFileSync(path) as Uint8Array)
	if (kind !== 'text' && kind !== 'json' && kind !== 'csv')
		throw invalid(
			`Unknown read format "${String(as)}": text, json, csv, bytes.`,
		)
	const text = turn.fsGuard.readFileSync(path, 'utf8') as string
	if (kind === 'text') return text
	if (kind === 'csv') return parseCsv(text)
	try {
		return JSON.parse(text) as unknown
	} catch (cause) {
		throw invalid(
			`file("${path}").read('json'): not JSON (${(cause as Error).message}).`,
		)
	}
}

/** The async `TapFile` methods (`__async('file.<op>', path, …)`). */
export function fileOperation(
	turn: TapTurn,
	op: string,
	args: readonly unknown[],
): unknown {
	const path = pathArg(args[0])
	const { fsGuard } = turn
	switch (op) {
		case 'file.read':
			return readAs(turn, path, args[1])
		case 'file.write': {
			const options = optionsArg(args[2])
			if (isFileMarker(args[1])) {
				if (options['format'] !== undefined) {
					throw invalid(
						'file(path).write(tapFile) copies bytes directly on disk and does not take a format option.',
					)
				}
				const bytes = fsGuard.copyFileSync(args[1].path, path, {
					parents: true,
				})
				return { path: turn.transfer.open(path, {}).path, bytes }
			}
			// Redaction can change the size: report what reached the disk.
			const bytes = fsGuard.writeFileSync(
				path,
				encodeWrite(args[1], formatOf(path, options['format'])),
				{ parents: true },
			)
			return { path: turn.transfer.open(path, {}).path, bytes }
		}
		case 'file.append': {
			const options = optionsArg(args[2])
			const format = formatOf(path, options['format'])
			const data = encodeAppend(args[1], format, () => csvHeaderOf(turn, path))
			const rows =
				!bytesOf(args[1]) &&
				(format === 'csv' ||
					format === 'jsonl' ||
					(format === undefined && typeof args[1] !== 'string'))
			const bytes = fsGuard.appendFileSync(
				path,
				rows && data.length && endsMidLine(turn, path)
					? `${format === 'csv' ? '\r\n' : '\n'}${data as string}`
					: data,
				{ parents: true },
			)
			return { path: turn.transfer.open(path, {}).path, bytes }
		}
		case 'file.list': {
			const entries = fsGuard.readdirSync(path, { withFileTypes: true }) as {
				name: string
				isFile: boolean
				isDirectory: boolean
				isSymbolicLink: boolean
			}[]
			return entries.map((entry) => ({ name: entry.name, type: typeOf(entry) }))
		}
		case 'file.exists':
			return fsGuard.existsSync(path)
		case 'file.stat': {
			const st = fsGuard.statSync(path)
			return { type: typeOf(st), size: st.size, mtimeMs: st.mtimeMs }
		}
		case 'file.rm': {
			const options = optionsArg(args[1])
			fsGuard.rmSync(path, {
				recursive: options['recursive'] === true,
				force: options['force'] === true,
			})
			return undefined
		}
		default:
			throw new ReplError('UNKNOWN_OPERATION', `Unknown file operation ${op}.`)
	}
}

function identityOf(fd: number): string {
	const st = fstatSync(fd)
	return `${st.dev}:${st.ino}`
}

function openRead(absolute: string, raw: string): number {
	try {
		return openSync(absolute, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
	} catch (err) {
		const code = (err as { code?: string }).code
		if (code === 'ENOENT') throw invalid(`File not found: ${raw}`)
		if (code === 'ELOOP')
			throw new TapError({
				kind: 'PathDenied',
				message: `file("${raw}").stream() refused to follow a symlink at open time.`,
			})
		throw err
	}
}

/** Whether the file has content after its last line break, which a new row must not join. */
function endsMidLine(turn: TapTurn, raw: string): boolean {
	if (!turn.fsGuard.existsSync(raw)) return false
	const fd = openRead(turn.fsGuard.resolve(raw, 'file.append'), raw)
	try {
		const { size } = fstatSync(fd)
		const last = new Uint8Array(1)
		return (
			size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10
		)
	} finally {
		closeSync(fd)
	}
}

/** The header of an existing, non-empty CSV file: its first record. */
function csvHeaderOf(turn: TapTurn, raw: string): string[] | undefined {
	if (!turn.fsGuard.existsSync(raw)) return undefined
	const fd = openRead(turn.fsGuard.resolve(raw, 'file.append'), raw)
	try {
		const parser = createCsvParser(recordLimit)
		const decoder = new TextDecoder('utf-8')
		const buffer = new Uint8Array(STREAM_WINDOW)
		for (let offset = 0; ;) {
			const read = readSync(fd, buffer, 0, STREAM_WINDOW, offset)
			offset += read
			const records =
				read === 0
					? [...parser.push(decoder.decode()), ...parser.end()]
					: parser.push(
							decoder.decode(buffer.subarray(0, read), { stream: true }),
						)
			if (records.length) return records[0]
			if (read === 0) return undefined
		}
	} finally {
		closeSync(fd)
	}
}

function streamOpen(turn: TapTurn, args: readonly unknown[]) {
	const raw = pathArg(args[0])
	const kind = (args[1] ?? 'lines') as StreamKind
	if (kind !== 'lines' && kind !== 'csv' && kind !== 'bytes')
		throw invalid(
			`Unknown stream format "${String(args[1])}": lines, csv, bytes.`,
		)
	const options = optionsArg(args[2])
	const batchSize = Number(options['batchSize'] ?? DEFAULT_BATCH)
	if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH)
		throw invalid(`stream batchSize must be an integer from 1 to ${MAX_BATCH}.`)
	const chunkBytes = Number(options['chunkBytes'] ?? STREAM_WINDOW)
	if (
		!Number.isInteger(chunkBytes) ||
		chunkBytes < 1 ||
		chunkBytes > MAX_RECORD
	)
		throw invalid(
			`stream chunkBytes must be an integer from 1 to ${MAX_RECORD}.`,
		)
	const path = turn.fsGuard.resolve(raw, 'file.stream')
	const fd = openRead(path, raw)
	let identity: string
	try {
		if (!fstatSync(fd).isFile())
			throw invalid(`file("${raw}").stream() needs a file.`)
		identity = identityOf(fd)
	} finally {
		closeSync(fd)
	}
	const id = randomUUID()
	turn.streams.set(id, {
		path,
		identity,
		kind,
		offset: 0,
		chunkBytes,
		decoder: new TextDecoder('utf-8'),
		rest: '',
		...(kind === 'csv' ? { csv: createCsvParser(recordLimit) } : {}),
		batchSize,
		carry: [],
		done: false,
	})
	return { id, batchSize }
}

function tooLarge(): never {
	throw new TapError({
		kind: 'InvalidParams',
		message: `A record is larger than ${MAX_RECORD} bytes; stream('bytes') reads files without records.`,
	})
}

const recordLimit = { maxRecordBytes: MAX_RECORD, tooLarge }

/** Whether `text` is over MAX_RECORD UTF-8 bytes (a code unit is at most 3). */
function overRecord(text: string): boolean {
	return (
		text.length > MAX_RECORD / 3 && Buffer.byteLength(text, 'utf8') > MAX_RECORD
	)
}

/**
 * Read windows until a whole batch is ready: `{ items, done }` with a
 * multiple of `batchSize` records (the rest at the end), or `{ chunk, done }`
 * for bytes; the end of any stream is `{ items: [], done: true }`.
 */
function streamClosed(): never {
	// The message says it all: inside the guest's generator the error may
	// reach the reply as a plain guest error.
	throw new ReplError(
		'STREAM_CLOSED',
		'This stream is closed: a stream lives for one turn, so call file(path).stream() again.',
	)
}

function streamNext(turn: TapTurn, id: unknown) {
	const cursor = typeof id === 'string' ? turn.streams.get(id) : undefined
	if (!cursor) streamClosed()
	if (cursor.done) return { items: [], done: true }
	const items = cursor.carry
	cursor.carry = []
	while (!cursor.done) {
		const size = cursor.kind === 'bytes' ? cursor.chunkBytes : STREAM_WINDOW
		const buffer = new Uint8Array(size)
		const fd = openRead(cursor.path, cursor.path)
		let read: number
		try {
			if (identityOf(fd) !== cursor.identity)
				throw invalid('The file was replaced while it was streamed.')
			read = readSync(fd, buffer, 0, size, cursor.offset)
		} finally {
			closeSync(fd)
		}
		cursor.offset += read
		if (read === 0) cursor.done = true
		const chunk = buffer.subarray(0, read)
		if (cursor.kind === 'bytes') {
			if (cursor.done) return { items: [], done: true }
			return { chunk: new Uint8Array(chunk), done: false }
		}
		const text = cursor.done
			? cursor.decoder.decode()
			: cursor.decoder.decode(chunk, { stream: true })
		if (cursor.kind === 'lines') {
			const lines = (cursor.rest + text).split('\n')
			cursor.rest = cursor.done ? '' : lines.pop()!
			if (cursor.done && lines.at(-1) === '') lines.pop()
			if (overRecord(cursor.rest)) tooLarge()
			for (const line of lines) {
				const record = line.endsWith('\r') ? line.slice(0, -1) : line
				if (overRecord(record)) tooLarge()
				items.push(record)
			}
		} else {
			const parser = cursor.csv!
			const records = [
				...parser.push(text),
				...(cursor.done ? parser.end() : []),
			]
			if (!cursor.header && records.length) cursor.header = records.shift()
			items.push(...csvObjects(cursor.header ?? [], records))
		}
		if (items.length >= cursor.batchSize) break
	}
	if (!cursor.done) {
		const whole = items.length - (items.length % cursor.batchSize)
		cursor.carry = items.splice(whole)
	}
	return { items, done: cursor.done }
}

/** `__sync` traps of the guest's `file()` and `stream()`. */
export function fileTrap(
	turn: TapTurn,
	name: string,
	args: readonly unknown[],
): unknown {
	switch (name) {
		case 'file.open':
			return turn.transfer.open(args[0], args[1])
		case 'stream.open':
			return streamOpen(turn, args)
		case 'stream.next':
			return streamNext(turn, args[0])
		case 'stream.stale':
			return streamClosed()
		case 'stream.close':
			if (typeof args[0] === 'string') turn.streams.delete(args[0])
			return undefined
		default:
			throw new ReplError('UNKNOWN_OPERATION', `Unknown host trap ${name}.`)
	}
}
