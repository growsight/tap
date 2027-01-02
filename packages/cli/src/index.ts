import { defineArgc } from '@celados/argc'
import { createRepl } from '@celados/argc-repl'

import packageJson from '../package.json' with { type: 'json' }
import { replStateDir } from './repl/state-dir.ts'

// The whole tap CLI in one declaration. Agents plan with `list` / `search` /
// `peek` and `project.*`, then work in a REPL session with three globals:
// `call`, `file` and the frozen project `tap`. Every group and the REPL host
// load lazily: `--help`, `@doc.*` and `repl.{create,list,close}` load no
// site, config or engine.
export default defineArgc({
	name: 'tap',
	version: packageJson.version,
	description:
		'Agent-native managed API REPL over ads, analytics and SEO sites with credential isolation',
	summary: `Credentials never reach you: a project (tap.config.ts) mounts sites with their accounts and pins, and every call goes through tap.

1. Find the API: \`tap list\` → \`tap list ahrefs\` (directories, CSV), or \`tap search 'domain rating'\` / \`tap search 'ahrefs/**/*rating*'\`; a row's \`path\` is what you call. Then \`tap peek ahrefs/siteExplorer/domainRating\` for its params and response.
2. Pick a project: \`tap project.list "{ q: '<site, resource or team>' }"\`.
3. Run a one-shot query (a single pinned value fills its param, so leave it out):

\`\`\`sh
tap repl --project acme/store --code - <<'JS'
const rows = await call('google/searchconsole/searchAnalytics/query', { startDate: '2026-12-01', endDate: '2026-12-07', dimensions: ['query'] })
await file('out/queries.json').write(rows)
{ rows: rows.rows.length }
JS
\`\`\`

For multi-turn work that keeps variables across runs, start a session with \`tap repl.create\` and run turns with \`tap repl.exec --id <id>\`.

A turn that works prints only its result; \`$tap.effects\` lists billable reads, upstream writes and file writes when it failed or one did not apply. Never resend an \`unknown\` one before reading remote state. Read \`guide.md\` before your first session, \`tap.d.ts\` for \`call\` / \`file\` / \`tap\`, \`config.d.ts\` to write tap.config.ts, and \`sites.md\` before uploads, downloads or \`call.raw\`.`,
	docs: ['./docs/*.md', './docs/*.d.ts'],
	commands: {
		repl: createRepl({
			guestDescription:
				'Run JavaScript with call(path, params?, options?), file(path) and the frozen session project tap.',
			sessions: true,
			local: {
				// Per invocation: TAP_HOME / TAP_CONFIG pick the session directory.
				get dir() {
					return replStateDir()
				},
			},
			controls: () => import('./repl/controls.ts'),
			host: () => import('./repl/host.ts'),
			modules: {},
		}),
		list: () => import('./commands/list.ts'),
		search: () => import('./commands/search.ts'),
		peek: () => import('./commands/peek.ts'),
		query: () => import('./commands/query.ts'),
		site: () => import('./commands/site.ts'),
		sdk: () => import('./commands/sdk.ts'),
		project: () => import('./commands/project.ts'),
	},
})
