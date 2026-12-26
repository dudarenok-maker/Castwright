"""Qwen golden-audio DURATION regression (#1994) — REAL model, opt-in.

Mirrors `test_golden_regression.py`'s DURATION half only. Today only Kokoro
(the fallback engine) has any golden-audio regression coverage; a Qwen
speech-rate/prosody regression (a shift in line duration under the same
model/voice/text for a designed Qwen voice) is invisible to every automated
gate. #1994 is scoped to a per-line DURATION baseline ONLY — no Whisper
content-drift check (that half of `test_golden_regression.py` is Kokoro-only,
and #1994 does not ask for Qwen content coverage).

Marked `@pytest.mark.golden` so the normal fast `test:sidecar` tier (run with
`-m "not golden"`) never loads the model. Run it via
`npm run test:golden-audio -- --sidecar-only --engine=qwen` on a box with the
Qwen 0.6B-Base weights AND a designed Qwen voice (Qwen voices are per-workspace
bespoke — no fixed catalog like Kokoro's — so `list_voices()` discovers whichever
voices already exist on the box).

The baseline is blessed: `entries` holds each line's MEAN duration across
`BLESS_REPS` repeated real syntheses (see `_bless`'s docstring for why a
single draw is not enough), and `tolerance` was derived from an on-box
N-repeat spread measurement (register row A101, now discharged). An
unblessed baseline (empty `entries`) still SKIPS rather than fails, exactly
like `kokoro-baseline.json` before its first bless — this only matters again
if the fixture or the designed voice changes and a re-bless hasn't landed yet.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Optional

import pytest

SIDECAR_ROOT = Path(__file__).resolve().parents[2]
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import main  # noqa: E402

from tests.golden.compare import (  # noqa: E402
    compare_to_baseline,
    measure_pcm,
    rms,
)
from tests.golden.prereq import (  # noqa: E402
    pick_designed_voice,
    synthesise_or_skip,
)

pytestmark = pytest.mark.golden

GOLDEN_DIR = Path(__file__).resolve().parent
FIXTURE_PATH = GOLDEN_DIR / "qwen-duration-fixture.json"
BASELINE_PATH = GOLDEN_DIR / "qwen-duration-baseline.json"

# A clearly-audible floor — Qwen speech sits well above this; only silence /
# near-silence trips it. Mirrors the dead-RMS idea in Kokoro's golden file.
MIN_RMS = 0.01

# The model string QwenEngine.synthesize takes for the Base model — pinned
# here because `test_cross_engine_sanity.py`'s `test_qwen_sanity` also calls
# it with the literal `"0.6b"` (left untouched by #1994).
QWEN_MODEL = "0.6b"


def _load_json(path: Path) -> dict:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def _make_qwen() -> "main.QwenEngine":
    """Build a real QwenEngine. No weights-file precheck like Kokoro's —
    `QwenEngine` lazy-loads, so absence of the package/weights surfaces through
    `synthesise_or_skip`'s exception path instead (SKIP only when the engine
    itself is absent from this box; everything else must fail)."""
    return main.QwenEngine()


def test_qwen_golden_lengths_match_baseline():
    fixture = _load_json(FIXTURE_PATH)
    baseline = _load_json(BASELINE_PATH)
    tol = float(baseline.get("tolerance", 0.10))

    engine = _make_qwen()
    voice = _resolve_voice(engine)

    if os.environ.get("GOLDEN_BLESS") in ("1", "true", "TRUE"):
        _bless(engine, voice, fixture)
        pytest.skip("GOLDEN_BLESS set — recorded qwen-duration-baseline.json (not asserting this run).")

    entries = baseline.get("entries") or {}
    if not entries:
        pytest.skip(
            "qwen-duration-baseline.json is unblessed (no entries). Bless on "
            "a real GPU box with a designed Qwen voice, after measuring the "
            "per-line duration spread across N repeated syntheses and "
            "hand-setting `tolerance` from that measurement: "
            "`npm run test:golden-audio -- --sidecar-only --engine=qwen --bless`."
        )

    # The baseline is inapplicable to THIS box's resolved voice: Qwen voices
    # are runtime-resolved (`pick_designed_voice`: sorted, first wins), not a
    # fixed per-line catalog like Kokoro's, so a box whose first designed
    # voice differs from the one `entries` were blessed against has no
    # baseline to compare against — SKIP (an unmeasured box), not FAIL (a
    # detected regression), mirroring the empty-`entries` skip above. Checked
    # up front, before any synthesis: a per-line mid-loop check used to treat
    # this as a failure instead, which hard-fails every box whose first
    # designed voice happens to sort before the blessed one even though
    # nothing regressed (#1994 review finding C3).
    # Set membership ("is the resolved voice ANYWHERE among the recorded
    # ones") is the wrong test here and was a real bug (#1994 review-round-3
    # finding C3-R): a baseline blessed with a MIX of voices across its
    # lines — e.g. one line re-blessed solo against a different voice than
    # the rest — has the resolved voice "in" `recorded_voices` even though
    # some individual entries were blessed against a DIFFERENT voice, and
    # the per-line check this replaced (#1994 review finding C3) no longer
    # exists to catch it once this up-front check lets the run proceed. The
    # correct test is per-entry equality: any entry whose recorded voice
    # disagrees with the resolved one makes the whole baseline inapplicable.
    mismatched_voices = {
        e.get("voice") for e in entries.values() if e.get("voice") is not None and e.get("voice") != voice
    }
    if mismatched_voices:
        pytest.skip(
            f"qwen-duration-baseline.json has entries blessed against "
            f"voice(s) {sorted(mismatched_voices)!r}, this box resolved "
            f"'{voice}' — re-bless on a box with the same designed voice, or "
            "here: `npm run test:golden-audio -- --sidecar-only --engine=qwen "
            "--bless`. Comparing across voices is meaningless."
        )

    failures: list[str] = []
    for i, line in enumerate(fixture["lines"]):
        # Use synthesise_or_skip only for the first line (warm-up) — if that
        # fails, the engine is absent and we skip. Any later failure is a
        # real regression. This must run BEFORE the missing-baseline-entry
        # check below: skipping the warm-up because line 0's entry happens
        # to be missing would leave line 1's direct engine.synthesize() call
        # with no SKIP protection, turning an absent engine into an uncaught
        # exception instead of a clean SKIP.
        if i == 0:
            res = synthesise_or_skip(engine, QWEN_MODEL, voice, line["text"])
        else:
            res = engine.synthesize(QWEN_MODEL, voice, line["text"])

        base = entries.get(line["id"])
        if base is None:
            failures.append(f"{line['id']}: no baseline entry (re-bless after editing the fixture).")
            continue

        # No `substituted_from` check here (unlike Kokoro's mirror): that
        # field only ever gets set by CoquiEngine/KokoroEngine's own
        # fallback-substitution paths (main.py) — QwenEngine.synthesize never
        # constructs a SynthResult with it, so the check could never fire for
        # this engine. The voice-mismatch skip earlier in this function is
        # this file's actual equivalent safeguard, catching the failure mode
        # Qwen can have instead (a runtime-resolved voice that drifted from
        # the one the baseline was blessed against).

        # Not silent.
        line_rms = rms(res.pcm)
        if line_rms < MIN_RMS:
            failures.append(f"{line['id']}: near-silent (RMS {line_rms:.4f} < {MIN_RMS})")

        # Length within tolerance of the baseline.
        measured = measure_pcm(res.pcm, res.sample_rate)
        for reason in compare_to_baseline(measured, base, tol=tol):
            failures.append(f"{line['id']}: {reason}")

    assert not failures, "Golden-audio mismatches:\n  " + "\n  ".join(failures)


def _qwen_tts_version() -> Optional[str]:
    try:
        import importlib.metadata as md

        return md.version("qwen-tts-hf")
    except Exception:  # pragma: no cover
        return None


def _torch_version() -> Optional[str]:
    try:
        import torch

        return torch.__version__
    except Exception:  # pragma: no cover
        return None


# Real repeated syntheses per line at bless time, averaged into the blessed
# reference. NOT the same N as an on-box acceptance measurement's N (that
# characterises the population spread across many draws for deriving
# `tolerance`; this one stabilises the single reference value `_bless`
# writes). #1994 review finding C1: `tolerance` is derived from how far a
# SINGLE fresh draw can land from the population's TRUE mean — bounding
# that requires the blessed reference to itself approximate the true mean,
# not be an arbitrary single draw that could sit anywhere in the
# distribution (a draw from the tail of a ~10% population spread can be
# >40% away from another draw from the opposite tail). Averaging
# BLESS_REPS repeats keeps the blessed reference's own sampling error small
# relative to `tolerance`'s headroom without paying an on-box N-repeat
# measurement's full cost on every routine `--bless`.
BLESS_REPS = 5


def _bless(engine: "main.QwenEngine", voice: str, fixture: dict) -> None:
    """Record each fixture line's MEAN duration, across `BLESS_REPS` repeated
    real syntheses, into qwen-duration-baseline.json — see the module-level
    `BLESS_REPS` comment for why a single draw is not enough (#1994 review
    finding C1).

    No `bless_guard` here — that guard is specific to the transcript-content
    check Kokoro's `_bless` also does, which this file does not have. Qwen
    decoding is stochastic with no seed, so a repeated-synthesis spread exists;
    an on-box acceptance measurement is where N and the observed spread get
    recorded so `tolerance` can be derived from measurement rather than
    blessed as a guess.

    `tolerance` is no longer a placeholder: register row A101 (now discharged
    — the ID stays retired, never reused) measured the real per-line spread
    on an RTX 5070 Ti via `measure_qwen_duration_spread.py` (N=10 reps/line,
    voice `cw_gpu_17b`), observed a 22.4% max fractional deviation of a
    single draw from its line's mean, and hand-set `tolerance` to 0.30
    (measured max plus ~34% headroom). See `qwen-duration-baseline.json`'s
    own `_comment` for the full measurement.
    """
    baseline = _load_json(BASELINE_PATH)
    entries: dict = {}

    # A discarded warm-up call, via synthesise_or_skip, validates the
    # engine/voice before any timed rep — if it fails, the engine is absent
    # and we skip. Its result is NOT one of the BLESS_REPS averaged draws:
    # the first real synthesis after model load can carry outsized
    # first-call overhead unrelated to steady-state duration, and averaging
    # it in would fold one cold draw into what should be BLESS_REPS
    # equally-warm draws (#1994 review-round-2 finding N6).
    synthesise_or_skip(engine, QWEN_MODEL, voice, fixture["lines"][0]["text"])

    for line in fixture["lines"]:
        durations: list[float] = []
        sample_counts: list[int] = []
        sample_rate: Optional[int] = None
        for _ in range(BLESS_REPS):
            res = engine.synthesize(QWEN_MODEL, voice, line["text"])
            m = measure_pcm(res.pcm, res.sample_rate)
            durations.append(m["duration_sec"])
            sample_counts.append(m["sample_count"])
            sample_rate = m["sample_rate"]

        entries[line["id"]] = {
            "voice": voice,
            "sample_rate": sample_rate,
            "sample_count": round(sum(sample_counts) / len(sample_counts)),
            "duration_sec": round(sum(durations) / len(durations), 4),
        }

    # Record entries only — preserve whatever tolerance is already in baseline.
    # Real tolerance derivation was register row A101's owed work, now
    # discharged (hand-set to 0.30 from an on-box N-repeat measurement).
    baseline["entries"] = entries
    # #2004 precedent: kokoro-baseline.json stamps its engine/ASR package
    # versions "so a model bump is legible" — mirrored here for Qwen so a
    # `qwen-tts-hf`/torch bump that shifts synthesis timing shows up as a
    # version change next to the baseline, not a silent mystery.
    baseline["metadata"] = {
        "qwen_tts_version": _qwen_tts_version(),
        "torch_version": _torch_version(),
        "bless_reps": BLESS_REPS,
        # blessed_at intentionally left for the committer to stamp — the
        # harness has no clock and must stay reproducible.
        "blessed_at": baseline.get("metadata", {}).get("blessed_at"),
    }
    with open(BASELINE_PATH, "w", encoding="utf-8") as f:
        json.dump(baseline, f, indent=2)
        f.write("\n")


# #2696: there used to be a `test_qwen_is_deterministic_in_length` here,
# asserting that two back-to-back `QwenEngine.synthesize()` calls on the same
# model/voice/text produce the SAME sample_count. That contradicts this
# file's own documented understanding (see `_bless`'s docstring and
# `qwen-duration-fixture.json`'s `_comment`): Qwen decoding is stochastic
# with no seed. Reproduced twice on a box with a designed Qwen voice: two
# consecutive synths of the same line gave sample_count 86400 vs 92160 (a
# ~6.7% spread). At the time this was reproduced, the placeholder `tolerance`
# was 0.05, so loosening the assertion to that tolerance would still have
# failed, not just vacuously passed. The placeholder was later widened to
# 0.10 (comfortable headroom above the observed 6.7%) specifically so a bless
# doesn't immediately fail its own next run -- see `_bless`'s docstring. That
# widening is a safe INTERIM value, not a measurement: it does not make the
# dropped exact-equality check any more honest to reintroduce. At the time
# this was written there was no blessed baseline yet to derive a real bound
# from -- there is now (register row A101, since discharged): `tolerance` is
# 0.30, derived from an on-box N=10 spread measurement, not picked. The right
# per-line length regression coverage is `test_qwen_golden_lengths_match_baseline`
# above, which uses that real measured bound; this file still does not assert
# same-line determinism, because Qwen's decoding genuinely has none -- an
# exact-equality check would still be dishonest regardless of what baseline
# exists. Do not reintroduce an exact-equality determinism check on Qwen
# output.


def _resolve_voice(engine: "main.QwenEngine") -> str:
    """Select the designed voice this golden run drives against, skipping
    when this box has none (#1994): an explicit GOLDEN_QWEN_VOICE always
    wins; otherwise discover whichever designed voice(s) already exist via
    `list_voices()` (Qwen voices are bespoke and per-workspace, so no id is
    hardcoded, and `pick_designed_voice` is pure/import-light)."""
    voice = pick_designed_voice(engine.list_voices(), os.environ.get("GOLDEN_QWEN_VOICE"))
    if voice is None:
        pytest.skip(
            "no designed Qwen voice on this box (voices/qwen/ has no designed "
            "voices) and no GOLDEN_QWEN_VOICE opt-in set — Qwen voices are "
            "per-workspace bespoke, so a golden run needs one to already exist."
        )
    return voice