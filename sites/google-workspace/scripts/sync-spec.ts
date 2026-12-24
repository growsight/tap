// Snapshot the Google Workspace Discovery documents (Gmail, Drive, Calendar, Sheets).
// Usage: bun sites/google-workspace/scripts/sync-spec.ts
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const DOCUMENTS = [
	['gmail', 'v1', 'https://gmail.googleapis.com/$discovery/rest?version=v1'],
	['drive', 'v3', 'https://www.googleapis.com/discovery/v1/apis/drive/v3/rest'],
	[
		'calendar',
		'v3',
		'https://www.googleapis.com/discovery/v1/apis/calendar/v3/rest',
	],
	['sheets', 'v4', 'https://sheets.googleapis.com/$discovery/rest?version=v4'],
] as const

for (const [api, version, url] of DOCUMENTS) {
	const response = await fetch(url)
	if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
	const doc = (await response.json()) as { name?: string; version?: string }
	if (doc.name !== api || doc.version !== version)
		throw new Error(`${url}: unexpected document ${doc.name} ${doc.version}`)
	const file = join(import.meta.dir, '..', 'spec', `${api}.${version}.json`)
	writeFileSync(file, `${JSON.stringify(doc, null, '\t')}\n`)
	console.log(`${api} ${version} -> ${file}`)
}
