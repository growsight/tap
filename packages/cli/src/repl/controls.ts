// `repl.create` takes the project the session acts in. The store keeps it
// beside the session; every turn re-reads that project from tap.config.ts.
import * as v from 'valibot'

const SEGMENT = '[a-z0-9]+(?:-[a-z0-9]+)*'

export const create = {
	project: v.pipe(
		v.string(),
		v.regex(
			new RegExp(`^${SEGMENT}(?:/${SEGMENT})*$`),
			'Expected a project name (kebab-case segments joined by "/").',
		),
		v.description(
			'Project from tap project.list; every turn acts with its sites, pins and readOnly.',
		),
	),
}

export const examples = [
	"tap repl.create --project acme/web --purpose 'check weekly metrics'",
]
