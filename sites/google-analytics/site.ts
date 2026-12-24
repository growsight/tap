import { defineSite, stripResourcePrefix } from '@celados/tap-codegen'

import type { runtime } from './runtime.ts'

export const site = defineSite<typeof runtime>({
	lib: 'google/analytics',
	description:
		'Google Analytics 4: Data API reports (standard, realtime, funnel) and Admin API (properties, data streams, key events, audiences).',
	provider: 'google',
	pins: {
		property: {
			description: 'GA4 property resource name',
			codec: 'gaProperty',
			unpinned: 'require-explicit',
			discover: {
				operationId: 'google/analytics/admin/accountSummariesList',
				itemsPath: 'accountSummaries.propertySummaries',
				idPath: 'property',
				namePath: 'displayName',
				pagination: { cursorParam: 'pageToken', cursorPath: 'nextPageToken' },
			},
		},
	},
	spec: {
		format: 'discovery',
		baseUrl: 'https://analyticsdata.googleapis.com',
		files: [
			{
				file: 'spec/analyticsdata.v1beta.json',
				domain: 'data',
				baseUrl: 'https://analyticsdata.googleapis.com',
			},
			{
				file: 'spec/analyticsadmin.v1beta.json',
				domain: 'admin',
				baseUrl: 'https://analyticsadmin.googleapis.com',
			},
			// v1alpha: capabilities not yet in beta (funnel reports, audience
			// lists, report tasks, ...). The beta domains stay the main entry.
			{
				file: 'spec/analyticsdata.v1alpha.json',
				domain: 'dataAlpha',
				baseUrl: 'https://analyticsdata.googleapis.com',
			},
			{
				file: 'spec/analyticsadmin.v1alpha.json',
				domain: 'adminAlpha',
				baseUrl: 'https://analyticsadmin.googleapis.com',
			},
		],
	},
	transform(t) {
		t.rename(
			{
				spec: [
					'spec/analyticsdata.v1beta.json',
					'spec/analyticsdata.v1alpha.json',
				],
			},
			(op) => ({ fn: stripResourcePrefix(op.fn, 'properties') }),
		)
		t.effect(
			[
				'data/runReport',
				'data/batchRunReports',
				'data/runPivotReport',
				'data/batchRunPivotReports',
				'data/runRealtimeReport',
				'data/checkCompatibility',
				'data/audienceExportsQuery',
				'admin/accountsSearchChangeHistoryEvents',
				'admin/accountsRunAccessReport',
				'admin/propertiesRunAccessReport',
				// Reports and the analytics chatbot only read (analytics.readonly /
				// analytics.chatbot.read); `*.query` POSTs are read by name.
				'dataAlpha/runReport',
				'dataAlpha/runFunnelReport',
				'dataAlpha/chat',
				'adminAlpha/accountsSearchChangeHistoryEvents',
				'adminAlpha/accountsRunAccessReport',
				'adminAlpha/propertiesRunAccessReport',
			],
			'read',
		)

		// 1. 87 pure property operations -> direct pin + gaProperty codec (unified as `property`).
		t.param(
			{
				flatPath: [
					'/v1*/properties/{propertiesId}',
					'/v1*/properties/{propertiesId}:*',
				],
			},
			['property', 'name', 'entity'],
			{ as: 'property', codec: 'gaProperty', pin: 'property' },
		)
		t.param(
			{
				path: '/v1*/{+parent}/*',
				flatPath: '/v1*/properties/{propertiesId}/*',
			},
			'parent',
			{ as: 'property', codec: 'gaProperty', pin: 'property' },
		)

		// 2. 14 fixed-suffix singleton property operations -> direct pin + WireTarget.template.
		const fixedSuffixes: ReadonlyArray<
			readonly [string | readonly string[], string]
		> = [
			[['data/getMetadata', 'dataAlpha/getMetadata'], 'metadata'],
			['dataAlpha/getPropertyQuotasSnapshot', 'propertyQuotasSnapshot'],
			[
				[
					'admin/propertiesGetDataRetentionSettings',
					'admin/propertiesUpdateDataRetentionSettings',
					'adminAlpha/propertiesGetDataRetentionSettings',
					'adminAlpha/propertiesUpdateDataRetentionSettings',
				],
				'dataRetentionSettings',
			],
			[
				[
					'adminAlpha/propertiesGetAttributionSettings',
					'adminAlpha/propertiesUpdateAttributionSettings',
				],
				'attributionSettings',
			],
			[
				[
					'adminAlpha/propertiesGetGoogleSignalsSettings',
					'adminAlpha/propertiesUpdateGoogleSignalsSettings',
				],
				'googleSignalsSettings',
			],
			[
				[
					'adminAlpha/propertiesGetReportingIdentitySettings',
					'adminAlpha/propertiesUpdateReportingIdentitySettings',
				],
				'reportingIdentitySettings',
			],
			[
				'adminAlpha/propertiesGetUserProvidedDataSettings',
				'userProvidedDataSettings',
			],
		]
		for (const [selector, suffix] of fixedSuffixes) {
			t.param(selector, 'name', {
				as: 'property',
				codec: 'gaProperty',
				template: `properties/{value}/${suffix}`,
				pin: 'property',
			})
		}

		// 3. 2 account change-history search ops with body `property` -> direct pin.
		t.param(
			[
				'admin/accountsSearchChangeHistoryEvents',
				'adminAlpha/accountsSearchChangeHistoryEvents',
			],
			'property',
			{ codec: 'gaProperty', pin: 'property' },
		)

		// 4. 114 compound sub-resource operations -> template pin (`properties/{pin}/**`).
		t.pinTemplate(
			{
				path: '/v1*/{+name}*',
				flatPath: '/v1*/properties/{propertiesId}/*/**',
			},
			'name',
			{ pin: 'property', template: 'properties/{pin}/**' },
		)
		t.pinTemplate(
			{
				path: '/v1*/{+parent}/*',
				flatPath: '/v1*/properties/{propertiesId}/*/**',
			},
			'parent',
			{ pin: 'property', template: 'properties/{pin}/**' },
		)

		// 5. Account-level & property-creation operations -> blocked when pinned.
		t.blockWhenPinned(
			'property',
			[
				'admin*/accounts*',
				'admin*/propertiesCreate*',
				'adminAlpha/propertiesProvisionSubproperty',
			],
			{
				except: [
					'admin/accountsSearchChangeHistoryEvents',
					'adminAlpha/accountsSearchChangeHistoryEvents',
				],
			},
		)

		// 6. Discovery & property listing endpoints -> unscoped.
		t.unscoped('property', [
			'admin/accountSummariesList',
			'adminAlpha/accountSummariesList',
			'admin/propertiesList',
			'adminAlpha/propertiesList',
		])

		t.response('data/run*Report', { defaultEmpty: ['rows'] })
	},
	probe: {
		operation: 'google/analytics/admin/accountSummariesList',
	},
})
