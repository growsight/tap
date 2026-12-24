// Snapshot the Google Play Android Developer v3 Discovery document.
// Usage: bun sites/google-play/scripts/sync-spec.ts
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SOURCE_URL =
	'https://androidpublisher.googleapis.com/$discovery/rest?version=v3'
const OUT_FILE = join(import.meta.dir, '..', 'spec', 'androidpublisher.v3.json')

const response = await fetch(SOURCE_URL)
if (!response.ok) throw new Error(`${SOURCE_URL}: HTTP ${response.status}`)
const doc = (await response.json()) as {
	name?: string
	version?: string
	revision?: string
}
if (doc.name !== 'androidpublisher' || doc.version !== 'v3')
	throw new Error(
		`${SOURCE_URL}: unexpected document ${doc.name} ${doc.version}`,
	)
writeFileSync(OUT_FILE, `${JSON.stringify(doc, null, '\t')}\n`)
console.log(
	`androidpublisher ${doc.version} (rev ${doc.revision ?? 'unknown'}) -> ${OUT_FILE}`,
)
