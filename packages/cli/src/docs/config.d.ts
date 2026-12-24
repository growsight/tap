/**
 * @file The `tap.config.ts` API (`@celados/tap/config`). Accounts are
 * plain variables; a project is a flat list of site bindings; the file
 * default-exports `defineTap({ ... })`. tap builds this module from the
 * installed sites when it loads the config, and checks every argument at
 * runtime: an unknown key fails its project with a did-you-mean.
 * `tap project.check` validates the file offline after every edit.
 *
 * - Credentials are references (`latch://<item>#<field>`, `env:<VAR>`,
 *   `file:<path>`), resolved per call; plaintext is refused. A site
 *   resolves only its own credential keys from a shared account.
 * - Pins fix a site to resources: one value is filled in when a call omits
 *   the param, several make the caller choose, anything else is refused.
 *   Values are loose input (`'111'` or `'properties/111'`); the site's
 *   codec stores the canonical form (`tap project.get` shows it).
 * - A site listed twice in one project fails it (`DUPLICATE_SITE`): keep
 *   overridden sites out of a shared base array, or use a factory function.
 * - `readOnly: true` on a project refuses every upstream write.
 */

/** A secret reference, resolved at call time: `latch://<item>#<field>`, `env:<VAR>` or `file:<path>`. */
export type Ref = `latch://${string}` | `env:${string}` | `file:${string}`

/** One pinned value or several (never an empty list); loose input, canonicalized by the site's codec. */
export type Pin = string | readonly string[]

declare const brand: unique symbol

/** Credentials (and account options) of one provider, shared by its sites. */
export type Account<P extends string = string> = {
	readonly [brand]: 'account'
	readonly provider: P
}

/** A site mounted in a project, with its account, pins and options. */
export type Site<S extends string = string> = {
	readonly [brand]: 'site'
	readonly site: S
}

export type Project = { readonly [brand]: 'project' }

export type TapConfig = { readonly [brand]: 'tap' }

/**
 * The config: project name (lowercase kebab-case segments joined by `/`)
 * to a project, or a bare list of sites when it needs no description or
 * readOnly.
 * @example export default defineTap({ 'acme/web': [ahrefs(acmeAhrefs), pagespeed()] })
 */
export declare function defineTap(
	projects: Record<string, Project | readonly Site[]>,
): TapConfig

/**
 * A project: what a REPL session sees as `tap.project`, `tap.sites` and
 * `tap.pins`; `readOnly: true` refuses every upstream write.
 */
export declare function project(input: {
	description?: string
	readOnly?: boolean
	sites: readonly Site[]
}): Project

/** An account of any provider, by name: credentials, then account options. */
export declare function account(
	provider: string,
	credentials: Record<string, Ref>,
	options?: Record<string, string>,
): Account

/** Any installed site by path, for paths that are not identifiers or not installed yet. */
export declare function site(
	site: string,
	account?: Account,
	options?: Record<string, Pin>,
): Site

/** The ahrefs site and its account. */
export declare const ahrefs: {
	/** ahrefs: Ahrefs API v3: backlinks, referring domains, organic keywords, keyword research, SERP overview, rank tracking, site audit and brand radar. */
	(account: Account<'ahrefs'>): Site<'ahrefs'>
	/** An account for ahrefs. */
	account(credentials: {
		/** Used by ahrefs. */
		apiKey: Ref
	}): Account<'ahrefs'>
}

/** The bing site and its account. */
export declare const bing: {
	/** bing: Bing Webmaster Tools: site verification, search traffic and query stats, crawl issues, sitemaps, URL submission and blocked URLs. */
	(
		account: Account<'bing'>,
		options?: {
			/** Pin: Bing Webmaster site URL. */
			siteUrl?: Pin
		},
	): Site<'bing'>
	/** An account for bing. */
	account(credentials: {
		/** Used by bing. */
		apiKey: Ref
	}): Account<'bing'>
}

/** The dataforseo site and its account. */
export declare const dataforseo: {
	/** dataforseo: DataForSEO v3: SERP results, keyword volume and ideas, competitor and domain analytics, backlinks, on-page crawls, AI optimization, app and merchant data. */
	(account: Account<'dataforseo'>): Site<'dataforseo'>
	/** An account for dataforseo. */
	account(credentials: {
		/** Used by dataforseo. */
		login: Ref
		/** Used by dataforseo. */
		password: Ref
	}): Account<'dataforseo'>
}

/** Sites under google/: google/ads, google/analytics, google/play, google/searchconsole, google/workspace. */
export declare const google: {
	/** An account for google/ads, google/analytics, google/play, google/searchconsole, google/workspace. */
	account(credentials: {
		/** Used by google/ads, google/analytics, google/play, google/searchconsole, google/workspace. */
		serviceAccount: Ref
		/** Used by google/ads. */
		developerToken?: Ref
	}): Account<'google'>
	/** google/ads: Google Ads API v26: GAQL reporting, campaign, ad group, ad and keyword mutations, keyword planning and audience insights. */
	ads(
		account: Account<'google'>,
		options?: {
			/** Pin: Google Ads customer ID. */
			customerId?: Pin
			/** Option: Google Ads manager customer ID for the login-customer-id header. */
			loginCustomerId?: string
		},
	): Site<'google/ads'>
	/** google/analytics: Google Analytics 4: Data API reports (standard, realtime, funnel) and Admin API (properties, data streams, key events, audiences). */
	analytics(
		account: Account<'google'>,
		options?: {
			/** Pin: GA4 property resource name. */
			property?: Pin
		},
	): Site<'google/analytics'>
	/** google/play: Google Play Android Publisher: edits and releases, bundle and APK uploads, store listings, reviews, in-app products, subscriptions and purchases. */
	play(
		account: Account<'google'>,
		options?: {
			/** Pin: Android application package name. */
			packageName?: Pin
		},
	): Site<'google/play'>
	/** google/searchconsole: Google Search Console: search analytics (queries, pages, clicks, impressions, position), sitemaps, URL inspection and verified sites. */
	searchconsole(
		account: Account<'google'>,
		options?: {
			/** Pin: Search Console URL-prefix or domain property. */
			siteUrl?: Pin
		},
	): Site<'google/searchconsole'>
	/** google/workspace: Google Workspace: Gmail (messages, threads, drafts, labels, settings), Drive (files, permissions, shared drives, comments), Calendar (events, calendars, ACL, free/busy) and Sheets (spreadsheets, values). */
	workspace(
		account: Account<'google'>,
		options?: {
			/** Option: Workspace user email a domain-wide-delegated service account acts as (JWT `sub`); needs a service_account credential. */
			subject?: string
		},
	): Site<'google/workspace'>
}

/** The hubspot site and its account. */
export declare const hubspot: {
	/** hubspot: HubSpot public API: CRM objects (contacts, companies, deals, tickets), associations, properties, lists, marketing forms, emails and campaigns, CMS, automation and files. */
	(account: Account<'hubspot'>): Site<'hubspot'>
	/** An account for hubspot. */
	account(credentials: {
		/** Used by hubspot. */
		accessToken: Ref
	}): Account<'hubspot'>
}

/** Sites under meta/: meta/graph. */
export declare const meta: {
	/** An account for meta/graph. */
	account(credentials: {
		/** Used by meta/graph. */
		accessToken: Ref
		/** Used by meta/graph. */
		appSecret: Ref
	}): Account<'meta'>
	/** meta/graph: Meta Graph API v27.0: ad accounts, campaigns, ad sets, ads and insights, Conversions API, Pages, Instagram, Business Manager and catalogs. */
	graph(
		account: Account<'meta'>,
		options?: {
			/** Pin: Meta ad account ID. */
			adAccountId?: Pin
			/** Pin: Meta pixel ID. */
			pixelId?: Pin
		},
	): Site<'meta/graph'>
}

/** The pagespeed site and its account. */
export declare const pagespeed: {
	/** pagespeed: Google PageSpeed Insights v5: Lighthouse lab scores and CrUX field data for a single URL (read-only). */
	(): Site<'pagespeed'>
	/** pagespeed: Google PageSpeed Insights v5: Lighthouse lab scores and CrUX field data for a single URL (read-only). */
	(account: Account<'pagespeed'>): Site<'pagespeed'>
	/** An account for pagespeed. */
	account(credentials: {
		/** Used by pagespeed. */
		apiKey?: Ref
	}): Account<'pagespeed'>
}

/** The posthog site and its account. */
export declare const posthog: {
	/** posthog: PostHog Cloud: HogQL queries, insights and dashboards, events and persons, feature flags, experiments, surveys, session recordings and data warehouse. */
	(
		account: Account<'posthog'>,
		options?: {
			/** Pin: PostHog project ID. */
			projectId?: Pin
		},
	): Site<'posthog'>
	/** An account for posthog. */
	account(credentials: {
		/** Used by posthog. */
		apiKey: Ref
		/** PostHog Cloud region of the API key: us (default) or eu (default "us"). */
		region?: 'us' | 'eu'
	}): Account<'posthog'>
}
