import { latch, latchScheme } from '@celados/argc-latch'
import { env, file, type Resolver } from '@celados/argc/ref'
import { type Redactor, TapError } from '@celados/tap-core'

import { CONFIG_DOC, projectCommand } from './config/hints.ts'

const RESOLVERS: readonly Resolver[] = [env(), file(), latch()]

function findResolver(ref: string): Resolver | undefined {
	if (ref.startsWith('latch://'))
		return RESOLVERS.find((r) => r.scheme === latchScheme.scheme)
	if (ref.startsWith('env:')) return RESOLVERS.find((r) => r.scheme === 'env')
	if (ref.startsWith('file:')) return RESOLVERS.find((r) => r.scheme === 'file')
	return undefined
}

/** Where a reference sits: names only, never the reference or its value. */
type CredentialOrigin = {
	lib: string
	field: string
	provider: string
	/** The project the call runs in. */
	project: string
}

// Where to re-point the field; the placeholder never echoes the failing reference.
function fixCommand(origin: CredentialOrigin): string {
	return `Point "${origin.field}" of the ${origin.provider} account in tap.config.ts at a readable secret (latch://<item-uuid>#<field>); the config API: ${CONFIG_DOC}`
}

export async function resolveSecretRef(
	ref: string,
	redactor: Redactor,
	signal?: AbortSignal,
	origin?: CredentialOrigin,
): Promise<string> {
	const where = origin
		? ` "${origin.field}" of the ${origin.provider} account (${origin.lib})`
		: ''
	const data = origin ? { ...origin } : undefined
	const resolver = findResolver(ref)
	if (!resolver) {
		throw new TapError({
			kind: 'InvalidParams',
			message: `Credential${where} is not a supported reference.`,
			suggestions: [
				'Use latch://<item-uuid>#<field>, env:<VAR>, or file:<path>.',
				...(origin ? [fixCommand(origin)] : []),
			],
			...(data ? { data } : {}),
		})
	}

	const controller = new AbortController()
	const activeSignal = signal ?? controller.signal
	redactor.add(ref)
	const [result] = await resolver
		.read([ref], { signal: activeSignal })
		.catch(() => [])
	if (!result?.found)
		throw new TapError({
			kind: 'AccountNotConfigured',
			message: `Unable to resolve credential${where} from ${resolver.scheme}.`,
			suggestions: origin
				? [fixCommand(origin), projectCommand('project.get', origin.project)]
				: ['Check the reference exists and is readable (latch, env or file).'],
			...(data ? { data: { ...data, scheme: resolver.scheme } } : {}),
		})
	const value = ref.startsWith('file:') ? result.value.trim() : result.value
	redactor.add(value)
	return value
}
