import type {
	OperationDef,
	OperationEffect,
	OperationRef,
	RequestBody,
} from '../manifest.ts'
import type { FieldNarrowingIR, ObjectPropertyIR, SchemaNode } from './ir.ts'

/**
 * Lossless WireContract IR (P-0009 §4): the upstream spec as declared on the
 * wire before flattening or site transforms. Path, query, and header parameters
 * stay strictly separate from the request body schema, and body fields whose
 * names collide with path/query/header parameters are preserved without drop.
 */
export type WireFormat = 'discovery' | 'openapi' | 'meta'

export type WireParamLocation = 'path' | 'query' | 'header'

export type WireParam = {
	readonly name: string
	readonly in: WireParamLocation
	readonly required: boolean
	readonly schema: SchemaNode
	readonly description?: string
	readonly serializeArray?: 'comma' | 'repeat' | 'json'
	/** Document-level system query param (e.g. Discovery `fields`), flattened after body fields. */
	readonly isGlobalParam?: true
}

export type WireBodyProperty = ObjectPropertyIR & {
	/** Preserved losslessly on WireContract before default flatten filters readOnly request fields. */
	readonly readOnly?: true
}

export type WireBody =
	| {
			readonly kind: 'json'
			readonly required: boolean
			/** Lossless body schema (may be a named `$ref`, object, array, union, etc.). */
			readonly schema: SchemaNode
			/**
			 * Lossless top-level object properties when the body is an object (or
			 * array-of-object when `wrapArray` is true). Preserves every property,
			 * including ones colliding with path/query/header parameters or marked readOnly.
			 */
			readonly properties?: readonly WireBodyProperty[]
			readonly wrapArray?: boolean
	  }
	| {
			readonly kind: 'form'
			readonly required: boolean
			readonly schema: SchemaNode
			readonly properties?: readonly WireBodyProperty[]
	  }
	| {
			readonly kind: 'multipart'
			readonly required: boolean
			readonly files: readonly string[]
			readonly schema: SchemaNode
			readonly properties?: readonly WireBodyProperty[]
	  }
	| {
			readonly kind: 'binary'
			readonly required: boolean
			readonly contentTypes: readonly string[]
			readonly schema: SchemaNode
			readonly description?: string
	  }
	| {
			readonly kind: 'media'
			readonly media: Extract<RequestBody, { kind: 'media' }>
			/** Optional JSON metadata schema attached to a Discovery media upload. */
			readonly metadataSchema?: SchemaNode
			readonly metadataProperties?: readonly WireBodyProperty[]
	  }

export type WireOperation = {
	readonly source: string
	readonly id: OperationRef
	readonly domain: string
	readonly fn: string
	readonly method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
	readonly path: string
	readonly flatPath?: string
	readonly baseUrl?: string
	readonly effect: OperationEffect
	readonly billable: boolean
	readonly costHint?: string
	readonly summary?: string
	/** Wire non-body parameters only (path, query, header). */
	readonly params: readonly WireParam[]
	/** Original request body kept strictly separate from wire params. */
	readonly body?: WireBody
	readonly response: SchemaNode
	readonly fieldNarrowing?: FieldNarrowingIR
	readonly responseKind?: NonNullable<OperationDef['response']>
	readonly mediaDownload?: OperationDef['mediaDownload']
	/** True when a Discovery method declares both a JSON response and media download. */
	readonly dualMediaDownload?: boolean
	readonly deprecated?: boolean
}

export type WireContract = {
	readonly format: WireFormat
	readonly baseUrl: string
	readonly operations: readonly WireOperation[]
	readonly namedSchemas: Readonly<Record<string, SchemaNode>>
	readonly namedEnums?: Readonly<
		Record<string, readonly (string | number | boolean)[]>
	>
	readonly extraTypeDeclarations?: readonly string[]
}
