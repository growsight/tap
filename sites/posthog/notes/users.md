`users.retrieve({ uuid: '@me' })` works for every Personal API key, including project-scoped keys, and returns `organization.projects` (`id`, `name`) for the key owner's current organization. Use the numeric project `id` as `project_id` on project-scoped calls. `tap context.discover` and `tap context.check` use this call.

`organizations.*` reads require an organization-scoped key with `organization:read`; project-scoped keys get 403 there.
