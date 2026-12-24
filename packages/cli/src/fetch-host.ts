import type { EffectJournal } from '@celados/argc-repl'

import {
	type AuthMiddleware,
	isRedirect,
	type OperationDef,
	type ProtocolAdapter,
	type Redactor,
	RAW_DOMAIN,
	redirectRefused,
	TapError,
	type TapFetch,
	type TapManifest,
} from '@celados/tap-core'

type CallAuditRecord = {
	lib: string
	ref: string
	effect: 'read' | 'write'
	billable: boolean
	seq?: number
	status?: number
	ms: number
	cost?: string
	retried?: number
	error?: string
	mayHaveApplied?: boolean
}

import type { ResolvedBinding } from './config/loader.ts'

import { isCredentialRef } from './config/authoring.ts'
import { projectCommand } from './config/hints.ts'
import { resolveSecretRef } from './secrets.ts'

/** `ACCOUNT_NOT_CONFIGURED`: the site is mounted in `project` but cannot authenticate. */
function missingAccount(lib: string, project: string, reason?: string) {
	return new TapError({
		kind: 'AccountNotConfigured',
		message: `${lib} has no usable account in project "${project}"${reason ? `: ${reason}` : '.'}`,
		suggestions: [projectCommand('project.get', project)],
		data: { lib, project },
	})
}

/** The project a managed fetch acts for: its name and write guard. */
export type ProjectScope = {
	readonly name: string
	readonly readOnly?: true
}

export type CallBudgetTracker = {
	maxCalls: number
	usedCalls: number
	calls: CallAuditRecord[]
	pendingCalls: Set<() => void>
	costs: Record<string, { unit: string; total: number; remaining?: number }>
	warnings: Array<{ id: string; message: string; hint?: string }>
	emittedWarningIds: Set<string>
	signal: AbortSignal
	abortController: AbortController
	callLimitError?: TapError
	checkTurn?: () => void
	reserveEffect?: EffectJournal['reserve']
	onWarning?: (warning: { id: string; message: string; hint?: string }) => void
	onCallLimit?: (error: TapError) => void
}

export function createCallBudgetTracker(options: {
	maxCalls: number
	abortController: AbortController
	cooledWarningIds?: readonly string[]
	checkTurn?: () => void
	reserveEffect?: EffectJournal['reserve']
	onWarning?: (warning: { id: string; message: string; hint?: string }) => void
	onCallLimit?: (error: TapError) => void
}): CallBudgetTracker {
	return {
		maxCalls: options.maxCalls,
		usedCalls: 0,
		calls: [],
		pendingCalls: new Set(),
		costs: {},
		warnings: [],
		emittedWarningIds: new Set(options.cooledWarningIds ?? []),
		signal: options.abortController.signal,
		abortController: options.abortController,
		checkTurn: options.checkTurn,
		reserveEffect: options.reserveEffect,
		onWarning: options.onWarning,
		onCallLimit: options.onCallLimit,
	}
}

function pushWarningWithCooldown(
	tracker: CallBudgetTracker,
	warning: { id: string; message: string; hint?: string },
): void {
	if (tracker.emittedWarningIds.has(warning.id)) return
	tracker.emittedWarningIds.add(warning.id)
	tracker.warnings.push(warning)
	tracker.onWarning?.(warning)
}

function assertAllowedOrigin(url: URL, manifest: TapManifest): void {
	if (!manifest.allowedOrigins.includes(url.origin)) {
		throw new TapError({
			kind: 'OriginDenied',
			message: `Refused to send credentials to disallowed origin "${url.origin}" for ${manifest.lib}.`,
			data: {
				lib: manifest.lib,
				origin: url.origin,
				allowedOrigins: manifest.allowedOrigins,
			},
		})
	}
}

async function resolveLibCredentials(options: {
	manifest: TapManifest
	binding: ResolvedBinding | undefined
	project: ProjectScope
	redactor: Redactor
	signal: AbortSignal
}): Promise<{
	credentials: Record<string, string>
	siteOptions: Record<string, string>
}> {
	const { manifest, binding, project, redactor, signal } = options
	if (!binding || binding.status !== 'ready')
		throw missingAccount(manifest.lib, project.name, binding?.reason)
	const resolved: Record<string, string> = {}
	for (const [key, ref] of Object.entries(binding.credentials)) {
		if (!isCredentialRef(ref))
			throw missingAccount(manifest.lib, project.name, 'not a reference')
		resolved[key] = await resolveSecretRef(ref, redactor, signal, {
			lib: manifest.lib,
			field: key,
			provider: manifest.provider,
			project: project.name,
		})
	}
	return { credentials: resolved, siteOptions: { ...binding.options } }
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolvePromise, rejectPromise) => {
		if (signal.aborted) {
			rejectPromise(
				new TapError({ kind: 'ExecutionTimeout', message: 'Request aborted.' }),
			)
			return
		}
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort)
			resolvePromise()
		}, ms)
		const onAbort = () => {
			clearTimeout(timer)
			rejectPromise(
				new TapError({ kind: 'ExecutionTimeout', message: 'Request aborted.' }),
			)
		}
		signal.addEventListener('abort', onAbort, { once: true })
	})
}

function isTransientNetworkError(error: unknown): boolean {
	const transient =
		/\b(?:ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)|ConnectionClosed|TimeoutError)\b|socket (?:connection (?:was )?)?(?:closed|hang up)|connection reset/i
	const seen = new Set<unknown>()
	while (error instanceof Error && !seen.has(error)) {
		seen.add(error)
		if (
			transient.test(error.message) ||
			transient.test(String('code' in error ? error.code : ''))
		)
			return true
		error = error.cause
	}
	return false
}

function inspectRuntimeWarnings(
	tracker: CallBudgetTracker,
	lib: string,
	op: OperationDef,
	requestUrl: URL,
	requestBody: string | undefined,
	safeBody: string,
	safePath: string,
	adapter?: ProtocolAdapter,
): void {
	let parsed: unknown
	try {
		parsed = JSON.parse(safeBody)
	} catch {
		return
	}
	if (typeof parsed !== 'object' || parsed === null) return

	// Extract requested limit from query or JSON body.
	let requestedLimit = Number(
		requestUrl.searchParams.get('limit') ??
			requestUrl.searchParams.get('rowLimit'),
	)
	if (
		(!Number.isFinite(requestedLimit) || requestedLimit <= 0) &&
		requestBody
	) {
		try {
			const reqObj = JSON.parse(requestBody) as Record<string, unknown>
			const candidate = reqObj['rowLimit'] ?? reqObj['limit']
			if (typeof candidate === 'number') requestedLimit = candidate
		} catch {
			// Ignore non-JSON bodies
		}
	}

	const obj = parsed as Record<string, unknown>
	const rows = Array.isArray(obj['rows'])
		? obj['rows']
		: Array.isArray(obj['items'])
			? obj['items']
			: Array.isArray(obj['data'])
				? obj['data']
				: Array.isArray(obj['results'])
					? obj['results']
					: undefined

	if (
		rows &&
		Number.isFinite(requestedLimit) &&
		requestedLimit > 0 &&
		rows.length === requestedLimit
	) {
		pushWarningWithCooldown(tracker, {
			id: `pagination-at-limit:${op.id}`,
			message: `${op.id} returned exactly ${requestedLimit} items (matching limit); more pages may exist.`,
			hint: 'Pass an offset/startRow/cursor parameter to fetch the next page.',
		})
	}

	const hint = adapter?.emptyResultHints?.[op.id]
	if (hint) {
		const value = obj[hint.field]
		if (
			(Array.isArray(value) && value.length === 0) ||
			(hint.missingIsEmpty && value === undefined)
		) {
			const prefix = `empty-result-hint:${lib}:${hint.field}:`
			if (
				[...tracker.emittedWarningIds].filter((id) => id.startsWith(prefix))
					.length >= 5
			)
				return
			pushWarningWithCooldown(tracker, {
				id: prefix + safePath,
				message: `${op.id} (${safePath}): ${hint.message}`,
			})
		}
	}
}

export function createManagedFetch(options: {
	manifest: TapManifest
	auth: AuthMiddleware
	adapter?: ProtocolAdapter
	binding: ResolvedBinding | undefined
	project: ProjectScope
	tracker: CallBudgetTracker
	redactor: Redactor
	authCache: Map<string, string>
	underlyingFetch?: typeof fetch
}): TapFetch {
	const rawFetch = options.underlyingFetch ?? fetch
	let cachedCreds:
		| Promise<{
				credentials: Record<string, string>
				siteOptions: Record<string, string>
		  }>
		| undefined

	return async (input, init) => {
		const op: OperationDef = init.tapOperation ?? {
			id: `${options.manifest.lib}/${RAW_DOMAIN}`,
			domain: RAW_DOMAIN,
			fn: 'raw',
			method: (init.method as OperationDef['method']) ?? 'GET',
			path: new URL(input).pathname,
			effect: 'write',
			billable: false,
			params: [],
		}

		const parsedUrl = new URL(input)
		assertAllowedOrigin(parsedUrl, options.manifest)
		// Before credentials are resolved: a read-only project never sends a
		// write, whatever produced it (an operation, call.raw, pagination, a task).
		if (options.project.readOnly && op.effect === 'write')
			throw writeDenied(op, options.project)
		// Resolve credentials BEFORE consuming a call budget slot so AccountNotConfigured never burns quota.
		if (!cachedCreds) {
			cachedCreds = resolveLibCredentials({
				manifest: options.manifest,
				binding: options.binding,
				project: options.project,
				redactor: options.redactor,
				signal: options.tracker.signal,
			})
		}
		const { credentials, siteOptions } = await cachedCreds

		const headers = new Headers(init.headers)
		await options.auth.apply({
			url: parsedUrl,
			headers,
			credentials,
			options: siteOptions,
			redactor: options.redactor,
			signal: options.tracker.signal,
			cache: options.authCache,
			fetch: rawFetch,
		})
		// Re-verify origin after middleware runs (in case a custom auth mutated the URL).
		assertAllowedOrigin(parsedUrl, options.manifest)

		// Reserve one budget slot per HTTP attempt (including protocol-level retries),
		// so TAP_MAX_CALLS bounds real upstream requests, not logical calls.
		const reserveCallSlot = (): void => {
			if (options.tracker.usedCalls >= options.tracker.maxCalls) {
				const limitErr = new TapError({
					kind: 'CallLimitExceeded',
					message: `Reached maxCalls limit (${options.tracker.maxCalls}); stopped dispatching new requests.`,
					suggestions: [
						'Previous upstream requests already ran and may have been billed. Check $tap.effects and $tap.notices before continuing.',
						'Batch remaining items and persist progress with `file(path).append(rows)`, or override TAP_MAX_CALLS in the environment.',
					],
					data: {
						calls: options.tracker.usedCalls,
						maxCalls: options.tracker.maxCalls,
					},
				})
				options.tracker.callLimitError = limitErr
				options.tracker.onCallLimit?.(limitErr)
				options.tracker.abortController.abort()
				throw limitErr
			}
			options.tracker.usedCalls++
		}
		reserveCallSlot()

		const started = Date.now()
		let retried = 0
		let response: Response | undefined
		let rawBody = ''
		let rawBytes: Uint8Array | undefined
		const maxRetries = op.effect === 'read' ? 2 : 0

		let retriedNetwork = false
		const mayHaveApplied = op.effect === 'write' || op.billable
		const retry = async (delayMs = 500 * 2 ** (retried + 1)) => {
			await sleepWithAbort(Math.min(delayMs, 5_000), options.tracker.signal)
			reserveCallSlot()
			retried++
		}

		const { pendingCalls, signal } = options.tracker
		signal.throwIfAborted()
		let effect: ReturnType<EffectJournal['reserve']> | undefined
		let effectProved = false
		let attemptCostStr: string | undefined
		let inFlight = false
		let attemptRecorded = false
		const recordHeaderBilling = (res: Response): string | undefined => {
			const billing = options.manifest.billing
			if (!billing?.costHeader) return undefined
			const rawCost = res.headers.get(billing.costHeader)
			if (rawCost === null || rawCost.trim() === '') return undefined
			const costVal = Number(rawCost)
			if (!Number.isFinite(costVal) || costVal <= 0) return undefined
			const costText = `${costVal} ${billing.unit}`
			const existing = options.tracker.costs[options.manifest.lib] ?? {
				unit: billing.unit,
				total: 0,
			}
			existing.total = Number((existing.total + costVal).toFixed(6))
			if (billing.remainingHeader) {
				const rawRem = res.headers.get(billing.remainingHeader)
				if (rawRem !== null && rawRem.trim() !== '') {
					const rem = Number(rawRem)
					if (Number.isFinite(rem)) existing.remaining = rem
				}
			}
			options.tracker.costs[options.manifest.lib] = existing
			return costText
		}
		const recordFailure = (error: unknown) => {
			if (!pendingCalls.delete(expire)) return
			// If a retry backoff was aborted or hit CallLimitExceeded AFTER a billed
			// attempt was already recorded, do not emit a duplicate audit record.
			if (!inFlight && attemptRecorded) return
			options.tracker.calls.push({
				lib: options.manifest.lib,
				ref: op.id,
				effect: op.effect,
				billable: op.billable,
				...(effect ? { seq: effect.seq } : {}),
				status: response?.status,
				ms: Date.now() - started,
				...(attemptCostStr !== undefined ? { cost: attemptCostStr } : {}),
				retried: retried || undefined,
				error: options.redactor.redactString(
					error instanceof Error ? error.message : String(error),
				),
				mayHaveApplied: inFlight ? mayHaveApplied : false,
			})
		}
		// Keep the normal response during abort grace. After that, seal the
		// audit once, even if the transport never settles or responds late.
		const expire = () => recordFailure('Request still pending after abort.')
		pendingCalls.add(expire)
		try {
			while (true) {
				const attemptStarted = Date.now()
				response = undefined
				attemptCostStr = undefined
				effectProved = false
				attemptRecorded = false
				inFlight = false
				options.tracker.checkTurn?.()
				effect =
					mayHaveApplied && options.tracker.reserveEffect
						? options.tracker.reserveEffect({
								op: op.id,
								summary: {
									lib: options.manifest.lib,
									effect: op.effect,
									billable: op.billable,
								},
							})
						: undefined
				try {
					inFlight = true
					const send = () =>
						rawFetch(parsedUrl.toString(), {
							method: init.method,
							headers,
							body: init.body,
							// Checked below: Google's resumable upload answers 308
							// "Resume Incomplete" without a Location; real redirects
							// are refused, never followed.
							redirect: 'manual',
							signal: options.tracker.signal,
						})
					response = await (effect ? effect.dispatch(send) : send())
					if (isRedirect(response))
						throw redirectRefused(
							options.manifest.lib,
							response.status,
							parsedUrl.toString(),
						)
					// Extract header billing immediately upon receiving headers so confirmed
					// charges survive subsequent body-read failures or retry loops (P-0001 §4).
					attemptCostStr = recordHeaderBilling(response)
					if (attemptCostStr && effect && !effectProved) {
						effect.prove({ kind: 'applied' })
						effectProved = true
					}
					if (response.ok && op.response === 'binary') {
						rawBytes = new Uint8Array(await response.arrayBuffer())
						rawBody = ''
					} else {
						rawBody = await response.text()
					}
					inFlight = false
				} catch (err) {
					// A write or billable read lost in transit may have been
					// applied or billed: it is never resent, nor marked retryable.
					if (
						mayHaveApplied &&
						attemptCostStr === undefined &&
						!options.tracker.signal.aborted &&
						isTransientNetworkError(err)
					)
						throw outcomeUnknown(op, err, options.redactor)
					if (
						mayHaveApplied ||
						attemptCostStr !== undefined ||
						options.tracker.signal.aborted ||
						!isTransientNetworkError(err)
					)
						throw err
					if (retried >= maxRetries) {
						throw new TapError({
							kind: 'UpstreamApiError',
							message: options.redactor.redactString(
								err instanceof Error ? err.message : String(err),
							),
							retryable: true,
							suggestions: ['This read-only request can be retried safely.'],
						})
					}
					inFlight = false
					response = undefined
					effect = undefined
					attemptCostStr = undefined
					retriedNetwork = true
					await retry()
					continue
				}
				const retryInfo = options.adapter?.classifyRetry?.(
					op,
					response,
					rawBody,
				)
				if (retryInfo?.warning) {
					pushWarningWithCooldown(options.tracker, {
						...retryInfo.warning,
						message: options.redactor.redactString(retryInfo.warning.message),
						...(retryInfo.warning.hint !== undefined
							? { hint: options.redactor.redactString(retryInfo.warning.hint) }
							: {}),
					})
				}

				const shouldRetry =
					retried < maxRetries &&
					(response.status === 429 ||
						(!response.ok && retryInfo?.retryable === true))
				if (shouldRetry) {
					if (attemptCostStr !== undefined) {
						// Billed retry attempts are already proved `applied`; record them in calls.
						options.tracker.calls.push({
							lib: options.manifest.lib,
							ref: op.id,
							effect: op.effect,
							billable: op.billable,
							...(effect ? { seq: effect.seq } : {}),
							status: response.status,
							ms: Date.now() - attemptStarted,
							cost: attemptCostStr,
							retried: retried > 0 ? retried : undefined,
							error: `HTTP ${response.status}`,
						})
						attemptRecorded = true
					} else if (effect && !effectProved) {
						effect.prove({ kind: 'rejected', reason: 'confirmed_denial' })
						effectProved = true
					}
					const retryAfter = Number(response.headers.get('retry-after'))
					const waitMs =
						retryInfo?.retryAfterMs !== undefined && retryInfo.retryAfterMs > 0
							? retryInfo.retryAfterMs
							: Number.isFinite(retryAfter) && retryAfter > 0
								? retryAfter * 1000
								: undefined
					// Clear previous attempt's fields before backoff/quota check so an
					// abort or CallLimitExceeded during retry never duplicates seq/cost.
					if (attemptRecorded) {
						response = undefined
						effect = undefined
						attemptCostStr = undefined
					}
					await retry(waitMs)
					continue
				}
				break
			}
		} catch (error) {
			recordFailure(error)
			throw error
		}

		if (!pendingCalls.delete(expire)) throw signal.reason

		// Invariant: snapshots must never contain secrets, and file modes are not the protection —
		// redact response bodies on the host BEFORE returning to the guest interpreter.
		const safeBody = options.redactor.redactString(rawBody)

		let callCostStr: string | undefined = attemptCostStr
		const billing = options.manifest.billing
		if (!callCostStr && billing?.costBodyPath && response.ok) {
			try {
				let cursor: unknown = JSON.parse(safeBody)
				for (const seg of billing.costBodyPath.split('.')) {
					if (typeof cursor === 'object' && cursor !== null && seg in cursor) {
						cursor = (cursor as Record<string, unknown>)[seg]
					} else {
						cursor = undefined
						break
					}
				}
				const costVal = typeof cursor === 'number' ? cursor : Number(cursor)
				if (Number.isFinite(costVal) && costVal > 0) {
					callCostStr = `${costVal} ${billing.unit}`
					const existing = options.tracker.costs[options.manifest.lib] ?? {
						unit: billing.unit,
						total: 0,
					}
					existing.total = Number((existing.total + costVal).toFixed(6))
					options.tracker.costs[options.manifest.lib] = existing
				}
			} catch {
				// Ignore non-JSON body
			}
		}

		// A 2xx answer can still carry the provider's refusal (DataForSEO's
		// 40501 in an HTTP 200): only the site's protocol adapter can tell.
		const refused =
			response.ok &&
			options.adapter?.classifyOutcome?.(op, response, safeBody) === 'rejected'
		if (effect && !effectProved) {
			const confirmedClientDenial =
				!response.ok &&
				!callCostStr &&
				op.effect === 'read' &&
				[400, 401, 403, 404, 405, 422].includes(response.status)
			if (refused || confirmedClientDenial) {
				effect.prove({ kind: 'rejected', reason: 'confirmed_denial' })
				effectProved = true
			} else if (response.ok || callCostStr) {
				effect.prove({ kind: 'applied' })
				effectProved = true
			}
			// Non-2xx write failures, 429, 5xx, and unknown statuses remain `unknown`.
		}
		// A refusal the provider still billed is reported apart from the
		// rejected effect, so the charge is never mistaken for a result.
		if (refused && callCostStr)
			pushWarningWithCooldown(options.tracker, {
				id: `billed-refusal:${op.id}`,
				message: `${op.id} was refused by the provider but billed ${callCostStr}.`,
			})

		options.tracker.calls.push({
			lib: options.manifest.lib,
			ref: op.id,
			effect: op.effect,
			billable: op.billable,
			...(effect ? { seq: effect.seq } : {}),
			status: response.status,
			ms: Date.now() - started,
			cost: callCostStr,
			retried: retried > 0 ? retried : undefined,
			error: refused
				? 'refused by the provider'
				: response.ok
					? undefined
					: `HTTP ${response.status}`,
		})

		if (retried > 0 && response.ok) {
			pushWarningWithCooldown(options.tracker, {
				id: `${retriedNetwork ? 'network-retried' : 'rate-limit-retried'}:${op.id}`,
				message: `${op.id} succeeded after ${retried} backoff retr${retried === 1 ? 'y' : 'ies'}.`,
			})
		}

		if (response.ok) {
			inspectRuntimeWarnings(
				options.tracker,
				options.manifest.lib,
				op,
				parsedUrl,
				typeof init.body === 'string' ? init.body : undefined,
				safeBody,
				options.redactor.redactString(parsedUrl.pathname),
				options.adapter,
			)
		}

		if (rawBytes) {
			// Bytes are never rewritten (that would corrupt an APK silently): a
			// download that carries a known credential is refused instead.
			if (options.redactor.redactBytes(rawBytes) !== rawBytes)
				throw new TapError({
					kind: 'UpstreamApiError',
					message: `${op.id} answered a file that contains a credential of this project; it was not saved.`,
				})
			return new Response(rawBytes, {
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			})
		}
		return new Response(safeBody, {
			status: response.status,
			statusText: response.statusText,
			headers: response.headers,
		})
	}
}

function outcomeUnknown(
	op: OperationDef,
	cause: unknown,
	redactor: Redactor,
): TapError {
	const write = op.effect === 'write'
	return new TapError({
		kind: 'UpstreamApiError',
		message: redactor.redactString(
			`${op.id} lost its answer in transit (${cause instanceof Error ? cause.message : String(cause)}); ${write ? 'the write may have been applied' : 'the read may have been billed'}.`,
		),
		retryable: false,
		suggestions: [
			write
				? 'Read the remote state before sending it again; never resend it blindly.'
				: 'Check $tap.notices and the provider usage before sending it again.',
		],
		data: { ref: op.id, effect: op.effect, outcome: 'unknown' },
	})
}

export function writeDenied(
	op: Pick<OperationDef, 'id'>,
	project: ProjectScope,
): TapError {
	return new TapError({
		kind: 'WriteDenied',
		message: `${op.id} writes, and project "${project.name}" is read-only (readOnly: true in tap.config.ts). Nothing was sent.`,
		suggestions: [
			`Only the config author lifts it; inspect the project: ${projectCommand('project.get', project.name)}`,
		],
		data: { ref: op.id, project: project.name },
	})
}
