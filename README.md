<div align="center">

# tap

**Give AI agents 12 marketing, analytics & SEO APIs — without giving them a single API key.**

7,671 operations. Zero hand-written wrappers. Zero bloated MCP schemas. One sandboxed CLI + REPL built for agents.

[Install](#install) · [Quick Start](#quick-start) · [Why tap](#why-tap) · [Included Sites](#included-sites) · [Architecture](docs/architecture.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Built by Growsight](https://img.shields.io/badge/built%20by-Growsight-black)](https://growsight.ai)
[![Runtime: Bun](https://img.shields.io/badge/runtime-Bun-f9f1e1?logo=bun&logoColor=14151a)](https://bun.sh)

</div>

---

Connecting an AI agent to Google Ads, GA4, Search Console, Ahrefs, Meta Graph, HubSpot, and PostHog usually forces a bad trade-off: dump thousands of tool definitions into the context window, or hand the agent raw `curl` and plaintext credentials.

**tap** splits the loop in two: **plan in CLI, execute in REPL.**

1. Agents explore a compact, directory-addressed catalog (`list`, `search`, `peek`, and read-only SQL `query`) that spends tokens only on the exact operations they need.
2. They run multi-API JavaScript in a persistent, daemonless REPL where credentials are injected on the host side, scoped to a project's resource pins, and redacted before anything enters the agent's context.

```sh
# 1. Find the exact endpoints (compact CSV + budgeted TypeScript)
tap search 'domain rating' --path 'ahrefs/**'
tap peek ahrefs/siteExplorer/domainRating

# 2. Join Ahrefs + Search Console + GA4 in one sandboxed turn
tap repl.create "{ project: 'acme/store', purpose: 'Weekly growth brief' }"
tap repl.exec --id "$id" --code - <<'JS'
const [dr, gsc, ga] = await Promise.all([
  call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-06' }),
  call('google/searchconsole/searchAnalytics/query', {
    startDate: '2026-11-06',
    endDate: '2026-12-06',
    dimensions: ['query'],
    rowLimit: 25,
  }),
  call('google/analytics/data/runReport', {
    dateRanges: [{ startDate: '2026-11-06', endDate: '2026-12-06' }],
    metrics: [{ name: 'sessions' }],
  }),
])

await file('brief.json').write({ dr: dr.domain_rating, topQueries: gsc.rows, ga })
const summary = {
  dr: dr.domain_rating,
  queries: gsc.rows.length,
  sessions: ga.rows[0]?.metricValues?.[0]?.value,
}
summary
JS
```

Every billed call, upstream write, and local file write is recorded, and listed in `$tap.effects` when a turn fails or a write does not apply, with API unit costs and warnings surfaced in `$tap.notices`.

---

## Why tap

|                               | Raw `curl` + `.env`     | Typical MCP Servers           | **tap**                                              |
| :---------------------------- | :---------------------- | :---------------------------- | :--------------------------------------------------- |
| **Credential exposure**       | Agent sees plaintext    | Often per-server env sprawl   | Reference-only config; host injection + redaction    |
| **Context / token cost**      | Guesswork & retries     | Huge upfront tool lists       | Progressive CSV `list`/`search` + budgeted TS `peek` |
| **Multi-API composition**     | Shell glue & temp files | Separate round-trips per call | Persistent JS REPL (`Promise.all`, variables, `_`)   |
| **Resource safety**           | None                    | Ad-hoc per tool               | Project `pins` + `readOnly: true` + call/cost budget |
| **API coverage**              | Manual                  | Hand-picked subsets           | Full upstream contracts (7,671 ops, 0 exclusions)    |
| **Background infrastructure** | None                    | One daemon/process per server | Single Bun bundle, zero daemon                       |

### What makes it click

- **Full-fidelity, zero-wrapper contracts** — OpenAPI 3.x, Google Discovery, and Meta Business SDK specs compile into compact contracts with deterministic hash and baseline checks (`codegen:check`). No hand-maintained endpoint wrappers.
- **Credential isolation by design** — `tap.config.ts` holds secret references only (`env:`, `file:`, or `latch://`), never plaintext keys. Secrets are checked against `allowedOrigins`, injected in the host fetch layer, and redacted from responses, errors, snapshots, and disk writes.
- **Three-global sandboxed REPL** — Guest code has no imports, no Node APIs, no ambient `fetch`, and no `process.env`. Only `call(path, params?, { paginate? })`, working-directory-confined `file(path)`, and the frozen session project `tap`.
- **Token-efficient discovery** — `list` walks sites like directories, `search` supports path globs, keywords, regexes, and field reverse-lookup, `peek` stays inside a fixed TypeScript budget, and `query` runs read-only SQL over a derived local SQLite snapshot. Execution never touches SQLite.
- **App-ready SDK projection** — Need the same operations inside your own Node, Bun, Workers, or Convex app? `@celados/tap` (`tap-sdk generate` or its Vite plugin) projects only the operations you pick into typed clients with Valibot param schemas.

---

## Install

Requires [Bun](https://bun.sh). Runs on any OS/arch that supports Bun.

```sh
curl -fsSL https://raw.githubusercontent.com/growsight/tap/main/install.sh | sh
```

Then install the site packages you need:

```sh
tap site.install ahrefs google/searchconsole google/analytics posthog
```

### Build from source

Scoped `@celados/*` dependencies resolve anonymously via `bunfig.toml` (no token required):

```sh
git clone https://github.com/growsight/tap.git
cd tap
bun install
bun run install:local          # bundles packages/cli -> ~/.local/bin/tap
for site in sites/*; do tap site.link "$site"; done
```

---

## Quick Start

### 1. Configure projects in `tap.config.ts`

Projects live in one TypeScript file at `~/.tap/tap.config.ts` (override with `TAP_CONFIG`). Run `tap project.init` to scaffold a starter file plus `tsconfig.json` and `.types/config.d.ts` for zero-`node_modules` editor type-checking.

```ts
import {
	defineTap,
	project,
	google,
	ahrefs,
	pagespeed,
} from '@celados/tap/config'

const teamGoogle = google.account({
	serviceAccount: 'file:/path/to/google-sa.json',
})
const teamAhrefs = ahrefs.account({ apiKey: 'env:AHREFS_API_KEY' })

// Share unchanged bindings across projects without duplicating config.
const common = [ahrefs(teamAhrefs), pagespeed()] as const

export default defineTap({
	'acme/store': project({
		description: 'example.com SEO and analytics',
		sites: [
			...common,
			google.analytics(teamGoogle, { property: '123456789' }),
			google.searchconsole(teamGoogle, { siteUrl: 'sc-domain:example.com' }),
		],
	}),
	'acme/audit': project({ readOnly: true, sites: [ahrefs(teamAhrefs)] }),
})
```

Validate offline or probe credentials live:

```sh
tap project.check                                              # offline validation + did-you-mean
tap project.check "{ probe: true }"                            # one live probe per site & account
tap project.check "{ project: 'acme/store', discover: true }"  # visible resources & pin status
tap project.get "{ project: 'acme/store' }"                    # sites, canonical pins & readiness
```

- Single-valued pins fill omitted params automatically; multi-valued pins require an explicit choice (`PIN_AMBIGUOUS`); values outside a project's pins fail with `PIN_DENIED` before any request is sent.
- `readOnly: true` blocks every write operation (`WRITE_DENIED`) before credentials are resolved.
- Config syntax or runtime failures report only a code and `file:line:col` — never source lines or raw error text that could leak a pasted secret.
- Credential references also support `latch://<item>#<field>` if you use a vault backend.

### 2. Discover operations

```sh
# Browse directories (CSV: r/w/r$/w$ effect, dN(Mt) complexity)
tap list
tap list posthog
tap list posthog/alerts

# Search by path glob, keywords, regex, or field name
tap search 'google/**/*campaign*' --effect r
tap search 'backlink|refdomain' --path 'ahrefs/**'
tap search breakdown_limit

# Peek budgeted TypeScript contracts
tap peek ahrefs/siteExplorer/domainRating ahrefs/siteExplorer/backlinksStats
tap peek posthog/query/create#params --depth 3
tap peek posthog#HogQLQuery

# Query the derived local SQLite catalog (ops, op_fields, schemas, notes)
tap query --project params --sql - <<'SQL'
SELECT path, billable, in_depth FROM ops WHERE site = 'dataforseo' AND billable = 1 LIMIT 10
SQL
```

### 3. Execute in a persistent REPL

```sh
tap repl.create "{ project: 'acme/store', purpose: 'Audit search traffic' }"

# Variables and `_` (previous output) persist across turns for 30 min idle.
tap repl.exec --id "$id" --code - <<'EOF'
const rows = await call('google/searchconsole/searchAnalytics/query', {
  startDate: '2026-11-06',
  endDate: '2026-12-06',
  dimensions: ['query'],
  rowLimit: 50,
})
await file('top-queries.json').write(rows)
const receipt = { project: tap.project, saved: rows.rows.length }
receipt
EOF

tap repl.close --id "$id"
```

---

## Included Sites

**12 sites · 7,671 operations** — every site compiles its full upstream specification with zero exclusions. File uploads take `file(path)`; downloads yield a `TapFile` handle saved under `tap-files/`.

| Site Package                                               | Lib Name               | Ops (Read / Write) | Spec                   | Auth                                       | Highlights                                                                                                        |
| :--------------------------------------------------------- | :--------------------- | :----------------: | :--------------------- | :----------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| [`sites/ahrefs`](sites/ahrefs)                             | `ahrefs`               |   189 (166 / 23)   | OpenAPI JSON           | `bearer()`                                 | Tracks `x-api-units-cost-total-actual` & remaining units                                                          |
| [`sites/bing`](sites/bing)                                 | `bing`                 |    62 (35 / 27)    | OpenAPI JSON           | `queryKey({ param: 'apikey' })`            | Flat top-level ops, unwraps WCF `{ d }` & `/Date(...)/`                                                           |
| [`sites/dataforseo`](sites/dataforseo)                     | `dataforseo`           |  562 (460 / 102)   | OpenAPI YAML           | `basic()`                                  | `bodyWrap: 'array'`, `costBodyPath: 'cost'`, `PartialFailureError`                                                |
| [`sites/google-ads`](sites/google-ads)                     | `google/ads`           |   177 (15 / 162)   | Discovery JSON         | `composeAuth(googleOauth, extraHeaders)`   | Strips hyphens from `customerId`, optional `loginCustomerId`, YouTube media upload                                |
| [`sites/google-analytics`](sites/google-analytics)         | `google/analytics`     |  248 (116 / 132)   | Multi-Discovery JSON   | `googleOauth()` (scoped by API)            | GA4 Data + Admin v1beta (`data`/`admin`) and v1alpha (`dataAlpha`/`adminAlpha`), normalizes `rows`                |
| [`sites/google-play`](sites/google-play)                   | `google/play`          |   149 (49 / 100)   | Discovery JSON         | `googleOauth()` (`androidpublisher`)       | Android Publisher v3 (17 domains), resumable uploads & APK downloads                                              |
| [`sites/google-searchconsole`](sites/google-searchconsole) | `google/searchconsole` |     11 (7 / 4)     | Discovery JSON         | `googleOauth()`                            | Normalizes missing `rows` to `[]`                                                                                 |
| [`sites/google-workspace`](sites/google-workspace)         | `google/workspace`     |   200 (79 / 121)   | Multi-Discovery JSON   | `googleOauth()` (scoped by API, `subject`) | Gmail, Drive, Calendar, Sheets; domain-wide delegation; Drive media downloads                                     |
| [`sites/hubspot`](sites/hubspot)                           | `hubspot`              |  1439 (610 / 829)  | Multi-OpenAPI JSON     | `bearer({ credentialKey: 'accessToken' })` | All 133 public HubSpot API contracts, `{ paginate }` over `paging.next`                                           |
| [`sites/meta-graph`](sites/meta-graph)                     | `meta/graph`           | 1568 (1035 / 533)  | Meta Business SDK JSON | `composeAuth(bearer, appsecret_proof)`     | Every Graph v27.0 node (349), multipart uploads, `fields` narrowing, `{ paginate }`, `tasks/insightsReport`, CAPI |
| [`sites/pagespeed`](sites/pagespeed)                       | `pagespeed`            |     1 (1 / 0)      | Discovery JSON         | optional `key` query param                 | Lighthouse + CrUX; repeatable `category`, works anonymously                                                       |
| [`sites/posthog`](sites/posthog)                           | `posthog`              | 3065 (1364 / 1701) | OpenAPI JSON           | `composeAuth(region host, bearer)`         | Full PostHog Cloud API; HogQL via `query.create`, `projectId` pin, `us`/`eu` region                               |

---

## Using Sites in Your App

Pick only the operations your app calls and project them into a tree-shakeable typed client with Valibot param schemas (`Node`, `Bun`, `Cloudflare Workers`, `Convex`):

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

Run `tap-sdk generate` (or `tap sdk.generate`, or use the `@celados/tap/vite` plugin). Generated clients depend only on `@celados/tap-core`, the site's `./runtime`, and `valibot` — no catalog or unused operations enter your bundle.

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

<details>
<summary><strong>CLI command map, REPL globals & environment variables</strong></summary>

### Command Map

Start with `tap --help`, then `tap @doc.list` (`guide.md`, `sites.md`, `commands.md`, `tap.d.ts`, `config.d.ts`).

| Group   | Default visible           | Folded                |
| ------- | ------------------------- | --------------------- |
| (top)   | list, search, peek, query |                       |
| site    | install                   | link, remove, rebuild |
| sdk     |                           | generate              |
| project | list, get, check, init    |                       |
| repl    | create, exec, list, close |                       |

### REPL Globals

| Global                               | Behavior (`tap @doc.peek tap.d.ts`)                                                                                                                                     |
| :----------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `call(path, params?, { paginate? })` | Runs any installed `OperationRef` via the compact lens interpreter. `call.raw(site, urlOrPath, options?)` is allowed only on unpinned sites under the same host guards. |
| `file(path)`                         | Working-directory-confined `TapFile`: `read`, `stream` (256 KiB host windows), `write` (zero-VM host copy for `TapFile`), `append`, `list`, `exists`, `stat`, `rm`.     |
| `tap`                                | Frozen project `{ project, description?, readOnly?, sites, pins }`, refreshed every turn. Never exposes accounts or credentials.                                        |

### Environment Variables

| Variable                 | Default                                                   | Purpose                                                  |
| :----------------------- | :-------------------------------------------------------- | :------------------------------------------------------- |
| `TAP_HOME`               | `~/.tap`                                                  | Root for `tap.config.ts`, site `libs/`, and `repls/`.    |
| `TAP_CACHE_DIR`          | `~/.cache/tap` (`$TAP_HOME/cache` when `TAP_HOME` is set) | Derived SQLite catalog snapshots and `peek` spill files. |
| `TAP_SQL_TIMEOUT_MS`     | `5000` (`50`–`60000`)                                     | `tap query` worker timeout (`SQL_TIMEOUT`).              |
| `TAP_SITE_REGISTRY`      | `https://npm.celados.com`                                 | Registry for `tap site.install`.                         |
| `TAP_CONFIG`             | `$TAP_HOME/tap.config.ts`                                 | Project config path.                                     |
| `TAP_MAX_CALLS`          | `50` (`1`–`10000`)                                        | Per-turn upstream HTTP attempt budget.                   |
| `TAP_TIMEOUT_MS`         | `120000` (`100`–`600000`)                                 | Per-turn wall-clock timeout.                             |
| `TAP_MAX_SNAPSHOT_BYTES` | `16777216` (16 MiB)                                       | Max persisted REPL snapshot size.                        |
| `TAP_MAX_OUTPUT_BYTES`   | `16777216` (16 MiB)                                       | Max projected output size.                               |

</details>

<details>
<summary><strong>Adding a site & development layout</strong></summary>

```text
packages/
  core/       # @celados/tap-core: auth, lens interpreter, renderTs, ABI, Redactor
  codegen/    # OpenAPI / Discovery / Meta SDK compilers, baselines & round-trip oracle
  tap/        # @celados/tap: app SDK projection (./codegen, ./vite, bin tap-sdk)
  cli/        # @celados/tap-cli (private): CLI, CatalogStore, config loader, REPL host
sites/        # 12 sites (spec/, site.ts, runtime.ts, notes/, contract-baseline.json)
docs/
  architecture.md
```

Each site separates build-time config (`site.ts`) from lightweight runtime auth/adapters (`runtime.ts`); `gen/` is gitignored and built deterministically on demand.

```sh
bun run codegen           # Regenerate all sites/*/gen/
bun run codegen:check     # Verify deterministic hashes and baseline parity
bun run check             # codegen:ensure && vp check && harness typecheck && fallow && bun test
bun run build:cli         # Build packages/cli/dist/tap
```

Full design details live in [docs/architecture.md](docs/architecture.md).

</details>

---

## Contributing & License

This repository currently **accepts issues only** (no pull requests). Bug reports, upstream spec updates, and site requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

Licensed under the [MIT License](LICENSE).

---

<div align="center">

Built by **[Growsight](https://growsight.ai)** — growth analytics, SEO, and AEO for AI-native teams.

</div>
