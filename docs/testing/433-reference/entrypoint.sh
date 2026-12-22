#!/usr/bin/env bash
# Prepare the volumes as root, then run the app as PUID:PGID.
set -euo pipefail
uid="${PUID:-1000}"
gid="${PGID:-1000}"
run=(setpriv --reuid "$uid" --regid "$gid" --clear-groups)

# The app's user needs an account: Python's getpass and mkcert look it up.
getent group "$gid" >/dev/null || groupadd --gid "$gid" castwright
getent passwd "$uid" >/dev/null || useradd --uid "$uid" --gid "$gid" --home-dir /data --no-create-home castwright

# The slow recursive chown runs only on first start or when PUID/PGID changed.
if [ "$(stat -c %u:%g /data)" != "$uid:$gid" ]; then
  chown -R "$uid:$gid" /data
fi
install -d -o "$uid" -g "$gid" /data/{run,logs,voices,voices/kokoro,handoff,handoff/inbox,handoff/outbox,audio,audio/voices,sidecar-run}

# Docker creates a missing bind-mount folder as root. Never touch one with content.
mkdir -p /workspace
if [ "$(stat -c %u /workspace)" = 0 ] && [ -z "$(ls -A /workspace)" ]; then
  chown "$uid:$gid" /workspace || true
fi
"${run[@]}" test -w /workspace \
  || echo "WARNING: the library folder is not writable by PUID:PGID $uid:$gid. Castwright cannot save books there." >&2

if [ "${LAN_HTTPS:-}" = 1 ]; then
  # `nss` keeps mkcert away from the system trust store, which needs root. The
  # CA lives in /data, so paired devices stay paired across containers.
  TRUST_STORES=nss "${run[@]}" node /app/scripts/setup-lan-certs.mjs --best-effort
fi
cd /app/server
exec "${run[@]}" "$@"
