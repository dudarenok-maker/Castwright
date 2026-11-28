"""#4961 — the probe the server runs before spawning the sidecar to decide
whether a pre-1.15 Coqui install needs the text-splitting packages. Default mode
is a cheap presence check (it gates EVERY boot); `--import` is the full real-import
verification the server runs once, after an install."""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

SIDECAR_ROOT = Path(__file__).resolve().parent.parent
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

import text_split_deps  # noqa: E402


def _importer(broken: set):
    def _fn(name: str):
        if name in broken:
            raise ImportError(f"No module named {name!r}")
        return object()

    return _fn


def _finder(absent: set):
    def _fn(name: str):
        return None if name in absent else object()

    return _fn


def test_all_importable_reports_nothing_missing():
    assert text_split_deps.missing_text_split_modules(_importer(set())) == []


def test_reports_each_missing_module_by_import_name():
    got = text_split_deps.missing_text_split_modules(_importer({"spacy", "sudachidict_core"}))
    assert got == ["spacy", "sudachidict_core"]


def test_present_but_unimportable_counts_as_missing():
    # A half-installed package (native extension fails to load) raises something
    # other than ImportError — it must still read as missing, not crash the probe.
    def _fn(name: str):
        if name == "sudachipy":
            raise OSError("DLL load failed")
        return object()

    assert text_split_deps.missing_text_split_modules(_fn) == ["sudachipy"]


def test_required_set_covers_spacy_and_sudachi():
    # The #2017 (spacy) + #2038 (SudachiPy + dict) packages the installer's third step adds.
    assert set(text_split_deps.REQUIRED_TEXT_SPLIT_MODULES) == {
        "spacy",
        "sudachipy",
        "sudachidict_core",
    }


def test_presence_check_reports_absent_modules_without_importing():
    got = text_split_deps.absent_text_split_modules(_finder({"sudachipy"}))
    assert got == ["sudachipy"]
    assert text_split_deps.absent_text_split_modules(_finder(set())) == []


def test_presence_check_contains_a_finder_that_raises():
    def _fn(name: str):
        raise ValueError("spacy.__spec__ is None")

    assert text_split_deps.absent_text_split_modules(_fn) == list(
        text_split_deps.REQUIRED_TEXT_SPLIT_MODULES
    )


def test_default_mode_never_imports_the_packages(monkeypatch):
    # The boot gate must be cheap: default mode uses find_spec only, never an import.
    def _boom(name: str):
        raise AssertionError(f"default mode imported {name}")

    monkeypatch.setattr(text_split_deps.importlib, "import_module", _boom)
    monkeypatch.setattr(text_split_deps, "absent_text_split_modules", lambda: [])
    assert text_split_deps.main([]) == 0


def test_main_exit_zero_and_silent_when_nothing_is_missing(monkeypatch, capsys):
    monkeypatch.setattr(text_split_deps, "absent_text_split_modules", lambda: [])
    monkeypatch.setattr(text_split_deps, "missing_text_split_modules", lambda: [])
    assert text_split_deps.main([]) == 0
    assert text_split_deps.main(["--import"]) == 0
    assert capsys.readouterr().out == ""


def test_main_exit_one_and_names_on_stdout_when_something_is_missing(monkeypatch, capsys):
    monkeypatch.setattr(text_split_deps, "absent_text_split_modules", lambda: ["spacy"])
    assert text_split_deps.main([]) == 1
    assert capsys.readouterr().out.split() == ["spacy"]


def test_import_flag_selects_the_real_import_check(monkeypatch, capsys):
    # present (find_spec passes) but unimportable: only --import catches it.
    monkeypatch.setattr(text_split_deps, "absent_text_split_modules", lambda: [])
    monkeypatch.setattr(text_split_deps, "missing_text_split_modules", lambda: ["sudachipy"])
    assert text_split_deps.main([]) == 0
    assert text_split_deps.main(["--import"]) == 1
    assert capsys.readouterr().out.split() == ["sudachipy"]


def _run_script(block: str, *argv: str):
    path = str(SIDECAR_ROOT / "text_split_deps.py")
    code = (
        "import sys, runpy\n"
        f"{block}\n"
        f"sys.argv = [{path!r}, *{list(argv)!r}]\n"
        f"runpy.run_path({path!r}, run_name='__main__')\n"
    )
    return subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)


def test_script_exit_code_and_stdout_when_a_module_is_missing():
    # Run the real script with spacy blocked (None in sys.modules => find_spec/import
    # both report it absent): exit 1, name on stdout, in both modes.
    for argv in ((), ("--import",)):
        res = _run_script("sys.modules['spacy'] = None", *argv)
        assert res.returncode == 1, argv
        assert "spacy" in res.stdout.split(), argv
