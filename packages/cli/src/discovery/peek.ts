// `tap peek <targets...>`: bounded TypeScript for operations (`<op>`), their
// fixed slots (`<op>#params` / `<op>#response`) and named types
// (`<site>#<Type>`, or a bare `<Type>` unique across sites). One budget covers
// the whole reply (10 KB, 12 KB at depth >= 3); types that did not fit come
// back as `remaining` anchors, and a single declaration larger than the
// budget is written whole to a spill file and previewed (`truncated`).
import type { RenderTsResult } from '@celados/tap-core'

import { domainError } from '@celados/argc'
import {
	DEEP_RENDER_BUDGET_BYTES,
	DEFAULT_RENDER_BUDGET_BYTES,
	nearestCandidate,
	suggestOperationRef,
	TapError,
} from '@celados/tap-core'

import type { CatalogStore } from '../catalog.ts'

import { siteForPath } from '../catalog.ts'
import {
	commandLine,
	type DiscoveryPage,
	renderedBytes,
	spillText,
	utf8Bytes,
} from './format.ts'

export type PeekDepth = 0 | 1 | 2 | 3 | 4

type PeekInput = {
	readonly targets: readonly string[]
	readonly depth?: PeekDepth | undefined
}

const MAX_REMAINING = 20
const PREVIEW_BYTES = 2 * 1024
/** Below this much budget left, a further target is not rendered at all. */
const MIN_TARGET_BYTES = 1024
/** First guess of the `$tap:` header's size; the budget covers the whole printed reply. */
const DISCLOSURE_RESERVE_BYTES = 1024
const MAX_FIT_ATTEMPTS = 6

type Resolved = { readonly site: string; readonly ref: string }

async function resolveTarget(
	store: CatalogStore,
	target: string,
): Promise<Resolved> {
	const hash = target.indexOf('#')
	const left = hash < 0 ? target : target.slice(0, hash)

	if (hash < 0 && !target.includes('/')) {
		const site = store.sites.find((s) => s.lib === target)
		const matches = (await store.rows('schemas')).filter(
			(t) => t.name === target,
		)
		if (matches.length === 1)
			return { site: matches[0]!.site, ref: matches[0]!.ref }
		if (matches.length > 1) {
			const candidates = matches.map((t) => t.ref).sort()
			throw domainError(
				'AMBIGUOUS_SYMBOL',
				`Type "${target}" exists in ${candidates.length} sites. Qualify it with "<site>#<Type>".`,
				{
					hint: commandLine('peek', candidates),
					data: { symbol: target, candidates },
				},
			)
		}
		if (site)
			throw domainError(
				'NOT_A_TARGET',
				`"${target}" is a site, not an operation or type.`,
				{
					hint: commandLine('list', [target]),
					data: { site: target },
				},
			)
		const names = [...new Set((await store.rows('schemas')).map((t) => t.name))]
		const near = nearestCandidate(target, names)
		const refs = near
			? (await store.rows('schemas'))
					.filter((t) => t.name === near)
					.map((t) => t.ref)
					.sort()
			: []
		throw domainError(
			'UNKNOWN_SYMBOL',
			`No type "${target}" in any installed site.`,
			{
				hint: refs.length
					? `Did you mean ${refs.map((r) => `"${r}"`).join(', ')}? ${commandLine('peek', refs)}`
					: `Search names and fields: ${commandLine('search', [target])}`,
				data: { symbol: target, ...(refs.length ? { didYouMean: refs } : {}) },
			},
		)
	}

	const site = siteForPath(store.sites, left)
	if (!site)
		throw domainError('UNKNOWN_PATH', `No installed site serves "${target}".`, {
			hint: 'Browse sites: tap list',
			data: { target, sites: store.sites.map((s) => s.lib) },
		})
	if (left === site.lib) {
		if (hash < 0)
			throw domainError(
				'NOT_A_TARGET',
				`"${target}" is a site, not an operation or type.`,
				{
					hint: commandLine('list', [target]),
					data: { site: target },
				},
			)
		return { site: site.lib, ref: target }
	}

	const ops = await store.rows('ops', [site.lib])
	if (ops.some((op) => op.path === left)) return { site: site.lib, ref: target }
	if (ops.some((op) => op.path.startsWith(`${left}/`)))
		throw domainError(
			'NOT_A_TARGET',
			`"${left}" is a directory, not an operation.`,
			{
				hint: commandLine('list', [left]),
				data: { path: left },
			},
		)
	const { didYouMean, siblings } = suggestOperationRef(
		left,
		ops.map((op) => op.path),
	)
	throw new TapError({
		kind: 'UnknownOperation',
		message: `Unknown operation "${left}".`,
		suggestions: [
			didYouMean
				? `Did you mean "${didYouMean}"? ${commandLine('peek', [didYouMean + target.slice(left.length)])}`
				: `Search it: ${commandLine('search', [`${site.lib}/**/${left.split('/').pop()}*`])}`,
		],
		data: { path: left, ...(didYouMean ? { didYouMean } : {}), siblings },
	})
}

function spill(
	cacheDir: string,
	result: RenderTsResult,
): { bytes: number; lines: number; outFile: string } {
	return spillText(cacheDir, result.text, 'd.ts')
}

/** Leading whole lines of `text` within `budget` bytes. */
function preview(text: string, budget: number): string {
	const out: string[] = []
	let bytes = 0
	for (const line of text.split('\n')) {
		const size = utf8Bytes(line) + 1
		if (bytes + size > budget) break
		out.push(line)
		bytes += size
	}
	return `${out.join('\n')}\n// ... (preview; the full declaration is in $tap.truncated.outFile)`
}

export async function peekCatalog(
	store: CatalogStore,
	input: PeekInput,
	cacheDir: string,
): Promise<DiscoveryPage> {
	const depth = input.depth
	const budget =
		(depth ?? 2) >= 3 ? DEEP_RENDER_BUDGET_BYTES : DEFAULT_RENDER_BUDGET_BYTES
	const targets = [...new Set(input.targets)]
	const resolved: Resolved[] = []
	for (const target of targets)
		resolved.push(await resolveTarget(store, target))

	// Render with room kept for the header; when the printed reply still
	// overflows, keep that much more room and render again (whole
	// declarations drop out, `remaining` and the notices follow).
	let reserve = DISCLOSURE_RESERVE_BYTES
	let page = await renderPeek(
		store,
		targets,
		resolved,
		depth,
		budget,
		reserve,
		cacheDir,
	)
	for (let attempt = 1; attempt < MAX_FIT_ATTEMPTS; attempt++) {
		const over = renderedBytes(page) - budget
		if (over <= 0) break
		reserve += over + 64
		page = await renderPeek(
			store,
			targets,
			resolved,
			depth,
			budget,
			reserve,
			cacheDir,
		)
	}
	return page
}

async function renderPeek(
	store: CatalogStore,
	targets: readonly string[],
	resolved: readonly Resolved[],
	depth: PeekDepth | undefined,
	budget: number,
	reserve: number,
	cacheDir: string,
): Promise<DiscoveryPage> {
	const blocks: string[] = []
	const remaining: string[] = []
	const skipped: string[] = []
	const notices: string[] = []
	let truncated: DiscoveryPage['truncated']
	let used = 0
	let shown = 0
	let total = 0
	for (const [index, target] of resolved.entries()) {
		const left = budget - reserve - used
		if (index > 0 && left < MIN_TARGET_BYTES) {
			skipped.push(targets[index]!)
			continue
		}
		const result = await store.renderTs(target.site, target.ref, {
			...(depth !== undefined ? { depth } : {}),
			budgetBytes: Math.max(left, 0),
		})
		if (result.spilledSingleDecl) {
			if (truncated) {
				skipped.push(targets[index]!)
				continue
			}
			truncated = spill(cacheDir, result)
			const text = preview(
				result.text,
				Math.min(PREVIEW_BYTES, Math.max(left, 0)),
			)
			blocks.push(text)
			used += utf8Bytes(text) + 1
			notices.push(
				`${targets[index]} is one ${Math.ceil(result.bytes / 1024)} KB declaration; search the full file: rg '<field>' ${truncated.outFile}`,
			)
			continue
		}
		blocks.push(result.text.trimEnd())
		used += result.bytes + 1
		shown += result.shownTypes
		total += result.totalTypes
		remaining.push(...result.remaining)
	}

	const unique = [...new Set(remaining)]
	if (unique.length) {
		const next = unique.slice(0, 2)
		notices.unshift(
			`Reached ${budget / 1024} KB budget (${shown}/${total} types shown). Drill specific branches: ${commandLine('peek', [...next, `--depth=${Math.max(depth ?? 2, 2)}`])}`,
		)
	}
	if (skipped.length)
		notices.unshift(
			`Budget spent before ${skipped.join(', ')}; peek separately: ${commandLine('peek', skipped)}`,
		)
	return {
		text: `${blocks.join('\n\n')}\n`,
		remaining: [
			...unique.slice(0, MAX_REMAINING),
			...(unique.length > MAX_REMAINING
				? [`... (+${unique.length - MAX_REMAINING} more)`]
				: []),
		],
		notices,
		...(truncated ? { truncated } : {}),
	}
}
