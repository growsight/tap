// Follow-up lines shared by every config-related error and reply.

/** Where the config API is documented. */
export const CONFIG_DOC = "tap @doc.peek 'config.d.ts'"

/** The config path and its API reference: every config hint ends with them. */
export function configHints(path: string): string[] {
	return [`Edit ${path}; the config API: ${CONFIG_DOC}`]
}

/** `tap <command> "{ project: '<name>' }"`. */
export function projectCommand(command: string, project: string): string {
	return `tap ${command} "{ project: '${project}' }"`
}
