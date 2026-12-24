import { describe, expect, test } from 'bun:test'

import { parseOpenApiSpec } from '../src/index.ts'

const names = (node: unknown) =>
	(node as { properties: { name: string }[] }).properties.map((p) => p.name)

describe('OpenAPI readOnly / writeOnly', () => {
	const spec = {
		paths: {
			'/insights/': {
				post: {
					operationId: 'insights_create',
					requestBody: {
						content: {
							'application/json': {
								schema: { $ref: '#/components/schemas/Insight' },
							},
						},
					},
					responses: {
						'201': {
							content: {
								'application/json': {
									schema: { $ref: '#/components/schemas/Insight' },
								},
							},
						},
					},
				},
				get: {
					operationId: 'insights_list',
					responses: {
						'200': {
							content: {
								'application/json': {
									schema: {
										type: 'array',
										items: { $ref: '#/components/schemas/Insight' },
									},
								},
							},
						},
					},
				},
			},
		},
		components: {
			schemas: {
				Insight: {
					type: 'object',
					required: ['id', 'name', 'created_by'],
					properties: {
						id: { type: 'integer', readOnly: true },
						name: { type: 'string' },
						secret: { type: 'string', writeOnly: true },
						created_by: {
							allOf: [{ $ref: '#/components/schemas/User' }],
							readOnly: true,
						},
						tile: { $ref: '#/components/schemas/Tile' },
						tags: {
							type: 'array',
							items: { $ref: '#/components/schemas/Tag' },
						},
					},
				},
				Tile: {
					type: 'object',
					properties: {
						id: { type: 'integer', readOnly: true },
						color: { type: 'string' },
					},
				},
				Tag: { type: 'object', properties: { label: { type: 'string' } } },
				User: { type: 'object', properties: { email: { type: 'string' } } },
			},
		},
	}

	test('requests drop readOnly fields, nested components get an Input view', () => {
		const parsed = parseOpenApiSpec(spec, { lib: 'test' })
		const create = parsed.operations.find((o) => o.method === 'POST')!
		expect(create.params.map((p) => [p.name, p.required])).toEqual([
			['name', true],
			['secret', false],
			['tile', false],
			['tags', false],
		])
		expect(create.params.find((p) => p.name === 'tile')!.schema).toEqual({
			kind: 'ref',
			name: 'TileInput',
		})
		expect(names(parsed.namedSchemas['TileInput'])).toEqual(['color'])
		// No readOnly/writeOnly in its closure: one shared schema.
		expect(create.params.find((p) => p.name === 'tags')!.schema).toMatchObject({
			items: { kind: 'ref', name: 'Tag' },
		})
		expect(parsed.namedSchemas['TagInput']).toBeUndefined()
	})

	test('responses drop writeOnly fields and keep readOnly ones', () => {
		const parsed = parseOpenApiSpec(spec, { lib: 'test' })
		expect(names(parsed.namedSchemas['Insight'])).toEqual([
			'id',
			'name',
			'created_by',
			'tile',
			'tags',
		])
		expect(names(parsed.namedSchemas['Tile'])).toEqual(['id', 'color'])
	})
})
