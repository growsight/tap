---
type: Reference
title: tap
description: Agent-native managed API REPL, credential isolation, and dynamic SDK discovery monorepo.
---

# tap

**Plan in CLI, execute in REPL.**

`tap` is a general-purpose SDK generator and managed REPL for agents: every operation of an upstream contract (file uploads and downloads included) compiles into a pure, typed TypeScript site SDK, paired with a single agent-native CLI and a daemonless, persistent JavaScript REPL powered by [`psychoscript`](https://github.com/anomalyco/psychoscript).

- **Full-fidelity contracts** — Codegen never drops an operation: `codegen:check` asserts that every site generates exactly its source contract (any exclusion would be listed in `site.ts` and the site table below; there are none). What may be called is decided at runtime: credential grants, project pins, and `readOnly`.
- **Zero hand-written API wrappers** — OpenAPI 3.x (single or multi-spec JSON/YAML), Google Discovery (single or multi-API), and Meta Business SDK specs compile into one compact contract per site, interpreted by `@celados/tap-core` (no `valibot` at runtime); apps project the operations they use into typed clients with `@celados/tap`.
- **Strict credential isolation** — Context accounts store secret references (`latch://` via `latch`, or local-only `env:`/`file:`), never plaintext keys. Secrets are injected in the host fetch layer, verified against `allowedOrigins`, and redacted before responses enter the REPL or hit disk.
- **Persistent, sandboxed REPL** — Resumes across processes with no daemon (`@celados/argc-repl`). Guest code reaches the world only through three globals: `call(path, params?, options?)` for every installed site operation by its path (`posthog/alerts/list`), `file(path)` for files confined to the working directory (uploads and downloads included), and the frozen session project `tap` — no ambient `fetch`, `child_process`, or `process.env`.
- **Token-efficient API discovery** — `tap list` walks the catalog as directories, `tap search` takes path globs, keywords, regexes and field names, `tap peek` renders TypeScript within a fixed budget, and `tap query` runs read-only SQL + post-query projection over a local derived immutable SQLite snapshot; lists are CSV, and execution never touches SQLite.

---

## Quick Start

### 1. Install or build locally

Install the latest release bundle (requires [Bun](https://bun.sh)):

```sh
curl -fsSL https://raw.githubusercontent.com/growsight/tap/main/install.sh | sh
```

Or clone and build from source (scoped `@celados/*` dependencies resolve anonymously via `bunfig.toml`):

```sh
bun install
bun run install:local          # bundles packages/cli -> ~/.local/bin/tap
```

Link the bundled site packages (or install from `npm.celados.com` via `tap site.install <site>`):

```sh
for site in sites/*; do tap site.link "$site"; done
```

### 2. Write `tap.config.ts` and check it

Projects live in one TypeScript file, `~/.tap/tap.config.ts` (`TAP_CONFIG` overrides it). Accounts are plain variables holding credential references (never secrets); a project is a flat list of the sites it mounts, each with an account and its pins. `tap project.init` writes a starter plus a `tsconfig.json` and `.types/config.d.ts`, so an editor type-checks the file with no `node_modules`.

```ts
import {
	defineTap,
	project,
	google,
	ahrefs,
	pagespeed,
} from '@celados/tap/config'

const teamGoogle = google.account({
	serviceAccount: 'latch://team-google#sa',
})
const teamAhrefs = ahrefs.account({ apiKey: 'latch://team-ahrefs#key' })

// Sites every project shares unchanged; a site a project overrides stays out.
const common = [ahrefs(teamAhrefs), pagespeed()] as const

export default defineTap({
	'acme/store': project({
		description: 'example.com SEO and analytics',
		sites: [
			...common,
			google.analytics(teamGoogle, { property: '123' }),
			google.searchconsole(teamGoogle, { siteUrl: 'sc-domain:example.com' }),
		],
	}),
	'acme/audit': project({ readOnly: true, sites: [ahrefs(teamAhrefs)] }),
})
```

```sh
tap project.check                                  # offline: every project, every argument (did-you-mean on typos)
tap project.check "{ probe: true }"                # live: one probe per site and account
tap project.check "{ project: 'acme/store', discover: true }"   # resources each account can see, and which are pinned
tap project.get "{ project: 'acme/store' }"        # sites, canonical pins, options, readiness
```

Each builder checks its arguments at runtime against the installed site (Bun strips types): an unknown key, an empty pin list, a plaintext credential or a site listed twice (`DUPLICATE_SITE`) marks only that project `error`; a site that is not installed or incompatible marks only its binding not-ready. Pin values are loose input (`'properties/123'` or `'123'`); the site's codec stores the canonical form. `readOnly: true` refuses every `write` operation in the project (`WRITE_DENIED`, raised before credentials are used). A config that fails to evaluate is reported as a code and `file:line:col` only — never the source line or error text, which could hold a pasted secret. The whole API: `tap @doc.peek 'config.d.ts'`.

### 3. Discover operations & types

```sh
# Browse: sites, a site's domains, a domain's operations (CSV; effect r/w/r$/w$, in/out complexity dN(Mt))
tap list
tap list posthog
tap list posthog/alerts

# Search: a "/" makes it a path glob; otherwise keywords, a regex or a field name
tap search 'google/**/*campaign*' --effect r
tap search 'backlink|refdomain' --path 'ahrefs/**'
tap search breakdown_limit          # field -> the operations that reach it

# Peek: params and the response's top level; slots and types go deeper within a 10/12 KB budget
tap peek ahrefs/siteExplorer/domainRating ahrefs/siteExplorer/backlinksStats
tap peek posthog/query/create#params --depth 3
tap peek posthog#HogQLQuery

# SQL: read-only SQL over the local derived SQLite views (ops, op_fields, schemas, notes) + optional TS projection
tap query --project params --sql - <<'SQL'
SELECT path, billable, in_depth FROM ops WHERE site = 'dataforseo' AND billable = 1 LIMIT 10
SQL
# Short one-liner also works positionally:
tap query "SELECT site, count(*) AS n FROM ops GROUP BY site"
```

### 4. Execute in a persistent REPL

```sh
tap repl.create "{ project: 'acme/store', purpose: 'Audit store search traffic' }"
# Set id to the returned session id.

tap repl.exec --id "$id" --code - <<'EOF'
// The project pins one Search Console site and one GA4 property: leave them out.
const [dr, analytics, sessions] = await Promise.all([
  call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-06' }),
  call('google/searchconsole/searchAnalytics/query', {
    startDate: '2026-11-06',
    endDate: '2026-12-06',
    dimensions: ['query'],
    rowLimit: 50,
  }),
  call('google/analytics/data/runReport', {
    dateRanges: [{ startDate: '2026-11-06', endDate: '2026-12-06' }],
    metrics: [{ name: 'sessions' }],
  }),
])

const report = {
  dr: dr.domain_rating,
  topQueries: analytics.rows.slice(0, 10),
  sessions: sessions.rows[0]?.metricValues?.[0]?.value,
}
report
EOF
```

Find the project for a resource with `tap project.list "{ q: 'properties/123' }"`. In the session, `tap` is the project — `tap.project`, `tap.sites` (ready sites) and `tap.pins['<site>']` (canonical pinned values, always arrays), read without `await`; it never shows an account. A single pinned value fills an omitted param; with several, `PIN_AMBIGUOUS` lists them (loop over `tap.pins['google/analytics'].property`); another value fails `PIN_DENIED`, naming the projects that pin it. A site the project does not mount fails `SITE_NOT_IN_PROJECT`. Credential grants determine upstream permissions.

Multiple parallel sessions on the same project are allowed. Sessions expire **30 minutes after their last turn** and are partitioned per `TAP_CONFIG`. Every turn re-reads the project: site, pin and `readOnly` changes apply to the next turn, and a removed or broken project fails with `PROJECT_UNAVAILABLE` / `PROJECT_INVALID`.

Variables and `_` (the previous result) persist across turns in the same REPL:

```sh
tap repl.exec --id "$id" --code - <<'EOF'
await file('top-queries.json').write(_.topQueries)
const receipt = { dr: _.dr, saved: _.topQueries.length }
receipt
EOF

tap repl.close --id "$id"
```

---

## CLI Command Map

Built on [`@celados/argc`](https://github.com/celados/argc) 18 and [`@celados/argc-repl`](https://github.com/celados/argc): every command accepts a single JSON5/YAML input object or positionals and `--flags`, and prints YAML (`list` / `search` print CSV, `peek` TypeScript). Start with `tap --help`, then `tap @doc.list` (guides `guide.md` and `sites.md`, `commands.md`, `tap.d.ts` for the REPL's three globals, and `config.d.ts` for `tap.config.ts`); `tap <command> --help` prints one command's contract.

| Group   | Default visible           | Folded                |
| ------- | ------------------------- | --------------------- |
| (top)   | list, search, peek, query |                       |
| site    | install                   | link, remove, rebuild |
| sdk     |                           | generate              |
| project | list, get, check, init    |                       |
| repl    | create, exec, list, close |                       |

`project.*` only reads and probes: projects are edited in `tap.config.ts`.

`repl.exec --id <id> --code -` reads JavaScript from a heredoc; `--code` also takes it inline.

---

## REPL Runtime, Output & Security Model

### Three globals

Guest code is asynchronous JavaScript over three globals (`tap @doc.peek tap.d.ts`); there are no imports, Node modules, ambient `fetch`, `process` or `eval`. Nothing in the guest depends on the installed sites: installing or removing one never invalidates a session, and a turn that calls no site loads no operation contract.

| Global                               | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| :----------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `call(path, params?, { paginate? })` | Runs the operation at its `OperationRef` (`<site>/<domain>/<fn>`, flat sites `<site>/<fn>`; `tap search` shows it as `path`), validated by the compact interpreter before anything is sent. An unknown path fails with `UNKNOWN_OPERATION`, its nearest match and siblings. Composite tasks (`meta/graph/tasks/insightsReport`) answer `{ taskId, result }`; downloads answer a `TapFile` (copy elsewhere with `await file(path).write(result)`). `call.raw(site, urlOrPath, options?)` reaches a route no operation covers, under the same credentials, origin and read-only guards (refused on a pinned site). |
| `file(path)`                         | A `TapFile` handle checked at once (`PATH_DENIED`): `read` / `stream` (256 KiB host windows, no call budget) / `write` (accepts values, bytes, or another `TapFile` for zero-VM host disk copy) / `append` / `list` / `exists` / `stat` / `rm`. Confined to `cwd` via segment-by-segment symlink resolution, `O_NOFOLLOW`, and `(dev, ino)` identity checks; blocks `~/.tap`, `~/.cache/tap` and the active `tap.config.ts`. Writes are redacted and recorded in `$tap.effects`. Passed as an upload param, its bytes never enter the REPL.                                                                      |
| `tap`                                | The frozen session project `{ project, description?, readOnly?, sites, pins }`, re-read every turn. Anything else under `tap.` is refused by lint (`LINT_DENIED`).                                                                                                                                                                                                                                                                                                                                                                                                                                               |

### Output

argc's one `$tap:` header carries every fact, printed only when there is one; a value then moves under `output:`. `$tap.effects` (billable reads, upstream writes and file writes, each `applied`, `rejected` or `unknown`), `$tap.notices` (cost per billed call, pagination and retry warnings), `$tap.warnings`, `$tap.logs`, `$tap.truncated.outFile` (output over 600 lines / 16,000 bytes, logs, effects) and `$tap.error` (`code`, `message`, `retryable`, `hint`, `line`, `col`, `data`). Usage, syntax and lint errors exit `64` on stdout; failures once a turn runs exit `1` on stderr. A site operation's error hint points at its `tap peek <path>#params` contract, a file error's at `tap.d.ts::TapFile`.

### Sessions & Concurrency

`@celados/argc-repl` owns the engine (psychoscript), snapshots, the effect journal and the local session store (`$TAP_HOME/repls/<config hash>/`: one `link(2)` lock per running turn — `REPL_BUSY` — atomic publish, crash-safe lock reclaim). tap owns projects, the dynamic site pack, path confinement, redaction, billing and the call budget. A changed CLI build or site set makes saved sessions `ABI_MISMATCH`: start a new one.

### Environment Variables

| Variable                 | Default                                                   | Purpose                                                                                                                |
| :----------------------- | :-------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------- |
| `TAP_HOME`               | `~/.tap`                                                  | Root directory for `tap.config.ts`, the site registry `libs/`, and `repls/`.                                           |
| `TAP_CACHE_DIR`          | `~/.cache/tap` (`$TAP_HOME/cache` when `TAP_HOME` is set) | Rebuildable local cache: derived SQLite discovery snapshots (`catalog/<fp>.db`) and `tap peek` spill files (`spill/`). |
| `TAP_SQL_TIMEOUT_MS`     | `5000` (`50`–`60000`)                                     | Timeout for `tap query` worker execution (`SQL_TIMEOUT`).                                                              |
| `TAP_SITE_REGISTRY`      | `https://npm.celados.com`                                 | Registry `tap site.install` installs `@celados` site packages from.                                                    |
| `TAP_CONFIG`             | `$TAP_HOME/tap.config.ts`                                 | Path of the project config (`latch://`, `env:` and `file:` references all work).                                       |
| `TAP_MAX_CALLS`          | `50` (`1`–`10000`)                                        | Per-turn upstream HTTP attempt budget (`CALL_LIMIT_EXCEEDED`).                                                         |
| `TAP_TIMEOUT_MS`         | `120000` (`100`–`600000`)                                 | Per-turn wall-clock timeout (`INTERRUPTED`).                                                                           |
| `TAP_MAX_SNAPSHOT_BYTES` | `16777216` (`1024`–`268435456`, 16 MiB)                   | Maximum session snapshot (`SNAPSHOT_FAILED` keeps the previous state).                                                 |
| `TAP_MAX_OUTPUT_BYTES`   | `16777216` (`1024`–`268435456`, 16 MiB)                   | Maximum projected value (`PROJECTION_LIMIT`).                                                                          |

---

## Included Sites (7,671 Operations)

Every site generates its full upstream contract; there are no exclusions. Uploads take `file(path)`; downloads are `TapFile`s saved under `tap-files/` (copy to a chosen path via `await file(path).write(result)`).

| Site Package                                               | Lib Name               | Ops (Read / Write) | Spec                   | Auth Middleware                            | Notes                                                                                                             |
| :--------------------------------------------------------- | :--------------------- | :----------------: | :--------------------- | :----------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| [`sites/ahrefs`](sites/ahrefs)                             | `ahrefs`               |   189 (166 / 23)   | OpenAPI JSON           | `bearer()`                                 | Tracks `x-api-units-cost-total-actual` & remaining units                                                          |
| [`sites/bing`](sites/bing)                                 | `bing`                 |    62 (35 / 27)    | OpenAPI JSON           | `queryKey({ param: 'apikey' })`            | Flat top-level exports, unwraps WCF `{ d }` & `/Date(...)/`                                                       |
| [`sites/dataforseo`](sites/dataforseo)                     | `dataforseo`           |  562 (460 / 102)   | OpenAPI YAML           | `basic()`                                  | `bodyWrap: 'array'`, `costBodyPath: 'cost'`, `PartialFailureError`                                                |
| [`sites/google-ads`](sites/google-ads)                     | `google/ads`           |   177 (15 / 162)   | Discovery JSON         | `composeAuth(googleOauth, extraHeaders)`   | Strips hyphens from `customerId`, optional `loginCustomerId`, YouTube video media upload                          |
| [`sites/google-analytics`](sites/google-analytics)         | `google/analytics`     |  248 (116 / 132)   | Multi-Discovery JSON   | `googleOauth()` (scoped by API)            | GA4 Data + Admin v1beta (`data` / `admin`) and v1alpha (`dataAlpha` / `adminAlpha`), normalizes `rows`            |
| [`sites/google-play`](sites/google-play)                   | `google/play`          |   149 (49 / 100)   | Discovery JSON         | `googleOauth()` (`androidpublisher`)       | Android Publisher API v3, 17 domains; bundle/APK/image uploads (resumable) and APK downloads                      |
| [`sites/google-searchconsole`](sites/google-searchconsole) | `google/searchconsole` |     11 (7 / 4)     | Discovery JSON         | `googleOauth()`                            | Normalizes missing `rows` to `[]`                                                                                 |
| [`sites/google-workspace`](sites/google-workspace)         | `google/workspace`     |   200 (79 / 121)   | Multi-Discovery JSON   | `googleOauth()` (scoped by API, `subject`) | Gmail, Drive, Calendar, Sheets; domain-wide delegation via `subject`; Drive `*GetMedia` downloads                 |
| [`sites/hubspot`](sites/hubspot)                           | `hubspot`              |  1439 (610 / 829)  | Multi-OpenAPI JSON     | `bearer({ credentialKey: 'accessToken' })` | All 133 public contracts of the HubSpot API catalog, one domain each; `{ paginate }` over `paging.next`           |
| [`sites/meta-graph`](sites/meta-graph)                     | `meta/graph`           | 1568 (1035 / 533)  | Meta Business SDK JSON | `composeAuth(bearer, appsecret_proof)`     | Every Graph v27.0 node (349), multipart uploads, `fields` narrowing, `{ paginate }`, `tasks/insightsReport`, CAPI |
| [`sites/pagespeed`](sites/pagespeed)                       | `pagespeed`            |     1 (1 / 0)      | Discovery JSON         | optional `key` query param                 | Lighthouse + CrUX run; repeatable `category`, anonymous quota works                                               |
| [`sites/posthog`](sites/posthog)                           | `posthog`              | 3065 (1364 / 1701) | OpenAPI JSON           | `composeAuth(region host, bearer)`         | Full PostHog Cloud API; HogQL via `query.create`, `projectId` guard, `region` us/eu                               |

---

Discovery request types and schemas omit output-only body fields marked `readOnly: true`. Responses retain those fields, and path parameters remain available.

## Adding a New Site

Sites are generated from REST contracts (OpenAPI, Google Discovery, Meta's SDK specs). GraphQL APIs are out of scope: use a GraphQL client, whose introspection already gives agents the types.

Each site separates **build-time codegen config** (`site.ts`), **runtime auth/adapters** (`runtime.ts`), and **100% generated output** (`gen/`):

```text
sites/<name>/
  site.ts                # Build-time only: defineSite(...) — never imported at runtime
  runtime.ts             # Runtime: defineRuntime({ auth, adapter? })
  notes/*.md             # Domain guidance; ## <functionName> attaches usage notes to one function
  spec/                  # Checked-in OpenAPI / Discovery snapshot
  contract-baseline.json # Checked-in semantic contract baseline verified by `bun run codegen:check`
  gen/                   # Gitignored; built on demand by `ensureSiteBuilt` (`bun run codegen`)
```

Example (`sites/ahrefs`):

```ts
// sites/ahrefs/site.ts (build-time only)
import { defineSite } from '@celados/tap-codegen'

export const site = defineSite({
	lib: 'ahrefs',
	spec: {
		format: 'openapi',
		file: 'spec/ahrefs.json',
		baseUrl: 'https://api.ahrefs.com/v3',
	},
	probe: { operation: 'subscriptionInformation.limitsAndUsage' },
	billing: {
		unit: 'units',
		default: 'billable',
		costHeader: 'x-api-units-cost-total-actual',
		remainingHeader: 'x-api-units-remaining',
		free: ['subscriptionInformation.limitsAndUsage'],
	},
})
```

```ts
// sites/ahrefs/runtime.ts (runtime)
import { bearer, defineRuntime } from '@celados/tap-core'

export const runtime = defineRuntime({
	auth: bearer(),
})
```

Then regenerate, verify, and link:

```sh
bun run codegen
bun run check
tap site.link ./sites/<name>
```

---

## Using Sites in an App (Node / Bun / Workers / Convex)

A site package exports only `./manifest.json`, `./runtime` (auth and protocol adapters, a few KB), `./discovery` and `./execute` (the CLI's entries). An app picks the operations it calls and projects them into its own typed client with `@celados/tap`, reading the site packages from its own `node_modules`:

```sh
bun add @celados/tap-core valibot @celados/tap-site-dataforseo
bun add -d @celados/tap
```

```ts
// tap.sdk.ts
import { defineTapSdk } from '@celados/tap/codegen'

export default defineTapSdk({
	output: 'src/gen/tap',
	targets: [
		'dataforseo/serp/googleOrganicLiveAdvanced',
		'dataforseo/keywordsData/*',
		{ path: 'dataforseo/backlinks/summaryLive', responseSchema: true },
	],
})
```

`tap-sdk generate` (or `tap sdk.generate`, or the Vite plugin `tap()` from `@celados/tap/vite`) writes one file per site plus `index.ts`: `*Params` / `*Response` types, Valibot `*ParamsSchema` consts (recursive types are the only ones typed `v.GenericSchema<T>`) and `createClient`. The client depends on `@celados/tap-core`, the site's `/runtime` and `valibot` only: no catalog, summaries or unused operations reach the bundle. Composite tasks (`meta/graph/tasks/insightsReport`) carry their private steps. `--check` fails with `SDK_DRIFT` when the files are stale; an output file tap-sdk did not write fails the whole run with `OUTPUT_CONFLICT` before anything is written; a missing site package fails with `MISSING_SITE_PACKAGE`, a target matching nothing with `TARGET_NOT_FOUND` and its nearest path.

```ts
import { dataforseo } from './gen/tap/index.ts'

const client = dataforseo.createClient({
	credentials: { login: env.DFS_LOGIN, password: env.DFS_PASSWORD },
})
const serp = await client.serp.googleOrganicLiveAdvanced({
	keyword: 'tap',
	location_code: 2840,
	language_code: 'en',
})
```

Failures throw `TapUpstreamError` (`status`, `body`, `endpoint`) from `@celados/tap-core`; `instanceof` holds across two copies of the package. Pass `fetch` to observe responses, e.g. Ahrefs's `x-api-units-cost-total-actual` header.

### Publishing

`bun run publish:packages` builds `@celados/tap-core`, `@celados/tap` and every site to `dist/` (sites: `./runtime`, `./discovery`, `./execute` plus the shipped `gen/manifest.json`), pins `workspace:*` to the exact published `@celados/tap-core` version (a new core republishes every site, so a downstream upgrades all tap packages together) and publishes what changed (content hash vs the registry's latest `tapContentHash`) as the next patch. Never edit `version` by hand except to raise minor/major for a breaking change. It publishes only from a clean checkout of `origin/main`'s tip; `--dry-run` stages and packs anywhere, `--pack <dir>` writes the tarballs offline. Registry auth is `~/.npmrc`.

---

## Monorepo Layout & Development

```text
packages/
  core/       # @celados/tap-core: AuthMiddleware, defineRuntime/defineAdapter, compact contract codec/interpreter, renderTs, dual-axis ABI, createSiteClient, Redactor
  codegen/    # OpenAPI 3.x (single/multi JSON/YAML) + Google Discovery (single/multi) + Meta Business SDK -> each site's compact catalogs and manifest
  tap/        # @celados/tap: SDK projection for apps (./codegen, ./vite, bin tap-sdk); no bun:* and no argc
  cli/        # @celados/tap-cli (private): the `tap` CLI — defineArgc entry, list/search/peek over a CatalogStore, site.*, sdk.generate, argc-repl host + guest (src/repl/)
sites/        # Pure generated site SDKs (ahrefs, bing, dataforseo, google-ads, google-analytics, google-play, google-searchconsole, google-workspace, hubspot, meta-graph, pagespeed, posthog)
docs/
  architecture.md
```

### Contributing & License

This repository accepts **issues only** (no pull requests); see [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under the [MIT License](LICENSE).

### Scripts

```sh
bun run codegen           # Regenerate all sites/*/gen/ (gitignored) from sites/*/site.ts
bun run codegen:ensure    # Incrementally build missing or stale sites/*/gen/
bun run codegen:baseline  # Regenerate sites/*/gen/ and update sites/*/contract-baseline.json
bun run codegen:check     # Verify deterministic repeat-build hashes and zero semantic baseline drift
bun run check             # ensureSiteBuilt && vp check && harness typecheck && fallow dead-code && bun test
bun run fmt               # Format with Vite+ (vp fmt)
bun run build:cli         # ensureSiteBuilt && Vite+ argc build -> packages/cli/dist/tap
bun run install:local     # Build and copy to ~/.local/bin/tap
bun run publish:packages  # ensureSiteBuilt && build + publish changed core/tap/site packages to npm.celados.com
bunx harness doctor       # Verify @celados/harness & Vite+ contract
```
