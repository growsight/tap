// `@celados/tap/codegen`: project the operations a downstream project picks
// (`posthog/alerts/create`, `dataforseo/serp/*`) into local typed clients and
// Valibot params schemas, from the site packages the project installed.
export {
	defineTapSdk,
	TapSdkError,
	type TapSdkConfig,
	type TapSdkTarget,
} from './config.ts'
export {
	generateTapSdk,
	type GenerateTapSdkOptions,
	type GenerateTapSdkResult,
	type GeneratedSiteFile,
} from './generate.ts'
