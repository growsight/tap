// Offline, deterministic, concurrency-safe site builder (P-0007 §3.5, P-0009 §5.8).
// Computes a directory-based build fingerprint over the site directory tree
// (excluding gen, dist, node_modules, scripts, test, staging dirs, and
// contract-baseline.json) plus the compiler/core fingerprint and ABI versions;
// skips work when fresh, or compiles into a staging directory and atomically
// publishes `gen/` under an inter-process lock.
import {
	COMPACT_CODEC_VERSION,
	DISCOVERY_ABI_VERSION,
	EXECUTE_ABI_VERSION,
} from '@celados/tap-core'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import {
	existsSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'

import { BASELINE_FILENAME } from './baseline.ts'
import { BUILD_STAMP_FILENAME, GENERATED_SITE_FILES } from './emit.ts'
import { generateSiteFromDir, type GenerateSiteResult } from './runner.ts'

export type EnsureSiteOptions = {
	readonly force?: boolean
	readonly quiet?: boolean
}

export type EnsureSiteResult = {
	readonly siteDir: string
	readonly rebuilt: boolean
	readonly skipped: boolean
	readonly inputHash: string
	readonly generated?: GenerateSiteResult
}

let cachedCompilerFingerprint: string | undefined

const EXCLUDED_SITE_DIRS = new Set([
	'gen',
	'dist',
	'node_modules',
	'scripts',
	'test',
	'.git',
])

const EXCLUDED_SITE_ROOT_FILES = new Set([BASELINE_FILENAME])

function hashFilesInTree(
	root: string,
	hasher: ReturnType<typeof createHash>,
	prefix: string,
	options?: {
		readonly excludeDirs?: ReadonlySet<string>
		readonly excludeRootFiles?: ReadonlySet<string>
	},
): void {
	if (!existsSync(root)) return
	const files: string[] = []
	const brokenLinks: Array<{ readonly path: string; readonly target: string }> =
		[]
	const visitedDirs = new Set<string>()
	try {
		visitedDirs.add(realpathSync(root))
	} catch {
		return
	}

	const isExcludedDir = (name: string) =>
		options?.excludeDirs?.has(name) === true || name.startsWith('.gen-tmp-')

	const walk = (dir: string, isRoot: boolean) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name)
			if (entry.isDirectory()) {
				if (isExcludedDir(entry.name)) continue
				let real: string
				try {
					real = realpathSync(full)
				} catch {
					continue
				}
				if (visitedDirs.has(real)) continue
				visitedDirs.add(real)
				walk(full, false)
			} else if (entry.isFile()) {
				if (isRoot && options?.excludeRootFiles?.has(entry.name)) continue
				files.push(full)
			} else if (entry.isSymbolicLink()) {
				let targetStat: ReturnType<typeof statSync>
				let real: string
				try {
					targetStat = statSync(full)
					real = realpathSync(full)
				} catch {
					// Broken symlink or ELOOP cycle: record link target deterministically
					// without crashing so editing or fixing the symlink invalidates cache.
					let rawTarget = ''
					try {
						rawTarget = readlinkSync(full)
					} catch {
						rawTarget = ''
					}
					brokenLinks.push({ path: full, target: rawTarget })
					continue
				}
				if (targetStat.isDirectory()) {
					if (isExcludedDir(entry.name)) continue
					if (visitedDirs.has(real)) continue
					visitedDirs.add(real)
					walk(full, false)
				} else if (targetStat.isFile()) {
					if (isRoot && options?.excludeRootFiles?.has(entry.name)) continue
					files.push(full)
				}
			}
		}
	}
	walk(root, true)
	files.sort()
	for (const file of files) {
		hasher.update(`${prefix}:${relative(root, file)}\0`)
		hasher.update(readFileSync(file))
		hasher.update('\0')
	}
	brokenLinks.sort((a, b) => a.path.localeCompare(b.path))
	for (const link of brokenLinks) {
		hasher.update(`${prefix}:symlink:${relative(root, link.path)}\0`)
		hasher.update(link.target)
		hasher.update('\0')
	}
}

export function computeCompilerFingerprint(): string {
	if (cachedCompilerFingerprint) return cachedCompilerFingerprint
	const hasher = createHash('sha256')
	hasher.update(
		`abi:${DISCOVERY_ABI_VERSION}:${EXECUTE_ABI_VERSION}:${COMPACT_CODEC_VERSION}\0`,
	)
	const codegenSrc = resolve(import.meta.dir)
	hashFilesInTree(codegenSrc, hasher, 'codegen')
	const coreSrc = resolve(import.meta.dir, '../../core/src')
	hashFilesInTree(join(coreSrc, 'contract'), hasher, 'core-contract')
	for (const file of ['auth.ts', 'manifest.ts', 'runtime.ts', 'shape.ts']) {
		const full = join(coreSrc, file)
		if (existsSync(full)) {
			hasher.update(`core-${file}\0`)
			hasher.update(readFileSync(full))
			hasher.update('\0')
		}
	}
	cachedCompilerFingerprint = hasher.digest('hex').slice(0, 24)
	return cachedCompilerFingerprint
}

export function computeSiteInputHash(siteDir: string): string {
	const absDir = resolve(siteDir)
	const hasher = createHash('sha256')
	hasher.update(`compiler:${computeCompilerFingerprint()}\0`)
	hashFilesInTree(absDir, hasher, 'site', {
		excludeDirs: EXCLUDED_SITE_DIRS,
		excludeRootFiles: EXCLUDED_SITE_ROOT_FILES,
	})
	return hasher.digest('hex').slice(0, 24)
}

function isBuildFresh(absDir: string, expectedInputHash: string): boolean {
	const genDir = join(absDir, 'gen')
	const stampPath = join(genDir, BUILD_STAMP_FILENAME)
	if (!existsSync(stampPath)) return false
	for (const name of GENERATED_SITE_FILES) {
		if (!existsSync(join(genDir, name))) return false
	}
	try {
		const parsed = JSON.parse(readFileSync(stampPath, 'utf8')) as {
			inputHash?: unknown
		}
		if (parsed.inputHash !== expectedInputHash) return false
		const manifest = JSON.parse(
			readFileSync(join(genDir, 'manifest.json'), 'utf8'),
		) as { contentHash?: unknown }
		if (
			typeof manifest.contentHash !== 'string' ||
			manifest.contentHash.length < 16
		) {
			return false
		}
		const bundleDir = join(genDir, 'bundles', manifest.contentHash.slice(0, 16))
		return (
			existsSync(join(bundleDir, 'discovery-catalog.json')) &&
			existsSync(join(bundleDir, 'manifest.json'))
		)
	} catch {
		return false
	}
}

const inProcessLocks = new Map<string, Promise<unknown>>()

async function withSiteBuildLock<T>(
	absDir: string,
	run: () => Promise<T>,
): Promise<T> {
	const prev = inProcessLocks.get(absDir) ?? Promise.resolve()
	let release!: () => void
	const next = new Promise<void>((r) => {
		release = r
	})
	const tail = prev.then(() => next)
	inProcessLocks.set(absDir, tail)

	await prev
	const lockKey = createHash('sha256').update(absDir).digest('hex').slice(0, 16)
	const lockPath = join(tmpdir(), `tap-site-build-${lockKey}.lock.db`)
	const lock = new Database(lockPath, { create: true })
	try {
		lock.run('PRAGMA busy_timeout = 30000')
		lock.run('BEGIN IMMEDIATE')
		try {
			const value = await run()
			lock.run('COMMIT')
			return value
		} catch (error) {
			try {
				lock.run('ROLLBACK')
			} catch {
				// Ignore rollback error if transaction is already closed.
			}
			throw error
		}
	} finally {
		lock.close()
		release()
		if (inProcessLocks.get(absDir) === tail) inProcessLocks.delete(absDir)
	}
}

/**
 * Ensures a site source directory's `gen/` artifacts exist and match its
 * current source inputs. No-op for prebuilt packages (directories without
 * `site.ts`). Safe under concurrent callers within and across processes.
 */
export async function ensureSiteBuilt(
	siteDir: string,
	options?: EnsureSiteOptions,
): Promise<EnsureSiteResult> {
	const absDir = resolve(siteDir)
	if (!existsSync(join(absDir, 'site.ts'))) {
		return {
			siteDir: absDir,
			rebuilt: false,
			skipped: true,
			inputHash: '',
		}
	}

	const inputHash = computeSiteInputHash(absDir)
	if (!options?.force && isBuildFresh(absDir, inputHash)) {
		return {
			siteDir: absDir,
			rebuilt: false,
			skipped: false,
			inputHash,
		}
	}

	return withSiteBuildLock(absDir, async () => {
		const latestHash = computeSiteInputHash(absDir)
		if (!options?.force && isBuildFresh(absDir, latestHash)) {
			return {
				siteDir: absDir,
				rebuilt: false,
				skipped: false,
				inputHash: latestHash,
			}
		}
		const generated = await generateSiteFromDir(absDir, {
			inputHash: latestHash,
			quiet: options?.quiet ?? true,
		})
		return {
			siteDir: absDir,
			rebuilt: true,
			skipped: false,
			inputHash: latestHash,
			generated,
		}
	})
}

/** Ensures every site checkout under `sitesRoot` has up-to-date `gen/` artifacts. */
export async function ensureAllSitesBuilt(
	sitesRoot: string,
	options?: EnsureSiteOptions,
): Promise<EnsureSiteResult[]> {
	const root = resolve(sitesRoot)
	const dirs = readdirSync(root, { withFileTypes: true })
		.filter((d) => d.isDirectory() && existsSync(join(root, d.name, 'site.ts')))
		.map((d) => join(root, d.name))
		.sort()
	const results: EnsureSiteResult[] = []
	for (const dir of dirs) {
		results.push(await ensureSiteBuilt(dir, options))
	}
	return results
}
