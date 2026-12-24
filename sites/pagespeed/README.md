---
type: Reference
title: pagespeed
description: Read-only Google PageSpeed Insights v5 SDK (Lighthouse + CrUX analysis of one URL) for tap.
---

# `pagespeed` (`@celados/tap-site-pagespeed`)

Generated from the official Discovery document (`https://pagespeedonline.googleapis.com/$discovery/rest?version=v5`), snapshotted by `scripts/sync-spec.ts`. The API has one operation, `pagespeedapi.runpagespeed`, a read-only GET.

## Credentials

- `apiKey` (optional) — Google API key with the PageSpeed Insights API enabled, sent as the `key` query parameter and registered for redaction. Store it as a reference (`latch://<item-uuid>#<field>`, `env:...`), never plaintext.
- Without a key the API still answers on a very low shared quota. `requiredCredentials` is empty, so bind an account with no credentials to run anonymously.

## Usage

```ts
await call('pagespeed/pagespeedapi/runpagespeed', {
	url: 'https://example.com/',
	strategy: 'MOBILE',
	category: ['PERFORMANCE', 'SEO'],
})
```

`category` is a repeatable query parameter (sent as `category=PERFORMANCE&category=SEO`). `strategy` defaults to `DESKTOP` upstream.

## Probe

`tap context.check` runs one real SEO-only analysis of `https://example.com/` (PageSpeed has no free metadata endpoint), so it takes several seconds and uses one unit of quota.

## Refresh

```bash
bun sites/pagespeed/scripts/sync-spec.ts && bun run codegen
```
