// Snapshot the Google Ads API Discovery document.
// Usage: bun sites/google-ads/scripts/sync-spec.ts
// Bump VERSION together with `spec.file` and v26 references in site.ts.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const VERSION = 'v26'
const SOURCE_URL = `https://googleads.googleapis.com/$discovery/rest?version=${VERSION}`
const OUT_FILE = join(
	import.meta.dir,
	'..',
	'spec',
	`googleads.${VERSION}.json`,
)

const response = await fetch(SOURCE_URL)
if (!response.ok) throw new Error(`${SOURCE_URL}: HTTP ${response.status}`)
const doc = (await response.json()) as {
	name?: string
	version?: string
	revision?: string
}
if (doc.name !== 'googleads' || doc.version !== VERSION)
	throw new Error(
		`${SOURCE_URL}: unexpected document ${doc.name} ${doc.version}`,
	)
writeFileSync(OUT_FILE, `${JSON.stringify(doc, null, '\t')}\n`)
console.log(
	`googleads ${doc.version} (rev ${doc.revision ?? 'unknown'}) -> ${OUT_FILE}`,
)
