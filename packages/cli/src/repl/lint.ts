// Tap's own lint over a turn's AST, before checkout: imports have nothing to
// load, `tap` is the frozen project and not an API namespace (its fields are
// a static whitelist, no installed site is consulted), and slicing
// `JSON.stringify()` in output only hides data argc already folds to a file.
import { ReplError } from '@celados/argc-repl'

type AstNode = {
	type: string
	loc?: { start?: { line: number; column: number } } | null
	[key: string]: unknown
}

const FUNCTION_BOUNDARY_TYPES = new Set([
	'FunctionDeclaration',
	'FunctionExpression',
	'ArrowFunctionExpression',
])
const SLICE_METHODS = new Set(['slice', 'substring', 'substr'])

function isAstNode(value: unknown): value is AstNode {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as { type?: unknown }).type === 'string'
	)
}

function child(node: AstNode, key: string): AstNode | undefined {
	const value = node[key]
	return isAstNode(value) ? value : undefined
}

function children(node: AstNode): AstNode[] {
	const out: AstNode[] = []
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) out.push(...value.filter(isAstNode))
		else if (isAstNode(value)) out.push(value)
	}
	return out
}

function isMemberCall(node: AstNode, object: string, methods: Set<string>) {
	if (node.type !== 'CallExpression') return false
	const callee = child(node, 'callee')
	if (callee?.type !== 'MemberExpression') return false
	const obj = child(callee, 'object')
	const prop = child(callee, 'property')
	return (
		(object === '*' ||
			(obj?.type === 'Identifier' && obj['name'] === object)) &&
		prop?.type === 'Identifier' &&
		methods.has(String(prop['name']))
	)
}

function isTruncation(node: AstNode): boolean {
	if (!isMemberCall(node, '*', SLICE_METHODS)) return false
	const object = child(child(node, 'callee')!, 'object')
	return (
		object !== undefined && isMemberCall(object, 'JSON', new Set(['stringify']))
	)
}

function findTruncation(node: AstNode): AstNode | undefined {
	if (isTruncation(node)) return node
	for (const next of children(node)) {
		const hit = findTruncation(next)
		if (hit) return hit
	}
	return undefined
}

function importedSpecifiers(root: AstNode): Map<string, AstNode> {
	const found = new Map<string, AstNode>()
	const walk = (node: AstNode) => {
		const source =
			node.type === 'ImportDeclaration' || node.type === 'ImportExpression'
				? child(node, 'source')
				: node.type === 'CallExpression' &&
					  child(node, 'callee')?.type === 'Identifier' &&
					  child(node, 'callee')!['name'] === 'require'
					? (node['arguments'] as unknown[]).find(isAstNode)
					: undefined
		if (source?.type === 'Literal' && typeof source['value'] === 'string')
			found.set(source['value'], node)
		children(node).forEach(walk)
	}
	walk(root)
	return found
}

function at(node: AstNode) {
	const line = node.loc?.start?.line ?? 1
	return { line, column: (node.loc?.start?.column ?? 0) + 1 }
}

function denied(message: string, node: AstNode, hint: string): never {
	throw new ReplError('LINT_DENIED', message, {
		input: true,
		hint,
		...at(node),
	})
}

/** The fields of the `tap` context; anything else under `tap` is a mistake. */
const CONTEXT_FIELDS = new Set([
	'project',
	'description',
	'readOnly',
	'sites',
	'pins',
])

const CALL_HINT =
	"Call operations directly with top-level call(): await call('posthog/alerts/list', { project_id: '1' }). Files use file(path) (tap @doc.peek tap.d.ts)."

function memberName(node: AstNode): string | undefined {
	const prop = child(node, 'property')
	if (!prop) return undefined
	if (!node['computed'] && prop.type === 'Identifier')
		return String(prop['name'])
	if (prop.type === 'Literal' && typeof prop['value'] === 'string')
		return prop['value']
	return undefined
}

/** `tap.posthog.alerts.list` → `['tap', 'posthog', 'alerts', 'list']`; dynamic parts end it. */
function memberPath(node: AstNode): string[] | undefined {
	if (node.type === 'Identifier') return [String(node['name'])]
	if (node.type !== 'MemberExpression') return undefined
	const object = child(node, 'object')
	const head = object ? memberPath(object) : undefined
	if (!head) return undefined
	const name = memberName(node)
	return name === undefined ? head : [...head, name]
}

/**
 * Whether a function has a parameter `tap`, shadowing the context. argc-repl
 * refuses every other binding named `tap` (`const`, `var`, `catch`, default
 * values, destructuring) as reserved before this lint runs.
 */
function declaresTap(node: AstNode): boolean {
	return (
		FUNCTION_BOUNDARY_TYPES.has(node.type) &&
		(node['params'] as unknown[]).some(
			(param) =>
				isAstNode(param) &&
				param.type === 'Identifier' &&
				param['name'] === 'tap',
		)
	)
}

/**
 * The outermost `tap.<x>…` whose `<x>` is not a context field: `tap.posthog.*`,
 * `tap.call()`, `tap.fs.*`. A parameter named `tap` is not the context; the
 * computed keys of a valid `tap.<field>[expr]` are checked too.
 */
function findContextMisuse(
	node: AstNode,
	shadowed = false,
): { node: AstNode; path: string[] } | undefined {
	const local = shadowed || declaresTap(node)
	if (!local && node.type === 'MemberExpression') {
		const path = memberPath(node)
		if (
			path &&
			path[0] === 'tap' &&
			path.length > 1 &&
			!CONTEXT_FIELDS.has(path[1]!)
		)
			return { node, path }
	}
	for (const next of children(node)) {
		const hit = findContextMisuse(next, local)
		if (hit) return hit
	}
	return undefined
}

const FILE_HINT =
	"Files use file(path): await file('out/rows.json').write(rows) (tap @doc.peek tap.d.ts::TapFile)."

/** What the author of `tap.<path>` most likely meant. */
function misuseHint(path: readonly string[]): string {
	const [, head] = path
	if (head === 'fs' || head === 'files') return FILE_HINT
	if (head === 'context')
		return '`tap` itself is the project: read tap.project, tap.pins, tap.readOnly or tap.sites without await.'
	if (head === 'scopes')
		return "tap.scopes is gone: a single pinned value fills its param when you omit it (await call('google/searchconsole/searchAnalytics/query', { startDate, endDate })), and tap.pins['<site>'].<pin> lists every pinned value as an array."
	if (head === 'id') return 'The project name is tap.project.'
	if (head === 'call' || head === 'file')
		return `${head} is a top-level global: ${head === 'call' ? "await call('<site>/<domain>/<fn>', params)" : "file('out.json')"} (tap @doc.peek tap.d.ts).`
	if (path.length >= 3)
		return `Call operations by path: await call('${path.slice(1).join('/')}', params). Find paths with tap search '${path[1]}/**/<word>*'.`
	return CALL_HINT
}

const NODE_MODULES = new Set(
	'buffer child_process crypto events fs fs/promises http https net os path process stream url util zlib'.split(
		' ',
	),
)

/** An import of a site points at `call`; of a Node module, at `file`. */
function importHint(specifier: string): string {
	if (
		specifier.startsWith('node:') ||
		NODE_MODULES.has(specifier) ||
		!/^[a-z][a-z0-9-]*(\/[a-z][a-z0-9-]*)*$/.test(specifier)
	)
		return `${FILE_HINT} There is no process or network access.`
	return `Call its operations by path: await call('${specifier}/<domain>/<fn>', params); find them with tap list ${specifier}.`
}

export function lintTapProgram(ast: unknown): void {
	if (!isAstNode(ast)) return
	const program = ast
	for (const [specifier, node] of importedSpecifiers(program))
		denied(
			`"${specifier}" cannot be imported: the REPL has no modules.`,
			node,
			importHint(specifier),
		)

	const misuse = findContextMisuse(program)
	if (misuse) {
		const { line, column } = at(misuse.node)
		denied(
			`Line ${line}:${column}: "tap" is the frozen session project (fields: ${[...CONTEXT_FIELDS].join(', ')}), not an API namespace.`,
			misuse.node,
			misuseHint(misuse.path),
		)
	}

	const body = program['body'] as AstNode[]
	const last = body.at(-1)
	const walk = (node: AstNode, insideFunction: boolean) => {
		const output =
			node.type === 'ReturnStatement'
				? child(node, 'argument')
				: node === last && node.type === 'ExpressionStatement'
					? child(node, 'expression')
					: undefined
		if (!insideFunction && output) {
			const hit = findTruncation(output)
			if (hit)
				denied(
					'no-text-truncation: do not slice JSON.stringify() in the output value.',
					hit,
					'Return the structured value: tap folds large output into $tap.truncated.outFile and keeps it in `_`.',
				)
		}
		if (
			isMemberCall(
				node,
				'console',
				new Set(['log', 'info', 'debug', 'warn', 'error']),
			)
		)
			for (const arg of (node['arguments'] as unknown[]).filter(isAstNode)) {
				const hit = findTruncation(arg)
				if (hit)
					denied(
						'no-text-truncation: do not slice JSON.stringify() in console output.',
						hit,
						'Log full entries or end with a structured value; tap folds oversized logs into $tap.truncated.outFile.',
					)
			}
		const inside = insideFunction || FUNCTION_BOUNDARY_TYPES.has(node.type)
		for (const next of children(node)) walk(next, inside)
	}
	walk(program, false)
}
