---
type: Reference
title: hubspot
description: Full HubSpot public API (every contract in the official API catalog) multi-spec SDK for tap.
---

# `hubspot` (`@celados/tap-site-hubspot`)

Generated from every public contract in HubSpot's API catalog (`https://api.hubspot.com/public/api/spec/v1/specs`, 133 contracts, 1355 operations), one domain per contract. Each contract uses its highest numeric version (otherwise `LATEST` > `STABLE` > `DEVELOPER_PREVIEW`). CRM contracts keep their short name (`contacts`, `deals`, `owners`, ...); a name taken by another group gets a group prefix. File uploads (`files`, imports) take `file(path)`.

Refresh with:

```sh
bun sites/hubspot/scripts/sync-spec.ts   # writes spec/<contract>.json + spec/index.json
bun run codegen hubspot
```

Use a Private App token with only the scopes you need, or a context with `readOnly: true`, to keep a context read-only.

## Credentials

- `accessToken` — HubSpot Private App access token (sent via `Authorization: Bearer`)

## Usage in `tap` REPL

```js
// Verify portal identity
const details = await call('hubspot/accountInfo/getDetails')

// Paginate contacts via paging.next.after
const contacts = await call(
	'hubspot/contacts/getPage',
	{ limit: 100, properties: ['email', 'firstname', 'lastname'] },
	{ paginate: { maxPages: 5 } },
)

// Search deals (read-only POST)
const deals = await call('hubspot/deals/search', {
	after: '0',
	filterGroups: [],
	limit: 50,
	properties: ['dealname', 'amount', 'dealstage'],
	sorts: ['-createdate'],
})
```
