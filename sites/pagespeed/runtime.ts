import { defineAuth, defineRuntime } from '@celados/tap-core'

// The API key is optional: anonymous calls work on a very low shared quota, so
// `requiredCredentials` stays empty and a context may bind an account with no
// credentials at all. When `apiKey` is bound it is sent as the `key` query
// parameter and registered for outbound redaction.
export const runtime = defineRuntime({
	auth: defineAuth({
		name: 'pagespeed-optional-key',
		requiredCredentials: [],
		apply(ctx) {
			const key = ctx.credentials['apiKey']
			if (!key) return
			ctx.redactor.add(key)
			ctx.url.searchParams.set('key', key)
		},
	}),
})
