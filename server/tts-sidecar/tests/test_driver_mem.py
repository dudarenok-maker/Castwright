"""#4995 T1 — `_DriverMemReader` and the `probe_capacity` driver-free fields.

`torch.cuda.mem_get_info` is a per-process view under WDDM; NVML is the
driver-wide one. The reader learns the card's true free memory from NVML
(matched to torch's card by UUID) so `probe_capacity` can report
`freeMb = min(torchFree, driverFree)` plus both raw figures.

Every test drives a FAKE NVML through the `_load_pynvml` seam — the real one is
never touched, so these run on any box (including one whose GPU is busy)."""
from __future__ import annotations

import logging
import sys
import types
from pathlib import Path

import pytest

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import main  # noqa: E402

MIB = 1024 * 1024
UNAVAILABLE_PREFIX = "driver-wide free VRAM unavailable"


class FakeNvml:
    """A fake pynvml with NVML's real reference-counted init/shutdown: a handle
    works only while at least one nvmlInit is outstanding, exactly as the C
    library behaves. `cards` is a list of (uuid_without_prefix, free_mib) in
    NVML's own enumeration order."""

    def __init__(self, cards, init_exc=None):
        self.cards = [list(c) for c in cards]
        self.init_exc = init_exc
        self.refcount = 0
        self.init_calls = 0
        self.shutdown_calls = 0
        self.count_calls = 0
        self.bad_handles: set[int] = set()  # indices whose handle raises (GPU lost)

    def nvmlInit(self):
        self.init_calls += 1
        if self.init_exc is not None:
            raise self.init_exc
        self.refcount += 1

    def nvmlShutdown(self):
        self.shutdown_calls += 1
        if self.refcount > 0:
            self.refcount -= 1

    def _live(self):
        if self.refcount <= 0:
            raise RuntimeError("NVML_ERROR_UNINITIALIZED")

    def nvmlDeviceGetCount(self):
        self._live()
        self.count_calls += 1
        return len(self.cards)

    def nvmlDeviceGetHandleByIndex(self, i):
        self._live()
        return ("h", i)

    def nvmlDeviceGetUUID(self, handle):
        self._live()
        return "GPU-" + self.cards[handle[1]][0].upper()

    def nvmlDeviceGetMemoryInfo(self, handle):
        self._live()
        if handle[1] in self.bad_handles:
            raise RuntimeError("NVML_ERROR_GPU_IS_LOST")
        return types.SimpleNamespace(free=self.cards[handle[1]][1] * MIB)

    def nvmlDeviceGetComputeRunningProcesses(self, handle):
        self._live()
        return []


class RaisingNvml:
    """Any attribute access is a failure — proves a code path never reaches NVML."""

    def __getattr__(self, name):
        raise AssertionError(f"NVML touched: {name}")


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def _reader(monkeypatch, nvml, clock=None):
    monkeypatch.setattr(main, "_load_pynvml", lambda: nvml)
    return main._DriverMemReader(clock=clock or Clock())


@pytest.fixture(autouse=True)
def _fresh_singleton(monkeypatch):
    """Each test gets its own reader singleton, and the driver-free switch ON
    (conftest defaults it OFF suite-wide)."""
    monkeypatch.setenv("SIDECAR_CAPACITY_DRIVER_FREE", "1")
    monkeypatch.setattr(main, "_DRIVER_MEM", main._DriverMemReader())


# ---------------------------------------------------------------- the reader


def test_free_mib_matches_by_uuid_ignoring_prefix_and_case(monkeypatch):
    nvml = FakeNvml([("aaaa-1111", 5000)])
    r = _reader(monkeypatch, nvml)
    assert r.free_mib("aaaa-1111") == 5000
    assert r.free_mib("GPU-AAAA-1111") == 5000


def test_free_mib_reversed_nvml_order_still_matched_by_uuid(monkeypatch):
    nvml = FakeNvml([("bbbb", 111), ("aaaa", 222)])  # NVML lists b before a
    r = _reader(monkeypatch, nvml)
    assert r.free_mib("aaaa") == 222
    assert r.free_mib("bbbb") == 111


def test_free_mib_unknown_and_idx_fallback_uuid_give_none(monkeypatch):
    nvml = FakeNvml([("aaaa", 5000)])
    r = _reader(monkeypatch, nvml)
    assert r.free_mib("zzzz") is None
    assert r.free_mib("idx-0") is None
    assert r.free_mib(None) is None
    assert r.free_mib("") is None


def test_values_are_never_cached(monkeypatch):
    nvml = FakeNvml([("aaaa", 5000)])
    r = _reader(monkeypatch, nvml)
    assert r.free_mib("aaaa") == 5000
    nvml.cards[0][1] = 7000  # an unload just freed memory
    assert r.free_mib("aaaa") == 7000


def test_init_once_and_never_shut_down(monkeypatch):
    nvml = FakeNvml([("aaaa", 5000)])
    r = _reader(monkeypatch, nvml)
    for _ in range(5):
        r.free_mib("aaaa")
    assert nvml.init_calls == 1
    assert nvml.shutdown_calls == 0


def test_foreign_pid_init_shutdown_pair_cannot_tear_down_our_handles(monkeypatch):
    """`_foreign_pid_holds_device` brackets every call in nvmlInit/nvmlShutdown.
    NVML reference-counts those (the fake models it), so our single outstanding
    init keeps the library — and our handles — alive across that pair."""
    nvml = FakeNvml([("aaaa", 5000)])
    r = _reader(monkeypatch, nvml)
    assert r.free_mib("aaaa") == 5000
    assert nvml.refcount == 1
    assert main.PlacementController._foreign_pid_holds_device("cuda:0") is False
    assert nvml.init_calls == 2 and nvml.shutdown_calls == 1
    assert nvml.refcount == 1  # still held by the reader
    assert r.free_mib("aaaa") == 5000  # handle survived the pair


def test_pynvml_missing_logs_once_and_gives_none(monkeypatch, caplog):
    monkeypatch.setattr(main, "_load_pynvml", lambda: None)
    r = main._DriverMemReader(clock=Clock())
    with caplog.at_level(logging.INFO, logger="sidecar"):
        assert r.free_mib("aaaa") is None
        assert r.free_mib("aaaa") is None
        r.warm()
    msgs = [m for m in caplog.messages if UNAVAILABLE_PREFIX in m]
    assert len(msgs) == 1
    assert "capacity uses torch's per-process figure" in msgs[0]


def test_nvml_init_raising_logs_once_latches_and_gives_none(monkeypatch, caplog):
    nvml = FakeNvml([("aaaa", 5000)], init_exc=RuntimeError("NVML_ERROR_DRIVER_NOT_LOADED"))
    r = _reader(monkeypatch, nvml)
    with caplog.at_level(logging.INFO, logger="sidecar"):
        assert r.free_mib("aaaa") is None
        assert r.free_mib("aaaa") is None
    msgs = [m for m in caplog.messages if UNAVAILABLE_PREFIX in m]
    assert len(msgs) == 1 and "DRIVER_NOT_LOADED" in msgs[0]
    assert nvml.init_calls == 1  # latched: not retried every probe


def test_handle_error_gives_none_for_that_card_only_and_rebuild_is_throttled(monkeypatch):
    nvml = FakeNvml([("aaaa", 5000), ("bbbb", 3000)])
    clock = Clock()
    r = _reader(monkeypatch, nvml, clock)
    assert r.free_mib("aaaa") == 5000
    builds = nvml.count_calls
    assert builds == 1

    nvml.bad_handles.add(0)  # card aaaa is lost
    assert r.free_mib("aaaa") is None
    assert r.free_mib("bbbb") == 3000  # the other card is unaffected

    # stale, but inside the 30 s window: no rebuild however often we read
    clock.now += 29
    for _ in range(3):
        assert r.free_mib("aaaa") is None
    assert nvml.count_calls == builds

    # past the window: exactly one rebuild, then throttled again
    clock.now += 2
    nvml.bad_handles.clear()
    assert r.free_mib("aaaa") == 5000
    assert nvml.count_calls == builds + 1
    nvml.bad_handles.add(0)
    assert r.free_mib("aaaa") is None
    assert r.free_mib("aaaa") is None
    assert nvml.count_calls == builds + 1


def test_reader_never_raises_whatever_nvml_does(monkeypatch):
    class Hostile(FakeNvml):
        def nvmlDeviceGetMemoryInfo(self, handle):
            raise ValueError("garbage")

        def nvmlDeviceGetUUID(self, handle):
            return object()  # not a str

    r = _reader(monkeypatch, Hostile([("aaaa", 1)]))
    assert r.free_mib("aaaa") is None


def test_warm_initialises_so_the_event_loop_never_pays_for_the_dll(monkeypatch):
    nvml = FakeNvml([("aaaa", 5000)])
    monkeypatch.setattr(main, "_cuda_device_count", lambda: 1)
    monkeypatch.setattr(main, "_cuda_is_rocm", lambda: False)
    r = _reader(monkeypatch, nvml)
    r.warm()
    assert nvml.init_calls == 1 and nvml.count_calls == 1


def test_warm_is_a_noop_with_kill_switch_off_or_no_cuda(monkeypatch):
    nvml = FakeNvml([("aaaa", 5000)])
    monkeypatch.setattr(main, "_cuda_is_rocm", lambda: False)
    r = _reader(monkeypatch, nvml)
    monkeypatch.setattr(main, "_cuda_device_count", lambda: 1)
    monkeypatch.setenv("SIDECAR_CAPACITY_DRIVER_FREE", "0")
    r.warm()
    monkeypatch.setenv("SIDECAR_CAPACITY_DRIVER_FREE", "1")
    monkeypatch.setattr(main, "_cuda_device_count", lambda: 0)
    r.warm()
    assert nvml.init_calls == 0


def test_start_device_probe_warms_the_reader_off_the_event_loop(monkeypatch):
    import asyncio

    seen = []
    monkeypatch.setattr(main, "_run_device_probe", lambda: None)
    monkeypatch.setattr(main._DRIVER_MEM, "warm", lambda: seen.append("warm"))

    async def go():
        await main._start_device_probe()
        await asyncio.sleep(0.2)

    asyncio.run(go())
    assert seen == ["warm"]


# ----------------------------------------------------------------- _cuda_uuid


def _fake_torch(uuid_value=None, raises=False):
    def props(i):
        if raises:
            raise RuntimeError("no such device")
        ns = types.SimpleNamespace(name="Card")
        if uuid_value is not None:
            ns.uuid = uuid_value
        return ns

    return types.SimpleNamespace(cuda=types.SimpleNamespace(get_device_properties=props))


def test_cuda_uuid_reads_torch_device_properties(monkeypatch):
    monkeypatch.setitem(sys.modules, "torch", _fake_torch("1831b67f-aaaa"))
    assert main._cuda_uuid(0) == "1831b67f-aaaa"


def test_cuda_uuid_none_on_any_failure_or_missing(monkeypatch):
    monkeypatch.setitem(sys.modules, "torch", _fake_torch(raises=True))
    assert main._cuda_uuid(0) is None
    monkeypatch.setitem(sys.modules, "torch", _fake_torch(uuid_value=None))
    assert main._cuda_uuid(0) is None
    monkeypatch.setitem(sys.modules, "torch", _fake_torch(uuid_value=""))
    assert main._cuda_uuid(0) is None


# ------------------------------------------------------------ probe_capacity


def _wire_probe(monkeypatch, torch_free_mib, uuids, nvml, kind_rocm=False, total_mib=8192):
    monkeypatch.setattr(main, "_cuda_device_count", lambda: len(torch_free_mib))
    monkeypatch.setattr(main, "_mps_available", lambda: False)
    monkeypatch.setattr(main, "_cuda_is_rocm", lambda: kind_rocm)
    monkeypatch.setattr(main, "_cuda_mem_get_info", lambda i: (torch_free_mib[i] * MIB, total_mib * MIB))
    monkeypatch.setattr(main, "_cuda_label", lambda i: f"gpu{i}")
    monkeypatch.setattr(main, "_cuda_uuid", lambda i: uuids[i])
    monkeypatch.setattr(main, "_load_pynvml", lambda: nvml)
    monkeypatch.setattr(main, "_DRIVER_MEM", main._DriverMemReader(clock=Clock()))


def _cuda_rows(rows):
    return [r for r in rows if r["kind"] == "cuda"]


def test_probe_takes_the_lower_of_torch_and_driver(monkeypatch):
    _wire_probe(monkeypatch, [7068], ["aaaa"], FakeNvml([("aaaa", 43)]))
    (row,) = _cuda_rows(main.probe_capacity())
    assert row == {
        "kind": "cuda", "index": 0, "label": "gpu0", "totalMb": 8192,
        "freeMb": 43, "torchFreeMb": 7068, "driverFreeMb": 43,
    }


def test_probe_driver_higher_than_torch_keeps_torch(monkeypatch):
    _wire_probe(monkeypatch, [2000], ["aaaa"], FakeNvml([("aaaa", 7700)]))
    (row,) = _cuda_rows(main.probe_capacity())
    assert (row["freeMb"], row["torchFreeMb"], row["driverFreeMb"]) == (2000, 2000, 7700)


def test_probe_matches_reversed_nvml_order_by_uuid(monkeypatch):
    nvml = FakeNvml([("bbbb", 100), ("aaaa", 6000)])  # NVML enumerates b first
    _wire_probe(monkeypatch, [8000, 8000], ["aaaa", "bbbb"], nvml)
    a, b = _cuda_rows(main.probe_capacity())
    assert (a["driverFreeMb"], b["driverFreeMb"]) == (6000, 100)
    assert (a["freeMb"], b["freeMb"]) == (6000, 100)


def test_probe_cuda_visible_devices_subset_torch_sees_one_nvml_sees_two(monkeypatch):
    nvml = FakeNvml([("aaaa", 1000), ("bbbb", 2000)])
    _wire_probe(monkeypatch, [8000], ["bbbb"], nvml)  # torch sees only card b
    rows = _cuda_rows(main.probe_capacity())
    assert len(rows) == 1 and rows[0]["driverFreeMb"] == 2000


def test_probe_idx_fallback_uuid_gets_no_nvml_figure(monkeypatch):
    _wire_probe(monkeypatch, [4000], ["idx-0"], FakeNvml([("aaaa", 10)]))
    (row,) = _cuda_rows(main.probe_capacity())
    assert (row["freeMb"], row["torchFreeMb"], row["driverFreeMb"]) == (4000, 4000, None)


def test_probe_uuid_seam_returning_none_gets_no_nvml_figure(monkeypatch):
    _wire_probe(monkeypatch, [4000], [None], FakeNvml([("aaaa", 10)]))
    (row,) = _cuda_rows(main.probe_capacity())
    assert row["driverFreeMb"] is None and row["freeMb"] == 4000


def test_probe_pynvml_missing_gives_todays_rows_plus_null_driver(monkeypatch, caplog):
    _wire_probe(monkeypatch, [4000], ["aaaa"], None)
    with caplog.at_level(logging.INFO, logger="sidecar"):
        main.probe_capacity()
        (row,) = _cuda_rows(main.probe_capacity())
    assert (row["freeMb"], row["torchFreeMb"], row["driverFreeMb"]) == (4000, 4000, None)
    assert len([m for m in caplog.messages if UNAVAILABLE_PREFIX in m]) == 1


def test_probe_nvml_init_raising_gives_todays_rows_and_one_log(monkeypatch, caplog):
    nvml = FakeNvml([("aaaa", 10)], init_exc=RuntimeError("driver not loaded"))
    _wire_probe(monkeypatch, [4000], ["aaaa"], nvml)
    with caplog.at_level(logging.INFO, logger="sidecar"):
        main.probe_capacity()
        (row,) = _cuda_rows(main.probe_capacity())
    assert row["freeMb"] == 4000 and row["driverFreeMb"] is None
    assert len([m for m in caplog.messages if UNAVAILABLE_PREFIX in m]) == 1


def test_probe_lost_gpu_nulls_only_that_row(monkeypatch):
    nvml = FakeNvml([("aaaa", 1000), ("bbbb", 2000)])
    _wire_probe(monkeypatch, [8000, 8000], ["aaaa", "bbbb"], nvml)
    main.probe_capacity()  # build the map
    nvml.bad_handles.add(0)
    a, b = _cuda_rows(main.probe_capacity())
    assert (a["driverFreeMb"], a["freeMb"]) == (None, 8000)
    assert (b["driverFreeMb"], b["freeMb"]) == (2000, 2000)


def test_probe_rocm_mps_cpu_rows_unchanged_and_never_touch_nvml(monkeypatch):
    _wire_probe(monkeypatch, [3000], ["aaaa"], RaisingNvml(), kind_rocm=True)
    monkeypatch.setattr(main, "_mps_available", lambda: True)
    monkeypatch.setattr(main, "_host_mem_mb", lambda: (16000, 9000))
    rows = main.probe_capacity()
    assert rows[0] == {"kind": "rocm", "index": 0, "label": "gpu0", "totalMb": 8192, "freeMb": 3000}
    assert rows[1] == {"kind": "mps", "index": 0, "label": "apple-mps", "totalMb": 16000, "freeMb": 9000}
    assert rows[2] == {"kind": "cpu", "index": 0, "label": "cpu", "totalMb": 16000, "freeMb": 9000}


def test_probe_cpu_only_never_touches_nvml(monkeypatch):
    _wire_probe(monkeypatch, [], [], RaisingNvml())
    rows = main.probe_capacity()
    assert [r["kind"] for r in rows] == ["cpu"]


def test_probe_kill_switch_off_is_todays_rows_with_both_keys_and_no_nvml(monkeypatch):
    _wire_probe(monkeypatch, [7068], ["aaaa"], RaisingNvml())
    monkeypatch.setenv("SIDECAR_CAPACITY_DRIVER_FREE", "0")
    (row,) = _cuda_rows(main.probe_capacity())
    assert row == {
        "kind": "cuda", "index": 0, "label": "gpu0", "totalMb": 8192,
        "freeMb": 7068, "torchFreeMb": 7068, "driverFreeMb": None,
    }


def test_kill_switch_defaults_on_when_unset(monkeypatch):
    monkeypatch.delenv("SIDECAR_CAPACITY_DRIVER_FREE", raising=False)
    assert main._capacity_driver_free_enabled() is True
    monkeypatch.setenv("SIDECAR_CAPACITY_DRIVER_FREE", "0")
    assert main._capacity_driver_free_enabled() is False


def test_suite_default_is_kill_switch_off(monkeypatch):
    """conftest.py defaults the switch to 0 so no other test sees real NVML on a
    GPU box. (This file's autouse fixture flips it on; re-read the conftest.)"""
    src = (SIDECAR_ROOT / "conftest.py").read_text(encoding="utf-8")
    assert 'os.environ.setdefault("SIDECAR_CAPACITY_DRIVER_FREE", "0")' in src


# ------------------------------------------------- the do-not-touch regression


def test_hard_recycle_guard_paths_never_reach_nvml(monkeypatch):
    """`_sample_card`, `_enumerate_cuda_devices`, `DeviceLedger` and
    `_check_per_card_ceilings` feed the hard-recycle free-floor guard and MUST
    stay on torch: feeding them NVML would recycle a sidecar that holds nothing
    whenever another program fills the card."""
    monkeypatch.setattr(main, "_load_pynvml", lambda: RaisingNvml())
    monkeypatch.setattr(main, "_DRIVER_MEM", main._DriverMemReader(clock=Clock()))
    monkeypatch.setenv("SIDECAR_VRAM_FREE_FLOOR_MB", "1024")

    def props(i):
        return types.SimpleNamespace(name="Card", total_memory=16 * 10**9, uuid=f"GPU-{i}")

    cuda = types.SimpleNamespace(
        is_available=lambda: True, device_count=lambda: 1, get_device_properties=props,
        mem_get_info=lambda i: (500 * 1_000_000, 16000 * 1_000_000),
        memory_reserved=lambda i: 100 * 1_000_000,
    )
    tm = types.SimpleNamespace(cuda=cuda)

    assert main._sample_card(0, tm)["free_mb"] == 500
    assert main._enumerate_cuda_devices(tm)[0]["free_mb"] == 500
    ledger = main.DeviceLedger(tm)
    breach = main._check_per_card_ceilings(ledger, tm)
    assert breach is not None and breach["reason"] == "driver_free_floor"
