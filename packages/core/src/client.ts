// The runtime of a downstream SDK projection (`@celados/tap/codegen`): one
// call function over the operations a project picked, with the site's own
// auth, origin allow-list, adapter, pagination and async tasks, and params
// validated by the generated Valibot schemas through Standard Schema. It
// never sees a catalog: the generated file carries only the picked
// operations' runtime definitions.
import type { SiteRuntime } from './auth.ts'
import type { CodecRegistry } from './contract/codec.ts'
import type { OperationLens } from './contract/lens.ts'
import type {
	OperationDef,
	OperationsRegistry,
	TapManifest,
} from './manifest.ts'
import type { CursorPaginationOptions } from './pagination.ts'
import type { FetchLike } from './transport.ts'
import type { StandardSchemaV1 } from './validation.ts'

import { createAsyncTaskRunner } from './async-task.ts'
import { TapError } from './errors.ts'
import { collectCursorPages } from './pagination.ts'
import {
	composeAdapters,
	createAuthedFetch,
	createOperationExecutor,
	type ProtocolAdapter,
} from './runtime.ts'

export type SiteClientSite = Pick<
	TapManifest,
	'lib' | 'version' | 'baseUrl' | 'allowedOrigins' | 'provider'
> & {
	readonly codecs?: CodecRegistry
}

export type SiteClientSpec = {
	readonly site: SiteClientSite
	readonly runtime: SiteRuntime
	/** Picked operations plus the private sub-operations of picked tasks. */
	readonly operations: readonly OperationDef[]
	/** Compiled OperationLens per picked/private operation (P-0009). */
	readonly lenses?: Readonly<Record<string, OperationLens>>
	/** Picked composite tasks: OperationRef → the runtime's `asyncTasks` key. */
	readonly tasks?: Readonly<Record<string, string>>
	/** Params schema by OperationRef (a task's is its submit operation's). */
	readonly schemas: Readonly<Record<string, StandardSchemaV1>>
}

export type SiteClientOptions<TCredential extends string = string> = {
	/** Sent only to the site's allowed origins. */
	credentials: Readonly<Record<TCredential, string>>
	/** Transport, e.g. to read response headers; defaults to the global fetch. */
	fetch?: FetchLike
	/** Site connection options some auth middlewares read (e.g. PostHog `region`, Google Ads `loginCustomerId`, Google Workspace `subject`). */
	options?: Readonly<Record<string, string>>
	/** false returns values as the upstream sent them (envelopes still unwrapped). */
	normalize?: boolean
	/** Overrides the site's base URL (tests, proxies). */
	baseUrl?: string
	/** Composed after the site's own adapter. */
	adapter?: ProtocolAdapter
}

export type SiteCallOptions = {
	/** Cursor pagination: `{ items, pages, nextCursor?, truncated }`. */
	paginate?: true | CursorPaginationOptions
	signal?: AbortSignal
	/** Async tasks: overall wall-clock budget. */
	timeoutMs?: number
}

export type SiteCall = (
	ref: string,
	params?: unknown,
	options?: SiteCallOptions,
) => Promise<unknown>

export function createSiteClient(
	spec: SiteClientSpec,
	options: SiteClientOptions,
): SiteCall {
	const { site, runtime } = spec
	const registry: OperationsRegistry = {
		lib: site.lib,
		version: site.version,
		baseUrl: site.baseUrl,
		operations: [...spec.operations],
	}
	const byId = new Map(spec.operations.map((op) => [op.id, op]))
	const codecs = site.codecs ?? runtime.codecs
	const execute = createOperationExecutor(
		registry,
		{
			fetch: createAuthedFetch({
				auth: runtime.auth,
				allowedOrigins: site.allowedOrigins,
				lib: site.lib,
				credentials: options.credentials,
				...(options.options ? { options: options.options } : {}),
				...(options.fetch ? { baseFetch: options.fetch } : {}),
			}),
			provider: site.provider,
			...(codecs ? { codecs } : {}),
			adapter: composeAdapters(runtime.adapter, options.adapter),
			...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
			...(options.normalize !== undefined
				? { normalize: options.normalize }
				: {}),
		},
		(op) => spec.schemas[op.id],
		undefined,
		spec.lenses ? (op) => spec.lenses?.[op.id] : undefined,
	)

	return async (ref, params, callOptions) => {
		const task = spec.tasks?.[ref]
		if (task !== undefined) {
			const config = runtime.asyncTasks?.[task]
			if (!config)
				throw new TapError({
					kind: 'ExecutionError',
					message: `${ref}: the installed ${site.lib} runtime has no async task "${task}"; regenerate the SDK.`,
				})
			const paginate = callOptions?.paginate
			const out = await createAsyncTaskRunner(
				registry,
				execute,
				config,
			)((params ?? {}) as Record<string, unknown>, {
				...(callOptions?.signal ? { signal: callOptions.signal } : {}),
				...(callOptions?.timeoutMs !== undefined
					? { timeoutMs: callOptions.timeoutMs }
					: {}),
				...(paginate ? { pagination: paginate === true ? {} : paginate } : {}),
			})
			return { taskId: out.taskId, result: out.result }
		}
		const op = byId.get(ref)
		if (!op)
			throw new TapError({
				kind: 'UnknownOperation',
				message: `${ref} is not in this generated client; add it to the SDK targets and regenerate.`,
				data: { ref },
			})
		const paginate = callOptions?.paginate
		if (!paginate) return execute(op, params)
		if (!runtime.pagination)
			throw new TapError({
				kind: 'InvalidParams',
				message: `${site.lib} has no cursor pagination; drop paginate.`,
				data: { ref },
			})
		return collectCursorPages(
			(pageParams) => execute(op, pageParams),
			(params ?? {}) as Record<string, unknown>,
			runtime.pagination,
			{
				...(paginate === true ? {} : paginate),
				...(callOptions?.signal ? { signal: callOptions.signal } : {}),
			},
		)
	}
}
