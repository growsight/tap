import { encodeBase64 } from './base64.ts'

// Secrets this long are replaced wherever they occur. A shorter credential
// (a PIN, a test key) would also match ordinary words and numbers, so it is
// replaced only where it stands as a whole value: a whole string, a JSON
// string literal, or a `key=value` field (query, form, cookie). A bare JSON
// number or word that happens to equal it is left alone, so every answer
// stays valid.
const SUBSTRING_MIN_LENGTH = 6

const REPLACEMENT = '[secret]'

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export class Redactor {
	// Never capped: a long-lived host keeps registering rotated tokens, and a
	// secret dropped from this set would leak.
	private readonly secrets = new Set<string>()
	private readonly shortSecrets = new Set<string>()
	private ordered: string[] | undefined
	private cachedMaxSecretBytes: number | undefined
	private shortPattern: RegExp | undefined

	private addRaw(value: string): void {
		if (value.length >= SUBSTRING_MIN_LENGTH) {
			if (this.secrets.has(value)) return
			this.secrets.add(value)
			this.ordered = undefined
			this.cachedMaxSecretBytes = undefined
		} else if (!this.shortSecrets.has(value)) {
			this.shortSecrets.add(value)
			this.shortPattern = undefined
		}
	}

	add(secret: string | undefined): void {
		if (!secret) return
		this.addRaw(secret)
		const uriEncoded = encodeURIComponent(secret)
		if (uriEncoded !== secret) this.addRaw(uriEncoded)
		const formEncoded = new URLSearchParams([['k', secret]]).toString().slice(2)
		if (formEncoded !== secret && formEncoded !== uriEncoded) {
			this.addRaw(formEncoded)
		}
	}

	addBasicPair(username: string, password: string): void {
		this.add(password)
		const b64 = encodeBase64(`${username}:${password}`)
		this.add(b64)
	}

	/** How many distinct values are redacted (encoded variants included). */
	get size(): number {
		return this.secrets.size + this.shortSecrets.size
	}

	/** Maximum UTF-8 byte length among secrets checked by `redactBytes` (0 when none). */
	get maxSecretBytes(): number {
		if (this.cachedMaxSecretBytes === undefined) {
			let max = 0
			for (const secret of this.secrets) {
				const bytes = Buffer.byteLength(secret, 'utf8')
				if (bytes > max) max = bytes
			}
			this.cachedMaxSecretBytes = max
		}
		return this.cachedMaxSecretBytes
	}

	private longestFirst(): string[] {
		this.ordered ??= [...this.secrets].sort((a, b) => b.length - a.length)
		return this.ordered
	}

	// `"v"` and `=v` ending at a delimiter.
	private shortRegExp(): RegExp | undefined {
		if (this.shortSecrets.size === 0) return undefined
		if (!this.shortPattern) {
			const alternatives = [...this.shortSecrets]
				.sort((a, b) => b.length - a.length)
				.map(escapeRegExp)
				.join('|')
			this.shortPattern = new RegExp(
				`(")(?:${alternatives})(?=")|(=)(?:${alternatives})(?=$|[\\s&;,"'}\\])])`,
				'g',
			)
		}
		return this.shortPattern
	}

	redactString(input: string): string {
		if (input.length === 0 || this.size === 0) return input
		if (this.shortSecrets.has(input)) return REPLACEMENT
		let out = input
		for (const secret of this.longestFirst()) {
			if (out.includes(secret)) out = out.split(secret).join(REPLACEMENT)
		}
		const short = this.shortRegExp()
		if (short)
			out = out.replace(
				short,
				(_match, quote: string | undefined, field: string | undefined) =>
					`${quote ?? field ?? ''}${REPLACEMENT}`,
			)
		return out
	}

	// Bytes match long secrets only: a short value would match inside any
	// binary file.
	redactBytes(input: Uint8Array): Uint8Array {
		if (this.secrets.size === 0 || input.byteLength === 0) return input
		const replacement = Buffer.from(REPLACEMENT, 'utf8')
		const ordered = this.longestFirst().map((s) => Buffer.from(s, 'utf8'))

		let current: Buffer = Buffer.from(
			input.buffer,
			input.byteOffset,
			input.byteLength,
		)
		let mutated = false
		for (const needle of ordered) {
			if (needle.byteLength === 0) continue
			let pos = current.indexOf(needle)
			if (pos === -1) continue
			mutated = true
			const chunks: Buffer[] = []
			let cursor = 0
			while (pos !== -1) {
				if (pos > cursor) chunks.push(current.subarray(cursor, pos))
				chunks.push(replacement)
				cursor = pos + needle.byteLength
				pos = current.indexOf(needle, cursor)
			}
			if (cursor < current.byteLength) chunks.push(current.subarray(cursor))
			current = Buffer.concat(chunks)
		}
		return mutated ? new Uint8Array(current) : input
	}

	redactValue<T>(value: T): T {
		if (this.size === 0 || value === null || value === undefined) return value
		if (typeof value === 'string') return this.redactString(value) as T
		if (value instanceof Uint8Array) return this.redactBytes(value) as T
		if (typeof value !== 'object') return value
		if (Array.isArray(value)) {
			return value.map((item) => this.redactValue(item)) as T
		}
		const copy: Record<string, unknown> = {}
		for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
			copy[key] = this.redactValue(val)
		}
		return copy as T
	}
}
