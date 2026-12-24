import { ignore, withHarness } from '@celados/harness'
import { defineConfig } from 'vite-plus'

// Lint, format and staged checks: `harness @skill` explains the presets
// (solid, convex, react, ...), rules({ ..., reason }) and ignore().
export default defineConfig(
	withHarness(
		{},
		ignore({
			lint: ['sites/*/gen/**'],
			fmt: ['sites/*/gen/**', 'sites/*/contract-baseline.json'],
		}),
	),
)
