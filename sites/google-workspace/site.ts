import { defineSite, stripResourcePrefix } from '@celados/tap-codegen'

export const site = defineSite({
	lib: 'google/workspace',
	description:
		'Google Workspace: Gmail (messages, threads, drafts, labels, settings), Drive (files, permissions, shared drives, comments), Calendar (events, calendars, ACL, free/busy) and Sheets (spreadsheets, values).',
	provider: 'google',
	options: {
		subject: {
			description:
				'Workspace user email a domain-wide-delegated service account acts as (JWT `sub`); needs a service_account credential',
			on: 'binding',
		},
	},
	spec: {
		format: 'discovery',
		files: [
			{
				file: 'spec/gmail.v1.json',
				domain: 'gmail',
			},
			{
				file: 'spec/drive.v3.json',
				domain: 'drive',
			},
			{
				file: 'spec/calendar.v3.json',
				domain: 'calendar',
			},
			{
				file: 'spec/sheets.v4.json',
				domain: 'sheets',
			},
		],
	},
	transform(t) {
		t.rename({ spec: 'spec/gmail.v1.json' }, (op) => ({
			fn: stripResourcePrefix(op.fn, 'users'),
		}))
		t.rename({ spec: 'spec/sheets.v4.json' }, (op) => ({
			fn: stripResourcePrefix(op.fn, 'spreadsheets'),
		}))
		t.effect(
			[
				'calendar/freebusyQuery',
				'sheets/getByDataFilter',
				'sheets/valuesBatchGetByDataFilter',
			],
			'read',
		)
	},
	probe: {
		operation: 'google/workspace/calendar/calendarListList',
	},
})
