// An upstream can answer a 25 KB HTML page as its error: the error stays
// readable within these budgets, after redaction (a cut never splits a
// secret before it is masked).
const ERROR_DATA_BYTES = 4096
const ERROR_TEXT_CHARS = 2048
const ERROR_PREVIEW_CHARS = 1024

function cutText(text: string): string {
	return text.length > ERROR_TEXT_CHARS
		? `${text.slice(0, ERROR_PREVIEW_CHARS)}… [truncated: ${text.length} chars]`
		: text
}

function cutStrings(value: unknown): unknown {
	if (typeof value === 'string') return cutText(value)
	if (Array.isArray(value)) return value.map(cutStrings)
	if (value && typeof value === 'object')
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, cutStrings(item)]),
		)
	return value
}

/**
 * Long text in `data` is cut to a preview; an upstream `body` still over
 * budget becomes a summary. Structured results (`PARTIAL_FAILURE`'s
 * `results`) are kept whole.
 */
export function budgetErrorData(
	data: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
	if (JSON.stringify(data).length <= ERROR_DATA_BYTES) return data
	const cut = cutStrings(data) as Record<string, unknown>
	if (
		'body' in cut &&
		JSON.stringify(cut).length > ERROR_DATA_BYTES &&
		cut['body'] !== undefined
	) {
		const text = JSON.stringify(cut['body'])
		cut['body'] = {
			truncated: true,
			chars: text.length,
			preview: text.slice(0, ERROR_PREVIEW_CHARS),
		}
	}
	return cut
}
