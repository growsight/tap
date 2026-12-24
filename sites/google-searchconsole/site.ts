import { defineSite, type EnumFixOptions } from '@celados/tap-codegen'

import type { runtime } from './runtime.ts'

// The webmasters/v3 methods in this v1 document use the proto enum names;
// the live surface does not (ported from google-ts discovery/normalization.json).
const ENUM_FIXES: readonly (EnumFixOptions & {
	readonly schema: string
	readonly property: string
})[] = [
	{
		schema: 'SearchAnalyticsQueryRequest',
		property: 'dimensions',
		from: [
			'DATE',
			'QUERY',
			'PAGE',
			'COUNTRY',
			'DEVICE',
			'SEARCH_APPEARANCE',
			'HOUR',
			'BRANDED_CLASSIFICATION',
		],
		to: [
			'date',
			'query',
			'page',
			'country',
			'device',
			'searchAppearance',
			'hour',
			'brandedClassification',
			'DATE',
			'QUERY',
			'PAGE',
			'COUNTRY',
			'DEVICE',
			'SEARCH_APPEARANCE',
			'HOUR',
			'BRANDED_CLASSIFICATION',
		],
		reason:
			'Request enum on the legacy webmasters/v3 surface: Google parses it case-insensitively, so the lowerCamel spelling from the REST reference and the Discovery proto name are both accepted (verified live 2026-10-04; brandedClassification added 2026-12).',
	},
	{
		schema: 'SearchAnalyticsQueryRequest',
		property: 'type',
		from: [
			'WEB',
			'IMAGE',
			'VIDEO',
			'NEWS',
			'DISCOVER',
			'GOOGLE_NEWS',
			'WEB_MULTIMODAL',
		],
		to: [
			'web',
			'image',
			'video',
			'news',
			'discover',
			'googleNews',
			'webMultimodal',
			'WEB',
			'IMAGE',
			'VIDEO',
			'NEWS',
			'DISCOVER',
			'GOOGLE_NEWS',
			'WEB_MULTIMODAL',
		],
		reason:
			'Request enum on the legacy webmasters/v3 surface: Google parses it case-insensitively, so the lowerCamel spelling from the REST reference and the Discovery proto name are both accepted (verified live 2026-10-04; webMultimodal added 2026-12).',
	},
	{
		schema: 'SearchAnalyticsQueryRequest',
		property: 'searchType',
		from: [
			'WEB',
			'IMAGE',
			'VIDEO',
			'NEWS',
			'DISCOVER',
			'GOOGLE_NEWS',
			'WEB_MULTIMODAL',
		],
		to: [
			'web',
			'image',
			'video',
			'news',
			'discover',
			'googleNews',
			'webMultimodal',
			'WEB',
			'IMAGE',
			'VIDEO',
			'NEWS',
			'DISCOVER',
			'GOOGLE_NEWS',
			'WEB_MULTIMODAL',
		],
		reason:
			'Request enum on the legacy webmasters/v3 surface: Google parses it case-insensitively, so the lowerCamel spelling from the REST reference and the Discovery proto name are both accepted (verified live 2026-10-04; webMultimodal added 2026-12).',
	},
	{
		schema: 'SearchAnalyticsQueryRequest',
		property: 'scope',
		from: ['SCOPE_UNSPECIFIED', 'OVERALL', 'GENERATIVE_AI'],
		to: [
			'overall',
			'generativeAi',
			'SCOPE_UNSPECIFIED',
			'OVERALL',
			'GENERATIVE_AI',
		],
		reason:
			'Request enum on the legacy webmasters/v3 surface: REST reference documents lowerCamel overall / generativeAi; Discovery carries proto names.',
	},
	{
		schema: 'SearchAnalyticsQueryRequest',
		property: 'dataState',
		from: ['DATA_STATE_UNSPECIFIED', 'FINAL', 'ALL', 'HOURLY_ALL'],
		to: [
			'final',
			'all',
			'hourly_all',
			'hourlyAll',
			'DATA_STATE_UNSPECIFIED',
			'FINAL',
			'ALL',
			'HOURLY_ALL',
		],
		reason:
			'Request enum on the legacy webmasters/v3 surface: Google parses it case-insensitively, so the lowerCamel spelling from the REST reference and the Discovery proto name are both accepted (verified live 2026-10-04). The REST reference spells the hourly state hourly_all; hourlyAll also works.',
	},
	{
		schema: 'SearchAnalyticsQueryRequest',
		property: 'aggregationType',
		from: ['AUTO', 'BY_PROPERTY', 'BY_PAGE', 'BY_NEWS_SHOWCASE_PANEL'],
		to: [
			'auto',
			'byProperty',
			'byPage',
			'byNewsShowcasePanel',
			'AUTO',
			'BY_PROPERTY',
			'BY_PAGE',
			'BY_NEWS_SHOWCASE_PANEL',
		],
		reason:
			'Request enum on the legacy webmasters/v3 surface: Google parses it case-insensitively, so the lowerCamel spelling from the REST reference and the Discovery proto name are both accepted (verified live 2026-10-04).',
	},
	{
		schema: 'SearchAnalyticsQueryResponse',
		property: 'responseAggregationType',
		from: ['AUTO', 'BY_PROPERTY', 'BY_PAGE', 'BY_NEWS_SHOWCASE_PANEL'],
		to: ['auto', 'byProperty', 'byPage', 'byNewsShowcasePanel'],
		reason:
			'Response enum on the legacy webmasters/v3 surface: Google answers lowerCamel (verified live 2026-10-04: byProperty), never the Discovery proto name.',
	},
	{
		schema: 'ApiDimensionFilterGroup',
		property: 'groupType',
		from: ['AND'],
		to: ['and', 'AND'],
		reason:
			'Request enum on the legacy webmasters/v3 surface: Google parses it case-insensitively, so the lowerCamel spelling from the REST reference and the Discovery proto name are both accepted (verified live 2026-10-04).',
	},
	{
		schema: 'ApiDimensionFilter',
		property: 'dimension',
		from: [
			'QUERY',
			'PAGE',
			'COUNTRY',
			'DEVICE',
			'SEARCH_APPEARANCE',
			'BRANDED_CLASSIFICATION',
		],
		to: [
			'query',
			'page',
			'country',
			'device',
			'searchAppearance',
			'brandedClassification',
			'QUERY',
			'PAGE',
			'COUNTRY',
			'DEVICE',
			'SEARCH_APPEARANCE',
			'BRANDED_CLASSIFICATION',
		],
		reason:
			'Request enum on the legacy webmasters/v3 surface: Google parses it case-insensitively, so the lowerCamel spelling from the REST reference and the Discovery proto name are both accepted (verified live 2026-10-04; brandedClassification added 2026-12).',
	},
	{
		schema: 'ApiDimensionFilterList',
		property: 'dimension',
		from: [
			'QUERY',
			'PAGE',
			'COUNTRY',
			'DEVICE',
			'SEARCH_APPEARANCE',
			'BRANDED_CLASSIFICATION',
		],
		to: [
			'query',
			'page',
			'country',
			'device',
			'searchAppearance',
			'brandedClassification',
			'QUERY',
			'PAGE',
			'COUNTRY',
			'DEVICE',
			'SEARCH_APPEARANCE',
			'BRANDED_CLASSIFICATION',
		],
		reason:
			'Request enum on the legacy webmasters/v3 surface: REST reference documents lowerCamel country / device; Discovery carries proto names.',
	},
	{
		schema: 'ApiDimensionFilter',
		property: 'operator',
		from: [
			'EQUALS',
			'NOT_EQUALS',
			'CONTAINS',
			'NOT_CONTAINS',
			'INCLUDING_REGEX',
			'EXCLUDING_REGEX',
		],
		to: [
			'equals',
			'notEquals',
			'contains',
			'notContains',
			'includingRegex',
			'excludingRegex',
			'EQUALS',
			'NOT_EQUALS',
			'CONTAINS',
			'NOT_CONTAINS',
			'INCLUDING_REGEX',
			'EXCLUDING_REGEX',
		],
		reason:
			'Request enum on the legacy webmasters/v3 surface: Google parses it case-insensitively, so the lowerCamel spelling from the REST reference and the Discovery proto name are both accepted (verified live 2026-10-04).',
	},
	{
		schema: 'WmxSite',
		property: 'permissionLevel',
		from: [
			'SITE_PERMISSION_LEVEL_UNSPECIFIED',
			'SITE_OWNER',
			'SITE_FULL_USER',
			'SITE_RESTRICTED_USER',
			'SITE_UNVERIFIED_USER',
		],
		to: [
			'siteOwner',
			'siteFullUser',
			'siteRestrictedUser',
			'siteUnverifiedUser',
		],
		reason:
			'Response enum on the legacy webmasters/v3 surface: Google answers lowerCamel (verified live 2026-10-04: siteFullUser), never the Discovery proto name.',
	},
	{
		schema: 'ScPlatformProperty',
		property: 'platform',
		from: ['PLATFORM_UNSPECIFIED', 'YOUTUBE', 'INSTAGRAM', 'TIKTOK', 'X'],
		to: ['youtube', 'instagram', 'tiktok', 'x'],
		reason:
			'Response enum on the legacy webmasters/v3 surface: REST reference documents lowercase youtube / instagram / tiktok / x.',
	},
	{
		schema: 'WmxSitemap',
		property: 'type',
		from: [
			'NOT_SITEMAP',
			'URL_LIST',
			'SITEMAP',
			'RSS_FEED',
			'ATOM_FEED',
			'PATTERN_SITEMAP',
			'OCEANFRONT',
		],
		to: [
			'notSitemap',
			'urlList',
			'sitemap',
			'rssFeed',
			'atomFeed',
			'patternSitemap',
			'oceanfront',
		],
		reason:
			'Response enum on the legacy webmasters/v3 surface: Google answers lowerCamel (verified live 2026-10-04: sitemap / web), never the Discovery proto name.',
	},
	{
		schema: 'WmxSitemapContent',
		property: 'type',
		from: [
			'WEB',
			'IMAGE',
			'VIDEO',
			'NEWS',
			'MOBILE',
			'ANDROID_APP',
			'PATTERN',
			'IOS_APP',
			'DATA_FEED_ELEMENT',
		],
		to: [
			'web',
			'image',
			'video',
			'news',
			'mobile',
			'androidApp',
			'pattern',
			'iosApp',
			'dataFeedElement',
		],
		reason:
			'Response enum on the legacy webmasters/v3 surface: Google answers lowerCamel (verified live 2026-10-04: sitemap / web), never the Discovery proto name.',
	},
]

export const site = defineSite<typeof runtime>({
	lib: 'google/searchconsole',
	description:
		'Google Search Console: search analytics (queries, pages, clicks, impressions, position), sitemaps, URL inspection and verified sites.',
	provider: 'google',
	pins: {
		siteUrl: {
			description: 'Search Console URL-prefix or domain property',
			codec: 'siteUrl',
			unpinned: 'require-explicit',
			discover: {
				operationId: 'google/searchconsole/sites/list',
				itemsPath: 'siteEntry',
				idPath: 'siteUrl',
			},
		},
	},
	spec: {
		format: 'discovery',
		file: 'spec/searchconsole.v1.json',
		baseUrl: 'https://searchconsole.googleapis.com',
	},
	transform(t) {
		for (const fix of ENUM_FIXES) {
			t.fixEnum(fix.schema, fix.property, {
				from: fix.from,
				to: fix.to,
				reason: fix.reason,
			})
		}
		t.renameDomains({ searchanalytics: 'searchAnalytics' })
		t.effect('urlTestingTools/mobileFriendlyTestRun', 'read')
		t.param({ hasParam: 'siteUrl' }, 'siteUrl', {
			codec: 'siteUrl',
			pin: 'siteUrl',
		})
		t.unscoped('siteUrl', [
			'sites/list',
			'urlTestingTools/mobileFriendlyTestRun',
		])
		t.response('searchAnalytics/query', { defaultEmpty: ['rows'] })
	},
	probe: {
		operation: 'google/searchconsole/sites/list',
	},
})
