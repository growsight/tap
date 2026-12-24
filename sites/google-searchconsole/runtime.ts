import {
	defineAdapter,
	defineRuntime,
	googleOauth,
	siteUrlCodec,
} from '@celados/tap-core'

export const runtime = defineRuntime({
	auth: googleOauth({
		scopes: ['https://www.googleapis.com/auth/webmasters'],
	}),
	codecs: {
		siteUrl: siteUrlCodec({ allowDomainProperty: true, name: 'siteUrl' }),
	},
	adapter: defineAdapter({
		emptyResultHints: {
			'google/searchconsole/searchAnalytics/query': {
				field: 'rows',
				missingIsEmpty: true,
				message:
					'Google Search Console returned 0 rows. Search Analytics data typically lags 2–3 days; verify the dates and siteUrl format.',
			},
		},
	}),
})
