import { type Redactor, TapError } from '@celados/tap-core'
import { randomUUID } from 'node:crypto'
import {
	accessSync,
	closeSync,
	existsSync,
	fstatSync,
	constants as fsConstants,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from 'node:fs'
import {
	basename,
	dirname,
	isAbsolute,
	join,
	parse,
	relative,
	resolve,
	sep,
} from 'node:path'

import type { TapPaths } from './paths.ts'

const MAX_SYMLINK_HOPS = 40
const COPY_CHUNK_BYTES = 256 * 1024
const CASE_INSENSITIVE_FS =
	process.platform === 'darwin' || process.platform === 'win32'

function writeAllSync(fd: number, data: Uint8Array): void {
	let offset = 0
	while (offset < data.byteLength) {
		offset += writeSync(fd, data, offset, data.byteLength - offset)
	}
}

/**
 * Streams bytes from `srcFd` (offset 0) through `redactor.redactBytes` with a
 * sliding overlap window so secrets spanning chunk boundaries are still
 * redacted. Writes to `destFd` when provided and reports bytes + mutation.
 */
function streamCopyWithRedactor(
	srcFd: number,
	destFd: number | undefined,
	redactor: Redactor,
): { bytes: number; mutated: boolean } {
	const maxSecret = redactor.maxSecretBytes
	const overlap = maxSecret > 1 ? maxSecret - 1 : 0
	const chunkSize = Math.max(COPY_CHUNK_BYTES, overlap * 2)
	const readBuf = new Uint8Array(chunkSize)
	let pos = 0
	let carry: Uint8Array = new Uint8Array(0)
	let totalBytes = 0
	let mutated = false

	const emit = (chunk: Uint8Array) => {
		if (chunk.byteLength === 0) return
		if (destFd !== undefined) writeAllSync(destFd, chunk)
		totalBytes += chunk.byteLength
	}

	for (;;) {
		const read = readSync(srcFd, readBuf, 0, chunkSize, pos)
		pos += read
		if (read === 0) {
			if (carry.byteLength > 0) {
				const out = maxSecret > 0 ? redactor.redactBytes(carry) : carry
				if (out !== carry) mutated = true
				emit(out)
			}
			break
		}
		const fresh = readBuf.subarray(0, read)
		if (maxSecret === 0) {
			emit(fresh)
			continue
		}
		let window: Uint8Array
		if (carry.byteLength > 0) {
			window = new Uint8Array(carry.byteLength + fresh.byteLength)
			window.set(carry, 0)
			window.set(fresh, carry.byteLength)
		} else {
			window = fresh
		}
		const out = redactor.redactBytes(window)
		if (out !== window) mutated = true
		if (overlap > 0 && out.byteLength > overlap) {
			const split = out.byteLength - overlap
			emit(out.subarray(0, split))
			carry = out.slice(split)
		} else if (overlap > 0) {
			carry = out.slice()
		} else {
			emit(out)
		}
	}

	return { bytes: totalBytes, mutated }
}

function statIdentity(stat: {
	dev: number | bigint
	ino: number | bigint
}): string {
	return `${String(stat.dev)}:${String(stat.ino)}`
}

function normalizeForBoundaryCompare(p: string): string {
	const resolved = resolve(p)
	return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved
}

function isInside(parent: string, child: string): boolean {
	const rel = relative(
		normalizeForBoundaryCompare(parent),
		normalizeForBoundaryCompare(child),
	)
	return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function isSamePath(a: string, b: string): boolean {
	return normalizeForBoundaryCompare(a) === normalizeForBoundaryCompare(b)
}

function canonicalRealpath(p: string): string {
	return typeof realpathSync.native === 'function'
		? realpathSync.native(p)
		: realpathSync(p)
}

function splitPathFromRoot(absPath: string): {
	root: string
	segments: string[]
} {
	const normalized = resolve(absPath)
	const { root } = parse(normalized)
	const rest = normalized.slice(root.length)
	const segments = rest.length > 0 ? rest.split(sep).filter(Boolean) : []
	return { root, segments }
}

type ResolvedPathInfo = {
	path: string
	identities: Set<string>
}

/**
 * Resolve a target path segment-by-segment using `lstatSync` + `readlinkSync` + `realpathSync.native`,
 * following symlinks even when their ultimate target does not exist yet (dangling symlinks).
 * Collects `(dev, ino)` filesystem identities of every existing segment traversed so boundary checks
 * remain immune to case-insensitive filesystem aliases (e.g. `.TAP` vs `.tap` on macOS APFS).
 */
function resolvePathThroughSymlinks(targetPath: string): ResolvedPathInfo {
	let { root: current, segments } = splitPathFromRoot(targetPath)
	const identities = new Set<string>()
	let hops = 0

	try {
		identities.add(statIdentity(lstatSync(current)))
	} catch {
		// Root stat unavailable
	}

	while (segments.length > 0) {
		const seg = segments.shift()!
		if (seg === '' || seg === '.') continue
		if (seg === '..') {
			current = dirname(current)
			continue
		}
		const next = join(current, seg)
		let stat: ReturnType<typeof lstatSync>
		try {
			stat = lstatSync(next)
		} catch (err) {
			const code = (err as { code?: string }).code
			if (code === 'ENOENT' || code === 'ENOTDIR') {
				return {
					path: segments.length > 0 ? resolve(next, ...segments) : next,
					identities,
				}
			}
			throw err
		}

		identities.add(statIdentity(stat))

		if (stat.isSymbolicLink()) {
			hops++
			if (hops > MAX_SYMLINK_HOPS) {
				throw new TapError({
					kind: 'PathDenied',
					message: `Too many symlink hops while resolving "${targetPath}".`,
					suggestions: [
						'Use a direct file path inside the current working directory.',
					],
				})
			}
			const linkTarget = readlinkSync(next)
			const resolvedLink = isAbsolute(linkTarget)
				? resolve(linkTarget)
				: resolve(current, linkTarget)
			const expanded = splitPathFromRoot(resolvedLink)
			current = expanded.root
			segments = [...expanded.segments, ...segments]
			continue
		}

		try {
			current = canonicalRealpath(next)
		} catch {
			current = next
		}
	}

	return { path: current, identities }
}

function tryStatIdentity(targetPath: string): string | undefined {
	try {
		return statIdentity(lstatSync(targetPath))
	} catch {
		return undefined
	}
}

type FsReadOptions =
	| BufferEncoding
	| {
			encoding?: BufferEncoding | null
	  }

type FsWriteOptions =
	| BufferEncoding
	| {
			encoding?: BufferEncoding | null
			mode?: number
			/** Create missing parent directories (inside the root) first. */
			parents?: boolean
	  }

type GuardedDirent = {
	name: string
	isFile: boolean
	isDirectory: boolean
	isSymbolicLink: boolean
}

type GuardedStat = {
	size: number
	mode: number
	atimeMs: number
	mtimeMs: number
	ctimeMs: number
	birthtimeMs: number
	isFile: boolean
	isDirectory: boolean
	isSymbolicLink: boolean
}

export type FsGuard = {
	readonly root: string
	readonly writtenFiles: readonly string[]
	/**
	 * The absolute path `rawPath` names, once it is known to stay inside the
	 * root (symlinks followed; `PATH_DENIED` otherwise). Opens nothing.
	 */
	resolve: (rawPath: string, opName: string) => string
	/**
	 * Like `resolve` (same boundary check through the final target), but the
	 * path the caller named: parent directories canonical, a symlink leaf kept
	 * as the link, so a handle on `link.txt` removes the link, not its target.
	 */
	locate: (rawPath: string, opName: string) => string
	readFileSync: (
		filePath: string,
		options?: FsReadOptions,
	) => string | Uint8Array
	/** Returns the bytes written to disk: after redaction, not as passed. */
	writeFileSync: (
		filePath: string,
		data: string | Uint8Array,
		options?: FsWriteOptions,
	) => number
	/**
	 * Copies `srcPath` to `destPath` directly on disk in bounded chunks,
	 * passing bytes through `redactor` without loading the file into the guest
	 * VM. Safe when `srcPath` and `destPath` refer to the same file.
	 */
	copyFileSync: (
		srcPath: string,
		destPath: string,
		options?: { mode?: number; parents?: boolean },
	) => number
	/** Returns the bytes appended to disk: after redaction, not as passed. */
	appendFileSync: (
		filePath: string,
		data: string | Uint8Array,
		options?: FsWriteOptions,
	) => number
	existsSync: (filePath: string) => boolean
	readdirSync: (
		dirPath: string,
		options?: { withFileTypes?: boolean },
	) => string[] | GuardedDirent[]
	mkdirSync: (
		dirPath: string,
		options?: { recursive?: boolean },
	) => string | undefined
	statSync: (filePath: string) => GuardedStat
	unlinkSync: (filePath: string) => void
	rmSync: (
		targetPath: string,
		options?: { recursive?: boolean; force?: boolean },
	) => void
	accessSync: (filePath: string) => void
}

function extractEncoding(
	options?: FsReadOptions | FsWriteOptions,
): BufferEncoding | undefined {
	if (typeof options === 'string') return options
	if (options && typeof options === 'object' && options.encoding) {
		return options.encoding
	}
	return undefined
}

type FsMutationHook = <T>(
	op: 'file.write' | 'file.append' | 'file.mkdir' | 'file.rm',
	relativePath: string,
	execute: () => T,
) => T

export function createFsGuard(options: {
	cwd: string
	paths: TapPaths
	redactor: Redactor
	wrapMutation?: FsMutationHook
}): FsGuard {
	const realRoot = canonicalRealpath(options.cwd)
	const rootIdentity = tryStatIdentity(realRoot)

	// tap's home and the active tap.config.ts (wherever TAP_CONFIG puts it):
	// the config is executable code that names every credential reference.
	const blockedRawPaths = [options.paths.homeDir, options.paths.configPath]
	const blockedRoots = blockedRawPaths.map(
		(p) => resolvePathThroughSymlinks(p).path,
	)
	const blockedIdentities = new Set<string>()
	for (const blockedPath of blockedRoots) {
		const id = tryStatIdentity(blockedPath)
		if (id) blockedIdentities.add(id)
	}

	const writtenFiles: string[] = []

	function refreshBlockedIdentities(): void {
		for (const blockedPath of blockedRoots) {
			const id = tryStatIdentity(blockedPath)
			if (id) blockedIdentities.add(id)
		}
	}

	function assertBoundary(
		rawPath: string,
		resolvedTarget: string,
		opName: string,
		visitedIdentities?: ReadonlySet<string>,
	): void {
		refreshBlockedIdentities()

		if (!isInside(realRoot, resolvedTarget)) {
			throw new TapError({
				kind: 'PathDenied',
				message: `${opName}("${rawPath}") escapes the working directory root (${realRoot}).`,
				suggestions: [
					'Use a relative path inside the current working directory.',
				],
			})
		}

		if (visitedIdentities) {
			for (const id of visitedIdentities) {
				if (blockedIdentities.has(id)) {
					throw new TapError({
						kind: 'PathDenied',
						message: `${opName}("${rawPath}") targets a protected tap directory or active config file.`,
						suggestions: [
							'Use a normal path inside the current working directory instead.',
						],
					})
				}
			}
		}

		const targetId = tryStatIdentity(resolvedTarget)
		if (targetId && blockedIdentities.has(targetId)) {
			throw new TapError({
				kind: 'PathDenied',
				message: `${opName}("${rawPath}") targets a protected tap directory or active config file.`,
				suggestions: [
					'Use a normal path inside the current working directory instead.',
				],
			})
		}

		for (const blocked of blockedRoots) {
			if (
				isInside(blocked, resolvedTarget) ||
				isSamePath(resolvedTarget, blocked)
			) {
				throw new TapError({
					kind: 'PathDenied',
					message: `${opName}("${rawPath}") targets a protected tap directory or active config file.`,
					suggestions: [
						'Use a normal path inside the current working directory instead.',
					],
				})
			}
		}
	}

	function toCandidate(rawPath: string, opName: string): string {
		if (!rawPath || typeof rawPath !== 'string') {
			throw new TapError({
				kind: 'InvalidParams',
				message: `${opName}() requires a non-empty file path string.`,
			})
		}
		return isAbsolute(rawPath) ? resolve(rawPath) : resolve(realRoot, rawPath)
	}

	function guardPath(rawPath: string, opName: string): string {
		const candidate = toCandidate(rawPath, opName)
		const resolvedInfo = resolvePathThroughSymlinks(candidate)
		assertBoundary(rawPath, resolvedInfo.path, opName, resolvedInfo.identities)
		return resolvedInfo.path
	}

	function locatePath(rawPath: string, opName: string): string {
		const followed = guardPath(rawPath, opName)
		const candidate = toCandidate(rawPath, opName)
		const leaf = join(
			resolvePathThroughSymlinks(dirname(candidate)).path,
			basename(candidate),
		)
		return isInside(realRoot, leaf) ? leaf : followed
	}

	function guardPathNoFollowLeaf(rawPath: string, opName: string): string {
		const candidate = toCandidate(rawPath, opName)
		const parentInfo = resolvePathThroughSymlinks(dirname(candidate))
		assertBoundary(rawPath, parentInfo.path, opName, parentInfo.identities)

		let finalTarget = join(parentInfo.path, basename(candidate))
		const leafId = tryStatIdentity(finalTarget)
		if (leafId) {
			try {
				const leafStat = lstatSync(finalTarget)
				if (!leafStat.isSymbolicLink()) {
					finalTarget = canonicalRealpath(finalTarget)
				}
			} catch {
				// Keep joined path
			}
		}

		if (
			isSamePath(finalTarget, realRoot) ||
			(rootIdentity !== undefined && leafId === rootIdentity)
		) {
			throw new TapError({
				kind: 'PathDenied',
				message: `${opName}("${rawPath}") cannot remove the working directory root.`,
			})
		}

		const combinedIds = new Set(parentInfo.identities)
		if (leafId) combinedIds.add(leafId)
		assertBoundary(rawPath, finalTarget, opName, combinedIds)

		for (const blocked of blockedRoots) {
			const canonicalBlocked = resolvePathThroughSymlinks(blocked).path
			if (isInside(finalTarget, canonicalBlocked)) {
				throw new TapError({
					kind: 'PathDenied',
					message: `${opName}("${rawPath}") would affect a protected tap directory or active config file.`,
				})
			}
		}
		return finalTarget
	}

	function prepareWritePayload(
		data: string | Uint8Array,
		encoding?: BufferEncoding,
	): string | Uint8Array {
		if (data instanceof Uint8Array) {
			return options.redactor.redactBytes(data)
		}
		const text = options.redactor.redactString(String(data))
		if (encoding && encoding !== 'utf8' && encoding !== 'utf-8') {
			return Buffer.from(text, encoding)
		}
		return text
	}

	const runMutation = <T>(
		op: 'file.write' | 'file.append' | 'file.mkdir' | 'file.rm',
		targetPath: string,
		execute: () => T,
	): T => {
		const rel = relative(realRoot, targetPath) || '.'
		return options.wrapMutation
			? options.wrapMutation(op, rel, execute)
			: execute()
	}

	function writeWithFlags(
		rawPath: string,
		data: string | Uint8Array,
		opName: string,
		effectOp: 'file.write' | 'file.append',
		flags: number,
		writeOpts?: FsWriteOptions,
	): number {
		const safePath = guardPath(rawPath, opName)
		const parentDir = dirname(safePath)
		if (
			typeof writeOpts === 'object' &&
			writeOpts?.parents &&
			!existsSync(parentDir)
		)
			mkdirSync(parentDir, { recursive: true })
		let realParent: string
		try {
			realParent = canonicalRealpath(parentDir)
		} catch (err) {
			const code = (err as { code?: string }).code
			if (code === 'ENOENT') {
				throw new TapError({
					kind: 'InvalidParams',
					message: `${opName}("${rawPath}"): parent directory does not exist.`,
					data: { path: rawPath },
				})
			}
			throw err
		}
		const finalPath = join(realParent, basename(safePath))
		assertBoundary(rawPath, finalPath, opName)

		const encoding = extractEncoding(writeOpts)
		const payload = prepareWritePayload(data, encoding)
		const mode =
			typeof writeOpts === 'object' && writeOpts?.mode !== undefined
				? writeOpts.mode
				: 0o600

		runMutation(effectOp, finalPath, () => {
			let fd: number
			try {
				fd = openSync(finalPath, flags, mode)
			} catch (err) {
				const code = (err as { code?: string }).code
				if (code === 'ELOOP') {
					throw new TapError({
						kind: 'PathDenied',
						message: `${opName}("${rawPath}") refused to follow a symlink at open time.`,
					})
				}
				throw err
			}
			try {
				if (typeof payload === 'string') {
					writeFileSync(fd, payload, 'utf8')
				} else {
					writeFileSync(fd, payload)
				}
			} finally {
				closeSync(fd)
			}
		})
		// Deduplicated, most recent write last (download saves report `at(-1)`).
		const previous = writtenFiles.indexOf(finalPath)
		if (previous !== -1) writtenFiles.splice(previous, 1)
		writtenFiles.push(finalPath)
		return typeof payload === 'string'
			? Buffer.byteLength(payload, 'utf8')
			: payload.byteLength
	}

	return {
		root: realRoot,
		get writtenFiles(): readonly string[] {
			return writtenFiles
		},
		resolve: guardPath,
		locate: locatePath,

		readFileSync(
			filePath: string,
			readOpts?: FsReadOptions,
		): string | Uint8Array {
			const safePath = guardPath(filePath, 'file.read')
			let fd: number
			try {
				fd = openSync(safePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
			} catch (err) {
				const code = (err as { code?: string }).code
				if (code === 'ENOENT') {
					throw new TapError({
						kind: 'InvalidParams',
						message: `File not found: ${filePath}`,
					})
				}
				if (code === 'ELOOP') {
					throw new TapError({
						kind: 'PathDenied',
						message: `file("${filePath}").read() refused to follow a symlink at open time.`,
					})
				}
				throw err
			}
			try {
				const encoding = extractEncoding(readOpts)
				if (encoding) {
					return readFileSync(fd, encoding)
				}
				return new Uint8Array(readFileSync(fd))
			} finally {
				closeSync(fd)
			}
		},

		writeFileSync(
			filePath: string,
			data: string | Uint8Array,
			writeOpts?: FsWriteOptions,
		): number {
			const flags =
				fsConstants.O_WRONLY |
				fsConstants.O_CREAT |
				fsConstants.O_TRUNC |
				fsConstants.O_NOFOLLOW
			return writeWithFlags(
				filePath,
				data,
				'file.write',
				'file.write',
				flags,
				writeOpts,
			)
		},

		copyFileSync(
			srcPath: string,
			destPath: string,
			copyOpts?: { mode?: number; parents?: boolean },
		): number {
			const safeSrc = guardPath(srcPath, 'file.write')
			let srcFd: number
			try {
				srcFd = openSync(safeSrc, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
			} catch (err) {
				const code = (err as { code?: string }).code
				if (code === 'ENOENT') {
					throw new TapError({
						kind: 'InvalidParams',
						message: `File not found: ${srcPath}`,
					})
				}
				if (code === 'ELOOP') {
					throw new TapError({
						kind: 'PathDenied',
						message: `file.write("${destPath}") refused to follow a symlink at open time.`,
					})
				}
				throw err
			}
			try {
				const srcStat = fstatSync(srcFd)
				if (!srcStat.isFile()) {
					throw new TapError({
						kind: 'InvalidParams',
						message: `file("${srcPath}") is not a regular file.`,
					})
				}

				const safeDest = guardPath(destPath, 'file.write')
				const parentDir = dirname(safeDest)
				if (copyOpts?.parents && !existsSync(parentDir)) {
					mkdirSync(parentDir, { recursive: true })
				}
				let realParent: string
				try {
					realParent = canonicalRealpath(parentDir)
				} catch (err) {
					const code = (err as { code?: string }).code
					if (code === 'ENOENT') {
						throw new TapError({
							kind: 'InvalidParams',
							message: `file.write("${destPath}"): parent directory does not exist.`,
							data: { path: destPath },
						})
					}
					throw err
				}
				const finalDest = join(realParent, basename(safeDest))
				assertBoundary(destPath, finalDest, 'file.write')

				const mode = copyOpts?.mode !== undefined ? copyOpts.mode : 0o600
				let sameFile = false
				try {
					const destStat = lstatSync(finalDest)
					if (destStat.isSymbolicLink()) {
						throw new TapError({
							kind: 'PathDenied',
							message: `file.write("${destPath}") refused to follow a symlink at open time.`,
						})
					}
					sameFile = statIdentity(destStat) === statIdentity(srcStat)
				} catch (err) {
					if ((err as { code?: string }).code !== 'ENOENT') throw err
				}

				const bytes = runMutation('file.write', finalDest, () => {
					if (sameFile) {
						const scan = streamCopyWithRedactor(
							srcFd,
							undefined,
							options.redactor,
						)
						if (!scan.mutated) return srcStat.size
						const tmpPath = join(realParent, `.tap-copy-${randomUUID()}.tmp`)
						let tmpFd: number | undefined
						try {
							tmpFd = openSync(
								tmpPath,
								fsConstants.O_WRONLY |
									fsConstants.O_CREAT |
									fsConstants.O_EXCL |
									fsConstants.O_NOFOLLOW,
								mode,
							)
							const rewritten = streamCopyWithRedactor(
								srcFd,
								tmpFd,
								options.redactor,
							)
							closeSync(tmpFd)
							tmpFd = undefined
							renameSync(tmpPath, finalDest)
							return rewritten.bytes
						} catch (error) {
							if (tmpFd !== undefined) {
								try {
									closeSync(tmpFd)
								} catch {
									// Ignore close error on failure path.
								}
							}
							try {
								unlinkSync(tmpPath)
							} catch {
								// Ignore temp cleanup error.
							}
							throw error
						}
					}

					let destFd: number
					try {
						destFd = openSync(
							finalDest,
							fsConstants.O_WRONLY |
								fsConstants.O_CREAT |
								fsConstants.O_TRUNC |
								fsConstants.O_NOFOLLOW,
							mode,
						)
					} catch (err) {
						const code = (err as { code?: string }).code
						if (code === 'ELOOP') {
							throw new TapError({
								kind: 'PathDenied',
								message: `file.write("${destPath}") refused to follow a symlink at open time.`,
							})
						}
						throw err
					}
					try {
						return streamCopyWithRedactor(srcFd, destFd, options.redactor).bytes
					} finally {
						closeSync(destFd)
					}
				})

				const previous = writtenFiles.indexOf(finalDest)
				if (previous !== -1) writtenFiles.splice(previous, 1)
				writtenFiles.push(finalDest)
				return bytes
			} finally {
				closeSync(srcFd)
			}
		},

		appendFileSync(
			filePath: string,
			data: string | Uint8Array,
			writeOpts?: FsWriteOptions,
		): number {
			const flags =
				fsConstants.O_WRONLY |
				fsConstants.O_CREAT |
				fsConstants.O_APPEND |
				fsConstants.O_NOFOLLOW
			return writeWithFlags(
				filePath,
				data,
				'file.append',
				'file.append',
				flags,
				writeOpts,
			)
		},

		existsSync(filePath: string): boolean {
			const safePath = guardPath(filePath, 'file.exists')
			return existsSync(safePath)
		},

		readdirSync(
			dirPath: string,
			dirOpts?: { withFileTypes?: boolean },
		): string[] | GuardedDirent[] {
			const safePath = guardPath(dirPath, 'file.list')
			if (dirOpts?.withFileTypes) {
				return readdirSync(safePath, { withFileTypes: true }).map((entry) => ({
					name: entry.name,
					isFile: entry.isFile(),
					isDirectory: entry.isDirectory(),
					isSymbolicLink: entry.isSymbolicLink(),
				}))
			}
			return readdirSync(safePath)
		},

		mkdirSync(
			dirPath: string,
			mkOpts?: { recursive?: boolean },
		): string | undefined {
			const safePath = guardPath(dirPath, 'file.mkdir')
			const created = runMutation('file.mkdir', safePath, () =>
				mkdirSync(safePath, {
					recursive: Boolean(mkOpts?.recursive),
				}),
			)
			const realCreated = canonicalRealpath(safePath)
			assertBoundary(dirPath, realCreated, 'file.mkdir')
			return created
		},

		statSync(filePath: string): GuardedStat {
			const safePath = guardPath(filePath, 'file.stat')
			const st = statSync(safePath)
			return {
				size: st.size,
				mode: st.mode,
				atimeMs: st.atimeMs,
				mtimeMs: st.mtimeMs,
				ctimeMs: st.ctimeMs,
				birthtimeMs: st.birthtimeMs,
				isFile: st.isFile(),
				isDirectory: st.isDirectory(),
				isSymbolicLink: st.isSymbolicLink(),
			}
		},

		unlinkSync(filePath: string): void {
			const safeTarget = guardPathNoFollowLeaf(filePath, 'file.rm')
			runMutation('file.rm', safeTarget, () => {
				unlinkSync(safeTarget)
			})
		},

		rmSync(
			targetPath: string,
			rmOpts?: { recursive?: boolean; force?: boolean },
		): void {
			const safeTarget = guardPathNoFollowLeaf(targetPath, 'file.rm')
			runMutation('file.rm', safeTarget, () => {
				rmSync(safeTarget, {
					recursive: Boolean(rmOpts?.recursive),
					force: Boolean(rmOpts?.force),
				})
			})
		},

		accessSync(filePath: string): void {
			const safePath = guardPath(filePath, 'access')
			accessSync(safePath)
		},
	}
}
