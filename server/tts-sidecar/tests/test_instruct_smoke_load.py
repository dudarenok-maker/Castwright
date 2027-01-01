"""#6414 — tests/golden/instruct_smoke.py loads a designed voice .pt, which tags
its tensors with the card it was written on. The smoke needs real weights, so
this drives run_smoke() with a fake qwen_tts, stopping at the first use of the
loaded prompt. torch and torch.load are real; no GPU is touched."""

from __future__ import annotations

import dataclasses
import importlib.util
import sys
import tempfile
import types
from pathlib import Path
from typing import Any

import pytest


@dataclasses.dataclass
class _PromptItem:
    ref_code: Any


# #428 — the safe loader matches a class by module + name, so the stand-in takes
# the real one's.
_PROMPT_MODULE = "qwen_tts.inference.qwen3_tts_model"
_PromptItem.__module__ = _PROMPT_MODULE
_PromptItem.__name__ = _PromptItem.__qualname__ = "VoiceClonePromptItem"


class _Stop(Exception):
    pass


def test_instruct_smoke_loads_a_prompt_saved_on_an_absent_card_onto_its_device(
    monkeypatch, tmp_path
) -> None:
    torch = pytest.importorskip("torch")

    def _decode(_codes):
        raise _Stop

    class _FakeModel:
        model = types.SimpleNamespace(
            speech_tokenizer=types.SimpleNamespace(decode=_decode)
        )

        @classmethod
        def from_pretrained(cls, *_args, **_kwargs):
            return cls()

        def to(self, _device):
            pass

    qwen_tts = types.ModuleType("qwen_tts")
    qwen_tts.Qwen3TTSModel = _FakeModel  # type: ignore[attr-defined]
    qwen_tts.__path__ = []  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "qwen_tts", qwen_tts)
    for name in ("qwen_tts.inference", _PROMPT_MODULE):
        module = types.ModuleType(name)
        module.__path__ = []  # type: ignore[attr-defined]
        monkeypatch.setitem(sys.modules, name, module)
    sys.modules[_PROMPT_MODULE].VoiceClonePromptItem = _PromptItem  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "soundfile", types.ModuleType("soundfile"))
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)  # past the SKIP gate
    monkeypatch.setattr(torch.cuda, "device_count", lambda: 1)
    monkeypatch.setattr(tempfile, "gettempdir", lambda: str(tmp_path))

    spec = importlib.util.spec_from_file_location(
        "instruct_smoke_under_test",
        Path(__file__).parent / "golden" / "instruct_smoke.py",
    )
    smoke = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(smoke)

    # Record how it loads, and leave the load itself real.
    weights_only: list[object] = []
    real_load = torch.load

    def _load(*args, **kwargs):
        weights_only.append(kwargs.get("weights_only"))
        return real_load(*args, **kwargs)

    monkeypatch.setattr(torch, "load", _load)

    smoke.VOICE_PT = tmp_path / "voice.pt"
    with monkeypatch.context() as m:
        m.setattr(torch.serialization, "location_tag", lambda _storage: "cuda:7")
        torch.save([_PromptItem(torch.zeros(4, 2))], smoke.VOICE_PT)

    # Record where torch.load asks for each storage to go, leaving it on CPU.
    requested: list[str] = []

    def _restore(storage, location):
        requested.append(str(location))
        return storage

    monkeypatch.setattr(torch.serialization, "default_restore_location", _restore)

    # run_smoke registers the stand-in under the real class's name; take it out
    # again, or a later load in this process can get it back.
    registered = torch.serialization.get_safe_globals()
    try:
        with pytest.raises(_Stop):
            smoke.run_smoke()
    finally:
        torch.serialization.clear_safe_globals()
        torch.serialization.add_safe_globals(registered)

    assert _PromptItem not in torch.serialization.get_safe_globals()
    assert requested == ["cuda"]
    assert weights_only == [True]  # read as data only (#428)
