import { defineSite } from '@celados/tap-codegen'

export const site = defineSite({
	lib: 'google/play',
	description:
		'Google Play Android Publisher: edits and releases, bundle and APK uploads, store listings, reviews, in-app products, subscriptions and purchases.',
	provider: 'google',
	pins: {
		packageName: {
			description: 'Android application package name',
			unpinned: 'require-explicit',
		},
	},
	spec: {
		format: 'discovery',
		file: 'spec/androidpublisher.v3.json',
		baseUrl: 'https://androidpublisher.googleapis.com',
	},
	transform(t) {
		t.renameDomains({
			apprecovery: 'appRecovery',
			appsigning: 'appSigning',
			appstoreappsreview: 'appStoreAppsReview',
			appstorecatalog: 'appStoreCatalog',
			externaltransactions: 'externalTransactions',
			generatedapks: 'generatedApks',
			inappproducts: 'inAppProducts',
			internalappsharingartifacts: 'internalAppSharingArtifacts',
			systemapks: 'systemApks',
		})
		t.effect(
			[
				'edits/validate',
				'monetization/convertRegionPrices',
				'monetization/*BatchGet',
			],
			'read',
		)

		// 132 path + 2 appStoreAppsReview body + 1 grants/create body -> direct pin.
		t.param(
			{ hasParam: 'packageName', except: ['grants/patch'] },
			'packageName',
			{ pin: 'packageName' },
		)
		// appSigning/{enrollApp,rotateAppSigningKey} carry packageName in path `name`.
		t.param('appSigning/*', 'name', { as: 'packageName', pin: 'packageName' })
		// appStoreCatalog/recentappviewsGet carries target Play app in `playAppPackageName`.
		t.param('appStoreCatalog/recentappviewsGet', 'playAppPackageName', {
			as: 'packageName',
			pin: 'packageName',
		})
		// externalTransactions/createexternaltransaction carries exact `applications/{packageName}` in path `parent`.
		t.param('externalTransactions/createexternaltransaction', 'parent', {
			as: 'packageName',
			template: 'applications/{value}',
			pin: 'packageName',
		})

		// grants/{patch,delete} carry packageName at the end of `developers/*/users/*/grants/{pin}`.
		t.pinTemplate(['grants/patch', 'grants/delete'], 'name', {
			pin: 'packageName',
			template: 'developers/*/users/*/grants/{pin}',
		})
		// externalTransactions/{get,refund} & applications/tracksReleasesList carry `applications/{pin}/**`.
		t.pinTemplate(
			[
				'externalTransactions/getexternaltransaction',
				'externalTransactions/refundexternaltransaction',
			],
			'name',
			{ pin: 'packageName', template: 'applications/{pin}/**' },
		)
		t.pinTemplate('applications/tracksReleasesList', 'parent', {
			pin: 'packageName',
			template: 'applications/{pin}/**',
		})

		// Developer-account user management and cross-app store event feed -> blocked when pinned.
		t.blockWhenPinned('packageName', [
			'users/*',
			'appStoreCatalog/recentupdateeventsList',
		])
	},
})
