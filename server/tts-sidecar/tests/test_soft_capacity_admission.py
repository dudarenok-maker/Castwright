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
