"""#4164 — on a multi-GPU box the idle-evict LADDER must run against the card the
op is restricted to (resident there, or pinned there but not yet loaded), not
against the roomiest card. Both entry points are exercised: `admit()` and
`reservation()` (-> `_resolve_admission`). The refusal and reclaim keys already
honoured resident/pinned; only the ladder target was wrong."""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import main  # noqa: E402

PEAK = 6000


def _devs():
    # cuda:0 is TIGHT (cannot fit PEAK + reserve even after the cushion);
    # cuda:1 is the roomy card `_worst_device_key` picks.
    return [
        {"kind": "cuda", "index": 0, "label": "laptop", "totalMb": 8192, "freeMb": 900},
        {"kind": "cuda", "index": 1, "label": "egpu", "totalMb": 12288, "freeMb": 9000},
    ]


def _make(devs, seen, resident=None, tier=None):
    fp = type("F", (), {"peak_mb": lambda *_: PEAK, "record": lambda *_: None})()

    def steps(dk, eng):
        seen.append(dk)
        return []

    return main.PlacementController(
        probe=lambda: devs,
        footprints=fp,
        ledger=main.ReservationLedger(),
        reserve_mb=lambda: 500,
        idle_evict_steps=steps,
        is_resident=resident or (lambda e: None),
        reclaim=lambda dk: False,
        own_resident_tier=tier,
    )


def _run_both(devs, resident=None, pinned=None):
    """Run reservation() then admit() on fresh controllers; return the device
    keys the ladder was run against for each."""
    out = {}

    seen = []
    pc = _make(devs, seen, resident)

    async def once():
        async with pc.reservation("coqui", None, {}, cpu_capable=False, heavy=True, pinned=pinned) as adm:
            return adm

    asyncio.run(once())
    out["reservation"] = list(seen)

    seen2 = []
    pc2 = _make(devs, seen2, resident)
    asyncio.run(pc2.admit("coqui", None, {}, cpu_capable=False, heavy=True, pinned=pinned))
    out["admit"] = list(seen2)
    return out


def test_resident_op_ladder_runs_only_on_its_own_tight_card():
    out = _run_both(_devs(), resident=lambda e: "cuda:0")
    for entry, seen in out.items():
        assert seen and set(seen) == {"cuda:0"}, f"{entry}: ladder ran on {seen}"
        assert "cuda:1" not in seen


def test_pinned_not_resident_op_ladder_runs_only_on_the_pinned_card():
    out = _run_both(_devs(), pinned="cuda:0")
    for entry, seen in out.items():
        assert seen and set(seen) == {"cuda:0"}, f"{entry}: ladder ran on {seen}"
        assert "cuda:1" not in seen


def test_no_constraint_ladder_still_targets_the_roomiest_card():
    # Control: both cards too tight, nothing resident or pinned -> the
    # fallback (`_worst_device_key`, the roomiest) is intact.
    devs = [
        {"kind": "cuda", "index": 0, "label": "a", "totalMb": 8192, "freeMb": 900},
        {"kind": "cuda", "index": 1, "label": "b", "totalMb": 8192, "freeMb": 2000},
    ]
    out = _run_both(devs)
    for entry, seen in out.items():
        assert seen and set(seen) == {"cuda:1"}, f"{entry}: ladder ran on {seen}"


def test_ladder_logs_the_card_it_evicts_on(caplog):
    # A129 observability: a ladder step that frees something logs the target
    # card, so an operator can tell which card the ladder acted on.
    devs = _devs()

    def steps(dk, eng):
        return [main.EvictStep("spk", None, lambda: True)]

    fp = type("F", (), {"peak_mb": lambda *_: PEAK, "record": lambda *_: None})()
    pc = main.PlacementController(
        probe=lambda: devs,
        footprints=fp,
        ledger=main.ReservationLedger(),
        reserve_mb=lambda: 500,
        idle_evict_steps=steps,
        is_resident=lambda e: "cuda:0",
        reclaim=lambda dk: False,
    )
    with caplog.at_level("INFO", logger="sidecar"):
        asyncio.run(pc.admit("coqui", None, {}, cpu_capable=False, heavy=True))
    lines = [r.getMessage() for r in caplog.records if "admission ladder" in r.getMessage()]
    assert lines and all("step spk on cuda:0" in m for m in lines), lines


def test_ladder_does_not_log_a_step_that_freed_nothing_or_raised(caplog):
    # The line claims an eviction: a step whose run() returns False (nothing
    # freed) or raises must not log it.
    devs = _devs()

    def boom():
        raise RuntimeError("unload failed")

    def steps(dk, eng):
        return [
            main.EvictStep("noop", None, lambda: False),
            main.EvictStep("boom", None, boom),
            main.EvictStep("spk", None, lambda: True),
        ]

    fp = type("F", (), {"peak_mb": lambda *_: PEAK, "record": lambda *_: None})()
    pc = main.PlacementController(
        probe=lambda: devs,
        footprints=fp,
        ledger=main.ReservationLedger(),
        reserve_mb=lambda: 500,
        idle_evict_steps=steps,
        is_resident=lambda e: "cuda:0",
        reclaim=lambda dk: False,
    )
    with caplog.at_level("INFO", logger="sidecar"):
        asyncio.run(pc.admit("coqui", None, {}, cpu_capable=False, heavy=True))
    lines = [r.getMessage() for r in caplog.records if "evicted step" in r.getMessage()]
    assert any("step spk on cuda:0" in m for m in lines), lines
    assert not any("step noop" in m or "step boom" in m for m in lines), lines


# --- #4997: the refusal reports that the pin is what blocks the op ------------


def _refusal(devs, resident=None, pinned=None, tier=None):
    """The `noCapacity` dict `reservation()` answers for a coqui op."""
    pc = _make(devs, [], resident, tier)

    async def once():
        async with pc.reservation("coqui", None, {}, cpu_capable=False, heavy=True, pinned=pinned) as adm:
            return adm

    return asyncio.run(once())["noCapacity"]


def _cards(*free):
    return [
        {"kind": "cuda", "index": i, "label": f"g{i}", "totalMb": 12288, "freeMb": f}
        for i, f in enumerate(free)
    ]


def test_pinned_short_card_with_room_elsewhere_reports_the_pin_blocks():
    nc = _refusal(_devs(), pinned="cuda:0")
    assert nc["deviceKey"] == "cuda:0"
    assert nc.get("pinBlocked") is True
    assert nc.get("roomDeviceKey") == "cuda:1"


def test_pinned_refusal_names_the_roomiest_other_card():
    nc = _refusal(_cards(900, 7000, 9000), pinned="cuda:0")
    assert nc.get("roomDeviceKey") == "cuda:2"


@pytest.mark.parametrize("other_free", [2000, PEAK + 200])
def test_pinned_refusal_with_the_other_card_also_too_small(other_free):
    # PEAK + 200 covers the peak but not the peak plus the 500 MB reserve.
    nc = _refusal(_cards(900, other_free), pinned="cuda:0")
    assert not nc.get("pinBlocked")
    assert "roomDeviceKey" not in nc


def test_pinned_refusal_skips_a_card_the_driver_figure_says_is_full():
    # cuda:1 has per-process room but other programs hold it (driver 500);
    # cuda:2 fits on both figures, so it is the one named. Absent driver
    # figure (cuda:0 here is the pin) falls back to freeMb alone.
    cards = _cards(900, 9000, 7000)
    cards[1]["driverFreeMb"] = 500
    cards[2]["driverFreeMb"] = 7000
    nc = _refusal(cards, pinned="cuda:0")
    assert nc.get("pinBlocked") is True and nc.get("roomDeviceKey") == "cuda:2"
    cards[2]["driverFreeMb"] = 500
    nc = _refusal(cards, pinned="cuda:0")
    assert not nc.get("pinBlocked") and "roomDeviceKey" not in nc
    cards[1].pop("driverFreeMb")
    assert _refusal(cards, pinned="cuda:0").get("roomDeviceKey") == "cuda:1"
    # The per-process figure caps the driver's too: torch's freeMb is below PEAK
    # while the driver figure is above it (the empty-card WDDM case), so the
    # card has no room for this op and must not be named.
    cards = _cards(900, PEAK - 1000)
    cards[1]["driverFreeMb"] = 9000
    nc = _refusal(cards, pinned="cuda:0")
    assert not nc.get("pinBlocked") and "roomDeviceKey" not in nc


def test_unpinned_refusal_sets_neither_field():
    nc = _refusal(_cards(900, 2000))
    assert "pinBlocked" not in nc and "roomDeviceKey" not in nc


def test_resident_on_the_short_card_with_a_pin_elsewhere_sets_neither_field():
    nc = _refusal(_devs(), resident=lambda e: "cuda:0", pinned="cuda:1")
    assert nc["deviceKey"] == "cuda:0"
    assert "pinBlocked" not in nc and "roomDeviceKey" not in nc


def test_resident_on_its_pinned_short_card_with_room_elsewhere_sets_neither_field():
    # The pin and the resident card agree (cuda:0, short) and cuda:1 has room:
    # the engine is already loaded there, so "change or clear the device
    # setting" is not the advice; the `resident is None` clause keeps it off.
    nc = _refusal(_devs(), resident=lambda e: "cuda:0", pinned="cuda:0")
    assert nc["deviceKey"] == "cuda:0"
    assert "pinBlocked" not in nc and "roomDeviceKey" not in nc


def test_own_tier_credit_on_the_pinned_short_card_with_room_elsewhere_sets_neither_field():
    # A credited op (own resident tier on cuda:0, too small to cover PEAK even
    # with the credit) is reported against the credited card, not as a cold pin.
    nc = _refusal(_devs(), pinned="cuda:0", tier=lambda e, m, c: ("qwen.base17", 1200, "cuda:0"))
    assert nc["deviceKey"] == "cuda:0"
    assert "pinBlocked" not in nc and "roomDeviceKey" not in nc
