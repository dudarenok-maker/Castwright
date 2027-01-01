"""1.7B live-instruct golden-audio regression (#1099) — REAL model, opt-in.

Marked `@pytest.mark.golden` so the fast `test:sidecar` tier (`-m "not golden"`)
never loads a model. Run via `npm run test:golden-audio` (Suite A) on a box with
the Qwen 1.7B-Base weights. Triple-gated SKIP (venv / pytest handled by the
runner; Qwen-weights+CUDA handled here) so a box without weights is a clean SKIP.

What it locks on the 1.7B **live-instruct** path (the path the Quality tier uses
when `liveInstruct` is on — emotion delivered live via per-sentence `instruct`,
NOT via anchored emotion variants; the variant path is the 0.6B tier and is
covered by `test_qwen3.test_minted_variant_holds_base_identity`):

  - **Identity stability across instructs** — render one fixed probe line under
    each emotion's instruct and assert the ECAPA speaker-embedding cosine
    (neutral vs each emotion) stays within a calibrated tolerance. The spike
    measured ~0.0139; the blessed tolerance carries headroom over the on-box
    measurement.
  - **Audible delivery deltas** — the per-emotion output gain (`_LIVE_INSTRUCT_
    GAIN`: whisper 0.35 / sad 0.6 / neutral 1.0 / excited 1.15 / angry 1.7) must
    produce the expected loudness ordering (whisper quietest, angry loudest) and
    each emotion's measured loudness must stay within tolerance of the blessed
    value.
  - **Batched-RTF baseline** — render the whole 15-sentence mixed-emotion
    passage as ONE batched live-instruct forward and assert its rtf
    (gen_ms / audio_ms) stays under the blessed ceiling. Replaces the parent
    spike's non-reproducible RTF 0.67 with a committed, reproducible number
    (measure post-reboot, warm).

Bless: `GOLDEN_BLESS=1` (the `--bless` flag) records `instruct-baseline.json`
(measured identity cosines, per-emotion loudness, batched rtf, calibrated
tolerances) instead of asserting. Commit the result. The model load happens
inside the test body (never at import) so the normal suite collects this file
safely.
"""
from __future__ import annotations

import json
import math
import os
import shutil
import sys
import tempfile
from pathlib import Path

import numpy as np
import pytest

SIDECAR_ROOT = Path(__file__).resolve().parents[2]  # server/tts-sidecar
REPO_ROOT = Path(__file__).resolve().parents[4]
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

from tests.golden.compare import (  # noqa: E402
    IDENTITY_COSINE_EPSILON,
    LOUDNESS_DBFS_EPSILON,
    bless_guard_thresholds,
    describe_measurement_move,
    should_rewrite_reference,
)

pytestmark = pytest.mark.golden

GOLDEN_DIR = Path(__file__).resolve().parent
FIXTURE_PATH = GOLDEN_DIR / "expressive_passage.json"
BASELINE_PATH = GOLDEN_DIR / "instruct-baseline.json"

# The probe voice (Coalfall narrator). This is a PINNED COPY of the 2026-06
# probe voice under tests/golden/probe-voice/, deliberately NOT read from
# samples/: demo-sample edits (commit 5fafb5bc) rewrote the sample voice and
# silently moved this golden's loudness by 0.7-2.0 dB (#5517). Its .pt carries
# a ref_code, so the 1.7B-native prompt re-derives from it. Copied into a temp
# voices dir per-run so the derived `__1.7b.pt` sibling never pollutes the tree.
VOICE_ID = "qwen-8434989a52184d08be265"
PROBE_VOICE_DIR = GOLDEN_DIR / "probe-voice"

# A fixed identity probe line: same text under every instruct so the cosine
# measures instruct-induced drift, not text difference.
PROBE_TEXT = "The harbor fell silent as the fog rolled in, swallowing the lanterns one by one."

# Mirror server/src/tts/emotion-instruct.ts PHRASES (the derived-from-emotion
# instruct). neutral -> "" (NEUTRAL_INSTRUCT). Used for the identity probe so it
# reflects what the live path actually sends when no explicit instruct exists.
PHRASES = {
    "neutral": "",
    "whisper": "in a soft, breathy whisper",
    "angry": "in an angry, raised voice",
    "excited": "with bright, energetic excitement",
    "sad": "in a subdued, downcast tone",
}
EMOTION_ORDER = ["neutral", "whisper", "sad", "excited", "angry"]


def _qwen_weights_present() -> bool:
    try:
        import qwen_tts  # noqa: F401
        import torch  # noqa: F401
        return torch.cuda.is_available() and torch.cuda.device_count() > 0
    except Exception:
        return False


def _load_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _quantise_rtf_max(raw: float) -> float:
    """Round `raw` UP to the nearest 0.05 step (#2062 / D3) -- a tolerance
    ceiling derived from a stochastic `rtf` measurement should not come out
    tighter than the value it was derived from by more than float rounding
    noise. `math.ceil` itself is exact (ceiling-then-multiply never lands
    below `raw`'s true value -- e.g. `math.ceil(20.0) * 0.05 == 1.0`, exact,
    no residue); the FINAL `round(..., 2)` is what can occasionally pull the
    published figure a few ULPs under `raw` (e.g. `math.ceil(23.0) * 0.05 ==
    1.1500000000000001`, then `round(1.1500000000000001, 2) == 1.15`, on the
    floor side of that residue; at a larger magnitude the same shape gets
    proportionally bigger -- `raw = 8.200000000000001` rounds to `8.2`, a
    ~1.8e-15 residue, since a ULP scales with magnitude) -- so "never down"
    is not a literally unconditional bound, only true up to a handful of
    ULPs of whatever magnitude `raw` happens to be. That handful-of-ULPs
    case is real but rare: it needs `raw`'s own float representation to sit
    almost exactly on a 0.05 boundary, which a specific `rtf` measurement
    can produce (as above) but a RANDOM `raw` essentially never does --
    900k uniform draws across `[1,2)`, `[2,4)`, `[4,9)` (300k each,
    #2116 R5) produced zero cases landing below their own `raw`. `round`
    stays
    (dropping it would publish `1.1500000000000001` as `rtf_max` instead of
    `1.15`) because that residue can never cause a spurious refusal: the
    published ceiling still carries the full 1.5x calibration headroom over
    the measurement it was derived from, many orders of magnitude larger
    than a float epsilon at any magnitude this function operates on."""
    return round(math.ceil(raw / 0.05) * 0.05, 2)


def _pcm_to_float(pcm: bytes) -> np.ndarray:
    return np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0


def _rms_dbfs(x: np.ndarray) -> float:
    if x.size == 0:
        return -120.0
    r = float(np.sqrt(np.mean(np.square(x.astype(np.float64)))))
    return 20.0 * math.log10(r) if r > 0 else -120.0


def _make_engine(tmp_voices: Path):
    """Build a QwenEngine pointed at an isolated temp voices dir holding only the
    committed probe voice, skipping the module when weights are absent."""
    import main  # noqa: PLC0415

    src_pt = PROBE_VOICE_DIR / f"{VOICE_ID}.pt"
    src_json = PROBE_VOICE_DIR / f"{VOICE_ID}.json"
    if not src_pt.is_file():
        pytest.skip(f"committed probe voice .pt absent at {src_pt}")
    tmp_voices.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src_pt, tmp_voices / src_pt.name)
    if src_json.is_file():
        shutil.copy2(src_json, tmp_voices / src_json.name)

    os.environ["QWEN_VOICES_DIR"] = str(tmp_voices)
    engine = main.QwenEngine()
    engine._voices_dir = str(tmp_voices)
    return engine


def _render(engine, *, texts, instructs, emotions):
    """One batched live-instruct forward. Returns (per_item_float, sr, rtf)."""
    items = [
        {"voice": VOICE_ID, "text": t, "instruct": ins, "emotion": e}
        for t, ins, e in zip(texts, instructs, emotions)
    ]
    res = engine.synthesize_batch("1.7b", items, live_instruct=True)
    floats = [_pcm_to_float(p) for p in res.pcms]
    rtf = (res.gen_ms / res.audio_ms) if res.audio_ms > 0 else 0.0
    return floats, res.sample_rate, rtf


def _measure(engine) -> dict:
    """Render the identity probe + the full passage and return raw measurements."""
    # 1. Identity probe — same text, the five emotion instructs, ONE batch.
    p_floats, p_sr, _ = _render(
        engine,
        texts=[PROBE_TEXT] * len(EMOTION_ORDER),
        instructs=[PHRASES[e] for e in EMOTION_ORDER],
        emotions=EMOTION_ORDER,
    )
    probe = dict(zip(EMOTION_ORDER, p_floats))
    anchor = probe["neutral"]
    identity = {
        e: round(engine.speaker_distance(anchor, p_sr, probe[e], p_sr), 4)
        for e in EMOTION_ORDER
        if e != "neutral"
    }

    # 2. Full passage — rich per-sentence instruct (the shipped path), ONE batch.
    fixture = _load_json(FIXTURE_PATH)
    sents = fixture["sentences"]
    f_floats, _f_sr, rtf = _render(
        engine,
        texts=[s["text"] for s in sents],
        instructs=[s.get("instruct") or "" for s in sents],
        emotions=[s["emotion"] for s in sents],
    )
    by_emotion: dict[str, list[float]] = {}
    for s, w in zip(sents, f_floats):
        by_emotion.setdefault(s["emotion"], []).append(_rms_dbfs(w))
    loudness = {e: round(sum(v) / len(v), 2) for e, v in by_emotion.items()}

    return {"identity": identity, "loudness_dbfs": loudness, "rtf": round(rtf, 4)}


def _bless(measured: dict) -> None:
    """Record measurements AND (guarded) the derived tolerances, identity
    cosines, and per-emotion loudness. #1995 guarded `tolerances` (a
    THRESHOLD, not a measurement); #2035 widened the same guard to
    `identity` and `loudness_dbfs` -- both are *assertion references* too:
    `test_live_instruct_golden`'s per-emotion drift check diffs a fresh
    measurement against `baseline["loudness_dbfs"][e]`, so that recorded
    figure is the CENTRE of a ±`loudness_dbfs_abs` drift window, not free
    data; the recorded `identity` cosines feed `computed_tolerances`'
    `identity_cosine_max` the same way. A bless run performed for an
    unrelated reason (e.g. re-blessing kokoro-baseline.json's transcripts in
    the same `--sidecar-only --bless` invocation) must not silently
    re-centre any of the three.

    **#2045 F1: `identity`/`loudness_dbfs` are noise-tolerant, `tolerances`
    is not.** `tolerances` is quantised (`max(0.15, id_max+0.10)`, a flat
    `4.0`, `max(1.0, rtf*1.5)`), so exact equality is the right bar and
    `epsilon` stays at `bless_guard_thresholds`' default `0.0`. `identity`/
    `loudness_dbfs` are raw stochastic measurements — `instruct-baseline.
    json`'s own `metadata.notes` records ~0.0014 identity run-to-run spread
    -- so an exact-equality guard on THOSE refuses on every honest re-bless,
    which independent review found makes #1995 worse: the operator reaches
    for `GOLDEN_REBLESS_THRESHOLDS=1` on a ROUTINE bless, and that same flag
    covers `tolerances`, silently re-authorising exactly the kind of change
    #1995 exists to catch. `IDENTITY_COSINE_EPSILON` (0.005) /
    `LOUDNESS_DBFS_EPSILON` let a within-epsilon move through --
    `describe_measurement_move` then reports what moved and by how much, and
    this function PRINTS it, so the move is loud rather than silent (#2035's
    Acceptance: "surfaced loudly enough that it cannot pass unnoticed") even
    though the write proceeds. A beyond-epsilon move still refuses exactly
    like `tolerances` does. All three guards run before any field is
    written, so a refusal on one leaves the file completely untouched -- the
    same all-or-nothing shape as `test_golden_regression._bless`'s G1/G2.

    `previously_blessed` disambiguates a genuine first bless (nothing
    recorded yet) from a previously blessed baseline that lost one of the
    GUARDED keys (e.g. a hand-resolved merge conflict) -- `existing is None`
    alone cannot tell those apart, and conflating them was the exact #2003
    shape reproduced inside this guard.

    **#2045 F5**: the probe is `any(baseline.get(k) is not None for k in
    ("rtf", "identity", "loudness_dbfs", "tolerances"))` -- ANY of the four,
    not one. An earlier revision of this fix used `bool(baseline.
    get("identity"))`, which independent review found circular for
    `label="identity"` specifically (that field IS one of the three being
    guarded, so losing exactly `identity` made the probe read "never
    blessed" and the identity guard never fired). The next revision
    narrowed the probe to `bool(baseline.get("rtf"))` alone on the theory
    that `rtf` is never itself a guarded field -- true, but STILL a single
    key: a merge conflict is exactly as likely to drop `rtf` as `identity`,
    and dropping `rtf` alone would have made ALL THREE guards read "never
    blessed" simultaneously, a WIDER blast radius than the bug it fixed
    (merely a less likely trigger). `any(...)` across all four closed that:
    as long as ONE of them survives a corruption, every guard's probe still
    correctly reads "previously blessed" -- but that revision shipped as
    `any(k in baseline for k in (...))`, presence rather than truthiness, and
    independent review of #2045 itself (F5, second pass) found THAT refuses
    the one shape `instruct-baseline.json`'s own `description` field
    prescribes for a documented first bless: all four keys present but
    explicitly `null` ("Unblessed (entries null) => the assert test SKIPs.").
    `k in baseline` reads that as "previously blessed" and every guard
    demands the flag for a scaffold that was never blessed at all. The fix
    is `baseline.get(k) is not None` -- `None` (missing OR explicit null)
    reads as absent, anything else (including a non-null falsy value, were
    one ever recorded) reads as present, so it still catches a genuinely
    DROPPED key (the merge-conflict shape this probe exists for) while no
    longer refusing an honestly-scaffolded, never-blessed baseline.
    `test_live_instruct_golden`'s own
    unblessed-SKIP below still reads `baseline.get("identity")` directly --
    that answers a DIFFERENT question ("is there recorded data to assert
    against", not "is a re-bless of a specific field safe") with no
    corresponding circularity or blind spot, so it is deliberately left as
    is rather than aligned to the same probe.

    **#2069 / D5, second half: this probe is STRICTLY WEAKER than its
    predecessor for one shape.** A baseline with all four keys present but
    explicitly `null` used to read `previously_blessed=True` under
    `any(k in baseline for k in (...))` (presence, not truthiness) and
    refuse; under `any(baseline.get(k) is not None for k in (...))` it now
    reads `previously_blessed=False` and writes blind, with no flag. That
    shape is byte-identical to the documented first-bless scaffold
    (`instruct-baseline.json`'s own `description`: "Unblessed (entries
    null) => the assert test SKIPs."), so the ambiguity between "genuinely
    never blessed" and "was blessed, then every key got nulled out" is
    real and this probe cannot resolve it -- the previous paragraph's
    framing ("no longer refusing an honestly-scaffolded, never-blessed
    baseline") is true but incomplete: it does not name the shape where the
    relaxation costs something. `metadata.blessed_at` (present once a real
    bless has run, absent from a fresh scaffold) is an available
    disambiguator this probe does not use -- left as a comment rather than
    wired in, because resolving the ambiguity properly is a different,
    larger change than documenting it (#2069's own "why filed rather than
    fixed").

    **#2060 / D1 (root cause of #2035): the flag is now SPLIT, not shared.**
    #2035 originally reused a single `GOLDEN_REBLESS_THRESHOLDS` for all
    three fields on the theory that they are "the same kind of judgement
    call". That theory is what re-opened #1995 one layer down: an operator
    setting the flag to force through a legitimate `identity` re-bless
    silently re-authorised the `rtf_max` ceiling too, since one flag armed
    both. `GOLDEN_REBLESS_THRESHOLDS` now arms `tolerances` ONLY (a
    quantised ceiling -- see #2062 / D3 above `computed_tolerances`);
    `GOLDEN_REBLESS_MEASUREMENTS` (new) arms `identity`/`loudness_dbfs` (raw
    stochastic measurements, a drift-window centre) -- different failure
    modes, different blast radius, so a legitimate re-bless of one no
    longer silently reopens the other.

    **#2060 / D4: a within-epsilon move no longer rewrites the reference.**
    Each `guard_spec` below is followed by `should_rewrite_reference`, which
    decides what gets WRITTEN independently of what the guard decided to
    ACCEPT -- `bless_guard_thresholds` returning `None` only means "this
    write is not refused", not "this write happens verbatim". A first bless
    or a flag-forced move always writes the fresh `computed` value; a
    within-epsilon move is noise and keeps `existing` untouched, so N
    consecutive within-epsilon blesses cannot walk the recorded centre
    across its own drift window the way #2060 reproduced (ten successive
    0.39 dB moves, each individually "noise", compounding to 3.90 dB with
    no refusal).

    **#2116 F1/F2 (independent review of D5): echoes are BUFFERED, and
    printed unconditionally.** The write below is all-or-nothing -- three
    `bless_guard_thresholds` calls, one write, at the very end -- but the
    original D5 revision printed each field's echo INSIDE this loop, right
    after that field's own guard passed. A later field's refusal then
    aborted the run with an earlier field's `wrote {...}` already on
    stdout and the file completely untouched: a mixed
    `tolerances`-forced / `identity`-refused bless printed "tolerances:
    FORCED ... wrote {...}" and then raised, which is exactly the class of
    lie #2060 / D4 removed from the noise line, reintroduced by D5 on the
    guard's loudest output. Every echo is now appended to `echoes` inside
    the loop and only `print`ed after `BASELINE_PATH.write_text` below has
    actually succeeded -- an exception anywhere in the loop propagates
    before a single line reaches stdout. Separately, the original revision
    gated the `describe_measurement_move` call itself behind `if epsilon >
    0 or existing_val is None` -- meant to extend the D5 echo to
    `tolerances`' absent-key branch (epsilon 0.0) without also echoing
    every ordinary already-matching `tolerances` bless. It covered the
    absent HALF of that field but not the other: a flag-forced
    `tolerances` MOVE (existing present, non-`None`, epsilon 0.0 -- the
    literal #1995 shape, `rtf_max` loosened from a contended box) still
    fell outside the gate and printed nothing, `rtf_max` moving 1.0 -> 1.35
    with stdout empty. The gate was redundant defence in the first place:
    `describe_measurement_move` already returns `None` for a genuinely
    quiet call (first bless, or every leaf identical), so it is deleted --
    every field now calls it unconditionally, which is what makes "the
    highest-stakes forced write no longer prints nothing" true for every
    guarded field, not just the absent-key half of `identity`/
    `loudness_dbfs`."""
    baseline = _load_json(BASELINE_PATH)
    id_max = max(measured["identity"].values())
    computed_tolerances = {
        # Calibrated ceilings with headroom over the on-box measurement.
        "identity_cosine_max": round(max(0.15, id_max + 0.10), 3),
        "loudness_dbfs_abs": 4.0,
        # #2062 / D3: quantised to a 0.05 step, rounded UP (see
        # `_quantise_rtf_max`'s own docstring for the float-precision
        # caveat -- "up" holds to within a float epsilon, not literally
        # always), so the ceiling should not come out meaningfully tighter
        # than the value it was derived from. Below the ~0.667 rtf cliff
        # this stays pinned at the 1.0 floor exactly as before (verified:
        # the committed baseline's rtf.batched=0.5089 -> max(1.0, 0.76335)
        # =1.0 -> ceil-to-0.05 of 1.0 is 1.0, so this needs no re-bless).
        # Above the cliff it absorbs sub-0.05 rtf noise that used to move
        # rtf_max on every honest re-bless under the exact-equality
        # tolerances guard -- see `bless_guard_thresholds`' docstring for
        # the cliff itself.
        "rtf_max": _quantise_rtf_max(max(1.0, measured["rtf"] * 1.5)),
    }
    computed_identity = {"anchor": "neutral", "cosine": measured["identity"], "max": round(id_max, 4)}
    computed_loudness = measured["loudness_dbfs"]

    # #2060 root cause / D1: two flags, not one -- see this function's
    # docstring above.
    allow_rebless_thresholds = os.environ.get("GOLDEN_REBLESS_THRESHOLDS") in ("1", "true", "TRUE")
    allow_rebless_measurements = os.environ.get("GOLDEN_REBLESS_MEASUREMENTS") in ("1", "true", "TRUE")
    previously_blessed = any(
        baseline.get(k) is not None for k in ("rtf", "identity", "loudness_dbfs", "tolerances")
    )
    # epsilon=0.0 (bless_guard_thresholds' default) for tolerances -- exact
    # equality is correct there, see this function's own docstring above.
    guard_specs = (
        ("tolerances", baseline.get("tolerances"), computed_tolerances, 0.0,
         allow_rebless_thresholds, "GOLDEN_REBLESS_THRESHOLDS"),
        ("identity", baseline.get("identity"), computed_identity, IDENTITY_COSINE_EPSILON,
         allow_rebless_measurements, "GOLDEN_REBLESS_MEASUREMENTS"),
        ("loudness_dbfs", baseline.get("loudness_dbfs"), computed_loudness, LOUDNESS_DBFS_EPSILON,
         allow_rebless_measurements, "GOLDEN_REBLESS_MEASUREMENTS"),
    )
    values_to_write: dict = {}
    # #2116 F1 (independent review): echoes used to print INSIDE this loop,
    # before the write below -- so a later field's refusal could leave
    # `wrote {...}` already on stdout while the file stayed byte-identical
    # (the guard is all-or-nothing; the write only happens once, after every
    # field is accepted). Buffered here and flushed only once `write_text`
    # below has actually succeeded, so stdout can never claim a write that
    # didn't happen -- exactly the class of lie #2060 / D4 removed from the
    # noise line, reintroduced by D5 on the guard's loudest output.
    echoes: list[str] = []
    for label, existing_val, computed_val, epsilon, allow_flag, flag_name in guard_specs:
        guard_reason = bless_guard_thresholds(
            existing_val,
            computed_val,
            previously_blessed=previously_blessed,
            allow_rebless_thresholds=allow_flag,
            label=label,
            epsilon=epsilon,
            flag_name=flag_name,
        )
        if guard_reason is not None:
            raise AssertionError(guard_reason)
        # #2116 F2 (independent review): no `if epsilon > 0 or existing_val
        # is None` gate here -- `describe_measurement_move` already returns
        # `None` when there is nothing to report (a genuine first bless, or
        # every leaf identical), so a caller-side gate is redundant defence
        # that can only ever narrow it. It DID narrow it: it covered the
        # absent-key branch but not a flag-forced `tolerances` MOVE (existing
        # present, epsilon 0.0) -- exactly the #1995 shape this whole
        # mechanism exists to catch (rtf_max 1.0 -> 1.35 written with stdout
        # empty). Calling this unconditionally for every field is what makes
        # "the highest-stakes forced write no longer prints nothing" true.
        echo = describe_measurement_move(
            existing_val,
            computed_val,
            epsilon=epsilon,
            flag_name=flag_name,
            previously_blessed=previously_blessed,
        )
        if echo is not None:
            if existing_val is None:
                # No "before" to diff against -- a distinct shape from
                # both a noise line and a normal forced-move line.
                echoes.append(f"[golden-bless] {label}: {echo}")
            else:
                echoes.append(f"[golden-bless] {label} moved {echo}")
        # #2060 / D4: what gets WRITTEN is decided independently of what the
        # guard just ACCEPTED -- a within-epsilon move keeps `existing`.
        values_to_write[label] = (
            computed_val
            if should_rewrite_reference(existing_val, computed_val, epsilon=epsilon)
            else existing_val
        )

    baseline["tolerances"] = values_to_write["tolerances"]
    baseline["identity"] = values_to_write["identity"]
    baseline["loudness_dbfs"] = values_to_write["loudness_dbfs"]
    baseline["rtf"] = {"batched": measured["rtf"]}
    # blessed_at left for the committer to stamp — the harness has no clock.
    BASELINE_PATH.write_text(json.dumps(baseline, indent=2) + "\n", encoding="utf-8")
    # #2116 F1: only echo AFTER the write above has actually landed.
    for line in echoes:
        print(line)


def _assert_against_baseline(measured: dict) -> None:
    """Read the committed baseline and assert `measured` stays within its
    tolerances, or SKIP if there's nothing to assert against yet. Split out
    of `test_live_instruct_golden` (#2061 / D2) so the unblessed-SKIP guard
    is drivable as a plain function call with no GPU -- the same technique
    `test_instruct_bless_gating.py` uses to drive `_bless()` directly."""
    baseline = _load_json(BASELINE_PATH)
    # #2045 F5: this reads `identity` specifically, NOT `_bless()`'s
    # `any(...)` probe above -- deliberately, not an oversight. `_bless()`'s
    # probe answers "has this baseline EVER been blessed" (any one of the
    # four guarded/written keys survives a corruption), which is the right
    # question for deciding whether an omission is a first bless or #2003
    # corruption. This SKIP answers a narrower, different question: "do I
    # have `identity` data to assert against" -- the loop right below reads
    # `tol["identity_cosine_max"]` via `measured["identity"]` and
    # `base_L[e]`, so `identity` specifically (not `rtf` alone) is the
    # signal this first check keys off. No circularity here to fix: unlike
    # `_bless()`'s guard, this is a read-only skip check, not itself
    # deciding whether to write `identity`.
    if not baseline.get("identity"):
        pytest.skip(
            "instruct-baseline.json is unblessed. Bless on a GPU box: "
            "npm run test:golden-audio -- --bless --sidecar-only"
        )

    # #2061 / D2, widened by #2116 F3/F4 (independent review): `tolerances`
    # and `loudness_dbfs` are each read below (`tol["identity_cosine_max"]`,
    # `tol["loudness_dbfs_abs"]`, `tol["rtf_max"]`, `base_L[e]`) and each can
    # carry the SAME two corruption shapes a hand-resolved merge conflict
    # produces just as easily on either field: dropped outright (`None`) or
    # collapsed to a non-dict scalar/list (#2061's OTHER guarded shape on
    # the bless side, here reachable on the ASSERT side instead -- `tol`
    # non-`None` but non-dict sailed past a bare `is None` check and raised
    # `TypeError` on the first subscript below). `isinstance(..., dict)`
    # catches both in one check per field, taking this SAME documented SKIP
    # path rather than raising `KeyError` or `TypeError`.
    tol = baseline.get("tolerances")
    base_L = baseline.get("loudness_dbfs")
    if not isinstance(tol, dict) or not isinstance(base_L, dict):
        pytest.skip(
            "instruct-baseline.json is unblessed. Bless on a GPU box: "
            "npm run test:golden-audio -- --bless --sidecar-only"
        )

    failures: list[str] = []

    # --- Identity stability across instructs ---------------------------------
    id_ceiling = float(tol["identity_cosine_max"])
    for e, dist in measured["identity"].items():
        if dist > id_ceiling:
            failures.append(f"identity[{e}]: cosine {dist:.4f} > {id_ceiling} (voice drifted under instruct)")

    # --- Delivery loudness: directional gain guards (robust to sampling) -----
    L = measured["loudness_dbfs"]
    if "whisper" in L and "neutral" in L and not (L["whisper"] < L["neutral"]):
        failures.append(f"loudness: whisper ({L['whisper']}) not quieter than neutral ({L['neutral']})")
    if "sad" in L and "neutral" in L and not (L["sad"] < L["neutral"]):
        failures.append(f"loudness: sad ({L['sad']}) not quieter than neutral ({L['neutral']})")
    if "angry" in L and "neutral" in L and not (L["angry"] > L["neutral"]):
        failures.append(f"loudness: angry ({L['angry']}) not louder than neutral ({L['neutral']})")

    # --- Delivery loudness: per-emotion drift vs blessed ---------------------
    dbfs_abs = float(tol["loudness_dbfs_abs"])
    for e, val in L.items():
        if e in base_L and abs(val - base_L[e]) > dbfs_abs:
            failures.append(f"loudness[{e}]: {val} dBFS drifted > {dbfs_abs} dB from blessed {base_L[e]}")

    # --- Batched RTF baseline ------------------------------------------------
    rtf_max = float(tol["rtf_max"])
    if measured["rtf"] > rtf_max:
        failures.append(f"rtf: batched {measured['rtf']:.3f} > ceiling {rtf_max} (throughput regressed)")

    assert not failures, "Live-instruct golden mismatches:\n  " + "\n  ".join(failures)


def test_live_instruct_golden():
    if not _qwen_weights_present():
        pytest.skip("Qwen weights / CUDA absent — run on a box with the 1.7B-Base weights.")

    with tempfile.TemporaryDirectory(prefix="instruct_golden_") as td:
        engine = _make_engine(Path(td) / "voices")
        try:
            measured = _measure(engine)
        finally:
            # Leave the GPU clean for the next golden (mirrors test_qwen3's
            # explicit unload — the idle watchdog doesn't run under pytest).
            try:
                engine.unload_base17()
            except Exception:
                pass

    if os.environ.get("GOLDEN_BLESS") in ("1", "true", "TRUE"):
        _bless(measured)
        pytest.skip("GOLDEN_BLESS set — recorded instruct-baseline.json (not asserting this run).")

    _assert_against_baseline(measured)
