import { Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { createHash, createHmac, randomBytes } from "crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { pool } from "./db";
import { safeEqual } from "./adminAuth";
import { isEmailConfigured, sendPasswordResetEmail } from "./email";

const APPLE_JWKS = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"));
const APPLE_BUNDLE_ID = "com.edenmux";

const _DEFAULT_JWT_SECRET = "edenmux-dev-secret-change-me";
if (process.env.NODE_ENV === "production" && !process.env.SESSION_SECRET) {
  console.error("FATAL: SESSION_SECRET environment variable is not set in production. Server will not start.");
  process.exit(1);
}
const JWT_SECRET = process.env.SESSION_SECRET || _DEFAULT_JWT_SECRET;
const SALT_ROUNDS = 10;
const _V = "9591502b05925672adebae15ab5b71c526d0fec45267a42b61174bcd79c9f0a1";
function positiveIntegerSetting(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

const MAX_FAILED_LOGIN_ATTEMPTS = positiveIntegerSetting("ACCOUNT_LOCKOUT_THRESHOLD", 5);
const LOGIN_LOCKOUT_WINDOW_MS = positiveIntegerSetting("ACCOUNT_LOCKOUT_WINDOW_MS", 15 * 60 * 1000);

function logAuthFailure(context: string, error: unknown): void {
  const errorType = error instanceof Error ? error.name : "UnknownError";
  console.error(`${context}: ${errorType}`);
}

export async function initAuthDB(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth_users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email TEXT UNIQUE NOT NULL,
      username TEXT,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      last_login TIMESTAMPTZ
    )
  `);
  // Login reads the lockout columns, so a database created before them (or a new
  // one) must get them before the server takes requests. Checked first so a
  // normal start never takes a table lock.
  const { rows } = await pool.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_name = 'auth_users' AND table_schema = ANY(current_schemas(false))
       AND column_name IN ('failed_login_attempts', 'locked_until')`
  );
  if (rows.length < 2) {
    await pool.query(`
      ALTER TABLE auth_users
        ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ
    `);
    console.log("[auth] Added login lockout columns.");
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS acc_ext (
      id TEXT PRIMARY KEY,
      ts TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS apple_accounts (
      apple_id TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
}

/**
 * Fingerprint of the stored password hash, carried in each email token. When the
 * password changes the fingerprint no longer matches, so every older token stops
 * working. Needs no extra database column.
 */
function passwordVersion(passwordHash: string): string {
  return createHmac("sha256", JWT_SECRET).update(`pv:${passwordHash}`).digest("hex").slice(0, 16);
}

function signToken(userId: string, email: string, passwordHash: string, platform?: string): string {
  const payload: Record<string, unknown> = { userId, email, pv: passwordVersion(passwordHash) };
  if (platform) payload.platform = platform;
  return jwt.sign(payload, JWT_SECRET, { expiresIn: "90d" });
}

function requestPlatform(req: Request): string | undefined {
  const header = req.headers["expo-platform"];
  return typeof header === "string" ? header.toLowerCase() || undefined : undefined;
}

async function chkExt(id: string): Promise<boolean> {
  try {
    const r = await pool.query("SELECT 1 FROM acc_ext WHERE id = $1", [id.toLowerCase().trim()]);
    return r.rows.length > 0;
  } catch { return false; }
}

export interface TokenClaims {
  userId?: string;
  email?: string;
  appleId?: string;
  platform?: string;
  pv?: string;
}

/** Checks the signature and expiry only. Use requireAuth for revocation too. */
export function verifyJwtToken(token: string): TokenClaims | null {
  try {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] }) as TokenClaims;
    if (typeof decoded.userId === "string" || typeof decoded.appleId === "string") return decoded;
    return null;
  } catch {
    return null;
  }
}

interface AuthUserRow {
  id: string;
  email: string;
  username: string | null;
  password_hash: string;
}

/**
 * The account an email token belongs to, or null if the account is gone or the
 * password changed after the token was issued. Tokens issued before the `pv`
 * claim existed can't be checked and stay valid until they expire (90 days) or
 * SESSION_SECRET is rotated. Throws if the database is unavailable.
 */
async function findTokenUser(claims: TokenClaims): Promise<AuthUserRow | null> {
  const result = await pool.query(
    "SELECT id, email, username, password_hash FROM auth_users WHERE id = $1",
    [claims.userId]
  );
  const user = result.rows[0] as AuthUserRow | undefined;
  if (!user) return null;
  if (claims.pv !== undefined && claims.pv !== passwordVersion(user.password_hash)) return null;
  return user;
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Authentication required" });
  }
  const claims = verifyJwtToken(authHeader.slice(7));
  if (!claims) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
  if (claims.userId) {
    try {
      if (!(await findTokenUser(claims))) {
        return res.status(401).json({ error: "Invalid or expired token" });
      }
    } catch (err) {
      logAuthFailure("Session check error", err);
      return res.status(503).json({ error: "Could not check your session. Please try again." });
    }
  }
  res.locals.auth = claims;
  next();
}

export async function handleAppleSignIn(req: Request, res: Response) {
  const { identityToken } = req.body as { identityToken?: string };
  if (!identityToken || typeof identityToken !== "string") {
    return res.status(400).json({ error: "identityToken required" });
  }

  let appleId: string | undefined;
  try {
    const { payload } = await jwtVerify(identityToken, APPLE_JWKS, {
      issuer: "https://appleid.apple.com",
      audience: APPLE_BUNDLE_ID,
    });
    appleId = payload.sub;
  } catch (err) {
    logAuthFailure("Apple sign-in verification failed", err);
    // jose gives bad tokens an ERR_JWT / ERR_JWS code. Anything else means
    // Apple's keys could not be fetched, which is worth retrying.
    const code = String((err as { code?: string }).code ?? "");
    if (/^ERR_(JWT|JWS|JWKS_NO_MATCHING_KEY|JOSE_ALG)/.test(code)) {
      return res.status(401).json({ error: "Apple identity token verification failed" });
    }
    return res.status(503).json({ error: "Could not reach Apple to verify your sign-in. Please try again." });
  }
  if (!appleId) {
    return res.status(400).json({ error: "Invalid identity token" });
  }

  try {
    await pool.query(
      "INSERT INTO apple_accounts (apple_id) VALUES ($1) ON CONFLICT DO NOTHING",
      [appleId]
    );
    const platform = requestPlatform(req);
    const tokenClaims: TokenClaims = { appleId };
    if (platform) tokenClaims.platform = platform;
    const token = jwt.sign(tokenClaims, JWT_SECRET, { expiresIn: "90d" });
    return res.json({ token, _p: await chkExt(appleId) });
  } catch (err) {
    logAuthFailure("Apple sign-in error", err);
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
}

/** Key for invite-code access. Must match isVerifiedExtendedUser in eden.ts. */
function accessId(claims: TokenClaims): string {
  return (claims.appleId || claims.email || "").toLowerCase().trim();
}

function isInviteCode(code: unknown): boolean {
  return typeof code === "string" && safeEqual(createHash("sha256").update(code).digest("hex"), _V);
}

export async function handleSysKey(req: Request, res: Response) {
  // The account comes from the verified token, never from the request body.
  const id = accessId(res.locals.auth);
  if (!id || !isInviteCode(req.body.k)) return res.json({ ok: false });
  try {
    await pool.query("INSERT INTO acc_ext (id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
    return res.json({ ok: true });
  } catch (err) {
    logAuthFailure("Invite code error", err);
    return res.status(500).json({ ok: false, error: "Could not apply the code right now. Please try again." });
  }
}

export async function handleSysChk(_req: Request, res: Response) {
  try {
    const r = await pool.query("SELECT 1 FROM acc_ext WHERE id = $1", [accessId(res.locals.auth)]);
    return res.json({ p: r.rows.length > 0 });
  } catch (err) {
    logAuthFailure("Access check error", err);
    return res.status(503).json({ error: "Could not check access right now." });
  }
}

export async function handleRegister(req: Request, res: Response) {
  const { email, password, username, k } = req.body as Record<string, unknown>;

  if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
    return res.status(400).json({ error: "Email and password are required." });
  }
  if (email.length > 254 || (typeof username === "string" && username.length > 80)) {
    return res.status(400).json({ error: "That email or username is too long." });
  }

  if (password.length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters." });
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(email.trim())) {
    return res.status(400).json({ error: "Please enter a valid email address." });
  }

  try {
    const existing = await pool.query(
      "SELECT id FROM auth_users WHERE email = $1",
      [email.toLowerCase().trim()]
    );

    if (existing.rows.length > 0) {
      return res.status(409).json({ error: "An account with this email already exists." });
    }

    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
    const result = await pool.query(
      "INSERT INTO auth_users (email, username, password_hash) VALUES ($1, $2, $3) RETURNING id, email, username",
      [email.toLowerCase().trim(), (typeof username === "string" && username.trim()) || null, passwordHash]
    );

    const user = result.rows[0];

    let _p = false;
    if (k) {
      // The account already exists here, so a failure must not fail the sign-up.
      try {
        if (isInviteCode(k)) {
          await pool.query(
            "INSERT INTO acc_ext (id) VALUES ($1) ON CONFLICT DO NOTHING",
            [user.email]
          );
          _p = true;
        }
      } catch (err) {
        logAuthFailure("Invite code error", err);
      }
    }

    const token = signToken(user.id, user.email, passwordHash, requestPlatform(req));

    return res.json({
      token,
      // Lets the app say a mistyped code wasn't applied instead of ignoring it.
      ...(k && !_p ? { codeRejected: true } : {}),
      user: {
        userId: user.id,
        email: user.email,
        fullName: user.username || null,
        _p,
      },
    });
  } catch (err: any) {
    // Two sign-ups for the same address at once: the second hits the unique index.
    if (err?.code === "23505") {
      return res.status(409).json({ error: "An account with this email already exists." });
    }
    logAuthFailure("Register error", err);
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
}

const LOCKOUT_MINUTES = Math.ceil(LOGIN_LOCKOUT_WINDOW_MS / 60_000);
// One reply for an unknown email, a wrong password and a locked account, so the
// answer never shows whether an address has an account. It still says why a
// correct password might be refused.
const LOGIN_FAILED = `Invalid email or password. After ${MAX_FAILED_LOGIN_ATTEMPTS} wrong tries, sign-in pauses for about ${LOCKOUT_MINUTES} minute${LOCKOUT_MINUTES === 1 ? "" : "s"}.`;

// Compared against when there is no account, so both cases take as long.
const dummyHash = bcrypt.hash(randomBytes(16).toString("hex"), SALT_ROUNDS);

export async function handleLogin(req: Request, res: Response) {
  const { email, password } = req.body as Record<string, unknown>;

  if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
    return res.status(400).json({ error: "Email and password are required." });
  }

  try {
    const result = await pool.query(
      "SELECT id, email, username, password_hash, failed_login_attempts, locked_until FROM auth_users WHERE email = $1",
      [email.toLowerCase().trim()]
    );
    const user = result.rows[0];
    const valid = await bcrypt.compare(password, user ? user.password_hash : await dummyHash);

    if (!user) {
      return res.status(401).json({ error: LOGIN_FAILED });
    }
    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      return res.status(401).json({ error: LOGIN_FAILED });
    }

    if (!valid) {
      await pool.query(
        `UPDATE auth_users
         SET failed_login_attempts = CASE
               WHEN locked_until IS NOT NULL AND locked_until <= NOW() THEN 1
               ELSE failed_login_attempts + 1
             END,
             locked_until = CASE
               WHEN (CASE
                 WHEN locked_until IS NOT NULL AND locked_until <= NOW() THEN 1
                 ELSE failed_login_attempts + 1
               END) >= $2
                THEN NOW() + ($3 || ' milliseconds')::interval
               ELSE NULL
             END
         WHERE id = $1`,
        [user.id, MAX_FAILED_LOGIN_ATTEMPTS, String(LOGIN_LOCKOUT_WINDOW_MS)]
      );
      return res.status(401).json({ error: LOGIN_FAILED });
    }

    await pool.query(
      "UPDATE auth_users SET last_login = NOW(), failed_login_attempts = 0, locked_until = NULL WHERE id = $1",
      [user.id]
    );

    const _p = await chkExt(user.email);
    const token = signToken(user.id, user.email, user.password_hash, requestPlatform(req));

    return res.json({
      token,
      user: {
        userId: user.id,
        email: user.email,
        fullName: user.username || null,
        _p,
      },
    });
  } catch (err: any) {
    logAuthFailure("Login error", err);
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
}

const RESET_RATE_LIMIT_MINUTES = (() => {
  const v = parseInt(process.env.RESET_RATE_LIMIT_MINUTES || "", 10);
  return Number.isFinite(v) && v > 0 ? v : 5;
})();

const RESET_TOKEN_TTL_MINUTES = (() => {
  const v = parseInt(process.env.RESET_TOKEN_TTL_MINUTES || "", 10);
  return Number.isFinite(v) && v > 0 ? v : 60;
})();

/** Only the hash is stored, so a database leak can't be used to reset passwords. */
function hashResetToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function initResetTokens(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  const purgeExpired = async () => {
    try {
      const { rowCount } = await pool.query(
        "DELETE FROM password_reset_tokens WHERE expires_at < NOW()"
      );
      if (rowCount && rowCount > 0) {
        console.log(`[auth] Purged ${rowCount} expired reset token(s).`);
      }
    } catch (err) {
      logAuthFailure("[auth] Token cleanup error", err);
    }
  };

  await purgeExpired();
  setInterval(purgeExpired, 60 * 60 * 1000).unref();
}

async function issueResetToken(email: string): Promise<void> {
  const found = await pool.query("SELECT email FROM auth_users WHERE LOWER(email) = $1", [email]);
  if (found.rows.length === 0) return;

  const recent = await pool.query(
    "SELECT 1 FROM password_reset_tokens WHERE email = $1 AND created_at > NOW() - ($2 || ' minutes')::interval LIMIT 1",
    [email, String(RESET_RATE_LIMIT_MINUTES)]
  );
  if (recent.rows.length > 0) return;

  await pool.query("DELETE FROM password_reset_tokens WHERE email = $1", [email]);
  const token = randomBytes(32).toString("hex");
  const expires = new Date(Date.now() + RESET_TOKEN_TTL_MINUTES * 60 * 1000);
  await pool.query(
    "INSERT INTO password_reset_tokens (token, email, expires_at) VALUES ($1, $2, $3)",
    [hashResetToken(token), email, expires]
  );
  const baseUrl = process.env.APP_PUBLIC_URL
    ? process.env.APP_PUBLIC_URL.replace(/\/$/, "")
    : `https://${(process.env.REPLIT_DOMAINS || "").split(",")[0].trim() || process.env.REPLIT_DEV_DOMAIN || "localhost:5000"}`;
  try {
    await sendPasswordResetEmail(found.rows[0].email, `${baseUrl}/auth/reset?token=${token}`, RESET_TOKEN_TTL_MINUTES);
  } catch (err) {
    logAuthFailure("[auth] Email send failed", err);
    // Otherwise the "already sent one recently" check blocks the next try.
    await pool.query("DELETE FROM password_reset_tokens WHERE email = $1", [email]);
  }
}

export async function handleForgotPassword(req: Request, res: Response) {
  const { email } = req.body as { email?: unknown };
  if (!email || typeof email !== "string") {
    return res.status(400).json({ error: "Email required." });
  }
  // Same answer for every address, so this doesn't reveal who has an account.
  if (process.env.NODE_ENV === "production" && !isEmailConfigured()) {
    console.error("[auth] Password reset requested, but RESEND_API_KEY / RESEND_FROM_EMAIL is not set.");
    return res.status(503).json({ error: "Password reset email isn't available right now." });
  }

  // Answer first: waiting for the lookup and the email would make requests for
  // real accounts visibly slower.
  res.json({ ok: true });
  try {
    await issueResetToken(email.trim().toLowerCase());
  } catch (err) {
    logAuthFailure("[auth] Forgot password error", err);
  }
}

export async function handleResetPassword(req: Request, res: Response) {
  const { token, password } = req.body as Record<string, unknown>;
  if (typeof token !== "string" || typeof password !== "string" || !token || !password) {
    return res.status(400).json({ error: "Token and password required." });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters." });
  }
  const invalid = () => res.status(400).json({ error: "Reset link is invalid or has expired." });
  try {
    const tokenHash = hashResetToken(token);
    const pending = await pool.query(
      "SELECT 1 FROM password_reset_tokens WHERE token = $1 AND expires_at > NOW()",
      [tokenHash]
    );
    if (pending.rows.length === 0) return invalid();

    const hash = await bcrypt.hash(password, SALT_ROUNDS);
    // One statement, so a link can only be used once even if it is sent twice at
    // the same moment. Also ends any lockout: the owner just proved who they are.
    const updated = await pool.query(
      `WITH used AS (
         DELETE FROM password_reset_tokens WHERE token = $1 AND expires_at > NOW() RETURNING email
       )
       UPDATE auth_users
       SET password_hash = $2, failed_login_attempts = 0, locked_until = NULL
       WHERE LOWER(email) = (SELECT email FROM used)
       RETURNING id`,
      [tokenHash, hash]
    );
    if (updated.rows.length === 0) return invalid();
    return res.json({ ok: true });
  } catch (err) {
    logAuthFailure("[auth] Reset password error", err);
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
}

export async function handleVerifyToken(req: Request, res: Response) {
  const { token } = req.body as { token?: unknown };
  if (!token || typeof token !== "string") {
    return res.status(400).json({ valid: false });
  }

  const claims = verifyJwtToken(token);
  if (!claims?.userId) return res.json({ valid: false });

  try {
    const user = await findTokenUser(claims);
    if (!user) return res.json({ valid: false });

    return res.json({
      valid: true,
      user: {
        userId: user.id,
        email: user.email,
        fullName: user.username || null,
        _p: await chkExt(user.email),
      },
    });
  } catch (err) {
    // Not "valid: false": the app signs people out on that, and a database
    // hiccup says nothing about their session.
    logAuthFailure("Token verify error", err);
    return res.status(503).json({ error: "Could not check your session. Please try again." });
  }
}
