#!/usr/bin/env bash
# Prepare the volumes as root, then run the app as PUID:PGID.
set -euo pipefail
if [ "$(id -u)" != 0 ]; then
  echo "ERROR: the container must start as root. Remove 'user:' (or --user) and set PUID and PGID instead; the app then runs as that user." >&2
  exit 1
fi
uid="${PUID:-1000}"
gid="${PGID:-1000}"

# The graphics devices belong to groups (video, render) that the app must keep
# to use the card. Group 0 is never passed on.
groups=()
for device in /dev/kfd /dev/dri/renderD* /dev/nvidia*; do
  [ -e "$device" ] || continue
  group="$(stat -c %g "$device")"
  [ "$group" = 0 ] || groups+=("$group")
done
if [ "${#groups[@]}" -gt 0 ]; then
  supplementary=(--groups "$(printf '%s\n' "${groups[@]}" | sort -un | paste -sd, -)")
else
  supplementary=(--clear-groups)
fi
# HOME is set here, not in the image: root (the health check, a `docker exec`
# shell) would otherwise read files under /data that the app can write.
run=(setpriv --reuid "$uid" --regid "$gid" "${supplementary[@]}" env HOME=/data)

# The app's user needs an account: Python's getpass and mkcert look it up.
getent group "$gid" >/dev/null || groupadd --gid "$gid" castwright
getent passwd "$uid" >/dev/null || useradd --uid "$uid" --gid "$gid" --home-dir /data --no-create-home castwright

# The slow recursive chown runs only on first start or when PUID/PGID changed.
if [ "$(stat -c %u:%g /data)" != "$uid:$gid" ]; then
  echo "Changing the owner of /data to $uid:$gid. With an installed voice engine runtime this can take a while."
  chown -R "$uid:$gid" /data || echo "WARNING: not everything in the data folder could be given to PUID:PGID $uid:$gid." >&2
fi
# The app user owns /data and can plant links there, so root never changes an
# owner through a link, and the folders are created as the app user. A volume
# mounted there starts out root-owned. One that cannot be changed, such as a
# read-only mount, must not stop the start.
own() {
  chown -h "$uid:$gid" "$1" \
    || echo "WARNING: cannot give $1 to PUID:PGID $uid:$gid. Castwright may not be able to write there." >&2
}
while IFS= read -r -d '' path; do own "$path"; done \
  < <(find /data -mindepth 1 -maxdepth 1 \( ! -uid "$uid" -o ! -gid "$gid" \) -print0)
# One level deeper, only where no part of the path is a link. No app process is
# running yet, so nothing can swap one in between the check and the change.
for path in /data/{voices/kokoro,handoff/inbox,handoff/outbox,audio/voices}; do
  [ -d "$path" ] && [ "$(realpath "$path")" = "$path" ] || continue
  [ "$(stat -c %u:%g "$path")" = "$uid:$gid" ] || own "$path"
done
"${run[@]}" mkdir -p /data/{bin,run,logs,voices,voices/kokoro,handoff,handoff/inbox,handoff/outbox,audio,audio/voices,sidecar-run} \
  || echo "WARNING: not every folder could be created in the data folder." >&2

# Docker creates a missing bind-mount folder as root. Never touch one with content.
mkdir -p /workspace
if [ "$(stat -c %u /workspace)" = 0 ] && [ -z "$(ls -A /workspace)" ]; then
  chown "$uid:$gid" /workspace || true
fi
"${run[@]}" test -w /workspace \
  || echo "WARNING: the library folder is not writable by PUID:PGID $uid:$gid. Castwright cannot save books there." >&2

if [ "${LAN_HTTPS:-}" = 1 ]; then
  "${run[@]}" node /app/scripts/setup-lan-certs.mjs --best-effort
fi
cd /app/server
# Only here, with privileges dropped, is the app's ffmpeg on PATH.
exec "${run[@]}" env PATH="/data/bin:$PATH" "$@"
