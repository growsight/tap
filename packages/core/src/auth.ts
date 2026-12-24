import type { DeclarativeAsyncTaskConfig } from './async-task.ts'
import type { CodecRegistry } from './contract/codec.ts'
import type { CursorPaginationConfig } from './pagination.ts'
import type { Redactor } from './redaction.ts'
import type { ProtocolAdapter } from './runtime.ts'

import { decodeBase64, encodeBase64, encodeBase64Url } from './base64.ts'
import { TapError } from './errors.ts'
import { type FetchLike, withoutRedirects } from './transport.ts'

export type AuthContext = {
	url: URL
	headers: Headers
	credentials: Readonly<Record<string, string>>
	options: Readonly<Record<string, string>>
	redactor: Redactor
	signal: AbortSignal
	cache: Map<string, string>
	fetch: FetchLike
}

export type AuthMiddleware = {
	readonly name: string
	readonly requiredCredentials: readonly string[]
	apply: (ctx: AuthContext) => Promise<void> | void
}

export type SiteRuntime = {
	readonly auth: AuthMiddleware
	readonly codecs?: CodecRegistry
	readonly adapter?: ProtocolAdapter
	readonly pagination?: CursorPaginationConfig
	readonly asyncTasks?: Readonly<Record<string, DeclarativeAsyncTaskConfig>>
}

export function defineAuth(spec: AuthMiddleware): AuthMiddleware {
	return spec
}

export function defineRuntime<T extends SiteRuntime>(spec: T): T {
	return spec
}

export function bearer(options?: {
	credentialKey?: string
	header?: string
	prefix?: string
}): AuthMiddleware {
	const credentialKey = options?.credentialKey ?? 'apiKey'
	const header = options?.header ?? 'authorization'
	const prefix = options?.prefix ?? 'Bearer '
	return defineAuth({
		name: 'bearer',
		requiredCredentials: [credentialKey],
		apply(ctx) {
			const token = ctx.credentials[credentialKey] ?? ''
			ctx.redactor.add(token)
			ctx.headers.set(header, `${prefix}${token}`)
		},
	})
}

export function queryKey(options: {
	param: string
	credentialKey?: string
}): AuthMiddleware {
	const credentialKey = options.credentialKey ?? 'apiKey'
	return defineAuth({
		name: 'query-key',
		requiredCredentials: [credentialKey],
		apply(ctx) {
			const token = ctx.credentials[credentialKey] ?? ''
			ctx.redactor.add(token)
			ctx.url.searchParams.set(options.param, token)
		},
	})
}

export function basic(options?: {
	usernameKey?: string
	passwordKey?: string
}): AuthMiddleware {
	const usernameKey = options?.usernameKey ?? 'login'
	const passwordKey = options?.passwordKey ?? 'password'
	return defineAuth({
		name: 'basic',
		requiredCredentials: [usernameKey, passwordKey],
		apply(ctx) {
			const user = ctx.credentials[usernameKey] ?? ''
			const pass = ctx.credentials[passwordKey] ?? ''
			ctx.redactor.addBasicPair(user, pass)
			const b64 = encodeBase64(`${user}:${pass}`)
			ctx.headers.set('authorization', `Basic ${b64}`)
		},
	})
}

export function extraHeaders(
	map: Readonly<Record<string, { credentialKey?: string; optionKey?: string }>>,
): AuthMiddleware {
	const requiredCredentials: string[] = []
	for (const source of Object.values(map)) {
		if (
			source.credentialKey &&
			!requiredCredentials.includes(source.credentialKey)
		) {
			requiredCredentials.push(source.credentialKey)
		}
	}
	return defineAuth({
		name: 'extra-headers',
		requiredCredentials,
		apply(ctx) {
			for (const [headerName, source] of Object.entries(map)) {
				const value = source.credentialKey
					? ctx.credentials[source.credentialKey]
					: source.optionKey
						? ctx.options[source.optionKey]
						: undefined
				if (typeof value === 'string' && value) {
					if (source.credentialKey) ctx.redactor.add(value)
					ctx.headers.set(headerName, value)
				}
			}
		},
	})
}

export function composeAuth(
	...middlewares: readonly AuthMiddleware[]
): AuthMiddleware {
	const requiredCredentials: string[] = []
	for (const mw of middlewares) {
		for (const key of mw.requiredCredentials) {
			if (!requiredCredentials.includes(key)) requiredCredentials.push(key)
		}
	}
	return defineAuth({
		name: middlewares.map((m) => m.name).join('+'),
		requiredCredentials,
		async apply(ctx) {
			for (const mw of middlewares) {
				await mw.apply(ctx)
			}
		},
	})
}

const ALLOWED_GOOGLE_TOKEN_ORIGINS = new Set([
	'https://oauth2.googleapis.com',
	'https://www.googleapis.com',
])

function pemToDer(pem: string): ArrayBuffer {
	const body = pem
		.replace(/-----BEGIN [A-Z ]+-----/g, '')
		.replace(/-----END [A-Z ]+-----/g, '')
		.replace(/\s+/g, '')
	const bytes = decodeBase64(body)
	return bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength,
	) as ArrayBuffer
}

export async function exchangeGoogleAccessToken(options: {
	rawJson: string
	scopes: readonly string[]
	/** User a domain-wide-delegated service account acts as (JWT `sub`). */
	subject?: string
	redactor: Redactor
	signal: AbortSignal
	fetch: FetchLike
}): Promise<string> {
	const { rawJson, scopes, subject, redactor, signal } = options
	// The assertion and the refresh token are secrets: no redirects.
	const exchange = withoutRedirects('google-oauth', options.fetch)
	let parsed: Record<string, unknown>
	try {
		parsed = JSON.parse(rawJson) as Record<string, unknown>
	} catch {
		redactor.add(rawJson)
		if (subject) throw subjectUnsupported('a raw access token')
		return rawJson
	}

	const type = parsed['type']
	if (type === 'service_account') {
		const clientEmail = String(parsed['client_email'] ?? '')
		const privateKeyPem = String(parsed['private_key'] ?? '')
		const tokenUri = String(
			parsed['token_uri'] ?? 'https://oauth2.googleapis.com/token',
		)
		if (!clientEmail || !privateKeyPem) {
			throw new TapError({
				kind: 'AccountNotConfigured',
				message:
					'Invalid Google service_account JSON: missing client_email or private_key.',
			})
		}
		const tokenOrigin = new URL(tokenUri).origin
		if (!ALLOWED_GOOGLE_TOKEN_ORIGINS.has(tokenOrigin)) {
			throw new TapError({
				kind: 'OriginDenied',
				message: `Refused Google token exchange against disallowed token_uri origin "${tokenOrigin}".`,
			})
		}
		redactor.add(privateKeyPem)

		const now = Math.floor(Date.now() / 1000)
		const header = encodeBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
		const claim = encodeBase64Url(
			JSON.stringify({
				iss: clientEmail,
				...(subject ? { sub: subject } : {}),
				scope: scopes.join(' '),
				aud: tokenUri,
				iat: now,
				exp: now + 3600,
			}),
		)
		const signingInput = `${header}.${claim}`
		const key = await crypto.subtle.importKey(
			'pkcs8',
			pemToDer(privateKeyPem),
			{ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
			false,
			['sign'],
		)
		const sig = await crypto.subtle.sign(
			'RSASSA-PKCS1-v1_5',
			key,
			new TextEncoder().encode(signingInput),
		)
		const assertion = `${signingInput}.${encodeBase64Url(new Uint8Array(sig))}`

		const res = await exchange(tokenUri, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
				assertion,
			}).toString(),
			signal,
		})
		const body = (await res.json()) as Record<string, unknown>
		if (!res.ok || typeof body['access_token'] !== 'string') {
			throw new TapError({
				kind: 'UpstreamApiError',
				message: `Google service_account token exchange failed (${res.status}): ${JSON.stringify(body)}`,
			})
		}
		const token = body['access_token']
		redactor.add(token)
		return token
	}

	if (type === 'authorized_user') {
		if (subject) throw subjectUnsupported('an authorized_user credential')
		const clientId = String(parsed['client_id'] ?? '')
		const clientSecret = String(parsed['client_secret'] ?? '')
		const refreshToken = String(parsed['refresh_token'] ?? '')
		if (!clientId || !clientSecret || !refreshToken) {
			throw new TapError({
				kind: 'AccountNotConfigured',
				message:
					'Invalid Google authorized_user JSON: missing client_id, client_secret, or refresh_token.',
			})
		}
		redactor.add(clientSecret)
		redactor.add(refreshToken)

		const res = await exchange('https://oauth2.googleapis.com/token', {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				grant_type: 'refresh_token',
				client_id: clientId,
				client_secret: clientSecret,
				refresh_token: refreshToken,
			}).toString(),
			signal,
		})
		const body = (await res.json()) as Record<string, unknown>
		if (!res.ok || typeof body['access_token'] !== 'string') {
			throw new TapError({
				kind: 'UpstreamApiError',
				message: `Google authorized_user token refresh failed (${res.status}): ${JSON.stringify(body)}`,
			})
		}
		const token = body['access_token']
		redactor.add(token)
		return token
	}

	throw new TapError({
		kind: 'AccountNotConfigured',
		message: `Unsupported Google credential JSON type "${String(type)}". Expected "service_account" or "authorized_user".`,
	})
}

function subjectUnsupported(credential: string): TapError {
	return new TapError({
		kind: 'AccountNotConfigured',
		message: `A Google subject (domain-wide delegation) needs a service_account credential, but the account holds ${credential}.`,
		suggestions: [
			'Bind a service_account JSON with domain-wide delegation, or clear the subject option to act as the credential owner.',
		],
	})
}

export function googleOauth(options: {
	scopes: readonly string[]
	credentialKey?: string
	/** Site option holding the user a domain-wide-delegated service account acts as. */
	subjectOption?: string
}): AuthMiddleware {
	const credentialKey = options.credentialKey ?? 'serviceAccount'
	return defineAuth({
		name: 'google-oauth',
		requiredCredentials: [credentialKey],
		async apply(ctx) {
			const configured = options.subjectOption
				? ctx.options[options.subjectOption]
				: undefined
			const subject =
				typeof configured === 'string' && configured ? configured : undefined
			const cacheKey = `google-oauth:${options.scopes.join(' ')}${subject ? `:${subject}` : ''}`
			let token = ctx.cache.get(cacheKey)
			if (!token) {
				token = await exchangeGoogleAccessToken({
					rawJson: ctx.credentials[credentialKey] ?? '',
					scopes: options.scopes,
					...(subject ? { subject } : {}),
					redactor: ctx.redactor,
					signal: ctx.signal,
					fetch: ctx.fetch,
				})
				ctx.cache.set(cacheKey, token)
			}
			ctx.headers.set('authorization', `Bearer ${token}`)
		},
	})
}
