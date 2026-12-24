import type { OperationDef, OperationsRegistry } from './manifest.ts'

import { TapError } from './errors.ts'

export type CursorPaginationConfig = {
	/** Dot-path into the response payload containing the page items array (e.g. 'data' or 'results'). */
	readonly itemsPath: string
	/** Dot-path into the response payload containing the next cursor (e.g. 'paging.cursors.after' or 'paging.next.after'). */
	readonly cursorPath: string
	/** Optional dot-path that must be truthy for pagination to continue (e.g. 'paging.next' for Meta Graph API). */
	readonly hasMorePath?: string
	/** Request parameter name where the next cursor is injected (e.g. 'after'). */
	readonly cursorParam: string
}

export type CursorPaginationOptions = {
	/** Maximum number of pages to fetch (default: 10). */
	maxPages?: number
	/** Stop at the first page boundary at or past this many items (whole pages are kept so `nextCursor` resumes losslessly). */
	maxItems?: number
	/** Optional AbortSignal for cancellation. */
	signal?: AbortSignal
}

export type CursorPageResult<TItem = unknown, TResponse = unknown> = {
	page: number
	items: readonly TItem[]
	nextCursor?: string
	raw: TResponse
}

export type CursorCollectResult<TItem = unknown> = {
	items: TItem[]
	pages: number
	nextCursor?: string
	truncated: boolean
}

export type CursorPaginator = (
	operationId: string,
	params?: Record<string, unknown>,
	options?: CursorPaginationOptions,
) => Promise<CursorCollectResult<unknown>>

const FORBIDDEN_PATH_SEGMENTS = new Set([
	'__proto__',
	'prototype',
	'constructor',
])

export function getValueByPath(root: unknown, dotPath: string): unknown {
	let cursor: unknown = root
	for (const seg of dotPath.split('.')) {
		if (!seg || FORBIDDEN_PATH_SEGMENTS.has(seg)) return undefined
		if (typeof cursor !== 'object' || cursor === null) return undefined
		if (!Object.hasOwn(cursor, seg)) return undefined
		cursor = (cursor as Record<string, unknown>)[seg]
	}
	return cursor
}

export function defineCursorPagination(
	config: CursorPaginationConfig,
): CursorPaginationConfig {
	return config
}

export function extractCursorPage<TItem = unknown>(
	payload: unknown,
	config: CursorPaginationConfig,
): { items: readonly TItem[]; nextCursor?: string } {
	const rawItems = getValueByPath(payload, config.itemsPath)
	const items = Array.isArray(rawItems) ? (rawItems as TItem[]) : []

	if (config.hasMorePath) {
		const hasMore = getValueByPath(payload, config.hasMorePath)
		if (!hasMore) {
			return { items }
		}
	}

	const rawCursor = getValueByPath(payload, config.cursorPath)
	let nextCursor: string | undefined
	if (typeof rawCursor === 'string' && rawCursor.length > 0) {
		nextCursor = rawCursor
	} else if (typeof rawCursor === 'number' && Number.isFinite(rawCursor)) {
		nextCursor = String(rawCursor)
	}

	return nextCursor !== undefined ? { items, nextCursor } : { items }
}

export async function* paginateCursor<
	TParams extends Record<string, unknown>,
	TResponse,
	TItem = unknown,
>(
	fetchPage: (params: TParams) => Promise<TResponse>,
	initialParams: TParams,
	config: CursorPaginationConfig,
	options?: CursorPaginationOptions,
): AsyncGenerator<CursorPageResult<TItem, TResponse>, void, void> {
	const maxPages = Math.max(1, Math.floor(options?.maxPages ?? 10))
	const maxItems =
		options?.maxItems !== undefined
			? Math.max(1, Math.floor(options.maxItems))
			: undefined
	let cursor: string | undefined =
		typeof initialParams[config.cursorParam] === 'string'
			? (initialParams[config.cursorParam] as string)
			: undefined
	let totalItems = 0
	const seenCursors = new Set<string>()
	if (cursor) seenCursors.add(cursor)

	for (let page = 1; page <= maxPages; page++) {
		if (options?.signal?.aborted) {
			throw new TapError({
				kind: 'ExecutionTimeout',
				message: 'Cursor pagination aborted.',
			})
		}

		const reqParams =
			cursor !== undefined
				? ({ ...initialParams, [config.cursorParam]: cursor } as TParams)
				: initialParams

		const raw = await fetchPage(reqParams)
		const extracted = extractCursorPage<TItem>(raw, config)
		totalItems += extracted.items.length

		const nextCursor =
			extracted.nextCursor && !seenCursors.has(extracted.nextCursor)
				? extracted.nextCursor
				: undefined

		yield {
			page,
			items: extracted.items,
			...(nextCursor !== undefined ? { nextCursor } : {}),
			raw,
		}

		if (!nextCursor) break
		if (maxItems !== undefined && totalItems >= maxItems) break

		seenCursors.add(nextCursor)
		cursor = nextCursor
	}
}

export async function collectCursorPages<
	TParams extends Record<string, unknown>,
	TResponse,
	TItem = unknown,
>(
	fetchPage: (params: TParams) => Promise<TResponse>,
	initialParams: TParams,
	config: CursorPaginationConfig,
	options?: CursorPaginationOptions,
): Promise<CursorCollectResult<TItem>> {
	const items: TItem[] = []
	let pages = 0
	let lastNextCursor: string | undefined
	let truncated = false

	for await (const page of paginateCursor<TParams, TResponse, TItem>(
		fetchPage,
		initialParams,
		config,
		options,
	)) {
		pages = page.page
		lastNextCursor = page.nextCursor
		// Always keep whole pages: `nextCursor` points past the last page, so
		// slicing a page would silently drop items on resume.
		items.push(...page.items)
	}

	if (lastNextCursor !== undefined) {
		truncated = true
	}

	return {
		items,
		pages,
		...(lastNextCursor !== undefined ? { nextCursor: lastNextCursor } : {}),
		truncated,
	}
}

export function createCursorPaginator(
	registry: OperationsRegistry,
	execute: (
		op: OperationDef,
		rawParams?: unknown,
		explicitRawBody?: unknown,
	) => Promise<unknown>,
	config: CursorPaginationConfig,
): CursorPaginator {
	// Built on the first call: a site's registry may load its operations lazily.
	let opMap: Map<string, OperationDef> | undefined
	return (operationId, params = {}, options) => {
		opMap ??= new Map(registry.operations.map((op) => [op.id, op]))
		const op = opMap.get(operationId)
		if (!op) {
			throw new TapError({
				kind: 'UnknownOperation',
				message: `Unknown operation "${operationId}" in ${registry.lib}.`,
				suggestions: [
					`Run \`tap lib.search "{ lib: '${registry.lib}', q: '...' }"\` to list available operations.`,
				],
				data: { lib: registry.lib, operationId },
			})
		}
		return collectCursorPages(
			(pageParams) => execute(op, pageParams),
			params,
			config,
			options,
		)
	}
}
