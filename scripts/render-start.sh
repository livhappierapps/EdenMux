#!/usr/bin/env bash
# Start the EdenMux API on Render after choosing a safe (empty or EdenMux) database.
set -euo pipefail
export NODE_ENV="${NODE_ENV:-production}"

if [ -z "${DATABASE_URL:-}" ]; then
  echo "FATAL: DATABASE_URL is not set" >&2
  exit 1
fi

node scripts/render-db-bootstrap.mjs

if [ ! -f /tmp/edenmux-database-url ]; then
  echo "FATAL: db bootstrap did not write a database URL" >&2
  exit 1
fi
# Re-export without printing the value.
DATABASE_URL="$(cat /tmp/edenmux-database-url)"
export DATABASE_URL
rm -f /tmp/edenmux-database-url

exec node server_dist/index.js
