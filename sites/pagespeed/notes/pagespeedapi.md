`pagespeedapi.runpagespeed` runs a live Lighthouse analysis (typically 5-40 s) and returns `lighthouseResult` plus Chrome UX Report field data (`loadingExperience`, `originLoadingExperience`) when available.

- `url` must be absolute `http(s)://...`; `origin:https://example.com` returns origin-level CrUX data.
- `category` is repeatable; pass an array: `category: ['PERFORMANCE', 'SEO']`. With none, only `PERFORMANCE` runs. Values are the upper-case API enum (`BEST_PRACTICES`, not `best-practices`). `PWA` is deprecated by Lighthouse 12.
- `strategy`: `DESKTOP` (API default) or `MOBILE`. Pass `MOBILE` explicitly for mobile scores.
- `locale` (e.g. `zh-CN`) localizes audit titles; `utm_source` / `utm_campaign` are attribution labels only.
- The response is large (full audit tree); read `lighthouseResult.categories.*.score` (0-1) and `loadingExperience.metrics` first.
- No `apiKey`: calls work on a very low shared anonymous quota and often fail with 429.
