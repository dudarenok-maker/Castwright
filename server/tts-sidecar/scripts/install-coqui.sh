#!/usr/bin/env bash
# install-coqui.sh -- thin POSIX wrapper around install-coqui.mjs.
#
# The real installer is cross-platform Node ESM (install-coqui.mjs) per the
# deployer-spread convention, and it is what the in-app installer (Admin ->
# Model Manager) spawns. This wrapper only keeps a discoverable .sh entry point
# for scripted/offline setups, so there is ONE installer: it pip-installs
# coqui-tts, verifies the clone path, and pre-fetches the XTTS v2 weights
# (download only, never constructing the model; a failed pre-fetch is a WARN,
# not a FAIL, and the weights then download on first load) into the lib's
# DEFAULT user-data dir. That default dir is where the sidecar runtime and
# server/src/tts/coqui-install-detect.ts look, so no TTS_HOME or target-dir
# override is offered: pointing it elsewhere pre-fetches into a directory the
# runtime ignores. Arguments (e.g. --extras-only) are forwarded to node.

set -euo pipefail

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"

if ! command -v node >/dev/null 2>&1; then
    echo "[install-coqui] FAIL: 'node' is not on PATH. Install Node 20.6+ first."
    exit 1
fi

exec node "${SCRIPT_DIR}/install-coqui.mjs" "$@"
