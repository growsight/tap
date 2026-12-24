import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export type TapSdkTarget =
	/** An OperationRef (`posthog/alerts/create`) or a path glob (`dataforseo/serp/googleOrganic*`). */
	| string
	| {
			readonly path: string
			/** Also generate a Valibot schema of the response (default: TS type only). */
			readonly responseSchema?: boolean
	  }

export type TapSdkConfig = {
	/** What to project; every entry must match at least one operation. */
	readonly targets: readonly TapSdkTarget[]
	/** Output directory relative to the project root, e.g. `src/gen/tap`. */
	readonly output: string
	/** Warn when one target reaches more named types than this (default 100). */
	readonly warnTypeThreshold?: number
}

/** Identity helper for `tap.sdk.ts`: `export default defineTapSdk({ ... })`. */
export function defineTapSdk(config: TapSdkConfig): TapSdkConfig {
	return config
}

export const CONFIG_FILES = [
	'tap.sdk.ts',
	'tap.sdk.mts',
	'tap.sdk.js',
	'tap.sdk.mjs',
] as const

export class TapSdkError extends Error {
	readonly code: string
	readonly hint?: string
	readonly data?: Readonly<Record<string, unknown>>

	constructor(options: {
		code: string
		message: string
		hint?: string
		data?: Readonly<Record<string, unknown>>
	}) {
		super(options.message)
		this.name = 'TapSdkError'
		this.code = options.code
		if (options.hint !== undefined) this.hint = options.hint
		if (options.data !== undefined) this.data = options.data
	}
}

function invalid(message: string): TapSdkError {
	return new TapSdkError({
		code: 'INVALID_SDK_CONFIG',
		message,
		hint: "export default defineTapSdk({ output: 'src/gen/tap', targets: ['posthog/alerts/create'] })",
	})
}

export function assertTapSdkConfig(raw: unknown): TapSdkConfig {
	if (typeof raw !== 'object' || raw === null)
		throw invalid('The SDK config must be an object.')
	const config = raw as Record<string, unknown>
	if (typeof config['output'] !== 'string' || config['output'].trim() === '')
		throw invalid('`output` must be a non-empty directory path.')
	const targets = config['targets']
	if (!Array.isArray(targets) || targets.length === 0)
		throw invalid('`targets` must list at least one OperationRef or glob.')
	for (const target of targets) {
		const path =
			typeof target === 'string'
				? target
				: typeof target === 'object' && target !== null
					? (target as { path?: unknown }).path
					: undefined
		if (typeof path !== 'string' || !path.includes('/'))
			throw invalid(
				`Invalid target ${JSON.stringify(target)}: expected an OperationRef like 'posthog/alerts/create' or { path, responseSchema }.`,
			)
	}
	const threshold = config['warnTypeThreshold']
	if (
		threshold !== undefined &&
		(typeof threshold !== 'number' ||
			!Number.isInteger(threshold) ||
			threshold < 1)
	)
		throw invalid('`warnTypeThreshold` must be a positive integer.')
	return config as unknown as TapSdkConfig
}

/** The config file `generateTapSdk` reads when none is given inline. */
export function findConfigFile(root: string, path?: string): string {
	if (path) {
		const file = isAbsolute(path) ? path : resolve(root, path)
		if (!existsSync(file))
			throw new TapSdkError({
				code: 'SDK_CONFIG_NOT_FOUND',
				message: `No SDK config at ${file}.`,
				hint: `Create it: export default defineTapSdk({ output: 'src/gen/tap', targets: [...] })`,
			})
		return file
	}
	for (const name of CONFIG_FILES) {
		const file = resolve(root, name)
		if (existsSync(file)) return file
	}
	throw new TapSdkError({
		code: 'SDK_CONFIG_NOT_FOUND',
		message: `No ${CONFIG_FILES.join(' / ')} in ${root}.`,
		hint: "Create tap.sdk.ts: import { defineTapSdk } from '@celados/tap/codegen'; export default defineTapSdk({ output: 'src/gen/tap', targets: [...] })",
	})
}

/** Imports the config module fresh (a watcher re-reads it after edits). */
export async function loadConfigFile(file: string): Promise<TapSdkConfig> {
	const url = `${pathToFileURL(file).href}?t=${Date.now()}`
	const mod = (await import(url)) as { default?: unknown; config?: unknown }
	return assertTapSdkConfig(mod.default ?? mod.config)
}
