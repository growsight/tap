// Built-in default flatten pass (P-0009 §5.1 / PR 1):
// Transforms a lossless `WireContract` into a flattened `ParsedSpecIR`
// (SurfaceContract) plus per-operation identity `OperationLens` records,
// preserving 100% behavioral parity with pre-Lens naming, flattening, and
// collision handling across all 12 sites.
import {
	deriveIdentityLens,
	type ObjectPropertyIR,
	type OperationIR,
	type OperationLens,
	type OperationRef,
	type ParamIR,
	type RequestBody,
	type WireContract,
	type WireFormat,
	type WireOperation,
} from '@celados/tap-core'

import type { ParsedSpecIR } from './ir.ts'

import { sanitizeDocLine } from './naming.ts'

export type FlattenedContract = {
	readonly parsed: ParsedSpecIR
	readonly lenses: ReadonlyMap<OperationRef, OperationLens>
}

function flattenWireOperation(
	wireOp: WireOperation,
	format: WireFormat,
): OperationIR[] {
	const params: ParamIR[] = []
	const seen = new Set<string>()

	const pushBodyParam = (prop: ObjectPropertyIR) => {
		seen.add(prop.name)
		params.push({
			name: prop.name,
			in: 'body',
			required: prop.required,
			schema: prop.schema,
			...(prop.description !== undefined
				? { description: prop.description }
				: {}),
		})
	}

	// 1. Non-global wire params (path, query, header).
	for (const p of wireOp.params) {
		if (p.isGlobalParam) continue
		if (seen.has(p.name)) continue
		seen.add(p.name)
		params.push({
			name: p.name,
			in: p.in,
			required: p.required,
			schema: p.schema,
			...(p.description !== undefined ? { description: p.description } : {}),
			...(p.serializeArray !== undefined
				? { serializeArray: p.serializeArray }
				: {}),
		})
	}

	// 2. Request body (with legacy per-format collision handling locked in PR 1).
	let bodyWrap: 'array' | undefined
	let bodyRoot = false
	let requestBody: RequestBody | undefined

	const wireBody = wireOp.body
	if (wireBody) {
		switch (wireBody.kind) {
			case 'binary': {
				if (seen.has('body')) {
					throw new Error(`${wireOp.source}: body param collides with "body"`)
				}
				pushBodyParam({
					name: 'body',
					required: wireBody.required,
					schema: wireBody.schema,
					description: wireBody.description,
				})
				requestBody = {
					kind: 'binary',
					param: 'body',
					contentTypes: [...wireBody.contentTypes],
				}
				break
			}
			case 'media': {
				for (const prop of wireBody.metadataProperties ?? []) {
					if (prop.readOnly || seen.has(prop.name)) continue
					pushBodyParam(prop)
				}
				if (seen.has(wireBody.media.param)) {
					throw new Error(
						`${wireOp.source}: media upload param "${wireBody.media.param}" collides with a declared param`,
					)
				}
				seen.add(wireBody.media.param)
				params.push({
					name: wireBody.media.param,
					in: 'body',
					required: !wireBody.media.optional,
					schema: { kind: 'file' },
					description: sanitizeDocLine(
						`File content to upload (${wireBody.media.accept.join(', ') || 'any type'}${wireBody.media.maxSize !== undefined ? `, at most ${wireBody.media.maxSize} bytes` : ''}).`,
					),
				})
				requestBody = wireBody.media
				break
			}
			case 'multipart': {
				const props = wireBody.properties ?? []
				if (format === 'openapi') {
					if (props.some((p) => seen.has(p.name))) {
						throw new Error(
							`${wireOp.source}: multipart/form-data field collides with a path/query param`,
						)
					}
					for (const prop of props) pushBodyParam(prop)
				} else {
					for (const prop of props) {
						if (seen.has(prop.name)) continue
						pushBodyParam(prop)
					}
				}
				requestBody = { kind: 'multipart', files: [...wireBody.files] }
				break
			}
			case 'form': {
				const props = wireBody.properties ?? []
				if (props.some((p) => seen.has(p.name))) {
					throw new Error(
						`${wireOp.source}: application/x-www-form-urlencoded field collides with a path/query param`,
					)
				}
				for (const prop of props) pushBodyParam(prop)
				requestBody = { kind: 'form' }
				break
			}
			case 'json': {
				const props = wireBody.properties ?? []
				if (format === 'openapi') {
					const collides = props.some((p) => seen.has(p.name))
					if (props.length > 0 && !collides) {
						if (wireBody.wrapArray) bodyWrap = 'array'
						for (const prop of props) pushBodyParam(prop)
					} else {
						bodyRoot = true
						if (seen.has('body')) {
							throw new Error(
								`${wireOp.source}: body param collides with "body"`,
							)
						}
						pushBodyParam({
							name: 'body',
							required: wireBody.required,
							schema: wireBody.schema,
							description: 'Request body.',
						})
					}
				} else {
					// Discovery & Meta default flatten: drop readOnly properties and
					// body properties colliding with path/query/header params (locked for PR 1 parity).
					for (const prop of props) {
						if (prop.readOnly || seen.has(prop.name)) continue
						pushBodyParam(prop)
					}
				}
				break
			}
		}
	}

	// 3. Document-level global query params (Discovery `fields`), added if
	// not already occupied by a method/body param.
	for (const p of wireOp.params) {
		if (!p.isGlobalParam) continue
		if (seen.has(p.name)) continue
		seen.add(p.name)
		params.push({
			name: p.name,
			in: p.in,
			required: p.required,
			schema: p.schema,
			...(p.description !== undefined ? { description: p.description } : {}),
			...(p.serializeArray !== undefined
				? { serializeArray: p.serializeArray }
				: {}),
		})
	}

	const dualMode = Boolean(wireOp.dualMediaDownload && wireOp.mediaDownload)
	const primaryMediaDownload = dualMode ? undefined : wireOp.mediaDownload
	const primaryResponseKind =
		wireOp.mediaDownload && !dualMode ? 'binary' : wireOp.responseKind

	const buildLens = (
		opParams: readonly ParamIR[],
		mediaDownload: OperationIR['mediaDownload'],
	): OperationLens =>
		deriveIdentityLens({
			params: opParams.map((p) => ({
				name: p.name,
				in: p.in,
				required: p.required,
				...(p.serializeArray ? { serializeArray: p.serializeArray } : {}),
			})),
			...(bodyRoot ? { bodyRoot: true } : {}),
			...(bodyWrap ? { bodyWrap } : {}),
			...(mediaDownload ? { mediaDownload } : {}),
		})

	const primaryOp: OperationIR = {
		id: wireOp.id,
		domain: wireOp.domain,
		fn: wireOp.fn,
		method: wireOp.method,
		path: wireOp.path,
		...(wireOp.flatPath !== undefined ? { flatPath: wireOp.flatPath } : {}),
		...(wireOp.baseUrl !== undefined ? { baseUrl: wireOp.baseUrl } : {}),
		effect: wireOp.effect,
		billable: wireOp.billable,
		...(wireOp.costHint !== undefined ? { costHint: wireOp.costHint } : {}),
		...(wireOp.summary !== undefined ? { summary: wireOp.summary } : {}),
		params,
		response: wireOp.response,
		...(wireOp.fieldNarrowing ? { fieldNarrowing: wireOp.fieldNarrowing } : {}),
		...(bodyWrap ? { bodyWrap } : {}),
		...(bodyRoot ? { bodyRoot: true } : {}),
		...(requestBody ? { body: requestBody } : {}),
		...(primaryResponseKind ? { responseKind: primaryResponseKind } : {}),
		...(primaryMediaDownload ? { mediaDownload: primaryMediaDownload } : {}),
		...(wireOp.deprecated ? { deprecated: true } : {}),
		source: wireOp.source,
		lens: buildLens(params, primaryMediaDownload),
	}

	if (!dualMode) return [primaryOp]

	const mediaParams = params.filter((p) => p.name !== 'fields')
	const mediaOp: OperationIR = {
		...primaryOp,
		id: `${primaryOp.id}Media`,
		fn: `${primaryOp.fn}Media`,
		params: mediaParams,
		summary: sanitizeDocLine(
			`Download the content bytes (alt=media) of ${primaryOp.fn}. ${primaryOp.summary ?? ''}`,
		),
		response: { kind: 'unknown' },
		responseKind: 'binary',
		mediaDownload: wireOp.mediaDownload,
		variant: 'media',
		lens: buildLens(mediaParams, wireOp.mediaDownload),
	}
	return [primaryOp, mediaOp]
}

export function flattenWireContract(wire: WireContract): FlattenedContract {
	const operations: OperationIR[] = []
	const lenses = new Map<OperationRef, OperationLens>()

	for (const wireOp of wire.operations) {
		for (const op of flattenWireOperation(wireOp, wire.format)) {
			operations.push(op)
			if (op.lens) lenses.set(op.id, op.lens)
		}
	}

	return {
		parsed: {
			baseUrl: wire.baseUrl,
			operations,
			namedSchemas: wire.namedSchemas,
			...(wire.namedEnums ? { namedEnums: wire.namedEnums } : {}),
			...(wire.extraTypeDeclarations
				? { extraTypeDeclarations: wire.extraTypeDeclarations }
				: {}),
		},
		lenses,
	}
}
