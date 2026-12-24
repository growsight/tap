// Type stubs for `tap.config.ts` without `node_modules` (P-0008 §2.3.5):
// `.types/config.d.ts` rendered from the installed manifests beside the
// config, and a `tsconfig.json` whose `paths` maps `@celados/tap/config` to
// it. The same renderer over the first-party sites is the `@doc`
// `config.d.ts` (a test keeps the two in step).
import type { TapManifest } from '@celados/tap-core'

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import packageJson from '../../package.json' with { type: 'json' }

const HEADER = `/**
 * @file The \`tap.config.ts\` API (\`@celados/tap/config\`). Accounts are
 * plain variables; a project is a flat list of site bindings; the file
 * default-exports \`defineTap({ ... })\`. tap builds this module from the
 * installed sites when it loads the config, and checks every argument at
 * runtime: an unknown key fails its project with a did-you-mean.
 * \`tap project.check\` validates the file offline after every edit.
 *
 * - Credentials are references (\`latch://<item>#<field>\`, \`env:<VAR>\`,
 *   \`file:<path>\`), resolved per call; plaintext is refused. A site
 *   resolves only its own credential keys from a shared account.
 * - Pins fix a site to resources: one value is filled in when a call omits
 *   the param, several make the caller choose, anything else is refused.
 *   Values are loose input (\`'111'\` or \`'properties/111'\`); the site's
 *   codec stores the canonical form (\`tap project.get\` shows it).
 * - A site listed twice in one project fails it (\`DUPLICATE_SITE\`): keep
 *   overridden sites out of a shared base array, or use a factory function.
 * - \`readOnly: true\` on a project refuses every upstream write.
 */`

const PREAMBLE = `
/** A secret reference, resolved at call time: \`latch://<item>#<field>\`, \`env:<VAR>\` or \`file:<path>\`. */
export type Ref = \`latch://\${string}\` | \`env:\${string}\` | \`file:\${string}\`

/** One pinned value or several (never an empty list); loose input, canonicalized by the site's codec. */
export type Pin = string | readonly string[]

declare const brand: unique symbol

/** Credentials (and account options) of one provider, shared by its sites. */
export type Account<P extends string = string> = {
	readonly [brand]: 'account'
	readonly provider: P
}

/** A site mounted in a project, with its account, pins and options. */
export type Site<S extends string = string> = {
	readonly [brand]: 'site'
	readonly site: S
}

export type Project = { readonly [brand]: 'project' }

export type TapConfig = { readonly [brand]: 'tap' }

/**
 * The config: project name (lowercase kebab-case segments joined by \`/\`)
 * to a project, or a bare list of sites when it needs no description or
 * readOnly.
 * @example export default defineTap({ 'acme/web': [ahrefs(acmeAhrefs), pagespeed()] })
 */
export declare function defineTap(
	projects: Record<string, Project | readonly Site[]>,
): TapConfig

/**
 * A project: what a REPL session sees as \`tap.project\`, \`tap.sites\` and
 * \`tap.pins\`; \`readOnly: true\` refuses every upstream write.
 */
export declare function project(input: {
	description?: string
	readOnly?: boolean
	sites: readonly Site[]
}): Project

/** An account of any provider, by name: credentials, then account options. */
export declare function account(
	provider: string,
	credentials: Record<string, Ref>,
	options?: Record<string, string>,
): Account

/** Any installed site by path, for paths that are not identifiers or not installed yet. */
export declare function site(
	site: string,
	account?: Account,
	options?: Record<string, Pin>,
): Site
`

function jsdoc(text: string, indent: string): string {
	return `${indent}/** ${text.replaceAll('*/', '*\\/')} */\n`
}

function quoteString(value: string): string {
	return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
}

function quoteKey(key: string): string {
	return /^[A-Za-z_$][\w$]*$/.test(key) ? key : quoteString(key)
}

type Node = {
	site?: TapManifest
	children: Map<string, Node>
	/** Provider whose `account` hangs here. */
	provider?: string
}

function accountSignature(
	provider: string,
	manifests: readonly TapManifest[],
	indent: string,
): string {
	const sites = manifests.filter((m) => m.provider === provider)
	const keys = new Map<string, { required: boolean; sites: string[] }>()
	for (const m of sites) {
		for (const key of [
			...m.requiredCredentials,
			...(m.optionalCredentials ?? []),
		]) {
			const entry = keys.get(key) ?? { required: true, sites: [] }
			entry.sites.push(m.lib)
			keys.set(key, entry)
		}
	}
	for (const [key, entry] of keys)
		entry.required = sites.every((m) => m.requiredCredentials.includes(key))
	const fields = [...keys].map(
		([key, entry]) =>
			`${indent}\t/** Used by ${entry.sites.join(', ')}. */\n${indent}\t${quoteKey(key)}${entry.required ? '' : '?'}: Ref`,
	)
	const options = new Map<
		string,
		{ description: string; values?: readonly string[]; default?: string }
	>()
	for (const m of sites)
		for (const [key, field] of Object.entries(m.options ?? {}))
			if (field.on === 'account' && !options.has(key)) options.set(key, field)
	for (const [key, field] of options)
		fields.push(
			`${indent}\t/** ${field.description}${field.default !== undefined ? ` (default ${JSON.stringify(field.default)})` : ''}. */\n${indent}\t${quoteKey(key)}?: ${field.values ? field.values.map((x) => quoteString(x)).join(' | ') : 'string'}`,
		)
	const body = fields.length ? `{\n${fields.join('\n')}\n${indent}}` : '{}'
	return `${jsdoc(`An account for ${sites.map((m) => m.lib).join(', ') || provider}.`, indent)}${indent}account(credentials: ${body}): Account<${quoteString(provider)}>\n`
}

function siteSignature(m: TapManifest, indent: string, name = ''): string {
	const fields: string[] = []
	for (const [key, pin] of Object.entries(m.pins ?? {}))
		fields.push(
			`${indent}\t\t/** Pin: ${pin.description}. */\n${indent}\t\t${quoteKey(key)}?: Pin`,
		)
	for (const [key, field] of Object.entries(m.options ?? {}))
		if (field.on === 'binding')
			fields.push(
				`${indent}\t\t/** Option: ${field.description}${field.default !== undefined ? ` (default ${JSON.stringify(field.default)})` : ''}. */\n${indent}\t\t${quoteKey(key)}?: ${field.values ? field.values.map((x) => quoteString(x)).join(' | ') : 'string'}`,
			)
	const account = `Account<${quoteString(m.provider)}>`
	const result = `Site<${quoteString(m.lib)}>`
	const doc = jsdoc(
		`${m.lib}${m.description ? `: ${m.description}` : ''}`,
		indent,
	)
	const params = fields.length
		? `\n${indent}\taccount: ${account},\n${indent}\toptions?: {\n${fields.join('\n')}\n${indent}\t},\n${indent}`
		: `account: ${account}`
	if (!m.requiredCredentials.length)
		return (
			`${doc}${indent}${name}(): ${result}\n` +
			`${doc}${indent}${name}(${params}): ${result}\n`
		)
	return `${doc}${indent}${name}(${params}): ${result}\n`
}

function renderNode(
	node: Node,
	manifests: readonly TapManifest[],
	indent: string,
): string {
	let out = ''
	if (node.site) out += siteSignature(node.site, indent)
	if (node.provider) out += accountSignature(node.provider, manifests, indent)
	for (const [segment, child] of [...node.children].sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		if (!child.children.size && !child.provider && child.site) {
			// A leaf site: a method.
			out += siteSignature(child.site, indent, quoteKey(segment))
		} else
			out += `${indent}${quoteKey(segment)}: {\n${renderNode(child, manifests, `${indent}\t`)}${indent}}\n`
	}
	return out
}

/** The `@celados/tap/config` declarations for these installed sites. */
export function renderConfigDts(
	manifests: readonly TapManifest[],
	stamp?: string,
): string {
	const sorted = [...manifests].sort((a, b) => a.lib.localeCompare(b.lib))
	const roots = new Map<string, Node>()
	for (const m of sorted) {
		const segments = m.lib.split('/')
		if (segments.includes('account')) continue
		let level = roots
		let node: Node | undefined
		for (const segment of segments) {
			node = level.get(segment)
			if (!node) {
				node = { children: new Map() }
				level.set(segment, node)
			}
			level = node.children
		}
		node!.site = m
	}
	for (const m of sorted)
		if (!m.provider.includes('/')) {
			const node: Node = roots.get(m.provider) ?? { children: new Map() }
			node.provider = m.provider
			roots.set(m.provider, node)
		}
	let out = `${stamp ? `${stamp}\n` : ''}${HEADER}\n${PREAMBLE}`
	for (const [root, node] of [...roots].sort(([a], [b]) =>
		a.localeCompare(b),
	)) {
		if (!/^[A-Za-z_$][\w$]*$/.test(root)) continue
		const sites = sorted.filter(
			(m) => m.lib === root || m.lib.startsWith(`${root}/`),
		)
		const about =
			sites.length === 1 && sites[0]!.lib === root
				? `The ${root} site and its account.`
				: sites.length
					? `Sites under ${root}/: ${sites.map((m) => m.lib).join(', ')}.`
					: `${root} accounts.`
		out += `\n${jsdoc(about, '')}export declare const ${root}: {\n${renderNode(node, sorted, '\t')}}\n`
	}
	return out
}

function stampOf(manifests: readonly TapManifest[]): string {
	const sites = manifests
		.map((m) => `${m.lib}@${m.version}:${m.contentHash ?? ''}`)
		.sort()
		.join(',')
	return `// tap ${packageJson.version} · sites ${createHash('sha256').update(sites).digest('hex').slice(0, 12)}`
}

function typesPath(configPath: string): string {
	return join(dirname(configPath), '.types', 'config.d.ts')
}

function writeTypes(configPath: string, manifests: readonly TapManifest[]) {
	const file = typesPath(configPath)
	mkdirSync(dirname(file), { recursive: true })
	writeFileSync(file, renderConfigDts(manifests, stampOf(manifests)))
	return file
}

/**
 * Re-renders an existing `.types/config.d.ts` whose stamp (CLI version and
 * installed sites) is stale. Never creates one: `project.init` does.
 */
export function refreshConfigTypes(
	configPath: string,
	manifests: readonly TapManifest[],
): void {
	const file = typesPath(configPath)
	try {
		if (!existsSync(file)) return
		const first = readFileSync(file, 'utf8').split('\n', 1)[0]
		if (first !== stampOf(manifests)) writeTypes(configPath, manifests)
	} catch {
		// IDE stubs are a convenience; a read-only home never blocks a command.
	}
}

/**
 * `.types/config.d.ts` (always) and a `tsconfig.json` mapping
 * `@celados/tap/config` to it (only when absent) beside the config.
 */
export function writeConfigScaffold(
	configPath: string,
	manifests: readonly TapManifest[],
): { types: string; tsconfig: string } {
	const types = writeTypes(configPath, manifests)
	const tsconfig = join(dirname(configPath), 'tsconfig.json')
	if (!existsSync(tsconfig))
		writeFileSync(
			tsconfig,
			`${JSON.stringify(
				{
					compilerOptions: {
						target: 'ESNext',
						module: 'Preserve',
						moduleResolution: 'bundler',
						strict: true,
						noEmit: true,
						skipLibCheck: true,
						allowImportingTsExtensions: true,
						paths: { '@celados/tap/config': ['./.types/config.d.ts'] },
					},
					include: ['*.ts'],
				},
				null,
				'\t',
			)}\n`,
		)
	return { types, tsconfig }
}
