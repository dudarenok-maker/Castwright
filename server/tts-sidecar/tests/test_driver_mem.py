"""#4995 T1 — `_DriverMemReader` and the `probe_capacity` driver-free fields.

On the display-attached Windows card this was measured on,
`torch.cuda.mem_get_info` did not see other processes; NVML is the
driver-wide reading. The reader learns the card's true free memory from NVML
(matched to torch's card by UUID) so `probe_capacity` can report it as
`driverFreeMb` next to torch's unchanged `freeMb`.

Every test drives a FAKE NVML through the `_load_pynvml` seam — the real one is
never touched, so these run on any box (including one whose GPU is busy)."""
from __future__ import annotations

import logging
import sys
import threading
import time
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

    def __init__(self, cards, init_exc=None, sleep=0.0):
        self.cards = [list(c) for c in cards]
        self.init_exc = init_exc
        self.init_fail_n = 0  # the next N nvmlInit calls raise, then it succeeds
        self.sleep = sleep  # widens race windows in the concurrency test
        self.count_exc = None  # nvmlDeviceGetCount raises while set
        self.refcount = 0
        self.init_calls = 0
        self.shutdown_calls = 0
        self.count_calls = 0
        self.bad_handles: set[int] = set()  # indices whose handle raises (GPU lost)

    def nvmlInit(self):
        self.init_calls += 1
        if self.sleep:
            time.sleep(self.sleep)
        if self.init_exc is not None:
            raise self.init_exc
        if self.init_fail_n > 0:
            self.init_fail_n -= 1
            raise RuntimeError("NVML_ERROR_DRIVER_NOT_LOADED")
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
        if self.sleep:
            time.sleep(self.sleep)
        if self.count_exc is not None:
            raise self.count_exc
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


def _install_recorder(monkeypatch):
    """Spy on every way into NVML: the `_load_pynvml` seam and the reader
    singleton's `free_mib` / `handle_for` / `warm`. Returns the `touched` list;
    a code path that must never reach NVML leaves it empty. (A raising fake
    would not do: the reader swallows exceptions by design.)"""
    touched: list[str] = []

    class SpyReader:
        def free_mib(self, uuid):
            touched.append("free_mib")
            return None

        def handle_for(self, uuid):
            touched.append("handle_for")
            return None

        def warm(self):
            touched.append("warm")

    def spy_load():
        touched.append("_load_pynvml")
        return None

    monkeypatch.setattr(main, "_load_pynvml", spy_load)
    monkeypatch.setattr(main, "_DRIVER_MEM", SpyReader())
    return touched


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
    monkeypatch.setattr(main, "_cuda_uuid", lambda i: "aaaa")
    monkeypatch.setattr(main, "_DRIVER_MEM", r)  # the guard shares the reader's handles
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


def test_nvml_init_raising_logs_once_and_is_not_retried_inside_the_window(monkeypatch, caplog):
    nvml = FakeNvml([("aaaa", 5000)], init_exc=RuntimeError("NVML_ERROR_DRIVER_NOT_LOADED"))
    r = _reader(monkeypatch, nvml)
    with caplog.at_level(logging.INFO, logger="sidecar"):
        assert r.free_mib("aaaa") is None
        assert r.free_mib("aaaa") is None
    msgs = [m for m in caplog.messages if UNAVAILABLE_PREFIX in m]
    assert len(msgs) == 1 and "DRIVER_NOT_LOADED" in msgs[0]
    assert nvml.init_calls == 1  # not retried every probe


def test_failed_init_is_retried_after_the_throttle_and_recovers(monkeypatch, caplog):
    """A sidecar that boots before the driver / an eGPU is ready must heal: the
    guard on main re-ran nvmlInit on every call, so a transient failure healed."""
    nvml = FakeNvml([("aaaa", 5000)])
    nvml.init_fail_n = 2
    clock = Clock()
    r = _reader(monkeypatch, nvml, clock)
    monkeypatch.setattr(main, "_DRIVER_MEM", r)
    monkeypatch.setattr(main, "_cuda_uuid", lambda i: "aaaa")
    with caplog.at_level(logging.INFO, logger="sidecar"):
        assert r.free_mib("aaaa") is None
        clock.now += 29
        assert r.free_mib("aaaa") is None and r.handle_for("aaaa") is None
        assert nvml.init_calls == 1  # inside the window: no retry
        clock.now += 2  # 31 s since the failure
        assert r.free_mib("aaaa") is None  # second attempt fails too
        assert nvml.init_calls == 2
        clock.now += 29
        assert r.free_mib("aaaa") is None and nvml.init_calls == 2  # window restarts at the failure
        clock.now += 2
        assert r.free_mib("aaaa") == 5000  # recovered
        assert r.handle_for("aaaa") is not None
        assert r.free_mib("aaaa") == 5000 and nvml.init_calls == 3
    assert len([m for m in caplog.messages if UNAVAILABLE_PREFIX in m]) == 1  # logged once
    first = next(m for m in caplog.messages if UNAVAILABLE_PREFIX in m)
    assert "will retry on the next capacity read, at most every 30 s" in first
    assert len([m for m in caplog.messages if "available again" in m]) == 1


def test_missing_pynvml_import_is_never_retried(monkeypatch):
    calls = []
    monkeypatch.setattr(main, "_load_pynvml", lambda: calls.append(1))
    clock = Clock()
    r = main._DriverMemReader(clock=clock)
    assert r.free_mib("aaaa") is None
    clock.now += 3600
    assert r.free_mib("aaaa") is None and r.handle_for("aaaa") is None
    assert calls == [1]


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

    # the UUID resolves to the queried key, so the raising call IS reached
    r = _reader(monkeypatch, Hostile([("aaaa", 1)]))
    assert r.free_mib("aaaa") is None

    class BadUuid:
        def __str__(self):
            raise RuntimeError("no str")

    assert r.free_mib(BadUuid()) is None  # raises before any NVML call
    assert r.handle_for(BadUuid()) is None


def test_empty_count_error_build_is_retried_after_the_throttle_window(monkeypatch):
    nvml = FakeNvml([("aaaa", 5000)])
    nvml.count_exc = RuntimeError("NVML_ERROR_UNKNOWN")
    clock = Clock()
    r = _reader(monkeypatch, nvml, clock)
    assert r.free_mib("aaaa") is None
    nvml.count_exc = None
    clock.now += 5
    assert r.free_mib("aaaa") is None  # inside the window: no rebuild yet
    assert nvml.count_calls == 1
    clock.now += 30
    assert r.free_mib("aaaa") == 5000  # one rebuild, the figure appears
    assert nvml.count_calls == 2


def test_card_whose_handle_failed_at_build_is_retried_later(monkeypatch):
    nvml = FakeNvml([("aaaa", 5000), ("bbbb", 3000)])
    real = nvml.nvmlDeviceGetUUID
    state = {"fail": True}

    def flaky(handle):
        if state["fail"] and handle[1] == 1:
            raise RuntimeError("transient")
        return real(handle)

    nvml.nvmlDeviceGetUUID = flaky
    clock = Clock()
    r = _reader(monkeypatch, nvml, clock)
    assert r.free_mib("aaaa") == 5000
    assert r.free_mib("bbbb") is None
    state["fail"] = False
    clock.now += 31
    assert r.free_mib("bbbb") == 3000


def test_unknown_uuid_triggers_at_most_one_rebuild_per_window(monkeypatch):
    nvml = FakeNvml([("aaaa", 5000)])
    clock = Clock()
    r = _reader(monkeypatch, nvml, clock)
    assert r.free_mib("aaaa") == 5000
    assert nvml.count_calls == 1
    for _ in range(4):
        assert r.free_mib("newcard") is None
    assert nvml.count_calls == 1  # marked stale, but still inside the window
    nvml.cards.append(["newcard", 900])  # a card appeared
    clock.now += 31
    assert r.free_mib("newcard") == 900
    assert nvml.count_calls == 2
    for _ in range(4):
        assert r.free_mib("stillmissing") is None
    assert nvml.count_calls == 2


def test_concurrent_callers_init_once_and_never_raise(monkeypatch):
    """The reader is hit from the event loop, threadpool threads (/capacity is a
    sync def) and the warm-up thread at once: lazy init AND the rebuild sit under
    one lock, so a slow fake sees exactly one init and one build."""
    nvml = FakeNvml([("aaaa", 5000), ("bbbb", 3000)], sleep=0.05)
    r = _reader(monkeypatch, nvml)
    results: list = []
    errors: list = []

    def work():
        try:
            for _ in range(5):
                results.append((r.free_mib("aaaa"), r.free_mib("bbbb")))
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=work) for _ in range(8)]
    threads.append(threading.Thread(target=r.warm))
    monkeypatch.setattr(main, "_cuda_device_count", lambda: 2)
    monkeypatch.setattr(main, "_cuda_is_rocm", lambda: False)
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    assert nvml.init_calls == 1
    assert nvml.count_calls == 1
    assert set(results) == {(5000, 3000)}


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
    loop_thread = []
    monkeypatch.setattr(main, "_run_device_probe", lambda: None)
    monkeypatch.setattr(main._DRIVER_MEM, "warm", lambda: seen.append(threading.get_ident()))

    async def go():
        loop_thread.append(threading.get_ident())
        await main._start_device_probe()
        await asyncio.sleep(0.2)

    asyncio.run(go())
    assert len(seen) == 1
    assert seen[0] != loop_thread[0], "warm() ran on the event-loop thread"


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
    # The cpu/mps rows read live host RAM, which moves between two probes;
    # pin it so row-for-row comparisons are deterministic (rows are kept).
    monkeypatch.setattr(main, "_host_mem_mb", lambda: (16000, 9000))


def _cuda_rows(rows):
    return [r for r in rows if r["kind"] == "cuda"]


def test_probe_free_mb_stays_torch_when_driver_is_lower(monkeypatch):
    _wire_probe(monkeypatch, [7068], ["aaaa"], FakeNvml([("aaaa", 43)]))
    (row,) = _cuda_rows(main.probe_capacity())
    assert row == {
        "kind": "cuda", "index": 0, "label": "gpu0", "totalMb": 8192,
        "freeMb": 7068, "driverFreeMb": 43,
    }


def test_probe_free_mb_stays_torch_when_driver_is_higher(monkeypatch):
    _wire_probe(monkeypatch, [2000], ["aaaa"], FakeNvml([("aaaa", 7700)]))
    (row,) = _cuda_rows(main.probe_capacity())
    assert (row["freeMb"], row["driverFreeMb"]) == (2000, 7700)


def test_probe_matches_reversed_nvml_order_by_uuid(monkeypatch):
    nvml = FakeNvml([("bbbb", 100), ("aaaa", 6000)])  # NVML enumerates b first
    _wire_probe(monkeypatch, [8000, 8000], ["aaaa", "bbbb"], nvml)
    a, b = _cuda_rows(main.probe_capacity())
    assert (a["driverFreeMb"], b["driverFreeMb"]) == (6000, 100)
    assert (a["freeMb"], b["freeMb"]) == (8000, 8000)


def test_probe_cuda_visible_devices_subset_torch_sees_one_nvml_sees_two(monkeypatch):
    nvml = FakeNvml([("aaaa", 1000), ("bbbb", 2000)])
    _wire_probe(monkeypatch, [8000], ["bbbb"], nvml)  # torch sees only card b
    rows = _cuda_rows(main.probe_capacity())
    assert len(rows) == 1 and rows[0]["driverFreeMb"] == 2000


def test_probe_idx_fallback_uuid_gets_no_nvml_figure(monkeypatch):
    _wire_probe(monkeypatch, [4000], ["idx-0"], FakeNvml([("aaaa", 10)]))
    (row,) = _cuda_rows(main.probe_capacity())
    assert (row["freeMb"], row["driverFreeMb"]) == (4000, None)


def test_probe_uuid_seam_returning_none_gets_no_nvml_figure(monkeypatch):
    _wire_probe(monkeypatch, [4000], [None], FakeNvml([("aaaa", 10)]))
    (row,) = _cuda_rows(main.probe_capacity())
    assert row["driverFreeMb"] is None and row["freeMb"] == 4000


def test_probe_pynvml_missing_gives_null_driver_and_one_log(monkeypatch, caplog):
    _wire_probe(monkeypatch, [4000], ["aaaa"], None)
    with caplog.at_level(logging.INFO, logger="sidecar"):
        main.probe_capacity()
        (row,) = _cuda_rows(main.probe_capacity())
    assert (row["freeMb"], row["driverFreeMb"]) == (4000, None)
    assert len([m for m in caplog.messages if UNAVAILABLE_PREFIX in m]) == 1


def test_probe_nvml_init_raising_gives_null_driver_and_one_log(monkeypatch, caplog):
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
    assert (b["driverFreeMb"], b["freeMb"]) == (2000, 8000)


def test_probe_rows_minus_driver_key_identical_with_switch_on_and_off(monkeypatch):
    """The 'admission unchanged' guarantee: placement, the preferred-hint
    tolerance check and the eviction ladder all read `freeMb`, so the rows
    without `driverFreeMb` must be byte-identical with the reader on and off,
    whatever NVML says (lower, higher, missing)."""
    states = [
        ([7068], ["aaaa"], FakeNvml([("aaaa", 43)])),
        ([2000], ["aaaa"], FakeNvml([("aaaa", 7700)])),
        ([8000, 100], ["aaaa", "bbbb"], FakeNvml([("bbbb", 5), ("aaaa", 9000)])),
        ([4000], ["idx-0"], FakeNvml([("aaaa", 10)])),
    ]

    def stripped(rows):
        return [{k: v for k, v in r.items() if k != "driverFreeMb"} for r in rows]

    for torch_free, uuids, nvml in states:
        _wire_probe(monkeypatch, torch_free, uuids, nvml)
        monkeypatch.setenv("SIDECAR_CAPACITY_DRIVER_FREE", "1")
        on = main.probe_capacity()
        monkeypatch.setenv("SIDECAR_CAPACITY_DRIVER_FREE", "0")
        off = main.probe_capacity()
        assert stripped(on) == stripped(off)
        assert [r["freeMb"] for r in _cuda_rows(on)] == torch_free


def test_probe_rocm_mps_cpu_rows_unchanged_and_never_touch_nvml(monkeypatch):
    _wire_probe(monkeypatch, [3000], ["aaaa"], None, kind_rocm=True)
    touched = _install_recorder(monkeypatch)
    monkeypatch.setattr(main, "_mps_available", lambda: True)
    monkeypatch.setattr(main, "_host_mem_mb", lambda: (16000, 9000))
    rows = main.probe_capacity()
    assert rows[0] == {"kind": "rocm", "index": 0, "label": "gpu0", "totalMb": 8192, "freeMb": 3000}
    assert rows[1] == {"kind": "mps", "index": 0, "label": "apple-mps", "totalMb": 16000, "freeMb": 9000}
    assert rows[2] == {"kind": "cpu", "index": 0, "label": "cpu", "totalMb": 16000, "freeMb": 9000}
    assert touched == []


def test_probe_cpu_only_never_touches_nvml(monkeypatch):
    _wire_probe(monkeypatch, [], [], None)
    touched = _install_recorder(monkeypatch)
    rows = main.probe_capacity()
    assert [r["kind"] for r in rows] == ["cpu"]
    assert touched == []


def test_probe_kill_switch_off_never_calls_nvml(monkeypatch):
    # NVML would report far LESS than torch: if it were read, driverFreeMb
    # would be set; and init_calls proves no NVML call of any kind was made.
    nvml = FakeNvml([("aaaa", 43)])
    _wire_probe(monkeypatch, [7068], ["aaaa"], nvml)
    monkeypatch.setenv("SIDECAR_CAPACITY_DRIVER_FREE", "0")
    (row,) = _cuda_rows(main.probe_capacity())
    assert row == {
        "kind": "cuda", "index": 0, "label": "gpu0", "totalMb": 8192,
        "freeMb": 7068, "driverFreeMb": None,
    }
    assert nvml.init_calls == 0 and nvml.count_calls == 0


def test_driver_free_default_on(monkeypatch):
    """Precedent: test_capacity_admission_default_on — the production default is
    ON; conftest's suite-wide 0 is cleared here."""
    monkeypatch.delenv("SIDECAR_CAPACITY_DRIVER_FREE", raising=False)
    assert main._capacity_driver_free_enabled() is True


@pytest.mark.parametrize("raw", ["0", "false", "FALSE", "no", "off", " Off "])
def test_driver_free_disabled_forms(monkeypatch, raw):
    monkeypatch.setenv("SIDECAR_CAPACITY_DRIVER_FREE", raw)
    assert main._capacity_driver_free_enabled() is False


@pytest.mark.parametrize("raw", ["1", "true", "yes", "on", "", "garbage"])
def test_driver_free_enabled_forms(monkeypatch, raw):
    monkeypatch.setenv("SIDECAR_CAPACITY_DRIVER_FREE", raw)
    assert main._capacity_driver_free_enabled() is True


# ------------------------------------------------- the do-not-touch regression


def test_hard_recycle_guard_paths_never_reach_nvml(monkeypatch):
    """`_sample_card`, `_enumerate_cuda_devices`, `DeviceLedger` and
    `_check_per_card_ceilings` feed the hard-recycle free-floor guard and MUST
    stay on torch: feeding them NVML would recycle a sidecar that holds nothing
    whenever another program fills the card. A recorder (not a raising fake -
    the reader swallows exceptions by design) proves zero touches."""
    touched = _install_recorder(monkeypatch)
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
    assert touched == []
