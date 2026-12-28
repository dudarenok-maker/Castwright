"""#6605 — a model already loaded on Apple's GPU is inside the used memory, so a
later request asks only for its working memory. Fake probe and fake models."""
from __future__ import annotations

import asyncio
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Optional

import httpx
import numpy as np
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
# Never credited: it is emptied when a request would otherwise be refused.


class _Metal:
    """torch.mps on a Mac with `free` MB before this process holds anything."""

    def __init__(self, free: int = 0, total: int = 8192, weights: int = 0, cached: int = 0):
        self.free_before, self.total, self.weights, self.cached = free, total, weights, cached
        self.emptied = 0

    def probe(self) -> list[dict]:
        rows = _mac(self.free_before - self.weights - self.cached)
        return [{**row, "totalMb": self.total} for row in rows]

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


def _controller(mac: _Metal) -> main.PlacementController:
    return main.PlacementController(
        probe=mac.probe,
        footprints=main.FootprintTable(),
        ledger=main.ReservationLedger(),
        reserve_mb=lambda: 500,
        is_resident=main._is_resident,
        own_resident_tier=main._own_resident_tier,
        idle_evict_steps=main._idle_evict_steps,
    )


async def _ask(
    pc: main.PlacementController, engine: str = "coqui", model: Optional[str] = None, pinned: Optional[str] = None
) -> dict:
    async with pc.reservation(engine, model, {}, cpu_capable=False, heavy=True, pinned=pinned) as adm:
        return adm


@pytest.mark.parametrize(
    "free,total,cached,reclaims_per_line", [(4100, 8192, 700, 1), (5000, 16384, 1200, 1), (6000, 16384, 1784, 0)]
)
def test_four_quick_lines_and_a_reload_after_stop(free, total, cached, reclaims_per_line, metal, coqui):
    """One controller, so no time passes between the lines."""
    mac = metal(free=free, total=total)
    eng = coqui(loaded=False)

    async def body() -> None:
        pc = _controller(mac)
        assert await _ask(pc) == ON_MPS
        assert mac.emptied == 0  # line 1 fits as it is
        eng._tts, eng._torch = object(), sys.modules["torch"]
        mac.weights = 1800
        for line in (2, 3, 4):
            mac.cached, before = cached, mac.emptied  # what the last line left
            assert await _ask(pc) == ON_MPS, line
            assert mac.emptied - before == reclaims_per_line, line

        mac.cached, mac.weights = cached, 0  # Stop: the model's tensors go
        eng.unload()
        assert mac.cached == 0
        before = mac.emptied
        assert await _ask(pc) == ON_MPS
        assert mac.emptied == before  # Stop made the room, not this request

    asyncio.run(body())


def test_a_loaded_qwen_gets_its_next_line_by_emptying_the_cache(metal, qwen):
    qwen(_base=object())
    mac = metal(free=3700, weights=1200, cached=1500)
    assert asyncio.run(_ask(_controller(mac), "qwen")) == ON_MPS
    assert mac.emptied == 1


def test_a_real_shortage_is_refused_with_what_the_line_needs(metal, coqui):
    coqui()
    mac = metal(free=3000, weights=1800, cached=200)
    assert asyncio.run(_ask(_controller(mac))) == _refused(3584 - 1800)
    assert mac.emptied == 1


@pytest.mark.parametrize("loaded,needed", [(False, 3584), (True, 3584 - 1800)])
def test_cache_under_a_booked_qwen_line_is_not_coquis_to_take(loaded, needed, metal, coqui, qwen):
    qwen(_base=object())
    coqui(loaded=loaded)
    # 8 GB, 2000 used by other programs, Qwen's weights and 1500 of its working memory.
    mac = metal(free=6192, weights=1200 + (1800 if loaded else 0), cached=1500)

    async def body() -> None:
        pc = _controller(mac)
        pc.ledger.hold("mps:0", 3072, "qwen")
        assert await _ask(pc) == _refused(needed)
        assert mac.emptied == 0

    asyncio.run(body())


@pytest.mark.parametrize("engine", ["coqui", "qwen"])
def test_a_pin_to_a_missing_card_is_refused_with_memory_cached(engine, metal, coqui, qwen):
    coqui(loaded=False)
    qwen()
    mac = metal(free=8000, cached=700)
    got = asyncio.run(_ask(_controller(mac), engine, pinned="cuda:0"))
    assert got["noCapacity"]["deviceKey"] == "cuda:0"


@pytest.mark.parametrize("key,reclaims", [("mps:0", 3), ("cuda:0", 1)])
def test_only_a_card_waits_30_seconds_between_reclaims(key, reclaims):
    kind = key.split(":")[0]
    calls: list[str] = []
    pc = main.PlacementController(
        probe=lambda: [{"kind": kind, "index": 0, "label": kind, "totalMb": 8192, "freeMb": 100}],
        footprints=main.FootprintTable(),
        ledger=main.ReservationLedger(),
        reserve_mb=lambda: 500,
        reclaim=calls.append,
    )

    async def body() -> None:
        for _ in range(3):
            assert "noCapacity" in await _ask(pc)

    asyncio.run(body())
    assert calls == [key] * reclaims


def test_a_warm_qwen_batch_does_not_stop_a_cards_reclaim(qwen):
    calls: list[str] = []
    pc = main.PlacementController(
        probe=lambda: [{"kind": "cuda", "index": 0, "label": "cuda", "totalMb": 8192, "freeMb": 100}],
        footprints=main.FootprintTable(),
        ledger=main.ReservationLedger(),
        reserve_mb=lambda: 500,
        reclaim=calls.append,
    )
    with qwen("cuda:0", _base=object())._base_activity():
        assert "noCapacity" in asyncio.run(_ask(pc))
    assert calls == ["cuda:0"]


def _no_answer() -> None:
    raise RuntimeError("no Metal")


@pytest.mark.parametrize(
    "mps", [False, SimpleNamespace(empty_cache=_no_answer)], ids=["no-torch-mps", "raises"]
)
def test_without_a_cache_to_empty_the_refusal_stands(mps, metal, coqui):
    coqui()
    mac = metal(mps=mps, free=3000, weights=1800, cached=200)
    assert asyncio.run(_ask(_controller(mac))) == _refused(3584 - 1800)


class _HeldBase:
    """A Qwen Base whose batched forward stays open until `finish` is set."""

    def __init__(self) -> None:
        self.started, self.finish = threading.Event(), threading.Event()

    def generate_voice_clone(self, *, text, **_kw):
        self.started.set()
        assert self.finish.wait(30)
        return [np.zeros(240, dtype=np.float32) for _ in text], 24000


@pytest.mark.parametrize(
    "tier,total,free,coqui_loaded",
    [("0.6b", 8192, 3192, False), ("0.6b", 8192, 1392, True), ("1.7b", 16384, 2184, False)],
)
def test_a_warm_qwen_batch_keeps_its_cache(tier, total, free, coqui_loaded, metal, coqui, qwen, monkeypatch):
    """Through the routes: a warm batch holds no booking."""
    weights = (3400 if tier == "1.7b" else 1200) + (1800 if coqui_loaded else 0)
    cached = 2000 if tier == "1.7b" else 1500
    mac = metal(free=free + weights + cached, total=total, weights=weights, cached=cached)
    base = _HeldBase()
    batcher = qwen(**{"_base17" if tier == "1.7b" else "_base": base})
    for name in ("_load_voice_prompt", "_load_voice_prompt_17b"):
        monkeypatch.setattr(batcher, name, lambda voice: ([object()], "English", True))
    speaker = coqui(loaded=coqui_loaded)
    monkeypatch.setattr(speaker, "synthesize", lambda *a, **k: main.SynthResult(pcm=b"\x00\x00", sample_rate=24000))
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "1")
    monkeypatch.setattr(main._placement, "probe", mac.probe)
    monkeypatch.setattr(main._placement, "footprints", main.FootprintTable())
    monkeypatch.setattr(main._placement, "ledger", main.ReservationLedger())
    monkeypatch.setattr(main._placement, "_admit_lock", asyncio.Lock())

    async def body() -> None:
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://sidecar") as client:
            line = {"engine": "coqui", "model": "xtts_v2", "voice": "v", "text": "Hello."}
            batch = asyncio.create_task(client.post(
                "/synthesize-batch", json={"engine": "qwen", "model": tier, "items": [{"voice": "q", "text": "Hi."}]}
            ))
            try:
                assert await asyncio.to_thread(base.started.wait, 30)
                for _ in range(30):  # Node's retries
                    refused = await client.post("/synthesize", json=line)
                    assert refused.status_code == 503, refused.text
                    assert refused.json()["noCapacity"] is True
                assert mac.emptied == 0
            finally:
                base.finish.set()
            done = await batch
            assert done.status_code == 200, done.text
            admitted = await client.post("/synthesize", json=line)
            assert admitted.status_code == 200, admitted.text
            assert mac.emptied == 1

    asyncio.run(body())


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


@pytest.mark.parametrize("name", RECLAIMS)
def test_without_a_graphics_device_no_cache_is_emptied(name, metal, coqui, qwen):
    mac = metal(available=False)
    RECLAIMS[name](coqui, qwen)
    assert mac.emptied == 0
