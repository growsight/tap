---
type: Reference
title: dataforseo tap site SDK
description: Pure SDK and tap site package for DataForSEO v3 API.
---

# dataforseo

Managed SDK for DataForSEO v3 (`https://api.dataforseo.com`).

## Domain Conventions

- Live endpoints (`*Live*`) accept a single task object directly and are classified as `read` (`billable: true`).
- Asynchronous task creation endpoints (`*TaskPost`) create queued jobs and are writes: a context with `readOnly` refuses them (`WRITE_DENIED`).
- Real USD cost is extracted from the response body `cost` field and reported per call in `$tap.notices`.
- Look up codes with the free dictionary endpoints (`serp.googleLocations`, `serp.googleLocationsCountry`, `serp.googleLanguages`, `appendix.userData`) before running billable queries.
- An answer whose envelope or every task carries an error code (`40100`, `40501`, …) fails with `UPSTREAM_API_ERROR`; `data.code` holds DataForSEO's code and `data.status` the HTTP status. Such a call is marked rejected in `$tap.effects`; any cost DataForSEO still reported is listed in `$tap.notices`.
- Partial task failures throw `PARTIAL_FAILURE` with `data.results` and `data.failures`.
