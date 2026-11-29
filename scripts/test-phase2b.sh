#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?Set DATABASE_URL to an isolated database whose name ends _test}"
: "${SESSION_SECRET:?Set a test-only SESSION_SECRET of at least 32 characters}"
case "${DATABASE_URL%%\?*}" in *_test) ;; *) echo 'Refusing tests outside an isolated _test database' >&2; exit 1;; esac
export NODE_ENV=test MAIL_TRANSPORT=file MAIL_DIR=var/test-mail
npm run db:migrate
npm run db:migrate
npm run db:seed
npm run typecheck:server
npx tsc -b
npm run test:api
npx vite build --outDir /tmp/capdub-phase2b-verification-build
if [[ "${1:-}" == '--e2e' ]]; then
  case "${DATABASE_URL%%\?*}" in *_e2e_test) ;; *) echo 'Browser tests require a database name ending _e2e_test' >&2; exit 1;; esac
  for viewport in desktop laptop tablet mobile small-mobile; do
    npx playwright test --project="$viewport"
  done
fi
