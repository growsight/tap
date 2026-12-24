import type { OperationDef, RequestBody } from './manifest.ts'

import { TapError } from './errors.ts'

// File content an operation uploads. In the tap REPL the host turns a
// `file(path)` handle into a Blob before the call reaches the SDK.
export type BinaryInput = Blob | Uint8Array | ArrayBuffer

export const BINARY_INPUT_MESSAGE =
	'Expected file content: file(path) in the REPL, or a Blob / Uint8Array.'

export function isBinaryInput(value: unknown): value is BinaryInput {
	return (
		value instanceof Blob ||
		value instanceof Uint8Array ||
		value instanceof ArrayBuffer
	)
}

export function toBlob(value: BinaryInput, type?: string): Blob {
	if (value instanceof Blob)
		return type && !value.type ? value.slice(0, value.size, type) : value
	// Copy into a fresh ArrayBuffer: a Uint8Array view may sit on a shared or
	// larger buffer.
	const bytes =
		value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value)
	return new Blob([bytes], type ? { type } : {})
}

// Form fields are strings: objects and arrays of objects travel as JSON,
// arrays of scalars as repeated fields.
function appendField(
	append: (name: string, value: string) => void,
	name: string,
	value: unknown,
): void {
	if (value === undefined || value === null) return
	if (Array.isArray(value) && value.every((item) => typeof item !== 'object')) {
		for (const item of value) append(name, String(item))
		return
	}
	append(
		name,
		typeof value === 'object' ? JSON.stringify(value) : String(value),
	)
}

function fileName(blob: Blob, name: string): string {
	return blob instanceof File && blob.name ? blob.name : name
}

type EncodedBody = {
	body: string | Blob | FormData | undefined
	contentType?: string
}

// Encodes the body params of one non-JSON, non-media operation.
export function encodeBody(
	op: OperationDef,
	body: Exclude<RequestBody, { kind: 'media' }>,
	fields: Record<string, unknown>,
): EncodedBody {
	switch (body.kind) {
		case 'form': {
			const form = new URLSearchParams()
			for (const [name, value] of Object.entries(fields))
				appendField((k, val) => form.append(k, val), name, value)
			return {
				body: form.toString(),
				contentType: 'application/x-www-form-urlencoded',
			}
		}
		case 'multipart': {
			const form = new FormData()
			const files = new Set(body.files)
			for (const [name, value] of Object.entries(fields)) {
				if (files.has(name)) {
					for (const item of [value].flat()) {
						if (!isBinaryInput(item)) throw notFile(op, name)
						const blob = toBlob(item)
						form.append(name, blob, fileName(blob, name))
					}
					continue
				}
				appendField((k, val) => form.append(k, val), name, value)
			}
			// fetch sets the multipart boundary itself.
			return { body: form }
		}
		case 'binary': {
			const value = fields[body.param]
			if (value === undefined) return { body: undefined }
			// Text bodies (text/plain, CSV) are declared with a string param.
			if (typeof value === 'string')
				return {
					body: value,
					contentType: body.contentTypes[0] ?? 'text/plain',
				}
			if (!isBinaryInput(value)) throw notFile(op, body.param)
			const blob = toBlob(value)
			return {
				body: blob,
				contentType:
					blob.type || body.contentTypes[0] || 'application/octet-stream',
			}
		}
	}
}

function notFile(op: OperationDef, name: string): TapError {
	return new TapError({
		kind: 'InvalidParams',
		message: `Parameter "${name}" of ${op.id} must be file content (file(path), Blob or Uint8Array).`,
		data: { ref: op.id, path: name },
	})
}

// Whether a media type satisfies an accept list such as `image/*`, `*/*`.
export function acceptsMediaType(
	accept: readonly string[],
	type: string,
): boolean {
	if (accept.length === 0) return true
	const [major] = type.toLowerCase().split('/')
	return accept.some((pattern) => {
		const p = pattern.toLowerCase()
		return p === '*/*' || p === type.toLowerCase() || p === `${major}/*`
	})
}
