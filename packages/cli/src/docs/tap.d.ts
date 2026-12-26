/**
 * @file The REPL's three globals: `call` reaches upstream by operation path,
 * `file(path)` is the one handle for local files, uploads and downloads, and
 * `tap` is the frozen session project. There are no imports and no other
 * globals besides `console` and `_` (the last value).
 */

/**
 * The session's project from tap.config.ts, refreshed and frozen every turn:
 * read it without `await`. It never holds an account or a credential. A
 * changed site, pin or `readOnly` applies to the next turn.
 */
declare const tap: Readonly<{
	/** The project the session is bound to (`acme/store`). */
	project: string
	description?: string
	/** Upstream writes are refused (`WRITE_DENIED`); file writes still work. */
	readOnly?: true
	/** Sites mounted here and ready (`ahrefs`, `google/searchconsole`), sorted. */
	sites: readonly string[]
	/**
	 * Canonical pinned values per ready site (`{}` when it pins nothing),
	 * always arrays: `tap.pins['google/analytics'].property`. A call that
	 * omits a pinned param gets the single value filled in; with several it
	 * fails `PIN_AMBIGUOUS` until you pass one of them.
	 */
	pins: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>
}>

/** Options of `call` — never operation params, those are the second argument. */
type CallOptions = {
	/** Walk cursor pages: answers `{ items, pages, nextCursor?, truncated }`. */
	paginate?: true | { maxPages?: number; maxItems?: number }
}

/**
 * Call the operation at `path`, its `OperationRef` (`posthog/alerts/list`,
 * flat sites `bing/getQueryStats`; `tap list` / `tap search` show it as `path`).
 * Params are checked before anything is sent (`INVALID_PARAMS`); an unknown
 * path fails with `UNKNOWN_OPERATION`, its nearest match and its siblings.
 * A download answers a `TapFile`; a task (`meta/graph/tasks/insightsReport`)
 * answers `{ taskId, result }`.
 * A pinned param can be left out when the project pins one value.
 * @example await call('google/searchconsole/searchAnalytics/query', { startDate: '2026-12-01', endDate: '2026-12-07' })
 */
declare function call(
	path: string,
	params?: Record<string, unknown>,
	options?: CallOptions,
): Promise<unknown>

declare namespace call {
	/**
	 * A raw request to a route no operation covers, with the same
	 * credentials and origin allow-list; refused (`PIN_RAW_DENIED`) on a site
	 * the project pins. `GET` / `HEAD` read unless the site declares the
	 * route a write; other methods write.
	 * @example await call.raw('posthog', '/api/projects/1/insights/', { query: { limit: 5 } })
	 */
	function raw(
		site: string,
		urlOrPath: string,
		options?: {
			method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
			query?: Record<string, unknown>
			headers?: Record<string, string>
			body?: unknown
		},
	): Promise<unknown>
}

/**
 * A file inside the working directory: checked when created (an escaping
 * path fails with `PATH_DENIED` at once), read, copied and written by the host.
 * Pass it as an upload param or to `file(dest).write(src)`; its bytes never
 * enter the REPL.
 * @example await file('out/report.csv').write(rows)
 */
declare function file(path: string, options?: { contentType?: string }): TapFile

type EntryType = 'file' | 'directory' | 'symlink' | 'other'

type TapFile = {
	readonly $file: true
	/** Path relative to the working directory. */
	readonly path: string
	readonly contentType: string
	/** Size when known: an existing file, after `write`, or a download. */
	readonly bytes?: number

	/** The whole file: UTF-8 text (default), JSON, CSV rows keyed by the header, or bytes. */
	read(as?: 'text'): Promise<string>
	read(as: 'json'): Promise<unknown>
	read(as: 'csv'): Promise<Array<Record<string, string>>>
	read(as: 'bytes'): Promise<Uint8Array>

	/**
	 * Batches of lines or CSV rows (`batchSize`, default 200), or byte chunks.
	 * The host reads 256 KiB at a time, so a 50 MB file takes ~200 reads and
	 * no call budget; one record may not exceed 4 MiB. A stream lives for one
	 * turn and closes on `break`, a throw or the end of the turn.
	 * @example for await (const rows of file('kw.csv').stream('csv')) n += rows.length
	 */
	stream(
		as?: 'lines',
		options?: { batchSize?: number },
	): AsyncIterable<string[]>
	stream(
		as: 'csv',
		options?: { batchSize?: number },
	): AsyncIterable<Array<Record<string, string>>>
	stream(
		as: 'bytes',
		options?: { chunkBytes?: number },
	): AsyncIterable<Uint8Array>

	/**
	 * Create or replace the file (missing directories are created): a `TapFile`
	 * handle is copied directly on disk by the host (zero bytes enter the REPL);
	 * text and bytes are written as is; other values are written as JSON, or
	 * rows as CSV (`{ format: 'csv' }`, the default for a `.csv` path).
	 * Known credentials are redacted; the write is a receipt (see guide.md).
	 */
	write(data: TapFile): Promise<{ path: string; bytes: number }>
	write(
		data: unknown,
		options?: { format?: 'text' | 'json' | 'csv' },
	): Promise<{ path: string; bytes: number }>
	/**
	 * Append text, JSON lines (default for values) or CSV rows (default for a
	 * `.csv` path; the header goes only to a new file, and rows of an
	 * existing one follow its header's column order: a key it has no column
	 * for is refused).
	 */
	append(
		data: unknown,
		options?: { format?: 'text' | 'jsonl' | 'csv' },
	): Promise<{ path: string; bytes: number }>

	/** The entries of this directory. */
	list(): Promise<Array<{ name: string; type: EntryType }>>
	exists(): Promise<boolean>
	stat(): Promise<{ type: EntryType; size: number; mtimeMs: number }>
	/** Remove the file, or the directory with `recursive`; `force` ignores a missing path. */
	rm(options?: { recursive?: boolean; force?: boolean }): Promise<void>
}
