"""#4995 — outside-usage (advisory) admission refusal.

The driver-wide free figure (`driverFreeMb`, T1) is used for ONE thing: to
recognise, for a caller that opted in with `X-Capacity-Foreign: refuse`, that
the card it is about to load onto is really full because of OTHER processes, so
Node can unload what it is able to unload first. Placement and admission for
every request that does not opt in stay exactly as on `main`.

Controller level (`PlacementController`) first, then the route headers and the
11 `reservation()` call sites."""
from __future__ import annotations

import asyncio
import logging
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))
_TESTS = str(Path(__file__).resolve().parent)
if _TESTS not in sys.path:
    sys.path.insert(0, _TESTS)

import main  # noqa: E402

# Fixtures / helpers of the existing route-admission suites, reused so the 11
# call sites are driven exactly the way those suites drive them.
from test_driver_mem import FakeNvml, _wire_probe  # noqa: E402
from test_design_mint_admission import (  # noqa: E402,F401
    design_client, _design_body, _mint_body,
)
from test_devices import synth_client, _synth_body  # noqa: E402,F401
from test_load_admission import (  # noqa: E402,F401
    load_client, load_client_kokoro, load_client_qwen,
)
from test_qwen3 import fake_qwen_runtime  # noqa: E402,F401
from test_qwen_clone_voice import _b64 as _qb64, _pcm as _qpcm  # noqa: E402
from test_transcribe_embed_admission import (  # noqa: E402,F401
    _install_speechbrain_stub, _pcm, _stub_torch_cuda, _swap_asr, _swap_spk,
    asr_client, embed_client, fake_whisper_module,
)
from test_xtts_clone_voice import _install_engine, _pcm_bytes  # noqa: E402

PEAK = 6000
REFUSE = {"refuse": True, "allow": frozenset()}


def dev(index=0, total=8192, free=7800, driver="absent"):
    d = {"kind": "cuda", "index": index, "label": f"g{index}", "totalMb": total, "freeMb": free}
    if driver != "absent":
        d["driverFreeMb"] = driver
    return d


class _SpyLedger(main.ReservationLedger):
    def __init__(self) -> None:
        super().__init__()
        self.try_hold_calls = 0
        self.hold_calls = 0

    def try_hold(self, *a, **k):
        self.try_hold_calls += 1
        return super().try_hold(*a, **k)

    def hold(self, *a, **k):
        self.hold_calls += 1
        return super().hold(*a, **k)


class Box:
    """A controller over a mutable device table, with spies on every ladder
    stage (evict steps, reclaim, the ledger's hold)."""

    def __init__(self, devs, peak=PEAK, resident=None, tier=None, probe=None):
        self.devs = devs
        self.steps_called: list[str] = []
        self.reclaims: list[str] = []
        self.ledger = _SpyLedger()
        fp = type("F", (), {"peak_mb": lambda *_: peak, "record": lambda *_: None})()

        def steps(dk, eng):
            self.steps_called.append(dk)
            return []

        def reclaim(dk):
            self.reclaims.append(dk)
            return False

        self.pc = main.PlacementController(
            probe=probe or (lambda: self.devs),
            footprints=fp,
            ledger=self.ledger,
            reserve_mb=lambda: 500,
            idle_evict_steps=steps,
            is_resident=resident or (lambda e: None),
            reclaim=reclaim,
            own_resident_tier=tier,
        )

    def run(self, engine="coqui", cpu_capable=False, heavy=True, **kw):
        """-> (admission, reserved-per-card during the op, ladder-ran?)"""
        async def once():
            async with self.pc.reservation(engine, None, {}, cpu_capable, heavy, **kw) as adm:
                return adm, {
                    main.PlacementController._device_key(d): self.ledger.reserved_mb(
                        main.PlacementController._device_key(d)
                    )
                    for d in self.devs
                }

        adm, reserved = asyncio.run(once())
        return adm, reserved

    @property
    def ladder_ran(self) -> bool:
        return bool(self.steps_called or self.reclaims)


def _strip(adm):
    """An admission with the #4995 refusal fields and the #4997 room hint
    removed (the hint is report-only and deliberately reads `driverFreeMb`)."""
    if "noCapacity" in adm:
        drop = ("foreignOnly", "foreignMb", "pinBlocked", "roomDeviceKey")
        nc = {k: v for k, v in adm["noCapacity"].items() if k not in drop}
        return {"noCapacity": nc}
    return adm


# --- differential: the unopted path never reads driverFreeMb -----------------

_STATES = {
    "single-fits": dict(devs=lambda d: [dev(0, free=7800, driver=d(7800))], kw={}),
    "single-own-short": dict(devs=lambda d: [dev(0, free=3000, driver=d(3000))], kw={}),
    "two-cards": dict(
        devs=lambda d: [dev(0, free=5000, driver=d(5000)), dev(1, total=12288, free=9000, driver=d(9000))], kw={}
    ),
    "hinted": dict(
        devs=lambda d: [dev(0, free=7800, driver=d(7800)), dev(1, free=7500, driver=d(7500))],
        kw={"preferred": "cuda:1"},
    ),
    "pinned": dict(
        devs=lambda d: [dev(0, free=7800, driver=d(7800)), dev(1, free=7000, driver=d(7000))],
        kw={"pinned": "cuda:1"},
    ),
    "pinned-own-short": dict(
        devs=lambda d: [dev(0, free=7800, driver=d(7800)), dev(1, free=2000, driver=d(2000))],
        kw={"pinned": "cuda:1"},
    ),
    "resident-credit": dict(
        devs=lambda d: [dev(0, free=3500, driver=d(3500))],
        kw={},
        tier=("qwen.base17", 3000, "cuda:0"),
    ),
    "cpu-capable-full": dict(
        devs=lambda d: [dev(0, free=900, driver=d(900))], kw={}, cpu_capable=True, heavy=False,
    ),
}
# What the driver says relative to the per-process figure `f`: far lower,
# higher, or unknown. None of it may matter to a request that did not opt in.
_DRIVERS = {
    "lower": lambda f: max(f - 6000, 0),
    "higher": lambda f: f + 100,
    "null": lambda f: None,
}


@pytest.mark.parametrize("state", list(_STATES))
@pytest.mark.parametrize("policy", [None, {"refuse": False, "allow": frozenset()}], ids=["none", "no-header"])
def test_unopted_request_is_identical_whatever_the_driver_figure(state, policy):
    spec = _STATES[state]
    kw = dict(spec["kw"])
    tier = spec.get("tier")

    def go(driver_fn):
        devs = spec["devs"](driver_fn) if driver_fn else spec["devs"](lambda f: "absent")
        box = Box(devs, tier=(lambda e, m, c: tier) if tier else None)
        adm, reserved = box.run(
            cpu_capable=spec.get("cpu_capable", False), heavy=spec.get("heavy", True), foreign=policy, **kw
        )
        return _strip(adm), reserved, list(box.steps_called), list(box.reclaims), box.ledger.hold_calls

    baseline = go(None)
    for name, fn in _DRIVERS.items():
        assert go(fn) == baseline, f"{state}/{name}: unopted outcome moved with the driver figure"


def test_own_short_refusal_is_unchanged_and_the_wire_body_says_foreign_only_false():
    # The controller's own-short refusal is byte-for-byte today's dict ...
    box = Box([dev(0, free=3000, driver=1000)])
    adm, _ = box.run()
    assert adm == {"noCapacity": {"neededMb": PEAK, "deviceKey": "cuda:0"}}
    # ... and the HTTP body (`_no_capacity`) adds the defaulted fields.
    import json

    assert json.loads(main._no_capacity(adm).body) == {
        "noCapacity": True, "neededMb": PEAK, "deviceKey": "cuda:0", "foreignOnly": False, "foreignMb": 0,
        "pinBlocked": False, "roomDeviceKey": None,
    }
    # an opted-in own-short request is NOT an advisory refusal: the ladder ran
    box3 = Box([dev(0, free=3000, driver=1000)])
    adm3, _ = box3.run(foreign=REFUSE)
    assert "foreignOnly" not in adm3["noCapacity"]
    assert box3.steps_called == ["cuda:0"]


# --- the advisory refusal ----------------------------------------------------


def test_advisory_refusal_body_and_nothing_held_nothing_evicted():
    box = Box([dev(0, free=7800, driver=1000)])
    adm, reserved = box.run(foreign=REFUSE)
    assert adm == {
        "noCapacity": {"neededMb": PEAK, "deviceKey": "cuda:0", "foreignOnly": True, "foreignMb": 6800}
    }
    assert reserved == {"cuda:0": 0}
    assert box.ledger.try_hold_calls == 0 and box.ledger.hold_calls == 0
    assert box.steps_called == [] and box.reclaims == []


def test_advisory_refusal_reports_need_beside_the_resident_weights():
    # neededMb is today's own-short quantity: the peak minus the credit.
    box = Box([dev(0, free=3500, driver=500)], tier=lambda e, m, c: ("qwen.base17", 3000, "cuda:0"))
    adm, _ = box.run(foreign=REFUSE)
    assert adm["noCapacity"] == {
        "neededMb": 3000, "deviceKey": "cuda:0", "foreignOnly": True, "foreignMb": 3000,
    }


def _admits(box, **kw):
    adm, reserved = box.run(foreign=kw.pop("foreign", REFUSE), **kw)
    assert "device" in adm, adm
    return adm["device"]


def test_condition_no_card_would_admit_falls_through_to_the_ladder():
    # K does not exist: own-short. Today's path (ladder) runs; refusal is own-short.
    box = Box([dev(0, free=3000, driver=100)])
    adm, _ = box.run(foreign=REFUSE)
    assert "foreignOnly" not in adm["noCapacity"]
    assert box.steps_called == ["cuda:0"]


def test_condition_card_in_allow_is_admitted_as_today():
    box = Box([dev(0, free=7800, driver=1000)])
    assert _admits(box, foreign={"refuse": True, "allow": frozenset({"cuda:0"})}) == "cuda:0"
    assert not box.ladder_ran
    # allow-listing another card does not help K
    adm, _ = Box([dev(0, free=7800, driver=1000)]).run(
        foreign={"refuse": True, "allow": frozenset({"cuda:1"})}
    )
    assert adm["noCapacity"]["foreignOnly"] is True


def test_condition_driver_figure_null_is_admitted():
    assert _admits(Box([dev(0, free=7800, driver=None)])) == "cuda:0"
    assert _admits(Box([dev(0, free=7800)])) == "cuda:0"  # key absent entirely


def test_condition_op_fits_on_the_driver_figure_is_admitted():
    assert _admits(Box([dev(0, free=7800, driver=7000)])) == "cuda:0"


def test_condition_below_the_noise_floor_is_admitted():
    # Driver short by 110 MB but only 200 MB differs from the per-process
    # figure: within the two readings' own skew -> not outside usage.
    box = Box([dev(0, free=6500, driver=6300)])
    assert _admits(box) == "cuda:0"
    # the same shape just over the floor (300 MB) IS refused
    adm, _ = Box([dev(0, free=6500, driver=6200)]).run(foreign=REFUSE)
    assert adm["noCapacity"]["foreignOnly"] is True and adm["noCapacity"]["foreignMb"] == 300


def test_condition_engine_resident_credit_covers_it_on_the_driver_figure():
    tier = lambda e, m, c: ("qwen.base17", 3000, "cuda:0")  # noqa: E731
    box = Box([dev(0, free=4000, driver=3800)], tier=tier)
    assert _admits(box) == "cuda:0"
    # no credit -> own-short, not advisory
    adm, _ = Box([dev(0, free=4000, driver=3800)]).run(foreign=REFUSE)
    assert "foreignOnly" not in adm["noCapacity"]


def test_non_cuda_rows_fall_through():
    rocm = {"kind": "rocm", "index": 0, "label": "r", "totalMb": 8192, "freeMb": 7800}
    assert _admits(Box([rocm])) == "rocm:0"


def test_end_to_end_real_probe_rows_drive_the_advisory_refusal(monkeypatch):
    """The real `probe_capacity` (fake NVML through the `_load_pynvml` seam) ->
    `reservation(foreign=refuse)`: the `driverFreeMb` key is produced by one and
    consumed by the other, so a rename in either breaks THIS test."""
    _wire_probe(monkeypatch, [7800], ["aaaa"], FakeNvml([("aaaa", 1000)]))
    monkeypatch.setenv("SIDECAR_CAPACITY_DRIVER_FREE", "1")
    box = Box([], probe=main.probe_capacity)
    adm, reserved = box.run(foreign=REFUSE)
    assert adm == {
        "noCapacity": {"neededMb": PEAK, "deviceKey": "cuda:0", "foreignOnly": True, "foreignMb": 6800}
    }
    assert reserved == {} and box.ledger.hold_calls == 0 and not box.ladder_ran
    # the same request without the opt-in is admitted exactly as today
    adm, _ = Box([], probe=main.probe_capacity).run()
    assert adm == {"device": "cuda:0"}


def test_end_to_end_kill_switch_off_admits_as_today(monkeypatch):
    nvml = FakeNvml([("aaaa", 1000)])
    _wire_probe(monkeypatch, [7800], ["aaaa"], nvml)
    monkeypatch.setenv("SIDECAR_CAPACITY_DRIVER_FREE", "0")
    adm, _ = Box([], probe=main.probe_capacity).run(foreign=REFUSE)
    assert adm == {"device": "cuda:0"}
    assert nvml.init_calls == 0  # the reader was never consulted


def test_pinned_engine_k_is_restricted_to_the_pinned_card():
    # cuda:0 is own-short; cuda:1 is roomy per-process but filled by others.
    # A pinned engine can only use cuda:0, so today's path (the ladder on the
    # pinned card) runs — NOT an advisory refusal naming cuda:1.
    devs = [dev(0, free=3000, driver=3000), dev(1, free=7800, driver=500)]
    box = Box(devs)
    adm, _ = box.run(pinned="cuda:0", foreign=REFUSE)
    # #4997: cuda:1 fits on the per-process figure but its driver figure (500)
    # says other programs filled it, so it is not offered as "has room".
    assert adm == {"noCapacity": {"neededMb": PEAK, "deviceKey": "cuda:0"}}
    assert box.steps_called == ["cuda:0"]
    # pinned to the outside-filled card: refused, naming it
    adm, _ = Box(devs).run(pinned="cuda:1", foreign=REFUSE)
    assert adm["noCapacity"]["deviceKey"] == "cuda:1" and adm["noCapacity"]["foreignOnly"] is True


def test_pinned_engine_room_hint_names_a_card_whose_driver_figure_also_fits():
    devs = [dev(0, free=3000, driver=3000), dev(1, free=7800, driver=7800)]
    adm, _ = Box(devs).run(pinned="cuda:0", foreign=REFUSE)
    assert adm == {
        "noCapacity": {"neededMb": PEAK, "deviceKey": "cuda:0", "pinBlocked": True, "roomDeviceKey": "cuda:1"}
    }


def test_resident_engine_k_is_restricted_to_its_resident_card():
    devs = [dev(0, free=3000, driver=3000), dev(1, free=7800, driver=500)]
    box = Box(devs, resident=lambda e: "cuda:0")
    adm, _ = box.run(foreign=REFUSE)
    assert adm == {"noCapacity": {"neededMb": PEAK, "deviceKey": "cuda:0"}}
    assert box.steps_called == ["cuda:0"]


def test_hint_failing_the_tolerance_check_is_dropped_before_classification():
    # cuda:1 (the hint) fits per-process but is outside-filled; cuda:0 is far
    # roomier, so the hint fails the 75% tolerance and is dropped: today's path
    # holds cuda:0, so K is cuda:0 (fits the driver figure) -> admitted there.
    devs = [dev(0, total=24000, free=23000, driver=23000), dev(1, free=7800, driver=500)]
    assert Box(devs).run(preferred="cuda:1")[0] == {"device": "cuda:0"}
    box = Box(devs)
    adm, _ = box.run(preferred="cuda:1", foreign=REFUSE)
    assert adm == {"device": "cuda:0"}
    assert not box.ladder_ran


def test_live_reservation_moves_k_to_the_card_that_still_fits():
    # A live hold on cuda:0 leaves it unable to fit the op, so K is cuda:1 —
    # K comes from the ledger-aware `best_fit`, not raw free memory. (A
    # reservation can never decide the DRIVER-figure fit on its own: it enters
    # both views through the same `total - reserved` term, and K existing means
    # that term already clears the op.)
    devs = [dev(0, free=7800, driver=7800), dev(1, free=7000, driver=500)]
    box = Box(devs)
    box.ledger.hold("cuda:0", 5000, "other")
    adm, _ = box.run(foreign=REFUSE)
    assert adm["noCapacity"]["deviceKey"] == "cuda:1" and adm["noCapacity"]["foreignOnly"] is True


def test_two_cards_figures_disagree_card_choice_is_not_moved():
    devs = [dev(0, free=7800, driver=500), dev(1, free=7000, driver=7000)]
    # unopted: still the roomiest per-process card, cuda:0
    adm, _ = Box(devs).run()
    assert adm == {"device": "cuda:0"}
    # opted in: refused NAMING cuda:0 — the card is not re-chosen by the driver view
    box = Box(devs)
    adm, reserved = box.run(foreign=REFUSE)
    assert adm["noCapacity"]["deviceKey"] == "cuda:0" and adm["noCapacity"]["foreignOnly"] is True
    assert reserved == {"cuda:0": 0, "cuda:1": 0}
    assert not box.ladder_ran


def test_hinted_card_is_the_card_the_refusal_names():
    devs = [dev(0, free=7800, driver=7800), dev(1, free=7500, driver=500)]
    adm, _ = Box(devs).run(preferred="cuda:1")
    assert adm == {"device": "cuda:1"}
    adm, _ = Box(devs).run(preferred="cuda:1", foreign=REFUSE)
    assert adm["noCapacity"]["deviceKey"] == "cuda:1" and adm["noCapacity"]["foreignOnly"] is True


def test_kokoro_lands_where_it_lands_today_and_is_refused_not_cpu_fallbacked():
    kokoro = dict(engine="kokoro", cpu_capable=True, heavy=False)
    devs = [dev(0, free=7800, driver=500)]
    # unopted: on the GPU, as today
    adm, _ = Box(devs, peak=1200).run(**kokoro)
    assert adm == {"device": "cuda:0"}
    # opted in with outside usage: advisory refusal, NOT the CPU fallback
    box = Box(devs, peak=1200)
    adm, _ = box.run(foreign=REFUSE, **kokoro)
    assert adm["noCapacity"]["foreignOnly"] is True and not box.ladder_ran
    # a genuinely own-short card: Kokoro goes to cpu in BOTH cases, as today
    full = [dev(0, free=900, driver=100)]
    assert Box(full, peak=1200).run(**kokoro)[0] == {"device": "cpu"}
    assert Box(full, peak=1200).run(foreign=REFUSE, **kokoro)[0] == {"device": "cpu"}


# --- the allow log ------------------------------------------------------------


def test_allowed_admission_logs_once_per_card_per_window(caplog):
    devs = [dev(0, free=7800, driver=1000)]
    box = Box(devs)
    now = [1000.0]
    box.pc._foreign_log_clock = lambda: now[0]
    policy = {"refuse": True, "allow": frozenset({"cuda:0", "cuda:1"})}

    def n_logs():
        return sum("short by the driver's figure only" in r.getMessage() for r in caplog.records)

    with caplog.at_level(logging.INFO):
        _admits(box, foreign=policy)
        _admits(box, foreign=policy)
        now[0] += 30
        _admits(box, foreign=policy)
        assert n_logs() == 1
        now[0] += 31  # > 60 s since the first line
        _admits(box, foreign=policy)
        assert n_logs() == 2
        # the other card has its own window
        box.devs[:] = [dev(1, free=7800, driver=1000)]
        _admits(box, foreign=policy)
        assert n_logs() == 3
    msg = next(r.getMessage() for r in caplog.records if "short by the driver's" in r.getMessage())
    assert msg.startswith("admission (coqui): cuda:0 is short by the driver's figure only; ~6800 MB")
    assert "admitting on the per-process figure as before" in msg


def test_no_log_when_the_driver_figure_fits_or_request_is_unopted(caplog):
    with caplog.at_level(logging.INFO):
        _admits(Box([dev(0, free=7800, driver=7000)]), foreign={"refuse": True, "allow": frozenset({"cuda:0"})})
        Box([dev(0, free=7800, driver=1000)]).run()
    assert not any("short by the driver's" in r.getMessage() for r in caplog.records)


# --- _foreign_policy ------------------------------------------------------------


def _req(**headers):
    raw = [(k.lower().replace("_", "-").encode(), v.encode("latin-1")) for k, v in headers.items()]
    return main.Request({"type": "http", "headers": raw})


def test_policy_absent_is_inert():
    assert main._foreign_policy(_req()) == {"refuse": False, "allow": frozenset()}


@pytest.mark.parametrize("value,expected", [
    ("refuse", True), ("REFUSE", True), (" Refuse ", True),
    ("refuse2", False), ("1", False), ("", False), ("true", False), ("refuse," * 5, False),
    ("r" * 5000, False),
])
def test_policy_refuse_is_an_exact_case_insensitive_match(value, expected):
    assert main._foreign_policy(_req(X_Capacity_Foreign=value))["refuse"] is expected


@pytest.mark.parametrize("value,expected", [
    ("cuda:0", {"cuda:0"}),
    ("cuda:0,cuda:1", {"cuda:0", "cuda:1"}),
    (" cuda:0 , rocm:12 ", {"cuda:0", "rocm:12"}),
    ("cuda:0,bogus,cuda:", {"cuda:0"}),
    ("cuda:123", set()),
    ("cuda:-1", set()),
    ("CUDA:0", set()),
    ("cuda:0\n", {"cuda:0"}),  # surrounding whitespace is stripped
    # Starlette decodes header bytes as latin-1, so a Unicode Nd digit (what
    # `\d` would add over `[0-9]`) cannot reach the server; the closest thing a
    # header can carry is a digit-like char such as superscript two.
    ("cuda:²", set()),
    ("cpu,mps:0,cuda-uuid:abc", set()),
    ("", set()),
    ("cuda:0," * 40, set()),  # oversized value ignored wholesale
])
def test_policy_allow_parsing(value, expected):
    assert main._foreign_policy(_req(X_Capacity_Foreign_Allow=value))["allow"] == frozenset(expected)


def test_policy_allow_entry_count_is_capped():
    value = ",".join(f"cuda:{i}" for i in range(10))  # 49 chars, 10 entries
    allow = main._foreign_policy(_req(X_Capacity_Foreign_Allow=value))["allow"]
    assert len(allow) == main._FOREIGN_ALLOW_MAX_ENTRIES


def test_policy_never_raises_on_a_hostile_request():
    class Boom:
        @property
        def headers(self):
            raise RuntimeError("boom")

    assert main._foreign_policy(Boom()) == {"refuse": False, "allow": frozenset()}


def test_no_capacity_helper_defaults_the_new_fields():
    body = main._no_capacity({"noCapacity": {"neededMb": 5, "deviceKey": "cuda:0"}}).body
    import json

    assert json.loads(body) == {
        "noCapacity": True, "neededMb": 5, "deviceKey": "cuda:0", "foreignOnly": False, "foreignMb": 0,
        "pinBlocked": False, "roomDeviceKey": None,
    }


# --- routes: header -> advisory 503 at every reservation() site ---------------

OUTSIDE_PROBE = [dev(0, free=7800, driver=1000)]
HDR = {"X-Capacity-Foreign": "refuse"}


SMALL_OP_PROBE = [dev(0, free=7800, driver=100)]  # ASR / SPK peaks are only 400 / 200 MB


def _arm(monkeypatch, probe=None):
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "1")
    monkeypatch.setattr(main._placement, "probe", lambda: probe or OUTSIDE_PROBE)


def _assert_advisory(r, foreign_mb=6800):
    assert r.status_code == 503, r.text
    body = r.json()
    assert body["noCapacity"] is True
    assert body["deviceKey"] == "cuda:0"
    assert body["foreignOnly"] is True
    assert body["foreignMb"] == foreign_mb
    assert body["neededMb"] > 0


def _load(client, payload, monkeypatch, extra_headers=None):
    _arm(monkeypatch)
    return client.post("/load", json=payload, headers=extra_headers or {})


_LOAD_SITES = {
    "kokoro": ("load_client_kokoro", {"engine": "kokoro"}),
    "qwen-1.7b": ("load_client_qwen", {"engine": "qwen", "model": "1.7b"}),
    "qwen-0.6b": ("load_client_qwen", {"engine": "qwen"}),
    "coqui": ("load_client", {"engine": "coqui"}),
}


@pytest.mark.parametrize("site", list(_LOAD_SITES))
def test_load_sites(site, monkeypatch, request):
    fixture, payload = _LOAD_SITES[site]
    client = request.getfixturevalue(fixture)
    _assert_advisory(_load(client, payload, monkeypatch, HDR))
    # no header -> admitted as before
    assert _load(client, payload, monkeypatch).status_code == 200
    # malformed / wrong-value header -> ignored
    assert _load(client, payload, monkeypatch, {"X-Capacity-Foreign": "yes please"}).status_code == 200
    assert _load(client, payload, monkeypatch, {"X-Capacity-Foreign": "refuse" + "x" * 5000}).status_code == 200
    # allow-listed card -> admitted as before
    allow = {**HDR, "X-Capacity-Foreign-Allow": "cuda:0"}
    assert _load(client, payload, monkeypatch, allow).status_code == 200


def test_design_voice_site(monkeypatch, design_client):
    _arm(monkeypatch)
    _assert_advisory(design_client.post("/qwen/design-voice", json=_design_body(), headers=HDR))
    assert design_client.fake_qwen.design_calls == []
    assert design_client.post("/qwen/design-voice", json=_design_body()).status_code == 200


def test_mint_variant_site(monkeypatch, design_client):
    _arm(monkeypatch)
    _assert_advisory(design_client.post("/qwen/mint-variant", json=_mint_body(), headers=HDR))
    assert design_client.fake_qwen.mint_calls == []
    assert design_client.post("/qwen/mint-variant", json=_mint_body()).status_code == 200


def test_qwen_clone_voice_site(monkeypatch, fake_qwen_runtime):
    _arm(monkeypatch)
    client = TestClient(main.app)
    base = {
        "X-Sample-Rate": "24000",
        "X-Voice-Id": "qwen-foreign1",
        "X-Ref-Text": _qb64("hello there this is a sample of my own voice"),
    }
    _assert_advisory(client.post("/qwen/clone-voice", content=_qpcm(), headers={**base, **HDR}))
    assert client.post("/qwen/clone-voice", content=_qpcm(), headers=base).status_code == 200


def test_xtts_clone_voice_site(monkeypatch, tmp_path):
    _install_engine(monkeypatch, tmp_path)
    monkeypatch.delenv("COQUI_DEVICE", raising=False)
    _arm(monkeypatch)
    client = TestClient(main.app)
    base = {"X-Sample-Rate": "24000", "X-Voice-Id": "xtts-foreign1"}
    _assert_advisory(client.post("/xtts/clone-voice", content=_pcm_bytes(), headers={**base, **HDR}))
    assert client.post("/xtts/clone-voice", content=_pcm_bytes(), headers=base).status_code == 200


def test_synthesize_site_uses_the_shared_helper(monkeypatch, synth_client):
    _arm(monkeypatch)
    _assert_advisory(synth_client.post("/synthesize", json=_synth_body(), headers=HDR))
    assert synth_client.post("/synthesize", json=_synth_body()).status_code == 200
    # the plain own-short body carries the same two fields, from the same helper
    monkeypatch.setattr(main._placement, "probe", lambda: [dev(0, free=50, driver=50)])
    body = synth_client.post("/synthesize", json=_synth_body()).json()
    assert body["foreignOnly"] is False and body["foreignMb"] == 0


def test_transcribe_site(monkeypatch, asr_client):
    monkeypatch.delenv("ASR_MODEL", raising=False)
    _swap_asr(monkeypatch, "cuda")
    _arm(monkeypatch, SMALL_OP_PROBE)
    headers = {"X-Sample-Rate": "24000"}
    _assert_advisory(asr_client.post("/transcribe", content=_pcm(), headers={**headers, **HDR}), 7700)
    assert asr_client.post("/transcribe", content=_pcm(), headers=headers).status_code == 200


def test_embed_site(monkeypatch, embed_client):
    _install_speechbrain_stub(monkeypatch)
    _stub_torch_cuda(monkeypatch)
    _swap_spk(monkeypatch, "cuda")
    monkeypatch.setattr(main.SPK, "embed", lambda pcm, sr: [0.0] * 192)
    _arm(monkeypatch, SMALL_OP_PROBE)
    content = _pcm(seconds=0.5, sample_rate=16000)
    headers = {"X-Sample-Rate": "16000"}
    _assert_advisory(embed_client.post("/embed", content=content, headers={**headers, **HDR}), 7700)
    assert embed_client.post("/embed", content=content, headers=headers).status_code == 200
