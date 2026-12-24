Use `query.create` for analytics. It runs any PostHog query node; `HogQLQuery` is the SQL entry point and returns `{ columns, results, hasMore }`, with `results` as row arrays in `columns` order.

## create

HogQL reads the `events` table (`event`, `timestamp`, `distinct_id`, `properties.$pathname`, `properties.$host`, ...) and `persons`. Timestamps use the project timezone. Results cap at 100 rows by default; add `LIMIT` explicitly up to 50000. `refresh: 'blocking'` (default) waits for the result; `'force_blocking'` bypasses the cache.

    const res = await call('posthog/query/create', { project_id: '12345', query: { kind: 'HogQLQuery', query: "SELECT properties.$pathname AS path, count() AS views FROM events WHERE event = 'satellite_pageview' AND timestamp >= today() - 1 GROUP BY path ORDER BY views DESC LIMIT 20" } })
    res.results.map(([path, views]) => ({ path, views }))
