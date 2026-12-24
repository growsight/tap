// `bun run build`: the agent-facing `tap` as one executable Bun bundle,
// dist/tap. Separate from the root vite.config.ts (lint/format) so checks
// never pay for the build. argc's plugin compiles src/docs, commands.md
// (including repl.*), and the REPL modules' `.d.ts` + bindings into the
// bundle; command groups and REPL modules stay lazily evaluated.
import { argc } from '@celados/argc/vite'
import { defineConfig, type Plugin } from 'vite-plus'

/**
 * Test-only (`TAP_BUILD_OUT=<dir>`, see test/support/tap.ts): each command
 * group, REPL module and heavy dependency prints `load:<name>` to stderr when
 * evaluated, so a test sees exactly what a run initializes.
 */
const traceDir = process.env['TAP_BUILD_OUT']
const TRACED = [
	/\/src\/((?:commands|repl)\/[\w-]+)\.ts$/,
	/\/src\/(installed-sites|catalog|catalog-db|config\/loader|fetch-host|fs-guard)\.ts$/,
	/\/node_modules\/(psychoscript|acorn)\/.*\.[mc]?js$/,
]

function traceLoads(): Plugin {
	return {
		name: 'tap:trace-loads',
		transform(code, id) {
			const path = id.split('?')[0]!
			const hit = TRACED.map((pattern) => pattern.exec(path)).find(Boolean)
			if (!hit) return null
			return {
				code: `process.stderr.write('load:${hit[1]}\\n');\n${code}`,
				map: null,
			}
		},
	}
}

export default defineConfig({
	plugins: [
		argc({ entry: 'src/index.ts', target: 'node' }),
		...(traceDir ? [traceLoads()] : []),
	],
	ssr: { noExternal: true },
	build: {
		ssr: 'src/main.ts',
		outDir: traceDir ?? 'dist',
		emptyOutDir: false,
		minify: true,
		rolldownOptions: {
			// bun:sqlite (config.ts): tap runs on Bun.
			external: [/^bun:/],
			output: { entryFileNames: 'tap', codeSplitting: false },
		},
	},
})
