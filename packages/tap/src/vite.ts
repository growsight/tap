// `@celados/tap/vite`: generate the SDK at `buildStart` and again when
// `tap.sdk.ts` changes. Unchanged output is never rewritten, so the files it
// writes cannot retrigger the dev server.
import { resolve } from 'node:path'

import { CONFIG_FILES, type TapSdkConfig } from './codegen/config.ts'
import { generateTapSdk } from './codegen/generate.ts'

type Logger = { info(message: string): void; warn(message: string): void }
type DevServer = {
	watcher: {
		add(path: string): void
		on(event: 'change', fn: (file: string) => void): void
	}
	config: { logger: Logger }
}
type PluginContext = { warn(message: string): void }

export type TapVitePlugin = {
	name: string
	configResolved(config: { root: string; logger: Logger }): void
	buildStart(this: PluginContext): Promise<void>
	configureServer(server: DevServer): void
}

/** Inline config, or none to read `tap.sdk.ts` from the Vite root. */
export function tap(config?: TapSdkConfig): TapVitePlugin {
	let root = process.cwd()
	let logger: Logger | undefined
	const run = async (warn: (message: string) => void) => {
		const result = await generateTapSdk({ root, ...(config ? { config } : {}) })
		for (const notice of result.notices) warn(`[tap] ${notice}`)
		const written = result.sites.filter((site) => site.changed)
		if (written.length > 0 || result.removed.length > 0)
			logger?.info(
				`[tap] ${result.output}: wrote ${written.map((site) => site.file).join(', ') || 'nothing'}${result.removed.length ? `, removed ${result.removed.join(', ')}` : ''}`,
			)
	}
	return {
		name: 'celados:tap-sdk',
		configResolved(resolved) {
			root = resolved.root
			logger = resolved.logger
		},
		async buildStart() {
			await run((message) => this.warn(message))
		},
		configureServer(server) {
			if (config) return
			const files = CONFIG_FILES.map((name) => resolve(root, name))
			for (const file of files) server.watcher.add(file)
			server.watcher.on('change', (file) => {
				if (!files.includes(resolve(file))) return
				run((message) => server.config.logger.warn(message)).catch(
					(error: unknown) =>
						server.config.logger.warn(
							`[tap] ${error instanceof Error ? error.message : String(error)}`,
						),
				)
			})
		},
	}
}
