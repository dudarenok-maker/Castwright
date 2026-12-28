"""#6605 — Coqui runs on the processor when there is no graphics device, and
whenever `COQUI_DEVICE=cpu`. Every case uses a fake probe: no model, no GPU."""
from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path
from typing import Optional

import pytest
from fastapi.testclient import TestClient

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import main  # noqa: E402


def _cpu(free: int = 32000) -> dict:
    return {"kind": "cpu", "index": 0, "label": "cpu", "totalMb": 32000, "freeMb": free}


def _cuda(free: int, index: int = 0) -> dict:
    return {"kind": "cuda", "index": index, "label": "g", "totalMb": 8192, "freeMb": free}


def _mps(free: int) -> dict:
    return {"kind": "mps", "index": 0, "label": "apple-mps", "totalMb": 16384, "freeMb": free}


NO_GPU = [_cpu()]
FULL_CARD = [_cuda(300), _cpu()]
ROOMY_CARD = [_cuda(8000), _cpu()]
MAC = [_mps(9000), _cpu()]
FULL_MAC = [_mps(900), _cpu()]


@pytest.fixture(autouse=True)
def _no_coqui_pin(monkeypatch):
    monkeypatch.delenv("COQUI_DEVICE", raising=False)
    # The real count would read this computer's cards.
    monkeypatch.setattr(main, "_cuda_device_count", lambda: 0)


def _controller(devices: list[dict], resident: Optional[str] = None) -> main.PlacementController:
    return main.PlacementController(
        probe=lambda: devices,
        footprints=main.FootprintTable(),
        ledger=main.ReservationLedger(),
        reserve_mb=lambda: 500,
        is_resident=lambda engine: resident,
    )


def _decide(
    path: str, devices: list[dict], engine: str = "coqui",
    pinned: Optional[str] = None, resident: Optional[str] = None, **kw,
) -> dict:
    """The admission answer from either entry point, on a fresh controller."""
    pc = _controller(devices, resident)
    cap = main._ENGINE_CAPACITY_PROFILE[engine]

    async def body() -> dict:
        if path == "admit":
            return await pc.admit(engine, None, {}, cap["cpu_capable"], cap["heavy"], pinned=pinned)
        async with pc.reservation(
            engine, None, {}, cpu_capable=cap["cpu_capable"], heavy=cap["heavy"], pinned=pinned, **kw
        ) as adm:
            if adm.get("device") == "cpu":
                assert pc.ledger.engines_holding("cpu") == set()
            return adm

    return asyncio.run(body())


PATHS = ["admit", "reservation"]


@pytest.mark.parametrize("path", PATHS)
def test_no_graphics_device_admits_coqui_on_cpu(path):
    assert _decide(path, NO_GPU) == {"device": "cpu"}


@pytest.mark.parametrize("path", PATHS)
def test_no_graphics_device_leaves_qwen_refused(path):
    assert "noCapacity" in _decide(path, NO_GPU, engine="qwen")


@pytest.mark.parametrize("path", PATHS)
def test_mps_only_keeps_coqui_on_mps(path):
    assert _decide(path, MAC) == {"device": "mps:0"}


@pytest.mark.parametrize("path", PATHS)
@pytest.mark.parametrize("devices", [FULL_CARD, FULL_MAC], ids=["full-card", "mac-short-of-memory"])
def test_a_full_graphics_device_still_refuses(path, devices):
    assert "noCapacity" in _decide(path, devices)


@pytest.mark.parametrize("path", PATHS)
def test_pin_to_a_missing_card_still_refuses(path, monkeypatch):
    monkeypatch.setenv("COQUI_DEVICE", "cuda:1")
    out = _decide(path, NO_GPU, pinned="cuda:1")
    assert out["noCapacity"]["deviceKey"] == "cuda:1"


@pytest.mark.parametrize("path", PATHS)
@pytest.mark.parametrize("value", ["cuda", "mps", "cuda-uuid:00000000-0000-0000-0000-000000000000"])
def test_a_graphics_pin_without_an_index_is_not_moved_to_cpu(path, value, monkeypatch):
    """None of these yields an admission pin key, but each still names graphics."""
    monkeypatch.setenv("COQUI_DEVICE", value)
    assert "noCapacity" in _decide(path, NO_GPU)


@pytest.mark.parametrize("path", PATHS)
def test_resident_card_that_vanished_still_refuses(path):
    assert "noCapacity" in _decide(path, NO_GPU, resident="cuda:0")


@pytest.mark.parametrize("path", PATHS)
@pytest.mark.parametrize("value", ["cpu", " CPU "])
@pytest.mark.parametrize(
    "devices", [MAC, FULL_MAC, ROOMY_CARD, FULL_CARD, NO_GPU],
    ids=["mps", "full-mps", "card", "full-card", "none"],
)
def test_coqui_device_cpu_wins_on_every_platform(path, value, devices, monkeypatch):
    monkeypatch.setenv("COQUI_DEVICE", value)
    assert _decide(path, devices) == {"device": "cpu"}


def test_coqui_device_cpu_beats_a_device_hint_and_an_outside_usage_refusal(monkeypatch):
    monkeypatch.setenv("COQUI_DEVICE", "cpu")
    card = {**_cuda(8000), "driverFreeMb": 100}
    out = _decide(
        "reservation", [card, _cpu()], preferred="cuda:0",
        foreign={"refuse": True, "allow": frozenset()},
    )
    assert out == {"device": "cpu"}


@pytest.mark.parametrize("path", PATHS)
def test_coqui_device_cpu_does_not_move_qwen(path, monkeypatch):
    monkeypatch.setenv("COQUI_DEVICE", "cpu")
    assert _decide(path, ROOMY_CARD, engine="qwen") == {"device": "cuda:0"}


# --- the routes that admit Coqui -------------------------------------------


class _FakeCoqui(main.CoquiEngine):
    """Records which device each route ends up loading Coqui on."""

    def __init__(self) -> None:
        super().__init__()
        self.devices: list[Optional[str]] = []

    def _ensure_loaded(self, model: str, device: Optional[str] = None) -> None:
        self.devices.append(device)
        self._tts = object()

    def synthesize(self, model, voice, text, language=None, device=None):
        # A lazy load inside synthesize resolves the engine's own device.
        self.devices.append(self._device)
        return main.SynthResult(pcm=b"\x00\x00", sample_rate=24000)

    def clone_voice(self, voice_id, ref_audio, sample_rate, audition_text, *, language=None, device=None):
        self.devices.append(device)
        return main.SynthResult(pcm=b"\x00\x00", sample_rate=24000)


def _call(client: TestClient, route: str):
    if route == "/load":
        return client.post("/load", json={"engine": "coqui"})
    if route == "/synthesize":
        return client.post(
            "/synthesize",
            json={"engine": "coqui", "model": "xtts_v2", "voice": "v", "text": "Hello."},
        )
    return client.post(
        "/xtts/clone-voice",
        content=b"\x00\x00" * 100,
        headers={"X-Sample-Rate": "24000", "X-Voice-Id": "xtts-abc"},
    )


ROUTES = ["/load", "/synthesize", "/xtts/clone-voice"]


@pytest.fixture
def route_client(monkeypatch, tmp_path):
    """Builds the client after the test has set COQUI_DEVICE, which the engine
    reads at construction."""
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "1")
    monkeypatch.setenv("XTTS_VOICES_DIR", str(tmp_path))
    monkeypatch.delitem(main.ENGINES, "kokoro", raising=False)
    main._reset_poison_for_test()

    def build(devices: list[dict]):
        fake = _FakeCoqui()
        monkeypatch.setitem(main.ENGINES, "coqui", fake)
        monkeypatch.setattr(main._placement, "probe", lambda: devices)
        return TestClient(main.app), fake

    yield build
    main._reset_poison_for_test()


@pytest.mark.parametrize("route", ROUTES)
def test_route_on_a_computer_without_graphics_uses_the_cpu(route, route_client):
    client, fake = route_client(NO_GPU)
    r = _call(client, route)
    assert r.status_code == 200, r.text
    # /synthesize loads lazily from the engine's own "auto", which resolves to
    # cpu on such a computer (see the prediction tests below).
    assert fake.devices == [("auto" if route == "/synthesize" else "cpu")]


@pytest.mark.parametrize("route", ROUTES)
def test_route_with_coqui_device_cpu_on_a_mac_uses_the_cpu(route, route_client, monkeypatch):
    monkeypatch.setenv("COQUI_DEVICE", "cpu")
    client, fake = route_client(FULL_MAC)
    r = _call(client, route)
    assert r.status_code == 200, r.text
    assert fake.devices == ["cpu"]


@pytest.mark.parametrize("route", ROUTES)
def test_route_on_a_full_card_still_answers_no_capacity(route, route_client):
    client, fake = route_client(FULL_CARD)
    r = _call(client, route)
    assert r.status_code == 503, r.text
    assert r.json()["noCapacity"] is True
    assert fake.devices == []


# --- the engine --------------------------------------------------------------


@pytest.mark.parametrize("value,expected", [(None, "1"), ("auto", "1"), ("mps", "1"), ("cpu", None)])
def test_coqui_sets_the_mps_fallback_when_it_may_use_mps(value, expected, monkeypatch):
    # setenv first so monkeypatch removes whatever the constructor sets.
    monkeypatch.setenv("PYTORCH_ENABLE_MPS_FALLBACK", "0")
    monkeypatch.delenv("PYTORCH_ENABLE_MPS_FALLBACK")
    if value is not None:
        monkeypatch.setenv("COQUI_DEVICE", value)
    main.CoquiEngine()
    assert os.environ.get("PYTORCH_ENABLE_MPS_FALLBACK") == expected


class _Torch:
    """Just enough torch for device resolution."""

    def __init__(self, cuda: bool = False, mps: bool = False) -> None:
        flag = lambda value: type("F", (), {"is_available": staticmethod(lambda: value)})()
        self.cuda = flag(cuda)
        self.backends = type("B", (), {"mps": flag(mps)})()
        self.version = type("V", (), {"hip": None})()


def test_a_cpu_load_has_no_cuda_extras_and_unload_restores_the_request(monkeypatch):
    monkeypatch.setenv("COQUI_HALF", "1")
    monkeypatch.setenv("COQUI_DEEPSPEED", "1")
    eng = main.CoquiEngine()
    opts = eng._resolve_runtime_options(_Torch(cuda=True), device_override="cpu")
    assert opts == {"device": "cpu", "half": False, "deepspeed": False}
    with eng._synth_lock:
        assert eng._publish_loaded_locked(eng._load_epoch, object(), None, "cpu", False, [])
    assert eng._device == "cpu"
    eng.unload()
    assert eng._device == eng._requested_device == "auto"


@pytest.mark.parametrize(
    "value,torch,devices,expected",
    [
        (None, _Torch(), NO_GPU, "cpu"),
        (None, _Torch(mps=True), MAC, "mps"),
        (None, _Torch(cuda=True), ROOMY_CARD, "cuda"),
        ("cpu", _Torch(mps=True), MAC, "cpu"),
        ("cpu", _Torch(cuda=True), ROOMY_CARD, "cpu"),
    ],
)
def test_the_health_prediction_agrees_with_admission(value, torch, devices, expected, monkeypatch):
    """The Model Manager's "slow" note reads this prediction."""
    if value is not None:
        monkeypatch.setenv("COQUI_DEVICE", value)
    monkeypatch.setitem(main.ENGINES, "coqui", main.CoquiEngine())
    predicted = main._compute_device_predictions(torch, None)["coqui"]
    assert predicted == expected
    assert main._normalize_device_family(_decide("reservation", devices)["device"]) == expected


# --- a graphics card the probe could not read -------------------------------


@pytest.mark.parametrize("path", PATHS)
def test_an_unreadable_graphics_card_is_not_no_graphics(path, monkeypatch):
    """probe_capacity omits a card whose memory query raised."""
    monkeypatch.setattr(main, "_cuda_device_count", lambda: 1)
    assert "noCapacity" in _decide(path, NO_GPU)


@pytest.mark.parametrize("path", PATHS)
def test_coqui_device_cpu_still_wins_with_an_unreadable_card(path, monkeypatch):
    monkeypatch.setattr(main, "_cuda_device_count", lambda: 1)
    monkeypatch.setenv("COQUI_DEVICE", "cpu")
    assert _decide(path, NO_GPU) == {"device": "cpu"}


def test_an_unresolved_uuid_pin_is_not_predicted_as_cpu(monkeypatch):
    """Admission refuses it, so the Model Manager must not promise a slow run."""
    monkeypatch.setenv("COQUI_DEVICE", "cuda-uuid:00000000-0000-0000-0000-000000000000")
    monkeypatch.setitem(main.ENGINES, "coqui", main.CoquiEngine())
    assert main._compute_device_predictions(_Torch(), None)["coqui"] is None
