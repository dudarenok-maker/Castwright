"""Sidecar pytest session setup.

#4054: `import main` starts the parent watch when SIDECAR_PARENT_PID is set, and
about 45 test modules import `main`. A pid leaked in from the shell (a terminal
that once ran a server-spawned sidecar) would end the whole pytest run early
once that process dies. Dropped here, before any test module imports `main`."""
import importlib.util
import os
import threading
import time

import pytest

for _name in ("SIDECAR_PARENT_PID", "SIDECAR_PARENT_START_MS"):
    os.environ.pop(_name, None)


@pytest.fixture
def real_espeak_data_path(monkeypatch, tmp_path):
    """For a test of `_short_espeak_data_path` itself. Without this fixture it
    answers None. The home and ProgramData folders are temporary ones."""
    for name in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(name, str(tmp_path / "home"))
    for name in ("ProgramData", "PROGRAMDATA"):  # one variable on Windows only
        monkeypatch.setenv(name, str(tmp_path / "programdata"))


@pytest.fixture(autouse=True)
def _no_espeak_copy(request):
    """A Kokoro load on a long checkout path must not copy eSpeak's data into the
    real home or ProgramData folder (#6394). The golden tier runs the real one.

    Its own MonkeyPatch, so that requesting `monkeypatch` here does not change
    the order in which a test's other fixtures are undone."""
    with pytest.MonkeyPatch.context() as patch:
        if (
            not request.node.get_closest_marker("golden")
            and "real_espeak_data_path" not in request.fixturenames
            # A throwaway session on a copy of this file has no `main`.
            and importlib.util.find_spec("main") is not None
        ):
            import main

            patch.setattr(main, "_short_espeak_data_path", lambda: None)
        yield


class _Drain:
    """A recycle drain under test. Its poll sleeps are recorded and cut to 1ms,
    so no result depends on how fast the machine is."""

    def __init__(self) -> None:
        self.exits: list[int] = []  # exit codes `_restart_now` was called with
        # Per drain poll: (seconds asked for, whether an exit was already under way).
        self.polls: list[tuple[float, bool]] = []
        self.on_poll = lambda: None
        self._before = set(threading.enumerate())

    def sleep(self, seconds: float) -> None:
        # An exit timer counts from the moment it starts, not when it fires.
        exiting = any(
            isinstance(t, threading.Timer) for t in threading.enumerate() if t not in self._before
        )
        self.polls.append((seconds, exiting or bool(self.exits)))
        self.on_poll()
        time.sleep(0.001)  # a drain that never ends must not spin

    def __getattr__(self, name):
        return getattr(time, name)  # stands in for `main.time`

    def finish(self) -> list[int]:
        """Wait for the drain thread and the exit timer it starts, then return
        the exit codes."""
        while new := [t for t in threading.enumerate() if t not in self._before]:
            for t in new:
                t.join(timeout=30)
                assert not t.is_alive(), f"{t.name} never finished"
        return self.exits


@pytest.fixture
def drain(monkeypatch, tmp_path):
    """Patches `_restart_now` for a test that starts a recycle drain, and keeps
    it off the real restart record the Node server reads.

    A drain thread that outlived the patch would reach the real `_restart_now`
    and end the pytest run with os._exit. So teardown, which runs before
    `monkeypatch` restores it, lets the drain finish even after a failed
    assertion."""
    import main  # not at module level: see the docstring above

    d = _Drain()
    monkeypatch.setattr(main, "_restart_now", lambda code=None: d.exits.append(code))
    monkeypatch.setattr(main, "_RESTART_BREADCRUMB_PATH", str(tmp_path / "last-restart-trip.json"))
    monkeypatch.setattr(main, "_POISON_EXIT_DELAY_MS", 50)
    monkeypatch.setattr(main, "time", d)
    yield d
    monkeypatch.setattr(main, "_inflight_synth", 0)  # releases a held drain
    d.finish()
