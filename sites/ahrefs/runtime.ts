import { bearer, defineRuntime } from '@celados/tap-core'

export const runtime = defineRuntime({
	auth: bearer(),
})
