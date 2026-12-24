import {
	bearer,
	composeAuth,
	defineAdapter,
	defineAuth,
	defineCursorPagination,
	defineRuntime,
	prefixCodec,
	type RetryClassification,
	TapUpstreamError,
} from '@celados/tap-core'
import { createHmac } from 'node:crypto'

type GraphErrorPayload = {
	code?: number
	error_subcode?: number
	error_user_msg?: string
	error_user_title?: string
	fbtrace_id?: string
	message?: string
	type?: string
}

type GraphFailureKind =
	| 'unauthorized'
	| 'forbidden'
	| 'rate_limited'
	| 'unavailable'
	| 'bad_request'

type BucUsageEntry = {
	call_count?: number
	total_cputime?: number
	total_time?: number
	type?: string
	estimated_time_to_regain_access?: number
}

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613])

function isRateLimitCode(code: number): boolean {
	return RATE_LIMIT_CODES.has(code) || (code >= 80_000 && code <= 80_014)
}

function classifyGraphFailure(
	status: number,
	err: GraphErrorPayload,
): GraphFailureKind {
	const code = err.code ?? 0
	if (code === 190 || status === 401) return 'unauthorized'
	if (
		code === 10 ||
		(code >= 200 && code <= 299) ||
		(code === 100 && err.error_subcode === 33)
	) {
		return 'forbidden'
	}
	if (isRateLimitCode(code) || status === 429) return 'rate_limited'
	if (code === 1 || code === 2 || status >= 500) return 'unavailable'
	return 'bad_request'
}

function extractGraphError(payload: unknown): GraphErrorPayload | undefined {
	if (typeof payload !== 'object' || payload === null) return undefined
	const maybe = (payload as Record<string, unknown>)['error']
	if (typeof maybe !== 'object' || maybe === null) return undefined
	return maybe as GraphErrorPayload
}

function formatGraphErrorMessage(
	endpoint: string,
	status: number,
	err: GraphErrorPayload,
	failureKind: GraphFailureKind,
): string {
	const parts: string[] = []
	if (err.type) parts.push(err.type)
	if (err.code !== undefined) parts.push(`code=${err.code}`)
	if (err.error_subcode !== undefined)
		parts.push(`subcode=${err.error_subcode}`)
	if (err.fbtrace_id) parts.push(`fbtrace_id=${err.fbtrace_id}`)
	const detail = [err.message, err.error_user_msg].filter(Boolean).join(' — ')
	const metaStr = parts.length > 0 ? ` [${parts.join(', ')}]` : ''
	return `meta/graph ${endpoint} failed (${status} ${failureKind})${metaStr}: ${detail || 'Graph API error'}`
}

function buildGraphUpstreamError(
	opId: string,
	endpoint: string,
	status: number,
	payload: unknown,
	err: GraphErrorPayload,
): TapUpstreamError {
	const failureKind = classifyGraphFailure(status, err)
	const retryable =
		failureKind === 'rate_limited' || failureKind === 'unavailable'
	return new TapUpstreamError({
		provider: 'meta',
		lib: 'meta/graph',
		operationId: opId,
		status,
		endpoint,
		message: formatGraphErrorMessage(endpoint, status, err, failureKind),
		retryable,
		body: {
			failureKind,
			graphCode: err.code,
			graphSubcode: err.error_subcode,
			fbtraceId: err.fbtrace_id,
			graphType: err.type,
			errorUserMsg: err.error_user_msg,
			raw: payload,
		},
	})
}

function parseBusinessUseCaseUsage(headerValue: string | null): {
	maxPct: number
	regainMinutes: number
	usageType?: string
} {
	if (!headerValue) return { maxPct: 0, regainMinutes: 0 }
	try {
		const parsed = JSON.parse(headerValue) as Record<string, unknown>
		let maxPct = 0
		let regainMinutes = 0
		let usageType: string | undefined
		for (const entries of Object.values(parsed)) {
			if (!Array.isArray(entries)) continue
			for (const entry of entries as BucUsageEntry[]) {
				const pct = Math.max(
					entry.call_count ?? 0,
					entry.total_cputime ?? 0,
					entry.total_time ?? 0,
				)
				if (pct > maxPct) {
					maxPct = pct
					usageType = entry.type
				}
				if (
					typeof entry.estimated_time_to_regain_access === 'number' &&
					entry.estimated_time_to_regain_access > regainMinutes
				) {
					regainMinutes = entry.estimated_time_to_regain_access
				}
			}
		}
		return { maxPct, regainMinutes, usageType }
	} catch {
		return { maxPct: 0, regainMinutes: 0 }
	}
}

const META_CURSOR_PAGINATION = defineCursorPagination({
	itemsPath: 'data',
	cursorPath: 'paging.cursors.after',
	hasMorePath: 'paging.next',
	cursorParam: 'after',
})

const emptyInsights = {
	field: 'data',
	message:
		'Empty Ads Insights data usually means no ad delivery in the selected period. Permission failures return an API error.',
}

export const runtime = defineRuntime({
	auth: composeAuth(
		bearer({ credentialKey: 'accessToken' }),
		defineAuth({
			name: 'meta-appsecret-proof',
			requiredCredentials: ['accessToken', 'appSecret'],
			apply(ctx) {
				const token = ctx.credentials['accessToken'] ?? ''
				const secret = ctx.credentials['appSecret'] ?? ''
				ctx.redactor.add(token)
				ctx.redactor.add(secret)
				if (token && secret) {
					const proof = createHmac('sha256', secret).update(token).digest('hex')
					ctx.redactor.add(proof)
					ctx.url.searchParams.set('appsecret_proof', proof)
				}
			},
		}),
	),
	pagination: META_CURSOR_PAGINATION,
	codecs: {
		metaAccount: prefixCodec('act_', /^\d+$/, ['123456789'], {
			name: 'metaAccount',
		}),
	},
	asyncTasks: {
		insightsReport: {
			name: 'meta/graph/tasks/insightsReport',
			submitOp: 'meta/graph/adAccount/createInsights',
			pollOp: 'meta/graph/adReportRun/get',
			resultOp: 'meta/graph/adReportRun/getInsights',
			taskIdPaths: ['report_run_id', 'id'],
			taskIdParam: 'id',
			pollParams: {
				fields: [
					'id',
					'account_id',
					'async_status',
					'async_percent_completion',
					'error_code',
					'error_message',
					'error_subcode',
					'error_user_msg',
				],
			},
			statusPath: 'async_status',
			completedValues: ['Job Completed'],
			failedValues: ['Job Failed', 'Job Skipped'],
			progressPath: 'async_percent_completion',
			errorMessagePath: 'error_message',
			resultPagination: META_CURSOR_PAGINATION,
		},
	},
	adapter: defineAdapter({
		emptyResultHints: {
			'meta/graph/adAccount/getInsights': emptyInsights,
			'meta/graph/ad/getInsights': emptyInsights,
			'meta/graph/adSet/getInsights': emptyInsights,
			'meta/graph/campaign/getInsights': emptyInsights,
			'meta/graph/adReportRun/getInsights': emptyInsights,
		},
		fallback: {
			transformResponse(op, payload, response) {
				const graphErr = extractGraphError(payload)
				if (graphErr) {
					throw buildGraphUpstreamError(
						op.id,
						`${op.method} ${op.path}`,
						response.status,
						payload,
						graphErr,
					)
				}
				return payload
			},
			transformError(op, status, payload, endpoint) {
				const graphErr = extractGraphError(payload)
				if (!graphErr) return undefined
				return buildGraphUpstreamError(
					op.id,
					endpoint,
					status,
					payload,
					graphErr,
				)
			},
			classifyRetry(op, response, bodyText): RetryClassification | undefined {
				const buc = parseBusinessUseCaseUsage(
					response.headers.get('x-business-use-case-usage'),
				)
				let graphErr: GraphErrorPayload | undefined
				if (!response.ok && bodyText.startsWith('{')) {
					try {
						graphErr = extractGraphError(JSON.parse(bodyText))
					} catch {
						// Ignore non-JSON error body
					}
				}
				const failureKind = graphErr
					? classifyGraphFailure(response.status, graphErr)
					: undefined
				const retryable =
					!response.ok &&
					(response.status === 429 ||
						failureKind === 'rate_limited' ||
						failureKind === 'unavailable' ||
						buc.regainMinutes > 0)

				const warning =
					buc.maxPct >= 80 || buc.regainMinutes > 0
						? {
								id: `meta-buc-usage:${op.domain}`,
								message: `Meta X-Business-Use-Case-Usage is high (${buc.maxPct}%${buc.usageType ? ` on ${buc.usageType}` : ''}${buc.regainMinutes > 0 ? `, estimated regain ${buc.regainMinutes}m` : ''}).`,
								hint: "Reduce concurrency, request fewer fields, or use the async report: call('meta/graph/tasks/insightsReport', params).",
							}
						: undefined

				if (!retryable && !warning) return undefined
				return {
					retryable,
					...(buc.regainMinutes > 0
						? { retryAfterMs: buc.regainMinutes * 60_000 }
						: {}),
					...(warning ? { warning } : {}),
				}
			},
		},
	}),
})
