import {
	assertPrefixFreeSites,
	assertSafeLibName,
	type CodecRegistry,
	DISCOVERY_ABI_VERSION,
	EXECUTE_ABI_VERSION,
	parseTapManifest,
	type SiteDiscoveryModule,
	type SiteExecuteModule,
	TapError,
	type TapManifest,
} from '@celados/tap-core'
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import * as v from 'valibot'

import type { TapPaths } from './paths.ts'

import { ensureDevSiteBuilt } from './ensure-site.ts'

const DEFAULT_SITE_REGISTRY = 'https://npm.celados.com'

/**
 * Libs renamed between releases (old → new). Config bindings/scope and the site
 * registry migrate on read; installed packages must be reinstalled under the new name.
 */
const RENAMED_LIBS: Readonly<Record<string, string>> = {
	'meta/ads': 'meta/graph',
}

export type InstalledSiteRecord = {
	lib: string
	packageDir: string
	source: 'link' | 'install'
	/** Only the manifest is read: contracts load through `./discovery` / `./execute`. */
	manifest: TapManifest
}

const SiteRegistryIndexSchema = v.object({
	version: v.literal(1),
	sites: v.record(
		v.string(),
		v.object({
			packageDir: v.string(),
			source: v.picklist(['link', 'install']),
		}),
	),
})

type SiteRegistryIndex = v.InferOutput<typeof SiteRegistryIndexSchema>

/**
 * Strictly map a lib name or scoped package specifier to an approved `@celados/` npm package name.
 * Prevents GitHub shorthand supply-chain injection (e.g. `google/searchconsole` -> `@celados/tap-site-google-searchconsole`).
 */
export function resolveSitePackageName(specifier: string): string {
	const trimmed = specifier.trim()
	if (trimmed.startsWith('@celados/')) {
		if (!/^@celados\/[a-z0-9][a-z0-9._-]*$/.test(trimmed)) {
			throw new TapError({
				kind: 'InvalidParams',
				message: `Invalid @celados package specifier "${specifier}".`,
			})
		}
		return trimmed
	}
	if (
		trimmed.startsWith('@') ||
		trimmed.includes(':') ||
		trimmed.includes('..')
	) {
		throw new TapError({
			kind: 'InvalidParams',
			message: `Refused to install untrusted package specifier "${specifier}". Only @celados site packages are allowed.`,
			suggestions: [
				'Pass a site name like "ahrefs" or "google/searchconsole", or an @celados/* package name.',
			],
		})
	}
	assertSafeLibName(trimmed)
	return `@celados/tap-site-${trimmed.replaceAll('/', '-')}`
}

function registryIndexPath(paths: TapPaths): string {
	return join(paths.libsDir, 'registry.json')
}

function loadSiteIndex(paths: TapPaths): SiteRegistryIndex {
	const idxPath = registryIndexPath(paths)
	if (!existsSync(idxPath)) return { version: 1, sites: {} }
	const parsed = v.safeParse(
		SiteRegistryIndexSchema,
		JSON.parse(readFileSync(idxPath, 'utf8')),
	)
	if (!parsed.success) return { version: 1, sites: {} }
	if (migrateRenamedSites(paths, parsed.output))
		saveSiteIndex(paths, parsed.output)
	return parsed.output
}

// A linked checkout re-points to the renamed sibling directory; an npm install is
// dropped (its package name changed), so `tap site.install <new>` brings it back.
function migrateRenamedSites(
	paths: TapPaths,
	index: SiteRegistryIndex,
): boolean {
	let changed = false
	for (const [from, to] of Object.entries(RENAMED_LIBS)) {
		const entry = index.sites[from]
		if (!entry) continue
		delete index.sites[from]
		changed = true
		removePathSafely(join(paths.libsDir, from))
		if (index.sites[to] || entry.source !== 'link') continue
		const sibling = join(dirname(entry.packageDir), to.replaceAll('/', '-'))
		if (existsSync(join(sibling, 'gen', 'manifest.json')))
			index.sites[to] = { packageDir: sibling, source: 'link' }
	}
	return changed
}

function saveSiteIndex(paths: TapPaths, index: SiteRegistryIndex): void {
	mkdirSync(paths.libsDir, { recursive: true })
	writeFileSync(
		registryIndexPath(paths),
		`${JSON.stringify(index, null, '\t')}\n`,
	)
}

function removePathSafely(target: string): void {
	try {
		const stat = lstatSync(target)
		if (stat.isSymbolicLink()) rmSync(target, { force: true })
		else rmSync(target, { recursive: true, force: true })
	} catch {
		// Already absent
	}
}

/** Reads and validates a site package's manifest; writes nothing. */
function readSitePackage(
	packageDir: string,
	source: 'link' | 'install' = 'link',
): InstalledSiteRecord {
	const absDir = resolve(packageDir)
	const manifestPath = join(absDir, 'gen', 'manifest.json')
	if (!existsSync(manifestPath)) {
		throw new TapError({
			kind: 'InvalidParams',
			message: `Directory "${absDir}" is not a valid tap site package (missing gen/manifest.json).`,
		})
	}
	const manifestParsed = parseTapManifest(
		JSON.parse(readFileSync(manifestPath, 'utf8')),
	)
	if (!manifestParsed.success) {
		throw new TapError({
			kind: 'InvalidParams',
			message: `Invalid gen/manifest.json in "${absDir}": ${manifestParsed.message}`,
		})
	}
	const manifest = manifestParsed.output
	assertSafeLibName(manifest.lib)
	return { lib: manifest.lib, packageDir: absDir, source, manifest }
}

/** A new site may not prefix an installed one, nor the reverse (`google` beside `google/ads`). */
function assertFitsCatalog(paths: TapPaths, lib: string): void {
	const index = loadSiteIndex(paths)
	assertPrefixFreeSites([
		...Object.keys(index.sites).filter((other) => other !== lib),
		lib,
	])
}

type SiteOperationCounts = { read: number; write: number }

/**
 * Loads a candidate's `./execute` and `./discovery` entries (every ABI axis,
 * every export) before anything is registered; returns its operation counts.
 */
async function verifySitePackage(
	paths: TapPaths,
	record: InstalledSiteRecord,
): Promise<SiteOperationCounts> {
	assertCompatibleSiteManifestAbi(record.manifest, record.source)
	assertFitsCatalog(paths, record.lib)
	await loadSiteExecute(record)
	const counts = { read: 0, write: 0 }
	for (const op of (await loadSiteDiscovery(record)).views().ops())
		if (op.effect === 'w') counts.write++
		else counts.read++
	return counts
}

function commitSite(paths: TapPaths, record: InstalledSiteRecord) {
	const index = loadSiteIndex(paths)
	const previous = index.sites[record.lib]
	index.sites[record.lib] = {
		packageDir: record.packageDir,
		source: record.source,
	}
	saveSiteIndex(paths, index)
	return previous
}

/**
 * Registers a local site package after its manifest checks only (test
 * fixtures over the repo's sites). `tap site.link` goes through `linkSite`.
 */
export function linkLocalSite(
	paths: TapPaths,
	localPath: string,
): InstalledSiteRecord {
	const record = readSitePackage(resolve(localPath), 'link')
	assertCompatibleSiteManifestAbi(record.manifest, 'link')
	assertFitsCatalog(paths, record.lib)
	commitSite(paths, record)
	return record
}

/** `tap site.link`: builds a dev checkout if needed, verifies the whole package, then registers it; a failure changes nothing. */
export async function linkSite(
	paths: TapPaths,
	localPath: string,
): Promise<{ record: InstalledSiteRecord; operations: SiteOperationCounts }> {
	const absDir = resolve(localPath)
	await ensureDevSiteBuilt(absDir)
	const record = readSitePackage(absDir, 'link')
	const operations = await verifySitePackage(paths, record)
	commitSite(paths, record)
	return { record, operations }
}

/** The per-install store directory that holds `packageDir` (`libs/_npm/<slug>-*`). */
function installRoot(paths: TapPaths, packageDir: string): string | undefined {
	const store = join(paths.libsDir, '_npm')
	const root = resolve(packageDir, '../../..')
	return dirname(root) === store ? root : undefined
}

/**
 * `tap site.install`: installs into a fresh store directory, verifies it there,
 * then switches the registry and drops the previous install. A failed install
 * or an incompatible package leaves the installed site untouched.
 */
export async function installSite(
	paths: TapPaths,
	specifier: string,
	registryUrl = process.env['TAP_SITE_REGISTRY'] ?? DEFAULT_SITE_REGISTRY,
): Promise<{ record: InstalledSiteRecord; operations: SiteOperationCounts }> {
	const pkgName = resolveSitePackageName(specifier)
	const store = join(paths.libsDir, '_npm')
	mkdirSync(store, { recursive: true })
	const stage = mkdtempSync(
		join(store, `${pkgName.replace(/^@celados\/tap-site-/, '')}-`),
	)
	try {
		writeFileSync(
			join(stage, 'package.json'),
			JSON.stringify({ name: 'tap-site-install', private: true }, null, '\t'),
		)
		// A scope registry (~/.npmrc `@celados:registry`) outranks --registry.
		if (registryUrl !== DEFAULT_SITE_REGISTRY)
			writeFileSync(
				join(stage, 'bunfig.toml'),
				`[install.scopes]\n"@celados" = ${JSON.stringify(registryUrl)}\n`,
			)
		const proc = Bun.spawn(
			[process.execPath, 'add', '--registry', registryUrl, pkgName],
			{
				cwd: stage,
				env: { ...process.env, BUN_BE_BUN: '1' },
				stdout: 'pipe',
				stderr: 'pipe',
			},
		)
		const stderr = await new Response(proc.stderr).text()
		const code = await proc.exited
		if (code !== 0) {
			throw new TapError({
				kind: 'ExecutionError',
				message: `Failed to install site package "${pkgName}" from ${registryUrl}: ${stderr.trim() || `exit ${code}`}`,
			})
		}
		const record = readSitePackage(
			join(stage, 'node_modules', ...pkgName.split('/')),
			'install',
		)
		const operations = await verifySitePackage(paths, record)
		const previous = commitSite(paths, record)
		if (previous?.source === 'install') {
			const old = installRoot(paths, previous.packageDir)
			if (old && old !== stage) removePathSafely(old)
		}
		return { record, operations }
	} catch (error) {
		removePathSafely(stage)
		throw error
	}
}

/** Unregisters a site and deletes its install store directory (a link is only forgotten). */
export function removeSite(
	paths: TapPaths,
	lib: string,
): InstalledSiteRecord['source'] {
	const index = loadSiteIndex(paths)
	const entry = index.sites[lib]
	if (!entry) {
		const installed = Object.keys(index.sites).sort()
		throw new TapError({
			kind: 'InvalidParams',
			message: `Site "${lib}" is not installed. Installed: ${installed.join(', ') || '(none)'}.`,
			data: { site: lib, installed },
		})
	}
	delete index.sites[lib]
	saveSiteIndex(paths, index)
	if (entry.source === 'install') {
		const root = installRoot(paths, entry.packageDir)
		if (root) removePathSafely(root)
	}
	// Docs an older tap materialized under libs/<lib>/.
	assertSafeLibName(lib)
	removePathSafely(join(paths.libsDir, lib))
	return entry.source
}

type RegisteredSiteEntry = {
	readonly lib: string
	readonly packageDir: string
	readonly source: 'link' | 'install'
}

/**
 * Every site entry in `registry.json` without requiring `gen/manifest.json`
 * to exist yet (used by `tap site.rebuild` to recover linked dev sites whose
 * `gen/` directory was deleted).
 */
export function listRegisteredSites(paths: TapPaths): RegisteredSiteEntry[] {
	const index = loadSiteIndex(paths)
	return Object.entries(index.sites)
		.map(([lib, entry]) => ({
			lib,
			packageDir: entry.packageDir,
			source: entry.source,
		}))
		.sort((a, b) => a.lib.localeCompare(b.lib))
}

export type BrokenSiteEntry = { lib: string; source: 'link' | 'install' }

/**
 * Every registered site from its `manifest.json`; entries that fail to load
 * are reported, not thrown.
 */
export function scanInstalledSites(paths: TapPaths): {
	sites: InstalledSiteRecord[]
	broken: BrokenSiteEntry[]
} {
	const index = loadSiteIndex(paths)
	const sites: InstalledSiteRecord[] = []
	const broken: BrokenSiteEntry[] = []
	for (const [lib, entry] of Object.entries(index.sites)) {
		if (!existsSync(entry.packageDir)) continue
		try {
			sites.push(readSitePackage(entry.packageDir, entry.source))
		} catch {
			broken.push({ lib, source: entry.source })
		}
	}
	return {
		sites: sites.sort((a, b) => a.lib.localeCompare(b.lib)),
		broken: broken.sort((a, b) => a.lib.localeCompare(b.lib)),
	}
}

export function listInstalledSites(paths: TapPaths): InstalledSiteRecord[] {
	return scanInstalledSites(paths).sites
}

export function getInstalledSite(
	paths: TapPaths,
	lib: string,
): InstalledSiteRecord {
	const sites = listInstalledSites(paths)
	const found = sites.find((s) => s.lib === lib)
	if (!found) {
		throw new TapError({
			kind: 'InvalidParams',
			message: `Site "${lib}" is not installed.`,
			suggestions: [
				`Install it: tap site.install ${lib}`,
				`Or link a local site package: tap site.link ./sites/${lib.replaceAll('/', '-')}`,
			],
		})
	}
	return found
}

// Resolves a declared export subpath of a site package (`./execute` / `./discovery` / `./runtime`).
function packageSubpathEntry(packageDir: string, subpath: string): string {
	const pkg = JSON.parse(
		readFileSync(join(packageDir, 'package.json'), 'utf8'),
	) as { exports?: Record<string, string | { default?: string }> }
	const entry = pkg.exports?.[subpath]
	const target = typeof entry === 'string' ? entry : entry?.default
	if (!target)
		throw new TapError({
			kind: 'ExecutionError',
			message: `Site package at ${packageDir} declares no "${subpath}" export.`,
		})
	return resolve(packageDir, target)
}

function abiMismatchError(
	manifest: TapManifest,
	source: 'link' | 'install',
	axis: 'discovery' | 'execute',
	siteVersion: number | undefined,
	requiredVersion: number,
): TapError {
	const hint =
		source === 'link'
			? `Rebuild the linked site package: bun run codegen`
			: `Upgrade the site package: tap site.install ${manifest.lib}`
	return new TapError({
		kind: 'SiteAbiIncompatible',
		message: `Site "${manifest.lib}" (v${manifest.version}) uses ${axis}AbiVersion=${String(siteVersion ?? 'none')}, but tap CLI requires ${requiredVersion}.`,
		suggestions: [hint],
		data: {
			site: manifest.lib,
			axis,
			siteVersion: siteVersion ?? null,
			requiredVersion,
		},
	})
}

function assertManifestAxisAbi(
	manifest: TapManifest,
	source: 'link' | 'install',
	axis: 'discovery' | 'execute',
): void {
	const actual =
		axis === 'discovery'
			? manifest.discoveryAbiVersion
			: manifest.executeAbiVersion
	const required =
		axis === 'discovery' ? DISCOVERY_ABI_VERSION : EXECUTE_ABI_VERSION
	if (actual !== required) {
		throw abiMismatchError(manifest, source, axis, actual, required)
	}
}

export function assertCompatibleDiscoveryAbi(
	manifest: TapManifest,
	source: 'link' | 'install',
): void {
	assertManifestAxisAbi(manifest, source, 'discovery')
}

export function assertCompatibleExecuteAbi(
	manifest: TapManifest,
	source: 'link' | 'install',
): void {
	assertManifestAxisAbi(manifest, source, 'execute')
}

export function assertCompatibleSiteManifestAbi(
	manifest: TapManifest,
	source: 'link' | 'install',
): void {
	assertManifestAxisAbi(manifest, source, 'discovery')
	assertManifestAxisAbi(manifest, source, 'execute')
}

export async function loadSiteExecute(
	record: InstalledSiteRecord,
): Promise<SiteExecuteModule> {
	assertManifestAxisAbi(record.manifest, record.source, 'execute')
	const mod = (await import(
		packageSubpathEntry(record.packageDir, './execute')
	)) as Partial<SiteExecuteModule>
	if (mod.executeAbiVersion !== EXECUTE_ABI_VERSION) {
		throw abiMismatchError(
			record.manifest,
			record.source,
			'execute',
			mod.executeAbiVersion,
			EXECUTE_ABI_VERSION,
		)
	}
	if (
		typeof mod.resolve !== 'function' ||
		typeof mod.resolveRaw !== 'function' ||
		typeof mod.listOperations !== 'function' ||
		!mod.auth
	) {
		throw new TapError({
			kind: 'ExecutionError',
			message: `Site package "${record.lib}" ./execute entry is malformed.`,
		})
	}
	return mod as SiteExecuteModule
}

/**
 * A site's codecs (`runtime.codecs`), for canonicalizing pinned values in
 * `tap.config.ts`: the light `./runtime` entry when the package declares one,
 * else `./execute` (which also loads the compact catalog).
 */
export async function loadSiteCodecs(
	record: InstalledSiteRecord,
): Promise<CodecRegistry> {
	assertManifestAxisAbi(record.manifest, record.source, 'execute')
	const pkg = JSON.parse(
		readFileSync(join(record.packageDir, 'package.json'), 'utf8'),
	) as { exports?: Record<string, unknown> }
	if (pkg.exports?.['./runtime']) {
		const mod = (await import(
			packageSubpathEntry(record.packageDir, './runtime')
		)) as { runtime?: { codecs?: CodecRegistry } }
		if (mod.runtime) return mod.runtime.codecs ?? {}
	}
	return (await loadSiteExecute(record)).codecs ?? {}
}

export async function loadSiteDiscovery(
	record: InstalledSiteRecord,
	options?: { readonly cacheBust?: string },
): Promise<SiteDiscoveryModule> {
	assertManifestAxisAbi(record.manifest, record.source, 'discovery')
	const entry = packageSubpathEntry(record.packageDir, './discovery')
	const specifier = options?.cacheBust
		? `${entry}?fp=${encodeURIComponent(options.cacheBust)}`
		: entry
	const mod = (await import(specifier)) as Partial<SiteDiscoveryModule>
	if (mod.discoveryAbiVersion !== DISCOVERY_ABI_VERSION) {
		throw abiMismatchError(
			record.manifest,
			record.source,
			'discovery',
			mod.discoveryAbiVersion,
			DISCOVERY_ABI_VERSION,
		)
	}
	if (
		typeof mod.views !== 'function' ||
		typeof mod.renderTs !== 'function' ||
		typeof mod.resolveContract !== 'function'
	) {
		throw new TapError({
			kind: 'ExecutionError',
			message: `Site package "${record.lib}" ./discovery entry is malformed.`,
		})
	}
	return mod as SiteDiscoveryModule
}
