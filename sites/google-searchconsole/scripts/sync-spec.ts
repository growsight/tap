// Snapshot the Google Search Console v1 Discovery document.
// Usage: bun sites/google-searchconsole/scripts/sync-spec.ts
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SOURCE_URL =
	'https://searchconsole.googleapis.com/$discovery/rest?version=v1'
const OUT_FILE = join(import.meta.dir, '..', 'spec', 'searchconsole.v1.json')

const response = await fetch(SOURCE_URL)
if (!response.ok) throw new Error(`${SOURCE_URL}: HTTP ${response.status}`)
const doc = (await response.json()) as {
	name?: string
	version?: string
	revision?: string
}
if (doc.name !== 'searchconsole' || doc.version !== 'v1')
	throw new Error(
		`${SOURCE_URL}: unexpected document ${doc.name} ${doc.version}`,
	)
writeFileSync(OUT_FILE, `${JSON.stringify(doc, null, '\t')}\n`)
console.log(
	`searchconsole ${doc.version} (rev ${doc.revision ?? 'unknown'}) -> ${OUT_FILE}`,
)
