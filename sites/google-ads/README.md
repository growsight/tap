---
type: Reference
title: google/ads tap site SDK
description: Pure SDK and tap site package for Google Ads API v26.
---

# google/ads

Managed SDK for Google Ads API v26 (`https://googleads.googleapis.com`).

## Domain Conventions

- Shares a `google` account (`serviceAccount` or `authorized_user`) with `google/searchconsole`, plus the library-specific `developerToken` credential (`tap account.set`) and an optional `loginCustomerId` scope field (`tap context.set "{ context, scope: { 'google/ads': { loginCustomerId } } }"`).
- `customerId` and `loginCustomerId` hyphens (`123-456-7890`) are stripped automatically.
- `customers.googleAdsSearch` and `customers.googleAdsSearchStream` accept GAQL queries and are classified as `read`.
- Monetary metrics such as `metrics.cost_micros` are in micros (divide by `1_000_000`).
