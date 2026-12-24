import {
	basic,
	defineAdapter,
	defineRuntime,
	PartialFailureError,
	type PartialFailureItem,
	TapUpstreamError,
} from '@celados/tap-core'

const DFS_ENVELOPE_OK_CODE = 20_000
// 20000 = Ok (completed), 20100 = Task Created (task_post accepted; caller polls task_get with task.id).
const DFS_TASK_OK_CODES = new Set([20_000, 20_100])

type DfsTask = {
	id?: string | null
	status_code?: number
	status_message?: string
	result?: unknown[] | null
}

type DfsEnvelope = {
	status_code?: number
	status_message?: string
	cost?: number
	tasks?: (DfsTask | null)[] | null
}

// Whether the answer's envelope or every one of its tasks carries an error
// code: DataForSEO answers HTTP 200 and reports refusals in the body.
function refused(payload: unknown): boolean {
	if (typeof payload !== 'object' || payload === null) return false
	const env = payload as DfsEnvelope
	if (typeof env.status_code !== 'number') return false
	if (env.status_code !== DFS_ENVELOPE_OK_CODE) return true
	if (!Array.isArray(env.tasks) || env.tasks.length === 0) return false
	return env.tasks.every(
		(task) =>
			typeof task !== 'object' ||
			task === null ||
			(typeof task.status_code === 'number' &&
				!DFS_TASK_OK_CODES.has(task.status_code)),
	)
}

export const runtime = defineRuntime({
	auth: basic(),
	adapter: defineAdapter({
		fallback: {
			// The host marks a refused call rejected, not applied; the cost the
			// envelope reports is billed and disclosed either way.
			classifyOutcome(_op, _response, bodyText) {
				try {
					return refused(JSON.parse(bodyText)) ? 'rejected' : undefined
				} catch {
					return undefined
				}
			},
			transformResponse(op, payload, response) {
				// `status` stays the HTTP status; DataForSEO's own result code
				// (40100, 40501, 50000…) is `code` and never decides a retry.
				const fail = (code: number | undefined, message: string) =>
					new TapUpstreamError({
						provider: 'dataforseo',
						lib: 'dataforseo',
						operationId: op.id,
						status: response.status,
						...(code !== undefined ? { code } : {}),
						endpoint: `${op.method} ${op.path}`,
						message: `dataforseo ${op.id} failed (${code ?? `HTTP ${response.status}`}): ${message}`,
						retryable: false,
						body: payload,
					})
				// The envelope first: every answer carries a numeric status_code.
				if (typeof payload !== 'object' || payload === null) {
					throw fail(undefined, 'answer is not a DataForSEO envelope')
				}
				const env = payload as DfsEnvelope
				if (typeof env.status_code !== 'number') {
					throw fail(undefined, 'envelope without status_code')
				}
				if (env.status_code !== DFS_ENVELOPE_OK_CODE) {
					throw fail(env.status_code, env.status_message ?? 'unknown error')
				}
				if (env.tasks === undefined || env.tasks === null) return payload
				if (!Array.isArray(env.tasks)) {
					throw fail(undefined, 'envelope tasks is not a list')
				}
				if (env.tasks.length === 0) return payload

				const succeeded: DfsTask[] = []
				const failures: PartialFailureItem[] = []
				for (let idx = 0; idx < env.tasks.length; idx++) {
					const task = env.tasks[idx]
					// Then each task: a missing task is a failed one (code 0).
					if (typeof task !== 'object' || task === null) {
						failures.push({
							index: idx,
							code: 0,
							message: 'missing task',
							item: task,
						})
					} else if (
						typeof task.status_code === 'number' &&
						!DFS_TASK_OK_CODES.has(task.status_code)
					) {
						failures.push({
							index: idx,
							code: task.status_code,
							message: task.status_message ?? 'task failed',
							item: task,
						})
					} else {
						// Preserve the full task object (including `id` and `status_code` for 20100 Task Created).
						succeeded.push(task)
					}
				}

				if (failures.length > 0 && succeeded.length > 0) {
					throw new PartialFailureError({
						message: `dataforseo ${op.id} partially failed: ${succeeded.length} succeeded, ${failures.length} failed.`,
						results: succeeded,
						failures,
					})
				}
				if (failures.length > 0) {
					const first = failures[0]!
					throw fail(
						typeof first.code === 'number' && first.code !== 0
							? first.code
							: undefined,
						`task ${first.index}: ${first.message}`,
					)
				}
				return payload
			},
		},
	}),
})
