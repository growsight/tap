- Pass `adAccountId` as `"act_<numeric_id>"` or a bare numeric ID like `"123456"` (automatically prefixed with `"act_"`, and auto-filled when the project pins one ad account).
- Always pass an explicit `fields` array to narrow both the wire payload and the TypeScript return type (`Pick<Model, TFields>`).
- For large Insights queries, use `await call('meta/graph/tasks/insightsReport', { adAccountId: 'act_...', level: 'ad', fields: [...], time_range: { since, until } })` instead of synchronous `getInsights` (omit `adAccountId` when the project pins a single account).
- Use `await call('meta/graph/adAccount/getCampaigns', { adAccountId: 'act_...', fields: [...], limit: 100 }, { paginate: true })` to follow `paging.cursors.after` / `paging.next` automatically.

## getInsights

Use the ad account's timezone for both dates. An empty `data` array usually means no ads delivered in that period.

    await call('meta/graph/adAccount/getInsights', { adAccountId: 'act_123456', time_range: { since: '2026-11-01', until: '2026-11-07' }, level: 'campaign', fields: ['campaign_name', 'impressions', 'spend'] })

Sum impressions across the selected project's pinned ad accounts for the same reporting dates. Each account uses its own timezone.

    const ids = tap.pins['meta/graph']?.adAccountId ?? []
    if (ids.length === 0) throw new Error('Pin adAccountId on this project in tap.config.ts first.')
    let impressions = 0
    for (const adAccountId of ids) {
      const report = await call('meta/graph/adAccount/getInsights', { adAccountId, level: 'account', time_range: { since: '2026-11-01', until: '2026-11-07' }, fields: ['impressions'] })
      for (const row of report.data) impressions += Number(row.impressions)
    }
    { impressions }
