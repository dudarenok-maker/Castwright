"""Host-memory leak guard tests (2026-05-30 incident).

A long-lived sidecar grew to ~54 GB committed-private host RAM and the OS
killed the Node server mid-run. Root cause: dropping a heavy PyTorch model
(`self._base = None`) doesn't refcount-free it — nn.Module/Parameter graphs
hold reference CYCLES, so the backing host storage lingers until CPython's
cyclic GC runs, which lags under the synth load. The fix: every model-unload
path now `gc.collect()`s explicitly, plus a watchdog + /debug/memory readout.

These pin: (1) the unload paths force a collect, (2) the memory readout +
threshold parsing behave, (3) /debug/memory exposes the diagnostic surface.
"""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import threading
import time
import types
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import main  # noqa: E402
from tests.arrival_lock import ArrivalLock  # noqa: E402


class _CountingGc:
    """Wraps the real gc module, counting collect() calls so a test can assert
    an unload path forced a collection — while delegating get_count/get_objects/
    garbage so /debug/memory and anything else still works."""

    def __init__(self, real) -> None:
        self._real = real
        self.collect_calls = 0

    def collect(self, *args, **kwargs) -> int:
        self.collect_calls += 1
        return 0

    def __getattr__(self, name):
        return getattr(self._real, name)


class _FakeCudaTorch:
    """Stub torch whose cuda.is_available() is False, so the unload paths skip
    empty_cache() (no real CUDA call) while we assert the gc.collect() fired."""

    class _Cuda:
        @staticmethod
        def is_available() -> bool:
            return False

    cuda = _Cuda()


# --- the core fix: unload paths force a cyclic collection ---


def test_qwen_unload_design_collects_and_drops(monkeypatch):
    """unload_design() must drop the heavy VoiceDesign ref AND force a
    gc.collect() — otherwise its ~3.4 GB host copy lingers in the cyclic-GC
    backlog (the dominant contributor to the 54 GB leak)."""
    counting = _CountingGc(main.gc)
    monkeypatch.setattr(main, "gc", counting)

    engine = main.QwenEngine()
    engine._design = object()  # sentinel "loaded" design model

    engine.unload_design()

    assert engine._design is None
    assert counting.collect_calls >= 1, "unload_design must gc.collect()"


def test_qwen_unload_design_noop_when_idle(monkeypatch):
    """No design resident → early return, no collect (don't pay GC cost on the
    common per-generation no-op path that synthesize() hits every chapter)."""
    counting = _CountingGc(main.gc)
    monkeypatch.setattr(main, "gc", counting)

    engine = main.QwenEngine()
    engine._design = None

    engine.unload_design()

    assert counting.collect_calls == 0, "idle unload_design must not gc.collect()"


def test_qwen_unload_collects_and_clears_cache(monkeypatch):
    """unload() drops Base + VoiceDesign + the in-memory prompt cache and forces
    a collect so none of the dropped graphs survive in the GC backlog."""
    counting = _CountingGc(main.gc)
    monkeypatch.setattr(main, "gc", counting)

    engine = main.QwenEngine()
    engine._base = object()
    engine._design = object()
    engine._prompt_cache["narrator"] = (object(), "English")

    engine.unload()

    assert engine._base is None
    assert engine._design is None
    assert engine._prompt_cache == {}
    assert counting.collect_calls >= 1, "unload must gc.collect()"


def test_coqui_unload_collects(monkeypatch):
    """The same cycle-breaking applies to the Coqui XTTS model (~3 GB)."""
    counting = _CountingGc(main.gc)
    monkeypatch.setattr(main, "gc", counting)

    engine = main.CoquiEngine()
    engine._tts = object()
    engine._torch = _FakeCudaTorch()  # cuda unavailable → empty_cache() skipped

    engine.unload()

    assert engine._tts is None
    assert counting.collect_calls >= 1, "Coqui unload must gc.collect()"


def test_reclaim_host_and_vram_collects(monkeypatch):
    """The watchdog's reclaim helper must gc.collect() (then best-effort
    empty_cache, which it swallows on any torch/CUDA error)."""
    counting = _CountingGc(main.gc)
    monkeypatch.setattr(main, "gc", counting)

    main._reclaim_host_and_vram()

    assert counting.collect_calls >= 1


# --- the readout: _process_mem + threshold parsing ---


def test_process_mem_reports_rss():
    """psutil is present in the venv → _process_mem returns a positive RSS."""
    mem = main._process_mem()
    assert "rss_mb" in mem
    assert mem["rss_mb"] > 0


def test_process_mem_degrades_without_psutil(monkeypatch):
    """No psutil handle → empty dict, so the watchdog/endpoint degrade to 'no
    readout' instead of crashing."""
    monkeypatch.setattr(main, "_PROC", None)
    assert main._process_mem() == {}


def test_mem_warn_threshold_parsing(monkeypatch):
    """Default 8192; explicit override honoured; garbage falls back to default;
    0 is a valid 'logging only, no reclaim' value."""
    monkeypatch.delenv("SIDECAR_RSS_WARN_MB", raising=False)
    assert main._mem_warn_threshold_mb() == 8192.0

    monkeypatch.setenv("SIDECAR_RSS_WARN_MB", "12000")
    assert main._mem_warn_threshold_mb() == 12000.0

    monkeypatch.setenv("SIDECAR_RSS_WARN_MB", "not-a-number")
    assert main._mem_warn_threshold_mb() == 8192.0

    monkeypatch.setenv("SIDECAR_RSS_WARN_MB", "0")
    assert main._mem_warn_threshold_mb() == 0.0


# --- side-11: bound the oneDNN primitive cache (the variable-shape host leak) ---


def test_onednn_primitive_cache_capacity_default():
    """Importing main must pin ONEDNN_PRIMITIVE_CACHE_CAPACITY (issue #399).

    The Code2Wav codec runs on CPU; unbounded, oneDNN caches one JIT'd kernel +
    scratchpad per distinct input shape — the monotonic committed-RAM climb the
    process-recycle contains. main.py setdefaults the cap BEFORE torch's first
    CPU conv (module top, beside PYTORCH_CUDA_ALLOC_CONF). `import main` above
    already ran it, so a clean pytest env carries the key; deleting the
    setdefault line breaks this test. An operator override wins (setdefault),
    so assert presence + a sane non-negative integer rather than the literal 64.
    """
    raw = os.environ.get("ONEDNN_PRIMITIVE_CACHE_CAPACITY")
    assert raw is not None, "main.py must setdefault ONEDNN_PRIMITIVE_CACHE_CAPACITY"
    # A dev shell may pre-set the var (setdefault keeps it) — fail with a clear
    # assertion on a non-integer value rather than erroring inside int().
    assert raw.lstrip("-").isdigit(), f"non-integer ONEDNN_PRIMITIVE_CACHE_CAPACITY {raw!r}"
    assert int(raw) >= 0


# --- #6319: torch 2.14's Triton kernels are off (no C compiler needed) ---


@pytest.mark.parametrize("operator, seen", [(None, "1"), ("0", "0")])
def test_torch_native_jit_is_off_before_the_first_torch_import(tmp_path, operator, seen):
    """torch reads TORCH_DISABLE_NATIVE_JIT once, at `import torch`, so what
    counts is the value at that moment. A stand-in `torch` records it, in a
    fresh process: this one has imported main (and maybe torch) already.
    """
    (tmp_path / "torch.py").write_text(
        "import os\nSEEN = os.environ.get('TORCH_DISABLE_NATIVE_JIT')\n", encoding="utf-8"
    )
    env = {**os.environ, "PYTHONPATH": str(tmp_path)}
    env.pop("TORCH_DISABLE_NATIVE_JIT", None)
    if operator is not None:
        env["TORCH_DISABLE_NATIVE_JIT"] = operator
    result = subprocess.run(
        [sys.executable, "-c", "import main, torch; print(torch.SEEN)"],
        cwd=str(SIDECAR_ROOT),
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip().splitlines()[-1] == seen


# --- side-11: env-gated MKLDNN disable (variable-shape host-leak probe) ---


def test_disable_mkldnn_parsing(monkeypatch):
    """Default OFF (opt-in); truthy tokens enable; garbage / 0 / unset → OFF."""
    monkeypatch.delenv("SIDECAR_DISABLE_MKLDNN", raising=False)
    assert main._disable_mkldnn() is False

    for truthy in ("1", "true", "TRUE", "yes", "on"):
        monkeypatch.setenv("SIDECAR_DISABLE_MKLDNN", truthy)
        assert main._disable_mkldnn() is True, truthy

    for falsy in ("0", "false", "no", "off", "not-a-bool", ""):
        monkeypatch.setenv("SIDECAR_DISABLE_MKLDNN", falsy)
        assert main._disable_mkldnn() is False, falsy


class _FakePerfTorch:
    """Stub torch exposing exactly the attributes `_apply_torch_perf_flags`
    touches, so we can assert the mkldnn gate flips the flag WITHOUT regressing
    the always-on TF32 / matmul-precision settings."""

    def __init__(self) -> None:
        from types import SimpleNamespace

        self.backends = SimpleNamespace(
            cuda=SimpleNamespace(matmul=SimpleNamespace(allow_tf32=False)),
            cudnn=SimpleNamespace(allow_tf32=False),
            mkldnn=SimpleNamespace(enabled=True),
        )
        self.matmul_precision = None

    def set_float32_matmul_precision(self, value: str) -> None:
        self.matmul_precision = value


def test_apply_torch_perf_flags_disables_mkldnn_when_gated(monkeypatch):
    """SIDECAR_DISABLE_MKLDNN on → mkldnn.enabled flipped False; off → left True.
    Either way the TF32 / matmul-precision flags are still applied (no regress)."""
    monkeypatch.setenv("SIDECAR_DISABLE_MKLDNN", "1")
    t = _FakePerfTorch()
    main._apply_torch_perf_flags(t)
    assert t.backends.mkldnn.enabled is False
    assert t.backends.cuda.matmul.allow_tf32 is True
    assert t.backends.cudnn.allow_tf32 is True
    assert t.matmul_precision == "high"

    monkeypatch.setenv("SIDECAR_DISABLE_MKLDNN", "0")
    t2 = _FakePerfTorch()
    main._apply_torch_perf_flags(t2)
    assert t2.backends.mkldnn.enabled is True  # untouched when gate off
    assert t2.backends.cuda.matmul.allow_tf32 is True  # TF32 still applied


# --- process-recycle (committed-private hard ceiling → self-restart via srv-15) ---


def test_process_commit_mb_reports_private():
    """psutil is present in the venv → committed-private (Windows pmem.private /
    elsewhere uss) is a positive figure, and ≥ RSS (private/committed exceeds the
    resident set — the whole reason the recycle keys on it)."""
    commit = main._process_commit_mb()
    assert commit is not None
    assert commit > 0


def test_process_commit_mb_none_without_psutil(monkeypatch):
    monkeypatch.setattr(main, "_PROC", None)
    assert main._process_commit_mb() is None


def test_mem_restart_threshold_parsing(monkeypatch):
    """Explicit override honoured; -1 disables; garbage falls through to the
    RAM-based default; unset → 70% of total physical RAM, at least 32000 MB."""
    import psutil

    monkeypatch.setenv("SIDECAR_RESTART_MB", "30000")
    assert main._mem_restart_threshold_mb() == 30000.0

    monkeypatch.setenv("SIDECAR_RESTART_MB", "-1")
    assert main._mem_restart_threshold_mb() == 0.0  # disabled

    monkeypatch.setenv("SIDECAR_RESTART_MB", "garbage")
    assert main._mem_restart_threshold_mb() > 0  # falls through to RAM default

    monkeypatch.delenv("SIDECAR_RESTART_MB", raising=False)
    expected = max(0.70 * psutil.virtual_memory().total / 1_000_000.0, 32000.0)
    assert abs(main._mem_restart_threshold_mb() - expected) < 1.0


def test_mem_restart_disabled_without_psutil(monkeypatch):
    """No override + no psutil → 0 (disabled): never guess a ceiling that could
    fire on a healthy small box."""
    monkeypatch.delenv("SIDECAR_RESTART_MB", raising=False)
    monkeypatch.setattr(main, "psutil", None)
    assert main._mem_restart_threshold_mb() == 0.0


def test_should_restart():
    """Recycle iff a positive ceiling is set AND committed memory meets it."""
    assert main._should_restart(35000, 30000) is True
    assert main._should_restart(30000, 30000) is True  # inclusive
    assert main._should_restart(29999, 30000) is False
    assert main._should_restart(99999, 0) is False  # disabled ceiling


def test_schedule_restart_is_idempotent(monkeypatch, drain):
    """Two over-ceiling ticks schedule exactly ONE exit (the flag guards it).
    The `drain` fixture patches `_restart_now` so the timer can't actually kill
    pytest. With nothing in flight (srv-17c) the drain returns immediately, so
    this is also the no-wait path."""
    monkeypatch.setattr(main, "_restart_scheduled", False)
    monkeypatch.setattr(main, "_restart_pending", False)
    monkeypatch.setattr(main, "_inflight_synth", 0)  # nothing to drain → exits at once

    main._schedule_restart_exit(50000, 45000)
    main._schedule_restart_exit(51000, 45000)  # second call must be a no-op
    assert main._restart_scheduled is True
    assert main._restart_pending is True  # new synth now fast-fails 503

    assert drain.finish() == [main._RESTART_EXIT_CODE]


# --- srv-17c: drain in-flight synth before the recycle self-exit ---


def test_drain_grace_parsing(monkeypatch):
    """Default 180000ms; explicit override honoured; garbage → default; 0
    (draining disabled → immediate exit) is a valid value."""
    monkeypatch.delenv("SIDECAR_DRAIN_GRACE_MS", raising=False)
    assert main._drain_grace_ms() == 180000

    monkeypatch.setenv("SIDECAR_DRAIN_GRACE_MS", "5000")
    assert main._drain_grace_ms() == 5000

    monkeypatch.setenv("SIDECAR_DRAIN_GRACE_MS", "not-a-number")
    assert main._drain_grace_ms() == 180000

    monkeypatch.setenv("SIDECAR_DRAIN_GRACE_MS", "0")
    assert main._drain_grace_ms() == 0


def test_max_text_length_parsing(monkeypatch):
    """side-13: default 8000; explicit override honoured; garbage → default;
    0 (cap disabled) is a valid value."""
    monkeypatch.delenv("MAX_TEXT_LENGTH", raising=False)
    assert main._max_text_length() == 8000

    monkeypatch.setenv("MAX_TEXT_LENGTH", "1234")
    assert main._max_text_length() == 1234

    monkeypatch.setenv("MAX_TEXT_LENGTH", "not-a-number")
    assert main._max_text_length() == 8000

    monkeypatch.setenv("MAX_TEXT_LENGTH", "0")
    assert main._max_text_length() == 0


def test_drain_waits_for_inflight_then_exits(monkeypatch, drain):
    """The drain holds the exit while a synth is in flight, then fires `_restart_now`
    once the counter reaches 0 — so the in-flight chapter finishes on its worker
    instead of failing."""
    monkeypatch.setattr(main, "_inflight_synth", 1)  # one chapter mid-synth

    def finish_synth_on_second_poll():
        if len(drain.polls) == 2:
            monkeypatch.setattr(main, "_inflight_synth", 0)

    drain.on_poll = finish_synth_on_second_poll
    t = threading.Thread(target=main._drain_then_restart, args=(60000,), daemon=True)
    t.start()

    assert drain.finish() == [main._RESTART_EXIT_CODE]
    assert drain.polls == [(0.5, False), (0.5, False)], "must keep draining, without exiting, while synth is in flight"


def test_drain_grace_expiry_exits_anyway(monkeypatch, drain):
    """If the grace expires with a synth STILL in flight, exit regardless — the
    server's in-worker recovery re-renders that chapter (best-effort drain)."""
    monkeypatch.setattr(main, "_inflight_synth", 1)  # never drains

    t = threading.Thread(target=main._drain_then_restart, args=(600,), daemon=True)
    t.start()

    assert drain.finish() == [main._RESTART_EXIT_CODE]
    assert drain.polls == [(0.5, False), (0.5, False)]  # 600ms grace at 500ms a poll


def test_drain_disabled_exits_immediately(monkeypatch, drain):
    """SIDECAR_DRAIN_GRACE_MS=0 → draining disabled: exit at once even with synth
    in flight (the pre-srv-17c immediate-recycle behaviour)."""
    monkeypatch.setattr(main, "_inflight_synth", 5)  # would block if draining

    t = threading.Thread(target=main._drain_then_restart, args=(0,), daemon=True)
    t.start()

    assert drain.finish() == [main._RESTART_EXIT_CODE]
    assert drain.polls == []  # NO drain wait


def test_synthesize_fast_fails_503_while_recycling(monkeypatch):
    """While `_restart_pending` is set, /synthesize returns a NON-poisoned 503 so
    the server classifies it transient (5xx, not poisoned) and its in-worker
    recovery rides out the respawn — no new chapter enters the dying process."""
    # Mirror test_debug_memory: drop kokoro before TestClient fires the eager
    # preload, swap a fresh cold qwen so the lookup succeeds without weights.
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())
    monkeypatch.setattr(main, "_process_poisoned", False)
    monkeypatch.setattr(main, "_restart_pending", True)

    with TestClient(main.app) as client:
        r = client.post(
            "/synthesize",
            json={"engine": "qwen", "model": "qwen", "voice": "v", "text": "hello"},
        )

    assert r.status_code == 503
    body = r.json()
    assert "recycling" in body["detail"].lower()
    assert "poisoned" not in body  # NOT the CUDA-poison 503 — server must treat it transient


def test_load_reports_not_ready_while_recycling(monkeypatch):
    """The 2026-05-31 cascade fix: while `_restart_pending` is set, /load must NOT
    answer the instant `{"status":"ready"}` (the model is still resident) — it has
    to mirror the /synthesize drain fence with the recycling 503. Otherwise the
    server's readiness gate (ensureSidecarEngineReady → /load) sees `ready` and
    marches a queued chapter straight into a 503, dropping every chapter started
    during the ~2-min drain window. With the fence, the gate POLLS through the
    drain+respawn instead."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())
    monkeypatch.setattr(main, "_restart_pending", True)

    with TestClient(main.app) as client:
        r = client.post("/load", json={"engine": "qwen"})

    assert r.status_code == 503
    body = r.json()
    assert "recycling" in body["detail"].lower()
    assert body.get("status") != "ready"  # the gate must treat this as keep-waiting


def test_design_voice_fast_fails_503_while_recycling(monkeypatch):
    """Mirrors test_synthesize_fast_fails_503_while_recycling: a design/mint
    call started AFTER a recycle is already pending must fast-fail 503 too,
    not race the drain (code-review finding on the meta-tensor self-recycle:
    design/mint calls were the only synth-shaped endpoints with NO drain-fence
    coverage at all)."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())
    monkeypatch.setattr(main, "_restart_pending", True)

    with TestClient(main.app) as client:
        r = client.post(
            "/qwen/design-voice",
            json={"voiceId": "v1", "instruct": "a calm narrator"},
        )

    assert r.status_code == 503
    assert "recycling" in r.json()["detail"].lower()


def test_design_voice_counts_as_inflight_synth(monkeypatch):
    """The drain fence `_schedule_model_load_fault_restart` waits on
    (`_inflight_synth`) must actually cover a design call — a load fault
    triggered by a SIBLING request must not sever a design that's already
    mid-GPU-forward. Asserts the counter is 1 while design_voice runs and back
    to 0 (in the finally) once it returns, matching /synthesize's contract."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    engine = main.QwenEngine()
    monkeypatch.setitem(main.ENGINES, "qwen", engine)
    monkeypatch.setattr(main, "_restart_pending", False)

    observed = {}

    def fake_design_voice(*_a, **_k):
        observed["inflight_during_call"] = main._inflight_synth
        return main.SynthResult(pcm=b"\x00\x00", sample_rate=24000)

    monkeypatch.setattr(engine, "design_voice", fake_design_voice)

    with TestClient(main.app) as client:
        r = client.post(
            "/qwen/design-voice",
            json={"voiceId": "v1", "instruct": "a calm narrator"},
        )

    assert r.status_code == 200
    assert observed["inflight_during_call"] == 1
    assert main._inflight_synth == 0  # released in the route's `finally`


def test_mint_variant_fast_fails_503_while_recycling(monkeypatch):
    """Same drain-fence coverage as design-voice, for /qwen/mint-variant."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())
    monkeypatch.setattr(main, "_restart_pending", True)

    with TestClient(main.app) as client:
        r = client.post(
            "/qwen/mint-variant",
            json={
                "baseVoiceId": "v1",
                "variantVoiceId": "v1-angry",
                "emotionInstruct": "angrier",
            },
        )

    assert r.status_code == 503
    assert "recycling" in r.json()["detail"].lower()


# --- the diagnostic endpoint ---


def test_debug_memory_endpoint_shape(monkeypatch):
    """/debug/memory exposes process RSS, GC stats, per-engine model/cache state
    and CUDA alloc — the surface for watching the host-RAM curve on demand."""
    # Drop the real Kokoro engine before TestClient fires the eager-preload
    # startup hook (mirrors test_smoke's fixture — avoids loading real weights).
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    # Swap in a FRESH Qwen engine: ENGINES["qwen"] is a module-level singleton,
    # so other tests in the same process may have warmed its prompt cache —
    # a fresh instance makes the cold-state assertions below deterministic.
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())
    with TestClient(main.app) as client:
        r = client.get("/debug/memory")
    assert r.status_code == 200
    body = r.json()
    assert "process" in body and "rss_mb" in body["process"]
    # The leak-slope bench keys its success bar on committed-private (the
    # recycle's own metric), so /debug/memory must surface it — present in the
    # venv where psutil resolves committed-private.
    assert "committed_mb" in body["process"]
    assert body["process"]["committed_mb"] > 0
    assert "gc" in body and "counts" in body["gc"]
    assert "engines" in body
    # Qwen is registered and cold here: base/design/base17 not loaded, cache empty.
    qwen = body["engines"].get("qwen")
    assert qwen is not None
    assert qwen["base_loaded"] is False
    assert qwen["design_loaded"] is False
    assert qwen["base17_loaded"] is False
    assert qwen["prompt_cache_entries"] == 0
    assert "cuda" in body
    # side-11 leak attribution: on a CUDA box whose torch has the pinned-host
    # allocator stats API (>=2.6), the cuda block must carry the pinned-pool
    # split — "owned" (active + cached, the never-returned pool) vs "active"
    # (checked out to callers). Guarded like the endpoint itself: no CUDA or
    # no API → keys legitimately absent.
    if body["cuda"]:
        # Mirror the ENDPOINT's guard exactly: it emits the keys iff the CALL
        # succeeds (not merely iff the attribute exists) — assert presence
        # under the same condition, so an attribute-present-but-raising torch
        # can't fail this test spuriously (review finding, 2026-07-06).
        try:
            import torch  # noqa: PLC0415

            torch.cuda.host_memory_stats()
            has_host_stats = True
        except Exception:
            has_host_stats = False
        if has_host_stats:
            # Presence + sanity only — torch's host-allocator counters don't
            # guarantee active <= owned at all times (observed active 6 KB vs
            # owned 13 B on a barely-used pool), so no cross-key invariant.
            assert "host_pinned_owned_mb" in body["cuda"]
            assert "host_pinned_active_mb" in body["cuda"]
            assert body["cuda"]["host_pinned_owned_mb"] >= 0
            assert body["cuda"]["host_pinned_active_mb"] >= 0


def test_debug_memory_footprints_asr_seed_reflects_configured_model(monkeypatch):
    """#3357 N2 regression (S1) — /debug/memory's `footprints.asr.seed_mb`
    must report the seed admission actually books for the CONFIGURED
    `ASR_MODEL`, not the flat unconfigured base seed. Before this PR's fix,
    `FootprintTable.snapshot()` read `SEED_FOOTPRINTS_MB.get(key, 0)`
    directly and always reported 400 MB for "asr" regardless of the model in
    force — silently disagreeing with the model-tier-aware admission path
    (#3347/#3352)."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())
    monkeypatch.setattr(main.ASR, "_model_name", "large-v3")
    with TestClient(main.app) as client:
        r = client.get("/debug/memory")
    assert r.status_code == 200
    body = r.json()
    assert "footprints" in body
    assert body["footprints"]["asr"]["seed_mb"] == main._ASR_LARGE_MODEL_SEED_MB == 2560


# --- #2423: per-device memory_stats() diagnostics + bare-reclaim endpoint ---


def test_debug_memory_includes_memory_stats_per_device(monkeypatch):
    """/debug/memory's `memory_stats` block carries reserved/allocated/
    inactive_split/num_alloc_retries per device, keyed `cuda:{i}` — the field
    (`inactive_split`) neither the existing `cuda` block (current-device-only,
    no inactive_split) nor `_cuda_vram_mb_per_device` (reserved/total only)
    can surface, per #2423's rationale."""
    torch = pytest.importorskip("torch")
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "device_count", lambda: 1)
    monkeypatch.setattr(main, "_cuda_is_rocm", lambda: False)
    stats = {
        "reserved_bytes.all.current": 4_000_000,
        "allocated_bytes.all.current": 3_500_000,
        "inactive_split_bytes.all.current": 250_000,
        "num_alloc_retries": 2,
    }
    monkeypatch.setattr(torch.cuda, "memory_stats", lambda i: stats)

    with TestClient(main.app) as client:
        body = client.get("/debug/memory").json()

    assert body["memory_stats"] == {
        "cuda:0": {
            "reserved": 4_000_000,
            "allocated": 3_500_000,
            "inactive_split": 250_000,
            "num_alloc_retries": 2,
        }
    }


def test_cuda_memory_stats_per_device_empty_when_cuda_unavailable(monkeypatch):
    """Fail-open contract, same as `_cuda_vram_mb_per_device`: no CUDA build
    -> {} rather than a raise, never a 500 from the routes that call it."""
    torch = pytest.importorskip("torch")

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    assert main._cuda_memory_stats_per_device() == {}


def test_cuda_memory_stats_per_device_uses_rocm_prefix_on_rocm_box(monkeypatch):
    """Device keys are derived the same way `probe_capacity` derives them
    (`kind = "rocm" if _cuda_is_rocm() else "cuda"`), NOT a hardcoded
    `cuda:` prefix — an AMD/ROCm box must read `rocm:N`, not silently
    mislabel as `cuda:N` the way `_cuda_vram_mb_per_device` does."""
    torch = pytest.importorskip("torch")

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "device_count", lambda: 1)
    monkeypatch.setattr(main, "_cuda_is_rocm", lambda: True)
    stats = {
        "reserved_bytes.all.current": 1_000,
        "allocated_bytes.all.current": 900,
        "inactive_split_bytes.all.current": 0,
        "num_alloc_retries": 0,
    }
    monkeypatch.setattr(torch.cuda, "memory_stats", lambda i: stats)

    out = main._cuda_memory_stats_per_device()

    assert list(out.keys()) == ["rocm:0"]
    assert "cuda:0" not in out


def test_debug_reclaim_brackets_one_bare_reclaim_call(monkeypatch):
    """POST /debug/reclaim returns {before, reclaimed, after} having run exactly ONE
    `_reclaim_device_cache()` between the two snapshots — no other work in
    between (a load/unload cycle would conflate the reclaim with an
    allocation pass, per #2423's rationale). The `reclaimed` field surfaces
    whether the reclaim actually ran (True) or was skipped due to CUDA
    unavailability or error (False)."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())

    snapshots = [
        {"cuda:0": {"reserved": 4_000_000, "allocated": 100, "inactive_split": 3_900_000, "num_alloc_retries": 0}},
        {"cuda:0": {"reserved": 200_000, "allocated": 100, "inactive_split": 100_000, "num_alloc_retries": 0}},
    ]
    calls: list[str] = []
    snapshot_calls = {"n": 0}

    def fake_snapshot():
        calls.append("snapshot")
        result = snapshots[snapshot_calls["n"]]
        snapshot_calls["n"] += 1
        return result

    def fake_reclaim(device_key):
        calls.append("reclaim")
        return True  # Success case

    monkeypatch.setattr(main, "_cuda_memory_stats_per_device", fake_snapshot)
    monkeypatch.setattr(main, "_reclaim_device_cache", fake_reclaim)

    with TestClient(main.app) as client:
        r = client.post("/debug/reclaim")

    assert r.status_code == 200
    body = r.json()
    assert calls == ["snapshot", "reclaim", "snapshot"]
    assert calls.count("reclaim") == 1
    assert body["before"] == snapshots[0]
    assert body["reclaimed"] is True
    assert body["after"] == snapshots[1]


def test_debug_reclaim_surfaces_reclaimed_false_on_cuda_unavailable(monkeypatch):
    """POST /debug/reclaim surfaces `reclaimed: False` when _reclaim_device_cache
    returns False (CUDA unavailable or error occurred). This distinguishes
    "ran and freed nothing" (before == after, reclaimed: True) from "never ran"
    (before == after, reclaimed: False), so #1996's run sheet can reliably detect
    whether the reclaim actually executed."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())

    snapshots = [
        {"cuda:0": {"reserved": 4_000_000, "allocated": 100, "inactive_split": 3_900_000, "num_alloc_retries": 0}},
        {"cuda:0": {"reserved": 4_000_000, "allocated": 100, "inactive_split": 3_900_000, "num_alloc_retries": 0}},
    ]
    calls: list[str] = []
    snapshot_calls = {"n": 0}

    def fake_snapshot():
        calls.append("snapshot")
        result = snapshots[snapshot_calls["n"]]
        snapshot_calls["n"] += 1
        return result

    def fake_reclaim_unavailable(device_key):
        calls.append("reclaim")
        return False  # CUDA unavailable or error

    monkeypatch.setattr(main, "_cuda_memory_stats_per_device", fake_snapshot)
    monkeypatch.setattr(main, "_reclaim_device_cache", fake_reclaim_unavailable)

    with TestClient(main.app) as client:
        r = client.post("/debug/reclaim")

    assert r.status_code == 200
    body = r.json()
    assert body["before"] == snapshots[0]
    assert body["reclaimed"] is False  # The key signal: reclaim did NOT run
    assert body["after"] == snapshots[1]  # before == after, but now we know why


def test_reclaim_device_cache_exercises_real_function(monkeypatch):
    """#2423 pass-2 C — neither route-level test above exercises the real
    _reclaim_device_cache return-value logic; both monkeypatch it away. This pins
    the actual function's two cases: CUDA unavailable → False, CUDA available +
    empty_cache() succeeds → True. Uses monkeypatch-real-torch.cuda style (patch
    torch attributes, never a fake module) so _reclaim_device_cache's internal
    `import torch` resolves to the patched singleton."""
    torch = pytest.importorskip("torch")

    # Case 1: CUDA unavailable → False
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    result = main._reclaim_device_cache("test-device")
    assert result is False, "Should return False when CUDA is unavailable"

    # Case 2: CUDA available, empty_cache() succeeds → True
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    empty_cache_called = []

    def fake_empty_cache():
        empty_cache_called.append(True)

    monkeypatch.setattr(torch.cuda, "empty_cache", fake_empty_cache)
    result = main._reclaim_device_cache("test-device")
    assert result is True, "Should return True when CUDA is available and empty_cache succeeds"
    assert len(empty_cache_called) == 1, "empty_cache() should have been called exactly once"

    # Case 3: CUDA available, but empty_cache() raises exception → False
    def fake_empty_cache_raises():
        raise RuntimeError("Simulated CUDA error in empty_cache")

    monkeypatch.setattr(torch.cuda, "empty_cache", fake_empty_cache_raises)
    result = main._reclaim_device_cache("test-device-exception")
    assert result is False, "Should return False when an exception occurs during reclaim"


# --- side-11 item 2: SOFT recycle (recycle_pending → clean boundary recycle) ---


class _StopLoop(BaseException):
    """Breaks the watchdog's `while True` from a fake asyncio.sleep. A BaseException
    so neither the loop's `except asyncio.CancelledError` nor `except Exception`
    swallows it — it propagates straight out of the coroutine."""


def _fake_sleep_breaking_after(n: int):
    """Return an async sleep stub that returns for the first (n-1) calls then
    raises _StopLoop, so the watchdog runs exactly (n-1) full iterations."""
    state = {"calls": 0}

    async def _sleep(_seconds):
        state["calls"] += 1
        if state["calls"] >= n:
            raise _StopLoop()

    return _sleep


def test_recycle_soft_threshold_parsing(monkeypatch):
    """Default 0 (DISABLED — opt-in); explicit override honoured; 0 / negative /
    garbage all disable. Mirrors the SIDECAR_DISABLE_MKLDNN default-OFF convention."""
    monkeypatch.delenv("SIDECAR_RECYCLE_SOFT_MB", raising=False)
    assert main._mem_recycle_soft_threshold_mb() == 0.0

    monkeypatch.setenv("SIDECAR_RECYCLE_SOFT_MB", "30000")
    assert main._mem_recycle_soft_threshold_mb() == 30000.0

    monkeypatch.setenv("SIDECAR_RECYCLE_SOFT_MB", "0")
    assert main._mem_recycle_soft_threshold_mb() == 0.0

    monkeypatch.setenv("SIDECAR_RECYCLE_SOFT_MB", "garbage")
    assert main._mem_recycle_soft_threshold_mb() == 0.0


def test_should_soft_recycle():
    """Soft-recycle iff a positive soft ceiling is set, committed meets it, AND
    committed is still BELOW the hard ceiling (above it the hard exit owns it)."""
    # soft <= commit < hard → flag it
    assert main._should_soft_recycle(32000, 30000, 35000) is True
    assert main._should_soft_recycle(30000, 30000, 35000) is True  # inclusive
    # below soft → no
    assert main._should_soft_recycle(29999, 30000, 35000) is False
    # at/above hard → hard branch owns it, soft must NOT also fire
    assert main._should_soft_recycle(35000, 30000, 35000) is False
    assert main._should_soft_recycle(40000, 30000, 35000) is False
    # soft disabled (0) → never
    assert main._should_soft_recycle(99999, 0, 35000) is False


def test_watchdog_sets_recycle_pending_below_hard(monkeypatch):
    """One watchdog tick with soft <= committed < hard sets `_recycle_pending`
    and does NOT schedule an exit — the soft signal is advisory only."""
    monkeypatch.setenv("SIDECAR_RECYCLE_SOFT_MB", "30000")
    monkeypatch.setenv("SIDECAR_RESTART_MB", "35000")
    monkeypatch.setenv("SIDECAR_RSS_WARN_MB", "0")  # skip the futile reclaim branch
    monkeypatch.setattr(main, "_recycle_pending", False)
    monkeypatch.setattr(main, "_process_mem", lambda: {"rss_mb": 20000.0})
    monkeypatch.setattr(main, "_process_commit_mb", lambda: 32000.0)  # soft < c < hard
    # bug #1377: this tick falls through to the real _check_per_card_ceilings
    # (unlike test_watchdog_hard_ceiling_still_exits_when_soft_set, which
    # `continue`s before reaching it). Unstubbed, it samples the box's ACTUAL
    # GPU via _DEVICE_LEDGER — if driver-free VRAM genuinely dips below the
    # floor (another process, busy desktop), a real breach fires
    # _schedule_restart_exit(..., card=breach), the card= kwarg doesn't match
    # this test's `lambda *a` mock, the resulting TypeError is swallowed by
    # the watchdog's own try/except, and the soft-recycle code below never
    # runs on that tick — failing the assertion below on hardware state that
    # has nothing to do with this test. Stub it to a clean "no breach" so the
    # test is hermetic regardless of what else is resident on the card.
    monkeypatch.setattr(main, "_check_per_card_ceilings", lambda *a, **k: None)
    scheduled: list = []
    monkeypatch.setattr(main, "_schedule_restart_exit", lambda *a: scheduled.append(a))
    monkeypatch.setattr(main.asyncio, "sleep", _fake_sleep_breaking_after(2))

    with pytest.raises(_StopLoop):
        asyncio.run(main._memory_watchdog())

    assert main._recycle_pending is True
    assert scheduled == [], "soft recycle must NOT trigger the hard self-exit"


def test_watchdog_finer_sampling_catches_transient_committed_spike(monkeypatch):
    """The leak oscillates per batch, so a once-a-minute sample can land in a
    trough and miss the spike — the 2026-06-02 run grazed the soft ceiling for
    minutes without ever flipping recycle_pending. The watchdog now evaluates the
    soft ceiling against EACH sample (every _MEM_WATCHDOG_SAMPLE_INTERVAL), so a
    single spike above soft — even with troughs on either side — flips
    recycle_pending without crossing the hard ceiling."""
    monkeypatch.setenv("SIDECAR_RECYCLE_SOFT_MB", "30000")
    monkeypatch.setenv("SIDECAR_RESTART_MB", "46000")
    monkeypatch.setenv("SIDECAR_RSS_WARN_MB", "0")
    monkeypatch.setattr(main, "_recycle_pending", False)
    monkeypatch.setattr(main, "_process_mem", lambda: {"rss_mb": 9000.0})
    samples = iter([9000.0, 36000.0, 9000.0])  # trough, SPIKE (≥ soft, < hard), trough
    monkeypatch.setattr(main, "_process_commit_mb", lambda: next(samples, 9000.0))
    monkeypatch.setattr(main, "_cuda_vram_mb", lambda: (None, None, None))
    # bug #1377 — see test_watchdog_sets_recycle_pending_below_hard's comment:
    # this tick also falls through to the real (unstubbed) per-card check.
    monkeypatch.setattr(main, "_check_per_card_ceilings", lambda *a, **k: None)
    scheduled: list = []
    monkeypatch.setattr(main, "_schedule_restart_exit", lambda *a: scheduled.append(a))
    monkeypatch.setattr(main.asyncio, "sleep", _fake_sleep_breaking_after(4))  # 3 iterations

    with pytest.raises(_StopLoop):
        asyncio.run(main._memory_watchdog())

    assert main._recycle_pending is True, "a transient spike above soft must flip recycle_pending"
    assert scheduled == [], "the spike is below the hard ceiling — no self-exit"


def test_watchdog_hard_ceiling_still_exits_when_soft_set(monkeypatch):
    """With the soft threshold ALSO configured, crossing the HARD ceiling still
    schedules the exit (backstop intact) and short-circuits before the soft
    branch, so `_recycle_pending` is not also flipped."""
    monkeypatch.setenv("SIDECAR_RECYCLE_SOFT_MB", "30000")
    monkeypatch.setenv("SIDECAR_RESTART_MB", "35000")
    monkeypatch.setenv("SIDECAR_RSS_WARN_MB", "0")
    monkeypatch.setattr(main, "_recycle_pending", False)
    monkeypatch.setattr(main, "_process_mem", lambda: {"rss_mb": 20000.0})
    monkeypatch.setattr(main, "_process_commit_mb", lambda: 36000.0)  # >= hard
    scheduled: list = []
    monkeypatch.setattr(main, "_schedule_restart_exit", lambda *a: scheduled.append(a))
    monkeypatch.setattr(main.asyncio, "sleep", _fake_sleep_breaking_after(2))

    with pytest.raises(_StopLoop):
        asyncio.run(main._memory_watchdog())

    assert len(scheduled) == 1, "hard ceiling must still schedule the recycle exit"
    assert main._recycle_pending is False, "hard branch continues before the soft branch"


def test_health_reports_recycle_pending(monkeypatch):
    """/health surfaces `recycle_pending` (default False) + `committed_mb` so the
    generation worker reads the soft signal off the same poll. Flipping the flag
    is reflected on the next poll."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())
    monkeypatch.setattr(main, "_recycle_pending", False)
    with TestClient(main.app) as client:
        r = client.get("/health")
        assert r.status_code == 200
        body = r.json()
        assert body["recycle_pending"] is False
        assert "committed_mb" in body
        assert body["committed_mb"] is not None and body["committed_mb"] > 0

        main._recycle_pending = True  # restored by the monkeypatch.setattr teardown
        assert client.get("/health").json()["recycle_pending"] is True


def test_recycle_endpoint_schedules_clean_exit(monkeypatch, drain):
    """POST /recycle reuses the drain->exit path: 202 + `recycling`, flips
    `_restart_pending`, fires exactly ONE exit, and a second POST is a no-op
    (idempotent via `_restart_scheduled`)."""
    monkeypatch.setattr(main, "_restart_scheduled", False)
    monkeypatch.setattr(main, "_restart_pending", False)
    monkeypatch.setattr(main, "_inflight_synth", 0)  # nothing to drain → immediate

    resp = asyncio.run(main.recycle())
    assert resp.status_code == 202
    body = json.loads(resp.body)
    assert body["status"] == "recycling"
    assert "committed_mb" in body
    assert main._restart_pending is True

    asyncio.run(main.recycle())  # second POST must NOT schedule a second exit

    assert drain.finish() == [main._RESTART_EXIT_CODE]


def test_recycle_endpoint_drains_inflight_before_exit(monkeypatch, drain):
    """A /recycle while a synth is in flight holds the exit (the drain fence)
    until the in-flight count reaches 0 — the in-flight chapter finishes here."""
    monkeypatch.delenv("SIDECAR_DRAIN_GRACE_MS", raising=False)
    monkeypatch.setattr(main, "_restart_scheduled", False)
    monkeypatch.setattr(main, "_restart_pending", False)
    monkeypatch.setattr(main, "_inflight_synth", 1)  # one chapter mid-synth

    def finish_synth_on_second_poll():
        if len(drain.polls) == 2:
            monkeypatch.setattr(main, "_inflight_synth", 0)

    drain.on_poll = finish_synth_on_second_poll
    asyncio.run(main.recycle())

    assert drain.finish() == [main._RESTART_EXIT_CODE]
    assert drain.polls == [(0.5, False), (0.5, False)], "must keep draining, without exiting, while synth is in flight"


# --- #6729: a planned soft recycle must not log as a memory breach ---


_THRESHOLD_VARS = (
    "SIDECAR_RECYCLE_SOFT_MB",
    "SIDECAR_RESTART_MB",
    "SIDECAR_VRAM_RECYCLE_SOFT_MB",
    "SIDECAR_VRAM_RESTART_MB",
)


def _recycle_and_get_warning(monkeypatch, caplog, vram=(5900.0, 6100.0, 8188.0), pending=True) -> str:
    """POST /recycle with fixed, distinct readings and return the one warning
    line that announces the recycle."""
    monkeypatch.setattr(main, "_mem_recycle_soft_threshold_mb", lambda: 24000.0)
    monkeypatch.setattr(main, "_mem_restart_threshold_mb", lambda: 32000.0)
    monkeypatch.setenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", "7000")
    monkeypatch.setenv("SIDECAR_VRAM_RESTART_MB", "7800")
    return _post_recycle(monkeypatch, caplog, vram, pending)


def _post_recycle(monkeypatch, caplog, vram, pending, inflight=0) -> str:
    """The same, leaving the four thresholds as the caller set them."""
    monkeypatch.setattr(main, "_restart_scheduled", False)
    monkeypatch.setattr(main, "_restart_pending", False)
    monkeypatch.setattr(main, "_recycle_pending", pending)
    monkeypatch.setattr(main, "_inflight_synth", inflight)
    monkeypatch.setattr(main, "_process_commit_mb", lambda: 28598.0)
    monkeypatch.setattr(main, "_cuda_vram_mb", lambda: vram)

    caplog.clear()
    with caplog.at_level("WARNING"):
        asyncio.run(main.recycle())

    lines = [r.getMessage() for r in caplog.records if "self-exiting" in r.getMessage()]
    assert len(lines) == 1
    return lines[0]


def test_recycle_logs_a_planned_recycle_not_a_breach(monkeypatch, caplog, drain):
    line = _recycle_and_get_warning(monkeypatch, caplog)
    assert "planned recycle, asked for by the server after a soft recycle threshold was crossed:" in line
    assert "breached" not in line
    assert "chapter boundary" not in line


def test_recycle_with_nothing_pending_claims_no_soft_threshold(monkeypatch, caplog, drain):
    """The supervisor also posts /recycle, on a timer, to an adopted sidecar."""
    line = _recycle_and_get_warning(monkeypatch, caplog, pending=False)
    assert "planned recycle, asked for by the server: committed 28598MB (hard ceiling 32000MB)" in line
    assert "reserved VRAM 6100MB (hard ceiling 7800MB)" in line
    assert "soft" not in line
    assert "chapter boundary" not in line


def test_recycle_log_prints_the_real_thresholds(monkeypatch, caplog, drain):
    line = _recycle_and_get_warning(monkeypatch, caplog)
    assert "committed 28598MB (soft threshold 24000MB, hard ceiling 32000MB)" in line
    assert line.count("28598MB") == 1


def test_recycle_log_with_no_threshold_variables_set(monkeypatch, caplog, drain):
    for var in _THRESHOLD_VARS:
        monkeypatch.delenv(var, raising=False)
    line = _post_recycle(monkeypatch, caplog, (3000.0, 7827.0, 8188.0), True)
    hard = f"{main._mem_restart_threshold_mb():.0f}MB"
    assert f"committed 28598MB (soft threshold DISABLED, hard ceiling {hard})" in line
    soft = f"{main._vram_recycle_soft_threshold_mb(8188.0):.0f}MB"
    ceiling = f"{main._vram_restart_threshold_mb(8188.0):.0f}MB"
    assert f"reserved VRAM 7827MB (soft threshold {soft}, hard ceiling {ceiling})" in line


def test_recycle_log_prints_every_off_threshold_as_disabled(monkeypatch, caplog, drain):
    for var in _THRESHOLD_VARS:
        monkeypatch.setenv(var, "-1")
    line = _post_recycle(monkeypatch, caplog, (3000.0, 7827.0, 8188.0), True)
    assert "committed 28598MB (soft threshold DISABLED, hard ceiling DISABLED)" in line
    assert "reserved VRAM 7827MB (soft threshold DISABLED, hard ceiling DISABLED)" in line


def test_recycle_log_counts_the_synth_still_in_flight(monkeypatch, caplog, drain):
    line = _post_recycle(monkeypatch, caplog, (None, None, None), True, inflight=3)
    assert "draining 3 in-flight synth" in line
    assert drain.finish() == [main._RESTART_EXIT_CODE]


def test_recycle_log_names_reserved_vram_when_there_is_a_reading(monkeypatch, caplog, drain):
    line = _recycle_and_get_warning(monkeypatch, caplog)
    assert "reserved VRAM 6100MB (soft threshold 7000MB, hard ceiling 7800MB)" in line
    drain.finish()

    line = _recycle_and_get_warning(monkeypatch, caplog, vram=(None, None, None))
    assert "VRAM" not in line
    assert drain.finish() == [main._RESTART_EXIT_CODE] * 2


def test_recycle_log_omits_vram_when_reading_it_raises(monkeypatch, caplog, drain):
    def boom(_total):
        raise RuntimeError("no card")

    monkeypatch.setattr(main, "_vram_recycle_soft_threshold_mb", boom)
    line = _recycle_and_get_warning(monkeypatch, caplog)
    assert "VRAM" not in line
    assert drain.finish() == [main._RESTART_EXIT_CODE]


def test_recycle_keeps_the_committed_memory_breadcrumb(monkeypatch, caplog, drain):
    written: list = []
    monkeypatch.setattr(main, "_write_restart_breadcrumb", lambda card, reason: written.append((card, reason)))
    _recycle_and_get_warning(monkeypatch, caplog)
    assert written == [(None, "committed memory")]


def test_hard_ceiling_trip_still_says_breached(monkeypatch, caplog, drain):
    monkeypatch.setattr(main, "_restart_scheduled", False)
    monkeypatch.setattr(main, "_restart_pending", False)
    monkeypatch.setattr(main, "_inflight_synth", 0)

    with caplog.at_level("WARNING"):
        main._schedule_restart_exit(50000, 45000)

    assert "breached the restart limit 45000MB" in caplog.text


# --- plan 161: VRAM-keyed recycle + non-leaky reload ---


def test_vram_recycle_threshold_parsing(monkeypatch):
    """Soft/hard VRAM ceilings: explicit MB env wins; unset → a fraction of the
    device total (auto-scales to the card); no env AND no readable total →
    0 (disabled)."""
    monkeypatch.delenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", raising=False)
    monkeypatch.delenv("SIDECAR_VRAM_RESTART_MB", raising=False)
    # No env: derive from device total.
    assert main._vram_recycle_soft_threshold_mb(8000.0) == pytest.approx(7200.0)
    assert main._vram_restart_threshold_mb(8000.0) == pytest.approx(7840.0)
    # No env AND no total → disabled (never guess a ceiling).
    assert main._vram_recycle_soft_threshold_mb(None) == 0.0
    assert main._vram_restart_threshold_mb(None) == 0.0
    # Explicit MB overrides the fraction regardless of total.
    monkeypatch.setenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", "7400")
    monkeypatch.setenv("SIDECAR_VRAM_RESTART_MB", "8000")
    assert main._vram_recycle_soft_threshold_mb(8000.0) == 7400.0
    assert main._vram_restart_threshold_mb(None) == 8000.0
    # Garbage falls back to the fraction (or disabled when no total).
    monkeypatch.setenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", "nope")
    assert main._vram_recycle_soft_threshold_mb(8000.0) == pytest.approx(7200.0)


def test_unknown_vram_disables_vram_recycle_amd_fail_safe(monkeypatch):
    """AMD phase 2 fail-safe: when VRAM is unreadable (DirectML-only box, or torch
    GPU unavailable) the VRAM read returns None → both VRAM ceilings derive to 0 →
    the VRAM hard-restart and soft-recycle are DISABLED, so the host-RAM watchdog
    is the sole governor. A ROCm box (readable total) keeps full VRAM protection."""
    monkeypatch.delenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", raising=False)
    monkeypatch.delenv("SIDECAR_VRAM_RESTART_MB", raising=False)
    # Unknown VRAM (e.g. DirectML-only): the probe yields no total.
    _, _, total = (None, None, None)
    soft = main._vram_recycle_soft_threshold_mb(total)
    hard = main._vram_restart_threshold_mb(total)
    assert soft == 0.0 and hard == 0.0
    # With 0 ceilings, no committed value can trip a VRAM recycle/restart.
    assert main._should_restart(10**9, hard) is False
    assert main._should_soft_recycle(10**9, soft, hard) is False
    # ROCm box (readable total) → ceilings active again (full protection).
    assert main._vram_restart_threshold_mb(8000.0) == pytest.approx(7840.0)


def test_watchdog_vram_soft_sets_recycle_pending(monkeypatch):
    """Reserved VRAM in [soft, hard) flags `recycle_pending` (the SAME flag the
    host soft-recycle uses) and does NOT exit. Host ceilings disabled so only the
    VRAM branch can fire."""
    monkeypatch.setenv("SIDECAR_RESTART_MB", "-1")  # host hard disabled
    monkeypatch.setenv("SIDECAR_RECYCLE_SOFT_MB", "0")  # host soft disabled
    monkeypatch.setenv("SIDECAR_RSS_WARN_MB", "0")  # skip the reclaim branch
    monkeypatch.setenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", "7000")
    monkeypatch.setenv("SIDECAR_VRAM_RESTART_MB", "8000")
    monkeypatch.setattr(main, "_recycle_pending", False)
    monkeypatch.setattr(main, "_process_mem", lambda: {"rss_mb": 5000.0})
    monkeypatch.setattr(main, "_process_commit_mb", lambda: 5000.0)
    # reserved 7500: soft(7000) <= reserved < hard(8000) on an 8188MB card.
    monkeypatch.setattr(main, "_cuda_vram_mb", lambda: (5000.0, 7500.0, 8188.0))
    # bug #1377 — see test_watchdog_sets_recycle_pending_below_hard's comment:
    # this tick also falls through to the real (unstubbed) per-card check.
    monkeypatch.setattr(main, "_check_per_card_ceilings", lambda *a, **k: None)
    scheduled: list = []
    monkeypatch.setattr(main, "_schedule_restart_exit", lambda *a: scheduled.append(a))
    monkeypatch.setattr(main.asyncio, "sleep", _fake_sleep_breaking_after(2))

    with pytest.raises(_StopLoop):
        asyncio.run(main._memory_watchdog())

    assert main._recycle_pending is True
    assert scheduled == [], "VRAM soft recycle must NOT trigger the hard self-exit"


def test_watchdog_vram_hard_exits(monkeypatch):
    """Reserved VRAM at/above the hard ceiling schedules the self-exit, labelled
    'reserved VRAM' so the log names which pressure tripped."""
    monkeypatch.setenv("SIDECAR_RESTART_MB", "-1")  # host hard disabled
    monkeypatch.setenv("SIDECAR_RECYCLE_SOFT_MB", "0")
    monkeypatch.setenv("SIDECAR_RSS_WARN_MB", "0")
    monkeypatch.setenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", "7000")
    monkeypatch.setenv("SIDECAR_VRAM_RESTART_MB", "8000")
    monkeypatch.setattr(main, "_recycle_pending", False)
    monkeypatch.setattr(main, "_process_mem", lambda: {"rss_mb": 5000.0})
    monkeypatch.setattr(main, "_process_commit_mb", lambda: 5000.0)
    monkeypatch.setattr(main, "_cuda_vram_mb", lambda: (8050.0, 8100.0, 8188.0))
    scheduled: list = []
    monkeypatch.setattr(main, "_schedule_restart_exit", lambda *a: scheduled.append(a))
    monkeypatch.setattr(main.asyncio, "sleep", _fake_sleep_breaking_after(2))

    with pytest.raises(_StopLoop):
        asyncio.run(main._memory_watchdog())

    assert len(scheduled) == 1, "VRAM hard ceiling must schedule the recycle exit"
    assert scheduled[0][2] == "reserved VRAM", "exit log must name the VRAM ceiling"
    assert main._recycle_pending is False, "hard branch continues before the soft branch"


def test_watchdog_no_vram_branch_when_cuda_unavailable(monkeypatch):
    """When CUDA is unavailable (_cuda_vram_mb → all None) the VRAM branches are
    skipped entirely — no crash, no spurious recycle."""
    monkeypatch.setenv("SIDECAR_RESTART_MB", "-1")
    monkeypatch.setenv("SIDECAR_RECYCLE_SOFT_MB", "0")
    monkeypatch.setenv("SIDECAR_RSS_WARN_MB", "0")
    monkeypatch.setattr(main, "_recycle_pending", False)
    monkeypatch.setattr(main, "_process_mem", lambda: {"rss_mb": 5000.0})
    monkeypatch.setattr(main, "_process_commit_mb", lambda: 5000.0)
    monkeypatch.setattr(main, "_cuda_vram_mb", lambda: (None, None, None))
    scheduled: list = []
    monkeypatch.setattr(main, "_schedule_restart_exit", lambda *a: scheduled.append(a))
    monkeypatch.setattr(main.asyncio, "sleep", _fake_sleep_breaking_after(2))

    with pytest.raises(_StopLoop):
        asyncio.run(main._memory_watchdog())

    assert main._recycle_pending is False
    assert scheduled == []


def test_health_reports_vram_fields(monkeypatch):
    """/health exposes `vram_reserved_mb` / `vram_total_mb` so the dev can watch
    headroom off the same poll."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())
    monkeypatch.setattr(main, "_cuda_vram_mb", lambda: (5000.0, 7500.0, 8188.0))
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["vram_reserved_mb"] == 7500.0
    assert body["vram_total_mb"] == 8188.0


# --- #6775: the automatic RAM limit is never below 32 GB ---


def _fake_ram(monkeypatch, total_bytes):
    monkeypatch.setattr(main.psutil, "virtual_memory", lambda: types.SimpleNamespace(total=total_bytes))


@pytest.mark.parametrize(
    "total_bytes,expected", [(16e9, 32000.0), (32e9, 32000.0), (64e9, 44800.0)]
)
@pytest.mark.parametrize("value", [None, "0"])
def test_automatic_ram_limit_has_a_floor(monkeypatch, total_bytes, expected, value):
    _fake_ram(monkeypatch, total_bytes)
    if value is None:
        monkeypatch.delenv("SIDECAR_RESTART_MB", raising=False)
    else:
        monkeypatch.setenv("SIDECAR_RESTART_MB", value)
    assert main._mem_restart_threshold_mb() == pytest.approx(expected)


@pytest.mark.parametrize("value,expected", [("12000", 12000.0), ("-1", 0.0)])
def test_the_floor_does_not_apply_to_an_explicit_ram_limit(monkeypatch, value, expected):
    _fake_ram(monkeypatch, 16e9)
    monkeypatch.setenv("SIDECAR_RESTART_MB", value)
    assert main._mem_restart_threshold_mb() == expected


# Committed MB, one reading a minute, from two recorded renders on a 64 GB PC.
# docs/testing/onbox-batch-3-results/A8/sidecar-excerpt.txt (0.6B model)
_A8_RENDER = [2940, 3090, 7062, 15853, 19776, 20508, 20815, 21302, 21588, 22123, 22145,
              22270, 22427, 23473, 23850, 24491, 24224, 24609, 24269, 23757, 23700,
              23472, 23443]
# docs/testing/onbox-2026-12-11/M4A-rerun-logs/sidecar-tts.err.log (1.7B model);
# 31711 is the peak that log reports between two readings.
_RENDER_1_7B = [12129, 17002, 23809, 24318, 23623, 23947, 25697, 25817, 26851, 26343,
                26426, 27123, 26614, 26268, 31711, 29944, 29889, 29885, 29881, 29988,
                29958, 29926, 29916, 29941, 29968, 30040, 30064, 30111, 30111, 30060]


@pytest.mark.parametrize("samples", [_A8_RENDER, _RENDER_1_7B], ids=["a8", "1.7b"])
def test_a_recorded_render_on_a_16_gb_pc_is_not_restarted(monkeypatch, samples):
    _fake_ram(monkeypatch, 16e9)
    for var in _GUARDS:
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("SIDECAR_RSS_WARN_MB", "0")
    readings = iter(float(mb) for mb in samples)
    monkeypatch.setattr(main, "_process_mem", lambda: {"rss_mb": 1000.0})
    monkeypatch.setattr(main, "_process_commit_mb", lambda: next(readings))
    monkeypatch.setattr(main, "_cuda_vram_mb", lambda: (None, None, None))
    monkeypatch.setattr(main, "_check_per_card_ceilings", lambda *a, **k: None)
    scheduled: list = []
    monkeypatch.setattr(main, "_schedule_restart_exit", lambda *a: scheduled.append(a))
    monkeypatch.setattr(main.asyncio, "sleep", _fake_sleep_breaking_after(len(samples) + 1))
    with pytest.raises(_StopLoop):
        asyncio.run(main._memory_watchdog())
    assert scheduled == []


@pytest.mark.parametrize("commit,reserved,label", [(40000.0, 100.0, "host RAM"), (100.0, 7900.0, "reserved VRAM")])
def test_the_watchdog_records_which_limit_it_hit(monkeypatch, commit, reserved, label):
    """The server reads this reason from the restart breadcrumb to name the RAM limit."""
    _fake_ram(monkeypatch, 16e9)
    scheduled = _watchdog_tick(monkeypatch, "0", commit, reserved)
    assert [a[2] for a in scheduled] == [label]


# --- #6775: 0 is automatic, below 0 is off, for the three memory guards ---

_GUARDS = {
    "SIDECAR_RESTART_MB": lambda: main._mem_restart_threshold_mb(),
    "SIDECAR_VRAM_RECYCLE_SOFT_MB": lambda: main._vram_recycle_soft_threshold_mb(8000.0),
    "SIDECAR_VRAM_RESTART_MB": lambda: main._vram_restart_threshold_mb(8000.0),
}


@pytest.mark.parametrize("var", _GUARDS)
@pytest.mark.parametrize("value", ["0", "0.0", "-0", "garbage", ""])
def test_memory_guard_zero_or_unreadable_is_the_automatic_value(monkeypatch, var, value):
    monkeypatch.delenv(var, raising=False)
    auto = _GUARDS[var]()
    assert auto > 0
    monkeypatch.setenv(var, value)
    assert _GUARDS[var]() == pytest.approx(auto, rel=1e-3)


@pytest.mark.parametrize("var", _GUARDS)
@pytest.mark.parametrize("value", ["-1", "-500", "-inf", "inf", "nan"])
def test_memory_guard_negative_or_non_finite_is_off(monkeypatch, var, value):
    monkeypatch.setenv(var, value)
    assert _GUARDS[var]() == 0.0


@pytest.mark.parametrize("var", _GUARDS)
def test_memory_guard_real_value_is_used(monkeypatch, var):
    monkeypatch.setenv(var, "1234")
    assert _GUARDS[var]() == 1234.0


def _watchdog_tick(monkeypatch, value, commit, reserved, per_card=None):
    """One watchdog sample with all three guards at `value`, on an 8000 MB card."""
    for var in _GUARDS:
        monkeypatch.setenv(var, value)
    monkeypatch.setenv("SIDECAR_RECYCLE_SOFT_MB", "0")
    monkeypatch.setenv("SIDECAR_RSS_WARN_MB", "0")
    monkeypatch.setattr(main, "_recycle_pending", False)
    monkeypatch.setattr(main, "_process_mem", lambda: {"rss_mb": 5000.0})
    monkeypatch.setattr(main, "_process_commit_mb", lambda: commit)
    monkeypatch.setattr(main, "_cuda_vram_mb", lambda: (reserved, reserved, 8000.0))
    monkeypatch.setattr(main, "_check_per_card_ceilings", lambda *a, **k: per_card)
    scheduled: list = []
    monkeypatch.setattr(main, "_schedule_restart_exit", lambda *a, **k: scheduled.append(a))
    monkeypatch.setattr(main.asyncio, "sleep", _fake_sleep_breaking_after(2))
    with pytest.raises(_StopLoop):
        asyncio.run(main._memory_watchdog())
    return scheduled


def test_a_per_card_exit_is_not_recorded_as_the_ram_limit(monkeypatch):
    breach = {"idx": 1, "reason": "vram_reserved_ceiling", "metric_mb": 7900.0, "threshold_mb": 7840.0}
    scheduled = _watchdog_tick(monkeypatch, "-1", 100.0, 100.0, per_card=breach)
    assert [a[2] for a in scheduled] == ["card 1 vram_reserved_ceiling"]


def test_unreadable_ram_leaves_the_automatic_limit_off(monkeypatch):
    def unreadable():
        raise OSError("no memory information")

    monkeypatch.setattr(main.psutil, "virtual_memory", unreadable)
    monkeypatch.delenv("SIDECAR_RESTART_MB", raising=False)
    assert main._mem_restart_threshold_mb() == 0.0


def test_a_failed_breadcrumb_write_leaves_no_older_one(monkeypatch, tmp_path):
    """A RAM exit, then an exit whose write fails: the server must not read the first."""
    path = tmp_path / "last-restart-trip.json"
    monkeypatch.setattr(main, "_RESTART_BREADCRUMB_PATH", str(path))
    main._write_restart_breadcrumb(None, "host RAM")
    assert json.loads(path.read_text(encoding="utf-8"))["reason"] == "host RAM"

    def disk_full(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(main.os, "replace", disk_full)
    main._write_restart_breadcrumb(None, "reserved VRAM")
    assert not path.exists()


def test_watchdog_never_trips_with_the_guards_off(monkeypatch):
    assert _watchdog_tick(monkeypatch, "-1", 10.0**9, 10.0**9) == []
    assert main._recycle_pending is False


def test_watchdog_host_guard_trips_at_the_automatic_value_with_0(monkeypatch):
    scheduled = _watchdog_tick(monkeypatch, "0", 10.0**9, 100.0)
    assert [a[1] for a in scheduled] == [main._mem_restart_threshold_mb()]
    assert scheduled[0][1] > 0


def test_watchdog_vram_guards_trip_at_the_automatic_values_with_0(monkeypatch):
    scheduled = _watchdog_tick(monkeypatch, "0", 100.0, 7900.0)
    assert [(a[1], a[2]) for a in scheduled] == [(pytest.approx(7840.0), "reserved VRAM")]

    assert _watchdog_tick(monkeypatch, "0", 100.0, 7300.0) == []
    assert main._recycle_pending is True


@pytest.mark.parametrize("value", ["-1", "nan", "inf"])
def test_health_reports_no_ceiling_when_the_guard_is_off(monkeypatch, value):
    monkeypatch.setenv("SIDECAR_RESTART_MB", value)
    monkeypatch.setenv("SIDECAR_VRAM_RESTART_MB", value)
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())
    monkeypatch.setattr(main, "_cuda_vram_mb", lambda: (5000.0, 7500.0, 8000.0))
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["mem_restart_mb"] is None
    assert body["vram_restart_mb"] is None


def test_health_reports_vram_by_device(monkeypatch):
    """#1976 — `vram_reserved_mb`/`vram_total_mb` are current-device-only (see
    `_cuda_vram_mb_per_device`'s docstring: measured reading `50` while
    nvidia-smi showed 3587 MiB on cuda:0, because torch's current device
    wasn't 0). `/health` additionally surfaces
    `vram_reserved_mb_by_device`, a per-card breakdown that can't be misled
    the same way — this pins the wiring without touching real CUDA."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())
    monkeypatch.setattr(main, "_cuda_vram_mb", lambda: (5000.0, 50.0, 8188.0))
    monkeypatch.setattr(
        main,
        "_cuda_vram_mb_per_device",
        lambda: {
            "cuda:0": {"reserved_mb": 3587.0, "total_mb": 8188.0},
            "cuda:1": {"reserved_mb": 0.0, "total_mb": 16302.0},
        },
    )
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    # The misleading current-device-only figure is still there (back-compat)...
    assert body["vram_reserved_mb"] == 50.0
    # ...but the per-device breakdown gives the unambiguous cuda:0 reading.
    assert body["vram_reserved_mb_by_device"]["cuda:0"]["reserved_mb"] == 3587.0
    assert body["vram_reserved_mb_by_device"]["cuda:1"]["reserved_mb"] == 0.0


def test_cuda_vram_mb_per_device_empty_when_cuda_unavailable(monkeypatch):
    """Fail-open contract, same as `_cuda_vram_mb`: no CUDA build / no visible
    device -> {} rather than a raise. Patches the real `torch.cuda.is_
    available` (never touches an allocator) so this stays a pure guard-clause
    check with no real CUDA call underneath it."""
    torch = pytest.importorskip("torch")

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    assert main._cuda_vram_mb_per_device() == {}


def test_cuda_vram_mb_per_device_reads_per_index_reserved_and_properties(monkeypatch):
    """#1993 review (m7) — every other test here monkeypatches the whole
    function; this pins the LOOP BODY itself, same technique as the
    fail-open test above (patch real `torch.cuda` attributes, never a fake
    module — `_cuda_vram_mb_per_device` does its own `import torch` inside
    the function, which resolves to the same `sys.modules` singleton these
    monkeypatches mutate). Pins three things the loop body must get right:
    the `cuda:{i}` key format, the PER-INDEX `memory_reserved(i)` call
    (deliberately unlike `_cuda_vram_mb()`'s no-arg, current-device-only
    form — the whole reason this function exists, per its own docstring),
    and the `1_000_000.0` MB divisor."""
    torch = pytest.importorskip("torch")

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "device_count", lambda: 2)
    reserved_by_index = {0: 3_587_000_000, 1: 0}
    total_by_index = {0: 8_188_000_000, 1: 16_302_000_000}
    monkeypatch.setattr(torch.cuda, "memory_reserved", lambda i: reserved_by_index[i])
    monkeypatch.setattr(
        torch.cuda,
        "get_device_properties",
        lambda i: types.SimpleNamespace(total_memory=total_by_index[i]),
    )
    assert main._cuda_vram_mb_per_device() == {
        "cuda:0": {"reserved_mb": 3587.0, "total_mb": 8188.0},
        "cuda:1": {"reserved_mb": 0.0, "total_mb": 16302.0},
    }


def test_cuda_vram_mb_reads_current_device_total_not_device_zero(monkeypatch):
    """#1997 — `_cuda_vram_mb()`'s `allocated`/`reserved` reads are deliberately
    current-device-only (no-arg `memory_allocated()`/`memory_reserved()` calls —
    see this function's own docstring and `_cuda_vram_mb_per_device`'s, which
    calls that scoping out as intentional). But `total` used to come from
    `get_device_properties(0)` — device 0, HARDCODED, not the current device —
    so on a box where `torch.cuda.current_device()` isn't 0 the function mixed
    one card's allocated/reserved with a DIFFERENT card's total. Patches real
    `torch.cuda` attributes (same technique as the per-device test above,
    never a fake module) with `current_device()` returning 1: `total` must
    come from device 1's properties, not device 0's."""
    torch = pytest.importorskip("torch")

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "current_device", lambda: 1)
    monkeypatch.setattr(torch.cuda, "memory_allocated", lambda: 5_000_000_000)
    monkeypatch.setattr(torch.cuda, "memory_reserved", lambda: 7_500_000_000)
    total_by_index = {0: 8_188_000_000, 1: 16_302_000_000}
    monkeypatch.setattr(
        torch.cuda,
        "get_device_properties",
        lambda i: types.SimpleNamespace(total_memory=total_by_index[i]),
    )

    allocated, reserved, total = main._cuda_vram_mb()

    assert allocated == pytest.approx(5000.0)
    assert reserved == pytest.approx(7500.0)
    assert total == pytest.approx(16302.0)  # device 1's total, NOT device 0's 8188


def test_debug_memory_cuda_total_mb_reads_current_device(monkeypatch):
    """#1997 review (M1) — `/debug/memory`'s inline `cuda` block had the exact
    same defect shape as `_cuda_vram_mb()` above: `allocated_mb`/`reserved_mb`
    already read torch's CURRENT device (no-arg calls), but `total_mb` came
    from `get_device_properties(0)` — hardcoded, not the current device. Left
    unfixed, `_cuda_vram_mb()`'s fix would make `/health.vram_total_mb`
    current-device-consistent while this sibling reading still reported device
    0's total, so an operator diagnosing a multi-GPU box would see the two
    endpoints disagree. Same patch-real-`torch.cuda`-attributes technique as
    the test above, driven through the real endpoint via `TestClient`."""
    torch = pytest.importorskip("torch")

    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "current_device", lambda: 1)
    monkeypatch.setattr(torch.cuda, "memory_allocated", lambda: 5_000_000_000)
    monkeypatch.setattr(torch.cuda, "memory_reserved", lambda: 7_500_000_000)
    total_by_index = {0: 8_188_000_000, 1: 16_302_000_000}
    monkeypatch.setattr(
        torch.cuda,
        "get_device_properties",
        lambda i: types.SimpleNamespace(total_memory=total_by_index[i]),
    )

    with TestClient(main.app) as client:
        r = client.get("/debug/memory")

    assert r.status_code == 200
    body = r.json()
    assert body["cuda"]["total_mb"] == pytest.approx(16302.0)  # device 1's, NOT device 0's 8188


def test_qwen_unload_waits_for_synth_lock(monkeypatch):
    """unload() must acquire `_synth_lock` before nulling `_base`, so it can't
    drop the model out from under an in-flight forward. Without the lock the
    running forward keeps the old model alive past the null → its VRAM can't be
    reclaimed → the next /load stacks a SECOND copy (the 2026-06-01 reload spill).
    Hold the lock, confirm unload reaches it and blocks, release, confirm it
    completes."""
    counting = _CountingGc(main.gc)
    monkeypatch.setattr(main, "gc", counting)
    # Avoid a real CUDA call in the delta-log + keep it deterministic.
    monkeypatch.setattr(main, "_cuda_vram_mb", lambda: (None, None, None))

    engine = main.QwenEngine()
    engine._base = object()

    done: list[int] = []
    arrived = threading.Event()  # at `_synth_lock`, or (if unguarded) already done

    def run_unload() -> None:
        engine.unload()
        done.append(1)
        arrived.set()

    forward_lock = engine._synth_lock
    engine._synth_lock = ArrivalLock(forward_lock, "unload", arrived)
    t = threading.Thread(target=run_unload, name="unload", daemon=True)
    forward_lock.acquire()  # simulate a forward in flight
    try:
        t.start()
        assert arrived.wait(timeout=30), "unload() never got as far as the lock"
        assert engine._base is not None, "unload must BLOCK while _synth_lock is held"
        assert done == []
    finally:
        forward_lock.release()
        t.join(timeout=30)

    assert engine._base is None, "unload completes once the forward releases the lock"
    assert done == [1]
    assert counting.collect_calls >= 1


def test_health_exposes_qwen_design_ever_loaded(monkeypatch):
    """/health exposes `qwen_design_ever_loaded` as False on a fresh process so
    the Node telemetry can exclude design-contaminated processes from synth/coqui
    VRAM sampling (fs-45 clean-process gate)."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())
    # `_QWEN_DESIGN_EVER_LOADED` is a process-lifetime module global; another test
    # in the same pytest process may have loaded VoiceDesign and flipped it True.
    # Pin it deterministically (monkeypatch auto-restores) and assert BOTH states.
    monkeypatch.setattr(main, "_QWEN_DESIGN_EVER_LOADED", False)
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["qwen_design_ever_loaded"] is False  # fresh / clean process

    monkeypatch.setattr(main, "_QWEN_DESIGN_EVER_LOADED", True)
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["qwen_design_ever_loaded"] is True  # after a design load


def test_health_exposes_qwen_design_resident(monkeypatch):
    """/health exposes a LIVE `qwen_design_resident` boolean reflecting whether a
    VoiceDesign is resident or mid-load/mid-design RIGHT NOW, distinct from the
    process-lifetime `qwen_design_ever_loaded` latch. The loading-window case
    (`_design is None` but `_design_in_flight` busy) must read True - the latch
    cannot distinguish it from "never loaded, not loading", which is the whole
    reason this field exists (#2678)."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    qwen = main.QwenEngine()
    monkeypatch.setitem(main.ENGINES, "qwen", qwen)

    # Case 1: not resident, not in flight -> False
    qwen._design = None
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["qwen_design_resident"] is False

    # Case 3: the loading window -- `_design is None` but the counter is busy
    #         -> STILL True. This is the case PR #2745 fixed the race around and
    #         the latch cannot report; it is the reason this field exists.
    qwen._design = None
    with qwen._design_in_flight.claim():
        with TestClient(main.app) as client:
            body = client.get("/health").json()
    assert body["qwen_design_resident"] is True

    # Case 2: a resident design is set (non-None) -> True
    qwen._design = object()
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["qwen_design_resident"] is True

    # Case 4: no QwenEngine instance present (not installed/loaded) -> False, no crash
    monkeypatch.delitem(main.ENGINES, "qwen", raising=False)
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["qwen_design_resident"] is False


def test_health_exposes_qwen_device_key(monkeypatch):
    """/health exposes `qwen_device_key` as the concrete "cuda:N" card the
    resident QwenEngine (base or design, they share one `_device`) sits on -
    the piece capacity-retry.ts's design-residency wait extension needs to
    tell "the resident design is on the SAME card this admission was denied
    on" apart from "it's resident somewhere, just not here" (#2678 review
    finding). None when unresolvable / no QwenEngine instance.

    Regression test for #2678 review pass-2 findings N1/N2/N4: exercises the
    REAL `_qwen_resident_device_key` computation against a genuine QwenEngine
    instance in each state that matters, rather than monkeypatching
    `_is_resident` itself (the prior version of this test asserted only the
    WIRE FORMAT and could not have caught either finding — it kept passing
    with `_is_resident`/`_engine_actual_card` still broken underneath)."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    qwen = main.QwenEngine()
    monkeypatch.setitem(main.ENGINES, "qwen", qwen)

    # N1 case 1/structural: Base loaded, no design in play -> reports Base's
    # own device (the `_engine_actual_card`-only path that worked before).
    qwen._base = object()
    qwen._device = "cuda:0"
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["qwen_device_key"] == "cuda:0"

    # N1 core scenario: a resident VoiceDesign with Base NOT loaded. Before
    # the fix, `_is_resident("qwen")` -> `_engine_actual_card` scans only
    # `_model`/`_kokoro`/`_base`/`_tts` (never `_design`), sees `_base is
    # None`, and returns None here -- disarming the field for exactly the
    # case it exists to cover.
    qwen._base = None
    qwen._design = object()
    qwen._device = "cuda:1"
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["qwen_device_key"] == "cuda:1"

    # N1 case 2: the design's own cold-load window, ONCE `_device` has
    # already resolved -- `_design` is still None but `_design_in_flight` is
    # busy (`_ensure_device_resolved` has run, `_design` hasn't been
    # assigned yet). Must still report the device, not None.
    qwen._design = None
    qwen._device = "cuda:1"
    with qwen._design_in_flight.claim():
        with TestClient(main.app) as client:
            body = client.get("/health").json()
    assert body["qwen_device_key"] == "cuda:1"

    # F8 (post #2678 review): the EARLIER sub-window of the same cold-load
    # path, BEFORE `_ensure_device_resolved` has run at all. `design_voice()`
    # claims `_design_in_flight` (`.busy` -> True) well before it reaches
    # `_ensure_design_loaded()` -- Kokoro/base17 eviction and a per-card lock
    # acquire sit in between and can block for real time -- so on a
    # genuinely cold engine `_device` can still read its unresolved
    # `_device_pref` ("auto") while `.busy` is already True. This must fail
    # closed (None), never crash or report a stale/wrong device -- the gap
    # the previous version of this test (which pre-set `_device` to an
    # already-resolved "cuda:1" before claiming) could not exercise.
    qwen._design = None
    qwen._device = "auto"
    with qwen._design_in_flight.claim():
        with TestClient(main.app) as client:
            body = client.get("/health").json()
    assert body["qwen_device_key"] is None

    # N2: a real admission onto a non-default card. `_resolve_torch_device`
    # returns an explicit ("cuda:1") pref unchanged rather than collapsing to
    # cuda:0 via its "auto" branch -- pin that behaviour end to end through
    # `_qwen_resident_device_key` too, not just at `_resolve_torch_device`.
    qwen._base = object()
    qwen._design = None
    qwen._device = "cuda:1"
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["qwen_device_key"] == "cuda:1"

    # Nothing resident/in-flight -> None, even though `_device` still holds a
    # stale resolved value from the prior load.
    qwen._base = None
    qwen._design = None
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["qwen_device_key"] is None

    # No QwenEngine instance present -> None, no crash.
    monkeypatch.delitem(main.ENGINES, "qwen", raising=False)
    with TestClient(main.app) as client:
        body = client.get("/health").json()
    assert body["qwen_device_key"] is None


def test_qwen_resident_device_key_direct():
    """Unit-level pin of `_qwen_resident_device_key` itself (not routed
    through /health), covering the non-cuda/rocm and malformed-index paths
    the /health-level test above doesn't exercise."""
    qwen = main.QwenEngine()

    # Not a QwenEngine at all -> None.
    assert main._qwen_resident_device_key(object()) is None

    # Resident but on cpu -> None (only cuda/rocm are reportable device keys).
    qwen._base = object()
    qwen._device = "cpu"
    assert main._qwen_resident_device_key(qwen) is None

    # Unindexed "cuda" (no admission, plain env pin) -> defaults to index 0.
    qwen._device = "cuda"
    assert main._qwen_resident_device_key(qwen) == "cuda:0"

    # A genuine admitted placement onto a non-default card round-trips intact.
    qwen._device = "cuda:2"
    assert main._qwen_resident_device_key(qwen) == "cuda:2"


def test_qwen_resident_device_key_reports_rocm_family_on_rocm_box(monkeypatch):
    """On a ROCm/HIP build, torch's own device string still reads "cuda:N"
    (HIP aliases the CUDA API) -- `_parse_device` has no way to tell cuda and
    rocm apart on its own. `_qwen_resident_device_key` must normalise the
    family the SAME way `probe_capacity` does (`kind = "rocm" if
    _cuda_is_rocm() else "cuda"`, ~line 3994), which is what
    `PlacementController._device_key` -- and therefore the `deviceKey` a
    denied noCapacity admission reports -- is built from. Without this, the
    Node-side `qwenDeviceKey === deviceKey` comparison in
    `defaultIsDesignResident` (server/src/gpu/capacity-retry.ts) never
    matches on a ROCm box: this side reports "cuda:0", the admission layer
    reports "rocm:0", so the design-wait extension silently never fires
    (#2678 review F2)."""
    qwen = main.QwenEngine()
    qwen._base = object()
    qwen._device = "cuda:0"

    monkeypatch.setattr(main, "_cuda_is_rocm", lambda: True)

    assert main._qwen_resident_device_key(qwen) == "rocm:0"


def test_qwen_resident_device_key_handles_already_indexed_rocm_device():
    """Admission hands an engine an ALREADY-resolved device string -- on a
    real AMD box that string can itself read "rocm:N" directly, not only the
    torch-native "cuda:N" the sibling test above normalises via
    `_cuda_is_rocm()`. No `_cuda_is_rocm()` monkeypatch here on purpose: this
    pins `_parse_device`/`_qwen_resident_device_key` handling a `_device`
    value that is ALREADY "rocm:0", independent of the cuda->rocm
    normalisation path (#2678 review N1). Before the fix, `_parse_device`
    had no "rocm" branch, so "rocm:0" fell through to its final `return (p,
    None)` with the WHOLE STRING "rocm:0" as the family -- never in
    ("cuda", "rocm") -- and `_qwen_resident_device_key` returned None."""
    qwen = main.QwenEngine()
    qwen._base = object()
    qwen._device = "rocm:0"

    assert main._qwen_resident_device_key(qwen) == "rocm:0"


def test_qwen_resident_device_key_covers_base17_only_residency():
    """A genuinely resident Qwen engine with ONLY the 1.7B-Base model loaded
    (not `_base`, not `_design`) must still report a device key -- the same
    `_engine_actual_card`-style blindness this function was written to fix
    for `_base`/`_design` (#2678 review N1), reproduced for the `_base17`
    tier (#2678 review N3). `health()` treats `qwen._base17 is not None` as
    the residency sentinel for this tier (`qwen_base17_loaded`), so
    `_qwen_resident_device_key` must too."""
    qwen = main.QwenEngine()
    qwen._base17 = object()
    qwen._device = "cuda:1"

    assert main._qwen_resident_device_key(qwen) == "cuda:1"


def test_debug_memory_includes_inflight_synth_top_level_key(monkeypatch):
    """/debug/memory must expose `inflight_synth` as a top-level key (sibling to
    `process`, `gc`, `engines`, `cuda`) so an idle-measurement probe can read the
    in-flight counter. This test pins the structure at rest (zero value) and
    verifies it's present. Regression test for PR #2655 review finding: the key
    existed but was untested, so a silent regression would have passed all tests."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setitem(main.ENGINES, "qwen", main.QwenEngine())

    with TestClient(main.app) as client:
        # At rest: call /debug/memory and verify inflight_synth is 0.
        r = client.get("/debug/memory")
        assert r.status_code == 200
        body = r.json()

        # Verify inflight_synth is a top-level key (not nested under engines or anything else).
        assert "inflight_synth" in body, (
            "inflight_synth field missing from /debug/memory at rest. "
            "It must be a top-level key sibling to process/gc/engines/cuda."
        )
        # At rest, nothing is generating, so the counter must be 0.
        assert body["inflight_synth"] == 0, (
            f"inflight_synth should be 0 at rest, got {body['inflight_synth']}"
        )


def test_debug_memory_inflight_synth_tracks_busy_synth(monkeypatch):
    """/debug/memory's `inflight_synth` key must track a real busy/idle transition,
    not just exist as a placeholder. While a synthesize call is in flight,
    inflight_synth > 0; once it finishes, back to 0. Regression test for PR #2655
    review finding: the key could have been silently removed without this test
    catching it."""
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    # Use CoquiEngine (not Qwen) to avoid requiring real weights; test_smoke uses
    # the same pattern with a fake engine.
    engine = main.CoquiEngine()
    monkeypatch.setitem(main.ENGINES, "coqui", engine)

    # Stub synthesize to hold until released, so we can probe while it's in flight.
    entered = threading.Event()
    release = threading.Event()
    original_synthesize = engine.synthesize

    def fake_held_synthesize(model, voice, text, language=None):
        entered.set()
        release.wait(timeout=30)  # released by the test; the timeout only stops a hang
        return main.SynthResult(pcm=b"\x00\x00", sample_rate=24000)

    engine.synthesize = fake_held_synthesize

    try:
        with TestClient(main.app) as client:
            # Start a held synthesize in a background thread.
            synth_thread = threading.Thread(
                target=lambda: client.post(
                    "/synthesize",
                    json={
                        "engine": "coqui",
                        "model": "xtts_v2",
                        "voice": "Narrator",
                        "text": "Hello.",
                    },
                ),
                daemon=True,
            )
            synth_thread.start()
            try:
                assert entered.wait(timeout=30), "synthesize() was never entered"

                # Mid-synth: /debug/memory must show inflight_synth > 0.
                r_busy = client.get("/debug/memory")
                assert r_busy.status_code == 200, "debug/memory failed while synth was running"
                body_busy = r_busy.json()
                assert "inflight_synth" in body_busy, (
                    "inflight_synth missing from /debug/memory during busy synth"
                )
                inflight_busy = body_busy["inflight_synth"]
                assert inflight_busy > 0, (
                    f"inflight_synth should be > 0 during synthesize, got {inflight_busy}. "
                    "Did /synthesize stop incrementing _inflight_synth?"
                )
            finally:
                release.set()
                # Join before leaving `TestClient`, also on a failed assert: its
                # exit hangs on a request that is still in flight.
                synth_thread.join(timeout=30)

            assert not synth_thread.is_alive(), "synth thread never finished"

            # After synth: /debug/memory must show inflight_synth == 0.
            r_idle = client.get("/debug/memory")
            assert r_idle.status_code == 200, "debug/memory failed after synth completed"
            body_idle = r_idle.json()
            assert "inflight_synth" in body_idle, (
                "inflight_synth missing from /debug/memory after synth"
            )
            inflight_idle = body_idle["inflight_synth"]
            assert inflight_idle == 0, (
                f"inflight_synth should be 0 after synth completes, got {inflight_idle}. "
                "Did the finally-block decrement fail?"
            )
    finally:
        # Restore original synthesize.
        engine.synthesize = original_synthesize
