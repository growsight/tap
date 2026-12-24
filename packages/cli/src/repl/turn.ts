// What every `Call<TapTurn>` carries: one turn's resolved project, opened by
// the host from the session's `project` control and re-read from
// tap.config.ts at every turn (a site, pin or readOnly change applies to the
// next turn). Upstream calls, file writes and downloads of the turn share one call
// budget, one redactor and the calling operation's effect journal. Opening a
// turn reads each installed site's `manifest.json` only: a site's compact
// execute catalog loads when a `call` first reaches that site.
import type { Call } from '@celados/argc-repl'

import { ReplError } from '@celados/argc-repl'
import {
	type ExecuteHost,
	isTapError,
	type PinDeniedSuggestionContext,
	Redactor,
	type SiteExecuteModule,
	TapError,
} from '@celados/tap-core'
import { AsyncLocalStorage } from 'node:async_hooks'

import type { StreamCursors } from './files.ts'

import { configHints, projectCommand } from '../config/hints.ts'
import {
	findProject,
	loadTapConfig,
	projectsMounting,
	type ResolvedBinding,
	type ResolvedProject,
	type TapConfig,
} from '../config/loader.ts'
import {
	createCallBudgetTracker,
	createManagedFetch,
	type CallBudgetTracker,
} from '../fetch-host.ts'
import { createFsGuard, type FsGuard } from '../fs-guard.ts'
import {
	listInstalledSites,
	loadSiteExecute,
	type InstalledSiteRecord,
} from '../installed-sites.ts'
import { resolveEnvGuardrails, resolveTapPaths } from '../paths.ts'
import { createTransferHost } from '../transfer.ts'

const NOTHING_APPLIED = new Set([
	'EACCES',
	'EEXIST',
	'EISDIR',
	'ENOENT',
	'ENOTDIR',
	'ENOTEMPTY',
	'EPERM',
])

type SiteExecuteBinding = {
	readonly mod: SiteExecuteModule
	readonly host: ExecuteHost
}

export type TapTurn = {
	/** The session's project, resolved from tap.config.ts this turn (status `ok`). */
	readonly project: ResolvedProject
	readonly config: TapConfig
	readonly sites: readonly InstalledSiteRecord[]
	/** Sites mounted in the project and ready, sorted. */
	readonly ready: readonly string[]
	readonly redactor: Redactor
	readonly tracker: CallBudgetTracker
	readonly fsGuard: FsGuard
	readonly transfer: ReturnType<typeof createTransferHost>
	/** Open `file(path).stream()` cursors; dropped when the turn aborts. */
	readonly streams: StreamCursors
	/** When the turn's time is up (ms since epoch). */
	readonly deadline: number
	/** Run `work` as `call`: its effects, checks and notices. */
	bind<T>(call: Call<TapTurn>, work: () => T): T
	/**
	 * The ready binding of installed site `lib`: `SITE_NOT_IN_PROJECT` when
	 * the project does not mount it, `ACCOUNT_NOT_CONFIGURED` /
	 * `SITE_ABI_INCOMPATIBLE` when it is mounted but not ready.
	 */
	site(lib: string): ResolvedBinding
	/** The site's `./execute` module and managed host, built once per turn. */
	executor(site: InstalledSiteRecord): Promise<SiteExecuteBinding>
}

/**
 * Every secret a turn resolves, process-wide: `host.mask` redacts the turn's
 * output, logs, errors and side files with it.
 */
export const redactor = new Redactor()

function registerCredentialRefs(project: ResolvedProject) {
	for (const binding of project.bindings)
		for (const ref of Object.values(binding.credentials)) {
			redactor.add(ref)
			if (ref.startsWith('env:'))
				redactor.add(process.env[ref.slice('env:'.length).trim()])
		}
}

function sessionProject(session: { context: unknown } | undefined): string {
	const controls = session?.context as
		| { project?: unknown; context?: unknown }
		| undefined
	if (typeof controls?.project === 'string' && controls.project)
		return controls.project
	const legacy =
		typeof controls?.context === 'string' ? controls.context : '<project>'
	throw new ReplError(
		'PROJECT_REQUIRED',
		'This session has no project: contexts became tap.config.ts projects.',
		{
			hint: `Find a project with tap project.list, then start a new session: ${projectCommand('repl.create', legacy)}`,
		},
	)
}

async function openProject(name: string): Promise<{
	config: TapConfig
	project: ResolvedProject
	sites: InstalledSiteRecord[]
}> {
	const paths = resolveTapPaths()
	const sites = listInstalledSites(paths)
	let config: TapConfig
	let project: ResolvedProject
	try {
		config = await loadTapConfig(paths, sites)
		project = findProject(config, name)
	} catch (cause) {
		if (!isTapError(cause)) throw cause
		throw new ReplError(
			'PROJECT_UNAVAILABLE',
			`Project "${name}" cannot run this turn: ${cause.message}`,
			{
				hint: [
					...cause.suggestions,
					`Start a session on a listed project: ${projectCommand('repl.create', '<project>')}`,
				].join('\n'),
			},
		)
	}
	if (project.status !== 'ok')
		throw new ReplError(
			'PROJECT_INVALID',
			`Project "${name}" is misconfigured: ${project.issues.join(' ')}`,
			{
				hint: [
					`Validate after fixing: ${projectCommand('project.check', name)}`,
					...configHints(config.path),
				].join('\n'),
			},
		)
	return { config, project, sites }
}

export async function openTurn(input: {
	signal: AbortSignal
	session?: { id: string; context: unknown }
}): Promise<TapTurn> {
	const name = sessionProject(input.session)
	const started = Date.now()
	const paths = resolveTapPaths()
	const guardrails = resolveEnvGuardrails()
	const { config, project, sites } = await openProject(name)
	registerCredentialRefs(project)
	const readyLibs = project.bindings
		.filter((b) => b.status === 'ready')
		.map((b) => b.site)
		.sort()
	const scope = {
		name: project.name,
		...(project.readOnly ? { readOnly: true as const } : {}),
	}

	const calls = new AsyncLocalStorage<Call<TapTurn>>()
	const abort = new AbortController()
	const streams: StreamCursors = new Map()
	abort.signal.addEventListener('abort', () => streams.clear(), {
		once: true,
	})
	if (input.signal.aborted) abort.abort(input.signal.reason)
	else
		input.signal.addEventListener(
			'abort',
			() => abort.abort(input.signal.reason),
			{ once: true },
		)
	const tracker = createCallBudgetTracker({
		maxCalls: guardrails.maxCalls,
		abortController: abort,
		checkTurn: () => calls.getStore()?.check(),
		reserveEffect: (intent, plan) => {
			const call = calls.getStore()
			if (!call) throw new ReplError('JOURNAL_CLOSED')
			return call.effect(intent, plan)
		},
		onWarning: (warning) =>
			calls
				.getStore()
				?.notice(
					warning.hint ? `${warning.message} ${warning.hint}` : warning.message,
				),
	})
	const fsGuard = createFsGuard({
		cwd: process.cwd(),
		paths,
		redactor,
		wrapMutation: (op, path, execute) => {
			const call = calls.getStore()
			if (!call) return execute()
			const effect = call.effect({ op, summary: { path } })
			return effect.dispatch(() => {
				try {
					const out = execute()
					effect.prove({ kind: 'applied' })
					return out
				} catch (error) {
					// A refusal, or a local syscall that failed before changing
					// anything (EEXIST, ENOENT, ENOTEMPTY…), applied nothing.
					if (
						(isTapError(error) && error.kind === 'PathDenied') ||
						NOTHING_APPLIED.has(
							String((error as { code?: unknown }).code).replace(
								/^ERR_FS_/,
								'',
							),
						)
					)
						effect.prove({ kind: 'rejected', reason: 'confirmed_denial' })
					throw error
				}
			})
		},
	})
	const authCache = new Map<string, string>()
	const executors = new Map<string, Promise<SiteExecuteBinding>>()

	const turn: TapTurn = {
		project,
		config,
		sites,
		ready: readyLibs,
		redactor,
		tracker,
		fsGuard,
		transfer: createTransferHost(fsGuard),
		streams,
		deadline: started + guardrails.timeoutMs,
		bind: (call, work) => calls.run(call, work),
		site(lib) {
			const binding = project.bindings.find((b) => b.site === lib)
			if (!binding) {
				const elsewhere = projectsMounting(config, lib, project.name)
				throw new TapError({
					kind: 'SiteNotInProject',
					message: `Project "${project.name}" does not mount ${lib}. Mounted and ready: ${readyLibs.join(', ') || '(none)'}.`,
					suggestions: [
						...(elsewhere.length
							? [
									`Projects that mount it: ${elsewhere
										.slice(0, 5)
										.map((other) => projectCommand('repl.create', other))
										.join(' · ')}`,
								]
							: []),
						...configHints(config.path),
					],
					data: { lib, project: project.name, projects: elsewhere },
				})
			}
			// Installed (the caller resolved it) yet not ready: an incompatible
			// package or runtime; a missing credential fails the whole project.
			if (binding.status !== 'ready')
				throw new TapError(
					binding.failure ?? {
						kind: 'SiteAbiIncompatible',
						message: `${lib} is mounted in "${project.name}" but cannot run: ${binding.reason}`,
						suggestions: [projectCommand('project.check', project.name)],
						data: { lib, project: project.name },
					},
				)
			return binding
		},
		executor(site) {
			let hit = executors.get(site.lib)
			if (!hit) {
				const binding = project.bindings.find((b) => b.site === site.lib)
				const pins = binding?.pins ?? {}
				const hasPins = Object.keys(pins).length > 0
				const callContext = hasPins
					? {
							pins,
							pinDeniedSuggestions: (info: PinDeniedSuggestionContext) => {
								const candidates =
									info.attemptedValue !== undefined
										? projectsMounting(config, site.lib, project.name, {
												key: info.pinKey,
												value: info.attemptedValue,
											})
										: []
								return candidates.length > 0
									? candidates
											.slice(0, 5)
											.map((other) => projectCommand('repl.create', other))
									: [projectCommand('project.get', project.name)]
							},
						}
					: undefined
				hit = loadSiteExecute(site).then((mod) => ({
					mod,
					host: {
						fetch: createManagedFetch({
							binding,
							project: scope,
							manifest: site.manifest,
							auth: mod.auth,
							adapter: mod.adapter,
							tracker,
							redactor,
							authCache,
						}),
						provider: site.manifest.provider,
						...(callContext ? { callContext } : {}),
					},
				}))
				executors.set(site.lib, hit)
			}
			return hit
		},
	}
	return turn
}
