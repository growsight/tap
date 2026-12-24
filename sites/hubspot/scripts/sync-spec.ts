// Snapshot every public HubSpot OpenAPI contract from the API catalog.
// Usage: bun sites/hubspot/scripts/sync-spec.ts
//
// One contract per catalog entry, one domain per contract. No subset list:
// what to call is decided at runtime (token scopes, context guards).
// Version: the highest numbered version (keeps the v3/v4 call signatures),
// otherwise the newest dated release, preferring LATEST over STABLE over
// DEVELOPER_PREVIEW.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const CATALOG_URL = 'https://api.hubspot.com/public/api/spec/v1/specs'
const SPEC_DIR = join(import.meta.dir, '..', 'spec')

// Domain names the site already published under, kept stable.
const DOMAIN_ALIASES: Record<string, string> = {
	'CRM/Crm Owners': 'owners',
	'Marketing/Campaigns Public Api': 'campaigns',
}
const STAGE_RANK: Record<string, number> = {
	LATEST: 0,
	STABLE: 1,
	DEVELOPER_PREVIEW: 2,
}

type CatalogVersion = { version: string; stage: string; openApi: string }
type CatalogEntry = { name: string; group: string; versions: CatalogVersion[] }

export type HubSpotSpecIndexEntry = {
	file: string
	domain: string
	name: string
	group: string
	version: string
	stage: string
}

function camel(words: string): string {
	const parts = words
		.replace(/[^A-Za-z0-9]+/g, ' ')
		.trim()
		.split(/\s+/)
	return parts
		.map((p, i) =>
			i === 0
				? p.charAt(0).toLowerCase() + p.slice(1)
				: p.charAt(0).toUpperCase() + p.slice(1),
		)
		.join('')
}

function kebab(camelName: string): string {
	return camelName.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
}

function pickVersion(entry: CatalogEntry): CatalogVersion {
	const numbered = entry.versions
		.filter((v) => /^\d+$/.test(v.version))
		.sort((a, b) => Number(b.version) - Number(a.version))
	if (numbered[0]) return numbered[0]
	const dated = [...entry.versions].sort(
		(a, b) =>
			(STAGE_RANK[a.stage] ?? 9) - (STAGE_RANK[b.stage] ?? 9) ||
			b.version.localeCompare(a.version),
	)
	if (!dated[0]) throw new Error(`${entry.group}/${entry.name}: no versions`)
	return dated[0]
}

const catalog = (await (await fetch(CATALOG_URL)).json()) as {
	results: CatalogEntry[]
}
// CRM first, so CRM contracts keep the bare name when another group shares it.
const entries = [...catalog.results].sort(
	(a, b) =>
		Number(b.group === 'CRM') - Number(a.group === 'CRM') ||
		a.group.localeCompare(b.group) ||
		a.name.localeCompare(b.name),
)
const index: HubSpotSpecIndexEntry[] = []
const taken = new Set<string>()
for (const entry of entries) {
	const key = `${entry.group}/${entry.name}`
	let domain = DOMAIN_ALIASES[key] ?? camel(entry.name)
	if (taken.has(domain)) domain = camel(`${entry.group} ${entry.name}`)
	if (taken.has(domain))
		throw new Error(`Domain collision: ${key} -> ${domain}`)
	taken.add(domain)
	const version = pickVersion(entry)
	index.push({
		file: `spec/${kebab(domain)}.json`,
		domain,
		name: entry.name,
		group: entry.group,
		version: version.version,
		stage: version.stage,
	})
}

async function fetchJson(url: string): Promise<unknown> {
	for (let attempt = 1; ; attempt++) {
		try {
			const response = await fetch(url, {
				headers: { accept: 'application/json' },
			})
			if (response.ok) return await response.json()
			if (response.status < 500 && response.status !== 429)
				throw new Error(`${url}: HTTP ${response.status}`)
			if (attempt >= 4) throw new Error(`${url}: HTTP ${response.status}`)
		} catch (error) {
			if (attempt >= 4) throw error
		}
		await Bun.sleep(500 * 2 ** attempt)
	}
}

// A few at a time: the catalog host resets bursts of connections.
const documents: { item: HubSpotSpecIndexEntry; document: unknown }[] = []
const queue = [...index]
await Promise.all(
	Array.from({ length: 6 }, async () => {
		for (let item = queue.shift(); item; item = queue.shift()) {
			const entry = entries.find(
				(e) => e.name === item!.name && e.group === item!.group,
			)!
			const url = entry.versions.find(
				(v) => v.version === item!.version,
			)!.openApi
			documents.push({ item, document: await fetchJson(url) })
		}
	}),
)

mkdirSync(SPEC_DIR, { recursive: true })
for (const file of readdirSync(SPEC_DIR))
	if (file.endsWith('.json')) rmSync(join(SPEC_DIR, file))
for (const { item, document } of documents)
	writeFileSync(
		join(SPEC_DIR, '..', item.file),
		`${JSON.stringify(document, null, '\t')}\n`,
	)
index.sort((a, b) => a.domain.localeCompare(b.domain))
writeFileSync(
	join(SPEC_DIR, 'index.json'),
	`${JSON.stringify(index, null, '\t')}\n`,
)
console.log(`hubspot: ${index.length} contracts -> ${SPEC_DIR}`)
