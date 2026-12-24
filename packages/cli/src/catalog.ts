// The discovery catalog `list` / `search` / `peek` / `query` read: backed by the
// local derived immutable SQLite snapshot (`catalog-db.ts`). View queries read
// SQLite directly without importing site JS modules; `renderTs` loads only the
// targeted site's `./discovery` entry on demand for `peek` and `query --project`.
import type {
	NoteViewRow,
	OpFieldViewRow,
	OpsViewRow,
	RenderTsOptions,
	RenderTsResult,
	SchemaEdgeIndexRow,
	SchemaFieldIndexRow,
	SchemaViewRow,
	SiteDiscoveryModule,
} from '@celados/tap-core'
import type { DatabaseSync } from 'node:sqlite'

import type { TapPaths } from './paths.ts'

import {
	isCorruptDbError,
	openCatalogDbReadOnly,
	withCatalogSnapshot,
} from './catalog-db.ts'
import {
	type BrokenSiteEntry,
	type InstalledSiteRecord,
	loadSiteDiscovery,
	scanInstalledSites,
} from './installed-sites.ts'

type CatalogRows = {
	readonly ops: OpsViewRow
	readonly op_fields: OpFieldViewRow
	readonly schemas: SchemaViewRow
	readonly notes: NoteViewRow
	readonly schema_fields: SchemaFieldIndexRow
	readonly schema_edges: SchemaEdgeIndexRow
}

type CatalogView = keyof CatalogRows

const VIEW_SELECT: Readonly<Record<CatalogView, string>> = {
	ops: 'SELECT path, site, domain, fn, effect, billable, in_depth, in_types, out_depth, out_types, response_kind, method, endpoint, summary FROM _ops',
	op_fields: 'SELECT path, dir, field, required, type_name FROM _op_fields',
	schemas: 'SELECT ref, site, name, kind, summary FROM _schemas',
	notes: 'SELECT scope, content FROM _notes',
	schema_fields: 'SELECT ref, field FROM _schema_fields',
	schema_edges: 'SELECT from_ref, to_ref FROM _schema_edges',
}

export type CatalogStore = {
	/** Installed sites by lib, from their manifests alone. */
	readonly sites: readonly InstalledSiteRecord[]
	/** Registered sites whose package no longer loads. */
	readonly broken: readonly BrokenSiteEntry[]
	/** One view's rows for the given sites (default: all), in site order. */
	readonly rows: <V extends CatalogView>(
		view: V,
		sites?: readonly string[],
	) => Promise<readonly CatalogRows[V][]>
	/** A site's bounded TypeScript rendering of an operation, slot or type. */
	readonly renderTs: (
		site: string,
		ref: string,
		options?: RenderTsOptions,
	) => Promise<RenderTsResult>
	/** Releases any open read-only SQLite handle. */
	readonly close: () => void
}

/** The installed site an `OperationRef`, `<site>#<Type>` or directory belongs to. */
export function siteForPath<T extends { readonly lib: string }>(
	sites: readonly T[],
	path: string,
): T | undefined {
	const bare = path.split('#')[0]!
	return sites
		.filter((s) => bare === s.lib || bare.startsWith(`${s.lib}/`))
		.sort((a, b) => b.lib.length - a.lib.length)[0]
}

function queryView<V extends CatalogView>(
	db: DatabaseSync,
	view: V,
	libs: readonly string[],
	allSitesCount: number,
): CatalogRows[V][] {
	if (libs.length === 0) return []
	const baseSql = VIEW_SELECT[view]
	if (libs.length === allSitesCount) {
		return db
			.prepare(`${baseSql} ORDER BY rowid`)
			.all() as unknown as CatalogRows[V][]
	}
	const placeholders = libs.map(() => '?').join(', ')
	return db
		.prepare(`${baseSql} WHERE site IN (${placeholders}) ORDER BY rowid`)
		.all(...libs) as unknown as CatalogRows[V][]
}

export function openCatalog(paths: TapPaths): CatalogStore {
	const { sites, broken } = scanInstalledSites(paths)
	const byLib = new Map(sites.map((site) => [site.lib, site]))
	const modules = new Map<string, Promise<SiteDiscoveryModule>>()
	const rowCache = new Map<string, readonly unknown[]>()
	let openDb: DatabaseSync | undefined

	const closeDb = () => {
		if (!openDb) return
		try {
			openDb.close()
		} catch {
			// Ignore close errors.
		}
		openDb = undefined
	}

	const discovery = (lib: string) => {
		let mod = modules.get(lib)
		if (!mod) {
			const site = byLib.get(lib)
			if (!site) throw new Error(`catalog: unknown site ${lib}`)
			mod = loadSiteDiscovery(site)
			modules.set(lib, mod)
		}
		return mod
	}

	return {
		sites,
		broken,
		async rows(view, libs = sites.map((site) => site.lib)) {
			if (libs.length === 0) return []
			const cacheKey = `${view}\0${libs.join('\0')}`
			const cached = rowCache.get(cacheKey)
			if (cached) return cached as CatalogRows[typeof view][]

			if (openDb) {
				try {
					const rows = queryView(openDb, view, libs, sites.length)
					rowCache.set(cacheKey, rows)
					return rows
				} catch (error) {
					if (!isCorruptDbError(error)) throw error
					closeDb()
				}
			}

			const rows = await withCatalogSnapshot(paths, async (snapshot) => {
				const db = openCatalogDbReadOnly(snapshot.dbPath, snapshot.fingerprint)
				try {
					const result = queryView(db, view, libs, sites.length)
					openDb = db
					return result
				} catch (error) {
					db.close()
					throw error
				}
			})
			rowCache.set(cacheKey, rows)
			return rows
		},
		async renderTs(lib, ref, options) {
			return (await discovery(lib)).renderTs(ref, options)
		},
		close: closeDb,
	}
}
