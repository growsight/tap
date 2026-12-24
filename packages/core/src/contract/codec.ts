import { TapError } from '../errors.ts'

/**
 * Bidirectional value codec (P-0009 §5.6):
 * - `decode`: accepts loose caller inputs and returns the single canonical form,
 *   or throws `TapError({ kind: 'InvalidParams' })` on invalid values.
 * - `encode`: maps a canonical value to its wire representation; must satisfy
 *   the round-trip law `decode(encode(c)) === c`.
 * - `examples`: non-empty canonical sample values used by the Round-Trip Oracle
 *   and codec law checks.
 */
export type Codec<C extends string = string> = {
	readonly decode: (input: string) => C
	readonly encode: (canonical: C) => string
	readonly examples: readonly [C, ...C[]]
	/** Optional loose inputs (e.g. prefixed or hyphenated) verified by codec laws. */
	readonly looseExamples?: readonly string[]
}

export type CodecRegistry = Readonly<Record<string, Codec>>

function invalidCodecValue(message: string): TapError {
	return new TapError({
		kind: 'InvalidParams',
		message,
	})
}

/**
 * Standard codec for prefixed wire resource IDs (e.g. GA4 `properties/123456789`,
 * Meta `act_123456789`). Canonical form is the unprefixed segment matching
 * `canonicalPattern`; loose input may include or omit `prefix`.
 */
export function prefixCodec(
	prefix: string,
	canonicalPattern: RegExp,
	examples: readonly [string, ...string[]],
	options?: { readonly name?: string },
): Codec {
	const label = options?.name ?? `prefixCodec(${JSON.stringify(prefix)})`
	if (canonicalPattern.global || canonicalPattern.sticky) {
		throw new Error(
			`Invalid ${label}: canonicalPattern must not use stateful "g" or "y" flags (got /${canonicalPattern.source}/${canonicalPattern.flags}).`,
		)
	}
	return {
		decode(input: string): string {
			const stripped = input.startsWith(prefix)
				? input.slice(prefix.length)
				: input
			if (!canonicalPattern.test(stripped)) {
				throw invalidCodecValue(
					`Invalid ${label} value "${input}": expected ${canonicalPattern.source} (with optional "${prefix}" prefix).`,
				)
			}
			return stripped
		},
		encode(canonical: string): string {
			if (!canonicalPattern.test(canonical)) {
				throw invalidCodecValue(
					`Invalid canonical ${label} value "${canonical}": expected ${canonicalPattern.source}.`,
				)
			}
			return `${prefix}${canonical}`
		},
		examples,
		looseExamples: [...examples, ...examples.map((ex) => `${prefix}${ex}`)],
	}
}

/**
 * Standard codec for digit-only wire IDs that accept optional prefixes or
 * separator characters in loose input (e.g. Google Ads customer IDs
 * `"123-456-7890"` or `"customers/123-456-7890"` -> canonical & wire `"1234567890"`).
 */
export function digitsCodec(
	examples: readonly [string, ...string[]],
	options?: {
		readonly stripPrefixes?: readonly string[]
		readonly stripChars?: readonly string[]
		readonly minLength?: number
		readonly maxLength?: number
		readonly name?: string
	},
): Codec {
	const stripPrefixes = options?.stripPrefixes ?? []
	const stripChars = options?.stripChars ?? ['-']
	const label = options?.name ?? 'digitsCodec'

	const validateCanonical = (value: string, original: string): string => {
		if (!/^\d+$/.test(value)) {
			throw invalidCodecValue(
				`Invalid ${label} value "${original}": expected digits only.`,
			)
		}
		if (options?.minLength !== undefined && value.length < options.minLength) {
			throw invalidCodecValue(
				`Invalid ${label} value "${original}": expected at least ${options.minLength} digits.`,
			)
		}
		if (options?.maxLength !== undefined && value.length > options.maxLength) {
			throw invalidCodecValue(
				`Invalid ${label} value "${original}": expected at most ${options.maxLength} digits.`,
			)
		}
		return value
	}

	const looseExamples: string[] = [...examples]
	for (const ex of examples) {
		if (stripChars.includes('-') && ex.length >= 4) {
			const hyphenated =
				ex.length === 10
					? `${ex.slice(0, 3)}-${ex.slice(3, 6)}-${ex.slice(6)}`
					: `${ex.slice(0, 3)}-${ex.slice(3)}`
			looseExamples.push(hyphenated)
			for (const prefix of stripPrefixes) {
				looseExamples.push(`${prefix}${hyphenated}`)
			}
		}
		for (const prefix of stripPrefixes) {
			looseExamples.push(`${prefix}${ex}`)
		}
	}

	return {
		decode(input: string): string {
			let value = input
			for (const prefix of stripPrefixes) {
				if (value.startsWith(prefix)) {
					value = value.slice(prefix.length)
					break
				}
			}
			for (const ch of stripChars) {
				value = value.replaceAll(ch, '')
			}
			return validateCanonical(value, input)
		},
		encode(canonical: string): string {
			return validateCanonical(canonical, canonical)
		},
		examples,
		looseExamples,
	}
}

/**
 * Standard codec for site URLs (Bing Webmaster Tools & Google Search Console).
 * Normalizes `http:`/`https:` URLs via `new URL(input).href` and, when
 * `allowDomainProperty` is true, normalizes `sc-domain:<host>` to lowercase.
 */
export function siteUrlCodec(options?: {
	readonly allowDomainProperty?: boolean
	readonly name?: string
}): Codec {
	const allowDomainProperty = options?.allowDomainProperty === true
	const label = options?.name ?? 'siteUrl'

	const normalize = (input: string): string => {
		if (allowDomainProperty && /^sc-domain:/i.test(input)) {
			const domain = input.slice('sc-domain:'.length)
			if (!domain || /\s|\//.test(domain)) {
				throw invalidCodecValue(
					`Invalid ${label} value "${input}": expected "sc-domain:<domain>" without spaces or slashes.`,
				)
			}
			return `sc-domain:${domain.toLowerCase()}`
		}
		let parsed: URL
		try {
			parsed = new URL(input)
		} catch {
			throw invalidCodecValue(
				`Invalid ${label} value "${input}": expected an http(s) URL${allowDomainProperty ? ' or "sc-domain:<domain>"' : ''}.`,
			)
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			throw invalidCodecValue(
				`Invalid ${label} value "${input}": expected an http(s) URL${allowDomainProperty ? ' or "sc-domain:<domain>"' : ''}.`,
			)
		}
		return parsed.href
	}

	const examples: readonly [string, ...string[]] = allowDomainProperty
		? ['https://example.com/', 'sc-domain:example.com']
		: ['https://example.com/']
	const looseExamples = allowDomainProperty
		? [
				'https://example.com',
				'https://EXAMPLE.COM',
				'sc-domain:EXAMPLE.COM',
				'SC-DOMAIN:Example.Org',
			]
		: ['https://example.com', 'https://EXAMPLE.COM']

	return {
		decode: normalize,
		encode: normalize,
		examples,
		looseExamples,
	}
}

/**
 * Verifies P-0009 §5.7 codec laws for a single codec:
 * 1. At least one canonical example is provided.
 * 2. Every canonical example satisfies `decode(c) === c` and `decode(encode(c)) === c`.
 * 3. Every loose example decodes to a canonical `c` satisfying `decode(encode(c)) === c`.
 */
export function verifyCodecLaws(name: string, codec: Codec): void {
	if (!Array.isArray(codec.examples) || codec.examples.length === 0) {
		throw new Error(`Codec "${name}" must provide at least one example.`)
	}
	for (const example of codec.examples) {
		const normalized = codec.decode(example)
		if (normalized !== example) {
			throw new Error(
				`Codec "${name}" example "${example}" is not canonical: decode("${example}") returned "${normalized}".`,
			)
		}
		const encoded = codec.encode(example)
		const decoded = codec.decode(encoded)
		if (decoded !== example) {
			throw new Error(
				`Codec "${name}" violates decode(encode(c)) === c for "${example}": encode returned "${encoded}", decode returned "${decoded}".`,
			)
		}
	}
	for (const loose of codec.looseExamples ?? []) {
		const canonical = codec.decode(loose)
		const encoded = codec.encode(canonical)
		const roundTripped = codec.decode(encoded)
		if (roundTripped !== canonical) {
			throw new Error(
				`Codec "${name}" violates round-trip law for loose input "${loose}": canonical="${canonical}", encoded="${encoded}", decoded="${roundTripped}".`,
			)
		}
		if (codec.decode(canonical) !== canonical) {
			throw new Error(
				`Codec "${name}" canonical output "${canonical}" for loose input "${loose}" is not idempotent under decode.`,
			)
		}
	}
}
