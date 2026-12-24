// Shared output pieces of the discovery commands: RFC 4180 CSV pages that fit
// a byte budget counted on the whole printed reply, effect badges (`r` / `w` / `r$` / `w$`) and
// complexity cells (`d3(38t)`: nesting depth, reachable named types).
import type { OpsViewRow } from '@celados/tap-core'

import { encodeYaml } from '@celados/argc'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Byte budget of a printed `list` / `search` reply (`$tap:` header included). */
export const LIST_BUDGET_BYTES = 8 * 1024

const encoder = new TextEncoder()

export function utf8Bytes(text: string): number {
	return encoder.encode(text).byteLength
}

function csvCell(value: string | number): string {
	const text = String(value)
	return /[",\r\n]|^\s|\s$/.test(text)
		? `"${text.replaceAll('"', '""')}"`
		: text
}

function csvLine(cells: readonly (string | number)[]): string {
	return cells.map(csvCell).join(',')
}

export function effectCell(row: Pick<OpsViewRow, 'effect' | 'billable'>) {
	return `${row.effect}${row.billable ? '$' : ''}`
}

export function complexityCell(depth: number, types: number): string {
	return types > 0 ? `d${depth}(${types}t)` : `d${depth}`
}

/** `12r/3r$/5w`: operation counts per effect badge, zero buckets left out. */
export function rwCell(rows: readonly OpsViewRow[]): string {
	const counts = { r: 0, r$: 0, w: 0, w$: 0 }
	for (const row of rows) counts[effectCell(row) as keyof typeof counts]++
	return Object.entries(counts)
		.filter(([, n]) => n > 0)
		.map(([badge, n]) => `${n}${badge}`)
		.join('/')
}

/** The header line and `rows`, one CSV line each. */
export function csvText(
	header: readonly string[],
	rows: readonly (readonly (string | number)[])[],
): string {
	return `${[header, ...rows].map(csvLine).join('\n')}\n`
}

/** A discovery reply: its body text and the facts its `$tap:` header carries. */
export type DiscoveryPage = {
	readonly text: string
	readonly continue?: string
	readonly remaining?: readonly string[]
	readonly truncated?: { bytes: number; lines: number; outFile: string }
	readonly notices: readonly string[]
}

/** The `$tap:` header facts of a page, in the order they print. */
export function disclosureOf(page: DiscoveryPage) {
	return {
		...(page.continue ? { continue: page.continue } : {}),
		...(page.remaining?.length ? { remaining: [...page.remaining] } : {}),
		...(page.truncated ? { truncated: page.truncated } : {}),
		...(page.notices.length ? { notices: [...page.notices] } : {}),
	}
}

/** Bytes the page prints: the `$tap:` header, the `---` line and the body. */
export function renderedBytes(page: DiscoveryPage): number {
	const header = disclosureOf(page)
	const head =
		Object.keys(header).length > 0
			? utf8Bytes(encodeYaml({ $tap: header })) + (page.text ? 4 : 0)
			: 0
	return head + utf8Bytes(page.text)
}

/**
 * The page with the most rows (at most `rows`) whose whole printed reply fits
 * `budgetBytes`, together with the exact logical row count `keptRows`; at least
 * one row when any are left, so callers can tell when a single row overflows.
 */
export function fitRowsWithCount(
	rows: number,
	budgetBytes: number,
	render: (shown: number) => DiscoveryPage,
): { readonly page: DiscoveryPage; readonly keptRows: number } {
	let shown = rows
	let page = render(shown)
	while (shown > 1 && renderedBytes(page) > budgetBytes) {
		shown--
		page = render(shown)
	}
	return { page, keptRows: shown }
}

/**
 * The page with the most rows (at most `rows`) whose whole printed reply fits
 * `budgetBytes`; at least one row when any are left, so paging always moves.
 */
export function fitRows(
	rows: number,
	budgetBytes: number,
	render: (shown: number) => DiscoveryPage,
): DiscoveryPage {
	return fitRowsWithCount(rows, budgetBytes, render).page
}

/**
 * Writes an oversized single-atom discovery payload (a huge TypeScript
 * declaration or oversized CSV result) to a content-addressed spill file under
 * `${cacheDir}/spill/` and returns the `$tap.truncated` descriptor.
 */
export function spillText(
	cacheDir: string,
	content: string,
	ext: string,
): { bytes: number; lines: number; outFile: string } {
	const dir = join(cacheDir, 'spill')
	const outFile = join(
		dir,
		`${createHash('sha256').update(content).digest('hex').slice(0, 16)}.${ext}`,
	)
	if (!existsSync(outFile)) {
		mkdirSync(dir, { recursive: true })
		writeFileSync(outFile, content)
	}
	return {
		bytes: utf8Bytes(content),
		lines: content.split('\n').length,
		outFile,
	}
}

/** Truncates a single UTF-8 string to fit within `maxBytes` bytes without splitting surrogate pairs. */
function sliceUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return ''
	if (utf8Bytes(text) <= maxBytes) return text
	let lo = 0
	let hi = text.length
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1
		if (utf8Bytes(text.slice(0, mid)) <= maxBytes) lo = mid
		else hi = mid - 1
	}
	// Avoid ending on an unpaired high surrogate.
	if (lo > 0) {
		const code = text.charCodeAt(lo - 1)
		if (code >= 0xd800 && code <= 0xdbff) lo--
	}
	return text.slice(0, lo)
}

/**
 * Leading lines of `text` fitting within `maxBytes` (including `trailer`).
 * When a single line itself exceeds the remaining budget (e.g. a 121 KB
 * single-row CSV), that line is trimmed cleanly on a UTF-8 boundary with `…`.
 */
export function previewText(
	text: string,
	maxBytes: number,
	trailer: string,
): string {
	const trailerBytes = utf8Bytes(trailer) + 1
	const bodyBudget = Math.max(0, maxBytes - trailerBytes)
	const out: string[] = []
	let used = 0
	for (const line of text.split('\n')) {
		const size = utf8Bytes(line) + 1
		if (used + size <= bodyBudget) {
			out.push(line)
			used += size
			continue
		}
		const remaining = bodyBudget - used
		if (remaining > 8) {
			out.push(`${sliceUtf8(line, remaining - 4)}…`)
		}
		break
	}
	return out.length > 0 ? `${out.join('\n')}\n${trailer}` : trailer
}

/** A shell word: bare when safe, single-quoted otherwise. */
function shellWord(word: string): string {
	return /^[\w./@#:=-]+$/.test(word)
		? word
		: `'${word.replaceAll("'", "'\\''")}'`
}

/** `tap <command> <words...>` with each word shell-quoted. */
export function commandLine(
	command: string,
	words: readonly (string | false | undefined)[],
): string {
	return [
		'tap',
		command,
		...words.filter((w): w is string => !!w).map(shellWord),
	].join(' ')
}

/** The first paragraph of a note, cut to `max` characters. */
export function noteLine(content: string, max = 320): string {
	const first = content
		.trim()
		.split(/\n\s*\n/)[0]!
		.replace(/\s+/g, ' ')
		.trim()
	return first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first
}
