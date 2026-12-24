import {
	bearer,
	composeAuth,
	defineAuth,
	defineRuntime,
	TapError,
} from '@celados/tap-core'

const REGION_HOSTS: ReadonlyMap<unknown, string> = new Map([
	['us', 'us.posthog.com'],
	['eu', 'eu.posthog.com'],
])

export const runtime = defineRuntime({
	auth: composeAuth(
		// Personal API keys belong to one cloud region; route every call to the
		// context's `region` host. The host fetch layer re-checks allowedOrigins.
		defineAuth({
			name: 'posthog-region',
			requiredCredentials: [],
			apply(ctx) {
				const region = ctx.options['region'] ?? 'us'
				const host = REGION_HOSTS.get(region)
				if (!host)
					throw new TapError({
						kind: 'InvalidParams',
						message: `Unknown PostHog region "${String(region)}". Expected "us" or "eu".`,
					})
				ctx.url.host = host
			},
		}),
		bearer({ credentialKey: 'apiKey' }),
	),
})
