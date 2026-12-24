import { DISCOVERY_ABI_VERSION, EXECUTE_ABI_VERSION } from '@celados/tap-core'
import { afterEach, describe, expect, test } from 'bun:test'
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { siteInstalledHint } from '../src/commands/site.ts'
import { builtTap, SITES, tap } from './support/tap.ts'

describe('site hints', () => {
	test('an installed site points at tap.config.ts, never at account commands', () => {
		const lines = siteInstalledHint('google/ads', 'google', [
			'serviceAccount',
			'developerToken',
		]).filter(Boolean)
		expect(lines).toEqual([
			'Browse domains, pins and options: tap list google/ads',
			"Mount it in a project of tap.config.ts: google.ads(google.account({ serviceAccount: 'latch://<item>#<field>', developerToken: 'latch://<item>#<field>' })); the config API: tap @doc.peek 'config.d.ts'",
			'Verify: tap project.check "{ probe: true }"',
		])
		// A site without required credentials mounts with no account.
		expect(siteInstalledHint('pagespeed', 'pagespeed', [])[1]).toContain(
			'pagespeed()',
		)
		expect(lines.join('\n')).not.toMatch(/account\.set|context\./)
	})
})

describe('site incremental ABI upgrade', () => {
	const tempDirs: string[] = []

	afterEach(() => {
		for (const dir of tempDirs.splice(0))
			rmSync(dir, { recursive: true, force: true })
	})

	test('site.link and site.remove succeed while other registered sites still have an older ABI', async () => {
		const workDir = mkdtempSync(join(tmpdir(), 'tap-site-abi-'))
		tempDirs.push(workDir)
		const tapHome = join(workDir, '.tap')
		const env = { TAP_HOME: tapHome, TAP_CONFIG: undefined }

		// Create a starter config + .types/config.d.ts before upgrading sites.
		const init = await tap(['project.init'], { cwd: workDir, env })
		expect(init.exitCode, init.stdout + init.stderr).toBe(0)

		// Seed registry.json with a legacy ABI-1 site (simulating a machine
		// upgrading installed sites one by one across an ABI bump).
		const oldSiteDir = join(workDir, 'legacy-abi-site')
		mkdirSync(join(oldSiteDir, 'gen'), { recursive: true })
		writeFileSync(
			join(oldSiteDir, 'gen', 'manifest.json'),
			JSON.stringify({
				schemaVersion: 1,
				lib: 'acme/legacy',
				provider: 'acme',
				version: '0.1.0',
				description: 'Legacy ABI site',
				baseUrl: 'https://api.acme.example',
				authName: 'bearer',
				readme: 'README.md',
				allowedOrigins: ['https://api.acme.example'],
				requiredCredentials: ['apiKey'],
				domains: [],
				discoveryAbiVersion: DISCOVERY_ABI_VERSION - 1,
				executeAbiVersion: EXECUTE_ABI_VERSION - 1,
			}),
		)
		mkdirSync(join(tapHome, 'libs'), { recursive: true })
		writeFileSync(
			join(tapHome, 'libs', 'registry.json'),
			JSON.stringify({
				version: 1,
				sites: {
					'acme/legacy': { packageDir: oldSiteDir, source: 'install' },
				},
			}),
		)

		// Linking a compatible site succeeds despite acme/legacy still using an old ABI.
		const linked = await tap(['site.link', join(SITES, 'ahrefs')], {
			cwd: workDir,
			env,
		})
		expect(linked.exitCode, linked.stdout + linked.stderr).toBe(0)
		expect(linked.body.$tap?.notices?.join('\n')).toContain('acme/legacy')
		expect(linked.body.$tap?.notices?.join('\n')).toContain(
			'tap site.install acme/legacy',
		)

		// .types/config.d.ts refreshed with compatible sites only (excludes acme/legacy).
		const typesDts = readFileSync(
			join(tapHome, '.types', 'config.d.ts'),
			'utf8',
		)
		expect(typesDts).toContain('export declare const ahrefs:')
		expect(typesDts).not.toContain('export declare const acme:')

		// Removing a site also succeeds while an incompatible site remains registered.
		const removed = await tap(['site.remove', 'ahrefs'], { cwd: workDir, env })
		expect(removed.exitCode, removed.stdout + removed.stderr).toBe(0)
		expect(removed.body.$tap?.notices?.join('\n')).toContain('acme/legacy')
	})
})

describe('repl hints', () => {
	test('the exec example is a runnable multi-line heredoc', async () => {
		const help = await builtTap(['repl.exec', '--help'])
		expect(help.exitCode).toBe(0)
		expect(help.stdout).toContain(
			"tap repl.exec --id rep_0123456789ab --code - <<'EOF'\nconst previous = _\n{ previous }\nEOF",
		)
	})
})
