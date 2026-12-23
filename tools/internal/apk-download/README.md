# Internal-only: APK download proxy

**INTERNAL-ONLY TOOLING. Never deploy, never mount on the public server, never link, never share.**

Liv's decision (Dec 23, 2026): the APK is not a distribution channel for Eden Mux.
Eden Mux ships only through the iOS App Store. Any APK exists only on Liv's
personal phone for her own testing. It is never published, linked, or offered to users.

## What is here

- `apkDownload.ts`: the hardened APK download proxy, moved unchanged (apart from
  import paths) from `server/apkDownload.ts`. It provides:
  - `GET /api/dl/apk`: 302 to the newest finished `preview` APK on expo.dev.
    Needs `ADMIN_SECRET` (`?secret=` or `x-admin-secret` header) or a valid app JWT.
  - `GET /api/dl/apk/info`: availability and failure reason.
  - `GET /api/admin/builds`: admin-only EAS build overview.
- `apkDownload.test.ts`: its unit tests (`pnpm run test:apk`).

## Status

These routes are **not registered** anywhere in the server. `server/routes.ts`
no longer imports this module, and `pnpm run server:build` does not include it.
The public server returns 404 for `/api/dl/apk`, `/api/dl/apk/info` and
`/api/admin/builds`.

If Liv ever wants to use the proxy for her own testing, run it only on a local
machine that is not reachable from the internet (for example a small local
Express app that calls `registerApkDownload(app)`), with `EXPO_TOKEN` and
`ADMIN_SECRET` set in that local environment only. Do not add it back to
`server/` and do not deploy it to Render or Replit.
