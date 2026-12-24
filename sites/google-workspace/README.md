---
type: Reference
title: google/workspace
description: Google Workspace SDK for tap (Gmail, Drive, Calendar, Sheets) generated from Google's Discovery documents.
---

# `google/workspace` (`@celados/tap-site-google-workspace`)

Full-surface SDK generated from the official Discovery documents for Gmail v1, Drive v3, Calendar v3 and Sheets v4, one domain each (`gmail`, `drive`, `calendar`, `sheets`). Snapshots come from `scripts/sync-spec.ts`. Gmail and Sheets drop their single top-level resource: `gmail.messagesList`, not `gmail.usersMessagesList`.

## Credentials

Shares the `google` account (`serviceAccount` credential). The credential is one of:

- **Service account with domain-wide delegation** (team/unattended use): set the `subject` scope field on the context to the Workspace user to act as (`tap context.set` scope `google/workspace: { subject: 'alice@example.com' }`); the JWT carries it as `sub`. In the Admin console (Security → API controls → Domain-wide delegation) authorize the SA client ID for the scopes of the APIs you use:
  - Gmail `https://mail.google.com/`
  - Drive `https://www.googleapis.com/auth/drive`
  - Calendar `https://www.googleapis.com/auth/calendar`
  - Sheets `https://www.googleapis.com/auth/spreadsheets`

  Each call requests only its own API's scope, so an undelegated API fails alone. Without `subject` the SA acts as itself (its own empty Drive; Gmail is unavailable).

- **`authorized_user` JSON** (one personal account): e.g. from `gcloud auth application-default login --client-id-file=<oauth-client.json> --scopes=<the scopes above>`. It keeps the scopes granted at consent; `subject` must stay unset (tap refuses rather than silently act as the token owner). Google requires the OAuth client to be created with **Use this client for an AI-powered agent** for agent use.

## Usage in `tap` REPL

```js
const unread = await call('google/workspace/gmail/messagesList', {
	userId: 'me',
	q: 'is:unread newer_than:1d',
})
const files = await call('google/workspace/drive/filesList', {
	q: "name contains 'plan' and trashed = false",
	fields: 'files(id,name,mimeType)',
})
const pdf = await call('google/workspace/drive/filesGetMedia', {
	fileId: files.files[0].id,
}) // a TapFile saved under tap-files/; pdf.read('bytes') reads it
const doc = await call('google/workspace/drive/filesExport', {
	fileId: '<google-doc-id>',
	mimeType: 'text/markdown',
})
const events = await call('google/workspace/calendar/eventsList', {
	calendarId: 'primary',
	timeMin: new Date().toISOString(),
	singleEvents: true,
	orderBy: 'startTime',
})
const values = await call('google/workspace/sheets/valuesGet', {
	spreadsheetId: '<id>',
	range: 'Sheet1!A1:D20',
})
```

Discovery methods that answer either JSON or bytes (`files.get`, `revisions.get`) become two operations: `filesGet` returns metadata, `filesGetMedia` downloads the content (`alt=media`).

## Probe

`tap context.check` lists the subject's calendars (`calendar.calendarListList`), so the Calendar scope must be delegated/granted.

## Refresh

```bash
bun sites/google-workspace/scripts/sync-spec.ts && bun run codegen
```
