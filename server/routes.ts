import express, { type Express } from "express";
import { createServer, type Server } from "node:http";
import path from "node:path";
import fs from "node:fs";
import { rateLimit } from "express-rate-limit";
import { initEdenDB, handleEdenChat, handleGetModeration, handleDailyDump } from "./eden";
import { handleEdenSpeak, handleEdenTranscribe } from "./voice";
import { initAuthDB, initResetTokens, handleRegister, handleLogin, handleVerifyToken, handleSysKey, handleSysChk, requireAuth, handleAppleSignIn, handleForgotPassword, handleResetPassword } from "./auth";
import { initConfigDB, handleGetConfig, handleSetConfig } from "./config";
import { handleOtaStatus } from "./ota";
import { attachShellWebSocket } from "./shell";
import { adminRateLimit, requireAdminSecret, warnIfAdminSecretWeak } from "./adminAuth";

// IP-based rate limiter for unauthenticated auth endpoints.
// Configurable via RATE_LIMIT_WINDOW_MS and RATE_LIMIT_MAX_REQUESTS env vars.
// Defaults: 20 attempts per 15-minute window per IP.
//
// Requires app.set("trust proxy", 1) in server/index.ts so that req.ip
// resolves to the real client IP from X-Forwarded-For (set by the hosting
// edge proxy) rather than the proxy socket address.
function parsePosInt(raw: string | undefined, fallback: number): number {
  const n = parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const authRateLimit = rateLimit({
  windowMs: parsePosInt(process.env.RATE_LIMIT_WINDOW_MS, 900_000), // default 15 min
  max: parsePosInt(process.env.RATE_LIMIT_MAX_REQUESTS, 20),        // default 20 req
  standardHeaders: "draft-7", // emit RateLimit-* headers (RFC draft-7)
  legacyHeaders: false,
  // Generic message — does not reveal which endpoint was hit
  message: { error: "Too many requests. Please wait a moment and try again." },
  skip: () => process.env.NODE_ENV === "test",
});

// Looser per-IP limit for calls the app makes on its own at launch.
const sessionRateLimit = rateLimit({
  windowMs: parsePosInt(process.env.RATE_LIMIT_WINDOW_MS, 900_000),
  max: 120,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many requests. Please wait a moment and try again." },
  skip: () => process.env.NODE_ENV === "test",
});

// Burst limit per signed-in account on the routes that spend AI or voice credits.
// Runs after requireAuth, which puts the verified claims in res.locals.auth.
const aiRateLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  keyGenerator: (_req, res) => res.locals.auth?.userId || res.locals.auth?.appleId || "unknown",
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "That's a lot at once. Please wait a minute and try again." },
  skip: () => process.env.NODE_ENV === "test",
});

export async function registerRoutes(app: Express): Promise<Server> {
  await initEdenDB();
  await initAuthDB();
  await initResetTokens();
  await initConfigDB();
  warnIfAdminSecretWeak();

  app.post("/api/eden/chat", requireAuth, aiRateLimit, handleEdenChat);
  app.get("/api/eden/moderation/:deviceId", requireAuth, handleGetModeration);
  app.post("/api/eden/daily-dump", adminRateLimit, requireAdminSecret, handleDailyDump);
  app.post("/api/eden/speak", requireAuth, aiRateLimit, handleEdenSpeak);
  app.post("/api/eden/transcribe", requireAuth, aiRateLimit, express.json({ limit: "15mb" }), handleEdenTranscribe);

  app.get("/api/config", handleGetConfig);
  app.post("/api/admin/config", adminRateLimit, requireAdminSecret, handleSetConfig);

  app.get("/api/ota/status", sessionRateLimit, handleOtaStatus);

  // Auth endpoints that accept unauthenticated requests are rate-limited by IP.
  app.post("/api/auth/register", authRateLimit, handleRegister);
  app.post("/api/auth/login", authRateLimit, handleLogin);
  app.post("/api/auth/apple", authRateLimit, handleAppleSignIn);
  app.post("/api/auth/forgot-password", authRateLimit, handleForgotPassword);
  app.post("/api/auth/verify", sessionRateLimit, handleVerifyToken);
  app.post("/api/auth/reset-password", authRateLimit, handleResetPassword);
  // Invite-code access is granted to, and looked up for, the signed-in account only.
  app.post("/api/sys/key", authRateLimit, requireAuth, handleSysKey);
  app.post("/api/sys/chk", sessionRateLimit, requireAuth, handleSysChk);

  app.get("/auth/reset", (_req, res) => {
    const filePath = path.resolve(process.cwd(), "server", "templates", "reset-password.html");
    const html = fs.readFileSync(filePath, "utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(200).send(html);
  });

  app.get("/privacy", (_req, res) => {
    const filePath = path.resolve(process.cwd(), "server", "templates", "privacy-policy.html");
    const html = fs.readFileSync(filePath, "utf-8");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(200).send(html);
  });

  app.get("/home", (_req, res) => {
    const filePath = path.resolve(process.cwd(), "server", "templates", "marketing.html");
    const html = fs.readFileSync(filePath, "utf-8");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(200).send(html);
  });

  const httpServer = createServer(app);
  attachShellWebSocket(httpServer);
  return httpServer;
}
