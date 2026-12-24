// `call(path, params?, options?)` and `call.raw(site, urlOrPath, options?)`:
// the guest's one way upstream. The path is the operation's `OperationRef`
// (`posthog/alerts/create`); it resolves against the installed sites'
// manifests, then that site's `./execute` entry (`resolve` / `resolveRaw`)
// using the compact runtime interpreter over the managed fetch: credentials,
// origin allow-list, pin guards, read-only refusal, call budget and the
// effect journal.
import type { Call } from '@celados/argc-repl'

import {
	type ExecuteCallOptions,
	nearestCandidate,
	type SiteFetchOptions,
	suggestOperationRef,
	TapError,
} from '@celados/tap-core'

import type { InstalledSiteRecord } from '../installed-sites.ts'
import type { TapTurn } from './turn.ts'

import { projectCommand } from '../config/hints.ts'
import { writeDenied } from '../fetch-host.ts'

type CallOptions = {
	paginate?: { maxPages?: number; maxItems?: number }
}

/** Leave this much of the turn for a timed-out task to report its taskId. */
const TASK_MARGIN_MS = 2_000

function invalid(
	message: string,
	data?: Record<string, unknown>,
	suggestions?: readonly string[],
): TapError {
	return new TapError({
		kind: 'InvalidParams',
		message,
		...(suggestions?.length ? { suggestions: [...suggestions] } : {}),
		...(data ? { data } : {}),
	})
}

/** `UNKNOWN_OPERATION` with the nearest path and what its directory holds. */
function unknownOperation(
	path: string,
	lib: string,
	refs: readonly string[],
): TapError {
	const { didYouMean, siblings } = suggestOperationRef(path, refs)
	return new TapError({
		kind: 'UnknownOperation',
		message: `Unknown operation "${path}".`,
		suggestions: [
			didYouMean
				? `Did you mean "${didYouMean}"? Inspect it: tap peek ${didYouMean}`
				: `Search it: tap search '${lib}/**/<word>*'`,
		],
		data: {
			path,
			...(didYouMean ? { didYouMean } : {}),
			siblings,
		},
	})
}

/** The installed site an `OperationRef` (or site name) belongs to. */
function siteOf(turn: TapTurn, path: string): InstalledSiteRecord {
	const site = turn.sites
		.filter((s) => path === s.lib || path.startsWith(`${s.lib}/`))
		.sort((a, b) => b.lib.length - a.lib.length)[0]
	if (site) return site
	const libs = turn.sites.map((s) => s.lib)
	const guess = nearestCandidate(path.split('/')[0] ?? path, libs)
	throw new TapError({
		kind: 'UnknownOperation',
		message: `No installed site serves "${path}". Installed: ${libs.join(', ') || '(none)'}.`,
		suggestions: [
			guess
				? `Did you mean site "${guess}"? Browse it: tap list ${guess}`
				: 'Browse installed sites: tap list',
		],
		data: { path, sites: libs },
	})
}

function callOptions(raw: unknown): CallOptions {
	if (raw === undefined || raw === null) return {}
	if (typeof raw !== 'object' || Array.isArray(raw))
		throw invalid('call options are { paginate? }.')
	const { paginate, ...rest } = raw as Record<string, unknown>
	const unknown = Object.keys(rest)
	if (unknown.length) {
		const hasSaveTo = unknown.includes('saveTo') || unknown.includes('$saveTo')
		throw invalid(
			`Unknown call option ${unknown.map((k) => `"${k}"`).join(', ')}: options are { paginate? }; operation params go in the second argument.`,
			undefined,
			hasSaveTo
				? [
						'Downloads return a TapFile directly; copy it to a chosen path with: const result = await call(...); await file(path).write(result)',
					]
				: undefined,
		)
	}
	const out: CallOptions = {}
	if (paginate === true) out.paginate = {}
	else if (typeof paginate === 'object' && paginate !== null) {
		const { maxPages, maxItems } = paginate as Record<string, unknown>
		for (const [name, value] of Object.entries({ maxPages, maxItems }))
			if (
				value !== undefined &&
				(!Number.isInteger(value) || (value as number) < 1)
			)
				throw invalid(`paginate.${name} must be a positive integer.`)
		out.paginate = {
			...(maxPages !== undefined ? { maxPages: maxPages as number } : {}),
			...(maxItems !== undefined ? { maxItems: maxItems as number } : {}),
		}
	} else if (paginate !== undefined && paginate !== false)
		throw invalid('paginate is true or { maxPages?, maxItems? }.')
	return out
}

/** Billed calls already reported; parallel calls share one turn's audit list. */
const reported = new WeakSet<object>()

function costNotices(call: Call<TapTurn>, lib: string, from: number) {
	const { tracker } = call.context
	for (const record of tracker.calls.slice(from)) {
		if (!record.cost || record.lib !== lib || reported.has(record)) continue
		reported.add(record)
		const total = tracker.costs[lib]
		call.notice(
			`${record.ref} cost ${record.cost}` +
				(total
					? ` (turn: ${total.total} ${total.unit}` +
						(total.remaining === undefined
							? ')'
							: `, ${total.remaining} remaining)`)
					: ''),
		)
	}
}

/** `call(path, params?, options?)`. */
export async function callOperation(
	call: Call<TapTurn>,
	args: readonly unknown[],
): Promise<unknown> {
	const turn = call.context
	const path = args[0]
	if (typeof path !== 'string' || !path)
		throw invalid(
			"call(path, params?, options?) takes an operation path such as 'posthog/alerts/list'.",
		)
	// Admission: installed (UNKNOWN_OPERATION), mounted (SITE_NOT_IN_PROJECT),
	// ready; then the operation itself.
	const site = siteOf(turn, path)
	turn.site(site.lib)
	const options = callOptions(args[2])
	const { mod, host } = await turn.executor(site)
	const resolved = mod.resolve(path)
	if (!resolved) {
		throw unknownOperation(path, site.lib, mod.listOperations())
	}
	return turn.bind(call, async () => {
		const from = turn.tracker.calls.length
		try {
			const { opMeta } = resolved
			const uploadedParams = turn.transfer.uploads(args[1] ?? {})
			if (opMeta.kind === 'task') {
				// A write task never submits in a read-only project; each
				// sub-request is refused there too.
				if (opMeta.effect === 'write' && turn.project.readOnly)
					throw writeDenied(opMeta, {
						name: turn.project.name,
						readOnly: true,
					})
				const left = turn.deadline - Date.now() - TASK_MARGIN_MS
				const execOptions: ExecuteCallOptions = {
					signal: turn.tracker.signal,
					timeoutMs: Math.max(1_000, left),
					...(options.paginate ? { paginate: options.paginate } : {}),
				}
				const result = await resolved.execute(uploadedParams, host, execOptions)
				return turn.redactor.redactValue(result)
			}
			const execOptions: ExecuteCallOptions = {
				...(options.paginate ? { paginate: options.paginate } : {}),
				signal: turn.tracker.signal,
			}
			const result = await resolved.execute(uploadedParams, host, execOptions)
			const finalResult =
				result instanceof Blob
					? await turn.transfer.save(opMeta.id, result)
					: result
			return turn.redactor.redactValue(finalResult)
		} finally {
			costNotices(call, site.lib, from)
		}
	})
}

/** `call.raw(site, urlOrPath, options?)`: a route no operation covers. */
export function callRaw(
	call: Call<TapTurn>,
	args: readonly unknown[],
): Promise<unknown> {
	const turn = call.context
	const [lib, input, options] = args
	if (typeof lib !== 'string' || !lib)
		throw invalid(
			"call.raw(site, urlOrPath, options?) takes a site name such as 'posthog'.",
		)
	const site = siteOf(turn, lib)
	if (site.lib !== lib)
		throw invalid(`call.raw takes a site name ("${site.lib}"), not a path.`)
	if (typeof input !== 'string' || !input)
		throw invalid(
			'call.raw needs a path starting with "/" or an absolute URL on the site.',
		)
	if (
		options !== undefined &&
		(typeof options !== 'object' || options === null)
	)
		throw invalid('call.raw options are { method?, query?, headers?, body? }.')
	const binding = turn.site(site.lib)
	const activePinKeys = Object.keys(binding.pins)
	if (activePinKeys.length > 0) {
		throw new TapError({
			kind: 'PinRawDenied',
			message: `call.raw is disabled for "${site.lib}" while pins (${activePinKeys.join(', ')}) are active.`,
			suggestions: [
				`Call an operation by its OperationRef instead (e.g. tap list ${site.lib}), or inspect the project with ${projectCommand('project.get', turn.project.name)}.`,
			],
			data: {
				lib: site.lib,
				ref: `${site.lib}/$raw`,
				pins: activePinKeys,
			},
		})
	}
	return turn.bind(call, async () => {
		const from = turn.tracker.calls.length
		try {
			const { mod, host } = await turn.executor(site)
			const rawOpts = options as SiteFetchOptions | undefined
			const raw = mod.resolveRaw(input, rawOpts?.method)
			const result = await raw.execute(rawOpts, host)
			return turn.redactor.redactValue(result)
		} finally {
			costNotices(call, site.lib, from)
		}
	})
}
