import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Where REPL sessions live: under TAP_HOME, one directory per effective
 * `tap.config.ts` (`TAP_CONFIG`), so sessions of different configs never
 * meet. Mirrors `resolveTapPaths` without loading it: `--help` and `@doc.*`
 * stay free of tap's modules.
 */
export function replStateDir(): string {
	const home = resolve(process.env['TAP_HOME'] || join(homedir(), '.tap'))
	const env = process.env['TAP_CONFIG']?.trim()
	const config = resolve(
		(env && !env.endsWith('.json') && env) || join(home, 'tap.config.ts'),
	)
	const partition = createHash('sha256').update(config).digest('hex')
	return join(home, 'repls', partition.slice(0, 12))
}
