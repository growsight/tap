#!/usr/bin/env bun
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
	BASELINE_FILENAME,
	computeContractBaseline,
	diffContractBaseline,
	readContractBaseline,
	writeContractBaseline,
} from './baseline.ts'
import { assertSiteCatalog } from './catalog.ts'
import { computeSiteInputHash, ensureSiteBuilt } from './ensure.ts'
import { generateSiteFromDir } from './runner.ts'

const rawArgs = process.argv.slice(2)
const checkMode = rawArgs.includes('--check')
const ensureMode = rawArgs.includes('--ensure')
const updateBaselineMode = rawArgs.includes('--update-baseline')
const quietMode = rawArgs.includes('--quiet')
const args = rawArgs.filter((a) => !a.startsWith('--'))
const sitesRoot = resolve(import.meta.dir, '../../../sites')

function resolveTargetDirs(inputArgs: readonly string[]): string[] {
	if (inputArgs.length === 0) {
		return readdirSync(sitesRoot, { withFileTypes: true })
			.filter(
				(d) =>
					d.isDirectory() && existsSync(join(sitesRoot, d.name, 'site.ts')),
			)
			.map((d) => join(sitesRoot, d.name))
			.sort()
	}
	return inputArgs.map((arg) => {
		const direct = resolve(process.cwd(), arg)
		if (existsSync(join(direct, 'site.ts'))) return direct
		return resolve(sitesRoot, arg)
	})
}

const targets = resolveTargetDirs(args)

if (ensureMode) {
	let rebuiltCount = 0
	for (const dir of targets) {
		const res = await ensureSiteBuilt(dir, { quiet: true })
		if (res.rebuilt && res.generated) {
			rebuiltCount++
			if (!quietMode) {
				console.log(
					`Built ${res.generated.lib}: ${res.generated.operationsCount} ops (${res.generated.readCount} read, ${res.generated.writeCount} write)`,
				)
			}
		}
	}
	if (!quietMode && rebuiltCount === 0 && targets.length > 1) {
		console.log(`All ${targets.length} sites up to date.`)
	}
	process.exit(0)
}

let drifted = false
const generated = new Map<string, string>()

for (const dir of targets) {
	const inputHash = computeSiteInputHash(dir)
	const ensured = await ensureSiteBuilt(dir, {
		force: true,
		quiet: checkMode || quietMode,
	})
	const result =
		ensured.generated ??
		(await generateSiteFromDir(dir, {
			inputHash,
			quiet: checkMode || quietMode,
		}))
	generated.set(dir, result.lib)
	const baseline = computeContractBaseline(result.contract, result.manifest)

	if (updateBaselineMode) {
		writeContractBaseline(dir, baseline)
		console.log(
			`Updated baseline ${result.lib}: ${baseline.operationsCount} ops (${baseline.readCount} read, ${baseline.writeCount} write)`,
		)
		continue
	}

	if (checkMode) {
		// 1. Repeat-build determinism check: a second clean compile into a fresh
		// staging parent must yield the exact same manifest contentHash.
		const verifyOut = mkdtempSync(join(tmpdir(), 'tap-codegen-verify-'))
		try {
			const second = await generateSiteFromDir(dir, {
				outDir: verifyOut,
				inputHash,
				quiet: true,
			})
			if (second.manifest.contentHash !== result.manifest.contentHash) {
				drifted = true
				console.error(
					`NON-DETERMINISTIC BUILD in ${result.lib}: hash1=${result.manifest.contentHash} hash2=${second.manifest.contentHash}`,
				)
			}
		} finally {
			rmSync(verifyOut, { recursive: true, force: true })
		}

		// 2. Semantic contract baseline check: zero drift against checked-in baseline.
		const expected = readContractBaseline(dir)
		if (!expected) {
			drifted = true
			console.error(
				`MISSING BASELINE for ${result.lib}: ${join(dir, BASELINE_FILENAME)}`,
			)
			continue
		}
		const diffs = diffContractBaseline(expected, baseline)
		if (diffs.length > 0) {
			drifted = true
			console.error(
				`BASELINE DRIFT in ${result.lib} (${diffs.length} differences):`,
			)
			for (const line of diffs.slice(0, 15)) console.error(`  ${line}`)
			if (diffs.length > 15) console.error(`  ... (+${diffs.length - 15} more)`)
		} else {
			console.log(
				`OK ${result.lib}: ${baseline.operationsCount} ops (${baseline.readCount} read, ${baseline.writeCount} write) hash=${result.manifest.contentHash?.slice(0, 12)}`,
			)
		}
		continue
	}

	console.log(
		`Generated ${result.lib}: ${result.operationsCount} ops (${result.readCount} read, ${result.writeCount} write) across ${result.domainsCount} domains.`,
	)
}

if (args.length === 0) assertSiteCatalog(sitesRoot, generated)

if (drifted) {
	console.error(
		'Contract baseline drift or non-determinism detected. Run `bun run codegen:baseline` if intentional.',
	)
	process.exit(1)
}
