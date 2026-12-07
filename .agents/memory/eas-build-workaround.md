---
name: EAS build sandbox workaround
description: Known pitfalls that silently break EAS builds, plus how to read EAS logs. (Replit-sandbox workarounds removed: builds now run from GitHub Actions, see .github/workflows/eas-build.yml.)
---

## Running builds
Use the manual GitHub Actions workflow `.github/workflows/eas-build.yml` (always `--no-wait`; poll status separately).

## EAS GraphQL status query (correct schema)
```bash
curl -s -X POST https://api.expo.dev/graphql \
  -H "Authorization: Bearer $EXPO_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"query":"{ app { byId(appId: \"<APP_ID>\") { builds(offset: 0, limit: 3) { id status platform createdAt artifacts { buildUrl } } } } }"}'
```
Note: `builds` requires `offset` (Int!) and `limit` (Int!) args.

## EAS log decoding
EAS log files are Brotli-compressed JSON-lines (NOT gzip). Decode in code_execution:
```js
const zlib = await import('zlib');
const fs = await import('fs');
const data = fs.readFileSync('/tmp/eas-log.bin');
const decompressed = zlib.brotliDecompressSync(data);
const lines = decompressed.toString('utf8').split('\n').filter(Boolean);
const parsed = lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
// Filter by phase: SPIN_UP_BUILDER, INSTALL_DEPENDENCIES, PREBUILD, RUN_EXPO_DOCTOR, etc.
parsed.filter(p => p.phase === 'INSTALL_DEPENDENCIES').forEach(p => console.log(p.msg));
```
Log URLs are signed and expire in 900s — fetch immediately after getting the URL.

## npm "Exit handler never called!" — the root cause and fix
EAS Android builds crashed deterministically with `npm error Exit handler never called!` during `npm ci --include=dev`. This is a known npm internal bug triggered by specific dependency trees (in our case, `node-pty`'s native dep chain: node-gyp → glob@7 → rimraf → inflight).

**Root cause:** npm's crash is an npm-version-specific bug in their async pipeline. It happens on EAS's npm version but not locally (npm 10.9.4). Attempts that did NOT fix it: `--ignore-scripts`, `.npmrc` retry tuning, Node 22 pin, moving node-pty to optionalDependencies.

**ACTUAL FIX: Switch to pnpm.** pnpm does not have this bug.

### Switching to pnpm for EAS builds
1. Add `shamefully-hoist=true` to `.npmrc` (required for React Native/Metro compatibility)
2. Run `pnpm install --no-frozen-lockfile --ignore-scripts` to generate `pnpm-lock.yaml`
3. Delete `package-lock.json` (EAS detects pnpm when only `pnpm-lock.yaml` is present)
4. Submit build — EAS runs `pnpm install` instead of `npm ci`, which succeeds

**Going forward:** Use `pnpm install` instead of `npm install` for all local dependency management. The project now uses pnpm as its package manager.

## Known silent killers of EAS builds (all produce UNKNOWN_ERROR in Prebuild)

### 1. Invalid top-level key in eas.json
The EAS schema only allows: `cli`, `build`, `submit`. A top-level `"update"` key silently fails validation and kills the build. Remove it — channels are configured inside each build profile.

### 2. Wrong SDK package versions (caret vs tilde)
Task agents sometimes install packages with `^` (caret) instead of `~` (tilde), pulling the LATEST major version. Example: `expo-application@^56.0.3` pulls SDK 56 into an SDK 54 project.

**Fix:** Always run `npx expo install <package>` instead of `npm install <package>` for Expo packages. This resolves the correct SDK-compatible version.

Signs of wrong versions: Metro startup warns `package@X.Y.Z - expected version: ~A.B.C` with a very different major version.

**After any task agent merge that adds Expo packages, run:**
```bash
npx expo install --check
```

### 3. Nested package overrides in package.json breaking eas-cli locally
The `"overrides": { "eas-cli": { "minimatch": "5.1.9", ... } }` nested override pattern feeds eas-cli an incompatible minimatch version, causing `TypeError: (0, minimatch_1.minimatch) is not a function` when eas-cli runs locally. If this appears, remove the nested eas-cli override block entirely.

## EAS project info
- Account: `livhappierapps`, project: `edenmux`
- App ID: `fab54c51-dc11-48fc-be0b-68f8619ee11e`
- Preview build channel: `preview`, buildType: `apk`
- Runtime version policy: `appVersion` (1.0.0)
- Old account `livhappier` was deleted; project re-created under `livhappierapps` with new App ID above

**Why:** These bugs produce zero useful log output from EAS and the error code is always `UNKNOWN_ERROR`. You must know the patterns to fix them.
