// Local derived immutable SQLite discovery database and 4-state lifecycle
// state machine (P-0007 §3.3):
//   1. Lazy Auto-Build: compute fingerprint from manifests alone; hydrate into
//      a unique temp file with `PRAGMA journal_mode = MEMORY` (never WAL),
//      re-verify manifests/fingerprint before publish (anti-interleaving), then
//      atomically `renameSync`.
//   2. Eager Warmup: `site.{install, link, remove}` warm the new snapshot and
//      prune expired snapshots older than the 60s grace period.
//   3. Explicit Rebuild: `tap site.rebuild` syncs dev checkouts via
//      `ensureDevSiteBuilt`, forces a fresh atomic rebuild, and prunes old DBs.
//   4. Fail-Safe Recovery: corrupt/truncated `.db` is deleted and rebuilt once
//      before failing closed with a `tap site.rebuild` hint.
//
// Execution (`repl.exec`, `--help`, `project.*`, `sdk.generate`)
// never imports or touches this module.
import { DISCOVERY_ABI_VERSION, TapError } from '@celados/tap-core'
import { createHash, randomUUID } from 'node:crypto'
import {
	existsSync,
	mkdirSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import type { TapPaths } from './paths.ts'

import { ensureDevSiteBuilt } from './ensure-site.ts'
import {
	assertCompatibleDiscoveryAbi,
	type BrokenSiteEntry,
	type InstalledSiteRecord,
	listRegisteredSites,
	loadSiteDiscovery,
	scanInstalledSites,
} from './installed-sites.ts'

export const CATALOG_DB_SCHEMA_VERSION = 1
const SNAPSHOT_GC_GRACE_MS = 60_000
const MAX_BUILD_ATTEMPTS = 4

const CATALOG_DB_DDL = `
CREATE TABLE _meta (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE _ops (
	path          TEXT PRIMARY KEY,
	site          TEXT NOT NULL,
	domain        TEXT NOT NULL,
	fn            TEXT NOT NULL,
	effect        TEXT NOT NULL,
	billable      INTEGER NOT NULL,
	in_depth      INTEGER NOT NULL,
	in_types      INTEGER NOT NULL,
	out_depth     INTEGER NOT NULL,
	out_types     INTEGER NOT NULL,
	response_kind TEXT NOT NULL,
	method        TEXT NOT NULL,
	endpoint      TEXT NOT NULL,
	summary       TEXT NOT NULL
);

CREATE TABLE _op_fields (
	site      TEXT NOT NULL,
	path      TEXT NOT NULL,
	dir       TEXT NOT NULL,
	field     TEXT NOT NULL,
	required  INTEGER NOT NULL,
	type_name TEXT NOT NULL
);

CREATE TABLE _schemas (
	ref     TEXT PRIMARY KEY,
	site    TEXT NOT NULL,
	name    TEXT NOT NULL,
	kind    TEXT NOT NULL,
	summary TEXT NOT NULL
);

CREATE TABLE _notes (
	site    TEXT NOT NULL,
	scope   TEXT NOT NULL,
	content TEXT NOT NULL
);

CREATE TABLE _schema_fields (
	site  TEXT NOT NULL,
	ref   TEXT NOT NULL,
	field TEXT NOT NULL
);

CREATE TABLE _schema_edges (
	site     TEXT NOT NULL,
	from_ref TEXT NOT NULL,
	to_ref   TEXT NOT NULL
);

CREATE VIEW ops AS
	SELECT path, site, domain, fn, effect, billable,
	       in_depth, in_types, out_depth, out_types,
	       response_kind, method, endpoint, summary
	FROM _ops;

CREATE VIEW op_fields AS
	SELECT path, dir, field, required, type_name
	FROM _op_fields;

CREATE VIEW schemas AS
	SELECT ref, site, name, kind, summary
	FROM _schemas;

CREATE VIEW notes AS
	SELECT scope, content
	FROM _notes;
`

const CATALOG_DB_INDEXES = `
CREATE INDEX idx_ops_site_domain ON _ops(site, domain);
CREATE INDEX idx_ops_effect_billable ON _ops(effect, billable);
CREATE INDEX idx_op_fields_site_dir ON _op_fields(site, dir);
CREATE INDEX idx_op_fields_path ON _op_fields(path, dir);
CREATE INDEX idx_op_fields_field ON _op_fields(field);
CREATE INDEX idx_schemas_site ON _schemas(site);
CREATE INDEX idx_schemas_name ON _schemas(name);
CREATE INDEX idx_notes_site_scope ON _notes(site, scope);
CREATE INDEX idx_schema_fields_site ON _schema_fields(site);
CREATE INDEX idx_schema_fields_field ON _schema_fields(field);
CREATE INDEX idx_schema_edges_site ON _schema_edges(site);
CREATE INDEX idx_schema_edges_from ON _schema_edges(from_ref);
CREATE INDEX idx_schema_edges_to ON _schema_edges(to_ref);
`

function siteManifestIdentity(site: InstalledSiteRecord): string {
	return (
		site.manifest.contentHash ??
		createHash('sha256').update(JSON.stringify(site.manifest)).digest('hex')
	)
}

/**
 * Deterministic fingerprint of the installed site set and view schema version,
 * computed strictly from lightweight `manifest.json` files.
 */
export function computeCatalogFingerprint(
	sites: readonly InstalledSiteRecord[],
): string {
	const hasher = createHash('sha256')
	hasher.update(
		`schema:${CATALOG_DB_SCHEMA_VERSION}\0abi:${DISCOVERY_ABI_VERSION}\0`,
	)
	for (const site of sites) {
		hasher.update(
			`${site.lib}\0${site.manifest.version}\0${site.manifest.discoveryAbiVersion ?? ''}\0${siteManifestIdentity(site)}\0${site.packageDir}\0`,
		)
	}
	return hasher.digest('hex').slice(0, 16)
}

export function catalogDbDir(paths: TapPaths): string {
	return join(paths.cacheDir, 'catalog')
}

export function catalogDbPath(paths: TapPaths, fingerprint: string): string {
	return join(catalogDbDir(paths), `${fingerprint}.db`)
}

export function isCorruptDbError(error: unknown): boolean {
	if (!error || typeof error !== 'object') return false
	const errcode = (error as { errcode?: unknown }).errcode
	if (
		errcode === 10 || // SQLITE_IOERR
		errcode === 11 || // SQLITE_CORRUPT
		errcode === 14 || // SQLITE_CANTOPEN
		errcode === 26 // SQLITE_NOTADB
	) {
		return true
	}
	const message =
		error instanceof Error
			? error.message
			: typeof (error as { message?: unknown }).message === 'string'
				? ((error as { message: string }).message ?? '')
				: ''
	return /database disk image is malformed|file is not a database|not a database|disk I\/O error|no such table: _meta|no such view:|catalog snapshot metadata mismatch/i.test(
		message,
	)
}

const PUBLISH_LOCK_FILENAME = '.publish.lock'

/**
 * Short-lived cross-process lock serializing snapshot publish (`renameSync`)
 * and GC (`statSync` + `rmSync`). Hydration itself runs lock-free in parallel;
 * the OS releases the SQLite fcntl lock automatically if a process dies.
 */
function withCatalogPublishLock<T>(paths: TapPaths, run: () => T): T {
	const dir = catalogDbDir(paths)
	mkdirSync(dir, { recursive: true })
	const lock = new DatabaseSync(join(dir, PUBLISH_LOCK_FILENAME))
	try {
		lock.exec('PRAGMA busy_timeout = 10000; BEGIN IMMEDIATE;')
		try {
			const value = run()
			lock.exec('COMMIT;')
			return value
		} catch (error) {
			try {
				lock.exec('ROLLBACK;')
			} catch {
				// Ignore rollback error if transaction already closed.
			}
			throw error
		}
	} finally {
		lock.close()
	}
}

function pruneSnapshotsLocked(
	paths: TapPaths,
	activeFingerprint: string,
	graceMs: number,
): number {
	const dir = catalogDbDir(paths)
	if (!existsSync(dir)) return 0
	// Re-read the current live registry fingerprint inside the lock so GC never
	// deletes a snapshot that a concurrent rebuild just promoted as current.
	const currentActiveFp = computeCatalogFingerprint(
		scanInstalledSites(paths).sites,
	)
	const protectedFiles = new Set([
		`${activeFingerprint}.db`,
		`${currentActiveFp}.db`,
	])
	const cutoff = Date.now() - graceMs
	let pruned = 0
	for (const entry of readdirSync(dir)) {
		if (protectedFiles.has(entry)) continue
		const isDbSnapshot = /^[0-9a-f]+\.db(?:-(?:wal|shm|journal))?$/.test(entry)
		const isTemp = entry.startsWith('.tmp-')
		if (!isDbSnapshot && !isTemp) continue
		const full = join(dir, entry)
		try {
			const stat = statSync(full)
			if (stat.mtimeMs > cutoff) continue
			rmSync(full, { force: true })
			if (/^[0-9a-f]+\.db$/.test(entry)) pruned++
		} catch {
			// Already removed concurrently.
		}
	}
	return pruned
}

/**
 * Safe snapshot GC: acquires the short publish/GC lock, re-reads the current
 * registry fingerprint and file mtimes inside the lock, and deletes stale
 * `.db` snapshots and leftover `.tmp-*` files only when they are not active
 * AND their `mtime` exceeds `graceMs` (default 60s).
 */
export function pruneCatalogSnapshots(
	paths: TapPaths,
	activeFingerprint: string,
	graceMs = SNAPSHOT_GC_GRACE_MS,
): number {
	const dir = catalogDbDir(paths)
	if (!existsSync(dir)) return 0
	return withCatalogPublishLock(paths, () =>
		pruneSnapshotsLocked(paths, activeFingerprint, graceMs),
	)
}

type BuildSnapshotOptions = {
	readonly force?: boolean
	readonly graceMs?: number
	/** Test hook invoked after temp DB close and before pre-publish fingerprint re-verification. */
	readonly onBeforePublish?: (ctx: {
		readonly fingerprint: string
		readonly tmpPath: string
		readonly attempt: number
	}) => void | Promise<void>
}

type BuildSnapshotResult = {
	readonly dbPath: string
	readonly fingerprint: string
	readonly sites: readonly InstalledSiteRecord[]
	readonly broken: readonly BrokenSiteEntry[]
	readonly operations: number
	readonly built: boolean
	readonly prunedSnapshots: number
	readonly elapsedMs: number
}

function assertDiscoveryAbisCompatible(
	sites: readonly InstalledSiteRecord[],
): void {
	for (const site of sites) {
		assertCompatibleDiscoveryAbi(site.manifest, site.source)
	}
}

export async function buildCatalogSnapshot(
	paths: TapPaths,
	options?: BuildSnapshotOptions,
): Promise<BuildSnapshotResult> {
	const startedAt = performance.now()
	const dir = catalogDbDir(paths)

	for (let attempt = 1; attempt <= MAX_BUILD_ATTEMPTS; attempt++) {
		const { sites, broken } = scanInstalledSites(paths)
		assertDiscoveryAbisCompatible(sites)
		const fingerprint = computeCatalogFingerprint(sites)
		const finalPath = catalogDbPath(paths, fingerprint)

		if (!options?.force && existsSync(finalPath)) {
			const prunedSnapshots = pruneCatalogSnapshots(
				paths,
				fingerprint,
				options?.graceMs ?? SNAPSHOT_GC_GRACE_MS,
			)
			let operations = 0
			try {
				const db = openCatalogDbReadOnly(finalPath, fingerprint)
				try {
					const row = db.prepare('SELECT COUNT(*) AS n FROM _ops').get() as {
						n: number
					}
					operations = row.n
				} finally {
					db.close()
				}
				return {
					dbPath: finalPath,
					fingerprint,
					sites,
					broken,
					operations,
					built: false,
					prunedSnapshots,
					elapsedMs: Math.round(performance.now() - startedAt),
				}
			} catch (error) {
				if (!isCorruptDbError(error)) throw error
				rmSync(finalPath, { force: true })
			}
		}

		// Hydrate all sites lock-free into a unique temp DB (WAL disabled).
		// Cache-bust each dynamic import by the manifest identity + attempt so
		// same-process retries always pick up newly generated bundle modules.
		const loaded = await Promise.all(
			sites.map(async (site) => ({
				site,
				mod: await loadSiteDiscovery(site, {
					cacheBust: `${siteManifestIdentity(site)}-${attempt}`,
				}),
			})),
		)

		// Reject any torn or unverified generation immediately: when the disk
		// manifest declares `contentHash`, both the loaded module's manifest and
		// the catalog's embedded `catalogFingerprint` must strictly equal it.
		const hasTornLoad = loaded.some((entry) => {
			const diskHash = entry.site.manifest.contentHash
			if (!diskHash) return false
			return (
				entry.mod.catalogFingerprint !== diskHash ||
				entry.mod.manifest.contentHash !== diskHash
			)
		})
		if (hasTornLoad) continue

		mkdirSync(dir, { recursive: true })
		const tmpPath = join(
			dir,
			`.tmp-${fingerprint}-${process.pid}-${randomUUID()}.db`,
		)
		let operations = 0
		try {
			const db = new DatabaseSync(tmpPath)
			try {
				// Never use WAL: a single self-contained file publishes atomically via rename.
				db.exec('PRAGMA journal_mode = MEMORY;')
				db.exec('PRAGMA synchronous = OFF;')
				db.exec('BEGIN;')
				db.exec(CATALOG_DB_DDL)

				const insertOp = db.prepare(
					'INSERT INTO _ops (path, site, domain, fn, effect, billable, in_depth, in_types, out_depth, out_types, response_kind, method, endpoint, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
				)
				const insertOpField = db.prepare(
					'INSERT INTO _op_fields (site, path, dir, field, required, type_name) VALUES (?, ?, ?, ?, ?, ?)',
				)
				const insertSchema = db.prepare(
					'INSERT INTO _schemas (ref, site, name, kind, summary) VALUES (?, ?, ?, ?, ?)',
				)
				const insertNote = db.prepare(
					'INSERT INTO _notes (site, scope, content) VALUES (?, ?, ?)',
				)
				const insertSchemaField = db.prepare(
					'INSERT INTO _schema_fields (site, ref, field) VALUES (?, ?, ?)',
				)
				const insertSchemaEdge = db.prepare(
					'INSERT INTO _schema_edges (site, from_ref, to_ref) VALUES (?, ?, ?)',
				)
				const insertMeta = db.prepare(
					'INSERT INTO _meta (key, value) VALUES (?, ?)',
				)

				for (const entry of loaded) {
					const lib = entry.site.lib
					const views = entry.mod.views()
					for (const op of views.ops()) {
						insertOp.run(
							op.path,
							op.site,
							op.domain,
							op.fn,
							op.effect,
							op.billable,
							op.in_depth,
							op.in_types,
							op.out_depth,
							op.out_types,
							op.response_kind,
							op.method,
							op.endpoint,
							op.summary,
						)
						operations++
					}
					for (const field of views.op_fields()) {
						insertOpField.run(
							lib,
							field.path,
							field.dir,
							field.field,
							field.required,
							field.type_name,
						)
					}
					for (const schema of views.schemas()) {
						insertSchema.run(
							schema.ref,
							schema.site,
							schema.name,
							schema.kind,
							schema.summary,
						)
					}
					for (const note of views.notes()) {
						insertNote.run(lib, note.scope, note.content)
					}
					for (const sf of views.schema_fields()) {
						insertSchemaField.run(lib, sf.ref, sf.field)
					}
					for (const edge of views.schema_edges()) {
						insertSchemaEdge.run(lib, edge.from_ref, edge.to_ref)
					}
				}

				db.exec(CATALOG_DB_INDEXES)
				insertMeta.run('schema_version', String(CATALOG_DB_SCHEMA_VERSION))
				insertMeta.run('fingerprint', fingerprint)
				insertMeta.run('discovery_abi_version', String(DISCOVERY_ABI_VERSION))
				db.exec('COMMIT;')
			} catch (error) {
				try {
					db.exec('ROLLBACK;')
				} catch {
					// Already rolled back.
				}
				throw error
			} finally {
				db.close()
			}

			if (options?.onBeforePublish) {
				await options.onBeforePublish({ fingerprint, tmpPath, attempt })
			}

			// Pre-publish anti-interleaving check + atomic rename + safe GC under
			// the short publish lock so GC can never unlink a concurrently published
			// snapshot and mixed-generation data can never land under an old fingerprint.
			const publishOutcome = withCatalogPublishLock(paths, () => {
				const latest = scanInstalledSites(paths)
				const latestFp = computeCatalogFingerprint(latest.sites)
				const latestByLib = new Map(latest.sites.map((s) => [s.lib, s]))
				const loadedMatchesLatest =
					latestFp === fingerprint &&
					latest.sites.length === loaded.length &&
					loaded.every((entry) => {
						const current = latestByLib.get(entry.site.lib)
						if (!current) return false
						const currentHash = current.manifest.contentHash
						if (
							currentHash &&
							(entry.mod.catalogFingerprint !== currentHash ||
								entry.mod.manifest.contentHash !== currentHash)
						) {
							return false
						}
						return (
							entry.site.packageDir === current.packageDir &&
							siteManifestIdentity(entry.site) === siteManifestIdentity(current)
						)
					})

				if (!loadedMatchesLatest) {
					rmSync(tmpPath, { force: true })
					return { published: false as const }
				}

				renameSync(tmpPath, finalPath)
				const prunedSnapshots = pruneSnapshotsLocked(
					paths,
					fingerprint,
					options?.graceMs ?? SNAPSHOT_GC_GRACE_MS,
				)
				return {
					published: true as const,
					latest,
					prunedSnapshots,
				}
			})

			if (!publishOutcome.published) continue

			return {
				dbPath: finalPath,
				fingerprint,
				sites: publishOutcome.latest.sites,
				broken: publishOutcome.latest.broken,
				operations,
				built: true,
				prunedSnapshots: publishOutcome.prunedSnapshots,
				elapsedMs: Math.round(performance.now() - startedAt),
			}
		} catch (error) {
			rmSync(tmpPath, { force: true })
			throw error
		}
	}

	throw new TapError({
		kind: 'ExecutionError',
		message:
			'Discovery catalog changed continuously while building the snapshot.',
		retryable: true,
		suggestions: ['Retry the command, or run: tap site.rebuild'],
	})
}

export function openCatalogDbReadOnly(
	dbPath: string,
	expectedFingerprint: string,
): DatabaseSync {
	const db = new DatabaseSync(dbPath, { readOnly: true })
	try {
		const rows = db.prepare('SELECT key, value FROM _meta').all() as {
			key: string
			value: string
		}[]
		const meta = new Map(rows.map((r) => [r.key, r.value]))
		if (
			meta.get('schema_version') !== String(CATALOG_DB_SCHEMA_VERSION) ||
			meta.get('fingerprint') !== expectedFingerprint
		) {
			throw new Error('catalog snapshot metadata mismatch')
		}
		return db
	} catch (error) {
		db.close()
		throw error
	}
}

type CatalogSnapshotHandle = {
	readonly dbPath: string
	readonly fingerprint: string
	readonly sites: readonly InstalledSiteRecord[]
	readonly broken: readonly BrokenSiteEntry[]
}

/**
 * Ensures the snapshot for the currently registered sites exists (State 1:
 * Lazy Auto-Build), failing closed on incompatible site ABIs.
 */
async function ensureCatalogSnapshot(
	paths: TapPaths,
): Promise<CatalogSnapshotHandle> {
	const { sites, broken } = scanInstalledSites(paths)
	assertDiscoveryAbisCompatible(sites)
	const fingerprint = computeCatalogFingerprint(sites)
	const dbPath = catalogDbPath(paths, fingerprint)
	if (existsSync(dbPath)) {
		return { dbPath, fingerprint, sites, broken }
	}
	const built = await buildCatalogSnapshot(paths)
	return {
		dbPath: built.dbPath,
		fingerprint: built.fingerprint,
		sites: built.sites,
		broken: built.broken,
	}
}

/**
 * Runs a read operation against the derived SQLite snapshot with State 4
 * Fail-Safe Recovery: on DB corruption/truncation, deletes the bad file and
 * atomically rebuilds once before failing closed with a `tap site.rebuild` hint.
 */
export async function withCatalogSnapshot<T>(
	paths: TapPaths,
	run: (snapshot: CatalogSnapshotHandle) => Promise<T>,
): Promise<T> {
	let snapshot = await ensureCatalogSnapshot(paths)
	try {
		return await run(snapshot)
	} catch (error) {
		if (!isCorruptDbError(error)) throw error
		rmSync(snapshot.dbPath, { force: true })
		const rebuilt = await buildCatalogSnapshot(paths, { force: true })
		snapshot = {
			dbPath: rebuilt.dbPath,
			fingerprint: rebuilt.fingerprint,
			sites: rebuilt.sites,
			broken: rebuilt.broken,
		}
		try {
			return await run(snapshot)
		} catch (retryError) {
			if (!isCorruptDbError(retryError)) throw retryError
			throw new TapError({
				kind: 'ExecutionError',
				message: `Discovery catalog database at "${snapshot.dbPath}" is corrupted even after automatic rebuild.`,
				suggestions: ['Rebuild the discovery catalog: tap site.rebuild'],
				data: { dbPath: snapshot.dbPath },
			})
		}
	}
}

/** State 2: Eager Warmup after `site.{install, link, remove}`. */
export async function warmupCatalog(
	paths: TapPaths,
): Promise<BuildSnapshotResult> {
	return buildCatalogSnapshot(paths)
}

type RebuildCatalogResult = {
	readonly rebuilt: true
	readonly fingerprint: string
	readonly sites: number
	readonly operations: number
	readonly prunedSnapshots: number
	readonly elapsedMs: number
}

/**
 * State 3: Explicit Rebuild (`tap site.rebuild "{ site? }"`).
 * Syncs linked local dev checkouts from `registry.json` FIRST (even when their
 * `gen/` directory was deleted), then forces a fresh atomic rebuild and prunes
 * expired snapshots.
 */
export async function rebuildCatalog(
	paths: TapPaths,
	options?: { readonly site?: string; readonly graceMs?: number },
): Promise<RebuildCatalogResult> {
	const startedAt = performance.now()
	const registered = listRegisteredSites(paths)
	const targetSite = options?.site?.trim()
	if (targetSite) {
		const found = registered.find((s) => s.lib === targetSite)
		if (!found) {
			throw new TapError({
				kind: 'InvalidParams',
				message: `Site "${targetSite}" is not installed. Installed: ${registered.map((s) => s.lib).join(', ') || '(none)'}.`,
				data: { site: targetSite, installed: registered.map((s) => s.lib) },
			})
		}
		if (found.source === 'link') {
			await ensureDevSiteBuilt(found.packageDir)
		}
	} else {
		for (const site of registered) {
			if (site.source === 'link') {
				await ensureDevSiteBuilt(site.packageDir)
			}
		}
	}

	const result = await buildCatalogSnapshot(paths, {
		force: true,
		...(options?.graceMs !== undefined ? { graceMs: options.graceMs } : {}),
	})
	return {
		rebuilt: true,
		fingerprint: result.fingerprint,
		sites: result.sites.length,
		operations: result.operations,
		prunedSnapshots: result.prunedSnapshots,
		elapsedMs: Math.round(performance.now() - startedAt),
	}
}
