// tap's session semantics over argc-repl's local store (the store itself —
// TTL, lock, snapshots — is argc-repl's to test): the `project` and `purpose`
// a session carries, partition by TAP_CONFIG, close, parallel sessions and
// live project re-resolution at every turn.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { linkLocalSite } from '../src/installed-sites.ts'
import { resolveTapPaths, type TapPaths } from '../src/paths.ts'
import {
	type TestProjects,
	type TestSite,
	writeTapConfig,
} from './support/config.ts'
import {
	builtTap,
	createSession,
	exec,
	SITES,
	tap,
	type TapRun,
} from './support/tap.ts'

const AHREFS: TestSite = {
	account: {
		provider: 'ahrefs',
		credentials: { apiKey: 'env:TEST_AHREFS_KEY' },
	},
}

/** The result value: top level when there is no `$tap` header, else `output`. */
function out(run: TapRun): unknown {
	const keys = Object.keys(run.body)
	// A scalar result parses to `{ output }`; objects and arrays sit at top level.
	return run.body.$tap !== undefined ||
		(keys.length === 1 && keys[0] === 'output')
		? run.body.output
		: run.body
}

describe('tap sessions', () => {
	let workDir: string
	let paths: TapPaths
	let projects: TestProjects
	const saved: Record<string, string | undefined> = {}
	const KEYS = ['TAP_HOME', 'TAP_CONFIG', 'TEST_AHREFS_KEY']

	beforeEach(() => {
		workDir = realpathSync(mkdtempSync(join(tmpdir(), 'tap-sessions-')))
		for (const k of KEYS) saved[k] = process.env[k]
		process.env['TAP_HOME'] = join(workDir, '.tap')
		delete process.env['TAP_CONFIG']
		process.env['TEST_AHREFS_KEY'] = 'secret-token-1234'
		paths = resolveTapPaths()
		linkLocalSite(paths, join(SITES, 'ahrefs'))
		linkLocalSite(paths, join(SITES, 'posthog'))
		projects = {
			'celados/blog': { sites: { ahrefs: AHREFS } },
			'celados/docs': { sites: { ahrefs: AHREFS } },
		}
		writeTapConfig(paths, projects)
	})

	function reconfigure(work: (projects: TestProjects) => void) {
		work(projects)
		writeTapConfig(paths, projects)
	}

	afterEach(() => {
		for (const k of KEYS) {
			if (saved[k] === undefined) delete process.env[k]
			else process.env[k] = saved[k]
		}
		rmSync(workDir, { recursive: true, force: true })
	})

	// The in-process app pins its session directory at first use, so tests that
	// list or partition sessions run the built bundle in a fresh process.
	function built(argv: string[], extra: Record<string, string> = {}) {
		return builtTap(argv, {
			env: {
				TAP_HOME: process.env['TAP_HOME'],
				TEST_AHREFS_KEY: process.env['TEST_AHREFS_KEY'],
				...extra,
			},
		})
	}

	test('repl.create answers id, expiry and project; repl.list shows project and purpose', async () => {
		const created = await built([
			'repl.create',
			"{ project: 'celados/blog', purpose: 'weekly report' }",
		])
		expect(created.exitCode).toBe(0)
		const id = created.body['id']
		expect(id).toMatch(/^rep_[0-9a-f]{12}$/)
		expect(created.body['project']).toBe('celados/blog')
		expect(created.body['expires']).toBeDefined()
		expect(created.body['purpose']).toBeUndefined()
		expect(created.stdout).not.toContain('createKey')
		const other = await built(['repl.create', "{ project: 'celados/docs' }"])
		const list = await built(['repl.list'])
		expect(list.exitCode).toBe(0)
		const rows = out(list) as {
			id: string
			project: string
			purpose?: string
		}[]
		expect(rows).toHaveLength(2)
		expect(rows.find((r) => r.id === id)).toMatchObject({
			project: 'celados/blog',
			purpose: 'weekly report',
		})
		expect(rows.find((r) => r.id === other.body['id'])).toMatchObject({
			project: 'celados/docs',
		})
	})

	test('repl.create validates the project name shape (exit 64) but not its existence', async () => {
		for (const bad of [
			"'Celados/Blog'",
			"'celados//blog'",
			"'/celados'",
			"''",
			"'a b'",
		]) {
			const run = await tap(['repl.create', `{ project: ${bad} }`])
			expect(run.exitCode).toBe(64)
			expect(run.stdout).not.toBe('')
			expect(run.body.$tap?.error?.code).toBe('INVALID_INPUT')
		}
		const missing = await tap(['repl.create', '{}'])
		expect(missing.exitCode).toBe(64)
		// A well-formed but unknown project fails at the first turn, not at create.
		const id = await createSession('nowhere/at-all')
		const run = await exec(id, '1')
		expect(run.exitCode).toBe(1)
		expect(run.body.$tap?.error?.code).toBe('PROJECT_UNAVAILABLE')
		expect(run.body.$tap?.error?.hint).toContain('tap project.list')
	})

	test('a group prefix is not a project: PROJECT_UNAVAILABLE names the projects under it', async () => {
		const id = await createSession('celados')
		const run = await exec(id, '1')
		expect(run.exitCode).toBe(1)
		expect(run.body.$tap?.error?.code).toBe('PROJECT_UNAVAILABLE')
		expect(run.body.$tap?.error?.message).toContain('celados/blog')
	})

	test('repl.close twice answers closed true then false; a closed session is gone', async () => {
		const id = await createSession('celados/blog')
		const first = await tap(['repl.close', '--id', id])
		expect(first.exitCode).toBe(0)
		expect(out(first)).toMatchObject({ closed: true })
		const second = await tap(['repl.close', '--id', id])
		expect(second.exitCode).toBe(0)
		expect(out(second)).toMatchObject({ closed: false })
		const after = await exec(id, '1')
		expect(after.exitCode).toBe(1)
		expect(['REPL_NOT_FOUND', 'REPL_EXPIRED']).toContain(
			after.body.$tap?.error?.code as string,
		)
	})

	test('sessions are partitioned by TAP_CONFIG over one TAP_HOME', async () => {
		const created = await built(['repl.create', "{ project: 'celados/blog' }"])
		const id = created.body['id'] as string
		const other = writeTapConfig(join(workDir, 'other', 'tap.config.ts'), {
			x: { description: 'other', sites: {} },
		})
		const env = { TAP_CONFIG: other }
		const list = await built(['repl.list'], env)
		expect(list.exitCode).toBe(0)
		expect(out(list)).toEqual([])
		const run = await built(['repl.exec', '--id', id, '--code', '1'], env)
		expect(run.exitCode).toBe(1)
		expect(['REPL_NOT_FOUND', 'REPL_EXPIRED']).toContain(
			run.body.$tap?.error?.code as string,
		)
		const closed = await built(['repl.close', '--id', id], env)
		expect(out(closed)).toMatchObject({ closed: false })
		// A session created under the other config is invisible here.
		const theirs = await built(['repl.create', "{ project: 'x' }"], env)
		expect(theirs.exitCode).toBe(0)
		// The owner partition still sees and runs its session, and only its own.
		const own = await built(['repl.list'])
		expect((out(own) as { id: string }[]).map((r) => r.id)).toEqual([id])
		const alive = await built(['repl.exec', '--id', id, '--code', '1 + 1'])
		expect(out(alive)).toBe(2)
	})

	test('two parallel sessions on one leaf keep independent state', async () => {
		const a = await createSession('celados/blog')
		const b = await createSession('celados/blog')
		expect(a).not.toBe(b)
		expect((await exec(a, 'const mine = "a"')).exitCode).toBe(0)
		expect((await exec(b, 'const mine = "b"')).exitCode).toBe(0)
		expect(out(await exec(a, 'mine'))).toBe('a')
		expect(out(await exec(b, 'mine'))).toBe('b')
		const onlyA = await exec(a, 'const extra = 1')
		expect(onlyA.exitCode).toBe(0)
		const missing = await exec(b, 'extra')
		expect(missing.exitCode).toBe(1)
		expect(missing.body.$tap?.error?.code).toBeDefined()
	})

	test('every turn re-resolves the project: sites, pins and readOnly apply at the next turn', async () => {
		const id = await createSession('celados/blog')
		const view = await exec(id, 'tap')
		expect(view.exitCode).toBe(0)
		expect(out(view)).toEqual({
			project: 'celados/blog',
			sites: ['ahrefs'],
			pins: { ahrefs: {} },
		})

		// readOnly toggle.
		reconfigure((p) => {
			p['celados/blog']!.readOnly = true
		})
		const locked = await exec(id, 'tap')
		expect(out(locked)).toMatchObject({ readOnly: true })
		reconfigure((p) => {
			delete p['celados/blog']!.readOnly
		})
		const unlocked = await exec(id, 'tap')
		expect((out(unlocked) as { readOnly?: boolean }).readOnly).toBeFalsy()

		// Unmounting the site: the next call is SITE_NOT_IN_PROJECT, naming the
		// project that still mounts it.
		reconfigure((p) => {
			p['celados/blog']!.sites = {}
		})
		const unbound = await exec(id, 'tap')
		expect(unbound.exitCode).toBe(0)
		expect(out(unbound)).toMatchObject({ sites: [], pins: {} })
		const call = await exec(
			id,
			"await call('ahrefs/siteExplorer/domainRating', { target: 'example.com', date: '2026-12-01' })",
		)
		expect(call.exitCode).toBe(1)
		expect(call.body.$tap?.error?.code).toBe('SITE_NOT_IN_PROJECT')
		expect(call.body.$tap?.error?.hint).toContain(
			`tap repl.create "{ project: 'celados/docs' }"`,
		)
		expect(call.body.$tap?.error?.hint).toContain("tap @doc.peek 'config.d.ts'")

		// Session state survives all of it.
		expect((await exec(id, 'const kept = 7')).exitCode).toBe(0)
		reconfigure((p) => {
			delete p['celados/blog']
		})
		const gone = await exec(id, 'kept')
		expect(gone.exitCode).toBe(1)
		expect(gone.body.$tap?.error?.code).toBe('PROJECT_UNAVAILABLE')
		expect(gone.body.$tap?.error?.hint).toContain('tap project.list')
		// The session itself is not revoked: restoring the project resumes it.
		reconfigure((p) => {
			p['celados/blog'] = { sites: { ahrefs: AHREFS } }
		})
		expect(out(await exec(id, 'kept'))).toBe(7)
	})
})
