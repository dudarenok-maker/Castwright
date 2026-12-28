"""#6605 — a model already loaded on Apple's GPU is inside the used memory, so a
later request asks only for its working memory. Fake probe and fake models."""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Optional

import pytest

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import main  # noqa: E402

PATHS = ["admit", "reservation"]
BASE17 = "qwen3-tts-1.7b-base"


def _mac(free: int) -> list[dict]:
    """An 8 GB Mac. The reserve on it is 410 MB."""
    return [
        {"kind": "mps", "index": 0, "label": "apple-mps", "totalMb": 8192, "freeMb": free},
        {"kind": "cpu", "index": 0, "label": "cpu", "totalMb": 8192, "freeMb": free},
    ]


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.delenv("COQUI_DEVICE", raising=False)
    monkeypatch.delenv("QWEN_DEVICE", raising=False)


@pytest.fixture
def coqui(monkeypatch):
    def build(device: str = "mps", loaded: bool = True) -> main.CoquiEngine:
        eng = main.CoquiEngine()
        eng._tts = object() if loaded else None
        eng._device = eng._resolved_device = device
        monkeypatch.setitem(main.ENGINES, "coqui", eng)
        return eng

    return build


@pytest.fixture
def qwen(monkeypatch):
    def build(device: str = "mps", **models) -> main.QwenEngine:
        eng = main.QwenEngine()
        eng._device = device
        for name, value in models.items():
            setattr(eng, name, value)
        monkeypatch.setitem(main.ENGINES, "qwen", eng)
        return eng

    return build


def _decide(path: str, free: int, engine: str, model: Optional[str] = None, cfg: Optional[dict] = None) -> dict:
    pc = main.PlacementController(
        probe=lambda: _mac(free),
        footprints=main.FootprintTable(),
        ledger=main.ReservationLedger(),
        reserve_mb=lambda: 500,
        is_resident=main._is_resident,
        own_resident_tier=main._own_resident_tier,
    )
    cap = main._ENGINE_CAPACITY_PROFILE[engine]

    async def body() -> dict:
        if path == "admit":
            return await pc.admit(engine, model, cfg or {}, cap["cpu_capable"], cap["heavy"])
        async with pc.reservation(
            engine, model, cfg or {}, cpu_capable=cap["cpu_capable"], heavy=cap["heavy"]
        ) as adm:
            return adm

    return asyncio.run(body())


ON_MPS = {"device": "mps:0"}


def _refused(needed: int) -> dict:
    return {"noCapacity": {"neededMb": needed, "deviceKey": "mps:0"}}


@pytest.mark.parametrize("path", PATHS)
def test_loaded_coqui_asks_only_for_its_working_memory(path, coqui):
    coqui()
    assert _decide(path, 3000, "coqui") == ON_MPS


@pytest.mark.parametrize("path", PATHS)
def test_loaded_coqui_is_still_refused_without_working_memory(path, coqui):
    coqui()
    assert _decide(path, 1500, "coqui") == _refused(3584 - 1800)


@pytest.mark.parametrize("path", PATHS)
def test_unloading_coqui_asks_for_the_whole_model_again(path, coqui):
    eng = coqui()
    eng.unload()
    assert _decide(path, 3000, "coqui")["noCapacity"]["neededMb"] == 3584


@pytest.mark.parametrize("path", PATHS)
def test_coqui_that_fell_back_to_the_cpu_holds_nothing_on_mps(path, coqui):
    coqui("cpu")
    assert _decide(path, 3000, "coqui")["noCapacity"]["neededMb"] == 3584


@pytest.mark.parametrize("path", PATHS)
def test_loaded_qwen_06_is_credited_on_mps(path, qwen):
    qwen(_base=object())
    assert _decide(path, 2500, "qwen") == ON_MPS
    assert _decide(path, 1000, "qwen") == _refused(3072 - 1200)


@pytest.mark.parametrize("path", PATHS)
def test_loaded_qwen_17_is_credited_on_mps(path, qwen):
    qwen(_base17=object())
    assert _decide(path, 4000, "qwen", BASE17) == ON_MPS
    assert "noCapacity" in _decide(path, 2000, "qwen", BASE17)


@pytest.mark.parametrize("path", PATHS)
def test_loaded_qwen_design_is_credited_on_mps(path, qwen):
    qwen(_design=object(), _base=object())
    assert _decide(path, 2000, "qwen", BASE17, {"op": "design"}) == ON_MPS


@pytest.mark.parametrize("path", PATHS)
def test_a_large_measured_size_never_removes_the_working_memory_check(path, qwen):
    """Weights measured on Apple's GPU can exceed the booked peak."""
    qwen(_base17=object(), _base17_weights_mb=7000)
    assert "noCapacity" in _decide(path, 1000, "qwen", BASE17)


def test_the_06_credit_is_for_mps_only(qwen):
    """cuda decisions stay as they were."""
    qwen("cuda:0", _base=object())
    assert main._own_resident_tier("qwen", None, {}) == ("qwen.base", 0, "cuda:0")
