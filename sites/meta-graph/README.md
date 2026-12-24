---
type: Reference
title: meta/graph
description: Meta Graph API v27.0 SDK for tap (Marketing API, Conversions API, Pages, Instagram, Business, Catalog, ...).
---

# `meta/graph` (`@celados/tap-site-meta-graph`)

Generated from every node in Meta's official `facebook/facebook-business-sdk-codegen` JSON specifications (`Graph API v27.0`, 421 domains, 1567 operations), pinned to commit `bf93cfa` by `scripts/sync-spec.ts`. It covers the whole Graph surface the SDK codegen describes (Marketing API, Conversions API, Pages, Instagram, Business, Catalog, ...), so the lib is `meta/graph` (formerly `meta/ads`; existing contexts and links migrate automatically, installed packages need `tap lib.install --name meta/graph`). Video and image uploads take `file(path)` (multipart).

Refresh with:

```sh
bun sites/meta-graph/scripts/sync-spec.ts   # bundles all nodes into spec/meta-v27.0.json
bun run codegen meta-graph
```

## Credentials

- `accessToken` — Meta User or System User access token (sent via `Authorization: Bearer`)
- `appSecret` — Meta App Secret used to compute lowercase hex `HMAC-SHA256(accessToken, appSecret)` appended as `appsecret_proof`

## Usage in `tap` REPL

```js
// Read an Ad Account (bare numeric IDs auto-prefix with act_)
const acct = await call('meta/graph/adAccount/get', {
	adAccountId: 'act_123456789',
	fields: ['account_id', 'name', 'currency', 'account_status'],
})

// List campaigns with cursor pagination
const campaigns = await call(
	'meta/graph/adAccount/getCampaigns',
	{
		adAccountId: 'act_123456789',
		fields: ['id', 'name', 'status'],
		limit: 100,
	},
	{ paginate: { maxPages: 5 } },
)

// Run an asynchronous Insights report (POST insights -> poll AdReportRun -> paginate results);
// a read task, so it also runs in a read-only context. Answers { taskId, result }.
const report = await call('meta/graph/tasks/insightsReport', {
	adAccountId: 'act_123456789',
	level: 'campaign',
	fields: [
		'account_id',
		'campaign_id',
		'campaign_name',
		'spend',
		'impressions',
	],
	time_range: { since: '2026-11-01', until: '2026-11-30' },
})

// Conversions API (write)
await call('meta/graph/adsPixel/createEvents', {
	pixelId: '987654321',
	data: [
		{
			event_name: 'Purchase',
			event_time: Math.floor(Date.now() / 1000),
			action_source: 'website',
			user_data: { client_ip_address: '1.2.3.4' },
			custom_data: { currency: 'USD', value: 49.9 },
		},
	],
	test_event_code: 'TEST12345',
})
```
