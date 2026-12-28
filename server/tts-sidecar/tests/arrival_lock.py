"""A lock wrapper the race tests use to see the second caller arrive."""
from __future__ import annotations

import threading
from typing import Any


class ArrivalLock:
    """Stands in for one of an engine's locks and sets `arrived` when the thread
    named `watched` is about to block on it, so a race test knows the second
    caller got there without guessing how long that takes."""

    def __init__(self, inner: Any, watched: str, arrived: threading.Event) -> None:
        self._inner = inner
        self._watched = watched
        self._arrived = arrived

    def __enter__(self) -> Any:
        if threading.current_thread().name == self._watched:
            self._arrived.set()
        return self._inner.__enter__()

    def __exit__(self, *exc: Any) -> Any:
        return self._inner.__exit__(*exc)

    def locked(self) -> bool:
        return self._inner.locked()
