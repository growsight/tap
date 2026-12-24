---
type: Reference
title: '@celados/tap'
description: Project picked tap operations into an app's own typed client and Valibot params schemas — `./codegen`, the Vite plugin `./vite` and the `tap-sdk` command.
---

# @celados/tap

Reads the `@celados/tap-site-*` packages installed in the app (never a global cache), resolves the configured targets and writes one TypeScript file per site plus `index.ts`.

```ts
// tap.sdk.ts
import { defineTapSdk } from '@celados/tap/codegen'

export default defineTapSdk({
	output: 'src/gen/tap',
	targets: [
		'posthog/alerts/create',
		'posthog/insights/*',
		{ path: 'posthog/alerts/list', responseSchema: true },
	],
	// warnTypeThreshold: 100,
})
```

- `tap-sdk generate [--config <path>] [--check]` — `package.json`: `"typegen": "tap-sdk generate && …"`.
- `tap()` from `@celados/tap/vite` — generates at `buildStart` and when `tap.sdk.ts` changes; unchanged files are never rewritten.
- `generateTapSdk({ root, config?, configPath?, check? })` — the same engine, for scripts.

Each site file exports `*Params` / `*Response` types, `*ParamsSchema` Valibot consts (and `*ResponseSchema` for targets that ask for it), `Credentials` and `createClient({ credentials, fetch?, … })`. It imports `@celados/tap-core`, the site's `/runtime` and `valibot`, nothing else.

Errors carry a `code` and a `hint`: `MISSING_SITE_PACKAGE` (`bun add @celados/tap-site-<site>`), `TARGET_NOT_FOUND` (with `data.didYouMean`), `SITE_ABI_INCOMPATIBLE`, `SDK_DRIFT` (`--check`), `OUTPUT_CONFLICT` (an output file without the `@generated` header; nothing is written), `INVALID_SDK_CONFIG`, `SDK_CONFIG_NOT_FOUND`.
