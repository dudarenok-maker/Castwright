"""Tests for capacity-admission + device-steer wrapping of `/load` (task 2,
vram-aware-placement plan). Mirrors test_devices.py's `/synthesize` admission
tests — same fixture shape, same `SEG_CAPACITY_ADMISSION` flag envelope —
but pins the `/load` contract instead: flag-OFF never probes, flag-ON steers
the winning device into the engine's `_ensure_loaded`/`_ensure_base_loaded`
call, and a no-fit probe returns 503 `{noCapacity, neededMb, deviceKey}`
before the engine is ever asked to load."""
from __future__ import annotations

import logging
import sys
from pathlib import Path
from typing import Optional

import numpy as np
import pytest
from fastapi.testclient import TestClient

# Add the sidecar root to sys.path so `import main` works regardless of
# pytest's collection directory — same pattern as test_devices.py.
SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import main  # noqa: E402


class _FakeLoadCoqui(main.CoquiEngine):
    """Coqui stand-in whose `_ensure_loaded` just records the `device` kwarg
    it was called with, instead of loading the real multi-gigabyte XTTS
    model — same spirit as test_smoke.py's `_FakeEngine`."""

    name = "coqui"

    def __init__(self) -> None:
        super().__init__()
        self.load_calls: list[tuple[str, Optional[str]]] = []

    def _ensure_loaded(self, model: str, device: Optional[str] = None) -> None:
        self.load_calls.append((model, device))
        self._tts = object()


@pytest.fixture
def load_client(monkeypatch):
    monkeypatch.delenv("COQUI_DEVICE", raising=False)
    fake = _FakeLoadCoqui()
    monkeypatch.setitem(main.ENGINES, "coqui", fake)
    # Drop the real Kokoro engine so TestClient's startup event doesn't try
    # to eager-preload it (mirrors test_smoke.py's `client` fixture).
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    main._reset_poison_for_test()
    with TestClient(main.app) as c:
        c.fake_coqui = fake  # type: ignore[attr-defined]
        yield c
    main._reset_poison_for_test()


def test_load_flag_off_never_probes(monkeypatch, load_client):
    """Explicit opt-out (SEG_CAPACITY_ADMISSION=0): /load never calls the
    placement probe at all — this is the rollback path, the pre-admission
    behaviour byte-for-byte."""
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "0")
    probe_calls: list[int] = []
    monkeypatch.setattr(main._placement, "probe", lambda: probe_calls.append(1) or [])

    r = load_client.post("/load", json={"engine": "coqui"})

    assert r.status_code == 200
    assert r.json() == {"status": "ready"}
    assert probe_calls == []
    fake = load_client.fake_coqui
    assert fake.load_calls == [("xtts_v2", None)]


def test_load_flag_on_favours_roomier_device(monkeypatch, load_client):
    """Flag ON + a probe where both GPUs fit but cuda:1 is roomier -> the
    reservation admits onto cuda:1 and that concrete device is threaded into
    the engine's `_ensure_loaded` call."""
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "1")
    monkeypatch.setattr(
        main._placement,
        "probe",
        lambda: [
            {"kind": "cuda", "index": 0, "label": "g0", "totalMb": 8192, "freeMb": 5000},
            {"kind": "cuda", "index": 1, "label": "g1", "totalMb": 24000, "freeMb": 20000},
        ],
    )

    r = load_client.post("/load", json={"engine": "coqui"})

    assert r.status_code == 200
    assert r.json() == {"status": "ready"}
    fake = load_client.fake_coqui
    assert fake.load_calls == [("xtts_v2", "cuda:1")]


def test_load_nocapacity_returns_503(monkeypatch, load_client):
    """Flag ON + a probe that can't fit the peak -> 503 noCapacity, the
    engine is never asked to load."""
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "1")
    monkeypatch.setattr(
        main._placement,
        "probe",
        lambda: [{"kind": "cuda", "index": 0, "freeMb": 500, "totalMb": 8000}],
    )

    r = load_client.post("/load", json={"engine": "coqui"})

    assert r.status_code == 503
    body = r.json()
    assert body["noCapacity"] is True and body["deviceKey"] == "cuda:0"
    assert body["neededMb"] > 0
    fake = load_client.fake_coqui
    assert fake.load_calls == []


def test_load_reports_idle_when_the_load_was_discarded(monkeypatch, load_client):
    """#1918 review F1 — this ticket's own headline scenario: Load clicked,
    Stop pressed mid-load. `CoquiEngine._ensure_loaded` can now return
    normally WITHOUT publishing (the epoch moved out from under it), and the
    route used to report `{"status": "ready"}` unconditionally once the call
    returned — telling Node the model is ready while `coqui._tts is None`.

    Bypasses capacity admission (same as `test_load_flag_off_never_probes`)
    so this pins the route's post-load status purely against engine
    residency, independent of the placement machinery. The fake
    `_ensure_loaded` stands in for a load that raced a Stop and lost: it
    returns normally but leaves nothing resident, exactly what the real
    discard branch in `main.py` does."""
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "0")
    fake = load_client.fake_coqui
    monkeypatch.setattr(fake, "_ensure_loaded", lambda model, device=None: None)

    r = load_client.post("/load", json={"engine": "coqui"})

    assert r.status_code == 200
    assert r.json() == {"status": "idle"}
    assert fake._tts is None


# --- kokoro branch (main.py's kokoro `/load` arm) ---
# Same fixture shape as the coqui trio above, swapped onto KokoroEngine's
# `_ensure_loaded` sentinel (`_kokoro`) so the load path actually runs
# instead of short-circuiting on "already loaded".


class _FakeLoadKokoro(main.KokoroEngine):
    name = "kokoro"

    def __init__(self) -> None:
        super().__init__()
        self.load_calls: list[tuple[str, Optional[str]]] = []

    def _ensure_loaded(self, model: str, device: Optional[str] = None) -> None:
        self.load_calls.append((model, device))
        self._kokoro = object()


@pytest.fixture
def load_client_kokoro(monkeypatch):
    monkeypatch.delenv("KOKORO_DEVICE", raising=False)
    fake = _FakeLoadKokoro()
    monkeypatch.setitem(main.ENGINES, "kokoro", fake)
    main._reset_poison_for_test()
    with TestClient(main.app) as c:
        c.fake_kokoro = fake  # type: ignore[attr-defined]
        yield c
    main._reset_poison_for_test()


def test_load_kokoro_flag_on_favours_roomier_device(monkeypatch, load_client_kokoro):
    """Flag ON + a probe where cuda:1 is roomier -> the admitted device is
    threaded into `KokoroEngine._ensure_loaded`'s `device=` kwarg."""
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "1")
    monkeypatch.setattr(
        main._placement,
        "probe",
        lambda: [
            {"kind": "cuda", "index": 0, "label": "g0", "totalMb": 8192, "freeMb": 5000},
            {"kind": "cuda", "index": 1, "label": "g1", "totalMb": 24000, "freeMb": 20000},
        ],
    )

    r = load_client_kokoro.post("/load", json={"engine": "kokoro"})

    assert r.status_code == 200
    assert r.json() == {"status": "ready"}
    fake = load_client_kokoro.fake_kokoro
    assert fake.load_calls == [("v1", "cuda:1")]


def test_load_kokoro_falls_back_to_cpu_when_no_gpu_room(monkeypatch, load_client_kokoro):
    """Flag ON + a probe that can't fit any GPU: unlike coqui/qwen (heavy,
    no CPU path -> 503 noCapacity), kokoro's capacity profile is
    `cpu_capable=True, heavy=False` (`_ENGINE_CAPACITY_PROFILE`), so
    `PlacementController.reservation` admits onto "cpu" instead of ever
    returning `noCapacity` -> 200, not 503, and `device="cpu"` is threaded
    into `_ensure_loaded`."""
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "1")
    monkeypatch.setattr(
        main._placement,
        "probe",
        lambda: [{"kind": "cuda", "index": 0, "freeMb": 500, "totalMb": 8000}],
    )

    r = load_client_kokoro.post("/load", json={"engine": "kokoro"})

    assert r.status_code == 200
    assert r.json() == {"status": "ready"}
    fake = load_client_kokoro.fake_kokoro
    assert fake.load_calls == [("v1", "cpu")]


# --- qwen branches (0.6B-Base + 1.7B-Base `/load` arms) ---
# Both branches share one QwenEngine instance/fixture — real QwenEngine()
# construction is cheap (no model I/O), and the two sentinels (`_base`,
# `_base17`) are independent, so one fake safely covers both arms.


class _FakeLoadQwen(main.QwenEngine):
    name = "qwen"

    def __init__(self) -> None:
        super().__init__()
        self.base_load_calls: list[Optional[str]] = []
        self.base17_load_calls: list[Optional[str]] = []

    def _ensure_base_loaded(self, device: Optional[str] = None) -> None:
        self.base_load_calls.append(device)
        self._base = object()

    def _ensure_base17_loaded(self, device: Optional[str] = None) -> None:
        self.base17_load_calls.append(device)
        self._base17 = object()


@pytest.fixture
def load_client_qwen(monkeypatch):
    monkeypatch.delenv("QWEN_DEVICE", raising=False)
    fake = _FakeLoadQwen()
    monkeypatch.setitem(main.ENGINES, "qwen", fake)
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    main._reset_poison_for_test()
    with TestClient(main.app) as c:
        c.fake_qwen = fake  # type: ignore[attr-defined]
        yield c
    main._reset_poison_for_test()


def test_load_qwen_base_flag_on_favours_roomier_device(monkeypatch, load_client_qwen):
    """0.6B-Base branch (no `model` field / anything != "1.7b"): flag ON +
    cuda:1 roomier -> `_ensure_base_loaded(device="cuda:1")`."""
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "1")
    monkeypatch.setattr(
        main._placement,
        "probe",
        lambda: [
            {"kind": "cuda", "index": 0, "label": "g0", "totalMb": 8192, "freeMb": 5000},
            {"kind": "cuda", "index": 1, "label": "g1", "totalMb": 24000, "freeMb": 20000},
        ],
    )

    r = load_client_qwen.post("/load", json={"engine": "qwen"})

    assert r.status_code == 200
    assert r.json() == {"status": "ready"}
    fake = load_client_qwen.fake_qwen
    assert fake.base_load_calls == ["cuda:1"]
    assert fake.base17_load_calls == []


def test_load_qwen_base17_flag_on_favours_roomier_device(monkeypatch, load_client_qwen):
    """1.7B-Base branch (`model: "1.7b"`): flag ON + cuda:1 roomier ->
    `_ensure_base17_loaded(device="cuda:1")`."""
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "1")
    monkeypatch.setattr(
        main._placement,
        "probe",
        lambda: [
            {"kind": "cuda", "index": 0, "label": "g0", "totalMb": 8192, "freeMb": 5000},
            {"kind": "cuda", "index": 1, "label": "g1", "totalMb": 24000, "freeMb": 20000},
        ],
    )

    r = load_client_qwen.post("/load", json={"engine": "qwen", "model": "1.7b"})

    assert r.status_code == 200
    assert r.json() == {"status": "ready"}
    fake = load_client_qwen.fake_qwen
    assert fake.base17_load_calls == ["cuda:1"]
    assert fake.base_load_calls == []


# --- `/synthesize-batch` (#6417) ---
# A Qwen chapter render loads its model lazily on this route, so a batch that
# would load one is admitted like `/synthesize`. A warm batch is not.

_ROOMY_MB = 20000
_NO_ROOM_MB = 500


class _FakeBatchQwen(_FakeLoadQwen):
    def __init__(self) -> None:
        super().__init__()
        self.batch_calls = 0
        self.live_reservations_during_batch: list[int] = []

    def synthesize_batch(self, model, items, live_instruct=False, device=None):
        self.batch_calls += 1
        self.live_reservations_during_batch.append(len(_live_reservations()))
        return main.SynthBatchResult(pcms=[b"\x00\x00"], sample_rate=24000)


def _live_reservations() -> list:
    return [t for held in main._placement.ledger._by_device.values() for t in held]


@pytest.fixture
def batch_client(monkeypatch):
    monkeypatch.delenv("QWEN_DEVICE", raising=False)
    fake = _FakeBatchQwen()
    monkeypatch.setitem(main.ENGINES, "qwen", fake)
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "1")
    main._reset_poison_for_test()
    with TestClient(main.app) as c:
        c.fake_qwen = fake  # type: ignore[attr-defined]
        yield c
    main._reset_poison_for_test()


def _fake_card(monkeypatch, free_mb: int, total_mb: int = 24000) -> list[int]:
    probes: list[int] = []

    def probe():
        probes.append(1)
        return [{"kind": "cuda", "index": 0, "label": "g0", "totalMb": total_mb, "freeMb": free_mb}]

    monkeypatch.setattr(main._placement, "probe", probe)
    # Nothing idle to free, and no real allocator-cache reclaim.
    monkeypatch.setattr(main._placement, "idle_evict_steps", lambda device_key, engine: [])
    monkeypatch.setattr(main._placement, "add_load_steps", lambda device_key, engine, model, cfg, steps: steps)
    monkeypatch.setattr(main._placement, "reclaim", lambda device_key: False)
    return probes


def _post_batch(client, model="0.6b", headers=None):
    return client.post(
        "/synthesize-batch",
        json={"engine": "qwen", "model": model, "items": [{"voice": "a", "text": "Hi."}]},
        headers=headers,
    )


def test_batch_load_that_does_not_fit_runs_with_a_warning(monkeypatch, batch_client, caplog):
    """The route had no admission before #6417, so it never refuses a load."""
    _fake_card(monkeypatch, free_mb=_NO_ROOM_MB, total_mb=8000)
    inflight_before = main._inflight_synth

    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = _post_batch(batch_client)

    assert r.status_code == 200
    assert batch_client.fake_qwen.batch_calls == 1
    assert [m for m in caplog.messages if "loading anyway" in m]
    assert main._inflight_synth == inflight_before


def test_batch_cold_17b_on_a_6gb_card_loads(monkeypatch, batch_client):
    _fake_card(monkeypatch, free_mb=5744, total_mb=6144)

    r = _post_batch(batch_client, model="1.7b")

    assert r.status_code == 200
    assert batch_client.fake_qwen.batch_calls == 1


def test_batch_load_ignores_the_outside_usage_header(monkeypatch, batch_client):
    """#4995's `X-Capacity-Foreign: refuse` never applied to this route."""
    row = {"kind": "cuda", "index": 0, "label": "g0", "totalMb": 24000, "freeMb": 20000, "driverFreeMb": 500}
    _fake_card(monkeypatch, free_mb=_ROOMY_MB)
    monkeypatch.setattr(main._placement, "probe", lambda: [dict(row)])

    r = _post_batch(batch_client, headers={"X-Capacity-Foreign": "refuse"})

    assert r.status_code == 200
    assert batch_client.fake_qwen.batch_calls == 1


def test_batch_load_reserves_and_releases(monkeypatch, batch_client):
    _fake_card(monkeypatch, free_mb=_ROOMY_MB)

    r = _post_batch(batch_client)

    assert r.status_code == 200
    assert r.content.endswith(b"\x00\x00")
    assert batch_client.fake_qwen.live_reservations_during_batch == [1]
    assert _live_reservations() == []


def test_batch_load_over_soft_threshold_runs_with_a_warning(monkeypatch, batch_client, caplog):
    _fake_card(monkeypatch, free_mb=_ROOMY_MB)
    monkeypatch.setattr(main._placement.ledger, "_soft_capacity_mib", lambda total: 100)

    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = _post_batch(batch_client)

    assert r.status_code == 200
    assert batch_client.fake_qwen.batch_calls == 1
    assert [m for m in caplog.messages if "soft recycle threshold" in m]


class _FakeBase:
    def generate_voice_clone(self, text, **kwargs):
        return [np.zeros(10, dtype=np.float32) for _ in text], 24000


class _LoadThroughEngineQwen(_FakeLoadQwen):
    """Runs the real `QwenEngine.synthesize_batch` over fake models, so the
    device each load is asked for is the one the engine forwarded."""

    def _ensure_base_loaded(self, device: Optional[str] = None) -> None:
        self.base_load_calls.append(device)
        self._base = _FakeBase()

    def _ensure_base17_loaded(self, device: Optional[str] = None) -> None:
        self.base17_load_calls.append(device)
        self._base17 = _FakeBase()

    def _load_voice_prompt(self, voice):
        return ["p"], "English", True

    def _load_voice_prompt_17b(self, voice):
        return ["p"], "English", True


@pytest.mark.parametrize("model", ["0.6b", "1.7b"])
def test_batch_load_goes_to_the_admitted_card(monkeypatch, batch_client, model):
    fake = _LoadThroughEngineQwen()
    monkeypatch.setitem(main.ENGINES, "qwen", fake)
    _fake_card(monkeypatch, free_mb=_ROOMY_MB)
    monkeypatch.setattr(
        main._placement,
        "probe",
        lambda: [
            {"kind": "cuda", "index": 0, "label": "g0", "totalMb": 8192, "freeMb": 5000},
            {"kind": "cuda", "index": 1, "label": "g1", "totalMb": 24000, "freeMb": 20000},
        ],
    )

    r = _post_batch(batch_client, model=model)

    assert r.status_code == 200
    calls = fake.base17_load_calls if model == "1.7b" else fake.base_load_calls
    assert calls[0] == "cuda:1"


def test_batch_warm_model_takes_no_reservation(monkeypatch, batch_client):
    probes = _fake_card(monkeypatch, free_mb=_NO_ROOM_MB, total_mb=8000)
    batch_client.fake_qwen._base = object()

    r = _post_batch(batch_client)

    assert r.status_code == 200
    assert batch_client.fake_qwen.live_reservations_during_batch == [0]
    assert probes == []


def test_batch_flag_off_takes_no_reservation(monkeypatch, batch_client):
    probes = _fake_card(monkeypatch, free_mb=_NO_ROOM_MB, total_mb=8000)
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "0")

    r = _post_batch(batch_client)

    assert r.status_code == 200
    assert batch_client.fake_qwen.live_reservations_during_batch == [0]
    assert probes == []


# --- The two Qwen tiers never evict each other (#6417) ---
# The real ladder, load steps and footprint seeds over a fake card whose free
# memory follows which tiers are resident.

_CTX_MB, _BASE_MB, _BASE17_MB = 400, 1800, 4200
# Taken before the fixture stubs it, for the one test that wants the real helper.
_REAL_FOREIGN_PID = main.PlacementController._foreign_pid_holds_device


class _TierQwen(_FakeLoadQwen):
    def _ensure_base_loaded(self, device: Optional[str] = None) -> None:
        super()._ensure_base_loaded(device)
        self._base_weights_mb = _BASE_MB

    def _ensure_base17_loaded(self, device: Optional[str] = None) -> None:
        super()._ensure_base17_loaded(device)
        self._base17_weights_mb = _BASE17_MB

    def synthesize(self, model, voice, text, language=None, device=None):
        return main.SynthResult(pcm=b"\x00\x00", sample_rate=24000)

    def synthesize_batch(self, model, items, live_instruct=False, device=None):
        if model == "1.7b":
            self._ensure_base17_loaded()
            self._prompt_cache["a__1.7b"] = (["p"], "English")
        else:
            self._ensure_base_loaded()
        return main.SynthBatchResult(pcms=[b"\x00\x00"], sample_rate=24000)


@pytest.fixture
def tier_client(monkeypatch):
    monkeypatch.delenv("QWEN_DEVICE", raising=False)
    monkeypatch.delenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", raising=False)
    # NVML ignores CUDA_VISIBLE_DEVICES, so an unstubbed call reads the real card.
    monkeypatch.setattr(main.PlacementController, "_foreign_pid_holds_device", staticmethod(lambda key: None))
    fake = _TierQwen()
    fake._device = "cuda:0"
    monkeypatch.setitem(main.ENGINES, "qwen", fake)
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "1")
    monkeypatch.setattr(main._placement, "footprints", main.FootprintTable())
    monkeypatch.setattr(main._placement, "reclaim", lambda device_key: False)
    monkeypatch.setattr(main, "_reclaim_host_and_vram", lambda: None)
    main._reset_poison_for_test()
    with TestClient(main.app) as c:
        c.fake_qwen = fake  # type: ignore[attr-defined]
        yield c
    main._reset_poison_for_test()


def _tier_card(monkeypatch, fake, total_mb: int, outside_mb: int = 0) -> None:
    def probe():
        free = total_mb - _CTX_MB - outside_mb
        free -= _BASE_MB if fake._base is not None else 0
        free -= _BASE17_MB if fake._base17 is not None else 0
        return [{"kind": "cuda", "index": 0, "label": "g0", "totalMb": total_mb, "freeMb": max(free, 0)}]

    monkeypatch.setattr(main._placement, "probe", probe)


@pytest.mark.parametrize(
    "order",
    [
        "0.6b,1.7b,0.6b,0.6b,1.7b,0.6b,1.7b,1.7b,0.6b",
        "1.7b,0.6b,1.7b,0.6b",
    ],
)
def test_mixed_tier_batches_never_evict_a_qwen_tier(monkeypatch, tier_client, order):
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=8188)
    seen: set[str] = set()
    evicted: list[tuple[int, str]] = []

    for i, model in enumerate(order.split(",")):
        assert _post_batch(tier_client, model=model).status_code == 200
        seen.add(model)
        if "0.6b" in seen and fake._base is None:
            evicted.append((i, "0.6b"))
        if "1.7b" in seen and fake._base17 is None:
            evicted.append((i, "1.7b"))
        if "1.7b" in seen and "a__1.7b" not in fake._prompt_cache:
            evicted.append((i, "1.7b prompts"))

    assert evicted == []


@pytest.mark.parametrize(
    "first,second,total_mb",
    [({}, {"model": "1.7b"}, 8188), ({"model": "1.7b"}, {}, 6144)],
    ids=["17b-beside-06b", "06b-beside-17b"],
)
def test_load_keeps_the_other_qwen_tier(monkeypatch, tier_client, caplog, first, second, total_mb):
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=total_mb)
    fake._ensure_base_loaded() if not first else fake._ensure_base17_loaded()

    # #6417 pass 3 — refused first, admitted on Node's retry.
    assert tier_client.post("/load", json={"engine": "qwen", **second}).status_code == 503
    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = tier_client.post("/load", json={"engine": "qwen", **second}, headers=_RETRY)

    assert r.status_code == 200
    assert fake._base is not None and fake._base17 is not None
    assert [m for m in caplog.messages if "beside the loaded Qwen" in m]
    assert _live_reservations() == []


def _load_beside_the_other_tier(monkeypatch, client, caplog, resident: str, second: dict, total_mb: int) -> str:
    """Load `second` beside the resident tier (refused, then admitted on the
    retry) and return the one "beside the loaded Qwen" warning."""
    fake = client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=total_mb)
    fake._ensure_base17_loaded() if resident == "1.7b" else fake._ensure_base_loaded()

    assert client.post("/load", json={"engine": "qwen", **second}).status_code == 503
    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = client.post("/load", json={"engine": "qwen", **second}, headers=_RETRY)

    assert r.status_code == 200
    [line] = [m for m in caplog.messages if "beside the loaded Qwen" in m]
    return line


def test_a_06b_load_beside_the_17b_names_its_model(monkeypatch, tier_client, caplog):
    line = _load_beside_the_other_tier(monkeypatch, tier_client, caplog, "1.7b", {}, 6144)

    assert "model=0.6b" in line
    assert "model=None" not in line


def test_a_17b_load_beside_the_06b_still_names_17b(monkeypatch, tier_client, caplog):
    line = _load_beside_the_other_tier(monkeypatch, tier_client, caplog, "0.6b", {"model": "1.7b"}, 8188)

    assert "model=1.7b" in line


@pytest.mark.parametrize(
    "engine,model,label",
    [
        ("qwen", None, " model=0.6b"),
        ("qwen", "", " model=0.6b"),
        ("qwen", "1.7b", " model=1.7b"),
        ("coqui", None, ""),
        ("kokoro", "v1", " model=v1"),
    ],
    ids=["qwen-none", "qwen-empty", "qwen-17b", "coqui", "named"],
)
def test_admission_model_label(engine, model, label):
    assert main._admission_model_label(engine, model) == label


def test_a_06b_load_over_the_soft_threshold_names_its_model(monkeypatch, tier_client, caplog):
    _tier_card(monkeypatch, tier_client.fake_qwen, total_mb=8188)
    monkeypatch.setattr(main._placement.ledger, "_soft_capacity_mib", lambda total: 100)

    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = tier_client.post("/load", json={"engine": "qwen"})

    assert r.status_code == 200
    [line] = [m for m in caplog.messages if "soft recycle threshold" in m]
    assert "loading model=0.6b over" in line


def test_a_06b_batch_that_does_not_fit_names_its_model(monkeypatch, batch_client, caplog):
    # The route requires a model name, so a 0.6B batch arrives as "0.6b".
    _fake_card(monkeypatch, free_mb=_NO_ROOM_MB, total_mb=8000)

    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = _post_batch(batch_client)

    assert r.status_code == 200
    [line] = [m for m in caplog.messages if "loading anyway" in m]
    assert "loading model=0.6b:" in line


@pytest.mark.parametrize("model,total_mb", [("0.6b", 6144), ("1.7b", 8188)])
def test_warm_synth_keeps_the_other_qwen_tier(monkeypatch, tier_client, caplog, model, total_mb):
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=total_mb)
    fake._ensure_base_loaded()
    fake._ensure_base17_loaded()

    # #6417 pass 3 — refused first, admitted on Node's retry.
    assert _post_qwen(tier_client, "synthesize", model).status_code == 503
    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = _post_qwen_retry(tier_client, "synthesize", model)

    assert r.status_code == 200
    assert fake._base is not None and fake._base17 is not None
    assert [m for m in caplog.messages if "beside the loaded Qwen" in m]
    assert _live_reservations() == []


# --- #6417 review pass 2: two cards, the /synthesize device, the kept-tier cause ---


class _SteerQwen(main.QwenEngine):
    """Fake loads that steer the ONE engine-wide `_device` as the real ones do."""

    name = "qwen"

    def __init__(self) -> None:
        super().__init__()
        self._device_pref = "cuda:0"
        self._device = "cuda:0"
        self.base_card: Optional[str] = None
        self.base17_card: Optional[str] = None

    def _steer(self, device: Optional[str]) -> str:
        if device is not None:
            self._device_pref = device
        self._device = self._device_pref
        return self._device

    def _ensure_base_loaded(self, device: Optional[str] = None) -> None:
        if self._base is None:
            self.base_card = self._steer(device)
            self._base = object()

    def _ensure_base17_loaded(self, device: Optional[str] = None) -> None:
        if self._base17 is None:
            self.base17_card = self._steer(device)
            self._base17 = object()

    def _load(self, model: str, device: Optional[str]) -> None:
        (self._ensure_base17_loaded if model == "1.7b" else self._ensure_base_loaded)(device)

    def synthesize(self, model, voice, text, language=None, device=None):
        self._load(model, device)
        return main.SynthResult(pcm=b"\x00\x00", sample_rate=24000)

    def synthesize_batch(self, model, items, live_instruct=False, device=None):
        self._load(model, device)
        return main.SynthBatchResult(pcms=[b"\x00\x00"], sample_rate=24000)


@pytest.fixture
def steer_client(monkeypatch, tier_client):
    fake = _SteerQwen()
    monkeypatch.setitem(main.ENGINES, "qwen", fake)
    tier_client.fake_qwen = fake
    return tier_client


def _two_cards(monkeypatch, fake, busy0: int = 0) -> None:
    """Two 8188 MiB cards; `busy0` is another program's usage on cuda:0."""

    def probe():
        used = {"cuda:0": _CTX_MB + busy0, "cuda:1": _CTX_MB}
        if fake._base is not None:
            used[fake.base_card] += _BASE_MB
        if fake._base17 is not None:
            used[fake.base17_card] += _BASE17_MB
        return [
            {"kind": "cuda", "index": i, "label": f"g{i}", "totalMb": 8188, "freeMb": 8188 - used[f"cuda:{i}"]}
            for i in (0, 1)
        ]

    monkeypatch.setattr(main._placement, "probe", probe)


def _post_qwen(client, route: str, model: str):
    if route == "batch":
        return _post_batch(client, model=model)
    if route == "load":
        return client.post("/load", json={"engine": "qwen", "model": model})
    return client.post("/synthesize", json={"engine": "qwen", "model": model, "voice": "a", "text": "Hi."})


@pytest.mark.parametrize("route", ["batch", "load", "synthesize"])
def test_quality_then_standard_stay_on_one_card(monkeypatch, steer_client, route):
    fake = steer_client.fake_qwen
    _two_cards(monkeypatch, fake)

    for model in ("1.7b", "0.6b"):
        assert _post_qwen(steer_client, route, model).status_code == 200

    assert fake.base_card == fake.base17_card
    assert main._qwen_resident_device_key(fake) == fake.base17_card


def test_synthesize_loads_on_the_admitted_card(monkeypatch, steer_client):
    fake = steer_client.fake_qwen
    _two_cards(monkeypatch, fake, busy0=3000)

    assert _post_qwen(steer_client, "synthesize", "0.6b").status_code == 200

    assert fake.base_card == "cuda:1"


@pytest.mark.parametrize("engine_id", ["coqui", "kokoro"])
def test_synthesize_hands_every_engine_the_admitted_card(monkeypatch, tier_client, engine_id):
    seen: list[Optional[str]] = []

    class _Recorder:
        def synthesize(self, model, voice, text, language=None, device=None):
            seen.append(device)
            return main.SynthResult(pcm=b"\x00\x00", sample_rate=24000)

    monkeypatch.setitem(main.ENGINES, engine_id, _Recorder())
    _fake_card(monkeypatch, free_mb=_ROOMY_MB)

    r = tier_client.post("/synthesize", json={"engine": engine_id, "model": "m", "voice": "a", "text": "Hi."})

    assert r.status_code == 200
    assert seen == ["cuda:0"]


@pytest.mark.parametrize("engine_cls", [main.CoquiEngine, main.KokoroEngine])
def test_engine_synthesize_loads_on_the_given_device(monkeypatch, engine_cls):
    engine = engine_cls()
    seen: list[Optional[str]] = []

    class _Stop(Exception):
        pass

    def ensure(model, device=None):
        seen.append(device)
        raise _Stop

    monkeypatch.setattr(engine, "_ensure_loaded", ensure)
    with pytest.raises(_Stop):
        engine.synthesize("m", "v", "Hi.", None, device="cuda:1")

    assert seen == ["cuda:1"]


@pytest.mark.parametrize("route", ["load", "synthesize"])
def test_kept_tier_admits_and_names_the_other_tier(monkeypatch, tier_client, caplog, route):
    # 6188 - 400 - 4200 = 1588 MiB free, all of it taken by the 1.7B. Node's
    # retry (the first attempt is refused, see below).
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=6188)
    fake._ensure_base17_loaded()

    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = _post_qwen_retry(tier_client, route, "0.6b")

    assert r.status_code == 200
    assert [m for m in caplog.messages if "beside the loaded Qwen 1.7B model" in m]
    assert _live_reservations() == []


@pytest.mark.parametrize("route", ["load", "synthesize"])
def test_outside_usage_beside_the_other_tier_is_no_capacity(monkeypatch, tier_client, route):
    # 8188 - 400 - 4200 - 3000 = 588 MiB free: not even the 0.6B weights fit,
    # so Node's retry is refused too.
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=8188, outside_mb=3000)
    fake._ensure_base17_loaded()

    r = _post_qwen_retry(tier_client, route, "0.6b")

    assert r.status_code == 503
    assert r.json()["deviceKey"] == "cuda:0"
    assert fake._base is None
    assert _live_reservations() == []


def test_a_card_too_small_even_without_the_other_tier_is_no_capacity(monkeypatch, tier_client):
    # The cold 1.7B does not fit 6144 MiB even with the 0.6B's memory free,
    # so Node's retry is refused too.
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=6144)
    fake._ensure_base_loaded()

    r = _post_qwen_retry(tier_client, "load", "1.7b")

    assert r.status_code == 503
    assert fake._base17 is None
    assert fake._base is not None


def test_a_warm_06b_batch_keeps_its_base_before_the_engine_claims_it(monkeypatch, tier_client):
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=8188)
    fake._ensure_base_loaded()
    freed: list[bool] = []

    def before_the_claim(model, items, live_instruct=False, device=None):
        # On the worker thread: what another engine's load ladder would run here.
        freed.append(fake.maybe_free_idle_base(0.0))
        return main.SynthBatchResult(pcms=[b"\x00\x00"], sample_rate=24000)

    monkeypatch.setattr(fake, "synthesize_batch", before_the_claim)

    assert _post_batch(tier_client, model="0.6b").status_code == 200
    assert freed == [False]
    assert fake._base_in_flight.busy is False


def test_a_kept_tier_card_the_probe_no_longer_lists_is_no_capacity(monkeypatch, tier_client):
    # The 1.7B is on cuda:0, which the probe has dropped (an unplugged eGPU).
    fake = tier_client.fake_qwen
    fake._ensure_base17_loaded()
    monkeypatch.setattr(
        main._placement,
        "probe",
        lambda: [{"kind": "cuda", "index": 1, "label": "g1", "totalMb": 8188, "freeMb": 7788}],
    )

    r = _post_qwen_retry(tier_client, "load", "0.6b")

    assert r.status_code == 503
    assert fake._base is None
    assert main._placement.ledger.reserved_mb("cuda:0") == 0
    assert _live_reservations() == []


# --- #6417 review pass 3 ---

_RETRY = {"X-Capacity-Retry": "1"}


def _loaded_on(device: Optional[str], setting: str) -> str:
    """The device an engine loads on: a `device` the route hands it wins over
    its own setting (Kokoro and Coqui `_ensure_loaded`, Qwen `_device_pref`)."""
    return device if device is not None else setting


class _CpuKokoro(main.KokoroEngine):
    name = "kokoro"

    def __init__(self) -> None:
        super().__init__()
        self.loaded_on: list[str] = []

    def _ensure_loaded(self, model: str, device: Optional[str] = None) -> None:
        self.loaded_on.append(_loaded_on(device, self._device))
        self._kokoro = object()


class _CpuCoqui(main.CoquiEngine):
    name = "coqui"

    def __init__(self) -> None:
        super().__init__()
        self.loaded_on: list[str] = []

    def _ensure_loaded(self, model: str, device: Optional[str] = None) -> None:
        self.loaded_on.append(_loaded_on(device, self._device))
        self._tts = object()


class _CpuQwen(main.QwenEngine):
    name = "qwen"

    def __init__(self) -> None:
        super().__init__()
        self.loaded_on: list[str] = []

    def _ensure_base_loaded(self, device: Optional[str] = None) -> None:
        if self._base is None:
            self.loaded_on.append(_loaded_on(device, self._device_pref))
            self._base = object()

    def _ensure_base17_loaded(self, device: Optional[str] = None) -> None:
        if self._base17 is None:
            self.loaded_on.append(_loaded_on(device, self._device_pref))
            self._base17 = object()

    def _load(self, model: str, device: Optional[str]) -> None:
        (self._ensure_base17_loaded if model == "1.7b" else self._ensure_base_loaded)(device)

    def synthesize(self, model, voice, text, language=None, device=None):
        self._load(model, device)
        return main.SynthResult(pcm=b"\x00\x00", sample_rate=24000)

    def synthesize_batch(self, model, items, live_instruct=False, device=None):
        self._load(model, device)
        return main.SynthBatchResult(pcms=[b"\x00\x00"], sample_rate=24000)


_CPU_ENGINES = {"kokoro": (_CpuKokoro, "KOKORO_DEVICE"), "coqui": (_CpuCoqui, "COQUI_DEVICE"), "qwen": (_CpuQwen, "QWEN_DEVICE")}


@pytest.fixture
def cpu_engine(monkeypatch, request):
    """An engine set to `cpu`, with a GPU card that has room for it."""
    engine_id = request.param
    cls, var = _CPU_ENGINES[engine_id]
    monkeypatch.setenv(var, "cpu")
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "1")
    monkeypatch.setenv("PRELOAD_KOKORO", "0")
    engine = cls()
    monkeypatch.setitem(main.ENGINES, engine_id, engine)
    if engine_id != "kokoro":
        monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    _fake_card(monkeypatch, free_mb=_ROOMY_MB)
    main._reset_poison_for_test()
    with TestClient(main.app) as c:
        yield engine_id, engine, c
    main._reset_poison_for_test()


@pytest.mark.parametrize("cpu_engine", ["kokoro", "coqui", "qwen"], indirect=True)
@pytest.mark.parametrize("route", ["synthesize", "load"])
def test_a_cpu_setting_loads_on_the_cpu(cpu_engine, route):
    engine_id, engine, client = cpu_engine

    if route == "load":
        client.post("/load", json={"engine": engine_id})
    else:
        client.post("/synthesize", json={"engine": engine_id, "model": "m", "voice": "a", "text": "Hi."})

    # Coqui's `synthesize` asks for its model twice; every ask is on the CPU.
    assert engine.loaded_on and set(engine.loaded_on) == {"cpu"}
    assert _live_reservations() == []


@pytest.mark.parametrize("cpu_engine", ["qwen"], indirect=True)
@pytest.mark.parametrize("route", ["synthesize", "load", "batch"])
@pytest.mark.parametrize("model", ["0.6b", "1.7b"])
def test_a_cpu_qwen_setting_loads_either_tier_on_the_cpu(cpu_engine, route, model):
    _engine_id, engine, client = cpu_engine

    assert _post_qwen(client, route, model).status_code == 200

    assert engine.loaded_on == ["cpu"]


@pytest.mark.parametrize("cpu_engine", ["qwen"], indirect=True)
@pytest.mark.parametrize("model", ["0.6b", "1.7b"])
def test_a_cpu_qwen_setting_makes_the_load_probe_not_refuse(monkeypatch, cpu_engine, model):
    """The render pre-flight's probe must not send Node to free a GPU card for a
    model that loads on the CPU."""
    _engine_id, engine, client = cpu_engine
    # A card that another process mostly holds.
    monkeypatch.setattr(
        main._placement,
        "probe",
        lambda: [{"kind": "cuda", "index": 0, "label": "g0", "totalMb": 8192, "freeMb": 7800, "driverFreeMb": 1000}],
    )

    res = client.post(
        "/load",
        json={"engine": "qwen", "model": model},
        headers={"X-Capacity-Foreign": "probe"},
    )

    assert res.status_code == 200, res.text
    assert res.json() == {"status": "probe", "wouldRefuse": False}
    assert engine.loaded_on == []


_WAV = main.SynthResult(pcm=b"\x00\x00", sample_rate=24000)


@pytest.mark.parametrize("cpu_engine", ["qwen"], indirect=True)
@pytest.mark.parametrize("op", ["design", "clone", "mint"])
def test_a_cpu_qwen_setting_designs_clones_and_mints_on_the_cpu(monkeypatch, cpu_engine, op):
    _engine_id, engine, client = cpu_engine

    def on_device(device) -> main.SynthResult:
        engine.loaded_on.append(_loaded_on(device, engine._device_pref))
        return _WAV

    # `device` is each method's last positional argument on an admitted call.
    def design_voice(voice_id, instruct, language, text, uuid, report, method, fallback, device=None):
        return on_device(device)

    def clone_voice(voice_id, ref_audio, ref_sr, ref_text, audition, language=None, uuid=None, device=None):
        return on_device(device)

    def mint_variant(base_id, variant_id, instruct, language, text, uuid=None, report=None, device=None):
        return on_device(device)

    for name, fake in (("design_voice", design_voice), ("clone_voice", clone_voice), ("mint_variant", mint_variant)):
        monkeypatch.setattr(engine, name, fake)

    if op == "design":
        res = client.post("/qwen/design-voice", json={"voiceId": "v", "instruct": "warm"})
    elif op == "clone":
        headers = {"X-Sample-Rate": "24000", "X-Voice-Id": "qwen-v", "X-Ref-Text": "SGku"}
        res = client.post("/qwen/clone-voice", content=b"\x00\x00", headers=headers)
    else:
        body = {"baseVoiceId": "v", "variantVoiceId": "v-angry", "emotionInstruct": "angry"}
        res = client.post("/qwen/mint-variant", json=body)

    assert res.status_code == 200
    assert engine.loaded_on == ["cpu"]
    assert _live_reservations() == []


@pytest.mark.parametrize("cpu_engine", ["coqui"], indirect=True)
def test_a_cpu_coqui_setting_clones_on_the_cpu(monkeypatch, cpu_engine):
    _engine_id, engine, client = cpu_engine

    def clone_voice(voice_id, ref_audio, ref_sr, audition, *, language=None, device=None):
        engine.loaded_on.append(_loaded_on(device, engine._device))
        return _WAV

    monkeypatch.setattr(engine, "clone_voice", clone_voice)

    headers = {"X-Sample-Rate": "24000", "X-Voice-Id": "xtts-v"}
    res = client.post("/xtts/clone-voice", content=b"\x00\x00", headers=headers)

    assert res.status_code == 200
    assert engine.loaded_on == ["cpu"]
    assert _live_reservations() == []


# Refuse first, allow on retry (owner ruling, 2026-12-28): an op that does not
# fit beside the other resident Qwen tier answers noCapacity until Node, having
# freed what it can, retries with `X-Capacity-Retry: 1`.


@pytest.mark.parametrize("route", ["load", "synthesize"])
def test_first_attempt_beside_the_other_tier_is_no_capacity(monkeypatch, tier_client, route):
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=6188)
    fake._ensure_base17_loaded()

    r = _post_qwen(tier_client, route, "0.6b")

    assert r.status_code == 503
    assert r.json()["noCapacity"] is True and r.json()["deviceKey"] == "cuda:0"
    assert fake._base is None
    assert _live_reservations() == []


@pytest.mark.parametrize("route", ["load", "synthesize"])
def test_retry_with_a_booking_held_is_still_no_capacity(monkeypatch, tier_client, route):
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=6188)
    fake._ensure_base17_loaded()
    token = main._placement.ledger.hold("cuda:0", 1, "asr")
    try:
        r = _post_qwen_retry(tier_client, route, "0.6b")
    finally:
        main._placement.ledger.release(token)

    assert r.status_code == 503
    assert fake._base is None


@pytest.mark.parametrize("route", ["load", "synthesize"])
def test_outside_usage_refuses_first_then_the_retry_names_it(monkeypatch, tier_client, caplog, route):
    # Pass 3's case: 8188 - 400 - 4200 - 2000 = 1588 MiB free beside the 1.7B.
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=8188, outside_mb=2000)
    fake._ensure_base17_loaded()

    first = _post_qwen(tier_client, route, "0.6b")
    with caplog.at_level(logging.WARNING, logger="sidecar"):
        retry = _post_qwen_retry(tier_client, route, "0.6b")

    assert first.status_code == 503
    assert retry.status_code == 200
    [line] = [m for m in caplog.messages if "beside the loaded Qwen 1.7B model" in m]
    assert "~4200 MiB" in line and "~2400 MiB" in line
    assert _live_reservations() == []


def _retry_beside_the_17b(monkeypatch, client, caplog, route) -> str:
    """Pass 3's case again; returns the "beside the loaded Qwen" warning of the retry."""
    _tier_card(monkeypatch, client.fake_qwen, total_mb=8188, outside_mb=2000)
    client.fake_qwen._ensure_base17_loaded()
    _post_qwen(client, route, "0.6b")
    with caplog.at_level(logging.WARNING, logger="sidecar"):
        assert _post_qwen_retry(client, route, "0.6b").status_code == 200
    [line] = [m for m in caplog.messages if "beside the loaded Qwen 1.7B model" in m]
    assert "~4200 MiB" in line and "~2400 MiB" in line
    return line


def _stub_foreign_pid(monkeypatch, answer) -> None:
    monkeypatch.setattr(main.PlacementController, "_foreign_pid_holds_device", staticmethod(lambda key: answer))


@pytest.mark.parametrize("route", ["load", "synthesize"])
def test_own_overhead_is_not_blamed_on_other_programs(monkeypatch, tier_client, caplog, route):
    _stub_foreign_pid(monkeypatch, False)
    line = _retry_beside_the_17b(monkeypatch, tier_client, caplog, route)
    assert "no other compute program is listed on the card" in line
    assert "probably this sidecar's own CUDA context, cache and other models" in line
    assert "display programs and unlisted ones cannot be ruled out" in line


@pytest.mark.parametrize("route", ["load", "synthesize"])
def test_a_foreign_process_is_still_named(monkeypatch, tier_client, caplog, route):
    _stub_foreign_pid(monkeypatch, True)
    line = _retry_beside_the_17b(monkeypatch, tier_client, caplog, route)
    assert "this sidecar's own CUDA context, cache and other models, and possibly other programs" in line
    assert "another process is listed on the card, but not how much it uses" in line


@pytest.mark.parametrize("route", ["load", "synthesize"])
def test_unknown_attribution_says_so(monkeypatch, tier_client, caplog, route):
    _stub_foreign_pid(monkeypatch, None)
    line = _retry_beside_the_17b(monkeypatch, tier_client, caplog, route)
    assert "(could be this sidecar itself or other programs)" in line
    assert "CUDA" not in line


def test_the_kept_tier_warning_names_no_soft_threshold_that_is_off(monkeypatch, tier_client, caplog):
    monkeypatch.setenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", "-1")
    _stub_foreign_pid(monkeypatch, None)
    line = _retry_beside_the_17b(monkeypatch, tier_client, caplog, "load")
    assert "loading model=0.6b is over the usual booking limit on cuda:0: needs 3072 MiB beside the loaded" in line
    assert "soft" not in line


def test_a_loaded_06b_needs_only_what_it_has_not_loaded(monkeypatch, tier_client, caplog):
    """A159's figures on a 10 GB card: 3563 MiB free, both tiers loaded."""
    fake = tier_client.fake_qwen
    fake._ensure_base_loaded()
    fake._ensure_base17_loaded()
    fake._base_weights_mb, fake._base17_weights_mb = 1744, 3678
    card = {"kind": "cuda", "index": 0, "label": "g0", "totalMb": 10240, "freeMb": 3563}
    monkeypatch.setattr(main._placement, "probe", lambda: [dict(card)])
    _stub_foreign_pid(monkeypatch, None)

    assert _post_qwen(tier_client, "synthesize", "0.6b").status_code == 503
    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = _post_qwen_retry(tier_client, "synthesize", "0.6b")

    assert r.status_code == 200
    [line] = [m for m in caplog.messages if "beside the loaded Qwen" in m]
    assert (
        "running model=0.6b is over the usual booking limit on cuda:0: needs 1328 MiB beside the loaded "
        "Qwen 1.7B model (~3678 MiB)" in line
    )
    assert "~1255 MiB more in use" in line


def test_the_batch_warning_names_the_card_it_does_not_fit(monkeypatch, batch_client, caplog):
    _fake_card(monkeypatch, free_mb=_NO_ROOM_MB, total_mb=8000)

    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = _post_batch(batch_client)

    assert r.status_code == 200
    [line] = [m for m in caplog.messages if "loading anyway" in m]
    assert "needs 3072 MiB and does not fit cuda:0; loading anyway" in line


def test_the_batch_warning_with_no_graphics_card_names_none(monkeypatch, batch_client, caplog):
    _fake_card(monkeypatch, free_mb=_NO_ROOM_MB)
    host = {"kind": "cpu", "index": 0, "label": "cpu", "totalMb": 32000, "freeMb": 16000}
    monkeypatch.setattr(main._placement, "probe", lambda: [dict(host)])

    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = _post_batch(batch_client)

    assert r.status_code == 200
    [line] = [m for m in caplog.messages if "loading anyway" in m]
    assert "needs 3072 MiB and no graphics card is listed; loading anyway" in line
    assert "None" not in line


def test_the_batch_warning_names_no_soft_threshold_that_is_off(monkeypatch, batch_client, caplog):
    monkeypatch.setenv("SIDECAR_VRAM_RECYCLE_SOFT_MB", "-1")
    _fake_card(monkeypatch, free_mb=_NO_ROOM_MB, total_mb=8000)

    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = _post_batch(batch_client)

    assert r.status_code == 200
    [line] = [m for m in caplog.messages if "loading anyway" in m]
    assert "admission (qwen): loading model=0.6b: needs " in line
    assert "soft" not in line


def test_a_mac_makes_no_cuda_claim(monkeypatch, tier_client, caplog):
    """The mps row counts the whole machine's memory, and NVML has no answer."""
    fake = tier_client.fake_qwen
    fake._device = "mps"
    # The fake is not a QwenEngine, so name its card as a real one on mps would.
    monkeypatch.setattr(main, "_own_qwen_card", lambda qwen: "mps:0")
    monkeypatch.setattr(main.PlacementController, "_foreign_pid_holds_device", staticmethod(_REAL_FOREIGN_PID))
    monkeypatch.setattr(main, "_load_pynvml", lambda: pytest.fail("NVML asked about an mps card"))

    def probe():
        free = 16384 - 10500
        free -= _BASE_MB if fake._base is not None else 0
        free -= _BASE17_MB if fake._base17 is not None else 0
        return [{"kind": "mps", "index": 0, "label": "apple-mps", "totalMb": 16384, "freeMb": max(free, 0)}]

    monkeypatch.setattr(main._placement, "probe", probe)
    fake._ensure_base17_loaded()
    with caplog.at_level(logging.WARNING, logger="sidecar"):
        _post_qwen(tier_client, "load", "0.6b")
        assert _post_qwen_retry(tier_client, "load", "0.6b").status_code == 200

    [line] = [m for m in caplog.messages if "beside the loaded Qwen 1.7B model" in m]
    assert "on mps:0" in line
    assert "more in use on the card (could be this sidecar itself or other programs)" in line
    assert "CUDA" not in line


@pytest.mark.parametrize("route", ["load", "synthesize"])
def test_attribution_is_asked_for_the_admitted_card(monkeypatch, tier_client, caplog, route):
    asked: list = []
    seen_at_warning: list = []
    real_warning = main.log.warning

    def spy_warning(msg, *args, **kwargs):
        # Later callers ask too; only what was asked by the time of the line counts.
        if "beside the loaded Qwen" in msg:
            seen_at_warning.append(list(asked))
        real_warning(msg, *args, **kwargs)

    monkeypatch.setattr(main.PlacementController, "_foreign_pid_holds_device", staticmethod(asked.append))
    monkeypatch.setattr(main.log, "warning", spy_warning)
    _retry_beside_the_17b(monkeypatch, tier_client, caplog, route)

    assert seen_at_warning == [["cuda:0"]]


def test_a_batch_is_admitted_beside_the_other_tier_at_once(monkeypatch, tier_client, caplog):
    """`/synthesize-batch` never refuses, so it does not wait for a retry."""
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=6188)
    fake._ensure_base17_loaded()

    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = _post_batch(tier_client, model="0.6b")

    assert r.status_code == 200
    assert [m for m in caplog.messages if "beside the loaded Qwen 1.7B model" in m]


def test_the_own_resident_weights_count_in_the_retry_fit(monkeypatch, tier_client):
    # A warm 0.6B synth with both tiers resident and a learned peak of 6500
    # MiB: it fits only once the 0.6B's own weights count as well as the 1.7B's.
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=8188)
    fake._ensure_base_loaded()
    fake._ensure_base17_loaded()
    for resident in (False, True):
        for _ in range(10):
            main._placement.footprints.record("qwen", "0.6b", {}, 6500, resident)
    assert main._placement.footprints.peak_mb("qwen", "0.6b", {}, True) == 6500

    r = _post_qwen_retry(tier_client, "synthesize", "0.6b")

    assert r.status_code == 200


def test_every_admitting_qwen_route_forwards_the_retry_marker(monkeypatch, tier_client):
    from contextlib import asynccontextmanager
    import base64

    seen: list[tuple[Optional[dict], bool]] = []

    @asynccontextmanager
    async def reservation(engine, model, cfg, *args, retry=False, **kwargs):
        seen.append((cfg, retry))
        yield {"noCapacity": {"neededMb": 1, "deviceKey": "cuda:0"}}

    monkeypatch.setattr(main._placement, "reservation", reservation)
    tier_client.post("/load", json={"engine": "qwen"}, headers=_RETRY)
    tier_client.post("/load", json={"engine": "qwen", "model": "1.7b"}, headers=_RETRY)
    tier_client.post(
        "/synthesize", json={"engine": "qwen", "model": "0.6b", "voice": "a", "text": "Hi."}, headers=_RETRY
    )
    tier_client.post(
        "/qwen/clone-voice",
        content=b"\x00\x00" * 100,
        headers={
            **_RETRY,
            "X-Sample-Rate": "24000",
            "X-Voice-Id": "qwen-x",
            "X-Ref-Text": base64.b64encode(b"Hello there.").decode(),
        },
    )

    assert [retry for _, retry in seen] == [True, True, True, True]
    assert (seen[-1][0] or {}).get("op") == "clone"


# Two cold tiers admitted at the same time go to one card.


class _ColdQwen(main.QwenEngine):
    name = "qwen"


def _two_empty_cards(monkeypatch, total_mb: int) -> None:
    monkeypatch.setattr(
        main._placement,
        "probe",
        lambda: [
            {"kind": "cuda", "index": i, "label": f"g{i}", "totalMb": total_mb, "freeMb": total_mb - _CTX_MB}
            for i in (0, 1)
        ],
    )


async def _nested_tiers() -> tuple[dict, dict]:
    async with main._placement.reservation("qwen", "1.7b", {}, heavy=True) as a17:
        async with main._placement.reservation("qwen", "0.6b", {}, heavy=True) as a06:
            return a17, a06


def test_two_cold_tiers_admitted_together_share_a_card(monkeypatch, tier_client):
    import asyncio

    monkeypatch.setitem(main.ENGINES, "qwen", _ColdQwen())
    _two_empty_cards(monkeypatch, total_mb=24000)

    a17, a06 = asyncio.run(_nested_tiers())

    assert a17["device"] == a06["device"]
    assert _live_reservations() == []


def test_a_cold_tier_that_does_not_fit_beside_a_booked_one_is_refused_not_split(monkeypatch, tier_client):
    import asyncio

    monkeypatch.setitem(main.ENGINES, "qwen", _ColdQwen())
    _two_empty_cards(monkeypatch, total_mb=8188)

    a17, a06 = asyncio.run(_nested_tiers())

    assert a17["device"] == "cuda:0"
    assert "noCapacity" in a06, a06
    assert a06["noCapacity"]["deviceKey"] == "cuda:0"


# Between admission and the engine's own claim, another engine's load ladder
# must not free a Qwen model the op is about to use.


def _another_engines_load_ladder() -> None:
    """What a Coqui `/load` admission's ladder runs on cuda:0, on its own loop."""
    import asyncio

    asyncio.run(main._placement._evict_until("cuda:0", "coqui", lambda: None, None, "xtts_v2", None, load=True))


def test_a_warm_17b_batch_keeps_its_base_before_the_engine_claims_it(monkeypatch, tier_client):
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=8188)
    fake._ensure_base17_loaded()
    inside: list[tuple[bool, bool]] = []

    def before_the_claim(model, items, live_instruct=False, device=None):
        # The route leaves the in-flight counter alone (a design waits on it
        # while this batch would wait on the design), and protects the step.
        busy = fake._base17_in_flight.busy
        _another_engines_load_ladder()
        inside.append((busy, fake._base17 is not None))
        return main.SynthBatchResult(pcms=[b"\x00\x00"], sample_rate=24000)

    monkeypatch.setattr(fake, "synthesize_batch", before_the_claim)

    assert _post_batch(tier_client, model="1.7b").status_code == 200
    assert inside == [(False, True)]
    assert main._placement._protected_steps.get("qwen.base17", 0) == 0


@pytest.mark.parametrize("op", ["mint", "design"])
@pytest.mark.parametrize("with17", [False, True])
def test_mint_and_design_keep_the_06b_before_their_claim(monkeypatch, tier_client, op, with17):
    import asyncio

    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=24000)
    fake._ensure_base_loaded()
    if with17:
        fake._ensure_base17_loaded()
    fake._base_last_used = 0.0

    async def admit_then_ladder() -> dict:
        async with main._placement.reservation("qwen", "1.7b", {"op": op}, heavy=True) as adm:
            await asyncio.to_thread(_another_engines_load_ladder)
            return adm

    adm = asyncio.run(admit_then_ladder())

    assert adm["device"] == "cuda:0"
    assert fake._base is not None
    assert main._placement._protected_steps.get("qwen.base", 0) == 0


def _post_qwen_retry(client, route: str, model: str):
    """`_post_qwen` as Node's retry sends it, once its levers have nothing more to free."""
    if route == "load":
        return client.post("/load", json={"engine": "qwen", "model": model}, headers=_RETRY)
    return client.post(
        "/synthesize", json={"engine": "qwen", "model": model, "voice": "a", "text": "Hi."}, headers=_RETRY
    )
