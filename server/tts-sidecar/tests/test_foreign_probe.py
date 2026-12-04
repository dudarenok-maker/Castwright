"""#4995 — `X-Capacity-Foreign: probe`: a CHECK-ONLY outside-usage question.

The Node Qwen render pre-flight asks "would a real Qwen `/load` be refused
because OTHER processes hold the card?" without loading anything. The probe runs
only the outside-usage classification a real `/load` would run first, on the
Qwen 0.6B / 1.7B `/load` branches. It never loads, holds, evicts, reclaims,
falls back to CPU or touches the engine's sticky device preference; any other
route (and the Kokoro / Coqui `/load` branches) reads `probe` exactly as it
reads `refuse`, so an unexpected sender can never turn a real op into a no-op."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))
_TESTS = str(Path(__file__).resolve().parent)
if _TESTS not in sys.path:
    sys.path.insert(0, _TESTS)

import main  # noqa: E402

from test_foreign_admission import (  # noqa: E402,F401
    Box, REFUSE, _assert_advisory, _arm, _req, dev,
    design_client, load_client, load_client_kokoro, load_client_qwen,
    synth_client, _synth_body,
)

PROBE = {"X-Capacity-Foreign": "probe"}
QWEN_BODIES = {"qwen-0.6b": {"engine": "qwen"}, "qwen-1.7b": {"engine": "qwen", "model": "1.7b"}}
FULL = [dev(0, free=7800, driver=1000)]   # outside usage holds the card
ROOMY = [dev(0, free=7800, driver=7800)]  # nothing outside
OWN_SHORT = [dev(0, free=3000, driver=1000)]  # the ladder would be needed


class _Tripwires:
    """Every way a probe could have an effect, made to fail loudly."""

    def __init__(self, monkeypatch, client):
        self.qwen = client.fake_qwen
        self.pref = self.qwen._device_pref
        self.calls: list[str] = []
        pc = main._placement
        for name in ("reservation", "_resolve_admission", "_evict_until", "_reclaim_stranded_cache"):
            monkeypatch.setattr(pc, name, self._boom(name))
        self.reserved_before = dict(getattr(pc.ledger, "_reserved", {}) or {})

    def _boom(self, name):
        def f(*a, **k):
            self.calls.append(name)
            raise AssertionError(f"probe must not call {name}")
        return f

    def assert_nothing_happened(self):
        assert self.calls == []
        assert self.qwen.base_load_calls == [] and self.qwen.base17_load_calls == []
        assert self.qwen._base is None and self.qwen._base17 is None
        assert self.qwen._device_pref == self.pref
        assert not self.qwen._loading


@pytest.mark.parametrize("site", list(QWEN_BODIES))
def test_probe_on_a_full_card_is_the_advisory_503_and_nothing_happens(site, monkeypatch, load_client_qwen):
    _arm(monkeypatch, FULL)
    trip = _Tripwires(monkeypatch, load_client_qwen)
    r = load_client_qwen.post("/load", json=QWEN_BODIES[site], headers=PROBE)
    _assert_advisory(r)
    trip.assert_nothing_happened()


@pytest.mark.parametrize("site", list(QWEN_BODIES))
def test_probe_with_room_is_200_probe_and_loads_nothing(site, monkeypatch, load_client_qwen):
    _arm(monkeypatch, ROOMY)
    trip = _Tripwires(monkeypatch, load_client_qwen)
    r = load_client_qwen.post("/load", json=QWEN_BODIES[site], headers=PROBE)
    assert r.status_code == 200
    assert r.json() == {"status": "probe", "wouldRefuse": False}
    trip.assert_nothing_happened()


@pytest.mark.parametrize("site", list(QWEN_BODIES))
def test_probe_when_the_model_is_already_loaded_is_ready_without_side_effects(site, monkeypatch, load_client_qwen):
    _arm(monkeypatch, FULL)
    qwen = load_client_qwen.fake_qwen
    sentinel = object()
    if site == "qwen-1.7b":
        qwen._base17 = sentinel
    else:
        qwen._base = sentinel
    trip = _Tripwires(monkeypatch, load_client_qwen)
    r = load_client_qwen.post("/load", json=QWEN_BODIES[site], headers=PROBE)
    assert r.status_code == 200 and r.json() == {"status": "ready"}
    assert qwen.base_load_calls == [] and qwen.base17_load_calls == []
    assert trip.calls == []


@pytest.mark.parametrize("site", list(QWEN_BODIES))
def test_probe_is_a_no_op_when_the_card_is_allow_listed(site, monkeypatch, load_client_qwen):
    _arm(monkeypatch, FULL)
    trip = _Tripwires(monkeypatch, load_client_qwen)
    r = load_client_qwen.post(
        "/load", json=QWEN_BODIES[site], headers={**PROBE, "X-Capacity-Foreign-Allow": "cuda:0"}
    )
    assert r.status_code == 200 and r.json() == {"status": "probe", "wouldRefuse": False}
    trip.assert_nothing_happened()


@pytest.mark.parametrize("probe", [[dev(0, free=7800, driver=None)], [dev(0, free=7800)]], ids=["null", "absent"])
def test_probe_with_no_driver_figure_or_kill_switch_off_is_200_probe(probe, monkeypatch, load_client_qwen):
    _arm(monkeypatch, probe)
    trip = _Tripwires(monkeypatch, load_client_qwen)
    r = load_client_qwen.post("/load", json={"engine": "qwen"}, headers=PROBE)
    assert r.status_code == 200 and r.json() == {"status": "probe", "wouldRefuse": False}
    trip.assert_nothing_happened()


def test_probe_with_admission_disabled_is_200_probe(monkeypatch, load_client_qwen):
    _arm(monkeypatch, FULL)
    monkeypatch.setenv("SEG_CAPACITY_ADMISSION", "0")
    trip = _Tripwires(monkeypatch, load_client_qwen)
    r = load_client_qwen.post("/load", json={"engine": "qwen"}, headers=PROBE)
    assert r.status_code == 200 and r.json() == {"status": "probe", "wouldRefuse": False}
    trip.assert_nothing_happened()


@pytest.mark.parametrize("site", list(QWEN_BODIES))
def test_probe_on_an_own_short_card_is_not_a_refusal_and_evicts_nothing(site, monkeypatch, load_client_qwen):
    _arm(monkeypatch, OWN_SHORT)
    trip = _Tripwires(monkeypatch, load_client_qwen)
    r = load_client_qwen.post("/load", json=QWEN_BODIES[site], headers=PROBE)
    assert r.status_code == 200 and r.json() == {"status": "probe", "wouldRefuse": False}
    trip.assert_nothing_happened()


def test_probe_agrees_with_what_a_real_refuse_load_would_answer(monkeypatch, load_client_qwen):
    # Differential: the dry run and the real opted-in `/load` classify the same.
    for probe in (FULL, ROOMY, OWN_SHORT):
        _arm(monkeypatch, probe)
        dry = load_client_qwen.post("/load", json={"engine": "qwen"}, headers=PROBE)
        real = load_client_qwen.post("/load", json={"engine": "qwen"}, headers={"X-Capacity-Foreign": "refuse"})
        assert (dry.status_code == 503) == (real.status_code == 503 and real.json().get("foreignOnly") is True)
        load_client_qwen.fake_qwen._base = None  # undo the real load for the next card state
        load_client_qwen.fake_qwen.base_load_calls.clear()


@pytest.mark.parametrize(
    "fixture,payload",
    [("load_client_kokoro", {"engine": "kokoro"}), ("load_client", {"engine": "coqui"})],
)
def test_probe_on_the_kokoro_and_coqui_load_branches_behaves_exactly_like_refuse(
    fixture, payload, monkeypatch, request
):
    client = request.getfixturevalue(fixture)
    _arm(monkeypatch, FULL)
    _assert_advisory(client.post("/load", json=payload, headers=PROBE))
    _arm(monkeypatch, ROOMY)
    # With room it is a REAL load, not a probe no-op.
    r = client.post("/load", json=payload, headers=PROBE)
    assert r.status_code == 200 and r.json() == {"status": "ready"}


def test_probe_on_synthesize_behaves_exactly_like_refuse(monkeypatch, synth_client):
    _arm(monkeypatch, FULL)
    _assert_advisory(synth_client.post("/synthesize", json=_synth_body(), headers=PROBE))
    _arm(monkeypatch, ROOMY)
    assert synth_client.post("/synthesize", json=_synth_body(), headers=PROBE).status_code == 200


def test_foreign_policy_reads_probe_as_refuse_plus_probe_and_leaves_the_other_shapes_alone():
    assert main._foreign_policy(_req(X_Capacity_Foreign="probe")) == {
        "refuse": True, "probe": True, "allow": frozenset(),
    }
    assert main._foreign_policy(_req(X_Capacity_Foreign=" PROBE ")).get("probe") is True
    assert main._foreign_policy(_req(X_Capacity_Foreign="probes")) == {"refuse": False, "allow": frozenset()}
    assert main._foreign_policy(_req(X_Capacity_Foreign="refuse")) == {"refuse": True, "allow": frozenset()}
    assert main._foreign_policy(_req(X_Capacity_Foreign="probe" + "x" * 5000)) == {
        "refuse": False, "allow": frozenset(),
    }


def test_health_advertises_the_probe_capability(load_client_qwen):
    assert load_client_qwen.get("/health").json()["capacity_foreign_probe"] is True


def test_controller_probe_holds_nothing_and_runs_no_ladder():
    box = Box([dev(0, free=7800, driver=1000)])
    import asyncio

    out = asyncio.run(box.pc.foreign_probe("qwen", None, {}, None, REFUSE))
    assert out == {"neededMb": 6000, "deviceKey": "cuda:0", "foreignOnly": True, "foreignMb": 6800}
    assert box.ledger.try_hold_calls == 0 and box.ledger.hold_calls == 0
    assert not box.ladder_ran


# --- the allow log on the probe path (#4995 review pass 2) --------------------


def _short_lines(caplog):
    return [r.getMessage() for r in caplog.records if "short by the driver's figure only" in r.getMessage()]


@pytest.mark.parametrize("site", list(QWEN_BODIES))
def test_probe_on_an_allow_listed_full_card_logs_the_admission_line_once_and_still_loads_nothing(
    site, monkeypatch, load_client_qwen, caplog
):
    import logging

    _arm(monkeypatch, FULL)
    monkeypatch.setattr(main._placement, "_foreign_log_last", {})
    now = [1000.0]
    monkeypatch.setattr(main._placement, "_foreign_log_clock", lambda: now[0])
    trip = _Tripwires(monkeypatch, load_client_qwen)
    allow = {**PROBE, "X-Capacity-Foreign-Allow": "cuda:0"}
    with caplog.at_level(logging.INFO):
        for _ in range(3):
            r = load_client_qwen.post("/load", json=QWEN_BODIES[site], headers=allow)
            assert r.status_code == 200 and r.json() == {"status": "probe", "wouldRefuse": False}
        assert len(_short_lines(caplog)) == 1  # one per card per 60 s, the same limiter a real admission uses
        now[0] += 61
        load_client_qwen.post("/load", json=QWEN_BODIES[site], headers=allow)
        assert len(_short_lines(caplog)) == 2
    line = _short_lines(caplog)[0]
    assert line.startswith("admission (qwen): cuda:0 is short by the driver's figure only; ~6800 MB")
    assert "Castwright is in a back-off for this card, so the model will load on the per-process figure as before" in line
    assert "admitting on the per-process figure" not in line  # a probe admits nothing
    trip.assert_nothing_happened()


@pytest.mark.parametrize("site", list(QWEN_BODIES))
def test_probe_with_room_and_allow_logs_nothing(site, monkeypatch, load_client_qwen, caplog):
    import logging

    _arm(monkeypatch, ROOMY)
    monkeypatch.setattr(main._placement, "_foreign_log_last", {})
    with caplog.at_level(logging.INFO):
        r = load_client_qwen.post(
            "/load", json=QWEN_BODIES[site], headers={**PROBE, "X-Capacity-Foreign-Allow": "cuda:0"}
        )
    assert r.status_code == 200 and r.json() == {"status": "probe", "wouldRefuse": False}
    assert _short_lines(caplog) == []
