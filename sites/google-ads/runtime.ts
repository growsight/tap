import {
	composeAuth,
	defineAuth,
	defineRuntime,
	digitsCodec,
	extraHeaders,
	googleOauth,
} from '@celados/tap-core'

export const runtime = defineRuntime({
	auth: composeAuth(
		googleOauth({ scopes: ['https://www.googleapis.com/auth/adwords'] }),
		extraHeaders({
			'developer-token': { credentialKey: 'developerToken' },
		}),
		defineAuth({
			name: 'google-ads-login-customer',
			requiredCredentials: [],
			apply(ctx) {
				const id = ctx.options['loginCustomerId']
				if (typeof id === 'string')
					ctx.headers.set('login-customer-id', id.replaceAll('-', ''))
			},
		}),
	),
	codecs: {
		adsCustomer: digitsCodec(['1234567890'], {
			stripPrefixes: ['customers/'],
			stripChars: ['-'],
			name: 'adsCustomer',
		}),
	},
})
