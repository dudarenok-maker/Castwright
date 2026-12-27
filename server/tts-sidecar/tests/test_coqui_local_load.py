"""#6342 — XTTS loads from its local folder when every file a load needs is
there. `TTS(model_id)` compares config.json with the online copy at each load."""
from __future__ import annotations

import sys
import types
from pathlib import Path
from typing import Any

import pytest

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import main  # noqa: E402

_MODEL_ID = "tts_models/multilingual/multi-dataset/xtts_v2"
_FILES = ("config.json", "model.pth", "vocab.json", "speakers_xtts.pth", "hash.md5")


def _make_model_dir(prefix: Path, missing: str | None = None, md5: str = "abc") -> str:
    folder = prefix / _MODEL_ID.replace("/", "--")
    folder.mkdir()
    for name in _FILES:
        if name != missing:
            (folder / name).write_text(md5 if name == "hash.md5" else "x", encoding="utf-8")
    return str(folder)


def _load(monkeypatch, prefix: Path, model: str = "xtts_v2") -> Any:
    """Run `_ensure_loaded` against a fake coqui-tts whose data dir is `prefix`
    and return the engine's TTS instance."""

    class _Tts:
        def __init__(self, *args: Any) -> None:
            self.args = args
            self.model_name = args[0] if args else ""
            self.synthesizer = None

        @staticmethod
        def get_models_file_path() -> str:
            return "models.json"

        def to(self, device: str) -> "_Tts":
            return self

    class _Manager:
        def __init__(self, **_kw: Any) -> None:
            self.output_prefix = prefix
            entry = {"model_hash": "abc"}
            self.models_dict = {
                "tts_models": {"multilingual": {"multi-dataset": {"xtts_v2": entry}}}
            }

    class _Synthesizer:
        def __init__(self, *, model_dir: str) -> None:
            self.model_dir = model_dir

    modules: dict[str, dict[str, Any]] = {
        "TTS": {},
        "TTS.api": {"TTS": _Tts},
        "TTS.utils": {},
        "TTS.utils.manage": {"ModelManager": _Manager},
        "TTS.utils.synthesizer": {"Synthesizer": _Synthesizer},
        "torch": {
            "cuda": types.SimpleNamespace(is_available=lambda: False, empty_cache=lambda: None)
        },
    }
    for name, attrs in modules.items():
        mod = types.ModuleType(name)
        mod.__dict__.update(attrs)
        monkeypatch.setitem(sys.modules, name, mod)
    monkeypatch.setenv("COQUI_DEEPSPEED", "0")
    monkeypatch.setenv("COQUI_HALF", "0")

    eng = main.CoquiEngine()
    eng._ensure_loaded(model, device="cpu")
    return eng._tts


def test_complete_folder_loads_from_the_folder(monkeypatch, tmp_path) -> None:
    folder = _make_model_dir(tmp_path)

    tts = _load(monkeypatch, tmp_path)

    assert tts.args == ()
    assert tts.synthesizer.model_dir == folder
    assert tts.model_name == _MODEL_ID


@pytest.mark.parametrize("missing", _FILES)
def test_a_missing_file_loads_by_name(monkeypatch, tmp_path, missing) -> None:
    _make_model_dir(tmp_path, missing=missing)

    assert _load(monkeypatch, tmp_path).args == (_MODEL_ID,)


def test_no_folder_loads_by_name(monkeypatch, tmp_path) -> None:
    assert _load(monkeypatch, tmp_path).args == (_MODEL_ID,)


def test_an_outdated_hash_loads_by_name(monkeypatch, tmp_path) -> None:
    _make_model_dir(tmp_path, md5="old")

    assert _load(monkeypatch, tmp_path).args == (_MODEL_ID,)


def test_another_model_loads_by_name(monkeypatch, tmp_path) -> None:
    _make_model_dir(tmp_path)
    other = "tts_models/en/ljspeech/vits"

    assert _load(monkeypatch, tmp_path, model=other).args == (other,)
