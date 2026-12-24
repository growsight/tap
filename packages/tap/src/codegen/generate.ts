import {
	compileTargetGlob,
	isGlobTarget,
	suggestOperationRef,
	type ResolvedSiteContract,
} from '@celados/tap-core'
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

import {
	assertTapSdkConfig,
	findConfigFile,
	loadConfigFile,
	TapSdkError,
	type TapSdkConfig,
} from './config.ts'
import { emitIndex, emitSite, GENERATED_MARKER } from './emit.ts'
import {
	findSitePackages,
	sitePackageFor,
	type InstalledSitePackage,
} from './sites.ts'

export type GenerateTapSdkOptions = {
	/** Project root: where the config and `output` resolve (default: cwd). */
	readonly root?: string
	/** Inline config (the Vite plugin's); otherwise `tap.sdk.ts` under root. */
	readonly config?: TapSdkConfig
	/** Config file path, relative to root. */
	readonly configPath?: string
	/** Where `node_modules` lookup starts (default: root). */
	readonly resolveRoot?: string
	/** Compare only: fail with SDK_DRIFT when a file would change. */
	readonly check?: boolean
}

export type GeneratedSiteFile = {
	readonly site: string
	readonly operations: number
	readonly schemas: number
	readonly file: string
	readonly changed: boolean
}

export type GenerateTapSdkResult = {
	readonly output: string
	readonly sites: readonly GeneratedSiteFile[]
	readonly removed: readonly string[]
	/** Size warnings and setup hints, one line each. */
	readonly notices: readonly string[]
	readonly elapsedMs: number
}

type Target = { readonly path: string; readonly responseSchema: boolean }

const DEFAULT_TYPE_THRESHOLD = 100

function normalizeTargets(config: TapSdkConfig): Target[] {
	return config.targets.map((target) =>
		typeof target === 'string'
			? { path: target, responseSchema: false }
			: { path: target.path, responseSchema: target.responseSchema === true },
	)
}

function literalPrefix(path: string): string {
	const at = path.search(/[*?{(]/)
	return at < 0 ? path : path.slice(0, at)
}

/** The installed sites a target can resolve in, or MISSING_SITE_PACKAGE. */
function sitesFor(
	target: Target,
	sites: readonly InstalledSitePackage[],
): InstalledSitePackage[] {
	const owns = (lib: string, path: string) =>
		path === lib || path.startsWith(`${lib}/`)
	let found: InstalledSitePackage[]
	if (!isGlobTarget(target.path)) {
		const owner = sites
			.filter((site) => owns(site.manifest.lib, target.path))
			.sort((a, b) => b.manifest.lib.length - a.manifest.lib.length)[0]
		found = owner ? [owner] : []
	} else {
		const prefix = literalPrefix(target.path)
		found = sites.filter(
			(site) =>
				`${site.manifest.lib}/`.startsWith(prefix) ||
				owns(site.manifest.lib, prefix.replace(/\/$/, '')),
		)
	}
	if (found.length > 0) return found
	const pkg = sitePackageFor(literalPrefix(target.path))
	throw new TapSdkError({
		code: 'MISSING_SITE_PACKAGE',
		message: `No installed site package serves "${target.path}" (looked for ${pkg} in this project's node_modules).`,
		hint: `bun add ${pkg}`,
		data: {
			target: target.path,
			package: pkg,
			installed: sites.map((site) => site.packageName),
		},
	})
}

function namedTypes(contract: ResolvedSiteContract): number {
	return (
		Object.keys(contract.namedSchemas).length +
		Object.keys(contract.namedEnums).length
	)
}

function isWithin(root: string, path: string): boolean {
	const rel = relative(root, path)
	return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'))
}

function resolvable(root: string, name: string): boolean {
	for (let dir = root; ; dir = dirname(dir)) {
		if (existsSync(join(dir, 'node_modules', name, 'package.json'))) return true
		if (dirname(dir) === dir) return false
	}
}

export async function generateTapSdk(
	options: GenerateTapSdkOptions = {},
): Promise<GenerateTapSdkResult> {
	const started = performance.now()
	const root = resolve(options.root ?? process.cwd())
	const config = options.config
		? assertTapSdkConfig(options.config)
		: await loadConfigFile(findConfigFile(root, options.configPath))
	const outDir = resolve(root, config.output)
	if (!isWithin(root, outDir) || outDir === root)
		throw new TapSdkError({
			code: 'INVALID_SDK_CONFIG',
			message: `output "${config.output}" must be a directory inside ${root}.`,
			hint: "output: 'src/gen/tap'",
		})
	const threshold = config.warnTypeThreshold ?? DEFAULT_TYPE_THRESHOLD
	const targets = normalizeTargets(config)
	const installed = findSitePackages(options.resolveRoot ?? root)

	// Every target fails closed before anything is written.
	const bySite = new Map<InstalledSitePackage, Target[]>()
	const owners = new Map<Target, InstalledSitePackage[]>()
	for (const target of targets) {
		const candidates = sitesFor(target, installed)
		owners.set(target, candidates)
		for (const site of candidates)
			bySite.set(site, [...(bySite.get(site) ?? []), target])
	}

	const notices: string[] = []
	const matched = new Set<Target>()
	const projections: Array<{
		site: InstalledSitePackage
		contract: ResolvedSiteContract
		responseSchemas: Set<string>
	}> = []
	for (const [site, siteTargets] of bySite) {
		const discovery = await site.discovery()
		const contract = discovery.resolveContract(
			siteTargets.map((target) => target.path),
		)
		const unmatched = new Set(contract.unmatchedTargets)
		const responseSchemas = new Set<string>()
		for (const target of siteTargets) {
			if (unmatched.has(target.path)) continue
			matched.add(target)
			if (target.responseSchema) {
				const re = isGlobTarget(target.path)
					? compileTargetGlob(target.path)
					: undefined
				for (const item of [...contract.operations, ...contract.tasks])
					if (re ? re.test(item.id) : item.id === target.path)
						responseSchemas.add(item.id)
			}
			const types = namedTypes(discovery.resolveContract([target.path]))
			if (types > threshold)
				notices.push(
					`${target.path} pulls ${types} named types; verify the bundle budget (warnTypeThreshold: ${threshold}).`,
				)
		}
		if (contract.operations.length + contract.tasks.length > 0)
			projections.push({ site, contract, responseSchemas })
	}

	for (const target of targets) {
		if (matched.has(target)) continue
		const sites = owners.get(target) ?? []
		const site = sites[0]!
		const refs = isGlobTarget(target.path)
			? []
			: [...(await site.discovery()).views().ops()].map((row) => row.path)
		const { didYouMean } = isGlobTarget(target.path)
			? { didYouMean: undefined }
			: suggestOperationRef(target.path, refs)
		const search = `tap search '${literalPrefix(target.path).replace(/\/?[^/]*$/, '')}/*'`
		throw new TapSdkError({
			code: 'TARGET_NOT_FOUND',
			message: `Target "${target.path}" matches no operation in ${sites.map((s) => `${s.packageName}@${s.manifest.version}`).join(', ')}.`,
			hint: didYouMean
				? `Did you mean "${didYouMean}"? Find paths: ${search}`
				: `Find paths: ${search}`,
			data: {
				target: target.path,
				...(didYouMean ? { didYouMean } : {}),
			},
		})
	}

	const files = new Map<string, string>()
	const sites: Array<Omit<GeneratedSiteFile, 'changed'>> = []
	for (const { site, contract, responseSchemas } of projections.sort((a, b) =>
		a.site.manifest.lib.localeCompare(b.site.manifest.lib),
	)) {
		const emitted = emitSite({
			packageName: site.packageName,
			manifest: site.manifest,
			contract,
			responseSchemas,
		})
		files.set(emitted.file, emitted.source)
		sites.push({
			site: emitted.site,
			operations: emitted.operations,
			schemas: emitted.schemas,
			file: relative(root, join(outDir, emitted.file)),
		})
	}
	files.set('index.ts', emitIndex(sites.map((site) => site.site)))

	for (const dependency of ['@celados/tap-core', 'valibot'])
		if (!resolvable(root, dependency))
			notices.push(
				`The generated client imports ${dependency}, which this project does not resolve: bun add ${dependency}`,
			)

	// Never overwrite a file tap-sdk did not write: check them all before
	// touching any.
	const foreign = [...files.keys()]
		.map((name) => join(outDir, name))
		.filter(
			(path) =>
				existsSync(path) &&
				!readFileSync(path, 'utf8').startsWith(GENERATED_MARKER),
		)
		.map((path) => relative(root, path))
	if (foreign.length > 0)
		throw new TapSdkError({
			code: 'OUTPUT_CONFLICT',
			message: `${foreign.join(', ')} ${foreign.length === 1 ? 'exists and was' : 'exist and were'} not written by tap-sdk; nothing was generated.`,
			hint: `Move ${foreign.length === 1 ? 'it' : 'them'} out of ${relative(root, outDir)}, or point output in tap.sdk.ts at a directory tap-sdk owns.`,
			data: { files: foreign },
		})

	// Write only what changed (a watcher must not loop); remove generated
	// files no target needs any more, never a hand-written one.
	const changed = new Set<string>()
	for (const [name, source] of files) {
		const path = join(outDir, name)
		if (existsSync(path) && readFileSync(path, 'utf8') === source) continue
		changed.add(name)
	}
	const removed: string[] = []
	if (existsSync(outDir))
		for (const name of readdirSync(outDir).sort()) {
			if (files.has(name) || !name.endsWith('.ts')) continue
			const path = join(outDir, name)
			if (readFileSync(path, 'utf8').startsWith(GENERATED_MARKER))
				removed.push(relative(root, path))
		}

	if (options.check) {
		if (changed.size > 0 || removed.length > 0)
			throw new TapSdkError({
				code: 'SDK_DRIFT',
				message: `Generated SDK in ${relative(root, outDir)} is out of date: ${[
					...[...changed].map((name) => relative(root, join(outDir, name))),
					...removed.map((path) => `${path} (stale)`),
				].join(', ')}.`,
				hint: 'tap-sdk generate',
				data: { changed: [...changed], removed },
			})
	} else {
		if (changed.size > 0) mkdirSync(outDir, { recursive: true })
		for (const name of changed)
			writeFileSync(join(outDir, name), files.get(name)!)
		for (const path of removed) rmSync(resolve(root, path))
	}

	return {
		output: relative(root, outDir),
		sites: sites.map((site) => ({
			...site,
			changed: changed.has(site.file.split('/').at(-1)!),
		})),
		removed,
		notices,
		elapsedMs: Math.round(performance.now() - started),
	}
}
