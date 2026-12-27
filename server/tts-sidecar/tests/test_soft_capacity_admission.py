"""#6417 — a model LOAD aims to stay under the soft recycle threshold.

Admission for an op that would load a model measures capacity against the soft
recycle threshold (90 % of the card by default), so the eviction ladder frees
idle models until the new one fits under it. A load that still does not fit
under it, but fits the raw capacity, is admitted anyway with a warning."""
from __future__ import annotations

import asyncio
import logging
import sys
from pathlib import Path

import pytest

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import main  # noqa: E402

CARD_MIB = 8188
SOFT_MIB = 7369

_RAN = object()


def run_case(coro):
    assert asyncio.run(coro) is _RAN, "async test body did not run to completion"


def card(free):
    return {"kind": "cuda", "index": 0, "label": "g", "totalMb": CARD_MIB, "freeMb": free}


def make(state, peak, steps=(), soft=SOFT_MIB, loads=True):
    """`state` = {"free": MiB}; the fake probe reads it live, so a fake eviction
    step frees memory by writing it."""
    fp = type("F", (), {"peak_mb": lambda *_: peak, "record": lambda *_: None})()
    return main.PlacementController(
        probe=lambda: [card(state["free"])],
        footprints=fp,
        ledger=main.ReservationLedger(soft_capacity_mib=lambda total: soft),
        reserve_mb=lambda: 500,
        idle_evict_steps=lambda dk, eng: list(steps),
        is_resident=lambda e: None,
        reclaim=lambda dk: False,
        will_load=lambda engine, model, cfg: loads,
    )


def step(state, name, free_after, ran):
    def run():
        state["free"] = free_after
        ran.append(name)
        return True

    return main.EvictStep(name, None, run)


def warnings_of(caplog):
    return [
        r.getMessage()
        for r in caplog.records
        if r.levelno == logging.WARNING and "soft recycle threshold" in r.getMessage()
    ]


async def resolve(pc, engine="qwen", model="1.7b", cpu_capable=False, heavy=True):
    async with pc.reservation(engine, model, {}, cpu_capable=cpu_capable, heavy=heavy) as adm:
        return adm


def test_soft_capacity_mib_converts_from_decimal_mb(monkeypatch):
    monkeypatch.delenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", raising=False)
    assert main._soft_capacity_mib(CARD_MIB) == SOFT_MIB


def test_soft_capacity_mib_is_none_when_disabled(monkeypatch):
    monkeypatch.setenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", "0")
    assert main._soft_capacity_mib(CARD_MIB) is None


@pytest.mark.parametrize("value", ["nan", "inf"])
def test_soft_capacity_mib_is_none_for_a_non_finite_override(monkeypatch, value):
    monkeypatch.setenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", value)
    assert main._soft_capacity_mib(CARD_MIB) is None


def test_placement_ledger_has_the_soft_capacity(monkeypatch):
    monkeypatch.delenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", raising=False)
    assert main._placement.ledger.soft_capacity(CARD_MIB) == SOFT_MIB
    assert main._placement.will_load is main._will_load_model


def test_over_soft_load_with_nothing_to_free_is_admitted_with_a_warning(caplog):
    pc = make({"free": 4600}, peak=4000)

    async def body():
        adm = await resolve(pc)
        assert adm == {"device": "cuda:0"}
        [line] = warnings_of(caplog)
        assert "qwen" in line and "1.7b" in line
        assert "4000 MiB" in line and "7369 MiB" in line
        return _RAN

    run_case(body())


def test_a_warm_op_is_checked_as_before(caplog):
    pc = make({"free": 4600}, peak=4000, loads=False)

    async def body():
        assert await resolve(pc) == {"device": "cuda:0"}
        assert warnings_of(caplog) == []
        return _RAN

    run_case(body())


def test_ladder_frees_for_the_soft_target(caplog):
    state, ran = {"free": 4600}, []
    pc = make(state, peak=4000, steps=[step(state, "a", 7000, ran)])

    async def body():
        assert await resolve(pc) == {"device": "cuda:0"}
        assert ran == ["a"]
        assert warnings_of(caplog) == []
        return _RAN

    run_case(body())


def test_ladder_runs_on_until_the_soft_target_is_met(caplog):
    state, ran = {"free": 3000}, []
    pc = make(state, peak=4000, steps=[step(state, "a", 4600, ran), step(state, "b", 7000, ran)])

    async def body():
        assert await resolve(pc) == {"device": "cuda:0"}
        assert ran == ["a", "b"]
        assert warnings_of(caplog) == []
        return _RAN

    run_case(body())


def test_a_load_over_the_raw_capacity_is_still_no_capacity(caplog):
    state, ran = {"free": 2000}, []
    pc = make(state, peak=4000, steps=[step(state, "a", 3000, ran)])

    async def body():
        adm = await resolve(pc)
        assert adm == {"noCapacity": {"neededMb": 4000, "deviceKey": "cuda:0"}}
        assert warnings_of(caplog) == []
        return _RAN

    run_case(body())


def test_cpu_capable_load_over_soft_stays_on_the_gpu(caplog):
    pc = make({"free": 4600}, peak=4000)

    async def body():
        adm = await resolve(pc, engine="kokoro", model=None, cpu_capable=True, heavy=False)
        assert adm == {"device": "cuda:0"}
        assert len(warnings_of(caplog)) == 1
        return _RAN

    run_case(body())


def test_no_soft_capacity_admits_as_before(caplog):
    pc = make({"free": 4600}, peak=4000, soft=None)

    async def body():
        assert await resolve(pc) == {"device": "cuda:0"}
        assert warnings_of(caplog) == []
        return _RAN

    run_case(body())


class _Fake:
    def __init__(self, **attrs):
        self.__dict__.update(attrs)


LOADED = object()


@pytest.mark.parametrize(
    "engine,model,cfg,attrs,expected",
    [
        ("kokoro", None, {}, {"_kokoro": None}, True),
        ("kokoro", None, {}, {"_kokoro": LOADED}, False),
        ("coqui", None, {}, {"_tts": None}, True),
        ("coqui", None, {}, {"_tts": LOADED}, False),
        ("qwen", "1.7b", {"op": "design"}, {"_design": None, "_base17": LOADED}, True),
        ("qwen", "1.7b", {"op": "design"}, {"_design": LOADED, "_base17": None}, False),
        ("qwen", "1.7b", {"op": "mint"}, {"_base17": None, "_design": LOADED}, True),
        ("qwen", "1.7b", {}, {"_base17": LOADED, "_base": None}, False),
        ("qwen", "0.6b", {"op": "clone"}, {"_base": None, "_base17": LOADED}, True),
        ("qwen", None, {}, {"_base": LOADED}, False),
        ("asr", None, {}, {}, False),
        ("spk", None, {}, {}, False),
        ("nonsense", None, {}, {}, False),
        ("qwen", None, {}, {}, False),  # AttributeError -> False
    ],
)
def test_will_load_model(monkeypatch, engine, model, cfg, attrs, expected):
    monkeypatch.setitem(main.ENGINES, engine, _Fake(**attrs))
    assert main._will_load_model(engine, model, cfg) is expected


# ── #6417 — the Kokoro step: freed for a model load only ──────────────────


class _StubKokoro:
    """Stands in for kokoro-onnx. `create()` records whether a synth claim is held."""

    def __init__(self, engine):
        self.engine = engine
        self.busy_during_create = None

    def create(self, text, voice, speed, lang):
        self.busy_during_create = self.engine._in_flight.busy
        return [0.0, 0.0], 24000


def fake_kokoro(monkeypatch, device="cuda:0"):
    k = main.KokoroEngine()
    k._kokoro = _StubKokoro(k)
    k._device = device
    monkeypatch.setitem(main.ENGINES, "kokoro", k)
    # `unload()` rebinds this module global; restore it after the test.
    monkeypatch.setattr(main, "_cuda_verification_state", main._cuda_verification_state)
    monkeypatch.setattr(main, "_reclaim_host_and_vram", lambda: None)
    return k


def coqui_step():
    return main.EvictStep("coqui", "coqui", lambda: False)


def test_kokoro_maybe_free_idle_frees_an_idle_model(monkeypatch):
    k = fake_kokoro(monkeypatch)
    reclaimed = []
    monkeypatch.setattr(main, "_reclaim_host_and_vram", lambda: reclaimed.append(True))
    assert k.maybe_free_idle(0.0) is True
    assert k._kokoro is None
    assert reclaimed == [True]


def test_kokoro_maybe_free_idle_declines_while_a_synth_is_claimed(monkeypatch):
    k = fake_kokoro(monkeypatch)
    with k._in_flight.claim():
        assert k.maybe_free_idle(0.0) is False
    assert k._kokoro is not None


def test_kokoro_maybe_free_idle_declines_when_not_loaded(monkeypatch):
    k = fake_kokoro(monkeypatch)
    k._kokoro = None
    assert k.maybe_free_idle(0.0) is False


def test_kokoro_maybe_free_idle_declines_a_recently_used_model(monkeypatch):
    k = fake_kokoro(monkeypatch)
    k.synthesize("kokoro", "af_heart", "hi")
    assert k.maybe_free_idle(60.0) is False
    assert k._kokoro is not None


def test_kokoro_synthesize_claims_the_counter_for_load_and_forward(monkeypatch):
    k = fake_kokoro(monkeypatch)
    stub = k._kokoro
    busy_during_load = []
    monkeypatch.setattr(k, "_ensure_loaded", lambda model: busy_during_load.append(k._in_flight.busy))
    k.synthesize("kokoro", "af_heart", "hi")
    assert busy_during_load == [True]
    assert stub.busy_during_create is True
    assert k._in_flight.busy is False


@pytest.mark.parametrize("with_coqui,expected", [(True, ["asr", "kokoro", "coqui"]), (False, ["asr", "kokoro"])])
def test_load_steps_put_kokoro_before_coqui(monkeypatch, with_coqui, expected):
    k = fake_kokoro(monkeypatch)
    steps = [main.EvictStep("asr", "asr", lambda: False)] + ([coqui_step()] if with_coqui else [])
    got = main._add_load_steps("cuda:0", "qwen", "1.7b", {}, steps)
    assert [s.name for s in got] == expected
    added = got[1]
    assert added.reserved_key == "kokoro"
    assert added.run() is True
    assert k._kokoro is None


@pytest.mark.parametrize(
    "engine,device", [("kokoro", "cuda:0"), ("qwen", "cpu"), ("qwen", "cuda:1")]
)
def test_load_steps_add_nothing_when_kokoro_cannot_help(monkeypatch, engine, device):
    fake_kokoro(monkeypatch, device=device)
    got = main._add_load_steps("cuda:0", engine, None, {}, [coqui_step()])
    assert [s.name for s in got] == ["coqui"]


def kokoro_controller(monkeypatch, free, free_after, loads=True):
    """A controller wired to the real load-step function, with an idle fake
    Kokoro whose unload leaves `free_after` MiB free."""
    state = {"free": free}
    k = fake_kokoro(monkeypatch)
    monkeypatch.setattr(main, "_reclaim_host_and_vram", lambda: state.update(free=free_after))
    pc = make(state, peak=4000, loads=loads)
    pc.add_load_steps = main._add_load_steps
    return pc, k


def test_a_load_frees_an_idle_kokoro_to_get_under_the_threshold(monkeypatch, caplog):
    pc, k = kokoro_controller(monkeypatch, free=4600, free_after=7000)

    async def body():
        assert await resolve(pc) == {"device": "cuda:0"}
        assert k._kokoro is None
        assert warnings_of(caplog) == []
        return _RAN

    run_case(body())


def test_a_load_still_over_after_freeing_kokoro_is_admitted_with_a_warning(monkeypatch, caplog):
    pc, k = kokoro_controller(monkeypatch, free=4600, free_after=4700)

    async def body():
        assert await resolve(pc) == {"device": "cuda:0"}
        assert k._kokoro is None
        assert len(warnings_of(caplog)) == 1
        return _RAN

    run_case(body())


# 4600 MiB free: over the threshold only. 3000 MiB: short of the card, so a warm
# op does walk the eviction ladder — and must still leave Kokoro alone.
@pytest.mark.parametrize("free", [4600, 3000])
def test_a_warm_op_never_unloads_kokoro(monkeypatch, free):
    pc, k = kokoro_controller(monkeypatch, free=free, free_after=7000, loads=False)

    async def body():
        await resolve(pc)
        assert k._kokoro is not None
        return _RAN

    run_case(body())


def test_admit_never_unloads_kokoro(monkeypatch):
    pc, k = kokoro_controller(monkeypatch, free=3000, free_after=7000)

    async def body():
        await pc.admit("qwen", "1.7b", {}, cpu_capable=False, heavy=True)
        assert k._kokoro is not None
        return _RAN

    run_case(body())


def test_placement_is_wired_to_the_load_steps():
    assert main._placement.add_load_steps is main._add_load_steps
