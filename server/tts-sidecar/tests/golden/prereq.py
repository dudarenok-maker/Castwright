"""Prerequisite classification for the opt-in golden-audio tier (GATE 1 IMP-2).

The golden checks run against REAL models, so a box that simply doesn't have
an engine installed must SKIP rather than fail. The trap is making that skip
too wide: `test_xtts_clone_sanity` wrapped BOTH of its synth calls in

    except Exception as e:
        pytest.skip(f"Coqui engine/voice unavailable: {e}")

and `AssertionError` is an `Exception`. That check exists specifically to
catch the upstream `assert text_tokens.shape[-1] < gpt_max_text_tokens`
crash that fires when `enable_text_splitting=True` is dropped from
`_infer_from_latents` — so the one gate written to catch that regression
reported SKIP, i.e. green, if it ever happened. Same shape swallowed a
`VoiceNotDesignedError` from a broken latents load, a CUDA error, and any
`_infer_from_latents` signature drift.

The rule here: SKIP only when the ENGINE ITSELF is absent from this box.
Everything else — including "the voice you named isn't there", which is a
setup error a caller who explicitly set `GOLDEN_XTTS_CLONE=<uuid>` needs to
SEE — fails the test.

Deliberately import-light (stdlib + pytest, no torch/TTS), so the classifier
has paired coverage in the fast `test:sidecar` tier even though the golden
tests it serves are opt-in and never run there — the same reasoning
`compare.py` documents for the comparison helpers.
"""
from __future__ import annotations

from typing import Any, Optional

import pytest

# The stdlib phrasing of a missing engine package, matched case-insensitively on
# the message because the engines re-wrap the original ImportError in a plain
# RuntimeError ("Failed to import coqui-tts (No module named 'TTS')"), so the
# exception TYPE alone can't tell "not installed" from "the render failed".
#
# Only the engines' own packages count, and the closing quote is part of the
# marker, so `torchaudio` does not match `torch`. Anything else is a broken
# install and must FAIL: a missing dependency such as `six`, a name that a newer
# Transformers removed, or a damaged torch or onnxruntime (#1228, #1987).
_ENGINE_ABSENT_MARKERS = tuple(
    f"no module named '{package}'" for package in ("tts", "kokoro_onnx", "qwen_tts", "torch")
)


def engine_absent_reason(exc: BaseException) -> Optional[str]:
    """Return a skip reason iff `exc` means the engine is not installed on
    this box; return None for every other failure, which the caller must let
    propagate.

    Note what is deliberately NOT here: `VoiceNotDesignedError` (a
    `RuntimeError` subclass, so type-based matching would have swept it in),
    `AssertionError`, and every CUDA/runtime error. Those are results, not
    missing prerequisites. A bare `ImportError` is judged by its message like
    any other exception."""
    message = str(exc).lower()
    for marker in _ENGINE_ABSENT_MARKERS:
        if marker in message:
            return f"engine not installed on this box: {exc}"
    return None


def synthesise_or_skip(engine: Any, model: str, voice: str, text: str, **kwargs: Any) -> Any:
    """`engine.synthesize(...)`, skipping ONLY if the engine is absent.

    Use this for the FIRST synth in a golden test — the one whose failure can
    still legitimately mean "this box has no Coqui" (or, since #1987, "no
    Kokoro" for `_make_kokoro`'s warm-up call). Any later call in the same
    test should invoke `engine.synthesize` directly: once the first render
    has succeeded the engine is demonstrably present, so a second failure is
    a regression by definition and must not be skippable."""
    try:
        return engine.synthesize(model, voice, text, **kwargs)
    except Exception as exc:
        reason = engine_absent_reason(exc)
        if reason is None:
            raise
        pytest.skip(reason)


def pick_designed_voice(voices: list[str], override: Optional[str]) -> Optional[str]:
    """Select which designed voice a golden run drives against. An explicit
    override (e.g. GOLDEN_QWEN_VOICE) always wins; otherwise the first of
    `voices` (caller passes them pre-sorted, e.g. QwenEngine.list_voices())
    is used, so the golden gate fires with NO opt-in env var required on any
    box that already has at least one designed voice (#1994). Returns None
    when neither is available, so the caller can skip cleanly."""
    if override:
        return override
    return voices[0] if voices else None
