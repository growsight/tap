// `tap list [path]`: the catalog as directories. Four shapes, by what `path`
// names: the root or a namespace (`google`) lists sites as `entry,depth,ops,
// description`; a site lists its domains as `entry,ops,rw`; a domain, or a
// flat site, lists operations as `op,effect,in,out,summary`.
import type { OpsViewRow } from '@celados/tap-core'

import { domainError } from '@celados/argc'
import { nearestCandidate } from '@celados/tap-core'

import type { CatalogStore } from '../catalog.ts'
import type { InstalledSiteRecord } from '../installed-sites.ts'

import { siteForPath } from '../catalog.ts'
import {
	commandLine,
	complexityCell,
	csvText,
	type DiscoveryPage,
	effectCell,
	fitRows,
	LIST_BUDGET_BYTES,
	noteLine,
	rwCell,
} from './format.ts'

type ListInput = {
	readonly path?: string | undefined
	readonly depth?: 1 | 2 | undefined
	readonly limit?: number | undefined
	readonly offset?: number | undefined
}

const DEFAULT_LIMIT = 50

type Row = readonly (string | number)[]

type Listing = {
	readonly header: readonly string[]
	readonly rows: readonly Row[]
	readonly noun: string
	readonly notices: readonly string[]
}

function opRow(op: OpsViewRow, name: string): Row {
	return [
		name,
		effectCell(op),
		complexityCell(op.in_depth, op.in_types),
		complexityCell(op.out_depth, op.out_types),
		op.summary,
	]
}

const OP_HEADER = ['op', 'effect', 'in', 'out', 'summary']

/** `posthog v0.3.0 (2961 ops) | creds: apiKey | pins: projectId | options: region | paginate` */
function siteFacts(site: InstalledSiteRecord, ops: number): string {
	const m = site.manifest
	const pinKeys = m.pins ? Object.keys(m.pins) : []
	const optionKeys = m.options ? Object.keys(m.options) : []
	return [
		`${site.lib} v${m.version} (${ops} ops)`,
		m.requiredCredentials.length &&
			`creds: ${m.requiredCredentials.join(', ')}`,
		pinKeys.length > 0 && `pins: ${pinKeys.join(', ')}`,
		optionKeys.length > 0 && `options: ${optionKeys.join(', ')}`,
		m.billing && `billing: ${m.billing.unit}`,
		m.hasPagination && 'paginate',
	]
		.filter(Boolean)
		.join(' | ')
}

export async function listCatalog(
	store: CatalogStore,
	input: ListInput,
): Promise<DiscoveryPage> {
	const path = (input.path ?? '').replace(/^\/+|\/+$/g, '')
	const depth = input.depth ?? 1
	const limit = input.limit ?? DEFAULT_LIMIT
	const offset = input.offset ?? 0
	const listing = await resolveListing(store, path, depth)

	const total = listing.rows.length
	const command = (at: number) =>
		commandLine('list', [
			path || undefined,
			depth !== 1 && `--depth=${depth}`,
			limit !== DEFAULT_LIMIT && `--limit=${limit}`,
			at > 0 && `--offset=${at}`,
		])
	if (total > 0 && offset >= total)
		return {
			text: csvText(listing.header, []),
			notices: [
				`Offset ${offset} is past the last of ${total} ${listing.noun}. First page: ${command(0)}`,
			],
		}
	return fitRows(
		Math.min(limit, total - offset),
		LIST_BUDGET_BYTES,
		(shown) => {
			const end = offset + shown
			const more = end < total
			const notices = [...listing.notices]
			if (offset > 0 || more)
				notices.unshift(
					`Showing ${total ? offset + 1 : 0}-${end}/${total} ${listing.noun}.${
						more
							? ` Narrow with: ${commandLine('search', [`${path ? `${path}/` : ''}**/<pattern>`])}`
							: ''
					}`,
				)
			return {
				text: csvText(listing.header, listing.rows.slice(offset, end)),
				...(more ? { continue: command(end) } : {}),
				notices,
			}
		},
	)
}

async function resolveListing(
	store: CatalogStore,
	path: string,
	depth: 1 | 2,
): Promise<Listing> {
	const sites = store.sites
	const owner = siteForPath(sites, path)

	if (!owner) {
		if (!path && !sites.length)
			return {
				header: ['entry', 'depth', 'ops', 'description'],
				rows: [],
				noun: 'entries',
				notices: [
					'No sites installed: tap site.install <site> (e.g. ahrefs, posthog, google/ads)',
				],
			}
		const under = sites.filter((s) => !path || s.lib.startsWith(`${path}/`))
		if (!under.length) throw unknownPath(path, directoryPaths(sites))
		return namespaceListing(store, path, under, depth)
	}

	const ops = await store.rows('ops', [owner.lib])
	const notes = await store.rows('notes', [owner.lib])
	const noteFor = (scope: string) =>
		notes
			.filter((n) => n.scope === scope)
			.map((n) => `Note: ${noteLine(n.content)}`)
	const prefix = `${owner.lib}/`

	if (path === owner.lib) {
		const facts = [siteFacts(owner, ops.length), ...noteFor(owner.lib)]
		if (owner.manifest.flat || depth === 2)
			return {
				header: OP_HEADER,
				rows: ops.map((op) => opRow(op, op.path.slice(prefix.length))),
				noun: 'ops',
				notices: facts,
			}
		const domains = Map.groupBy(ops, (op) => op.domain)
		return {
			header: ['entry', 'ops', 'rw'],
			rows: [...domains.entries()]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([domain, rows]) => [`${domain}/`, rows.length, rwCell(rows)]),
			noun: 'domains',
			notices: facts,
		}
	}

	const rest = path.slice(prefix.length)
	const domainOps = owner.manifest.flat
		? []
		: ops.filter((op) => op.domain === rest)
	if (domainOps.length)
		return {
			header: OP_HEADER,
			rows: domainOps.map((op) => opRow(op, op.fn)),
			noun: 'ops',
			notices: noteFor(path),
		}
	if (ops.some((op) => op.path === path))
		throw domainError(
			'NOT_A_DIRECTORY',
			`"${path}" is an operation, not a directory.`,
			{ hint: commandLine('peek', [path]), data: { path } },
		)
	const domains = owner.manifest.flat
		? []
		: [...new Set(ops.map((op) => `${owner.lib}/${op.domain}`))]
	throw unknownPath(path, [...domains, ...ops.map((op) => op.path)])
}

/** The root or a namespace: one row per child directory (or per grandchild at depth 2). */
async function namespaceListing(
	store: CatalogStore,
	path: string,
	under: readonly InstalledSiteRecord[],
	depth: 1 | 2,
): Promise<Listing> {
	const base = path ? `${path}/` : ''
	const ops = await store.rows(
		'ops',
		under.map((s) => s.lib),
	)
	const opsOf = (lib: string) => ops.filter((op) => op.site === lib)
	const siteDepth = (site: InstalledSiteRecord) => (site.manifest.flat ? 1 : 2)

	type Entry = {
		entry: string
		depth: number
		ops: number
		description: string
	}
	const children = new Map<string, InstalledSiteRecord[]>()
	for (const site of under) {
		const child = site.lib.slice(base.length).split('/')[0]!
		children.set(child, [...(children.get(child) ?? []), site])
	}

	const entries: Entry[] = []
	for (const [child, sites] of [...children.entries()].sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		const childPath = `${base}${child}`
		const site = sites.find((s) => s.lib === childPath)
		if (depth === 2 && site && !site.manifest.flat) {
			for (const [domain, rows] of Map.groupBy(
				opsOf(site.lib),
				(op) => op.domain,
			))
				entries.push({
					entry: `${child}/${domain}/`,
					depth: 1,
					ops: rows.length,
					description: rwCell(rows),
				})
			continue
		}
		if (depth === 2 && !site) {
			for (const inner of sites.sort((a, b) => a.lib.localeCompare(b.lib)))
				entries.push({
					entry: `${inner.lib.slice(base.length)}/`,
					depth: siteDepth(inner),
					ops: opsOf(inner.lib).length,
					description: inner.manifest.description ?? '',
				})
			continue
		}
		entries.push({
			entry: `${child}/`,
			depth: site ? siteDepth(site) : 1 + Math.max(...sites.map(siteDepth)),
			ops: sites.reduce((n, s) => n + opsOf(s.lib).length, 0),
			description: site
				? (site.manifest.description ?? '')
				: sites.length === 1
					? `${sites[0]!.lib.slice(childPath.length + 1)}: ${sites[0]!.manifest.description ?? ''}`
					: `${sites.length} sites: ${sites
							.map((s) => s.lib.slice(childPath.length + 1))
							.sort()
							.join(', ')}`,
		})
	}
	return {
		header: ['entry', 'depth', 'ops', 'description'],
		rows: entries.map((e) => [e.entry, e.depth, e.ops, e.description]),
		noun: 'entries',
		notices: store.broken.map(
			(b) =>
				`${b.lib} failed to load; ${b.source === 'install' ? `reinstall: tap site.install ${b.lib}` : 'regenerate the linked package (bun run codegen).'}`,
		),
	}
}

function directoryPaths(sites: readonly InstalledSiteRecord[]): string[] {
	const dirs = new Set<string>()
	for (const site of sites) {
		const parts = site.lib.split('/')
		for (let i = 1; i <= parts.length; i++)
			dirs.add(parts.slice(0, i).join('/'))
	}
	return [...dirs]
}

function unknownPath(path: string, candidates: readonly string[]) {
	const didYouMean = nearestCandidate(path, candidates)
	return domainError('UNKNOWN_PATH', `No directory "${path}" in the catalog.`, {
		hint: didYouMean
			? `Did you mean "${didYouMean}"? ${commandLine('list', [didYouMean])}`
			: `Browse from the top: tap list`,
		data: { path, ...(didYouMean ? { didYouMean } : {}) },
	})
}
