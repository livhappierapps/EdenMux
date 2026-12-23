/**
 * HTTP rules shared by every request: CORS, archive blocking, and the host name
 * used on the landing page. Kept apart from index.ts so they can be tested
 * without starting the server.
 */
import type { Request, Response, NextFunction } from "express";

function allowedOrigins(): Set<string> {
  const origins = new Set<string>();

  // Dev workspace domain
  if (process.env.REPLIT_DEV_DOMAIN) {
    origins.add(`https://${process.env.REPLIT_DEV_DOMAIN}`);
  }

  // Replit deployment domains (auto-set by Replit in the deployed environment)
  if (process.env.REPLIT_DOMAINS) {
    process.env.REPLIT_DOMAINS.split(",").forEach((d: string) => origins.add(`https://${d.trim()}`));
  }

  // Extra allowed origins (comma-separated, no trailing slash).
  if (process.env.ALLOWED_ORIGINS) {
    process.env.ALLOWED_ORIGINS.split(",")
      .map((o: string) => o.trim().replace(/\/$/, ""))
      .filter(Boolean)
      .forEach((o: string) => origins.add(o));
  }

  // Self-declared production origin, e.g. https://edenmux-api.onrender.com
  if (process.env.APP_PUBLIC_URL) {
    origins.add(process.env.APP_PUBLIC_URL.replace(/\/$/, ""));
  }
  return origins;
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  if (allowedOrigins().has(origin)) return true;
  // Localhost is for Expo web development only. In production use ALLOWED_ORIGINS.
  if (process.env.NODE_ENV === "production") return false;
  return origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:");
}

export function cors(req: Request, res: Response, next: NextFunction) {
  const origin = req.header("origin");
  res.vary("Origin");

  if (origin && isAllowedOrigin(origin)) {
    res.header("Access-Control-Allow-Origin", origin);
    res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type, Authorization, expo-platform, expo-runtime-version, expo-channel-name, expo-protocol-version, expo-sfv-version");
    res.header("Access-Control-Allow-Credentials", "true");
  }

  if (req.method === "OPTIONS") {
    return res.sendStatus(200);
  }

  next();
}

/**
 * 404 any request for a .zip archive. The path is decoded first because
 * express.static decodes it too, so "/x%2Ezip" would otherwise slip through.
 */
export function blockArchives(req: Request, res: Response, next: NextFunction) {
  let decoded: string;
  try {
    decoded = decodeURIComponent(req.path);
  } catch {
    return res.status(400).end();
  }
  if (/\.zip\/*$/i.test(decoded)) {
    return res.status(404).end();
  }
  next();
}

/** Scheme and host for links on the landing page, safe to put in HTML. */
export function publicHost(req: Request): { protocol: string; host: string } {
  const first = (value: string | undefined) => value?.split(",")[0].trim();
  const proto = first(req.header("x-forwarded-proto")) || req.protocol;
  const protocol = proto === "http" ? "http" : "https";
  const host = first(req.header("x-forwarded-host")) || req.get("host") || "";
  // Both headers come from the client, so never echo one that isn't a plain host.
  if (/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host)) return { protocol, host };
  try {
    const fallback = new URL(process.env.APP_PUBLIC_URL ?? "");
    return { protocol: fallback.protocol.replace(":", ""), host: fallback.host };
  } catch {
    return { protocol, host: "localhost" };
  }
}
