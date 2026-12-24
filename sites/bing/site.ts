import { defineSite } from '@celados/tap-codegen'

import type { runtime } from './runtime.ts'

export const site = defineSite<typeof runtime>({
	lib: 'bing',
	description:
		'Bing Webmaster Tools: site verification, search traffic and query stats, crawl issues, sitemaps, URL submission and blocked URLs.',
	flat: true,
	pins: {
		siteUrl: {
			description: 'Bing Webmaster site URL',
			codec: 'siteUrl',
			unpinned: 'require-explicit',
			discover: {
				operationId: 'bing/getUserSites',
				itemsPath: '',
				idPath: 'Url',
			},
		},
	},
	spec: {
		format: 'openapi',
		file: 'spec/bing.json',
		baseUrl: 'https://ssl.bing.com/webmaster/api.svc',
	},
	transform(t) {
		t.param({ hasParam: 'siteUrl' }, 'siteUrl', {
			codec: 'siteUrl',
			pin: 'siteUrl',
		})
		t.unscoped('siteUrl', [
			'getUserSites',
			'getKeyword',
			'getKeywordStats',
			'getRelatedKeywords',
		])
		t.response('**', { unwrap: 'd' })
	},
	probe: {
		operation: 'bing/getUserSites',
	},
})
