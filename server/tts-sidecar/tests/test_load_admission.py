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
    assert [m for m in caplog.messages if "soft recycle threshold" in m]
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

    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = tier_client.post("/load", json={"engine": "qwen", **second})

    assert r.status_code == 200
    assert fake._base is not None and fake._base17 is not None
    assert [m for m in caplog.messages if "soft recycle threshold" in m]
    assert _live_reservations() == []


@pytest.mark.parametrize("model,total_mb", [("0.6b", 6144), ("1.7b", 8188)])
def test_warm_synth_keeps_the_other_qwen_tier(monkeypatch, tier_client, caplog, model, total_mb):
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=total_mb)
    fake._ensure_base_loaded()
    fake._ensure_base17_loaded()

    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = tier_client.post(
            "/synthesize", json={"engine": "qwen", "model": model, "voice": "a", "text": "Hi."}
        )

    assert r.status_code == 200
    assert fake._base is not None and fake._base17 is not None
    assert [m for m in caplog.messages if "soft recycle threshold" in m]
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
    # 6188 - 400 - 4200 = 1588 MiB free, all of it taken by the 1.7B.
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=6188)
    fake._ensure_base17_loaded()

    with caplog.at_level(logging.WARNING, logger="sidecar"):
        r = _post_qwen(tier_client, route, "0.6b")

    assert r.status_code == 200
    assert [m for m in caplog.messages if "beside the loaded Qwen 1.7B model" in m]
    assert _live_reservations() == []


@pytest.mark.parametrize("route", ["load", "synthesize"])
def test_outside_usage_beside_the_other_tier_is_no_capacity(monkeypatch, tier_client, route):
    # 8188 - 400 - 4200 - 3000 = 588 MiB free: not even the 0.6B weights fit.
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=8188, outside_mb=3000)
    fake._ensure_base17_loaded()

    r = _post_qwen(tier_client, route, "0.6b")

    assert r.status_code == 503
    assert r.json()["deviceKey"] == "cuda:0"
    assert fake._base is None
    assert _live_reservations() == []


def test_a_card_too_small_even_without_the_other_tier_is_no_capacity(monkeypatch, tier_client):
    # The cold 1.7B does not fit 6144 MiB even with the 0.6B's memory free.
    fake = tier_client.fake_qwen
    _tier_card(monkeypatch, fake, total_mb=6144)
    fake._ensure_base_loaded()

    r = _post_qwen(tier_client, "load", "1.7b")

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

    r = _post_qwen(tier_client, "load", "0.6b")

    assert r.status_code == 503
    assert fake._base is None
    assert main._placement.ledger.reserved_mb("cuda:0") == 0
    assert _live_reservations() == []
