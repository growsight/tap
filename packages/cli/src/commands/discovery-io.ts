// Shared inputs and output of the discovery commands: a CSV or TypeScript body
// with `continue` / `remaining` / `truncated` / notices in the `$tap:` header.
import type { RuntimeIO } from '@celados/argc'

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

/** Discloses the page's facts and returns its body as plain text. */
export function publish(io: RuntimeIO, page: DiscoveryPage): string {
	io.disclose(disclosureOf(page))
	return page.text
}
