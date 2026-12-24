// Snapshot the official DataForSEO v3 OpenAPI YAML specification.
// Usage: bun sites/dataforseo/scripts/sync-spec.ts
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SOURCE_URL =
	'https://raw.githubusercontent.com/dataforseo/OpenApiDocumentation/master/openapi_specification.yaml'
const OUT_FILE = join(import.meta.dir, '..', 'spec', 'dataforseo.yaml')

const response = await fetch(SOURCE_URL)
if (!response.ok) throw new Error(`${SOURCE_URL}: HTTP ${response.status}`)
const text = await response.text()
if (!text.startsWith('openapi:'))
	throw new Error(`${SOURCE_URL}: unexpected OpenAPI YAML document`)
writeFileSync(OUT_FILE, text.endsWith('\n') ? text : `${text}\n`)
console.log(`dataforseo: ${text.length} bytes -> ${OUT_FILE}`)
