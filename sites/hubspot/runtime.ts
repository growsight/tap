import {
	bearer,
	defineCursorPagination,
	defineRuntime,
} from '@celados/tap-core'

export const runtime = defineRuntime({
	auth: bearer({ credentialKey: 'accessToken' }),
	pagination: defineCursorPagination({
		itemsPath: 'results',
		cursorPath: 'paging.next.after',
		cursorParam: 'after',
	}),
})
