"""#6605 — a model already loaded on Apple's GPU is inside the used memory, so a
later request asks only for its working memory. Fake probe and fake models."""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace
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


def _decide(
    path: str, free: int, engine: str, model: Optional[str] = None, cfg: Optional[dict] = None, probe=None
) -> dict:
    pc = main.PlacementController(
        probe=probe or (lambda: _mac(free)),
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


# --- under #6417's admission rules ------------------------------------------


@pytest.mark.parametrize("path", PATHS)
def test_a_model_admitted_onto_mps_0_is_still_credited(path, coqui, qwen):
    """Admission hands the engine "mps:0", not "mps"."""
    coqui("mps:0")
    assert _decide(path, 3000, "coqui") == ON_MPS
    qwen("mps:0", _base=object())
    assert _decide(path, 2500, "qwen") == ON_MPS


def test_the_soft_recycle_threshold_is_not_applied_to_a_mac(monkeypatch):
    """Its row's total is the host's memory, not a card's."""
    ledger = main.ReservationLedger(soft_capacity_mib=lambda total: total // 4)
    mac, card = [("mps:0", 6000, 8192)], [("cuda:0", 6000, 8192)]
    assert ledger.best_fit(mac, 3584, 500, load=True) == "mps:0"
    assert ledger.best_fit(card, 3584, 500, load=True) is None


def _reserve(free: int, model: Optional[str], retry: bool) -> dict:
    """A Qwen load on a Mac through the module's own admission, which carries
    the two-tier rule."""
    pc = main.PlacementController(
        probe=lambda: _mac(free),
        footprints=main.FootprintTable(),
        ledger=main.ReservationLedger(soft_capacity_mib=main._soft_capacity_mib),
        reserve_mb=lambda: 500,
        is_resident=main._is_resident,
        own_resident_tier=main._own_resident_tier,
        idle_evict_steps=main._idle_evict_steps,
        add_load_steps=main._add_load_steps,
        will_load=main._will_load_model,
        kept_tier_card=main._kept_qwen_tier_card,
    )

    async def body() -> dict:
        async with pc.reservation("qwen", model, {}, cpu_capable=False, heavy=True, retry=retry) as adm:
            return adm

    return asyncio.run(body())


def test_the_second_qwen_tier_loads_beside_the_first_on_a_mac_retry(qwen):
    eng = qwen(_base=object())
    assert "noCapacity" in _reserve(5500, BASE17, retry=False)
    assert _reserve(5500, BASE17, retry=True) == ON_MPS
    assert eng._base is not None


def test_a_retry_still_needs_room_for_the_weights_to_load(qwen):
    qwen(_base=object())
    assert "noCapacity" in _reserve(3000, BASE17, retry=True)


def test_a_loaded_06_is_not_counted_twice_on_a_mac_retry(qwen):
    qwen(_base=object(), _base17=object(), _base17_weights_mb=100)
    assert "noCapacity" in _reserve(1000, None, retry=True)


def test_a_large_measured_other_tier_is_limited_on_a_mac_retry(qwen):
    qwen(_base=object(), _base_weights_mb=7000)
    assert "noCapacity" in _reserve(3500, BASE17, retry=True)


# --- memory Metal's allocator keeps -----------------------------------------


class _Metal:
    """torch.mps on a Mac with `free` MB before this process holds anything."""

    def __init__(self, free: int = 0, total: int = 8192, weights: int = 0, cached: int = 0):
        self.free_before, self.total, self.weights, self.cached = free, total, weights, cached
        self.emptied = 0

    def probe(self) -> list[dict]:
        rows = _mac(self.free_before - self.weights - self.cached)
        return [{**row, "totalMb": self.total} for row in rows]

    def current_allocated_memory(self) -> int:
        return self.weights * 1_048_576

    def driver_allocated_memory(self) -> int:
        return (self.weights + self.cached) * 1_048_576

    def empty_cache(self) -> None:
        self.emptied += 1
        self.cached = 0


def _flag(value: bool) -> SimpleNamespace:
    return SimpleNamespace(is_available=lambda: value)


@pytest.fixture
def metal(monkeypatch):
    def build(mps: object = None, available: bool = True, cuda: object = None, **mac) -> _Metal:
        alloc = _Metal(**mac)
        torch = SimpleNamespace(
            backends=SimpleNamespace(mps=_flag(available)),
            cuda=cuda or _flag(False),
            version=SimpleNamespace(hip=None),
        )
        if mps is not False:
            torch.mps = mps or alloc
        monkeypatch.setitem(sys.modules, "torch", torch)
        return alloc

    return build


def _ask(path: str, mac: _Metal, engine: str = "coqui", model: Optional[str] = None) -> dict:
    return _decide(path, 0, engine, model, probe=mac.probe)


@pytest.mark.parametrize("path", PATHS)
@pytest.mark.parametrize(
    "free,total,cached", [(4100, 8192, 700), (5000, 16384, 1200), (6000, 16384, 1784)]
)
def test_line_two_and_a_reload_after_stop_fit_what_line_one_fitted(path, free, total, cached, metal, coqui):
    mac = metal(free=free, total=total)
    eng = coqui(loaded=False)
    assert _ask(path, mac) == ON_MPS

    eng._tts, eng._torch = object(), sys.modules["torch"]
    mac.weights, mac.cached = 1800, cached
    assert _ask(path, mac) == ON_MPS  # line 2

    mac.weights = 0  # the dropped model's tensors
    eng.unload()
    assert (mac.emptied, mac.cached) == (1, 0)
    assert _ask(path, mac) == ON_MPS  # reload


@pytest.mark.parametrize("path", PATHS)
def test_cached_memory_counts_with_no_model_loaded(path, metal, coqui):
    coqui(loaded=False)
    assert _ask(path, metal(free=4100, cached=700)) == ON_MPS


@pytest.mark.parametrize("path", PATHS)
def test_a_loaded_qwen_is_credited_with_its_cached_memory(path, metal, qwen):
    qwen(_base=object())
    assert _ask(path, metal(free=3700, weights=1200, cached=1500), "qwen") == ON_MPS


@pytest.mark.parametrize("path", PATHS)
def test_a_real_shortage_is_still_refused_and_the_cache_given_back(path, metal, coqui):
    coqui()
    mac = metal(free=3000, weights=1800, cached=200)
    assert _ask(path, mac) == _refused(3584 - 1800 - 200)
    assert mac.emptied == 1
    assert _ask(path, mac) == _refused(3584 - 1800)  # nothing cached any more


@pytest.mark.parametrize("engine,model", [("kokoro", "kokoro-v1"), ("asr", None), ("spk", None)])
def test_an_engine_that_does_not_use_torch_on_mps_gets_no_cache_credit(engine, model, metal):
    metal(cached=1000)
    assert main._own_resident_tier(engine, model, {})[1] == 0


def _no_answer() -> int:
    raise RuntimeError("no Metal")


@pytest.mark.parametrize(
    "setup",
    [
        dict(mps=False),
        dict(available=False),
        dict(mps=SimpleNamespace(driver_allocated_memory=_no_answer, empty_cache=_no_answer)),
        dict(
            mps=SimpleNamespace(
                driver_allocated_memory=lambda: 0,
                current_allocated_memory=lambda: 10**9,
                empty_cache=lambda: None,
            )
        ),
    ],
    ids=["no-torch-mps", "mps-unavailable", "raises", "negative"],
)
def test_without_a_reading_nothing_extra_is_credited(setup, metal, coqui):
    coqui()
    metal(cached=1000, **setup)
    assert main._own_resident_tier("coqui", None, {}) == (None, 1800, "mps:0")


def _reclaim_coqui(coqui, qwen) -> None:
    eng = coqui()
    eng._torch = sys.modules["torch"]
    eng.unload()


def _reclaim_qwen(coqui, qwen) -> None:
    qwen(_base=object()).unload()


def _reclaim_design(coqui, qwen) -> None:
    qwen(_design=object()).unload_design()


def _reclaim_idle_design(coqui, qwen) -> None:
    eng = qwen(_design=object())
    eng._design_last_used = float("-inf")
    assert eng.maybe_free_idle_design(0)


RECLAIMS = {
    "shared": lambda coqui, qwen: main._reclaim_host_and_vram(),
    "stranded": lambda coqui, qwen: main._reclaim_device_cache("mps:0"),
    "coqui": _reclaim_coqui,
    "qwen": _reclaim_qwen,
    "design": _reclaim_design,
    "idle-design": _reclaim_idle_design,
}


@pytest.mark.parametrize("name", RECLAIMS)
def test_every_reclaim_empties_the_metal_cache(name, metal, coqui, qwen):
    mac = metal()
    RECLAIMS[name](coqui, qwen)
    assert mac.emptied == 1


@pytest.mark.parametrize("name", RECLAIMS)
def test_on_a_card_only_the_card_cache_is_emptied(name, metal, coqui, qwen):
    emptied: list[int] = []
    cuda = SimpleNamespace(is_available=lambda: True, empty_cache=lambda: emptied.append(1))
    mac = metal(available=False, cuda=cuda)
    RECLAIMS[name](coqui, qwen)
    assert (len(emptied), mac.emptied) == (1, 0)


@pytest.mark.parametrize("name", RECLAIMS)
def test_a_failing_metal_cache_never_fails_a_reclaim(name, metal, coqui, qwen):
    metal(mps=SimpleNamespace(empty_cache=_no_answer))
    RECLAIMS[name](coqui, qwen)


def test_the_weights_limit_does_not_trim_the_cache(metal, coqui):
    coqui()
    metal(weights=1800, cached=5000)
    assert main._own_resident_tier("coqui", None, {}) == (None, 1800 + 5000, "mps:0")


@pytest.mark.parametrize("name", RECLAIMS)
def test_without_a_graphics_device_no_cache_is_emptied(name, metal, coqui, qwen):
    mac = metal(available=False)
    RECLAIMS[name](coqui, qwen)
    assert mac.emptied == 0
