// The BUILT bundle's public contract, run under `process.execPath` in
// separate processes: discovery surface and byte budgets, what each command
// initializes (zero-load), the cross-process session lifecycle, exit codes,
// truncation, the one-turn-at-a-time lock, SIGTERM, guardrail env errors and
// the doc hints on failures.
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from 'bun:test'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

import { linkLocalSite } from '../src/installed-sites.ts'
import { resolveTapPaths } from '../src/paths.ts'
import { writeTapConfig } from './support/config.ts'
import { buildTap, builtTap, SITES, type TapRun } from './support/tap.ts'

const SECRET = 'synthetic-gate-secret-1234'
const ENGINE = [
	'repl/host',
	'repl/sites',
	'libs',
	'config',
	'fetch-host',
	'fs-guard',
	'psychoscript',
	'acorn',
]
const SAVED = ['TAP_HOME', 'TAP_CONFIG', 'TEST_AHREFS_KEY']

function byteLength(text: string): number {
	return Buffer.byteLength(text, 'utf8')
}

/** Child stderr without the build's `load:` trace lines. */
function untraced(text: string): string {
	return text
		.split('\n')
		.filter((line) => !line.startsWith('load:'))
		.join('\n')
}

function errorOf(run: TapRun) {
	return run.body.$tap?.error
}

describe('built bundle: discovery and zero-load', () => {
	let home: string
	let env: Record<string, string>

	beforeAll(async () => {
		await buildTap()
		home = realpathSync(mkdtempSync(join(tmpdir(), 'tap-gate-zero-')))
		env = { TAP_HOME: join(home, '.tap') }
	})
	afterAll(() => rmSync(home, { recursive: true, force: true }))

	test('--help stays well under the L0 budget and points at the docs', async () => {
		const help = await builtTap(['--help'], { env })
		expect(help.exitCode).toBe(0)
		expect(byteLength(help.stdout)).toBeLessThanOrEqual(4096)
		for (const needle of [
			'tap repl --project',
			'repl.exec',
			'tap list',
			'@doc.list',
			'guide.md',
			'sites.md',
			'Run `tap <command> --help` for full inputs.',
		])
			expect(help.stdout).toContain(needle)
		expect(help.loaded.filter((m) => m !== 'repl/state-dir')).toEqual([])
	})

	test('@doc.list names every guide and API module; toc and peek stay small', async () => {
		const list = await builtTap(['@doc.list'], { env })
		expect(list.exitCode).toBe(0)
		for (const file of [
			'guide.md',
			'sites.md',
			'commands.md',
			'tap.d.ts',
			'config.d.ts',
		])
			expect(list.stdout).toContain(`\`${file}\``)
		expect(list.stdout).not.toContain('repl.md')
		// The old per-namespace modules are gone with the `tap.*` tree.
		for (const gone of ['context.d.ts', 'fs.d.ts', 'files.d.ts'])
			expect(list.stdout).not.toContain(gone)
		expect(byteLength(list.stdout)).toBeLessThanOrEqual(2048)

		const toc = await builtTap(['@doc.toc', 'guide.md', 'tap.d.ts'], { env })
		expect(toc.exitCode).toBe(0)
		for (const symbol of ['call', 'file', 'TapFile', 'CallOptions'])
			expect(toc.stdout).toContain(symbol)
		expect(byteLength(toc.stdout)).toBeLessThanOrEqual(4096)

		const repl = await builtTap(
			[
				'@doc.peek',
				'commands.md::{repl.create,repl.exec,repl.list,repl.close}',
			],
			{ env },
		)
		expect(repl.exitCode).toBe(0)
		for (const command of [
			'repl.create',
			'repl.exec',
			'repl.list',
			'repl.close',
		])
			expect(repl.stdout).toContain(`tap ${command}`)
		expect(byteLength(repl.stdout)).toBeLessThanOrEqual(6000)

		const commands = await builtTap(['@doc.peek', 'commands.md'], { env })
		expect(commands.exitCode).toBe(0)
		expect(commands.stdout).toContain('tap peek')

		const api = await builtTap(['@doc.peek', 'tap.d.ts::call', '--expand'], {
			env,
		})
		expect(api.exitCode).toBe(0)
		expect(api.stdout).toMatch(/call\(\s*path: string/)
		expect(api.stdout).toContain('CallOptions')

		// The REPL is three globals now: no `tap.*` API tree in its help.
		const replHelp = await builtTap(['repl', '--help'], { env })
		expect(replHelp.exitCode).toBe(0)
		expect(replHelp.stdout).toContain('call(path, params?, options?)')
		expect(replHelp.stdout).not.toContain('over tap.*')
		expect(replHelp.stdout).not.toMatch(/\btap\.(fs|files|context)\b/)

		for (const file of ['guide.md', 'sites.md']) {
			const page = await builtTap(['@doc.peek', file], { env })
			expect(page.exitCode).toBe(0)
			expect(page.stdout.length).toBeGreaterThan(200)
		}
		const page = await builtTap(['@doc.toc', 'tap.d.ts'], { env })
		expect(page.exitCode).toBe(0)
	})

	test('discovery, create, list and close evaluate no site, config, guard or engine module', async () => {
		const runs = [
			await builtTap(['--help'], { env }),
			await builtTap(['@doc.list'], { env }),
			await builtTap(['@doc.toc', 'commands.md'], { env }),
			await builtTap(['@doc.peek', 'guide.md'], { env }),
		]
		const created = await builtTap(['repl.create', "{ project: 'org/app' }"], {
			env,
		})
		const id = created.body['id'] as string
		runs.push(
			created,
			await builtTap(['repl.list'], { env }),
			await builtTap(['repl.close', '--id', id], { env }),
		)
		for (const run of runs) {
			expect(run.exitCode).toBe(0)
			for (const module of [
				...ENGINE,
				'commands/lib',
				'commands/project',
				'config/loader',
			])
				expect(run.loaded).not.toContain(module)
		}
	})

	test('list loads its command but neither the engine nor psychoscript', async () => {
		const run = await builtTap(['list'], { env })
		expect(run.exitCode).toBe(0)
		expect(run.loaded).toContain('commands/list')
		expect(run.loaded).not.toContain('psychoscript')
		expect(run.loaded).not.toContain('repl/host')
		expect(run.loaded).not.toContain('commands/project')
		expect(run.loaded).not.toContain('config/loader')
	})

	test('repl.exec loads the engine', async () => {
		const created = await builtTap(['repl.create', "{ project: 'org/app' }"], {
			env,
		})
		const run = await builtTap(
			['repl.exec', '--id', created.body['id'] as string, '--code', '1'],
			{ env },
		)
		// There is no config here, but the turn still started the engine.
		expect(run.loaded).toEqual(
			expect.arrayContaining(['repl/host', 'psychoscript', 'acorn']),
		)
	})
})

describe('built bundle: sessions across processes', () => {
	let workDir: string
	let cwd: string
	let env: Record<string, string>
	const saved: Record<string, string | undefined> = {}

	beforeAll(async () => {
		await buildTap()
	})

	beforeEach(() => {
		workDir = realpathSync(mkdtempSync(join(tmpdir(), 'tap-gate-')))
		cwd = join(workDir, 'cwd')
		mkdirSync(cwd)
		for (const k of SAVED) saved[k] = process.env[k]
		env = {
			TAP_HOME: join(workDir, '.tap'),
			TEST_AHREFS_KEY: SECRET,
		}
		delete process.env['TAP_CONFIG']
		Object.assign(process.env, env)
		const paths = resolveTapPaths()
		linkLocalSite(paths, join(SITES, 'ahrefs'))
		writeTapConfig(paths, {
			'org/app': {
				description: 'App leaf',
				sites: {
					ahrefs: {
						account: {
							provider: 'ahrefs',
							credentials: { apiKey: 'env:TEST_AHREFS_KEY' },
						},
					},
				},
			},
		})
	})

	afterEach(() => {
		for (const k of SAVED) {
			if (saved[k] === undefined) delete process.env[k]
			else process.env[k] = saved[k]
		}
		rmSync(workDir, { recursive: true, force: true })
	})

	function run(
		argv: string[],
		options: { stdin?: string; env?: Record<string, string> } = {},
	) {
		return builtTap(argv, {
			cwd,
			env: { ...env, ...options.env },
			...(options.stdin === undefined ? {} : { stdin: options.stdin }),
		})
	}

	async function create(): Promise<string> {
		const created = await run([
			'repl.create',
			"{ project: 'org/app', purpose: 'gate' }",
		])
		expect(created.exitCode).toBe(0)
		return created.body['id'] as string
	}

	function exec(id: string, code: string, extra?: Record<string, string>) {
		return run(
			['repl.exec', '--id', id, '--code', code],
			extra ? { env: extra } : {},
		)
	}

	test('one-shot repl runs code from stdin and leaves no open session', async () => {
		const oneShot = await run(
			['repl', '--project', 'org/app', '--purpose', 'one-shot', '--code', '-'],
			{ stdin: '{ project: tap.project, sites: tap.sites }\n' },
		)
		expect(oneShot.exitCode).toBe(0)
		expect(oneShot.body).toEqual({ project: 'org/app', sites: ['ahrefs'] })

		const listed = await run(['repl.list'])
		expect(listed.exitCode).toBe(0)
		expect(parseYaml(listed.stdout)).toEqual([])
	})

	test('create, two execs in separate processes, close, exec after close', async () => {
		const id = await create()
		expect(id).toMatch(/^rep_[0-9a-f]{12}$/)

		const first = await run(['repl.exec', '--id', id, '--code', '-'], {
			stdin: 'const counter = 40\n',
		})
		expect(first.exitCode).toBe(0)
		const second = await run(['repl.exec', '--id', id, '--code', '-'], {
			stdin: '{ next: counter + 2, ctx: tap.project }\n',
		})
		expect(second.exitCode).toBe(0)
		expect(second.body).toEqual({ next: 42, ctx: 'org/app' })

		const closed = await run(['repl.close', '--id', id])
		expect(closed.exitCode).toBe(0)
		expect(closed.body).toEqual({ closed: true })
		expect((await run(['repl.close', '--id', id])).body).toEqual({
			closed: false,
		})

		const after = await exec(id, '1 + 1')
		expect(after.exitCode).toBe(1)
		expect(['REPL_NOT_FOUND', 'REPL_EXPIRED']).toContain(errorOf(after)!.code)
		expect(errorOf(after)!.hint).toContain('tap repl.create')
	})

	test('syntax and lint errors exit 64 on stdout and keep the session', async () => {
		const id = await create()
		expect((await exec(id, 'const stable = "v1"')).exitCode).toBe(0)

		const lint = await exec(id, 'JSON.stringify({ a: 1 }).slice(0, 5)')
		expect(lint.exitCode).toBe(64)
		expect(lint.stderr).toBe('')
		expect(errorOf(lint)!.code).toBe('LINT_DENIED')

		const imported = await exec(id, "import fs from 'node:fs'\nfs")
		expect(imported.exitCode).toBe(64)
		expect(errorOf(imported)!.code).toBe('LINT_DENIED')

		const syntax = await exec(id, 'const = 1')
		expect(syntax.exitCode).toBe(64)
		expect(syntax.stderr).toBe('')
		expect(errorOf(syntax)!.code).toBe('SYNTAX_ERROR')

		const usage = await run(['repl.exec', '--code', '1'])
		expect(usage.exitCode).toBe(64)
		expect(errorOf(usage)!.code).toBe('INVALID_INPUT')

		// A runtime failure keeps the previous state too (exit 1 on stderr).
		const boom = await exec(
			id,
			'const stable = "broken"; throw new Error("boom")',
		)
		expect(boom.exitCode).toBe(1)
		expect(boom.stdout).toBe('')
		expect(errorOf(boom)!.data).toMatchObject({ commit: 'unchanged' })
		expect((await exec(id, 'stable')).body).toEqual({ output: 'v1' })
	})

	test('oversized output spills to $tap.io.out and `_` recovers the value in the next process', async () => {
		const id = await create()
		const big = await exec(
			id,
			"Array.from({ length: 700 }, (_, i) => ({ i, pad: 'x'.repeat(24) }))",
		)
		expect(big.exitCode).toBe(0)
		const outFile = big.body.$tap?.io?.out
		expect(typeof outFile).toBe('string')
		expect(existsSync(outFile!)).toBe(true)
		expect(readFileSync(outFile!, 'utf8')).toContain('pad')

		const slice = await exec(id, '{ len: _.length, last: _[699].i }')
		expect(slice.exitCode).toBe(0)
		expect(slice.body).toEqual({ len: 700, last: 699 })
	})

	test('a running turn holds the lock: a second process gets REPL_BUSY, then the session works again', async () => {
		const id = await create()
		const bin = await buildTap()
		const started = join(cwd, 'gate-started')
		const proc = Bun.spawn(
			[
				process.execPath,
				bin,
				'repl.exec',
				'--id',
				id,
				'--code',
				"await file('gate-started').write('1')\nwhile (true) {}",
			],
			{
				cwd,
				env: {
					...process.env,
					...env,
					NO_COLOR: '1',
					ARGC_HARNESS: 'none',
					TAP_TIMEOUT_MS: '4000',
				},
				stdout: 'pipe',
				stderr: 'pipe',
			},
		)
		try {
			for (let i = 0; i < 300 && !existsSync(started); i++) await Bun.sleep(20)
			expect(existsSync(started)).toBe(true)

			const busy = await exec(id, '1')
			expect(busy.exitCode).toBe(1)
			expect(errorOf(busy)).toMatchObject({
				code: 'REPL_BUSY',
				retryable: true,
			})

			// The turn ends by its own deadline; nothing it did is committed.
			const [code, out, err] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			])
			expect(code).toBe(1)
			expect(parseYaml(out || untraced(err))).toMatchObject({
				$tap: { error: { code: 'INTERRUPTED' } },
			})
		} finally {
			if (proc.exitCode === null) proc.kill('SIGKILL')
		}
		expect((await exec(id, '2 + 3')).body).toEqual({ output: 5 })
	}, 20_000)

	test('SIGTERM during a turn interrupts it and leaves the session usable', async () => {
		const id = await create()
		expect((await exec(id, 'const kept = "yes"')).exitCode).toBe(0)
		const bin = await buildTap()
		const started = join(cwd, 'sigterm-started')
		const proc = Bun.spawn(
			[
				process.execPath,
				bin,
				'repl.exec',
				'--id',
				id,
				'--code',
				"await file('sigterm-started').write('1')\nwhile (true) {}",
			],
			{
				cwd,
				env: { ...process.env, ...env, NO_COLOR: '1', ARGC_HARNESS: 'none' },
				stdout: 'pipe',
				stderr: 'pipe',
			},
		)
		try {
			for (let i = 0; i < 300 && !existsSync(started); i++) await Bun.sleep(20)
			expect(existsSync(started)).toBe(true)
			proc.kill('SIGTERM')
			const code = await Promise.race([
				proc.exited,
				Bun.sleep(8000).then(() => -1),
			])
			expect(code).not.toBe(-1)
			const out = await new Response(proc.stdout).text()
			const err = await new Response(proc.stderr).text()
			expect(untraced(err)).not.toMatch(/\n\s+at \S+/)
			if (out || err)
				expect(parseYaml(out || untraced(err))).toMatchObject({
					$tap: { error: { code: 'INTERRUPTED' } },
				})
		} finally {
			if (proc.exitCode === null) proc.kill('SIGKILL')
		}
		expect((await exec(id, 'kept')).body).toEqual({ output: 'yes' })
	}, 20_000)

	test('invalid TAP_MAX_CALLS / TAP_TIMEOUT_MS give one YAML error without a stack trace', async () => {
		const id = await create()
		for (const [name, value] of [
			['TAP_MAX_CALLS', '0'],
			['TAP_MAX_CALLS', 'many'],
			['TAP_TIMEOUT_MS', 'abc'],
			['TAP_TIMEOUT_MS', '5'],
		] as const) {
			const bad = await exec(id, '1', { [name]: value })
			expect(bad.exitCode).toBe(1)
			const text = bad.stdout + bad.stderr
			const doc = parseYaml(text) as {
				$tap: { error: { code: string; message: string } }
			}
			expect(Object.keys(doc)).toEqual(['$tap'])
			expect(doc.$tap.error.message).toContain(name)
			expect(text).not.toMatch(/\n\s+at \S+/)
		}
		// The environment is read per turn: without it the session is fine.
		expect((await exec(id, '1')).exitCode).toBe(0)
	})

	test('a file failure hints at TapFile; a site failure hints tap peek or keeps its own, never a dead @doc.peek link', async () => {
		const id = await create()
		const missing = await exec(id, "await file('nope.txt').read()")
		expect(missing.exitCode).toBe(1)
		expect(errorOf(missing)!.hint).toBe("tap @doc.peek 'tap.d.ts::TapFile'")

		const failures = [
			// Bad params: the site's own hint (allowed parameters + definition).
			await exec(id, 'await call("ahrefs/siteExplorer/domainRating", {})'),
			await exec(
				id,
				'await call("ahrefs/siteExplorer/domainRating", { target: "a", date: "2026-01-01", bogus: 1 })',
			),
			// An unknown path is UNKNOWN_OPERATION with its nearest match.
			await exec(id, 'await call("ahrefs/nope/nope", {})'),
		]
		for (const failure of failures) {
			expect(failure.exitCode).toBe(1)
			const hint = errorOf(failure)!.hint ?? ''
			expect(hint).not.toBe('')
			expect(failure.stdout + failure.stderr).not.toMatch(/@doc\.peek '?ahrefs/)
			expect(hint).not.toContain('@doc.peek ahrefs')
		}
		// Both params failures name the runnable contract command; an unknown
		// key also lists what is allowed.
		const contract = 'tap peek ahrefs/siteExplorer/domainRating#params'
		expect(errorOf(failures[0]!)!.hint).toContain(contract)
		expect(errorOf(failures[1]!)!.hint).toContain(contract)
		expect(errorOf(failures[1]!)!.hint).toContain('Allowed parameters: ')
		expect(errorOf(failures[2]!)).toMatchObject({
			code: 'UNKNOWN_OPERATION',
			data: expect.objectContaining({ path: 'ahrefs/nope/nope' }),
		})
	})
})
