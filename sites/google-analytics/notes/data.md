- `property` accepts `"properties/<numeric_id>"` or a bare numeric ID like `"123456789"` (auto-filled when the project pins one GA4 property).
- `runReport`, `runRealtimeReport`, and `runPivotReport` normalize missing `rows` to `[]`.
- GA4 Data API requests automatically use `https://www.googleapis.com/auth/analytics.readonly`.

## runReport

Relative dates are interpreted in the GA4 property's timezone. Request the date dimension to get one row per day with data. The date dimension returns YYYYMMDD (e.g. 20261129).

    const report = await call('google/analytics/data/runReport', { property: 'properties/123456', dateRanges: [{ startDate: '7daysAgo', endDate: 'yesterday' }], dimensions: [{ name: 'date' }], orderBys: [{ dimension: { dimensionName: 'date' } }], metrics: [{ name: 'sessions' }] })
    report.rows.map(row => row.dimensionValues[0].value.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')) // e.g. 2026-11-29
