import type { OperationDef, RequestBody } from './manifest.ts'
import type { TapFetch } from './runtime.ts'

import { acceptsMediaType, isBinaryInput, toBlob } from './body.ts'
import { TapError } from './errors.ts'
import { malformedResponse } from './shape.ts'

type MediaBody = Extract<RequestBody, { kind: 'media' }>

// Google recommends resumable uploads above 5 MB; chunks must be multiples
// of 256 KiB. Each chunk is one upstream request (one TAP_MAX_CALLS slot).
export const SIMPLE_UPLOAD_LIMIT = 5 * 1024 * 1024
export const UPLOAD_CHUNK_SIZE = 16 * 1024 * 1024
const MAX_CHUNK_FAILURES = 3

type MediaUploadRequest = {
	lib: string
	op: OperationDef
	body: MediaBody
	origin: string
	// Path template of the chosen protocol with path params already applied.
	resolvePath: (template: string) => string
	query: URLSearchParams
	headers: Record<string, string>
	fields: Record<string, unknown>
	fetch: TapFetch
	chunkSize?: number
	simpleLimit?: number
}

function invalid(op: OperationDef, message: string): TapError {
	return new TapError({
		kind: 'InvalidParams',
		message: `${op.id}: ${message}`,
		data: { ref: op.id },
	})
}

function mediaContentType(body: MediaBody, blob: Blob): string {
	if (blob.type) return blob.type
	const exact = body.accept.filter((a) => !a.includes('*'))
	return exact.length === 1 ? exact[0]! : 'application/octet-stream'
}

// Google answers 308 with `Range: bytes=0-N` for the bytes it has.
function committedBytes(response: Response): number {
	const range = /^bytes=0-(\d+)$/.exec(response.headers.get('range') ?? '')
	return range ? Number(range[1]) + 1 : 0
}

export async function uploadMedia(req: MediaUploadRequest): Promise<Response> {
	const { lib, op, body } = req
	const { [body.param]: media, ...metadata } = req.fields
	if (!isBinaryInput(media))
		throw invalid(
			op,
			`"${body.param}" is required file content (file(path), Blob or Uint8Array).`,
		)
	const blob = toBlob(media)
	if (body.maxSize !== undefined && blob.size > body.maxSize)
		throw invalid(
			op,
			`file is ${blob.size} bytes; the upstream accepts at most ${body.maxSize}.`,
		)
	const type = mediaContentType(body, blob)
	if (!acceptsMediaType(body.accept, type))
		throw invalid(
			op,
			`content type "${type}" is not accepted (${body.accept.join(', ')}). Pass the right type: file(path, { contentType }).`,
		)
	const hasMetadata = Object.keys(metadata).length > 0
	// Guards read the metadata from here, never by decoding the upload body.
	const tapBody = metadata
	const url = (template: string, uploadType: string) => {
		const query = new URLSearchParams(req.query)
		query.set('uploadType', uploadType)
		return `${req.origin}${req.resolvePath(template)}?${query}`
	}
	const send = (
		target: string,
		method: string,
		headers: Record<string, string>,
		payload: string | Blob | undefined,
	) =>
		req.fetch(target, {
			method,
			headers: { ...req.headers, ...headers },
			body: payload,
			tapOperation: op,
			tapBody,
		})

	const simpleLimit = req.simpleLimit ?? SIMPLE_UPLOAD_LIMIT
	if (body.simplePath && (blob.size <= simpleLimit || !body.resumablePath)) {
		if (!hasMetadata)
			return send(
				url(body.simplePath, 'media'),
				'POST',
				{ 'content-type': type },
				blob,
			)
		const boundary = `tap_${crypto.randomUUID().replaceAll('-', '')}`
		const related = new Blob([
			`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\ncontent-type: ${type}\r\n\r\n`,
			blob,
			`\r\n--${boundary}--`,
		])
		return send(
			url(body.simplePath, 'multipart'),
			'POST',
			{ 'content-type': `multipart/related; boundary=${boundary}` },
			related,
		)
	}
	if (!body.resumablePath)
		throw invalid(op, 'the upstream declares no usable upload protocol.')

	const started = await send(
		url(body.resumablePath, 'resumable'),
		'POST',
		{
			...(hasMetadata
				? { 'content-type': 'application/json; charset=UTF-8' }
				: {}),
			'x-upload-content-type': type,
			'x-upload-content-length': String(blob.size),
		},
		hasMetadata ? JSON.stringify(metadata) : undefined,
	)
	if (!started.ok) return started
	const session = started.headers.get('location')
	if (!session)
		throw malformedResponse(
			lib,
			op,
			started.status,
			'resumable upload started without a session Location',
		)

	const chunkSize = req.chunkSize ?? UPLOAD_CHUNK_SIZE
	const status = () =>
		send(session, 'PUT', { 'content-range': `bytes */${blob.size}` }, undefined)
	let offset = 0
	let failures = 0
	for (;;) {
		const end = Math.min(offset + chunkSize, blob.size)
		let response: Response
		try {
			response = await send(
				session,
				'PUT',
				{
					'content-range':
						blob.size === 0
							? 'bytes */0'
							: `bytes ${offset}-${end - 1}/${blob.size}`,
				},
				blob.slice(offset, end),
			)
		} catch (error) {
			// The chunk may or may not have landed: ask the session, then resume
			// from what it committed.
			if (++failures > MAX_CHUNK_FAILURES) throw error
			response = await status()
		}
		if (response.status >= 500 && failures < MAX_CHUNK_FAILURES) {
			failures++
			response = await status()
		}
		if (response.status !== 308) return response
		const committed = committedBytes(response)
		if (committed > blob.size)
			throw malformedResponse(
				lib,
				op,
				308,
				`resumable upload acknowledged ${committed} of ${blob.size} bytes`,
			)
		// A 308 without progress (no Range, or the same Range) spends the retry
		// budget like a failed chunk instead of resending it forever.
		if (committed <= offset && ++failures > MAX_CHUNK_FAILURES)
			throw malformedResponse(
				lib,
				op,
				308,
				`resumable upload made no progress past byte ${offset}`,
			)
		offset = committed
		if (offset < blob.size) continue
		// Every byte is acknowledged: only the final status is left to read.
		const final = await status()
		if (final.status === 308)
			throw malformedResponse(
				lib,
				op,
				308,
				'resumable upload acknowledged every byte but did not complete',
			)
		return final
	}
}
