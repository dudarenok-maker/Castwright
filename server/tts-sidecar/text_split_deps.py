"""Presence / real-import probe for the packages Coqui/XTTS text splitting needs (#4961).

`CoquiEngine._infer_from_latents` (main.py) passes `enable_text_splitting=True`,
which reaches upstream's `get_spacy_lang` — that needs `spacy`, and Japanese
additionally needs `sudachipy` + `sudachidict_core` (#2017 / #2038). A Coqui
install made before 1.15 lacks them, and main.py then falls back to
`enable_text_splitting=False` (truncation / 400-token-assert risk on long lines).

This module is the DETECTION half of the server's boot-time auto-install
(server/src/tts/coqui-extras-autoinstall.ts). It runs as a script in the sidecar
venv BEFORE the sidecar itself is spawned, so it can't use the sidecar's /health.

Two modes, because the sidecar waits behind the boot probe on EVERY start:

- default (boot gate): PRESENCE only, via `importlib.util.find_spec` — about as
  cheap as starting bare python. `import spacy` alone costs ~14 s on a loaded box.
- `--import` (post-install verification, run once after the installer, and on a
  boot that follows a failed check): a REAL import PLUS the presence check, so a
  package that is present but unimportable (a native extension that fails to load)
  reads as missing too. The reason for each is printed on stderr.

The presence check treats a namespace spec (`origin is None`: an empty or
half-extracted package directory) and a distribution with no pip RECORD as absent,
since pip writes RECORD last (#4961 N2).

- `--versions` (the marker-driven repair, #4961 N5): prints `<distribution>==<version>`
  for each text-split distribution that has installed metadata, nothing for an absent
  one, and always exits 0. The installer pins its repair to those versions so it can
  never re-resolve the dependency closure (numpy, setuptools, ...) under Coqui.

Exit code 0 = nothing missing; 1 = at least one missing (names on stdout, one per
line). Stdlib-only so it runs in any venv state.
"""

from __future__ import annotations

import importlib
import importlib.metadata
import importlib.util
import sys
from typing import Callable, List, Optional, Sequence, Tuple

# Import names, not pip names (`sudachidict-core` imports as `sudachidict_core`).
REQUIRED_TEXT_SPLIT_MODULES = ("spacy", "sudachipy", "sudachidict_core")

# The pip distribution behind each import name. pip writes a wheel's files first
# and its RECORD last, so a distribution with no RECORD is an install that was cut
# off mid-extraction (#4961 N2).
TEXT_SPLIT_DISTRIBUTIONS = {
    "spacy": "spacy",
    "sudachipy": "SudachiPy",
    "sudachidict_core": "SudachiDict-core",
}

_NO_ORIGIN_ATTR = object()


def _has_record(dist_name: str) -> bool:
    try:
        return importlib.metadata.distribution(dist_name).read_text("RECORD") is not None
    except Exception:  # PackageNotFoundError, or unreadable metadata
        return False


def absent_text_split_modules(
    find_fn: Callable[[str], object] = importlib.util.find_spec,
    record_fn: Callable[[str], bool] = _has_record,
) -> List[str]:
    """Names of REQUIRED_TEXT_SPLIT_MODULES that are not (fully) installed, with no import.

    Absent means: no spec; OR a namespace spec (`origin is None` — an empty or
    half-extracted package directory, which `import` happily accepts); OR no pip
    RECORD for its distribution (an install cut off before pip finished it).
    """
    absent: List[str] = []
    for name in REQUIRED_TEXT_SPLIT_MODULES:
        try:
            spec = find_fn(name)
            if spec is None or getattr(spec, "origin", _NO_ORIGIN_ATTR) is None:
                absent.append(name)
            elif not record_fn(TEXT_SPLIT_DISTRIBUTIONS[name]):
                absent.append(name)
        except Exception:  # e.g. a corrupt sys.modules / spec entry
            absent.append(name)
    return absent


def installed_text_split_versions(
    version_fn: Callable[[str], str] = importlib.metadata.version,
) -> List[Tuple[str, str]]:
    """(distribution, version) for each TEXT_SPLIT_DISTRIBUTIONS entry with installed metadata.

    A distribution with no metadata at all is left out: the installer then falls back
    to the normal extras step for it (#4961 N5). A dist-info with no RECORD still has
    a version, which is exactly the half-installed state the repair exists for.
    """
    found: List[Tuple[str, str]] = []
    for dist in TEXT_SPLIT_DISTRIBUTIONS.values():
        try:
            version = version_fn(dist)
        except Exception:  # PackageNotFoundError, or unreadable metadata
            continue
        if version:
            found.append((dist, version))
    return found


def failed_text_split_imports(
    import_fn: Callable[[str], object] = importlib.import_module,
) -> List[Tuple[str, str]]:
    """(name, "ExcType: message") for each REQUIRED_TEXT_SPLIT_MODULES that fails a real import."""
    failed: List[Tuple[str, str]] = []
    for name in REQUIRED_TEXT_SPLIT_MODULES:
        try:
            import_fn(name)
        except Exception as e:  # ImportError, or a broken native extension
            failed.append((name, f"{type(e).__name__}: {e}"))
    return failed


def missing_text_split_modules(
    import_fn: Callable[[str], object] = importlib.import_module,
) -> List[str]:
    """Names of REQUIRED_TEXT_SPLIT_MODULES that fail a real import."""
    return [name for name, _ in failed_text_split_imports(import_fn)]


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    if "--versions" in args:
        for dist, version in installed_text_split_versions():
            print(f"{dist}=={version}")
        return 0
    if "--import" in args:
        # Real import AND the structural presence check: `import` accepts an empty
        # package directory, so neither alone proves the install is whole.
        detail = dict(failed_text_split_imports())
        absent = set(absent_text_split_modules())
        names = [n for n in REQUIRED_TEXT_SPLIT_MODULES if n in detail or n in absent]
        for name in names:
            print(name)
            print(f"{name}: {detail.get(name, 'not fully installed (empty package directory or no pip RECORD)')}", file=sys.stderr)
        return 1 if names else 0
    missing = absent_text_split_modules()
    for name in missing:
        print(name)
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
