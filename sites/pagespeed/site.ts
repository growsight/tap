import { defineSite } from '@celados/tap-codegen'

export const site = defineSite({
	lib: 'pagespeed',
	description:
		'Google PageSpeed Insights v5: Lighthouse lab scores and CrUX field data for a single URL (read-only).',
	allowedOrigins: ['https://pagespeedonline.googleapis.com'],
	optionalCredentials: ['apiKey'],
	spec: {
		format: 'discovery',
		file: 'spec/pagespeedonline.v5.json',
		baseUrl: 'https://pagespeedonline.googleapis.com',
	},
	transform(t) {
		// The whole API is one analysis GET (a Lighthouse run), never a mutation.
		t.effect('pagespeedapi/runpagespeed', 'read')
	},
	// PageSpeed has no free metadata endpoint, so the probe is one real (cheap
	// SEO-only) analysis: it proves the key and the quota, at the cost of a
	// Lighthouse run (~5-20 s).
	probe: {
		method: 'GET',
		path: '/pagespeedonline/v5/runPagespeed?url=https%3A%2F%2Fexample.com%2F&category=SEO',
	},
})
