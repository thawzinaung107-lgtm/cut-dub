# Run Cut Dub online

This guide is the current production setup. Older phase reports in `DEPLOYMENT.md` describe historical, isolated reviews. The files here prepare a new installation; they do not provision a server or publish a live URL automatically.

## Hosting requirements

Use an Ubuntu 24.04 or comparable Linux VPS with systemd, Node.js 22+, npm, PostgreSQL 17, a dedicated Redis listening on loopback, FFmpeg, FFprobe, bubblewrap, util-linux and Caddy. Start with 4 CPU cores, 8 GiB RAM and at least 30 GiB free disk; increase resources for concurrent work and long videos. Workspaces must have enough space for source copies, intermediate files and output. Worker memory/CPU limits are configurable in the supplied unit.

You also need a domain pointing to the server, an SMTP account, a private HTTPS S3/R2 bucket, and provider accounts for the AI features you intend to enable. The browser uploads directly to storage, so its endpoint must be publicly reachable over HTTPS while the bucket remains private.

Use ports 80/443 for Caddy. The web app listens only on `127.0.0.1:3100`. Keep PostgreSQL and Redis on loopback/private interfaces, with firewall rules preventing public database/queue access. Redis must use AOF persistence and `maxmemory-policy noeviction`; give this environment its own instance or isolated queue prefixes. The current workers require a loopback Redis URL, so managed remote Redis and separate worker hosts need further changes.

## Prepare the release

Create a dedicated service account and private directories as root:

```sh
useradd --system --home-dir /var/lib/capdub --shell /usr/sbin/nologin capdub
install -d -o root -g capdub -m 0750 /etc/capdub
install -d -o root -g root -m 0755 /opt/capdub/releases
install -d -o capdub -g capdub -m 0700 /var/lib/capdub
install -d -o capdub -g capdub -m 0700 /var/lib/capdub/processing
install -d -o capdub -g capdub -m 0700 /var/lib/capdub/processing/work
install -d -o capdub -g capdub -m 0700 /var/lib/capdub/render
install -d -o capdub -g capdub -m 0700 /var/lib/capdub/render/work
```

If the account already exists, reuse it after checking its ownership and home directory. Place a fresh checkout in a versioned directory such as `/opt/capdub/releases/2026-12-11`. From that release directory:

```sh
npm ci
npm run typecheck:server
npm run build
npm run test:deployment
node --input-type=module -e 'import {ensureBrowser} from "@remotion/renderer"; await ensureBrowser()'
```

Keep the whole application release, including `server`, `db`, `shared`, `migrations`, `scripts`, `packages`, `public`, `dist` and `node_modules`. The render worker bundles `packages/video-composition` at runtime. Keep dev dependencies installed: the current startup uses `tsx` and the render toolchain uses build dependencies. Do not run `npm ci --omit=dev` for this setup.

Make the release root-owned and readable by the service account. The downloaded Remotion browser must remain readable and executable there. Install the Linux libraries listed in [Remotion's Linux dependencies](https://www.remotion.dev/docs/miscellaneous/linux-dependencies). Runtime bundling uses a private temporary directory and disables the on-disk Webpack cache.

Voice processing currently requires a real directory inside the release's `var` directory. From the release root, create its private writable workspace; keep all source and dependencies read-only:

```sh
install -d -o root -g root -m 0755 var
install -d -o capdub -g capdub -m 0700 var/voice-work
```

Create this directory for every new release. Do not symlink it outside the release: the voice worker checks the real path and rejects external workspaces.

On a new installation, point `/opt/capdub/current` to the prepared release. For upgrades, stop the Cut Dub services before switching this symlink; never update a running release in place.

## Configure secrets, mail and storage

Copy `ops/production/app.env.example` to `/etc/capdub/app.env`, owned by `root:capdub`, mode `0640`. Replace every placeholder. Generate the session secret with `openssl rand -base64 48` and the AI encryption key with `openssl rand -base64 32`. Keep the key ID and key persistent across deployments and back them up securely.

Use the same exact HTTPS origin for `FRONTEND_ORIGIN` and `PUBLIC_APP_URL`. Keep `COOKIE_SECURE=true`, `MAIL_TRANSPORT=smtp`, `SERVE_FRONTEND=true` and `TRUST_PROXY=loopback` for this Caddy setup. `API_PORT` overrides a hosting platform's `PORT` variable; binding defaults to loopback, so platforms that route directly into a container must set `API_HOST=0.0.0.0` and configure their trusted proxy boundary explicitly.

Set up a dedicated PostgreSQL database/user with ownership of its schema. Use a URL-encoded password in the connection string. The API and all workers must use the same database, storage, encryption keys and matching domain queue prefixes.

Configure the private bucket's CORS for your exact HTTPS frontend origin. Allow `GET`, `HEAD`, `PUT`, `POST`, `DELETE`; allow the upload content/checksum headers and expose `ETag`. Follow [R2 configuration](R2_CONFIGURATION.md) for the full policy and least-privilege credentials. Storage uses a separate origin from the app. Never put secrets in `VITE_*` variables.

## Install the processing sandbox

The processing worker uses `/usr/local/libexec/capdub-phase3a-bwrap` as its fixed sandbox launcher. Install it from the system bubblewrap binary as root:

```sh
install -d -o root -g root -m 0755 /usr/local/libexec
install -o root -g root -m 0755 /usr/bin/bwrap /usr/local/libexec/capdub-phase3a-bwrap
```

On Ubuntu with AppArmor user-namespace restrictions, install the scoped profile shipped in this repository:

```sh
install -m 0644 ops/phase3a/apparmor-bwrap /etc/apparmor.d/capdub-phase3a-bwrap
apparmor_parser -r /etc/apparmor.d/capdub-phase3a-bwrap
```

Do not run the historical Phase 3A installer for this production release: it installs a different release and service. The worker fails startup if sandbox preflight fails. Confirm user namespaces are supported on the chosen host. All media execution must run as `capdub`, never root.

## Migrate and start

Back up an existing database before an upgrade. From `/opt/capdub/current`, explicitly load the production environment and run migrations/role seeding as the service identity:

```sh
sudo -u capdub /usr/bin/node --env-file=/etc/capdub/app.env --import tsx db/migrate.ts
sudo -u capdub /usr/bin/node --env-file=/etc/capdub/app.env --import tsx db/seed.ts
```

Install the service units:

```sh
install -m 0644 ops/production/capdub-api.service /etc/systemd/system/capdub-api.service
install -m 0644 ops/production/capdub-worker@.service /etc/systemd/system/capdub-worker@.service
systemctl daemon-reload
systemctl enable --now capdub-api capdub-worker@processing capdub-worker@translation capdub-worker@recap capdub-worker@voice capdub-worker@render
```

The processing instance includes transcription. The remaining instances handle translation, recap, narration and rendering. The units run as non-root, restart failed processes, restrict filesystem writes, and enforce memory/CPU/task limits. `NoNewPrivileges` requires working unprivileged user namespaces for bubblewrap. Worker writes are limited to `/var/lib/capdub`, the private `var/voice-work` directory and temporary files.

Merge `ops/production/Caddyfile` into your Caddy configuration, replacing `cutdub.example.com` with your hostname. Match its upstream port to `API_PORT`. Preserve any existing sites. Validate the full configuration before reloading Caddy:

```sh
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
```

Caddy handles TLS certificates and redirects HTTP to HTTPS when DNS points to the server and ports 80/443 are reachable. Both frontend navigation and `/api` go to the same app process. Unknown API/health endpoints and missing assets return 404; client navigation can refresh directly without losing the SPA. Hashed build assets are cached for a year; HTML is revalidated.

## Verify the live installation

```sh
curl --fail https://cutdub.example.com/health/live
curl --fail https://cutdub.example.com/health/ready
systemctl status capdub-api 'capdub-worker@*' --no-pager
```

Readiness checks PostgreSQL only. Check Redis persistence and worker logs, register a real account, receive and follow the verification email, log in, refresh a project URL, upload/play a small video, and export a short MP4. Test a small job for each enabled AI feature. Monitor worker errors, queue age, available disk and resource use. Use `node --env-file=/etc/capdub/app.env scripts/processing-health.mjs` as the service identity to check the processing heartbeat.

To configure AI, promote an existing verified account from the release directory:

```sh
sudo -u capdub /usr/bin/node --env-file=/etc/capdub/app.env --import tsx db/bootstrap-admin.ts your-email@example.com
```

Then configure providers, encrypted credentials, models, routes and voices at `/admin/ai`; see [development connections](DEV_CONNECTIONS.md) for the supported live adapter protocols. Ordinary account access does not require provider keys, but AI jobs require enabled purpose routes.

Back up PostgreSQL, private storage and the credential keyring. For rollback, stop these services, switch to a compatible previous release and restart. Retain the additive schema, stored objects and Redis persistence; do not drop data or clear queues as an application rollback.
