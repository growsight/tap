import { TapError } from '@celados/tap-core'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export type TapPaths = {
	homeDir: string
	/** The active `tap.config.ts`: `TAP_CONFIG`, else `$TAP_HOME/tap.config.ts`. */
	configPath: string
	libsDir: string
	/** Rebuildable output (catalog snapshots, viewport spills); never holds secrets. */
	cacheDir: string
}

const DEFAULT_MAX_CALLS = 50
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024

function parseEnvInt(
	name: string,
	fallback: number,
	min: number,
	max: number,
): number {
	const raw = process.env[name]?.trim()
	if (!raw) return fallback
	const parsed = Number(raw)
	if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
		throw new TapError({
			kind: 'InvalidParams',
			message: `Invalid ${name}="${raw}". Expected an integer between ${min} and ${max}.`,
		})
	}
	return parsed
}

export function resolveEnvGuardrails(): {
	maxCalls: number
	timeoutMs: number
	maxSnapshotBytes: number
	maxOutputBytes: number
} {
	return {
		maxCalls: parseEnvInt('TAP_MAX_CALLS', DEFAULT_MAX_CALLS, 1, 10_000),
		timeoutMs: parseEnvInt('TAP_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 100, 600_000),
		maxSnapshotBytes: parseEnvInt(
			'TAP_MAX_SNAPSHOT_BYTES',
			DEFAULT_MAX_SNAPSHOT_BYTES,
			1_024,
			256 * 1024 * 1024,
		),
		maxOutputBytes: parseEnvInt(
			'TAP_MAX_OUTPUT_BYTES',
			DEFAULT_MAX_OUTPUT_BYTES,
			1_024,
			256 * 1024 * 1024,
		),
	}
}

export function resolveTapPaths(): TapPaths {
	const homeDir = resolve(process.env['TAP_HOME'] || join(homedir(), '.tap'))
	const envConfig = process.env['TAP_CONFIG']?.trim()
	const configPath = resolve(envConfig || join(homeDir, 'tap.config.ts'))
	const envCache = process.env['TAP_CACHE_DIR']?.trim()
	return {
		homeDir,
		configPath,
		libsDir: join(homeDir, 'libs'),
		cacheDir: resolve(
			envCache ||
				(process.env['TAP_HOME']
					? join(homeDir, 'cache')
					: join(
							process.env['XDG_CACHE_HOME'] || join(homedir(), '.cache'),
							'tap',
						)),
		),
	}
}
