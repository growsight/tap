// Test configs: `tap.config.ts` files rendered from plain data through the
// generic `account()` / `site()` builders, so a test states the projects it
// needs (and rewrites them between turns) without hand-writing TypeScript.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import type { TapPaths } from '../../src/paths.ts'

export type TestAccount = {
	provider: string
	credentials: Record<string, string>
	options?: Record<string, string>
}

export type TestSite = {
	account?: TestAccount
	pins?: Record<string, string | readonly string[]>
	options?: Record<string, string>
}

export type TestProject = {
	description?: string
	readOnly?: true
	sites: Record<string, TestSite>
}

export type TestProjects = Record<string, TestProject>

/** The `tap.config.ts` source for `projects`; accounts with equal content share one variable. */
function renderTapConfig(projects: TestProjects): string {
	const accounts = new Map<string, string>()
	const accountVar = (account: TestAccount) => {
		const key = JSON.stringify(account)
		let name = accounts.get(key)
		if (!name) {
			name = `account${accounts.size}`
			accounts.set(key, name)
		}
		return name
	}
	const body = Object.entries(projects).map(([name, project]) => {
		const sites = Object.entries(project.sites).map(([site, spec]) => {
			const opts = { ...spec.pins, ...spec.options }
			const args = [
				JSON.stringify(site),
				spec.account
					? accountVar(spec.account)
					: Object.keys(opts).length
						? 'undefined'
						: undefined,
				Object.keys(opts).length ? JSON.stringify(opts) : undefined,
			].filter((x) => x !== undefined)
			return `site(${args.join(', ')})`
		})
		const fields = [
			project.description !== undefined &&
				`description: ${JSON.stringify(project.description)}`,
			project.readOnly && 'readOnly: true',
			`sites: [${sites.join(', ')}]`,
		].filter(Boolean)
		return `\t${JSON.stringify(name)}: project({ ${fields.join(', ')} }),`
	})
	const declarations = [...accounts].map(([key, name]) => {
		const account = JSON.parse(key) as TestAccount
		return `const ${name} = account(${JSON.stringify(account.provider)}, ${JSON.stringify(account.credentials)}${account.options ? `, ${JSON.stringify(account.options)}` : ''})`
	})
	return [
		"import { account, defineTap, project, site } from '@celados/tap/config'",
		...declarations,
		'export default defineTap({',
		...body,
		'})',
		'',
	].join('\n')
}

/** Writes `projects` as the active config of `paths` (or to a path); returns the file. */
export function writeTapConfig(
	target: Pick<TapPaths, 'configPath'> | string,
	projects: TestProjects,
): string {
	const path = typeof target === 'string' ? target : target.configPath
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, renderTapConfig(projects))
	return path
}
