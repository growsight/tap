// Sync the PageSpeed Insights v5 Discovery document (single read-only method).
// Usage: bun sites/pagespeed/scripts/sync-spec.ts [path-to-downloaded-discovery.json]
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SOURCE_URL =
	'https://pagespeedonline.googleapis.com/$discovery/rest?version=v5'
const OUT_FILE = join(import.meta.dir, '..', 'spec', 'pagespeedonline.v5.json')

const local = process.argv[2]
const text = local
	? readFileSync(local, 'utf8')
	: await fetch(SOURCE_URL).then(async (res) => {
			if (!res.ok) throw new Error(`GET ${SOURCE_URL} -> ${res.status}`)
			return await res.text()
		})
const doc = JSON.parse(text) as {
	version?: string
	resources?: Record<string, { methods?: Record<string, unknown> }>
}
if (doc.version !== 'v5' || !doc.resources?.['pagespeedapi']?.methods)
	throw new Error('Unexpected PageSpeed Discovery document shape')

writeFileSync(OUT_FILE, `${JSON.stringify(doc, null, '\t')}\n`)
console.log(
	`wrote ${OUT_FILE}: ${Object.keys(doc.resources['pagespeedapi'].methods).join(', ')}`,
)
