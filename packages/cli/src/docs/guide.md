---
type: Guide
title: Working with tap
description: The tap loop — find an operation, pick a project, run JavaScript in a session with `call`, `file` and `tap`, read effects and notices; read it before the first session.
---

# Working with tap

Plan with commands, execute in the REPL. Credentials stay with tap: a **project** in `tap.config.ts` mounts each site with its account and pins its resources, and every call in a session goes through it. You never see an account.

## Find the operation

The catalog is a directory tree of operation paths. Lists are CSV; `$tap.continue` holds the next page's command.

- `tap list` → `tap list google` → `tap list posthog` → `tap list posthog/alerts` — sites, a site's domains (with its version, credentials, pins and options in `$tap.notices`), then operations. `effect` is `r` / `w`, `$` when billed; `in` / `out` read `d3(38t)`: 3 levels deep, 38 named types reachable.
- `tap search 'posthog/**/alert*'` — a query with `/` is a path glob (`*`, `**`, `{a,b}`, `(a|b)`). Otherwise keywords or a regex over operations, types and fields: `tap search 'domain rating' --path 'ahrefs/**'`, `tap search breakdown_limit` (a field names the operations that reach it). `--effect r|w`, `--billable`, `--kind op|type|field`.
- `tap peek posthog/alerts/create` — the params and the response's top level, in one bounded reply. Go deeper on a slot: `tap peek posthog/alerts/create#params --depth 3`; on a type: `tap peek posthog#HogQLQuery` (a bare `HogQLQuery` works when only one site has it). Types that did not fit are in `$tap.remaining`; a single declaration larger than the viewport spills whole to `$tap.io.out`.
- `tap query --sql - <<'SQL'` (or short one-liner `tap query "SELECT site, count(*) FROM ops GROUP BY site"`) — read-only SQL over the local derived SQLite discovery catalog (`ops`, `op_fields`, `schemas`, `notes`; `tap query --help` lists all four views). Pass `--project params|response|def` to append TypeScript projections for up to 10 distinct `path` rows. Run `tap site.rebuild` to force-rebuild the local catalog snapshot or sync linked dev sites.

A row's `path` is what `call` takes. A site operation's failure points at its `tap peek` line in `hint`.

## Pick a project

`tap project.list "{ q: 'properties/123' }"` finds projects by name, description, site or pinned value (loose input works: `properties/123` finds `123`). `tap project.get "{ project: 'team/app' }"` shows its sites with their canonical pins, options and readiness. A project marked `error` cannot open sessions; `tap project.check` says why.

Projects are written in `tap.config.ts` (`TAP_CONFIG`, default `~/.tap/tap.config.ts`) by its owner, not through commands: the API is `tap @doc.peek 'config.d.ts'`, and `tap project.check` validates an edit offline (`probe: true` tests credentials live).

## Run in the REPL

For a single lookup, prefer one-shot `tap repl --project <name> --code -`: it creates a temporary session, runs the code, and closes it automatically (optional `--purpose` is recorded in the run log):

```sh
tap repl --project acme/store --code - <<'EOF'
const report = await call('google/searchconsole/searchAnalytics/query', { startDate: '2026-12-01', endDate: '2026-12-07', dimensions: ['query'] })
await file('out/queries.json').write(report)
{ project: tap.project, rows: report.rows.length }
EOF
```

When you need multi-turn state (top-level declarations and `_` persisting across runs), open a session:

```sh
tap repl.create "{ project: 'acme/store', purpose: 'weekly SEO report' }"
tap repl.exec --id <id> --code - <<'EOF'
const report = await call('google/searchconsole/searchAnalytics/query', { startDate: '2026-12-01', endDate: '2026-12-07', dimensions: ['query'] })
await file('out/queries.json').write(report)
{ project: tap.project, rows: report.rows.length }
EOF
tap repl.close --id <id>
```

- A param the project pins to one value is filled in when you leave it out (above: `siteUrl`). With several pinned values the call fails `PIN_AMBIGUOUS` listing them; loop over `tap.pins['<site>'].<pin>` (always an array). A value outside the pins fails `PIN_DENIED`, naming the projects that do pin it.
- In a persistent session, top-level declarations persist across turns and `_` holds the last value. In both modes, the last expression (a bare `{ a, b }` too) is the output.
- Every turn re-reads the project from `tap.config.ts`: a changed site, pin or `readOnly` applies to the next turn, and a project that is gone or broken fails with `PROJECT_UNAVAILABLE` / `PROJECT_INVALID` (start a new session on a listed project). Installing or removing a site never breaks a session.
- Persistent sessions expire 30 minutes after their last turn. `tap repl.list` shows the open ones with their `project` and `purpose`.
- The REPL contract (one-shot, errors, `--code` from a file): `tap @doc.peek commands.md::repl` and `tap @doc.peek commands.md::repl.exec`. Per-turn limits: `tap @doc.peek 'guide.md::6'`.

## Three globals

| Global                                | What it is (`tap @doc.peek tap.d.ts`)                                                                            |
| :------------------------------------ | :--------------------------------------------------------------------------------------------------------------- |
| `tap`                                 | The frozen project, no `await`: `{ project, description?, readOnly?, sites, pins }`                              |
| `await call(path, params?, options?)` | The operation at `path` (`google/searchconsole/searchAnalytics/query`); `{ paginate }`                           |
| `await call.raw(site, url, options?)` | A route no operation covers (`sites.md`)                                                                         |
| `file(path)`                          | A file in the working directory: `.read()`, `.stream()`, `.write()` (incl. `TapFile` copy), `.append()`, uploads |

`tap` is not a namespace: `tap.posthog.…`, `tap.call(…)` or `tap.fs.…` fail with `LINT_DENIED` before the turn runs (so does the removed `tap.scopes`). There are no `import`s and no Node modules.

## Read the result

- A turn that works prints only its result. When it fails, or a write does not apply, `$tap.effects` lists billable reads, upstream writes and file writes, one line each with its status. A turn that fails never rolls back what was sent: read remote state before retrying an `unknown` one, never resend it blindly.
- `$tap.notices` carries cost per billed call, pagination and retry warnings, and follow-up commands.
- `$tap.logs` holds `console.*` output; when output, logs or error details overflow the viewport, `$tap.io.out` / `$tap.io.log` / `$tap.io.err` holds the full file and the value stays in `_`.
- Do not slice `JSON.stringify(x)` in output or logs (`LINT_DENIED`): return the structured value.

## Guardrails

The environment sets them, never the code: `TAP_MAX_CALLS` (50 upstream HTTP attempts per turn, retries and upload chunks included), `TAP_TIMEOUT_MS` (120000 per turn), `TAP_MAX_SNAPSHOT_BYTES` and `TAP_MAX_OUTPUT_BYTES` (16 MiB each). Past `TAP_MAX_CALLS` every further call fails with `CALL_LIMIT_EXCEEDED`: batch the rest into a later turn. Reading a file with `stream()` costs no calls.
