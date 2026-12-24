// Snapshot the PostHog OpenAPI schema: every operation, nothing pruned.
// Usage: bun sites/posthog/scripts/sync-spec.ts [path-to-downloaded-schema.json]
//
// Normalization only (P-0004): operation IDs lose their tag prefix, and
// components no operation reaches are dropped. Read-only use is a runtime
// matter: a read-only personal API key, or `readOnly: true` on the context.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SOURCE_URL = 'https://us.posthog.com/api/schema/?format=json'
const OUT_FILE = join(import.meta.dir, '..', 'spec', 'posthog.json')

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const

type Json = Record<string, unknown>

// PostHog prefixes operation IDs with their tag (`insights_list`); codegen
// already uses the tag as the domain, so keep `insights.list`, not `insights.insightsList`.
function stripTagPrefix(operation: Json): string {
	const id = String(operation['operationId'])
	const tag = Array.isArray(operation['tags'])
		? String(operation['tags'][0])
		: ''
	return tag && id.startsWith(`${tag}_`) ? id.slice(tag.length + 1) : id
}

function collectRefs(node: unknown, out: Set<string>): void {
	if (Array.isArray(node)) {
		for (const item of node) collectRefs(item, out)
		return
	}
	if (!node || typeof node !== 'object') return
	for (const [key, value] of Object.entries(node)) {
		if (key === '$ref' && typeof value === 'string') out.add(value)
		else collectRefs(value, out)
	}
}

function resolvePointer(root: Json, ref: string): unknown {
	return ref
		.slice(2)
		.split('/')
		.reduce<unknown>((node, key) => (node as Json | undefined)?.[key], root)
}

const source = process.argv[2]
const raw = source
	? readFileSync(source, 'utf8')
	: await (
			await fetch(SOURCE_URL, { headers: { accept: 'application/json' } })
		).text()
const spec = JSON.parse(raw) as Json
const paths: Json = {}
let operations = 0

for (const [path, item] of Object.entries(spec['paths'] as Json)) {
	const kept: Json = {}
	for (const [key, value] of Object.entries(item as Json)) {
		if (!METHODS.includes(key as (typeof METHODS)[number])) {
			kept[key] = value
			continue
		}
		operations++
		const operation = value as Json
		kept[key] = { ...operation, operationId: stripTagPrefix(operation) }
	}
	paths[path] = kept
}

// Transitive closure of component references reachable from the operations.
const pending = new Set<string>()
collectRefs(paths, pending)
const seen = new Set<string>()
while (pending.size) {
	const [ref] = pending
	pending.delete(ref!)
	if (seen.has(ref!) || !ref!.startsWith('#/components/')) continue
	seen.add(ref!)
	collectRefs(resolvePointer(spec, ref!), pending)
}

const components: Record<string, Json> = {}
for (const ref of [...seen].sort()) {
	const [, , section, name] = ref.split('/')
	;(components[section!] ??= {})[name!] = resolvePointer(spec, ref) as Json
}
components['securitySchemes'] = (spec['components'] as Json)[
	'securitySchemes'
] as Json

// One line: the snapshot is ~10 MB, indentation would double it.
writeFileSync(
	OUT_FILE,
	`${JSON.stringify({ openapi: spec['openapi'], info: spec['info'], paths, components })}\n`,
)
console.log(
	`posthog spec: ${Object.keys(paths).length} paths, ${operations} operations, ${seen.size} components -> ${OUT_FILE}`,
)
