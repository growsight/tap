import { describe, expect, test } from 'bun:test'

import type { OperationIR } from '../src/ir.ts'

import { assertFullCoverage, openApiSourceIds } from '../src/coverage.ts'

const op = (source: string) => ({ id: source, source }) as OperationIR

describe('coverage gate', () => {
	test('every source operation is generated or excluded, exactly once', () => {
		const sources = openApiSourceIds({
			paths: { '/a': { get: {}, head: {} }, '/b': { post: {} } },
		})
		expect(sources).toEqual(['GET /a', 'HEAD /a', 'POST /b'])
		expect(() =>
			assertFullCoverage('x', sources, [op('GET /a'), op('POST /b')], []),
		).toThrow('neither generated nor excluded: HEAD /a')
		expect(
			assertFullCoverage(
				'x',
				sources,
				[op('GET /a'), op('POST /b')],
				[{ op: 'HEAD /a', reason: 'probe only' }],
			),
		).toHaveLength(2)
		expect(() =>
			assertFullCoverage('x', sources, [op('GET /a'), op('GET /a')], []),
		).toThrow('generated twice')
	})

	test('a referenced path item fails instead of hiding its operations', () => {
		expect(() =>
			openApiSourceIds({
				paths: {
					'/a': { get: {} },
					'/b': { $ref: '#/components/pathItems/B' },
				},
			}),
		).toThrow('Path item $ref at /b')
	})
})
