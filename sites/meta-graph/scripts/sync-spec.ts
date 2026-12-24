// Snapshot Meta's Graph API SDK specs: every node and enum, nothing pruned.
// Usage: bun sites/meta-graph/scripts/sync-spec.ts [<commit-sha>]
// Pins facebook/facebook-business-sdk-codegen at a commit whose
// api_specs/specs/version.txt matches the site's Graph API version.
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

const REPO = 'facebook/facebook-business-sdk-codegen'
// v27.0 snapshot of 2026-12-18. Bump together with `baseUrl` in site.ts.
const DEFAULT_COMMIT = 'bf93cfa9d04569f9031dea236fddc0dc6ee94b1c'
const VERSION = 'v27.0'
const OUT_FILE = join(import.meta.dir, '..', 'spec', `meta-${VERSION}.json`)

const commit = process.argv[2] ?? DEFAULT_COMMIT
const work = mkdtempSync(join(tmpdir(), 'tap-meta-spec-'))
try {
	const response = await fetch(
		`https://codeload.github.com/${REPO}/tar.gz/${commit}`,
	)
	if (!response.ok) throw new Error(`${commit}: HTTP ${response.status}`)
	const archive = join(work, 'specs.tar.gz')
	await Bun.write(archive, response)
	const tar = Bun.spawn(
		['tar', '-xzf', archive, '-C', work, '--wildcards', '*/api_specs/specs/*'],
		{ stderr: 'inherit' },
	)
	if ((await tar.exited) !== 0) throw new Error('tar failed')
	const root = readdirSync(work).find((name) => name !== 'specs.tar.gz')!
	const dir = join(work, root, 'api_specs', 'specs')
	const version = readFileSync(join(dir, 'version.txt'), 'utf8').trim()
	if (version !== VERSION)
		throw new Error(`${commit} carries ${version}, expected ${VERSION}`)
	const nodes: Record<string, unknown> = {}
	for (const file of readdirSync(dir).sort()) {
		if (!file.endsWith('.json') || file === 'enum_types.json') continue
		nodes[basename(file, '.json')] = JSON.parse(
			readFileSync(join(dir, file), 'utf8'),
		)
	}
	const enums = JSON.parse(readFileSync(join(dir, 'enum_types.json'), 'utf8'))
	writeFileSync(
		OUT_FILE,
		`${JSON.stringify({ version, source: `https://github.com/${REPO}/tree/${commit}/api_specs/specs`, enums, nodes })}\n`,
	)
	console.log(
		`meta spec ${version}: ${Object.keys(nodes).length} nodes, ${enums.length} enums -> ${OUT_FILE}`,
	)
} finally {
	rmSync(work, { recursive: true, force: true })
}
