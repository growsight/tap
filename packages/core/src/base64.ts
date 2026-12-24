// Web-standard base64 (btoa/atob) so sdk-core runs unchanged in Bun, Node and
// Cloudflare Workers without a `Buffer` global.

const bytesOf = (input: Uint8Array | string): Uint8Array =>
	typeof input === 'string' ? new TextEncoder().encode(input) : input

export function encodeBase64(input: Uint8Array | string): string {
	const bytes = bytesOf(input)
	let binary = ''
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return btoa(binary)
}

export function encodeBase64Url(input: Uint8Array | string): string {
	return encodeBase64(input)
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '')
}

export function decodeBase64(input: string): Uint8Array {
	const binary = atob(input)
	const bytes = new Uint8Array(binary.length)
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
	return bytes
}
