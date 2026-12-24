// `tap query --sql - <<'SQL'` (or `tap query <sql>`): read-only SQL over the
// 4 public catalog views (`ops`, `op_fields`, `schemas`, `notes`) with
// post-query TypeScript projection.
//
// Safety layers (P-0007 Story 5c):
//   1. Lexical check: first keyword must be SELECT or WITH; multi-statement
//      semicolons are rejected with SQL_READONLY_VIOLATION.
//   2. Subquery wrapper: `SELECT * FROM (\n<q>\n) AS _tap_q LIMIT ?` caps
//      runaway result sets even when the caller omits LIMIT.
//   3. Terminable Worker + read-only `node:sqlite` `DatabaseSync` +
//      `setAuthorizer()` allowing only read-only SELECT over the 4 public
//      views; slow Cartesian joins terminate via `worker.terminate()`.
import { domainError } from '@celados/argc'
import {
	DEEP_RENDER_BUDGET_BYTES,
	DEFAULT_RENDER_BUDGET_BYTES,
} from '@celados/tap-core'

import type { CatalogStore } from '../catalog.ts'
import type { TapPaths } from '../paths.ts'

import {
	CATALOG_DB_SCHEMA_VERSION,
	isCorruptDbError,
	withCatalogSnapshot,
} from '../catalog-db.ts'
import { siteForPath } from '../catalog.ts'
import {
	csvText,
	type DiscoveryPage,
	fitRowsWithCount,
	LIST_BUDGET_BYTES,
	previewText,
	renderedBytes,
	spillText,
	utf8Bytes,
} from './format.ts'

export type SqlProject = 'none' | 'params' | 'response' | 'def'
export type SqlDepth = 0 | 1 | 2 | 3

type SqlInput = {
	readonly sql: string
	readonly limit?: number | undefined
	readonly project?: SqlProject | undefined
	readonly depth?: SqlDepth | undefined
}

const DEFAULT_LIMIT = 20
const MAX_PROJECT_PATHS = 10
const DEFAULT_SQL_TIMEOUT_MS = 5_000
const MIN_BLOCK_BYTES = 256
const DISCLOSURE_RESERVE_BYTES = 512

export const PUBLIC_SQL_VIEWS_DDL = `CREATE VIEW ops (
  path          TEXT,    -- 'posthog/alerts/create', 'bing/getQueryStats'
  site          TEXT,    -- 'posthog', 'google/searchconsole'
  domain        TEXT,    -- '' for flat sites
  fn            TEXT,
  effect        TEXT,    -- 'r' | 'w'
  billable      INTEGER, -- 0 | 1
  in_depth      INTEGER,
  in_types      INTEGER,
  out_depth     INTEGER,
  out_types     INTEGER,
  response_kind TEXT,    -- 'json' | 'text' | 'binary'
  method        TEXT,
  endpoint      TEXT,
  summary       TEXT
);
CREATE VIEW op_fields (
  path      TEXT,        -- joins ops.path
  dir       TEXT,        -- 'in' | 'out'
  field     TEXT,        -- direct boundary field name
  required  INTEGER,     -- 0 | 1
  type_name TEXT         -- '<site>#<Type>' or primitive type
);
CREATE VIEW schemas (
  ref     TEXT,          -- '<site>#<Type>'
  site    TEXT,
  name    TEXT,
  kind    TEXT,          -- 'object' | 'enum' | 'union' | 'alias'
  summary TEXT
);
CREATE VIEW notes (
  scope   TEXT,          -- '<site>' | '<site>/<domain>' | '<site>/<domain>/<fn>'
  content TEXT
);`

const SQL_SCHEMA_HINT = `Available read-only views:
${PUBLIC_SQL_VIEWS_DDL}
Examples:
  tap query --sql - <<'SQL'
SELECT path, effect, in_depth, summary FROM ops WHERE site = 'posthog' AND billable = 0 LIMIT 10
SQL
  tap query --project params --sql - <<'SQL'
SELECT o.path, f.field, f.type_name FROM ops o JOIN op_fields f ON f.path = o.path WHERE f.field = 'project_id' LIMIT 10
SQL
  tap query "SELECT site, count(*) AS n FROM ops GROUP BY site"`

const SQL_READONLY_HINT =
	'Pass a single read-only SELECT or WITH query over ops, op_fields, schemas, or notes.'

function resolveSqlTimeoutMs(): number {
	const raw = process.env['TAP_SQL_TIMEOUT_MS']?.trim()
	if (!raw) return DEFAULT_SQL_TIMEOUT_MS
	const parsed = Number(raw)
	if (!Number.isInteger(parsed) || parsed < 50 || parsed > 60_000) {
		return DEFAULT_SQL_TIMEOUT_MS
	}
	return parsed
}

/**
 * Strips leading/trailing whitespace and comments, verifies a single statement
 * starting with SELECT or WITH, and removes any single trailing semicolon.
 */
function sanitizeReadOnlySql(rawQuery: string): string {
	const text = rawQuery.trim()
	const length = text.length
	let i = 0
	let firstToken = ''
	let firstTokenStart = -1
	let trailingSemiIndex = -1

	const skipWsAndComments = () => {
		while (i < length) {
			const ch = text[i]!
			if (/\s/.test(ch)) {
				i++
				continue
			}
			if (ch === '-' && text[i + 1] === '-') {
				i += 2
				while (i < length && text[i] !== '\n') i++
				continue
			}
			if (ch === '/' && text[i + 1] === '*') {
				i += 2
				while (i + 1 < length && !(text[i] === '*' && text[i + 1] === '/')) i++
				i = Math.min(i + 2, length)
				continue
			}
			break
		}
	}

	skipWsAndComments()
	firstTokenStart = i
	while (i < length && /[A-Za-z_]/.test(text[i]!)) i++
	firstToken = text.slice(firstTokenStart, i).toUpperCase()

	if (!firstToken) {
		throw domainError('SQL_ERROR', 'SQL query is empty.', {
			hint: SQL_SCHEMA_HINT,
		})
	}
	if (firstToken !== 'SELECT' && firstToken !== 'WITH') {
		throw domainError(
			'SQL_READONLY_VIOLATION',
			`Disallowed SQL statement "${firstToken}". Only read-only SELECT or WITH queries are permitted.`,
			{ hint: SQL_READONLY_HINT },
		)
	}

	// Scan the remainder for unquoted semicolons (multi-statement injection).
	let seenNonWsAfterSemi = false
	while (i < length) {
		const ch = text[i]!
		if (ch === "'" || ch === '"' || ch === '`') {
			const quote = ch
			i++
			while (i < length) {
				if (text[i] === quote) {
					if (text[i + 1] === quote) i += 2
					else {
						i++
						break
					}
				} else {
					i++
				}
			}
			if (trailingSemiIndex >= 0) seenNonWsAfterSemi = true
			continue
		}
		if (ch === '[') {
			i++
			while (i < length && text[i] !== ']') i++
			i = Math.min(i + 1, length)
			if (trailingSemiIndex >= 0) seenNonWsAfterSemi = true
			continue
		}
		if (ch === '-' && text[i + 1] === '-') {
			i += 2
			while (i < length && text[i] !== '\n') i++
			continue
		}
		if (ch === '/' && text[i + 1] === '*') {
			i += 2
			while (i + 1 < length && !(text[i] === '*' && text[i + 1] === '/')) i++
			i = Math.min(i + 2, length)
			continue
		}
		if (ch === ';') {
			if (trailingSemiIndex >= 0) {
				throw domainError(
					'SQL_READONLY_VIOLATION',
					'Multiple SQL statements are not allowed.',
					{ hint: SQL_READONLY_HINT },
				)
			}
			trailingSemiIndex = i
			i++
			continue
		}
		if (!/\s/.test(ch) && trailingSemiIndex >= 0) {
			seenNonWsAfterSemi = true
		}
		i++
	}

	if (seenNonWsAfterSemi) {
		throw domainError(
			'SQL_READONLY_VIOLATION',
			'Multiple SQL statements are not allowed.',
			{ hint: SQL_READONLY_HINT },
		)
	}

	return (
		trailingSemiIndex >= 0 ? text.slice(0, trailingSemiIndex) : text
	).trim()
}

type WorkerQueryResult =
	| {
			readonly ok: true
			readonly columns: readonly string[]
			readonly rows: readonly (readonly (string | number)[])[]
	  }
	| {
			readonly ok: false
			readonly message: string
			readonly errcode?: number
			readonly errstr?: string
	  }

// Self-contained worker module loaded via Blob URL so it runs identically from
// source (`bun test`) and inside the single-file bundle (`packages/cli/dist/tap`).
const SQL_WORKER_SOURCE = `
import { DatabaseSync, constants } from 'node:sqlite'

const PUBLIC_VIEWS = new Set(['ops', 'op_fields', 'schemas', 'notes'])
const BACKING_TO_VIEW = new Map([
	['_ops', 'ops'],
	['_op_fields', 'op_fields'],
	['_schemas', 'schemas'],
	['_notes', 'notes'],
])

function formatCell(value) {
	if (value === null || value === undefined) return ''
	if (typeof value === 'number' || typeof value === 'string') return value
	if (typeof value === 'bigint') return value.toString()
	if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
	return String(value)
}

self.onmessage = (event) => {
	const { dbPath, expectedFingerprint, schemaVersion, wrappedSql, rowLimit } = event.data
	let db
	try {
		db = new DatabaseSync(dbPath, { readOnly: true })
		const metaRows = db.prepare('SELECT key, value FROM _meta').all()
		const meta = new Map(metaRows.map((r) => [r.key, r.value]))
		if (
			meta.get('schema_version') !== String(schemaVersion) ||
			meta.get('fingerprint') !== expectedFingerprint
		) {
			throw new Error('catalog snapshot metadata mismatch')
		}

		db.setAuthorizer((action, arg1, arg2, _arg3, arg4) => {
			if (action === constants.SQLITE_SELECT || action === constants.SQLITE_RECURSIVE) {
				return constants.SQLITE_OK
			}
			if (action === constants.SQLITE_FUNCTION) {
				if (String(arg2 ?? '').toLowerCase() === 'load_extension') {
					return constants.SQLITE_DENY
				}
				return constants.SQLITE_OK
			}
			if (action === constants.SQLITE_READ) {
				const table = String(arg1 ?? '')
				if (PUBLIC_VIEWS.has(table)) return constants.SQLITE_OK
				const viewName = BACKING_TO_VIEW.get(table)
				if (viewName && (String(arg4 ?? '') === viewName || String(arg2 ?? '') === '')) {
					return constants.SQLITE_OK
				}
				return constants.SQLITE_DENY
			}
			return constants.SQLITE_DENY
		})

		const stmt = db.prepare(wrappedSql)
		stmt.setReturnArrays(true)
		const columns = stmt.columns().map((col) => col.name)
		const rawRows = stmt.all(rowLimit)
		const rows = rawRows.map((row) => row.map(formatCell))
		self.postMessage({ ok: true, columns, rows })
	} catch (error) {
		self.postMessage({
			ok: false,
			message: error instanceof Error ? error.message : String(error),
			errcode: typeof error?.errcode === 'number' ? error.errcode : undefined,
			errstr: typeof error?.errstr === 'string' ? error.errstr : undefined,
		})
	} finally {
		if (db) {
			try {
				db.close()
			} catch {
				// Ignore close errors.
			}
		}
	}
}
`

function executeSqlInWorker(
	dbPath: string,
	expectedFingerprint: string,
	schemaVersion: number,
	wrappedSql: string,
	rowLimit: number,
	timeoutMs: number,
): Promise<{
	readonly columns: readonly string[]
	readonly rows: readonly (readonly (string | number)[])[]
}> {
	return new Promise((resolve, reject) => {
		const url = URL.createObjectURL(
			new Blob([SQL_WORKER_SOURCE], { type: 'application/javascript' }),
		)
		const worker = new Worker(url)
		let settled = false

		const cleanup = () => {
			clearTimeout(timer)
			try {
				worker.terminate()
			} catch {
				// Already terminated.
			}
			URL.revokeObjectURL(url)
		}

		const timer = setTimeout(() => {
			if (settled) return
			settled = true
			cleanup()
			reject(
				domainError(
					'SQL_TIMEOUT',
					`SQL query timed out after ${timeoutMs}ms.`,
					{
						retryable: true,
						hint: "Add a selective WHERE filter (e.g. WHERE site = 'posthog'), reduce joins, or use tap search.",
						data: { timeoutMs },
					},
				),
			)
		}, timeoutMs)

		worker.onmessage = (event: MessageEvent<WorkerQueryResult>) => {
			if (settled) return
			settled = true
			cleanup()
			const payload = event.data
			if (payload.ok) {
				resolve({ columns: payload.columns, rows: payload.rows })
				return
			}
			const errObj = Object.assign(new Error(payload.message), {
				...(payload.errcode !== undefined ? { errcode: payload.errcode } : {}),
				...(payload.errstr !== undefined ? { errstr: payload.errstr } : {}),
			})
			if (isCorruptDbError(errObj)) {
				reject(errObj)
				return
			}
			if (
				payload.errcode === 23 ||
				/not authorized|prohibited/i.test(payload.message)
			) {
				reject(
					domainError(
						'SQL_READONLY_VIOLATION',
						`Query rejected by read-only authorizer: ${payload.message}`,
						{ hint: SQL_READONLY_HINT },
					),
				)
				return
			}
			reject(
				domainError('SQL_ERROR', payload.message, {
					hint: SQL_SCHEMA_HINT,
				}),
			)
		}

		worker.onerror = (event: ErrorEvent) => {
			if (settled) return
			settled = true
			cleanup()
			reject(
				domainError('SQL_ERROR', event.message || 'SQL worker failed.', {
					hint: SQL_SCHEMA_HINT,
				}),
			)
		}

		worker.postMessage({
			dbPath,
			expectedFingerprint,
			schemaVersion,
			wrappedSql,
			rowLimit,
		})
	})
}

const CSV_SPILL_TRAILER =
	'# ... (preview; full CSV is in $tap.truncated.outFile)'
const CSV_SPILL_PREVIEW_BYTES = 2 * 1024

function spillOversizedCsv(
	cacheDir: string,
	columns: readonly string[],
	rows: readonly (readonly (string | number)[])[],
	hasMore: boolean,
	budgetBytes: number,
	extraNotices: readonly string[] = [],
): DiscoveryPage {
	const fullCsv = csvText(columns, rows)
	const truncated = spillText(cacheDir, fullCsv, 'csv')
	const notices = [
		...extraNotices,
		`Result exceeds ${budgetBytes / 1024} KB budget; full CSV saved to ${truncated.outFile} (inspect with rg / sed).`,
		...(hasMore
			? [
					`Truncated to ${rows.length} rows. Narrow WHERE or adjust --limit (max 50).`,
				]
			: []),
	]
	let previewBudget = Math.min(CSV_SPILL_PREVIEW_BYTES, budgetBytes - 512)
	let page: DiscoveryPage = {
		text: `${previewText(fullCsv, previewBudget, CSV_SPILL_TRAILER)}\n`,
		truncated,
		notices,
	}
	for (let attempt = 1; attempt < 6; attempt++) {
		const over = renderedBytes(page) - budgetBytes
		if (over <= 0) break
		previewBudget = Math.max(128, previewBudget - over - 64)
		page = {
			text: `${previewText(fullCsv, previewBudget, CSV_SPILL_TRAILER)}\n`,
			truncated,
			notices,
		}
	}
	return page
}

async function renderProjectedSqlPage(
	cacheDir: string,
	store: CatalogStore,
	columns: readonly string[],
	rows: readonly (readonly (string | number)[])[],
	hasMore: boolean,
	project: Exclude<SqlProject, 'none'>,
	depth: SqlDepth,
): Promise<DiscoveryPage> {
	const budget =
		depth >= 3 ? DEEP_RENDER_BUDGET_BYTES : DEFAULT_RENDER_BUDGET_BYTES
	const pathCol = columns.findIndex((c) => c.toLowerCase() === 'path')

	if (pathCol < 0) {
		const noPathNotice =
			'No "path" column in result; include path in SELECT to use --project.'
		const { page } = fitRowsWithCount(
			rows.length,
			LIST_BUDGET_BYTES,
			(shown) => ({
				text: csvText(columns, rows.slice(0, shown)),
				notices: [
					noPathNotice,
					...(hasMore || shown < rows.length
						? [
								`Truncated to ${shown} rows. Narrow WHERE or adjust --limit (max 50).`,
							]
						: []),
				],
			}),
		)
		if (renderedBytes(page) > LIST_BUDGET_BYTES) {
			return spillOversizedCsv(
				cacheDir,
				columns,
				rows,
				hasMore,
				LIST_BUDGET_BYTES,
				[noPathNotice],
			)
		}
		return page
	}

	// Reserve space for the CSV header + rows (capped so projections have room).
	// Track exact logical record count `keptRows` directly — never count `\n`
	// because RFC 4180 cells (e.g. `notes.content`) may span multiple lines.
	const maxCsvBytes = Math.min(LIST_BUDGET_BYTES, Math.floor(budget * 0.45))
	const fitted = fitRowsWithCount(rows.length, maxCsvBytes, (shown) => ({
		text: csvText(columns, rows.slice(0, shown)),
		notices: [],
	}))

	let csvSection = fitted.page.text
	let keptRows = fitted.keptRows
	let spilled: DiscoveryPage['truncated']
	if (rows.length > 0 && renderedBytes(fitted.page) > maxCsvBytes) {
		// Even a single row exceeds the CSV share of the budget: spill full CSV
		// and show a bounded preview while still projecting row 1's path (if any).
		const fullCsv = csvText(columns, rows)
		spilled = spillText(cacheDir, fullCsv, 'csv')
		keptRows = 1
		csvSection = `${previewText(fullCsv, Math.min(CSV_SPILL_PREVIEW_BYTES, maxCsvBytes), CSV_SPILL_TRAILER)}\n`
	}

	const rowsTruncated = hasMore || keptRows < rows.length

	const distinctPaths: string[] = []
	const seen = new Set<string>()
	for (const row of rows.slice(0, keptRows)) {
		const raw = String(row[pathCol] ?? '').trim()
		if (!raw || seen.has(raw)) continue
		seen.add(raw)
		distinctPaths.push(raw)
	}
	const candidates = distinctPaths.slice(0, MAX_PROJECT_PATHS)

	const buildPage = async (
		reserve: number,
		csvBody: string,
	): Promise<DiscoveryPage> => {
		const blocks: string[] = []
		let used = utf8Bytes(csvBody) + 4 // `---\n`
		let projected = 0

		for (const path of candidates) {
			const site = siteForPath(store.sites, path)
			if (!site) continue
			const left = budget - reserve - used
			if (left < MIN_BLOCK_BYTES) break
			try {
				const rendered = await store.renderTs(site.lib, path, {
					depth,
					view: project,
					budgetBytes: left,
				})
				if (rendered.spilledSingleDecl) {
					const block = previewText(
						rendered.text,
						Math.min(left - 16, 1024),
						`// ... (use: tap peek ${path})`,
					)
					blocks.push(block)
					used += utf8Bytes(block) + 2
					projected++
					continue
				}
				const block = rendered.text.trimEnd()
				if (utf8Bytes(block) + 2 > left && projected > 0) break
				blocks.push(block)
				used += utf8Bytes(block) + 2
				projected++
			} catch {
				// Non-operation value in `path` column (e.g. computed alias): skip projection.
			}
		}

		const notices: string[] = []
		if (spilled) {
			notices.push(
				`CSV row exceeds budget; full CSV saved to ${spilled.outFile} (inspect with rg / sed).`,
			)
		}
		if (rowsTruncated) {
			notices.push(
				`Truncated to ${keptRows} rows (projected first ${projected} of ${distinctPaths.length} distinct paths). Narrow WHERE or use tap peek for specific paths.`,
			)
		} else if (projected < distinctPaths.length) {
			notices.push(
				`Projected first ${projected} of ${distinctPaths.length} distinct paths. Use tap peek for specific paths.`,
			)
		}

		return {
			text:
				blocks.length > 0 ? `${csvBody}---\n${blocks.join('\n\n')}\n` : csvBody,
			...(spilled ? { truncated: spilled } : {}),
			notices,
		}
	}

	let reserve = DISCLOSURE_RESERVE_BYTES
	let page = await buildPage(reserve, csvSection)
	for (let attempt = 1; attempt < 6; attempt++) {
		const over = renderedBytes(page) - budget
		if (over <= 0) break
		reserve += over + 64
		page = await buildPage(reserve, csvSection)
	}
	if (renderedBytes(page) > budget) {
		return spillOversizedCsv(cacheDir, columns, rows, hasMore, budget)
	}
	return page
}

export async function queryCatalogSql(
	paths: TapPaths,
	store: CatalogStore,
	input: SqlInput,
): Promise<DiscoveryPage> {
	const stripped = sanitizeReadOnlySql(input.sql)
	const limit = input.limit ?? DEFAULT_LIMIT
	const project = input.project ?? 'none'
	const depth = input.depth ?? 1
	const wrappedSql = `SELECT * FROM (\n${stripped}\n) AS _tap_q LIMIT ?`
	const timeoutMs = resolveSqlTimeoutMs()

	const { columns, rows: rawRows } = await withCatalogSnapshot(
		paths,
		async (snapshot) =>
			executeSqlInWorker(
				snapshot.dbPath,
				snapshot.fingerprint,
				CATALOG_DB_SCHEMA_VERSION,
				wrappedSql,
				limit + 1,
				timeoutMs,
			),
	)

	const hasMore = rawRows.length > limit
	const rows = rawRows.slice(0, limit)

	if (project === 'none') {
		if (rows.length === 0) {
			return { text: csvText(columns, []), notices: [] }
		}
		const { page } = fitRowsWithCount(
			rows.length,
			LIST_BUDGET_BYTES,
			(shown) => {
				const truncated = hasMore || shown < rows.length
				return {
					text: csvText(columns, rows.slice(0, shown)),
					notices: truncated
						? [
								`Truncated to ${shown} rows. Narrow WHERE or adjust --limit (max 50).`,
							]
						: [],
				}
			},
		)
		if (renderedBytes(page) > LIST_BUDGET_BYTES) {
			return spillOversizedCsv(
				paths.cacheDir,
				columns,
				rows,
				hasMore,
				LIST_BUDGET_BYTES,
			)
		}
		return page
	}

	return renderProjectedSqlPage(
		paths.cacheDir,
		store,
		columns,
		rows,
		hasMore,
		project,
		depth,
	)
}
