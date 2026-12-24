import { createAuthedFetch } from '@celados/tap-core'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { peekCatalog } from '../../../packages/cli/src/discovery/peek.ts'
import { searchCatalog } from '../../../packages/cli/src/discovery/search.ts'
import { linkLocalSite } from '../../../packages/cli/src/installed-sites.ts'
import {
	resolveTapPaths,
	type TapPaths,
} from '../../../packages/cli/src/paths.ts'
import { checkProjects } from '../../../packages/cli/src/project-check.ts'
import { linkedCatalog } from '../../../packages/cli/test/support/catalog.ts'
import { siteTestKit } from '../../../packages/core/test/support/site-sdk.ts'
import * as execute from '../gen/execute.ts'

const { auth, manifest } = execute
const { createSdk, operations } = siteTestKit(
	execute,
	join(import.meta.dir, '..'),
)

const SITE_DIR = resolve(import.meta.dir, '..')
const API_KEY = 'AIzaSy_test_secret_pagespeed_key_123'

function recordingFetch(urls: URL[]) {
	return (async (input: string | URL | Request) => {
		const url = new URL(String(input))
		urls.push(url)
		return Response.json({
			id: 'https://example.com/',
			lighthouseResult: { categories: { seo: { score: 0.9 } } },
		})
	}) as unknown as typeof fetch
}

function sdkWith(urls: URL[], credentials: Record<string, string>) {
	return createSdk({
		fetch: createAuthedFetch({
			auth,
			allowedOrigins: manifest.allowedOrigins,
			lib: manifest.lib,
			credentials,
			baseFetch: recordingFetch(urls),
		}),
	})
}

describe('sites/pagespeed', () => {
	test('sends the apiKey as the `key` query parameter and repeats multi-value categories', async () => {
		const urls: URL[] = []
		const res = await sdkWith(urls, {
			apiKey: API_KEY,
		}).pagespeedapi.runpagespeed({
			url: 'https://example.com/',
			strategy: 'MOBILE',
			category: ['PERFORMANCE', 'SEO'],
			locale: 'zh-CN',
		})
		expect(res).toMatchObject({ id: 'https://example.com/' })
		const url = urls[0]!
		expect(url.origin + url.pathname).toBe(
			'https://pagespeedonline.googleapis.com/pagespeedonline/v5/runPagespeed',
		)
		expect(url.searchParams.getAll('category')).toEqual(['PERFORMANCE', 'SEO'])
		expect(url.searchParams.get('key')).toBe(API_KEY)
		expect(url.searchParams.get('strategy')).toBe('MOBILE')
		expect(url.searchParams.get('url')).toBe('https://example.com/')
		expect(url.searchParams.get('locale')).toBe('zh-CN')
	})

	test('runs anonymously without a key and rejects invalid parameters before the call', async () => {
		const urls: URL[] = []
		const sdk = sdkWith(urls, {})
		await sdk.pagespeedapi.runpagespeed({ url: 'https://example.com/' })
		expect(urls[0]!.searchParams.has('key')).toBe(false)
		await expect(
			sdk.pagespeedapi.runpagespeed({
				url: 'https://example.com/',
				category: ['seo'] as never,
			}),
		).rejects.toMatchObject({ kind: 'InvalidParams' })
		await expect(
			sdk.pagespeedapi.runpagespeed({
				url: 'https://example.com/',
				category: 'SEO' as never,
			}),
		).rejects.toMatchObject({ kind: 'InvalidParams' })
		expect(urls).toHaveLength(1)
	})

	test('exposes one read, non-billable operation with an optional key', () => {
		expect(operations.operations.map((o) => o.id)).toEqual([
			'pagespeed/pagespeedapi/runpagespeed',
		])
		for (const op of operations.operations) {
			expect(op.effect).toBe('read')
			expect(op.method).toBe('GET')
			expect(op.billable).toBeFalsy()
		}
		expect(manifest.allowedOrigins).toEqual([
			'https://pagespeedonline.googleapis.com',
		])
		expect(manifest.requiredCredentials).toEqual([])
	})

	test('search and peek cover the site through the catalog', async () => {
		const catalog = linkedCatalog([SITE_DIR])
		try {
			const found = await searchCatalog(catalog.store, {
				q: 'runpagespeed',
				limit: 5,
			})
			expect(found.text).toContain('pagespeed/pagespeedapi/runpagespeed,r')
			const peeked = await peekCatalog(
				catalog.store,
				{ targets: ['pagespeed/pagespeedapi/runpagespeed'] },
				catalog.paths.cacheDir,
			)
			expect(peeked.text).toContain('category?:')
			expect(peeked.text).toContain('MOBILE')
		} finally {
			catalog.dispose()
		}
	})
})

describe('sites/pagespeed projects', () => {
	let workDir: string
	let paths: TapPaths
	const saved: Record<string, string | undefined> = {}

	beforeEach(() => {
		workDir = mkdtempSync(join(tmpdir(), 'tap-pagespeed-ctx-'))
		for (const name of ['TAP_HOME', 'TAP_CONFIG', 'TEST_PAGESPEED_KEY'])
			saved[name] = process.env[name]
		process.env['TAP_HOME'] = join(workDir, '.tap')
		delete process.env['TAP_CONFIG']
		process.env['TEST_PAGESPEED_KEY'] = API_KEY
		paths = resolveTapPaths()
		linkLocalSite(paths, SITE_DIR)
	})

	afterEach(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name]
			else process.env[name] = value
		}
		rmSync(workDir, { recursive: true, force: true })
	})

	test('pagespeed(acc) probes with the referenced key; pagespeed() is a ready anonymous binding', async () => {
		writeFileSync(
			paths.configPath,
			`import { defineTap, pagespeed } from '@celados/tap/config'
const keyed = pagespeed.account({ apiKey: 'env:TEST_PAGESPEED_KEY' })
export default defineTap({
	celados: [pagespeed(keyed)],
	anon: [pagespeed()],
})
`,
		)
		const urls: URL[] = []
		const keyed = await checkProjects(
			{ project: 'celados', probe: true },
			recordingFetch(urls),
		)
		expect(keyed.projects[0]!.probe).toEqual({
			pagespeed: { status: 'ok', httpStatus: 200 },
		})
		expect(urls[0]!.searchParams.get('key')).toBe(API_KEY)
		expect(urls[0]!.searchParams.get('category')).toBe('SEO')

		urls.length = 0
		const anon = await checkProjects(
			{ project: 'anon', probe: true },
			recordingFetch(urls),
		)
		expect(anon.projects[0]!.probe!['pagespeed']).toMatchObject({
			status: 'ok',
		})
		expect(urls[0]!.searchParams.has('key')).toBe(false)
	})
})
