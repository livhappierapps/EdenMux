/**
 * Pick a safe Postgres database for the EdenMux API on Render.
 *
 * - If DATABASE_URL points at an empty database, or one that already has
 *   only EdenMux tables, use it.
 * - If it points at some other app's data, create a new empty database
 *   named "edenmux" in the same server (no writes to the original DB)
 *   and point DATABASE_URL at that.
 * - Never logs connection strings or row contents.
 */
import { Client } from "pg";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const EDEN_TABLES = new Set([
  "auth_users",
  "acc_ext",
  "apple_accounts",
  "password_reset_tokens",
  "app_config",
  "eden_memories",
  "eden_verified_memories",
  "eden_moderation",
]);

const TARGET_DB = "edenmux";
const URL_FILE = "/tmp/edenmux-database-url";

function redactError(err) {
  const msg = String(err && err.message ? err.message : err);
  return msg.replace(/postgres(?:ql)?:\/\/\S+/gi, "<redacted-url>");
}

function withDatabase(url, dbName) {
  const u = new URL(url);
  u.pathname = `/${dbName}`;
  return u.toString();
}

async function listPublicTables(client) {
  const { rows } = await client.query(`
    SELECT c.relname AS name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
    ORDER BY 1
  `);
  return rows.map((r) => r.name);
}

function classify(tables) {
  if (tables.length === 0) return "empty";
  const foreign = tables.filter((t) => !EDEN_TABLES.has(t));
  if (foreign.length === 0) return "eden";
  return "foreign";
}

async function main() {
  const sourceUrl = process.env.DATABASE_URL;
  if (!sourceUrl) {
    console.error("FATAL: DATABASE_URL is not set");
    process.exit(1);
  }

  const source = new Client({
    connectionString: sourceUrl,
    connectionTimeoutMillis: 30000,
    ssl: { rejectUnauthorized: false },
  });

  let tables;
  try {
    await source.connect();
    const dbRes = await source.query("SELECT current_database() AS db");
    const currentDb = dbRes.rows[0].db;
    tables = await listPublicTables(source);
    const kind = classify(tables);
    console.log(
      `db-bootstrap: connected db=${currentDb} tables=${tables.length} kind=${kind}`,
    );

    if (kind === "empty" || kind === "eden") {
      writeFileSync(URL_FILE, sourceUrl, { mode: 0o600 });
      console.log("db-bootstrap: using existing DATABASE_URL");
      await source.end();
      return;
    }

    console.log(
      "db-bootstrap: existing database has non-EdenMux tables; creating empty database " +
        TARGET_DB,
    );
    const exists = await source.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [TARGET_DB],
    );
    if (exists.rowCount === 0) {
      // CREATE DATABASE cannot run in a transaction or on a pooler in some setups.
      await source.query(`CREATE DATABASE ${TARGET_DB}`);
      console.log("db-bootstrap: created empty database " + TARGET_DB);
    } else {
      console.log("db-bootstrap: database " + TARGET_DB + " already exists");
    }
    await source.end();

    const targetUrl = withDatabase(sourceUrl, TARGET_DB);
    const target = new Client({
      connectionString: targetUrl,
      connectionTimeoutMillis: 30000,
      ssl: { rejectUnauthorized: false },
    });
    await target.connect();
    const targetTables = await listPublicTables(target);
    const targetKind = classify(targetTables);
    await target.end();
    if (targetKind === "foreign") {
      console.error(
        "FATAL: database " +
          TARGET_DB +
          " already has non-EdenMux tables; refusing to use it",
      );
      process.exit(1);
    }
    writeFileSync(URL_FILE, targetUrl, { mode: 0o600 });
    console.log("db-bootstrap: will use new empty database " + TARGET_DB);
  } catch (err) {
    try {
      await source.end();
    } catch {
      /* ignore */
    }
    console.error("FATAL: db-bootstrap failed:", redactError(err));
    process.exit(1);
  }
}

const isDirect = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirect) {
  main();
}
