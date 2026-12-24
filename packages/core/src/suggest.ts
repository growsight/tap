// Did-you-mean over catalog paths: the call path, the SDK target and the
// discovery commands share one notion of "nearest OperationRef".

function distance(a: string, b: string): number {
	const row = Array.from({ length: b.length + 1 }, (_, j) => j)
	for (let i = 1; i <= a.length; i++) {
		let prev = row[0]!
		row[0] = i
		for (let j = 1; j <= b.length; j++) {
			const next = row[j]!
			row[j] = Math.min(
				row[j]! + 1,
				row[j - 1]! + 1,
				prev + (a[i - 1] === b[j - 1] ? 0 : 1),
			)
			prev = next
		}
	}
	return row[b.length]!
}

/** The closest candidate within a third of the target's length (at least 3 edits). */
export function nearestCandidate(
	target: string,
	candidates: Iterable<string>,
): string | undefined {
	let best: string | undefined
	let bestDistance = Infinity
	const lower = target.toLowerCase()
	for (const candidate of candidates) {
		const d = distance(lower, candidate.toLowerCase())
		if (d < bestDistance) {
			best = candidate
			bestDistance = d
		}
	}
	return best !== undefined &&
		bestDistance <= Math.max(3, Math.floor(target.length / 3))
		? best
		: undefined
}

const MAX_SIBLINGS = 20

/**
 * The nearest OperationRef to a missing `path`, preferring its own directory,
 * and the operations of the directory the suggestion lives in.
 */
export function suggestOperationRef(
	path: string,
	refs: readonly string[],
): { didYouMean?: string; siblings: string[] } {
	const inDir = (dir: string) =>
		refs.filter(
			(ref) => ref.startsWith(dir) && !ref.slice(dir.length).includes('/'),
		)
	const dir = path.slice(0, path.lastIndexOf('/') + 1)
	let siblings = inDir(dir)
	const didYouMean = nearestCandidate(path, siblings.length ? siblings : refs)
	if (!siblings.length && didYouMean)
		siblings = inDir(didYouMean.slice(0, didYouMean.lastIndexOf('/') + 1))
	return {
		...(didYouMean ? { didYouMean } : {}),
		siblings: siblings.sort().slice(0, MAX_SIBLINGS),
	}
}
