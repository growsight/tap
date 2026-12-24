import type { OperationDef, OperationsRegistry } from './manifest.ts'

import { TapError, isTapError } from './errors.ts'
import {
	collectCursorPages,
	type CursorPaginationConfig,
	type CursorPaginationOptions,
	getValueByPath,
} from './pagination.ts'

export type AsyncTaskStatus = 'pending' | 'completed' | 'failed'

export type AsyncTaskPollClassification = {
	status: AsyncTaskStatus
	progress?: number
	errorMessage?: string
	errorData?: Readonly<Record<string, unknown>>
}

export type AsyncTaskStrategy<
	TSubmitParams = Record<string, unknown>,
	TSubmitResponse = unknown,
	TPollResponse = unknown,
	TResult = unknown,
> = {
	readonly name: string
	submit: (params: TSubmitParams) => Promise<TSubmitResponse>
	extractTaskId: (submitResponse: TSubmitResponse) => string
	poll: (taskId: string) => Promise<TPollResponse>
	classifyStatus: (pollResponse: TPollResponse) => AsyncTaskPollClassification
	fetchResult?: (
		taskId: string,
		pollResponse: TPollResponse,
	) => Promise<TResult>
}

export type RunAsyncTaskOptions = {
	/** Initial delay before polling in ms (default: 1000). */
	pollIntervalMs?: number
	/** Maximum delay between polls in ms (default: 10000). */
	maxPollIntervalMs?: number
	/** Exponential backoff multiplier (default: 1.5). */
	backoffFactor?: number
	/** Maximum number of poll attempts before timing out (default: 60). */
	maxAttempts?: number
	/** Overall wall-clock timeout in ms (optional). */
	timeoutMs?: number
	/** Optional AbortSignal for cancellation. */
	signal?: AbortSignal
	/** Custom sleep implementation (useful for deterministic tests). */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
	/** Optional progress callback invoked after each poll. */
	onProgress?: (info: {
		taskId: string
		attempt: number
		status: AsyncTaskStatus
		progress?: number
	}) => void
}

export type AsyncTaskRunResult<TResult = unknown, TPollResponse = unknown> = {
	taskId: string
	attempts: number
	elapsedMs: number
	pollResponse: TPollResponse
	result: TResult
}

export type DeclarativeAsyncTaskConfig = {
	readonly name: string
	readonly submitOp: string
	readonly pollOp: string
	readonly resultOp?: string
	/** Dot-paths to try in order when extracting the job/task ID from the submit response. */
	readonly taskIdPaths: readonly string[]
	/** Parameter name that carries the task ID in pollOp and resultOp (default: 'id'). */
	readonly taskIdParam?: string
	/** Extra static params passed to every poll request (e.g. `{ fields: [...] }`). */
	readonly pollParams?: Readonly<Record<string, unknown>>
	/** Extra static params passed to the result request (e.g. `{ limit: 500 }`). */
	readonly resultParams?: Readonly<Record<string, unknown>>
	/** Dot-path to the status value in the poll response. */
	readonly statusPath: string
	/** Poll status values indicating completion. */
	readonly completedValues: readonly string[]
	/** Poll status values indicating terminal failure. */
	readonly failedValues: readonly string[]
	/** Optional dot-path to a numeric progress indicator (e.g. percentage). */
	readonly progressPath?: string
	/** Optional dot-path to an error message in a failed poll response. */
	readonly errorMessagePath?: string
	/** Optional cursor pagination config applied when fetching resultOp. */
	readonly resultPagination?: CursorPaginationConfig
}

export type DeclarativeAsyncTaskRunner = (
	params: Record<string, unknown>,
	options?: RunAsyncTaskOptions & {
		resultParams?: Record<string, unknown>
		pagination?: CursorPaginationOptions
	},
) => Promise<AsyncTaskRunResult<unknown, unknown>>

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolvePromise, rejectPromise) => {
		if (signal?.aborted) {
			rejectPromise(
				new TapError({
					kind: 'ExecutionTimeout',
					message: 'Async task polling aborted.',
				}),
			)
			return
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort)
			resolvePromise()
		}, ms)
		const onAbort = () => {
			clearTimeout(timer)
			rejectPromise(
				new TapError({
					kind: 'ExecutionTimeout',
					message: 'Async task polling aborted.',
				}),
			)
		}
		signal?.addEventListener('abort', onAbort, { once: true })
	})
}

export function defineAsyncTask<
	TSubmitParams = Record<string, unknown>,
	TSubmitResponse = unknown,
	TPollResponse = unknown,
	TResult = unknown,
>(
	strategy: AsyncTaskStrategy<
		TSubmitParams,
		TSubmitResponse,
		TPollResponse,
		TResult
	>,
): AsyncTaskStrategy<TSubmitParams, TSubmitResponse, TPollResponse, TResult> {
	return strategy
}

export async function runAsyncTask<
	TSubmitParams,
	TSubmitResponse,
	TPollResponse,
	TResult = TPollResponse,
>(
	strategy: AsyncTaskStrategy<
		TSubmitParams,
		TSubmitResponse,
		TPollResponse,
		TResult
	>,
	params: TSubmitParams,
	options?: RunAsyncTaskOptions,
): Promise<AsyncTaskRunResult<TResult, TPollResponse>> {
	const started = Date.now()
	const pollIntervalMs = Math.max(0, options?.pollIntervalMs ?? 1_000)
	const maxPollIntervalMs = Math.max(
		pollIntervalMs,
		options?.maxPollIntervalMs ?? 10_000,
	)
	const backoffFactor = Math.max(1, options?.backoffFactor ?? 1.5)
	const maxAttempts = Math.max(1, Math.floor(options?.maxAttempts ?? 60))
	const timeoutMs = options?.timeoutMs
	const sleepFn = options?.sleep ?? defaultSleep

	if (options?.signal?.aborted) {
		throw new TapError({
			kind: 'ExecutionTimeout',
			message: `Async task "${strategy.name}" aborted before submission.`,
		})
	}

	const submitResponse = await strategy.submit(params)
	const taskId = strategy.extractTaskId(submitResponse)
	if (!taskId || typeof taskId !== 'string') {
		throw new TapError({
			kind: 'UpstreamApiError',
			message: `Async task "${strategy.name}" did not return a valid task ID.`,
			data: { task: strategy.name, submitResponse },
		})
	}

	// Bound each in-flight poll/result fetch by the same deadline as the loop.
	const withDeadline = <T>(work: Promise<T>): Promise<T> => {
		if (timeoutMs === undefined) return work
		const remaining = timeoutMs - (Date.now() - started)
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(
				() =>
					reject(
						new TapError({
							kind: 'ExecutionTimeout',
							message: `Async task "${strategy.name}" (${taskId}) timed out after ${timeoutMs}ms.`,
							data: {
								task: strategy.name,
								taskId,
								elapsedMs: Date.now() - started,
							},
						}),
					),
				Math.max(0, remaining),
			)
			work.then(
				(v) => {
					clearTimeout(timer)
					resolve(v)
				},
				(e: unknown) => {
					clearTimeout(timer)
					reject(e)
				},
			)
		})
	}

	try {
		let delayMs = pollIntervalMs

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			if (options?.signal?.aborted) {
				throw new TapError({
					kind: 'ExecutionTimeout',
					message: `Async task "${strategy.name}" (${taskId}) aborted while polling.`,
					data: {
						task: strategy.name,
						taskId,
						attempt,
						elapsedMs: Date.now() - started,
					},
				})
			}

			if (timeoutMs !== undefined && Date.now() - started >= timeoutMs) {
				throw new TapError({
					kind: 'ExecutionTimeout',
					message: `Async task "${strategy.name}" (${taskId}) timed out after ${timeoutMs}ms.`,
					data: {
						task: strategy.name,
						taskId,
						attempts: attempt - 1,
						elapsedMs: Date.now() - started,
					},
				})
			}

			const pollResponse = await withDeadline(strategy.poll(taskId))
			const state = strategy.classifyStatus(pollResponse)
			options?.onProgress?.({
				taskId,
				attempt,
				status: state.status,
				...(state.progress !== undefined ? { progress: state.progress } : {}),
			})

			if (state.status === 'completed') {
				const result = strategy.fetchResult
					? await withDeadline(strategy.fetchResult(taskId, pollResponse))
					: (pollResponse as unknown as TResult)
				return {
					taskId,
					attempts: attempt,
					elapsedMs: Date.now() - started,
					pollResponse,
					result,
				}
			}

			if (state.status === 'failed') {
				throw new TapError({
					kind: 'UpstreamApiError',
					message:
						state.errorMessage ??
						`Async task "${strategy.name}" (${taskId}) failed.`,
					retryable: false,
					data: {
						task: strategy.name,
						taskId,
						attempts: attempt,
						...(state.errorData ?? {}),
					},
				})
			}

			if (attempt < maxAttempts) {
				let waitMs = delayMs
				if (timeoutMs !== undefined) {
					const remaining = timeoutMs - (Date.now() - started)
					if (remaining <= 0) {
						throw new TapError({
							kind: 'ExecutionTimeout',
							message: `Async task "${strategy.name}" (${taskId}) timed out after ${timeoutMs}ms.`,
							data: {
								task: strategy.name,
								taskId,
								attempts: attempt,
								elapsedMs: Date.now() - started,
							},
						})
					}
					waitMs = Math.min(waitMs, remaining)
				}
				if (waitMs > 0) {
					await sleepFn(waitMs, options?.signal)
				}
				delayMs = Math.min(
					maxPollIntervalMs,
					Math.round(delayMs * backoffFactor),
				)
			}
		}

		throw new TapError({
			kind: 'ExecutionTimeout',
			message: `Async task "${strategy.name}" (${taskId}) did not finish after ${maxAttempts} poll attempts.`,
			data: {
				task: strategy.name,
				taskId,
				attempts: maxAttempts,
				elapsedMs: Date.now() - started,
			},
		})
	} catch (err) {
		// Once submitted, every failure must carry taskId so callers can resume polling.
		if (isTapError(err) && err.data?.['taskId'] === taskId) throw err
		throw new TapError({
			kind: isTapError(err) ? err.kind : 'ExecutionError',
			message: `Async task "${strategy.name}" (${taskId}): ${err instanceof Error ? err.message : String(err)}`,
			...(isTapError(err) && err.suggestions.length > 0
				? { suggestions: err.suggestions }
				: {}),
			data: {
				...(isTapError(err) ? (err.data ?? {}) : {}),
				task: strategy.name,
				taskId,
				elapsedMs: Date.now() - started,
			},
		})
	}
}

export function createAsyncTaskRunner(
	registry: OperationsRegistry,
	execute: (
		op: OperationDef,
		rawParams?: unknown,
		explicitRawBody?: unknown,
	) => Promise<unknown>,
	config: DeclarativeAsyncTaskConfig,
): DeclarativeAsyncTaskRunner {
	// Built on the first call: a site's registry may load its operations lazily.
	let opMap: Map<string, OperationDef> | undefined
	const getOp = (opId: string): OperationDef => {
		opMap ??= new Map(registry.operations.map((op) => [op.id, op]))
		const op = opMap.get(opId)
		if (!op) {
			throw new TapError({
				kind: 'UnknownOperation',
				message: `Async task "${config.name}" references unknown operation "${opId}" in ${registry.lib}.`,
				data: { lib: registry.lib, task: config.name, operationId: opId },
			})
		}
		return op
	}

	const taskIdParam = config.taskIdParam ?? 'id'
	const completedSet = new Set(config.completedValues)
	const failedSet = new Set(config.failedValues)

	return (params, options) => {
		const submitOp = getOp(config.submitOp)
		const pollOp = getOp(config.pollOp)
		const resultOp = config.resultOp ? getOp(config.resultOp) : undefined

		const strategy = defineAsyncTask<
			Record<string, unknown>,
			unknown,
			unknown,
			unknown
		>({
			name: config.name,
			submit: (submitParams) => execute(submitOp, submitParams),
			extractTaskId: (submitResp) => {
				for (const path of config.taskIdPaths) {
					const val = getValueByPath(submitResp, path)
					if (typeof val === 'string' && val.length > 0) return val
					if (typeof val === 'number' && Number.isFinite(val))
						return String(val)
				}
				return ''
			},
			poll: (taskId) =>
				execute(pollOp, {
					...(config.pollParams ?? {}),
					[taskIdParam]: taskId,
				}),
			classifyStatus: (pollResp) => {
				const rawStatus = getValueByPath(pollResp, config.statusPath)
				const statusStr = typeof rawStatus === 'string' ? rawStatus : ''
				const rawProgress = config.progressPath
					? getValueByPath(pollResp, config.progressPath)
					: undefined
				const progress =
					typeof rawProgress === 'number' && Number.isFinite(rawProgress)
						? rawProgress
						: undefined

				if (completedSet.has(statusStr)) {
					return {
						status: 'completed',
						...(progress !== undefined ? { progress } : {}),
					}
				}
				if (failedSet.has(statusStr)) {
					const rawErr = config.errorMessagePath
						? getValueByPath(pollResp, config.errorMessagePath)
						: undefined
					return {
						status: 'failed',
						...(progress !== undefined ? { progress } : {}),
						errorMessage:
							typeof rawErr === 'string' && rawErr.length > 0
								? `${config.name} failed (${statusStr}): ${rawErr}`
								: `${config.name} ended with status "${statusStr}".`,
						errorData:
							typeof pollResp === 'object' && pollResp !== null
								? (pollResp as Record<string, unknown>)
								: { status: statusStr },
					}
				}
				return {
					status: 'pending',
					...(progress !== undefined ? { progress } : {}),
				}
			},
			fetchResult: resultOp
				? async (taskId) => {
						const mergedResultParams: Record<string, unknown> = {
							...(config.resultParams ?? {}),
							...(options?.resultParams ?? {}),
							[taskIdParam]: taskId,
						}
						if (config.resultPagination) {
							return collectCursorPages(
								(pageParams) => execute(resultOp, pageParams),
								mergedResultParams,
								config.resultPagination,
								{
									...(options?.pagination ?? {}),
									signal: options?.pagination?.signal ?? options?.signal,
								},
							)
						}
						return execute(resultOp, mergedResultParams)
					}
				: undefined,
		})

		return runAsyncTask(strategy, params, options)
	}
}
