#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?Set an isolated database URL ending _test}"
: "${SESSION_SECRET:?Set a test-only session secret}"
case "${DATABASE_URL%%\?*}" in *_test) ;; *) echo 'Refusing non-test database' >&2; exit 1;; esac
export NODE_ENV=test MAIL_TRANSPORT=file MAIL_DIR=var/test-mail
npm run db:migrate
npm run db:migrate
npm run db:seed
npm run typecheck:server
npx tsc -b
node scripts/check-localization.mjs
npm run test:api
NODE_ENV=production npx vite build --outDir /tmp/capdub-phase2c-build
if [[ "${1:-}" == '--e2e' ]]; then
  case "${DATABASE_URL%%\?*}" in *_e2e_test) ;; *) echo 'Browser tests require an _e2e_test database' >&2; exit 1;; esac
  export CAPDUB_E2E_BUILD=/tmp/capdub-phase2c-build
  for viewport in desktop laptop tablet-landscape tablet mobile small-mobile; do
    for scenario in 'project management,' 'autosave failure,' 'duplicate requests' 'logout restores' 'public bilingual' 'tour next back' 'switching languages'; do
      npx playwright test --project="$viewport" -g "$scenario"
    done
  done
fi
