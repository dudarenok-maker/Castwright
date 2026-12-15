"""Guard: the instruct golden's probe voice is a pinned copy under tests/golden/,
never read from the demo `samples/` tree (#5517).

NOT marked `golden`, so it runs in the normal `npm run test:sidecar`.
Git blob ids of the pinned June probe (commit 1f213e4e):
  .pt   e0d46f4e5f3bd16d02ff110ad146d3d4558ac1c9
  .json 470b7e5f96d6e04cbd69652c0d5d895944a64bdf
"""
from __future__ import annotations

import hashlib
import json
import subprocess

import pytest

from tests.golden.test_instruct_golden import (
    BASELINE_PATH,
    GOLDEN_DIR,
    PROBE_VOICE_DIR,
    REPO_ROOT,
    VOICE_ID,
)

PT_SHA256 = "0c2102055955d7c9825f55d4dccb8974faaf1841cbf1d7d6d2a52b06328eeb6c"
JSON_SHA256 = "ea8985c4626eb398459f218289176659c21fc0ceebd894269d30f161fe20760a"


def _sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_probe_voice_dir_is_inside_golden_and_not_samples():
    resolved = PROBE_VOICE_DIR.resolve()
    assert resolved.is_relative_to(GOLDEN_DIR.resolve())
    assert not resolved.is_relative_to((REPO_ROOT / "samples").resolve())


def test_probe_voice_files_exist():
    assert (PROBE_VOICE_DIR / f"{VOICE_ID}.pt").is_file()
    assert (PROBE_VOICE_DIR / f"{VOICE_ID}.json").is_file()


def test_probe_voice_bytes_are_pinned():
    assert _sha256(PROBE_VOICE_DIR / f"{VOICE_ID}.pt") == PT_SHA256
    assert _sha256(PROBE_VOICE_DIR / f"{VOICE_ID}.json") == JSON_SHA256


@pytest.mark.parametrize("suffix", ["pt", "json"])
def test_probe_voice_files_are_binary_in_gitattributes(suffix):
    # The pin hashes working-tree bytes; with Git for Windows' default
    # core.autocrlf=true the .json would materialise as CRLF and break it unless
    # .gitattributes marks it binary (`text: unset`).
    path = (PROBE_VOICE_DIR / f"{VOICE_ID}.{suffix}").relative_to(REPO_ROOT)
    out = subprocess.run(
        ["git", "-C", str(REPO_ROOT), "check-attr", "text", "--", path.as_posix()],
        capture_output=True, text=True, check=True,
    ).stdout
    assert out.strip().endswith("text: unset"), out


def test_baseline_voice_matches_probe_voice_id():
    baseline = json.loads(BASELINE_PATH.read_text(encoding="utf-8"))
    assert baseline["voice"] == VOICE_ID
