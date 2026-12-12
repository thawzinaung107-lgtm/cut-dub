#!/usr/bin/env bash
# Self-contained preview: local PostgreSQL in var/preview, built frontend served by the API.
# Not for production; see docs/ONLINE_DEPLOYMENT.md.
set -euo pipefail
cd "$(dirname "$0")/.."

PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
PG_DATA="$PWD/var/preview/pgdata"
PG_PORT="${PREVIEW_PG_PORT:-5544}"
APP_PORT="${PORT:-3100}"
SECRETS="$PWD/var/preview/secrets.env"

# PostgreSQL refuses to run as root; use the system postgres account there.
pg() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }

mkdir -p var/preview/mail
if [ "$(id -u)" = 0 ]; then chmod 0755 var var/preview; fi

if [ ! -f "$SECRETS" ]; then
  (
    umask 077
    echo "SESSION_SECRET=$(openssl rand -base64 48 | tr -d '\n')" >"$SECRETS"
    echo "AI_CREDENTIAL_KEYS=preview1:$(openssl rand -base64 32 | tr -d '\n')" >>"$SECRETS"
  )
fi
set -a; . "$SECRETS"; set +a

if [ ! -f "$PG_DATA/PG_VERSION" ]; then
  mkdir -p "$PG_DATA"
  if [ "$(id -u)" = 0 ]; then chown postgres "$PG_DATA"; fi
  chmod 0700 "$PG_DATA"
  pg "$PG_BIN/initdb" -D "$PG_DATA" -U capdub --auth=trust >/dev/null
fi
if ! pg "$PG_BIN/pg_ctl" -D "$PG_DATA" status >/dev/null 2>&1; then
  pg "$PG_BIN/pg_ctl" -D "$PG_DATA" -l /tmp/capdub-preview-postgres.log -w \
    -o "-p $PG_PORT -k /tmp -c listen_addresses=127.0.0.1" start
fi
psql -h 127.0.0.1 -p "$PG_PORT" -U capdub -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='capdub'" | grep -q 1 \
  || psql -h 127.0.0.1 -p "$PG_PORT" -U capdub -d postgres -c "CREATE DATABASE capdub" >/dev/null

# Development mode: production startup demands SMTP and an HTTPS origin.
export NODE_ENV=development
export DATABASE_URL="postgres://capdub@127.0.0.1:$PG_PORT/capdub"
export API_HOST=0.0.0.0 API_PORT="$APP_PORT"
export SERVE_FRONTEND=true FRONTEND_DIST_DIR=dist TRUST_PROXY=true
export FRONTEND_ORIGIN="${PREVIEW_ORIGIN:-http://localhost:$APP_PORT}"
export PUBLIC_APP_URL="$FRONTEND_ORIGIN"
export COOKIE_SECURE=false MAIL_TRANSPORT=file MAIL_DIR=var/preview/mail
export AI_CREDENTIAL_ACTIVE_KEY_ID=preview1

[ -f dist/index.html ] || npm run build
npx tsx db/migrate.ts
npx tsx db/seed.ts
exec npx tsx server/index.ts
