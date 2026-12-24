import { defineAuth, defineRuntime, googleOauth } from '@celados/tap-core'

// One full scope per API, requested only for the API being called: a
// domain-wide-delegated service account fails the whole token exchange if any
// requested scope is not authorized in the Admin console, so a Gmail call must
// not depend on Drive being delegated. authorized_user credentials keep the
// scopes granted at consent time and ignore these.
const GMAIL = googleOauth({
	scopes: ['https://mail.google.com/'],
	subjectOption: 'subject',
})
const DRIVE = googleOauth({
	scopes: ['https://www.googleapis.com/auth/drive'],
	subjectOption: 'subject',
})
const CALENDAR = googleOauth({
	scopes: ['https://www.googleapis.com/auth/calendar'],
	subjectOption: 'subject',
})
const SHEETS = googleOauth({
	scopes: ['https://www.googleapis.com/auth/spreadsheets'],
	subjectOption: 'subject',
})

function authFor(url: URL) {
	if (url.hostname === 'gmail.googleapis.com') return GMAIL
	if (url.hostname === 'sheets.googleapis.com') return SHEETS
	if (/^\/(?:upload\/)?calendar\//.test(url.pathname)) return CALENDAR
	return DRIVE
}

export const runtime = defineRuntime({
	auth: defineAuth({
		name: 'google-workspace-oauth',
		requiredCredentials: ['serviceAccount'],
		async apply(ctx) {
			await authFor(ctx.url).apply(ctx)
		},
	}),
})
