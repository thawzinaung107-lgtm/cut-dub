#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?Supply isolated database ending _test}"
: "${SESSION_SECRET:?Supply a test-only session secret}"
: "${STORAGE_BUCKET:?Supply a private bucket ending -test}"
: "${STORAGE_CORS_ORIGINS:?Supply exact CORS origins configured on the isolated test bucket}"
: "${PROCESSING_QUEUE_PREFIX:?Supply a dedicated queue namespace ending -test}"
case "${DATABASE_URL%%\?*}" in *_test) ;; *) echo 'Refusing non-test database' >&2; exit 1;; esac
case "$STORAGE_BUCKET" in *-test) ;; *) echo 'Refusing non-test bucket' >&2; exit 1;; esac
case "$PROCESSING_QUEUE_PREFIX" in *-test) ;; *) echo 'Refusing non-test queue namespace' >&2; exit 1;; esac
export NODE_ENV=test MAIL_TRANSPORT=file MAIL_DIR=var/test-mail
mkdir -p "$MAIL_DIR" var/phase2c-mail
node scripts/create-media-fixtures.mjs
npm run db:migrate
npm run db:migrate
npm run db:seed
npm run typecheck:server
npx tsc -b
node scripts/check-localization.mjs
npx vitest run tests/api tests/storage
# Core integration must be run non-root against the same selected test infrastructure.
if [[ "$(id -u)" -eq 0 ]]; then
  echo 'Run worker integration separately as capdub-media in /opt/capdub-phase3a; see PROCESSING_WORKER.md' >&2
else
  npx vitest run tests/processing
fi
NODE_ENV=production npx vite build --outDir /tmp/capdub-phase3a-build
if [[ "${1:-}" == '--e2e' ]]; then
  case "${DATABASE_URL%%\?*}" in *_e2e_test) ;; *) echo 'Browser tests require separate _e2e_test database' >&2; exit 1;; esac
  export CAPDUB_E2E_BUILD=/tmp/capdub-phase3a-build
  npx playwright test
fi
