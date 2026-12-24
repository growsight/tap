import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { build } from 'vite-plus/pack'

// Publishes @celados/tap-core, @celados/tap and every site package to
// npm.celados.com.
//
// Each package is built to `dist/` (ESM + .d.ts through tsrs, dependencies
// external, no Bun or Node APIs added) and staged in a temp directory with a
// manifest whose `exports` point at `dist/` and whose `workspace:*`
// dependencies are pinned to the exact version this run publishes or found
// published: a site's catalogs and the tap-core interpreter are one
// contract, so a new tap-core changes every site's content hash and
// republishes them together, and an older site never resolves a newer
// tap-core. A site ships four exports — `./manifest.json` (gen/manifest.json,
// what `tap site.install` reads first), `./runtime` (auth and adapters, what
// an app's projected client imports), `./discovery` and `./execute` (the
// CLI's entries, catalogs inlined) — plus its README.
//
// Versions are never edited by hand. A package whose staged content hash
// equals its registry latest's `tapContentHash` is skipped; otherwise it is
// published as the next patch after the highest published version, or as the
// source `version` when that is higher (bump the source minor/major there for
// a breaking change).
//
//   bun run publish:packages [--dry-run] [--only <name>,<name>] [--pack <dir>]
//
// It publishes only from a clean checkout of origin/main's tip; --dry-run
// runs anywhere. --pack writes each package's tarball to <dir> at its source
// version and prints its content hash, offline: no registry, no publish
// (with --only, only the named packages and tap-core are built).
//
// Registry auth comes from ~/.npmrc (docs: workspace runbook npm-celados).
import { ensureSiteBuilt } from '../packages/codegen/src/ensure.ts'

const ROOT = resolve(import.meta.dir, '..')
const REGISTRY = 'https://npm.celados.com'
const CORE_PKG = '@celados/tap-core'

type SourceManifest = {
	name: string
	version: string
	description?: string
	exports: Record<string, string>
	dependencies?: Record<string, string>
	bin?: Record<string, string>
	publishConfig?: { registry?: string }
}

type ExportTarget = { types: string; default: string }

type Unit = {
	dir: string
	// dist path (without extension) -> source file, e.g. `domains/insights`.
	entries: Record<string, string>
	exports: Record<string, ExportTarget | string>
	manifest: SourceManifest
	// Paths (relative to `dir`) shipped besides dist/ and package.json.
	ship: string[]
	bin?: Record<string, string>
}

const distExport = (name: string): ExportTarget => ({
	types: `./dist/${name}.d.ts`,
	default: `./dist/${name}.js`,
})

type Published = {
	versions: string[]
	latest: string | null
	hash: string | null
}

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const onlyArg = args[args.indexOf('--only') + 1]
const only =
	args.includes('--only') && onlyArg ? new Set(onlyArg.split(',')) : null
const packArg = args[args.indexOf('--pack') + 1]
const packDir = args.includes('--pack') && packArg ? resolve(packArg) : null

const readManifest = (dir: string): SourceManifest =>
	JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as SourceManifest

const sourceEntry = (manifest: SourceManifest): string => {
	const entry = manifest.exports['.']
	if (!entry) throw new Error(`${manifest.name} has no "." export`)
	return entry
}

const units = (): Unit[] => {
	const core = join(ROOT, 'packages/core')
	const coreManifest = readManifest(core)
	const tap = join(ROOT, 'packages/tap')
	const tapManifest = readManifest(tap)
	const list: Unit[] = [
		{
			dir: core,
			entries: { index: sourceEntry(coreManifest) },
			exports: { '.': distExport('index'), './package.json': './package.json' },
			manifest: coreManifest,
			ship: ['README.md'],
		},
		{
			dir: tap,
			entries: {
				codegen: 'src/codegen/index.ts',
				vite: 'src/vite.ts',
				cli: 'src/cli.ts',
			},
			exports: {
				'./codegen': distExport('codegen'),
				'./vite': distExport('vite'),
				'./package.json': './package.json',
			},
			manifest: tapManifest,
			ship: ['README.md'],
			bin: { 'tap-sdk': './dist/cli.js' },
		},
	]
	for (const name of readdirSync(join(ROOT, 'sites')).sort()) {
		const dir = join(ROOT, 'sites', name)
		const manifest = readManifest(dir)
		if (manifest.publishConfig?.registry !== REGISTRY) continue
		list.push({
			dir,
			entries: {
				runtime: 'runtime.ts',
				discovery: 'gen/discovery.ts',
				execute: 'gen/execute.ts',
			},
			exports: {
				'./manifest.json': './gen/manifest.json',
				'./runtime': distExport('runtime'),
				'./discovery': distExport('discovery'),
				'./execute': distExport('execute'),
				'./package.json': './package.json',
			},
			manifest,
			ship: ['gen/manifest.json', 'README.md'],
		})
	}
	return list
}

const published = async (name: string): Promise<Published> => {
	const proc = Bun.spawn([process.execPath, 'info', name, '--json'], {
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const out = await new Response(proc.stdout).text()
	const err = await new Response(proc.stderr).text()
	if ((await proc.exited) !== 0) {
		if (/404|does not exist/.test(out + err))
			return { versions: [], latest: null, hash: null }
		throw new Error(`bun info ${name} failed: ${(err || out).trim()}`)
	}
	const info = JSON.parse(out) as {
		version?: string
		versions?: string[]
		tapContentHash?: string
	}
	return {
		versions: info.versions ?? [],
		latest: info.version ?? null,
		hash: info.tapContentHash ?? null,
	}
}

const bumpPatch = (version: string): string => {
	const [major, minor, patch] = version.split('.').map(Number)
	return `${major}.${minor}.${(patch ?? 0) + 1}`
}

const nextVersion = (source: string, versions: string[]): string => {
	const highest = [...versions].sort(Bun.semver.order).at(-1)
	if (!highest || Bun.semver.order(source, highest) > 0) return source
	return bumpPatch(highest)
}

const filesOf = (dir: string): string[] =>
	readdirSync(dir, { recursive: true })
		.map(String)
		.filter((path) => statSync(join(dir, path)).isFile())
		.sort()

const contentHash = (
	stage: string,
	dependencies: Record<string, string>,
	exports: Unit['exports'],
): string => {
	const hasher = new Bun.CryptoHasher('sha256')
	// package.json is rewritten per version; the parts consumers resolve
	// through count as content.
	hasher.update(JSON.stringify({ dependencies, exports }))
	for (const path of filesOf(stage)) {
		if (path === 'package.json') continue
		hasher.update(`\0${path}\0`)
		hasher.update(readFileSync(join(stage, path)))
	}
	return hasher.digest('hex')
}

const pinWorkspace = (
	deps: Record<string, string>,
	versions: Map<string, string>,
): Record<string, string> =>
	Object.fromEntries(
		Object.entries(deps).map(([name, range]) => {
			if (!range.startsWith('workspace:')) return [name, range]
			const version = versions.get(name)
			if (!version)
				throw new Error(`${name} must be published before its dependents`)
			return [name, version]
		}),
	)

const buildDist = async (unit: Unit): Promise<void> => {
	// Ensure site `gen/` artifacts exist on a cold checkout before bundling.
	await ensureSiteBuilt(unit.dir, { quiet: true })
	await build({
		config: false,
		cwd: unit.dir,
		entry: unit.entries,
		format: ['esm'],
		platform: 'neutral',
		// tsrs is the repo's only compiler (no `typescript` package).
		dts: { generator: 'tsrs' } as never,
		// Site runtimes may use Node builtins (meta-graph: node:crypto).
		deps: { neverBundle: [/^node:/] },
		outDir: 'dist',
		clean: true,
		logLevel: 'warn',
	})
}

const stageUnit = (unit: Unit, versions: Map<string, string>) => {
	const stage = mkdtempSync(join(tmpdir(), 'tap-publish-'))
	cpSync(join(unit.dir, 'dist'), join(stage, 'dist'), { recursive: true })
	for (const path of unit.ship) {
		mkdirSync(dirname(join(stage, path)), { recursive: true })
		cpSync(join(unit.dir, path), join(stage, path), { recursive: true })
	}
	const dependencies = pinWorkspace(unit.manifest.dependencies ?? {}, versions)
	return {
		stage,
		dependencies,
		hash: contentHash(stage, dependencies, unit.exports),
	}
}

const writeStagedManifest = (
	stage: string,
	unit: Unit,
	version: string,
	dependencies: Record<string, string>,
	hash: string,
) => {
	const manifest = {
		name: unit.manifest.name,
		version,
		...(unit.manifest.description && {
			description: unit.manifest.description,
		}),
		type: 'module',
		sideEffects: false,
		exports: unit.exports,
		...(unit.bin ? { bin: unit.bin } : {}),
		dependencies,
		publishConfig: { access: 'public', registry: REGISTRY },
		repository: {
			type: 'git',
			url: 'git+https://github.com/growsight/tap.git',
			directory: relative(ROOT, unit.dir),
		},
		tapContentHash: hash,
	}
	writeFileSync(
		join(stage, 'package.json'),
		`${JSON.stringify(manifest, null, '\t')}\n`,
	)
}

const publish = async (stage: string): Promise<void> => {
	const cmd = [
		process.execPath,
		'publish',
		'--access',
		'public',
		...(dryRun ? ['--dry-run'] : []),
	]
	const proc = Bun.spawn(cmd, { cwd: stage, stdout: 'pipe', stderr: 'pipe' })
	const out = await new Response(proc.stdout).text()
	const err = await new Response(proc.stderr).text()
	if ((await proc.exited) !== 0)
		throw new Error(`bun publish failed in ${stage}: ${(err || out).trim()}`)
}

const git = async (...gitArgs: string[]) => {
	const proc = Bun.spawn(['git', ...gitArgs], {
		cwd: ROOT,
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const out = (await new Response(proc.stdout).text()).trim()
	const err = (await new Response(proc.stderr).text()).trim()
	if ((await proc.exited) !== 0)
		throw new Error(`git ${gitArgs.join(' ')} failed: ${err || out}`)
	return out
}

// Only the tip of main publishes: a re-run of an old workflow run (or a
// local branch) would otherwise ship stale content as a higher patch, which
// then becomes `latest`. A dirty tree is content nobody reviewed.
const assertPublishingMainTip = async () => {
	// The runner pool's egress drops TLS now and then; the guard still
	// fails closed after the last attempt.
	for (let attempt = 1; ; attempt += 1) {
		try {
			await git('fetch', '--quiet', 'origin', 'main')
			break
		} catch (error) {
			if (attempt === 4) throw error
			await Bun.sleep(attempt * 5_000)
		}
	}
	const head = await git('rev-parse', 'HEAD')
	const tip = await git('rev-parse', 'FETCH_HEAD')
	if (head !== tip) {
		throw new Error(`refusing to publish ${head}: origin/main is at ${tip}`)
	}
	if ((await git('status', '--porcelain')) !== '') {
		throw new Error(
			'refusing to publish a working tree with uncommitted changes',
		)
	}
}

/** Writes the staged package's tarball to `dir` (`--pack`). */
const pack = async (stage: string, dir: string): Promise<string> => {
	const proc = Bun.spawn(
		[process.execPath, 'pm', 'pack', '--quiet', '--destination', dir],
		{ cwd: stage, stdout: 'pipe', stderr: 'pipe' },
	)
	const out = (await new Response(proc.stdout).text()).trim()
	const err = (await new Response(proc.stderr).text()).trim()
	if ((await proc.exited) !== 0)
		throw new Error(`bun pm pack failed in ${stage}: ${err || out}`)
	return out.split('\n').at(-1)!
}

const selected = (name: string) => !only || name === CORE_PKG || only.has(name)

if (packDir) {
	mkdirSync(packDir, { recursive: true })
	const versions = new Map<string, string>()
	const report: string[] = []
	for (const unit of units()) {
		const name = unit.manifest.name
		if (!selected(name)) continue
		await buildDist(unit)
		const version = unit.manifest.version
		versions.set(name, version)
		const { stage, dependencies, hash } = stageUnit(unit, versions)
		try {
			writeStagedManifest(stage, unit, version, dependencies, hash)
			const file = await pack(stage, packDir)
			report.push(`${name}@${version} ${hash} ${file}`)
		} finally {
			rmSync(stage, { recursive: true, force: true })
		}
	}
	console.log(report.join('\n'))
	process.exit(0)
}

if (!dryRun) await assertPublishingMainTip()

const versions = new Map<string, string>()
const report: string[] = []
for (const unit of units()) {
	const name = unit.manifest.name
	await buildDist(unit)
	const remote = await published(name)
	const { stage, dependencies, hash } = stageUnit(unit, versions)
	try {
		if (remote.latest && remote.hash === hash) {
			versions.set(name, remote.latest)
			report.push(`= ${name}@${remote.latest} (unchanged)`)
			continue
		}
		const version = nextVersion(unit.manifest.version, remote.versions)
		versions.set(name, version)
		if (!selected(name)) {
			report.push(`- ${name}@${version} (skipped by --only)`)
			continue
		}
		writeStagedManifest(stage, unit, version, dependencies, hash)
		await publish(stage)
		report.push(
			`${dryRun ? '~' : '+'} ${name}@${version}${dryRun ? ' (dry run)' : ''}`,
		)
	} finally {
		rmSync(stage, { recursive: true, force: true })
	}
}
console.log(report.join('\n'))
