---
type: Reference
title: tap architecture
description: Authoritative architecture summary for tap — contract lens compilation, derived SQLite discovery, tap.config.ts projects, credential isolation, and the three-global REPL.
---

# tap Architecture

This document summarizes the current design of **tap**. It captures the settled contracts, invariants, and boundaries across codegen, discovery, configuration, execution, and app SDK projection.

## 1. Guiding Principles

1. **Single semantic source of truth**: Every site's upstream contract compiles through one deterministic pipeline into a normalized surface contract and an execution lens. Discovery, `peek`, SQLite views, semantic baselines, and app SDK projections all derive from that same surface contract.
2. **Contract owner interprets**: Discovery rendering (`renderTs`) and execution interpretation travel with `@celados/tap-core` and each site's pinned ABI version. The CLI talks to sites through a stable dual-axis ABI (`discoveryAbiVersion` / `executeAbiVersion`).
3. **Clear ownership boundaries**:
   - The local SQLite database owns **discovery and filtering** only. Execution (`repl.exec`, `--help`, `project.*`, `sdk.generate`) never opens or creates SQLite caches.
   - Site packages own **contract data, codecs, auth middleware, and thin protocol adapters**.
   - The CLI host owns **projects, credential resolution, path confinement, outbound redaction, billing notices, and per-turn call budgets**.
4. **Directory-addressed identity**: Every operation across the entire system is identified by one canonical `OperationRef` path: `<site>/<domain>/<fn>` (or `<site>/<fn>` for flat sites).

## 2. Packages & Terminology

| Package                | Path               | Role                                                                                                                                                                                                         |
| ---------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@celados/tap-core`    | `packages/core`    | Runtime kernel: auth middleware, `defineRuntime` / `defineAdapter`, compact contract codec & lens interpreter, `renderTs`, `createSiteClient`, `Redactor`, dual-axis ABI, cross-copy error classes.          |
| `@celados/tap-codegen` | `packages/codegen` | Build-time compiler: OpenAPI 3.x (single/multi JSON/YAML), Google Discovery (single/multi), and Meta Business SDK parsers, default flattening, `transform(t)` runner, semantic baseline & round-trip oracle. |
| `@celados/tap`         | `packages/tap`     | Cross-runtime SDK projection (`./codegen`, `./vite`, `bin: tap-sdk`). Zero `bun:*` or argc dependencies. Emits local typed clients and Valibot param schemas for selected `OperationRef`s.                   |
| `@celados/tap-cli`     | `packages/cli`     | Private Bun CLI bundle (`~/.local/bin/tap`): `defineArgc` declaration, `CatalogStore` discovery commands over SQLite, `tap.config.ts` loader, `project.*`, `site.*`, `sdk.generate`, and the REPL host.      |
| `@celados/tap-site-*`  | `sites/*`          | Minimal installable site units holding `spec/`, `site.ts`, `runtime.ts`, `notes/`, and `contract-baseline.json`. Their `gen/` directory is gitignored and built deterministically on demand.                 |

Terminology:

- **Site**: An external API integration unit (`ahrefs`, `google/analytics`, `posthog`, etc.).
- **Catalog**: The unified directory tree of all installed site operations.
- **SDK**: Only refers to app-facing typed clients projected by `@celados/tap` (`tap-sdk generate`). Sites themselves ship compact contract data and thin `./runtime` adapters, not pre-built domain SDK trees.

## 3. Compilation Pipeline & Contract Lens

Each site transforms its upstream contract (`spec1`) into the caller-facing contract (`spec2`) in one deterministic pipeline:

```mermaid
flowchart LR
  S1["spec1 snapshot"] --> P["Lossless parser<br/>(no silent drops)"]
  P --> W["WireContract"]
  W --> F["Upstream fixes<br/>(invalidated if `from` drifts)"]
  F --> D["Built-in flattening pass"]
  D --> T["Site transform(t)<br/>(selectors must match >= 1)"]
  T --> S2["SurfaceContract (spec2)"]
  T --> L["OperationLens"]
  S2 --> C["list / search / peek / SQLite / baseline / SDK types"]
  L --> E["exec catalog"]
```

- **WireContract**: Lossless representation keeping `path`, `query`, `header`, and raw `body` schemas distinct so same-named fields are never silently dropped.
- **SurfaceContract**: The single internal IR describing operation paths, params, schemas, response shapes, effects (`read` / `write`), and billing metadata. It is the source for discovery, `contract-baseline.json`, and app SDK projections.
- **OperationLens**: Serializable per-operation mapping data emitted into `gen/exec-catalog.json`:
  - `to`: 1:N fan-out mapping each surface param to upstream `path` / `query` / `header` / `body` wire slots (plus optional `serialize` or fixed `template`).
  - `codec`: Named bidirectional value transform implemented in `runtime.ts` or `@celados/tap-core` (loose input accepted, canonical form stored and emitted).
  - `pin`: Closed classification binding resources as `direct` (injectable when single-valued, validated when explicit), `template` (extracted from composite resource names for validation, never injected), or blocked/unscoped.
  - `response`: Optional envelope `unwrap` (e.g., WCF `{ d }`) and in-place `defaultEmpty` arrays (e.g., normalizing missing `rows` to `[]`).
- **Full-fidelity contract**: Codegen does not drop upstream operations to create simplified subsets. Access control happens at runtime via credentials, project pins, and `readOnly`.
- **Determinism & baselines**: `bun run codegen:check` verifies repeatable build hashes and zero drift against each site's checked-in `contract-baseline.json`.
- **Options vs. pins**: Site connection context (such as PostHog `region`, Google Ads `loginCustomerId`, or Workspace `subject`) belongs in `options`, read by auth middleware and separate from resource `pins`.

## 4. Discovery & Derived SQLite Catalog

The discovery layer is optimized for low-token exploration of shallow, wide catalogs (2–4 levels deep, up to hundreds of domains per site):

- **Derived immutable snapshot**: `CatalogStore` (`packages/cli/src/catalog.ts`) reads a local rebuildable SQLite file under `$TAP_CACHE_DIR/catalog/<fp>.db` (`packages/cli/src/catalog-db.ts`), published atomically without WAL. Installing, removing, or rebuilding a site refreshes the snapshot.
- **CSV lists & path globs**: `tap list` and `tap search` emit compact RFC 4180 CSV with no HTTP-verb noise: effects are encoded as `r` / `w` / `r$` / `w$`, and type complexity is shown as `dN(Mt)` (nesting depth and reachable named types).
- **Budgeted TypeScript peek**: `tap peek <path>` renders `#params` and `#response` (or `<site>#<Type>`) within a fixed byte budget using BFS expansion. Unshown types go to `$tap.remaining`; any single declaration exceeding the budget is written whole to `$tap.truncated.outFile`.
- **Sandboxed SQL + post-query projection**: `tap query` runs read-only SQL over four views (`ops`, `op_fields`, `schemas`, `notes`) inside a timed worker (`TAP_SQL_TIMEOUT_MS`). Rather than using SQLite UDFs (which risk re-entrancy or sort amplification), optional `--project params|response|def` runs after the SQL query over up to 10 distinct operation paths.

## 5. Configuration & Projects (`tap.config.ts`)

Configuration replaces mutable profile trees with one declarative TypeScript file (`~/.tap/tap.config.ts`, overridable via `TAP_CONFIG`):

- **Accounts as plain TS variables**: Accounts hold credential references only (`latch://<item>#<field>`, `env:<VAR>`, or `file:<path>`). Plaintext secrets are refused.
- **Flat project containers**: A `project({ description?, readOnly?, sites: [...] })` composes installed sites with an account and optional resource pins. Slash-delimited project names (e.g., `acme/store`) are purely organizational labels with no inheritance tree.
- **Runtime validation & fault isolation**: Because Bun strips types, every builder validates arguments against the installed site manifest at runtime (unknown keys, empty pin lists, plaintext credentials, duplicate sites). A broken binding or project marks only that unit invalid rather than failing the whole config.
- **Safe failure reporting**: When `tap.config.ts` fails to evaluate, errors report a code and `file:line:col` only — never source lines or raw Bun error messages that could contain an accidentally pasted secret.
- **Generated editor types**: `tap project.init` writes a starter config, `tsconfig.json`, and `.types/config.d.ts` so editors type-check `@celados/tap/config` with zero `node_modules`.
- **Read/probe CLI**: `tap project.{list,get,check,init}` inspect and probe projects; configuration edits always happen in `tap.config.ts`.

## 6. Sandboxed REPL Runtime

Sessions run over [`@celados/argc-repl`](https://github.com/celados/argc) (powered by `psychoscript`) with no background daemon. State persists across invocations in `$TAP_HOME/repls/<config-hash>/`, protected by per-turn `link(2)` locking (`REPL_BUSY`), atomic publishes, and a 30-minute idle TTL.

Guest code has access to only **three globals** (no imports, no Node APIs, no ambient `fetch`, no `process.env`, no `eval`):

| Global                               | Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `call(path, params?, { paginate? })` | Validates params and executes the `OperationRef` via the compact lens interpreter. Single-valued pins auto-fill omitted params; multi-valued pins require explicit choice (`PIN_AMBIGUOUS`); out-of-pin values fail (`PIN_DENIED`); unmounted sites fail (`SITE_NOT_IN_PROJECT`). Composite async tasks answer `{ taskId, result }`; downloads yield a `TapFile`. `call.raw(site, urlOrPath, options?)` is available only on unpinned sites under the same auth, origin, and `readOnly` guards. |
| `file(path)`                         | Confines reads, streams (bounded 256 KiB host windows), writes, appends, listings, stats, and deletes to `cwd` via segment-by-segment symlink resolution, `O_NOFOLLOW`, and `(dev, ino)` checks. Explicitly blocks `~/.tap`, `~/.cache/tap`, and the active `tap.config.ts`. Passing a `TapFile` as an upload param or writing one to another copies bytes on the host without entering the VM.                                                                                                 |
| `tap`                                | Frozen project view refreshed every turn: `{ project, description?, readOnly?, sites, pins }`. Never exposes account names or credentials.                                                                                                                                                                                                                                                                                                                                                      |

Every turn re-reads the active project from `tap.config.ts`, so site, pin, and `readOnly` updates take effect on the next turn. Because guest code never embeds site manifests or generated trees, installing or removing a site never invalidates a live session.

## 7. Security Model & Guardrails

tap's threat model assumes the caller is a human or agent running as the same OS user with shell access. Same-user file-mode hardening protects nothing against that caller; the real security boundary is preventing **secrets from entering agent-visible state**:

- **Reference-only configs**: Plaintext secrets are rejected at load time.
- **Host-side injection & origin checks**: Credentials are resolved and injected solely inside the host `fetch` layer, checked against each site's `allowedOrigins`.
- **Outbound redaction**: Every upstream response, error body, and file write passes through `Redactor` before entering guest code, REPL snapshots, or disk.
- **Mistake guards**: Resource `pins`, `readOnly: true` (`WRITE_DENIED` before credential resolution), `TAP_MAX_CALLS` (default 50 HTTP attempts/turn), `TAP_TIMEOUT_MS` (default 120 s), `TAP_MAX_SNAPSHOT_BYTES` / `TAP_MAX_OUTPUT_BYTES` (default 16 MiB), and `$tap.effects` (`applied` / `rejected` / `unknown`) prevent accidental misuse and blind retries.
