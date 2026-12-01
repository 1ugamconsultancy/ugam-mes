# Per-plant page visibility

Superadmin → select an organization → **Page Visibility** → choose a plant. Each SHOW / HIDE switch saves immediately. All 37 pages (including linked subpages and the legacy Inventory route) default to SHOW. Existing role restrictions still apply. Login, logout, and superadmin governance cannot be hidden.

Hidden pages are removed from navigation and blocked by the frontend route gate. This is a page-availability feature, not a replacement for backend authorization. Existing API permissions are unchanged. Ordinary users fetch settings on login/reload, navigation, and window focus; initial read failures block page rendering with Retry. An already-open page updates on the next navigation or focus event.

## Deployment order

1. Deploy the backend first. Its Docker image includes `backend/migrations/20261201_page_visibility.sql`, which runs automatically after database bootstrap. It is a single atomic, idempotent statement creating an empty table; no existing settings or plant data change. It can also be applied manually through the normal database deployment channel.
2. Wait for `/health` to report both `databaseOnline: true` and `pageVisibilityReady: true`, then verify authenticated GET `/enterprise/page-visibility` and superadmin GET/PATCH `/enterprise/plants/:id/page-visibility`.
3. Deploy the frontend. Do not deploy it before the migration/backend: unavailable settings deliberately block ordinary page rendering.
4. On a designated test plant, hide and restore a page; verify an ordinary user's navigation, direct URL, reload, and a second plant's isolation.

PATCH body: `{ "pageKey": "/quality", "visible": false }`. Responses contain `{ "plantId": "…", "pages": { "/quality": false, "…": true } }`. Only superadmins can use plant-specific endpoints. The current-plant endpoint derives its scope from authentication. Unknown keys, non-boolean values, and additional body properties are rejected. Archived plants/organizations cannot be modified.

For rollback, restore the previous frontend first. The additive table can remain in place, preserving settings for a later release.

## Local verification

From `backend`: `node node_modules/typescript/lib/tsc.js --outDir .security-build --incremental false`, then `node --test test/page-visibility.test.cjs test/security-access.test.cjs`.

From `frontend`: `node --test test/page-visibility.test.cjs test/enterprise-explorer.test.cjs`, then `npm run build`.

For visual and interaction checks, start Vite and open `/test/page-visibility.preview.html`. This development-only fixture renders the actual panel and route gate with simulated APIs and no production data. It supports two plants, read/save failures, role switching, dark mode, default routes, and the all-pages-hidden case. Fixture settings use a separate local storage key. It is not included in the production build.
