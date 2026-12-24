import { defineSite } from '@celados/tap-codegen'

export const site = defineSite({
	lib: 'ahrefs',
	description:
		'Ahrefs API v3: backlinks, referring domains, organic keywords, keyword research, SERP overview, rank tracking, site audit and brand radar.',
	spec: {
		format: 'openapi',
		file: 'spec/ahrefs.json',
		baseUrl: 'https://api.ahrefs.com/v3',
	},
	transform(t) {
		// Ahrefs uses POST for complex analytics filter payloads; only management/* and socialMedia/* mutations are write.
		t.effect(
			[
				'siteExplorer/*',
				'competitiveAnalysis/*',
				'batchAnalysis/*',
				'brandRadar/*',
				'public/*',
			],
			'read',
		)
		t.billing('subscriptionInformation/limitsAndUsage', false)
	},
	probe: {
		operation: 'ahrefs/subscriptionInformation/limitsAndUsage',
	},
	billing: {
		unit: 'units',
		default: 'billable',
		costHeader: 'x-api-units-cost-total-actual',
		remainingHeader: 'x-api-units-remaining',
	},
})
