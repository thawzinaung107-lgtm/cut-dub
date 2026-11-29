#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${DATABASE_URL:?Supply an isolated database ending _test}"
: "${SESSION_SECRET:?Supply a test-only session secret}"
: "${STORAGE_ENDPOINT:?Supply an isolated loopback S3 test endpoint}"
: "${STORAGE_BUCKET:?Supply a dedicated test bucket ending -test}"
case "${DATABASE_URL%%\?*}" in *_test) ;; *) echo 'Refusing non-test database' >&2; exit 1;; esac
case "$STORAGE_BUCKET" in *-test) ;; *) echo 'Refusing non-test storage bucket' >&2; exit 1;; esac
export NODE_ENV=test MAIL_TRANSPORT=file MAIL_DIR=var/test-mail
mkdir -p "$MAIL_DIR"
node scripts/create-media-fixtures.mjs
npm run db:migrate
npm run db:migrate
npm run db:seed
npm run typecheck:server
npx tsc -b
node scripts/check-localization.mjs
npm run test:api
NODE_ENV=production npx vite build --outDir /tmp/capdub-phase2d-build
if [[ "${1:-}" == '--e2e' ]]; then
  case "${DATABASE_URL%%\?*}" in *_e2e_test) ;; *) echo 'Browser tests require a separate _e2e_test database' >&2; exit 1;; esac
  export CAPDUB_E2E_BUILD=/tmp/capdub-phase2d-build
  for viewport in desktop laptop tablet-landscape tablet mobile small-mobile; do
    for scenario in 'project management,' 'autosave failure,' 'duplicate requests' 'logout restores' 'public bilingual' 'tour next back' 'switching languages'; do
      npx playwright test --project="$viewport" -g "$scenario"
    done
  done
  for viewport in desktop tablet mobile; do
    for scenario in 'media single upload' 'media multipart' 'media rejects' 'media native image'; do
      npx playwright test --project="$viewport" -g "$scenario"
    done
  done
fi
