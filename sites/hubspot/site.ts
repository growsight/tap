import { defineSite } from '@celados/tap-codegen'

import specIndex from './spec/index.json'

export const site = defineSite({
	lib: 'hubspot',
	description:
		'HubSpot public API: CRM objects (contacts, companies, deals, tickets), associations, properties, lists, marketing forms, emails and campaigns, CMS, automation and files.',
	provider: 'hubspot',
	spec: {
		format: 'openapi',
		baseUrl: 'https://api.hubapi.com',
		// Every public contract in HubSpot's API catalog, one domain each;
		// scripts/sync-spec.ts writes the snapshot and this index.
		files: specIndex.map((entry) => ({
			file: entry.file,
			domain: entry.domain,
		})),
	},
	transform(t) {
		t.effect(
			['*/*search*', '*/*Search*', '*/*batchRead*', '*/*BatchRead*'],
			'read',
		)
	},
	probe: {
		operation: 'hubspot/accountInfo/getDetails',
	},
})
