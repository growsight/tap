---
type: Reference
title: google/searchconsole tap site SDK
description: Pure SDK and tap site package for Google Search Console v1.
---

# google/searchconsole

Managed SDK for Google Search Console (`https://searchconsole.googleapis.com`).

## Domain Conventions

- `siteUrl` uses `sc-domain:example.com` for Domain properties or `https://example.com/` for URL-prefix properties.
- Search Analytics data typically lags by 2–3 days.
- Missing `rows` in `searchAnalytics.query` responses are normalized to `[]`.
