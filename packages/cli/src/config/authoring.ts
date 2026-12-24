// The `@celados/tap/config` authoring API, built at load time from the
// installed sites' manifests (P-0008 §2.2): `defineTap`, `project`, one
// callable namespace per site path (`google.analytics(acc, { property })`),
// `<provider>.account({...})`, and the `account()` / `site()` escape hatches.
//
// Every builder validates its arguments at runtime (Bun strips the types and
// checks nothing) and never throws: a problem is recorded on the struct it
// returns, so one broken project cannot take the others down. The loader
// (`loader.ts`) cross-checks the structs and decides readiness.
import { nearestCandidate, type TapManifest } from '@celados/tap-core'
import * as v from 'valibot'

/** The brand on every struct the builders return; runtime never trusts compile-time types. */
const CONFIG_BRAND = Symbol.for('tap.config/v1')

/** The virtual module a `tap.config.ts` imports. */
export const CONFIG_MODULE = '@celados/tap/config'

/** First-party roots stay importable even when none of their sites is installed. */
const KNOWN_ROOTS = [
	'ahrefs',
	'bing',
	'dataforseo',
	'google',
	'hubspot',
	'meta',
	'pagespeed',
	'posthog',
]

const REF_PREFIXES = ['latch://', 'env:', 'file:'] as const

const PROJECT_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/

type ConfigAccount = {
	readonly [CONFIG_BRAND]: 'account'
	readonly provider: string
	/** Credential references by key (`latch://`, `env:`, `file:`), never values. */
	readonly credentials: Readonly<Record<string, string>>
	/** Account-level options (`posthog.region`). */
	readonly options: Readonly<Record<string, string>>
	readonly issues: readonly string[]
}

export type ConfigBinding = {
	readonly [CONFIG_BRAND]: 'binding'
	readonly site: string
	readonly account?: ConfigAccount
	/** Pin values as written (loose input); the loader canonicalizes them with the site's codec. */
	readonly pins: Readonly<Record<string, readonly string[]>>
	/** Binding-level options (`google/ads.loginCustomerId`). */
	readonly options: Readonly<Record<string, string>>
	readonly issues: readonly string[]
	/** Why the site cannot serve this binding at all (not installed). */
	readonly missing?: string
}

type ConfigProject = {
	readonly [CONFIG_BRAND]: 'project'
	readonly description?: string
	readonly readOnly?: true
	readonly sites: readonly ConfigBinding[]
	readonly issues: readonly string[]
}

export type ConfigRoot = {
	readonly [CONFIG_BRAND]: 'tap'
	readonly projects: Readonly<Record<string, ConfigProject>>
	readonly issues: readonly string[]
}

export function isBranded<K extends 'account' | 'binding' | 'project' | 'tap'>(
	value: unknown,
	kind: K,
): value is K extends 'account'
	? ConfigAccount
	: K extends 'binding'
		? ConfigBinding
		: K extends 'project'
			? ConfigProject
			: ConfigRoot {
	return (
		typeof value === 'object' &&
		value !== null &&
		(value as Record<symbol, unknown>)[CONFIG_BRAND] === kind
	)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		return false
	const proto = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

export function isCredentialRef(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		REF_PREFIXES.some(
			(prefix) =>
				value.startsWith(prefix) && value.slice(prefix.length).trim() !== '',
		)
	)
}

/** How a site's builder is spelled in a config (`google.analytics`, or `site('foo-bar/x', …)`). */
export function siteCallee(site: string): string {
	return site.split('/').every((segment) => /^[A-Za-z_$][\w$]*$/.test(segment))
		? site.replaceAll('/', '.')
		: `site(${JSON.stringify(site)}, …)`
}

function didYouMean(key: string, candidates: readonly string[]): string {
	const guess = nearestCandidate(key, candidates)
	return guess ? ` Did you mean "${guess}"?` : ''
}

/** The keys a builder accepts, with the hint for keys that belong elsewhere. */
type KeySpec = {
	readonly schemas: Record<string, v.GenericSchema>
	/** A key that is valid one level up or down (an account option on a binding). */
	readonly misplaced?: (key: string) => string | undefined
}

/**
 * Validates `input` against a `strictObject` of `spec.schemas`; every issue
 * becomes one actionable line (did-you-mean for an unknown key). Values are
 * never echoed: a mistyped field could hold a pasted secret.
 */
function checkObject(
	label: string,
	what: string,
	input: unknown,
	spec: KeySpec,
): { output: Record<string, unknown>; issues: string[] } {
	if (input === undefined) return { output: {}, issues: [] }
	if (!isPlainObject(input))
		return {
			output: {},
			issues: [`The ${what} for ${label} must be an object.`],
		}
	const result = v.safeParse(v.strictObject(spec.schemas), input)
	if (result.success) return { output: result.output, issues: [] }
	const keys = Object.keys(spec.schemas)
	const issues = result.issues.map((issue) => {
		const key = String(issue.path?.[0]?.key ?? '')
		if (issue.type === 'strict_object')
			return (
				spec.misplaced?.(key) ??
				`Unknown ${what.replace(/s$/, '')} "${key}" for ${label}.${didYouMean(key, keys)}` +
					(keys.length ? '' : ` ${label} takes none.`)
			)
		return `Invalid "${key}" for ${label}: ${issue.message}`
	})
	// Keep the well-formed keys, so one typo does not cascade into
	// "missing credential" lines for the keys that were right.
	const output = Object.fromEntries(
		Object.entries(input).filter(
			([key, value]) =>
				Object.hasOwn(spec.schemas, key) && v.is(spec.schemas[key]!, value),
		),
	)
	return { output, issues: [...new Set(issues)] }
}

const text = (message: string) =>
	v.pipe(v.string(message), v.trim(), v.nonEmpty(message))

function optionSchema(field: {
	readonly values?: readonly string[]
}): v.GenericSchema {
	return field.values
		? v.picklist(
				field.values as [string, ...string[]],
				`expected one of ${field.values.map((x) => JSON.stringify(x)).join(', ')}.`,
			)
		: text('expected a non-empty string.')
}

const pinSchema = v.union(
	[
		text('expected a non-empty string or a non-empty array of strings.'),
		v.pipe(
			v.array(text('every pinned value must be a non-empty string.')),
			v.minLength(
				1,
				'an empty array pins nothing; list at least one value or leave the pin out.',
			),
		),
	],
	'expected a non-empty string or a non-empty array of strings.',
)

/** What the builders know about the installed sites. */
type Catalog = {
	readonly sites: ReadonlyMap<string, TapManifest>
	/** Credential and account-option keys per provider, over its installed sites. */
	readonly providers: ReadonlyMap<
		string,
		{ credentials: Set<string>; options: Map<string, TapManifest> }
	>
}

function catalogOf(manifests: readonly TapManifest[]): Catalog {
	const sites = new Map(manifests.map((m) => [m.lib, m]))
	const providers = new Map<
		string,
		{ credentials: Set<string>; options: Map<string, TapManifest> }
	>()
	for (const m of manifests) {
		const entry = providers.get(m.provider) ?? {
			credentials: new Set<string>(),
			options: new Map<string, TapManifest>(),
		}
		for (const key of [
			...m.requiredCredentials,
			...(m.optionalCredentials ?? []),
		])
			entry.credentials.add(key)
		for (const [key, field] of Object.entries(m.options ?? {}))
			if (field.on === 'account' && !entry.options.has(key))
				entry.options.set(key, m)
		providers.set(m.provider, entry)
	}
	return { sites, providers }
}

function freeze<T extends object>(value: T): T {
	return Object.freeze(value)
}

function credentialIssues(
	provider: string,
	credentials: Record<string, unknown>,
): string[] {
	return Object.entries(credentials)
		.filter(([, ref]) => ref !== undefined && !isCredentialRef(ref))
		.map(
			([key]) =>
				`Credential "${key}" of the ${provider} account is not a latch://, env: or file: reference; plaintext secrets are refused (the value is not shown).`,
		)
}

function makeAccount(
	provider: string,
	credentials: Record<string, unknown>,
	options: Record<string, unknown>,
	issues: readonly string[],
): ConfigAccount {
	return freeze({
		[CONFIG_BRAND]: 'account' as const,
		provider,
		credentials: freeze(
			Object.fromEntries(
				Object.entries(credentials).filter(([, ref]) => isCredentialRef(ref)),
			) as Record<string, string>,
		),
		options: freeze(
			Object.fromEntries(
				Object.entries(options).filter(([, x]) => typeof x === 'string'),
			) as Record<string, string>,
		),
		issues: freeze([
			...new Set([...credentialIssues(provider, credentials), ...issues]),
		]),
	})
}

function accountOptionSchemas(
	known: NonNullable<ReturnType<Catalog['providers']['get']>>,
): Record<string, v.GenericSchema> {
	return Object.fromEntries(
		[...known.options].map(([key, m]) => [
			key,
			v.optional(optionSchema(m.options![key]!)),
		]),
	)
}

/** `account(provider, credentials, options?)`: the escape hatch for any provider. */
function createAccount(
	catalog: Catalog,
	provider: unknown,
	credentialsInput: unknown,
	optionsInput: unknown,
): ConfigAccount {
	if (typeof provider !== 'string' || !provider)
		return makeAccount('<provider>', {}, {}, [
			'account(provider, credentials, options?) takes the provider name first.',
		])
	const label = `account(${JSON.stringify(provider)})`
	const known = catalog.providers.get(provider)
	if (!known) {
		// No installed site of this provider: keep what was written; every
		// binding of it is not-ready until one is installed.
		return makeAccount(
			provider,
			isPlainObject(credentialsInput) ? credentialsInput : {},
			isPlainObject(optionsInput) ? optionsInput : {},
			isPlainObject(credentialsInput)
				? []
				: [`The credentials for ${label} must be an object.`],
		)
	}
	const optionKeys = [...known.options.keys()]
	const creds = checkObject(label, 'credentials', credentialsInput ?? {}, {
		schemas: Object.fromEntries(
			[...known.credentials].map((key) => [key, v.optional(v.unknown())]),
		),
		misplaced: (key) =>
			optionKeys.includes(key)
				? `"${key}" is an account option of ${provider}, not a credential: account(${JSON.stringify(provider)}, credentials, { ${key} }).`
				: undefined,
	})
	const opts = checkObject(label, 'options', optionsInput, {
		schemas: accountOptionSchemas(known),
	})
	return makeAccount(provider, creds.output, opts.output, [
		...creds.issues,
		...opts.issues,
	])
}

/** `<provider>.account({ ...credentials, ...accountOptions })`: one flat object, split by the manifests. */
function createFlatAccount(
	catalog: Catalog,
	provider: string,
	input: unknown,
): ConfigAccount {
	const label = `${provider}.account`
	const known = catalog.providers.get(provider)
	if (!known) return createAccount(catalog, provider, input, undefined)
	const checked = checkObject(label, 'keys', input ?? {}, {
		schemas: {
			...Object.fromEntries(
				[...known.credentials].map((key) => [key, v.optional(v.unknown())]),
			),
			...accountOptionSchemas(known),
		},
	})
	const credentials: Record<string, unknown> = {}
	const options: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(checked.output)) {
		if (value === undefined) continue
		if (known.options.has(key)) options[key] = value
		else credentials[key] = value
	}
	return makeAccount(provider, credentials, options, checked.issues)
}

function missingSite(catalog: Catalog, site: string): string {
	const guess = nearestCandidate(site, catalog.sites.keys())
	return (
		`Site "${site}" is not installed.` +
		(guess ? ` Did you mean "${guess}"?` : '') +
		` Install it: tap site.install ${site}`
	)
}

function createBinding(
	catalog: Catalog,
	site: string,
	args: readonly unknown[],
): ConfigBinding {
	const [accountArg, optionsArg] = args
	const label = siteCallee(site)
	const manifest = catalog.sites.get(site)
	const issues: string[] = []
	let account: ConfigAccount | undefined
	if (isBranded(accountArg, 'account')) account = accountArg
	else if (accountArg !== undefined)
		issues.push(
			`The first argument of ${label}(…) must be an account (${manifest?.provider ?? 'provider'}.account({ … })); pins and options go second.`,
		)
	if (!manifest) {
		// Not installed: keep the shape so the binding can report itself
		// not-ready without failing its project.
		const pins: Record<string, readonly string[]> = {}
		if (isPlainObject(optionsArg))
			for (const [key, value] of Object.entries(optionsArg))
				if (typeof value === 'string') pins[key] = [value]
				else if (Array.isArray(value))
					pins[key] = value.filter((x): x is string => typeof x === 'string')
		return freeze({
			[CONFIG_BRAND]: 'binding' as const,
			site,
			...(account ? { account } : {}),
			pins: freeze(pins),
			options: freeze({}),
			issues: freeze(issues),
			missing: missingSite(catalog, site),
		})
	}
	const required = manifest.requiredCredentials
	if (account) {
		if (account.provider !== manifest.provider)
			issues.push(
				`${label} takes a ${manifest.provider} account, not a ${account.provider} one: ${manifest.provider}.account({ … }).`,
			)
		else {
			const lacking = required.filter(
				(key) => !Object.hasOwn(account!.credentials, key),
			)
			if (lacking.length)
				issues.push(
					`${site} needs credential${lacking.length > 1 ? 's' : ''} ${lacking.map((k) => `"${k}"`).join(', ')} on its ${manifest.provider} account.`,
				)
		}
	} else if (required.length)
		issues.push(
			`${site} needs an account: ${label}(${manifest.provider}.account({ ${required.map((k) => `${k}: 'latch://…'`).join(', ')} })).`,
		)
	const pinKeys = Object.keys(manifest.pins ?? {})
	const bindingOptions = Object.entries(manifest.options ?? {}).filter(
		([, field]) => field.on === 'binding',
	)
	const accountOptions = Object.entries(manifest.options ?? {})
		.filter(([, field]) => field.on === 'account')
		.map(([key]) => key)
	const checked = checkObject(label, 'options', optionsArg, {
		schemas: {
			...Object.fromEntries(pinKeys.map((key) => [key, v.optional(pinSchema)])),
			...Object.fromEntries(
				bindingOptions.map(([key, field]) => [
					key,
					v.optional(optionSchema(field)),
				]),
			),
		},
		misplaced: (key) =>
			accountOptions.includes(key)
				? `"${key}" is an account option of ${manifest.provider}: set it on ${manifest.provider}.account({ …, ${key} }).`
				: required.includes(key) ||
					  (manifest.optionalCredentials ?? []).includes(key)
					? `"${key}" is a credential: put it on the ${manifest.provider}.account({ … }) you pass first.`
					: undefined,
	})
	issues.push(...checked.issues)
	const pins: Record<string, readonly string[]> = {}
	const options: Record<string, string> = {}
	for (const [key, value] of Object.entries(checked.output)) {
		if (value === undefined) continue
		if (pinKeys.includes(key))
			pins[key] = freeze(
				typeof value === 'string' ? [value] : [...(value as string[])],
			)
		else options[key] = value as string
	}
	return freeze({
		[CONFIG_BRAND]: 'binding' as const,
		site,
		...(account ? { account } : {}),
		pins: freeze(pins),
		options: freeze(options),
		issues: freeze([...new Set(issues)]),
	})
}

const DUPLICATE_HINT =
	'Keep a site that projects override out of a shared base array, or build such projects with a factory function: const product = (opts) => project({ sites: [...base, google.analytics(acc, { property: opts.property })] }).'

function createProject(input: unknown): ConfigProject {
	const checked = checkObject('project', 'fields', input, {
		schemas: {
			description: v.optional(text('expected a non-empty string.')),
			readOnly: v.optional(v.boolean('expected true or false.')),
			sites: v.array(v.unknown(), 'expected an array of sites.'),
		},
	})
	const issues = [...checked.issues]
	if (input === undefined)
		issues.push('project({ sites: [...] }) needs its fields.')
	const raw = (checked.output['sites'] as unknown[] | undefined) ?? []
	const sites: ConfigBinding[] = []
	raw.forEach((entry, index) => {
		if (isBranded(entry, 'binding')) sites.push(entry)
		else if (Array.isArray(entry))
			issues.push(
				`sites[${index}] is an array: spread it into the list (...shared).`,
			)
		else
			issues.push(
				`sites[${index}] is not a site binding: use a site builder such as ahrefs(account) or site('<site>', account).`,
			)
	})
	const seen = new Set<string>()
	for (const binding of sites) {
		if (seen.has(binding.site))
			issues.push(
				`DUPLICATE_SITE: ${binding.site} is listed twice in this project. ${DUPLICATE_HINT}`,
			)
		seen.add(binding.site)
	}
	const description = checked.output['description'] as string | undefined
	return freeze({
		[CONFIG_BRAND]: 'project' as const,
		...(description !== undefined ? { description } : {}),
		...(checked.output['readOnly'] === true ? { readOnly: true as const } : {}),
		sites: freeze(sites),
		issues: freeze([...new Set(issues)]),
	})
}

function defineTap(input: unknown): ConfigRoot {
	const projects: Record<string, ConfigProject> = Object.create(null)
	const issues: string[] = []
	if (!isPlainObject(input))
		issues.push(
			"defineTap({...}) takes an object of projects: { 'team/app': project({ sites: [...] }) }.",
		)
	for (const [name, value] of Object.entries(
		isPlainObject(input) ? input : {},
	)) {
		let entry: ConfigProject = isBranded(value, 'project')
			? value
			: Array.isArray(value)
				? createProject({ sites: value })
				: freeze({
						[CONFIG_BRAND]: 'project' as const,
						sites: freeze([]),
						issues: freeze([
							`"${name}" must be project({ sites: [...] }) or an array of sites.`,
						]),
					})
		if (!PROJECT_NAME.test(name))
			entry = freeze({
				...entry,
				issues: freeze([
					`Project name "${name}" must be lowercase kebab-case segments joined by "/" (team/app).`,
					...entry.issues,
				]),
			})
		projects[name] = entry
	}
	return freeze({
		[CONFIG_BRAND]: 'tap' as const,
		projects: freeze(projects),
		issues: freeze(issues),
	})
}

/** Property names a namespace never turns into a (missing) site. */
const NOT_A_SITE = new Set([
	'then',
	'constructor',
	'prototype',
	'name',
	'length',
	'call',
	'apply',
	'bind',
	'caller',
	'arguments',
	'toString',
	'toLocaleString',
	'valueOf',
	'toJSON',
	'inspect',
	'hasOwnProperty',
	'isPrototypeOf',
	'propertyIsEnumerable',
])

type NamespaceNode = {
	readonly children: Map<string, NamespaceNode>
}

/**
 * A callable namespace for site path `path`: calling it binds that site,
 * its properties are the sites below it, and `account` exists where `path`
 * names a provider. An unknown lowercase property is a site that is not
 * installed: its binding reports itself not-ready instead of crashing the
 * whole config with a `TypeError`.
 */
function namespace(
	catalog: Catalog,
	path: string,
	node: NamespaceNode | undefined,
	providers: ReadonlySet<string>,
): unknown {
	const target = (...args: unknown[]) => createBinding(catalog, path, args)
	const props = new Map<string, unknown>()
	for (const [segment, child] of node?.children ?? [])
		props.set(
			segment,
			namespace(catalog, `${path}/${segment}`, child, providers),
		)
	if (providers.has(path))
		props.set('account', (input: unknown) =>
			createFlatAccount(catalog, path, input),
		)
	const cache = new Map<string, unknown>()
	return new Proxy(target, {
		get(fn, key, receiver) {
			if (typeof key === 'string') {
				if (props.has(key)) return props.get(key)
				if (/^[a-z][A-Za-z0-9-]*$/.test(key) && !NOT_A_SITE.has(key)) {
					if (!cache.has(key))
						cache.set(
							key,
							namespace(catalog, `${path}/${key}`, undefined, providers),
						)
					return cache.get(key)
				}
			}
			return Reflect.get(fn, key, receiver)
		},
		has(fn, key) {
			return (typeof key === 'string' && props.has(key)) || Reflect.has(fn, key)
		},
	})
}

/**
 * The exports of `@celados/tap/config` for these installed sites. A site
 * path segment named `account` is reserved for `<provider>.account`: such a
 * site is reachable through `site()` only.
 */
export function buildConfigExports(
	manifests: readonly TapManifest[],
): Record<string, unknown> {
	const catalog = catalogOf(manifests)
	const roots = new Map<string, NamespaceNode>()
	for (const m of manifests) {
		const segments = m.lib.split('/')
		if (segments.includes('account')) continue
		let level = roots
		for (const segment of segments) {
			let next = level.get(segment)
			if (!next) {
				next = { children: new Map() }
				level.set(segment, next)
			}
			level = next.children
		}
	}
	const providers = new Set([
		...catalog.providers.keys(),
		...KNOWN_ROOTS.filter((root) => !roots.has(root)),
	])
	for (const name of [...providers, ...KNOWN_ROOTS])
		if (!name.includes('/') && !roots.has(name))
			roots.set(name, { children: new Map() })
	const exports: Record<string, unknown> = {
		defineTap,
		project: createProject,
		account: (provider: unknown, credentials: unknown, options?: unknown) =>
			createAccount(catalog, provider, credentials, options),
		site: (site: unknown, ...args: unknown[]) =>
			createBinding(catalog, typeof site === 'string' ? site : '<site>', args),
	}
	for (const [root, node] of roots)
		if (!Object.hasOwn(exports, root))
			exports[root] = namespace(catalog, root, node, providers)
	return exports
}
