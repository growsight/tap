import * as v from 'valibot'

import { openCatalog } from '../catalog.ts'
import { listCatalog } from '../discovery/list.ts'
import { resolveTapPaths } from '../paths.ts'
import { base } from './base.ts'
import { limitField, offsetField, publish } from './discovery-io.ts'

export default base.command(
	{
		description:
			"Browse the catalog as directories (CSV): sites, a site's domains, or a domain's operations with effect (r/w/r$/w$) and in/out complexity dN(Mt).",
		examples: [
			'tap list',
			'tap list posthog',
			'tap list posthog/alerts',
			'tap list google --depth 2',
		],
		input: v.strictObject({
			path: v.optional(
				v.pipe(
					v.string(),
					v.description(
						"Directory: omit for the root; e.g. 'google', 'posthog', 'posthog/alerts'.",
					),
				),
			),
			depth: v.optional(
				v.pipe(
					v.number(),
					v.integer(),
					v.minValue(1),
					v.maxValue(2),
					v.description('Levels to expand: 1 (default) or 2.'),
				),
			),
			limit: limitField(50),
			offset: offsetField,
		}),
		positional: ['path'],
	},
	async ({ input, io }) => {
		const paths = resolveTapPaths()
		const store = openCatalog(paths)
		try {
			return publish(
				io,
				await listCatalog(store, {
					...input,
					depth: input.depth as 1 | 2 | undefined,
				}),
				paths.cacheDir,
			)
		} finally {
			store.close()
		}
	},
)
