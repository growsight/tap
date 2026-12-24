// Bytes in and out of upstream calls, never through the REPL: a `file(path)`
// handle travels as a `{ $file, path }` marker that the host swaps for the
// file's bytes when the call is sent, and a binary answer is written to disk
// and handed back as the same kind of marker. Guest code can forge a marker
// by hand; that grants nothing, the host resolves `path` through fsGuard
// again, in the current turn's working directory.
import { TapError } from '@celados/tap-core'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { basename, extname, join, relative } from 'node:path'

import type { FsGuard } from './fs-guard.ts'

/** What the guest's `TapFile` carries across the boundary. */
type FileMarker = {
	$file: true
	/** Path relative to the working directory. */
	path: string
	contentType: string
	/** Size on disk when known (an existing file). */
	bytes?: number
}

const CONTENT_TYPES: Record<string, string> = {
	'.aab': 'application/octet-stream',
	'.apk': 'application/vnd.android.package-archive',
	'.csv': 'text/csv',
	'.gif': 'image/gif',
	'.html': 'text/html',
	'.jpeg': 'image/jpeg',
	'.jpg': 'image/jpeg',
	'.json': 'application/json',
	'.jsonl': 'application/x-ndjson',
	'.mov': 'video/quicktime',
	'.mp4': 'video/mp4',
	'.pdf': 'application/pdf',
	'.png': 'image/png',
	'.srt': 'application/x-subrip',
	'.svg': 'image/svg+xml',
	'.txt': 'text/plain',
	'.vtt': 'text/vtt',
	'.webm': 'video/webm',
	'.webp': 'image/webp',
	'.xml': 'application/xml',
	'.zip': 'application/zip',
}
const EXTENSIONS: Record<string, string> = {
	'application/vnd.android.package-archive': '.apk',
	'application/json': '.json',
	'application/pdf': '.pdf',
	'application/zip': '.zip',
	'image/gif': '.gif',
	'image/jpeg': '.jpg',
	'image/png': '.png',
	'image/webp': '.webp',
	'text/csv': '.csv',
	'text/html': '.html',
	'text/plain': '.txt',
	'video/mp4': '.mp4',
}

export function isFileMarker(value: unknown): value is FileMarker {
	return (
		typeof value === 'object' &&
		value !== null &&
		(value as { $file?: unknown }).$file === true &&
		typeof (value as { path?: unknown }).path === 'string'
	)
}

function invalid(message: string): TapError {
	return new TapError({ kind: 'InvalidParams', message })
}

export function createTransferHost(fsGuard: FsGuard) {
	const display = (absolute: string) => relative(fsGuard.root, absolute) || '.'

	// Swaps markers for the file's bytes, read now (send time). Markers may
	// sit in params or arrays of files.
	const resolveMarkers = (value: unknown, depth: number): unknown => {
		if (isFileMarker(value)) {
			const bytes = fsGuard.readFileSync(value.path) as Uint8Array
			return new File([new Uint8Array(bytes)], basename(value.path), {
				type:
					typeof value.contentType === 'string' && value.contentType
						? value.contentType
						: contentTypeOf(value.path),
			})
		}
		if (depth >= 4 || typeof value !== 'object' || value === null) return value
		if (value instanceof Uint8Array) return value
		if (Array.isArray(value))
			return value.map((item) => resolveMarkers(item, depth + 1))
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [k, resolveMarkers(v, depth + 1)]),
		)
	}

	return {
		/**
		 * `file(path)`: checks the path stays inside the working directory now,
		 * without reading it; a missing file is fine (a write target).
		 */
		open(path: unknown, options: unknown): FileMarker {
			if (typeof path !== 'string' || !path)
				throw invalid(
					'file(path) needs a file path inside the working directory.',
				)
			// The handle keeps a symlink leaf as named: reads follow it through
			// fsGuard again, `rm()` removes the link itself.
			const absolute = fsGuard.locate(path, 'file')
			const contentType =
				typeof options === 'object' &&
				options !== null &&
				typeof (options as { contentType?: unknown }).contentType === 'string'
					? (options as { contentType: string }).contentType
					: contentTypeOf(path)
			let bytes: number | undefined
			try {
				const st = statSync(absolute)
				if (st.isFile()) bytes = st.size
			} catch {
				// Not there yet: a write target.
			}
			return {
				$file: true,
				path: display(absolute),
				contentType,
				...(bytes !== undefined ? { bytes } : {}),
			}
		},

		/** Params with every file marker replaced by its bytes. */
		uploads(params: unknown): unknown {
			return resolveMarkers(params, 0)
		},

		/**
		 * A binary answer written to
		 * `tap-files/<site>/<op>-<ts>-<rand>.<ext>` (the random suffix keeps
		 * concurrent downloads of one operation from overwriting each other).
		 */
		async save(ref: string, blob: Blob): Promise<FileMarker> {
			const contentType = blob.type || 'application/octet-stream'
			const stamp = new Date().toISOString().replace(/[:.]/g, '-')
			const ext = EXTENSIONS[contentType.split(';')[0]!.trim()] ?? '.bin'
			const segments = ref.split('/')
			const target = join(
				'tap-files',
				...segments.slice(0, -1),
				`${segments.at(-1)}-${stamp}-${randomUUID().slice(0, 8)}${ext}`,
			)
			fsGuard.writeFileSync(target, new Uint8Array(await blob.arrayBuffer()), {
				parents: true,
			})
			const written = fsGuard.writtenFiles.at(-1)!
			return {
				$file: true,
				path: display(written),
				bytes: blob.size,
				contentType,
			}
		},
	}
}

function contentTypeOf(path: string): string {
	return (
		CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
	)
}
