import { defineRuntime, googleOauth } from '@celados/tap-core'

export const runtime = defineRuntime({
	auth: googleOauth({
		scopes: ['https://www.googleapis.com/auth/androidpublisher'],
	}),
})
