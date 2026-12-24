import { group } from '@celados/argc'
import * as v from 'valibot'

import { projectCommand } from '../config/hints.ts'
import { resolveTapPaths } from '../paths.ts'
import { base, reply } from './base.ts'

const name = v.pipe(
	v.string(),
	v.nonEmpty(),
	v.description('Project name from tap project.list (team/app)'),
)

export default group(
	{
		description:
			'Find, inspect and validate the projects of tap.config.ts (read-only)',
	},
	{
		list: base.command(
			{
				description:
					'Projects with their description and mounted sites; q filters by name, description, site or pinned value',
				input: v.strictObject({ q: v.optional(v.string()) }),
			},
			async ({ input, io }) => {
				const { listProjects } = await import('../config/projects.ts')
				const { config, projects } = await listProjects(
					resolveTapPaths(),
					input.q,
				)
				const first = projects.find((p) => !p.error)
				return reply(io, { projects }, [
					first
						? `Open a session: ${projectCommand('repl.create', first.project)}`
						: input.q
							? `No project matches "${input.q}". List all: tap project.list`
							: !projects.length &&
								`No projects yet: edit ${config.path} (tap @doc.peek 'config.d.ts')`,
					projects.some((p) => p.error) &&
						'Projects marked error cannot open sessions: tap project.check',
				])
			},
		),
		get: base.command(
			{
				description:
					'A project: description, readOnly, mounted sites with canonical pins, options and readiness',
				input: v.strictObject({ project: name }),
			},
			async ({ input, io }) => {
				const { getProject } = await import('../config/projects.ts')
				const view = await getProject(resolveTapPaths(), input.project)
				return reply(io, view, [
					view.status === 'ok'
						? `Open a session: ${projectCommand('repl.create', view.project)}`
						: `Fix the issues, then: ${projectCommand('project.check', view.project)}`,
					`Edit ${view.config}; the config API: tap @doc.peek 'config.d.ts'`,
				])
			},
		),
		check: base.command(
			{
				description:
					'Validate tap.config.ts offline; probe: true tests credentials live, discover: true lists the resources each account can see',
				input: v.strictObject({
					project: v.optional(name),
					site: v.optional(v.string()),
					probe: v.optional(v.boolean()),
					discover: v.optional(v.boolean()),
				}),
			},
			async ({ input, io }) => {
				const { checkProjects } = await import('../project-check.ts')
				const report = await checkProjects(input)
				return reply(io, report, [
					!report.ok &&
						`Edit ${report.config} and re-run tap project.check; the config API: tap @doc.peek 'config.d.ts'`,
					report.ok &&
						!input.probe &&
						!input.discover &&
						'Offline checks pass. Test credentials live: tap project.check "{ probe: true }"',
				])
			},
		),
		init: base.command(
			{
				description:
					'Write a starter tap.config.ts, its tsconfig.json and .types/config.d.ts (never overwrites)',
				input: v.strictObject({ path: v.optional(v.string()) }),
			},
			async ({ input, io }) => {
				const { initConfig } = await import('../config/projects.ts')
				const result = initConfig(resolveTapPaths(), input.path)
				return reply(io, result, [
					`Add a project to ${result.config}, then: tap project.check`,
					"The config API: tap @doc.peek 'config.d.ts'",
				])
			},
		),
	},
)
