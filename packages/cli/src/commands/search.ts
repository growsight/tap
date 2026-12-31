import * as v from 'valibot'

import { openCatalog } from '../catalog.ts'
import { searchCatalog } from '../discovery/search.ts'
import { resolveTapPaths } from '../paths.ts'
import { base } from './base.ts'
import { limitField, offsetField, publish } from './discovery-io.ts'

export default base.command(
	{
		description:
			'Find operations, types and fields (CSV). A query with "/" is a path glob (*, **, {a,b}, (a|b)); otherwise keywords or a regex, and a field name lists the operations that reach it.',
		examples: [
			"tap search 'google/**/(list|get)*campaign*'",
			"tap search 'domain rating' --path 'ahrefs/**'",
			'tap search breakdown_limit',
			"tap search 'dataforseo/serp/*' --effect r --limit 5",
		],
		input: v.strictObject({
			q: v.optional(
				v.pipe(
					v.string(),
					v.maxLength(256),
					v.description(
						"Path glob ('posthog/**/alert*'), keywords ('domain rating'), regex ('backlink|refdomain') or a field name.",
					),
				),
			),
			path: v.optional(
				v.pipe(
					v.string(),
					v.description(
						"Restrict to paths matching this glob, e.g. 'posthog/**'.",
					),
				),
			),
			kind: v.optional(
				v.pipe(
					v.picklist(['all', 'op', 'field', 'type']),
					v.description('What to match: all (default), op, field or type.'),
				),
			),
			effect: v.optional(
				v.pipe(
					v.picklist(['r', 'w']),
					v.description('Only reads (r) or writes (w).'),
				),
			),
			billable: v.optional(
				v.pipe(v.boolean(), v.description('Only billable operations.')),
			),
			limit: limitField(20),
			offset: offsetField,
		}),
		positional: ['q'],
	},
	async ({ input, io }) => {
		const paths = resolveTapPaths()
		const store = openCatalog(paths)
		try {
			return publish(io, await searchCatalog(store, input), paths.cacheDir)
		} finally {
			store.close()
		}
	},
)
