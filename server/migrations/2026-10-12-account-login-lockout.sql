-- The server applies this itself at startup (initAuthDB in server/auth.ts) when
-- the columns are missing, because login reads them and a fresh database would
-- otherwise reject every sign-in. Kept here for running by hand. Safe to re-run.
ALTER TABLE auth_users
  ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;
