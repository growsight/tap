// Host contracts of file transfer: `file(path)` handles (bytes read at send
// time, fs-guard bounded, forgery grants nothing), binary answers saved under
// the working directory as `TapFile`s (host disk copy via `file(p).write(d)`,
// credential refusal) and the project's `readOnly` write guard (checked before
// credentials resolve).
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { linkLocalSite } from '../src/installed-sites.ts'
import { resolveTapPaths, type TapPaths } from '../src/paths.ts'
import { type TestProject, writeTapConfig } from './support/config.ts'
import { createSession, exec, SITES, type RunOptions } from './support/tap.ts'

const APP: TestProject = {
	description: 'leaf',
	sites: {
		'meta/graph': {
			account: {
				provider: 'meta',
				credentials: {
					accessToken: 'env:TEST_META_TOKEN',
					appSecret: 'env:TEST_META_SECRET',
				},
			},
		},
		posthog: {
			account: {
				provider: 'posthog',
				credentials: { apiKey: 'env:TEST_POSTHOG_KEY' },
			},
		},
		'google/workspace': {
			account: {
				provider: 'google',
				credentials: { serviceAccount: 'env:TEST_GOOGLE_TOKEN' },
			},
		},
	},
}

const META_TOKEN = 'meta-access-token-7777'
const POSTHOG_KEY = 'phx_posthog-key-6666'
const GOOGLE_TOKEN = 'ya29.test-google-workspace-token-9999'

type Seen = { url: string; method: string; body: unknown }

describe('file() uploads, downloads and readOnly', () => {
	let workDir: string
	let cwd: string
	let paths: TapPaths
	const saved: Record<string, string | undefined> = {}
	const KEYS = [
		'TAP_HOME',
		'TAP_CONFIG',
		'TEST_META_TOKEN',
		'TEST_META_SECRET',
		'TEST_POSTHOG_KEY',
		'TEST_GOOGLE_TOKEN',
	]

	beforeEach(() => {
		workDir = realpathSync(mkdtempSync(join(tmpdir(), 'tap-transfer-')))
		cwd = join(workDir, 'project')
		mkdirSync(cwd)
		for (const name of KEYS) saved[name] = process.env[name]
		process.env['TAP_HOME'] = join(workDir, '.tap')
		delete process.env['TAP_CONFIG']
		process.env['TEST_META_TOKEN'] = META_TOKEN
		process.env['TEST_META_SECRET'] = 'meta-app-secret-5555'
		process.env['TEST_POSTHOG_KEY'] = POSTHOG_KEY
		process.env['TEST_GOOGLE_TOKEN'] = GOOGLE_TOKEN
		paths = resolveTapPaths()
		linkLocalSite(paths, join(SITES, 'meta-graph'))
		linkLocalSite(paths, join(SITES, 'posthog'))
		linkLocalSite(paths, join(SITES, 'google-workspace'))
		writeTapConfig(paths, { 'org/app': APP })
	})

	afterEach(() => {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k]
			else process.env[k] = v
		}
		rmSync(workDir, { recursive: true, force: true })
	})

	function recorder(answer: (seen: Seen) => Response) {
		const seen: Seen[] = []
		const fetch = (async (url: string, init: RequestInit) => {
			const entry = {
				url: String(url),
				method: String(init.method),
				body: init.body,
			}
			seen.push(entry)
			return answer(entry)
		}) as unknown as NonNullable<RunOptions['fetch']>
		return { seen, fetch }
	}

	test('a file() handle uploads the bytes read at send time as a multipart file part', async () => {
		writeFileSync(join(cwd, 'clip.mp4'), 'FIRST')
		const { seen, fetch } = recorder(() => Response.json({ id: 'v1' }))
		const options = { cwd, fetch }
		const id = await createSession('org/app', options)
		const ref = await exec(id, "const clip = file('clip.mp4')\nclip", options)
		expect(ref.exitCode).toBe(0)
		// A plain-data token: nothing in it reads as argc's `$tap:` header.
		expect(ref.body as unknown).toEqual({
			$file: true,
			path: 'clip.mp4',
			bytes: 5,
			contentType: 'video/mp4',
		})
		// The token survives the snapshot; the bytes are read when sent.
		writeFileSync(join(cwd, 'clip.mp4'), 'SECOND-TAKE')
		const uploaded = await exec(
			id,
			"await call('meta/graph/adAccount/createAdvideos', { adAccountId: 'act_1', source: clip, title: 'Launch' })",
			options,
		)
		expect(uploaded.exitCode).toBe(0)
		const form = seen[0]!.body as FormData
		expect(form).toBeInstanceOf(FormData)
		const part = form.get('source') as File
		expect(part.name).toBe('clip.mp4')
		expect(part.type).toBe('video/mp4')
		expect(await part.text()).toBe('SECOND-TAKE')
		expect(form.get('title')).toBe('Launch')
		expect(new URL(seen[0]!.url).pathname).toBe('/v27.0/act_1/advideos')
	})

	test('file() stays inside the working directory; a forged marker grants nothing', async () => {
		writeFileSync(join(workDir, 'outside.txt'), 'secret')
		const { seen, fetch } = recorder(() => Response.json({}))
		const options = { cwd, fetch }
		const id = await createSession('org/app', options)
		const escape = await exec(id, "file('../outside.txt')", options)
		expect(escape.exitCode).toBe(1)
		expect(escape.body.$tap?.error?.code).toBe('PATH_DENIED')
		const tapHome = await exec(
			id,
			`file(${JSON.stringify(join(paths.homeDir, 'profiles.json'))})`,
			options,
		)
		expect(tapHome.exitCode).toBe(1)
		expect(tapHome.body.$tap?.error?.code).toBe('PATH_DENIED')
		const forged = await exec(
			id,
			"await call('meta/graph/adAccount/createAdvideos', { adAccountId: 'act_1', source: { $file: true, path: '../outside.txt', bytes: 1, contentType: 'video/mp4' } })",
			options,
		)
		expect(forged.exitCode).toBe(1)
		expect(forged.body.$tap?.error?.code).toBe('PATH_DENIED')
		expect(seen).toHaveLength(0)
	})

	test('a binary answer is a TapFile saved under tap-files/, copied via file(p).write(d), and saveTo is rejected with a hint', async () => {
		const { fetch } = recorder(
			() =>
				new Response(new Uint8Array([137, 80, 78, 71]), {
					headers: { 'content-type': 'image/png' },
				}),
		)
		const options = { cwd, fetch }
		const id = await createSession('org/app', options)
		const download = (extra = '') =>
			`await call('posthog/heatmapScreenshots/contentRetrieve', { project_id: '1', id: '7' }${extra})`
		const saved = await exec(id, download(), options)
		expect(saved.exitCode).toBe(0)
		expect(saved.body.$tap?.error).toBeUndefined()
		const downloaded = saved.body.output as { path: string; bytes: number }
		expect(downloaded).toMatchObject({ bytes: 4, contentType: 'image/png' })
		expect(downloaded.path).toMatch(
			/^tap-files\/posthog\/heatmapScreenshots\/contentRetrieve-.*\.png$/,
		)
		expect([...readFileSync(join(cwd, downloaded.path))]).toEqual([
			137, 80, 78, 71,
		])
		expect(saved.body.$tap?.effects?.some((e) => e.op === 'file.write')).toBe(
			true,
		)

		// Copy a downloaded TapFile (including revived `_`) to a chosen path directly on host disk.
		const copied = await exec(
			id,
			"const dst = file('shots/heat.png')\nconst res = await dst.write(_)\n;({ res, dstBytes: dst.bytes })",
			options,
		)
		expect(copied.exitCode, copied.stdout + copied.stderr).toBe(0)
		expect(copied.body.output).toEqual({
			res: { path: 'shots/heat.png', bytes: 4 },
			dstBytes: 4,
		})
		expect([...readFileSync(join(cwd, 'shots/heat.png'))]).toEqual([
			137, 80, 78, 71,
		])
		const writes = (copied.body.$tap?.effects ?? []).filter(
			(e) => e.op === 'file.write',
		)
		expect(writes.map((e) => e.summary?.['path'])).toContain('shots/heat.png')
		expect(writes.every((e) => e.status === 'applied')).toBe(true)

		// Same-path copy is safe (never truncates source) and records the write effect.
		const samePath = await exec(
			id,
			`const f = file('shots/heat.png')\nawait file('./shots/heat.png').write(f)`,
			options,
		)
		expect(samePath.exitCode, samePath.stdout + samePath.stderr).toBe(0)
		expect(samePath.body.output).toEqual({ path: 'shots/heat.png', bytes: 4 })
		expect([...readFileSync(join(cwd, 'shots/heat.png'))]).toEqual([
			137, 80, 78, 71,
		])

		// The answer is a TapFile: its bytes stay on the host until read.
		const bytes = await exec(
			id,
			`const shot = ${download()}\n;[...(await shot.read('bytes'))]`,
			options,
		)
		expect(bytes.exitCode, bytes.stdout + bytes.stderr).toBe(0)
		expect(bytes.body.output).toEqual([137, 80, 78, 71])

		// Passing removed `saveTo` option fails with INVALID_PARAMS and one-hop hint.
		const rejected = await exec(
			id,
			download(", { saveTo: 'shots/heat.png' }"),
			options,
		)
		expect(rejected.exitCode).toBe(1)
		expect(rejected.body.$tap?.error?.code).toBe('INVALID_PARAMS')
		expect(rejected.body.$tap?.error?.message).toContain(
			'Unknown call option "saveTo"',
		)
		expect(rejected.body.$tap?.error?.hint).toContain(
			'await file(path).write(result)',
		)
	})

	test('google/workspace/drive/filesExport -> file(out/export.csv).write(d) copies CSV bytes on host disk', async () => {
		const csv = 'date,clicks\n2026-12-01,42\n2026-12-02,99\n'
		const { fetch } = recorder(
			() =>
				new Response(csv, {
					headers: { 'content-type': 'text/csv' },
				}),
		)
		const options = { cwd, fetch }
		const id = await createSession('org/app', options)
		const run = await exec(
			id,
			[
				"const d = await call('google/workspace/drive/filesExport', { fileId: 'file-123', mimeType: 'text/csv' })",
				"const saved = await file('out/export.csv').write(d)",
				"const rows = await file('out/export.csv').read('csv')",
				';({ downloadedPath: d.path, saved, rows })',
			].join('\n'),
			options,
		)
		expect(run.exitCode, run.stdout + run.stderr).toBe(0)
		expect(run.body.output).toMatchObject({
			saved: { path: 'out/export.csv', bytes: Buffer.byteLength(csv, 'utf8') },
			rows: [
				{ date: '2026-12-01', clicks: '42' },
				{ date: '2026-12-02', clicks: '99' },
			],
		})
		expect(readFileSync(join(cwd, 'out/export.csv'), 'utf8')).toBe(csv)
		const writes = (run.body.$tap?.effects ?? []).filter(
			(e) => e.op === 'file.write',
		)
		expect(writes.map((e) => e.summary?.['path'])).toContain('out/export.csv')
	})

	test('file(dest).write(tapFile) copies large files with 0 bytes entering the VM and redacts secrets across chunk boundaries', async () => {
		// 4 MiB binary file copied under a tight 256 KiB snapshot ceiling: would fail
		// SNAPSHOT_FAILED if bytes ever crossed into the guest VM.
		const size = 4 * 1024 * 1024
		const big = new Uint8Array(size)
		for (let i = 0; i < size; i += 4096) {
			big[i] = (i >> 12) & 0xff
			big[i + 1] = 0x5a
		}
		writeFileSync(join(cwd, 'huge.bin'), big)

		const options: RunOptions = {
			cwd,
			env: { TAP_MAX_SNAPSHOT_BYTES: String(256 * 1024) },
		}
		const id = await createSession('org/app', options)
		const copied = await exec(
			id,
			"const src = file('huge.bin')\nawait file('copied/huge-copy.bin').write(src)",
			options,
		)
		expect(copied.exitCode, copied.stdout + copied.stderr).toBe(0)
		expect(copied.body.output).toEqual({
			path: 'copied/huge-copy.bin',
			bytes: size,
		})
		const outBytes = readFileSync(join(cwd, 'copied/huge-copy.bin'))
		expect(outBytes.byteLength).toBe(size)
		expect(Buffer.compare(outBytes, Buffer.from(big))).toBe(0)

		// Secret placed right across the 256 KiB chunk boundary is redacted on copy
		// (both cross-path and same-path).
		const boundary = 256 * 1024
		const prefix = 'A'.repeat(boundary - 5)
		const payload = `${prefix}${POSTHOG_KEY}TAIL`
		writeFileSync(join(cwd, 'leak.txt'), payload)
		const redacted = await exec(
			id,
			"await file('clean/redacted.txt').write(file('leak.txt'))",
			options,
		)
		expect(redacted.exitCode, redacted.stdout + redacted.stderr).toBe(0)
		const cleanText = readFileSync(join(cwd, 'clean/redacted.txt'), 'utf8')
		expect(cleanText).not.toContain(POSTHOG_KEY)
		expect(cleanText).toBe(`${prefix}[secret]TAIL`)

		// Same-path rewrite also redacts without losing surrounding content.
		const sameRedacted = await exec(
			id,
			"await file('leak.txt').write(file('leak.txt'))",
			options,
		)
		expect(
			sameRedacted.exitCode,
			sameRedacted.stdout + sameRedacted.stderr,
		).toBe(0)
		const leakAfter = readFileSync(join(cwd, 'leak.txt'), 'utf8')
		expect(leakAfter).not.toContain(POSTHOG_KEY)
		expect(leakAfter).toBe(`${prefix}[secret]TAIL`)

		// Format option with TapFile is rejected, and forged escaping marker is denied.
		const badFmt = await exec(
			id,
			"await file('out.json').write(file('leak.txt'), { format: 'json' })",
			options,
		)
		expect(badFmt.exitCode).toBe(1)
		expect(badFmt.body.$tap?.error?.code).toBe('INVALID_PARAMS')

		writeFileSync(join(workDir, 'outside-secret.txt'), 'nope')
		const forged = await exec(
			id,
			"await file('out.txt').write({ $file: true, path: '../outside-secret.txt', contentType: 'text/plain' })",
			options,
		)
		expect(forged.exitCode).toBe(1)
		expect(forged.body.$tap?.error?.code).toBe('PATH_DENIED')
		expect(existsSync(join(cwd, 'out.txt'))).toBe(false)
	})

	test('concurrent downloads land in distinct files', async () => {
		let n = 0
		const { fetch } = recorder(
			() =>
				new Response(`shot-${n++}`, {
					headers: { 'content-type': 'image/png' },
				}),
		)
		const options = { cwd, fetch }
		const id = await createSession('org/app', options)
		const run = await exec(
			id,
			"const shots = await Promise.all(Array.from({ length: 8 }, () => call('posthog/heatmapScreenshots/contentRetrieve', { project_id: '1', id: '7' })))\nshots.map((s) => s.path)",
			options,
		)
		expect(run.exitCode, run.stdout + run.stderr).toBe(0)
		const reported = run.body.output as string[]
		expect(new Set(reported).size).toBe(8)
		const dir = join(cwd, 'tap-files/posthog/heatmapScreenshots')
		const contents = readdirSync(dir).map((name) =>
			readFileSync(join(dir, name), 'utf8'),
		)
		expect(contents.sort()).toEqual(
			Array.from({ length: 8 }, (_, i) => `shot-${i}`).sort(),
		)
	})

	test('a file() handle on a symlink removes the link, reads its target, and stays bounded', async () => {
		writeFileSync(join(cwd, 'real.txt'), 'REAL')
		symlinkSync('real.txt', join(cwd, 'link.txt'))
		writeFileSync(join(workDir, 'outside.txt'), 'secret')
		symlinkSync('../outside.txt', join(cwd, 'out-link.txt'))
		const options = { cwd }
		const id = await createSession('org/app', options)
		const read = await exec(
			id,
			"const link = file('link.txt')\n;[link.path, await link.read()]",
			options,
		)
		expect(read.exitCode, read.stdout + read.stderr).toBe(0)
		expect(read.body as unknown).toEqual(['link.txt', 'REAL'])
		const escape = await exec(id, "file('out-link.txt')", options)
		expect(escape.body.$tap?.error?.code).toBe('PATH_DENIED')
		const removed = await exec(id, "await file('link.txt').rm()", options)
		expect(removed.exitCode, removed.stdout + removed.stderr).toBe(0)
		expect(existsSync(join(cwd, 'link.txt'))).toBe(false)
		expect(readFileSync(join(cwd, 'real.txt'), 'utf8')).toBe('REAL')
	})

	test('a download that carries a credential is refused, not rewritten', async () => {
		const { fetch } = recorder(
			() =>
				new Response(`leaked ${POSTHOG_KEY}`, {
					headers: { 'content-type': 'application/octet-stream' },
				}),
		)
		const options = { cwd, fetch }
		const id = await createSession('org/app', options)
		const result = await exec(
			id,
			"await call('posthog/heatmapScreenshots/contentRetrieve', { project_id: '1', id: '7' })",
			options,
		)
		expect(result.exitCode).toBe(1)
		expect(result.body.$tap?.error?.code).toBe('UPSTREAM_API_ERROR')
		expect(result.stdout + result.stderr).not.toContain(POSTHOG_KEY)
		expect(existsSync(join(cwd, 'tap-files'))).toBe(false)
	})

	test('a read-only project blocks writes before credentials resolve', async () => {
		writeTapConfig(paths, { 'org/app': { ...APP, readOnly: true } })
		// Credentials must never be resolved for a refused write.
		delete process.env['TEST_META_TOKEN']
		const { seen, fetch } = recorder(() => Response.json({ data: [] }))
		const options = { cwd, fetch }
		const id = await createSession('org/app', options)
		for (const code of [
			"await call('meta/graph/adAccount/createCampaigns', { adAccountId: 'act_1', name: 'x', special_ad_categories: [] })",
			"await call.raw('meta/graph', '/act_1/campaigns', { method: 'POST', body: { name: 'x', special_ad_categories: [] } })",
		]) {
			const denied = await exec(id, code, options)
			expect(denied.exitCode).toBe(1)
			expect(denied.body.$tap?.error).toMatchObject({
				code: 'WRITE_DENIED',
				message: expect.stringContaining(
					'project "org/app" is read-only (readOnly: true in tap.config.ts)',
				),
				hint: expect.stringContaining(
					`tap project.get "{ project: 'org/app' }"`,
				),
			})
		}
		expect(seen).toHaveLength(0)
		// Reads still go (and do resolve credentials).
		process.env['TEST_META_TOKEN'] = META_TOKEN
		const read = await exec(
			id,
			"await call('meta/graph/adAccount/getCampaigns', { adAccountId: 'act_1' })",
			options,
		)
		expect(read.exitCode).toBe(0)
		expect(seen).toHaveLength(1)
		// Lifting it applies at the next turn: the same session now writes.
		writeTapConfig(paths, { 'org/app': APP })
		const lifted = await exec(
			id,
			"await call('meta/graph/adAccount/createCampaigns', { adAccountId: 'act_1', name: 'x', special_ad_categories: [] })",
			options,
		)
		expect(lifted.exitCode).toBe(0)
		expect(seen).toHaveLength(2)
	})
})
