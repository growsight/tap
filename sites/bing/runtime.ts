import {
	defineAdapter,
	defineRuntime,
	queryKey,
	siteUrlCodec,
} from '@celados/tap-core'

const WCF_DATE_RE = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/

function normalizeWcfDates(value: unknown): unknown {
	if (typeof value === 'string') {
		const match = WCF_DATE_RE.exec(value)
		if (match?.[1]) {
			const ms = Number(match[1])
			if (Number.isFinite(ms)) return new Date(ms).toISOString()
		}
		return value
	}
	if (Array.isArray(value)) return value.map(normalizeWcfDates)
	if (typeof value === 'object' && value !== null) {
		const out: Record<string, unknown> = {}
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[k] = normalizeWcfDates(v)
		}
		return out
	}
	return value
}

export const runtime = defineRuntime({
	auth: queryKey({ param: 'apikey' }),
	codecs: {
		siteUrl: siteUrlCodec({ name: 'siteUrl' }),
	},
	adapter: defineAdapter({
		fallback: {
			normalizeResponse(_op, payload) {
				return normalizeWcfDates(payload)
			},
		},
	}),
})
