// A discovery catalog over linked repo sites in a throwaway TAP_HOME, for
// tests that read `list` / `search` / `peek` output without a subprocess.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { TapPaths } from '../../src/paths.ts'

import { type CatalogStore, openCatalog } from '../../src/catalog.ts'
import { linkLocalSite } from '../../src/installed-sites.ts'

type LinkedCatalog = {
	readonly store: CatalogStore
	readonly paths: TapPaths
	readonly dispose: () => void
}

export function linkedCatalog(siteDirs: readonly string[]): LinkedCatalog {
	const home = mkdtempSync(join(tmpdir(), 'tap-catalog-'))
	const paths: TapPaths = {
		homeDir: home,
		configPath: join(home, 'tap.config.ts'),
		libsDir: join(home, 'libs'),
		cacheDir: join(home, 'cache'),
	}
	for (const dir of siteDirs) linkLocalSite(paths, dir)
	return {
		store: openCatalog(paths),
		paths,
		dispose: () => rmSync(home, { recursive: true, force: true }),
	}
}
