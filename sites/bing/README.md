---
type: Reference
title: bing tap site SDK
description: Pure SDK and tap site package for Bing Webmaster API.
---

# bing

Managed SDK for Bing Webmaster Tools API (`https://ssl.bing.com/webmaster/api.svc`).

## Domain Conventions

- Single-domain flat API: call `bing.getQueryStats({ siteUrl })` directly with no sub-namespace.
- WCF JSON `{ d: ... }` envelopes are unwrapped automatically and `/Date(ms)/` timestamps are normalized to ISO-8601 strings (`createClient({ ..., normalize: false })` keeps Bing's `/Date(ms)/` strings for callers that store them raw).
- URL submission (`submitUrl`, `submitUrlBatch`) consumes daily quota and is a write: a context with `readOnly` refuses it (`WRITE_DENIED`).
