/**
 * APK download proxy + EAS build status — the single module behind
 *   GET /api/dl/apk        (302 redirect to the newest preview APK)
 *   GET /api/dl/apk/info   (is an APK available? which build?)
 *   GET /api/admin/builds  (admin-only EAS build overview)
 *
 * Hardening (do not weaken):
 *   - /api/dl/apk needs either ADMIN_SECRET (constant-time compare, `?secret=`
 *     or `x-admin-secret` header) or a valid app JWT.
 *   - Dedicated per-IP rate limit on every route here (secret brute-force).
 *   - The redirect target must be an https://expo.dev (or *.expo.dev) .apk URL;
 *     anything else is refused, never redirected to.
 *   - Redirects are `no-store` + `Referrer-Policy: no-referrer` so a `?secret=`
 *     URL is not cached or leaked to expo.dev in a Referer header.
 *   - EXPO_TOKEN / ADMIN_SECRET values are never logged or returned.
 *
 * Config (env): EXPO_TOKEN (required), EAS_PROJECT_ID (defaults to
 * app.json expo.extra.eas.projectId), APK_BUILD_PROFILE (default "preview"),
 * ADMIN_SECRET.
 */
import type { Express, Request, Response } from "express";
import { timingSafeEqual, createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { rateLimit } from "express-rate-limit";
import { requireAuth } from "./auth";

const EAS_GRAPHQL_URL = "https://api.expo.dev/graphql";
const BUILDS_CACHE_TTL_MS = 5 * 60 * 1000;
const BUILDS_FETCH_LIMIT = 30;
const EAS_TIMEOUT_MS = 15_000;

export type ApkFailureCode =
  | "token_missing" //  EXPO_TOKEN not set on this server
  | "token_rejected" // EAS refused the token (expired/revoked/no access)
  | "project_not_found" // EAS_PROJECT_ID wrong, or token can't see the project
  | "eas_unreachable" // network/timeout talking to api.expo.dev
  | "eas_error" //      any other EAS API failure
  | "no_apk"; //        EAS is fine but there is no finished APK for the profile

export class ApkDownloadError extends Error {
  constructor(public readonly code: ApkFailureCode, message: string) {
    super(message);
    this.name = "ApkDownloadError";
  }
}

export interface BuildEntry {
  id: string;
  platform: string;
  status: string;
  buildProfile: string;
  createdAt: string;
  completedAt: string | null;
  downloadUrl: string | null;
}

let buildsCache: { builds: BuildEntry[]; fetchedAt: number } | null = null;

/** Test hook: drop the cached EAS response. */
export function clearBuildsCache(): void {
  buildsCache = null;
}

function easProjectId(): string {
  if (process.env.EAS_PROJECT_ID) return process.env.EAS_PROJECT_ID;
  try {
    const appJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "app.json"), "utf-8"),
    );
    return appJson?.expo?.extra?.eas?.projectId ?? "";
  } catch {
    return "";
  }
}

function apkProfile(): string {
  return process.env.APK_BUILD_PROFILE || "preview";
}

/** True only for https://expo.dev/... or https://*.expo.dev/... .apk URLs. */
export function isTrustedApkUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    const hostOk = u.hostname === "expo.dev" || u.hostname.endsWith(".expo.dev");
    return u.protocol === "https:" && hostOk && u.pathname.endsWith(".apk");
  } catch {
    return false;
  }
}

/** Constant-time string compare (hashes first so lengths never leak). */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function hasAdminSecret(req: Request): boolean {
  const expected = process.env.ADMIN_SECRET;
  if (!expected) return false;
  const header = req.headers["x-admin-secret"];
  const candidate =
    typeof header === "string"
      ? header
      : typeof req.query["secret"] === "string"
        ? (req.query["secret"] as string)
        : "";
  return candidate.length > 0 && safeEqual(candidate, expected);
}

/** One EAS query serves both the APK lookup and the admin overview. */
async function fetchBuilds(): Promise<BuildEntry[]> {
  if (buildsCache && Date.now() - buildsCache.fetchedAt < BUILDS_CACHE_TTL_MS) {
    return buildsCache.builds;
  }

  const token = process.env.EXPO_TOKEN;
  if (!token) {
    throw new ApkDownloadError("token_missing", "EXPO_TOKEN is not set on this server.");
  }
  const appId = easProjectId();
  if (!appId) {
    throw new ApkDownloadError("project_not_found", "EAS_PROJECT_ID is not set and app.json has none.");
  }

  const query = `
    query Builds($appId: String!, $limit: Int!) {
      app {
        byId(appId: $appId) {
          builds(limit: $limit, offset: 0) {
            id platform status buildProfile createdAt completedAt
            artifacts { buildUrl }
          }
        }
      }
    }`;

  let response: globalThis.Response;
  try {
    response = await fetch(EAS_GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables: { appId, limit: BUILDS_FETCH_LIMIT } }),
      signal: AbortSignal.timeout(EAS_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ApkDownloadError(
      "eas_unreachable",
      `Could not reach api.expo.dev (${err instanceof Error ? err.name : "error"}).`,
    );
  }

  if (response.status === 401 || response.status === 403) {
    throw new ApkDownloadError("token_rejected", `EAS rejected EXPO_TOKEN (HTTP ${response.status}). Issue a new token.`);
  }
  if (!response.ok) {
    throw new ApkDownloadError("eas_error", `EAS API returned HTTP ${response.status}.`);
  }

  const json = (await response.json()) as {
    data?: { app?: { byId?: { builds?: Array<{
      id?: string; platform?: string; status?: string; buildProfile?: string;
      createdAt?: string; completedAt?: string | null; artifacts?: { buildUrl?: string | null } | null;
    }> } | null } };
    errors?: Array<{ message?: string; extensions?: { errorCode?: string } }>;
  };

  if (json.errors?.length) {
    const authFailure = json.errors.some((e) =>
      /auth|token|forbidden|permission|not allowed/i.test(`${e.extensions?.errorCode ?? ""} ${e.message ?? ""}`),
    );
    throw new ApkDownloadError(
      authFailure ? "token_rejected" : "eas_error",
      authFailure
        ? "EAS rejected EXPO_TOKEN (GraphQL auth error). Issue a new token."
        : `EAS returned ${json.errors.length} GraphQL error(s).`,
    );
  }

  const raw = json.data?.app?.byId?.builds;
  if (!raw) {
    throw new ApkDownloadError("project_not_found", "EAS project not found or not visible to this token.");
  }

  const builds: BuildEntry[] = raw
    .map((b) => ({
      id: b.id ?? "unknown",
      platform: b.platform ?? "unknown",
      status: b.status ?? "unknown",
      buildProfile: b.buildProfile ?? "unknown",
      createdAt: b.createdAt ?? "",
      completedAt: b.completedAt ?? null,
      downloadUrl: b.artifacts?.buildUrl ?? null,
    }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)); // newest first

  buildsCache = { builds, fetchedAt: Date.now() };
  return builds;
}

/** Newest FINISHED ANDROID build of the APK profile that has a trusted .apk URL. */
export async function fetchLatestApkBuild(): Promise<BuildEntry & { downloadUrl: string }> {
  const profile = apkProfile();
  const builds = await fetchBuilds();
  const hit = builds.find(
    (b) =>
      b.platform === "ANDROID" &&
      b.status === "FINISHED" &&
      b.buildProfile === profile &&
      isTrustedApkUrl(b.downloadUrl),
  );
  if (!hit) {
    throw new ApkDownloadError("no_apk", `No finished Android "${profile}" APK build found in EAS.`);
  }
  return hit as BuildEntry & { downloadUrl: string };
}

function failureStatus(code: ApkFailureCode): number {
  return code === "no_apk" ? 404 : 503;
}

function handleFailure(res: Response, err: unknown, tag: string): void {
  if (err instanceof ApkDownloadError) {
    // Message is safe by construction: it never contains token/secret values.
    console.error(`[${tag}] ${err.code}: ${err.message}`);
    res.status(failureStatus(err.code)).json({ available: false, error: err.message, reason: err.code });
    return;
  }
  console.error(`[${tag}] unexpected ${err instanceof Error ? err.name : "error"}`);
  res.status(500).json({ available: false, error: "Unexpected error.", reason: "eas_error" });
}

const dlRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number.parseInt(process.env.DL_RATE_LIMIT_MAX ?? "", 10) || 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many requests. Please wait a moment and try again." },
  skip: () => process.env.NODE_ENV === "test",
});

async function redirectToLatestApk(res: Response): Promise<void> {
  try {
    const build = await fetchLatestApkBuild();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.redirect(302, build.downloadUrl);
  } catch (err) {
    handleFailure(res, err, "apk");
  }
}

export function registerApkDownload(app: Express): void {
  app.get("/api/dl/apk/info", dlRateLimit, async (_req, res) => {
    try {
      const b = await fetchLatestApkBuild();
      res.json({ available: true, buildId: b.id, buildProfile: b.buildProfile, createdAt: b.createdAt });
    } catch (err) {
      handleFailure(res, err, "apk-info");
    }
  });

  app.get("/api/dl/apk", dlRateLimit, async (req, res) => {
    if (hasAdminSecret(req)) {
      await redirectToLatestApk(res);
      return;
    }
    // Not the admin secret: fall back to a normal logged-in app session.
    requireAuth(req, res, () => {
      void redirectToLatestApk(res);
    });
  });

  app.get("/api/admin/builds", dlRateLimit, async (req, res) => {
    if (!hasAdminSecret(req)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    try {
      const builds = await fetchBuilds();
      const finished = builds.filter((b) => b.status === "FINISHED");
      const running = builds.filter((b) => b.status === "IN_QUEUE" || b.status === "IN_PROGRESS");
      const failed = builds.filter((b) => b.status === "ERRORED" || b.status === "CANCELED");
      const latest = (platform: string, ext: string) =>
        finished.find((b) => b.platform === platform && b.downloadUrl?.endsWith(ext)) ?? null;

      res.json({
        projectId: easProjectId(),
        queriedAt: new Date().toISOString(),
        summary: { total: builds.length, finished: finished.length, running: running.length, failed: failed.length },
        ready: {
          latestApk: latest("ANDROID", ".apk"),
          latestAab: latest("ANDROID", ".aab"),
          latestIpa: finished.find((b) => b.platform === "IOS" && b.downloadUrl) ?? null,
        },
        active: running,
        recent: builds.slice(0, 10),
      });
    } catch (err) {
      handleFailure(res, err, "builds");
    }
  });
}
