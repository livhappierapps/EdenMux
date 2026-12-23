import { Pool } from "pg";

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// pg emits "error" on the pool when an idle connection drops (managed Postgres
// closes idle connections routinely). Without a listener Node treats it as an
// uncaught exception and the whole server exits. The pool reconnects by itself.
pool.on("error", (err) => {
  const code = (err as { code?: string }).code ?? err.name;
  console.error(`[db] Idle connection lost: ${code}`);
});
