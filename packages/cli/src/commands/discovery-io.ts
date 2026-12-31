// Shared inputs and output of the discovery commands: a CSV or TypeScript body
// with `continue` / `remaining` / notices in the `$tap:` header. Oversized
// replies spill to `$tap.io.out` under the tap cache directory.
import type { Rendered, RuntimeIO } from '@celados/argc'

import { out } from '@celados/argc'
import { join } from 'node:path'
import * as v from 'valibot'

import { type DiscoveryPage, disclosureOf } from '../discovery/format.ts'

export function limitField(fallback: number) {
	return v.optional(
		v.pipe(
			v.number(),
			v.integer(),
			v.minValue(1),
			v.maxValue(100),
			v.description(`Rows per page: 1..100 (default ${fallback}).`),
		),
	)
}

export const offsetField = v.optional(
	v.pipe(
		v.number(),
		v.integer(),
		v.minValue(0),
		v.description('Rows to skip; `$tap.continue` carries the next value.'),
	),
)

/** Discloses the page's facts and returns its body (or `out.fit` fold). */
export function publish(
	io: RuntimeIO,
	page: DiscoveryPage,
	cacheDir: string,
): string | Rendered<string> {
	io.setOutputContext?.({ dir: join(cacheDir, 'out') })
	io.disclose(disclosureOf(page))
	return page.fold ? out.fit(page.text, page.fold) : page.text
}
