"""#6758 — coqui-tts's sentence splitter returns a closing quote whose opening
quote is in an earlier line as a sentence of its own, and XTTS speaks it."""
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


class _Synthesizer:
    """Splits as pysbd does on a line with an unopened closing quote."""

    def __init__(self, **_kw: Any) -> None:
        pass

    def split_into_sentences(self, text: str) -> list[str]:
        return [text[:-1], text[-1]]


@pytest.mark.parametrize(
    "chunks, expected",
    [
        (["Douse the fire.", '"'], ["Douse the fire."]),
        (["Douse the fire.", "\u201d"], ["Douse the fire."]),
        (["Begin.", "\u2019"], ["Begin."]),
        (["Начинай.", "»"], ["Начинай."]),
        (["\u201c", "Go.", "...", "Now."], ["Go.", "Now."]),
        # A letter or digit in any script is speakable, whatever marks surround it.
        (["नमस्ते।", "क्", '"'], ["नमस्ते।", "क्"]),
        (["你好。", "」", "好"], ["你好。", "好"]),
        (["Room", "7."], ["Room", "7."]),
    ],
)
def test_chunks_with_nothing_speakable_are_dropped(chunks, expected) -> None:
    assert main._drop_unspeakable_chunks(chunks) == expected


@pytest.mark.parametrize("chunks", [['"'], ["...", "\u201d"], []])
def test_a_line_that_is_only_punctuation_is_left_alone(chunks) -> None:
    assert main._drop_unspeakable_chunks(chunks) == chunks


@pytest.mark.parametrize("local", [False, True], ids=["by-name", "local-folder"])
def test_both_load_routes_skip_the_stray_quote(monkeypatch, local) -> None:
    class _Tts:
        def __init__(self, *args: Any) -> None:
            self.synthesizer = _Synthesizer() if args else None

    mod = types.ModuleType("TTS.utils.synthesizer")
    mod.Synthesizer = _Synthesizer  # type: ignore[attr-defined]
    for name in ("TTS", "TTS.utils"):
        monkeypatch.setitem(sys.modules, name, types.ModuleType(name))
    monkeypatch.setitem(sys.modules, "TTS.utils.synthesizer", mod)
    monkeypatch.setattr(main, "_local_xtts_dir", lambda *_a: "folder" if local else None)

    tts = main._load_coqui_tts(_Tts, _MODEL_ID)

    assert tts.synthesizer.split_into_sentences('Douse the fire."') == ["Douse the fire."]


def test_a_synthesizer_without_a_splitter_still_loads(monkeypatch) -> None:
    class _Tts:
        def __init__(self, *_args: Any) -> None:
            self.synthesizer = types.SimpleNamespace()

    monkeypatch.setattr(main, "_local_xtts_dir", lambda *_a: None)

    assert not hasattr(main._load_coqui_tts(_Tts, _MODEL_ID).synthesizer, "split_into_sentences")


@pytest.mark.parametrize("quote", ['"', "\u201d"], ids=["straight", "curly"])
def test_real_pysbd_stray_quote_is_dropped(quote) -> None:
    pysbd = pytest.importorskip("pysbd")
    segmenter = pysbd.Segmenter(language="en", clean=True)

    chunks = segmenter.segment(f"Douse the fire.{quote}")

    assert main._drop_unspeakable_chunks(chunks) == ["Douse the fire."]


def test_xtts_own_splitter_skips_the_stray_quote(monkeypatch) -> None:
    """Cloned voices reach XTTS's own splitter, which leaves a spaced `»` on its
    own when a sentence over the language's limit wraps just before it."""

    class _Tts:
        def __init__(self, *_args: Any) -> None:
            self.synthesizer = None

    xtts = types.ModuleType("TTS.tts.models.xtts")
    xtts.split_sentence = lambda text, lang, limit=250: [text[:-2], text[-1]]  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "TTS.tts.models.xtts", xtts)
    monkeypatch.setattr(main, "_local_xtts_dir", lambda *_a: None)

    main._load_coqui_tts(_Tts, _MODEL_ID)
    wrapped = xtts.split_sentence
    main._load_coqui_tts(_Tts, _MODEL_ID)

    assert xtts.split_sentence("Éteignez le feu. »", "fr", 273) == ["Éteignez le feu."]
    assert xtts.split_sentence is wrapped, "a reload must not wrap the wrapper"
