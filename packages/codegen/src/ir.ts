import type { OperationIR, SchemaNode } from '@celados/tap-core'

export type {
	FieldNarrowingIR,
	ObjectPropertyIR,
	OperationIR,
	ParamIR,
	SchemaNode,
} from '@celados/tap-core'

export type ParsedSpecIR = {
	baseUrl: string
	operations: readonly OperationIR[]
	namedSchemas: Readonly<Record<string, SchemaNode>>
	namedEnums?: Readonly<Record<string, readonly (string | number | boolean)[]>>
	extraTypeDeclarations?: readonly string[]
}
