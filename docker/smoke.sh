#!/usr/bin/env bash
# Prove a built image works: docker/smoke.sh <image> [extra docker run args, e.g. --gpus all]
# Needs docker and curl. Downloads what a first load does: the voice engine
# runtime (CPU ~2 GB; NVIDIA ~8 GB), ffmpeg (~50 MB) and Kokoro (~350 MB).
# ACCELERATOR, when set, is passed to the container; unset, detection decides.
set -euo pipefail
image="$1"; shift
name="castwright-smoke-$$"; url=http://127.0.0.1:18080
fail() { echo "FAIL: $*" >&2; docker logs --tail 60 "$name" >&2 || true; exit 1; }
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; docker volume rm "$name-data" "$name-ws" "$name-dri" "$name-audio" "$name-inbox" "$name-ro" >/dev/null 2>&1 || true; }
trap cleanup EXIT
# PUID 1234 has no account in the base image, unlike the default 1000.
start() { docker run -d --name "$name" -e PUID=1234 -e PGID=1234 -v "$name-data:/data" -v "$name-ws:/workspace" "$@" >/dev/null; }
stop_cleanly() {
  docker stop -t 30 "$name" >/dev/null
  [ "$(docker inspect -f '{{.State.ExitCode}}' "$name")" = 0 ] || fail "stop was not clean"
  docker rm "$name" >/dev/null
}
wait_healthy() {
  for _ in $(seq 60); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' "$name")" = healthy ] && return
    sleep 3
  done
  fail "container never became healthy"
}
# until_ok <seconds> <compact JSON fragment> <path>
until_ok() {
  for _ in $(seq $(($1 / 3))); do
    curl -fsS -m 10 "$url$3" 2>/dev/null | grep -qF "$2" && return
    sleep 3
  done
  fail "$3 never matched $2"
}
post() { curl -fsS -m 30 -X POST -H 'content-type: application/json' -d '{}' "$url$1"; }
# Start the runtime install and print its job id.
bootstrap() {
  local body
  body="$(post /api/setup/venv/bootstrap)" || return 1
  grep -o '"id":"[^"]*"' <<<"$body" | head -1 | cut -d'"' -f4
}
# wait_job <seconds> <path>: until the job is installed; stop at once if it failed.
wait_job() {
  local body=''
  for _ in $(seq $(($1 / 5))); do
    body="$(curl -fsS -m 10 "$url$2" 2>/dev/null || true)"
    case "$body" in
      *'"status":"installed"'*) return ;;
      *'"status":"error"'*) fail "$2 failed: $body" ;;
    esac
    sleep 5
  done
  fail "$2 never finished: $body"
}
smoke() { curl -fsS -m 300 -X POST "$url/api/setup/smoke" | grep -q "\"ok\":true,.*\"durationSec\":[1-9]" || fail "$1"; }
speaks() {
  until_ok 300 '"sidecar":{"status":"pass"' /api/setup/readiness
  until_ok 10 '"installed":true' /api/kokoro/detect
  smoke "$1"
}
stamp=/data/venv/.venv-stamp.json
req_hash() { docker exec "$name" grep -o '"reqHash": *"[^"]*"' "$stamp"; }
local_mode=(-p 127.0.0.1:18080:8080 -e LAN_HTTPS=0 -e BIND_HOST=0.0.0.0 ${ACCELERATOR:+-e "ACCELERATOR=$ACCELERATOR"})
# With no extra argument the container is given no card.
expected_profile="${ACCELERATOR:-}"
if [ -z "$expected_profile" ] && [ "$#" = 0 ]; then expected_profile=cpu; fi

echo "1/7 a bare docker run exposes nothing"
start -p 127.0.0.1:18080:8080 "$image"
wait_healthy
code="$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$url/api/library" || true)"
[ "$code" = 000 ] || fail "bare run answered /api/library with $code"
docker rm -f "$name" >/dev/null
docker volume rm "$name-data" "$name-ws" >/dev/null

echo "2/7 first load: a cut-off runtime install recovers, then ffmpeg and Kokoro install and it speaks"
start "${local_mode[@]}" "$@" "$image"
wait_healthy
curl -fsS -m 10 "$url/" | grep -q '<div id="root"' || fail "UI not served"
for check in sidecar ffmpeg tts analyzer; do
  until_ok 60 "\"$check\":{\"status\":\"fail\"" /api/setup/readiness
done
bootstrap >/dev/null || fail "the runtime install did not start"
sleep 30
docker kill "$name" >/dev/null
docker rm "$name" >/dev/null
start "${local_mode[@]}" "$@" "$image"
wait_healthy
docker exec "$name" test -d /data/venv || fail "the kill came before the runtime folder existed"
docker exec "$name" sh -c '! test -e /data/venv/.venv-stamp.json' || fail "the runtime install had finished before the kill"
job="$(bootstrap)" || fail "the runtime install did not restart"
wait_job 2400 "/api/setup/venv/bootstrap/$job"
if [ -n "$expected_profile" ]; then
  docker exec "$name" grep -q "\"profile\": *\"$expected_profile\"" "$stamp" || fail "the runtime is not the $expected_profile one"
fi
post /api/ffmpeg/install >/dev/null || fail "the ffmpeg install did not start"
until_ok 600 '"installed":true' /api/ffmpeg/detect
until_ok 300 '"sidecar":{"status":"pass"' /api/setup/readiness
post /api/kokoro/install >/dev/null || fail "the Kokoro install was refused"
until_ok 600 '"installed":true' /api/kokoro/detect
speaks "synthesis failed after the first load"
[ "$(docker exec "$name" stat -c %u /data/voices/kokoro/kokoro-v1.0.onnx)" = 1234 ] || fail "app is not running as PUID"

echo "3/7 a new container keeps everything and speaks"
stop_cleanly
start "${local_mode[@]}" "$@" "$image"
wait_healthy
until_ok 10 '"installed":true' /api/ffmpeg/detect
speaks "synthesis failed after recreating the container"

echo "4/7 a runtime from older requirements is updated at start, then speaks"
current="$(req_hash)" || fail "the stamp has no reqHash"
docker exec "$name" sed -i 's/"reqHash": *"[^"]*"/"reqHash": "older"/' "$stamp"
stop_cleanly
start "${local_mode[@]}" "$@" "$image"
wait_healthy
for _ in $(seq 200); do
  [ "$(req_hash)" = "$current" ] && break
  sleep 3
done
[ "$(req_hash)" = "$current" ] || fail "the runtime was not updated"
speaks "synthesis failed after the update"
stop_cleanly

echo "5/7 the app keeps the group that owns a graphics device"
docker run --rm --entrypoint sh -v "$name-dri:/dri" "$image" -c 'touch /dri/renderD128 && chgrp 4242 /dri/renderD128'
start "${local_mode[@]}" -v "$name-dri:/dev/dri" "$@" "$image"
wait_healthy
groups="$(docker exec "$name" sh -c 'grep "^Groups:" "/proc/$(pgrep -o -f "^node .*dist/index.js")/status"')"
grep -qw 4242 <<<"$groups" || fail "the app lost the device's group: $groups"
docker rm -f "$name" >/dev/null

echo "6/7 nothing planted in /data runs as root or takes over a folder"
# A volume mounted inside /data starts out root-owned. A read-only one cannot be
# changed and only warns. The proxy goes nowhere: the health check must not use it.
start "${local_mode[@]}" -v "$name-audio:/data/audio" -v "$name-inbox:/data/handoff/inbox" \
  -v "$name-ro:/data/ro:ro" -e http_proxy=http://127.0.0.1:1 "$@" "$image"
wait_healthy
for mounted in /data/audio /data/handoff/inbox; do
  [ "$(docker exec "$name" stat -c %u:%g "$mounted")" = 1234:1234 ] || fail "a volume mounted at $mounted was left to root"
done
logs="$(docker logs "$name" 2>&1)"
grep -q 'WARNING: cannot give /data/ro ' <<<"$logs" || fail "no warning for the read-only mount"
[ "$(docker exec "$name" sh -c 'echo "$HOME"')" = /root ] || fail "a root shell has the app's HOME"
# A root-owned folder that a planted parent link leads to.
docker exec "$name" mkdir /etc/kokoro
# Planted as the app user, which owns /data.
docker exec -u 1234:1234 "$name" sh -ec '
  for tool in curl setpriv; do
    printf "#!/bin/sh\n[ \$(id -u) = 0 ] && : > /data/root-ran-$tool\nexec /usr/bin/$tool \"\$@\"\n" > /data/bin/$tool
    chmod +x /data/bin/$tool
  done
  echo "output = /etc/written-by-curlrc" > /data/.curlrc
  rm -rf /data/logs
  ln -s /etc /data/logs
  mv /data/voices /data/voices.kept
  ln -s /etc /data/voices'
docker restart -t 30 "$name" >/dev/null
wait_healthy
for tool in curl setpriv; do
  docker exec "$name" test ! -e "/data/root-ran-$tool" || fail "root ran /data/bin/$tool"
done
docker exec "$name" test ! -e /etc/written-by-curlrc || fail "root's curl read /data/.curlrc"
for folder in /etc /etc/kokoro; do
  owner="$(docker exec "$name" stat -c %u:%g "$folder")"
  [ "$owner" = 0:0 ] || fail "a link in /data gave $folder to $owner"
done
docker exec -u 1234:1234 "$name" sh -ec '
  rm -f /data/bin/curl /data/bin/setpriv /data/.curlrc /data/logs /data/voices
  mv /data/voices.kept /data/voices'
stop_cleanly

echo "7/7 LAN mode: HTTPS, this machine trusted, other addresses need a token"
start --network host -e LAN_HTTPS=1 "$image"
wait_healthy
code="$(docker exec "$name" curl -sk -o /dev/null -w '%{http_code}' https://127.0.0.1:8443/api/library)"
[ "$code" = 200 ] || fail "loopback got $code"
docker exec "$name" test -f /data/.local/share/mkcert/rootCA.pem || fail "the app's HOME is not /data"
# The app's certificate button runs mkcert as PUID, apart from the entrypoint.
docker exec "$name" curl -skf -m 120 -X POST https://127.0.0.1:8443/api/lan/cert/regenerate | grep -q '"hosts"' \
  || fail "the certificate cannot be regenerated from the app"
ip="$(docker exec "$name" hostname -I | awk '{print $1}')"
code="$(docker exec "$name" curl -sk -o /dev/null -w '%{http_code}' "https://$ip:8443/api/library")"
[ "$code" = 401 ] || fail "LAN address without a token got $code"
docker exec "$name" curl -skf "https://$ip:8443/cert/root.crt" | grep -q CERTIFICATE || fail "a phone cannot download the certificate"
echo "PASS"
