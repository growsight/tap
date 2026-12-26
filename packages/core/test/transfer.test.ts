// P-0004 transport contracts: Google media upload (simple, multipart,
// resumable with resume) and download, multipart / binary / text bodies,
// binary answers, and the 308 "Resume Incomplete" carve-out.
import { describe, expect, test } from 'bun:test'

import {
	createOperationExecutor,
	isTapError,
	type OperationDef,
	type OperationsRegistry,
	type TapFetch,
	withoutRedirects,
} from '../src/index.ts'
import { uploadMedia } from '../src/media.ts'

type Sent = {
	url: string
	method: string
	headers: Record<string, string>
	body: unknown
	tapBody?: Record<string, unknown>
}

const ORIGIN = 'https://androidpublisher.googleapis.com'

const mediaOp: OperationDef = {
	id: 'edits.bundlesUpload',
	domain: 'edits',
	fn: 'bundlesUpload',
	method: 'POST',
	path: '/androidpublisher/v3/applications/{packageName}/edits/{editId}/bundles',
	effect: 'write',
	billable: false,
	params: [
		{ name: 'packageName', in: 'path', required: true },
		{ name: 'editId', in: 'path', required: true },
		{ name: 'ackBundleInstallationWarning', in: 'query', required: false },
		{ name: 'displayName', in: 'body', required: false },
		{ name: 'media', in: 'body', required: true },
	],
	body: {
		kind: 'media',
		param: 'media',
		simplePath:
			'/upload/androidpublisher/v3/applications/{packageName}/edits/{editId}/bundles',
		resumablePath:
			'/resumable/upload/androidpublisher/v3/applications/{packageName}/edits/{editId}/bundles',
		accept: ['application/octet-stream'],
		maxSize: 64,
	},
}

const downloadOp: OperationDef = {
	id: 'generatedApks.download',
	domain: 'generatedApks',
	fn: 'download',
	method: 'GET',
	path: '/androidpublisher/v3/applications/{packageName}/generatedApks/{versionCode}/downloads/{downloadId}:download',
	effect: 'read',
	billable: false,
	params: [
		{ name: 'packageName', in: 'path', required: true },
		{ name: 'versionCode', in: 'path', required: true },
		{ name: 'downloadId', in: 'path', required: true },
	],
	response: 'binary',
	mediaDownload: 'service',
}

const registry = (ops: OperationDef[]): OperationsRegistry => ({
	lib: 'google/play',
	version: '0.1.0',
	baseUrl: ORIGIN,
	operations: ops,
})

async function bodyText(body: unknown): Promise<string> {
	if (typeof body === 'string') return body
	if (body instanceof Blob) return body.text()
	return String(body)
}

function recorder(answer: (req: Sent, index: number) => Response | Error) {
	const sent: Sent[] = []
	const fetch: TapFetch = async (input, init) => {
		const req: Sent = {
			url: input,
			method: String(init.method),
			headers: { ...(init.headers as Record<string, string>) },
			body: init.body,
			...(init.tapBody ? { tapBody: init.tapBody } : {}),
		}
		sent.push(req)
		const out = answer(req, sent.length - 1)
		if (out instanceof Error) throw out
		return out
	}
	return { sent, fetch }
}

const bytes = (text: string) => new TextEncoder().encode(text)

describe('Google media upload', () => {
	test('a small file with metadata goes as one multipart/related request', async () => {
		const { sent, fetch } = recorder(() => Response.json({ versionCode: 7 }))
		const execute = createOperationExecutor(registry([mediaOp]), { fetch })
		const result = await execute(mediaOp, {
			packageName: 'com.example',
			editId: 'e1',
			ackBundleInstallationWarning: true,
			displayName: 'build 7',
			media: new Blob([bytes('AAB-BYTES')]),
		})
		expect(result).toEqual({ versionCode: 7 })
		expect(sent).toHaveLength(1)
		const url = new URL(sent[0]!.url)
		expect(url.pathname).toBe(
			'/upload/androidpublisher/v3/applications/com.example/edits/e1/bundles',
		)
		expect(url.searchParams.get('uploadType')).toBe('multipart')
		expect(url.searchParams.get('ackBundleInstallationWarning')).toBe('true')
		expect(sent[0]!.headers['content-type']).toMatch(
			/^multipart\/related; boundary=/,
		)
		const text = await bodyText(sent[0]!.body)
		expect(text).toContain('{"displayName":"build 7"}')
		expect(text).toContain('content-type: application/octet-stream')
		expect(text).toContain('AAB-BYTES')
		// Guards read the metadata, never the encoded body.
		expect(sent[0]!.tapBody).toEqual({ displayName: 'build 7' })
	})

	test('a small file without metadata goes as raw bytes (uploadType=media)', async () => {
		const { sent, fetch } = recorder(() => Response.json({}))
		const execute = createOperationExecutor(registry([mediaOp]), { fetch })
		await execute(mediaOp, {
			packageName: 'com.example',
			editId: 'e1',
			media: bytes('RAW'),
		})
		expect(new URL(sent[0]!.url).searchParams.get('uploadType')).toBe('media')
		expect(sent[0]!.headers['content-type']).toBe('application/octet-stream')
		expect(await bodyText(sent[0]!.body)).toBe('RAW')
	})

	test('maxSize and accept are checked before anything is sent', async () => {
		const { sent, fetch } = recorder(() => Response.json({}))
		const execute = createOperationExecutor(registry([mediaOp]), { fetch })
		const tooBig = await execute(mediaOp, {
			packageName: 'com.example',
			editId: 'e1',
			media: new Uint8Array(65),
		}).catch((e: unknown) => e)
		expect(isTapError(tooBig) && tooBig.kind).toBe('InvalidParams')
		expect(String((tooBig as Error).message)).toContain('at most 64')
		const wrongType = await execute(mediaOp, {
			packageName: 'com.example',
			editId: 'e1',
			media: new Blob(['x'], { type: 'image/png' }),
		}).catch((e: unknown) => e)
		expect(isTapError(wrongType) && wrongType.kind).toBe('InvalidParams')
		expect(String((wrongType as Error).message)).toContain('not accepted')
		const missing = await execute(mediaOp, {
			packageName: 'com.example',
			editId: 'e1',
		}).catch((e: unknown) => e)
		expect(isTapError(missing) && missing.kind).toBe('InvalidParams')
		expect(sent).toHaveLength(0)
	})

	test('an optional media param: without a file, the fields go as JSON to the plain path', async () => {
		const { sent, fetch } = recorder(() => Response.json({ id: 'm1' }))
		const send: OperationDef = {
			...mediaOp,
			params: mediaOp.params.map((p) =>
				p.name === 'media' ? { ...p, required: false } : p,
			),
			body: { ...mediaOp.body!, optional: true } as never,
		}
		const execute = createOperationExecutor(registry([send]), { fetch })
		const params = { packageName: 'com.example', editId: 'e1' }
		await execute(send, { ...params, displayName: 'plain' })
		await execute(send, { ...params, media: bytes('RAW') })
		expect(new URL(sent[0]!.url).pathname).toBe(
			'/androidpublisher/v3/applications/com.example/edits/e1/bundles',
		)
		expect(new URL(sent[0]!.url).search).toBe('')
		expect(sent[0]!.headers['content-type']).toBe('application/json')
		expect(sent[0]!.body).toBe('{"displayName":"plain"}')
		expect(new URL(sent[1]!.url).searchParams.get('uploadType')).toBe('media')
	})

	test('a large file is resumable: start, chunks, and resume from the committed offset after a failure', async () => {
		const session = `${ORIGIN}/resumable/upload/androidpublisher/v3/applications/com.example/edits/e1/bundles?upload_id=xyz`
		const file = bytes('0123456789ABCDEFGHIJKLMNOPQRST') // 30 bytes
		const { sent, fetch } = recorder((req, i) => {
			if (i === 0)
				return new Response(null, {
					status: 200,
					headers: { location: session },
				})
			const range = req.headers['content-range']!
			if (range === 'bytes 0-9/30')
				return new Response(null, {
					status: 308,
					headers: { range: 'bytes=0-9' },
				})
			// The second chunk dies on the wire after the server kept 5 bytes.
			if (range === 'bytes 10-19/30') return new TypeError('socket hang up')
			if (range === 'bytes */30')
				return new Response(null, {
					status: 308,
					headers: { range: 'bytes=0-14' },
				})
			if (range === 'bytes 15-24/30')
				return new Response(null, {
					status: 308,
					headers: { range: 'bytes=0-24' },
				})
			if (range === 'bytes 25-29/30') return Response.json({ versionCode: 9 })
			return new Response(`unexpected ${range}`, { status: 400 })
		})
		const response = await uploadMedia({
			lib: 'google/play',
			op: mediaOp,
			body: { ...mediaOp.body!, maxSize: undefined } as never,
			origin: ORIGIN,
			resolvePath: (t) =>
				t.replace('{packageName}', 'com.example').replace('{editId}', 'e1'),
			query: new URLSearchParams(),
			headers: { accept: 'application/json' },
			fields: { media: file, displayName: 'big' },
			fetch,
			simpleLimit: 8,
			chunkSize: 10,
		})
		expect(await response.json()).toEqual({ versionCode: 9 })
		const start = sent[0]!
		expect(new URL(start.url).pathname).toBe(
			'/resumable/upload/androidpublisher/v3/applications/com.example/edits/e1/bundles',
		)
		expect(new URL(start.url).searchParams.get('uploadType')).toBe('resumable')
		expect(start.headers['x-upload-content-length']).toBe('30')
		expect(start.headers['x-upload-content-type']).toBe(
			'application/octet-stream',
		)
		expect(await bodyText(start.body)).toBe('{"displayName":"big"}')
		expect(sent.slice(1).map((r) => r.headers['content-range'])).toEqual([
			'bytes 0-9/30',
			'bytes 10-19/30',
			'bytes */30',
			'bytes 15-24/30',
			'bytes 25-29/30',
		])
		expect(sent.slice(1).every((r) => r.url === session)).toBe(true)
		expect(await bodyText(sent[4]!.body)).toBe('FGHIJKLMNO')
	})

	const resumable = (
		answer: (range: string) => Response,
	): { sent: Sent[]; run: () => Promise<unknown> } => {
		const { sent, fetch } = recorder((req, i) =>
			i === 0
				? new Response(null, {
						status: 200,
						headers: { location: `${ORIGIN}/session` },
					})
				: answer(req.headers['content-range']!),
		)
		const run = () =>
			uploadMedia({
				lib: 'google/play',
				op: mediaOp,
				body: { ...mediaOp.body!, maxSize: undefined } as never,
				origin: ORIGIN,
				resolvePath: (t) => t,
				query: new URLSearchParams(),
				headers: {},
				fields: { media: bytes('0123456789') },
				fetch,
				simpleLimit: 4,
				chunkSize: 4,
			}).catch((e: unknown) => e)
		return { sent, run }
	}

	test('a 308 without progress spends the retry budget instead of looping', async () => {
		const { sent, run } = resumable(() => new Response(null, { status: 308 }))
		const error = await run()
		expect(isTapError(error) && error.kind).toBe('MalformedResponse')
		expect(String((error as Error).message)).toContain('no progress')
		// start + first chunk + 3 retries of the same chunk.
		expect(sent).toHaveLength(5)
	})

	test('once every byte is acknowledged only the final status is read', async () => {
		const { sent, run } = resumable((range) =>
			range === 'bytes */10'
				? Response.json({ done: true })
				: new Response(null, { status: 308, headers: { range: 'bytes=0-9' } }),
		)
		const response = (await run()) as Response
		expect(await response.json()).toEqual({ done: true })
		expect(sent.slice(1).map((r) => r.headers['content-range'])).toEqual([
			'bytes 0-3/10',
			'bytes */10',
		])
	})
})

describe('Google media download', () => {
	test('useMediaDownloadService routes under /download with alt=media and answers a Blob', async () => {
		const { sent, fetch } = recorder(
			() =>
				new Response(bytes('APK!'), {
					headers: {
						'content-type': 'application/vnd.android.package-archive',
					},
				}),
		)
		const execute = createOperationExecutor(registry([downloadOp]), { fetch })
		const blob = (await execute(downloadOp, {
			packageName: 'com.example',
			versionCode: 3,
			downloadId: 'd1',
		})) as Blob
		expect(blob).toBeInstanceOf(Blob)
		expect(blob.type).toBe('application/vnd.android.package-archive')
		expect(await blob.text()).toBe('APK!')
		const url = new URL(sent[0]!.url)
		expect(url.pathname).toBe(
			'/download/androidpublisher/v3/applications/com.example/generatedApks/3/downloads/d1:download',
		)
		expect(url.searchParams.get('alt')).toBe('media')
	})

	test('an error answer of a download operation is still an upstream error', async () => {
		const { fetch } = recorder(() =>
			Response.json({ error: { message: 'nope' } }, { status: 404 }),
		)
		const execute = createOperationExecutor(registry([downloadOp]), { fetch })
		const error = await execute(downloadOp, {
			packageName: 'com.example',
			versionCode: 3,
			downloadId: 'd1',
		}).catch((e: unknown) => e)
		expect(isTapError(error) && error.kind).toBe('UpstreamApiError')
	})
})

describe('multipart, form, binary and text bodies', () => {
	const op = (body: OperationDef['body'], params: string[]): OperationDef => ({
		id: 'x.upload',
		domain: 'x',
		fn: 'upload',
		method: 'POST',
		path: '/{id}/advideos',
		effect: 'write',
		billable: false,
		params: [
			{ name: 'id', in: 'path', required: true },
			...params.map((name) => ({ name, in: 'body' as const, required: false })),
		],
		body,
	})

	test('multipart sends file parts with their names and objects as JSON fields', async () => {
		const { sent, fetch } = recorder(() => Response.json({ id: 'v1' }))
		const upload = op({ kind: 'multipart', files: ['source', 'thumbs'] }, [
			'source',
			'thumbs',
			'title',
			'targeting',
			'tags',
		])
		const execute = createOperationExecutor(registry([upload]), { fetch })
		await execute(upload, {
			id: 'act_1',
			source: new File([bytes('MP4')], 'clip.mp4', { type: 'video/mp4' }),
			thumbs: [new Blob([bytes('a')]), new Blob([bytes('b')])],
			title: 'Launch',
			targeting: { geo: ['US'] },
			tags: ['x', 'y'],
		})
		const form = sent[0]!.body as FormData
		expect(form).toBeInstanceOf(FormData)
		const source = form.get('source') as File
		expect(source.name).toBe('clip.mp4')
		expect(await source.text()).toBe('MP4')
		expect(form.getAll('thumbs')).toHaveLength(2)
		expect(form.get('title')).toBe('Launch')
		expect(form.get('targeting')).toBe('{"geo":["US"]}')
		expect(form.getAll('tags')).toEqual(['x', 'y'])
		// fetch sets the boundary; the SDK must not.
		expect(sent[0]!.headers['content-type']).toBeUndefined()
		expect(sent[0]!.tapBody?.['title']).toBe('Launch')
	})

	test('a multipart file param refuses non-file values', async () => {
		const { fetch } = recorder(() => Response.json({}))
		const upload = op({ kind: 'multipart', files: ['source'] }, ['source'])
		const execute = createOperationExecutor(registry([upload]), { fetch })
		const error = await execute(upload, {
			id: '1',
			source: '/etc/passwd',
		}).catch((e: unknown) => e)
		expect(isTapError(error) && error.kind).toBe('InvalidParams')
	})

	test('form, raw-binary and text bodies', async () => {
		const { sent, fetch } = recorder(() => Response.json({}))
		const form = op({ kind: 'form' }, ['a', 'b'])
		const binary = op(
			{
				kind: 'binary',
				param: 'body',
				contentTypes: ['application/octet-stream'],
			},
			['body'],
		)
		const text = op(
			{ kind: 'binary', param: 'body', contentTypes: ['text/plain'] },
			['body'],
		)
		const execute = createOperationExecutor(registry([form, binary, text]), {
			fetch,
		})
		await execute(form, { id: '1', a: 'x y', b: { k: 1 } })
		await execute(binary, { id: '1', body: bytes('BIN') })
		await execute(text, { id: '1', body: 'exports.main = () => 1' })
		expect(sent[0]!.headers['content-type']).toBe(
			'application/x-www-form-urlencoded',
		)
		expect(sent[0]!.body).toBe('a=x+y&b=%7B%22k%22%3A1%7D')
		expect(sent[1]!.headers['content-type']).toBe('application/octet-stream')
		expect(await bodyText(sent[1]!.body)).toBe('BIN')
		expect(sent[2]!.headers['content-type']).toBe('text/plain')
		expect(sent[2]!.body).toBe('exports.main = () => 1')
	})

	test('a binary answer is a Blob; a text answer stays text', async () => {
		const pdf: OperationDef = {
			...op(undefined, []),
			id: 'x.export',
			method: 'GET',
			response: 'binary',
		}
		const csv: OperationDef = { ...pdf, id: 'x.csv', response: 'text' }
		const { fetch } = recorder((req) =>
			req.url.includes('csv')
				? new Response('[a,b]', { headers: { 'content-type': 'text/csv' } })
				: new Response(bytes('%PDF'), {
						headers: { 'content-type': 'application/pdf' },
					}),
		)
		const execute = createOperationExecutor(
			{ ...registry([pdf, csv]), baseUrl: 'https://api.example.com' },
			{ fetch },
		)
		const file = (await execute(pdf, { id: 'pdf' })) as Blob
		expect(file.type).toBe('application/pdf')
		expect(await file.text()).toBe('%PDF')
		expect(await execute(csv, { id: 'csv' })).toBe('[a,b]')
	})
})

describe('redirects', () => {
	test('308 without Location is upload progress; any redirect with Location is refused', async () => {
		const progress = withoutRedirects(
			'google/play',
			async () =>
				new Response(null, { status: 308, headers: { range: 'bytes=0-9' } }),
		)
		expect((await progress('https://x.example/u', {})).status).toBe(308)
		const redirect = withoutRedirects(
			'google/play',
			async () =>
				new Response(null, {
					status: 308,
					headers: { location: 'https://evil.example/' },
				}),
		)
		const error = await redirect('https://x.example/u', {}).catch(
			(e: unknown) => e,
		)
		expect(isTapError(error) && error.kind).toBe('OriginDenied')
	})
})
