import { domainError, group } from '@celados/argc'
import { generateTapSdk, TapSdkError } from '@celados/tap/codegen'
import * as v from 'valibot'

import { base, reply } from './base.ts'

export default group(
	{
		visibility: 'fold',
		description: 'Project picked operations into a typed client for an app.',
	},
	{
		generate: base.command(
			{
				description:
					"Write typed clients and Valibot params schemas for a project's tap.sdk.ts targets (same as its `tap-sdk generate`).",
				examples: [
					'tap sdk.generate',
					'tap sdk.generate --check',
					'tap sdk.generate --config tools/tap.sdk.ts',
				],
				input: v.strictObject({
					config: v.optional(
						v.pipe(
							v.string(),
							v.description(
								'Config file relative to the cwd (default: tap.sdk.ts).',
							),
						),
					),
					check: v.optional(
						v.pipe(
							v.boolean(),
							v.description(
								'Write nothing; fail with SDK_DRIFT when output is stale.',
							),
						),
					),
				}),
			},
			async ({ input, io }) => {
				try {
					const result = await generateTapSdk({
						root: process.cwd(),
						...(input.config ? { configPath: input.config } : {}),
						...(input.check ? { check: true } : {}),
					})
					return reply(
						io,
						{
							output: result.output,
							sites: result.sites.map((s) => ({
								site: s.site,
								file: s.file,
								operations: s.operations,
								changed: s.changed,
							})),
							...(result.removed.length ? { removed: result.removed } : {}),
						},
						result.notices,
					)
				} catch (error) {
					if (error instanceof TapSdkError)
						throw domainError(error.code, error.message, {
							...(error.hint ? { hint: error.hint } : {}),
							...(error.data !== undefined ? { data: error.data } : {}),
						})
					throw error
				}
			},
		),
	},
)
