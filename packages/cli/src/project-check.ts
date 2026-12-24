// `tap project.check`: offline validation of tap.config.ts, and on request
// a live credential probe (`probe`) and resource discovery (`discover`) per
// mounted site. Probes and discoveries run once per distinct site + account
// + options, however many projects share them.
import {
	getValueByPath,
	isTapError,
	Redactor,
	TapError,
} from '@celados/tap-core'

import type { ProjectScope } from './fetch-host.ts'

import { configHints, projectCommand } from './config/hints.ts'
import {
	findProject,
	loadTapConfig,
	type ResolvedBinding,
	type ResolvedProject,
	type TapConfig,
} from './config/loader.ts'
import { budgetErrorData } from './error-budget.ts'
import { createCallBudgetTracker, createManagedFetch } from './fetch-host.ts'
import { listInstalledSites, loadSiteExecute } from './installed-sites.ts'
import { resolveEnvGuardrails, resolveTapPaths } from './paths.ts'

type ProbeResult = {
	status: 'ok' | 'error' | 'unverified'
	httpStatus?: number
	error?: string
	reason?: string
}

type DiscoveredResource = {
	pin: string
	id: string
	name?: string
	/** Whether this project pins it. */
	pinned: boolean
	/** Other projects that pin it. */
	projects?: string[]
}

type ProjectReport = {
	project: string
	status: 'ok' | 'error'
	issues?: readonly string[]
	notReady?: Record<string, string>
	probe?: Record<string, ProbeResult>
	discover?: Record<string, DiscoveredResource[] | ProbeResult>
}

function itemsAt(payload: unknown, path: string): unknown[] {
	let items = Array.isArray(payload) ? payload : [payload]
	if (!path) return items
	for (const segment of path.split('.'))
		items = items.flatMap((item) => getValueByPath(item, segment) ?? [])
	return items
}

/** Bindings that serve the same calls: one probe or discovery covers them all. */
function signature(binding: ResolvedBinding): string {
	return JSON.stringify([binding.site, binding.credentials, binding.options])
}

function scopeOf(project: ResolvedProject): ProjectScope {
	return {
		name: project.name,
		...(project.readOnly ? { readOnly: true as const } : {}),
	}
}

async function hostFor(
	binding: ResolvedBinding,
	project: ResolvedProject,
	redactor: Redactor,
	maxCalls: number,
	abortController: AbortController,
	underlyingFetch?: typeof fetch,
) {
	const record = binding.record!
	const loaded = await loadSiteExecute(record)
	const tracker = createCallBudgetTracker({ maxCalls, abortController })
	const fetch = createManagedFetch({
		manifest: record.manifest,
		binding,
		project: scopeOf(project),
		auth: loaded.auth,
		adapter: loaded.adapter,
		tracker,
		redactor,
		authCache: new Map(),
		underlyingFetch,
	})
	return { loaded, tracker, fetch }
}

async function probe(
	binding: ResolvedBinding,
	project: ResolvedProject,
	underlyingFetch?: typeof fetch,
): Promise<ProbeResult> {
	const manifest = binding.record!.manifest
	const spec = manifest.probe
	if (!spec)
		return { status: 'unverified', reason: 'the site defines no probe' }
	const redactor = new Redactor()
	const { loaded, tracker, fetch } = await hostFor(
		binding,
		project,
		redactor,
		5,
		new AbortController(),
		underlyingFetch,
	)
	try {
		if (spec.operationId) {
			// Through the site's ./execute so adapters judge business errors
			// (a DataForSEO HTTP 200 carrying status_code 40100).
			const resolved = loaded.resolve(spec.operationId)
			if (!resolved)
				throw new Error(
					`Probe operation "${spec.operationId}" not found in ${manifest.lib}.`,
				)
			await resolved.execute({}, { fetch, provider: manifest.provider })
			const last = tracker.calls.at(-1)
			return {
				status: 'ok',
				...(last?.status !== undefined ? { httpStatus: last.status } : {}),
			}
		}
		const res = await fetch(
			`${manifest.baseUrl.replace(/\/$/, '')}${spec.path}`,
			{
				method: spec.method,
				tapOperation: {
					id: 'probe',
					domain: 'probe',
					fn: 'check',
					method: spec.method,
					path: spec.path,
					effect: 'read',
					billable: false,
					params: [],
				},
			},
		)
		const body = res.ok
			? ''
			: redactor.redactString((await res.text().catch(() => '')).slice(0, 300))
		return {
			status: res.ok ? 'ok' : 'error',
			httpStatus: res.status,
			...(body ? { error: body } : {}),
		}
	} catch (err) {
		const last = tracker.calls.at(-1)
		return {
			status: 'error',
			...(last?.status !== undefined ? { httpStatus: last.status } : {}),
			error: redactor.redactString(
				err instanceof Error ? err.message : String(err),
			),
		}
	}
}

/** Every resource the binding's account can see, per pin with a `discover` spec, canonicalized by its codec. */
async function discover(
	binding: ResolvedBinding,
	project: ResolvedProject,
	underlyingFetch?: typeof fetch,
): Promise<{ pin: string; id: string; name?: string }[] | ProbeResult> {
	const manifest = binding.record!.manifest
	const specs = Object.entries(manifest.pins ?? {}).filter(
		([, field]) => field.discover,
	)
	if (!specs.length)
		return { status: 'unverified', reason: 'the site defines no discovery' }
	const redactor = new Redactor()
	const abortController = new AbortController()
	const { maxCalls, timeoutMs } = resolveEnvGuardrails()
	const timer = setTimeout(() => abortController.abort(), timeoutMs)
	try {
		const { loaded, fetch } = await hostFor(
			binding,
			project,
			redactor,
			maxCalls,
			abortController,
			underlyingFetch,
		)
		const host = { fetch, provider: manifest.provider }
		const found: { pin: string; id: string; name?: string }[] = []
		for (const [key, field] of specs) {
			const spec = field.discover!
			const resolved = loaded.resolve(spec.operationId)
			if (!resolved || resolved.opMeta.effect !== 'read')
				throw new TapError({
					kind: 'InvalidParams',
					message: `Discovery requires a read operation: ${spec.operationId}`,
				})
			const codec = field.codec ? loaded.codecs?.[field.codec] : undefined
			const params = { ...spec.params }
			const cursors = new Set<string>()
			for (;;) {
				const payload = await resolved.execute(params, host)
				for (const item of itemsAt(payload, spec.itemsPath)) {
					const raw = spec.idPath ? getValueByPath(item, spec.idPath) : item
					if (typeof raw !== 'string' && typeof raw !== 'number') continue
					const id = codec ? codec.decode(String(raw)) : String(raw)
					const name = spec.namePath && getValueByPath(item, spec.namePath)
					found.push({
						pin: key,
						id,
						...(typeof name === 'string' ? { name } : {}),
					})
				}
				const page = spec.pagination
				if (
					!page ||
					(page.hasMorePath && !getValueByPath(payload, page.hasMorePath))
				)
					break
				const cursor = getValueByPath(payload, page.cursorPath)
				if (typeof cursor !== 'string' || !cursor) break
				if (cursors.has(cursor))
					throw new TapError({
						kind: 'UpstreamApiError',
						message: 'Discovery returned a repeated page cursor.',
					})
				cursors.add(cursor)
				params[page.cursorParam] = cursor
			}
		}
		return found
	} catch (err) {
		// Redacted, with every structured field an agent decides on.
		const rec = isTapError(err) ? err.toRecord() : undefined
		return {
			status: 'error',
			error: redactor.redactString(
				err instanceof Error ? err.message : String(err),
			),
			...(rec?.data !== undefined
				? {
						reason: JSON.stringify(
							budgetErrorData(redactor.redactValue(rec.data)),
						),
					}
				: {}),
		}
	} finally {
		clearTimeout(timer)
	}
}

/** Projects other than `except` that pin `id` under `pin` for `site`. */
function pinnedElsewhere(
	config: TapConfig,
	site: string,
	pin: string,
	id: string,
	except: string,
): string[] {
	return config.projects
		.filter(
			(p) =>
				p.name !== except &&
				p.bindings.some(
					(b) => b.site === site && (b.pins[pin] ?? []).includes(id),
				),
		)
		.map((p) => p.name)
}

type CheckReport = {
	config: string
	ok: boolean
	projects: ProjectReport[]
}

export async function checkProjects(
	input: {
		project?: string
		site?: string
		probe?: boolean
		discover?: boolean
	},
	underlyingFetch?: typeof fetch,
): Promise<CheckReport> {
	const paths = resolveTapPaths()
	const config = await loadTapConfig(paths, listInstalledSites(paths))
	const selected = input.project
		? [findProject(config, input.project)]
		: config.projects
	const probes = new Map<string, Promise<ProbeResult>>()
	const discoveries = new Map<
		string,
		Promise<{ pin: string; id: string; name?: string }[] | ProbeResult>
	>()
	const projects: ProjectReport[] = []
	for (const project of selected) {
		const bindings = project.bindings.filter(
			(b) => !input.site || b.site === input.site,
		)
		if (input.site && !bindings.length && input.project)
			throw new TapError({
				kind: 'SiteNotInProject',
				message: `Project "${project.name}" does not mount ${input.site}.`,
				suggestions: [
					projectCommand('project.get', project.name),
					...configHints(config.path),
				],
				data: { project: project.name, lib: input.site },
			})
		const notReady = Object.fromEntries(
			bindings
				.filter((b) => b.status !== 'ready')
				.map((b) => [b.site, b.reason ?? 'not ready']),
		)
		const report: ProjectReport = {
			project: project.name,
			status: project.status,
			...(project.issues.length ? { issues: project.issues } : {}),
			...(Object.keys(notReady).length ? { notReady } : {}),
		}
		const live =
			project.status === 'ok'
				? bindings.filter((b) => b.status === 'ready')
				: []
		if (input.probe && live.length) {
			report.probe = {}
			for (const binding of live) {
				const key = signature(binding)
				if (!probes.has(key))
					probes.set(key, probe(binding, project, underlyingFetch))
				report.probe[binding.site] = await probes.get(key)!
			}
		}
		if (input.discover && live.length) {
			report.discover = {}
			for (const binding of live) {
				const key = signature(binding)
				if (!discoveries.has(key))
					discoveries.set(key, discover(binding, project, underlyingFetch))
				const found = await discoveries.get(key)!
				report.discover[binding.site] = Array.isArray(found)
					? found.map((resource) => {
							const elsewhere = pinnedElsewhere(
								config,
								binding.site,
								resource.pin,
								resource.id,
								project.name,
							)
							return {
								...resource,
								pinned: (binding.pins[resource.pin] ?? []).includes(
									resource.id,
								),
								...(elsewhere.length ? { projects: elsewhere } : {}),
							}
						})
					: found
			}
		}
		projects.push(report)
	}
	const failed = (r: ProbeResult | DiscoveredResource[]) =>
		!Array.isArray(r) && r.status === 'error'
	return {
		config: config.path,
		ok: projects.every(
			(p) =>
				p.status === 'ok' &&
				!Object.values(p.probe ?? {}).some(failed) &&
				!Object.values(p.discover ?? {}).some(failed),
		),
		projects,
	}
}
