import { group } from '@celados/argc'
import {
	DISCOVERY_ABI_VERSION,
	EXECUTE_ABI_VERSION,
	isTapError,
} from '@celados/tap-core'
import * as v from 'valibot'

import { rebuildCatalog, warmupCatalog } from '../catalog-db.ts'
import { siteCallee } from '../config/authoring.ts'
import { CONFIG_DOC } from '../config/hints.ts'
import { refreshConfigTypes } from '../config/types.ts'
import {
	type InstalledSiteRecord,
	installSite,
	linkSite,
	removeSite,
	scanInstalledSites,
} from '../installed-sites.ts'
import { resolveTapPaths, type TapPaths } from '../paths.ts'
import { base, reply } from './base.ts'

/** Browse → mount it in tap.config.ts → check: the whole path to a ready site. */
export function siteInstalledHint(
	lib: string,
	provider: string,
	requiredCredentials: readonly string[],
): string[] {
	const account = requiredCredentials.length
		? `${provider}.account({ ${requiredCredentials.map((k) => `${k}: 'latch://<item>#<field>'`).join(', ')} })`
		: ''
	return [
		`Browse domains, pins and options: tap list ${lib}`,
		`Mount it in a project of tap.config.ts: ${siteCallee(lib)}(${account}); the config API: ${CONFIG_DOC}`,
		'Verify: tap project.check "{ probe: true }"',
	]
}

/** The catalog and the config's IDE stubs follow every change of the installed sites. */
async function afterChange(paths: TapPaths): Promise<string[]> {
	const { sites } = scanInstalledSites(paths)
	const compatible: InstalledSiteRecord[] = []
	const incompatible: InstalledSiteRecord[] = []
	for (const site of sites) {
		if (
			site.manifest.discoveryAbiVersion === DISCOVERY_ABI_VERSION &&
			site.manifest.executeAbiVersion === EXECUTE_ABI_VERSION
		)
			compatible.push(site)
		else incompatible.push(site)
	}
	refreshConfigTypes(
		paths.configPath,
		compatible.map((s) => s.manifest),
	)
	try {
		await warmupCatalog(paths)
	} catch (error) {
		if (!isTapError(error) || error.kind !== 'SiteAbiIncompatible') throw error
		const remaining = incompatible.map((s) => s.lib)
		const toInstall = incompatible
			.filter((s) => s.source === 'install')
			.map((s) => s.lib)
		const toRebuild = incompatible
			.filter((s) => s.source === 'link')
			.map((s) => s.lib)
		const actions = [
			...(toInstall.length
				? [
						`upgrade: ${toInstall.map((lib) => `tap site.install ${lib}`).join(' && ')}`,
					]
				: []),
			...(toRebuild.length
				? [`rebuild linked (${toRebuild.join(', ')}): bun run codegen`]
				: []),
		]
		return [
			remaining.length
				? `Catalog warmup deferred until incompatible sites are upgraded (${remaining.join(', ')})${actions.length ? ` — ${actions.join('; ')}` : ''}`
				: 'Catalog warmup deferred: upgrade remaining incompatible sites, then run tap site.rebuild',
		]
	}
	return []
}

/** What was registered and the ABI it speaks (both entries loaded before registering). */
function installed(registered: {
	record: InstalledSiteRecord
	operations: { read: number; write: number }
}) {
	const { record } = registered
	return {
		site: record.lib,
		version: record.manifest.version,
		source: record.source,
		operations: registered.operations,
		abi: { discovery: DISCOVERY_ABI_VERSION, execute: EXECUTE_ABI_VERSION },
	}
}

export default group(
	{
		description:
			'Install, link, remove site packages and rebuild the discovery catalog.',
	},
	{
		install: base.command(
			{
				description: 'Install an @celados site package from npm.celados.com.',
				examples: ['tap site.install posthog', 'tap site.install google/ads'],
				input: v.strictObject({
					name: v.pipe(
						v.string(),
						v.nonEmpty(),
						v.description(
							"Site name ('posthog', 'google/ads') or an @celados/tap-site-* package.",
						),
					),
				}),
				positional: ['name'],
			},
			async ({ input, io }) => {
				const paths = resolveTapPaths()
				const registered = await installSite(paths, input.name)
				const notices = await afterChange(paths)
				const { manifest } = registered.record
				return reply(io, installed(registered), [
					...siteInstalledHint(
						manifest.lib,
						manifest.provider,
						manifest.requiredCredentials,
					),
					...notices,
				])
			},
		),
		link: base.command(
			{
				description:
					'Register a local site package directory (a checkout under sites/).',
				examples: ['tap site.link ./sites/posthog'],
				visibility: 'fold',
				input: v.strictObject({
					path: v.pipe(
						v.string(),
						v.nonEmpty(),
						v.description('Site package directory.'),
					),
				}),
				positional: ['path'],
			},
			async ({ input, io }) => {
				const paths = resolveTapPaths()
				const registered = await linkSite(paths, input.path)
				const notices = await afterChange(paths)
				const { manifest } = registered.record
				return reply(io, installed(registered), [
					...siteInstalledHint(
						manifest.lib,
						manifest.provider,
						manifest.requiredCredentials,
					),
					...notices,
				])
			},
		),
		remove: base.command(
			{
				description: 'Unregister an installed or linked site.',
				examples: ['tap site.remove posthog'],
				visibility: 'fold',
				input: v.strictObject({
					site: v.pipe(
						v.string(),
						v.nonEmpty(),
						v.description("Site name, e.g. 'posthog'."),
					),
				}),
				positional: ['site'],
			},
			async ({ input, io }) => {
				const paths = resolveTapPaths()
				const source = removeSite(paths, input.site)
				const notices = await afterChange(paths)
				return reply(io, { removed: input.site, source }, [
					`Projects that mount ${input.site} show it not-ready until it is installed again: tap site.install ${input.site}`,
					...notices,
				])
			},
		),
		rebuild: base.command(
			{
				description:
					'Force-rebuild the local SQLite discovery catalog (and sync linked dev sites) and prune expired snapshots.',
				examples: ['tap site.rebuild', 'tap site.rebuild posthog'],
				visibility: 'fold',
				input: v.strictObject({
					site: v.optional(
						v.pipe(
							v.string(),
							v.nonEmpty(),
							v.description(
								"Optional linked site to sync before rebuilding the catalog, e.g. 'posthog'.",
							),
						),
					),
				}),
				positional: ['site'],
			},
			async ({ input, io }) => {
				const paths = resolveTapPaths()
				const result = await rebuildCatalog(paths, {
					...(input.site ? { site: input.site } : {}),
				})
				return reply(io, result, [
					`Catalog ready (${result.sites} sites, ${result.operations} ops): tap list`,
				])
			},
		),
	},
)
