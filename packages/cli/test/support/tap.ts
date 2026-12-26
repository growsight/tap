// Test drivers for the tap CLI.
//
// - `tap(argv, options)` runs `app.run(argv)` in-process from source, with the
//   working directory, environment and upstream `fetch` swapped for the call.
//   REPL code goes through `--code` inline (no stdin in-process).
// - `builtTap(argv, options)` runs the Vite+ bundle (`dist/tap`, built once
//   per test process into a temp dir) under `process.execPath`: the only way
//   to see `--help`, `@doc.*` and the projected REPL bindings.
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parse } from 'yaml'

import app from '../../src/index.ts'
import { replStateDir } from '../../src/repl/state-dir.ts'

export type TapRun = {
	exitCode: number
	stdout: string
	stderr: string
	/**
	 * stdout (or stderr when stdout is empty) parsed as YAML. After `repl.exec`,
	 * `effects` and `logs` are the turn record's objects: the reply shows lines,
	 * and no write that applied.
	 */
	body: TapBody
}

type TapBody = {
	$tap?: {
		error?: {
			code: string
			message: string
			hint?: string
			retryable?: boolean
			did_you_mean?: string
			line?: number
			col?: number
			data?: Record<string, unknown>
		}
		effects?: {
			seq: number
			op: string
			summary?: Record<string, unknown>
			status: string
		}[]
		notices?: string[]
		warnings?: string[]
		logs?: ({ level: string; args: unknown[] } | string)[]
		truncated?: Record<string, unknown> & { outFile?: string; parts?: string[] }
	}
	output?: unknown
	[key: string]: unknown
}

export type RunOptions = {
	cwd?: string
	env?: Record<string, string | undefined>
	/** Replaces `globalThis.fetch` (every upstream call) for the run. */
	fetch?: (
		input: string | URL | Request,
		init?: RequestInit,
	) => Promise<Response>
}

export const REPO_ROOT = resolve(import.meta.dir, '../../../..')
const CLI_ROOT = join(REPO_ROOT, 'packages/cli')
export const SITES = join(REPO_ROOT, 'sites')

function parseBody(text: string): TapBody {
	if (!text.trim()) return {}
	// A raw-text reply: the `$tap:` header document, then the text verbatim.
	const raw = /^\$tap:\n[\s\S]*?\n---\n/.exec(text)
	if (raw) {
		const head = parse(raw[0].slice(0, -'---\n'.length)) as TapBody
		return { ...head, output: text.slice(raw[0].length) }
	}
	try {
		const value = parse(text) as unknown
		return value && typeof value === 'object'
			? (value as TapBody)
			: { output: value }
	} catch {
		return { output: text }
	}
}

/** The in-process app opens its session store once: at the first `repl.*` run. */
let storeDir: string | undefined

/** The newest record of the session named in `argv`, over what the reply says. */
function withRecord(argv: string[], body: TapBody): TapBody {
	const id = argv[argv.indexOf('--id') + 1]
	if (argv[0]?.startsWith('repl.')) storeDir ??= replStateDir()
	const dir = join(storeDir ?? '', 'out', id ?? '')
	if (argv[0] !== 'repl.exec' || !id || !existsSync(dir)) return body
	const last = Math.max(
		0,
		...readdirSync(dir).map((name) =>
			Number(/^exec_(\d+)/.exec(name)?.[1] ?? 0),
		),
	)
	if (last === 0) return body
	const { effects, logs, output } = parse(
		readFileSync(join(dir, `exec_${last}.yaml`), 'utf8'),
	) as NonNullable<TapBody['$tap']> & { output?: unknown }
	if (!effects && !logs) return body
	const facts = { ...(effects ? { effects } : {}), ...(logs ? { logs } : {}) }
	return body.$tap
		? { ...body, $tap: { ...body.$tap, ...facts } }
		: { $tap: facts, output }
}

let queue: Promise<unknown> = Promise.resolve()

/** One in-process CLI run; runs are serialized (they share process state). */
export function tap(argv: string[], options: RunOptions = {}): Promise<TapRun> {
	const run = queue.then(() => runInProcess(argv, options))
	queue = run.catch(() => {})
	return run
}

async function runInProcess(
	argv: string[],
	options: RunOptions,
): Promise<TapRun> {
	let stdout = ''
	let stderr = ''
	const write = process.stdout.write
	const writeErr = process.stderr.write
	const cwd = process.cwd()
	const fetch = globalThis.fetch
	const env: Record<string, string | undefined> = {}
	const overrides = { NO_COLOR: '1', ARGC_HARNESS: 'none', ...options.env }
	for (const [key, value] of Object.entries(overrides)) {
		env[key] = process.env[key]
		if (value === undefined) delete process.env[key]
		else process.env[key] = value
	}
	process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
		stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString()
		const cb = rest.find((r) => typeof r === 'function') as
			| (() => void)
			| undefined
		cb?.()
		return true
	}) as typeof process.stdout.write
	process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
		stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString()
		const cb = rest.find((r) => typeof r === 'function') as
			| (() => void)
			| undefined
		cb?.()
		return true
	}) as typeof process.stderr.write
	if (options.cwd) process.chdir(options.cwd)
	if (options.fetch) globalThis.fetch = options.fetch as typeof globalThis.fetch
	try {
		const exitCode = await app.run(argv, {
			signal: new AbortController().signal,
		})
		const body = withRecord(argv, parseBody(stdout || stderr))
		return { exitCode, stdout, stderr, body }
	} finally {
		process.stdout.write = write
		process.stderr.write = writeErr
		process.chdir(cwd)
		globalThis.fetch = fetch
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
	}
}

/** `repl.create` on `project`; returns the session id. */
export async function createSession(
	project: string,
	options: RunOptions & { purpose?: string } = {},
): Promise<string> {
	const input = {
		project,
		...(options.purpose ? { purpose: options.purpose } : {}),
	}
	const run = await tap(['repl.create', JSON.stringify(input)], options)
	const id = (run.body as { id?: unknown }).id
	if (run.exitCode !== 0 || typeof id !== 'string')
		throw new Error(
			`repl.create failed (${run.exitCode}):\n${run.stdout}${run.stderr}`,
		)
	return id
}

/** One `repl.exec` turn with inline code. */
export function exec(
	id: string,
	code: string,
	options: RunOptions = {},
): Promise<TapRun> {
	return tap(['repl.exec', '--id', id, '--code', code], options)
}

let built: Promise<string> | undefined

/** Build `dist/tap` once per test process into a temp dir; returns its path. */
export function buildTap(): Promise<string> {
	built ??= (async () => {
		const out = mkdtempSync(join(tmpdir(), 'tap-build-'))
		const proc = Bun.spawn([process.execPath, 'run', 'build'], {
			cwd: CLI_ROOT,
			env: { ...process.env, TAP_BUILD_OUT: out },
			stdout: 'pipe',
			stderr: 'pipe',
		})
		const [code, err] = await Promise.all([
			proc.exited,
			new Response(proc.stderr).text(),
		])
		if (code !== 0) throw new Error(`tap build failed (${code}):\n${err}`)
		return join(out, 'tap')
	})()
	return built
}

/** Run the built bundle under `process.execPath` (never a bare `bun` from PATH). */
export async function builtTap(
	argv: string[],
	options: {
		cwd?: string
		env?: Record<string, string | undefined>
		stdin?: string
	} = {},
): Promise<TapRun & { loaded: string[] }> {
	const bin = await buildTap()
	const proc = Bun.spawnSync([process.execPath, bin, ...argv], {
		cwd: options.cwd,
		env: {
			...process.env,
			NO_COLOR: '1',
			ARGC_HARNESS: 'none',
			...options.env,
		},
		stdin: options.stdin === undefined ? 'ignore' : Buffer.from(options.stdin),
		stdout: 'pipe',
		stderr: 'pipe',
	})
	const stdout = proc.stdout.toString()
	const lines = proc.stderr.toString().split('\n')
	const stderr = lines.filter((line) => !line.startsWith('load:')).join('\n')
	return {
		exitCode: proc.exitCode ?? -1,
		stdout,
		stderr,
		body: parseBody(stdout || stderr),
		/** Traced modules the run evaluated (`commands/lib`, `repl/host`, `psychoscript`, …). */
		loaded: [
			...new Set(
				lines
					.filter((line) => line.startsWith('load:'))
					.map((line) => line.slice(5)),
			),
		],
	}
}
