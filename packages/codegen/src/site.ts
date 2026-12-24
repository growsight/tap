import type {
	OptionField,
	PinField,
	ProbeConfig,
	SiteRuntime,
} from '@celados/tap-core'

import type { SiteTransformFn } from './transform.ts'

export type MultiOpenApiSpecEntry = {
	file: string
	/** Assign all operations from this spec to a single domain (e.g. 'contacts', 'deals'). */
	domain?: string
	/** Override base URL for operations in this spec. */
	baseUrl?: string
}

export type MultiDiscoverySpecEntry = {
	file: string
	/** Assign all operations from this Discovery document to a single domain (e.g. 'data', 'admin'). */
	domain?: string
	/** Override base URL for operations in this Discovery document. */
	baseUrl?: string
}

export type SiteSpecConfig =
	| {
			format: 'openapi'
			file?: string
			files?: readonly MultiOpenApiSpecEntry[]
			baseUrl?: string
	  }
	| {
			format: 'discovery'
			file?: string
			files?: readonly MultiDiscoverySpecEntry[]
			baseUrl?: string
	  }
	| {
			format: 'meta'
			/** Bundled Meta snapshot JSON `{ version, enums, nodes }` OR directory containing `*.json` + `enum_types.json`. */
			file?: string
			dir?: string
			baseUrl: string
	  }

/**
 * A source operation deliberately not generated. Declared via `t.exclude` in
 * `site.transform(t)` with a reason. `op` is the operation's source identity as
 * the coverage gate reports it (`<spec file>#METHOD /path`,
 * `<spec file>#<discovery method id>`, `<spec file>#Node METHOD endpoint`).
 */
export type SiteExclusion = { op: string; reason: string }

export type SiteProbeConfig = { operation: string } | ProbeConfig

export type SiteBillingConfig = {
	unit: string
	default?: 'billable' | 'free'
	costHeader?: string
	remainingHeader?: string
	costBodyPath?: string
}

type CodecKeyOf<TRuntime> = TRuntime extends {
	readonly codecs?: infer C
}
	? C extends Readonly<Record<string, unknown>>
		? [keyof C] extends [never]
			? string
			: Extract<keyof C, string>
		: string
	: string

export type SitePinField<TCodec extends string = string> = Omit<
	PinField,
	'codec'
> & {
	codec?: TCodec
}

export type SiteOptionField<TCodec extends string = string> = Omit<
	OptionField,
	'codec'
> & {
	codec?: TCodec
}

export type SiteDefinition<
	TCodec extends string = string,
	TPin extends string = string,
> = {
	lib: string
	/** One agent-facing line naming what the API covers (not how the package is built); `tap list` shows it to pick a library. */
	description: string
	provider?: string
	spec: SiteSpecConfig
	transform?: SiteTransformFn<TCodec, TPin>
	allowedOrigins?: readonly string[]
	optionalCredentials?: readonly string[]
	pins?: Record<string, SitePinField<TCodec>>
	options?: Record<string, SiteOptionField<TCodec>>
	probe?: SiteProbeConfig
	billing?: SiteBillingConfig
	flat?: boolean
}

export function defineSite<TRuntime extends SiteRuntime = SiteRuntime>(
	config: SiteDefinition<CodecKeyOf<TRuntime>>,
): SiteDefinition<CodecKeyOf<TRuntime>> {
	return config
}
