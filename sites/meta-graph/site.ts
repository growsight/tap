import { defineSite } from '@celados/tap-codegen'

import type { runtime } from './runtime.ts'

export const site = defineSite<typeof runtime>({
	lib: 'meta/graph',
	description:
		'Meta Graph API v27.0: ad accounts, campaigns, ad sets, ads and insights, Conversions API, Pages, Instagram, Business Manager and catalogs.',
	provider: 'meta',
	pins: {
		adAccountId: {
			description: 'Meta ad account ID',
			codec: 'metaAccount',
			unpinned: 'allow',
			discover: {
				operationId: 'meta/graph/user/getAdaccounts',
				itemsPath: 'data',
				idPath: 'id',
				namePath: 'name',
				params: { id: 'me', fields: ['id', 'name'] },
				pagination: {
					cursorParam: 'after',
					cursorPath: 'paging.cursors.after',
					hasMorePath: 'paging.next',
				},
			},
		},
		pixelId: {
			description: 'Meta pixel ID',
			unpinned: 'allow',
		},
	},
	spec: {
		format: 'meta',
		file: 'spec/meta-v27.0.json',
		baseUrl: 'https://graph.facebook.com/v27.0',
	},
	transform(t) {
		// The SDK spec types the video bytes as strings; the Marketing API
		// reference takes them as multipart file parts (`source` for a
		// non-resumable upload, `video_file_chunk` for a chunked one).
		for (const param of ['source', 'video_file_chunk'] as const) {
			t.fixParam('AdAccount POST /{id}/advideos', param, {
				from: 'string',
				to: 'file',
				reason:
					'developers.facebook.com/docs/marketing-api/reference/ad-account/advideos (2026-12-07): video bytes are multipart file parts.',
			})
		}
		// POST /{id}/insights starts an async report run (AdReportRun) over
		// existing data; it changes nothing on the account.
		t.effect('*/createInsights', 'read')
		t.param('adAccount/*', 'id', {
			as: 'adAccountId',
			codec: 'metaAccount',
			pin: 'adAccountId',
		})
		t.param('adsPixel/createEvents', 'id', { as: 'pixelId', pin: 'pixelId' })
	},
	probe: {
		method: 'GET',
		path: '/me?fields=id,name',
	},
})
