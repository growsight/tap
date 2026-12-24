// `tap project.list` / `project.get` / `project.init`: the read side of
// tap.config.ts. Nothing here ever shows an account or a credential.
import { TapError } from '@celados/tap-core'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import type { TapPaths } from '../paths.ts'

import { listInstalledSites, loadSiteCodecs } from '../installed-sites.ts'
import { siteCallee } from './authoring.ts'
import { CONFIG_DOC, configHints } from './hints.ts'
import {
	findProject,
	loadTapConfig,
	type ResolvedBinding,
	type TapConfig,
} from './loader.ts'
import { writeConfigScaffold } from './types.ts'

type ProjectListItem = {
	project: string
	description?: string
	sites: string[]
	/** Mounted sites that cannot serve calls (see `project.get`). */
	notReady?: string[]
	/** The first problem of a misconfigured project. */
	error?: string
}

/** Whether `q` names one of the binding's pinned values (loose input through the codec). */
async function pinMatches(
	binding: ResolvedBinding,
	lower: string,
	q: string,
): Promise<boolean> {
	for (const [key, values] of Object.entries(binding.pins)) {
		if (values.some((value) => value.toLowerCase().includes(lower))) return true
		const codecName = binding.record?.manifest.pins?.[key]?.codec
		if (!codecName || !binding.record) continue
		try {
			const codec = (await loadSiteCodecs(binding.record))[codecName]
			if (codec && values.includes(codec.decode(q))) return true
		} catch {
			// Not a value of this pin.
		}
	}
	return false
}

export async function listProjects(
	paths: TapPaths,
	q?: string,
): Promise<{ config: TapConfig; projects: ProjectListItem[] }> {
	const config = await loadTapConfig(paths, listInstalledSites(paths))
	const query = q?.trim() ?? ''
	const lower = query.toLowerCase()
	const projects: ProjectListItem[] = []
	for (const project of config.projects) {
		if (query) {
			const hit =
				project.name.toLowerCase().includes(lower) ||
				project.description?.toLowerCase().includes(lower) ||
				project.bindings.some((b) => b.site.toLowerCase().includes(lower)) ||
				(
					await Promise.all(
						project.bindings.map((b) => pinMatches(b, lower, query)),
					)
				).some(Boolean)
			if (!hit) continue
		}
		const notReady = project.bindings
			.filter((b) => b.status !== 'ready')
			.map((b) => b.site)
		projects.push({
			project: project.name,
			...(project.description !== undefined
				? { description: project.description }
				: {}),
			sites: project.bindings
				.filter((b) => b.status === 'ready')
				.map((b) => b.site)
				.sort(),
			...(notReady.length ? { notReady } : {}),
			...(project.status === 'error'
				? {
						error:
							project.issues[0]! +
							(project.issues.length > 1
								? ` (+${project.issues.length - 1} more)`
								: ''),
					}
				: {}),
		})
	}
	return { config, projects }
}

type SiteView = {
	status: 'ready' | 'not-ready'
	reason?: string
	pins: Readonly<Record<string, readonly string[]>> | 'none'
	options?: Readonly<Record<string, string>>
}

export async function getProject(paths: TapPaths, name: string) {
	const config = await loadTapConfig(paths, listInstalledSites(paths))
	const project = findProject(config, name)
	const sites: Record<string, SiteView> = {}
	for (const binding of [...project.bindings].sort((a, b) =>
		a.site.localeCompare(b.site),
	))
		sites[binding.site] = {
			status: binding.status,
			...(binding.reason ? { reason: binding.reason } : {}),
			pins: Object.keys(binding.pins).length ? binding.pins : 'none',
			...(Object.keys(binding.options).length
				? { options: binding.options }
				: {}),
		}
	return {
		project: project.name,
		...(project.description !== undefined
			? { description: project.description }
			: {}),
		readOnly: project.readOnly === true,
		status: project.status,
		...(project.issues.length ? { issues: project.issues } : {}),
		sites,
		config: config.path,
	}
}

/** A starter config: an empty `defineTap`, and a commented example over an installed site. */
function starterConfig(paths: TapPaths): string {
	const example =
		listInstalledSites(paths).find((s) => !s.lib.includes('/'))?.manifest ??
		listInstalledSites(paths)[0]?.manifest
	const lib = example?.lib ?? 'ahrefs'
	const provider = example?.provider ?? 'ahrefs'
	const callee = siteCallee(lib)
	const keys = example?.requiredCredentials.length
		? example.requiredCredentials
		: ['apiKey']
	const root = lib.split('/')[0]!
	const roots = [...new Set([provider, root])].join(', ')
	return `// Projects and the accounts they use. The API: ${CONFIG_DOC}
// Validate after every edit: tap project.check
import { defineTap } from '@celados/tap/config'

// A first project: import its builders, keep the account in a variable
// (credentials are references, never secrets) and mount its sites.
//
// import { defineTap, project, ${roots} } from '@celados/tap/config'
// const team = ${provider}.account({ ${keys.map((k) => `${k}: 'latch://<item>#<field>'`).join(', ')} })
// export default defineTap({
// 	'team/app': project({ description: 'What it covers', sites: [${callee}(team)] }),
// })

export default defineTap({})
`
}

export function initConfig(paths: TapPaths, path?: string) {
	const target = resolve(path ?? paths.configPath)
	if (existsSync(target))
		throw new TapError({
			kind: 'InvalidParams',
			message: `${target} already exists; project.init never overwrites it.`,
			suggestions: ['Validate it: tap project.check', ...configHints(target)],
			data: { config: target },
		})
	mkdirSync(dirname(target), { recursive: true })
	writeFileSync(target, starterConfig(paths), { flag: 'wx' })
	const scaffold = writeConfigScaffold(
		target,
		listInstalledSites(paths).map((s) => s.manifest),
	)
	return { config: target, ...scaffold }
}
