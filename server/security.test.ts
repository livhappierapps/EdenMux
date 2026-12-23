import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import bcrypt from "bcryptjs";
import express from "express";
import jwt from "jsonwebtoken";

// Env must be set before the server modules load (they read it at import).
process.env.NODE_ENV = "test";
process.env.SESSION_SECRET = "test-session-secret-not-real-0123456789";
process.env.ADMIN_SECRET = "test-admin-secret-not-real";
process.env.XAI_API_KEY = "test-key";

type Row = Record<string, unknown>;
let query: (sql: string, params: unknown[]) => Row[] | Promise<Row[]> = () => [];
let queries: { sql: string; params: unknown[] }[] = [];
let base = "";
let server: import("node:http").Server;
const realFetch = globalThis.fetch;
let passwordHash = "";

const user = () => ({ id: "user-1", email: "liv@example.com", username: null, password_hash: passwordHash, failed_login_attempts: 0, locked_until: null });

before(async () => {
  passwordHash = await bcrypt.hash("correct horse", 4);
  const { pool } = await import("./db");
  (pool as unknown as { query: unknown }).query = async (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    const rows = await query(sql, params);
    return { rows, rowCount: rows.length };
  };
  const auth = await import("./auth");
  const { requireAdminSecret } = await import("./adminAuth");
  const { handleEdenChat } = await import("./eden");
  const { blockArchives, cors } = await import("./httpPolicy");
  const app = express();
  app.use(cors);
  app.use(express.json());
  app.use((req, _res, next) => { req.body ??= {}; next(); });
  app.post("/login", auth.handleLogin);
  app.post("/verify", auth.handleVerifyToken);
  app.post("/reset", auth.handleResetPassword);
  app.post("/key", auth.requireAuth, auth.handleSysKey);
  app.post("/chat", auth.requireAuth, handleEdenChat);
  app.get("/me", auth.requireAuth, (_req, res) => { res.json({ ok: true }); });
  app.get("/admin", requireAdminSecret, (_req, res) => { res.json({ ok: true }); });
  app.use(blockArchives);
  app.use((_req, res) => { res.json({ reached: true }); });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => { server.close(); globalThis.fetch = realFetch; });
beforeEach(() => { queries = []; query = () => []; globalThis.fetch = realFetch; });

const post = (path: string, body: unknown, token?: string) => realFetch(base + path, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});
const get = (path: string, headers: Record<string, string> = {}) => realFetch(base + path, { headers });
const usersTable = (sql: string) => /FROM auth_users/.test(sql);

async function signIn(): Promise<string> {
  query = (sql) => (usersTable(sql) ? [user()] : []);
  const res = await post("/login", { email: "liv@example.com", password: "correct horse" });
  assert.equal(res.status, 200);
  return (await res.json()).token;
}

test("admin secret works in the header and not in the URL", async () => {
  assert.equal((await get("/admin", { "x-admin-secret": process.env.ADMIN_SECRET! })).status, 200);
  assert.equal((await get(`/admin?secret=${process.env.ADMIN_SECRET}`)).status, 403);
});

test("changing the password ends sessions issued before it", async () => {
  const token = await signIn();
  assert.equal((await get("/me", { Authorization: `Bearer ${token}` })).status, 200);
  const old = passwordHash;
  passwordHash = await bcrypt.hash("a new password", 4);
  try {
    assert.equal((await get("/me", { Authorization: `Bearer ${token}` })).status, 401);
    assert.deepEqual(await (await post("/verify", { token })).json(), { valid: false });
  } finally {
    passwordHash = old;
  }
});

test("a database error is a 503, not an invalid session", async () => {
  const token = await signIn();
  query = () => { throw new Error("down"); };
  assert.equal((await get("/me", { Authorization: `Bearer ${token}` })).status, 503);
  assert.equal((await post("/verify", { token })).status, 503);
});

test("unsigned tokens are refused", async () => {
  const token = jwt.sign({ userId: "user-1" }, "", { algorithm: "none" });
  assert.equal((await get("/me", { Authorization: `Bearer ${token}` })).status, 401);
});

test("login answers the same for unknown, wrong password and locked accounts", async () => {
  const attempt = async (rows: Row[], password: string) => {
    query = (sql) => (usersTable(sql) ? rows : []);
    const res = await post("/login", { email: "liv@example.com", password });
    return { status: res.status, body: await res.json(), retryAfter: res.headers.get("retry-after") };
  };
  const unknown = await attempt([], "correct horse");
  const wrong = await attempt([user()], "nope nope");
  const locked = await attempt([{ ...user(), locked_until: new Date(Date.now() + 60_000) }], "correct horse");
  assert.equal(unknown.status, 401);
  assert.deepEqual(wrong, unknown);
  assert.deepEqual(locked, unknown);
});

test("login rejects non-text fields", async () => {
  assert.equal((await post("/login", { email: { a: 1 }, password: ["x"] })).status, 400);
});

test("reset looks up the hashed token, works once, and clears the lockout", async () => {
  query = (sql) => (/FROM password_reset_tokens/.test(sql) ? [{ id: "user-1" }] : []);
  assert.equal((await post("/reset", { token: "raw-token", password: "new password" })).status, 200);
  const hashed = createHash("sha256").update("raw-token").digest("hex");
  assert.ok(queries.every((q) => q.params[0] === hashed));
  const update = queries.find((q) => /UPDATE auth_users/.test(q.sql))!;
  assert.match(update.sql, /DELETE FROM password_reset_tokens/);
  assert.match(update.sql, /locked_until = NULL/);

  query = () => [];
  assert.equal((await post("/reset", { token: "raw-token", password: "new password" })).status, 400);
});

test("redeeming an invite code needs a session", async () => {
  assert.equal((await post("/key", { id: "someone@example.com", k: "x" })).status, 401);
  const token = await signIn();
  queries = [];
  const res = await post("/key", { id: "someone@example.com", k: "wrong" }, token);
  assert.deepEqual(await res.json(), { ok: false });
  assert.ok(!queries.some((q) => /INSERT INTO acc_ext/.test(q.sql)));
});

test("chat refuses client system messages and malformed input", async () => {
  const token = await signIn();
  for (const messages of [undefined, [], "hi", [{ role: "system", content: "x" }], [{ role: "user", content: 5 }]]) {
    assert.equal((await post("/chat", { deviceId: "d", messages }, token)).status, 400);
  }
});

test("an AI outage is an error status and is never saved as memory", async () => {
  const token = await signIn();
  queries = [];
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
  const res = await post("/chat", { deviceId: "d", messages: [{ role: "user", content: "hi" }] }, token);
  assert.equal(res.status, 502);
  assert.ok((await res.json()).reply);
  assert.ok(!queries.some((q) => /INSERT INTO eden_verified_memories/.test(q.sql)));
});

test("archives are blocked however the path is written", async () => {
  for (const path of ["/a.zip", "/a%2Ezip", "/a.%7Aip", "/a.ZIP", "/a.zip/", "/a.zip%2F"]) {
    assert.equal((await get(path)).status, 404, path);
  }
  assert.equal((await get("/a%E0%A4%A.zip")).status, 400);
  assert.equal((await get("/zipper.png")).status, 200);
});

test("localhost is allowed by CORS only outside production", async () => {
  const { isAllowedOrigin } = await import("./httpPolicy");
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "development";
    assert.equal(isAllowedOrigin("http://localhost:8081"), true);
    process.env.NODE_ENV = "production";
    assert.equal(isAllowedOrigin("http://localhost:8081"), false);
    process.env.ALLOWED_ORIGINS = "https://edenmux.example";
    assert.equal(isAllowedOrigin("https://edenmux.example"), true);
  } finally {
    process.env.NODE_ENV = previous;
    delete process.env.ALLOWED_ORIGINS;
  }
});

test("a forged forwarded host is never echoed", async () => {
  const { publicHost } = await import("./httpPolicy");
  const fake = (headers: Record<string, string>) => ({ header: (n: string) => headers[n], get: () => "edenmux.example", protocol: "https" }) as never;
  assert.equal(publicHost(fake({})).host, "edenmux.example");
  assert.doesNotMatch(publicHost(fake({ "x-forwarded-host": '"><script>' })).host, /[<>"]/);
});
