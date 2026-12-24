// Contract: the DataForSEO envelope is validated before its tasks, and a
// missing task is a failed task, not a crash.
import { isTapError, TapUpstreamError } from '@celados/tap-core'
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import { siteTestKit } from '../../../packages/core/test/support/site-sdk.ts'
import * as execute from '../gen/execute.ts'

const { createSdk } = siteTestKit(execute, join(import.meta.dir, '..'))

const answering = (body: unknown) =>
	createSdk({
		fetch: async () =>
			new Response(JSON.stringify(body), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			}),
	})

const failureOf = async (run: Promise<unknown>) =>
	run.then(
		() => null,
		(error: unknown) => error,
	)

const userData = (body: unknown) =>
	failureOf(answering(body).appendix.userData())

describe('sites/dataforseo envelope', () => {
	test('an envelope without status_code fails with the HTTP status and no code', async () => {
		const error = await userData({ tasks: [{ id: 't', status_code: 20_000 }] })
		expect(error).toBeInstanceOf(TapUpstreamError)
		expect((error as TapUpstreamError).status).toBe(200)
		expect((error as TapUpstreamError).code).toBeUndefined()
	})

	test('an answer that is not an envelope fails with status 0', async () => {
		const error = await userData([1, 2])
		expect((error as TapUpstreamError).status).toBe(200)
		expect((error as TapUpstreamError).code).toBeUndefined()
	})

	test('a missing task is a failed task (status 0) with the envelope as body', async () => {
		const envelope = {
			status_code: 20_000,
			status_message: 'Ok.',
			tasks: [null],
		}
		const error = await userData(envelope)
		expect(error).toBeInstanceOf(TapUpstreamError)
		expect((error as TapUpstreamError).status).toBe(200)
		expect((error as TapUpstreamError).code).toBeUndefined()
		expect((error as TapUpstreamError).body).toEqual(envelope)
	})

	test('envelope and task codes keep their meaning', async () => {
		const envelopeFailure = await userData({
			status_code: 40_200,
			status_message: 'Payment required.',
		})
		// The HTTP status and DataForSEO's code stay apart: a 5-digit code is
		// never read as a 5xx, so a refusal is never retryable.
		expect((envelopeFailure as TapUpstreamError).status).toBe(200)
		expect((envelopeFailure as TapUpstreamError).code).toBe(40_200)
		expect((envelopeFailure as TapUpstreamError).retryable).toBe(false)
		expect((envelopeFailure as TapUpstreamError).data?.['code']).toBe(40_200)
		const taskFailure = await userData({
			status_code: 20_000,
			tasks: [
				{ id: 't', status_code: 40_501, status_message: 'Invalid Field.' },
			],
		})
		expect((taskFailure as TapUpstreamError).status).toBe(200)
		expect((taskFailure as TapUpstreamError).code).toBe(40_501)
		expect((taskFailure as TapUpstreamError).retryable).toBe(false)
		expect(isTapError(taskFailure)).toBe(true)
		expect(
			await answering({
				status_code: 20_000,
				tasks: [{ id: 't', status_code: 20_000 }],
			}).appendix.userData(),
		).toEqual({
			status_code: 20_000,
			tasks: [{ id: 't', status_code: 20_000 }],
		})
	})
})
