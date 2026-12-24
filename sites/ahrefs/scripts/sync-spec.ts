// Snapshot the Ahrefs API v3 OpenAPI specification.
// Usage: bun sites/ahrefs/scripts/sync-spec.ts
//
// Normalization only (P-0004): upstream appends `.<method>` to every
// operationId (including single-method endpoints and `social-media.post.post`).
// Strip the redundant suffix on single-method paths, and on the primary method
// (`get`, or `post` when there is no `get`) of multi-method paths so generated
// names stay clean (`siteExplorer/domainRating`, `subscriptionInformation/limitsAndUsage`).
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SOURCE_URL = 'https://docs.ahrefs.com/openapi.json'
const OUT_FILE = join(import.meta.dir, '..', 'spec', 'ahrefs.json')
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const

type Json = Record<string, unknown>

const response = await fetch(SOURCE_URL)
if (!response.ok) throw new Error(`${SOURCE_URL}: HTTP ${response.status}`)
const doc = (await response.json()) as {
	openapi?: string
	paths?: Record<string, Json>
}
if (!doc.openapi || !doc.paths)
	throw new Error(`${SOURCE_URL}: unexpected OpenAPI document shape`)

for (const item of Object.values(doc.paths)) {
	const methods = METHODS.filter((m) => m in item)
	const primary =
		methods.length === 1
			? methods[0]
			: methods.includes('get')
				? 'get'
				: methods.includes('post')
					? 'post'
					: undefined
	if (!primary) continue
	const op = item[primary] as Json
	const id = op['operationId']
	const suffix = `.${primary}`
	if (typeof id === 'string' && id.endsWith(suffix)) {
		op['operationId'] = id.slice(0, -suffix.length)
	}
}

writeFileSync(OUT_FILE, `${JSON.stringify(doc, null, '\t')}\n`)
console.log(
	`ahrefs openapi ${doc.openapi}: ${Object.keys(doc.paths).length} paths -> ${OUT_FILE}`,
)
