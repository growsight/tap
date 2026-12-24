import { defineSite } from '@celados/tap-codegen'

export const site = defineSite({
	lib: 'posthog',
	description:
		'PostHog Cloud: HogQL queries, insights and dashboards, events and persons, feature flags, experiments, surveys, session recordings and data warehouse.',
	allowedOrigins: ['https://us.posthog.com', 'https://eu.posthog.com'],
	pins: {
		projectId: {
			description: 'PostHog project ID',
			unpinned: 'require-explicit',
			// Project-scoped keys are refused on /api/organizations/; /api/users/@me/
			// works for every key and lists the current organization's projects.
			discover: {
				operationId: 'posthog/users/retrieve',
				params: { uuid: '@me' },
				itemsPath: 'organization.projects',
				idPath: 'id',
				namePath: 'name',
			},
		},
	},
	options: {
		region: {
			description: 'PostHog Cloud region of the API key: us (default) or eu',
			on: 'account',
			default: 'us',
			values: ['us', 'eu'],
		},
	},
	spec: {
		format: 'openapi',
		file: 'spec/posthog.json',
		baseUrl: 'https://us.posthog.com',
	},
	transform(t) {
		// HogQL / query-node execution is a read-only POST (`query:read` scope).
		t.effect('query/create', 'read')
		// GETs that start a flow or mint a credential-bearing link upstream.
		t.effect(
			[
				'integrations/authorizeRetrieve',
				'mcpServerInstallations/authorizeRetrieve',
				'users/start2faSetupRetrieve',
				'users/twoFactorStartSetupRetrieve',
				'externalDataDestinations/connectLinkRetrieve',
				'externalDataSources/connectLinkRetrieve',
				'warehouseMigrations/connectLinkRetrieve',
				// "the first visit starts a run"
				'evaluationSuggestions/list',
			],
			'write',
		)
		// 2,684 project-scoped routes -> direct pin on path `project_id`.
		t.param({ path: '/api/projects/{project_id}/**' }, 'project_id', {
			pin: 'projectId',
		})
		// Organization, billing, user-mutation and cross-project routes -> blocked when pinned.
		t.blockWhenPinned(
			'projectId',
			{
				path: [
					'/api/organizations/**',
					'/api/billing/**',
					'/api/users/**',
					'/api/user/**',
					'/api/user_facet_settings/**',
					'/api/user_home_settings/**',
					'/api/reminders/**',
					'/api/revoke_leaked_key/**',
					'/api/code/**',
					'/api/llm_analytics/**',
				],
			},
			{
				except: [
					'users/retrieve',
					'organizations/list',
					'code/sandboxPricingList',
				],
			},
		)
		// Discovery & public catalog endpoints -> unscoped.
		t.unscoped('projectId', [
			'users/retrieve',
			'organizations/list',
			'hogFunctionTemplates/publicHogFunctionTemplatesList',
			'code/sandboxPricingList',
			'wizard/toolCatalogList',
		])
	},
	probe: {
		method: 'GET',
		path: '/api/users/@me/',
	},
})
