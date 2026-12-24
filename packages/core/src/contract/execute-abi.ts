import type { AuthMiddleware, SiteRuntime } from '../auth.ts'
import type {
	OperationDef,
	OperationEffect,
	OperationRef,
	OperationsRegistry,
	TapManifest,
} from '../manifest.ts'
import type { CursorPaginationOptions } from '../pagination.ts'
import type { ProtocolAdapter, SiteFetchOptions, TapFetch } from '../runtime.ts'
import type { CodecRegistry } from './codec.ts'
import type { CompactExecuteCatalog } from './compact.ts'
import type { PinCallContext } from './lens.ts'
import type {
	CompositeTaskExecutionPlan,
	OperationExecutionPlan,
	SiteExecutionPlan,
} from './plan.ts'

import { createAsyncTaskRunner } from '../async-task.ts'
import { TapError } from '../errors.ts'
import { EXECUTE_ABI_VERSION } from '../manifest.ts'
import { collectCursorPages } from '../pagination.ts'
import {
	buildRawOperation,
	composeAdapters,
	createOperationExecutor,
} from '../runtime.ts'
import { decodeExecuteCatalog } from './compact.ts'
import { validateWithCompactPlan } from './interpreter.ts'

export type ExecuteCallContext = PinCallContext

export type ExecuteHost = {
	readonly fetch: TapFetch
	readonly baseUrl?: string
	readonly provider?: string
	readonly adapter?: ProtocolAdapter
	readonly normalize?: boolean
	readonly callContext?: ExecuteCallContext
}

export type ExecuteCallOptions = {
	readonly paginate?: CursorPaginationOptions
	readonly signal?: AbortSignal
	readonly timeoutMs?: number
}

export type ResolvedOperationMeta = {
	readonly kind: 'operation' | 'task'
	readonly id: OperationRef
	readonly domain: string
	readonly fn: string
	readonly effect: OperationEffect
	readonly billable: boolean
	readonly response?: 'text' | 'binary'
	readonly method?: OperationDef['method']
	readonly path?: string
	readonly baseUrl?: string
}

export type ResolvedOperation = {
	readonly opMeta: ResolvedOperationMeta
	readonly execute: (
		params: unknown,
		host: ExecuteHost,
		options?: ExecuteCallOptions,
	) => Promise<unknown>
}

export type ResolvedRawMeta = {
	readonly kind: 'raw'
	readonly id: OperationRef
	readonly effect: OperationEffect
	readonly billable: boolean
	readonly method: OperationDef['method']
	readonly path: string
	readonly baseUrl?: string
}

export type ResolvedRawOperation = {
	readonly opMeta: ResolvedRawMeta
	readonly execute: (
		options: SiteFetchOptions | undefined,
		host: ExecuteHost,
	) => Promise<unknown>
}

export type SiteExecuteModule = {
	readonly executeAbiVersion: typeof EXECUTE_ABI_VERSION
	readonly manifest: TapManifest
	readonly auth: AuthMiddleware
	readonly codecs?: CodecRegistry
	readonly adapter?: ProtocolAdapter
	readonly hasPagination: boolean
	readonly listOperations: () => readonly OperationRef[]
	readonly resolve: (path: OperationRef) => ResolvedOperation | undefined
	readonly resolveRaw: (
		urlOrPath: string,
		method?: OperationDef['method'],
	) => ResolvedRawOperation
}

export function createSiteExecute(
	compact: CompactExecuteCatalog,
	manifest: TapManifest,
	runtime: SiteRuntime,
): SiteExecuteModule {
	let plan: SiteExecutionPlan | undefined
	let opMap: Map<string, OperationExecutionPlan> | undefined
	let taskMap: Map<string, CompositeTaskExecutionPlan> | undefined
	let writeReadRegexes:
		| ReadonlyArray<{ method: 'GET' | 'HEAD'; route: RegExp }>
		| undefined
	let allRefs: readonly OperationRef[] | undefined

	const ensurePlan = (): SiteExecutionPlan => {
		if (!plan) {
			plan = decodeExecuteCatalog(compact)
			opMap = new Map(plan.operations.map((o) => [o.def.id, o]))
			taskMap = new Map(plan.tasks.map((t) => [t.def.id, t]))
			writeReadRegexes = plan.writeReads.map((r) => ({
				method: r.method,
				route: new RegExp(r.pattern, 'i'),
			}))
		}
		return plan
	}

	const makeRegistry = (
		p: SiteExecutionPlan,
		ops: OperationDef[],
	): OperationsRegistry => ({
		lib: p.lib,
		version: p.version,
		baseUrl: p.baseUrl,
		operations: ops,
	})

	const makeExecutor = (
		p: SiteExecutionPlan,
		ops: OperationDef[],
		host: ExecuteHost,
		validatorById: ReadonlyMap<string, OperationExecutionPlan>,
	) =>
		createOperationExecutor(
			makeRegistry(p, ops),
			{
				fetch: host.fetch,
				...(host.baseUrl !== undefined ? { baseUrl: host.baseUrl } : {}),
				provider: host.provider ?? manifest.provider,
				...(runtime.codecs ? { codecs: runtime.codecs } : {}),
				...(manifest.pins ? { pins: manifest.pins } : {}),
				...(host.callContext ? { callContext: host.callContext } : {}),
				adapter: composeAdapters(runtime.adapter, host.adapter),
				...(host.normalize !== undefined ? { normalize: host.normalize } : {}),
			},
			undefined,
			(op, rawParams) => {
				const entry = validatorById.get(op.id)
				if (!entry) {
					return (rawParams ?? {}) as Record<string, unknown>
				}
				return validateWithCompactPlan(
					op,
					entry.paramsValidator,
					p.validators,
					rawParams,
				)
			},
			(op) => validatorById.get(op.id)?.lens,
		)

	return {
		executeAbiVersion: EXECUTE_ABI_VERSION,
		manifest,
		auth: runtime.auth,
		...(runtime.codecs ? { codecs: runtime.codecs } : {}),
		...(runtime.adapter ? { adapter: runtime.adapter } : {}),
		hasPagination: Boolean(runtime.pagination),
		listOperations(): readonly OperationRef[] {
			if (!allRefs) {
				const p = ensurePlan()
				allRefs = [
					...p.operations.map((o) => o.def.id),
					...p.tasks.map((t) => t.def.id),
				]
			}
			return allRefs
		},
		resolve(path: OperationRef): ResolvedOperation | undefined {
			const p = ensurePlan()
			const opPlan = opMap!.get(path)
			if (opPlan) {
				const def = opPlan.def
				const opMeta: ResolvedOperationMeta = {
					kind: 'operation',
					id: def.id,
					domain: def.domain,
					fn: def.fn,
					effect: def.effect,
					billable: def.billable,
					...(def.response ? { response: def.response } : {}),
					method: def.method,
					path: def.path,
					...(def.baseUrl ? { baseUrl: def.baseUrl } : {}),
				}
				return {
					opMeta,
					execute: async (params, host, options) => {
						const singleMap = new Map([[def.id, opPlan]])
						const exec = makeExecutor(p, [def], host, singleMap)
						if (options?.paginate) {
							if (!runtime.pagination) {
								throw new TapError({
									kind: 'InvalidParams',
									message: `${p.lib} has no cursor pagination; drop paginate.`,
								})
							}
							const initialParams = (params ?? {}) as Record<string, unknown>
							return collectCursorPages(
								(pageParams) => exec(def, pageParams),
								initialParams,
								runtime.pagination,
								{
									...options.paginate,
									...(options.signal ? { signal: options.signal } : {}),
								},
							)
						}
						return exec(def, params)
					},
				}
			}

			const taskPlan = taskMap!.get(path)
			if (taskPlan) {
				const taskDef = taskPlan.def
				const opMeta: ResolvedOperationMeta = {
					kind: 'task',
					id: taskDef.id,
					domain: taskDef.domain,
					fn: taskDef.fn,
					effect: taskDef.effect,
					billable: taskDef.billable,
				}
				return {
					opMeta,
					execute: async (params, host, options) => {
						const config = runtime.asyncTasks?.[taskDef.task]
						if (!config) {
							throw new TapError({
								kind: 'ExecutionError',
								message: `${taskDef.id} is in the execute catalog but not in runtime.asyncTasks; reinstall the site.`,
							})
						}
						// Closure of sub-operations required to execute this composite task.
						const subIds = [
							taskPlan.submitOp,
							taskPlan.pollOp,
							...(taskPlan.resultOp ? [taskPlan.resultOp] : []),
						]
						const subPlans = new Map<string, OperationExecutionPlan>()
						const subDefs: OperationDef[] = []
						for (const id of subIds) {
							const sub = opMap!.get(id)
							if (!sub) {
								throw new TapError({
									kind: 'UnknownOperation',
									message: `Async task "${taskDef.id}" references unknown sub-operation "${id}".`,
								})
							}
							subPlans.set(id, sub)
							subDefs.push(sub.def)
						}
						const registry = makeRegistry(p, subDefs)
						const exec = makeExecutor(p, subDefs, host, subPlans)
						const runner = createAsyncTaskRunner(registry, exec, config)
						const out = await runner(
							(params ?? {}) as Record<string, unknown>,
							{
								...(options?.signal ? { signal: options.signal } : {}),
								...(options?.timeoutMs !== undefined
									? { timeoutMs: options.timeoutMs }
									: {}),
								...(options?.paginate ? { pagination: options.paginate } : {}),
							},
						)
						return { taskId: out.taskId, result: out.result }
					},
				}
			}

			return undefined
		},
		resolveRaw(
			urlOrPath: string,
			method?: OperationDef['method'],
		): ResolvedRawOperation {
			const p = ensurePlan()
			const previewOp = buildRawOperation(
				p.lib,
				p.baseUrl,
				p.billable,
				writeReadRegexes!,
				urlOrPath,
				method ? { method } : undefined,
			)
			const resolvedMethod = previewOp.method
			const opMeta: ResolvedRawMeta = {
				kind: 'raw',
				id: previewOp.id,
				effect: previewOp.effect,
				billable: previewOp.billable,
				method: resolvedMethod,
				path: previewOp.path,
				...(previewOp.baseUrl ? { baseUrl: previewOp.baseUrl } : {}),
			}
			return {
				opMeta,
				execute: async (options, host) => {
					const activePins = host.callContext?.pins
					const activePinKeys = activePins
						? Object.entries(activePins)
								.filter(([, vals]) => vals !== undefined)
								.map(([key]) => key)
						: []
					if (activePinKeys.length > 0) {
						throw new TapError({
							kind: 'PinRawDenied',
							message: `call.raw is disabled for "${manifest.lib}" while pins (${activePinKeys.join(', ')}) are active.`,
							suggestions: [
								`Call an operation by its OperationRef instead (e.g. tap list ${manifest.lib} to browse operations).`,
							],
							data: {
								lib: manifest.lib,
								ref: previewOp.id,
								pins: activePinKeys,
							},
						})
					}
					if (
						options?.method !== undefined &&
						options.method !== resolvedMethod
					) {
						throw new TapError({
							kind: 'InvalidParams',
							message: `${previewOp.id} was resolved for method ${resolvedMethod}, cannot execute with method "${options.method}". Call resolveRaw again with the target method.`,
							data: {
								ref: previewOp.id,
								path: 'method',
								expected: resolvedMethod,
								got: options.method,
							},
						})
					}
					const op = buildRawOperation(
						p.lib,
						p.baseUrl,
						p.billable,
						writeReadRegexes!,
						urlOrPath,
						{
							...options,
							method: resolvedMethod,
						},
					)
					const exec = createOperationExecutor(
						makeRegistry(p, []),
						{
							fetch: host.fetch,
							...(host.baseUrl !== undefined ? { baseUrl: host.baseUrl } : {}),
							provider: host.provider ?? manifest.provider,
							adapter: composeAdapters(runtime.adapter, host.adapter),
							...(host.normalize !== undefined
								? { normalize: host.normalize }
								: {}),
						},
						undefined,
						(_op, rawParams) => (rawParams ?? {}) as Record<string, unknown>,
					)
					return exec(op, options?.headers ?? {}, options?.body)
				},
			}
		},
	}
}
