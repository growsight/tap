// The projection's only source of contracts: the site packages installed in
// the project itself (`node_modules/@celados/tap-site-*`, locked by the
// project's lockfile). Never `~/.tap` or `~/.cache/tap`: CI, Workers Builds
// and every teammate generate the same files.
import {
	DISCOVERY_ABI_VERSION,
	type SiteDiscoveryModule,
	type TapManifest,
} from '@celados/tap-core'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { TapSdkError } from './config.ts'

const SCOPE = '@celados'
const PREFIX = 'tap-site-'

export type InstalledSitePackage = {
	readonly packageName: string
	readonly packageDir: string
	readonly manifest: TapManifest
	discovery(): Promise<SiteDiscoveryModule>
}

type PackageJson = {
	name?: string
	exports?: Record<string, string | { default?: string; import?: string }>
}

function exportTarget(pkg: PackageJson, subpath: string): string | undefined {
	const entry = pkg.exports?.[subpath]
	return typeof entry === 'string' ? entry : (entry?.import ?? entry?.default)
}

/** `posthog/alerts/create` → the package a missing site would be. */
export function sitePackageFor(target: string): string {
	const segments = target.split('/')
	// Namespaced sites (`google/ads`, `meta/graph`) take two segments.
	const lib = ['google', 'meta'].includes(segments[0] ?? '')
		? segments.slice(0, 2).join('/')
		: segments[0]!
	return `${SCOPE}/${PREFIX}${lib.replaceAll('/', '-')}`
}

/**
 * Every `@celados/tap-site-*` visible from `resolveRoot` the way Node
 * resolves packages (nearest `node_modules` first).
 */
export function findSitePackages(resolveRoot: string): InstalledSitePackage[] {
	const found = new Map<string, InstalledSitePackage>()
	let dir = resolve(resolveRoot)
	for (;;) {
		const scope = join(dir, 'node_modules', SCOPE)
		if (existsSync(scope)) {
			for (const entry of readdirSync(scope).sort()) {
				if (!entry.startsWith(PREFIX)) continue
				const packageName = `${SCOPE}/${entry}`
				if (found.has(packageName)) continue
				const packageDir = realpathSync(join(scope, entry))
				const site = readSitePackage(packageName, packageDir)
				if (site) found.set(packageName, site)
			}
		}
		const parent = dirname(dir)
		if (parent === dir) break
		dir = parent
	}
	return [...found.values()].sort((a, b) =>
		a.manifest.lib.localeCompare(b.manifest.lib),
	)
}

function readSitePackage(
	packageName: string,
	packageDir: string,
): InstalledSitePackage | undefined {
	const pkgPath = join(packageDir, 'package.json')
	if (!existsSync(pkgPath)) return undefined
	const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as PackageJson
	const manifestPath = exportTarget(pkg, './manifest.json')
	const discoveryPath = exportTarget(pkg, './discovery')
	if (!manifestPath || !discoveryPath) return undefined
	const manifest = JSON.parse(
		readFileSync(resolve(packageDir, manifestPath), 'utf8'),
	) as TapManifest
	let loaded: Promise<SiteDiscoveryModule> | undefined
	return {
		packageName,
		packageDir,
		manifest,
		discovery: () =>
			(loaded ??= loadDiscovery(
				packageName,
				manifest,
				resolve(packageDir, discoveryPath),
			)),
	}
}

function abiError(
	packageName: string,
	manifest: TapManifest,
	actual: unknown,
): TapSdkError {
	return new TapSdkError({
		code: 'SITE_ABI_INCOMPATIBLE',
		message: `Site "${manifest.lib}" (${packageName}@${manifest.version}) uses discoveryAbiVersion=${String(actual ?? 'none')}, but @celados/tap requires ${DISCOVERY_ABI_VERSION}.`,
		hint: `bun add ${packageName}@latest`,
		data: {
			site: manifest.lib,
			axis: 'discovery',
			siteVersion: actual ?? null,
			requiredVersion: DISCOVERY_ABI_VERSION,
		},
	})
}

async function loadDiscovery(
	packageName: string,
	manifest: TapManifest,
	file: string,
): Promise<SiteDiscoveryModule> {
	if (manifest.discoveryAbiVersion !== DISCOVERY_ABI_VERSION)
		throw abiError(packageName, manifest, manifest.discoveryAbiVersion)
	const mod = (await import(
		pathToFileURL(file).href
	)) as Partial<SiteDiscoveryModule>
	if (mod.discoveryAbiVersion !== DISCOVERY_ABI_VERSION)
		throw abiError(packageName, manifest, mod.discoveryAbiVersion)
	if (
		typeof mod.resolveContract !== 'function' ||
		typeof mod.views !== 'function'
	)
		throw new TapSdkError({
			code: 'SITE_ABI_INCOMPATIBLE',
			message: `${packageName} ./discovery is malformed (no resolveContract).`,
			hint: `bun add ${packageName}@latest`,
		})
	return mod as SiteDiscoveryModule
}
