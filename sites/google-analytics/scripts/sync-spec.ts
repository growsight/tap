// Snapshot the GA4 Data and Admin Discovery documents (v1beta and v1alpha).
// Usage: bun sites/google-analytics/scripts/sync-spec.ts
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const DOCUMENTS = [
	['analyticsdata', 'v1beta'],
	['analyticsadmin', 'v1beta'],
	['analyticsdata', 'v1alpha'],
	['analyticsadmin', 'v1alpha'],
] as const

for (const [api, version] of DOCUMENTS) {
	const url = `https://${api}.googleapis.com/$discovery/rest?version=${version}`
	const response = await fetch(url)
	if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
	const file = join(import.meta.dir, '..', 'spec', `${api}.${version}.json`)
	writeFileSync(file, `${JSON.stringify(await response.json(), null, '\t')}\n`)
	console.log(`${api} ${version} -> ${file}`)
}
