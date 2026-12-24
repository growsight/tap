// Permanent Oracle 1 (P-0007 §6.1): Validation Contract.
// Standalone — depends ONLY on @celados/tap-core (zero valibot, zero legacy
// generated site code). Permanently verifies all 11 SchemaNode/ValidatorNode
// primitives, compact codec round-trips, normalized outputs, error paths,
// expected/got/unknownKeys, and did-you-mean suggestions.
import { describe, expect, test } from 'bun:test'

import {
	compileExecutionPlan,
	decodeDiscoveryCatalog,
	decodeExecuteCatalog,
	encodeDiscoveryCatalog,
	encodeExecuteCatalog,
	isTapError,
	runValidator,
	type SchemaNode,
	type SiteContractIR,
	validateWithCompactPlan,
} from '../src/index.ts'

function buildContract(
	params: SiteContractIR['operations'][number]['params'],
	namedSchemas: Readonly<Record<string, SchemaNode>> = {},
	namedEnums?: Readonly<Record<string, readonly (string | number | boolean)[]>>,
): SiteContractIR {
	return {
		lib: 'oracle/validation',
		version: '1.0.0',
		baseUrl: 'https://api.oracle.test',
		operations: [
			{
				id: 'oracle/validation/test/op',
				domain: 'test',
				fn: 'op',
				method: 'POST',
				path: '/test',
				effect: 'write',
				billable: false,
				params,
				response: { kind: 'unknown' },
				source: 'POST /test',
			},
		],
		namedSchemas,
		...(namedEnums ? { namedEnums } : {}),
	}
}

function compileAndRoundTrip(contract: SiteContractIR) {
	const plan = compileExecutionPlan(contract)
	const encodedExec = encodeExecuteCatalog(plan)
	// Deterministic encoding check.
	expect(JSON.stringify(encodedExec)).toBe(
		JSON.stringify(encodeExecuteCatalog(plan)),
	)
	const decodedPlan = decodeExecuteCatalog(
		JSON.parse(JSON.stringify(encodedExec)),
	)

	const encodedDisc = encodeDiscoveryCatalog(contract)
	expect(JSON.stringify(encodedDisc)).toBe(
		JSON.stringify(encodeDiscoveryCatalog(contract)),
	)
	const decodedDisc = decodeDiscoveryCatalog(
		JSON.parse(JSON.stringify(encodedDisc)),
	)
	expect(decodedDisc.operations.length).toBe(contract.operations.length)

	const opPlan = decodedPlan.operations[0]!
	const validate = (raw: unknown) =>
		validateWithCompactPlan(
			opPlan.def,
			opPlan.paramsValidator,
			decodedPlan.validators,
			raw,
		)
	const check = (raw: unknown) =>
		runValidator(opPlan.paramsValidator, raw, decodedPlan.validators)
	return { decodedPlan, opPlan, validate, check }
}

function catchTapError(fn: () => unknown) {
	try {
		fn()
	} catch (err) {
		expect(isTapError(err)).toBe(true)
		if (isTapError(err)) return err
	}
	throw new Error('Expected TapError to be thrown')
}

describe('Permanent Oracle 1: compact validation contract (11 primitives)', () => {
	test('primitives: string, number (rejects NaN), boolean, null, unknown', () => {
		const { validate } = compileAndRoundTrip(
			buildContract([
				{ name: 's', in: 'body', required: true, schema: { kind: 'string' } },
				{ name: 'n', in: 'body', required: true, schema: { kind: 'number' } },
				{ name: 'b', in: 'body', required: true, schema: { kind: 'boolean' } },
				{ name: 'z', in: 'body', required: true, schema: { kind: 'null' } },
				{ name: 'u', in: 'body', required: false, schema: { kind: 'unknown' } },
			]),
		)

		expect(
			validate({ s: 'ok', n: 42, b: false, z: null, u: { any: [1] } }),
		).toEqual({
			s: 'ok',
			n: 42,
			b: false,
			z: null,
			u: { any: [1] },
		})

		const badNaN = catchTapError(() =>
			validate({ s: 'ok', n: Number.NaN, b: true, z: null }),
		)
		expect(badNaN.kind).toBe('InvalidParams')
		expect(badNaN.data?.['path']).toBe('n')
		expect(badNaN.data?.['expected']).toBe('number')

		const badNull = catchTapError(() =>
			validate({ s: 'ok', n: 1, b: true, z: 'not-null' }),
		)
		expect(badNull.data?.['path']).toBe('z')
		expect(badNull.data?.['expected']).toBe('null')
	})

	test('literal and picklist enums (strings, numbers, booleans)', () => {
		const { validate } = compileAndRoundTrip(
			buildContract(
				[
					{
						name: 'mode',
						in: 'query',
						required: true,
						schema: { kind: 'enum', values: ['fast', 'accurate'] },
					},
					{
						name: 'flag',
						in: 'body',
						required: true,
						schema: { kind: 'enum', values: [true] },
					},
					{
						name: 'mixed',
						in: 'body',
						required: false,
						schema: { kind: 'enumRef', name: 'MixedEnum' },
					},
				],
				{},
				{ MixedEnum: ['auto', 0, false] },
			),
		)

		expect(validate({ mode: 'fast', flag: true, mixed: false })).toEqual({
			mode: 'fast',
			flag: true,
			mixed: false,
		})

		const badPicklist = catchTapError(() =>
			validate({ mode: 'turbo', flag: true }),
		)
		expect(badPicklist.data?.['path']).toBe('mode')
		expect(badPicklist.data?.['expected']).toBe('("fast" | "accurate")')

		const badLiteral = catchTapError(() =>
			validate({ mode: 'fast', flag: false }),
		)
		expect(badLiteral.data?.['path']).toBe('flag')
		expect(badLiteral.data?.['expected']).toBe('true')
	})

	test('array and record (strips forbidden prototype keys)', () => {
		const { validate } = compileAndRoundTrip(
			buildContract([
				{
					name: 'tags',
					in: 'body',
					required: true,
					schema: { kind: 'array', items: { kind: 'string' } },
				},
				{
					name: 'scores',
					in: 'body',
					required: true,
					schema: {
						kind: 'object',
						properties: [],
						additionalProperties: { kind: 'number' },
					},
				},
			]),
		)

		const scoresWithProto = JSON.parse('{"a":1,"__proto__":2,"constructor":3}')
		const out = validate({ tags: ['x', 'y'], scores: scoresWithProto })
		expect(out).toEqual({ tags: ['x', 'y'], scores: { a: 1 } })
		expect(Object.hasOwn(out['scores'] as object, '__proto__')).toBe(false)

		const badItem = catchTapError(() =>
			validate({ tags: ['ok', 99], scores: { a: 1 } }),
		)
		expect(badItem.data?.['path']).toBe('tags[1]')
		expect(badItem.data?.['expected']).toBe('string')

		const badRecVal = catchTapError(() =>
			validate({ tags: [], scores: { good: 1, bad: 'nope' } }),
		)
		expect(badRecVal.data?.['path']).toBe('scores.bad')
		expect(badRecVal.data?.['expected']).toBe('number')
	})

	test('strictObject, looseObject, optional, nullable, unknownKeys & did-you-mean', () => {
		const { validate } = compileAndRoundTrip(
			buildContract([
				{
					name: 'target',
					in: 'query',
					required: true,
					schema: { kind: 'string' },
				},
				{
					name: 'protocol',
					in: 'query',
					required: false,
					schema: {
						kind: 'union',
						variants: [{ kind: 'string' }, { kind: 'null' }],
					},
				},
				{
					name: 'strictChild',
					in: 'body',
					required: false,
					schema: {
						kind: 'object',
						properties: [
							{ name: 'id', schema: { kind: 'number' }, required: true },
						],
						additionalProperties: false,
					},
				},
				{
					name: 'looseChild',
					in: 'body',
					required: false,
					schema: {
						kind: 'object',
						properties: [
							{ name: 'id', schema: { kind: 'number' }, required: true },
						],
					},
				},
			]),
		)

		// Optional omitted is absent from output; explicit undefined is preserved.
		expect(validate({ target: 'example.com' })).toEqual({
			target: 'example.com',
		})
		expect(validate({ target: 'example.com', protocol: null })).toEqual({
			target: 'example.com',
			protocol: null,
		})
		expect(
			validate({
				target: 'example.com',
				looseChild: { id: 1, extra: 'kept' },
			}),
		).toEqual({
			target: 'example.com',
			looseChild: { id: 1, extra: 'kept' },
		})

		// Typo key produces did-you-mean + peek command.
		const typo = catchTapError(() =>
			validate({ target: 'example.com', protocl: 'https' }),
		)
		expect(typo.data?.['path']).toBe('protocl')
		expect(typo.suggestions).toContain(
			'Did you mean "protocol" instead of "protocl"?',
		)
		expect(typo.suggestions.some((s) => s.includes('Check the params:'))).toBe(
			true,
		)

		// Unrelated unknown key falls back to allowed parameters list.
		const bogus = catchTapError(() =>
			validate({ target: 'example.com', zzzzzzzzzz: 1 }),
		)
		expect(
			bogus.suggestions.some((s) => s.startsWith('Allowed parameters:')),
		).toBe(true)

		// Nested strictObject rejects unknown key.
		const nestedUnknown = catchTapError(() =>
			validate({
				target: 'example.com',
				strictChild: { id: 1, extra: true },
			}),
		)
		expect(nestedUnknown.data?.['path']).toBe('strictChild.extra')
		expect(nestedUnknown.data?.['expected']).toBe('never')
	})

	test('union, discriminatedUnion, and intersection (with looseObject members)', () => {
		const { validate } = compileAndRoundTrip(
			buildContract(
				[
					{
						name: 'query',
						in: 'body',
						required: true,
						schema: {
							kind: 'union',
							variants: [
								{ kind: 'ref', name: 'HogQLQuery' },
								{ kind: 'ref', name: 'TrendsQuery' },
							],
						},
					},
					{
						name: 'combined',
						in: 'body',
						required: false,
						schema: {
							kind: 'intersection',
							members: [
								{
									kind: 'object',
									properties: [
										{ name: 'a', schema: { kind: 'string' }, required: true },
									],
									additionalProperties: false,
								},
								{
									kind: 'object',
									properties: [
										{ name: 'b', schema: { kind: 'number' }, required: true },
									],
									additionalProperties: false,
								},
							],
						},
					},
				],
				{
					HogQLQuery: {
						kind: 'object',
						properties: [
							{
								name: 'kind',
								schema: { kind: 'enum', values: ['HogQLQuery'] },
								required: true,
							},
							{ name: 'sql', schema: { kind: 'string' }, required: true },
						],
						additionalProperties: false,
					},
					TrendsQuery: {
						kind: 'object',
						properties: [
							{
								name: 'kind',
								schema: { kind: 'enum', values: ['TrendsQuery'] },
								required: true,
							},
							{ name: 'series', schema: { kind: 'number' }, required: true },
						],
						additionalProperties: false,
					},
				},
			),
		)

		expect(
			validate({
				query: { kind: 'HogQLQuery', sql: 'SELECT 1' },
				combined: { a: 'x', b: 2 },
			}),
		).toEqual({
			query: { kind: 'HogQLQuery', sql: 'SELECT 1' },
			combined: { a: 'x', b: 2 },
		})

		// Discriminated union pinpoints the exact bad field inside the selected branch.
		const badBranch = catchTapError(() =>
			validate({ query: { kind: 'HogQLQuery', sql: 123 } }),
		)
		expect(badBranch.data?.['path']).toBe('query.sql')
		expect(badBranch.data?.['expected']).toBe('string')

		// Unknown discriminator lists allowed values at query.kind.
		const badKind = catchTapError(() =>
			validate({ query: { kind: 'UnknownQuery' } }),
		)
		expect(badKind.data?.['path']).toBe('query.kind')
		expect(badKind.data?.['expected']).toBe('("HogQLQuery" | "TrendsQuery")')
	})

	test('lazy direct and mutual recursion', () => {
		const { validate } = compileAndRoundTrip(
			buildContract(
				[
					{
						name: 'tree',
						in: 'body',
						required: true,
						schema: { kind: 'ref', name: 'FilterGroup' },
					},
				],
				{
					FilterGroup: {
						kind: 'object',
						properties: [
							{
								name: 'op',
								schema: { kind: 'enum', values: ['AND', 'OR'] },
								required: true,
							},
							{
								name: 'children',
								schema: {
									kind: 'array',
									items: { kind: 'ref', name: 'FilterNode' },
								},
								required: true,
							},
						],
						additionalProperties: false,
					},
					FilterNode: {
						kind: 'union',
						variants: [
							{ kind: 'ref', name: 'FilterGroup' },
							{
								kind: 'object',
								properties: [
									{ name: 'field', schema: { kind: 'string' }, required: true },
								],
								additionalProperties: false,
							},
						],
					},
				},
			),
		)

		const deep = {
			op: 'AND',
			children: [
				{ field: 'country' },
				{ op: 'OR', children: [{ field: 'device' }] },
			],
		}
		expect(validate({ tree: deep })).toEqual({ tree: deep })

		const badDeep = catchTapError(() =>
			validate({
				tree: {
					op: 'AND',
					children: [{ op: 'OR', children: [{ field: 42 }] }],
				},
			}),
		)
		// Non-discriminated union fails at the union node (`tree.children[0]`).
		expect(badDeep.data?.['path']).toBe('tree.children[0]')
	})

	test('BinaryInput accepts Blob, Uint8Array, ArrayBuffer and rejects non-binary', () => {
		const { validate } = compileAndRoundTrip(
			buildContract([
				{ name: 'media', in: 'body', required: true, schema: { kind: 'file' } },
			]),
		)

		const u8 = new Uint8Array([1, 2, 3])
		const blob = new Blob([u8], { type: 'application/octet-stream' })
		const ab = new ArrayBuffer(4)
		expect(validate({ media: u8 })['media']).toBe(u8)
		expect(validate({ media: blob })['media']).toBe(blob)
		expect(validate({ media: ab })['media']).toBe(ab)

		const bad = catchTapError(() => validate({ media: '/etc/passwd' }))
		expect(bad.kind).toBe('InvalidParams')
		expect(bad.data?.['path']).toBe('media')
		expect(bad.message).toContain('Expected file content')
	})

	test('discovery codec preserves additionalProperties false / true / string / number / object without opcode collision (P1-1)', () => {
		const contract = buildContract([
			{
				name: 'strictEmpty',
				in: 'body',
				required: false,
				schema: {
					kind: 'object',
					properties: [],
					additionalProperties: false,
					description: 'no extra props',
				},
			},
			{
				name: 'openEmpty',
				in: 'body',
				required: false,
				schema: {
					kind: 'object',
					properties: [],
					additionalProperties: true,
					description: 'any extra props',
				},
			},
			{
				name: 'strMap',
				in: 'body',
				required: false,
				schema: {
					kind: 'object',
					properties: [],
					additionalProperties: { kind: 'string' },
					description: 'string map',
				},
			},
			{
				name: 'numMap',
				in: 'body',
				required: false,
				schema: {
					kind: 'object',
					properties: [],
					additionalProperties: { kind: 'number' },
				},
			},
			{
				name: 'objMap',
				in: 'body',
				required: false,
				schema: {
					kind: 'object',
					properties: [],
					additionalProperties: {
						kind: 'object',
						properties: [
							{ name: 'k', schema: { kind: 'boolean' }, required: true },
						],
					},
				},
			},
		])
		const encoded = encodeDiscoveryCatalog(contract)
		const decoded = decodeDiscoveryCatalog(JSON.parse(JSON.stringify(encoded)))
		const byName = new Map(
			decoded.operations[0]!.params.map((p) => [p.name, p.schema]),
		)
		expect(byName.get('strictEmpty')).toMatchObject({
			kind: 'object',
			additionalProperties: false,
			description: 'no extra props',
		})
		expect(byName.get('openEmpty')).toMatchObject({
			kind: 'object',
			additionalProperties: true,
			description: 'any extra props',
		})
		expect(byName.get('strMap')).toMatchObject({
			kind: 'object',
			additionalProperties: { kind: 'string' },
			description: 'string map',
		})
		expect(byName.get('numMap')).toMatchObject({
			kind: 'object',
			additionalProperties: { kind: 'number' },
		})
		expect(byName.get('objMap')).toMatchObject({
			kind: 'object',
			additionalProperties: {
				kind: 'object',
				properties: [
					{ name: 'k', schema: { kind: 'boolean' }, required: true },
				],
			},
		})
	})
})
