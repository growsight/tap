import { defineSite, domainFromPathSegment } from '@celados/tap-codegen'

export const site = defineSite({
	lib: 'dataforseo',
	description:
		'DataForSEO v3: SERP results, keyword volume and ideas, competitor and domain analytics, backlinks, on-page crawls, AI optimization, app and merchant data.',
	spec: {
		format: 'openapi',
		file: 'spec/dataforseo.yaml',
		baseUrl: 'https://api.dataforseo.com',
	},
	transform(t) {
		t.rename('**', (op) => ({ domain: domainFromPathSegment(op.path, 1) }))
		// Live endpoints and read-only analytics POST endpoints do not mutate remote state.
		t.effect(
			[
				'*/*Live*',
				'*/*Summary*',
				'*/*Overview*',
				'backlinks/*',
				'dataforseoLabs/*',
				'contentAnalysis/*',
				'domainAnalytics/*',
			],
			'read',
		)
		// Account and dictionary lookups DataForSEO does not charge for.
		t.billing(
			[
				'appendix/userData',
				'serp/googleLocations',
				'serp/googleLocationsCountry',
				'serp/googleLanguages',
			],
			false,
		)
	},
	probe: {
		operation: 'dataforseo/appendix/userData',
	},
	billing: {
		unit: 'usd',
		default: 'billable',
		costBodyPath: 'cost',
	},
})
