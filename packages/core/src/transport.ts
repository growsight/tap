import { TapError } from './errors.ts'

// The callable part of fetch: what the global fetch of Bun, Node and Workers
// all satisfy (Bun's `typeof fetch` also demands `preconnect`).
export type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>

const REDIRECTS = new Set([301, 302, 303, 307, 308])

// Whether a response answered with `redirect: 'manual'` is a redirect to
// refuse. Google's resumable upload answers a chunk with 308 "Resume
// Incomplete" and no Location: that is progress, not a redirect.
export function isRedirect(response: Response): boolean {
	if (response.type === 'opaqueredirect') return true
	if (!REDIRECTS.has(response.status)) return false
	return !(response.status === 308 && !response.headers.has('location'))
}

export function redirectRefused(lib: string, status: number, url: string) {
	return new TapError({
		kind: 'OriginDenied',
		message: `Refused to follow a ${status} redirect from ${new URL(url).origin} for ${lib}: credentials are never re-sent.`,
		data: { lib, origin: new URL(url).origin },
	})
}

// Every request that carries a secret (resource calls, token exchanges) goes
// through this: a redirect is refused, never followed, so credentials never
// reach a Location of the server's choosing. `redirect: 'error'` says the same
// but Workers implement only 'follow' and 'manual'. The fetch is always
// called unbound: Workers reject a global fetch invoked as a method of
// another object ("Illegal invocation").
export function withoutRedirects(lib: string, base?: FetchLike): FetchLike {
	return async (input, init) => {
		const manual: RequestInit = { ...init, redirect: 'manual' }
		const response = await (base ? base(input, manual) : fetch(input, manual))
		if (isRedirect(response))
			throw redirectRefused(
				lib,
				response.status,
				input instanceof Request ? input.url : String(input),
			)
		return response
	}
}
