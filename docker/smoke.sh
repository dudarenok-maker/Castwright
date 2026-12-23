#!/usr/bin/env bash
# Prove a built image works: docker/smoke.sh <image> [extra docker run args, e.g. --gpus all]
# Needs docker and curl. Downloads the Kokoro weights (~350 MB).
set -euo pipefail
image="$1"; shift
name="castwright-smoke-$$"; url=http://127.0.0.1:18080
fail() { echo "FAIL: $*" >&2; docker logs --tail 60 "$name" >&2 || true; exit 1; }
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; docker volume rm "$name-data" "$name-ws" >/dev/null 2>&1 || true; }
trap cleanup EXIT
# PUID 1234 has no account in the base image, unlike the default 1000.
start() { docker run -d --name "$name" -e PUID=1234 -e PGID=1234 -v "$name-data:/data" -v "$name-ws:/workspace" "$@" >/dev/null; }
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
smoke() { curl -fsS -m 300 -X POST "$url/api/setup/smoke" | grep -q "\"ok\":true,.*\"durationSec\":[1-9]" || fail "$1"; }
local_mode=(-p 127.0.0.1:18080:8080 -e LAN_HTTPS=0 -e BIND_HOST=0.0.0.0)

echo "1/4 a bare docker run exposes nothing"
start -p 127.0.0.1:18080:8080 "$image"
wait_healthy
code="$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$url/api/library" || true)"
[ "$code" = 000 ] || fail "bare run answered /api/library with $code"
docker rm -f "$name" >/dev/null

echo "2/4 local mode serves the app, installs Kokoro and speaks"
start "${local_mode[@]}" "$@" "$image"
wait_healthy
curl -fsS -m 10 "$url/" | grep -q '<div id="root"' || fail "UI not served"
until_ok 180 '"sidecar":{"status":"pass"' /api/setup/readiness
curl -fsS -m 30 -X POST -H 'content-type: application/json' -d '{}' "$url/api/kokoro/install" >/dev/null
until_ok 600 '"installed":true' /api/kokoro/detect
until_ok 180 '"sidecar":{"status":"pass"' /api/setup/readiness
smoke "synthesis failed after the install"
[ "$(docker exec "$name" stat -c %u /data/voices/kokoro/kokoro-v1.0.onnx)" = 1234 ] || fail "app is not running as PUID"
docker exec -u 1234 -e COQUI_TOS_AGREED=1 "$name" server/tts-sidecar/.venv/bin/python -c "import getpass, TTS; getpass.getuser()" || fail "Coqui is not importable as PUID"

echo "3/4 a new container on the same volume still has the model"
docker stop -t 30 "$name" >/dev/null
[ "$(docker inspect -f '{{.State.ExitCode}}' "$name")" = 0 ] || fail "stop was not clean"
docker rm "$name" >/dev/null
start "${local_mode[@]}" "$@" "$image"
wait_healthy
until_ok 180 '"sidecar":{"status":"pass"' /api/setup/readiness
until_ok 10 '"installed":true' /api/kokoro/detect
smoke "synthesis failed after recreating the container"
docker rm -f "$name" >/dev/null

echo "4/4 LAN mode: HTTPS, this machine trusted, other addresses need a token"
start --network host -e LAN_HTTPS=1 "$image"
wait_healthy
code="$(docker exec "$name" curl -sk -o /dev/null -w '%{http_code}' https://127.0.0.1:8443/api/library)"
[ "$code" = 200 ] || fail "loopback got $code"
# The app's certificate button runs mkcert as PUID, apart from the entrypoint.
docker exec "$name" curl -skf -m 120 -X POST https://127.0.0.1:8443/api/lan/cert/regenerate | grep -q '"hosts"' \
  || fail "the certificate cannot be regenerated from the app"
ip="$(docker exec "$name" hostname -I | awk '{print $1}')"
code="$(docker exec "$name" curl -sk -o /dev/null -w '%{http_code}' "https://$ip:8443/api/library")"
[ "$code" = 401 ] || fail "LAN address without a token got $code"
docker exec "$name" curl -skf "https://$ip:8443/cert/root.crt" | grep -q CERTIFICATE || fail "a phone cannot download the certificate"
echo "PASS"
