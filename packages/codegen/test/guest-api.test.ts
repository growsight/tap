// Contract: every site's authored docs (`README.md` and `notes/*.md`) teach
// the REPL's guest API as it is (P-0007): operations are `call('<ref>', params)`,
// raw routes `call.raw('<site>', path)`, scope `tap.scopes['<site>']`, files
// `file(path)` — never the removed `tap.<site>.*` tree or its `$` helpers.
import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const SITES = resolve(import.meta.dir, '../../../sites')
const sites = readdirSync(SITES)
	.filter((name) => existsSync(join(SITES, name, 'site.ts')))
	.sort()

function docs(site: string): { file: string; text: string }[] {
	const dir = join(SITES, site)
	const files = ['README.md']
	if (existsSync(join(dir, 'notes')))
		files.push(...readdirSync(join(dir, 'notes')).map((f) => `notes/${f}`))
	return files
		.filter((f) => existsSync(join(dir, f)))
		.map((file) => ({ file, text: readFileSync(join(dir, file), 'utf8') }))
}

/** Guest code the REPL no longer runs, with what replaced it. */
const STALE: [RegExp, string][] = [
	[
		/\btap\.(?!pins\b|project\b|scopes\b|sites\b|readOnly\b|id\b|description\b|config\.ts\b)[a-z]+\.\w/,
		'tap.<site>.*',
	],
	[/\btap\.files?\b/, 'tap.files'],
	[/\btap\.fs\b/, 'tap.fs'],
	[/\$saveTo\b/, '$saveTo'],
	[/\bsaveTo\b/, 'saveTo'],
	[/\$scope\b/, '$scope'],
	[/\$fetch\(/, '$fetch('],
	[/\$paginate\(/, '$paginate('],
	[/\$asyncTasks\b/, '$asyncTasks'],
]

describe('guest API in site docs', () => {
	test('checks every site checkout in sites/', () => {
		expect(sites.length).toBeGreaterThanOrEqual(12)
	})

	for (const site of sites)
		test(`${site}: call(ref), call.raw, tap.scopes and file() only`, () => {
			const stale: string[] = []
			for (const { file, text } of docs(site))
				for (const [pattern, name] of STALE)
					if (pattern.test(text)) stale.push(`${file}: ${name}`)
			expect(stale).toEqual([])
		})
})
