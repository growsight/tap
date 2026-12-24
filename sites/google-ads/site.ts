import { defineSite } from '@celados/tap-codegen'

import type { runtime } from './runtime.ts'

export const site = defineSite<typeof runtime>({
	lib: 'google/ads',
	description:
		'Google Ads API v26: GAQL reporting, campaign, ad group, ad and keyword mutations, keyword planning and audience insights.',
	provider: 'google',
	pins: {
		customerId: {
			description: 'Google Ads customer ID',
			codec: 'adsCustomer',
			unpinned: 'require-explicit',
			discover: {
				operationId: 'google/ads/customers/listAccessibleCustomers',
				itemsPath: 'resourceNames',
				idPath: '',
			},
		},
	},
	options: {
		loginCustomerId: {
			description:
				'Google Ads manager customer ID for the login-customer-id header',
			on: 'binding',
			codec: 'adsCustomer',
		},
	},
	spec: {
		format: 'discovery',
		file: 'spec/googleads.v26.json',
		baseUrl: 'https://googleads.googleapis.com',
	},
	transform(t) {
		t.removeProperty(
			'GoogleAdsGoogleadsV26Services__SearchGoogleAdsRequest',
			'pageSize',
			{
				reason:
					'Declared in Discovery but rejected by the API with requestError PAGE_SIZE_NOT_SUPPORTED (verified live 2026-10-04); pages are a fixed 10,000 rows.',
			},
		)
		t.streamResponse('googleads.customers.googleAds.searchStream', {
			response: 'GoogleAdsGoogleadsV26Services__SearchGoogleAdsStreamResponse',
			reason:
				'Over REST, searchStream answers one JSON array of stream batches, and its errors as an array of error envelopes (verified live 2026-10-04); Discovery types it as a single batch.',
		})
		// GAQL search and field metadata lookups are read-only POST queries.
		t.effect(
			[
				'customers/googleAdsSearch',
				'customers/googleAdsSearchStream',
				'googleAdsFields/*',
			],
			'read',
		)
		// 137 path + 3 body customerId operations -> direct pin + adsCustomer codec.
		t.param({ hasParam: 'customerId' }, 'customerId', {
			codec: 'adsCustomer',
			pin: 'customerId',
		})
		// Compound sub-resource operations under /v26/customers/{customersId}/... -> template pin.
		t.pinTemplate(
			{
				flatPath: '/v26/customers/{customersId}/**',
				path: [
					'/v26/{+resourceName}*',
					'/v26/{+name}*',
					'/v26/{+experiment}*',
					'/v26/{+adGroupAd}*',
					'/v26/{+campaignDraft}*',
				],
			},
			['resourceName', 'name', 'experiment', 'adGroupAd', 'campaignDraft'],
			{ pin: 'customerId', template: 'customers/{pin}/**' },
		)
		// Global metadata & discovery operations unrelated to a single customer.
		t.unscoped('customerId', [
			'customers/listAccessibleCustomers',
			'googleAdsFields/*',
			'geoTargetConstants/suggest',
			'keywordThemeConstants/suggest',
			'audienceInsights/listInsightsEligibleDates',
			'incentives/fetchIncentive',
			'v26/listBenchmarks*',
			'v26/listPlannableLocations',
			'v26/listPlannableProducts',
		])
	},
	probe: {
		operation: 'google/ads/customers/listAccessibleCustomers',
	},
})
