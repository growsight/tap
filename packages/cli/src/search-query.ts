import { TapError } from '@celados/tap-core'

const MAX_QUERY_LENGTH = 256
const EXPLICIT_REGEX_RE = /^\/(.+)\/([a-z]*)$/
const IMPLICIT_REGEX_META_RE = /[|^$*+?()[\]\\]/
const ALLOWED_REGEX_FLAGS = new Set(['i', 'm', 's', 'u'])

export type CompiledSearchQuery =
	| {
			mode: 'regex'
			raw: string
			lowerRaw: string
			regex: RegExp
	  }
	| {
			mode: 'tokens'
			raw: string
			lowerRaw: string
			tokens: readonly string[]
	  }

/**
 * Split camelCase / PascalCase / snake_case / kebab-case / dotted / slashed identifiers
 * into lowercase space-separated words so `domain_rating`, `domainRating`, and `domain rating`
 * all match the same symbol.
 */
export function normalizeIdentifierText(text: string): string {
	return text
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
		.replace(/[_\-/.:]+/g, ' ')
		.toLowerCase()
		.replace(/\s+/g, ' ')
		.trim()
}

/** `/pattern/flags`: a regex even when the pattern holds a `/`. */
export function isExplicitRegex(rawQuery: string): boolean {
	return EXPLICIT_REGEX_RE.test(rawQuery.trim())
}

export function compileSearchQuery(rawQuery: string): CompiledSearchQuery {
	const trimmed = rawQuery.trim()
	if (trimmed.length === 0) {
		throw new TapError({
			kind: 'InvalidParams',
			message: 'Search query `q` must not be empty.',
			suggestions: [
				"Pass space-separated keywords (e.g. 'domain rating') or a regex (e.g. 'backlink|refdomain').",
			],
		})
	}
	if (trimmed.length > MAX_QUERY_LENGTH) {
		throw new TapError({
			kind: 'InvalidParams',
			message: `Search query \`q\` is too long (${trimmed.length} chars; max ${MAX_QUERY_LENGTH}).`,
		})
	}

	const lowerRaw = trimmed.toLowerCase()
	const explicit = EXPLICIT_REGEX_RE.exec(trimmed)
	if (explicit) {
		const pattern = explicit[1]!
		const flags = explicit[2]!
		const seenFlags = new Set<string>()
		for (const ch of flags) {
			if (!ALLOWED_REGEX_FLAGS.has(ch) || seenFlags.has(ch)) {
				throw new TapError({
					kind: 'InvalidParams',
					message: `Unsupported regex flag "${ch}" in query "${trimmed}". Allowed flags: i, m, s, u.`,
				})
			}
			seenFlags.add(ch)
		}
		try {
			return {
				mode: 'regex',
				raw: trimmed,
				lowerRaw,
				regex: new RegExp(pattern, flags),
			}
		} catch (err) {
			throw new TapError({
				kind: 'InvalidParams',
				message: `Invalid regular expression "${trimmed}": ${err instanceof Error ? err.message : String(err)}`,
				suggestions: [
					'Escape special regex characters with \\ or use plain space-separated keywords.',
				],
			})
		}
	}

	if (IMPLICIT_REGEX_META_RE.test(trimmed)) {
		// Smart-case: case-insensitive when all-lowercase, case-sensitive when any uppercase letter is present.
		const flags = /[A-Z]/.test(trimmed) ? '' : 'i'
		try {
			return {
				mode: 'regex',
				raw: trimmed,
				lowerRaw,
				regex: new RegExp(trimmed, flags),
			}
		} catch (err) {
			throw new TapError({
				kind: 'InvalidParams',
				message: `Invalid regular expression "${trimmed}": ${err instanceof Error ? err.message : String(err)}`,
				suggestions: [
					'Escape special regex characters with \\ or wrap a literal search without regex metacharacters.',
				],
			})
		}
	}

	const normalized = normalizeIdentifierText(trimmed)
	const tokens =
		normalized.length > 0
			? [...new Set(normalized.split(' ').filter(Boolean))]
			: [...new Set(lowerRaw.split(/\s+/).filter(Boolean))]

	return {
		mode: 'tokens',
		raw: trimmed,
		lowerRaw,
		tokens,
	}
}
