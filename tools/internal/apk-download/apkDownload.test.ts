import test from "node:test";
import assert from "node:assert/strict";
import { clearBuildsCache, fetchLatestApkBuild, isTrustedApkUrl, ApkDownloadError } from "./apkDownload";

const realFetch = globalThis.fetch;
const apk = (id: string, createdAt: string, url: string, profile = "preview", platform = "ANDROID") => ({
  id, platform, status: "FINISHED", buildProfile: profile, createdAt, completedAt: createdAt, artifacts: { buildUrl: url },
});

function mockEas(builds: unknown[] | null, status = 200, errors?: unknown[]) {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(errors ? { errors } : { data: { app: { byId: builds ? { builds } : null } } }), { status })) as typeof fetch;
}

test("isTrustedApkUrl only allows https expo.dev .apk", () => {
  assert.equal(isTrustedApkUrl("https://expo.dev/artifacts/eas/a.apk"), true);
  assert.equal(isTrustedApkUrl("https://x.expo.dev/a.apk"), true);
  assert.equal(isTrustedApkUrl("https://evil.com/a.apk"), false);
  assert.equal(isTrustedApkUrl("https://expo.dev.evil.com/a.apk"), false);
  assert.equal(isTrustedApkUrl("http://expo.dev/a.apk"), false);
  assert.equal(isTrustedApkUrl("https://expo.dev/a.aab"), false);
  assert.equal(isTrustedApkUrl(null), false);
});

test("picks newest preview APK", async () => {
  process.env.EXPO_TOKEN = "test-token";
  process.env.EAS_PROJECT_ID = "p";
  clearBuildsCache();
  mockEas([
    apk("old", "2026-08-01T00:00:00Z", "https://expo.dev/artifacts/eas/old.apk"),
    apk("aab", "2026-12-05T00:00:00Z", "https://expo.dev/artifacts/eas/x.aab", "production"),
    apk("new", "2026-12-01T00:00:00Z", "https://expo.dev/artifacts/eas/new.apk"),
  ]);
  try {
    assert.equal((await fetchLatestApkBuild()).id, "new");
  } finally {
    globalThis.fetch = realFetch;
  }
});

async function failureCode(): Promise<string> {
  clearBuildsCache();
  try {
    await fetchLatestApkBuild();
    return "none";
  } catch (err) {
    assert.ok(err instanceof ApkDownloadError);
    return err.code;
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("surfaces distinct failure reasons instead of a silent false", async () => {
  process.env.EAS_PROJECT_ID = "p";
  delete process.env.EXPO_TOKEN;
  assert.equal(await failureCode(), "token_missing");

  process.env.EXPO_TOKEN = "test-token";
  mockEas(null, 401);
  assert.equal(await failureCode(), "token_rejected");

  mockEas(null, 200, [{ message: "Authentication required" }]);
  assert.equal(await failureCode(), "token_rejected");

  mockEas(null);
  assert.equal(await failureCode(), "project_not_found");

  mockEas([apk("a", "2026-12-01T00:00:00Z", "https://evil.com/a.apk")]);
  assert.equal(await failureCode(), "no_apk");
});
