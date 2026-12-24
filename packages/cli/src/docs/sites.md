---
type: Guide
title: Site operations
description: How `call(path, …)` behaves — operation paths, params validation, pins, read-only projects, pagination, tasks, `call.raw`, uploads and downloads with `file(path)`.
---

# Site operations

Every operation has one path, its `OperationRef`: `<site>/<domain>/<fn>` (`posthog/alerts/create`), or `<site>/<fn>` on a flat site (`bing/getQueryStats`). `tap list` / `tap search` show it as `path`; `call` takes it as is. Contracts are `tap peek` renderings, not `@doc` modules.

## Calls

- `await call(path, params?, { paginate? })`. An unknown path fails with `UNKNOWN_OPERATION`: `data.didYouMean` is the nearest path and `data.siblings` what its directory holds.
- Params are validated locally before anything is sent (`INVALID_PARAMS`: `data.ref` is the operation, `data.path` the offending field, `hint` the `tap peek <path>#params` command).
- Only sites the session's project mounts answer: another installed site fails with `SITE_NOT_IN_PROJECT` (the hint names projects that mount it); a credential that does not resolve fails with `ACCOUNT_NOT_CONFIGURED` and the `tap project.get` line.
- `tap list <site>` names a site's **pins** and **options**. A pin (GA `property`, Search Console `siteUrl`, Ads `customerId`) fixes the project to resources: an omitted pinned param gets its single value (several: `PIN_AMBIGUOUS`), a value outside the pins fails `PIN_DENIED` before auth or dispatch, and operations that would reach across resources are refused. Values are compared in canonical form (`properties/123` and `123` are the same). Options (Ads `loginCustomerId`, PostHog `region`) only feed headers and defaults. `tap.pins['<site>']` holds the pins.
- Free reads retry on 429 and transient network errors. Billable reads retry on 429 only: a network error may already have been billed, so it fails with `retryable: false`. Writes are never retried; a write answered with a 5xx or lost in transit may have been applied and fails with `retryable: false`: read the remote state before sending it again.
- A caught error exposes `e.code`, `e.message`, `e.hint`, `e.retryable` and `e.data` (an upstream `data.status` is the HTTP status, `data.code` the provider's own result code). Long upstream bodies in `data` are cut to a preview.

## Read-only projects

A project with `readOnly: true` refuses every upstream write with `WRITE_DENIED` before credentials are resolved — by the operation's effect, never its HTTP method: a `GET` that starts an OAuth flow is a write, a `POST` that runs a report is a read. Reads work. It governs upstream APIs only: `file()` writes in the working directory still work. `tap.readOnly` shows it. Only the owner of `tap.config.ts` lifts it.

## Pagination and tasks

- `{ paginate: true }` (or `{ paginate: { maxPages, maxItems } }`) walks every cursor page of a site with cursor pagination: `{ items, pages, nextCursor?, truncated }`.
- A task is an operation too: `await call('meta/graph/tasks/insightsReport', params, { paginate: true })` submits the report, polls it and reads the result: `{ taskId, result }`. Its effect is the strongest of its steps (this one reads). A task that times out still reports its `taskId`, and a write it submitted stays in `$tap.effects`.

## Raw requests

`await call.raw(site, urlOrPath, { method, query, headers, body })` sends a request to the site's allowed origins with the project's credentials. On a site the project pins it is refused (`PIN_RAW_DENIED`): call an operation instead. `GET` and `HEAD` are reads unless the route is one the site declares a write; every other method is a write (refused in a read-only project, never retried). Params are not validated.

## Uploads

Pass `file('relative/path')` (optionally `file(path, { contentType })`) where `tap peek` shows `TapFile`: `await call('google/play/edits/bundlesUpload', { packageName, editId, media: file('dist/app-release.aab') })`. Only the path travels: the host reads the bytes inside the working directory when the call is sent; they never enter the REPL. Google media uploads switch to resumable chunks above 5 MB, each chunk counting against `TAP_MAX_CALLS`.

## Downloads

An operation marked `@download` writes the file to `tap-files/<site>/<op>-<timestamp>-<random>.<ext>` and answers a `TapFile`. Copy it to a chosen path on disk with `await file('out/export.csv').write(report)` (zero bytes enter the REPL), read it on (`await report.read('csv')`, `.stream('csv')`), or pass it straight to an upload: the bytes stay on disk. Every write is listed in `$tap.effects`. A downloaded file that contains a credential of the project is refused, not saved.
