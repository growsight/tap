const JS_RESERVED = new Set([
	'break',
	'case',
	'catch',
	'class',
	'const',
	'continue',
	'debugger',
	'default',
	'delete',
	'do',
	'else',
	'enum',
	'export',
	'extends',
	'false',
	'finally',
	'for',
	'function',
	'if',
	'import',
	'in',
	'instanceof',
	'new',
	'null',
	'return',
	'super',
	'switch',
	'this',
	'throw',
	'true',
	'try',
	'typeof',
	'var',
	'void',
	'while',
	'with',
	'yield',
	'implements',
	'interface',
	'let',
	'package',
	'private',
	'protected',
	'public',
	'static',
])

function splitWords(input: string): string[] {
	return input
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replace(/[^a-zA-Z0-9]+/g, ' ')
		.trim()
		.split(/\s+/)
		.filter((w) => w.length > 0)
}

export function isReservedWord(name: string): boolean {
	return JS_RESERVED.has(name)
}

export function toCamelCase(input: string): string {
	const words = splitWords(input)
	if (words.length === 0) return 'call'
	const result = words
		.map((word, idx) => {
			const lower = word.toLowerCase()
			if (idx === 0) return lower
			return lower.charAt(0).toUpperCase() + lower.slice(1)
		})
		.join('')
	return sanitizePropertyName(result)
}

export function toPascalCase(input: string): string {
	const words = splitWords(input)
	if (words.length === 0) return 'Params'
	const out = words
		.map((word) => {
			const lower = word.toLowerCase()
			return lower.charAt(0).toUpperCase() + lower.slice(1)
		})
		.join('')
	return /^[0-9]/.test(out) ? `_${out}` : out
}

export function toKebabCase(input: string): string {
	const words = splitWords(input)
	if (words.length === 0) return 'default'
	return words.map((w) => w.toLowerCase()).join('-')
}

/** Valid JS object property name (allows reserved words like `delete`, `public`, `default`). */
export function sanitizePropertyName(name: string): string {
	let out = name.replace(/[^a-zA-Z0-9_$]/g, '_')
	if (/^[0-9]/.test(out)) out = `_${out}`
	return out
}

const RESERVED_TYPE_NAMES = new Set([
	'Array',
	'ReadonlyArray',
	'Record',
	'Partial',
	'Required',
	'Readonly',
	'Pick',
	'Omit',
	'Exclude',
	'Extract',
	'NonNullable',
	'Parameters',
	'ReturnType',
	'Promise',
	'Object',
	'String',
	'Number',
	'Boolean',
	'Symbol',
	'BigInt',
	'Function',
	'Date',
	'RegExp',
	'Error',
	'Map',
	'Set',
	'WeakMap',
	'WeakSet',
	'URL',
	'Response',
	'Request',
	'Headers',
	'FormData',
	'Uint8Array',
	'Buffer',
	'unknown',
	'any',
	'never',
	'void',
	'null',
	'undefined',
	'object',
	'string',
	'number',
	'boolean',
	'bigint',
	'symbol',
])

/** Valid standalone JS identifier (suffixes reserved words with `_`). */
export function sanitizeIdentifier(name: string): string {
	const prop = sanitizePropertyName(name)
	return JS_RESERVED.has(prop) ? `${prop}_` : prop
}

/**
 * Valid TypeScript type alias name that preserves clean upstream identifiers
 * while normalizing punctuation and avoiding built-in global type shadowing.
 */
export function toSafeTypeName(rawName: string): string {
	const validIdent = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawName)
	const candidate = validIdent ? rawName : toPascalCase(rawName)
	if (JS_RESERVED.has(candidate) || RESERVED_TYPE_NAMES.has(candidate)) {
		return `${candidate}Model`
	}
	return candidate
}

export function sanitizeDocLine(text: string | undefined): string | undefined {
	if (!text) return undefined
	const cleaned = text.replace(/\*\//g, '* /').replace(/\s+/g, ' ').trim()
	return cleaned.length > 0 ? cleaned : undefined
}
