import * as v from 'valibot'

import { openCatalog } from '../catalog.ts'
import {
	PUBLIC_SQL_VIEWS_DDL,
	queryCatalogSql,
	type SqlDepth,
	type SqlProject,
} from '../discovery/sql.ts'
import { resolveTapPaths } from '../paths.ts'
import { base } from './base.ts'
import { publish } from './discovery-io.ts'

export default base.command(
	{
		description: `Run read-only SQL over the local SQLite discovery catalog (CSV, with optional post-query TypeScript projection). Prefer \`--sql - <<'SQL'\` for multi-line or quoted queries; short one-liners also work positionally.

Views:
${PUBLIC_SQL_VIEWS_DDL}`,
		examples: [
			`tap query --sql - <<'SQL'\nSELECT path, effect, in_depth, summary FROM ops WHERE site = 'posthog' AND billable = 0 LIMIT 10\nSQL`,
			`tap query --project params --sql - <<'SQL'\nSELECT o.path, f.field, f.type_name FROM ops o JOIN op_fields f ON f.path = o.path WHERE f.field = 'project_id' LIMIT 10\nSQL`,
			`tap query "SELECT site, count(*) AS n FROM ops GROUP BY site"`,
		],
		input: v.strictObject({
			sql: v.pipe(
				v.string(),
				v.nonEmpty(),
				v.description(
					"Read-only SELECT or WITH query over ops, op_fields, schemas, notes (prefer `--sql - <<'SQL'`).",
				),
			),
			limit: v.optional(
				v.pipe(
					v.number(),
					v.integer(),
					v.minValue(1),
					v.maxValue(50),
					v.description('Maximum rows returned: 1..50 (default 20).'),
				),
			),
			project: v.optional(
				v.pipe(
					v.picklist(['none', 'params', 'response', 'def']),
					v.description(
						'Post-query TypeScript projection for up to 10 distinct path values: none (default), params, response, or def.',
					),
				),
			),
			depth: v.optional(
				v.pipe(
					v.number(),
					v.integer(),
					v.minValue(0),
					v.maxValue(3),
					v.description(
						'Type expansion depth for --project: 0..3 (default 1).',
					),
				),
			),
		}),
		stdin: 'sql',
		positional: ['sql'],
	},
	async ({ input, io }) => {
		const paths = resolveTapPaths()
		const store = openCatalog(paths)
		try {
			return publish(
				io,
				await queryCatalogSql(paths, store, {
					sql: input.sql,
					limit: input.limit,
					project: input.project as SqlProject | undefined,
					depth: input.depth as SqlDepth | undefined,
				}),
				paths.cacheDir,
			)
		} finally {
			store.close()
		}
	},
)
