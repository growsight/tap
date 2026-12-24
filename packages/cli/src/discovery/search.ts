// `tap search <q>`: `/pattern/flags` is a regex; any other `q` with `/` is a
// path glob over operations (`google/**/(list|get)*campaign*`); the rest is
// keywords or a regex over operations, named types and type fields. A field
// hit names the operations that reach its type (`breakdown_limit` →
// `posthog/query/create`). A path (glob `q` or `--path`) scopes types and
// fields to what its operations reach, and `--kind` applies to every form.
import type { OpsViewRow } from '@celados/tap-core'

import { domainError } from '@celados/argc'
import {
	compileTargetGlob,
	isGlobTarget,
	suggestOperationRef,
} from '@celados/tap-core'

import type { CatalogStore } from '../catalog.ts'

import {
	type CompiledSearchQuery,
	compileSearchQuery,
	isExplicitRegex,
	normalizeIdentifierText,
} from '../search-query.ts'
import {
	commandLine,
	complexityCell,
	csvText,
	type DiscoveryPage,
	effectCell,
	fitRows,
	LIST_BUDGET_BYTES,
} from './format.ts'

type SearchKind = 'all' | 'op' | 'field' | 'type'

type SearchInput = {
	readonly q?: string | undefined
	readonly path?: string | undefined
	readonly kind?: SearchKind | undefined
	readonly effect?: 'r' | 'w' | undefined
	readonly billable?: boolean | undefined
	readonly limit?: number | undefined
	readonly offset?: number | undefined
}

const DEFAULT_LIMIT = 20
const MAX_USED_BY = 3

type Hit = {
	readonly kind: 'op' | 'type' | 'field'
	readonly target: string
	readonly exact: boolean
	readonly score: number
	readonly effect: string
	readonly in: string
	readonly out: string
	readonly summary: string
}

const KIND_ORDER = { op: 0, type: 1, field: 2 } as const

function opHit(op: OpsViewRow, exact: boolean, score: number): Hit {
	return {
		kind: 'op',
		target: op.path,
		exact,
		score,
		effect: effectCell(op),
		in: complexityCell(op.in_depth, op.in_types),
		out: complexityCell(op.out_depth, op.out_types),
		summary: op.summary,
	}
}

/** Matches a path filter: a glob, or a directory / operation path. */
function pathMatcher(pattern: string): (path: string) => boolean {
	const trimmed = pattern.replace(/\/+$/, '')
	if (isGlobTarget(trimmed)) {
		const re = compileTargetGlob(trimmed)
		return (path) => re.test(path)
	}
	return (path) => path === trimmed || path.startsWith(`${trimmed}/`)
}

/** The sites a path pattern can reach, by its literal leading directories. */
function sitesUnder(store: CatalogStore, pattern: string): string[] {
	const at = pattern.search(/[*?{(]/)
	const literal = at < 0 ? pattern : pattern.slice(0, at)
	const dir =
		at < 0
			? literal.replace(/\/+$/, '')
			: literal.slice(0, literal.lastIndexOf('/') + 1).replace(/\/+$/, '')
	return store.sites
		.map((s) => s.lib)
		.filter(
			(lib) =>
				!dir ||
				lib === dir ||
				lib.startsWith(`${dir}/`) ||
				dir.startsWith(`${lib}/`),
		)
}

function scoreOperation(
	op: OpsViewRow,
	params: string,
	query: CompiledSearchQuery,
): { score: number; exact: boolean } {
	const local = op.domain ? `${op.domain}.${op.fn}` : op.fn
	if (op.path.toLowerCase() === query.lowerRaw)
		return { score: 100, exact: true }
	if (query.mode === 'regex') {
		let score = 0
		if (query.regex.test(local)) score += query.regex.test(op.fn) ? 7 : 5
		if (query.regex.test(op.endpoint)) score += 3
		if (op.summary && query.regex.test(op.summary)) score += 2
		if (params && query.regex.test(params)) score += 1
		const exact =
			local.toLowerCase() === query.lowerRaw ||
			op.fn.toLowerCase() === query.lowerRaw
		return { score, exact }
	}
	const localNorm = normalizeIdentifierText(local)
	const fnNorm = normalizeIdentifierText(op.fn)
	const domainNorm = normalizeIdentifierText(op.domain)
	const domainWords = new Set(domainNorm.split(' '))
	const endpointNorm = normalizeIdentifierText(op.endpoint)
	const summaryNorm = normalizeIdentifierText(op.summary)
	const paramsNorm = normalizeIdentifierText(params)
	let score = 0
	for (const token of query.tokens) {
		// A whole domain word outranks the same text inside another domain's method name.
		if (domainWords.has(token)) score += 5
		else if (localNorm.includes(token) || local.toLowerCase().includes(token))
			score += 3
		else if (endpointNorm.includes(token)) score += 2
		else if (summaryNorm.includes(token)) score += 1
		else if (paramsNorm.includes(token)) score += 1
		else return { score: 0, exact: false }
	}
	const joined = query.tokens.join(' ')
	const fnWords = new Set(fnNorm.split(' ').filter(Boolean))
	let exact = false
	if (
		fnNorm === joined ||
		localNorm === joined ||
		op.fn.toLowerCase() === query.lowerRaw
	) {
		exact = true
		score += 12
	} else if (
		fnWords.size === query.tokens.length &&
		query.tokens.every((t) => fnWords.has(t))
	) {
		exact = true
		score += 10
	}
	if (domainNorm === joined) score += 4
	return { score, exact }
}

/** Name match for a type or field: exact (normalized), all words, or regex. */
function scoreName(
	name: string,
	summary: string,
	query: CompiledSearchQuery,
): { score: number; exact: boolean } {
	if (query.mode === 'regex') {
		if (query.regex.test(name))
			return { score: 6, exact: name.toLowerCase() === query.lowerRaw }
		return summary && query.regex.test(summary)
			? { score: 1, exact: false }
			: { score: 0, exact: false }
	}
	const norm = normalizeIdentifierText(name)
	const joined = query.tokens.join(' ')
	if (norm === joined || name.toLowerCase() === query.lowerRaw)
		return { score: 14, exact: true }
	const words = new Set(norm.split(' '))
	if (query.tokens.every((t) => words.has(t))) return { score: 6, exact: false }
	if (query.tokens.every((t) => norm.includes(t)))
		return { score: 3, exact: false }
	const summaryNorm = normalizeIdentifierText(summary)
	return summary && query.tokens.every((t) => summaryNorm.includes(t))
		? { score: 1, exact: false }
		: { score: 0, exact: false }
}

export async function searchCatalog(
	store: CatalogStore,
	input: SearchInput,
): Promise<DiscoveryPage> {
	const q = input.q?.trim() || undefined
	if (!q && !input.path)
		throw domainError(
			'INVALID_INPUT',
			'Pass a query, a --path glob, or both.',
			{
				hint: `tap search 'posthog/**/alert*'  or  tap search 'domain rating' --path 'ahrefs/**'`,
			},
		)
	const kind = input.kind ?? 'all'
	const limit = input.limit ?? DEFAULT_LIMIT
	const offset = input.offset ?? 0
	const globQuery = q?.includes('/') && !isExplicitRegex(q) ? q : undefined
	const keywords = q && !globQuery ? compileSearchQuery(q) : undefined

	const filters = [globQuery, input.path].filter((p): p is string => !!p)
	const matchers = filters.map(pathMatcher)
	let libs = store.sites.map((s) => s.lib)
	for (const filter of filters) {
		const reach = new Set(sitesUnder(store, filter))
		libs = libs.filter((lib) => reach.has(lib))
	}
	const opFilter = (op: OpsViewRow) =>
		matchers.every((m) => m(op.path)) &&
		(!input.effect || op.effect === input.effect) &&
		(!input.billable || op.billable === 1)
	// Effect and billing describe operations: they leave no type or field.
	const opsOnly = input.effect !== undefined || input.billable === true
	const ops = (await store.rows('ops', libs)).filter(opFilter)
	// Under a path, types and fields are those its operations reach.
	const scope =
		filters.length > 0 && !opsOnly
			? await reachedTypes(store, libs, ops)
			: undefined
	const inScope = (ref: string) => !scope || scope.has(ref)
	const wantOps = kind === 'all' || kind === 'op'
	const wantTypes =
		!opsOnly && (kind === 'type' || (keywords && kind === 'all'))
	const wantFields =
		!opsOnly && (kind === 'field' || (keywords && kind === 'all'))

	const hits: Hit[] = []
	if (wantOps) {
		if (!keywords) for (const op of ops) hits.push(opHit(op, false, 0))
		else {
			const params = new Map<string, string[]>()
			for (const f of await store.rows('op_fields', libs))
				if (f.dir === 'in') {
					const list = params.get(f.path)
					if (list) list.push(f.field)
					else params.set(f.path, [f.field])
				}
			for (const op of ops) {
				const s = scoreOperation(
					op,
					(params.get(op.path) ?? []).join(' '),
					keywords,
				)
				if (s.score > 0) hits.push(opHit(op, s.exact, s.score))
			}
		}
	}
	if (wantTypes)
		for (const t of await store.rows('schemas', libs)) {
			if (!inScope(t.ref)) continue
			const s = keywords
				? scoreName(t.name, t.summary, keywords)
				: { score: 1, exact: false }
			if (s.score > 0)
				hits.push({
					kind: 'type',
					target: t.ref,
					...s,
					effect: '',
					in: '',
					out: '',
					summary: t.summary ? `${t.kind}: ${t.summary}` : t.kind,
				})
		}
	if (wantFields) {
		const fieldHits = (await store.rows('schema_fields', libs))
			.filter((f) => inScope(f.ref))
			.map((f) => ({
				f,
				s: keywords
					? scoreName(f.field, '', keywords)
					: { score: 2, exact: false },
			}))
			.filter((x) => x.s.score > 1)
		if (fieldHits.length) {
			const usedBy = await reachingOps(
				store,
				libs,
				fieldHits.map((x) => x.f.ref),
				scope ? new Set(ops.map((op) => op.path)) : undefined,
			)
			for (const { f, s } of fieldHits) {
				const users = usedBy.get(f.ref) ?? []
				hits.push({
					kind: 'field',
					target: `${f.ref}.${f.field}`,
					exact: s.exact,
					score: s.score,
					effect: '',
					in: '',
					out: '',
					summary: users.length
						? `used by ${users.slice(0, MAX_USED_BY).join(', ')}${users.length > MAX_USED_BY ? ` (+${users.length - MAX_USED_BY})` : ''}`
						: 'used by no operation',
				})
			}
		}
	}

	if (keywords)
		hits.sort(
			(a, b) =>
				Number(b.exact) - Number(a.exact) ||
				b.score - a.score ||
				KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
				a.target.length - b.target.length ||
				a.target.localeCompare(b.target),
		)
	else
		hits.sort(
			(a, b) =>
				KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
				a.target.localeCompare(b.target),
		)

	const total = hits.length
	const command = (at: number) =>
		commandLine('search', [
			q,
			input.path && `--path=${input.path}`,
			input.kind && `--kind=${input.kind}`,
			input.effect && `--effect=${input.effect}`,
			input.billable && '--billable',
			limit !== DEFAULT_LIMIT && `--limit=${limit}`,
			at > 0 && `--offset=${at}`,
		])
	const mixed = hits.some((h) => h.kind !== 'op')
	const header = mixed
		? ['kind', 'target', 'effect', 'in', 'out', 'summary']
		: ['path', 'effect', 'in', 'out', 'summary']
	const row = (h: Hit) =>
		mixed
			? [h.kind, h.target, h.effect, h.in, h.out, h.summary]
			: [h.target, h.effect, h.in, h.out, h.summary]

	if (total === 0) {
		const near =
			globQuery && !isGlobTarget(globQuery)
				? suggestOperationRef(
						globQuery,
						(await store.rows('ops', libs)).map((op) => op.path),
					).didYouMean
				: undefined
		return {
			text: csvText(header, []),
			notices: [
				near && near !== globQuery
					? `No operation "${globQuery}". Did you mean "${near}"? ${commandLine('peek', [near])}`
					: globQuery
						? `No ${kind === 'all' ? 'operation' : kind} matches "${globQuery}". Browse instead: ${commandLine('list', [globQuery.split(/[*?{(]/)[0]!.replace(/\/[^/]*$/, '') || undefined])}`
						: `No match: try fewer keywords, an alternation (backlink|refdomain) or a path glob (posthog/**/alert*).`,
			],
		}
	}
	if (offset >= total)
		return {
			text: csvText(header, []),
			notices: [
				`Offset ${offset} is past the last of ${total} matches. First page: ${command(0)}`,
			],
		}
	return fitRows(
		Math.min(limit, total - offset),
		LIST_BUDGET_BYTES,
		(count) => {
			const end = offset + count
			const more = end < total
			const shown = hits.slice(offset, end)
			const peek = [
				...new Set(
					shown
						.slice(0, 3)
						.map((h) =>
							h.kind === 'field'
								? h.target.slice(0, h.target.lastIndexOf('.'))
								: h.target,
						),
				),
			]
			return {
				text: csvText(header, shown.map(row)),
				...(more ? { continue: command(end) } : {}),
				notices: [
					...(offset > 0 || more
						? [`Showing ${offset + 1}-${end}/${total} matches.`]
						: []),
					`Inspect: ${commandLine('peek', peek)}`,
				],
			}
		},
	)
}

/** Every named type the given operations reach through any chain of types. */
async function reachedTypes(
	store: CatalogStore,
	libs: readonly string[],
	ops: readonly OpsViewRow[],
): Promise<Set<string>> {
	const forward = new Map<string, string[]>()
	for (const e of await store.rows('schema_edges', libs)) {
		const list = forward.get(e.from_ref)
		if (list) list.push(e.to_ref)
		else forward.set(e.from_ref, [e.to_ref])
	}
	const seen = new Set<string>()
	const queue = ops.map((op) => op.path)
	while (queue.length) {
		for (const to of forward.get(queue.pop()!) ?? []) {
			if (seen.has(to)) continue
			seen.add(to)
			queue.push(to)
		}
	}
	return seen
}

/** For each type ref, the operations that reach it through any chain of types, sorted. */
async function reachingOps(
	store: CatalogStore,
	libs: readonly string[],
	refs: readonly string[],
	within?: ReadonlySet<string>,
): Promise<Map<string, string[]>> {
	const reverse = new Map<string, string[]>()
	for (const e of await store.rows('schema_edges', libs)) {
		const list = reverse.get(e.to_ref)
		if (list) list.push(e.from_ref)
		else reverse.set(e.to_ref, [e.from_ref])
	}
	const out = new Map<string, string[]>()
	for (const ref of new Set(refs)) {
		const seen = new Set([ref])
		const queue = [ref]
		const ops = new Set<string>()
		while (queue.length) {
			for (const from of reverse.get(queue.shift()!) ?? []) {
				if (seen.has(from)) continue
				seen.add(from)
				if (from.includes('#')) queue.push(from)
				else if (!within || within.has(from)) ops.add(from)
			}
		}
		out.set(
			ref,
			[...ops].sort((a, b) => a.length - b.length || a.localeCompare(b)),
		)
	}
	return out
}
