// Oracle 3 (P-0007 §6.1): the three ways tap can judge a params object must
// agree on every operation of every site.
//
//   compact  — `validateWithCompactPlan` over the site's exec catalog (the CLI/REPL path)
//   valibot  — the `*ParamsSchema` consts `tap-sdk generate` emits (the SDK path)
//   tsrs     — the `*Params` types emitted next to them (the editor path),
//              and the `Params` declarations `renderTs` shows (`tap peek`)
//
// One full-catalog projection (`<lib>/**` for all 12 sites) is generated into a
// throwaway project; the corpus (valid, missing, wrong-type, typo, unknown-key,
// bad-discriminator samples) covers recursive SCCs, Meta `fieldNarrowing`,
// BinaryInput, strict/loose objects (top-level and nested), unions and
// nullables. `renderTs` declarations compile under both hosts: the SDK's
// (`TapFile` is the bytes `BinaryInput` takes) and the REPL guest's
// (`TapFile` from `tap.d.ts`).
import {
	decodeExecuteCatalog,
	type CompactExecuteCatalog,
	type StandardSchemaV1,
	validateWithCompactPlan,
	validateWithStandardSchema,
} from '@celados/tap-core'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import {
	captureValidation,
	outcomeDifference,
	paramsCorpus,
} from '../../core/test/support/validator-corpus.ts'
import { generateTapSdk } from '../src/codegen/index.ts'
import {
	ALL_LIBS,
	createProject,
	REPO_ROOT,
	SITE_DIRS,
	SITES_DIR,
	typeCheck,
	type TestProject,
} from './support/project.ts'

type SiteDiscovery = {
	renderTs: (
		ref: string,
		options: { depth: number; budgetBytes: number },
	) => { text: string }
	views: () => { schemas: () => Iterable<{ ref: string }> }
}

const UNBOUNDED = { depth: 0, budgetBytes: Number.MAX_SAFE_INTEGER }
const TAP_D_TS = join(REPO_ROOT, 'packages/cli/src/docs/tap.d.ts')

type SiteCorpus = {
	readonly lib: string
	readonly file: string
	readonly source: string
	readonly module: Record<string, unknown>
}

/** `"<op id>": <const>` entries of the generated `createClient` schema map. */
function schemaConsts(source: string): Map<string, string> {
	const block = source.slice(source.indexOf('\t\t\tschemas: {'))
	return new Map(
		[...block.matchAll(/^\t{4}("[^"\n]+"): (\w+),$/gm)].map((m) => [
			JSON.parse(m[1]!) as string,
			m[2]!,
		]),
	)
}

/** `<op id>` → its `*Params` type, read off the generated client methods. */
function paramsTypes(source: string): Map<string, string> {
	return new Map(
		[
			...source.matchAll(
				/\(params\??: (\w+)(?:<TFields>)?, options\?: SiteCallOptions\) => call\(("[^"\n]+")/g,
			),
		].map((m) => [JSON.parse(m[2]!) as string, m[1]!]),
	)
}

/** A one-line TS expression for a sample, or undefined when TS cannot spell it. */
function tsLiteral(value: unknown): string | undefined {
	if (value instanceof Uint8Array) return `new Uint8Array([${value.join(',')}])`
	if (typeof value === 'symbol' || typeof value === 'function') return undefined
	if (Array.isArray(value)) {
		const items = value.map(tsLiteral)
		return items.includes(undefined) ? undefined : `[${items.join(', ')}]`
	}
	if (value !== null && typeof value === 'object') {
		const entries: string[] = []
		for (const [key, inner] of Object.entries(value)) {
			if (inner === undefined) continue
			const lit = tsLiteral(inner)
			if (lit === undefined) return undefined
			entries.push(`${JSON.stringify(key)}: ${lit}`)
		}
		return `{ ${entries.join(', ')} }`
	}
	return JSON.stringify(value)
}

let project: TestProject
const discoveries = new Map<string, SiteDiscovery>()
const tsCasesByFile: {
	file: string
	line: number
	label: string
	compactOk: boolean
}[] = []
const sites: SiteCorpus[] = []

beforeAll(async () => {
	project = createProject('oracle-3')
	const result = await generateTapSdk({
		root: project.dir,
		config: {
			output: 'gen',
			targets: ALL_LIBS.map((lib) => `${lib}/**`),
			warnTypeThreshold: 1_000_000,
		},
	})
	for (const dir of SITE_DIRS)
		discoveries.set(
			dir,
			(await import(join(SITES_DIR, dir, 'gen/discovery.ts'))) as SiteDiscovery,
		)
	for (const site of result.sites) {
		const path = join(project.dir, site.file)
		sites.push({
			lib: site.site,
			file: site.file,
			source: readFileSync(path, 'utf8'),
			module: (await import(path)) as Record<string, unknown>,
		})
	}
}, 60_000)

afterAll(() => project.dispose())

describe('Oracle 3: compact interpreter × generated Valibot × tsrs', () => {
	test('all three agree on every operation of all 12 sites', () => {
		const mismatches: string[] = []
		const tsChecks: string[] = []
		const tsCases: { line: number; label: string; compactOk: boolean }[] = []
		let ops = 0
		let cases = 0

		for (const [index, dir] of SITE_DIRS.entries()) {
			const site = sites.find((s) => s.lib === ALL_LIBS[index])!
			const plan = decodeExecuteCatalog(
				JSON.parse(
					readFileSync(join(SITES_DIR, dir, 'gen/exec-catalog.json'), 'utf8'),
				) as CompactExecuteCatalog,
			)
			const consts = schemaConsts(site.source)
			const types = paramsTypes(site.source)
			const header = `import type * as S from './${site.file}'`
			const lines = [header]
			// renderTs: every named declaration once, then each op's `Params`
			// in its own namespace beside its cases.
			const discovery = discoveries.get(dir)!
			const declarations = [...discovery.views().schemas()].map((row) =>
				discovery
					.renderTs(row.ref, UNBOUNDED)
					.text.replace(/^type /gm, 'export type '),
			)
			writeFileSync(
				join(project.dir, `rt-guest-${basename(site.file)}`),
				`export {}\n${declarations.join('\n')}\n`,
			)
			const rtLines = [
				'export {}',
				'type TapFile = Blob | Uint8Array | ArrayBuffer',
				...declarations.flatMap((text) => text.split('\n')),
			]
			const rtFile = `rt-cases-${basename(site.file)}`

			for (const op of plan.operations) {
				ops++
				const schema = site.module[consts.get(op.def.id) ?? ''] as
					| StandardSchemaV1
					| undefined
				const typeName = types.get(op.def.id)
				if (!schema || !typeName) {
					mismatches.push(`${op.def.id}: missing from the generated SDK`)
					continue
				}
				rtLines.push(
					`namespace op${ops} {`,
					...discovery
						.renderTs(`${op.def.id}#params`, UNBOUNDED)
						.text.split('\n'),
				)
				for (const { label, sample } of paramsCorpus(
					op.paramsValidator,
					plan.validators,
				)) {
					cases++
					const compact = captureValidation(() =>
						validateWithCompactPlan(
							op.def,
							op.paramsValidator,
							plan.validators,
							sample,
						),
					)
					const valibot = captureValidation(() =>
						validateWithStandardSchema(op.def, schema, sample),
					)
					const diff = outcomeDifference(compact, valibot)
					if (diff) mismatches.push(`${op.def.id} [${label}] valibot: ${diff}`)

					const lit = tsLiteral(sample)
					if (lit === undefined) continue
					lines.push(`export const c${lines.length}: S.${typeName} = ${lit}`)
					tsCases.push({
						line: lines.length,
						label: `${site.file}:${lines.length} ${op.def.id} [${label}]`,
						compactOk: compact.ok,
					})
					rtLines.push(`export const c${rtLines.length}: Params = ${lit}`)
					tsCasesByFile.push({
						file: rtFile,
						line: rtLines.length,
						label: `${rtFile}:${rtLines.length} ${op.def.id} [${label}] renderTs`,
						compactOk: compact.ok,
					})
				}
				rtLines.push('}')
			}
			writeFileSync(join(project.dir, rtFile), `${rtLines.join('\n')}\n`)
			tsChecks.push(rtFile, `rt-guest-${basename(site.file)}`)
			const casesFile = `cases-${basename(site.file)}`
			writeFileSync(join(project.dir, casesFile), `${lines.join('\n')}\n`)
			tsChecks.push(casesFile)
			for (const c of tsCases.splice(0))
				tsCasesByFile.push({ ...c, file: casesFile })
		}

		// tsrs: a case line errors exactly when the compact interpreter rejects it.
		const errors = typeCheck(project.dir, ['gen/**/*', TAP_D_TS, ...tsChecks])
		const errorLines = new Set<string>()
		const unexpected: string[] = []
		for (const error of errors) {
			const at = /^((?:rt-)?cases-[^(]+)\((\d+),\d+\)/.exec(error)
			if (at) errorLines.add(`${at[1]}:${at[2]}`)
			else unexpected.push(error)
		}
		for (const c of tsCasesByFile) {
			const tsOk = !errorLines.has(`${c.file}:${c.line}`)
			if (tsOk !== c.compactOk)
				mismatches.push(
					`${c.label} tsrs: accepts=${tsOk} compact=${c.compactOk}`,
				)
		}

		expect(unexpected).toEqual([])
		expect(mismatches.slice(0, 30)).toEqual([])
		expect(ops).toBe(7670)
		expect(cases).toBeGreaterThan(30_000)
		// Both verdicts are exercised on the type side, not just acceptance.
		const rejected = tsCasesByFile.filter((c) => !c.compactOk).length
		expect(rejected).toBeGreaterThan(30_000)
		expect(tsCasesByFile.length - rejected).toBeGreaterThan(10_000)
	}, 120_000)
})
