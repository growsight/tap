import { createAuthedFetch } from '@celados/tap-core'
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { siteTestKit } from '../../../packages/core/test/support/site-sdk.ts'
import * as execute from '../gen/execute.ts'

const { auth, manifest } = execute
const { createSdk, operations } = siteTestKit(
	execute,
	join(import.meta.dir, '..'),
)

async function makeServiceAccountJson(): Promise<string> {
	const pair = await crypto.subtle.generateKey(
		{
			name: 'RSASSA-PKCS1-v1_5',
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: 'SHA-256',
		},
		true,
		['sign', 'verify'],
	)
	const pkcs8 = await crypto.subtle.exportKey('pkcs8', pair.privateKey)
	const b64 = Buffer.from(pkcs8).toString('base64')
	const lines = b64.match(/.{1,64}/g)?.join('\n') ?? b64
	return JSON.stringify({
		type: 'service_account',
		client_email: 'workspace-test@example.iam.gserviceaccount.com',
		private_key: `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`,
		token_uri: 'https://oauth2.googleapis.com/token',
	})
}

type Claims = { scope?: string; sub?: string }

function harness(options: {
	credential: string
	options?: Record<string, string>
}) {
	const claims: Claims[] = []
	const calls: Array<{ method: string; url: string; auth: string | null }> = []
	const sdk = createSdk({
		fetch: createAuthedFetch({
			auth,
			allowedOrigins: manifest.allowedOrigins,
			lib: manifest.lib,
			credentials: { serviceAccount: options.credential },
			...(options.options ? { options: options.options } : {}),
			baseFetch: (async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input)
				if (url === 'https://oauth2.googleapis.com/token') {
					const body = new URLSearchParams(String(init?.body ?? ''))
					const payload = (body.get('assertion') ?? '').split('.')[1] ?? ''
					const claim = JSON.parse(
						Buffer.from(payload, 'base64url').toString('utf8'),
					) as Claims
					claims.push(claim)
					return Response.json({
						access_token: `tok_${claims.length}`,
					})
				}
				calls.push({
					method: init?.method ?? 'GET',
					url,
					auth: new Headers(init?.headers).get('authorization'),
				})
				if (url.includes('alt=media'))
					return new Response(new Uint8Array([1, 2, 3]), {
						headers: { 'content-type': 'application/pdf' },
					})
				return Response.json({ id: 'x', messages: [], items: [] })
			}) as unknown as typeof fetch,
		}),
	})
	return { sdk, claims, calls }
}

describe('sites/google-workspace', () => {
	test('requests only the called API scope and impersonates the subject', async () => {
		const { sdk, claims, calls } = harness({
			credential: await makeServiceAccountJson(),
			options: { subject: 'alice@example.com' },
		})
		await sdk.gmail.messagesList({ userId: 'me', q: 'is:unread' })
		await sdk.drive.filesList({ q: "name contains 'plan'" })
		await sdk.calendar.eventsList({ calendarId: 'primary' })
		await sdk.sheets.valuesGet({ spreadsheetId: 's1', range: 'A1:B2' })
		await sdk.gmail.labelsList({ userId: 'me' })

		expect(claims.map((c) => c.scope)).toEqual([
			'https://mail.google.com/',
			'https://www.googleapis.com/auth/drive',
			'https://www.googleapis.com/auth/calendar',
			'https://www.googleapis.com/auth/spreadsheets',
		])
		expect(claims.every((c) => c.sub === 'alice@example.com')).toBe(true)
		expect(calls.map((c) => c.url)).toEqual([
			'https://gmail.googleapis.com/gmail/v1/users/me/messages?q=is%3Aunread',
			'https://www.googleapis.com/drive/v3/files?q=name+contains+%27plan%27',
			'https://www.googleapis.com/calendar/v3/calendars/primary/events',
			'https://sheets.googleapis.com/v4/spreadsheets/s1/values/A1%3AB2',
			'https://gmail.googleapis.com/gmail/v1/users/me/labels',
		])
		// The second Gmail call reuses the cached Gmail token.
		expect(calls[4]?.auth).toBe('Bearer tok_1')
	})

	test('acts as the service account itself without a subject', async () => {
		const { sdk, claims } = harness({
			credential: await makeServiceAccountJson(),
		})
		await sdk.drive.filesList({})
		expect(claims[0]?.sub).toBeUndefined()
	})

	test('refuses a subject with an authorized_user credential instead of acting as its owner', async () => {
		const { sdk, calls } = harness({
			credential: JSON.stringify({
				type: 'authorized_user',
				client_id: 'cid',
				client_secret: 'csecret',
				refresh_token: 'rtok',
			}),
			options: { subject: 'alice@example.com' },
		})
		await expect(sdk.drive.filesList({})).rejects.toMatchObject({
			kind: 'AccountNotConfigured',
		})
		expect(calls).toEqual([])
	})

	test('splits Drive files.get into metadata and alt=media download operations', async () => {
		const byId = new Map(operations.operations.map((o) => [o.id, o]))
		expect(byId.get('google/workspace/drive/filesGet')?.response).not.toBe(
			'binary',
		)
		expect(byId.get('google/workspace/drive/filesGetMedia')).toMatchObject({
			effect: 'read',
			response: 'binary',
		})
		expect(byId.get('google/workspace/drive/revisionsGetMedia')?.response).toBe(
			'binary',
		)
		// The Discovery-wide `fields` selector is on JSON methods only.
		const names = (id: string) => byId.get(id)?.params.map((p) => p.name)
		expect(names('google/workspace/drive/aboutGet')).toContain('fields')
		expect(names('google/workspace/drive/filesGet')).toContain('fields')
		expect(names('google/workspace/drive/filesGetMedia')).not.toContain(
			'fields',
		)
		expect(names('google/workspace/gmail/messagesDelete')).not.toContain(
			'fields',
		)
		expect(byId.get('google/workspace/calendar/freebusyQuery')?.effect).toBe(
			'read',
		)
		expect(byId.get('google/workspace/sheets/getByDataFilter')?.effect).toBe(
			'read',
		)
		expect(byId.get('google/workspace/gmail/messagesSend')?.effect).toBe(
			'write',
		)

		const { sdk, calls } = harness({
			credential: await makeServiceAccountJson(),
		})
		await sdk.drive.filesGet({ fileId: 'f1' })
		const blob = await sdk.drive.filesGetMedia({ fileId: 'f1' })
		expect(calls[0]?.url).toBe('https://www.googleapis.com/drive/v3/files/f1')
		expect(new URL(calls[1]!.url).searchParams.get('alt')).toBe('media')
		expect(new Uint8Array(await (blob as Blob).arrayBuffer())).toEqual(
			new Uint8Array([1, 2, 3]),
		)
	})
})
