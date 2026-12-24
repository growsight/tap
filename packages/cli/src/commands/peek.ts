import * as v from 'valibot'

import { openCatalog } from '../catalog.ts'
import { type PeekDepth, peekCatalog } from '../discovery/peek.ts'
import { resolveTapPaths } from '../paths.ts'
import { base } from './base.ts'
import { publish } from './discovery-io.ts'

export default base.command(
	{
		description:
			'TypeScript for operations, their #params / #response slots and named types, within a fixed budget: unexpanded types come back in $tap.remaining.',
		examples: [
			'tap peek posthog/alerts/create',
			'tap peek posthog/query/create#params --depth 3',
			'tap peek posthog#HogQLQuery meta/graph#AdsInsights',
		],
		input: v.strictObject({
			targets: v.pipe(
				v.array(v.pipe(v.string(), v.nonEmpty())),
				v.minLength(1),
				v.maxLength(10),
				v.description(
					"1..10 of: an operation ('posthog/alerts/create'), a slot ('…#params', '…#response'), a type ('posthog#HogQLQuery', or a bare name unique across sites).",
				),
			),
			depth: v.optional(
				v.pipe(
					v.number(),
					v.integer(),
					v.minValue(0),
					v.maxValue(4),
					v.description(
						'Type expansion depth 0..4 (default 2); 3+ raises the budget to 12 KB.',
					),
				),
			),
		}),
		positional: ['targets'],
	},
	async ({ input, io }) => {
		const paths = resolveTapPaths()
		const store = openCatalog(paths)
		try {
			return publish(
				io,
				await peekCatalog(
					store,
					{
						targets: input.targets,
						depth: input.depth as PeekDepth | undefined,
					},
					paths.cacheDir,
				),
			)
		} finally {
			store.close()
		}
	},
)
