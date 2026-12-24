// Story 9 (P-0007 §5): projecting picked operations into an app — missing
// site packages, drifted targets, the size notice, type-level use of the
// schemas, a composite task's private steps, Vite idempotence and orphans,
// `--check`, and a Worker bundle that carries no catalog.
import { isTapError } from '@celados/tap-core'
import { afterEach, describe, expect, test } from 'bun:test'
import {
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import * as v from 'valibot'

import { generateTapSdk, TapSdkError } from '../src/codegen/index.ts'
import { tap } from '../src/vite.ts'
import {
	createProject,
	REPO_ROOT,
	type TestProject,
	typeCheck,
} from './support/project.ts'

const projects: TestProject[] = []
afterEach(() => {
	for (const project of projects.splice(0)) project.dispose()
})

function project(name: string, sites?: readonly string[]): TestProject {
	const created = createProject(name, sites)
	projects.push(created)
	return created
}

async function failure(run: () => Promise<unknown>): Promise<TapSdkError> {
	try {
		await run()
	} catch (error) {
		if (error instanceof TapSdkError) return error
		throw error
	}
	throw new Error('expected a TapSdkError')
}

const TAP_SDK_CLI = join(REPO_ROOT, 'packages/tap/src/cli.ts')

describe('tap-sdk generate', () => {
	test('9a: a target whose site package is not installed fails closed with the bun add line', async () => {
		const { dir } = project('missing', ['bing'])
		const error = await failure(() =>
			generateTapSdk({
				root: dir,
				config: { output: 'gen', targets: ['posthog/alerts/create'] },
			}),
		)
		expect(error.code).toBe('MISSING_SITE_PACKAGE')
		expect(error.hint).toBe('bun add @celados/tap-site-posthog')
		expect(existsSync(join(dir, 'gen'))).toBe(false)
	})

	test('9b: a misspelt path or an empty glob is TARGET_NOT_FOUND with the nearest path', async () => {
		const { dir } = project('drift', ['posthog'])
		const typo = await failure(() =>
			generateTapSdk({
				root: dir,
				config: { output: 'gen', targets: ['posthog/alerts/creat'] },
			}),
		)
		expect(typo.code).toBe('TARGET_NOT_FOUND')
		expect(typo.data).toMatchObject({ didYouMean: 'posthog/alerts/create' })
		expect(typo.hint).toContain("tap search 'posthog/alerts/*'")

		const glob = await failure(() =>
			generateTapSdk({
				root: dir,
				config: { output: 'gen', targets: ['posthog/legacy/*'] },
			}),
		)
		expect(glob.code).toBe('TARGET_NOT_FOUND')
		expect(existsSync(join(dir, 'gen'))).toBe(false)
	})

	test('9c: a wide closure still generates, with a size notice and params-only schemas', async () => {
		const { dir } = project('wide', ['posthog'])
		const result = await generateTapSdk({
			root: dir,
			config: { output: 'gen', targets: ['posthog/query/create'] },
		})
		expect(result.notices).toEqual([
			expect.stringMatching(
				/^posthog\/query\/create pulls \d{3,} named types; verify the bundle budget \(warnTypeThreshold: 100\)\.$/,
			),
		])
		const source = readFileSync(join(dir, 'gen/posthog.ts'), 'utf8')
		expect(source).toContain('export const queryCreateParamsSchema = ')
		expect(source).not.toContain('export const queryCreateResponseSchema')
	})

	test('the schemas type-check as plain Valibot: v.pick, InferInput and recursive members', async () => {
		const { dir } = project('types', ['posthog', 'hubspot'])
		await generateTapSdk({
			root: dir,
			config: {
				output: 'gen',
				targets: [
					'posthog/alerts/create',
					{ path: 'posthog/alerts/list', responseSchema: true },
					'hubspot/lists/putUpdateListFilters',
				],
			},
		})
		const source = readFileSync(join(dir, 'gen/posthog.ts'), 'utf8')
		// Non-recursive consts keep their exact object schema type.
		expect(source).toMatch(
			/export const alertsCreateParamsSchema = v\.strictObject\(/,
		)
		expect(source).toContain('export const alertsListResponseSchema = ')
		expect(readFileSync(join(dir, 'gen/hubspot.ts'), 'utf8')).toMatch(
			/: v\.GenericSchema<\w+> = /,
		)
		writeFileSync(
			join(dir, 'use.ts'),
			[
				"import * as v from 'valibot'",
				"import { posthog } from './gen/index.ts'",
				'const picked = v.pick(posthog.alertsCreateParamsSchema, ["insight", "name"])',
				'export const input: v.InferInput<typeof picked> = { insight: 1, name: "n" }',
				'export const params: posthog.AlertsCreateParams = v.parse(posthog.alertsCreateParamsSchema, {})',
				'export type Listed = v.InferOutput<typeof posthog.alertsListResponseSchema>',
				'// @ts-expect-error insight is a number',
				'export const wrong: v.InferInput<typeof picked> = { insight: "1" }',
			].join('\n'),
		)
		expect(typeCheck(dir, ['gen/**/*', 'use.ts'])).toEqual([])
	})

	test('a composite task carries its private steps and runs submit, poll, results', async () => {
		const { dir } = project('task', ['meta-graph'])
		const result = await generateTapSdk({
			root: dir,
			config: { output: 'gen', targets: ['meta/graph/tasks/insightsReport'] },
		})
		expect(result.sites).toEqual([
			expect.objectContaining({ site: 'meta/graph', operations: 1 }),
		])
		const { createClient } = (await import(join(dir, 'gen/meta-graph.ts'))) as {
			createClient: (options: unknown) => {
				tasks: { insightsReport: (params: unknown) => Promise<unknown> }
				adAccount?: unknown
			}
		}
		const urls: string[] = []
		let polls = 0
		const client = createClient({
			credentials: { accessToken: 'token', appSecret: 'secret' },
			fetch: async (input: string | URL | Request, init?: RequestInit) => {
				const url = new URL(input instanceof Request ? input.url : input)
				const method = init?.method ?? 'GET'
				urls.push(`${method} ${url.pathname}`)
				const json = (body: unknown) => Response.json(body)
				if (method === 'POST' && url.pathname === '/v27.0/act_1/insights')
					return json({ report_run_id: 'rr_1' })
				if (url.pathname === '/v27.0/rr_1')
					return json({
						id: 'rr_1',
						async_status: ++polls === 1 ? 'Job Running' : 'Job Completed',
						async_percent_completion: polls === 1 ? 50 : 100,
					})
				if (url.pathname === '/v27.0/rr_1/insights')
					return json({ data: [{ campaign_id: 'c1', spend: '1.00' }] })
				return json({ error: { message: 'unexpected' } })
			},
		})
		// The private steps back the task but are not methods of the client.
		expect(client.adAccount).toBeUndefined()
		expect(
			await client.tasks.insightsReport({
				adAccountId: 'act_1',
				level: 'campaign',
				fields: ['campaign_id', 'spend'],
			}),
		).toEqual({
			taskId: 'rr_1',
			result: {
				items: [{ campaign_id: 'c1', spend: '1.00' }],
				pages: 1,
				truncated: false,
			},
		})
		expect(urls).toEqual([
			'POST /v27.0/act_1/insights',
			'GET /v27.0/rr_1',
			'GET /v27.0/rr_1',
			'GET /v27.0/rr_1/insights',
		])

		// Params are checked locally against the generated schema.
		const invalid = await client.tasks
			.insightsReport({ adAccountId: 'act_1', levle: 'ad' })
			.catch((error: unknown) => error)
		expect(isTapError(invalid) && invalid.kind).toBe('InvalidParams')
		expect(urls).toHaveLength(4)
	}, 20_000)

	test('9d: the Vite plugin rewrites nothing when unchanged and removes only its own orphans', async () => {
		const { dir } = project('vite', ['bing', 'pagespeed'])
		const warnings: string[] = []
		const context = { warn: (message: string) => warnings.push(message) }
		const logger = { info: () => {}, warn: () => {} }
		const run = async (targets: string[]) => {
			const plugin = tap({ output: 'src/gen/tap', targets })
			plugin.configResolved({ root: dir, logger })
			await plugin.buildStart.call(context)
		}
		const out = join(dir, 'src/gen/tap')
		await run(['bing/getQueryStats', 'pagespeed/pagespeedapi/runpagespeed'])
		const bing = join(out, 'bing.ts')
		const stamp = statSync(bing).mtimeMs
		writeFileSync(join(out, 'helpers.ts'), 'export const mine = 1\n')

		await Bun.sleep(5)
		await run(['bing/getQueryStats', 'pagespeed/pagespeedapi/runpagespeed'])
		expect(statSync(bing).mtimeMs).toBe(stamp)

		await run(['bing/getQueryStats'])
		expect(existsSync(join(out, 'pagespeed.ts'))).toBe(false)
		expect(existsSync(join(out, 'helpers.ts'))).toBe(true)
		expect(readFileSync(join(out, 'index.ts'), 'utf8')).not.toContain(
			'pagespeed',
		)
		expect(warnings).toEqual([])
	})

	test('tap-sdk generate --check reports drift without writing, then passes once generated', async () => {
		const { dir } = project('check', ['bing'])
		writeFileSync(
			join(dir, 'tap.sdk.ts'),
			"export default { output: 'gen', targets: ['bing/getQueryStats'] }\n",
		)
		const cli = (...args: string[]) =>
			Bun.spawnSync([process.execPath, TAP_SDK_CLI, 'generate', ...args], {
				cwd: dir,
				stdout: 'pipe',
				stderr: 'pipe',
			})
		const stale = cli('--check')
		expect(stale.exitCode).toBe(1)
		expect(stale.stderr.toString()).toContain('SDK_DRIFT')
		expect(existsSync(join(dir, 'gen'))).toBe(false)

		const wrote = cli()
		expect(wrote.exitCode).toBe(0)
		expect(wrote.stdout.toString()).toMatch(/^wrote +gen\/bing\.ts/m)

		const fresh = cli('--check')
		expect(fresh.exitCode).toBe(0)
		expect(fresh.stdout.toString()).toMatch(/^ok +gen\/bing\.ts/m)
	})

	test('an 8-operation Worker bundle carries no catalog, summaries or other operations', async () => {
		const { dir } = project('worker', ['dataforseo'])
		const picked = [
			'dataforseo/serp/googleOrganicLiveAdvanced',
			'dataforseo/serp/googleOrganicLiveRegular',
			'dataforseo/keywordsData/googleAdsSearchVolumeLive',
			'dataforseo/keywordsData/googleAdsKeywordsForSiteLive',
			'dataforseo/backlinks/summaryLive',
			'dataforseo/backlinks/backlinksLive',
			'dataforseo/dataforseoLabs/googleRankedKeywordsLive',
			'dataforseo/appendix/userData',
		]
		const result = await generateTapSdk({
			root: dir,
			config: {
				output: 'src/gen/tap',
				targets: picked,
				warnTypeThreshold: 1000,
			},
		})
		expect(result.sites[0]?.operations).toBe(8)
		writeFileSync(
			join(dir, 'worker.ts'),
			[
				"import { TapUpstreamError } from '@celados/tap-core'",
				"import { dataforseo } from './src/gen/tap/index.ts'",
				'export default {',
				'\tasync fetch(_request: Request, env: { login: string; password: string }) {',
				'\t\tconst client = dataforseo.createClient({ credentials: env })',
				'\t\ttry {',
				'\t\t\treturn Response.json(await client.appendix.userData())',
				'\t\t} catch (error) {',
				'\t\t\tif (error instanceof TapUpstreamError) return new Response(null, { status: 502 })',
				'\t\t\tthrow error',
				'\t\t}',
				'\t},',
				'}',
			].join('\n'),
		)
		const build = Bun.spawnSync(
			[
				process.execPath,
				'build',
				'worker.ts',
				'--target=browser',
				'--minify',
				'--outfile=dist/worker.js',
			],
			{ cwd: dir, stdout: 'pipe', stderr: 'pipe' },
		)
		expect(build.stderr.toString()).toBe('')
		expect(build.exitCode).toBe(0)
		const bundle = readFileSync(join(dir, 'dist/worker.js'), 'utf8')
		expect(bundle).toContain('/v3/appendix/user_data')
		// No catalog, no discovery text, no unpicked operation.
		for (const absent of [
			'discovery-catalog',
			'exec-catalog',
			'renderTs',
			'Live SERP provides real-time data',
			'dataforseo/serp/bingOrganicLiveAdvanced',
			'/v3/serp/bing/organic/live/advanced',
		])
			expect(bundle).not.toContain(absent)
		expect(bundle.length).toBeLessThan(400_000)
	})

	test('a file in the output tap-sdk did not write is never overwritten', async () => {
		const { dir } = project('conflict', ['bing'])
		const handWritten = "export const mine = 'hand-written'\n"
		mkdirSync(join(dir, 'gen'))
		writeFileSync(join(dir, 'gen/index.ts'), handWritten)
		for (const check of [false, true]) {
			const error = await failure(() =>
				generateTapSdk({
					root: dir,
					check,
					config: { output: 'gen', targets: ['bing/getQueryStats'] },
				}),
			)
			expect(error.code).toBe('OUTPUT_CONFLICT')
			expect(error.data).toEqual({ files: ['gen/index.ts'] })
			expect(readFileSync(join(dir, 'gen/index.ts'), 'utf8')).toBe(handWritten)
			expect(existsSync(join(dir, 'gen/bing.ts'))).toBe(false)
		}
	})

	test('responseSchema: true on a composite task emits its response schema', async () => {
		const { dir } = project('task-response', ['meta-graph'])
		await generateTapSdk({
			root: dir,
			config: {
				output: 'gen',
				targets: [
					{ path: 'meta/graph/tasks/insightsReport', responseSchema: true },
				],
			},
		})
		const source = readFileSync(join(dir, 'gen/meta-graph.ts'), 'utf8')
		expect(source).toContain(
			'export const tasksInsightsReportResponseSchema = ',
		)
		const mod = (await import(join(dir, 'gen/meta-graph.ts'))) as Record<
			string,
			unknown
		>
		const schema = mod['tasksInsightsReportResponseSchema'] as v.GenericSchema
		const answer = {
			taskId: 'rr_1',
			result: { items: [], pages: 1, truncated: false },
		}
		expect(v.safeParse(schema, answer).success).toBe(true)
		expect(v.safeParse(schema, { taskId: 1 }).success).toBe(false)
		writeFileSync(
			join(dir, 'use.ts'),
			[
				"import type * as v from 'valibot'",
				"import { metaGraph } from './gen/index.ts'",
				'export const r: metaGraph.TasksInsightsReportResponse = {} as v.InferOutput<typeof metaGraph.tasksInsightsReportResponseSchema>',
			].join('\n'),
		)
		expect(typeCheck(dir, ['gen/**/*', 'use.ts'])).toEqual([])
	})

	test('a nested loose object keeps unknown keys in its type, as Valibot and the interpreter do', async () => {
		const { dir } = project('loose', ['google-analytics'])
		await generateTapSdk({
			root: dir,
			config: { output: 'gen', targets: ['google/analytics/data/runReport'] },
		})
		const sample = {
			property: 'x',
			dimensionFilter: { notExpression: { unexpected: 42 } },
		}
		const mod = (await import(join(dir, 'gen/google-analytics.ts'))) as Record<
			string,
			unknown
		>
		const parsed = v.parse(
			mod['dataRunReportParamsSchema'] as v.GenericSchema,
			sample,
		)
		expect(parsed).toEqual(sample)
		writeFileSync(
			join(dir, 'use.ts'),
			[
				"import { googleAnalytics } from './gen/index.ts'",
				`export const loose: googleAnalytics.DataRunReportParams = ${JSON.stringify(sample)}`,
				'// @ts-expect-error params themselves are strict',
				"export const strict: googleAnalytics.DataRunReportParams = { property: 'x', unexpected: 1 }",
			].join('\n'),
		)
		expect(typeCheck(dir, ['gen/**/*', 'use.ts'])).toEqual([])
	})
})
