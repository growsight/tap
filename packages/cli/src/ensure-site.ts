// Triggers `ensureSiteBuilt` for local development site checkouts (directories
// containing `site.ts`). Prebuilt/published site packages have no `site.ts` and
// are skipped without spawning anything.
import { TapError } from '@celados/tap-core'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

function findCodegenCli(siteDir: string): string | undefined {
	const viaNodeModules = join(
		siteDir,
		'node_modules/@celados/tap-codegen/src/cli.ts',
	)
	if (existsSync(viaNodeModules)) return viaNodeModules

	let cursor = siteDir
	for (;;) {
		const candidate = join(cursor, 'packages/codegen/src/cli.ts')
		if (existsSync(candidate)) return candidate
		const parent = dirname(cursor)
		if (parent === cursor) return undefined
		cursor = parent
	}
}

/**
 * Ensures a local site source checkout has fresh `gen/` artifacts before
 * `tap site.link` or `tap site.rebuild` reads its manifest/catalogs.
 */
export async function ensureDevSiteBuilt(packageDir: string): Promise<boolean> {
	const absDir = resolve(packageDir)
	if (!existsSync(join(absDir, 'site.ts'))) return false
	const cli = findCodegenCli(absDir)
	if (!cli) return false

	const proc = Bun.spawn(
		[process.execPath, cli, '--ensure', '--quiet', absDir],
		{
			cwd: absDir,
			env: { ...process.env, BUN_BE_BUN: '1' },
			stdout: 'pipe',
			stderr: 'pipe',
		},
	)
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	])
	if (code !== 0) {
		throw new TapError({
			kind: 'ExecutionError',
			message: `Failed to build local site "${absDir}": ${(stderr || stdout).trim() || `exit ${code}`}`,
			suggestions: ['Run `bun run codegen` in the tap repository to diagnose.'],
		})
	}
	return true
}
