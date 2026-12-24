---
type: Reference
title: google/play
description: Google Play Android Publisher API v3 SDK for tap.
---

# `google/play` (`@celados/tap-site-google-play`)

Full-surface SDK generated from Google's official Android Publisher API v3 Discovery document (`https://androidpublisher.googleapis.com/$discovery/rest?version=v3`), including media methods: bundle/APK/expansion-file/image uploads (`file(path)`, resumable above 5 MB) and generated APK downloads (a `TapFile` saved under `tap-files/`).

## Credentials

Shares the `google` account (`serviceAccount` JSON) with OAuth scope `https://www.googleapis.com/auth/androidpublisher`.

To authorize a Service Account, grant it access in **Google Play Console -> Users and permissions -> Invite new users** with the required app/account permissions.

## Usage in `tap` REPL

```js
// List recent reviews for an app
const reviews = await call('google/play/reviews/list', {
	packageName: 'com.example.app',
})

// Inspect a subscription purchase (v2)
const sub = await call('google/play/purchases/subscriptionsv2Get', {
	packageName: 'com.example.app',
	token: '<purchase-token>',
})

// Upload a bundle inside an edit
const edit = await call('google/play/edits/insert', {
	packageName: 'com.example.app',
})
await call('google/play/edits/bundlesUpload', {
	packageName: 'com.example.app',
	editId: edit.id,
	media: file('build/app-release.aab'),
})
```
