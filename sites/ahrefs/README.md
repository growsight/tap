---
type: Reference
title: ahrefs tap site SDK
description: Pure SDK and tap site package for Ahrefs API v3.
---

# ahrefs

Managed SDK for Ahrefs API v3 (`https://api.ahrefs.com/v3`).

## Domain Conventions

- `date` uses `YYYY-MM-DD`. tap fills in no default: pass it wherever `tap peek` marks it required.
- List endpoints charge Ahrefs units per returned row (minimum 50 units per billable request). Always pass `limit`.
- `subscriptionInformation.limitsAndUsage` is free and used by `tap context.check`.
