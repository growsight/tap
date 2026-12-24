---
type: Reference
title: google/analytics
description: Google Analytics 4 Data API + Admin API (v1beta and v1alpha) SDK for tap.
---

# `google/analytics` (`@celados/tap-site-google-analytics`)

Generated from four official Google Discovery documents, one domain each: `data` (`analyticsdata v1beta`), `admin` (`analyticsadmin v1beta`), `dataAlpha` (`analyticsdata v1alpha`) and `adminAlpha` (`analyticsadmin v1alpha`). Alpha domains expose the preview surface (funnel reports, audience lists, subproperties, ...) and may change without notice. Refresh with `bun sites/google-analytics/scripts/sync-spec.ts`.

## Credentials

Shares the `google` account (`serviceAccount` JSON — supports both `service_account` and `authorized_user`).

- Data API calls request `https://www.googleapis.com/auth/analytics.readonly`.
- Admin API calls request `analytics.readonly` + `analytics.edit`. For read-only use, grant the service account only the GA4 **Viewer** role.

## Usage in `tap` REPL

```js
// List accessible GA4 accounts & properties
const summaries = await call('google/analytics/admin/accountSummariesList')

// Run a GA4 traffic report (bare numeric property IDs auto-prefix with properties/)
const report = await call('google/analytics/data/runReport', {
	property: 'properties/123456789',
	dateRanges: [{ startDate: '7daysAgo', endDate: 'yesterday' }],
	dimensions: [{ name: 'country' }],
	metrics: [{ name: 'activeUsers' }, { name: 'sessions' }],
})
```
