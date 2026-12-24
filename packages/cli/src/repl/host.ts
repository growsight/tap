// The REPL host: every turn opens the session's project (`TapTurn`), masks
// with the secrets it resolved and lints tap's own rules. The guest API is
// three globals of tap's own prelude (`guest.ts`): `tap` (the frozen
// project), `call` and `file`, all dispatched here. Nothing in the guest
// surface depends on the installed sites, so installing or removing one
// never invalidates a session.
import { ReplError, type ReplHost } from '@celados/argc-repl'
import { peekCommand } from '@celados/tap-core'

import type { TapTurn } from './turn.ts'

import { listInstalledSites } from '../installed-sites.ts'
import { resolveEnvGuardrails, resolveTapPaths } from '../paths.ts'
import { callOperation, callRaw } from './call.ts'
import { describeTapError } from './errors.ts'
import { fileOperation, fileTrap } from './files.ts'
import { effectOf, GLOBALS, prelude, refresh, VIEW } from './guest.ts'
import { lintTapProgram } from './lint.ts'
import { openTurn, redactor } from './turn.ts'

/**
 * What `tap` shows the guest: plain data, frozen by the refresh, and never an
 * account. `pins` covers every ready site (`{}` when unpinned); its values
 * are canonical arrays.
 */
function context(turn: TapTurn) {
	const { project, ready } = turn
	return {
		project: project.name,
		...(project.description !== undefined
			? { description: project.description }
			: {}),
		...(project.readOnly ? { readOnly: true } : {}),
		sites: [...ready],
		pins: Object.fromEntries(
			ready.map((lib) => [
				lib,
				Object.fromEntries(
					Object.entries(
						project.bindings.find((b) => b.site === lib)?.pins ?? {},
					).map(([key, values]) => [key, [...values]]),
				),
			]),
		),
	}
}

/** File failures point at the `TapFile` contract. */
const FILE_REF = 'tap.d.ts::TapFile'

/** A failure without its own `ref` gets `ref`, so its hint names the contract. */
function withRef(cause: unknown, ref: string): unknown {
	const e = describeTapError(cause, redactor)
	if (!e || e.details.ref) return cause
	return new ReplError(e.code, e.message, { ...e.details, ref })
}

/** A failure that names an operation points at its contract. */
function docHint(ref: string): string {
	if (ref.startsWith('tap.d.ts::')) return `tap @doc.peek '${ref}'`
	if (ref.endsWith('/$raw')) return `tap @doc.peek 'tap.d.ts::call'`
	const site = listInstalledSites(resolveTapPaths())
		.filter((s) => ref.startsWith(`${s.lib}/`))
		.sort((a, b) => b.lib.length - a.lib.length)[0]
	return site ? peekCommand(ref) : `tap @doc.peek 'tap.d.ts::call'`
}

const host: ReplHost<TapTurn> = {
	context: (input) => openTurn(input),
	mask: (text) => redactor.redactString(text),
	lint: ({ ast }) => lintTapProgram(ast),
	// Read per turn: TAP_* guardrails come from the environment.
	get limits() {
		const guardrails = resolveEnvGuardrails()
		return {
			timeoutMs: guardrails.timeoutMs,
			maxSnapshotBytes: guardrails.maxSnapshotBytes,
			maxProjectionBytes: guardrails.maxOutputBytes,
			// TAP_MAX_CALLS bounds upstream HTTP attempts (CallBudgetTracker);
			// host calls (files, …) only need a generous backstop. Stream
			// windows go through `__sync` and never count.
			maxCalls: Math.max(guardrails.maxCalls * 20, 4096),
		}
	},
	describeError: (cause) => describeTapError(cause, redactor),
	docHint,
	guest: {
		prelude,
		refresh,
		reserved: GLOBALS,
		context,
		view: VIEW,
		projectFunctions: true,
		sync(name, args, turn) {
			try {
				return fileTrap(turn, name, args)
			} catch (cause) {
				throw withRef(cause, FILE_REF)
			}
		},
		effectOf,
		async dispatch(op, args, call) {
			// A failure without a hint of its own points at the operation's
			// contract (`tap peek`), or `call.raw`'s.
			if (op === 'call' || op === 'call.raw') {
				try {
					return await (op === 'call' ? callOperation : callRaw)(call, args)
				} catch (cause) {
					const target = String(args[0])
					throw withRef(cause, op === 'call' ? target : `${target}/$raw`)
				}
			}
			if (op.startsWith('file.')) {
				const turn = call.context
				try {
					return await turn.bind(call, () => fileOperation(turn, op, args))
				} catch (cause) {
					throw withRef(cause, FILE_REF)
				}
			}
			throw new ReplError('UNKNOWN_OPERATION', `Unknown host operation ${op}.`)
		},
	},
}

export default host
