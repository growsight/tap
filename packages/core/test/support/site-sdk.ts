// Site tests drive a site through its `./execute` ABI: `createSdk(host)`
// answers `sdk.<domain>.<fn>(params)` (flat sites: `sdk.<fn>(params)`) by
// resolving the OperationRef, plus `$paginate`, `$fetch` and `$asyncTasks`
// the way the CLI calls them. `operations` are the runtime definitions the
// execute catalog carries.
import {
	decodeExecuteCatalog,
	type CompactExecuteCatalog,
	type CursorPaginationOptions,
	type ExecuteHost,
	type OperationDef,
	type SiteExecuteModule,
	type SiteFetchOptions,
	TapError,
} from '@celados/tap-core'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// oxlint-disable-next-line no-explicit-any -- untyped answers for assertions
type Answer = Promise<any>
type Call = (params?: Record<string, unknown>) => Answer

// Dynamic `sdk.<domain>.<fn>` access; assertions read untyped answers.
// oxlint-disable-next-line no-explicit-any -- a Proxy over runtime paths
type SiteSdk = any

export function siteTestKit(execute: SiteExecuteModule, siteDir: string) {
	const lib = execute.manifest.lib
	const flat = execute.manifest.flat === true
	const plan = decodeExecuteCatalog(
		JSON.parse(
			readFileSync(join(siteDir, 'gen/exec-catalog.json'), 'utf8'),
		) as CompactExecuteCatalog,
	)
	const run = (
		ref: string,
		params: unknown,
		host: ExecuteHost,
		options?: Parameters<
			NonNullable<ReturnType<SiteExecuteModule['resolve']>>['execute']
		>[2],
	) => {
		const resolved = execute.resolve(ref)
		if (!resolved)
			throw new TapError({
				kind: 'UnknownOperation',
				message: `Unknown operation "${ref}".`,
			})
		return resolved.execute(params, host, options)
	}

	const createSdk = (host: ExecuteHost): SiteSdk => {
		const domain = (name: string) =>
			new Proxy(
				((params?: unknown) => run(`${lib}/${name}`, params, host)) as Call,
				{
					get: (_target, fn) =>
						typeof fn === 'string'
							? (params?: unknown) => run(`${lib}/${name}/${fn}`, params, host)
							: undefined,
				},
			)
		const special: Record<string, unknown> = {
			$paginate: (
				ref: string,
				params?: Record<string, unknown>,
				options: CursorPaginationOptions = {},
			) => run(ref, params, host, { paginate: options }),
			$fetch: (urlOrPath: string, options?: SiteFetchOptions) =>
				execute.resolveRaw(urlOrPath, options?.method).execute(options, host),
			$asyncTasks: new Proxy(
				{},
				{
					get: (_target, task) =>
						typeof task === 'string'
							? (params?: unknown) => run(`${lib}/tasks/${task}`, params, host)
							: undefined,
				},
			),
		}
		return new Proxy({} as SiteSdk, {
			get: (_target, key) =>
				typeof key !== 'string'
					? undefined
					: key in special
						? special[key]
						: flat
							? (params?: unknown) => run(`${lib}/${key}`, params, host)
							: domain(key),
		})
	}

	const operations: { operations: OperationDef[] } = {
		operations: plan.operations.map((o) => o.def),
	}
	return { createSdk, operations }
}
