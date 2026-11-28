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


def _has(dist: str) -> bool:
    return True


class _Spec:
    def __init__(self, origin):
        self.origin = origin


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
    got = text_split_deps.absent_text_split_modules(_finder({"sudachipy"}), _has)
    assert got == ["sudachipy"]
    assert text_split_deps.absent_text_split_modules(_finder(set()), _has) == []


def test_presence_check_contains_a_finder_that_raises():
    def _fn(name: str):
        raise ValueError("spacy.__spec__ is None")

    assert text_split_deps.absent_text_split_modules(_fn, _has) == list(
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
    monkeypatch.setattr(text_split_deps, "failed_text_split_imports", lambda: [])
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
    monkeypatch.setattr(
        text_split_deps, "failed_text_split_imports", lambda: [("sudachipy", "OSError: DLL load failed")]
    )
    assert text_split_deps.main([]) == 0
    assert text_split_deps.main(["--import"]) == 1
    assert capsys.readouterr().out.split() == ["sudachipy"]


def test_namespace_spec_counts_as_absent():
    # An empty / half-extracted package directory resolves to a namespace spec
    # (origin None): `import` accepts it, but it is not an installed package.
    def _fn(name: str):
        return _Spec(None) if name == "sudachidict_core" else _Spec("/venv/x.py")

    assert text_split_deps.absent_text_split_modules(_fn, _has) == ["sudachidict_core"]


def test_missing_pip_record_counts_as_absent():
    # pip writes RECORD last: a distribution without one was cut off mid-install.
    asked = []

    def _record(dist: str) -> bool:
        asked.append(dist)
        return dist != "SudachiPy"

    got = text_split_deps.absent_text_split_modules(lambda n: _Spec("/venv/x.py"), _record)
    assert got == ["sudachipy"]
    assert "SudachiDict-core" in asked


def test_has_record_reads_the_real_distribution_metadata(monkeypatch):
    class _Dist:
        def __init__(self, text):
            self._text = text

        def read_text(self, name):
            assert name == "RECORD"
            return self._text

    monkeypatch.setattr(text_split_deps.importlib.metadata, "distribution", lambda n: _Dist("a,,"))
    assert text_split_deps._has_record("spacy") is True
    monkeypatch.setattr(text_split_deps.importlib.metadata, "distribution", lambda n: _Dist(None))
    assert text_split_deps._has_record("spacy") is False

    def _gone(n):
        raise text_split_deps.importlib.metadata.PackageNotFoundError(n)

    monkeypatch.setattr(text_split_deps.importlib.metadata, "distribution", _gone)
    assert text_split_deps._has_record("spacy") is False


def test_import_mode_also_runs_the_presence_check_and_explains_on_stderr(monkeypatch, capsys):
    # `import sudachidict_core` succeeds on an empty directory, so --import must
    # ALSO apply the structural check; the reason goes to stderr for the server log.
    monkeypatch.setattr(text_split_deps, "failed_text_split_imports", lambda: [("spacy", "ImportError: boom")])
    monkeypatch.setattr(text_split_deps, "absent_text_split_modules", lambda: ["sudachidict_core"])
    assert text_split_deps.main(["--import"]) == 1
    out = capsys.readouterr()
    assert out.out.split() == ["spacy", "sudachidict_core"]
    assert "spacy: ImportError: boom" in out.err
    assert "sudachidict_core:" in out.err


def test_installed_versions_lists_each_installed_distribution_and_skips_absent_ones():
    # #4961 N5: the repair pins to what is installed; an absent distribution has no
    # version, so it is left out and the installer falls back to the normal step.
    def _fn(dist: str) -> str:
        if dist == "SudachiPy":
            raise text_split_deps.importlib.metadata.PackageNotFoundError(dist)
        return {"spacy": "3.8.14", "SudachiDict-core": "20250515"}[dist]

    assert text_split_deps.installed_text_split_versions(_fn) == [
        ("spacy", "3.8.14"),
        ("SudachiDict-core", "20250515"),
    ]


def test_installed_versions_reads_the_real_metadata_for_an_installed_distribution():
    assert text_split_deps.installed_text_split_versions(lambda d: "1.2.3") == [
        ("spacy", "1.2.3"),
        ("SudachiPy", "1.2.3"),
        ("SudachiDict-core", "1.2.3"),
    ]


def test_versions_flag_prints_pins_and_exits_zero_even_when_something_is_absent(monkeypatch, capsys):
    monkeypatch.setattr(
        text_split_deps, "installed_text_split_versions", lambda: [("spacy", "3.8.14"), ("SudachiPy", "0.6.11")]
    )
    assert text_split_deps.main(["--versions"]) == 0
    assert capsys.readouterr().out.split() == ["spacy==3.8.14", "SudachiPy==0.6.11"]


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
