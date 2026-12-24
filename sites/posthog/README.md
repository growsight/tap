---
type: Reference
title: posthog
description: Full PostHog Cloud API SDK (HogQL query, analytics, feature flags, experiments, surveys, data warehouse, ...) for tap.
---

# `posthog` (`@celados/tap-site-posthog`)

Generated from the full official PostHog OpenAPI schema (`https://us.posthog.com/api/schema/`): 3065 operations, read and write.

## Credentials

- `apiKey` — PostHog Personal API key (sent via `Authorization: Bearer`). PostHog enforces the key's scopes: grant only `*:read` scopes (`query:read`, `insight:read`, `dashboard:read`, `user:read`, ...) for an analytics-only key, and set `readOnly: true` on the context so tap also refuses write operations before they leave the host. Project-scoped keys work; `organizations.*` additionally needs an organization-scoped key.

## Scope

- `projectId` (guard, multiple) — PostHog project IDs this context may access. Every `/api/projects/{project_id}/...` and `/api/organizations/{id}/projects/...` call outside the list is denied before it leaves the host, including `@current` — so a project-scoped context cannot list sibling projects. Other organization routes (members, billing, cross-project dashboards and freshness) are denied in a project-scoped context too; use a context without `projectId` for organization work. `organizations.list` stays available. Blank or `.` project IDs are rejected by the SDK as `InvalidParams`.
- `region` (hint) — `us` (default) or `eu`. Personal API keys belong to one cloud; every call is routed to `us.posthog.com` or `eu.posthog.com`. Set it on the context that owns the key so children inherit it.
- `context.discover` calls `users.retrieve({ uuid: '@me' })` and lists `organization.projects` of the key owner's current organization. It works for project-scoped keys, which PostHog refuses on `/api/organizations/`; a project-scoped key may still be denied on listed projects outside its scope. `tap context.check` probes the same endpoint.

## Spec snapshot

`spec/posthog.json` is the complete live schema; `scripts/sync-spec.ts` only rewrites it, it removes no operation and no query kind. It strips the tag prefix from operation IDs (`insights_list` → `insights.list`) and drops components no operation references. `query.create` accepts every query kind; schema components are emitted as named types, so `lib.peek query.create` stays small. Refresh with:

```sh
bun sites/posthog/scripts/sync-spec.ts   # downloads the live schema
bun run codegen posthog
```

## Usage in `tap` REPL

```js
const [projectId] = [tap.scopes.posthog.projectId].flat()

const daily = await call('posthog/query/create', {
	project_id: projectId,
	query: {
		kind: 'HogQLQuery',
		query: `SELECT toDate(timestamp) AS day, event, count() AS n
			FROM events
			WHERE event IN ('satellite_pageview', 'satellite_cta_click', 'tool_completed')
			  AND timestamp >= today() - 7
			GROUP BY day, event
			ORDER BY day, event`,
	},
})
daily.results
```
