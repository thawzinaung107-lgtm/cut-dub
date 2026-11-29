#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$(id -u)" -eq 0 ]] || { echo 'Installation requires root; worker execution must not be root' >&2; exit 1; }
for binary in /usr/bin/node /usr/bin/ffprobe /usr/bin/ffmpeg /usr/bin/bwrap /usr/bin/prlimit; do
  [[ -x "$binary" ]] || { echo "Missing prerequisite: $binary" >&2; exit 1; }
done
id capdub-media >/dev/null 2>&1 || useradd --system --home-dir /var/lib/capdub-phase3a --shell /usr/sbin/nologin capdub-media
install -d -o capdub-media -g capdub-media -m 0700 /var/lib/capdub-phase3a /var/lib/capdub-phase3a/work
install -d -o root -g capdub-media -m 0750 /etc/capdub-phase3a
install -d -o root -g root -m 0755 /opt/capdub-phase3a /usr/local/libexec
# No secrets, .env, dist, customer data or preview outputs enter the release.
rsync -a --relative package.json package-lock.json server db shared migrations node_modules /opt/capdub-phase3a/
install -d -o root -g root -m 0755 /opt/capdub-phase3a/scripts
install -m 0644 scripts/processing-health.mjs /opt/capdub-phase3a/scripts/processing-health.mjs
chmod -R a+rX /opt/capdub-phase3a
chown -R root:root /opt/capdub-phase3a
chmod 0755 /opt/capdub-phase3a
install -m 0755 /usr/bin/bwrap /usr/local/libexec/capdub-phase3a-bwrap
install -m 0644 ops/phase3a/apparmor-bwrap /etc/apparmor.d/capdub-phase3a-bwrap
apparmor_parser -r /etc/apparmor.d/capdub-phase3a-bwrap
install -m 0644 ops/phase3a/capdub-phase3a-worker.service /etc/systemd/system/capdub-phase3a-worker.service
systemctl daemon-reload
# Never replace an existing EnvironmentFile, start a service, migrate a database,
# or alter an existing preview implicitly. Configure and start explicitly.
echo 'Installed release/unit/launcher. Supply root:capdub-media 0640 /etc/capdub-phase3a/worker.env; then systemctl start capdub-phase3a-worker.'
