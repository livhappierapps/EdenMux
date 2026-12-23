/**
 * Shared admin-secret checks used by the admin HTTP routes (and the internal-only APK tooling in tools/internal/apk-download).
 * The secret value is never logged or returned.
 */
import { timingSafeEqual, createHash } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { rateLimit } from "express-rate-limit";

const MIN_ADMIN_SECRET_LENGTH = 32;

/** Constant-time string compare (hashes first so lengths never leak). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function hasAdminSecret(req: Request): boolean {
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

/** Express middleware: 403 unless the request presents a valid ADMIN_SECRET. */
export function requireAdminSecret(req: Request, res: Response, next: NextFunction): void {
  if (!hasAdminSecret(req)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  next();
}

/**
 * Warn (do not refuse) if ADMIN_SECRET is missing or shorter than 32 chars.
 * Refusing would take down a deploy whose live secret is shorter than that,
 * and we cannot inspect production secret length from here.
 */
export function warnIfAdminSecretWeak(): void {
  const secret = process.env.ADMIN_SECRET;
  if (!secret) {
    console.warn("[admin] ADMIN_SECRET is not set; admin routes will reject all requests.");
    return;
  }
  if (secret.length < MIN_ADMIN_SECRET_LENGTH) {
    console.warn(
      `[admin] ADMIN_SECRET is shorter than ${MIN_ADMIN_SECRET_LENGTH} characters; rotate to a longer secret.`,
    );
  }
}

function parsePosInt(raw: string | undefined, fallback: number): number {
  const n = parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Shared per-IP limiter for admin HTTP routes (config, daily-dump). DL_RATE_LIMIT_MAX is kept for backward compatibility with existing env config. */
export const adminRateLimit = rateLimit({
  windowMs: parsePosInt(process.env.RATE_LIMIT_WINDOW_MS, 900_000),
  max: parsePosInt(process.env.DL_RATE_LIMIT_MAX ?? process.env.RATE_LIMIT_MAX_REQUESTS, 30),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many requests. Please wait a moment and try again." },
  skip: () => process.env.NODE_ENV === "test",
});
