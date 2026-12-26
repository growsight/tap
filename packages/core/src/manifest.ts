import { TapError } from './errors.ts'

export const LIB_NAME_REGEX = /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*$/

export const DISCOVERY_ABI_VERSION = 2 as const
export const EXECUTE_ABI_VERSION = 2 as const

export function assertSafeLibName(lib: string): string {
	if (!LIB_NAME_REGEX.test(lib)) {
		throw new TapError({
			kind: 'InvalidParams',
			message: `Invalid library name "${lib}". Expected lowercase kebab-case segments separated by "/".`,
		})
	}
	return lib
}

/**
 * The one identity of an operation everywhere (P-0007 §3.1): its catalog
 * path, `<site>/<domain>/<fn>` (`posthog/alerts/create`), or `<site>/<fn>`
 * on a flat site (`bing/getQueryStats`).
 */
export type OperationRef = string

export function operationRef(
	lib: string,
	domain: string,
	fn: string,
	flat?: boolean,
): OperationRef {
	return flat ? `${lib}/${fn}` : `${lib}/${domain}/${fn}`
}

/** `tap peek` of an operation's params, by its `OperationRef`. */
export function peekCommand(ref: OperationRef): string {
	return `tap peek ${ref}#params`
}

/**
 * Site names partition the catalog: none may be a prefix of another
 * (`google` beside `google/ads`), so every `OperationRef` names one site.
 */
export function assertPrefixFreeSites(libs: readonly string[]): void {
	const seen = new Set<string>()
	for (const lib of libs) {
		if (seen.has(lib))
			throw new TapError({
				kind: 'InvalidParams',
				message: `Site "${lib}" is listed twice.`,
			})
		seen.add(lib)
	}
	for (const lib of libs) {
		const segments = lib.split('/')
		for (let n = 1; n < segments.length; n++) {
			const prefix = segments.slice(0, n).join('/')
			if (seen.has(prefix))
				throw new TapError({
					kind: 'InvalidParams',
					message: `Site "${lib}" overlaps site "${prefix}": site names must not prefix one another, so every operation path names one site.`,
				})
		}
	}
}

export type ProbeConfig = {
	operationId?: string
	method: 'GET' | 'POST'
	path: string
}

export type BillingConfig = {
	unit: string
	costHeader?: string
	remainingHeader?: string
	costBodyPath?: string
}

export type PinDiscoverConfig = {
	operationId: string
	params?: Record<string, unknown>
	itemsPath: string
	idPath: string
	namePath?: string
	pagination?: {
		cursorPath: string
		cursorParam: string
		hasMorePath?: string
	}
}

export type PinField = {
	description: string
	codec?: string
	unpinned?: 'require-explicit' | 'allow'
	discover?: PinDiscoverConfig
}

export type OptionField = {
	description: string
	on: 'account' | 'binding'
	default?: string
	values?: readonly string[]
	codec?: string
}

export type TapManifest = {
	schemaVersion: 1
	discoveryAbiVersion?: number
	executeAbiVersion?: number
	contentHash?: string
	lib: string
	/**
	 * One agent-facing line: what the API covers, shown by `tap list`.
	 * Codegen always writes it (`defineSite` requires it); packages generated
	 * before it existed still load and list without one.
	 */
	description?: string
	provider: string
	version: string
	baseUrl: string
	allowedOrigins: string[]
	authName: string
	requiredCredentials: string[]
	optionalCredentials?: string[]
	pins?: Record<string, PinField>
	options?: Record<string, OptionField>
	probe?: ProbeConfig
	billing?: BillingConfig
	domains: string[]
	flat?: boolean
	hasPagination?: boolean
	readme: string
}

export type ParamLocation = 'path' | 'query' | 'body' | 'header'

export type ParamMeta = {
	name: string
	in: ParamLocation
	required: boolean
	serializeArray?: 'comma' | 'repeat' | 'json'
}

// How the request body is encoded. Absent: JSON (flattened body params, or
// the single `bodyRoot` param as the whole document).
export type RequestBody =
	| { kind: 'form' }
	| { kind: 'multipart'; files: string[] }
	| { kind: 'binary'; param: string; contentTypes: string[] }
	| {
			kind: 'media'
			param: string
			simplePath?: string
			resumablePath?: string
			accept: string[]
			maxSize?: number
			/** The operation also takes plain JSON: without `param`, the body goes to `path`. */
			optional?: boolean
	  }

export type OperationEffect = 'read' | 'write'

export type OperationDef = {
	/** The operation's `OperationRef`. */
	id: string
	domain: string
	fn: string
	method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
	path: string
	baseUrl?: string
	effect: OperationEffect
	billable: boolean
	costHint?: string
	summary?: string
	params: ParamMeta[]
	bodyRoot?: boolean
	bodyWrap?: 'array'
	// The operation's success answer is a list (after the site's envelope).
	responseList?: boolean
	body?: RequestBody
	// Absent: JSON. `binary` answers are returned as a Blob.
	response?: 'text' | 'binary'
	// Google media download: `alt` adds alt=media, `service` also prefixes
	// the path with /download (useMediaDownloadService).
	mediaDownload?: 'alt' | 'service'
}

/**
 * A composite operation: a runtime async task (submit → poll → result) at a
 * catalog path of its own (`meta/graph/tasks/insightsReport`). Its effect and
 * billing are the upper bound of its sub-operations, derived by codegen.
 */
export type TaskDef = {
	id: string
	domain: string
	fn: string
	effect: OperationEffect
	billable: boolean
	summary?: string
	/** The runtime's `asyncTasks` key. */
	task: string
}

export type OperationsRegistry = {
	lib: string
	version: string
	baseUrl: string
	operations: OperationDef[]
	tasks?: TaskDef[]
}

export type ParseResult<T> =
	| { success: true; output: T }
	| { success: false; message: string }

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isOptionalString(value: unknown): boolean {
	return value === undefined || typeof value === 'string'
}

const PIN_FIELD_KEYS = new Set(['description', 'codec', 'unpinned', 'discover'])
const PIN_DISCOVER_KEYS = new Set([
	'operationId',
	'params',
	'itemsPath',
	'idPath',
	'namePath',
	'pagination',
])
const PIN_PAGINATION_KEYS = new Set([
	'cursorPath',
	'cursorParam',
	'hasMorePath',
])
const OPTION_FIELD_KEYS = new Set([
	'description',
	'on',
	'default',
	'values',
	'codec',
])

function unknownKey(
	record: Record<string, unknown>,
	allowed: ReadonlySet<string>,
): string | undefined {
	return Object.keys(record).find((key) => !allowed.has(key))
}

/** Why a `manifest.pins` entry is malformed, or `undefined` when it is well formed. */
function pinFieldProblem(field: unknown): string | undefined {
	if (!isRecord(field)) return 'must be an object'
	const extraPin = unknownKey(field, PIN_FIELD_KEYS)
	if (extraPin !== undefined) return `has unknown key "${extraPin}"`
	if (typeof field['description'] !== 'string')
		return 'description must be a string'
	if (!isOptionalString(field['codec'])) return 'codec must be a string'
	const unpinned = field['unpinned']
	if (
		unpinned !== undefined &&
		unpinned !== 'require-explicit' &&
		unpinned !== 'allow'
	)
		return 'unpinned must be "require-explicit" or "allow"'
	const discover = field['discover']
	if (discover === undefined) return undefined
	if (!isRecord(discover)) return 'discover must be an object'
	const extraDiscover = unknownKey(discover, PIN_DISCOVER_KEYS)
	if (extraDiscover !== undefined)
		return `discover has unknown key "${extraDiscover}"`
	for (const key of ['operationId', 'itemsPath', 'idPath'])
		if (typeof discover[key] !== 'string')
			return `discover.${key} must be a string`
	if (!isOptionalString(discover['namePath']))
		return 'discover.namePath must be a string'
	if (discover['params'] !== undefined && !isRecord(discover['params']))
		return 'discover.params must be an object'
	const page = discover['pagination']
	if (page === undefined) return undefined
	if (!isRecord(page))
		return 'discover.pagination must be { cursorPath, cursorParam, hasMorePath? } strings'
	const extraPage = unknownKey(page, PIN_PAGINATION_KEYS)
	if (extraPage !== undefined)
		return `discover.pagination has unknown key "${extraPage}"`
	if (
		typeof page['cursorPath'] !== 'string' ||
		typeof page['cursorParam'] !== 'string' ||
		!isOptionalString(page['hasMorePath'])
	)
		return 'discover.pagination must be { cursorPath, cursorParam, hasMorePath? } strings'
	return undefined
}

/** Why a `manifest.options` entry is malformed, or `undefined` when it is well formed. */
function optionFieldProblem(field: unknown): string | undefined {
	if (!isRecord(field)) return 'must be an object'
	const extraOption = unknownKey(field, OPTION_FIELD_KEYS)
	if (extraOption !== undefined) return `has unknown key "${extraOption}"`
	if (typeof field['description'] !== 'string')
		return 'description must be a string'
	if (field['on'] !== 'account' && field['on'] !== 'binding')
		return 'on must be "account" or "binding"'
	if (!isOptionalString(field['default'])) return 'default must be a string'
	if (!isOptionalString(field['codec'])) return 'codec must be a string'
	const values = field['values']
	if (values !== undefined && (!isStringArray(values) || values.length === 0))
		return 'values must be a non-empty string array'
	if (
		isStringArray(values) &&
		typeof field['default'] === 'string' &&
		!values.includes(field['default'])
	)
		return 'default must be one of values'
	return undefined
}

export function parseTapManifest(raw: unknown): ParseResult<TapManifest> {
	if (!isRecord(raw)) {
		return { success: false, message: 'manifest must be an object' }
	}
	if (raw['schemaVersion'] !== 1) {
		return { success: false, message: 'manifest.schemaVersion must be 1' }
	}
	if (typeof raw['lib'] !== 'string' || !LIB_NAME_REGEX.test(raw['lib'])) {
		return {
			success: false,
			message: `invalid manifest.lib "${String(raw['lib'])}"`,
		}
	}
	if (
		raw['description'] !== undefined &&
		(typeof raw['description'] !== 'string' || raw['description'].length === 0)
	) {
		return {
			success: false,
			message: 'manifest.description must be a non-empty string',
		}
	}
	for (const key of ['provider', 'version', 'baseUrl', 'authName', 'readme']) {
		if (typeof raw[key] !== 'string') {
			return { success: false, message: `manifest.${key} must be a string` }
		}
	}
	for (const key of ['allowedOrigins', 'requiredCredentials', 'domains']) {
		if (!isStringArray(raw[key])) {
			return {
				success: false,
				message: `manifest.${key} must be a string array`,
			}
		}
	}
	if (
		raw['discoveryAbiVersion'] !== undefined &&
		typeof raw['discoveryAbiVersion'] !== 'number'
	) {
		return {
			success: false,
			message: 'manifest.discoveryAbiVersion must be a number',
		}
	}
	if (
		raw['executeAbiVersion'] !== undefined &&
		typeof raw['executeAbiVersion'] !== 'number'
	) {
		return {
			success: false,
			message: 'manifest.executeAbiVersion must be a number',
		}
	}
	if (
		raw['optionalCredentials'] !== undefined &&
		!isStringArray(raw['optionalCredentials'])
	) {
		return {
			success: false,
			message: 'manifest.optionalCredentials must be a string array',
		}
	}
	if (raw['pins'] !== undefined && !isRecord(raw['pins'])) {
		return {
			success: false,
			message: 'manifest.pins must be an object',
		}
	}
	for (const [key, field] of Object.entries(raw['pins'] ?? {})) {
		const problem = pinFieldProblem(field)
		if (problem)
			return { success: false, message: `manifest.pins.${key} ${problem}` }
	}
	if (raw['options'] !== undefined && !isRecord(raw['options'])) {
		return {
			success: false,
			message: 'manifest.options must be an object',
		}
	}
	for (const [key, field] of Object.entries(raw['options'] ?? {})) {
		const problem = optionFieldProblem(field)
		if (problem)
			return { success: false, message: `manifest.options.${key} ${problem}` }
	}
	if (
		raw['contentHash'] !== undefined &&
		typeof raw['contentHash'] !== 'string'
	) {
		return {
			success: false,
			message: 'manifest.contentHash must be a string',
		}
	}
	return { success: true, output: raw as unknown as TapManifest }
}
