import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { listInstalledSites } from '../src/installed-sites.ts'
import { resolveTapPaths, type TapPaths } from '../src/paths.ts'

const META_GRAPH = resolve(import.meta.dir, '../../../sites/meta-graph')

describe('renamed libs (meta/ads → meta/graph)', () => {
	let workDir: string
	let paths: TapPaths
	const env: Record<string, string | undefined> = {}

	beforeEach(() => {
		workDir = mkdtempSync(join(tmpdir(), 'tap-rename-'))
		for (const name of ['TAP_HOME', 'TAP_CONFIG']) env[name] = process.env[name]
		process.env['TAP_HOME'] = join(workDir, '.tap')
		delete process.env['TAP_CONFIG']
		paths = resolveTapPaths()
		mkdirSync(paths.libsDir, { recursive: true })
	})

	afterEach(() => {
		for (const [k, value] of Object.entries(env)) {
			if (value === undefined) delete process.env[k]
			else process.env[k] = value
		}
		rmSync(workDir, { recursive: true, force: true })
	})

	test('a linked checkout re-points to the renamed sibling; an npm install is dropped', () => {
		const checkout = join(workDir, 'tap', 'sites')
		mkdirSync(checkout, { recursive: true })
		symlinkSync(META_GRAPH, join(checkout, 'meta-graph'))
		const registry = (packageDir: string, source: 'link' | 'install') =>
			writeFileSync(
				join(paths.libsDir, 'registry.json'),
				JSON.stringify({
					version: 1,
					sites: { 'meta/ads': { packageDir, source } },
				}),
			)

		registry(join(checkout, 'meta-ads'), 'link')
		expect(listInstalledSites(paths).map((s) => s.lib)).toEqual(['meta/graph'])
		const index = readFileSync(join(paths.libsDir, 'registry.json'), 'utf8')
		expect(JSON.parse(index).sites).toEqual({
			'meta/graph': {
				packageDir: join(checkout, 'meta-graph'),
				source: 'link',
			},
		})

		registry(join(paths.libsDir, '_npm/node_modules/x'), 'install')
		expect(listInstalledSites(paths)).toEqual([])
	})
})
