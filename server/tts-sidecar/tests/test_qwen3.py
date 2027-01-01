"""QwenEngine coverage — registration, /health + /speakers wiring, the
design -> clone -> cache -> reuse contract, fail-fast on an undesigned voice,
and the /qwen/design-voice + /synthesize HTTP surface (plan 108).

Qwen is a per-character BESPOKE-voice engine, not a fixed catalog: a voice is
DESIGNED once from a persona and reused consistently. The real `qwen_tts`
package + multi-GB weights aren't installed in CI / the dev venv, so these
tests stub `qwen_tts` and `torch` via sys.modules (same approach as
test_kokoro.py's _FakeKokoro) and assert on the engine's caching behaviour +
the HTTP responses — not on real audio quality (that's the empirical
model-download step, owned by scripts/install-qwen3.mjs).

Load-bearing invariants pinned here:
  - synthesize() FAILS FAST when the requested voice hasn't been designed
    (no profile-inference fallback — bespoke voices are explicit).
  - design_voice() caches a <voiceId>.pt embedding + <voiceId>.json manifest
    and returns an audition preview.
  - /speakers lists designed voiceIds (from the manifests), available even
    when the model isn't loaded.
"""
from __future__ import annotations

import concurrent.futures
import dataclasses
import os
import pickle
import shutil
import sys
import threading
import time
import types
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from fastapi.testclient import TestClient

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import main  # noqa: E402


class _FakeCodecDecoder:
    """Stand-in for the real Qwen3TTSTokenizerV2Decoder -- the nn.Module
    `chunked_decode` lives on (two levels below speech_tokenizer). Records
    the kwargs it was called with so Task 3's tests can assert a
    functools.partial bound the right chunk_size/left_context_size."""

    def chunked_decode(self, codes: Any, chunk_size: int = 300, left_context_size: int = 25) -> dict:
        return {"chunk_size": chunk_size, "left_context_size": left_context_size}


class _FakeCodecModel:
    """Stand-in for speech_tokenizer.model (the real Qwen3TTSTokenizerV2Model)
    -- an nn.Module with a .decoder submodule and its own .to(). Records every
    .to() call; `fail_calls` (a set of 1-indexed call numbers) makes that call
    raise instead of succeeding, so Task 2's tests can simulate a mid-move
    CUDA OOM (fail the 1st call) and confirm a rollback .to('cpu') (the 2nd
    call) either succeeds or -- for the "rollback also fails" edge case --
    also raises."""

    def __init__(self, fail_calls: frozenset = frozenset()) -> None:
        self.device: Any = None
        self.decoder = _FakeCodecDecoder()
        self.to_calls: list[Any] = []
        self._fail_calls = fail_calls

    def to(self, device: Any) -> "_FakeCodecModel":
        self.to_calls.append(device)
        if len(self.to_calls) in self._fail_calls:
            raise RuntimeError("CUDA out of memory (fake OOM)")
        self.device = device
        return self


class _FakeTokenizerStub:
    """Stand-in for model.speech_tokenizer used by _icl_instruct_synth (Task 2
    fs-55) AND the side-25 codec-placement fix. decode() returns a flat-zero
    24 kHz clip -- same shape as the real decode. .model/.device mirror the
    real Qwen3TTSTokenizer's shape (a plain object, NOT an nn.Module -- see
    _resolve_speech_tokenizer's docstring in main.py) so the placement fix's
    .to()/device resync can be exercised without real weights."""

    def __init__(self, codec_model: "_FakeCodecModel | None" = None) -> None:
        self.model = codec_model if codec_model is not None else _FakeCodecModel()
        self.device: Any = "cpu"  # matches the real class's from_pretrained default

    def decode(self, codes: Any) -> tuple[list[Any], int]:  # type: ignore[return]
        return [np.zeros(6000, dtype=np.float32)], 24000


class _FakeInnerModule:
    """Stand-in for the real nn.Module at Qwen3TTSModel.model. The WRAPPER is
    not an nn.Module and has no `.to()`; only this inner object does. Faithful
    to the real qwen_tts API so a regression back to `wrapper.to()` fails here
    the same way it does on the real weights (AttributeError on the wrapper)."""

    def __init__(self) -> None:
        self.device: Any = None
        self.config = types.SimpleNamespace(_attn_implementation="sdpa")
        # Task 2 (fs-55): tokenizer stub so _icl_instruct_synth can call
        # m.speech_tokenizer.decode without real weights.
        self.speech_tokenizer = _FakeTokenizerStub()
        self.last_generate: dict[str, Any] = {}

    def to(self, device: Any) -> "_FakeInnerModule":
        self.device = device
        return self

    def generate(self, **kwargs: Any) -> tuple[list[Any], None]:
        """Fake raw-generate used by _icl_instruct_synth (Task 2).
        Returns a single-element code list + None (no loss)."""
        self.last_generate = kwargs
        return ([np.array([1, 2, 3])], None)


class _FakeVoiceClonePromptItem:
    """Stand-in for qwen_tts's `VoiceClonePromptItem` — the element type of
    `create_voice_clone_prompt`'s real return value. Real production code
    only ever touches `.ref_code` (main.py:5388, 5597, 5911) and `.ref_text`
    (main.py:5603) on an item, so those are the only attributes faithfully
    reproduced here. `ref_code=None` mirrors the SimpleNamespace fakes used
    elsewhere in this file (e.g. :1248) — it skips the ICL decode-trim branch
    cleanly, since that branch needs real tensor ops (covered on-box)."""

    def __init__(self, ref_text: str) -> None:
        self.ref_text = ref_text
        self.ref_code: Any = None


class _FakeQwenModel:
    """Stand-in for qwen_tts.Qwen3TTSModel — a thin WRAPPER (NOT an nn.Module).
    The real nn.Module lives at `.model`; the wrapper caches its device at
    `.device` and has NO `.to()`. Audio is a flat-zero float32 buffer at 24 kHz
    — enough to exercise the int16 conversion + the (wavs, sr) return shape."""

    def __init__(self, model_id: str) -> None:
        self.model_id = model_id
        self.model = _FakeInnerModule()  # the real nn.Module the loader moves
        self.device: Any = None  # resynced by the loader after the move
        self.design_calls: list[tuple[str, str, str]] = []
        self.clone_calls: list[tuple[Any, Any]] = []
        self.prompt_calls: list[tuple[Any, str]] = []

    @classmethod
    def from_pretrained(cls, model_id: str, **_kwargs: Any) -> "_FakeQwenModel":
        return cls(model_id)

    # NB: deliberately NO `.to()` — the real wrapper has none. The loader must
    # move `self.model` (the inner module) and resync `self.device`.

    def generate_voice_design(self, text: str, language: str, instruct: str):
        self.design_calls.append((text, language, instruct))
        return [np.zeros(24000, dtype=np.float32)], 24000

    def create_voice_clone_prompt(self, ref_audio: Any, ref_text: str, **_kwargs: Any):
        self.prompt_calls.append((ref_audio, ref_text))
        # Real qwen_tts create_voice_clone_prompt returns a LIST of
        # VoiceClonePromptItem, normally length 1 (main.py:5908-5911) — NOT
        # a dict. A dict happens to unpack into 2 values without raising,
        # which let a real bug (clone_voice caching a bare prompt instead of
        # a (prompt, lang) tuple) slip past a naive regression test (#1951).
        # Faithful to the real shape here so any test built on this fake
        # exercises the real unpack/attribute-access failure modes.
        return [_FakeVoiceClonePromptItem(ref_text)]

    def generate_voice_clone(
        self, text: Any, language: Any, voice_clone_prompt: Any, max_new_tokens: Any = None
    ):
        self.clone_calls.append((text, voice_clone_prompt))
        return [np.zeros(12000, dtype=np.float32)], 24000

    # ── Task 2 (fs-55): wrapper internals used by _icl_instruct_synth ────
    # The real qwen-tts-hf 0.1.1.post1 wrapper has these as private helpers; the sidecar
    # calls them directly because the public API never wires ICL+instruct together.

    def _build_assistant_text(self, t: str) -> str:
        return f"A:{t}"

    def _build_ref_text(self, t: str) -> str:
        return f"R:{t}"

    def _build_instruct_text(self, t: str) -> str:
        return f"I:{t}"

    def _tokenize_texts(self, texts: list[str]) -> list[tuple[str, str]]:
        return [("ids", s) for s in texts]

    def _merge_generate_kwargs(self, **kw: Any) -> dict[str, Any]:
        return {}

    def _prompt_items_to_voice_clone_prompt(self, items: Any) -> dict[str, Any]:
        return {"ref_code": [getattr(it, "ref_code", None) for it in items]}


@pytest.fixture
def fake_qwen_runtime(monkeypatch, tmp_path):
    """Stub `qwen_tts` + `torch` in sys.modules and point the global Qwen
    engine's voices dir at a tmp dir, so design/clone/synth run without the
    real package or weights. Yields the tmp voices dir + the engine."""
    # Fake qwen_tts module.
    fake_qwen = types.ModuleType("qwen_tts")
    fake_qwen.Qwen3TTSModel = _FakeQwenModel  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "qwen_tts", fake_qwen)
    # The real prompt class, imported earlier in this process, must not
    # show through the stub (#428).
    monkeypatch.setitem(sys.modules, "qwen_tts.inference.qwen3_tts_model", None)
    # #6342 — the loader reads the HF cache; never this machine's real one.
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path / "hf-hub"))

    # Fake torch: save writes a marker file so os.path.isfile passes; load
    # returns a sentinel; cuda helpers are no-ops.
    fake_torch = types.ModuleType("torch")
    _store: dict[str, Any] = {}

    def _save(obj: Any, path: str) -> None:
        _store[str(path)] = obj
        # #4040 — a picklable object is written for real, so it survives the
        # temp-file + os.replace persist (the store is keyed by the temp path)
        # and a copy of the file; anything else is a bare presence marker.
        try:
            data = pickle.dumps(obj)
        except Exception:
            data = b"\x00"
        with open(path, "wb") as fh:
            fh.write(data)  # presence marker for isfile()

    def _load(path: str, **kwargs: Any) -> Any:
        fake_torch._last_load_kwargs = kwargs  # type: ignore[attr-defined]
        if str(path) in _store:
            return _store[str(path)]
        try:
            with open(path, "rb") as fh:
                return pickle.loads(fh.read())
        except Exception:
            return {"_prompt": True}

    fake_torch.save = _save  # type: ignore[attr-defined]
    fake_torch.load = _load  # type: ignore[attr-defined]
    fake_torch.bfloat16 = "bfloat16"  # type: ignore[attr-defined]
    fake_torch.device = lambda d: d  # type: ignore[attr-defined]  # loader resyncs model.device
    fake_cuda = types.SimpleNamespace(is_available=lambda: False, empty_cache=lambda: None)
    fake_torch.cuda = fake_cuda  # type: ignore[attr-defined]
    # Task 2 (fs-55): _icl_instruct_synth wraps the generate call in no_grad.
    import contextlib
    fake_torch.no_grad = contextlib.nullcontext  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "torch", fake_torch)

    engine = main.ENGINES["qwen"]
    assert isinstance(engine, main.QwenEngine)
    monkeypatch.setattr(engine, "_voices_dir", str(tmp_path / "qwen"))
    # Reset any resident model state from a prior test. The engine is a global
    # singleton, so the in-memory prompt cache must be cleared too — a stale
    # entry from another test would mask a cache miss here.
    engine._base = None
    engine._base17 = None
    engine._design = None
    engine._loading = False
    engine._prompt_cache.clear()
    yield {"dir": tmp_path / "qwen", "engine": engine}
    engine._base = None
    engine._base17 = None
    engine._design = None
    engine._prompt_cache.clear()


# ── registration + health/speakers wiring ───────────────────────────────

def test_qwen_registered_in_engines() -> None:
    assert "qwen" in main.ENGINES
    assert isinstance(main.ENGINES["qwen"], main.QwenEngine)
    assert main.ENGINES["qwen"].name == "qwen"


def test_health_exposes_qwen_fields() -> None:
    client = TestClient(main.app)
    body = client.get("/health").json()
    assert "qwen_loaded" in body
    assert "qwen_loading" in body
    assert "qwen" in body["engines"]
    # Not loaded by default (lazy).
    assert body["qwen_loaded"] is False


def test_speakers_lists_designed_voices(fake_qwen_runtime) -> None:
    """/speakers['qwen'] reflects designed voiceIds (manifests on disk),
    available even though the model isn't loaded."""
    engine = fake_qwen_runtime["engine"]
    client = TestClient(main.app)
    assert client.get("/speakers").json().get("qwen") == []

    engine.design_voice("maerin", "a bright, confident teenage girl", "English", None)
    assert "maerin" in client.get("/speakers").json()["qwen"]


# ── design -> clone -> cache -> reuse contract ───────────────────────────

def test_design_voice_caches_embedding_and_manifest(fake_qwen_runtime) -> None:
    engine = fake_qwen_runtime["engine"]
    voices_dir = fake_qwen_runtime["dir"]
    result = engine.design_voice("hart", "a witty teenage boy, mid-paced", "English", None)

    # Cached embedding + manifest written, keyed by voiceId.
    assert (voices_dir / "hart.pt").is_file()
    assert (voices_dir / "hart.json").is_file()
    import json

    manifest = json.loads((voices_dir / "hart.json").read_text(encoding="utf-8"))
    assert manifest["voiceId"] == "hart"
    assert manifest["instruct"] == "a witty teenage boy, mid-paced"
    assert manifest["language"] == "English"
    # Audition preview is real PCM bytes.
    assert isinstance(result.pcm, bytes) and len(result.pcm) > 0
    assert result.sample_rate == 24000


def test_design_voice_references_short_text_but_auditions_supplied_line(fake_qwen_runtime) -> None:
    """The heavy 1.7B reference clip (+ its clone prompt) speaks the SHORT
    CALIBRATION_TEXT — never the caller's evidence quote — so a long quote
    can't push the reference generation past the server's design timeout (the
    >120s stall this fix addresses). The AUDITION preview still speaks the
    caller's supplied line, so it doubles as the character's 12s sample: the
    server pre-caches it under the sample key, which is keyed on that exact
    text, so changing the reference text must NOT change the audition text."""
    engine = fake_qwen_runtime["engine"]
    voices_dir = fake_qwen_runtime["dir"]
    line = "We have to tell the Council before the others wake."
    assert engine.CALIBRATION_TEXT not in line  # guard the test's own premise
    engine.design_voice("maerin", "a poised teenage girl", "English", line)

    # Reference clip + clone prompt run on the SHORT pangram (cheap on the 1.7B).
    assert engine._design.design_calls[-1][0] == engine.CALIBRATION_TEXT
    assert engine._base.prompt_calls[-1][1] == engine.CALIBRATION_TEXT
    # Audition speaks the caller's full line — the cached-sample contract.
    assert engine._base.clone_calls[-1][0] == [line]

    import json

    manifest = json.loads((voices_dir / "maerin.json").read_text(encoding="utf-8"))
    # refText records the ACTUAL reference text (the pangram now), not the quote.
    assert manifest["refText"] == engine.CALIBRATION_TEXT


def test_design_voice_falls_back_to_calibration_pangram_when_unset(fake_qwen_runtime) -> None:
    """No calibrationText → the audition speaks the built-in CALIBRATION_TEXT."""
    engine = fake_qwen_runtime["engine"]
    engine.design_voice("hart", "a witty teenage boy", "English", None)
    assert engine._design.design_calls[-1][0] == engine.CALIBRATION_TEXT
    assert engine._base.clone_calls[-1][0] == [engine.CALIBRATION_TEXT]


def test_design_voice_writes_voice_uuid_to_manifest(fake_qwen_runtime) -> None:
    """voiceUuid supplied → persisted in the descriptor (srv-43, inert field)."""
    import json

    engine = fake_qwen_runtime["engine"]
    voices_dir = fake_qwen_runtime["dir"]
    test_uuid = "550e8400-e29b-41d4-a716-446655440000"
    engine.design_voice("lorian", "a calm, measured older man", "English", None, test_uuid)

    manifest = json.loads((voices_dir / "lorian.json").read_text(encoding="utf-8"))
    assert manifest["voiceUuid"] == test_uuid


def test_design_voice_writes_null_voice_uuid_when_absent(fake_qwen_runtime) -> None:
    """voiceUuid omitted (None) → descriptor contains null (srv-43, inert field)."""
    import json

    engine = fake_qwen_runtime["engine"]
    voices_dir = fake_qwen_runtime["dir"]
    engine.design_voice("lorian2", "a calm, measured older man", "English", None)

    manifest = json.loads((voices_dir / "lorian2.json").read_text(encoding="utf-8"))
    assert "voiceUuid" in manifest
    assert manifest["voiceUuid"] is None


# ── design-model race / idle-watchdog (2026-06-02 regression) ────────────

def test_design_voice_design_forward_raises_when_design_freed_in_the_gap(
    fake_qwen_runtime, monkeypatch
) -> None:
    """The idle watchdog (or a concurrent /synthesize's unload_design) can null
    `_design` in the unguarded window between `_ensure_design_loaded()` and the
    `_synth_lock` forward. design_voice used to crash there with a bare
    "'NoneType' object has no attribute 'generate_voice_design'" AttributeError.

    #2021 SUPERSEDES this test's original behaviour: the DESIGN forward used to
    silently RE-ENSURE the model under the lock (recovering transparently) —
    but that re-ensure could itself pull the ~4-5 GB VoiceDesign model while
    ALREADY holding `_synth_lock`, the worst-possible-case Stop-blocking pull
    in this engine. It now captures `_design` under the lock and raises the
    typed "Qwen VoiceDesign model was unloaded" RuntimeError instead, matching
    #1975's AUDITION-forward pattern (see the sibling test below).

    We simulate the free deterministically (no threads): wrap `_ensure_base_loaded`
    — which runs in that gap, right after `_ensure_design_loaded()` — to null
    `_design` on its FIRST call only (the pre-lock ensure).

    Mutation that must fail it — breaks the PRODUCER: delete the
    `if design is None: raise RuntimeError(...)` guard in the DESIGN-forward
    block. Without it this instead crashes with an AttributeError on
    `None.generate_voice_design`."""
    engine = fake_qwen_runtime["engine"]
    orig_ensure_base = engine._ensure_base_loaded
    fired = {"n": 0}

    def racing_ensure_base(device=None) -> None:
        orig_ensure_base(device=device)
        if fired["n"] == 0:  # only the pre-lock ensure
            fired["n"] += 1
            engine._design = None  # a watchdog free lands in the gap

    monkeypatch.setattr(engine, "_ensure_base_loaded", racing_ensure_base)

    with pytest.raises(
        RuntimeError,
        match="Qwen VoiceDesign model was unloaded before this design could render",
    ):
        engine.design_voice("hart", "a witty teenage boy", "English", None)

    assert fired["n"] == 1  # the model really was nulled in the gap


def test_unload_is_not_blocked_by_a_cold_base_load_during_design_audition(
    fake_qwen_runtime, monkeypatch
) -> None:
    """#1975 (plan 273 T7/T8 shape, site 1) — design_voice's AUDITION-forward
    re-ensure (the second `with self._synth_lock:` block, after the design+
    distil phase) must run its `_ensure_base_loaded()` BEFORE the lock is
    taken, exactly like the design-forward block already does. Pre-fix, that
    ensure ran INSIDE `with self._synth_lock:` — normally a warm no-op, but an
    `/unload` that wins the narrow gap between `_evict_17b_prompt` (the last
    step before the audition phase) and the lock acquire turns it into a full
    cold load that holds a Stop off for the load's whole duration.

    Simulates the race deterministically: `_evict_17b_prompt` (called right
    before the audition phase) nulls `_base`, standing in for a concurrent
    `/unload` landing in that exact gap. The audition's `_ensure_base_loaded()`
    then has to cold-reload — modelled here as an event-gated block, standing
    in for a real multi-second weights pull. While that block is parked, a
    second thread calls `engine.unload()` and must return within a bound —
    proving the lock isn't held across the (simulated) cold load.

    Mutation that must fail it — breaks the PRODUCER: move the audition's
    `self._ensure_base_loaded()` back inside `with self._synth_lock:`.
    `unload()` then queues behind the parked load and the 0.5s bound trips.
    """
    engine = fake_qwen_runtime["engine"]
    engine._design = None
    engine._base = None

    entry = threading.Event()
    release = threading.Event()

    class _FakeBase:
        def create_voice_clone_prompt(self, ref_audio, ref_text):
            return "PROMPT"

        def generate_voice_clone(self, text, language, voice_clone_prompt, max_new_tokens=None):
            return [np.zeros(2400, dtype=np.float32)], 24000

    # Warm for the design-forward phase (calls before the audition ensure) —
    # only the AUDITION ensure (after _base is nulled below) should cold-load.
    engine._base = _FakeBase()

    def fake_ensure_base(device=None) -> None:
        if engine._base is not None:
            return
        entry.set()
        assert release.wait(5), "release never set — test bug"
        engine._base = _FakeBase()

    monkeypatch.setattr(engine, "_ensure_base_loaded", fake_ensure_base)

    orig_evict = engine._evict_17b_prompt

    def racing_evict(voice_id: str) -> None:
        orig_evict(voice_id)
        engine._base = None  # a concurrent /unload lands in this exact gap

    monkeypatch.setattr(engine, "_evict_17b_prompt", racing_evict)

    design_errors: list[BaseException] = []
    design_result: list[Any] = []

    def run_design() -> None:
        try:
            design_result.append(
                engine.design_voice("hart", "a witty teenage boy", "English", None)
            )
        except BaseException as e:  # noqa: BLE001 - asserted on below
            design_errors.append(e)

    t = threading.Thread(target=run_design, daemon=True)
    t.start()

    assert entry.wait(5), "the (simulated) cold Base reload never started"

    stop = threading.Thread(target=engine.unload, daemon=True)
    stop.start()
    try:
        stop.join(0.5)
        assert not stop.is_alive(), (
            "unload() was blocked behind the parked audition-forward Base load"
        )
    finally:
        # Always release the parked cold-load thread, even when the assert
        # above fails — otherwise it stays wedged in `release.wait(5)` and a
        # later test can trip over its leaked side effects (a false red that
        # misdirects a bisect of the real failure). See finding 5, PR #2064
        # review.
        release.set()
    t.join(5)
    assert not t.is_alive(), "design_voice thread did not finish within 5s"
    assert design_errors == [], f"design_voice raised: {design_errors!r}"
    assert len(design_result) == 1
    assert isinstance(design_result[0].pcm, bytes) and len(design_result[0].pcm) > 0


def test_design_voice_audition_raises_runtime_error_when_base_unloaded_in_gap(
    fake_qwen_runtime, monkeypatch
) -> None:
    """#1975 (plan 273 T7/T8 shape, site 1) — review finding 4: the sibling test
    above only exercises the HAPPY path where the audition's hoisted
    `_ensure_base_loaded()` (main.py:5674) wins the race and reloads `_base`
    before the lock reads it. Nothing asserts the OTHER outcome — a
    concurrent `/unload` that instead wins the narrow gap between that ensure
    returning and the lock body reading `self._base` — which must raise the
    typed "Qwen Base model was unloaded before the design audition could
    render" `RuntimeError` rather than crash with an `AttributeError` on
    `None`.

    Simulates the gap deterministically by counting `_ensure_base_loaded`
    calls: a single `design_voice` run makes exactly TWO post-#2021 (the
    pre-`_synth_lock` design-forward ensure at :5564, and the pre-audition-lock
    ensure #1975 hoisted at :5674 — #2021 REMOVED the in-lock design-forward
    re-ensure this test originally counted as a third call; see
    `test_design_voice_design_forward_raises_when_design_freed_in_the_gap`
    above for that site's own coverage). The first call runs for real (via the
    original bound method) so the design + distil phase completes normally and
    populates a real `_base`; the second — the audition's hoisted ensure —
    nulls `_base` right after it returns, standing in for a concurrent
    `/unload` winning that exact gap.

    Mutation that must fail it — breaks the PRODUCER: delete the
    `if base is None: raise RuntimeError(...)` guard at the AUDITION-forward
    site. Without it this test would instead fail with an `AttributeError`
    from calling `.generate_voice_clone` on `None` — proving the guard, not
    just some other exception, is what's under test.
    """
    engine = fake_qwen_runtime["engine"]
    orig_ensure_base = engine._ensure_base_loaded
    calls = {"n": 0}

    def racing_ensure_base(device=None) -> None:
        calls["n"] += 1
        orig_ensure_base(device=device)
        if calls["n"] == 2:
            engine._base = None  # a concurrent /unload wins the gap right here

    monkeypatch.setattr(engine, "_ensure_base_loaded", racing_ensure_base)

    with pytest.raises(
        RuntimeError,
        match="Qwen Base model was unloaded before the design audition could render",
    ):
        engine.design_voice("hart", "a witty teenage boy", "English", None)

    assert calls["n"] == 2, f"expected exactly 2 _ensure_base_loaded calls, got {calls['n']}"


# ── #2021: five more in-lock cold Qwen loads survive #1975 ───────────────


def test_design_voice_design_forward_raises_when_base_unloaded_in_gap(
    fake_qwen_runtime, monkeypatch
) -> None:
    """#2021 — same DESIGN-forward block as above, `_base` variant: a
    concurrent `/unload` winning the gap around the pre-lock
    `_ensure_base_loaded()` must raise "Qwen Base model was unloaded" rather
    than silently re-pulling under the lock or crashing with an
    AttributeError on `None.create_voice_clone_prompt`.

    Mutation that must fail it — breaks the PRODUCER: delete the
    `if base is None: raise RuntimeError(...)` guard in the DESIGN-forward
    block (not the AUDITION-forward's pre-existing #1975 guard, a different
    site later in the same method).
    """
    engine = fake_qwen_runtime["engine"]
    orig_ensure_base = engine._ensure_base_loaded
    calls = {"n": 0}

    def racing_ensure_base(device=None) -> None:
        calls["n"] += 1
        orig_ensure_base(device=device)
        if calls["n"] == 1:  # the DESIGN-forward's pre-lock ensure only
            engine._base = None  # a concurrent /unload wins the gap right here

    monkeypatch.setattr(engine, "_ensure_base_loaded", racing_ensure_base)

    with pytest.raises(
        RuntimeError,
        match="Qwen Base model was unloaded before this design could render",
    ):
        engine.design_voice("hart", "a witty teenage boy", "English", None)

    assert calls["n"] == 1, f"expected exactly 1 _ensure_base_loaded call, got {calls['n']}"


def test_unload_is_not_blocked_by_a_cold_base_load_during_clone_voice(
    fake_qwen_runtime, monkeypatch
) -> None:
    """#2021 (plan 273 T7/T8 shape) — clone_voice's `_ensure_base_loaded()`
    must run BEFORE `_synth_lock` is taken. Pre-fix, clone_voice's ENTIRE
    body (distil + persist + audition) ran inside `with self._synth_lock:`,
    including the cold load itself — a `/unload` (Stop) landing during a
    cold clone_voice call queued behind that load's whole duration, on a
    site with NO pre-ensure at all (unlike the design_voice/synthesize sites
    #1975 already covered).

    Simulates a cold engine: `_base` starts None. `_ensure_base_loaded` is
    replaced with an event-gated fake standing in for a real multi-second
    weights pull. While parked, a second thread calls `engine.unload()` and
    must return within a bound — proving the lock isn't held across the cold
    load.

    Mutation that must fail it — breaks the PRODUCER: delete clone_voice's
    hoisted `self._ensure_base_loaded(device=device)` call (the one
    immediately before `with self._synth_lock:`). `unload()` then queues
    behind the parked load and the 0.5s bound trips.
    """
    engine = fake_qwen_runtime["engine"]
    engine._base = None

    entry = threading.Event()
    release = threading.Event()

    class _FakeBase:
        def create_voice_clone_prompt(self, ref_audio, ref_text):
            return ["PROMPT"]

        def generate_voice_clone(self, text, language, voice_clone_prompt, max_new_tokens=None):
            return [np.zeros(2400, dtype=np.float32)], 24000

    calls = {"n": 0}

    def fake_ensure_base(device=None) -> None:
        if engine._base is not None:
            return
        calls["n"] += 1
        entry.set()
        assert release.wait(5), "release never set — test bug"
        engine._base = _FakeBase()

    monkeypatch.setattr(engine, "_ensure_base_loaded", fake_ensure_base)

    clone_errors: list[BaseException] = []
    clone_result: list[Any] = []

    def run_clone() -> None:
        try:
            clone_result.append(
                engine.clone_voice(
                    "cloneme", np.zeros(4800, dtype=np.float32), 24000,
                    "reference text", None,
                )
            )
        except BaseException as e:  # noqa: BLE001 - asserted on below
            clone_errors.append(e)

    t = threading.Thread(target=run_clone, daemon=True)
    t.start()

    assert entry.wait(5), "the (simulated) cold Base load never started"

    stop = threading.Thread(target=engine.unload, daemon=True)
    stop.start()
    try:
        stop.join(0.5)
        assert not stop.is_alive(), (
            "unload() was blocked behind the parked clone_voice Base load"
        )
    finally:
        # Always release the parked cold-load thread, even when the assert
        # above fails — see finding 5, PR #2064 review.
        release.set()
    t.join(5)
    assert not t.is_alive(), "clone_voice thread did not finish within 5s"
    assert clone_errors == [], f"clone_voice raised: {clone_errors!r}"
    assert len(clone_result) == 1
    assert calls["n"] == 1


def test_unload_is_not_blocked_by_a_cold_base_load_during_mint_variant_distil(
    fake_qwen_runtime, monkeypatch
) -> None:
    """#2021 (plan 273 T7/T8 shape) — mint_variant's DISTIL-phase
    `_ensure_base_loaded()` (0.6B) must run BEFORE `_synth_lock` is taken.
    Pre-fix it ran only inside the lock, so a cold 0.6B-Base load there held
    Stop off for the load's whole duration — a site with NO pre-ensure at
    all.

    Mutation that must fail it — breaks the PRODUCER: delete the distil
    phase's hoisted `self._ensure_base_loaded()` call (the one immediately
    before its `with self._synth_lock:`). `unload()` then queues behind the
    parked load and the 0.5s bound trips.
    """
    engine = fake_qwen_runtime["engine"]
    # _ensure_base17_for_mint() checks real HF-cache weights presence before
    # ever touching _ensure_base17_loaded — stub it so this test doesn't
    # depend on ambient weights being installed on the box (CI has none).
    monkeypatch.setattr(main, "_qwen_base17_weights_present", lambda: True)
    engine.design_voice("v1", "A warm narrator.", "English", None, None)
    monkeypatch.setattr(
        engine, "_icl_instruct_synth",
        lambda items, text, instr, lang: (np.zeros(6000, "float32"), 24000),
    )
    monkeypatch.setattr(
        engine, "_load_voice_prompt",
        lambda v: ([types.SimpleNamespace(ref_code=None, ref_text="calib")], "English", False),
    )
    engine._base17 = _FakeQwenModel("1.7b")  # warm — isolates the 0.6B distil phase
    engine._base = None  # cold — the distil phase must reload it

    entry = threading.Event()
    release = threading.Event()

    class _FakeBase:
        def create_voice_clone_prompt(self, ref_audio, ref_text):
            return "PROMPT"

        def generate_voice_clone(self, text, language, voice_clone_prompt, max_new_tokens=None):
            return [np.zeros(2400, dtype=np.float32)], 24000

    calls = {"n": 0}

    def fake_ensure_base(device=None) -> None:
        if engine._base is not None:
            return
        calls["n"] += 1
        entry.set()
        assert release.wait(5), "release never set — test bug"
        engine._base = _FakeBase()

    monkeypatch.setattr(engine, "_ensure_base_loaded", fake_ensure_base)

    mint_errors: list[BaseException] = []
    mint_result: list[Any] = []

    def run_mint() -> None:
        try:
            mint_result.append(
                engine.mint_variant("v1", "v1__angry", "Delivered angrily.", "English", None, None)
            )
        except BaseException as e:  # noqa: BLE001 - asserted on below
            mint_errors.append(e)

    t = threading.Thread(target=run_mint, daemon=True)
    t.start()

    assert entry.wait(5), "the (simulated) cold Base reload never started"

    stop = threading.Thread(target=engine.unload, daemon=True)
    stop.start()
    try:
        stop.join(0.5)
        assert not stop.is_alive(), (
            "unload() was blocked behind the parked mint_variant distil Base load"
        )
    finally:
        # Always release the parked cold-load thread, even when the assert
        # above fails — see finding 5, PR #2064 review.
        release.set()
    t.join(5)
    assert not t.is_alive(), "mint_variant thread did not finish within 5s"
    assert mint_errors == [], f"mint_variant raised: {mint_errors!r}"
    assert len(mint_result) == 1
    assert calls["n"] == 1


def test_unload_is_not_blocked_by_a_cold_base_load_during_mint_variant_audition(
    fake_qwen_runtime, monkeypatch
) -> None:
    """#2021 (plan 273 T7/T8 shape) — mint_variant's AUDITION-phase
    `_ensure_base_loaded()` (after the distil phase) must run BEFORE
    `_synth_lock` is taken. Pre-fix it ran only inside the lock — a site
    with NO pre-ensure at all.

    The distil phase runs for real and leaves `_base` warm; `_evict_17b_prompt`
    (the last call before the audition phase) is wrapped to null `_base` right
    there, standing in for a concurrent `/unload` landing in that exact gap —
    same technique design_voice's own AUDITION-forward test (above) uses via
    its analogous hook.

    Mutation that must fail it — breaks the PRODUCER: delete the audition
    phase's hoisted `self._ensure_base_loaded()` call (the one immediately
    before its `with self._synth_lock:`). `unload()` then queues behind the
    parked load and the 0.5s bound trips.
    """
    engine = fake_qwen_runtime["engine"]
    # _ensure_base17_for_mint() checks real HF-cache weights presence before
    # ever touching _ensure_base17_loaded — stub it so this test doesn't
    # depend on ambient weights being installed on the box (CI has none).
    monkeypatch.setattr(main, "_qwen_base17_weights_present", lambda: True)
    engine.design_voice("v1", "A warm narrator.", "English", None, None)
    monkeypatch.setattr(
        engine, "_icl_instruct_synth",
        lambda items, text, instr, lang: (np.zeros(6000, "float32"), 24000),
    )
    monkeypatch.setattr(
        engine, "_load_voice_prompt",
        lambda v: ([types.SimpleNamespace(ref_code=None, ref_text="calib")], "English", False),
    )
    engine._base17 = _FakeQwenModel("1.7b")

    entry = threading.Event()
    release = threading.Event()

    class _FakeBase:
        def create_voice_clone_prompt(self, ref_audio, ref_text):
            return "PROMPT"

        def generate_voice_clone(self, text, language, voice_clone_prompt, max_new_tokens=None):
            return [np.zeros(2400, dtype=np.float32)], 24000

    # Warm for the distil phase (calls before the audition ensure) — only the
    # AUDITION ensure (after _base is nulled below) should cold-reload.
    engine._base = _FakeBase()

    calls = {"n": 0}

    def fake_ensure_base(device=None) -> None:
        if engine._base is not None:
            return
        calls["n"] += 1
        entry.set()
        assert release.wait(5), "release never set — test bug"
        engine._base = _FakeBase()

    monkeypatch.setattr(engine, "_ensure_base_loaded", fake_ensure_base)

    orig_evict = engine._evict_17b_prompt

    def racing_evict(voice_id: str) -> None:
        orig_evict(voice_id)
        engine._base = None  # a concurrent /unload lands in this exact gap

    monkeypatch.setattr(engine, "_evict_17b_prompt", racing_evict)

    mint_errors: list[BaseException] = []
    mint_result: list[Any] = []

    def run_mint() -> None:
        try:
            mint_result.append(
                engine.mint_variant("v1", "v1__angry", "Delivered angrily.", "English", None, None)
            )
        except BaseException as e:  # noqa: BLE001 - asserted on below
            mint_errors.append(e)

    t = threading.Thread(target=run_mint, daemon=True)
    t.start()

    assert entry.wait(5), "the (simulated) cold Base reload never started"

    stop = threading.Thread(target=engine.unload, daemon=True)
    stop.start()
    try:
        stop.join(0.5)
        assert not stop.is_alive(), (
            "unload() was blocked behind the parked mint_variant audition Base load"
        )
    finally:
        # Always release the parked cold-load thread, even when the assert
        # above fails — see finding 5, PR #2064 review.
        release.set()
    t.join(5)
    assert not t.is_alive(), "mint_variant thread did not finish within 5s"
    assert mint_errors == [], f"mint_variant raised: {mint_errors!r}"
    assert len(mint_result) == 1
    assert calls["n"] == 1


def test_mint_variant_1_7b_forward_raises_when_base17_unloaded_in_gap(
    fake_qwen_runtime, monkeypatch
) -> None:
    """#2021 + #2022 — mint_variant's 1.7B anchoring forward must capture
    `_base17` UNDER `_synth_lock` and raise the typed "Qwen 1.7B-Base model
    was unloaded" RuntimeError when a concurrent `/unload {model:'1.7b'}`
    wins the gap between the pre-lock `_ensure_base17_for_mint()` and the
    lock body reading `self._base17` — instead of the pre-#2021 behaviour of
    silently re-ensuring inside the lock, or (pre-#2022) crashing with a bare
    AttributeError on `None.device`.

    Simulates the gap: `_ensure_base17_for_mint` is replaced so its FIRST
    call (the pre-lock one) leaves `_base17` warm, but immediately nulls it
    right after returning — standing in for a concurrent /unload landing
    exactly there.

    Mutation that must fail it — breaks the PRODUCER: delete the
    `if base17 is None: raise RuntimeError(...)` guard. Without it this test
    instead sees an AttributeError on `None.device` — a different exception,
    proving the guard (not just any exception) is under test.
    """
    engine = fake_qwen_runtime["engine"]
    engine.design_voice("v1", "A warm narrator.", "English", None, None)
    monkeypatch.setattr(
        engine, "_load_voice_prompt",
        lambda v: ([types.SimpleNamespace(ref_code=None, ref_text="calib")], "English", False),
    )
    engine._base17 = _FakeQwenModel("1.7b")  # already warm

    calls = {"n": 0}

    def racing_ensure_base17_for_mint(device=None) -> None:
        calls["n"] += 1
        if calls["n"] == 1:
            engine._base17 = None  # a concurrent /unload wins the gap right here

    monkeypatch.setattr(engine, "_ensure_base17_for_mint", racing_ensure_base17_for_mint)

    with pytest.raises(
        RuntimeError,
        match="Qwen 1.7B-Base model was unloaded before this mint's anchoring forward started",
    ):
        engine.mint_variant("v1", "v1__angry", "Delivered angrily.", "English", None, None)

    assert calls["n"] == 1, f"expected exactly 1 _ensure_base17_for_mint call, got {calls['n']}"


# ── #2022: unguarded self._base17 derefs bypass #1975's typed error ──────


def test_load_voice_prompt_17b_raises_when_base17_unloaded_in_gap(
    fake_qwen_runtime, monkeypatch
) -> None:
    """#2022 — `_load_voice_prompt_17b` runs OUTSIDE `_synth_lock` (both
    synthesize()'s 1.7B path and synthesize_batch()'s 1.7B loop call it
    there), in the unguarded window between the caller's
    `_ensure_base17_loaded()` and the eventual `_synth_lock` forward. A
    concurrent `/unload {model:'1.7b'}` landing in that window used to
    surface as a bare "'NoneType' object has no attribute 'device'" instead
    of the typed, actionable RuntimeError every other unload-race site in
    this engine raises.

    Forces a cache MISS (so the derivation path — the one with the unguarded
    derefs — actually runs) and nulls `_base17` right before calling
    `_load_voice_prompt_17b` directly, standing in for the race. Monkeypatches
    `_load_voice_prompt` to return a `ref_code` with a real `.to()` — same
    reason `test_mint_variant_anchors_to_base_and_marks_json` does (:1479-1483):
    the fixture's fake `torch.save`/`torch.load` round-trips through a
    temp-name write (`_atomic_torch_save`) that the fake never registers under
    the FINAL path, so a genuine disk re-read after `design_voice` returns the
    dict fallback `{"_prompt": True}` instead of a real prompt item — which
    would make this test fail on an unrelated `AttributeError: 'dict' object
    has no attribute 'ref_code'` before ever reaching the guarded line, a
    false-positive RED that wouldn't actually be testing the #2022 guard.

    Mutation that must fail it — breaks the PRODUCER: delete the
    `if base17 is None: raise RuntimeError(...)` guard this issue added.
    Without it, `rc.to(base17.device)` raises an AttributeError on `None`
    instead of the typed message asserted here.
    """
    engine = fake_qwen_runtime["engine"]

    class _FakeRefCode:
        def to(self, device: Any) -> "_FakeRefCode":
            return self

    monkeypatch.setattr(
        engine, "_load_voice_prompt",
        lambda v: ([types.SimpleNamespace(ref_code=_FakeRefCode(), ref_text="calib")], "English", False),
    )
    engine._base17 = None  # the race: unloaded before this call

    with pytest.raises(
        RuntimeError,
        match="Qwen 1.7B-Base model was unloaded before this render could derive the voice prompt",
    ):
        engine._load_voice_prompt_17b("v1")


def test_watchdog_does_not_free_design_while_in_flight(fake_qwen_runtime) -> None:
    """`maybe_free_idle_design` must refuse to free the VoiceDesign model while a
    design is in flight (`_design_in_flight.busy`), even past the idle TTL — the
    plan-161 race where a long compare-modal dwell crosses the TTL mid-design.
    Once nothing is in flight, an idle model is freed as before."""
    engine = fake_qwen_runtime["engine"]
    engine._ensure_design_loaded()
    assert engine._design is not None
    engine._design_last_used = 0.0  # ancient → past any ttl

    engine._design_in_flight._n = 1
    assert engine.maybe_free_idle_design(0.0) is False
    assert engine._design is not None  # NOT freed while a design is in flight

    engine._design_in_flight._n = 0
    assert engine.maybe_free_idle_design(0.0) is True
    assert engine._design is None  # freed once idle AND not in flight


def test_synthesize_reuses_cached_voice(fake_qwen_runtime) -> None:
    engine = fake_qwen_runtime["engine"]
    engine.design_voice("maerin", "a bright, confident teenage girl", "English", None)
    res = engine.synthesize("qwen3-tts-0.6b", "maerin", "Hello there, this is a test.")
    assert isinstance(res.pcm, bytes) and len(res.pcm) > 0
    # The cached prompt was passed to generate_voice_clone (reuse, not re-design).
    assert engine._base is not None
    assert len(engine._base.clone_calls) >= 1
    # #428 — the .pt is read as data only, never with the unpickler that can run
    # code from the file.
    import torch as _t  # the stubbed module from the fixture

    assert _t._last_load_kwargs.get("weights_only") is True


def test_synthesize_fails_fast_on_undesigned_voice(fake_qwen_runtime) -> None:
    """No catalog fallback — an unknown voiceId must raise, not silently
    substitute. Pins the bespoke-voice invariant."""
    engine = fake_qwen_runtime["engine"]
    with pytest.raises(RuntimeError) as excinfo:
        engine.synthesize("qwen3-tts-0.6b", "never-designed", "Hello.")
    assert "design" in str(excinfo.value).lower()


# ── in-memory prompt cache + attn implementation (plan 112) ──────────────

@dataclasses.dataclass
class _PromptItem:
    """Stand-in for qwen_tts's VoiceClonePromptItem: a non-tensor object
    holding tensors, so the load has to remap storages inside it."""

    ref_code: Any
    ref_spk_embedding: Any
    x_vector_only_mode: bool = False
    icl_mode: bool = True
    ref_text: str = ""


# #428 — the safe loader matches a class by module + name, so the stand-in takes
# the real one's.
_PROMPT_MODULE = "qwen_tts.inference.qwen3_tts_model"
_PromptItem.__module__ = _PROMPT_MODULE
_PromptItem.__name__ = _PromptItem.__qualname__ = "VoiceClonePromptItem"


@pytest.fixture
def qwen_prompt_class(monkeypatch):
    """Present `_PromptItem` as qwen_tts's class to pickle and to the engine,
    with real torch and an empty safe-globals list (restored afterwards)."""
    torch = pytest.importorskip("torch")
    for name in ("qwen_tts", "qwen_tts.inference", _PROMPT_MODULE):
        module = types.ModuleType(name)
        module.__path__ = []  # type: ignore[attr-defined]
        monkeypatch.setitem(sys.modules, name, module)
    sys.modules[_PROMPT_MODULE].VoiceClonePromptItem = _PromptItem  # type: ignore[attr-defined]
    before = torch.serialization.get_safe_globals()
    torch.serialization.clear_safe_globals()
    yield torch
    torch.serialization.clear_safe_globals()
    torch.serialization.add_safe_globals(before)


@pytest.mark.parametrize(
    "key,load", [("v1", "_load_voice_prompt"), ("v1__1.7b", "_load_voice_prompt_17b")]
)
@pytest.mark.parametrize("device", ["auto", "meta", "cpu", "cuda:3"])
def test_voice_prompt_saved_on_an_absent_card_loads_onto_the_cpu(
    qwen_prompt_class, monkeypatch, tmp_path, device, key, load
) -> None:
    """#6414 — a .pt written while the sidecar ran on a second card tags its
    storages with that card, and torch.load without map_location tries to put
    them back there. Real torch, no GPU: the save is made to claim cuda:7.
    The load must not depend on the engine device: it is still "auto" on a
    cold start, may pin a card that is gone, and "meta" catches a load that
    follows it."""
    torch = pytest.importorskip("torch")
    monkeypatch.setenv("QWEN_VOICES_DIR", str(tmp_path))
    engine = main.QwenEngine()
    engine._device = device

    base_pt, _ = engine._voice_paths("v1")
    pt_path, _ = engine._voice_paths(key)
    items = [_PromptItem(torch.zeros(4, 2), torch.zeros(8))]
    with monkeypatch.context() as m:
        m.setattr(torch.serialization, "location_tag", lambda _storage: "cuda:7")
        if key == "v1":
            torch.save(items, pt_path)
        else:
            with open(base_pt, "wb") as fh:
                fh.write(b"base")  # only hashed: the derived file is a disk hit
            torch.save(
                {
                    "format": main._PROMPT17_FORMAT,
                    "base_sha256": main._file_sha256(base_pt),
                    "prompt": items,
                },
                pt_path,
            )

    prompt, _lang, _hit = getattr(engine, load)("v1")

    assert prompt[0].ref_code.device.type == "cpu"
    assert prompt[0].ref_spk_embedding.device.type == "cpu"


# ── #428 — voice files are read as data only ─────────────────────────────


def _prompt_item(torch: Any, seed: int) -> _PromptItem:
    return _PromptItem(
        torch.arange(8).reshape(4, 2) + seed,
        torch.full((8,), float(seed)),
        x_vector_only_mode=False,
        icl_mode=True,
        ref_text=f"line {seed}",
    )


def _assert_same_item(torch: Any, got: Any, want: _PromptItem) -> None:
    assert torch.equal(got.ref_code, want.ref_code)
    assert torch.equal(got.ref_spk_embedding, want.ref_spk_embedding)
    assert got.x_vector_only_mode is want.x_vector_only_mode
    assert got.icl_mode is want.icl_mode
    assert got.ref_text == want.ref_text


class _FakeBase17:
    """The 1.7B-Base as far as a derivation uses it."""

    device = "cpu"

    def __init__(self, derived: Any) -> None:
        self.derived = derived
        self.derivations = 0
        self.model = types.SimpleNamespace(
            speech_tokenizer=types.SimpleNamespace(
                decode=lambda _codes: ([np.zeros(8, dtype=np.float32)], 24000)
            )
        )

    def create_voice_clone_prompt(self, **_kwargs: Any) -> Any:
        self.derivations += 1
        return self.derived


def _engine_in(monkeypatch, tmp_path) -> Any:
    monkeypatch.setenv("QWEN_VOICES_DIR", str(tmp_path))
    return main.QwenEngine()


def test_voice_prompt_round_trips_through_both_loads(
    qwen_prompt_class, monkeypatch, tmp_path
) -> None:
    torch = qwen_prompt_class
    engine = _engine_in(monkeypatch, tmp_path)
    voice, derived = _prompt_item(torch, 1), _prompt_item(torch, 2)
    torch.save([voice], engine._voice_paths("v1")[0])

    prompt, _lang, _hit = engine._load_voice_prompt("v1")
    _assert_same_item(torch, prompt[0], voice)

    engine._base17 = _FakeBase17([derived])
    engine._load_voice_prompt_17b("v1")  # derives and saves
    fresh = main.QwenEngine()  # no memory cache: reads the file, never derives
    prompt, _lang, _hit = fresh._load_voice_prompt_17b("v1")
    _assert_same_item(torch, prompt[0], derived)


class _RunsCodeOnLoad:
    """`shutil.copytree`, which torch refuses only for not being registered. An
    `os` function is on its fixed blocklist, so it is refused however wide the
    allowlist is."""

    def __init__(self, source: str, marker: str) -> None:
        self.source = source
        self.marker = marker

    def __reduce__(self) -> tuple[Any, tuple[str, str]]:
        return (shutil.copytree, (self.source, self.marker))


def _write_bait(torch: Any, shape: str, pt_path: str, base_pt: str, marker: Path) -> None:
    """Save a file that creates `marker` when unpickled, and prove it does."""
    source = marker.with_name("empty")
    source.mkdir()
    bait: Any = _RunsCodeOnLoad(str(source), str(marker))
    if shape == "item":
        bait = [_PromptItem(torch.zeros(4, 2), bait)]
    elif shape == "dict17":
        bait = {
            "format": main._PROMPT17_FORMAT,
            "base_sha256": main._file_sha256(base_pt),
            "prompt": bait,
        }
    torch.save(bait, pt_path)
    torch.load(pt_path, weights_only=False)
    assert marker.is_dir(), "the bait must work, or the refusal proves nothing"
    marker.rmdir()


@pytest.mark.parametrize("shape", ["bare", "item"])
def test_voice_file_that_would_run_code_is_refused(
    qwen_prompt_class, monkeypatch, tmp_path, shape
) -> None:
    torch = qwen_prompt_class
    engine = _engine_in(monkeypatch, tmp_path)
    pt_path = engine._voice_paths("v1")[0]
    marker = tmp_path / "ran"
    _write_bait(torch, shape, pt_path, pt_path, marker)

    with pytest.raises(main.VoiceLoadFailedError):
        engine._load_voice_prompt("v1")

    assert not marker.exists()


@pytest.mark.parametrize("shape", ["bare", "item", "dict17"])
def test_1_7b_file_that_would_run_code_is_refused_and_derived_again(
    qwen_prompt_class, monkeypatch, tmp_path, shape
) -> None:
    torch = qwen_prompt_class
    engine = _engine_in(monkeypatch, tmp_path)
    base_pt = engine._voice_paths("v1")[0]
    torch.save([_prompt_item(torch, 1)], base_pt)
    pt_path = engine._voice_paths("v1__1.7b")[0]
    marker = tmp_path / "ran"
    _write_bait(torch, shape, pt_path, base_pt, marker)
    derived = _prompt_item(torch, 2)
    engine._base17 = _FakeBase17([derived])

    prompt, _lang, _hit = engine._load_voice_prompt_17b("v1")

    assert not marker.exists()
    assert engine._base17.derivations == 1
    _assert_same_item(torch, prompt[0], derived)
    replaced = torch.load(pt_path, weights_only=True)  # the bad file is gone
    _assert_same_item(torch, replaced["prompt"][0], derived)


def test_two_voices_load_at_the_same_time(
    qwen_prompt_class, monkeypatch, tmp_path
) -> None:
    torch = qwen_prompt_class
    engine = _engine_in(monkeypatch, tmp_path)
    items = {"v1": _prompt_item(torch, 1), "v2": _prompt_item(torch, 2)}
    for voice, item in items.items():
        torch.save([item], engine._voice_paths(voice)[0])
    both_in_load = threading.Barrier(2)
    real_load = torch.load

    def _load_together(*args: Any, **kwargs: Any) -> Any:
        both_in_load.wait(timeout=10)
        return real_load(*args, **kwargs)

    monkeypatch.setattr(torch, "load", _load_together)
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        loads = {v: pool.submit(engine._load_voice_prompt, v) for v in items}
        for voice, item in items.items():
            _assert_same_item(torch, loads[voice].result(timeout=30)[0][0], item)


class _NoQwenTts:
    """A qwen_tts install that cannot be imported."""

    cause = "DLL load failed while importing _soundfile"

    def find_spec(self, name: str, path: Any = None, target: Any = None) -> None:
        if name.split(".")[0] == "qwen_tts":
            raise ImportError(self.cause)


def test_a_failing_qwen_tts_import_is_logged_once_per_cause_with_its_traceback(
    monkeypatch, caplog
) -> None:
    """The safe loader then refuses every voice, and its error names the class,
    not why the class is missing. The log is where the cause can be seen."""
    for name in ("qwen_tts", "qwen_tts.inference", _PROMPT_MODULE):
        monkeypatch.delitem(sys.modules, name, raising=False)
    broken = _NoQwenTts()
    monkeypatch.setattr(sys, "meta_path", [broken, *sys.meta_path])
    monkeypatch.setattr(main, "_QWEN_PROMPT_IMPORT_WARNED", set(), raising=False)
    torch = types.SimpleNamespace(load=lambda *_args, **_kwargs: "loaded")

    causes = [broken.cause, "No module named 'sox'"]
    for broken.cause in causes:
        for _line in range(2):
            assert main._load_qwen_voice_pt(torch, "v1.pt") == "loaded"

    logged = [r for r in caplog.records if "qwen_tts" in r.getMessage()]
    assert [r.levelname for r in logged] == ["WARNING", "WARNING"]
    for record, cause in zip(logged, causes):
        assert cause in record.getMessage()
        assert record.exc_info is not None and str(record.exc_info[1]) == cause


def _count_torch_loads(monkeypatch) -> dict[str, int]:
    """Wrap the fixture's fake torch.load so a test can assert how many disk
    reads happened. Returns a mutable counter dict."""
    import torch as _t  # the stubbed module from fake_qwen_runtime

    calls = {"load": 0}
    orig = _t.load

    def counting(path, **kwargs):
        calls["load"] += 1
        return orig(path, **kwargs)

    monkeypatch.setattr(_t, "load", counting)
    return calls


def test_synthesize_caches_prompt_across_calls(fake_qwen_runtime, monkeypatch) -> None:
    """The designed voice's .pt is read from disk on the first synth only;
    subsequent synths of the same voice hit the in-memory cache. Without the
    cache this was a torch.load per sentence (hundreds per book)."""
    engine = fake_qwen_runtime["engine"]
    engine.design_voice("maerin", "a bright, confident teenage girl", "English", None)
    calls = _count_torch_loads(monkeypatch)

    engine.synthesize("qwen3-tts-0.6b", "maerin", "First sentence.")
    engine.synthesize("qwen3-tts-0.6b", "maerin", "Second sentence.")
    engine.synthesize("qwen3-tts-0.6b", "maerin", "Third sentence.")

    assert calls["load"] == 1  # one miss, two hits
    assert "maerin" in engine._prompt_cache


def test_redesign_evicts_cached_prompt(fake_qwen_runtime, monkeypatch) -> None:
    """Re-designing a voiceId must drop its cached embedding so the next
    synth reloads the freshly-written .pt — never serves the stale one."""
    engine = fake_qwen_runtime["engine"]
    engine.design_voice("hart", "a witty teenage boy", "English", None)
    engine.synthesize("qwen3-tts-0.6b", "hart", "One.")
    assert "hart" in engine._prompt_cache  # warmed by the miss

    engine.design_voice("hart", "now a gruff old sailor", "English", None)
    assert "hart" not in engine._prompt_cache  # evicted on re-design

    calls = _count_torch_loads(monkeypatch)
    engine.synthesize("qwen3-tts-0.6b", "hart", "Two.")
    assert calls["load"] == 1  # reloaded from disk, not served stale


def test_unload_clears_prompt_cache(fake_qwen_runtime) -> None:
    """unload() drops cached prompt tensors too — they hold GPU memory that
    would otherwise survive empty_cache()."""
    engine = fake_qwen_runtime["engine"]
    engine.design_voice("wren", "a curious teenage girl", "English", None)
    engine.synthesize("qwen3-tts-0.6b", "wren", "Hi.")
    assert engine._prompt_cache
    engine.unload()
    assert engine._prompt_cache == {}


# ── transient VoiceDesign lifecycle: keep warm, free on idle / leave ─────
# Regression for the 2026-05-27 CUDA OOM: the heavy VoiceDesign 1.7B model was
# loaded on the first design and never freed (unload_design was dead code), so
# it sat resident alongside the Base model and exhausted the 8 GB GPU during a
# cast-review session. It now stays warm across rapid designs but frees on idle
# or when real synthesis begins.

def test_idle_watchdog_frees_only_design_model(fake_qwen_runtime) -> None:
    engine = fake_qwen_runtime["engine"]
    engine.design_voice("wren", "a curious teenage girl", "English", None)
    assert engine._design is not None  # warm immediately after designing
    assert engine._base is not None

    # Still within the idle window → keep it warm (no per-design reload churn).
    assert engine.maybe_free_idle_design(600.0) is False
    assert engine._design is not None

    # Simulate the TTL elapsing since the last design.
    engine._design_last_used -= 1000.0
    assert engine.maybe_free_idle_design(120.0) is True
    assert engine._design is None    # transient design model freed …
    assert engine._base is not None  # … resident synth model kept


def test_idle_watchdog_noop_when_no_design_resident(fake_qwen_runtime) -> None:
    engine = fake_qwen_runtime["engine"]
    assert engine._design is None
    assert engine.maybe_free_idle_design(0.0) is False  # nothing to free


# ── transient 1.7B-Base lifecycle: keep warm across mints, free on idle ───
# Regression for issue #1024: mint_variant used to unload_base17() every mint,
# so a full-library re-mint reloaded the ~3.4 GB 1.7B-Base ~60× and fragmented
# the Windows CUDA allocator's reserved pool → OOM mid-run (empty_cache, which
# already ran per mint, frees blocks but can't compact a fragmented pool). The
# 1.7B-Base now stays warm across back-to-back mints and is freed by an idle
# watchdog (mirrors the VoiceDesign lifecycle above).

def test_mint_variant_keeps_base17_warm_across_mints(fake_qwen_runtime, monkeypatch) -> None:
    """Two consecutive mints reuse the SAME resident 1.7B-Base — it is not
    nulled between mints (the issue #1024 fragmentation fix)."""
    eng = fake_qwen_runtime["engine"]
    # _ensure_base17_for_mint() checks real HF-cache weights presence before
    # ever touching _ensure_base17_loaded — stub it so this test doesn't
    # depend on ambient weights being installed on the box (CI has none).
    monkeypatch.setattr(main, "_qwen_base17_weights_present", lambda: True)
    eng.design_voice("v1", "A warm narrator.", "English", None, None)
    monkeypatch.setattr(
        eng, "_icl_instruct_synth",
        lambda items, text, instr, lang: (np.zeros(6000, "float32"), 24000),
    )
    import types as _types
    monkeypatch.setattr(
        eng, "_load_voice_prompt",
        lambda v: ([_types.SimpleNamespace(ref_code=None, ref_text="calib")], "English", False),
    )
    warm = type(eng._base)("1.7b")
    eng._base17 = warm
    monkeypatch.setattr(eng, "_ensure_base17_loaded", lambda device=None: None)  # already warm
    eng.mint_variant("v1", "v1__angry", "Angrily.", "English", None, None)
    eng.mint_variant("v1", "v1__sad", "Sadly.", "English", None, None)
    assert eng._base17 is warm               # same object across both mints — no reload churn
    assert eng._base17_in_flight.value == 0  # in-flight guard balanced after both mints


def test_idle_watchdog_frees_idle_base17(fake_qwen_runtime) -> None:
    """maybe_free_idle_base17 keeps the model warm within the idle window and
    frees it (reclaiming ~3.4 GB) once it idles past the TTL — mirrors the
    VoiceDesign idle watchdog."""
    eng = fake_qwen_runtime["engine"]
    eng._base17 = object()   # watchdog only inspects identity/flags, never calls the model
    assert eng._base17_in_flight.value == 0  # the InFlightCounter's own default
    eng._base17_last_used = time.monotonic()
    assert eng.maybe_free_idle_base17(600.0) is False   # still within the idle window → warm
    assert eng._base17 is not None
    eng._base17_last_used -= 1000.0                      # simulate the TTL elapsing
    assert eng.maybe_free_idle_base17(120.0) is True
    assert eng._base17 is None                           # transient 1.7B-Base freed


def test_idle_watchdog_does_not_free_base17_while_in_flight(fake_qwen_runtime) -> None:
    """maybe_free_idle_base17 must refuse to free the 1.7B-Base while a mint or
    1.7B synth is in flight (`_base17_in_flight.busy`), even past the TTL — the
    same race the VoiceDesign guard prevents."""
    eng = fake_qwen_runtime["engine"]
    eng._base17 = object()           # watchdog only inspects identity/flags, never calls the model
    eng._base17_last_used = 0.0      # ancient → past any ttl
    eng._base17_in_flight._n = 1
    assert eng.maybe_free_idle_base17(0.0) is False
    assert eng._base17 is not None   # NOT freed mid-forward
    eng._base17_in_flight._n = 0
    assert eng.maybe_free_idle_base17(0.0) is True
    assert eng._base17 is None       # freed once idle AND not in flight


def test_idle_watchdog_noop_when_no_base17_resident(fake_qwen_runtime) -> None:
    eng = fake_qwen_runtime["engine"]
    assert eng._base17 is None
    assert eng.maybe_free_idle_base17(0.0) is False  # nothing to free


def test_synthesize_frees_resident_design_model(fake_qwen_runtime) -> None:
    """A real synth = leaving design mode → the heavy VoiceDesign model is
    freed so it can't squeeze generation VRAM, while Base stays and audio still
    returns."""
    engine = fake_qwen_runtime["engine"]
    engine.design_voice("wren", "a curious teenage girl", "English", None)
    assert engine._design is not None

    res = engine.synthesize("qwen3-tts-0.6b", "wren", "Hello there.")
    assert engine._design is None      # freed on the first real synth
    assert engine._base is not None
    assert isinstance(res.pcm, bytes) and len(res.pcm) > 0


def test_consecutive_designs_reuse_warm_model(fake_qwen_runtime, monkeypatch) -> None:
    """Back-to-back designs within the idle window reuse the warm VoiceDesign
    model — loaded exactly once, not reloaded per design (the user's explicit
    'stop reloading' requirement)."""
    engine = fake_qwen_runtime["engine"]
    design_loads = {"n": 0}
    real_load = engine._load_qwen_model

    def counting_load(model_id):
        if model_id == engine.VOICEDESIGN_MODEL:
            design_loads["n"] += 1
        return real_load(model_id)

    monkeypatch.setattr(engine, "_load_qwen_model", counting_load)

    engine.design_voice("wren", "a curious teenage girl", "English", None)
    engine.design_voice("garrow", "a gravelly older man", "English", None)
    engine.design_voice("hart", "a bright teenage boy", "English", None)

    assert design_loads["n"] == 1      # one load, reused across all three
    assert engine._design is not None  # still warm (no synth, within TTL)


def _patch_from_pretrained(fake_qwen_runtime, monkeypatch) -> dict[str, Any]:
    """Replace the fake Qwen3TTSModel.from_pretrained with a recorder so a
    test can inspect the kwargs the loader passed. Returns the capture dict."""
    import qwen_tts  # the stubbed module from fake_qwen_runtime

    captured: dict[str, Any] = {}

    def recorder(model_id, **kwargs):
        captured["model_id"] = model_id
        captured["kwargs"] = kwargs
        return _FakeQwenModel(model_id)

    monkeypatch.setattr(qwen_tts.Qwen3TTSModel, "from_pretrained", recorder)
    return captured


def test_load_passes_sdpa_attn_by_default(fake_qwen_runtime, monkeypatch) -> None:
    """The loader requests attn_implementation=sdpa (PyTorch-native, the right
    default for the autoregressive decode loop) when QWEN_ATTN_IMPL is unset."""
    engine = fake_qwen_runtime["engine"]
    monkeypatch.delenv("QWEN_ATTN_IMPL", raising=False)
    captured = _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    engine._load_qwen_model(engine.BASE_MODEL)
    assert captured["kwargs"].get("attn_implementation") == "sdpa"
    # The loader must NOT pass device_map: device_map routes through accelerate's
    # dispatch_model, which leaves params on the meta device on this composite
    # model and then 500s moving them ("Cannot copy out of meta tensor"). We
    # load without it, then move the inner module.
    assert "device_map" not in captured["kwargs"]


def test_load_honours_qwen_attn_impl_env(fake_qwen_runtime, monkeypatch) -> None:
    """QWEN_ATTN_IMPL overrides the default — e.g. 'eager' to bench the slow
    baseline, or 'flash_attention_2' when a flash-attn wheel is installed."""
    engine = fake_qwen_runtime["engine"]
    monkeypatch.setenv("QWEN_ATTN_IMPL", "eager")
    captured = _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    engine._load_qwen_model(engine.BASE_MODEL)
    assert captured["kwargs"].get("attn_implementation") == "eager"


def test_load_falls_back_when_attn_kwarg_rejected(fake_qwen_runtime, monkeypatch) -> None:
    """A transformers/qwen_tts build that rejects attn_implementation must not
    harden into a load failure — retry without the kwarg and carry on."""
    engine = fake_qwen_runtime["engine"]
    import qwen_tts

    calls: list[dict[str, Any]] = []

    def picky(model_id, **kwargs):
        calls.append(kwargs)
        if "attn_implementation" in kwargs:
            raise ValueError("unexpected keyword argument 'attn_implementation'")
        return _FakeQwenModel(model_id)

    monkeypatch.setattr(qwen_tts.Qwen3TTSModel, "from_pretrained", picky)

    model = engine._load_qwen_model(engine.BASE_MODEL)
    assert model is not None
    assert len(calls) == 2  # first attempt + retry
    assert "attn_implementation" in calls[0]
    assert "attn_implementation" not in calls[1]
    # Neither attempt may use device_map (the meta-tensor 500 path) — the retry
    # only drops the attention knob.
    assert "device_map" not in calls[0]
    assert "device_map" not in calls[1]


# ── #6342 — load from the local snapshot folder when it is complete ───────

# Written out here, not read from main, so a file dropped from the loader's
# list turns a test red.
_SNAPSHOT_FILES = (
    "config.json",
    "generation_config.json",
    "merges.txt",
    "model.safetensors",
    "preprocessor_config.json",
    "tokenizer_config.json",
    "vocab.json",
    "speech_tokenizer/config.json",
    "speech_tokenizer/model.safetensors",
    "speech_tokenizer/preprocessor_config.json",
)


def _make_snapshot(hub: Path, model_id: str, missing: str | None = None) -> str:
    """Build a Hugging Face cache entry for `model_id` under `hub` and return
    its snapshot folder."""
    repo = hub / ("models--" + model_id.replace("/", "--"))
    (repo / "refs").mkdir(parents=True)
    (repo / "refs" / "main").write_text("abc123\n", encoding="utf-8")
    snapshot = repo / "snapshots" / "abc123"
    for name in _SNAPSHOT_FILES:
        if name == missing:
            continue
        path = snapshot / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x")
    return os.path.join(str(repo), "snapshots", "abc123")


def test_load_uses_local_snapshot_when_complete(
    fake_qwen_runtime, monkeypatch, tmp_path
) -> None:
    engine = fake_qwen_runtime["engine"]
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
    snapshot = _make_snapshot(tmp_path, engine.BASE_MODEL)
    captured = _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    engine._load_qwen_model(engine.BASE_MODEL)

    assert captured["model_id"] == snapshot


@pytest.mark.parametrize("missing", _SNAPSHOT_FILES)
def test_load_uses_model_name_when_a_snapshot_file_is_missing(
    fake_qwen_runtime, monkeypatch, tmp_path, missing
) -> None:
    engine = fake_qwen_runtime["engine"]
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
    _make_snapshot(tmp_path, engine.BASE_MODEL, missing=missing)
    captured = _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    engine._load_qwen_model(engine.BASE_MODEL)

    assert captured["model_id"] == engine.BASE_MODEL


@pytest.mark.parametrize("ref", [None, "gone"], ids=["no-cache", "dangling-ref"])
def test_load_uses_model_name_without_a_snapshot(
    fake_qwen_runtime, monkeypatch, tmp_path, ref
) -> None:
    engine = fake_qwen_runtime["engine"]
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
    if ref is not None:
        refs = tmp_path / ("models--" + engine.BASE_MODEL.replace("/", "--")) / "refs"
        refs.mkdir(parents=True)
        (refs / "main").write_text(ref, encoding="utf-8")
    captured = _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    engine._load_qwen_model(engine.BASE_MODEL)

    assert captured["model_id"] == engine.BASE_MODEL


def test_load_attn_retry_uses_local_snapshot_too(
    fake_qwen_runtime, monkeypatch, tmp_path
) -> None:
    engine = fake_qwen_runtime["engine"]
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
    snapshot = _make_snapshot(tmp_path, engine.BASE_MODEL)
    import qwen_tts

    seen: list[str] = []

    def picky(model_id, **kwargs):
        seen.append(model_id)
        if "attn_implementation" in kwargs:
            raise ValueError("unexpected keyword argument 'attn_implementation'")
        return _FakeQwenModel(model_id)

    monkeypatch.setattr(qwen_tts.Qwen3TTSModel, "from_pretrained", picky)

    engine._load_qwen_model(engine.BASE_MODEL)

    assert seen == [snapshot, snapshot]


def test_load_moves_inner_model_and_resyncs_device(fake_qwen_runtime, monkeypatch) -> None:
    """Regression (the meta-tensor /load crash): Qwen3TTSModel is a WRAPPER with
    no `.to()`, and passing device_map 500s with a meta-tensor
    NotImplementedError on this transformers/accelerate stack. So the loader
    must (a) never pass device_map, and (b) move the inner nn.Module (`model.model`) and resync
    `model.device` — NOT call `wrapper.to()` (which AttributeErrors on the real
    weights, and on _FakeQwenModel which deliberately omits `.to()`)."""
    engine = fake_qwen_runtime["engine"]
    captured = _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    model = engine._load_qwen_model(engine.BASE_MODEL)

    # No device_map ever.
    assert "device_map" not in captured["kwargs"]
    # The inner module was moved to the engine device; the wrapper's cached
    # device was resynced to match (so generate-time inputs land on the GPU).
    assert model.model.device == engine._device
    assert model.device == engine._device


def test_resolve_codec_device_cpu_default_means_no_move() -> None:
    assert main._resolve_codec_device("cpu", "cuda:0") is None
    assert main._resolve_codec_device("", "cuda:0") is None
    assert main._resolve_codec_device(None, "cuda:0") is None


def test_resolve_codec_device_auto_mirrors_model_device() -> None:
    assert main._resolve_codec_device("auto", "cuda:1") == "cuda:1"
    assert main._resolve_codec_device("AUTO", "mps") == "mps"


def test_resolve_codec_device_explicit_pin_passes_through() -> None:
    assert main._resolve_codec_device("cuda:1", "cuda:0") == "cuda:1"


def test_resolve_codec_device_explicit_pin_normalizes_case_and_whitespace() -> None:
    assert main._resolve_codec_device("CUDA:0", "cpu") == "cuda:0"
    assert main._resolve_codec_device(" cuda:1 ", "cpu") == "cuda:1"


def test_resolve_codec_device_auto_on_cpu_only_box_is_a_true_noop() -> None:
    assert main._resolve_codec_device("auto", "cpu") is None


def test_load_survives_invalid_codec_device_index(fake_qwen_runtime, monkeypatch) -> None:
    """An out-of-range QWEN_CODEC_DEVICE (e.g. cuda:5 on a 1-GPU box) must not
    kill the whole model load -- it's a secondary perf knob, not the main
    device pin. Degrades to leaving the codec on CPU with a logged warning."""
    engine = fake_qwen_runtime["engine"]
    monkeypatch.setenv("QWEN_CODEC_DEVICE", "cuda:5")
    engine._device = "cuda:0"
    import torch as fake_torch
    monkeypatch.setattr(fake_torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(fake_torch.cuda, "device_count", lambda: 1, raising=False)
    _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    model = engine._load_qwen_model(engine.BASE_MODEL)

    assert model is not None  # the load must succeed despite the bad codec pin
    codec_model = model.model.speech_tokenizer.model
    assert codec_model.to_calls == []  # codec never moved -- degraded to no-op


def test_load_moves_codec_to_device_when_configured(fake_qwen_runtime, monkeypatch) -> None:
    """QWEN_CODEC_DEVICE=cuda:0 moves speech_tokenizer.model to that device
    and resyncs the cached speech_tokenizer.device -- the codec's own
    .to(self.device) calls inside encode()/decode() then land on the right
    device."""
    engine = fake_qwen_runtime["engine"]
    monkeypatch.setenv("QWEN_CODEC_DEVICE", "cuda:0")
    engine._device = "cuda:0"
    _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    model = engine._load_qwen_model(engine.BASE_MODEL)

    codec_model = model.model.speech_tokenizer.model
    assert codec_model.device == "cuda:0"
    assert model.model.speech_tokenizer.device == "cuda:0"


def test_load_leaves_codec_on_cpu_by_default(fake_qwen_runtime, monkeypatch) -> None:
    """QWEN_CODEC_DEVICE unset (default 'cpu') never touches the codec --
    preserves today's behaviour exactly."""
    engine = fake_qwen_runtime["engine"]
    monkeypatch.delenv("QWEN_CODEC_DEVICE", raising=False)
    _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    model = engine._load_qwen_model(engine.BASE_MODEL)

    codec_model = model.model.speech_tokenizer.model
    assert codec_model.to_calls == []


def test_load_rolls_back_codec_on_oom(fake_qwen_runtime, monkeypatch) -> None:
    """A CUDA OOM partway through the codec move must roll the codec back
    to cpu -- not leave .model half-migrated. nn.Module.to() moves
    submodules in place and non-transactionally, so a naive except that
    only reset the cached .device attribute (without ALSO rolling .model
    back) would leave weights split across devices and break every
    subsequent decode()."""
    engine = fake_qwen_runtime["engine"]
    monkeypatch.setenv("QWEN_CODEC_DEVICE", "cuda:0")
    engine._device = "cuda:0"
    import qwen_tts

    failing_codec = _FakeCodecModel(fail_calls=frozenset({1}))  # move raises; rollback must succeed

    def recorder(model_id, **kwargs):
        fake_model = _FakeQwenModel(model_id)
        fake_model.model.speech_tokenizer = _FakeTokenizerStub(codec_model=failing_codec)
        return fake_model

    monkeypatch.setattr(qwen_tts.Qwen3TTSModel, "from_pretrained", recorder)

    model = engine._load_qwen_model(engine.BASE_MODEL)

    assert model is not None  # a RECOVERABLE codec OOM must not fail the whole load
    assert failing_codec.to_calls == ["cuda:0", "cpu"]  # move attempted, then rolled back
    assert failing_codec.device == "cpu"
    assert model.model.speech_tokenizer.device == "cpu"


def test_load_propagates_when_codec_rollback_also_fails(fake_qwen_runtime, monkeypatch) -> None:
    """If even the cpu rollback raises (e.g. a poisoned CUDA context), the
    exception must propagate to _load_qwen_model's outer handler rather
    than being swallowed -- a failed load is a clean, fully-visible
    failure, never a half-migrated model handed back to a caller."""
    engine = fake_qwen_runtime["engine"]
    monkeypatch.setenv("QWEN_CODEC_DEVICE", "cuda:0")
    engine._device = "cuda:0"
    import qwen_tts

    unrecoverable_codec = _FakeCodecModel(fail_calls=frozenset({1, 2}))  # move AND rollback raise

    def recorder(model_id, **kwargs):
        fake_model = _FakeQwenModel(model_id)
        fake_model.model.speech_tokenizer = _FakeTokenizerStub(codec_model=unrecoverable_codec)
        return fake_model

    monkeypatch.setattr(qwen_tts.Qwen3TTSModel, "from_pretrained", recorder)

    with pytest.raises(RuntimeError, match="CUDA out of memory"):
        engine._load_qwen_model(engine.BASE_MODEL)


# ── #6703 — a CPU codec without fast bfloat16 runs in float32 ─────────────
#
# These use real torch modules (skipped on CI's torch-less install); only the
# CPU-capability probe is faked, so both kinds of CPU are covered on any box.


def _torch_with_probe(
    torch: Any, *, built: bool = True, enabled: bool = True, bf16: Any = False, native: Any = True
) -> Any:
    """Real torch dtypes around a fake CPU probe. `bf16` is the answer of
    `_is_mkldnn_bf16_supported`, an exception to raise, or None for a build
    that does not register the op. `native` is the answer of
    `_is_avx512_bf16_supported`, or None for a torch without it."""

    def supported() -> bool:
        if isinstance(bf16, Exception):
            raise bf16
        return bf16

    ops = types.SimpleNamespace() if bf16 is None else types.SimpleNamespace(_is_mkldnn_bf16_supported=supported)
    cpu = types.SimpleNamespace()
    if native is not None:
        cpu._is_avx512_bf16_supported = lambda: native
    return types.SimpleNamespace(
        cpu=cpu,
        float32=torch.float32,
        bfloat16=torch.bfloat16,
        device=torch.device,
        backends=types.SimpleNamespace(
            mkldnn=types.SimpleNamespace(is_available=lambda: built, enabled=enabled)
        ),
        ops=types.SimpleNamespace(mkldnn=ops),
    )


def _real_codec_model(torch: Any, cls: Any = None) -> Any:
    """A wrapper shaped like Qwen3TTSModel around a tiny real bfloat16 codec."""

    class Codec(torch.nn.Module):
        def __init__(self) -> None:
            super().__init__()
            self.conv = torch.nn.Conv1d(4, 2, 3)
            self.register_buffer("codebook", torch.ones(4))
            self.register_buffer("usage", torch.zeros(4, dtype=torch.long))

    codec = (cls(Codec) if cls else Codec)().to(torch.bfloat16)
    st = types.SimpleNamespace(model=codec, device=torch.device("cpu"))
    return types.SimpleNamespace(model=types.SimpleNamespace(speech_tokenizer=st))


@pytest.mark.parametrize(
    "probe",
    [
        {"bf16": False},
        {"bf16": True, "built": False},
        {"bf16": True, "enabled": False},
        {"bf16": None},
        {"bf16": RuntimeError("probe failed")},
        {"bf16": True, "native": False},
        {"bf16": True, "native": None},
    ],
    ids=[
        "cpu-lacks-bf16",
        "no-onednn",
        "onednn-switched-off",
        "probe-missing",
        "probe-raises",
        "bf16-emulated-or-arm",
        "native-probe-missing",
    ],
)
def test_slow_bf16_cpu_codec_becomes_float32(probe: dict, caplog) -> None:
    torch = pytest.importorskip("torch")
    model = _real_codec_model(torch)
    codec = model.model.speech_tokenizer.model

    with caplog.at_level("INFO"):
        main._float32_codec_on_slow_bf16_cpu(model, _torch_with_probe(torch, **probe))

    assert {p.dtype for p in codec.parameters()} == {torch.float32}
    assert codec.codebook.dtype == torch.float32
    assert codec.usage.dtype == torch.long
    assert codec.conv(torch.zeros(1, 4, 8)).dtype == torch.float32
    assert [r for r in caplog.records if "float32" in r.getMessage() and r.levelname == "INFO"]


def test_fast_bf16_cpu_codec_is_left_alone(caplog) -> None:
    torch = pytest.importorskip("torch")
    model = _real_codec_model(torch)
    codec = model.model.speech_tokenizer.model

    with caplog.at_level("INFO"):
        main._float32_codec_on_slow_bf16_cpu(model, _torch_with_probe(torch, bf16=True))

    assert {p.dtype for p in codec.parameters()} == {torch.bfloat16}
    assert codec.codebook.dtype == torch.bfloat16
    assert not [r for r in caplog.records if "float32" in r.getMessage()]


@pytest.mark.parametrize("device", ["cuda", "mps"])
def test_gpu_codec_is_left_alone(device: str) -> None:
    """The device that counts is where the weights are: the wrapper's cached
    `.device` says cpu here, and is ignored."""
    torch = pytest.importorskip("torch")
    calls: list[Any] = []
    weight = types.SimpleNamespace(device=types.SimpleNamespace(type=device))
    codec = types.SimpleNamespace(
        parameters=lambda: iter([weight]), to=lambda *a, **k: calls.append((a, k))
    )
    st = types.SimpleNamespace(model=codec, device=torch.device("cpu"))
    model = types.SimpleNamespace(model=types.SimpleNamespace(speech_tokenizer=st))

    main._float32_codec_on_slow_bf16_cpu(model, _torch_with_probe(torch))

    assert calls == []


def test_no_codec_is_a_noop() -> None:
    torch = pytest.importorskip("torch")
    model = types.SimpleNamespace(model=types.SimpleNamespace())
    main._float32_codec_on_slow_bf16_cpu(model, _torch_with_probe(torch))


def test_codec_whose_move_was_rolled_back_becomes_float32() -> None:
    torch = pytest.importorskip("torch")

    def unmovable(base: Any) -> Any:
        class Unmovable(base):
            def to(self, *args: Any, **kwargs: Any) -> Any:
                if args and args[0] == "cuda:0":
                    raise RuntimeError("CUDA out of memory (fake OOM)")
                return super().to(*args, **kwargs)

        return Unmovable

    model = _real_codec_model(torch, unmovable)
    main._move_codec_to_device(model, "cuda:0", torch)
    main._float32_codec_on_slow_bf16_cpu(model, _torch_with_probe(torch))

    codec = model.model.speech_tokenizer.model
    assert {p.dtype for p in codec.parameters()} == {torch.float32}


def test_failed_float32_conversion_propagates() -> None:
    """nn.Module.to() is not transactional, so a half-converted codec must
    fail the load rather than be handed back."""
    torch = pytest.importorskip("torch")

    def failing(base: Any) -> Any:
        class Failing(base):
            def to(self, *args: Any, **kwargs: Any) -> Any:
                if kwargs.get("dtype") == torch.float32:
                    raise MemoryError("no memory for float32")
                return super().to(*args, **kwargs)

        return Failing

    model = _real_codec_model(torch, failing)

    with pytest.raises(MemoryError, match="float32"):
        main._float32_codec_on_slow_bf16_cpu(model, _torch_with_probe(torch))


@pytest.mark.parametrize("pin", [None, "cuda:0", "cuda:5"], ids=["default", "moved", "invalid-pin"])
@pytest.mark.parametrize("tier", ["BASE_MODEL", "BASE17_MODEL", "VOICEDESIGN_MODEL"])
def test_load_checks_the_codec_dtype_after_its_device_is_settled(
    fake_qwen_runtime, monkeypatch, pin, tier
) -> None:
    engine = fake_qwen_runtime["engine"]
    engine._device = "cuda:0"
    if pin is None:
        monkeypatch.delenv("QWEN_CODEC_DEVICE", raising=False)
    else:
        monkeypatch.setenv("QWEN_CODEC_DEVICE", pin)
    import torch as fake_torch
    monkeypatch.setattr(fake_torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(fake_torch.cuda, "device_count", lambda: 1, raising=False)
    _patch_from_pretrained(fake_qwen_runtime, monkeypatch)
    seen: list[Any] = []

    def spy(model: Any, torch_module: Any) -> None:
        seen.append((model, torch_module, list(model.model.speech_tokenizer.model.to_calls)))

    monkeypatch.setattr(main, "_float32_codec_on_slow_bf16_cpu", spy)

    model = engine._load_qwen_model(getattr(engine, tier))

    assert seen == [(model, fake_torch, ["cuda:0"] if pin == "cuda:0" else [])]


# ── #6703 — NNPACK is off for a CPU codec on a Mac ───────────────────────
#
# All fakes: the real torch flag is process-wide and is never touched here.


def _codec_on(device: str) -> Any:
    weight = types.SimpleNamespace(device=types.SimpleNamespace(type=device))
    codec = types.SimpleNamespace(parameters=lambda: iter([weight]))
    st = types.SimpleNamespace(model=codec)
    return types.SimpleNamespace(model=types.SimpleNamespace(speech_tokenizer=st))


def _torch_with_nnpack(calls: list[Any]) -> Any:
    nnpack = types.SimpleNamespace(set_flags=lambda *a: calls.append(a))
    return types.SimpleNamespace(backends=types.SimpleNamespace(nnpack=nnpack))


def test_mac_cpu_codec_turns_nnpack_off(monkeypatch, caplog) -> None:
    monkeypatch.setattr(main.sys, "platform", "darwin")
    calls: list[Any] = []

    with caplog.at_level("INFO"):
        main._disable_nnpack_for_mac_cpu_codec(_codec_on("cpu"), _torch_with_nnpack(calls))

    assert calls == [(False,)]
    assert [r for r in caplog.records if "NNPACK" in r.getMessage() and r.levelname == "INFO"]


@pytest.mark.parametrize(
    "platform, device", [("darwin", "mps"), ("win32", "cpu"), ("linux", "cpu")]
)
def test_nnpack_is_left_alone(monkeypatch, platform: str, device: str) -> None:
    monkeypatch.setattr(main.sys, "platform", platform)
    calls: list[Any] = []

    main._disable_nnpack_for_mac_cpu_codec(_codec_on(device), _torch_with_nnpack(calls))

    assert calls == []


@pytest.mark.parametrize("broken", ["missing", "raises"])
def test_nnpack_that_cannot_be_turned_off_does_not_fail_the_load(
    monkeypatch, caplog, broken: str
) -> None:
    monkeypatch.setattr(main.sys, "platform", "darwin")

    def set_flags(*args: Any) -> None:
        raise RuntimeError("no nnpack here")

    backends = types.SimpleNamespace()
    if broken == "raises":
        backends.nnpack = types.SimpleNamespace(set_flags=set_flags)

    with caplog.at_level("INFO"):
        main._disable_nnpack_for_mac_cpu_codec(
            _codec_on("cpu"), types.SimpleNamespace(backends=backends)
        )

    records = [r for r in caplog.records if "NNPACK" in r.getMessage()]
    assert [r.levelname for r in records] == ["WARNING"]


@pytest.mark.parametrize("tier", ["BASE_MODEL", "BASE17_MODEL", "VOICEDESIGN_MODEL"])
def test_load_checks_nnpack_after_the_codec_dtype(fake_qwen_runtime, monkeypatch, tier) -> None:
    engine = fake_qwen_runtime["engine"]
    _patch_from_pretrained(fake_qwen_runtime, monkeypatch)
    import torch as fake_torch
    seen: list[Any] = []
    monkeypatch.setattr(
        main, "_float32_codec_on_slow_bf16_cpu", lambda m, t: seen.append(("float32", m, t))
    )
    monkeypatch.setattr(
        main, "_disable_nnpack_for_mac_cpu_codec", lambda m, t: seen.append(("nnpack", m, t))
    )

    model = engine._load_qwen_model(getattr(engine, tier))

    assert seen == [("float32", model, fake_torch), ("nnpack", model, fake_torch)]


def test_read_int_env_parses_and_defaults(monkeypatch) -> None:
    monkeypatch.setenv("QWEN_CODEC_CHUNK_SIZE", "150")
    assert main._read_int_env("QWEN_CODEC_CHUNK_SIZE") == 150
    monkeypatch.delenv("QWEN_CODEC_CHUNK_SIZE", raising=False)
    assert main._read_int_env("QWEN_CODEC_CHUNK_SIZE") is None
    monkeypatch.setenv("QWEN_CODEC_CHUNK_SIZE", "not-a-number")
    assert main._read_int_env("QWEN_CODEC_CHUNK_SIZE") is None


def test_load_binds_chunk_size_when_configured(fake_qwen_runtime, monkeypatch) -> None:
    """QWEN_CODEC_CHUNK_SIZE/QWEN_CODEC_LEFT_CONTEXT_SIZE bind a
    functools.partial onto the resolved decoder's chunked_decode -- the
    ONLY way to make these configurable, since
    Qwen3TTSTokenizerV2Model.decode() calls chunked_decode() with no
    arguments (verified directly against the installed qwen_tts package
    during the design's adversarial review)."""
    engine = fake_qwen_runtime["engine"]
    monkeypatch.setenv("QWEN_CODEC_CHUNK_SIZE", "150")
    monkeypatch.setenv("QWEN_CODEC_LEFT_CONTEXT_SIZE", "10")
    _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    model = engine._load_qwen_model(engine.BASE_MODEL)

    decoder = model.model.speech_tokenizer.model.decoder
    result = decoder.chunked_decode(codes="fake-codes")
    assert result == {"chunk_size": 150, "left_context_size": 10}


def test_load_leaves_chunk_size_at_library_defaults_when_unset(fake_qwen_runtime, monkeypatch) -> None:
    """Knobs unset -> chunked_decode is left completely untouched (its own
    300/25 defaults apply, matching today's behaviour byte-for-byte)."""
    engine = fake_qwen_runtime["engine"]
    monkeypatch.delenv("QWEN_CODEC_CHUNK_SIZE", raising=False)
    monkeypatch.delenv("QWEN_CODEC_LEFT_CONTEXT_SIZE", raising=False)
    _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    model = engine._load_qwen_model(engine.BASE_MODEL)

    decoder = model.model.speech_tokenizer.model.decoder
    result = decoder.chunked_decode(codes="fake-codes")
    assert result == {"chunk_size": 300, "left_context_size": 25}


def test_load_floors_invalid_chunk_size_to_library_default(fake_qwen_runtime, monkeypatch) -> None:
    """A hand-edited env value can bypass the Advanced Settings API's min:1
    validation on QWEN_CODEC_CHUNK_SIZE -- a 0/negative value must fall back
    to the library default (300) rather than corrupting every chunked_decode
    call, mirroring _design_idle_ttl's floor-then-fallback-to-default idiom."""
    engine = fake_qwen_runtime["engine"]
    monkeypatch.setenv("QWEN_CODEC_CHUNK_SIZE", "0")
    monkeypatch.delenv("QWEN_CODEC_LEFT_CONTEXT_SIZE", raising=False)
    _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    model = engine._load_qwen_model(engine.BASE_MODEL)

    decoder = model.model.speech_tokenizer.model.decoder
    result = decoder.chunked_decode(codes="fake-codes")
    assert result == {"chunk_size": 300, "left_context_size": 25}


def test_load_floors_negative_left_context_size_to_library_default(fake_qwen_runtime, monkeypatch) -> None:
    """A negative QWEN_CODEC_LEFT_CONTEXT_SIZE must fall back to the library
    default (25) rather than being passed straight through."""
    engine = fake_qwen_runtime["engine"]
    monkeypatch.delenv("QWEN_CODEC_CHUNK_SIZE", raising=False)
    monkeypatch.setenv("QWEN_CODEC_LEFT_CONTEXT_SIZE", "-1")
    _patch_from_pretrained(fake_qwen_runtime, monkeypatch)

    model = engine._load_qwen_model(engine.BASE_MODEL)

    decoder = model.model.speech_tokenizer.model.decoder
    result = decoder.chunked_decode(codes="fake-codes")
    assert result == {"chunk_size": 300, "left_context_size": 25}


# ── QWEN_VOICES_DIR relocation + legacy migration (sidecar-qwen-voice-dir) ──

def test_voices_dir_resolves_from_env(monkeypatch, tmp_path) -> None:
    """QWEN_VOICES_DIR overrides the __file__-relative default. Pins that a
    fresh QwenEngine reads the env (the Node server points it at the
    per-workspace tree so restarts can't orphan designed voices)."""
    target = tmp_path / "ws" / "voices" / "qwen"
    monkeypatch.setenv("QWEN_VOICES_DIR", str(target))
    engine = main.QwenEngine()
    assert engine._voices_dir == str(target)


def test_voice_paths_ascii_id_is_byte_identical(monkeypatch, tmp_path) -> None:
    """Back-compat (plan 219): an already-ASCII voice_id maps to the exact same
    filename as before the non-Latin fix — no hash suffix, so every voice
    designed pre-219 is still found on disk."""
    monkeypatch.setenv("QWEN_VOICES_DIR", str(tmp_path))
    engine = main.QwenEngine()
    vid = "v_master-oduvan-qwen3-tts-0.6b-ab12cd"
    pt, js = engine._voice_paths(vid)
    assert os.path.basename(pt) == f"{vid}.pt"
    assert os.path.basename(js) == f"{vid}.json"


def test_voice_paths_non_latin_ids_do_not_collide(monkeypatch, tmp_path) -> None:
    """Plan 219: two distinct Cyrillic ids both flatten to underscores under the
    ASCII sanitiser, so the pre-219 code mapped them to the SAME .pt and one
    overwrote the other. A stable hash suffix of the original id makes the
    mapping injective again."""
    import re as _re

    monkeypatch.setenv("QWEN_VOICES_DIR", str(tmp_path))
    engine = main.QwenEngine()
    a, _ja = engine._voice_paths("анна")
    b, _jb = engine._voice_paths("мария")
    assert a != b  # was: both ".../____.pt"
    assert engine._voice_paths("анна")[0] == a  # deterministic across calls
    assert _re.search(r"-[0-9a-f]{8}\.pt$", os.path.basename(a))


def test_voices_dir_defaults_to_file_relative_when_env_unset(monkeypatch) -> None:
    """Back-compat: unset QWEN_VOICES_DIR keeps the legacy __file__-relative
    voices/qwen dir exactly as before."""
    monkeypatch.delenv("QWEN_VOICES_DIR", raising=False)
    engine = main.QwenEngine()
    expected = os.path.join(os.path.dirname(main.__file__), "voices", "qwen")
    assert engine._voices_dir == expected


def test_designed_voice_survives_restart_at_env_dir(monkeypatch, tmp_path) -> None:
    """Design a voice with QWEN_VOICES_DIR set, then simulate a sidecar
    restart (a brand-new engine instance with _base reset) and synthesize:
    the cached .pt is found at the env-pointed dir, no ENOENT."""
    # Stub qwen_tts + torch exactly like the fake_qwen_runtime fixture, but
    # construct the engine ourselves so __init__ reads QWEN_VOICES_DIR.
    fake_qwen = types.ModuleType("qwen_tts")
    fake_qwen.Qwen3TTSModel = _FakeQwenModel  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "qwen_tts", fake_qwen)
    # The real prompt class, imported earlier in this process, must not
    # show through the stub (#428).
    monkeypatch.setitem(sys.modules, "qwen_tts.inference.qwen3_tts_model", None)

    fake_torch = types.ModuleType("torch")
    _store: dict[str, Any] = {}

    def _save(obj: Any, path: str) -> None:
        _store[str(path)] = obj
        with open(path, "wb") as fh:
            fh.write(b"\x00")

    def _load(path: str, **kwargs: Any) -> Any:
        return _store.get(str(path), {"_prompt": True})

    fake_torch.save = _save  # type: ignore[attr-defined]
    fake_torch.load = _load  # type: ignore[attr-defined]
    fake_torch.bfloat16 = "bfloat16"  # type: ignore[attr-defined]
    fake_torch.device = lambda d: d  # type: ignore[attr-defined]
    fake_torch.cuda = types.SimpleNamespace(  # type: ignore[attr-defined]
        is_available=lambda: False, empty_cache=lambda: None
    )
    monkeypatch.setitem(sys.modules, "torch", fake_torch)

    voices_dir = tmp_path / "ws" / "voices" / "qwen"
    monkeypatch.setenv("QWEN_VOICES_DIR", str(voices_dir))

    # First boot: design + cache a voice.
    engine = main.QwenEngine()
    assert engine._voices_dir == str(voices_dir)
    engine.design_voice("marlow", "a charming, mischievous teenage boy", "English", None)
    assert (voices_dir / "marlow.pt").is_file()

    # Simulate a restart: a fresh engine (resident model gone) reading the
    # same env-pointed dir. Synthesis must find the cached embedding.
    restarted = main.QwenEngine()
    assert restarted._base is None
    res = restarted.synthesize("qwen3-tts-0.6b", "marlow", "Hi there.")
    assert isinstance(res.pcm, bytes) and len(res.pcm) > 0
    assert restarted._base is not None  # loaded on demand, found the .pt


def _real_legacy_voices_dir() -> str:
    """The actual, shared, __file__-relative legacy dir _migrate_legacy_voices
    resolves to when nothing overrides it — used ONLY as a before/after
    witness (#2030) that a test didn't write there, never as a fixture dir
    itself."""
    return os.path.join(os.path.dirname(main.__file__), "voices", "qwen")


def test_legacy_voices_migrated_to_env_dir(monkeypatch, tmp_path) -> None:
    """On init, if QWEN_VOICES_DIR relocates the cache and the legacy
    __file__-relative dir holds *.pt embeddings while the target is empty,
    the legacy files are moved (shutil.move) into the new dir.

    #2030: the legacy dir used to be seeded at the REAL, shared,
    __file__-relative `voices/qwen` next to main.py (`__init__` has no
    override seam for it, unlike `QWEN_VOICES_DIR` for the target dir) —
    two concurrent pytest runs against the same worktree raced on that one
    path. `_migrate_legacy_voices(legacy_dir)` itself already takes an
    explicit dir; the only unseamed part was `__init__`'s bare `__file__`
    lookup, which resolves against the module's globals — so patching
    `main.__file__` closes the seam with NO production change."""
    real_legacy_dir = _real_legacy_voices_dir()
    before = set(os.listdir(real_legacy_dir)) if os.path.isdir(real_legacy_dir) else None

    fake_module_dir = tmp_path / "fake_sidecar_root"
    fake_module_dir.mkdir()
    monkeypatch.setattr(main, "__file__", str(fake_module_dir / "main.py"))

    # Seed the (now tmp_path-scoped) legacy voices/qwen dir with one voice.
    legacy_dir = os.path.join(str(fake_module_dir), "voices", "qwen")
    os.makedirs(legacy_dir, exist_ok=True)
    legacy_pt = os.path.join(legacy_dir, "_migtest.pt")
    legacy_json = os.path.join(legacy_dir, "_migtest.json")
    with open(legacy_pt, "wb") as fh:
        fh.write(b"\x00")
    with open(legacy_json, "w", encoding="utf-8") as fh:
        fh.write('{"voiceId": "_migtest"}')

    target = tmp_path / "ws" / "voices" / "qwen"
    monkeypatch.setenv("QWEN_VOICES_DIR", str(target))
    main.QwenEngine()  # __init__ runs the migration

    # Moved into the new dir, removed from the legacy dir.
    assert (target / "_migtest.pt").is_file()
    assert (target / "_migtest.json").is_file()
    assert not os.path.exists(legacy_pt)
    assert not os.path.exists(legacy_json)

    # The REAL source-tree legacy dir was never touched by any of the above.
    after = set(os.listdir(real_legacy_dir)) if os.path.isdir(real_legacy_dir) else None
    assert before == after, "test wrote into the real source-tree legacy voices/qwen dir"


def test_legacy_migration_skipped_when_target_already_populated(monkeypatch, tmp_path) -> None:
    """Migration is a no-op when the target dir already holds a designed
    voice — never clobbers an existing workspace cache.

    #2030: same tmp_path-scoped legacy dir as the sibling test above —
    see its docstring for why."""
    real_legacy_dir = _real_legacy_voices_dir()
    before = set(os.listdir(real_legacy_dir)) if os.path.isdir(real_legacy_dir) else None

    fake_module_dir = tmp_path / "fake_sidecar_root"
    fake_module_dir.mkdir()
    monkeypatch.setattr(main, "__file__", str(fake_module_dir / "main.py"))

    legacy_dir = os.path.join(str(fake_module_dir), "voices", "qwen")
    os.makedirs(legacy_dir, exist_ok=True)
    legacy_pt = os.path.join(legacy_dir, "_migtest2.pt")
    with open(legacy_pt, "wb") as fh:
        fh.write(b"\x00")

    target = tmp_path / "ws" / "voices" / "qwen"
    target.mkdir(parents=True)
    (target / "existing.pt").write_bytes(b"\x00")
    monkeypatch.setenv("QWEN_VOICES_DIR", str(target))
    main.QwenEngine()

    # Target untouched; legacy file left in place (no merge).
    assert (target / "existing.pt").is_file()
    assert not (target / "_migtest2.pt").exists()
    assert os.path.exists(legacy_pt)

    after = set(os.listdir(real_legacy_dir)) if os.path.isdir(real_legacy_dir) else None
    assert before == after, "test wrote into the real source-tree legacy voices/qwen dir"


def test_import_missing_qwen_tts_raises_with_pip_hint(monkeypatch) -> None:
    """A missing qwen-tts-hf package surfaces the install command, not a bare
    ImportError."""
    # This test deliberately blocks only `qwen_tts` (not torch) to pin the
    # qwen_tts-specific error branch in `_load_qwen_model` — it needs the
    # real `torch` import ahead of that branch to succeed, or it exercises
    # the OTHER (torch-missing) branch instead and its assertions misfire.
    pytest.importorskip("torch")
    sys.modules.pop("qwen_tts", None)

    class _BlockFinder:
        def find_spec(self, name, *_a, **_k):
            if name == "qwen_tts":
                raise ImportError("simulated missing qwen-tts-hf")
            return None

    finder = _BlockFinder()
    sys.meta_path.insert(0, finder)
    try:
        engine = main.QwenEngine()
        with pytest.raises(RuntimeError) as excinfo:
            engine._load_qwen_model(engine.BASE_MODEL)
        assert "qwen-tts-hf" in str(excinfo.value)
        assert "pip install" in str(excinfo.value)
    finally:
        sys.meta_path.remove(finder)
        sys.modules.pop("qwen_tts", None)


# ── HTTP surface ─────────────────────────────────────────────────────────

def test_design_voice_route_returns_preview_pcm(fake_qwen_runtime) -> None:
    client = TestClient(main.app)
    resp = client.post(
        "/qwen/design-voice",
        json={"voiceId": "wren", "instruct": "a curious, earnest teenage girl"},
    )
    assert resp.status_code == 200
    assert resp.headers["X-Sample-Rate"] == "24000"
    assert len(resp.content) > 0


def test_design_voice_route_requires_voiceid_and_instruct(fake_qwen_runtime) -> None:
    client = TestClient(main.app)
    assert client.post("/qwen/design-voice", json={"instruct": "x"}).status_code == 400
    assert client.post("/qwen/design-voice", json={"voiceId": "x"}).status_code == 400


def test_design_voice_route_500_detail_never_empty(fake_qwen_runtime, monkeypatch) -> None:
    """A design failure must still surface a non-empty detail even when the
    exception has no message (some torch/CUDA errors raise empty). The body is
    a GENERIC constant ("Internal error.") — the exception text is logged
    server-side only (CodeQL py/stack-trace-exposure) — so the UI always has a
    non-blank reason and no server detail ever leaks."""
    engine = fake_qwen_runtime["engine"]

    class _Empty(Exception):
        def __str__(self) -> str:  # mimics a no-message exception
            return ""

    def boom(*_args, **_kwargs):
        raise _Empty()

    monkeypatch.setattr(engine, "design_voice", boom)
    client = TestClient(main.app)
    resp = client.post("/qwen/design-voice", json={"voiceId": "x", "instruct": "y"})
    assert resp.status_code == 500
    assert resp.json()["detail"], "500 detail must never be empty"


def test_synthesize_route_routes_qwen(fake_qwen_runtime) -> None:
    client = TestClient(main.app)
    client.post(
        "/qwen/design-voice",
        json={"voiceId": "brann", "instruct": "a calm, kind teenage boy"},
    )
    resp = client.post(
        "/synthesize",
        json={"engine": "qwen", "model": "qwen3-tts-0.6b", "voice": "brann", "text": "Hi."},
    )
    assert resp.status_code == 200
    assert resp.headers["X-Sample-Rate"] == "24000"
    assert len(resp.content) > 0


def test_synthesize_route_409s_on_undesigned_qwen_voice(fake_qwen_runtime) -> None:
    # #1063 — a voice/variant with no cached .pt is a bad-input condition, not an
    # engine fault: surface a clear, actionable 409 (was an opaque 500). Mirrors
    # the /qwen/mint-variant handler so the UI can say "design this voice first".
    client = TestClient(main.app)
    resp = client.post(
        "/synthesize",
        json={"engine": "qwen", "model": "qwen3-tts-0.6b", "voice": "ghost", "text": "Hi."},
    )
    assert resp.status_code == 409
    body = resp.json()
    assert body["code"] == "voice_not_designed"
    assert "designed" in body["detail"].lower()
    # The actionable message must NOT leak the absolute on-disk path.
    assert ".pt" not in body["detail"] and ":\\" not in body["detail"]


# ── load / unload ─────────────────────────────────────────────────────────

def test_unload_is_idempotent(fake_qwen_runtime) -> None:
    engine = fake_qwen_runtime["engine"]
    engine.unload()  # no model — no-op
    engine._ensure_base_loaded()
    assert engine._base is not None
    engine.unload()
    assert engine._base is None
    engine.unload()  # again — still fine


# ── 1.7B-Base loader (fs-55) ──────────────────────────────────────────────

def test_ensure_base17_loaded_uses_base17_model(fake_qwen_runtime) -> None:
    """_ensure_base17_loaded() populates _base17 with the 1.7B-Base model,
    leaving _base (0.6B) untouched."""
    engine = fake_qwen_runtime["engine"]
    assert engine._base17 is None
    engine._ensure_base17_loaded()
    assert engine._base17 is not None
    assert engine._base is None  # did not load the 0.6B-Base


def test_ensure_base17_loaded_is_idempotent(fake_qwen_runtime) -> None:
    """A second call to _ensure_base17_loaded() is a no-op (single-flight)."""
    engine = fake_qwen_runtime["engine"]
    load_calls: list[str] = []
    real_load = engine._load_qwen_model

    def tracking_load(model_id: str) -> Any:
        load_calls.append(model_id)
        return real_load(model_id)

    engine._load_qwen_model = tracking_load
    engine._ensure_base17_loaded()
    engine._ensure_base17_loaded()  # second call — must not reload
    assert load_calls.count(engine.BASE17_MODEL) == 1


def test_unload_base17_clears_base17(fake_qwen_runtime) -> None:
    """unload_base17() sets _base17 to None without touching _base."""
    engine = fake_qwen_runtime["engine"]
    engine._ensure_base_loaded()
    engine._ensure_base17_loaded()
    assert engine._base is not None
    assert engine._base17 is not None
    engine.unload_base17()
    assert engine._base17 is None
    assert engine._base is not None  # 0.6B-Base still resident


def test_health_exposes_qwen_base17_loaded_field() -> None:
    """/health carries qwen_base17_loaded (False on a cold engine)."""
    client = TestClient(main.app)
    body = client.get("/health").json()
    assert "qwen_base17_loaded" in body
    assert body["qwen_base17_loaded"] is False


# weights-gated loader test — only runs when the real qwen_tts + CUDA are present
from conftest import _qwen_weights_present

@pytest.mark.skipif(not _qwen_weights_present(), reason="weights absent")
def test_ensure_base17_loads_a_base_checkpoint() -> None:
    """On a GPU box with weights: loads the real 1.7B-Base model,
    confirms _base17 is populated, then unloads cleanly."""
    eng = main.ENGINES["qwen"]
    assert isinstance(eng, main.QwenEngine)
    eng._ensure_base17_loaded()
    assert eng._base17 is not None
    assert getattr(eng._base17.model, "tts_model_type", None) == "base"
    eng.unload_base17()
    assert eng._base17 is None


# ── Task 2 (fs-55): raw-generate ICL+instruct synth helper ───────────────

def test_icl_instruct_synth_passes_instruct_and_clone(fake_qwen_runtime) -> None:
    """_icl_instruct_synth() calls model.generate() with instruct_ids,
    voice_clone_prompt, and ref_ids all populated, and returns a (wav, sr)
    pair with the sidecar's native 24 kHz sample rate.

    The test item carries ref_code=None so the ICL trim branch (torch.cat) is
    skipped — that path requires real tensor ops and is covered by Task 0's
    on-box instruct_smoke.py runner. Without ref_code the trim is a no-op and
    the full generate+decode path still exercises every other branch."""
    engine = fake_qwen_runtime["engine"]
    # Provision a fresh fake 1.7B-Base wrapper (same class as the 0.6B fake).
    engine._base17 = _FakeQwenModel("1.7b")

    # A minimal prompt item: ref_code=None skips the decode-trim, ref_text
    # supplies the text tokenised into ref_ids.
    item = types.SimpleNamespace(ref_code=None, ref_text="calib")

    wav, sr = engine._icl_instruct_synth([item], "Hello.", "Delivered angrily.", "English")

    kw = engine._base17.model.last_generate
    assert "instruct_ids" in kw and kw["instruct_ids"] is not None
    assert "voice_clone_prompt" in kw
    assert "ref_ids" in kw
    assert sr == 24000
    assert isinstance(wav, np.ndarray)


# ── Task 3 (fs-55): cosine_distance pure-math helper ─────────────────────

def test_cosine_distance_pure() -> None:
    """cosine_distance is a pure numpy function — no weights, no model.
    Identical vectors → 0.0 (self-distance); orthogonal vectors → 1.0."""
    from main import cosine_distance

    v = np.array([1.0, 0.0], np.float32)
    assert cosine_distance(v, v) == pytest.approx(0.0, abs=1e-6)
    assert cosine_distance(v, np.array([0.0, 1.0], np.float32)) == pytest.approx(
        1.0, abs=1e-6
    )


# ── Task 2 (fs-55): qwen-tts-hf version-pin guard ────────────────────────────

def test_qwen_tts_pinned_for_raw_bypass() -> None:
    """The raw model.generate() bypass depends on qwen_tts 0.1.x internal
    method signatures (_build_assistant_text, _prompt_items_to_voice_clone_prompt,
    etc.) that a major bump could break silently. Pin to 0.1.x and fail loudly
    so a future upgrade is a conscious decision with re-verification (fs-55)."""
    # This reads the REAL installed qwen-tts-hf package's own distribution
    # metadata — qwen-tts-hf itself (not just torch) is absent from the lean
    # CI venv (it lives in the vendor overlay, pulling torch/transformers).
    # M4 (#2146 review): because of that, this importorskip means the pin can
    # now NEVER run in CI (server/tts-sidecar/requirements/nvidia-cuda.txt and
    # amd-rocm.txt, where a qwen-tts-hf bump would actually land, are not
    # installed in CI's lean venv either) — a green CI run is not evidence
    # this pin held. Not a regression from this PR: CI previously ran no
    # sidecar tests at all. Re-verify by running this suite against the full
    # vendor overlay before bumping qwen-tts-hf.
    pytest.importorskip("qwen_tts")
    from importlib.metadata import version

    assert version("qwen-tts-hf") == "0.1.1.post1", (
        "re-verify raw generate() branches before moving the qwen-tts-hf pin (fs-55)"
    )


# ── Task 4 (fs-55): anchored emotion-variant minting ─────────────────────

def test_mint_variant_anchors_to_base_and_marks_json(fake_qwen_runtime, monkeypatch) -> None:
    """mint_variant() chains: load-1.7B → decode ref_code → ICL re-derive →
    instruct-synth → 0.6B distil → write .pt + .json, and KEEPS the 1.7B-Base
    warm afterwards (issue #1024: per-mint unload/reload reloaded the ~3.4 GB
    1.7B-Base ~60× across a full-library re-mint and fragmented the Windows CUDA
    allocator → OOM mid-run; it now stays warm and is freed by the idle watchdog).

    The JSON manifest must carry `anchoredTo`, `mintMethod`, and `voiceUuid`
    so the Node side can distinguish anchored variants from independent designs.
    """
    eng = fake_qwen_runtime["engine"]
    vdir = fake_qwen_runtime["dir"]
    # _ensure_base17_for_mint() checks real HF-cache weights presence before
    # ever touching _ensure_base17_loaded — stub it so this test doesn't
    # depend on ambient weights being installed on the box (CI has none).
    monkeypatch.setattr(main, "_qwen_base17_weights_present", lambda: True)
    # base voice exists on disk (design it via the fake path)
    eng.design_voice("v1", "A warm narrator.", "English", None, None)
    calls: list[str] = []
    monkeypatch.setattr(eng, "_ensure_base17_loaded", lambda device=None: calls.append("load17"))
    monkeypatch.setattr(
        eng,
        "_icl_instruct_synth",
        lambda items, text, instr, lang: (
            calls.append("instruct_synth"),
            (np.zeros(6000, "float32"), 24000),
        )[1],
    )
    # The shared fake's create_voice_clone_prompt now returns a faithful
    # list-of-ref_code-bearing-items shape (#1951), so this override is no
    # longer needed to avoid an AttributeError on `base_item.ref_code` — it's
    # kept to isolate this test from design_voice's own prompt-caching
    # internals and to pin ref_code=None (skips the fake decode-trim cleanly).
    import types as _types
    monkeypatch.setattr(
        eng,
        "_load_voice_prompt",
        lambda v: ([_types.SimpleNamespace(ref_code=None, ref_text="calib")], "English", False),
    )
    # base17 wrapper needed for decode + ICL re-derive (has speech_tokenizer via Task 2's fake)
    eng._base17 = type(eng._base)("1.7b")
    eng.mint_variant("v1", "v1__angry", "Delivered angrily.", "English", None, "uuid-1")
    assert "instruct_synth" in calls   # the 1.7B work ran …
    assert eng._base17 is not None     # … and the model stays WARM (no per-mint unload, #1024)
    assert eng._base17_in_flight.value == 0  # the in-flight guard balanced (claim entered/exited)
    import json as _json
    meta = _json.load(open(os.path.join(vdir, "v1__angry.json"), encoding="utf-8"))
    assert meta["anchoredTo"] == "v1" and meta["mintMethod"] == "anchored-icl-instruct"
    assert meta["voiceUuid"] == "uuid-1"


def _content_keyed_torch_load(monkeypatch) -> None:
    """Make the fake torch.load return a prompt whose `ref_code` is the .pt
    file's own bytes, so a test can tell WHICH file on disk a prompt came from
    (the shared fake returns one sentinel for every path)."""
    def _load(path: str, **_kw: Any) -> Any:
        with open(path, "rb") as fh:
            code = fh.read().decode("ascii")
        return [types.SimpleNamespace(ref_code=code, ref_text="calib")]

    monkeypatch.setattr(sys.modules["torch"], "load", _load)


def _replace_on_disk(pt_path: str, content: bytes) -> None:
    """Swap a new .pt into place the way the Node server lands a staged base
    redesign (`moveStaged` — a rename over the old file), behind the sidecar's
    back: nothing evicts the sidecar's in-memory cache."""
    staging = pt_path + ".staged"
    with open(staging, "wb") as fh:
        fh.write(content)
    os.replace(staging, pt_path)


def test_mint_variant_anchors_on_the_base_on_disk_not_a_stale_cache(
    fake_qwen_runtime, monkeypatch
) -> None:
    """#4040 — a base redesign the server lands by renaming a staged .pt over
    the base (and stamping the base's new `rev`) evicts the sidecar's cached
    base prompt only afterwards, best-effort. A variant minted in that gap (or
    after a failed evict) used the OLD cached embedding while the server
    recorded it against the NEW rev, so it read as current. The anchor must
    come from the base .pt currently on disk."""
    eng = fake_qwen_runtime["engine"]
    vdir = fake_qwen_runtime["dir"]
    monkeypatch.setattr(main, "_qwen_base17_weights_present", lambda: True)
    monkeypatch.setattr(eng, "_ensure_base17_loaded", lambda device=None: None)
    monkeypatch.setattr(
        eng, "_icl_instruct_synth",
        lambda items, text, instr, lang: (np.zeros(6000, "float32"), 24000),
    )
    _content_keyed_torch_load(monkeypatch)
    os.makedirs(vdir, exist_ok=True)
    base_pt, _ = eng._voice_paths("v1")
    with open(base_pt, "wb") as fh:
        fh.write(b"OLD")
    eng._load_voice_prompt("v1")  # a render warmed the cache with the old base

    _replace_on_disk(base_pt, b"NEW")

    eng._base = _FakeQwenModel("0.6b")
    eng._base17 = _FakeQwenModel("1.7b")
    decoded: list[Any] = []
    monkeypatch.setattr(
        eng._base17.model.speech_tokenizer, "decode",
        lambda codes: (decoded.append(codes[0]["audio_codes"]), ([np.zeros(6000, "float32")], 24000))[1],
    )
    eng.mint_variant("v1", "v1__angry", "Delivered angrily.", "English", None, None)
    assert decoded == ["NEW"]


def test_cached_voice_prompt_is_reloaded_when_the_pt_changes_on_disk(
    fake_qwen_runtime, monkeypatch
) -> None:
    """The same staleness on the ordinary render path: a voice whose .pt was
    replaced on disk without an evict must not keep rendering from the old
    cached embedding — while an unchanged .pt is still a cache hit."""
    eng = fake_qwen_runtime["engine"]
    vdir = fake_qwen_runtime["dir"]
    _content_keyed_torch_load(monkeypatch)
    os.makedirs(vdir, exist_ok=True)
    pt, _ = eng._voice_paths("v1")
    with open(pt, "wb") as fh:
        fh.write(b"OLD")
    first, _lang, hit = eng._load_voice_prompt("v1")
    assert first[0].ref_code == "OLD" and hit is False
    _again, _lang, hit = eng._load_voice_prompt("v1")
    assert hit is True  # unchanged file: still served from the cache

    _replace_on_disk(pt, b"NEW")  # a rename: a different file
    renamed, _lang, hit = eng._load_voice_prompt("v1")
    assert renamed[0].ref_code == "NEW" and hit is False

    with open(pt, "wb") as fh:  # an in-place rewrite of the same file
        fh.write(b"NEWER")
    rewritten, _lang, hit = eng._load_voice_prompt("v1")
    assert rewritten[0].ref_code == "NEWER" and hit is False


def test_cached_voice_prompt_is_reloaded_after_a_same_size_in_place_rewrite(
    fake_qwen_runtime, monkeypatch
) -> None:
    """#4040 — an in-place rewrite keeps the file id, and a same-length one
    keeps the size too, so only the mtime tells it apart: it must reload."""
    eng = fake_qwen_runtime["engine"]
    vdir = fake_qwen_runtime["dir"]
    _content_keyed_torch_load(monkeypatch)
    os.makedirs(vdir, exist_ok=True)
    pt, _ = eng._voice_paths("v1")
    with open(pt, "wb") as fh:
        fh.write(b"AAAA")
    first, _lang, hit = eng._load_voice_prompt("v1")
    assert first[0].ref_code == "AAAA" and hit is False
    before = os.stat(pt)

    with open(pt, "r+b") as fh:  # same file, same byte length, new content
        fh.write(b"BBBB")
    os.utime(pt, ns=(before.st_atime_ns, before.st_mtime_ns + 1_000_000_000))
    after = os.stat(pt)
    assert (after.st_ino, after.st_size) == (before.st_ino, before.st_size)

    rewritten, _lang, hit = eng._load_voice_prompt("v1")
    assert rewritten[0].ref_code == "BBBB" and hit is False


def test_cached_voice_prompt_for_a_deleted_pt_is_not_served(fake_qwen_runtime, monkeypatch) -> None:
    """A cached prompt whose .pt is gone from disk fails like an undesigned
    voice rather than rendering the deleted voice from memory."""
    eng = fake_qwen_runtime["engine"]
    vdir = fake_qwen_runtime["dir"]
    _content_keyed_torch_load(monkeypatch)
    os.makedirs(vdir, exist_ok=True)
    pt, _ = eng._voice_paths("v1")
    with open(pt, "wb") as fh:
        fh.write(b"OLD")
    eng._load_voice_prompt("v1")
    os.remove(pt)
    with pytest.raises(main.VoiceNotDesignedError):
        eng._load_voice_prompt("v1")


def test_mint_variant_raises_when_base_absent(fake_qwen_runtime) -> None:
    """mint_variant() raises VoiceNotDesignedError when the base .pt is absent."""
    eng = fake_qwen_runtime["engine"]
    with pytest.raises(main.VoiceNotDesignedError):
        eng.mint_variant("nope", "nope__sad", "Delivered sadly.", "English", None, None)


# weights-gated identity regression (calibration owed on the GPU box)
from conftest import _qwen_weights_present

@pytest.mark.skipif(not _qwen_weights_present(), reason="weights absent")
def test_minted_variant_holds_base_identity() -> None:
    """0.6B-tier anchored-variant identity golden (#1099 scope): on a GPU box,
    a minted emotion variant rendered through the **0.6B Base** shares speaker
    identity with its base (cosine distance < 0.30 — threshold calibrated in
    Task 4 Step 6). This is the variant path the 0.6B Fast tier uses; the 1.7B
    Quality tier delivers emotion live via instruct (no variants) and is covered
    by tests/golden/test_instruct_golden.py, not here."""
    eng = main.ENGINES["qwen"]
    assert isinstance(eng, main.QwenEngine)
    eng.design_voice("rv1", "A warm mid-30s British female narrator.", "English", None, None)
    eng.mint_variant("rv1", "rv1__angry", "Delivered angrily, with raised intensity and edge.", "English", None, None)
    base, lang, _ = eng._load_voice_prompt("rv1")
    var, _, _ = eng._load_voice_prompt("rv1__angry")
    bw, bsr = eng._base.generate_voice_clone(text=["Stop right there."], language=[lang], voice_clone_prompt=base)
    vw, vsr = eng._base.generate_voice_clone(text=["Stop right there."], language=[lang], voice_clone_prompt=var)
    try:
        assert eng.speaker_distance(bw[0], bsr, vw[0], vsr) < 0.30  # threshold calibrated in Step 6
    finally:
        # mint_variant now keeps the 1.7B-Base WARM (issue #1024) — no per-mint
        # unload, and no idle watchdog runs under pytest. Free it explicitly so
        # this real-weights test leaves the GPU clean for the next one (restores
        # the pre-#1024 cross-test VRAM hygiene the old per-mint unload gave).
        eng.unload_base17()


# ── Task 5 (fs-55): POST /qwen/mint-variant HTTP surface ─────────────────

def _fake_mint_variant(fake_qwen_runtime, monkeypatch):
    """Patch QwenEngine.mint_variant on the global engine so the route tests
    never touch the real model path. Returns the engine."""
    engine = fake_qwen_runtime["engine"]
    import types as _types

    def _stub_mint(base_voice_id, variant_voice_id, emotion_instruct, language, calibration_text, voice_uuid=None, report_progress=None):
        from main import SynthResult
        return SynthResult(pcm=b"\x00" * 48000, sample_rate=24000)

    monkeypatch.setattr(engine, "mint_variant", _stub_mint)
    return engine


def test_mint_variant_route_returns_preview_pcm(fake_qwen_runtime, monkeypatch) -> None:
    """Happy-path: valid body → 200 with PCM content + X-Sample-Rate header."""
    engine = fake_qwen_runtime["engine"]
    # Design the base voice so the route can find it (or bypass via stub).
    engine.design_voice("v1", "A warm narrator.", "English", None)
    _fake_mint_variant(fake_qwen_runtime, monkeypatch)

    client = TestClient(main.app)
    resp = client.post(
        "/qwen/mint-variant",
        json={
            "baseVoiceId": "v1",
            "variantVoiceId": "v1__angry",
            "emotionInstruct": "Delivered angrily, with raised intensity.",
        },
    )
    assert resp.status_code == 200
    assert resp.headers["X-Sample-Rate"] == "24000"
    assert len(resp.content) > 0


def test_mint_variant_route_400_missing_base_voice_id(fake_qwen_runtime, monkeypatch) -> None:
    """Missing baseVoiceId → 400."""
    _fake_mint_variant(fake_qwen_runtime, monkeypatch)
    client = TestClient(main.app)
    resp = client.post(
        "/qwen/mint-variant",
        json={"variantVoiceId": "v1__angry", "emotionInstruct": "angrily"},
    )
    assert resp.status_code == 400


def test_mint_variant_route_400_missing_variant_voice_id(fake_qwen_runtime, monkeypatch) -> None:
    """Missing variantVoiceId → 400."""
    _fake_mint_variant(fake_qwen_runtime, monkeypatch)
    client = TestClient(main.app)
    resp = client.post(
        "/qwen/mint-variant",
        json={"baseVoiceId": "v1", "emotionInstruct": "angrily"},
    )
    assert resp.status_code == 400


def test_mint_variant_route_400_missing_emotion_instruct(fake_qwen_runtime, monkeypatch) -> None:
    """Missing emotionInstruct → 400."""
    _fake_mint_variant(fake_qwen_runtime, monkeypatch)
    client = TestClient(main.app)
    resp = client.post(
        "/qwen/mint-variant",
        json={"baseVoiceId": "v1", "variantVoiceId": "v1__angry"},
    )
    assert resp.status_code == 400


def test_mint_variant_route_409_base_absent(fake_qwen_runtime) -> None:
    """VoiceNotDesignedError from mint_variant → 409 (base voice not designed)."""
    client = TestClient(main.app)
    # No base voice designed → real mint_variant raises VoiceNotDesignedError.
    resp = client.post(
        "/qwen/mint-variant",
        json={
            "baseVoiceId": "no-such-base",
            "variantVoiceId": "no-such-base__sad",
            "emotionInstruct": "Delivered sadly.",
        },
    )
    assert resp.status_code == 409
    body = resp.json()
    assert "designed" in body["detail"].lower()
    # CodeQL py/stack-trace-exposure #167 — the actionable message must NOT
    # leak the absolute on-disk .pt path (mirrors the /synthesize 409 check).
    assert ".pt" not in body["detail"] and ":\\" not in body["detail"]


# ── Task 9 (fs-55): synthesize() routes model='1.7b' through 1.7B-Base ──────

def test_synth_17b_calls_ensure_base17_and_derives_native_prompt(
    fake_qwen_runtime, monkeypatch
) -> None:
    """synthesize('1.7b', voice, text) must:
      1. call _ensure_base17_loaded (loads the 1.7B-Base model),
      2. derive a native 1.7B prompt via create_voice_clone_prompt on first call
         and write it to <voice>__1.7b.pt,
      3. REUSE the cached <voice>__1.7b.pt on the second call (no re-derive),
      4. synth via _base17.generate_voice_clone (NOT _base).
    """
    import types as _types

    eng = fake_qwen_runtime["engine"]
    vdir = fake_qwen_runtime["dir"]
    os.makedirs(str(vdir), exist_ok=True)

    # Design the base voice so _load_voice_prompt can find it.
    eng.design_voice("tara", "A warm British narrator.", "English", None)

    # Provide a ref_code-bearing item from _load_voice_prompt so _load_voice_prompt_17b
    # can access base_item.ref_code. The shared fake's create_voice_clone_prompt is
    # now faithful (list of ref_code-bearing items, #1951), so this isn't needed to
    # avoid an AttributeError — kept for the same isolation reason as mint_variant's test.
    monkeypatch.setattr(
        eng,
        "_load_voice_prompt",
        lambda v: (
            [_types.SimpleNamespace(ref_code=None, ref_text="calib")],
            "English",
            False,
        ),
    )

    # Attach a fresh 1.7B-Base fake (same class; has speech_tokenizer + create_voice_clone_prompt).
    eng._base17 = type(eng._base)("1.7b")

    ensure17_calls: list[str] = []
    real_ensure17 = eng._ensure_base17_loaded
    monkeypatch.setattr(
        eng,
        "_ensure_base17_loaded",
        lambda device=None: (ensure17_calls.append("called"), real_ensure17())[1],
    )

    # Reset counters after design_voice (which may call _base.generate_voice_clone
    # for the audition preview — we only want to track the synthesize() call).
    if eng._base is not None:
        eng._base.clone_calls.clear()

    # ── First call: cache MISS — should derive and write <voice>__1.7b.pt ─────
    prompt_calls_before = len(eng._base17.prompt_calls)
    res1 = eng.synthesize("1.7b", "tara", "Hello, world.")

    assert len(ensure17_calls) >= 1, "_ensure_base17_loaded not called"
    # The 1.7B native cache file must exist.
    pt_17b = os.path.join(str(vdir), "tara__1.7b.pt")
    assert os.path.isfile(pt_17b), f"<voice>__1.7b.pt not written ({pt_17b})"
    # create_voice_clone_prompt was called on _base17 (derive step).
    prompt_calls_after_first = len(eng._base17.prompt_calls)
    assert prompt_calls_after_first > prompt_calls_before, (
        "1.7B prompt not derived on first call"
    )
    # Synth used _base17, not _base.
    assert len(eng._base17.clone_calls) == 1
    assert eng._base is None or len(eng._base.clone_calls) == 0, (
        "0.6B _base.generate_voice_clone should NOT be called on model='1.7b'"
    )
    assert isinstance(res1.pcm, bytes) and len(res1.pcm) > 0

    # ── Second call: cache HIT — must NOT call create_voice_clone_prompt again ──
    prompt_calls_before_second = len(eng._base17.prompt_calls)
    res2 = eng.synthesize("1.7b", "tara", "Second sentence.")
    prompt_calls_after_second = len(eng._base17.prompt_calls)

    assert prompt_calls_after_second == prompt_calls_before_second, (
        "create_voice_clone_prompt called again on cache HIT — re-derive not expected"
    )
    assert len(eng._base17.clone_calls) == 2, "Second synth should still call generate_voice_clone"
    assert isinstance(res2.pcm, bytes) and len(res2.pcm) > 0


def test_synth_17b_reuses_disk_cached_prompt_after_restart(
    fake_qwen_runtime, monkeypatch
) -> None:
    """A sidecar restart wipes the in-memory _prompt_cache, but the on-disk
    <voice>__1.7b.pt written by a prior process must still be honoured.
    synthesize('1.7b') must NOT re-derive via create_voice_clone_prompt when
    the .pt file already exists on disk (side-11: every restart was forcing a
    full GPU re-derivation for every 1.7B voice touched again, ballooning
    memory — a chapter with several speakers right after a restart could
    trigger back-to-back recycles)."""
    import types as _types

    eng = fake_qwen_runtime["engine"]
    vdir = fake_qwen_runtime["dir"]
    os.makedirs(str(vdir), exist_ok=True)

    eng.design_voice("nadia", "A calm narrator.", "English", None)
    monkeypatch.setattr(
        eng,
        "_load_voice_prompt",
        lambda v: (
            [_types.SimpleNamespace(ref_code=None, ref_text="calib")],
            "English",
            False,
        ),
    )
    eng._base17 = type(eng._base)("1.7b")

    # First call: cache MISS — derives and writes nadia__1.7b.pt to disk.
    eng.synthesize("1.7b", "nadia", "First line.")
    pt_17b = os.path.join(str(vdir), "nadia__1.7b.pt")
    assert os.path.isfile(pt_17b)

    # Simulate a sidecar restart: fresh process → empty in-memory prompt
    # cache, but the .pt file from the prior process is still on disk.
    eng._prompt_cache.pop("nadia__1.7b", None)

    prompt_calls_before = len(eng._base17.prompt_calls)
    res = eng.synthesize("1.7b", "nadia", "Second line, after restart.")
    prompt_calls_after = len(eng._base17.prompt_calls)

    assert prompt_calls_after == prompt_calls_before, (
        "create_voice_clone_prompt was called again after a simulated restart — "
        "the on-disk nadia__1.7b.pt should have been loaded instead of re-derived"
    )
    assert isinstance(res.pcm, bytes) and len(res.pcm) > 0


def _setup_17b_base_from_disk(eng, monkeypatch, voice_id: str, content: bytes) -> str:
    """#4040 — design `voice_id`, overwrite its base .pt with `content` (the
    fake torch.save writes the same marker byte for every voice, so distinct
    bytes stand in for distinct embeddings), and make the 0.6B prompt carry the
    base file's bytes as `ref_text` — so each 1.7B derive records, in
    `_base17.prompt_calls`, which base it was derived from. Returns base_pt."""
    import types as _types

    eng.design_voice(voice_id, "A calm narrator.", "English", None)
    base_pt, _json = eng._voice_paths(voice_id)
    with open(base_pt, "wb") as fh:
        fh.write(content)

    def _base_from_disk(v):
        with open(eng._voice_paths(v)[0], "rb") as fh:
            data = fh.read()
        return ([_types.SimpleNamespace(ref_code=None, ref_text=data.decode())], "English", False)

    monkeypatch.setattr(eng, "_load_voice_prompt", _base_from_disk)
    eng._base17 = type(eng._base)("1.7b")
    return base_pt


def _land_redesign(base_pt: str, content: bytes) -> None:
    """The Node server's moveStaged: a staged .pt renamed over the base, no
    sidecar evict (it is best-effort and here it never ran)."""
    staged = base_pt + ".staged"
    with open(staged, "wb") as fh:
        fh.write(content)
    os.replace(staged, base_pt)


def test_synth_17b_rederives_from_current_base_after_redesign(fake_qwen_runtime, monkeypatch) -> None:
    """#4040 — a base replaced on disk with no evict must not keep serving the
    1.7B prompt derived from the OLD base from memory; an unchanged base must
    keep the cached prompt (no re-derive)."""
    eng = fake_qwen_runtime["engine"]
    base_pt = _setup_17b_base_from_disk(eng, monkeypatch, "lena", b"OLD")

    eng.synthesize("1.7b", "lena", "First line.")
    assert [c[1] for c in eng._base17.prompt_calls] == ["OLD"]

    # Control: same base on disk -> in-memory hit, no re-derive.
    eng.synthesize("1.7b", "lena", "Second line.")
    assert len(eng._base17.prompt_calls) == 1, "unchanged base must reuse the cached 1.7B prompt"

    _land_redesign(base_pt, b"NEW")
    eng.synthesize("1.7b", "lena", "Third line.")
    assert [c[1] for c in eng._base17.prompt_calls] == ["OLD", "NEW"], (
        "the 1.7B prompt must be re-derived from the redesigned base"
    )

    eng.synthesize("1.7b", "lena", "Fourth line.")
    assert len(eng._base17.prompt_calls) == 2, "the re-derived prompt must then be reused"


def test_synth_17b_unchanged_base_hits_without_rehash_or_reload(fake_qwen_runtime, monkeypatch) -> None:
    """#4040 — the 1.7B in-memory hit is decided by the base's file sig alone:
    with the base unchanged, repeated renders must neither re-hash the base nor
    torch.load the `__1.7b.pt` — after a derive, and after a disk load (the
    post-restart path). Without the recorded sig every Quality render pays both."""
    eng = fake_qwen_runtime["engine"]
    _setup_17b_base_from_disk(eng, monkeypatch, "iris", b"OLD")
    pt_17b, _json = eng._voice_paths("iris__1.7b")

    hashes: list[str] = []
    real_sha = main._file_sha256
    monkeypatch.setattr(main, "_file_sha256", lambda p: (hashes.append(p), real_sha(p))[1])
    loads: list[str] = []
    torch_module = sys.modules["torch"]
    real_load = torch_module.load
    monkeypatch.setattr(
        torch_module, "load", lambda p, **kw: (loads.append(str(p)), real_load(p, **kw))[1]
    )

    eng.synthesize("1.7b", "iris", "First line.")  # derive
    hashes.clear()
    loads.clear()
    eng.synthesize("1.7b", "iris", "Second line.")
    eng.synthesize("1.7b", "iris", "Third line.")
    assert hashes == [] and pt_17b not in loads, "a hit after a derive must not re-hash or reload"

    eng._prompt_cache.clear()  # simulated restart: in-memory state gone, disk kept
    eng._prompt17_base.clear()
    eng.synthesize("1.7b", "iris", "After restart.")  # disk load
    assert loads.count(pt_17b) == 1
    hashes.clear()
    loads.clear()
    eng.synthesize("1.7b", "iris", "Again.")
    eng.synthesize("1.7b", "iris", "And again.")
    assert hashes == [] and pt_17b not in loads, "a hit after a disk load must not re-hash or reload"
    assert len(eng._base17.prompt_calls) == 1


def test_synth_17b_stale_disk_prompt_not_reused_after_restart(fake_qwen_runtime, monkeypatch) -> None:
    """#4040 — a `__1.7b.pt` derived from the OLD base that survived on disk
    (the evict failed) must be re-derived after a restart, not loaded."""
    eng = fake_qwen_runtime["engine"]
    base_pt = _setup_17b_base_from_disk(eng, monkeypatch, "mira", b"OLD")
    eng.synthesize("1.7b", "mira", "First line.")
    pt_17b, _json = eng._voice_paths("mira__1.7b")
    assert os.path.isfile(pt_17b)

    _land_redesign(base_pt, b"NEW")
    eng._prompt_cache.clear()  # simulated restart: in-memory state gone, disk kept

    eng.synthesize("1.7b", "mira", "After restart.")
    assert [c[1] for c in eng._base17.prompt_calls] == ["OLD", "NEW"], (
        "a stale on-disk 1.7B prompt must not be reused after the base changed"
    )


def test_synth_17b_copied_matching_pair_is_not_rederived(fake_qwen_runtime, monkeypatch) -> None:
    """#4040 control — the series mint COPIES the base family (base .pt and its
    `__1.7b.pt`) to a new key. The copy has a new file id and path, but the
    same base content, so its derived prompt is still current: no re-derive."""
    import shutil

    eng = fake_qwen_runtime["engine"]
    _setup_17b_base_from_disk(eng, monkeypatch, "olga", b"OLD")
    eng.synthesize("1.7b", "olga", "First line.")
    assert len(eng._base17.prompt_calls) == 1

    torch_module = sys.modules["torch"]
    src_base, src_json = eng._voice_paths("olga")
    dst_base, dst_json = eng._voice_paths("olga-copy")
    shutil.copyfile(src_base, dst_base)
    shutil.copyfile(src_json, dst_json)
    src_17b, _ = eng._voice_paths("olga__1.7b")
    dst_17b, _ = eng._voice_paths("olga-copy__1.7b")
    torch_module.save(torch_module.load(src_17b), dst_17b)  # copyFile, via the fake store

    eng.synthesize("1.7b", "olga-copy", "Copied line.")
    assert len(eng._base17.prompt_calls) == 1, "a copied matching pair must reuse its 1.7B prompt"


def test_synth_17b_legacy_disk_prompt_without_base_record_is_rederived(
    fake_qwen_runtime, monkeypatch
) -> None:
    """#4040 — a `__1.7b.pt` written before the base was recorded alongside it
    cannot be proven current, so it is re-derived once (then reused)."""
    eng = fake_qwen_runtime["engine"]
    _setup_17b_base_from_disk(eng, monkeypatch, "nora", b"OLD")
    pt_17b, _json = eng._voice_paths("nora__1.7b")
    with open(pt_17b, "wb") as fh:  # a bare prompt, the pre-#4040 file shape
        pickle.dump([{"legacy": True}], fh)

    eng.synthesize("1.7b", "nora", "A line.")
    assert [c[1] for c in eng._base17.prompt_calls] == ["OLD"]
    eng._prompt_cache.clear()
    eng.synthesize("1.7b", "nora", "After restart.")
    assert len(eng._base17.prompt_calls) == 1


def _seed_stale_17b_disk_cache(eng, vdir: str, voice_id: str) -> str:
    """Simulate a 1.7B-native prompt already derived+persisted for `voice_id`
    by an earlier call — both the on-disk .pt and (to mimic the common case
    of evicting a same-process cache) the in-memory entry. Returns pt_path."""
    cache_key = f"{voice_id}__1.7b"
    pt_path, _json_path = eng._voice_paths(cache_key)
    os.makedirs(vdir, exist_ok=True)
    with open(pt_path, "wb") as fh:
        fh.write(b"\x00")
    eng._prompt_cache[cache_key] = ({"_prompt": True, "stale": True}, "English")
    return pt_path


def test_redesign_evicts_stale_1_7b_disk_cache(fake_qwen_runtime) -> None:
    """Re-designing a voiceId must drop BOTH the in-memory AND on-disk 1.7B
    native prompt — not just the 0.6B one — so a chapter rendered at the
    1.7B tier after a re-design can't silently keep the OLD voice's timbre
    via the on-disk .pt read path added for side-11."""
    eng = fake_qwen_runtime["engine"]
    vdir = str(fake_qwen_runtime["dir"])
    eng.design_voice("hart", "a witty teenage boy", "English", None)
    pt_path = _seed_stale_17b_disk_cache(eng, vdir, "hart")

    eng.design_voice("hart", "now a gruff old sailor", "English", None)

    assert "hart__1.7b" not in eng._prompt_cache
    assert not os.path.isfile(pt_path), "stale 1.7B .pt must be deleted on re-design"


def test_mint_variant_remint_evicts_stale_1_7b_disk_cache(fake_qwen_runtime, monkeypatch) -> None:
    """Re-minting a variant voiceId must drop its stale 1.7B native prompt too
    — mint_variant only wrote/evicted the 0.6B-style key before this fix."""
    import types as _types

    eng = fake_qwen_runtime["engine"]
    vdir = str(fake_qwen_runtime["dir"])
    # _ensure_base17_for_mint() checks real HF-cache weights presence before
    # ever touching _ensure_base17_loaded — stub it so this test doesn't
    # depend on ambient weights being installed on the box (CI has none).
    monkeypatch.setattr(main, "_qwen_base17_weights_present", lambda: True)
    eng.design_voice("v1", "A warm narrator.", "English", None)
    monkeypatch.setattr(
        eng,
        "_load_voice_prompt",
        lambda v: ([_types.SimpleNamespace(ref_code=None, ref_text="calib")], "English", False),
    )
    eng._base17 = type(eng._base)("1.7b")
    eng.mint_variant("v1", "v1__angry", "Delivered angrily.", "English", None, None)
    pt_path = _seed_stale_17b_disk_cache(eng, vdir, "v1__angry")

    eng.mint_variant("v1", "v1__angry", "Delivered even angrier.", "English", None, None)

    assert "v1__angry__1.7b" not in eng._prompt_cache
    assert not os.path.isfile(pt_path), "stale 1.7B .pt must be deleted on re-mint"


def test_evict_voice_route_evicts_1_7b_disk_cache(fake_qwen_runtime) -> None:
    """POST /qwen/evict-voice must drop the 1.7B native prompt alongside the
    0.6B one — the server's voice-design 'promote' step calls this expecting
    a full evict, not just the base embedding."""
    eng = fake_qwen_runtime["engine"]
    vdir = str(fake_qwen_runtime["dir"])
    eng.design_voice("wren", "a curious teenage girl", "English", None)
    pt_path = _seed_stale_17b_disk_cache(eng, vdir, "wren")

    client = TestClient(main.app)
    resp = client.post("/qwen/evict-voice", json={"voiceId": "wren"})

    assert resp.status_code == 200
    assert "wren__1.7b" not in eng._prompt_cache
    assert not os.path.isfile(pt_path), "stale 1.7B .pt must be deleted by /qwen/evict-voice"


def test_synth_17b_derive_writes_pt_atomically(fake_qwen_runtime, monkeypatch) -> None:
    """The freshly-derived <voice>__1.7b.pt is written via temp-file +
    os.replace, not a direct torch.save onto the final path — so a concurrent
    _load_voice_prompt_17b call for the same cold-cache voice (two sibling
    chapters rendering at once) can never observe a torn/partial file."""
    import types as _types

    eng = fake_qwen_runtime["engine"]
    vdir = str(fake_qwen_runtime["dir"])
    os.makedirs(vdir, exist_ok=True)
    eng.design_voice("priya", "A steady narrator.", "English", None)
    monkeypatch.setattr(
        eng,
        "_load_voice_prompt",
        lambda v: ([_types.SimpleNamespace(ref_code=None, ref_text="calib")], "English", False),
    )
    eng._base17 = type(eng._base)("1.7b")

    eng.synthesize("1.7b", "priya", "First line.")

    pt_path = os.path.join(vdir, "priya__1.7b.pt")
    assert os.path.isfile(pt_path)
    leftovers = [
        f for f in os.listdir(vdir)
        if f.startswith("priya__1.7b.pt.") and f.endswith(".tmp")
    ]
    assert leftovers == [], f"atomic write left a temp file behind: {leftovers}"


def test_synth_17b_reraises_and_cleans_up_tmp_file_on_save_failure(
    fake_qwen_runtime, monkeypatch
) -> None:
    """If torch.save (or the rename) fails mid-derivation, the mkstemp temp
    file must be cleaned up rather than left behind forever, and the original
    exception must still propagate (not swallowed)."""
    import types as _types

    eng = fake_qwen_runtime["engine"]
    vdir = str(fake_qwen_runtime["dir"])
    os.makedirs(vdir, exist_ok=True)
    eng.design_voice("omar", "A firm coach.", "English", None)
    monkeypatch.setattr(
        eng,
        "_load_voice_prompt",
        lambda v: ([_types.SimpleNamespace(ref_code=None, ref_text="calib")], "English", False),
    )
    eng._base17 = type(eng._base)("1.7b")

    torch_module = sys.modules["torch"]
    monkeypatch.setattr(
        torch_module, "save", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("disk full"))
    )

    with pytest.raises(RuntimeError, match="disk full"):
        eng.synthesize("1.7b", "omar", "A line.")

    leftovers = [
        f for f in os.listdir(vdir)
        if f.startswith("omar__1.7b.pt.") and f.endswith(".tmp")
    ]
    assert leftovers == [], f"failed save left a temp file behind: {leftovers}"


def test_synth_17b_disk_hit_falls_through_to_rederive_on_concurrent_eviction(
    fake_qwen_runtime, monkeypatch
) -> None:
    """A redesign / mint-variant / /qwen/evict-voice racing between the
    isfile() check and the torch.load() on the disk-cache-hit fast path must
    NOT surface as a synth failure — it's a benign race (the file existed a
    moment ago, then got evicted); the correct behaviour is to fall through
    and re-derive fresh, not raise."""
    import types as _types

    eng = fake_qwen_runtime["engine"]
    vdir = str(fake_qwen_runtime["dir"])
    eng.design_voice("nadia", "A calm narrator.", "English", None)
    _seed_stale_17b_disk_cache(eng, vdir, "nadia")
    eng._prompt_cache.pop("nadia__1.7b", None)  # force the disk-read branch, not the memory hit

    monkeypatch.setattr(
        eng,
        "_load_voice_prompt",
        lambda v: ([_types.SimpleNamespace(ref_code=None, ref_text="calib")], "English", False),
    )
    eng._base17 = type(eng._base)("1.7b")

    torch_module = sys.modules["torch"]
    real_load = torch_module.load
    calls: list[str] = []

    def _load_once_missing(path, **kwargs):
        calls.append(path)
        if len(calls) == 1:
            raise FileNotFoundError(path)
        return real_load(path, **kwargs)

    monkeypatch.setattr(torch_module, "load", _load_once_missing)

    res = eng.synthesize("1.7b", "nadia", "A line.")

    assert isinstance(res.pcm, bytes) and len(res.pcm) > 0
    assert len(eng._base17.prompt_calls) == 1, "must have re-derived after the FileNotFoundError race"


def test_synth_17b_does_not_call_ensure_base_loaded(fake_qwen_runtime, monkeypatch) -> None:
    """synthesize('1.7b') must NOT call _ensure_base_loaded (the 0.6B loader).
    Only _ensure_base17_loaded should be called — the 0.6B path is unchanged."""
    import types as _types

    eng = fake_qwen_runtime["engine"]
    vdir = fake_qwen_runtime["dir"]
    os.makedirs(str(vdir), exist_ok=True)

    eng.design_voice("kira", "A teen girl.", "English", None)
    # Clear any state from design_voice before the real assertion.
    eng._design = None

    eng._base17 = type(eng._base)("1.7b")

    ensure_base_calls: list[str] = []
    real_ensure_base = eng._ensure_base_loaded
    monkeypatch.setattr(
        eng,
        "_ensure_base_loaded",
        lambda: (ensure_base_calls.append("called"), real_ensure_base())[1],
    )

    monkeypatch.setattr(
        eng,
        "_load_voice_prompt",
        lambda v: (
            [_types.SimpleNamespace(ref_code=None, ref_text="calib")],
            "English",
            False,
        ),
    )

    res = eng.synthesize("1.7b", "kira", "Test sentence.")
    assert isinstance(res.pcm, bytes) and len(res.pcm) > 0
    assert ensure_base_calls == [], (
        "_ensure_base_loaded (0.6B loader) must NOT be called when model='1.7b'"
    )


def test_synth_17b_unloads_design_model_before_synth(fake_qwen_runtime, monkeypatch) -> None:
    """When _design is resident, synthesize('1.7b') must call unload_design()
    BEFORE acquiring _synth_lock (mirrors the 0.6B path invariant)."""
    import types as _types

    eng = fake_qwen_runtime["engine"]
    vdir = fake_qwen_runtime["dir"]
    os.makedirs(str(vdir), exist_ok=True)

    eng.design_voice("zara", "A mature narrator.", "English", None)

    # Manually set _design to a non-None sentinel to simulate a resident design.
    eng._design = _FakeQwenModel("design")

    monkeypatch.setattr(
        eng,
        "_load_voice_prompt",
        lambda v: (
            [_types.SimpleNamespace(ref_code=None, ref_text="calib")],
            "English",
            False,
        ),
    )
    eng._base17 = type(eng._base)("1.7b")

    unload_called: list[bool] = []
    real_unload = eng.unload_design
    monkeypatch.setattr(eng, "unload_design", lambda: (unload_called.append(True), real_unload())[1])

    eng.synthesize("1.7b", "zara", "Hello.")
    assert unload_called, "unload_design() not called when _design was resident"


# weights-gated 1.7B synth integration test
@pytest.mark.skipif(not _qwen_weights_present(), reason="weights absent")
def test_synth_17b_on_gpu_produces_audio_and_writes_cache() -> None:
    """On a GPU box with weights: synthesize('1.7b', voice, text) produces PCM
    audio and writes the <voice>__1.7b.pt native cache file."""
    eng = main.ENGINES["qwen"]
    assert isinstance(eng, main.QwenEngine)

    # Design the base voice first (required for the 1.7B prompt derivation).
    eng.design_voice("cw_gpu_17b", "A warm mid-30s British female narrator.", "English", None, None)

    # Synthesise one sentence via the 1.7B path.
    result = eng.synthesize("1.7b", "cw_gpu_17b", "The coalfall commission was underway.")
    assert isinstance(result.pcm, bytes) and len(result.pcm) > 0

    # The 1.7B native cache file must have been written.
    pt_17b, _ = eng._voice_paths("cw_gpu_17b__1.7b")
    assert os.path.isfile(pt_17b), f"<voice>__1.7b.pt not found at {pt_17b}"


def test_base17_weights_present_true_when_blob_exists(tmp_path, monkeypatch):
    import main
    repo = tmp_path / ("models--" + main.QwenEngine.BASE17_MODEL.replace("/", "--"))
    snap = repo / "snapshots" / "abc"
    snap.mkdir(parents=True)
    (snap / "model.safetensors").write_bytes(b"x")
    monkeypatch.setattr(main, "_qwen_hub_cache_dir", lambda: str(tmp_path))
    assert main._qwen_base17_weights_present() is True


def test_base17_weights_present_false_when_absent(tmp_path, monkeypatch):
    import main
    monkeypatch.setattr(main, "_qwen_hub_cache_dir", lambda: str(tmp_path))
    assert main._qwen_base17_weights_present() is False


# ── Task 2 (srv-52): _ensure_base17_for_mint + /qwen/mint-variant 503/500 ──


def test_ensure_base17_for_mint_not_installed(fake_qwen_runtime, monkeypatch):
    import main
    eng = fake_qwen_runtime["engine"]
    monkeypatch.setattr(main, "_qwen_base17_weights_present", lambda: False)
    with pytest.raises(main.Base17UnavailableError) as ei:
        eng._ensure_base17_for_mint()
    assert ei.value.reason == "not-installed"


def test_ensure_base17_for_mint_corrupt_on_nonoom(fake_qwen_runtime, monkeypatch):
    import main
    eng = fake_qwen_runtime["engine"]
    monkeypatch.setattr(main, "_qwen_base17_weights_present", lambda: True)
    def boom(device=None): raise RuntimeError("bad safetensors header")
    monkeypatch.setattr(eng, "_ensure_base17_loaded", boom)
    with pytest.raises(main.Base17UnavailableError) as ei:
        eng._ensure_base17_for_mint()
    assert ei.value.reason == "corrupt"


def test_ensure_base17_for_mint_reraises_oom(fake_qwen_runtime, monkeypatch):
    import main
    eng = fake_qwen_runtime["engine"]
    monkeypatch.setattr(main, "_qwen_base17_weights_present", lambda: True)
    def oom(device=None): raise RuntimeError("CUDA out of memory: tried to allocate 2 GiB")
    monkeypatch.setattr(eng, "_ensure_base17_loaded", oom)
    with pytest.raises(RuntimeError) as ei:   # NOT Base17UnavailableError
        eng._ensure_base17_for_mint()
    assert "out of memory" in str(ei.value).lower()
    assert not isinstance(ei.value, main.Base17UnavailableError)


def test_mint_variant_route_503_not_installed(fake_qwen_runtime, monkeypatch):
    """base voice exists; base17 weights absent → 503 with code=base17-unavailable."""
    import main
    eng = fake_qwen_runtime["engine"]
    # Design the base voice so the 409 path isn't hit.
    eng.design_voice("v1", "A warm narrator.", "English", None)
    monkeypatch.setattr(main, "_qwen_base17_weights_present", lambda: False)
    client = TestClient(main.app)
    r = client.post("/qwen/mint-variant", json={
        "baseVoiceId": "v1",
        "variantVoiceId": "v1__angry",
        "emotionInstruct": "Delivered angrily.",
    })
    assert r.status_code == 503
    body = r.json()
    assert body["code"] == "base17-unavailable"
    assert body["reason"] == "not-installed"
    # CodeQL py/stack-trace-exposure #168 — detail is built from the
    # controlled `reason` enum, not a raw str(exception).
    assert body["detail"] == "Qwen 1.7B-Base unavailable (not-installed)."


def test_mint_variant_route_503_poisoned_on_oom(fake_qwen_runtime, monkeypatch):
    """OOM during base17 load → classified 503/gpu_poisoned (triggers the
    sidecar's supervised restart), NOT the base17-unavailable 503 fallback
    signal — an OOM must never be silently treated as 'model missing/
    corrupt, fall back to design-voice'. Updated by the cast-design-job-
    hardening fix (docs/superpowers/specs/2026-07-11-cast-design-job-
    hardening-design.md §4.1): this route previously swallowed OOM into a
    generic, unclassified 500 (this test used to assert exactly that); it
    now participates in the same CUDA-poison-detection/restart mechanism
    /transcribe, /embed, and /qwen/design-voice already use."""
    import main
    eng = fake_qwen_runtime["engine"]
    monkeypatch.setattr(main, "_mark_cuda_poisoned", lambda reason: None)
    # Design the base voice so the 409 path isn't hit.
    eng.design_voice("v1", "A warm narrator.", "English", None)
    monkeypatch.setattr(main, "_qwen_base17_weights_present", lambda: True)
    def oom(device=None): raise RuntimeError("CUDA out of memory")
    monkeypatch.setattr(eng, "_ensure_base17_loaded", oom)
    client = TestClient(main.app)
    r = client.post("/qwen/mint-variant", json={
        "baseVoiceId": "v1",
        "variantVoiceId": "v1__angry",
        "emotionInstruct": "Delivered angrily.",
    })
    assert r.status_code == 503
    body = r.json()
    assert body["code"] == "gpu_poisoned"
    assert body["code"] != "base17-unavailable"  # NOT a fallback signal


def test_mint_variant_route_500_on_postload_failure_not_corrupt(fake_qwen_runtime, monkeypatch):
    """H3 narrow-catch: base17 LOAD succeeds but a post-load step raises a
    non-OOM exception (e.g. speech_tokenizer.decode failure) → generic 500
    with NO `code` field in the body. This pins that the Base17UnavailableError
    catch (→ 503 base17-unavailable) does NOT over-broaden to swallow failures
    that happen AFTER the load phase — the corrupt classification only covers
    the _ensure_base17_loaded() call itself, not the downstream mint work."""
    import main
    import types as _types
    eng = fake_qwen_runtime["engine"]
    # Design the base voice so the 409 path isn't hit.
    eng.design_voice("v1", "A warm narrator.", "English", None)
    # Make _ensure_base17_for_mint succeed: weights present + load is a no-op.
    monkeypatch.setattr(main, "_qwen_base17_weights_present", lambda: True)
    monkeypatch.setattr(eng, "_ensure_base17_loaded", lambda device=None: None)
    # Provision a fake _base17 with a speech_tokenizer whose decode() raises.
    fake_b17 = _FakeQwenModel("1.7b")
    fake_b17.model.speech_tokenizer = _types.SimpleNamespace(
        decode=lambda codes: (_ for _ in ()).throw(RuntimeError("decode boom"))
    )
    eng._base17 = fake_b17
    # Stub _load_voice_prompt to hand back a ref_code-bearing item (avoids
    # AttributeError on base_item.ref_code, which the dict-returning fake lacks).
    monkeypatch.setattr(
        eng,
        "_load_voice_prompt",
        lambda v: ([_types.SimpleNamespace(ref_code=None, ref_text="calib")], "English", False),
    )
    client = TestClient(main.app)
    r = client.post("/qwen/mint-variant", json={
        "baseVoiceId": "v1",
        "variantVoiceId": "v1__angry",
        "emotionInstruct": "Delivered angrily.",
    })
    assert r.status_code == 500
    body = r.json()
    assert "code" not in body, (
        "post-load failure must NOT produce a base17-unavailable code "
        f"(got body={body!r})"
    )


# ── Task 3 (srv-52): design-voice provenance fields ──────────────────────

def test_design_voice_writes_fallback_provenance(fake_qwen_runtime, tmp_path):
    import json, os
    eng = fake_qwen_runtime["engine"]
    eng.design_voice(
        "qwen-x__angry", "a warm narrator", "english", "Hello.", None,
        mint_method="design-voice-fallback",
        fallback_for={"baseVoiceId": "qwen-x", "emotion": "angry"},
    )
    _pt, jpath = eng._voice_paths("qwen-x__angry")
    meta = json.loads(open(jpath, encoding="utf-8").read())
    assert meta["mintMethod"] == "design-voice-fallback"
    assert meta["fallbackFor"] == {"baseVoiceId": "qwen-x", "emotion": "angry"}


def test_design_voice_manifest_unchanged_without_provenance(fake_qwen_runtime):
    import json
    eng = fake_qwen_runtime["engine"]
    eng.design_voice("qwen-y", "a warm narrator", "english", "Hello.", None)
    _pt, jpath = eng._voice_paths("qwen-y")
    meta = json.loads(open(jpath, encoding="utf-8").read())
    assert "mintMethod" not in meta and "fallbackFor" not in meta


# ── #1951 / plan 275: the caller's `language` overrides the manifest's ──────
#
# `QwenEngine.synthesize` has always ACCEPTED a `language` argument and never
# read it — the language came solely from `_load_voice_prompt`'s manifest word.
# A cloned voice's manifest always says "English" (its derive never sent
# X-Language), so a clone rendered every book in every language as English.
#
# The contract: if the caller supplied a language, use it; otherwise fall back
# to the manifest's. The sidecar never learns what a clone is — the PRESENCE of
# the argument is the whole signal, decided in Node.
#
# In a chapter this path only renders the TITLE beat (sentences go through
# /synthesize-batch — see test_batch_synthesis.py), but the title must not be
# left speaking English while the body is German.


def _spy_clone_language(monkeypatch, model) -> list:
    """Record the `language=` kwarg of every generate_voice_clone call."""
    seen: list = []
    real = model.generate_voice_clone

    def _spy(text, language, voice_clone_prompt, max_new_tokens=None):
        seen.append(language)
        return real(
            text=text, language=language, voice_clone_prompt=voice_clone_prompt,
            max_new_tokens=max_new_tokens,
        )

    monkeypatch.setattr(model, "generate_voice_clone", _spy)
    return seen


def test_synthesize_0_6b_honours_the_caller_supplied_language(
    fake_qwen_runtime, monkeypatch
) -> None:
    """0.6B single path: an explicit `language` beats the "English" manifest."""
    eng = fake_qwen_runtime["engine"]
    eng.design_voice("maerin", "a bright, confident teenage girl", "English", None)
    seen = _spy_clone_language(monkeypatch, eng._base)

    eng.synthesize("qwen3-tts-0.6b", "maerin", "Der alte Leuchtturm.", language="German")

    assert seen == [["German"]]


def test_synthesize_0_6b_falls_back_to_the_manifest_language(
    fake_qwen_runtime, monkeypatch
) -> None:
    """Omitting `language` keeps today's behaviour byte-for-byte: the manifest
    word wins. This is what makes designed voices unaffected — Node simply stops
    sending a field for them.

    Green before AND after by design — it is the characterization pin on the
    fallback arm, not a red/green regression test. Its job is to fail if the
    override is ever implemented as an unconditional default (e.g.
    `language or DEFAULT_LANGUAGE`), which would silently retune all 302
    designed English manifests."""
    eng = fake_qwen_runtime["engine"]
    eng.design_voice("maerin", "a bright, confident teenage girl", "English", None)
    seen = _spy_clone_language(monkeypatch, eng._base)

    eng.synthesize("qwen3-tts-0.6b", "maerin", "The old lighthouse.")

    assert seen == [["English"]]


def test_synthesize_1_7b_honours_the_caller_supplied_language(
    fake_qwen_runtime, monkeypatch
) -> None:
    """The 1.7B single path resolves its language through a DIFFERENT loader
    (`_load_voice_prompt_17b`), so it needs its own override or the Quality tier
    keeps speaking English."""
    import types as _types

    eng = fake_qwen_runtime["engine"]
    eng.design_voice("tara", "A warm British narrator.", "English", None)
    monkeypatch.setattr(
        eng,
        "_load_voice_prompt_17b",
        lambda v: ([_types.SimpleNamespace(ref_code=None, ref_text="calib")], "English", True),
    )
    eng._base17 = type(eng._base)("1.7b")
    monkeypatch.setattr(eng, "_ensure_base17_loaded", lambda device=None: None)
    seen = _spy_clone_language(monkeypatch, eng._base17)

    eng.synthesize("1.7b", "tara", "Der alte Leuchtturm.", language="German")

    assert seen == [["German"]]


def test_synthesize_route_forwards_the_language_field(fake_qwen_runtime, monkeypatch) -> None:
    """End of the wire: POST /synthesize's existing `language` body field must
    reach the engine call.

    Green before AND after — the route already forwarded the field (Coqui reads
    it); the defect was purely that `QwenEngine.synthesize` ignored the argument
    once it arrived. Kept as the wire-level guard for the Node contract change:
    sidecar.ts now sends the sidecar language WORD ("German") for a cloned qwen
    voice, where before it sent nothing for any qwen voice."""
    eng = fake_qwen_runtime["engine"]
    eng.design_voice("maerin", "a bright, confident teenage girl", "English", None)

    seen: dict = {}

    def _spy(model, voice, text, language=None):
        seen["language"] = language
        return main.SynthResult(pcm=b"\x00\x00", sample_rate=24000)

    monkeypatch.setattr(eng, "synthesize", _spy)
    client = TestClient(main.app)
    resp = client.post(
        "/synthesize",
        json={
            "engine": "qwen",
            "model": "qwen3-tts-0.6b",
            "voice": "maerin",
            "text": "Der alte Leuchtturm.",
            "language": "German",
        },
    )
    assert resp.status_code == 200
    assert seen["language"] == "German"
