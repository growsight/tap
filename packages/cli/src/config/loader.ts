// Loads `tap.config.ts` (P-0008 §2.3): registers `@celados/tap/config` as a
// Bun virtual module built from the installed manifests, evaluates the file,
// and resolves every project against the installed sites — canonical pins
// (each site's codec), effective options, credential projection and
// readiness. A failure to evaluate is reported as a fixed code and a
// position only: Bun's code frame, message and stack could echo a secret
// pasted into the file.
import {
	type CodecRegistry,
	isTapError,
	TapError,
	type TapErrorRecord,
	type TapManifest,
} from '@celados/tap-core'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative } from 'node:path'

import type { TapPaths } from '../paths.ts'

import {
	assertCompatibleExecuteAbi,
	type InstalledSiteRecord,
	listInstalledSites,
	loadSiteCodecs,
} from '../installed-sites.ts'
import {
	buildConfigExports,
	CONFIG_MODULE,
	type ConfigBinding,
	type ConfigRoot,
	isBranded,
	siteCallee,
} from './authoring.ts'
import { CONFIG_DOC, configHints } from './hints.ts'
import { refreshConfigTypes } from './types.ts'

export type ResolvedBinding = {
	readonly site: string
	readonly status: 'ready' | 'not-ready'
	/** Why a not-ready binding cannot serve calls. */
	readonly reason?: string
	/** The structured failure behind `reason` (an ABI mismatch), raised as is by a call. */
	readonly failure?: TapErrorRecord
	readonly provider?: string
	readonly record?: InstalledSiteRecord
	/** The non-secret label of the account (`latch://team-google`, `env:TOKEN`). */
	readonly account?: string
	/** Credential references this site resolves: its required and optional keys only. */
	readonly credentials: Readonly<Record<string, string>>
	/** Effective options: manifest defaults, then the account's, then the binding's. */
	readonly options: Readonly<Record<string, string>>
	/** Canonical pinned values per pin key (the site's codec applied, deduplicated). */
	readonly pins: Readonly<Record<string, readonly string[]>>
}

export type ResolvedProject = {
	readonly name: string
	readonly description?: string
	readonly readOnly?: true
	readonly status: 'ok' | 'error'
	/** Why the project cannot open sessions (status `error`). */
	readonly issues: readonly string[]
	readonly bindings: readonly ResolvedBinding[]
}

export type TapConfig = {
	readonly path: string
	readonly projects: readonly ResolvedProject[]
}

/** The active `tap.config.ts` must exist before projects can be resolved. */
function assertConfigExists(paths: TapPaths): void {
	if (existsSync(paths.configPath)) return
	throw new TapError({
		kind: 'ConfigNotFound',
		message: `No tap config at ${paths.configPath}.`,
		suggestions: [
			`Create a starter: tap project.init`,
			`The config API: ${CONFIG_DOC}`,
		],
		data: { config: paths.configPath },
	})
}

const LOCATION =
	/((?:file:\/\/)?\/[^\s()]*?\.[cm]?[jt]sx?)(?:\?[^\s():]*)?:(\d+):(\d+)/g

/** The first stack frame inside the config's directory, as `file:line:col`. */
function locate(stack: unknown, path: string): string | undefined {
	if (typeof stack !== 'string') return undefined
	const roots = [dirname(path)]
	try {
		roots.push(realpathSync(dirname(path)))
	} catch {
		// The directory is gone; the literal path is all there is.
	}
	for (const match of stack.matchAll(LOCATION)) {
		const file = match[1]!.replace(/^file:\/\//, '')
		const inside = roots.some((root) => {
			const rel = relative(root, file)
			return !rel.startsWith('..') && !isAbsolute(rel)
		})
		if (inside) return `${file}:${match[2]}:${match[3]}`
	}
	return undefined
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/

/**
 * A safe `TapError` for a config that failed to evaluate: the error class,
 * a position and a fixed hint. Never the message, stack, cause or code
 * frame (a syntax error's `lineText` is the offending line verbatim).
 */
function configLoadError(error: unknown, path: string): TapError {
	const hints = configHints(path)
	// Bun wraps transpiler/resolver BuildMessages in an AggregateError on dynamic import().
	const errors = (error as { errors?: unknown } | undefined)?.errors
	const primary = Array.isArray(errors) && errors.length > 0 ? errors[0] : error
	const position = (primary as { position?: unknown } | undefined)?.position as
		| { file?: unknown; line?: unknown; column?: unknown }
		| null
		| undefined
	const name = (primary as { name?: unknown } | undefined)?.name
	if (
		position &&
		typeof position.line === 'number' &&
		typeof position.column === 'number'
	) {
		const file = typeof position.file === 'string' ? position.file : path
		const resolveFailure = name === 'ResolveMessage'
		return new TapError({
			kind: 'ConfigInvalid',
			message: `${file}:${position.line}:${position.column}: ${resolveFailure ? 'an import cannot be resolved' : 'syntax error'} in the tap config (the source line is not shown; it could hold a secret).`,
			suggestions: hints,
			data: {
				config: path,
				file,
				line: position.line,
				column: position.column,
			},
		})
	}
	// `import { acme } from '@celados/tap/config'` with no `acme` installed.
	const missing =
		error instanceof SyntaxError
			? /^Export named '([^']+)' not found in module '@celados\/tap\/config'\.?$/.exec(
					error.message,
				)?.[1]
			: undefined
	if (missing && IDENTIFIER.test(missing))
		return new TapError({
			kind: 'ConfigInvalid',
			message: `${path} imports "${missing}" from ${CONFIG_MODULE}, which no installed site provides.`,
			suggestions: [
				`Install the site (tap site.install ${missing}/<site>), or reach it through site('${missing}/<site>', account('${missing}', { … })).`,
				...hints,
			],
			data: { config: path, export: missing },
		})
	const at = locate((error as { stack?: unknown } | undefined)?.stack, path)
	const what =
		name === 'ResolveMessage'
			? 'an import cannot be resolved'
			: `evaluating the tap config threw ${typeof name === 'string' && IDENTIFIER.test(name) ? name : 'an error'}`
	return new TapError({
		kind: 'ConfigInvalid',
		message: `${at ?? path}: ${what} (its message is not shown; it could hold a secret).`,
		suggestions: hints,
		data: { config: path, ...(at ? { at } : {}) },
	})
}

/** Installed sites fingerprint: a changed install re-evaluates the config. */
function fingerprint(manifests: readonly TapManifest[]): string {
	return manifests
		.map((m) => `${m.lib}@${m.version}:${m.contentHash ?? ''}`)
		.sort()
		.join(',')
}

/**
 * Evaluates the config in this process with `@celados/tap/config` built
 * from `manifests`. Each CLI invocation is its own process; a long-lived
 * one re-evaluates the entry when its content or the installed sites change.
 */
async function evaluateTapConfig(
	path: string,
	manifests: readonly TapManifest[],
): Promise<ConfigRoot> {
	const exports = buildConfigExports(manifests)
	Bun.plugin({
		name: 'tap-config',
		setup(builder) {
			builder.module(CONFIG_MODULE, () => ({ loader: 'object', exports }))
		},
	})
	let source: string
	try {
		source = readFileSync(path, 'utf8')
	} catch {
		throw new TapError({
			kind: 'ConfigNotFound',
			message: `Cannot read the tap config at ${path}.`,
			suggestions: configHints(path),
			data: { config: path },
		})
	}
	const key = createHash('sha256')
		.update(source)
		.update('\0')
		.update(fingerprint(manifests))
		.digest('hex')
		.slice(0, 16)
	let mod: { default?: unknown }
	// Config is trusted host code, but accidental logging or direct stream
	// writes during import must not corrupt tap's structured output.
	const levels = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const
	const savedConsole = levels.map((level) => console[level])
	const savedStdoutWrite = process.stdout.write
	const savedStderrWrite = process.stderr.write
	const silentWrite = ((
		_chunk: string | Uint8Array,
		encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
		cb?: (err?: Error | null) => void,
	) => {
		const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb
		callback?.()
		return true
	}) as typeof process.stdout.write
	for (const level of levels) console[level] = () => {}
	process.stdout.write = silentWrite
	process.stderr.write = silentWrite
	try {
		mod = (await import(`${path}?tap=${key}`)) as { default?: unknown }
	} catch (error) {
		throw configLoadError(error, path)
	} finally {
		levels.forEach((level, i) => {
			console[level] = savedConsole[i]!
		})
		process.stdout.write = savedStdoutWrite
		process.stderr.write = savedStderrWrite
	}
	const root = mod.default
	if (!isBranded(root, 'tap'))
		throw new TapError({
			kind: 'ConfigInvalid',
			message: `${path} must export default defineTap({ ... }).`,
			suggestions: configHints(path),
			data: { config: path },
		})
	if (root.issues.length)
		throw new TapError({
			kind: 'ConfigInvalid',
			message: `${path}: ${root.issues.join(' ')}`,
			suggestions: configHints(path),
			data: { config: path },
		})
	return root
}

/** A non-secret label for an account: its reference sources, never values. */
function accountLabel(credentials: Readonly<Record<string, string>>): string {
	const sources = new Set(
		Object.values(credentials).map((ref) =>
			ref.startsWith('latch://') ? ref.replace(/#.*$/, '') : ref,
		),
	)
	return [...sources].sort().join(', ')
}

type CodecSource = Map<string, Promise<CodecRegistry | Error>>

function codecsOf(
	cache: CodecSource,
	record: InstalledSiteRecord,
): Promise<CodecRegistry | Error> {
	let hit = cache.get(record.lib)
	if (!hit) {
		hit = loadSiteCodecs(record).catch((error: unknown) =>
			error instanceof Error ? error : new Error(String(error)),
		)
		cache.set(record.lib, hit)
	}
	return hit
}

async function resolveBinding(
	binding: ConfigBinding,
	sites: ReadonlyMap<string, InstalledSiteRecord>,
	codecs: CodecSource,
	issues: string[],
): Promise<ResolvedBinding> {
	const notReady = (
		reason: string,
		record?: InstalledSiteRecord,
		failure?: TapErrorRecord,
	) => ({
		site: binding.site,
		status: 'not-ready' as const,
		reason,
		...(failure ? { failure } : {}),
		...(record ? { provider: record.manifest.provider, record } : {}),
		credentials: {},
		options: {},
		pins: binding.pins,
	})
	const record = sites.get(binding.site)
	if (binding.missing || !record)
		return notReady(
			binding.missing ?? `Site "${binding.site}" is not installed.`,
		)
	const manifest = record.manifest
	// Calls need the execute axis only; discovery has its own.
	try {
		assertCompatibleExecuteAbi(manifest, record.source)
	} catch (error) {
		return isTapError(error)
			? notReady(
					`${error.message} ${error.suggestions.join(' ')}`.trim(),
					record,
					error.toRecord(),
				)
			: notReady('Incompatible site package.', record)
	}
	const pins: Record<string, readonly string[]> = {}
	for (const [key, values] of Object.entries(binding.pins)) {
		const codecName = manifest.pins?.[key]?.codec
		let decode = (value: string) => value
		if (codecName) {
			const registry = await codecsOf(codecs, record)
			if (registry instanceof Error)
				return notReady(
					`The ${binding.site} runtime failed to load, so its pins cannot be checked.`,
					record,
				)
			const codec = registry[codecName]
			if (!codec)
				return notReady(
					`The ${binding.site} runtime has no "${codecName}" codec for pin "${key}"; reinstall or rebuild the site.`,
					record,
				)
			decode = (value) => codec.decode(value)
		}
		const canonical: string[] = []
		for (const value of values) {
			try {
				const next = decode(value.trim())
				if (!canonical.includes(next)) canonical.push(next)
			} catch (error) {
				issues.push(
					`${binding.site} pin "${key}": ${isTapError(error) ? error.message : `"${value}" is not a valid value.`}`,
				)
			}
		}
		pins[key] = Object.freeze(canonical)
	}
	const options: Record<string, string> = {}
	for (const [key, field] of Object.entries(manifest.options ?? {})) {
		const value =
			field.on === 'account'
				? binding.account?.options[key]
				: binding.options[key]
		if (value !== undefined) options[key] = value
		else if (field.default !== undefined) options[key] = field.default
	}
	const keys = [
		...manifest.requiredCredentials,
		...(manifest.optionalCredentials ?? []),
	]
	const credentials = Object.fromEntries(
		keys.flatMap((key) => {
			const ref = binding.account?.credentials[key]
			return ref === undefined ? [] : [[key, ref] as const]
		}),
	)
	return {
		site: binding.site,
		status: 'ready',
		provider: manifest.provider,
		record,
		...(Object.keys(credentials).length
			? { account: accountLabel(credentials) }
			: {}),
		credentials,
		options,
		pins,
	}
}

/** Every project of `root` resolved against the installed `sites`; one broken project never fails another. */
async function resolveTapConfig(
	path: string,
	root: ConfigRoot,
	sites: readonly InstalledSiteRecord[],
): Promise<TapConfig> {
	const bySite = new Map(sites.map((s) => [s.lib, s]))
	const codecs: CodecSource = new Map()
	const projects = await Promise.all(
		Object.entries(root.projects).map(
			async ([name, project]): Promise<ResolvedProject> => {
				const issues = [...project.issues]
				let bindings: ResolvedBinding[] = []
				try {
					for (const binding of project.sites) {
						// The account's own problems first: they explain the binding's.
						issues.push(
							...(binding.account?.issues ?? []),
							...binding.issues.map((issue) =>
								issue.includes(binding.site) ||
								issue.includes(siteCallee(binding.site))
									? issue
									: `${binding.site}: ${issue}`,
							),
						)
					}
					bindings = await Promise.all(
						project.sites.map((binding) =>
							resolveBinding(binding, bySite, codecs, issues),
						),
					)
				} catch {
					issues.push('The project could not be resolved.')
				}
				const unique = [...new Set(issues)]
				return {
					name,
					...(project.description !== undefined
						? { description: project.description }
						: {}),
					...(project.readOnly ? { readOnly: true as const } : {}),
					status: unique.length ? 'error' : 'ok',
					issues: unique,
					bindings,
				}
			},
		),
	)
	return {
		path,
		projects: projects.sort((a, b) => a.name.localeCompare(b.name)),
	}
}

/** Reads, evaluates and resolves the active `tap.config.ts`. */
export async function loadTapConfig(
	paths: TapPaths,
	sites: readonly InstalledSiteRecord[] = listInstalledSites(paths),
): Promise<TapConfig> {
	assertConfigExists(paths)
	const manifests = sites.map((s) => s.manifest)
	refreshConfigTypes(paths.configPath, manifests)
	const root = await evaluateTapConfig(paths.configPath, manifests)
	return resolveTapConfig(paths.configPath, root, sites)
}

/** The project `name`, or `PROJECT_NOT_FOUND` naming the nearest ones. */
export function findProject(config: TapConfig, name: string): ResolvedProject {
	const hit = config.projects.find((p) => p.name === name)
	if (hit) return hit
	const names = config.projects.map((p) => p.name)
	const near = names.filter(
		(other) =>
			other.startsWith(`${name}/`) ||
			name.startsWith(`${other}/`) ||
			other.split('/')[0] === name.split('/')[0],
	)
	throw new TapError({
		kind: 'ProjectNotFound',
		message: `No project "${name}" in ${config.path}.${near.length ? ` Projects nearby: ${near.slice(0, 8).join(', ')}.` : ''}`,
		suggestions: [
			`List projects: tap project.list "{ q: '${name.split('/')[0]}' }"`,
			...configHints(config.path),
		],
		data: { project: name },
	})
}

/** Projects other than `except` that mount `site` ready, optionally pinning `value` under `pin`. */
export function projectsMounting(
	config: TapConfig,
	site: string,
	except?: string,
	pin?: { key: string; value: string },
): string[] {
	return config.projects
		.filter(
			(p) =>
				p.name !== except &&
				p.status === 'ok' &&
				p.bindings.some(
					(b) =>
						b.site === site &&
						b.status === 'ready' &&
						(!pin || (b.pins[pin.key] ?? []).includes(pin.value)),
				),
		)
		.map((p) => p.name)
}
