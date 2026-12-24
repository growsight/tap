// The monorepo's site catalog: every site name partitions the operation
// paths, so none may repeat or prefix another, and each OperationRef
// resolves to exactly one site.
import { assertPrefixFreeSites } from '@celados/tap-core'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * Checks every site under `sitesRoot`, also when only some were
 * regenerated: `generated` (site dir → lib) overrides that dir's committed
 * manifest. Keyed by directory, so two dirs declaring one name both count.
 */
export function assertSiteCatalog(
	sitesRoot: string,
	generated: ReadonlyMap<string, string>,
): void {
	const libs = new Map<string, string>()
	for (const entry of readdirSync(sitesRoot, { withFileTypes: true })) {
		const manifest = join(sitesRoot, entry.name, 'gen', 'manifest.json')
		if (!entry.isDirectory() || !existsSync(manifest)) continue
		libs.set(
			resolve(sitesRoot, entry.name),
			(JSON.parse(readFileSync(manifest, 'utf8')) as { lib: string }).lib,
		)
	}
	for (const [dir, lib] of generated) libs.set(resolve(dir), lib)
	assertPrefixFreeSites([...libs.values()])
}
