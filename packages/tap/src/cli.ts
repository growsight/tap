#!/usr/bin/env node
// `tap-sdk generate [--config <path>] [--check]`: the SDK projection for
// builds without the `tap` CLI (Workers Builds, CI). Runs on Node or Bun.
import { TapSdkError } from './codegen/config.ts'
import { generateTapSdk } from './codegen/generate.ts'

const USAGE = 'Usage: tap-sdk generate [--config <path>] [--check]'

async function main(argv: readonly string[]): Promise<number> {
	const [command, ...rest] = argv
	if (command === '--help' || command === '-h' || command === undefined) {
		console.log(
			`${USAGE}\n\nReads tap.sdk.ts (or --config) and writes its output directory; --check fails when the files are out of date.`,
		)
		return command === undefined ? 1 : 0
	}
	if (command !== 'generate') {
		console.error(`Unknown command "${command}". ${USAGE}`)
		return 1
	}
	let configPath: string | undefined
	let check = false
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!
		if (arg === '--check') check = true
		else if (arg === '--config' && rest[i + 1]) configPath = rest[++i]
		else if (arg.startsWith('--config='))
			configPath = arg.slice('--config='.length)
		else {
			console.error(`Unknown argument "${arg}". ${USAGE}`)
			return 1
		}
	}
	try {
		const result = await generateTapSdk({
			...(configPath ? { configPath } : {}),
			check,
		})
		for (const site of result.sites)
			console.log(
				`${site.changed ? (check ? 'stale' : 'wrote') : 'ok   '} ${site.file} (${site.operations} operations, ${site.schemas} schemas)`,
			)
		for (const path of result.removed) console.log(`removed ${path}`)
		for (const notice of result.notices) console.warn(`notice: ${notice}`)
		return 0
	} catch (error) {
		if (error instanceof TapSdkError) {
			console.error(
				`${error.code}: ${error.message}${error.hint ? `\nhint: ${error.hint}` : ''}`,
			)
			return 1
		}
		throw error
	}
}

process.exitCode = await main(process.argv.slice(2))
