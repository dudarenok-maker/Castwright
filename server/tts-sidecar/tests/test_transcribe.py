"""WhisperEngine / `/transcribe` coverage — the ASR content-QA gate (srv-31).

The real `faster_whisper` package isn't installed in CI / the dev venv. These
tests stub it via sys.modules so the load + transcribe path executes without the
model weights, then assert on the engine's behaviour and the HTTP surface.

Pins the load-bearing srv-31 invariants:
  - decode is DETERMINISTIC + hallucination-resistant (greedy, temperature 0,
    no cross-sentence carryover, VAD filter) so a QA verdict is idempotent,
  - the intrinsic signals (avg_logprob / no_speech_prob / compression_ratio)
    are surfaced worst-case so the server can tell "audio wrong" from
    "transcript untrustworthy",
  - 24 kHz int16 synth PCM is resampled to the 16 kHz mono float32 Whisper
    wants,
  - the model is CPU-first (ASR_DEVICE default cpu, zero VRAM) and idle-evicts,
  - /transcribe honours the poison + recycle-drain fences like /synthesize.
"""
from __future__ import annotations

import asyncio
import gc
import importlib.machinery
import sys
import threading
import types
import weakref
from pathlib import Path
from typing import Any, Optional

import numpy as np
import pytest
from fastapi.testclient import TestClient

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import main  # noqa: E402


# ── faster-whisper stub ──────────────────────────────────────────────────


class _FakeWord:
    """Stand-in for a faster-whisper Word — the attrs WhisperEngine reads
    when word_timestamps is requested."""

    def __init__(self, word: str, start: float, end: float) -> None:
        self.word = word
        self.start = start
        self.end = end


class _FakeSegment:
    """Stand-in for a faster-whisper segment — just the attrs WhisperEngine
    reads."""

    def __init__(
        self,
        text: str,
        avg_logprob: float = -0.2,
        no_speech_prob: float = 0.01,
        compression_ratio: float = 1.3,
        words: Optional[list["_FakeWord"]] = None,
    ) -> None:
        self.text = text
        self.avg_logprob = avg_logprob
        self.no_speech_prob = no_speech_prob
        self.compression_ratio = compression_ratio
        self.words = words


class _FakeInfo:
    def __init__(self, language: str = "en") -> None:
        self.language = language
        self.language_probability = 0.99
        self.duration = 1.0


class _FakeWhisperModel:
    """Records constructor args + transcribe kwargs so tests can assert on the
    deterministic-decode contract, and returns a configurable transcript +
    signals. Class-level knobs let a test shape the output without
    monkeypatching instances."""

    next_segments: list[_FakeSegment] = [_FakeSegment(" Hello world.")]
    next_language: str = "en"
    instances: list["_FakeWhisperModel"] = []

    def __init__(self, model_name: str, device: str = "cpu", compute_type: str = "int8", **kw: Any) -> None:
        self.model_name = model_name
        self.device = device
        self.compute_type = compute_type
        self.kwargs = kw
        self.transcribe_calls: list[dict[str, Any]] = []
        _FakeWhisperModel.instances.append(self)

    def transcribe(self, audio: Any, **kw: Any):
        self.transcribe_calls.append({"n_samples": int(getattr(audio, "size", len(audio))), **kw})
        return iter(list(_FakeWhisperModel.next_segments)), _FakeInfo(_FakeWhisperModel.next_language)


@pytest.fixture
def fake_whisper_module(monkeypatch):
    """Insert a fake `faster_whisper` module so WhisperEngine._ensure_loaded's
    `from faster_whisper import WhisperModel` works without the real package.
    Resets the class knobs + instance log between tests."""
    _FakeWhisperModel.next_segments = [_FakeSegment(" Hello world.")]
    _FakeWhisperModel.next_language = "en"
    _FakeWhisperModel.instances = []
    fake_mod = types.ModuleType("faster_whisper")
    fake_mod.WhisperModel = _FakeWhisperModel  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "faster_whisper", fake_mod)
    yield _FakeWhisperModel


def _pcm(seconds: float = 1.0, sample_rate: int = 24000) -> bytes:
    """`seconds` of silent int16 LE mono PCM — enough to exercise resample +
    the byte/sample math without real audio."""
    return np.zeros(int(seconds * sample_rate), dtype="<i2").tobytes()


# ── load wiring ──────────────────────────────────────────────────────────


def test_load_defaults_to_cpu_and_base(fake_whisper_module, monkeypatch) -> None:
    """ASR_DEVICE / ASR_MODEL default to cpu / base — the zero-VRAM, fits-
    anywhere config. A fresh engine reads them at construction."""
    monkeypatch.delenv("ASR_DEVICE", raising=False)
    monkeypatch.delenv("ASR_MODEL", raising=False)
    engine = main.WhisperEngine()
    engine._ensure_loaded()
    model = fake_whisper_module.instances[-1]
    assert model.device == "cpu"
    assert model.model_name == "base"
    assert model.compute_type == "int8"


def test_load_cuda_uses_int8_float16(fake_whisper_module, monkeypatch) -> None:
    """ASR_DEVICE=cuda flips the default compute type to int8_float16 (small
    VRAM, fast) — the opt-in GPU path."""
    monkeypatch.setenv("ASR_DEVICE", "cuda")
    monkeypatch.delenv("ASR_COMPUTE_TYPE", raising=False)
    engine = main.WhisperEngine()
    engine._ensure_loaded()
    model = fake_whisper_module.instances[-1]
    assert model.device == "cuda"
    assert model.compute_type == "int8_float16"


def test_load_asr_compute_type_sidecar_default_is_treated_as_unset_on_cpu(fake_whisper_module, monkeypatch) -> None:
    """#2014, renamed by PR #2176 review finding 1 — the config-registry
    knob's own default/sentinel is the literal string "sidecar-default" (a
    static registry default can't represent the device-dependent
    int8/int8_float16 fallback below, and "auto" is CTranslate2's OWN enum
    member — see the next test — so the sentinel can't reuse that name).
    main.py must treat an explicit ASR_COMPUTE_TYPE=sidecar-default the SAME
    as unset — resolving the normal device-dependent default."""
    monkeypatch.delenv("ASR_DEVICE", raising=False)
    monkeypatch.setenv("ASR_COMPUTE_TYPE", "sidecar-default")
    engine = main.WhisperEngine()
    engine._ensure_loaded()
    model = fake_whisper_module.instances[-1]
    assert model.compute_type == "int8"


def test_load_asr_compute_type_sidecar_default_is_treated_as_unset_on_cuda(fake_whisper_module, monkeypatch) -> None:
    """Same sentinel, cuda side: ASR_COMPUTE_TYPE=sidecar-default resolves to
    int8_float16 (#2014, renamed by PR #2176 review finding 1)."""
    monkeypatch.setenv("ASR_DEVICE", "cuda")
    monkeypatch.setenv("ASR_COMPUTE_TYPE", "sidecar-default")
    engine = main.WhisperEngine()
    engine._ensure_loaded()
    model = fake_whisper_module.instances[-1]
    assert model.compute_type == "int8_float16"


def test_load_asr_compute_type_auto_passes_through_to_ctranslate2_unchanged(fake_whisper_module, monkeypatch) -> None:
    """PR #2176 review finding 1 — "auto" is CTranslate2's OWN enum member
    ("automatically select the fastest computation type supported on this
    system and device"), not this sidecar's sentinel. `_compute_type()` must
    NOT intercept it: it has to reach WhisperModel verbatim, on either
    device, exactly like any other concrete override. Only the literal
    string "sidecar-default" (or unset) means "let the sidecar pick its own
    int8/int8_float16 fallback" now."""
    monkeypatch.setenv("ASR_DEVICE", "cuda")
    monkeypatch.setenv("ASR_COMPUTE_TYPE", "auto")
    engine = main.WhisperEngine()
    engine._ensure_loaded()
    model = fake_whisper_module.instances[-1]
    assert model.compute_type == "auto"


def test_load_asr_compute_type_concrete_override_passes_through_unchanged(fake_whisper_module, monkeypatch) -> None:
    """A concrete ASR_COMPUTE_TYPE override (not the "sidecar-default"
    sentinel) reaches WhisperModel verbatim, on either device — the escape
    hatch for a roomier card (main.py docstring, #2014)."""
    monkeypatch.setenv("ASR_DEVICE", "cpu")
    monkeypatch.setenv("ASR_COMPUTE_TYPE", "float32")
    engine = main.WhisperEngine()
    engine._ensure_loaded()
    model = fake_whisper_module.instances[-1]
    assert model.compute_type == "float32"


def test_load_omits_revision_pin_by_default(fake_whisper_module, monkeypatch) -> None:
    """#2047/R8 — no ASR_MODEL_REVISION set: production stays unpinned,
    byte-for-byte the pre-#2047 call. Asserts the `revision` kwarg is
    OMITTED entirely, not merely `None` — `model.kwargs.get("revision") is
    None` alone can't distinguish "omitted" from "passed as None", and
    `_FakeWhisperModel` accepts `**kw` unconditionally so it can't catch a
    caller that still passes `revision=None` explicitly (R8 — see
    `test_load_survives_a_whisper_model_that_rejects_an_explicit_none_revision`
    below, which drives the same load through a STRICT fake that does
    reject it, for why that distinction matters on a real faster-whisper
    release)."""
    monkeypatch.delenv("ASR_MODEL_REVISION", raising=False)
    engine = main.WhisperEngine()
    assert engine._model_revision is None
    engine._ensure_loaded()
    model = fake_whisper_module.instances[-1]
    assert "revision" not in model.kwargs


def test_load_passes_revision_when_pinned(fake_whisper_module, monkeypatch) -> None:
    """#2047 — ASR_MODEL_REVISION set (the golden tier's `_make_whisper()`
    pins it): the HF revision reaches WhisperModel's constructor, so a moved
    upstream checkpoint under the same model name is legible rather than
    silently swapped in underneath a tolerance-0 gate."""
    monkeypatch.setenv("ASR_MODEL_REVISION", "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66")
    engine = main.WhisperEngine()
    assert engine._model_revision == "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66"
    engine._ensure_loaded()
    model = fake_whisper_module.instances[-1]
    assert model.kwargs.get("revision") == "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66"


class _StrictFakeWhisperModel:
    """R8 regression double — mimics a faster-whisper release whose
    `WhisperModel`/`ctranslate2.models.Whisper` forwarding chain rejects an
    EXPLICIT `revision=None` (raises `TypeError`), while omitting the kwarg
    entirely — or passing a real pinned revision string — works fine. The
    ordinary `_FakeWhisperModel` above declares `**kw` and swallows
    anything, so it structurally cannot catch a caller that still passes
    `revision=None` unconditionally; this double exists specifically to
    catch that regression."""

    instances: list["_StrictFakeWhisperModel"] = []

    def __init__(self, model_name: str, device: str = "cpu", compute_type: str = "int8", **kw: Any) -> None:
        if "revision" in kw and kw["revision"] is None:
            raise TypeError("Whisper() got an unexpected keyword argument 'revision'")
        self.model_name = model_name
        self.device = device
        self.compute_type = compute_type
        self.kwargs = kw
        _StrictFakeWhisperModel.instances.append(self)


@pytest.fixture
def strict_fake_whisper_module(monkeypatch):
    """Same wiring as `fake_whisper_module`, but backed by
    `_StrictFakeWhisperModel` — the double that actually fails on an
    unconditional `revision=None`."""
    _StrictFakeWhisperModel.instances = []
    fake_mod = types.ModuleType("faster_whisper")
    fake_mod.WhisperModel = _StrictFakeWhisperModel  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "faster_whisper", fake_mod)
    yield _StrictFakeWhisperModel


def test_load_survives_a_whisper_model_that_rejects_an_explicit_none_revision(
    strict_fake_whisper_module, monkeypatch
) -> None:
    """R8 — the actual regression this exists to close: `requirements/base.txt`
    floors faster-whisper at `>=1.2` (not an exact pin), and
    `WhisperModel.__init__` forwards `**model_kwargs` straight to `ctranslate2.models.Whisper` — on a release
    without the named `revision` parameter, `revision=None` passed
    UNCONDITIONALLY (the pre-fix shape) raises `TypeError` and breaks EVERY
    ASR load, pinned or not. `_ensure_loaded()` must not raise here, and the
    kwarg must be OMITTED (not merely `None`) when unset.

    Mutation that must fail it — breaks the PRODUCER: revert
    `WhisperEngine._ensure_loaded`'s conditional
    `**({"revision": self._model_revision} if self._model_revision else {})`
    back to passing `revision=self._model_revision` unconditionally. This
    test would then raise `TypeError` instead of loading.
    """
    monkeypatch.delenv("ASR_MODEL_REVISION", raising=False)
    engine = main.WhisperEngine()
    engine._ensure_loaded()  # must NOT raise TypeError
    model = strict_fake_whisper_module.instances[-1]
    assert "revision" not in model.kwargs


def test_load_still_passes_a_pinned_revision_to_a_strict_model(
    strict_fake_whisper_module, monkeypatch
) -> None:
    """The conditional-kwarg fix must not silently drop a REAL pin — only
    the unset/`None` case is omitted; an explicit pin still reaches the
    constructor, even against the strict double."""
    monkeypatch.setenv("ASR_MODEL_REVISION", "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66")
    engine = main.WhisperEngine()
    engine._ensure_loaded()
    model = strict_fake_whisper_module.instances[-1]
    assert model.kwargs.get("revision") == "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66"


# ── #6342 — load from the local snapshot folder when it is complete ───────

_WHISPER_FILES = ("config.json", "model.bin", "tokenizer.json", "vocabulary.txt")


def _fake_lookup(monkeypatch, tmp_path, missing: str | None = None):
    """Give the fake `faster_whisper` a `download_model` that answers with a
    folder under `tmp_path`. Returns the folder and the recorded calls."""
    folder = tmp_path / "snapshot"
    folder.mkdir()
    for name in _WHISPER_FILES:
        if name != missing:
            (folder / name).write_bytes(b"x")
    calls: list[tuple[str, dict[str, Any]]] = []

    def download_model(name, **kw):
        calls.append((name, kw))
        return str(folder)

    monkeypatch.setattr(
        sys.modules["faster_whisper"], "download_model", download_model, raising=False
    )
    return str(folder), calls


def test_load_uses_local_snapshot_when_complete(
    fake_whisper_module, monkeypatch, tmp_path
) -> None:
    monkeypatch.delenv("ASR_MODEL", raising=False)
    monkeypatch.delenv("ASR_MODEL_REVISION", raising=False)
    folder, calls = _fake_lookup(monkeypatch, tmp_path)
    engine = main.WhisperEngine()

    engine._ensure_loaded()

    assert calls == [("base", {"local_files_only": True})]
    assert fake_whisper_module.instances[-1].model_name == folder
    assert engine._model_name == "base"


@pytest.mark.parametrize("missing", _WHISPER_FILES)
def test_load_uses_model_name_when_a_snapshot_file_is_missing(
    fake_whisper_module, monkeypatch, tmp_path, missing
) -> None:
    monkeypatch.delenv("ASR_MODEL", raising=False)
    _fake_lookup(monkeypatch, tmp_path, missing=missing)

    main.WhisperEngine()._ensure_loaded()

    assert fake_whisper_module.instances[-1].model_name == "base"


def test_load_uses_model_name_when_the_lookup_raises(
    fake_whisper_module, monkeypatch
) -> None:
    monkeypatch.delenv("ASR_MODEL", raising=False)
    calls: list[str] = []

    def download_model(name, **_kw):
        calls.append(name)
        raise OSError("not cached")

    monkeypatch.setattr(
        sys.modules["faster_whisper"], "download_model", download_model, raising=False
    )

    main.WhisperEngine()._ensure_loaded()

    assert calls == ["base"]
    assert fake_whisper_module.instances[-1].model_name == "base"


def test_load_looks_up_the_pinned_revision(
    fake_whisper_module, monkeypatch, tmp_path
) -> None:
    monkeypatch.delenv("ASR_MODEL", raising=False)
    monkeypatch.setenv("ASR_MODEL_REVISION", "abc123")
    folder, calls = _fake_lookup(monkeypatch, tmp_path)

    main.WhisperEngine()._ensure_loaded()

    assert calls == [("base", {"local_files_only": True, "revision": "abc123"})]
    model = fake_whisper_module.instances[-1]
    assert model.model_name == folder
    assert "revision" not in model.kwargs


def test_load_passes_a_local_folder_model_unchanged(
    fake_whisper_module, monkeypatch, tmp_path
) -> None:
    own = tmp_path / "own-model"
    own.mkdir()
    monkeypatch.setenv("ASR_MODEL", str(own))
    _folder, calls = _fake_lookup(monkeypatch, tmp_path)

    main.WhisperEngine()._ensure_loaded()

    assert calls == []
    assert fake_whisper_module.instances[-1].model_name == str(own)


class _FakeMelModel(_FakeWhisperModel):
    """A load from a folder takes `folder_mels` feature bins, a load by name
    the 128 the fake network wants."""

    folder_mels = 80

    def __init__(self, model_name: str, **kw: Any) -> None:
        super().__init__(model_name, **kw)
        mels = 128 if model_name == "large-v3" else self.folder_mels
        self.model = types.SimpleNamespace(n_mels=128)
        self.feature_extractor = types.SimpleNamespace(
            mel_filters=np.zeros((mels, 201))
        )


@pytest.mark.parametrize("revision", [None, "abc123"])
def test_load_goes_by_name_when_the_folder_gives_the_wrong_mel_count(
    fake_whisper_module, monkeypatch, tmp_path, revision
) -> None:
    monkeypatch.setenv("ASR_MODEL", "large-v3")
    if revision:
        monkeypatch.setenv("ASR_MODEL_REVISION", revision)
    else:
        monkeypatch.delenv("ASR_MODEL_REVISION", raising=False)
    folder, _calls = _fake_lookup(monkeypatch, tmp_path)
    monkeypatch.setattr(sys.modules["faster_whisper"], "WhisperModel", _FakeMelModel)
    engine = main.WhisperEngine()

    engine._ensure_loaded()

    first, second = fake_whisper_module.instances
    assert (first.model_name, second.model_name) == (folder, "large-v3")
    assert second.kwargs.get("revision") == revision
    assert engine._model is second


def test_the_reload_keeps_the_card_and_never_holds_two_models(
    fake_whisper_module, monkeypatch, tmp_path
) -> None:
    monkeypatch.setenv("ASR_MODEL", "large-v3")
    monkeypatch.delenv("ASR_MODEL_REVISION", raising=False)
    monkeypatch.delenv("ASR_COMPUTE_TYPE", raising=False)
    _fake_lookup(monkeypatch, tmp_path)
    engine = main.WhisperEngine()
    loads: list[dict[str, Any]] = []
    models: list[weakref.ref] = []

    class _Watched:
        # Unlike `_FakeMelModel`, keeps no strong reference to itself.
        def __init__(self, model_name: str, **kw: Any) -> None:
            gc.collect()
            loads.append(
                {
                    "kwargs": kw,
                    "published": engine._model is not None,
                    "earlier_alive": any(m() is not None for m in models),
                }
            )
            models.append(weakref.ref(self))
            self.model = types.SimpleNamespace(n_mels=128)
            self.feature_extractor = types.SimpleNamespace(
                mel_filters=np.zeros((128 if model_name == "large-v3" else 80, 201))
            )

    monkeypatch.setattr(sys.modules["faster_whisper"], "WhisperModel", _Watched)

    engine._ensure_loaded(device="cuda:1")

    first, second = loads
    card = {"device": "cuda", "device_index": 1, "compute_type": "int8_float16"}
    assert first["kwargs"] == card
    assert second["kwargs"] == card
    assert not second["published"], "the short model was published before the check"
    assert not second["earlier_alive"], "two models were in memory at once"


def test_the_reloaded_model_is_recorded_on_its_device(
    fake_whisper_module, monkeypatch, tmp_path
) -> None:
    """#6319 with #6342: the model in use is the one loaded by name, so that is
    the one whose device is recorded."""
    monkeypatch.setenv("ASR_MODEL", "large-v3")
    monkeypatch.delenv("ASR_MODEL_REVISION", raising=False)
    _fake_lookup(monkeypatch, tmp_path)
    monkeypatch.setattr(sys.modules["faster_whisper"], "WhisperModel", _FakeMelModel)
    engine = main.WhisperEngine()

    engine._ensure_loaded(device="cuda:1")
    engine._device = "cpu"  # a later load may move the shared device

    assert len(fake_whisper_module.instances) == 2
    assert engine.device_for_request() == "cuda:1"


def test_load_stays_on_the_folder_when_the_mel_counts_match(
    fake_whisper_module, monkeypatch, tmp_path
) -> None:
    monkeypatch.setenv("ASR_MODEL", "large-v3")
    folder, _calls = _fake_lookup(monkeypatch, tmp_path)
    monkeypatch.setattr(_FakeMelModel, "folder_mels", 128)
    monkeypatch.setattr(sys.modules["faster_whisper"], "WhisperModel", _FakeMelModel)

    main.WhisperEngine()._ensure_loaded()

    assert [m.model_name for m in fake_whisper_module.instances] == [folder]


def test_load_keeps_a_local_folder_model_with_the_wrong_mel_count(
    fake_whisper_module, monkeypatch, tmp_path
) -> None:
    monkeypatch.setenv("ASR_MODEL", str(tmp_path))
    monkeypatch.setattr(sys.modules["faster_whisper"], "WhisperModel", _FakeMelModel)

    main.WhisperEngine()._ensure_loaded()

    assert [m.model_name for m in fake_whisper_module.instances] == [str(tmp_path)]


def test_load_is_idempotent(fake_whisper_module) -> None:
    engine = main.WhisperEngine()
    engine._ensure_loaded()
    first = engine._model
    engine._ensure_loaded()
    assert engine._model is first


def test_load_fails_loudly_when_faster_whisper_missing(monkeypatch) -> None:
    """Missing package → a RuntimeError carrying the pip hint, not a bare
    ImportError. Mirrors the Kokoro/Coqui install-hint contract."""
    sys.modules.pop("faster_whisper", None)

    class _Block:
        def find_spec(self, name, *_a, **_k):
            if name == "faster_whisper":
                raise ImportError("simulated missing faster-whisper")
            return None

    finder = _Block()
    sys.meta_path.insert(0, finder)
    try:
        engine = main.WhisperEngine()
        with pytest.raises(RuntimeError) as excinfo:
            engine._ensure_loaded()
        assert "faster-whisper" in str(excinfo.value)
        assert "pip install" in str(excinfo.value)
    finally:
        sys.meta_path.remove(finder)
        sys.modules.pop("faster_whisper", None)


# ── transcribe ───────────────────────────────────────────────────────────


def test_transcribe_uses_deterministic_decode_params(fake_whisper_module) -> None:
    """The idempotency-critical contract: greedy (beam_size=1), temperature 0,
    condition_on_previous_text False, vad_filter True. Without these the same
    audio could pass one run and fail the next — fatal for a QA gate."""
    engine = main.WhisperEngine()
    engine.transcribe(_pcm(), 24000)
    call = fake_whisper_module.instances[-1].transcribe_calls[-1]
    assert call["beam_size"] == 1
    assert call["temperature"] == 0.0
    assert call["condition_on_previous_text"] is False
    assert call["vad_filter"] is True


def test_transcribe_word_timestamps_off_by_default(fake_whisper_module) -> None:
    """Default call (QA path) never requests word timestamps and keeps the
    deterministic no-carryover decode — unchanged behaviour."""
    engine = main.WhisperEngine()
    out = engine.transcribe(_pcm(), 24000)
    call = fake_whisper_module.instances[-1].transcribe_calls[-1]
    assert call["word_timestamps"] is False
    assert call["condition_on_previous_text"] is False
    assert out["words"] is None


def test_transcribe_word_timestamps_enables_caption_decode_profile(fake_whisper_module) -> None:
    """word_timestamps=True (the caption path) passes word_timestamps through
    to faster-whisper AND flips condition_on_previous_text to True — a
    distinct, separately-justified profile from the QA path's False."""
    fake_whisper_module.next_segments = [
        _FakeSegment(
            " Hello world.",
            words=[
                _FakeWord("Hello", 0.0, 0.4),
                _FakeWord("world.", 0.4, 0.9),
            ],
        ),
    ]
    engine = main.WhisperEngine()
    out = engine.transcribe(_pcm(), 24000, word_timestamps=True)
    call = fake_whisper_module.instances[-1].transcribe_calls[-1]
    assert call["word_timestamps"] is True
    assert call["condition_on_previous_text"] is True
    assert out["words"] == [
        {"word": "Hello", "start": 0.0, "end": 0.4},
        {"word": "world.", "start": 0.4, "end": 0.9},
    ]


def test_transcribe_returns_text_and_intrinsic_signals(fake_whisper_module) -> None:
    fake_whisper_module.next_segments = [
        _FakeSegment(" Hello", avg_logprob=-0.3, no_speech_prob=0.02, compression_ratio=1.1),
        _FakeSegment(" world.", avg_logprob=-0.5, no_speech_prob=0.10, compression_ratio=2.0),
    ]
    engine = main.WhisperEngine()
    out = engine.transcribe(_pcm(), 24000)
    assert out["text"] == "Hello world."
    assert out["language"] == "en"
    # Worst-case aggregation: min logprob, max no-speech, max compression.
    assert out["avg_logprob"] == -0.5
    assert out["no_speech_prob"] == 0.10
    assert out["compression_ratio"] == 2.0


def test_transcribe_resamples_to_16k(fake_whisper_module) -> None:
    """24 kHz × 1 s = 24000 samples must arrive at the model as 16000 (16 kHz)
    — faster-whisper's required rate."""
    engine = main.WhisperEngine()
    engine.transcribe(_pcm(seconds=1.0, sample_rate=24000), 24000)
    call = fake_whisper_module.instances[-1].transcribe_calls[-1]
    assert call["n_samples"] == 16000


def test_transcribe_passes_language_hint(fake_whisper_module) -> None:
    engine = main.WhisperEngine()
    engine.transcribe(_pcm(), 24000, language="ru")
    call = fake_whisper_module.instances[-1].transcribe_calls[-1]
    assert call["language"] == "ru"


# ── unload + idle-evict ──────────────────────────────────────────────────


def test_unload_drops_model_and_is_idempotent(fake_whisper_module) -> None:
    engine = main.WhisperEngine()
    engine._ensure_loaded()
    assert engine._model is not None
    assert engine.unload() is True
    assert engine._model is None
    assert engine.unload() is False  # already unloaded


def test_maybe_free_idle_respects_ttl(fake_whisper_module, monkeypatch) -> None:
    """maybe_free_idle frees only once idle past the TTL; a recent transcribe
    keeps it warm (the warm-across-a-chapter reuse the per-sentence pass wants)."""
    clock = {"t": 1000.0}
    monkeypatch.setattr(main.time, "monotonic", lambda: clock["t"])
    engine = main.WhisperEngine()
    engine.transcribe(_pcm(), 24000)  # stamps _last_used = 1000
    # Still warm → not freed.
    clock["t"] = 1000.0 + 60.0
    assert engine.maybe_free_idle(120.0) is False
    assert engine._model is not None
    # Past the TTL → freed.
    clock["t"] = 1000.0 + 121.0
    assert engine.maybe_free_idle(120.0) is True
    assert engine._model is None


# ── unload vs. a cold/racing load (plan 273 T7) ──────────────────────────


def test_unload_is_not_blocked_by_a_cold_asr_load(monkeypatch) -> None:
    """Plan 273 T7 — `unload()` must never queue behind a cold ASR load.

    `_ensure_loaded` constructs `WhisperModel(...)`, which downloads
    HuggingFace weights on first use — an unbounded network fetch, not the
    "~1s" warm-cache figure. Pre-T7, the RE-ensure inside `transcribe`'s
    `with self._infer_lock:` block meant a cold load triggered by that
    in-lock call held `_infer_lock` for the whole (possibly unbounded) pull,
    and `unload()` (which also takes `_infer_lock`) queued behind it.

    Simulates the race that makes the in-lock call actually reconstruct:
    the outer pre-ensure (load #1) warms the engine instantly, then a
    `_pcm_to_float32_16k` override nulls the model as a side effect —
    standing in for an idle-evict/unload winning the gap between the outer
    pre-ensure and the claim, exactly as `transcribe`'s own (pre-T7)
    comment described. The re-ensure therefore has to reload for real
    (load #2), and THAT load is parked on an Event so the test can probe
    whether `unload()` blocks behind it.

    Mutation that must fail it — breaks the PRODUCER: move the re-ensure
    call back inside `with self._infer_lock:` (the pre-T7 shape). Load #2
    then runs while `_infer_lock` is held, so `unload()` queues behind the
    parked construction and the 0.5s bound trips.
    """
    entry2 = threading.Event()
    release2 = threading.Event()
    load_count = {"n": 0}

    class _FakeWhisperModel:
        def __init__(self, *a: Any, **k: Any) -> None:
            load_count["n"] += 1
            n = load_count["n"]
            if n == 1:
                pass  # outer pre-ensure: instant, warms the engine
            elif n == 2:
                entry2.set()
                assert release2.wait(5), "release2 never set — test bug"
            else:
                raise AssertionError(f"unexpected {n}th Whisper load")

        def transcribe(self, audio: Any, **kw: Any):
            return iter([]), types.SimpleNamespace(language="en")

    fake_mod = types.ModuleType("faster_whisper")
    fake_mod.WhisperModel = _FakeWhisperModel  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "faster_whisper", fake_mod)

    engine = main.WhisperEngine()

    real_pcm_to_float32_16k = engine._pcm_to_float32_16k

    def _pcm_then_simulate_racing_evict(pcm: bytes, sample_rate: int):
        result = real_pcm_to_float32_16k(pcm, sample_rate)
        engine._model = None  # the racing idle-evict/unload
        return result

    monkeypatch.setattr(engine, "_pcm_to_float32_16k", _pcm_then_simulate_racing_evict)

    transcribe_errors: list[BaseException] = []

    def run_transcribe() -> None:
        try:
            engine.transcribe(_pcm(), 24000)
        except BaseException as e:  # noqa: BLE001 - asserted on below
            transcribe_errors.append(e)

    t = threading.Thread(target=run_transcribe, daemon=True)
    t.start()

    assert entry2.wait(5), "the re-ensure's cold load (load #2) never entered construction"

    stop = threading.Thread(target=engine.unload, daemon=True)
    stop.start()
    stop.join(0.5)
    assert not stop.is_alive(), (
        "unload() was blocked behind the parked re-ensure load — the "
        "relocated #1925 defect"
    )

    release2.set()
    t.join(5)
    assert not t.is_alive(), "transcribe thread did not finish within 5s"

    assert transcribe_errors == [], f"transcribe raised: {transcribe_errors!r}"
    assert load_count["n"] == 2, "expected exactly two WhisperModel constructions"


def test_transcribe_raises_loudly_when_the_model_is_freed_in_the_ensure_gap(
    fake_whisper_module,
) -> None:
    """Plan 273 T7 (incidental fix): if the model is gone by the time
    `transcribe` captures it under `_infer_lock`, that must raise a loud
    `RuntimeError` — not a bare `assert` (`-O` strips asserts in an
    optimised run) and not an `AttributeError` from a `None` deref.

    Mirrors `test_synthesize_survives_an_evict_that_wins_the_ensure_gap`
    (test_coqui_idle_evict.py) — sequential, single-threaded, no real race
    needed: `_ensure_loaded` is overridden so its SECOND call (the
    re-ensure) nulls the model instead of reloading it, standing in for an
    unload() that wins the gap between that call and the lock capture.

    Mutation that must fail it: restore the bare `assert model is not
    None` — the raised type becomes `AssertionError`, which
    `pytest.raises(RuntimeError)` does not match, so the test errors out
    instead of passing.
    """
    engine = main.WhisperEngine()
    real_ensure_loaded = engine._ensure_loaded
    call_count = {"n": 0}

    def flaky_ensure_loaded(device: Optional[str] = None) -> None:
        call_count["n"] += 1
        if call_count["n"] == 1:
            real_ensure_loaded(device=device)
        else:
            engine._model = None  # the racing unload

    engine._ensure_loaded = flaky_ensure_loaded  # type: ignore[method-assign]

    with pytest.raises(RuntimeError, match="unloaded"):
        engine.transcribe(_pcm(), 24000)
    assert call_count["n"] == 2


# ── HTTP /transcribe ─────────────────────────────────────────────────────


@pytest.fixture
def asr_client(monkeypatch, fake_whisper_module):
    """TestClient with a fresh, swapped-in ASR singleton so the route exercises
    the real engine against the faster-whisper stub."""
    engine = main.WhisperEngine()
    monkeypatch.setattr(main, "ASR", engine)
    with TestClient(main.app) as c:
        yield c, engine


def test_transcribe_route_returns_text_and_signals(asr_client) -> None:
    client, _engine = asr_client
    r = client.post(
        "/transcribe",
        content=_pcm(),
        headers={"X-Sample-Rate": "24000", "Content-Type": "audio/L16"},
    )
    assert r.status_code == 200
    body = r.json()
    assert body["text"] == "Hello world."
    assert "avg_logprob" in body and "no_speech_prob" in body and "compression_ratio" in body


def test_transcribe_route_requires_sample_rate(asr_client) -> None:
    client, _engine = asr_client
    r = client.post("/transcribe", content=_pcm())
    assert r.status_code == 400
    assert "X-Sample-Rate" in r.json()["detail"]


def test_transcribe_route_rejects_empty_body(asr_client) -> None:
    client, _engine = asr_client
    r = client.post("/transcribe", content=b"", headers={"X-Sample-Rate": "24000"})
    assert r.status_code == 400


def test_transcribe_route_fast_fails_while_recycling(asr_client, monkeypatch) -> None:
    """While a recycle is draining (_restart_pending), /transcribe fast-fails a
    non-poisoned 503 just like /synthesize — no new GPU work enters the dying
    process."""
    client, _engine = asr_client
    monkeypatch.setattr(main, "_restart_pending", True)
    r = client.post("/transcribe", content=_pcm(), headers={"X-Sample-Rate": "24000"})
    assert r.status_code == 503
    assert r.json().get("poisoned") is not True


def test_transcribe_route_forwards_word_timestamps_header(asr_client, fake_whisper_module) -> None:
    """The X-Word-Timestamps request header threads through to the engine
    call and the words[] field reaches the JSON response."""
    client, _engine = asr_client
    fake_whisper_module.next_segments = [
        _FakeSegment(" Hi.", words=[_FakeWord("Hi.", 0.0, 0.3)]),
    ]
    resp = client.post(
        "/transcribe",
        content=_pcm(),
        headers={"X-Sample-Rate": "24000", "X-Word-Timestamps": "1"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["words"] == [{"word": "Hi.", "start": 0.0, "end": 0.3}]
    call = fake_whisper_module.instances[-1].transcribe_calls[-1]
    assert call["word_timestamps"] is True


def test_transcribe_route_omits_word_timestamps_by_default(asr_client) -> None:
    client, _engine = asr_client
    resp = client.post(
        "/transcribe",
        content=_pcm(),
        headers={"X-Sample-Rate": "24000"},
    )
    assert resp.status_code == 200
    assert resp.json()["words"] is None


# ── /transcribe: model-load failure (#2131) ──────────────────────────────


def _make_constructor_raise(monkeypatch, message: str) -> None:
    """Replace the stubbed `faster_whisper.WhisperModel` with one whose
    constructor raises — the shape of an unresolvable ASR_MODEL."""

    class _UnloadableWhisperModel:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            raise ValueError(message)

    monkeypatch.setattr(sys.modules["faster_whisper"], "WhisperModel", _UnloadableWhisperModel)


def _post_transcribe(client: TestClient):
    return client.post("/transcribe", content=_pcm(), headers={"X-Sample-Rate": "24000"})


def test_transcribe_route_marks_a_model_load_failure(asr_client, monkeypatch) -> None:
    client, _engine = asr_client
    _make_constructor_raise(monkeypatch, "Invalid model size 'basee'")
    r = _post_transcribe(client)
    assert r.status_code == 500
    assert r.json() == {"detail": "Internal error.", "asrLoadFailed": True}


# Only a failure about the model name or its weights is permanent (#2131). The
# rest of the construction failures (out of memory, compute type, device) are
# about the machine, not the setting, so they keep the plain, retried 500.
_TRANSIENT_LOAD_MESSAGES = [
    "CUDA failed with error out of memory",
    "Requested int8_float16 compute type, but the target device or backend do not "
    "support efficient int8_float16 computation.",
    "CUDA driver version is insufficient for CUDA runtime version",
    "something nobody has seen before",
]


@pytest.mark.parametrize("message", _TRANSIENT_LOAD_MESSAGES)
def test_transcribe_route_machine_load_failure_keeps_the_plain_body(
    asr_client, monkeypatch, message
) -> None:
    client, engine = asr_client
    engine._model_name = "base"
    _make_constructor_raise(monkeypatch, message)
    r = _post_transcribe(client)
    assert r.status_code == 500
    assert r.json() == {"detail": "Internal error."}
    assert engine._load_failed_model is None
    assert client.get("/health").json()["asr_load_failed_model"] is None


@pytest.mark.parametrize("message", _TRANSIENT_LOAD_MESSAGES)
def test_machine_load_failure_is_not_wrapped(asr_client, monkeypatch, message) -> None:
    _client, engine = asr_client
    _make_constructor_raise(monkeypatch, message)
    with pytest.raises(ValueError) as exc:
        engine._ensure_loaded()
    assert not isinstance(exc.value, main.AsrModelLoadError)


@pytest.mark.parametrize(
    "message",
    [
        "Invalid model size 'basee', expected one of: tiny, base, small",
        "Unable to open file 'model.bin' in model '/models/whisper-base'",
        "Unsupported model binary version. This executable supports models with binary "
        "version v6 or below, but the model has binary version v7",
        "404 Client Error. Repository Not Found for url: "
        "https://huggingface.co/api/models/Systran/faster-whisper-basee/revision/main",
        # huggingface_hub/utils/_http.py: the 404 for a missing revision (the
        # `Revision Not Found` alternative of the allow-list).
        "404 Client Error.\n\nRevision Not Found for url: "
        "https://huggingface.co/api/models/Systran/faster-whisper-base/revision/nope.",
        # huggingface_hub's `validate_repo_id` — a malformed name (a URL, a path,
        # a trailing slash, a space) is rejected locally and deterministically.
        # One real text per raise in that function.
        "Repo id must be a string, not <class 'pathlib.PosixPath'>: 'x'.",
        "Repo id must be in the form 'repo_name' or 'namespace/repo_name': "
        "'https://huggingface.co/Systran/faster-whisper-small'. Use `repo_type` "
        "argument if needed.",
        "Repo id must use alphanumeric chars, '-', '_' or '.'. The name cannot "
        "start or end with '-' or '.' and the maximum length is 96: "
        "'Systran/faster-whisper-small/'.",
        "Cannot have -- or .. in repo_id: 'other..repo..id'.",
        "Repo_id cannot end by '.git': 'foo.git'.",
    ],
)
def test_model_name_or_weights_failure_is_marked_permanent(
    asr_client, monkeypatch, message
) -> None:
    client, engine = asr_client
    engine._model_name = "basee"
    _make_constructor_raise(monkeypatch, message)
    r = _post_transcribe(client)
    assert r.status_code == 500
    assert r.json() == {"detail": "Internal error.", "asrLoadFailed": True}
    assert client.get("/health").json()["asr_load_failed_model"] == "basee"


@pytest.mark.parametrize(
    "name",
    [
        "https://huggingface.co/Systran/faster-whisper-small",
        "Systran/faster-whisper-small/",
        "Systran/faster whisper small",
        "C:/models/faster-whisper-base",
    ],
)
def test_real_download_model_rejection_of_a_malformed_name_is_permanent(name) -> None:
    """The text comes from the installed faster-whisper / huggingface_hub, not
    from a fixture: `download_model` validates a `/` name locally, before any
    network call, so this needs no network."""
    utils = pytest.importorskip("faster_whisper.utils")
    with pytest.raises(Exception) as exc:
        utils.download_model(name)
    assert main._ASR_MODEL_FAILURE_RE.search(f"{exc.value}")


def test_transcribe_route_inference_failure_keeps_the_plain_body(
    asr_client, fake_whisper_module, monkeypatch
) -> None:
    client, _engine = asr_client

    def _failing_transcribe(self: Any, audio: Any, **kw: Any):
        raise RuntimeError("inference blew up")

    monkeypatch.setattr(fake_whisper_module, "transcribe", _failing_transcribe)
    r = _post_transcribe(client)
    assert r.status_code == 500
    assert r.json() == {"detail": "Internal error."}


def test_transcribe_route_load_failure_body_carries_no_exception_text(
    asr_client, monkeypatch
) -> None:
    client, _engine = asr_client
    _make_constructor_raise(
        monkeypatch, "Invalid model size 'SECRET-MARKER-2131 /home/someone/models'"
    )
    r = _post_transcribe(client)
    assert r.status_code == 500
    assert "SECRET-MARKER-2131" not in r.text


def test_load_failure_with_poison_text_still_marks_poisoned(asr_client, monkeypatch) -> None:
    client, _engine = asr_client
    # Never arm the real os._exit timer; poison state is a module global.
    monkeypatch.setattr(main, "_schedule_poison_exit", lambda: None)
    main._reset_poison_for_test()
    try:
        _make_constructor_raise(monkeypatch, "CUDA error: device-side assert triggered")
        r = _post_transcribe(client)
        assert r.status_code == 503
        assert r.json()["poisoned"] is True
    finally:
        main._reset_poison_for_test()


# ── /health surfaces ASR state ───────────────────────────────────────────


def test_health_reports_asr_state(asr_client) -> None:
    client, engine = asr_client
    body = client.get("/health").json()
    assert body["asr_loaded"] is False
    assert body["asr_device"] == engine._device
    # Load via a transcribe, then it flips true.
    client.post("/transcribe", content=_pcm(), headers={"X-Sample-Rate": "24000"})
    assert client.get("/health").json()["asr_loaded"] is True


# ── the recorded load failure (#2131) ────────────────────────────────────


def test_load_failure_records_the_model_name(asr_client, monkeypatch) -> None:
    _client, engine = asr_client
    engine._model_name = "basee"
    _make_constructor_raise(monkeypatch, "Invalid model size 'basee'")
    with pytest.raises(main.AsrModelLoadError):
        engine._ensure_loaded()
    assert engine._load_failed_model == "basee"


def test_health_reports_asr_load_failed_model(asr_client, monkeypatch) -> None:
    client, engine = asr_client
    engine._model_name = "basee"
    _make_constructor_raise(monkeypatch, "Invalid model size 'basee'")
    assert client.get("/health").json()["asr_load_failed_model"] is None
    assert _post_transcribe(client).status_code == 500
    assert client.get("/health").json()["asr_load_failed_model"] == "basee"
    for _ in range(5):
        assert _post_transcribe(client).status_code == 500
    assert client.get("/health").json()["asr_load_failed_model"] == "basee"


def test_successful_load_clears_the_load_failure(
    asr_client, fake_whisper_module, monkeypatch
) -> None:
    _client, engine = asr_client
    engine._model_name = "basee"
    attempts: list[int] = []

    class _FailsOnceWhisperModel(fake_whisper_module):
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            attempts.append(1)
            if len(attempts) == 1:
                raise ValueError("Invalid model size 'basee'")
            super().__init__(*args, **kwargs)

    monkeypatch.setattr(sys.modules["faster_whisper"], "WhisperModel", _FailsOnceWhisperModel)
    with pytest.raises(main.AsrModelLoadError):
        engine._ensure_loaded()
    assert engine._load_failed_model == "basee"
    engine._ensure_loaded()
    assert engine._load_failed_model is None


def test_inference_failure_does_not_record_a_load_failure(
    asr_client, fake_whisper_module, monkeypatch
) -> None:
    client, engine = asr_client

    def _failing_transcribe(self: Any, audio: Any, **kw: Any):
        raise RuntimeError("inference blew up")

    monkeypatch.setattr(fake_whisper_module, "transcribe", _failing_transcribe)
    assert _post_transcribe(client).status_code == 500
    assert engine._load_failed_model is None


def test_missing_faster_whisper_does_not_record_a_load_failure(monkeypatch) -> None:
    # A None entry in sys.modules makes the import raise ImportError.
    monkeypatch.setitem(sys.modules, "faster_whisper", None)
    monkeypatch.setattr(main, "_WHISPER_IMPORT_OK", None)
    engine = main.WhisperEngine()
    with pytest.raises(RuntimeError, match="faster-whisper"):
        engine._ensure_loaded()
    assert engine._load_failed_model is None
    assert main._WHISPER_IMPORT_OK is False


def test_health_reports_null_while_a_model_is_loaded(asr_client) -> None:
    client, engine = asr_client
    engine._ensure_loaded()
    # The leftover of an overlapping cold load that failed after another succeeded.
    engine._load_failed_model = "basee"
    assert client.get("/health").json()["asr_load_failed_model"] is None


def test_loaded_early_return_clears_a_stale_load_failure(asr_client) -> None:
    _client, engine = asr_client
    engine._ensure_loaded()
    engine._load_failed_model = "basee"
    engine.transcribe(_pcm(), 24000)
    assert engine._load_failed_model is None


def test_health_load_failure_carries_no_exception_text(asr_client, monkeypatch) -> None:
    client, engine = asr_client
    engine._model_name = "basee"
    _make_constructor_raise(
        monkeypatch, "Invalid model size 'SECRET-MARKER-2131 /home/someone/models'"
    )
    assert _post_transcribe(client).status_code == 500
    r = client.get("/health")
    assert "SECRET-MARKER-2131" not in r.text
    assert r.json()["asr_load_failed_model"] == "basee"


# ── Whisper on the CPU when it cannot use the card (#6319) ───────────────

_WIN_FILES = ("bin", "cublasLt64_12.dll", "cublas64_12.dll")
_LINUX_FILES = ("lib", "libcublasLt.so.12", "libcublas.so.12")


class _FakeGpuHost:
    """Stubs everything `gpu_ready()` reads: CTranslate2, the environment's
    site-packages, and the shared-library loader."""

    def __init__(self, root: Path) -> None:
        self.site = root
        self.cuda_count: int = 1
        self.count_error: Optional[BaseException] = None
        self.count_calls = 0
        self.loads: list[tuple[str, Any]] = []
        self.broken: set[str] = set()  # library file names that fail to load
        self.system: set[str] = set()  # names the machine's own toolkit provides
        self.finds: list[str] = []

    def install_package(self, record: bool = True) -> None:
        sub, *names = _WIN_FILES if sys.platform == "win32" else _LINUX_FILES
        folder = self.site / "nvidia" / "cublas" / sub
        folder.mkdir(parents=True, exist_ok=True)
        for name in names:
            (folder / name).write_bytes(b"")
        if record:
            info = self.site / "nvidia_cublas_cu12-12.8.0.dist-info"
            info.mkdir(exist_ok=True)
            (info / "RECORD").write_text("", encoding="utf-8")

    # ctranslate2
    def get_cuda_device_count(self) -> int:
        self.count_calls += 1
        if self.count_error is not None:
            raise self.count_error
        return self.cuda_count

    # ctypes.CDLL
    def cdll(self, path: str, mode: Any = 0) -> object:
        self.loads.append((path, mode))
        name = Path(path).name
        on_system = path == name or path.startswith("system:")
        key = name.removeprefix("system:")
        if key in self.broken or (on_system and Path(key).stem not in self.system and key not in self.system):
            raise OSError(f"cannot load {name}")
        return object()

    # ctypes.util.find_library
    def find_library(self, name: str) -> Optional[str]:
        self.finds.append(name)
        return f"system:{name}" if name in self.system else None


@pytest.fixture
def gpu_host(monkeypatch, tmp_path):
    host = _FakeGpuHost(tmp_path)
    ct2 = types.ModuleType("ctranslate2")
    ct2.get_cuda_device_count = host.get_cuda_device_count  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "ctranslate2", ct2)
    fake_ctypes = types.SimpleNamespace(
        CDLL=host.cdll,
        RTLD_GLOBAL=0x100,
        util=types.SimpleNamespace(find_library=host.find_library),
    )
    monkeypatch.setattr(main, "ctypes", fake_ctypes, raising=False)
    monkeypatch.setattr(main, "_site_packages_dir", lambda: str(tmp_path), raising=False)
    # App startup preloads ONNX Runtime's CUDA DLLs through `main.ctypes`. With
    # GPU onnxruntime and no torch imported yet, that lands in `host.loads`
    # (#6691), which is here to record only what Whisper loads.
    monkeypatch.setattr(main, "_preload_ort_cuda_dlls", lambda: "stubbed")
    monkeypatch.setenv("ASR_DEVICE", "cuda")
    monkeypatch.delenv("ASR_MODEL", raising=False)
    monkeypatch.delenv("ASR_COMPUTE_TYPE", raising=False)
    return host


@pytest.fixture
def gpu_client(monkeypatch, gpu_host, fake_whisper_module):
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "0")
    monkeypatch.setattr(main, "_process_poisoned", False, raising=False)
    monkeypatch.setattr(main, "_restart_pending", False, raising=False)
    engine = main.WhisperEngine()
    monkeypatch.setattr(main, "ASR", engine)
    with TestClient(main.app) as c:
        yield c, engine


def _asr_gpu_ready(client: TestClient):
    return client.get("/health").json()["asr_gpu_ready"]


@pytest.fixture
def fake_gpu_onnxruntime(monkeypatch, tmp_path):
    """A GPU onnxruntime whose startup preload would load a library, whichever
    build this box has and whether or not torch is imported."""
    ort = types.ModuleType("onnxruntime")
    ort.__spec__ = importlib.machinery.ModuleSpec("onnxruntime", loader=None)
    ort.__file__ = str(tmp_path / "ort" / "onnxruntime" / "__init__.py")
    ort.cuda_version = "12.8"
    ort.preload_dlls = lambda directory=None: None  # silent, so no "Skip loading"
    ort._get_nvidia_dll_paths = lambda is_windows: [("nvidia", "cufft", "bin", "cufft64_11.dll")]
    monkeypatch.setitem(sys.modules, "onnxruntime", ort)


def test_startup_loads_no_library_on_a_gpu_host(fake_gpu_onnxruntime, gpu_client, gpu_host) -> None:
    client, _engine = gpu_client  # startup has run, after the fake was in place
    assert _asr_gpu_ready(client) is None
    assert (gpu_host.loads, gpu_host.count_calls) == ([], 0)


def test_missing_library_runs_on_the_cpu_with_int8(gpu_client, fake_whisper_module, monkeypatch) -> None:
    client, engine = gpu_client
    monkeypatch.setenv("ASR_COMPUTE_TYPE", "int8_float16")
    r = _post_transcribe(client)
    assert r.status_code == 200
    model = fake_whisper_module.instances[-1]
    assert (model.device, model.compute_type) == ("cpu", "int8")
    assert engine._requested_device == "cuda"  # the person's choice is kept


@pytest.mark.parametrize("count,error", [(0, None), (1, RuntimeError("no CUDA"))])
def test_ctranslate2_without_cuda_runs_on_the_cpu(
    gpu_client, gpu_host, fake_whisper_module, count, error
) -> None:
    client, engine = gpu_client
    gpu_host.cuda_count, gpu_host.count_error = count, error
    gpu_host.install_package()
    assert _post_transcribe(client).status_code == 200
    assert fake_whisper_module.instances[-1].device == "cpu"
    assert engine.gpu_ready() is False
    assert _asr_gpu_ready(client) is False
    assert gpu_host.loads == []


def test_ctranslate2_without_cuda_and_no_package_reports_false(gpu_client, gpu_host) -> None:
    client, _engine = gpu_client
    gpu_host.cuda_count = 0
    assert _post_transcribe(client).status_code == 200
    assert _asr_gpu_ready(client) is False


def test_a_package_without_record_is_never_loaded(gpu_host) -> None:
    gpu_host.install_package(record=False)
    engine = main.WhisperEngine()
    assert engine.gpu_ready() is False
    assert [p for p, _ in gpu_host.loads if str(gpu_host.site) in p] == []


@pytest.mark.parametrize("platform", ["win32", "linux"])
def test_package_libraries_load_lt_first(gpu_host, monkeypatch, platform) -> None:
    monkeypatch.setattr(main.sys, "platform", platform)
    gpu_host.install_package()
    assert main.WhisperEngine().gpu_ready() is True
    sub, first, second = _WIN_FILES if platform == "win32" else _LINUX_FILES
    folder = gpu_host.site / "nvidia" / "cublas" / sub
    assert [Path(p) for p, _ in gpu_host.loads] == [folder / first, folder / second]
    if platform == "linux":
        assert [mode for _, mode in gpu_host.loads] == [0x100, 0x100]


@pytest.mark.parametrize(
    "platform,names",
    [
        ("win32", ["system:cublasLt64_12", "system:cublas64_12"]),
        ("linux", ["libcublasLt.so.12", "libcublas.so.12"]),
    ],
)
def test_a_system_toolkit_is_used_when_the_package_is_missing(
    gpu_host, monkeypatch, platform, names
) -> None:
    monkeypatch.setattr(main.sys, "platform", platform)
    gpu_host.system = {"cublasLt64_12", "cublas64_12", "libcublasLt.so.12", "libcublas.so.12"}
    assert main.WhisperEngine().gpu_ready() is True
    assert [p for p, _ in gpu_host.loads] == names


def test_asr_on_the_cpu_never_loads_a_library(gpu_client, gpu_host, monkeypatch) -> None:
    client, _engine = gpu_client
    monkeypatch.setenv("ASR_DEVICE", "cpu")
    engine = main.WhisperEngine()
    monkeypatch.setattr(main, "ASR", engine)
    gpu_host.install_package()
    assert _post_transcribe(client).status_code == 200
    assert engine.gpu_ready() is None
    assert engine.device_for_request() == "cpu"
    assert (gpu_host.loads, gpu_host.finds, gpu_host.count_calls) == ([], [], 0)
    assert _asr_gpu_ready(client) is None


def test_cuda_index_is_kept(gpu_host, gpu_client, fake_whisper_module, monkeypatch) -> None:
    client, _engine = gpu_client
    gpu_host.install_package()
    monkeypatch.setenv("ASR_DEVICE", "cuda:1")
    engine = main.WhisperEngine()
    monkeypatch.setattr(main, "ASR", engine)
    assert engine.device_for_request() == "cuda:1"
    assert _post_transcribe(client).status_code == 200
    model = fake_whisper_module.instances[-1]
    assert (model.device, model.kwargs.get("device_index")) == ("cuda", 1)


def test_health_is_null_until_the_first_transcription(gpu_client, gpu_host) -> None:
    client, _engine = gpu_client
    gpu_host.install_package()
    assert _asr_gpu_ready(client) is None
    assert (gpu_host.loads, gpu_host.count_calls) == ([], 0)  # /health only reports
    assert _post_transcribe(client).status_code == 200
    assert _asr_gpu_ready(client) is True


def test_health_is_false_when_the_package_does_not_load(gpu_client, gpu_host) -> None:
    client, _engine = gpu_client
    gpu_host.install_package()
    gpu_host.broken = {_WIN_FILES[1], _LINUX_FILES[1]}
    assert _post_transcribe(client).status_code == 200
    assert _asr_gpu_ready(client) is False


def test_health_is_null_when_only_the_package_is_missing(gpu_client, gpu_host) -> None:
    """The machine's own copy is found and raises: still `null`, because the
    download can repair it."""
    client, engine = gpu_client
    gpu_host.system = {"cublasLt64_12", "cublas64_12"}
    gpu_host.broken = {"cublasLt64_12", "libcublasLt.so.12"}
    assert _post_transcribe(client).status_code == 200
    assert engine.gpu_ready() is False
    assert _asr_gpu_ready(client) is None
    # The files arrive and nothing is transcribed: /health does not look.
    gpu_host.install_package()
    assert _asr_gpu_ready(client) is None


def test_a_failure_is_asked_again_and_a_success_is_remembered(gpu_host) -> None:
    engine = main.WhisperEngine()
    assert engine.gpu_ready() is False
    gpu_host.install_package()
    assert engine.gpu_ready() is True
    loads = len(gpu_host.loads)
    gpu_host.cuda_count = 0
    assert engine.gpu_ready() is True
    assert len(gpu_host.loads) == loads


def test_a_library_marked_as_failed_stays_off(gpu_host) -> None:
    gpu_host.install_package()
    engine = main.WhisperEngine()
    assert engine.gpu_ready() is True
    engine._gpu_library_failed = True
    assert engine.gpu_ready() is False
    assert engine._gpu_health is False
    assert engine.device_for_request() == "cpu"


def test_a_loaded_model_keeps_its_own_device(gpu_host, fake_whisper_module) -> None:
    engine = main.WhisperEngine()
    engine._ensure_loaded(device="cpu")
    gpu_host.install_package()
    assert engine.device_for_request() == "cpu"
    assert engine.unload() is True
    assert engine.device_for_request() == "cuda"


def test_transcribe_asks_for_the_device_off_the_event_loop(gpu_client, monkeypatch) -> None:
    client, engine = gpu_client
    on_loop: list[bool] = []
    real = engine.gpu_ready

    def _spy():
        try:
            asyncio.get_running_loop()
            on_loop.append(True)
        except RuntimeError:
            on_loop.append(False)
        return real()

    monkeypatch.setattr(engine, "gpu_ready", _spy)
    assert _post_transcribe(client).status_code == 200
    assert on_loop and not any(on_loop)


# ── Whisper changes its device while the engine runs (#6319) ─────────────

_CUBLAS_MISSING = "Library cublas64_12.dll is not found or cannot be loaded"


def _fail_on_the_card(monkeypatch, model_cls: Any, message: str, where: str) -> None:
    """Make a model on the card raise `message`, at construction or in use."""
    real_init, real_transcribe = model_cls.__init__, model_cls.transcribe

    def _init(self: Any, *args: Any, **kwargs: Any) -> None:
        real_init(self, *args, **kwargs)
        if where == "load" and self.device == "cuda":
            raise RuntimeError(message)

    def _transcribe(self: Any, audio: Any, **kw: Any):
        if where == "transcribe" and self.device == "cuda":
            raise RuntimeError(message)
        return real_transcribe(self, audio, **kw)

    monkeypatch.setattr(model_cls, "__init__", _init)
    monkeypatch.setattr(model_cls, "transcribe", _transcribe)


@pytest.fixture
def no_poison_exit(monkeypatch):
    monkeypatch.setattr(main, "_schedule_poison_exit", lambda: None)
    main._reset_poison_for_test()
    yield
    main._reset_poison_for_test()


@pytest.mark.parametrize("where", ["load", "transcribe"])
def test_a_cublas_load_error_redoes_the_clip_on_the_cpu(
    gpu_client, gpu_host, fake_whisper_module, monkeypatch, no_poison_exit, where
) -> None:
    client, engine = gpu_client
    gpu_host.install_package()
    _fail_on_the_card(monkeypatch, fake_whisper_module, _CUBLAS_MISSING, where)
    r = _post_transcribe(client)
    assert r.status_code == 200
    assert r.json()["text"] == "Hello world."
    assert [m.device for m in fake_whisper_module.instances] == ["cuda", "cpu"]
    assert engine._model.compute_type == "int8"
    health = client.get("/health").json()
    assert health["asr_gpu_ready"] is False
    assert health["poisoned"] is False
    # Whisper stays on the CPU until the voice engine restarts.
    assert _post_transcribe(client).status_code == 200
    assert [m.device for m in fake_whisper_module.instances] == ["cuda", "cpu"]


def test_a_cublas_load_error_never_poisons_even_when_it_repeats(
    gpu_client, gpu_host, fake_whisper_module, monkeypatch, no_poison_exit
) -> None:
    client, _engine = gpu_client
    gpu_host.install_package()
    calls: list[str] = []

    def _always(self: Any, audio: Any, **kw: Any):
        calls.append(self.device)
        raise RuntimeError(_CUBLAS_MISSING)

    monkeypatch.setattr(fake_whisper_module, "transcribe", _always)
    r = _post_transcribe(client)
    assert r.status_code == 500
    assert r.json() == {"detail": "Internal error."}
    assert calls == ["cuda", "cpu"]


def test_a_real_cuda_error_on_the_card_still_poisons(
    gpu_client, gpu_host, fake_whisper_module, monkeypatch, no_poison_exit
) -> None:
    client, _engine = gpu_client
    gpu_host.install_package()
    _fail_on_the_card(monkeypatch, fake_whisper_module, "CUDA error: unknown error", "transcribe")
    r = _post_transcribe(client)
    assert r.status_code == 503
    assert r.json()["poisoned"] is True
    assert [m.device for m in fake_whisper_module.instances] == ["cuda"]


@pytest.mark.parametrize("given", ["cuda", "cuda:0", "rocm:0", None])
def test_any_card_name_matches_a_model_on_the_card(gpu_host, fake_whisper_module, given) -> None:
    engine = main.WhisperEngine()
    engine._ensure_loaded(device="cuda")
    assert engine.transcribe(_pcm(), 24000, device=given)["text"] == "Hello world."


@pytest.mark.parametrize("loaded,given", [("cpu", "cuda:0"), ("cuda", "cpu")])
def test_a_model_on_the_other_device_is_not_used(gpu_host, fake_whisper_module, loaded, given) -> None:
    engine = main.WhisperEngine()
    engine._ensure_loaded(device=loaded)
    with pytest.raises(main.AsrDeviceChanged):
        engine.transcribe(_pcm(), 24000, device=given)
    assert fake_whisper_module.instances[-1].transcribe_calls == []


def test_a_model_dropped_for_the_failed_library_asks_for_a_new_decision(
    gpu_host, fake_whisper_module, monkeypatch
) -> None:
    """A second clip waiting on the card while the first one's failure unloads it."""
    engine = main.WhisperEngine()
    engine._gpu_library_failed = True
    monkeypatch.setattr(engine, "_ensure_loaded", lambda device=None: None)
    with pytest.raises(main.AsrDeviceChanged):
        engine.transcribe(_pcm(), 24000, device="cuda")


# ── idle stamp on load (#6759) ───────────────────────────────────────────


def test_a_load_counts_as_a_use_for_the_idle_check(fake_whisper_module, monkeypatch) -> None:
    """A cold load stamps `_last_used` when it ENDS and before the model is
    visible, so the idle watchdog keeps it for the full TTL from there."""
    clock = [1000.0]
    seen: list[float] = []

    class _SlowModel(_FakeWhisperModel):
        def __init__(self, *a: Any, **kw: Any) -> None:
            clock[0] += 300.0  # a first load can outlast the TTL
            super().__init__(*a, **kw)

    class _Spy(main.WhisperEngine):
        def __setattr__(self, name: str, value: Any) -> None:
            if name == "_model" and value is not None:
                seen.append(self._last_used)
            object.__setattr__(self, name, value)

    monkeypatch.setattr(sys.modules["faster_whisper"], "WhisperModel", _SlowModel)
    monkeypatch.setattr(main, "time", types.SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(main, "_reclaim_host_and_vram", lambda: None)
    engine = _Spy()
    engine._ensure_loaded()
    assert seen == [clock[0]]
    assert engine.maybe_free_idle(120.0) is False
    assert engine._model is not None
    clock[0] += 121.0
    assert engine.maybe_free_idle(120.0) is True
    assert engine._model is None
