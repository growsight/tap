import { expect, test } from 'bun:test'

import { parseDiscoverySpec } from '../src/discovery.ts'

test('Discovery omits readOnly body properties through recursive request refs', () => {
	const readOnly = { type: 'string', readOnly: true, required: true }
	const spec = parseDiscoverySpec(
		{
			resources: {
				items: {
					methods: {
						patch: {
							httpMethod: 'PATCH',
							path: 'v1/{+name}',
							parameters: { name: { type: 'string', location: 'path' } },
							request: { $ref: 'Item' },
							response: { $ref: 'Item' },
						},
					},
				},
			},
			schemas: {
				Item: {
					properties: {
						children: { type: 'array', items: { $ref: 'Child' } },
						shared: { $ref: 'Shared' },
						name: readOnly,
						createdAt: readOnly,
					},
				},
				Child: { properties: { parent: { $ref: 'Item' } } },
				Shared: { properties: { label: { type: 'string' } } },
			},
		},
		{ lib: 'test' },
	)
	const operation = spec.operations[0]
	expect(operation?.params.map((param) => [param.name, param.in])).toEqual([
		['name', 'path'],
		['children', 'body'],
		['shared', 'body'],
	])
	expect(operation?.params[1]?.schema).toEqual({
		kind: 'array',
		items: { kind: 'ref', name: 'ChildInput' },
	})
	expect(spec.namedSchemas['ChildInput']).toMatchObject({
		properties: [
			{ name: 'parent', schema: { kind: 'ref', name: 'ItemInput' } },
		],
	})
	expect(spec.namedSchemas['ItemInput']).toMatchObject({
		properties: [
			{ name: 'children' },
			{ name: 'shared', schema: { kind: 'ref', name: 'Shared' } },
		],
	})
	expect(spec.namedSchemas['Item']).toMatchObject({
		properties: [
			{ name: 'children' },
			{ name: 'shared', schema: { kind: 'ref', name: 'Shared' } },
			{ name: 'name', required: true },
			{ name: 'createdAt', required: true },
		],
	})
})
