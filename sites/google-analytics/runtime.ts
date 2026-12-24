import {
	defineAuth,
	defineRuntime,
	googleOauth,
	prefixCodec,
} from '@celados/tap-core'

const DATA_READONLY_AUTH = googleOauth({
	scopes: ['https://www.googleapis.com/auth/analytics.readonly'],
})

const ADMIN_EDIT_AUTH = googleOauth({
	scopes: [
		'https://www.googleapis.com/auth/analytics.readonly',
		'https://www.googleapis.com/auth/analytics.edit',
	],
})

export const runtime = defineRuntime({
	// Read-only is a credential property (grant the SA GA4 Viewer), not a scope
	// toggle: refresh-token credentials keep their originally granted scopes.
	auth: defineAuth({
		name: 'google-analytics-oauth',
		requiredCredentials: ['serviceAccount'],
		async apply(ctx) {
			const isDataApi = ctx.url.hostname === 'analyticsdata.googleapis.com'
			await (isDataApi ? DATA_READONLY_AUTH : ADMIN_EDIT_AUTH).apply(ctx)
		},
	}),
	codecs: {
		gaProperty: prefixCodec('properties/', /^\d+$/, ['123456789'], {
			name: 'gaProperty',
		}),
	},
})
