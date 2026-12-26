"""#1228 — Coqui 0.27.5 imports `isin_mps_friendly` from
`transformers.pytorch_utils`, which Transformers 5 removed.
`coqui_compat.prepare_coqui_import()` puts a stand-in there before every Coqui
import. Every test here runs on stub modules, so it runs without torch,
transformers or Coqui. The call sites in `scripts/install-coqui.mjs` are pinned
by `server/src/tts/install-coqui-steps.test.ts`.
"""
from __future__ import annotations

import inspect
import sys
import types
from pathlib import Path

import pytest

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import main  # noqa: E402
from coqui_compat import prepare_coqui_import  # noqa: E402


def _stub_torch(monkeypatch) -> list:
    """A `torch` whose `isin` takes positional arguments only."""
    calls: list = []

    def isin(elements, test_elements, /):
        result = object()
        calls.append((elements, test_elements, result))
        return result

    torch = types.ModuleType("torch")
    torch.isin = isin
    monkeypatch.setitem(sys.modules, "torch", torch)
    return calls


def _stub_transformers(monkeypatch, **attrs) -> types.ModuleType:
    package = types.ModuleType("transformers")
    package.__path__ = []
    utils = types.ModuleType("transformers.pytorch_utils")
    for name, value in attrs.items():
        setattr(utils, name, value)
    package.pytorch_utils = utils
    monkeypatch.setitem(sys.modules, "transformers", package)
    monkeypatch.setitem(sys.modules, "transformers.pytorch_utils", utils)
    return utils


@pytest.mark.parametrize("test_elements", [object(), 2], ids=["tensor", "plain-int"])
def test_the_missing_function_is_added(monkeypatch, test_elements) -> None:
    calls = _stub_torch(monkeypatch)
    utils = _stub_transformers(monkeypatch)

    prepare_coqui_import()

    elements = object()
    # Keyword names are the ones Coqui uses.
    got = utils.isin_mps_friendly(elements=elements, test_elements=test_elements)
    assert calls == [(elements, test_elements, got)]


def test_an_existing_function_is_left_alone(monkeypatch) -> None:
    _stub_torch(monkeypatch)

    def original(elements, test_elements):
        return "original"

    utils = _stub_transformers(monkeypatch, isin_mps_friendly=original)

    prepare_coqui_import()

    assert utils.isin_mps_friendly is original


def test_absent_transformers_raises_nothing(monkeypatch) -> None:
    monkeypatch.setitem(sys.modules, "transformers", None)
    monkeypatch.delitem(sys.modules, "transformers.pytorch_utils", raising=False)

    prepare_coqui_import()


@pytest.mark.parametrize(
    "error", [AttributeError("lazy module"), ValueError("torch.__spec__ is None")],
    ids=["AttributeError", "ValueError"],
)
def test_a_failing_pytorch_utils_import_raises_nothing(monkeypatch, error) -> None:
    attempts: list = []

    class _ExplodingFinder:
        def find_spec(self, name, path=None, target=None):
            if name == "transformers.pytorch_utils":
                attempts.append(name)
                raise error
            return None

    _stub_transformers(monkeypatch)
    monkeypatch.delitem(sys.modules, "transformers.pytorch_utils")
    monkeypatch.delattr(sys.modules["transformers"], "pytorch_utils")
    monkeypatch.setattr(sys, "meta_path", [_ExplodingFinder()] + sys.meta_path)

    prepare_coqui_import()

    assert attempts, "the failing import was never reached"


# ── call sites in main.py ──────────────────────────────────────────────────


@pytest.mark.parametrize(
    "function, coqui_import",
    [
        (main._import_tts_api_for_pin, "import TTS.api"),
        (main.CoquiEngine._ensure_loaded, "from TTS.api import TTS"),
        (main.CoquiEngine.clone_voice, "import TTS as _tts_pkg"),
    ],
    ids=["import-order-pin", "ensure_loaded", "clone_voice"],
)
def test_the_stand_in_is_in_place_before_the_coqui_import(function, coqui_import) -> None:
    code = "\n".join(
        line for line in inspect.getsource(function).splitlines()
        if not line.lstrip().startswith("#")
    )
    call = code.find("prepare_coqui_import()")
    assert call != -1, f"{function.__qualname__} does not call prepare_coqui_import()"
    assert call < code.index(coqui_import)


def test_ensure_loaded_gets_past_a_coqui_that_needs_the_function(
    monkeypatch, tmp_path
) -> None:
    _stub_torch(monkeypatch)
    _stub_transformers(monkeypatch)
    (tmp_path / "TTS").mkdir()
    (tmp_path / "TTS" / "__init__.py").write_text("", encoding="utf-8")
    (tmp_path / "TTS" / "api.py").write_text(
        "from transformers.pytorch_utils import isin_mps_friendly\nTTS = object\n",
        encoding="utf-8",
    )
    monkeypatch.syspath_prepend(str(tmp_path))
    for name in ("TTS", "TTS.api"):
        # set-then-delete so the stubs are removed again after the test
        monkeypatch.setitem(sys.modules, name, None)
        monkeypatch.delitem(sys.modules, name)
    monkeypatch.setattr(main, "_COQUI_IMPORT_OK", None)

    class _PastTheImport(Exception):
        pass

    def stop(torch):
        raise _PastTheImport

    monkeypatch.setattr(main, "_apply_torch_perf_flags", stop)

    with pytest.raises(_PastTheImport):
        main.CoquiEngine()._ensure_loaded("xtts_v2")

    assert main._COQUI_IMPORT_OK is True
