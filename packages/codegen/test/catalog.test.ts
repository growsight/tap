// Contract: the codegen catalog check sees every site directory, so two
// directories declaring one site name fail the build, also when only one of
// them was regenerated.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assertSiteCatalog } from '../src/catalog.ts'

describe('assertSiteCatalog', () => {
	let root: string
	const site = (dir: string, lib: string) => {
		mkdirSync(join(root, dir, 'gen'), { recursive: true })
		writeFileSync(
			join(root, dir, 'gen', 'manifest.json'),
			JSON.stringify({ lib }),
		)
		return join(root, dir)
	}

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'tap-codegen-catalog-'))
	})
	afterEach(() => {
		rmSync(root, { recursive: true, force: true })
	})

	test('two directories declaring one site name are refused', () => {
		const a = site('pagespeed', 'pagespeed')
		const b = site('pagespeed-copy', 'pagespeed')
		expect(() => assertSiteCatalog(root, new Map())).toThrow(
			'Site "pagespeed" is listed twice.',
		)
		expect(() =>
			assertSiteCatalog(
				root,
				new Map([
					[a, 'pagespeed'],
					[b, 'pagespeed'],
				]),
			),
		).toThrow('Site "pagespeed" is listed twice.')
	})

	test('a regenerated site replaces its own committed manifest, not another', () => {
		const a = site('pagespeed', 'old-name')
		site('posthog', 'posthog')
		expect(() =>
			assertSiteCatalog(root, new Map([[a, 'pagespeed']])),
		).not.toThrow()
		expect(() => assertSiteCatalog(root, new Map([[a, 'posthog']]))).toThrow(
			'Site "posthog" is listed twice.',
		)
		expect(() =>
			assertSiteCatalog(root, new Map([[a, 'posthog/extra']])),
		).toThrow('overlaps')
	})
})
