import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { join, relative, resolve } from 'node:path'

export const REPO_ROOT = resolve(import.meta.dir, '../../../..')
export const SITES_DIR = join(REPO_ROOT, 'sites')
export const SITE_DIRS = readdirSync(SITES_DIR).sort()
const TSRS = join(REPO_ROOT, 'node_modules/tsrs/bin/tsrs')

/** Lib ids of every site in the repo, in `sites/` order. */
export const ALL_LIBS = SITE_DIRS.map((dir) =>
	/^(google|meta)-/.test(dir) ? dir.replace('-', '/') : dir,
)

export type TestProject = {
	readonly dir: string
	readonly dispose: () => void
}

/**
 * A throwaway consumer project inside the repo (module resolution walks up to
 * the workspace's `@celados/tap-core` and `valibot`), with the given repo sites
 * installed under `node_modules/@celados/tap-site-*`.
 */
export function createProject(
	name: string,
	siteDirs: readonly string[] = SITE_DIRS,
): TestProject {
	const base = join(REPO_ROOT, 'packages/tap/.test-tmp')
	mkdirSync(base, { recursive: true })
	const dir = mkdtempSync(join(base, `${name}-`))
	mkdirSync(join(dir, 'node_modules/@celados'), { recursive: true })
	for (const site of siteDirs)
		symlinkSync(
			join(SITES_DIR, site),
			join(dir, 'node_modules/@celados', `tap-site-${site}`),
		)
	return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Type-checks `include` globs in `dir` with tsrs; returns diagnostics lines. */
export function typeCheck(dir: string, include: readonly string[]): string[] {
	writeFileSync(
		join(dir, 'tsconfig.json'),
		JSON.stringify({
			extends: relative(
				dir,
				join(REPO_ROOT, 'node_modules/@celados/harness/tsconfig/bun.json'),
			),
			include,
		}),
	)
	const run = Bun.spawnSync(
		[process.execPath, TSRS, '--noEmit', '-p', 'tsconfig.json'],
		{
			cwd: dir,
			stdout: 'pipe',
			stderr: 'pipe',
		},
	)
	const out = `${run.stdout.toString()}${run.stderr.toString()}`
	return out.split('\n').filter((line) => /error TS\d+/.test(line))
}
