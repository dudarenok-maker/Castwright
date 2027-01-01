"""Local TTS sidecar — speaks the protocol the Node backend's
SidecarTtsProvider expects.

Wire format:
  POST /synthesize  body: { engine, model, voice, text }
                    response: 16-bit signed LE mono PCM bytes,
                              X-Sample-Rate header, content-type audio/L16.
  GET  /health      response: { ok, engines: ['coqui', ...] }

Engines plug in by subclassing `Engine` and registering in ENGINES. Coqui
XTTS v2 is lazy-loaded on first call (a few GB of VRAM, ~30 s init — the
in-app Load/Stop pill controls its lifetime so it can be evicted to free
VRAM for the analyzer). Kokoro v1 is eagerly loaded at startup (~300 MB
ONNX + ~30 MB voices, ~1 s init; small enough to be permanently resident
alongside the analyzer).

License note: Coqui XTTS v2 ships under the Coqui Public Model License (CPML),
which restricts commercial use. This project is local-only / personal use, so
that's fine. Read the license before redistributing audio you generate.
"""

from __future__ import annotations

import asyncio
import contextlib
import ctypes
import ctypes.util
import functools
import glob
import gc
import hashlib
import importlib.metadata
import io
import json
import logging
import math
import os
import re
import shutil
import sys
import sysconfig
import tempfile
import threading
import time
import uuid
import wave
from collections import deque
from contextlib import asynccontextmanager, contextmanager, nullcontext, redirect_stdout
from pathlib import Path
from typing import Any, Callable, NamedTuple, NoReturn, Optional

import numpy as np
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse

from warning_filters import configure_warning_filters

# Silence the benign-but-scary warnings the Qwen install + first model load
# emit on a clean Windows box (HF Hub symlink warning, SoX-not-found probe,
# transformers flash-attn banner) before anything heavy loads. See
# warning_filters.py for the per-warning rationale.
configure_warning_filters()

# issue #1024 — defeat CUDA caching-allocator fragmentation from repeated heavy
# model load/free (e.g. a full-library variant re-mint that loads/frees the
# 1.7B-Base many times). `expandable_segments` lets the allocator grow/shrink a
# segment instead of fragmenting the reserved pool, so `empty_cache()` can
# actually return memory. Must be set BEFORE torch initialises CUDA (torch reads
# it at the first CUDA call, long after this import). `setdefault` so an operator
# override wins. On a platform/torch build without expandable_segments support
# torch ignores it with a warning — harmless. Validate the effect on the 8 GB box.
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

# side-11 — bound the oneDNN primitive cache, the variable-input-shape host
# committed-RAM leak (issue #399). The Code2Wav codec runs on CPU (the Qwen
# forward is on CUDA — see _apply_torch_perf_flags): every distinct input shape
# JIT-compiles a fresh conv kernel + scratchpad, and oneDNN caches one entry PER
# SHAPE (default capacity 1024, never evicted by gc/empty_cache) — the monotonic
# committed climb the process-recycle (plans 143/158) exists to contain. Capping
# the cache keeps MKLDNN fully enabled — identical kernels, identical audio;
# this is NOT the rejected SIDECAR_DISABLE_MKLDNN (plan 153) — it only stops the
# per-shape hoarding. Isolated A/B on this stack (torch 2.11.0+cu128,
# 2026-07-06): committed growth +592 MB → +59 MB over 120 variable-shape conv
# iters, per-iter wall time unchanged (54 ms → 55 ms). 64 keeps a batch's hot
# chunked_decode shapes (fixed 300-code chunks) cached across the run. oneDNN
# reads the env once at library init — must be set before the first CPU conv;
# `setdefault` so an operator override (server/.env) wins.
os.environ.setdefault("ONEDNN_PRIMITIVE_CACHE_CAPACITY", "64")

# #6319 -- torch 2.14 on Linux sends some matmuls (torch/_native, e.g.
# bmm_outer_product) through Triton kernels that compile C at run time, so
# without a C compiler (our Docker image, many desktops) every Qwen generation
# fails with "Failed to find C compiler". torch reads this once, at
# `import torch`; `setdefault` so an operator override wins.
os.environ.setdefault("TORCH_DISABLE_NATIVE_JIT", "1")

# Exposed as module constants so the logging-format regression test can
# assert on the intended format directly, instead of fishing the formatter
# off `logging.getLogger().handlers[0]` — pytest's caplog plugin installs
# its own root handler before `main` is imported, so basicConfig becomes a
# no-op and the handler-0 fishing approach reads pytest's formatter
# instead of ours.
LOG_FORMAT = "%(asctime)s.%(msecs)03d [sidecar] %(message)s"
LOG_DATEFMT = "%Y-%m-%d %H:%M:%S"

# Sidecar /health protocol version. The Node server reads this at startup to
# decide whether an already-listening sidecar is the CURRENT build before it
# reuses it (spawn-sidecar.ts). A stale process (running an older main.py)
# either omits this field entirely or reports a lower number — the server then
# replaces it instead of silently trusting it. BUMP this whenever a /health or
# wire-protocol change makes an older sidecar incompatible with the current
# server. (Plan 135 / side-8 — stale-sidecar incident 2026-05-29.)
SIDECAR_PROTOCOL_VERSION = 1

# fs-1 — informational app version, surfaced in /health for the Node /api/info.
# Rewritten in lockstep with the package.jsons by scripts/bump-version.mjs. A
# fresh clone / older sidecar without version.py falls back to "0.0.0".
try:
    from version import __version__ as __sidecar_version__
except Exception:  # pragma: no cover - version.py always ships in a release
    __sidecar_version__ = "0.0.0"

logging.basicConfig(
    level=logging.INFO,
    format=LOG_FORMAT,
    datefmt=LOG_DATEFMT,
)
log = logging.getLogger("sidecar")
# huggingface_hub 1.x uses httpx, which logs every web request at INFO (#1228).
logging.getLogger("httpx").setLevel(logging.WARNING)

# #4054 — exit with the Node server that spawned us and log its exit code.
# No-op unless the server passed SIDECAR_PARENT_PID. See parent_watch.py.
import parent_watch  # noqa: E402

parent_watch.start_parent_watch()

# #1228 — called before every Coqui import. See coqui_compat.py.
from coqui_compat import prepare_coqui_import  # noqa: E402


def _measure_nvidia_dll_provenance(onnxruntime) -> Optional[tuple]:
    """Best-effort: of the DLLs `preload_dlls()` was asked to find, how many
    actually exist under `<site-packages>/nvidia/<pkg>/bin` -- the directory
    `extraRuntimeSteps` (install-ort.mjs) installs into. `preload_dlls()`
    itself only reports on-load *failure*, never *where* a DLL that loaded
    came from, so a clean capture alone cannot distinguish "loaded from
    nvidia/" from "resolved off PATH via a system CUDA toolkit or torch"
    (pass-4 review finding P2, PR #2617). Uses onnxruntime's own (private)
    `_get_nvidia_dll_paths` to build the expected path list -- the same
    helper `preload_dlls()` itself calls -- so this stays in lockstep with
    whatever DLL set the installed onnxruntime build actually wants.

    Returns `(found, total)`, or `None` when the running onnxruntime build
    doesn't expose what this needs (an older build, or a test double) --
    callers must not assume nvidia/ provenance in that case either.
    """
    get_paths = getattr(onnxruntime, "_get_nvidia_dll_paths", None)
    ort_file = getattr(onnxruntime, "__file__", None)
    if get_paths is None or not ort_file:
        return None
    try:
        site_packages = os.path.dirname(os.path.dirname(os.path.abspath(ort_file)))
        dll_paths = get_paths(sys.platform == "win32")
        found = sum(
            1 for p in dll_paths if os.path.isfile(os.path.join(site_packages, *p))
        )
        return found, len(dll_paths)
    except Exception:
        return None


def _optional_dll_load_failures(onnxruntime) -> list[str]:
    """ONNX Runtime 1.32's `preload_dlls()` prints nothing when a cuDNN, cuFFT
    or nvrtc DLL fails to load (it calls them optional). Load those the way it
    does -- the full path under `nvidia/`, then the bare name -- and return a
    "Failed to load" line for each that neither way finds. Empty when this
    build or platform has nothing to check.
    """
    get_paths = getattr(onnxruntime, "_get_nvidia_dll_paths", None)
    ort_file = getattr(onnxruntime, "__file__", None)
    if (
        not getattr(onnxruntime, "cuda_version", None)
        or get_paths is None
        or not ort_file
        or not sys.platform.startswith(("win32", "linux"))
    ):
        return []
    site_packages = os.path.dirname(os.path.dirname(os.path.abspath(ort_file)))
    try:
        dll_paths = get_paths(sys.platform == "win32")
    except Exception:
        return []
    failures = []
    for parts in dll_paths:
        name = parts[-1]
        if not any(kind in name for kind in ("cudnn", "cufft", "nvrtc")):
            continue
        full = os.path.join(site_packages, *parts)
        for candidate in [full, name] if os.path.isfile(full) else [name]:
            try:
                ctypes.CDLL(candidate)
                break
            except OSError as e:
                error = e
        else:
            failures.append(f"Failed to load {name}: {error}")
    return failures


def _add_nvidia_dll_dirs_to_path() -> list[str]:
    """Castwright#2752-followup / register row A28 (discharged 2026-08-31 on-box run):
    `onnxruntime.preload_dlls()` (below) only preloads the FIXED set of DLLs
    onnxruntime itself links against (cublas/cublasLt/cufft/cudart plus the
    single `cudnn64_9.dll` entry point) -- it does NOT cover cuDNN 9's own
    "engine" plugin DLLs (`cudnn_engines_tensor_ir64_9.dll`,
    `cudnn_engines_precompiled64_9.dll`, etc.), which cuDNN itself dlopens
    lazily, on demand, the FIRST time a real kernel (e.g. a Conv op) is
    actually built -- long after `preload_dlls()` has already run and
    returned. Confirmed on real hardware: even with `preload_dlls()` reporting
    a clean load and a real `InferenceSession` correctly reporting
    `CUDAExecutionProvider` in `get_providers()`, the first real Kokoro
    `create()` call still raised `CUDNN_STATUS_SUBLIBRARY_LOADING_FAILED` /
    "Could not locate cudnn_engines_tensor_ir64_9.dll" and onnxruntime silently
    retried the failing node on CPU -- so `_cuda_selftest_or_warn` above still
    reported CUDA as "landed" (session-construction-level) even though actual
    inference was silently falling back per-node.

    `os.add_dll_directory()` (what `preload_dlls()` itself uses internally)
    does NOT fix this -- confirmed on the same box: cuDNN's own lazy loader
    does not honour `AddDllDirectory`-registered search paths, only the
    process `PATH` environment variable. Prepending every `nvidia/<pkg>/bin`
    directory to `PATH` (not just calling `add_dll_directory` on them) is the
    one mechanism that lets a LATER, lazy `LoadLibrary` call from inside
    cuDNN itself find these engine DLLs. `PATH` is a process-wide env var, so
    doing this once at startup (before anything is loaded, same ordering
    constraint `_preload_ort_cuda_dlls` documents) covers every later lazy
    load for the rest of the process lifetime -- unlike `add_dll_directory`,
    there is no "only during this one call" scoping to worry about here.

    Pure discovery + a single `os.environ` mutation; never raises (a missing
    onnxruntime, or a site-packages layout with no `nvidia/` directory at all,
    just returns an empty list -- the CPU/AMD/Apple case where this is a
    harmless no-op). Returns the list of directories actually prepended, for
    logging/testing.
    """
    try:
        import onnxruntime  # type: ignore
    except Exception:
        return []
    try:
        site_packages = os.path.dirname(os.path.dirname(os.path.abspath(onnxruntime.__file__)))
    except Exception:
        return []
    nvidia_root = os.path.join(site_packages, "nvidia")
    if not os.path.isdir(nvidia_root):
        return []
    current_path = os.environ.get("PATH", "")
    try:
        pkg_names = sorted(os.listdir(nvidia_root))
    except OSError as e:
        # `nvidia_root` passed `os.path.isdir` a few lines above, so reaching
        # this `except` means the directory EXISTS and could not be read (a
        # tightened ACL, a transient I/O error on a redirected profile) --
        # a genuine failure of this mechanism, not one of the healthy no-op
        # reasons (`onnxruntime` not importable, no `nvidia/` dir at all).
        # Silently returning the same `[]` as those healthy cases would be
        # byte-identical to them -- the one condition where this mechanism
        # actually failed would be the one condition nothing reports, exactly
        # the silent-CPU-fallback bug this function exists to close (same
        # reasoning as the PATH-write failure below).
        log.warning(
            "[ort-preload] failed to list %s (%s) -- cuDNN's lazily-dlopened "
            "engine DLLs may not be found; the CUDA execution provider may "
            "silently fall back to CPU.",
            nvidia_root,
            e,
        )
        return []
    candidates = []
    for pkg_name in pkg_names:
        bin_dir = os.path.join(nvidia_root, pkg_name, "bin")
        if not os.path.isdir(bin_dir):
            continue
        candidates.append(bin_dir)
        # #6319: the CUDA 13 packages share one `nvidia/cu<digits>` folder and
        # keep their DLLs one level down, in `bin/<arch>`.
        if re.fullmatch(r"cu\d+", pkg_name):
            try:
                arch_dirs = [os.path.join(bin_dir, a) for a in sorted(os.listdir(bin_dir))]
            except OSError as e:
                log.warning("[ort-preload] failed to list %s (%s)", bin_dir, e)
                continue
            candidates.extend(d for d in arch_dirs if os.path.isdir(d))
    if not candidates:
        return []
    # Idempotence (found via a real regression, not speculatively): the docstring's
    # "once at lifespan startup" is a PRODUCTION assumption -- a test harness that
    # spins up the FastAPI app's lifespan repeatedly in one process (many sidecar
    # tests do, via TestClient) calls this every time. Without a guard, PATH grows
    # by the same handful of directories on every call, unbounded across a whole
    # pytest session, until Windows' 32767-character env var ceiling raises
    # `ValueError: the environment variable is longer than 32767 characters` --
    # observed for real running this repo's own sidecar test suite.
    #
    # This checks the PATH *prefix*, not membership anywhere in PATH: a
    # membership-only check (an earlier version of this guard) cannot tell a
    # genuine repeat call by this exact function -- `candidates`, in this
    # order, already sitting at the very front of PATH -- from a same- or
    # differently-spelled entry for one of these directories sitting further
    # BACK in PATH (a system CUDA toolkit install, say). Skipping in the
    # latter case would silently defeat the "ahead of torch" ordering
    # guarantee `install-ort.mjs` depends on: the pre-existing late entry
    # would still win dll-search-order precedence. Prepending `candidates`
    # again in that case produces a harmless duplicate further back in the
    # string -- an accepted tradeoff of this design, not documented elsewhere
    # -- but guarantees this call's copy is the one a bare-name load resolves to.
    joined_candidates = os.pathsep.join(candidates)
    if current_path == joined_candidates or current_path.startswith(
        joined_candidates + os.pathsep
    ):
        return []
    added = candidates
    # An empty pre-existing PATH must not gain a trailing separator: Windows
    # treats an empty PATH *entry* (not an empty PATH itself) as the current
    # directory in its DLL search order, so `"<dirs>;" ` (current_path == "")
    # would silently add CWD to the search path used by every later lazy
    # LoadLibrary call this function exists to serve.
    new_path = os.pathsep.join(added) if not current_path else (
        os.pathsep.join(added) + os.pathsep + current_path
    )
    try:
        os.environ["PATH"] = new_path
    except Exception as e:
        # Genuinely never raises, matching this function's docstring — e.g. a
        # PATH already near Windows' 32767-char ceiling raises ValueError
        # here, which a bare `except OSError` does not catch. This function
        # is called from the FIRST, unguarded lifespan startup handler
        # (`_startup_ort_cuda_preload`) — a raise here would abort sidecar
        # boot entirely instead of degrading to the documented harmless no-op.
        #
        # Pass-2 review finding: degrading here must not also mean degrading
        # SILENTLY. The caller's `if added:` gate (`_startup_ort_cuda_preload`)
        # only logs on a truthy return, so an unlogged `[]` here is
        # byte-identical to every OTHER reason this function returns `[]` (no
        # `nvidia/` directory, nothing new to add, onnxruntime not
        # importable) — the one condition where this mechanism actually
        # failed would be the one condition nothing reports, silently
        # reopening the exact A28 bug this function exists to close.
        log.warning(
            "[ort-preload] failed to write PATH with %d nvidia/<pkg>/bin director%s (%s) -- "
            "cuDNN's lazily-dlopened engine DLLs may not be found; the CUDA execution "
            "provider may silently fall back to CPU.",
            len(added),
            "y" if len(added) == 1 else "ies",
            e,
        )
        return []
    return added


def _preload_ort_cuda_dlls() -> str:
    """#2600 (review finding 1, PR #2617): installing `nvidia-cudnn-cu13` (see
    install-ort.mjs's `extraRuntimeSteps`) lands the cuDNN DLLs on disk but does
    NOT make them findable — on Windows, `<venv>/Lib/site-packages/nvidia/cudnn/bin`
    is never added to the process DLL search path by anything in the
    onnxruntime-gpu wheel (`_ld_preload.py` is empty/manylinux-only,
    `_pybind_state.py`'s Windows branch only checks `vcruntime140_1.dll`, and the
    installed package has zero `add_dll_directory` calls). The one mechanism
    onnxruntime ships that reaches those directories is its own opt-in
    `onnxruntime.preload_dlls()` — its docstring names the only alternative
    (`import torch` before `import onnxruntime`), which this file deliberately
    does NOT do (every `import torch` here is lazy, inside an engine method).

    Called once, from the `_lifespan` startup sequence, before anything in this
    process constructs an onnxruntime `InferenceSession` (Kokoro's CUDA session
    included, preloaded further down the same sequence) — calling it only after
    a failed CUDA-EP load would be too late (Windows caches the failed
    LoadLibrary for the process lifetime). NOT at raw module-import time (pass 2
    review finding N5, PR #2617): ~45 sidecar test modules `import main` at
    module scope, and this call is neither free nor relevant to most of them.

    `directory=""` (pass 2 review finding N1, PR #2617): the default
    (`directory=None`) makes `preload_dlls()` prefer `<torch>/lib` whenever the
    installed torch's CUDA major matches onnxruntime's — read from onnxruntime's
    own `preload_dlls()` source (`onnxruntime/__init__.py`) in the live sidecar
    venv: when `directory` is truthy it joins ONLY THE BASENAME of each DLL's
    relative path under that directory, discarding the `nvidia/<pkg>/bin/`
    components entirely — so what `extraRuntimeSteps` installs under
    `site-packages/nvidia/...` is never even looked at; on this box that path
    resolved 11 of 12 DLLs from `<torch>/lib` and 0 from `nvidia/`, which is the
    same "torch/lib, not the installed cuDNN" shape register row A28 (now
    discharged) had recorded as not fixing the bug. Passing `directory=""` (falsy, but not
    `None`) skips the `torch/lib` branch and, per the same source, joins the
    FULL relative path under site-packages instead — i.e. it looks under
    `nvidia/<pkg>/bin/` exactly where `extraRuntimeSteps` installs.

    Guarded end to end: an onnxruntime build without the `preload_dlls` symbol
    (older release, or a non-GPU wheel that never needed it) degrades to a
    logged no-op rather than crashing the sidecar, and `preload_dlls()` itself
    raising (e.g. the `[cuda]`-extra packages absent) is caught rather than
    propagated — the CUDA execution provider silently falling back to CPU is
    the pre-existing failure mode either way, and this function's whole job is
    to make that outcome LOUD instead of silent, never to guarantee GPU use.

    `preload_dlls()` itself never raises on a missing/failed DLL load — it only
    `print()`s a "Failed to load ..." line per DLL and returns `None` either way
    (pass 2 review finding N2, PR #2617: importing `main` against the live venv
    showed zero of twelve DLLs loading, eleven printed failures, and this
    function nonetheless logging success at INFO). So a raised exception is NOT
    the failure signal here — stdout is captured and inspected instead: any
    "Failed to load" line means the CUDA execution provider may still silently
    fall back to CPU, which is logged as a WARNING, not an INFO line, and
    reflected in the returned status.

    Pass-4 review finding P4 (PR #2617), residue of N9(c): the "Failed to
    load" / "Skip loading" substrings this guard matches on are onnxruntime's
    OWN prose, not pinned anywhere to `ONNXRUNTIME_GPU_CONSTRAINT` -- a future
    onnxruntime release that rewords its per-DLL failure message would fall
    through every branch below and report `preloaded` again with nothing
    having loaded, the exact #2600 symptom reopened inside the guard written
    to close it. Both substrings are still in 1.32; re-check this coupling by
    hand whenever that constant (`install-ort.mjs`) is bumped. 1.32 is built for
    CUDA 13 and prints no "Failed to load" line for a cuDNN, cuFFT or nvrtc DLL,
    so `_optional_dll_load_failures` adds those lines.

    Returns a status string for tests; not part of any external contract.
    """
    try:
        import onnxruntime  # type: ignore
    except Exception as e:
        log.info("[ort-preload] onnxruntime not importable yet (%s); skipping DLL preload.", e)
        return "not-importable"
    preload = getattr(onnxruntime, "preload_dlls", None)
    if preload is None:
        log.info(
            "[ort-preload] onnxruntime %s has no preload_dlls() (older build). CUDA "
            "cuDNN/cublas DLLs will only be found if something else in this process "
            "(e.g. an earlier `import torch`) already added them to the DLL search "
            "path -- the CUDA execution provider may silently fall back to CPU.",
            getattr(onnxruntime, "__version__", "?"),
        )
        return "unavailable"
    buf = io.StringIO()
    try:
        with redirect_stdout(buf):
            preload(directory="")
    except Exception as e:
        log.warning(
            "[ort-preload] onnxruntime.preload_dlls() raised (%s) -- the CUDA "
            "execution provider may silently fall back to CPU.",
            e,
        )
        return "failed"
    output = buf.getvalue()
    if "Skip loading" not in output:
        output += "".join(f"{line}\n" for line in _optional_dll_load_failures(onnxruntime))
    for line in output.splitlines():
        if line.strip():
            log.info("[ort-preload] %s", line)
    if "Failed to load" in output:
        log.warning(
            "[ort-preload] onnxruntime.preload_dlls() ran but at least one CUDA/cuDNN "
            "DLL failed to load (see lines above) -- the CUDA execution provider may "
            "silently fall back to CPU."
        )
        return "failed"
    if "Skip loading" in output:
        # Pass 3 review finding N9(b): `directory=""` does not defeat this
        # branch -- it is gated on `"torch" in sys.modules`, never on
        # `directory`. If it ever fires here, preload_dlls() looked at
        # nothing at all and torch's own bundled DLLs are what the CUDA
        # execution provider will find -- the exact "torch/lib, not the
        # installed cuDNN" shape register row A28 (now discharged) had
        # recorded as NOT fixing the bug. That is a distinct, worse outcome
        # than a genuine preload and must not be folded into "preloaded".
        log.warning(
            "[ort-preload] onnxruntime.preload_dlls() skipped its own DLL search because "
            "torch was already imported (see lines above) -- it fell back to torch's "
            "bundled CUDA/cuDNN DLLs instead of the ones this installer places under "
            "nvidia/<pkg>/bin, which register row A28 (discharged) had recorded as not fixing "
            "the CUDA-fallback bug."
        )
        return "torch-skip"
    if not output and not getattr(onnxruntime, "cuda_version", ""):
        # Pass 3 review finding N9(a): a CPU/AMD/Apple-profile `onnxruntime`
        # build has no `cuda_version` and preload_dlls() returns immediately
        # having done nothing and printed nothing -- indistinguishable from a
        # genuine no-op success unless this is checked explicitly. This is
        # the live-today case: every non-NVIDIA install hits it on every
        # start.
        log.info(
            "[ort-preload] onnxruntime.preload_dlls() ran but this onnxruntime build has "
            "no CUDA support (cuda_version is empty) -- there was nothing to preload; the "
            "CUDA execution provider is not available on this install regardless."
        )
        return "no-cuda-build"
    # Pass 4 review finding P2 (PR #2617): an empty `output` here means every
    # DLL `preload_dlls()` tried is loadable *from somewhere* -- it does NOT
    # mean it came from `nvidia/<pkg>/bin` (where `extraRuntimeSteps` in
    # install-ort.mjs installs). `preload_dlls()` has a second loop that
    # retries, by bare filename, any DLL it didn't find at its full
    # `nvidia/<pkg>/bin` path -- the Windows loader then resolves that name
    # off the default search path (PATH), which can hand back a system CUDA
    # toolkit's or torch's own bundled copy instead, and prints nothing
    # either way. So provenance has to be measured, not assumed from a clean
    # capture.
    provenance = _measure_nvidia_dll_provenance(onnxruntime)
    if provenance is None:
        log.info(
            "[ort-preload] onnxruntime.preload_dlls() loaded the CUDA/cudnn/cublas/cufft "
            "DLLs from somewhere loadable -- this onnxruntime build does not expose enough "
            "to confirm whether they came from nvidia/<pkg>/bin or resolved off PATH instead."
        )
    else:
        found, total = provenance
        if found == total:
            log.info(
                "[ort-preload] onnxruntime.preload_dlls() loaded the CUDA/cudnn/cublas/cufft "
                "DLLs; all %d expected files were found under nvidia/<pkg>/bin.",
                total,
            )
        else:
            log.warning(
                "[ort-preload] onnxruntime.preload_dlls() loaded the CUDA/cudnn/cublas/cufft "
                "DLLs, but only %d of %d expected files were found under nvidia/<pkg>/bin -- "
                "the rest resolved via preload_dlls()'s bare-name PATH fallback (e.g. a "
                "system CUDA toolkit or torch's own bundled DLLs), not the installer's own "
                "runtime -- see discharged register row A28's Named assumption.",
                found,
                total,
            )
    return "preloaded"


async def _startup_ort_cuda_preload() -> None:
    """Lifespan wrapper around `_preload_ort_cuda_dlls` — same async-wrapper
    shape `_startup_cuda_env_shadow_check` uses around its own sync helper,
    further down this module.

    `_add_nvidia_dll_dirs_to_path()` runs FIRST, and unconditionally (it is a
    superset fix -- prepending `PATH` never hurts a CPU/AMD/Apple install
    where `nvidia/` doesn't exist, and `_preload_ort_cuda_dlls()`'s own
    `preload_dlls()` call benefits too, since its bare-name PATH fallback loop
    can now also find these directories, not just cuDNN's later lazy
    engine-DLL loads)."""
    added = _add_nvidia_dll_dirs_to_path()
    if added:
        log.info("[ort-preload] added %d nvidia/<pkg>/bin dir(s) to PATH: %s", len(added), added)
    _preload_ort_cuda_dlls()


def error_response(e: Exception, log, status: int = 500):
    """Log the full traceback server-side and return a GENERIC error body.

    The response references the exception object zero times — no stringified
    exception, repr, type name or args ever reaches the client (CodeQL
    py/stack-trace-exposure). The reason lives only in the server log.
    """
    log.exception("request failed")
    return JSONResponse({"status": "error", "error": "Internal error."}, status_code=status)


class _DropSubstringLogFilter(logging.Filter):
    """Drop log records whose rendered message contains ``needle``.

    Used to silence ONE benign third-party line during Qwen model load without
    raising the level of (and thus muting real warnings from) the qwen_tts /
    transformers loggers. Backlog item side-5."""

    def __init__(self, needle: str) -> None:
        super().__init__()
        self._needle = needle

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            return self._needle not in record.getMessage()
        except Exception:
            return True


@contextmanager
def _suppress_code_predictor_log():
    """Temporarily drop the benign qwen_tts load line::

        code_predictor_config is None. Initializing code_predictor model with
        default values

    It originates in ``Qwen3TTSTalkerConfig.__init__`` (the installed qwen_tts
    package) at ``from_pretrained`` — HuggingFace config-defaulting at load,
    NOT a per-sentence recompute, so it's noise that reads as alarming (it drew
    the eye during both the plan-108 OOM and the design-timeout debugging). The
    filter attaches to the ROOT handlers (child-logger records propagate there)
    and is removed in ``finally`` so nothing leaks past the load. side-5."""
    flt = _DropSubstringLogFilter("code_predictor_config is None")
    handlers = list(logging.getLogger().handlers)
    for h in handlers:
        h.addFilter(flt)
    try:
        yield
    finally:
        for h in handlers:
            h.removeFilter(flt)


def _apply_torch_perf_flags(torch: Any) -> None:
    """Enable TF32 + high fp32-matmul precision once, idempotently, right
    after torch is imported in a load path.

    Scope note: these flags only affect *fp32* matmuls, so they help Coqui's
    fp32 residual ops but barely touch Qwen, which loads in bfloat16 (see
    `_load_qwen_model`). They are NOT a fix for the dispatch-bound Qwen RTF
    floor — that would need CUDA graphs, which are blocked by Qwen's
    DynamicCache (see docs/tts-performance.md). cudnn.benchmark is
    deliberately left OFF: audiobook input lengths vary wildly, so its
    per-shape autotune re-fires on every new shape and can regress first-hit
    latency. Best-effort — any attribute drift across torch versions is
    swallowed so a model load never fails over a perf knob."""
    try:
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
        torch.set_float32_matmul_precision("high")
        # side-11 probe: optionally disable MKLDNN. The variable-input-shape host
        # leak (committed-private climbs unbounded on variable-length generation,
        # flat on fixed shapes; CUDA flat — pytorch/pytorch #32596) is suspected to
        # be a per-shape CPU MKLDNN workspace (speech_tokenizer / Code2Wav decode
        # run on CPU even though the Qwen forward is on cuda). Disabling MKLDNN
        # kills that workspace at a small CPU-op cost. Default OFF (opt-in) — flip
        # via SIDECAR_DISABLE_MKLDNN once a live A/B proves the slope flattens.
        # Read here (a shared post-import hook) so the env knob applies whichever
        # engine triggers the load. CPU-only flag: a no-op if the leak is on the
        # CUDA allocator side. Inside the same try so attr drift is swallowed.
        if _disable_mkldnn():
            torch.backends.mkldnn.enabled = False
            log.info("torch.backends.mkldnn.enabled = False (SIDECAR_DISABLE_MKLDNN).")
    except Exception as e:  # pragma: no cover - defensive against API drift
        log.warning("Could not apply torch perf flags (%s) — continuing.", e)


def _atomic_torch_save(torch: Any, obj: Any, pt_path: str) -> None:
    """Write a torch object to pt_path atomically: temp sibling + os.replace,
    matching _load_voice_prompt_17b's persist (#1804 — no corruption window).
    `torch` is passed in (not imported at module scope) — see
    _apply_torch_perf_flags above for the same pattern in this file.

    Temp-name shape mirrors _load_voice_prompt_17b exactly (basename-prefixed,
    `.tmp`-suffixed) rather than a bare dot-prefixed mkstemp name: real
    torch's PyTorchFileWriter rejects a dot-leading, extension-less filename
    on Windows ("invalid file name") — only caught by the GPU-backed
    regression tests here since the sidecar unit fixtures stub torch.save."""
    d = os.path.dirname(pt_path)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=f"{os.path.basename(pt_path)}.", suffix=".tmp")
    os.close(fd)
    try:
        torch.save(obj, tmp)
        os.replace(tmp, pt_path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


_QWEN_PROMPT_IMPORT_WARNED: set = set()


def _load_qwen_voice_pt(torch: Any, pt_path: str) -> Any:
    """Read a Qwen voice .pt as data only (#428): the safe loader plus the one
    class a voice holds, so a file cannot run code. `add_safe_globals`, not the
    `safe_globals` context manager, which changes shared state on exit while
    another thread may be loading.

    map_location="cpu": the .pt tags its tensors with the card it was written
    on, which may not be visible now (#6414). Not the engine's device: that is
    still "auto" on a cold start, or may pin an absent card. Every consumer
    moves the tensors to its model's device."""
    try:
        from qwen_tts.inference.qwen3_tts_model import VoiceClonePromptItem  # type: ignore
    except ImportError as e:
        # Not registered, so the safe loader refuses a voice, and its error does
        # not say why. Logged once per cause, not per line of a book.
        if str(e) not in _QWEN_PROMPT_IMPORT_WARNED:
            _QWEN_PROMPT_IMPORT_WARNED.add(str(e))
            log.warning("Could not import qwen_tts to read a voice (%s).", e, exc_info=True)
    else:
        torch.serialization.add_safe_globals([VoiceClonePromptItem])
    return torch.load(pt_path, map_location="cpu", weights_only=True)


def _atomic_wav_save(pcm: bytes, sample_rate: int, wav_path: str) -> None:
    """Write mono 16-bit PCM to wav_path atomically: temp sibling + os.replace,
    same shape as `_atomic_torch_save` above (temp-name basename-prefixed,
    `.tmp`-suffixed, in the SAME directory so `os.replace` is a same-filesystem
    rename — no partial-file window for a concurrent reader)."""
    d = os.path.dirname(wav_path)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=f"{os.path.basename(wav_path)}.", suffix=".tmp")
    os.close(fd)
    try:
        with wave.open(tmp, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)  # int16
            wf.setframerate(sample_rate)
            wf.writeframes(pcm)
        os.replace(tmp, wav_path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def _atomic_json_write(text: str, json_path: str) -> None:
    """Write `text` to json_path atomically: temp sibling -> flush -> fsync ->
    `os.replace`. Same three-step shape as `_atomic_torch_save` /
    `_atomic_wav_save` above (same directory, so `os.replace` is a
    same-filesystem rename — atomic on POSIX *and* Windows, which matters
    because this project's primary dev box is Windows), with two deliberate
    differences:

    1. The temp name is DETERMINISTIC (`<target>.tmp`), not a `mkstemp`
       random suffix. A crash between create and replace strands the temp
       file, and the Node-side purge (`purgeCloneArtifacts`) erases a fixed
       path list with no directory sweep — a randomly-named leftover is
       therefore unreachable by it forever, which is precisely the Property 2
       retention hole GATE 1 raised against the two mkstemp helpers above.
       A name derived from the target stays reachable by a fixed-path purge.
       (Those two helpers keep their mkstemp naming here; changing it is the
       purge lane's call, not this one's.) The `.json.tmp` name is also safe
       on Windows — it is neither dot-leading nor extension-less, the shape
       real torch's PyTorchFileWriter rejects.
    2. It `fsync`s before the replace, so a power loss can't leave the
       renamed file with unflushed (zero-filled) contents.

    A same-named leftover from a previous crashed write is simply truncated
    and rewritten, so this never accumulates more than one temp per target."""
    tmp = f"{json_path}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, json_path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


_CODEC_TIMING: dict = {"total_ms": 0.0, "calls": 0}


def _resolve_speech_tokenizer(model: Any) -> Any:
    """The codec lives on the INNER nn.Module: Qwen3TTSModel is a thin wrapper
    holding the real module at `.model` (see _load_qwen_model docstring; the
    authoritative call site is `self._base17.model.speech_tokenizer.decode`).
    Resolve `model.model.speech_tokenizer`, tolerating a model that already IS
    the inner module, and return None when absent so callers no-op rather than
    raise — a perf hook must never break a load."""
    inner = getattr(model, "model", model)
    return getattr(inner, "speech_tokenizer", None)


def _codec_timing_enabled() -> bool:
    """side-19 Phase-0 gate instrument. When QWEN_CODEC_TIMING is truthy,
    `_install_codec_timing` wraps the codec's decode to accumulate Code2Wav
    wall-time. Default OFF — zero overhead in production; a measurement knob,
    not a shipping path."""
    import os as _os  # noqa: PLC0415
    return _os.environ.get("QWEN_CODEC_TIMING", "").strip().lower() in ("1", "true", "yes", "on")


def _codec_timing_reset() -> None:
    _CODEC_TIMING["total_ms"] = 0.0
    _CODEC_TIMING["calls"] = 0


def _codec_timing_snapshot() -> dict:
    return {
        "total_ms": _CODEC_TIMING["total_ms"],
        "calls": _CODEC_TIMING["calls"],
        "enabled": _codec_timing_enabled(),
    }


def _install_codec_timing(model: Any) -> None:
    """Wrap the resolved speech_tokenizer.decode with a wall-ms accumulator,
    once. Idempotent (`_codec_timed` marker survives reloads). No-op when
    disabled or when the codec can't be resolved."""
    if not _codec_timing_enabled():
        return
    try:
        st = _resolve_speech_tokenizer(model)
        if st is None or getattr(st, "_codec_timed", False):
            return
        original = st.decode

        def _timed_decode(*args, **kwargs):
            t0 = time.perf_counter()
            try:
                return original(*args, **kwargs)
            finally:
                _CODEC_TIMING["total_ms"] += (time.perf_counter() - t0) * 1000.0
                _CODEC_TIMING["calls"] += 1

        st.decode = _timed_decode
        st._codec_timed = True
    except Exception as e:  # pragma: no cover - defensive, never kill a load
        log.warning("Could not install codec timing (%s) — continuing.", e)


def _resolve_codec_decoder(model: Any) -> Any:
    """The compile target is TWO levels below the resolved speech_tokenizer:
    st.model (the AutoModel-loaded Qwen3TTSTokenizerV2Model, a real nn.Module)
    .decoder (the feed-forward Code2Wav decoder submodule whose chunked_decode
    does the heavy per-chunk `self(codes_chunk)` calls). Returns None when any
    hop is absent so callers no-op rather than raise (side-19 Task 4)."""
    st = _resolve_speech_tokenizer(model)
    codec_model = getattr(st, "model", None)
    return getattr(codec_model, "decoder", None)


def _should_compile_codec() -> bool:
    """side-19 Phase 1. Compile the Code2Wav decoder only when
    QWEN_COMPILE_CODEC is truthy AND not on Windows -- both the Triton-GPU and
    cpp/MSVC inductor backends are historically fragile there, so it stays OFF
    on Windows until proven on-box. Default OFF everywhere."""
    if sys.platform == "win32":
        return False
    return os.environ.get("QWEN_COMPILE_CODEC", "").strip().lower() in ("1", "true", "yes", "on")


def _maybe_compile_codec(model: Any, torch: Any) -> bool:
    """Compile the resolved codec decoder's `forward` and stash the compiled
    callable on the model (side-19 Task 4: originally written when the
    decoder ran on CPU for BOTH tiers -> inductor's cpp backend via
    dynamic=True. Since side-25, QWEN_CODEC_DEVICE can move the decoder
    onto CUDA -- inductor adapts its backend to wherever the tensors
    actually are at trace time, so this still works, but the "CPU for
    both tiers" framing below is no longer universally true. Not a
    correctness risk either way: a compile failure is swallowed to eager,
    and this knob is off by default and off on Windows). We compile
    `forward`, NOT the whole decoder
    module -- see the module docstring / plan note on why a whole-module swap
    silently defeats chunked_decode. Any failure is swallowed -> eager
    fallback; a perf knob must never kill a model load. Returns True iff a
    compiled forward was installed."""
    if not _should_compile_codec():
        return False
    try:
        decoder = _resolve_codec_decoder(model)
        if decoder is None:
            return False
        model._compiled_codec_forward = torch.compile(decoder.forward, dynamic=True)
        log.info("Code2Wav decoder.forward compiled (QWEN_COMPILE_CODEC, dynamic shapes).")
        return True
    except Exception as e:  # pragma: no cover - defensive
        log.warning("Could not compile Code2Wav decoder (%s) — using eager.", e)
        model._compiled_codec_forward = None
        return False


@contextmanager
def _codec_compiled_for_batch(model: Any):
    """Swap the decoder's `forward` attribute to the compiled callable for the
    duration of a BATCHED forward, restore the original afterwards. Batch-path
    only: the single /synthesize path never enters this ctx, so it stays
    eager and never eats warmup. No-op when no compiled forward exists or the
    decoder can't be resolved."""
    compiled = getattr(model, "_compiled_codec_forward", None)
    decoder = _resolve_codec_decoder(model)
    if compiled is None or decoder is None:
        yield
        return
    eager = decoder.forward
    decoder.forward = compiled
    try:
        yield
    finally:
        decoder.forward = eager


def _resolve_codec_device(pref: str, model_device: str) -> Optional[str]:
    """Resolve QWEN_CODEC_DEVICE to a concrete device string, or None to
    leave the codec exactly where it already is (today's CPU-only
    behaviour).

    'cpu' (default) -> None: no move attempted.
    'auto' -> model_device: mirror this Qwen instance's OWN resolved device.
      Deliberately NOT an independent cuda->mps->cpu probe like
      QWEN_DEVICE=auto -- the codec is always loaded alongside an
      already-resolved model (self._device is concrete by the time
      _load_qwen_model runs this), so 'auto' here means "wherever that
      model landed," full stop. This is the only way the codec can never
      end up on a different card than its own model.
    explicit cuda/cuda:N/mps -> returned unchanged (validated by the
      caller via _validate_cuda_index, same as every other device knob)."""
    p = (pref or "cpu").strip().lower()
    if p == "cpu":
        return None
    if p == "auto":
        return None if model_device == "cpu" else model_device
    return p


def _codec_device_pref() -> str:
    """QWEN_CODEC_DEVICE as a resolved device string, defaulting to 'cpu'.

    QWEN_CODEC_DEVICE is a type:'device' knob, so PUT /api/config persists a
    picked card as 'cuda-uuid:<uuid>'. A bare os.environ.get (the #1857 bug) let
    that literal through _validate_cuda_index untouched -- _parse_device reads
    'cuda-uuid:x' as family cuda with NO index, and the range check only fires on
    a concrete index -- so it failed later inside torch's .to() in
    _move_codec_to_device and got rolled back to CPU. The pinned card was simply
    ignored.

    Deliberately NOT _read_device_env, which the three ENGINE device knobs use:
    that helper degrades an unresolvable pin to 'auto', and
    _resolve_codec_device('auto', model_device) means "follow the model". So a
    vanished card would silently move the codec ONTO the model's card -- adding
    pressure to exactly the card a user who pinned the codec elsewhere was trying
    to protect. _move_codec_to_device's rollback only fires if .to() itself
    raises, so a SUCCESSFUL move that later OOMs a decode never unwinds. 'cpu' is
    this knob's registry default and is VRAM-neutral.

    Named rather than inlined at the call site so it is reachable from tests: the
    call site is inside _load_qwen_model, which needs real weights and a GPU.
    """
    raw = os.environ.get("QWEN_CODEC_DEVICE")
    if not raw or not raw.strip():
        return "cpu"
    resolved = _resolve_uuid_to_index(raw)
    if resolved is None:
        log.warning(
            "QWEN_CODEC_DEVICE=%s did not match any visible GPU -- leaving the codec on cpu.",
            raw,
        )
        return "cpu"
    return resolved


def _move_codec_to_device(model: Any, device: str, torch_module: Any) -> None:
    """Move the resolved codec (speech_tokenizer.model) to `device` and
    resync its cached `.device` attribute, so every `.to(self.device)` call
    inside Qwen3TTSTokenizer.encode()/decode() lands on the right device.

    On failure (most commonly a CUDA OOM), rolls the codec back to CPU
    explicitly -- nn.Module.to() moves submodules in place and
    non-transactionally, so merely resetting the cached `.device`
    attribute without ALSO rolling back `.model` would leave some layers
    on CUDA and the rest on CPU, and every subsequent decode() would fail
    pushing CPU inputs into a partially-CUDA model. The rollback is a
    real `.to('cpu')` call (frees GPU memory rather than allocating more
    of the scarce resource, so it doesn't share the OOM's failure mode).
    If the rollback itself raises, that exception is NOT swallowed -- it
    propagates to _load_qwen_model's outer try/except, which already
    reclaims and fails the whole load (see _load_qwen_model's
    "Reclaim-on-failure" docstring note). A failed load is a clean,
    fully-visible failure -- no half-migrated model is ever handed back
    to a caller."""
    speech_tokenizer = _resolve_speech_tokenizer(model)
    if speech_tokenizer is None:
        return
    try:
        speech_tokenizer.model.to(device)
        speech_tokenizer.device = torch_module.device(device)
    except Exception as e:
        log.warning(
            "Could not move Qwen codec to %s (%s) -- rolling back to cpu.",
            device, e,
        )
        speech_tokenizer.model.to("cpu")
        speech_tokenizer.device = torch_module.device("cpu")


def _cpu_has_fast_bf16(torch_module: Any) -> bool:
    """True only when oneDNN will run the codec's bfloat16 convolutions on
    native bfloat16 instructions. Asks for all of: oneDNN built in, not switched
    off (SIDECAR_DISABLE_MKLDNN), PyTorch's own convolution dispatch accepting
    bf16 for it, and AVX512_BF16 on the CPU.

    The last one is needed because oneDNN also says yes where bf16 is slow: it
    emulates it on AVX-512 without bf16, and on ARM Linux the codec's strided
    ConvTranspose1d layers fall to the reference loop. So a CPU whose only bf16
    support is AVX2 gets float32 too, which is fine. A missing or raising probe
    counts as no: float32 is always correct."""
    try:
        mkldnn = torch_module.backends.mkldnn
        return bool(
            mkldnn.is_available()
            and mkldnn.enabled
            and torch_module.ops.mkldnn._is_mkldnn_bf16_supported()
            and torch_module.cpu._is_avx512_bf16_supported()
        )
    except Exception:
        return False


def _codec_on_cpu(model: Any) -> Any:
    """The codec (speech_tokenizer.model) when its weights are on the CPU,
    else None."""
    codec = getattr(_resolve_speech_tokenizer(model), "model", None)
    if not hasattr(codec, "parameters"):
        return None
    weight = next(codec.parameters(), None)
    if weight is None or weight.device.type != "cpu":
        return None
    return codec


def _float32_codec_on_slow_bf16_cpu(model: Any, torch_module: Any) -> None:
    """Convert the codec (speech_tokenizer.model) to float32 when its weights
    are on a CPU without fast bfloat16 (#6703). Call it after the codec's
    device is settled. The language model stays bfloat16: only token ids and
    float32 audio pass between the two.

    A failed conversion propagates and fails the load like any other load
    error: nn.Module.to() is not transactional, and some of the codec's buffers
    are float32 as loaded, so there is no exact way back."""
    codec = _codec_on_cpu(model)
    if codec is None or _cpu_has_fast_bf16(torch_module):
        return
    codec.to(dtype=torch_module.float32)
    log.info(
        "Qwen codec runs in float32: it is on the CPU, and this CPU has no fast "
        "bfloat16 path."
    )


def _disable_nnpack_for_mac_cpu_codec(model: Any, torch_module: Any) -> None:
    """Turn PyTorch's NNPACK off on macOS when the codec is on the CPU (#6703).
    PyTorch 2.14.1 selects NNPACK for CPU float32 convolutions from 16 batch
    items up, and on an M5 Pro that made a chapter 7x slower (694 s vs 99 s).

    The flag is process-wide, so every later CPU convolution in the sidecar
    loses NNPACK too; that is accepted. A torch without the flag does not fail
    the load."""
    if sys.platform != "darwin" or _codec_on_cpu(model) is None:
        return
    try:
        torch_module.backends.nnpack.set_flags(False)
    except Exception as e:
        log.warning("Could not turn NNPACK off for the Qwen codec (%s).", e)
        return
    log.info("NNPACK is off: the Qwen codec is on the CPU of a Mac.")


def _read_int_env(var_name: str) -> Optional[int]:
    """Parse an integer env knob, returning None when unset or unparsable
    -- a malformed value falls back to the library default rather than
    hardening a model load into a failure."""
    raw = os.environ.get(var_name)
    if raw is None or not raw.strip():
        return None
    try:
        return int(raw.strip())
    except ValueError:
        return None


# These four must match server/src/config/registry.ts's tts.qwen.codecChunkSize
# / codecLeftContextSize `min`/`default` values -- if either changes there,
# update here too. A hand-edited env value bypasses the Advanced Settings
# API's validation entirely, so the sidecar enforces its own floor
# independently; named here (rather than left as inline literals) so the
# TS/Python duplication is one grep away instead of silent.
_CODEC_CHUNK_SIZE_MIN = 1
_CODEC_CHUNK_SIZE_DEFAULT = 300
_CODEC_LEFT_CONTEXT_SIZE_MIN = 0
_CODEC_LEFT_CONTEXT_SIZE_DEFAULT = 25


def _apply_codec_chunk_size(
    model: Any, chunk_size: Optional[int], left_context_size: Optional[int]
) -> None:
    """Bind QWEN_CODEC_CHUNK_SIZE / QWEN_CODEC_LEFT_CONTEXT_SIZE onto the
    resolved codec decoder's chunked_decode, mirroring how
    _maybe_compile_codec binds a compiled forward onto the same decoder
    object. The reachable call path -- speech_tokenizer.decode() ->
    Qwen3TTSTokenizerV2Model.decode() -> decoder.chunked_decode(codes) --
    calls chunked_decode with NO arguments, so its own
    chunk_size=300/left_context_size=25 defaults always apply; there is
    no other way to make them configurable. No-op when both knobs are
    unset (library defaults apply as-is) or the decoder can't be
    resolved. Idempotent in practice: each _load_qwen_model call builds a
    fresh decoder instance, so there's no risk of wrapping an
    already-wrapped chunked_decode and nesting partials.

    Floors each value to the library default when it's out of the range
    the Advanced Settings API enforces (see the _CODEC_*_MIN constants
    above) -- a hand-edited env value bypasses that validation, and a
    0/negative chunk_size would corrupt every subsequent chunked_decode
    call. Mirrors _design_idle_ttl's floor-then-fallback-to-default idiom."""
    if chunk_size is not None and chunk_size < _CODEC_CHUNK_SIZE_MIN:
        log.warning(
            "QWEN_CODEC_CHUNK_SIZE=%d invalid (must be >=%d) -- using library default %d.",
            chunk_size, _CODEC_CHUNK_SIZE_MIN, _CODEC_CHUNK_SIZE_DEFAULT,
        )
        chunk_size = None
    if left_context_size is not None and left_context_size < _CODEC_LEFT_CONTEXT_SIZE_MIN:
        log.warning(
            "QWEN_CODEC_LEFT_CONTEXT_SIZE=%d invalid (must be >=%d) -- using library default %d.",
            left_context_size, _CODEC_LEFT_CONTEXT_SIZE_MIN, _CODEC_LEFT_CONTEXT_SIZE_DEFAULT,
        )
        left_context_size = None
    if chunk_size is None and left_context_size is None:
        return
    decoder = _resolve_codec_decoder(model)
    if decoder is None:
        return
    decoder.chunked_decode = functools.partial(
        decoder.chunked_decode,
        chunk_size=chunk_size if chunk_size is not None else _CODEC_CHUNK_SIZE_DEFAULT,
        left_context_size=left_context_size if left_context_size is not None else _CODEC_LEFT_CONTEXT_SIZE_DEFAULT,
    )


def _log_meta_device_params(model: Any) -> None:
    """Best-effort diagnostic for the intermittent 'Cannot copy out of meta
    tensor' `.to(device)` fault: enumerate which of the just-loaded model's
    params/buffers remain on the `meta` device (the submodule the checkpoint
    doesn't cover — the thing that has been a mystery since 2026-05-26). Logged
    so a real fault finally names the culprit submodule instead of only a
    stack trace. Purely diagnostic and defensive — never raises: a wrapper-API
    drift or a stubbed test model simply yields nothing to report."""
    try:
        inner = getattr(model, "model", None) or model
        offenders: list[str] = []
        for accessor in ("named_parameters", "named_buffers"):
            enum = getattr(inner, accessor, None)
            if enum is None:
                continue
            for name, tensor in enum():
                dev = getattr(getattr(tensor, "device", None), "type", None)
                if dev == "meta" or getattr(tensor, "is_meta", False):
                    offenders.append(f"{name}{list(getattr(tensor, 'shape', ()))}")
        if offenders:
            shown = ", ".join(offenders[:12])
            log.warning(
                "Qwen meta-tensor fault: %d param/buffer(s) still on the meta device: %s%s",
                len(offenders), shown, " …" if len(offenders) > 12 else "",
            )
    except Exception:  # pragma: no cover - diagnostic must never mask the real fault
        pass


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    """Startup/shutdown sequence for the sidecar (side-27a).

    Replaces the twelve `@app.on_event("startup"|"shutdown")` decorators this
    module used to carry. That decorator was NOT a hard blocker for the
    FastAPI bump this branch also makes: Starlette did drop `_DefaultLifespan`
    and the `on_startup`/`on_shutdown` machinery from `Router`
    (Kludex/starlette#3117), but FastAPI re-implemented all of it locally
    (`fastapi/routing.py`) — its own `_DefaultLifespan`,
    `APIRouter._startup()`/`._shutdown()`, `add_event_handler()`, and
    `on_event()` itself all still work, so the decorator keeps resolving fine
    against the pinned FastAPI 0.140. The real reason to migrate: `on_event`
    is `@deprecated` there, kept only on a compatibility shim FastAPI's own
    source marks with a "remove this once the lifespan interface is
    improved" TODO — `lifespan` is the supported interface going forward.
    This is a pure mechanical migration: nothing about WHAT runs, or in
    WHICH order, changes.

    The handlers themselves are untouched — each is still a module-level
    `async def` under its original name, defined much further down this file
    (some of them ~5000 lines below here), because tests call several of them
    directly (e.g. `main._preload_default_engines`). Naming them here before
    they exist is fine: Python resolves module globals at CALL time, not at
    `def` time, so this context manager can sit above the definitions without
    forcing a reorder of the module.

    Ordering is a verbatim copy of the old registration order in BOTH
    directions. FastAPI's `APIRouter._startup()` ran `on_startup` handlers in
    registration order and `_shutdown()` ran `on_shutdown` handlers in
    registration order too — neither ever reversed them — so reversing the
    teardown here would be a behaviour change smuggled into a migration whose
    whole premise is that nothing changes. (The four stop handlers are
    mutually independent anyway; each just cancels its own task.)

    Failure semantics match the decorator form as well. The startup awaits are
    sequential and unguarded, so a raising handler aborts boot and skips the
    handlers after it — as FastAPI's `APIRouter._startup()` did. The teardown
    sits in a `finally` because FastAPI's `_DefaultLifespan.__aexit__`
    ignores its `exc_info` and runs `APIRouter._shutdown()` unconditionally
    (`fastapi/routing.py:265-266`) — not Starlette's: the shipped Starlette
    `_DefaultLifespan.__aenter__`/`__aexit__` are two bare `pass`es, and
    `Router.startup()`/`Router.shutdown()`/`Router.on_startup` don't exist on
    Starlette's `Router` at all. Without the `finally`, an exception thrown
    at the `yield` (a cancelled lifespan task) would skip teardown entirely,
    which the `on_event` form did not do.

    `tests/test_lifespan_order.py` drives this very context manager and pins
    both sequences by name, so a later edit cannot quietly drop or reshuffle a
    handler."""
    await _startup_ort_cuda_preload()
    await _configure_vd_kokoro_coupling()
    await _start_design_idle_watchdog()
    await _start_asr_idle_watchdog()
    await _start_spk_idle_watchdog()
    await _start_device_probe()
    await _start_memory_watchdog()
    await _pin_coqui_import_order()
    await _preload_default_engines()
    await _startup_cuda_env_shadow_check()
    try:
        yield
    finally:
        await _stop_design_idle_watchdog()
        await _stop_asr_idle_watchdog()
        await _stop_spk_idle_watchdog()
        await _stop_memory_watchdog()


app = FastAPI(title="audiobook-generator local TTS sidecar", lifespan=_lifespan)


async def _read_json_body(req: Request):
    """Parse a request's JSON body, tolerating a non-UTF-8 (Windows ANSI /
    cp1252) wire encoding of 3-byte typographic characters.

    The bug this guards against: a client that delivers an em-dash (U+2014),
    smart-quote (U+201C/U+201D), apostrophe (U+2019) or ellipsis (U+2026) as a
    SINGLE cp1252 byte (0x97 / 0x93 / 0x94 / 0x92 / 0x85) instead of the proper
    multi-byte UTF-8 sequence. `json.loads(bytes)` decodes strict UTF-8 and a
    lone 0x80-0x9F byte is an invalid UTF-8 start byte, so it raised
    UnicodeDecodeError — which the routes swallowed into a generic
    "Body must be JSON." 400. That broke emotion-variant minting, the re-mint
    migration, and any synth body carrying smart quotes / em-dashes.

    Strategy: try strict UTF-8 first (the correct, common case). On a decode
    error ONLY (never on a genuine JSON syntax error), retry decoding the raw
    bytes as cp1252 — the Windows ANSI codepage where those typographic bytes
    live — then latin1 as a can't-fail last resort. A real malformed-JSON body
    still raises JSONDecodeError and surfaces as a 400, unchanged."""
    raw = await req.body()
    try:
        return json.loads(raw)
    except UnicodeDecodeError:
        for enc in ("cp1252", "latin1"):
            try:
                return json.loads(raw.decode(enc))
            except (UnicodeDecodeError, LookupError):
                continue
        raise


# CUDA poison detection — phrases that PyTorch / NVIDIA emit when a kernel
# raises a device-side assert. Once any of these fire, the CUDA context is
# corrupted process-wide; every subsequent CUDA call re-raises the same
# error. We match liberally (any one of these strings is enough) because
# we never want to MISS a poison — over-classifying is harmless (fast-fail
# with a "restart the sidecar" detail is the right UX either way).
_CUDA_POISON_RE = re.compile(
    r"device-side assert|CUDA error|CUDA kernel errors|CUBLAS_STATUS|cublas|"
    r"out of memory.*CUDA|CUDA out of memory|"
    # ROCm/HIP equivalents — under the AMD profile torch reports HIP errors; a
    # poisoned HIP context is just as fatal and needs the same supervised restart.
    r"HIP error|hipError|rocBLAS|hipBLAS|HIP out of memory",
    re.IGNORECASE,
)

# Exit code used to signal "my CUDA context is poisoned and only a fresh
# process can clear it." Picked outside the conventional 0/1/2 range so a
# normal Ctrl+C or syntax error doesn't trigger a respawn. start.ps1/start.sh
# are single-shot and always propagate this code straight through — Node's
# sidecar-supervisor.ts (the Node-supervised path) is what actually watches
# for it and restarts; the standalone launch path does not restart on 42
# (#3206).
_POISON_EXIT_CODE = 42

# Exit code for the host-memory process-recycle (the RSS-ceiling self-restart).
# Distinct from poison only for log clarity — the server's sidecar supervisor
# (srv-15) respawns on ANY unexpected child exit, so the value isn't load-bearing
# the way the poison code was for the (now-retired) start.ps1 supervisor loop.
_RESTART_EXIT_CODE = 43

# Exit code for a Qwen model-load fault that a fresh process is known to clear
# (the intermittent "Cannot copy out of meta tensor" failure — see
# _schedule_model_load_fault_restart). Deliberately NOT 43: the Node
# supervisor's onChildExit treats repeated code-43 exits within a short window
# as "this device is structurally too small for the model" and permanently
# holds TTS down after a few of them (sidecar-supervisor.ts RESTART43_STREAK_*).
# That diagnosis doesn't apply here — this is a load-time library fault, not a
# VRAM-sizing one — so it gets its own code and falls through to the generic
# backoff-respawn path instead.
_MODEL_LOAD_FAULT_EXIT_CODE = 44

# Total attempts for a Qwen model load when it hits the intermittent meta-tensor
# `.to(device)` fault (see _load_qwen_model / _schedule_model_load_fault_restart).
# The fault does NOT reproduce on every load: a fresh from_pretrained in the SAME
# process has been observed to load cleanly moments after a fault (logs/tts.err.log
# 2026-07-12 18:35 — fault, then a clean "Qwen Base loaded" ~8s later, same pid;
# the aggregate is ~90 fault lines vs 2 recycles over a week, and the one observed
# in-process recovery cleared on the FIRST retry). So we retry the load in-process
# BEFORE falling back to the far more disruptive self-recycle (which drops every
# resident model and re-preloads Kokoro). On the COMMON (intermittent) fault this
# recovers in one extra reload with no recycle at all.
# Two attempts (one retry) is deliberate: a single retry already turns ~all of the
# per-fault recycles into in-process recoveries, while keeping the RARE persistent
# fault's worst case to two full reloads (holding the single-flight base-load lock)
# — comfortably within the server's 60s /api/sidecar/load budget even for the heavy
# 1.7B model, where a third cold reload could crowd it. A fixed constant, not an env
# knob: the retry count isn't something an operator needs to tune, and leaving it
# fixed rules out both an unbounded-loop footgun and an import-time parse fault.
_QWEN_META_LOAD_ATTEMPTS = 2

# --- Qwen output-degeneracy guard (SILENT variant of the meta-tensor bad-load) ---
# Under 8GB VRAM churn (repeated 1.7B VoiceDesign cycling / model evictions) the
# Base model has been observed to enter a DEGENERATE-LOAD state: the forward runs
# WITHOUT error but emits near-empty audio — it generates ~zero speech tokens and
# hits EOS almost immediately, shipping a broken/near-silent sentence to the user.
# It is the same #1558 fault class as the load-time "Cannot copy out of meta
# tensor" failure, but here the load "succeeds", so the load-time guard in
# `_load_qwen_model` can't see it. Live signature (logs/tts.err.log): rtf >> 6 with
# audio_ms of only a few hundred ms REGARDLESS of how long the text is —
# `text_len=18 ... audio_ms=160`, `text_len=20 ... audio_ms=480`. Language-agnostic
# (observed on EN/de/es voices), so this is NOT a CJK bug. We therefore inspect the
# OUTPUT: flag a synth as degenerate when the input has enough SPEAKABLE content
# that even the fastest speech could not be this short AND the audio is below a
# per-speakable-char floor no healthy render undercuts.
#
# "Speakable" = letters (any script incl. CJK) + digits, NOT raw `len(text)`. This
# matters: a long separator / ellipsis / markup-only line (`———————`, `..........`,
# `<br/>`, EPUB back-matter rules) has many RAW chars but little/no speech, so it
# legitimately renders short. Denominating on raw length would flag it as
# degenerate → force a reload+retry and then a code-44 recycle; and code-44
# bypasses the supervisor's streak-trip, so a DETERMINISTIC false-positive could
# loop if the sentence is re-sent. Counting only speakable chars removes that FP
# surface while preserving detection for real degenerate renders.
#
# Thresholds chosen to be CONSERVATIVE — err toward NOT flagging, so a legitimately
# short utterance can never trip the guard:
#  - Only text with SUBSTANTIAL speakable content is checked. A single character, a
#    punctuation/separator-only fragment, or a short interjection ("Oh!", "Go.") can
#    legitimately render to a fraction of a second, so fewer speakable chars than
#    this is NEVER flagged.
_QWEN_DEGEN_MIN_TEXT_LEN = 10
#  - Healthy Qwen renders run ~40-60 ms of audio per speakable char (natural speech
#    is ~12-15 chars/sec, PLUS leading/trailing padding that inflates ms/char for
#    short lines); the degenerate outputs above measure <~10 ms/char. The floor
#    sits at 20 ms/char — 2x above the observed degenerate ceiling and 2x below the
#    healthy floor — so only a genuine near-empty output trips it, and short-but-
#    real lines (whose padding pushes ms/char well ABOVE the floor) never do.
_QWEN_DEGEN_MS_PER_CHAR = 20.0

# Total attempts (i.e. one reload+retry) for a degenerate Base synth before we
# escalate to the supervised self-recycle. Mirrors `_QWEN_META_LOAD_ATTEMPTS`: a
# single in-process Base reload clears the transient degenerate-load in ~all cases;
# a still-degenerate retry means the state is persistent and only a fresh process
# clears it, so we escalate down the SAME code-44 self-recycle path
# (`_schedule_model_load_fault_restart`) the persistent meta fault uses — this is
# the same fault class, so it is classified/logged identically. A fixed constant,
# not an env knob (same rationale as the meta-fault constants above).
_QWEN_DEGEN_SYNTH_ATTEMPTS = 2


def _qwen_speakable_len(text: str) -> int:
    """Count of speech-bearing characters — letters (any script incl. CJK) and
    digits, i.e. what actually gets vocalised. Whitespace, punctuation, separator
    runs, and markup are NOT speech, so they're excluded: a long separator /
    ellipsis / markup-only line (`———————`, `..........`, `<br/>`) legitimately
    renders to little/no audio and must NOT be mistaken for a degenerate load.
    `str.isalnum()` is Unicode-aware, so CJK ideographs and accented letters count
    while `—`, `.`, `<`, `>`, spaces do not."""
    return sum(1 for c in text if c.isalnum())


def _qwen_synth_is_degenerate(text: str, audio_ms: float) -> bool:
    """True when a Qwen Base synth returned implausibly little audio for its input
    — the silent degenerate-load signature (see the constants above). Only flags
    text with SUBSTANTIAL speakable content (`>= _QWEN_DEGEN_MIN_TEXT_LEN` letters/
    digits) whose audio falls below the `speakable * _QWEN_DEGEN_MS_PER_CHAR` floor,
    so legitimately short utterances AND long punctuation/separator/markup lines can
    never false-positive. Pure function of the two measured scalars — GPU-free and
    directly unit-testable."""
    n = _qwen_speakable_len(text)
    if n < _QWEN_DEGEN_MIN_TEXT_LEN:
        return False
    return audio_ms < n * _QWEN_DEGEN_MS_PER_CHAR


# --- Qwen decode cap (#5578): 0.6B and 1.7B render batches, single synth, mint emotion take ---
# The A144 run showed a runaway decode: a batch of 2-3 near-silent re-record
# lines never emitted end-of-sequence, so the batch (which decodes in lockstep)
# ran to the cached model's generation_config `max_new_tokens=8192` (655 s of
# audio), growing the KV cache until reserved VRAM hit the restart limit after
# 21-25 minutes (qwen_tts only falls back to 2048 when that file has no value). The
# owner decided (2026-12-14) to cap the decode with `max_new_tokens` scaled to
# the input text, so a runaway ends as a short, flagged take.
#
# Derivation:
#   * The 12Hz codec emits 12.5 tokens per second: `decode_upsample_rate` is
#     1920 samples per token at 24000 Hz, so one token = 80 ms.
#   * Per item: seconds = 4.0 + 0.25 * n_other + 0.5 * n_cjk over
#     `text.strip()`. For Latin script 0.25 s/char is 4 chars/s, 3.5x slower
#     than the Node QA's 14 chars/s (`QA_LATIN_CHARS_PER_SEC`) and 4-6x slower than the
#     measured healthy 17-25 chars/s, so a normal Latin line is never truncated
#     (slow dramatic reads and long German compounds fit; a read only reaches
#     the hard limit below past ~1640 chars even at a slow 10 chars/s). Those
#     rates are Latin only:
#     zh/ja are one syllable per character at ~3.5-5 syllables/s (0.2-0.29 s),
#     so they get 0.5 s per CJK character (Han, kana, Hangul, CJK and
#     full-width punctuation), >= 1.75x slower than a slow Mandarin read.
#     Raw char counts (not speakable chars) match the Node QA's
#     `trimmed` length and only ever make the cap larger. The fixed 4.0 s covers
#     the leading/trailing padding that inflates short lines and floors a
#     one-word line ("Oh!" gets 4 s = 50 tokens).
#   * The library takes ONE scalar and the batch decodes in lockstep, so no
#     per-item cap is expressible: the batch cap is the MAX over its items,
#     clamped to a deliberate hard limit of 2048 tokens (163.84 s of audio). It
#     is a NEW limit, not a library ceiling (the model default is 8192): it only
#     binds on lines of >= 640 Latin chars (>= 320 CJK chars), where it sits
#     below the derivation's own rate. For Latin that is a runaway, not a read.
#     For CJK it is not: a normal Mandarin read at a slow 3.0-3.5 syllables/s
#     reaches 163.84 s at ~490-570 chars, so a healthy CJK line longer than that
#     IS cut at the limit. Such a take is reported as a cap hit (below) and the
#     Node QA flags it `suspect`, which is the intended outcome. The sidecar's
#     `MAX_TEXT_LENGTH` is larger, so such a line is cut.
#   * The Node duration-ratio QA cannot be relied on to flag a capped take: once
#     the 2048 limit binds the take is a fixed 163.84 s against an expected
#     L / 14 for Latin, a ratio of 2293.8 / L that falls under `maxDurationRatio`
#     2.5 for every L >= 918, and L / 5 for CJK (`QA_CJK_CHARS_PER_SEC`), a ratio
#     of 819.2 / L that is under 2.5 for every L >= 328. `qa.seg.maxRatio` is a
#     live knob up to 5. So the
#     sidecar names the capped items itself (`_qwen_cap_hits`): `capHits` in the
#     batch frame header, `X-Decode-Cap-Hit: 1` on a single synth, plus a WARN
#     line. The Node `evaluateSegmentPcm` marks such a take suspect from that
#     signal, whatever the script or the ratio.
# A fixed constant, not an env knob — same stance as `_QWEN_DEGEN_*` above.
_QWEN_CODEC_TOKENS_PER_SEC = 12.5
_QWEN_DECODE_FLOOR_SEC = 4.0
_QWEN_DECODE_SEC_PER_CHAR = 0.25
_QWEN_DECODE_SEC_PER_CJK_CHAR = 0.5
_QWEN_DECODE_CEILING_TOKENS = 2048
_QWEN_MS_PER_TOKEN = 80.0
# Han, kana, Hangul, CJK symbols/punctuation and full-width forms.
_QWEN_CJK_RE = re.compile(
    "[　-ヿ㐀-䶿一-鿿가-힯豈-﫿＀-￯]"
)


def _qwen_max_new_tokens(texts: list[str]) -> int:
    """`max_new_tokens` for one decode (a 0.6B or 1.7B batch, a single synth, or
    the mint's 1.7B emotion-source take): the max over the items of
    `ceil((4.0 + 0.25 * n_other + 0.5 * n_cjk) * 12.5)` where `n_cjk` counts the
    CJK characters of `t.strip()` and `n_other` the rest, clamped to the hard
    limit (2048 tokens = 163.84 s). An empty list returns the limit. Pure and
    GPU-free."""
    cap = 0
    for t in texts:
        s = t.strip()
        n_cjk = len(_QWEN_CJK_RE.findall(s))
        seconds = (
            _QWEN_DECODE_FLOOR_SEC
            + _QWEN_DECODE_SEC_PER_CHAR * (len(s) - n_cjk)
            + _QWEN_DECODE_SEC_PER_CJK_CHAR * n_cjk
        )
        cap = max(cap, math.ceil(seconds * _QWEN_CODEC_TOKENS_PER_SEC))
    if not texts:
        return _QWEN_DECODE_CEILING_TOKENS
    return min(cap, _QWEN_DECODE_CEILING_TOKENS)


def _qwen_cap_hits(audio_ms_per_item: list[float], max_new_tokens: int) -> list[int]:
    """Indices of items whose audio is at least 95% of the cap's duration
    (`max_new_tokens` x 80 ms): a capped take decodes to exactly
    `max_new_tokens` frames once the reference prefix is trimmed. Pure."""
    threshold = 0.95 * max_new_tokens * _QWEN_MS_PER_TOKEN
    return [i for i, ms in enumerate(audio_ms_per_item) if ms >= threshold]


# --- Coqui XTTS output-degeneracy guard (#2026 defect 3, mirrors the Qwen guard
# above) ---
# fs-38 Wave 3 on-box acceptance (issue #2026) found XTTS v2 rarely collapses a
# short Russian utterance entirely: `Хорошее олово.` -> Whisper auto-detected
# FINNISH ("Karosia olleet tämän tämän"), `Тёплое море.` -> ENGLISH ("Job
# player, Moria"). Short isolated lines separately draw hallucinated trailing
# artifacts (`испортишь отливку.` -> "испортишь отливку, ПАА!"). `tts.qwen
# .degenGuard` already exists for Qwen's OWN failure mode (a persistent
# VRAM-churn meta-tensor corruption that makes the resident Base model emit
# near-empty audio); there was no Coqui equivalent.
#
# Same registry-knob shape (`tts.coqui.degenGuard` / `COQUI_DEGEN_GUARD`,
# default on) and the same "duration implausible for the given speakable text"
# detection idea as `_qwen_synth_is_degenerate` above — reusing the identical
# `_QWEN_DEGEN_MIN_TEXT_LEN`-shaped min-length gate and the identical
# conservative 20 ms/speakable-char floor (Coqui's own healthy Russian
# baseline measured on this same issue is ~100 ms/char — a stock voice's
# `Кто бы это ни был, пусть стучит.` rendered in 2.41 s for 24 speakable
# letters — so 20 ms/char stays comfortably conservative for Coqui too, not
# just Qwen). Adapted where the two engines' failure modes actually differ:
# XTTS's decoder is stochastic (no fixed seed, unlike a corrupted resident
# Qwen Base), so a degenerate draw is a per-call sampling fluke, not a broken
# model — recovery here is a plain RE-SYNTH (a fresh stochastic draw), never
# a model reload/recycle, because nothing about the resident model needs
# fixing.
#
# Known, DEFINITIONAL gap, not an oversight to guess at later: this floor
# only catches a render that comes back IMPLAUSIBLY SHORT, and the language-
# collapse cases above (Finnish/English) DO render at a roughly plausible
# duration — measured, not hedged. A healthy two-word Russian line probed on
# this same box ran ~200 ms/speakable char (2.411 s for
# `C:\Claude\Projects\castwright-listening-checks\register-A1-B03-and-E06__fs-38-voice-cloning__clone-sounds-like-person\garble-cause\5-STOCK-two-words-only.mp3`),
# roughly 10x this floor's 20 ms/char, and the reported collapses were
# themselves fluent, multi-word utterances — nothing that intelligible
# renders in under a quarter-second, so neither would ever have tripped a
# duration check even working exactly as designed. These cases are outside
# THIS guard's detection envelope by construction. Setting a duration
# CEILING to catch the related hallucinated-tail symptom (also uncaught
# here, since it makes a render LONGER, not shorter) would need a real
# healthy-duration baseline for short (2-3 word) Coqui utterances this guard
# doesn't have, so it is not attempted here to avoid a false-positive
# footgun. Catching plausible-duration language-collapse needs content
# verification (e.g. the existing ASR-based segment QA gate,
# `server/src/tts/segment-asr-qa.ts`) — a separate, heavier mechanism than
# "mirror the Qwen knob shape" — tracked as #2055, not attempted here.
_COQUI_DEGEN_MIN_TEXT_LEN = _QWEN_DEGEN_MIN_TEXT_LEN
_COQUI_DEGEN_MS_PER_CHAR = _QWEN_DEGEN_MS_PER_CHAR
# Total attempts before shipping (or, if still degenerate, raising) — mirrors
# `_QWEN_DEGEN_SYNTH_ATTEMPTS`'s "one retry" shape. No self-recycle escalation
# here (see docstring above): a stochastic-decode fluke needs a fresh SAMPLE,
# not a fresh PROCESS, so there is nothing a code-44 recycle would fix.
_COQUI_DEGEN_SYNTH_ATTEMPTS = 2


def _coqui_speakable_len(text: str) -> int:
    """Count of speech-bearing characters — letters (any script incl. Cyrillic)
    and digits. Same definition and rationale as `_qwen_speakable_len` (kept as
    its own function rather than a shared import so the Coqui guard has no
    compile-time dependency on Qwen's internals)."""
    return sum(1 for c in text if c.isalnum())


def _coqui_synth_is_degenerate(text: str, audio_ms: float) -> bool:
    """True when a Coqui XTTS synth returned implausibly little audio for its
    input. Same shape as `_qwen_synth_is_degenerate` — see the constants above
    for what differs (and what deliberately doesn't) between the two engines."""
    n = _coqui_speakable_len(text)
    if n < _COQUI_DEGEN_MIN_TEXT_LEN:
        return False
    return audio_ms < n * _COQUI_DEGEN_MS_PER_CHAR


# How long to wait after flagging poison before we actually exit. The 503
# JSON response is small (~120 bytes) and uvicorn's HTTP/1.1 keep-alive
# socket buffers flush within a couple of ms, but we give a generous
# margin so a slow client read on Windows loopback can't drop the body.
# Override via TTS_SIDECAR_POISON_EXIT_DELAY_MS for tests.
_POISON_EXIT_DELAY_MS = int(os.environ.get("TTS_SIDECAR_POISON_EXIT_DELAY_MS", "500"))


def _schedule_poison_exit() -> None:
    """Schedule a hard process exit on a background thread so the inbound
    /synthesize response can flush BEFORE we vanish. Idempotent — multiple
    callers (the first poisoned synth + any concurrent in-flight ones)
    race onto the same timer, but only the first wins because of the
    `_exit_scheduled` flag the caller checks.

    Uses os._exit (not sys.exit) so we bypass uvicorn's graceful-shutdown
    sequence — that path attempts to close socket connections cleanly,
    which on a poisoned CUDA context risks blocking forever on a
    background thread waiting on a corrupted GPU op. Hard-exit is the
    right call: on the Node-supervised path (npm run dev / npm start),
    sidecar-supervisor.ts brings us straight back up. On the standalone
    launch path (npm run tts:sidecar), this code (42) gets no restart at
    all — see #3206 — so the process simply exits."""
    def _do_exit() -> None:
        log.error(
            "Exiting with code %d for an uncorrupted CUDA context on "
            "restart. On the Node-supervised path this restarts "
            "automatically — click Retry on the failed chapter once "
            "/health responds again. On the standalone launch path "
            "(npm run tts:sidecar) this process does not currently "
            "restart on its own (#3206) — restart it manually.",
            _POISON_EXIT_CODE,
        )
        # os._exit skips atexit handlers and Python finalisers — exactly
        # what we want when the CUDA context is unsafe to touch.
        os._exit(_POISON_EXIT_CODE)

    delay_s = _POISON_EXIT_DELAY_MS / 1000.0
    threading.Timer(delay_s, _do_exit).start()


# Process-wide CUDA poison state. The CUDA context is shared by EVERY engine in
# this process, so once any kernel corrupts it (device-side assert, OR a
# context-fatal "CUDA error: unknown error" — see _CUDA_POISON_RE) all
# subsequent CUDA calls re-raise regardless of which engine made them. We
# therefore track poison per-PROCESS, not per-engine: any engine's CUDA failure
# fast-fails every engine AND schedules ONE self-exit. On the Node-supervised
# path this respawns a fresh process automatically; on the standalone launch
# path it does not (#3206). (This was previously gated to CoquiEngine, which
# left the Qwen default — the common case — wedged: a Qwen CUDA error returned a
# plain 500, never self-exited, and every retry re-hit the dead context.)
_process_poisoned: bool = False
_process_poison_reason: Optional[str] = None
_poison_exit_scheduled: bool = False


def _mark_cuda_poisoned(reason: str) -> None:
    """Flag the process CUDA context as corrupted and schedule the supervised
    exit exactly once. Safe to call from any engine / any concurrent in-flight
    request — the `_poison_exit_scheduled` guard makes the exit single-shot."""
    global _process_poisoned, _process_poison_reason, _poison_exit_scheduled
    _process_poisoned = True
    if _process_poison_reason is None:
        _process_poison_reason = reason
    if not _poison_exit_scheduled:
        _poison_exit_scheduled = True
        _schedule_poison_exit()


def _reset_poison_for_test() -> None:
    """Test-only: clear process poison state so cases don't bleed into each
    other (the flags are module globals that outlive a TestClient)."""
    global _process_poisoned, _process_poison_reason, _poison_exit_scheduled
    _process_poisoned = False
    _process_poison_reason = None
    _poison_exit_scheduled = False


def _reset_restart_state_for_test() -> None:
    """Test-only: clear restart-scheduling state so cases don't bleed."""
    global _restart_scheduled, _restart_pending, _last_restart_card
    _restart_scheduled = False
    _restart_pending = False
    _last_restart_card = None


def _parse_bool(value: Optional[str], default: bool) -> bool:
    """Parse an env-var string into a bool. `"1"`, `"true"`, `"yes"`, `"on"`
    (case-insensitive) → True; `"0"`, `"false"`, `"no"`, `"off"` → False;
    anything else (including None / empty) returns the default. Used so
    `COQUI_HALF=1` / `COQUI_DEEPSPEED=0` work without changing semantics
    based on whitespace or case."""
    if value is None:
        return default
    s = value.strip().lower()
    if s in ("1", "true", "yes", "on"):
        return True
    if s in ("0", "false", "no", "off"):
        return False
    return default


# Master switch for the Qwen output-degeneracy guard (see the constants + helper
# near `_QWEN_DEGEN_MS_PER_CHAR`). Default ON so the live box gets the protection
# without any operator action — the fault is already shipping near-silent audio.
# This is a master on/off, NOT a threshold tuner (the detection thresholds stay
# fixed); it exists so the guard — which inspects real synth-output length — can
# be turned OFF for the unit suite, whose minimal fakes emit non-realistic audio
# that would otherwise read as degenerate. `tests/conftest.py` sets
# `QWEN_DEGEN_GUARD=0` suite-wide (mirroring its `PRELOAD_COQUI=0`); the
# degeneracy regression test re-enables it explicitly.
# Surfaced as the `tts.qwen.degenGuard` Advanced-Settings knob (registry key,
# env `QWEN_DEGEN_GUARD`, default true) — buildSidecarEnv injects it on restart
# only when overridden off, so this Python default still governs the untouched
# case.
_QWEN_DEGEN_GUARD_ENABLED = _parse_bool(os.environ.get("QWEN_DEGEN_GUARD"), True)

# Master switch for the Coqui output-degeneracy guard (#2026 defect 3 — see the
# constants + helpers near `_COQUI_DEGEN_MS_PER_CHAR`). Same rationale as the
# Qwen switch above: default ON in production, but `tests/conftest.py` sets
# `COQUI_DEGEN_GUARD=0` suite-wide so the unit suite's minimal fakes (which
# emit non-realistic short audio) don't read as degenerate; the dedicated
# degeneracy regression test re-enables it explicitly. Surfaced as the
# `tts.coqui.degenGuard` Advanced-Settings knob (registry key, env
# `COQUI_DEGEN_GUARD`, default true).
_COQUI_DEGEN_GUARD_ENABLED = _parse_bool(os.environ.get("COQUI_DEGEN_GUARD"), True)


# --- Process-memory instrumentation + reclaim (host-RAM leak guard) ---
#
# Added after the 2026-05-30 incident: a long-lived sidecar grew to ~54 GB
# committed-private host RAM, starved the 64 GB box, and the OS killed the Node
# server mid-run (no crash trace). Root cause: PyTorch nn.Module/Parameter
# graphs hold reference CYCLES, so dropping a heavy model (`self._base = None`)
# does NOT refcount-free it — it waits for CPython's cyclic GC, which lags under
# the GIL-contended synth load, so unloaded multi-GB models pile up. The unload
# paths now gc.collect() explicitly; this block gives the watchdog + /debug
# endpoint a host-RAM readout so the curve is observable.
#
# psutil is a hard transitive dep (accelerate → it); declared explicitly in
# requirements.txt so the readout can't silently lose its only RSS source.
# Import is guarded so a stripped install degrades to "no readout" not a crash.
try:
    import psutil  # type: ignore

    _PROC = psutil.Process()
except Exception:  # pragma: no cover - psutil is a hard dep in practice
    psutil = None  # type: ignore
    _PROC = None


def _process_mem() -> dict[str, float]:
    """Process memory snapshot in MB. `rss_mb` is resident set; `private_mb`
    (Windows pmem.private) is committed-private bytes — the TRUE leak signal,
    since it excludes shared libraries and memory-mapped weight files (the
    incident read 54 GB private while the working set sat at 42 GB). Returns {}
    when psutil is unavailable so callers degrade gracefully."""
    if _PROC is None:
        return {}
    try:
        mi = _PROC.memory_info()
        out: dict[str, float] = {
            "rss_mb": mi.rss / 1_000_000.0,
            "vms_mb": mi.vms / 1_000_000.0,
        }
        private = getattr(mi, "private", None)  # Windows-only; absent elsewhere
        if private is not None:
            out["private_mb"] = private / 1_000_000.0
        return out
    except Exception:
        return {}


def _reclaim_host_and_vram() -> None:
    """Full reclaim after a heavy model is dropped. ORDER matters:
      1. gc.collect() FIRST — break the dropped nn.Module's reference cycles so
         its backing host storage is released now, not whenever the lagging
         cyclic collector next runs (the 2026-05-30 leak mechanism).
      2. `_empty_torch_cache` SECOND — return the freed GPU tensors' blocks
         from the caching allocator back to the driver.
    Defensive throughout: a torch import / CUDA error must never turn an unload
    (or a watchdog tick) into a failure."""
    gc.collect()
    try:
        import torch  # type: ignore

        _empty_torch_cache(torch)
    except Exception:
        pass


def _empty_torch_cache(torch_module: Any) -> None:
    """Give torch's cached, unused memory back to the device: the CUDA/ROCm
    cache, else Metal's on Apple's GPU (#6605). May raise; callers swallow."""
    if torch_module.cuda.is_available():
        torch_module.cuda.empty_cache()
        return
    mps = getattr(getattr(torch_module, "backends", None), "mps", None)
    if mps is not None and mps.is_available():
        torch_module.mps.empty_cache()


def _post_progress(url: str, token: str, phase: str) -> None:
    """Best-effort fire-and-forget progress POST to the server's loopback relay.
    Runs in a daemon thread; swallows every error (progress must never fail or
    stall a design). Uses an unverified SSL context for the https loopback —
    the server's LAN cert is self-signed and this is the same host (AR2)."""
    import json as _json
    import ssl as _ssl
    import threading as _threading
    import urllib.request as _ureq

    def _fire() -> None:
        try:
            data = _json.dumps({"token": token, "phase": phase}).encode("utf-8")
            req = _ureq.Request(
                url, data=data, method="POST",
                headers={"Content-Type": "application/json"},
            )
            ctx = _ssl._create_unverified_context() if url.lower().startswith("https") else None
            _ureq.urlopen(req, timeout=1.5, context=ctx).close()
        except Exception:
            pass

    _threading.Thread(target=_fire, daemon=True).start()


class SynthResult:
    """Engine output: PCM bytes + sample rate + the speaker actually used.
    `substituted_from` is non-None when the requested voice wasn't in the
    model's manifest and we fell back — the route forwards this in the
    X-Voice-Substituted-From header so the Node side can log a warning that
    its voice catalog has drifted. `cap_hit` (#5578) is True when a Qwen take ran
    to its decode cap; the route forwards it as `X-Decode-Cap-Hit: 1`."""
    __slots__ = ("pcm", "sample_rate", "substituted_from", "cap_hit")

    def __init__(
        self,
        pcm: bytes,
        sample_rate: int,
        substituted_from: Optional[str] = None,
        cap_hit: bool = False,
    ) -> None:
        self.pcm = pcm
        self.sample_rate = sample_rate
        self.substituted_from = substituted_from
        self.cap_hit = cap_hit


class SynthBatchResult:
    """Batched engine output: one PCM blob per input item, SAME order, plus the
    single sample rate the model produced. Qwen-only — `generate_voice_clone`
    runs the N sequences in one batched forward, so the whole batch shares a
    rate. The /synthesize-batch route frames these as a length-prefixed binary
    body (header line + concatenated PCM).

    gen_ms / audio_ms are the batch's forward-compute wall and the total audio
    it produced — the server reads them off the frame header to surface a LIVE
    per-batch RTF (gen_ms ÷ audio_ms) while a chapter renders, instead of only a
    per-chapter summary.

    cap_hits (#5578) are the indices of items whose take ran to the decode cap
    (`_qwen_cap_hits`); the frame header carries them as `capHits`."""
    __slots__ = ("pcms", "sample_rate", "gen_ms", "audio_ms", "cap_hits")

    def __init__(
        self,
        pcms: list[bytes],
        sample_rate: int,
        gen_ms: float = 0.0,
        audio_ms: float = 0.0,
        cap_hits: Optional[list[int]] = None,
    ) -> None:
        self.pcms = pcms
        self.sample_rate = sample_rate
        self.gen_ms = gen_ms
        self.audio_ms = audio_ms
        self.cap_hits = cap_hits if cap_hits is not None else []


class _VdKokoroArbiter:
    """Mutual exclusion between a VoiceDesign forward and Kokoro synths —
    ONLY when the two are configured onto the SAME card (`shares_device`,
    Wave 2 §W2.3). On a single-card box (the default) they always share, so
    behaviour is unchanged from Wave 1. On a multi-GPU box with Kokoro pinned
    to a different card than Qwen, there's no VRAM contention to guard and
    the two run fully concurrently — `kokoro_synth()`/`design()` become
    no-op context managers in that case.

    Kokoro runs on onnxruntime-gpu (a separate allocator from torch), so a
    resident Kokoro + Qwen Base + the 1.7B VoiceDesign model oversubscribe an
    8 GB card and spill. This arbiter guarantees the two heaviest-combined ops
    never co-reside: a design waits for in-flight Kokoro synths to drain, then
    blocks new ones until it finishes. Kokoro synths still run concurrently with
    EACH OTHER (a drain-and-lock policy, not writer-priority: a waiting design
    does NOT block new Kokoro synths until it has drained the in-flight ones
    and set `_design_active`), so normal generation is unaffected when no
    design is running. Under a continuous Kokoro stream a design may therefore
    wait up to ~one sentence's duration beyond the last drain point —
    acceptable because designs are rare and brief. Qwen Base generation never touches this
    arbiter, so a Qwen-voiced chapter generates at full speed alongside a design.
    """

    def __init__(self, shares_device: bool = True) -> None:
        self._cv = threading.Condition()
        self._kokoro_in_flight = 0
        # REFCOUNT, not a bool (#2809 review pass 3). Designs can overlap: since
        # #2809 `design_voice()` releases `card_lock` partway through its
        # `design()` span (once model load finishes, so the GPU forwards run
        # lock-free), so `card_lock` no longer makes `design()` single-holder and
        # a second design can enter while the first is still inside. With a bool,
        # whichever design exited FIRST cleared the flag for the other, admitting
        # Kokoro onto the card for the rest of the remaining design's forward —
        # exactly the co-residency this arbiter exists to prevent. Counting
        # holders makes the exclusion last until the LAST design leaves.
        # Note this is exclusion bookkeeping only: the concurrent designs' actual
        # GPU forwards are already serialised by `QwenEngine._synth_lock`, so
        # refcounting here does not permit any new real GPU concurrency.
        self._design_active_count = 0
        self._shares_device = shares_device

    @property
    def _design_active(self) -> bool:
        """True while at least one design holds the arbiter. Derived from the
        refcount so existing readers (and tests) keep their boolean contract."""
        return self._design_active_count > 0

    @contextmanager
    def kokoro_synth(self):
        if not self._shares_device:
            yield
            return
        with self._cv:
            # B5 ruling (B9 amended): the wait is unbounded and starvable if designs
            # queue continuously (design() does not wait on other designs, only drains
            # in-flight Kokoro). This happens in TWO callers with DIFFERENT timeout
            # scopes:
            #
            # 1. KokoroEngine.synthesize() — the COMMON case (ordinary TTS generation
            #    requests). Has NO external timeout. A starved synthesize() call will
            #    wait indefinitely here.
            #
            # 2. _kokoro_ensure_loaded_guarded() (called from /load endpoint) — the
            #    RARE case. The Node-side 90s HTTP request timeout provides a ceiling,
            #    but only bounds what the CLIENT observes. The sidecar thread remains
            #    in this wait even after the client gives up, until design_active_count
            #    drops, then completes the load and clears the _loading flag.
            #
            # For the synthesize() path, this is a known limitation accepted as a
            # tradeoff: suboptimal fairness under continuous design activity, but
            # not a correctness bug since designs are expected to be infrequent.
            # If this becomes a production concern (e.g. user reports starved TTS
            # during bulk design), adding a timeout= parameter to cv.wait() below
            # would limit the wait, raising/logging a clear error on timeout.
            while self._design_active_count > 0:
                self._cv.wait()
            self._kokoro_in_flight += 1
        try:
            yield
        finally:
            with self._cv:
                self._kokoro_in_flight -= 1
                self._cv.notify_all()

    @contextmanager
    def design(self):
        if not self._shares_device:
            yield
            return
        with self._cv:
            # Entry gate unchanged: drain in-flight Kokoro synths, then claim.
            # Deliberately does NOT wait on `_design_active_count` — concurrent
            # designs are allowed; only Kokoro is excluded. Pinned by
            # `test_kokoro_stays_excluded_until_the_last_concurrent_design_exits`
            # (its `b_entered` assertion), NOT by
            # `test_two_concurrent_healthy_designs_both_succeed` — that one still
            # passes if this gate also waits on the design count, since its two
            # designs would simply serialise and both still succeed (#2809 review
            # pass 4 mutated the gate to confirm exactly that).
            while self._kokoro_in_flight > 0:
                self._cv.wait()
            self._design_active_count += 1
        try:
            yield
        finally:
            with self._cv:
                self._design_active_count -= 1
                self._cv.notify_all()


_VD_KOKORO = _VdKokoroArbiter()


async def _configure_vd_kokoro_coupling() -> None:
    """Resolve the real QWEN_DEVICE/KOKORO_DEVICE coupling at startup (not at
    module import time — torch must stay a lazily-imported dependency so
    tests that stub it via sys.modules injection, not module-attribute
    patching, keep working per the sidecar's own testing convention)."""
    _VD_KOKORO._shares_device = _compute_vd_kokoro_shares_device()


class InFlightCounter:
    """Thread-safe in-flight counter for an engine's forward (#1917).

    Each engine's `maybe_free_idle` uses this as a fast-out so admission never
    blocks on a forward that may run for seconds. The count therefore has to be
    readable WITHOUT the engine's forward lock — but `x += 1` on a plain
    attribute is LOAD_ATTR / BINARY_OP / STORE_ATTR, and CPython can switch
    threads between any two of those. Two concurrent forwards can lose a
    decrement, and because every caller's predicate is `> 0`, a counter stuck
    above zero disables that engine's eviction for the remaining process
    lifetime — silently, with no error and no log line.

    The lock here is held for the mutation only, never across a forward, so the
    fast-out stays non-blocking with respect to the work it exists to avoid
    waiting on.
    """

    def __init__(self, lock: Optional[Any] = None) -> None:
        self._lock = lock if lock is not None else threading.Lock()
        self._n = 0

    @contextmanager
    def claim(self):
        """Bracket one forward. Decrements in a `finally`, so a raising forward
        cannot leave the guard stuck above zero."""
        with self._lock:
            self._n += 1
        try:
            yield
        finally:
            with self._lock:
                self._n -= 1

    @property
    def busy(self) -> bool:
        """True while at least one forward is in flight. `> 0`, never `!= 0` —
        a drifted-negative count must not wedge eviction off."""
        with self._lock:
            return self._n > 0

    @property
    def value(self) -> int:
        """Raw count. For tests and diagnostics; production reads `busy`."""
        with self._lock:
            return self._n


class Engine:
    """Each engine returns mono PCM as int16 little-endian + a sample rate.
    We never persist audio here — the Node side encodes PCM to MP3 and
    writes the file. Keeps this process stateless except for the loaded
    model."""

    name: str

    def synthesize(
        self, model: str, voice: str, text: str, language: Optional[str] = None,
        device: Optional[str] = None,
    ) -> SynthResult:
        raise NotImplementedError


# (#1944) Sticky, once-a-real-attempt-has-happened import status for the Coqui
# import chain. `None` until either the eager startup pin
# (`_pin_coqui_import_order`, gated by COQUI_PIN_IMPORT_ORDER) or a real
# `CoquiEngine._ensure_loaded` cold-load has attempted `from TTS.api import
# TTS`; `True`/`False` after that, reflecting the most recent real attempt.
# Exists because `_coqui_package_installed()` is a `find_spec`-only probe that
# never imports — it can report "installed" for a package that genuinely
# cannot load (the speechbrain lazy-proxy collision this issue fixes), which
# is exactly what let /health advertise an engine Section E's acceptance run
# then found unloadable. `/health`'s `coqui_import_ok` field surfaces this.
_COQUI_IMPORT_OK: Optional[bool] = None


def _record_coqui_import_result(ok: bool) -> None:
    global _COQUI_IMPORT_OK
    _COQUI_IMPORT_OK = ok


# (#1965) The same sticky, real-attempt import status for the other three
# engines whose `/health` story is otherwise a `find_spec`-only probe. Each is
# recorded OPPORTUNISTICALLY — at the single import chokepoint the engine
# already runs on its own cold-load path — so none of them adds startup work.
# Coqui's eager `_pin_coqui_import_order` costs a measured +11.7 s of
# sidecar-unreachable boot; paying that per engine is not worth it.
#
# Honest ceiling, shared by all four: a sticky flag only populates once
# something actually tries to load. On an install that never renders with
# Kokoro, `_KOKORO_IMPORT_OK` stays `None` for ever and the caller's
# `find_spec` fallback governs, exactly as before. This narrows the window in
# which a find_spec probe can advertise an unloadable engine; it does not
# close it.
_KOKORO_IMPORT_OK: Optional[bool] = None

# NOTE the deliberately narrow claim: `True` here means "`from qwen_tts import
# Qwen3TTSModel` returned", NOT "the Qwen engine loaded". `_load_qwen_model`
# continues past the import into `from_pretrained`, a manual `.to(device)`
# move and a documented intermittent meta-tensor retry loop, any of which can
# still fail with the import perfectly healthy. Do not let this flag (or a
# field derived from it) grow a name that claims more than the import — a
# field claiming more than it knows is the whole subject of #1965. `torch` is
# imported separately from `qwen_tts` at that chokepoint so a missing PyTorch
# is never mis-recorded as a broken qwen-tts-hf package.
_QWEN_IMPORT_OK: Optional[bool] = None

_WHISPER_IMPORT_OK: Optional[bool] = None


def _record_kokoro_import_result(ok: bool) -> None:
    global _KOKORO_IMPORT_OK
    _KOKORO_IMPORT_OK = ok


def _record_qwen_import_result(ok: bool) -> None:
    global _QWEN_IMPORT_OK
    _QWEN_IMPORT_OK = ok


def _check_qwen_package_pair() -> None:
    """Raise ImportError when the installed Qwen package and Transformers do not
    match (#1228). Such a pair still imports, so without this nothing would offer
    Repair. A version that cannot be read means no mismatch."""
    import importlib.metadata

    def _version(name: str) -> Optional[str]:
        try:
            return str(importlib.metadata.version(name))
        except importlib.metadata.PackageNotFoundError:
            return None

    try:
        new = _version("qwen-tts-hf")
        old = _version("qwen-tts")
        transformers = _version("transformers")
        if transformers is None:
            return
        major = int(transformers.split(".")[0])
    except Exception as e:  # noqa: BLE001 - an unreadable record is not a mismatch
        log.debug("Could not read the Qwen package versions: %s", e)
        return
    if new is not None and major < 5:
        raise ImportError(
            f"qwen-tts-hf needs Transformers 5, but Transformers {transformers} is installed"
        )
    if new is None and old is not None and major >= 5:
        raise ImportError(
            f"qwen-tts {old} does not work on Transformers {transformers}; "
            "qwen-tts-hf is not installed"
        )


def _record_whisper_import_result(ok: bool) -> None:
    global _WHISPER_IMPORT_OK
    _WHISPER_IMPORT_OK = ok


_XTTS_MODEL_ID = "tts_models/multilingual/multi-dataset/xtts_v2"
# Every file an XTTS v2 load reads, plus the version marker coqui-tts checks.
_XTTS_LOAD_FILES = (
    "config.json",
    "model.pth",
    "vocab.json",
    "speakers_xtts.pth",
    "hash.md5",
)


def _local_xtts_dir(tts_class: Any, model_id: str) -> Optional[str]:
    """The folder coqui-tts would load XTTS v2 from, when every file a load
    needs is in it and it is the version this coqui-tts expects; otherwise
    None."""
    if model_id != _XTTS_MODEL_ID:
        return None
    try:
        from TTS.utils.manage import ModelManager  # type: ignore

        manager = ModelManager(
            models_file=tts_class.get_models_file_path(), progress_bar=False
        )
        folder = os.path.join(manager.output_prefix, model_id.replace("/", "--"))
        if not all(os.path.isfile(os.path.join(folder, f)) for f in _XTTS_LOAD_FILES):
            return None
        entry = manager.models_dict["tts_models"]["multilingual"]["multi-dataset"]
        with open(os.path.join(folder, "hash.md5"), encoding="utf-8") as fh:
            return folder if fh.read() == entry["xtts_v2"]["model_hash"] else None
    except Exception:
        return None


# The marks XTTS's tokenizer reads as words (`_symbols_multilingual`).
_XTTS_SPOKEN_SYMBOLS = frozenset("&@%#$£°")


def _drop_unspeakable_chunks(chunks: list[str]) -> list[str]:
    """Drop the chunks with no letter, digit or spoken symbol, unless that would
    leave none."""
    return [
        c for c in chunks if any(ch.isalnum() or ch in _XTTS_SPOKEN_SYMBOLS for ch in c)
    ] or chunks


def _speakable_only(split: Any) -> Any:
    """`split`, wrapped once to drop the chunks with nothing to say."""
    if getattr(split, "speakable_only", False):
        return split

    def wrapped(*args: Any, **kwargs: Any) -> list[str]:
        return _drop_unspeakable_chunks(split(*args, **kwargs))

    wrapped.speakable_only = True  # type: ignore[attr-defined]
    return wrapped


def _skip_unspeakable_sentences(tts: Any) -> Any:
    """A closing quote can come out of a splitter as a chunk of its own, and
    XTTS speaks it (#6758). Two splitters: coqui-tts's, which gets a quote
    opened in an earlier line wrong (stock voices), and XTTS's own, which wraps
    a spaced `»` off an over-long sentence (cloned voices too)."""
    synthesizer = getattr(tts, "synthesizer", None)
    xtts = sys.modules.get("TTS.tts.models.xtts")
    for owner, name in ((synthesizer, "split_into_sentences"), (xtts, "split_sentence")):
        split = getattr(owner, name, None)
        if split is not None:
            setattr(owner, name, _speakable_only(split))
        elif owner is not None:
            log.warning(
                "coqui-tts has no `%s`; Coqui may speak stray punctuation (#6758).", name
            )
    return tts


def _load_coqui_tts(tts_class: Any, model_id: str) -> Any:
    """`TTS(model_id)`, without the network when the model is complete on disk:
    by name, XTTS compares its config.json with the online copy at each load,
    which stalls on a connection that hangs (#6342)."""
    folder = _local_xtts_dir(tts_class, model_id)
    if folder is None:
        return _skip_unspeakable_sentences(tts_class(model_id))
    from TTS.utils.synthesizer import Synthesizer  # type: ignore

    # The two things `TTS(model_id)` sets for a model that loads from a folder.
    tts = tts_class()
    tts.synthesizer = Synthesizer(model_dir=folder)
    tts.model_name = model_id
    return _skip_unspeakable_sentences(tts)


class CoquiEngine(Engine):
    """Coqui XTTS v2 via the `TTS` package. The model is loaded once on first
    call. XTTS speaks ~24 kHz; we down/up nothing — emit at native rate and
    let the Node side persist as-is."""

    name = "coqui"

    # Conservative fallback speaker. Hardcoded because it's the most widely
    # cited "default narrator" in the XTTS v2 community and has been stable
    # across every coqui-tts release we've tested. Used when the requested
    # voice isn't in the loaded model's manifest — synthesis still completes
    # rather than failing the whole chapter, and the Node-side warning header
    # tells the caller their catalog is stale.
    FALLBACK_SPEAKER = "Claribel Dervla"

    # Storage-key prefix for a cloned voice on this engine (fs-38 Wave 3c).
    # Mirrors the manifest slot key ('xtts') — see clone-engines.ts
    # cloneStorageKey('coqui', uuid) -> 'xtts-<uuid>'.
    XTTS_KEY_PREFIX = "xtts-"

    # Fixed calibration line POST /xtts/clone-voice (Task 11) speaks when the
    # caller omits X-Audition-Text (or it fails to decode). `clone_voice`'s
    # `audition_text` parameter has no engine-side fallback of its own —
    # unlike QwenEngine.clone_voice's `audition_text or ref_text or
    # CALIBRATION_TEXT`, XTTS has no ref_text to fall back to — so the route
    # resolves this default and the engine always receives a concrete
    # string. Same pangram as QwenEngine.CALIBRATION_TEXT for consistency.
    DEFAULT_AUDITION_TEXT = (
        "The quick brown fox jumps over the lazy dog, "
        "and she wondered what tomorrow would bring."
    )

    def __init__(self) -> None:
        self._tts: Any = None
        self._torch: Any = None
        # Tracks whether a `_ensure_loaded` call is mid-flight so the /load
        # endpoint can report `loading: true` separately from `model_loaded:
        # true`. Gated by `_load_lock` to serialise concurrent /load calls —
        # FastAPI happily accepts a second POST while the first is awaiting
        # `asyncio.to_thread(_ensure_loaded)`, and without the lock that second
        # call would race past the `_tts is None` check and load XTTS twice.
        self._loading: bool = False
        self._load_lock: asyncio.Lock = asyncio.Lock()
        # Single-flights the ~3 GB COLD LOAD, and nothing else — the split
        # QwenEngine already runs (`_cold_load_lock` vs its forward lock).
        # `_load_lock` above is an asyncio.Lock scoped to the /load ROUTE, so it
        # only serialises concurrent /load clicks against each other; it does
        # nothing for a /synthesize call, which reaches `_ensure_loaded` via
        # `asyncio.to_thread` on a worker thread that never touches `_load_lock`.
        # Wave 3c adds a second concurrent entry point into the same `self._tts`
        # (clone-voice synthesis), so without a thread-level lock a /load and a
        # /synthesize (or two /synthesize calls) can both observe `self._tts is
        # None` and both cold-load the model. `_ensure_loaded` double-checks
        # `self._tts is not None` AFTER acquiring this lock, so a caller that
        # loses the race simply observes the fully-loaded model instead of
        # redoing the load.
        #
        # Wave 3c Task 8 originally used `_synth_lock` below for this too. It
        # cannot be the same lock any more: #1918 moved the load OUT of
        # `_synth_lock` so a Stop pressed mid-load can win instead of blocking
        # behind the ~90 s pull. LOCK ORDER is `_cold_load_lock` ->
        # `_synth_lock` (the publish inside `_ensure_loaded`), never the
        # reverse — see `_ensure_loaded` for why `lock_held=True` skips this
        # lock rather than invert that order.
        self._cold_load_lock = threading.Lock()
        # Serialises the GPU FORWARD, and the forward against `unload()`
        # (#1894): both /synthesize and /unload reach this class through
        # `asyncio.to_thread`, i.e. on worker threads, so the asyncio
        # `_load_lock` above would not serialise them either. The underlying
        # XTTS model object is not thread-safe for concurrent `tts()` calls any
        # more than Qwen's Base model is. `_ensure_loaded` also takes it, but
        # only briefly, to publish a freshly loaded model atomically.
        #
        # NON-REENTRANT (`threading.Lock`) — TWO rules, both load-bearing:
        #   - `_ensure_loaded` must never be called from inside a `with
        #     self._synth_lock:` block in the same thread WITHOUT
        #     `lock_held=True`; its publish takes this lock itself, so that
        #     deadlocks. This is why `synthesize`'s re-ensure sits immediately
        #     BEFORE its acquire rather than inside it — the same
        #     outside-the-lock spot QwenEngine's and WhisperEngine's
        #     re-ensures now use too (plan 273 T7/T8 moved both of theirs
        #     there; see `synthesize`'s :2016-2021 comment for what that
        #     costs and why it is safe). QwenEngine/WhisperEngine's
        #     `_ensure_loaded` is lock-free internally (unlike this one,
        #     whose publish takes `_synth_lock`), so the three engines land
        #     in the same place for different reasons — that is NOT an
        #     asymmetry to "fix".
        #   - a holder that needs to drop the model calls `_drop_model_locked()`
        #     (then `_reclaim_after_drop()` once released), never `unload()`.
        self._synth_lock = threading.Lock()
        # Bumped by every teardown (`_drop_model_locked`, which both unload()
        # and maybe_free_idle go through). `_ensure_loaded` snapshots it before
        # the load and re-checks it at the publish: a teardown that landed in
        # between means the load lost the race and must be discarded rather than
        # written on top of the unload's field resets (#1918).
        self._load_epoch = 0
        # Read lock-free by `maybe_free_idle` so a busy engine short-circuits
        # without blocking the admission path on a forward that may run for
        # seconds. Thread-safe (#1917) — see `InFlightCounter`.
        self._in_flight = InFlightCounter()
        self._last_used = 0.0
        self._language = os.environ.get("COQUI_LANGUAGE", "en")
        self._device = _read_device_env("COQUI_DEVICE") or "auto"  # auto | cpu | cuda | cuda:N
        self._requested_device = self._device  # preserved before any auto-resolution
        # #6605 — as QwenEngine does: an op Metal lacks runs on the CPU instead
        # of raising. Set here because torch must not be imported yet.
        if self._device.strip().lower() in ("auto", "mps"):
            os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
        # fp16 and DeepSpeed-inference are CUDA-only XTTS speedups. Each ~1.5–2×
        # on top of CUDA itself, no audible quality loss. Defaults flip ON when
        # device resolves to cuda and OFF on cpu — env-var "1"/"0" overrides.
        # Resolved in _resolve_runtime_options so the env-var logic stays
        # unit-testable without loading the real model.
        self._half_env = os.environ.get("COQUI_HALF")           # "1" | "0" | None
        self._deepspeed_env = os.environ.get("COQUI_DEEPSPEED") # "1" | "0" | None
        # Resolved at load time; consumed by `synthesize` to decide whether to
        # wrap the inference call in a `torch.autocast` context.
        self._resolved_device = "cpu"
        self._use_half = False
        # Cached speaker manifest from the loaded model. Populated on first
        # load so /synthesize can validate `voice` BEFORE calling tts() —
        # XTTS's own error path raises a cryptic PyTorch "index out of range
        # in self" from the speaker-embedding lookup, which surfaces to the
        # user as a 500 with no actionable detail. Validating up front lets
        # us substitute the fallback and tell the caller what happened.
        self._speakers: list[str] = []
        # CUDA poison is tracked PROCESS-WIDE (a CUDA context is shared by every
        # engine), not per-engine — see the module-level `_process_poisoned` /
        # `_mark_cuda_poisoned`. Any engine's context-fatal CUDA error fast-fails
        # all engines + schedules one supervised self-exit.
        # Cloned-voice latents (fs-38 Wave 3c). Node points XTTS_VOICES_DIR at
        # <workspace>/voices/xtts; the local default keeps a bare sidecar run
        # working. Sibling convention to QWEN_VOICES_DIR.
        self._voices_dir = os.environ.get("XTTS_VOICES_DIR") or os.path.join(
            os.path.dirname(__file__), "voices", "xtts"
        )
        # Task 10 — in-memory cache for a cloned voice's derived latents, keyed
        # by voice_id, so a hot cloned voice doesn't re-`torch.load` its .pt on
        # every sentence. `_evict_epoch` is the cache-epoch contract Task 9
        # deliberately left unbuilt (its own docstring: "Task 10 owns
        # `_latents_cache`'s epoch contract"): a plain dict of voice_id -> int,
        # bumped by `_bump_evict_epoch` (Task 11 wires an HTTP route to it,
        # mirroring `/qwen/evict-voice`). `_load_voice_latents` captures the
        # epoch BEFORE reading the .pt and re-checks it under `_latents_lock`
        # immediately before installing into the cache — see that method's
        # docstring for why (AC-C7/ADV-M1: purgeCloneArtifacts is files-first/
        # evict-last, so a slow `torch.load` already past the isfile check
        # could otherwise repopulate the cache AFTER a concurrent evict).
        # Deliberately a SEPARATE lock from `_synth_lock`: the load itself
        # (disk read, sometimes seconds) must not block a concurrent unrelated
        # /synthesize's GPU forward, mirroring QwenEngine._load_voice_prompt's
        # own choice to release its cache lock across `torch.load`.
        self._latents_cache: dict[str, tuple[Any, Any]] = {}
        self._latents_lock = threading.Lock()
        self._evict_epoch: dict[str, int] = {}

    def _voice_paths(self, voice_id: str) -> tuple[str, str]:
        # Same scheme as QwenEngine._voice_paths (verbatim behaviour, copied
        # rather than shared, since the two engines' voices dirs differ):
        # filename-safe id, identity for an already-ASCII voice_id, and a
        # short stable sha1 suffix of the ORIGINAL id when sanitisation is
        # lossy — so two distinct non-ASCII ids that `re.sub` would otherwise
        # both flatten to the same underscores stay injective.
        safe = re.sub(r"[^A-Za-z0-9_.-]", "_", voice_id)
        if safe != voice_id:
            digest = hashlib.sha1(voice_id.encode("utf-8")).hexdigest()[:8]
            safe = f"{safe}-{digest}"
        return (
            os.path.join(self._voices_dir, f"{safe}.pt"),
            os.path.join(self._voices_dir, f"{safe}.json"),
        )

    def _resolve_runtime_options(
        self, torch_module: Any, device_override: Optional[str] = None
    ) -> dict[str, Any]:
        """Resolve device + fp16 + deepspeed knobs into a concrete config dict.
        Lifted out of `_ensure_loaded` so the env-driven branching is
        unit-testable without instantiating the real ~3 GB XTTS model — tests
        inject a torch stub that controls `cuda.is_available()`.

        `device_override` (capacity-aware placement, task 2 of the
        vram-aware-placement plan): when the caller has already admitted this
        load onto a concrete device (e.g. "cuda:1"), use that in place of the
        env-derived `self._device` for THIS cold load. `None` (the default)
        leaves env resolution byte-for-byte unchanged."""
        device = device_override if device_override is not None else self._device
        # Unconditional, not just for "auto" (#2813): an admitted device can
        # arrive as an explicit "rocm:N" (the admission ledger's own honest
        # ROCm-vs-CUDA accounting vocabulary — see _resolve_torch_device's
        # docstring), which still needs normalising to "cuda:N" before it
        # reaches a real torch.device()/.to() call below. _resolve_torch_device
        # already passes every other explicit value ("cuda:1", "cpu", "mps")
        # through unchanged, so this is behaviour-preserving for those.
        device = _resolve_torch_device(device, torch_module)
        # On CUDA (any index — cuda, cuda:0, cuda:1, …), default both extras ON
        # (the whole point of the GPU path). On CPU, force them OFF: torch raises
        # on fp16 ops on CPU, and deepspeed-inference is a CUDA-only runtime.
        # Env override only applies when device resolves to the cuda family —
        # there's no useful "fp16 on CPU" mode. Route through _parse_device so
        # an indexed pin (cuda:1) is recognised as CUDA family, not treated as
        # an unknown device that silently degrades to fp32 / no DeepSpeed.
        family, _ = _parse_device(device)
        if family == "cuda":
            half = _parse_bool(self._half_env, default=True)
            deepspeed = _parse_bool(self._deepspeed_env, default=True)
        else:
            half = False
            deepspeed = False
        return {"device": device, "half": half, "deepspeed": deepspeed}

    def _read_speaker_manifest(self, tts: Any) -> list[str]:
        """Enumerate the speaker names a freshly loaded `tts` instance knows
        about, so /synthesize can validate inbound `voice` up front — XTTS's
        own error path on an unknown speaker is a cryptic PyTorch "index out
        of range in self" from the embedding lookup, which surfaces to the
        user as a 500 with no actionable detail. Different coqui-tts releases
        ship slightly different speaker-manager shapes; any drift between our
        Node-side catalog and the model's own falls back to an empty list
        (permissive mode) rather than crashing the load."""
        try:
            speaker_manager = tts.synthesizer.tts_model.speaker_manager
            names = list(getattr(speaker_manager, "name_to_id", {}).keys())
            if not names:
                # Fallback for older speaker-manager APIs that expose
                # `speaker_names` directly.
                names = list(getattr(speaker_manager, "speaker_names", []))
            return sorted(names)
        except Exception as e:
            log.warning("Could not enumerate Coqui speakers (%s). Skipping pre-validation.", e)
            return []

    def _ensure_loaded(
        self, model: str, device: Optional[str] = None, *, lock_held: bool = False
    ) -> None:
        """Load the Coqui XTTS model if it isn't already resident, then publish
        it atomically (#1918) — a no-op if `_tts` is already set.

        The cold pull is single-flighted under `_cold_load_lock`; only the
        publish takes `_synth_lock`, and only briefly.

        `lock_held=True` means the caller already holds `_synth_lock`, so the
        publish assigns directly instead of acquiring — `_synth_lock` is
        non-reentrant and acquiring it here would self-deadlock. It also skips
        `_cold_load_lock`, which would otherwise invert the lock order."""
        if self._tts is not None:
            return
        # Single-flight the cold pull under a lock of its OWN (Wave 3c Task 8),
        # NOT `_synth_lock`. Task 8 originally used `_synth_lock` for both the
        # load and the forward; #1918 then moved the load OUT of `_synth_lock`
        # so a Stop pressed mid-load wins the race instead of blocking behind
        # the ~90 s pull (`test_an_unload_during_a_cold_load_wins`). Those two
        # goals only conflict while it is ONE lock, so the load keeps a
        # dedicated one — the same split QwenEngine already runs
        # (`_cold_load_lock` around `_ensure_base_loaded`'s pull, a separate
        # lock around its forward). Double-checked inside: a caller that lost
        # the race blocks here, then finds `_tts` already published and returns
        # without redoing the ~3 GB load
        # (`test_coqui_load_racing_synth_never_double_loads_or_half_loads`).
        #
        # `lock_held=True` deliberately SKIPS this lock. That caller already
        # holds `_synth_lock`, and every other path takes `_cold_load_lock`
        # FIRST and `_synth_lock` second (at the publish below) — acquiring it
        # here would invert that order and close a real deadlock cycle. Giving
        # up the single-flight on that one path is the lesser cost, and no
        # production path takes it: `synthesize` and `clone_voice` both
        # re-ensure OUTSIDE the lock (see `synthesize`'s comment), so the cold
        # pull is still single-flighted everywhere it actually happens.
        with nullcontext() if lock_held else self._cold_load_lock:
            if self._tts is not None:
                return
            epoch = self._load_epoch
            # Importing lazily so the process can start (and /health respond)
            # before the heavy ML deps load. Most useful while iterating on
            # the protocol — the Node side can verify reachability instantly.
            # Surface the *actual* import error so the Node-side log/UI carries
            # a useful diagnostic (torch missing vs TTS missing vs a third-party
            # incompatibility) instead of a one-size-fits-all message.
            #
            # Probe torch FIRST (#1944). The old order tried `TTS.api` first and
            # blamed a missing PyTorch on ANY ImportError out of that import —
            # including the speechbrain lazy-proxy collision this issue fixes,
            # where torch is installed and working fine (Qwen renders on GPU in
            # the same process) and the real cause is a poisoned `sys.modules`
            # entry from a prior ECAPA load. Checking torch up front lets each
            # branch's message stay honest about which dependency actually failed.
            try:
                import torch  # type: ignore
            except ImportError as e:
                raise RuntimeError(
                    f"PyTorch missing from this venv ({e}). Install with: "
                    "`.\\.venv\\Scripts\\python.exe -m pip install torch torchaudio "
                    "--index-url https://download.pytorch.org/whl/cpu` in server/tts-sidecar."
                ) from e
            try:
                prepare_coqui_import()
                from TTS.api import TTS  # type: ignore
                _record_coqui_import_result(True)
            except BaseException as e:
                # Record on ANY failure, not just ImportError (#1962 review
                # finding 3). The second documented failure shape of this very
                # collision is a duplicate `wait_tensor` kernel-registration
                # RuntimeError, which is NOT an ImportError -- so an
                # ImportError-only record left `coqui_import_ok` at None (or at
                # True from an earlier successful boot pin) while the engine
                # was genuinely unstartable. That is exactly the "advertises an
                # engine that cannot start" defect this field exists to close.
                # Non-ImportError failures re-raise unchanged below so their
                # own diagnostic is not swallowed by the coqui-tts message.
                _record_coqui_import_result(False)
                if not isinstance(e, ImportError):
                    raise
                raise RuntimeError(
                    f"Failed to import coqui-tts ({e}). PyTorch IS installed and "
                    "importable in this venv, so this is not a missing-PyTorch "
                    "problem. This shape usually means a prior speechbrain (ECAPA) "
                    "import left a lazy-proxy module in sys.modules that something "
                    "in TTS.api's own import chain then tripped over (#1944) — "
                    "restart the sidecar, or check the log for the 'Disarmed N "
                    "speechbrain lazy-proxy module(s)' line that should have "
                    "prevented this."
                ) from e

            _apply_torch_perf_flags(torch)

            model_id = {
                "xtts_v2": "tts_models/multilingual/multi-dataset/xtts_v2",
            }.get(model, model)

            opts = self._resolve_runtime_options(torch, device_override=device)
            device, want_half, want_deepspeed = opts["device"], opts["half"], opts["deepspeed"]
            _validate_cuda_index(device, torch)
            # Single startup log line — `npm run tts:sidecar` users can grep
            # logs/tts.log for this to confirm GPU mode is actually on. If you
            # set COQUI_DEVICE=cuda but this prints device=cpu, the venv has the
            # CPU PyTorch wheel installed (see README.md "GPU install" section).
            log.info(
                "Loading Coqui model=%s on device=%s half=%s deepspeed=%s …",
                model_id, device, want_half, want_deepspeed,
            )

            tts = _load_coqui_tts(TTS, model_id)

            # DeepSpeed inference engine. Wires in BEFORE `.to(device)` because
            # init_gpt_for_inference rebuilds the GPT module against the deepspeed
            # runtime — moving to GPU afterwards transfers the rebuilt module.
            # Best-effort: if deepspeed isn't installed or the hook drifts in a
            # future coqui-tts release, log and continue without it rather than
            # failing the whole sidecar boot.
            if want_deepspeed:
                try:
                    tts.synthesizer.tts_model.gpt.init_gpt_for_inference(
                        kv_cache=True, use_deepspeed=True,
                    )
                    log.info("DeepSpeed inference enabled.")
                except Exception as e:
                    log.warning(
                        "DeepSpeed enable failed (%s) — continuing without it. "
                        "If you want this speedup, install deepspeed in the sidecar venv.",
                        e,
                    )

            tts.to(device)

            # fp16 mode. NOTE: we do NOT call `tts_model.half()` here — that
            # casts every weight including LayerNorm to fp16, but XTTS's inputs
            # (text tokens, audio conditioning latents) arrive as fp32 and the
            # LayerNorm forward then dies with `expected Float but found Half`.
            # Instead we record the intent and use `torch.autocast` around the
            # `tts()` call in `synthesize()` — autocast keeps LayerNorm in fp32
            # and only casts the ops where fp16 is safe (matmuls, attention),
            # which is where the speedup lives anyway.
            use_half = bool(want_half and _parse_device(device)[0] == "cuda")
            if use_half:
                log.info("fp16 autocast enabled for /synthesize.")

            # Snapshot the speaker manifest so /synthesize can validate inbound
            # `voice` against what the model actually knows. Read from the LOCAL
            # `tts`, not `self._tts` — this runs BEFORE the publish (#1918), so
            # `self._tts` may still be `None` (or hold a different model entirely,
            # on the losing side of a load race). Extracted to its own frame
            # (#1918 review) so `speaker_manager` doesn't stay reachable from
            # THIS frame's locals across the `del tts` a few lines down in the
            # discard path — `del tts` alone doesn't drop every reference to the
            # freshly loaded model if a sibling local still points into it.
            # A drifting speaker-manager API falls back to permissive validation
            # with a warning rather than crashing the load — see that method.
            speakers = self._read_speaker_manifest(tts)

            # Publish as ONE atomic step (#1918): `_ensure_loaded` runs outside
            # `_synth_lock` for the whole of this ~90s cold load (see the "Load
            # OUTSIDE the lock" rationale in `synthesize`, a few methods below),
            # so a Stop pressed anywhere during the load must be able to win the
            # race rather than have its resets overwritten by this thread
            # finishing after it. `lock_held` controls whether we still need to
            # acquire `_synth_lock` ourselves — the caller may already hold it,
            # and the lock is non-reentrant.
            if lock_held:
                published = self._publish_loaded_locked(
                    epoch, tts, torch, device, use_half, speakers
                )
            else:
                with self._synth_lock:
                    published = self._publish_loaded_locked(
                        epoch, tts, torch, device, use_half, speakers
                    )
            if not published:
                # A teardown (Stop, or an admission evict) landed during the load,
                # or another thread published first. Discard rather than overwrite —
                # publishing here would leave a live model with `_device` pinned to
                # the admitted card, bypassing placement on the next lazy load
                # (#1730 gap 3).
                log.info("Coqui load discarded — unloaded or superseded while loading.")
                # `del` BEFORE the reclaim, or it does nothing: this frame still
                # holds a reference to the ~3 GB model, so gc.collect() cannot
                # collect it.
                del tts
                if not lock_held:
                    self._reclaim_after_drop(torch, reason="discarded (unloaded or superseded while loading)")
                # When `lock_held` is True the caller holds `_synth_lock`, and
                # `_reclaim_after_drop` documents that it MUST run with that lock
                # released. Skipping it is safe rather than merely convenient: the
                # epoch only ever moves under `_synth_lock`, and `_tts` is only
                # ever published under it, so neither failure condition can arise
                # while the caller holds it — this branch is unreachable on that
                # path. The guard is here so a future caller cannot make it
                # reachable silently.
                return
            log.info("Coqui ready — %d speakers in manifest.", len(speakers))

    def _publish_loaded_locked(
        self, epoch: int, tts: Any, torch_module: Any, device: str,
        use_half: bool, speakers: list[str],
    ) -> bool:
        """Publish a freshly loaded model as ONE atomic step. CALLER MUST HOLD
        `_synth_lock`. Returns False when `epoch` is stale — a teardown landed
        during the load, so this load lost and is discarded.

        `_last_used` is stamped FIRST (#1894 fix-round-1): any thread that
        observes a live `_tts` must observe a fresh timestamp, or an
        admission-path `maybe_free_idle` can drop the model mid-publish.

        The `_tts is not None` half of the guard covers a second loser: two
        threads can both pass `_ensure_loaded`'s `_tts is None` fast-out (a
        `/load` and `synthesize`'s pre-lock ensure are serialised by different
        primitives — an asyncio `_load_lock` and `_cold_load_lock` respectively,
        and `lock_held=True` skips the latter), both load, and both arrive here
        with the same unchanged epoch. Without it the second publish overwrites
        the first and orphans ~3 GB.
        """
        if epoch != self._load_epoch or self._tts is not None:
            return False
        self._last_used = time.monotonic()
        self._tts = tts
        self._torch = torch_module
        self._resolved_device = device
        # Keep the shared `self._device` in step with the card the model is
        # ACTUALLY on (#1730 gap 3).
        self._device = device
        self._use_half = use_half
        self._speakers = speakers
        return True

    def unload(self) -> None:
        """Drop references to the loaded XTTS model and free GPU memory.
        Used by POST /unload when the UI's Stop button fires (or when the
        Analysing screen's Load button auto-evicts the TTS model to make
        room for the analyzer LLM). Idempotent — safe to call when nothing
        is loaded, though "nothing loaded" isn't a true no-op (#1918): it
        still bumps `_load_epoch`, which cancels any cold load currently
        in flight.

        Acquires `_synth_lock` before nulling — mirrors `QwenEngine.unload()`
        and for the same reason (Task 8a, folded from Task 8's review;
        arrived at independently on `main` as #1894, where the route offloads
        both this and /synthesize to the worker pool so they genuinely
        overlap): `synthesize()`'s forward re-dereferences the model AFTER
        the (possibly multi-second) `tts()` / `_infer_from_latents()` call
        returns (e.g. to read `synthesizer.output_sample_rate`), all still
        inside its own `with self._synth_lock:` block. Without this lock, a
        racing `/unload` could null `self._tts` mid-forward — killing the
        request with an `AttributeError` AFTER the expensive GPU work already
        ran — and would leave the in-flight thread holding the old model past
        the null, so the `gc.collect()` + `empty_cache()` in
        `_reclaim_after_drop` can't reclaim its VRAM; the next idempotent
        `/load` (seeing `self._tts is None`) would then allocate a SECOND
        copy. Taking `_synth_lock` here makes `unload` wait for any in-flight
        forward to finish and drop its own reference first.

        MUST NOT be called while already holding `_synth_lock` (it is a
        non-reentrant threading.Lock) — only the /unload route calls this,
        and it holds no lock. An internal holder that needs the same teardown
        calls `_drop_model_locked()` and then `_reclaim_after_drop()` once it
        has released the lock; `maybe_free_idle` is the one such caller.

        Deliberately does NOT clear `_latents_cache` — contrast
        `QwenEngine.unload()`, which DOES clear its analogous
        `_prompt_cache`. The two caches are not analogous: Qwen's cached
        clone prompts are GPU tensors that would otherwise survive the
        `empty_cache()` in `_reclaim_after_drop` (see that method's own
        docstring), while
        every `_latents_cache` entry is loaded via `_load_voice_latents`
        with `map_location='cpu'` — it never holds VRAM, so clearing it here
        would free no GPU memory, only force the next cloned-voice request
        to re-`torch.load` its `.pt` for no benefit. `unload` is a
        VRAM-reclaim operation, not an erasure one: Property 2 ("erasure is
        total") is owned by `POST /xtts/evict-voice` (`_bump_evict_epoch`),
        which DOES pop this cache and is deliberately NOT gated on
        `self._tts` being loaded (see that route's docstring) — a voice
        revoked via evict-voice cannot render through a stale entry
        surviving an `unload`, because revoke and unload are independent
        paths and only evict-voice sits on the revoke path."""
        with self._synth_lock:
            # Bump UNCONDITIONALLY (#1918) — a Stop pressed during a cold load
            # must cancel that load even though there is nothing to drop yet
            # (`_tts` is still `None`, so `_drop_model_locked` below early-outs
            # without reaching its own bump). Without this, a Stop mid-load is
            # invisible to `_ensure_loaded`'s epoch check and its publish lands
            # on top of the (no-op) unload.
            self._load_epoch += 1
            dropped, torch_module = self._drop_model_locked()
        if dropped:
            self._reclaim_after_drop(torch_module)

    def _drop_model_locked(self) -> tuple[bool, Any]:
        """Reset every field the loaded model owns. CALLER MUST HOLD
        `_synth_lock`. Returns `(dropped, torch_module)` — the torch handle is
        returned rather than used here because the reclaim runs outside the
        lock (see `_reclaim_after_drop`).

        Split out (#1894) so `maybe_free_idle` reuses the FULL teardown rather
        than nulling `_tts` inline the way QwenEngine's
        `maybe_free_idle_design` does. Qwen can null inline because `_design`
        carries no paired state; Coqui's teardown also restores
        `self._device = self._requested_device` (the #1730 gap-3 fix), and
        skipping it would leave the next lazy /synthesize cold-loading onto
        the last admitted card, bypassing placement entirely.
        """
        if self._tts is None:
            return (False, None)
        torch_module = self._torch
        self._tts = None
        self._torch = None
        self._speakers = []
        self._resolved_device = "cpu"
        # Restore the env pref (#1730 gap 3): `_ensure_loaded` overwrote
        # `self._device` with the resolved card, so a later flag-off reload must
        # re-resolve from the ORIGINAL request (e.g. 'auto'), not the last card.
        self._device = self._requested_device
        self._use_half = False
        # A model was actually dropped (as opposed to unload()'s own
        # unconditional bump above, which covers the "nothing loaded yet"
        # case) — bump again so `maybe_free_idle`, which reaches this method
        # WITHOUT going through unload(), also invalidates a stale epoch
        # snapshot (#1918). This can't fire MID-load — `maybe_free_idle`
        # fast-outs on `self._tts is None`, and `_tts` stays `None` for the
        # whole load until the publish — so the reachable case is the
        # two-concurrent-loaders interleaving: loader A publishes, an idle
        # `maybe_free_idle` then evicts A's model, and loader B — which
        # snapshotted its epoch before either event — must not read `_tts is
        # None` again as licence to publish on top of that evict. See
        # test_a_second_concurrent_loader_does_not_overwrite_the_first.
        self._load_epoch += 1
        return (True, torch_module)

    def _reclaim_after_drop(self, torch_module: Any, reason: str = "unloaded") -> None:
        """Host-RAM + VRAM reclaim for a model just dropped. MUST run with
        `_synth_lock` RELEASED — not to protect the event loop (since plan
        273 T2/T4, every caller reaches this via `asyncio.to_thread`, so it
        already runs off the loop regardless of the lock); it's released
        because holding `_synth_lock` across this multi-second reclaim would
        block concurrent synth calls that only need the lock briefly, for no
        benefit.

        `reason` names what happened, for the closing log line only — a real
        `unload()` (the default) reads differently from a discarded cold load
        or an idle evict (#1918 review): the discard path's own call can run
        MINUTES after the click that triggered it (once the ~90s load
        finally returns), and a hardcoded "unloaded" there reads as a
        spurious second unload in logs/tts.log.
        """
        # Break the dropped model's reference cycles NOW (see
        # _reclaim_host_and_vram) — nn.Module graphs aren't refcount-freed, and
        # a lagging cyclic GC under load is what leaked host RAM (2026-05-30).
        gc.collect()
        # `_empty_torch_cache` releases the cached allocator blocks
        # back to the driver, making the freed VRAM visible to other processes
        # immediately — the whole point of the auto-evict-on-load flow.
        if torch_module is not None:
            try:
                _empty_torch_cache(torch_module)
            except Exception as e:
                log.warning("emptying torch's cache failed (%s) — model is dropped, VRAM will free on GC.", e)
        log.info("Coqui model %s.", reason)

    def _bump_evict_epoch(self, voice_id: str) -> bool:
        """Invalidate any cached (or in-flight) latents load for `voice_id`
        (fs-38 Wave 3c, Task 10's cache-epoch contract). Task 11 wires an
        HTTP route to this, mirroring `/qwen/evict-voice` — called on a
        clone revoke/purge so a stale in-process cache entry can't keep
        serving an erased voice (Property 2: erasure is total, including
        this cache). Also invalidates a `torch.load` that is CURRENTLY in
        flight for this voice: `_load_voice_latents` captures the epoch
        before reading the .pt and re-checks it under `_latents_lock`
        immediately before installing — bumping it here mid-load means that
        load discards its result instead of caching it. Idempotent/cheap —
        safe to call for a voice_id with no cached entry.

        Returns True iff a resident cache entry was actually dropped by THIS
        call (GATE 1 MIN-3). The return value is computed inside the same
        `_latents_lock` critical section as the pop so it cannot disagree with
        it: `/xtts/evict-voice` used to read membership in one acquisition and
        pop in a second, so a `_load_voice_latents` installing this voice in
        the gap made the route answer `evicted: false` for a call that did in
        fact evict an entry. `/qwen/evict-voice` has always done the pop and
        the flag in one critical section; this now matches. Callers that only
        want the invalidation (e.g. `clone_voice`'s re-clone path) may ignore
        it. Lock discipline (GATE 2 A-2 — corrected; this used to claim the
        opposite): this takes `_latents_lock` alone when called from the
        `/xtts/evict-voice` route, but `clone_voice`'s re-clone path calls it
        from INSIDE `with self._synth_lock:` — nested, not standalone. Either
        way the sidecar's established `_synth_lock` -> `_latents_lock`
        ordering holds; `_latents_lock` is never held while acquiring
        `_synth_lock`, so there is no inversion and no deadlock."""
        with self._latents_lock:
            self._evict_epoch[voice_id] = self._evict_epoch.get(voice_id, 0) + 1
            return self._latents_cache.pop(voice_id, None) is not None

    def _load_voice_latents(self, voice_id: str) -> tuple[Any, Any, int]:
        """Return (gpt_cond_latent, speaker_embedding, epoch) for a cloned
        XTTS voice — an in-memory cache hit, or a `torch.load` of the
        persisted `.pt` on a miss. Raises `VoiceNotDesignedError` if this
        voice was never cloned (no `.pt` on disk).

        `epoch` is `_evict_epoch[voice_id]` captured ATOMICALLY with the
        cache read/install (same `_latents_lock` critical section) — Task
        11a's caller re-checks it immediately before the GPU forward
        (`synthesize`'s cloned-voice branch, right before
        `_infer_from_latents`), and that re-check would itself race an
        evict landing in the gap if it had to re-derive "the epoch this
        load is valid as of" after the fact instead of receiving it here.

        Epoch-safe (`[AC-C7][ADV-M1]`): `purgeCloneArtifacts` is
        files-first / evict-last (delete the `.pt`, THEN best-effort POST
        the sidecar evict). A naive read-cache -> isfile -> torch.load
        (seconds) -> write-cache sequence lets a load that already passed
        the isfile check land AFTER a concurrent evict lands — a revoked
        voice would stay renderable from RAM until process restart, which
        is exactly the never-silent-substitution property (Property 1) this
        whole wave exists to protect. Capturing `_evict_epoch[voice_id]`
        BEFORE the isfile check, then re-comparing it under `_latents_lock`
        immediately before installing into `_latents_cache`, closes that
        window: if `_bump_evict_epoch` landed anywhere in between, the
        freshly-loaded tensors are discarded (never cached) and this call
        raises instead of returning them.

        NOT held under `_synth_lock` — this can block on disk I/O for
        seconds and must not stall a concurrent unrelated /synthesize's GPU
        forward. Mirrors QwenEngine._load_voice_prompt's own choice to
        release its cache lock across `torch.load`."""
        with self._latents_lock:
            cached = self._latents_cache.get(voice_id)
            if cached is not None:
                return cached[0], cached[1], self._evict_epoch.get(voice_id, 0)

        epoch_before = self._evict_epoch.get(voice_id, 0)
        pt_path, _json_path = self._voice_paths(voice_id)
        if not os.path.isfile(pt_path):
            raise VoiceNotDesignedError(
                f"Voice '{voice_id}' has not been cloned yet (no cached latents). "
                "Clone it first via POST /xtts/clone-voice."
            )

        import torch  # noqa: PLC0415  — never `self._torch`, unload() nulls it (AC-I3)

        # map_location='cpu' is required, not an optimisation: latents are
        # persisted as CUDA tensors on whichever device DERIVED them
        # (get_conditioning_latents runs on `self.device` at clone time,
        # xtts.py:361-370), and capacity-aware placement can derive on
        # cuda:1 while this process later synthesises on cuda:0 — a bare
        # `torch.load` would try to materialise cuda:1 tensors on a process
        # that may not even have that card. `inference()` moves both
        # tensors to `self.device` anyway (xtts.py:505-506), so loading onto
        # cpu first costs nothing extra `[AC-I1]`.
        #
        # weights_only=True is CHOSEN, not inherited (GATE 1 MIN-1): what
        # `clone_voice` persists here is `{"gpt_cond_latent": tensor,
        # "speaker_embedding": tensor}` (see `_atomic_torch_save`'s call site)
        # — plain tensors in a plain dict, which the safe unpickler loads
        # verbatim. `pt_path` is derived from a CALLER-SUPPLIED `voice` field,
        # so leaving the arbitrary-code-execution unpickler enabled would make
        # any file that lands at `voices/xtts/<sanitised>.pt` executable at
        # load time.
        try:
            saved = torch.load(pt_path, map_location="cpu", weights_only=True)
            latents = (saved["gpt_cond_latent"], saved["speaker_embedding"])
        except Exception as e:
            _raise_voice_load_failed(voice_id, e)

        with self._latents_lock:
            if self._evict_epoch.get(voice_id, 0) != epoch_before:
                # A purge landed while this torch.load was in flight — refuse
                # to install a load that's already stale. Property 1: never
                # silently render a revoked voice from RAM.
                raise VoiceNotDesignedError(
                    f"Voice '{voice_id}' was revoked while its latents were loading."
                )
            self._latents_cache[voice_id] = latents
        return latents[0], latents[1], epoch_before

    def maybe_free_idle(self, ttl_seconds: float) -> bool:
        """Free the resident XTTS model when it has been idle longer than
        `ttl_seconds`. Returns True if it freed. Driven by `_idle_evict_steps` on
        the admission path (#1894) — Coqui deliberately has NO background
        watchdog, unlike the Qwen/ASR/ECAPA idle-evicts, so this only ever
        runs when another op is genuinely starved for VRAM.

        The idle test is re-validated UNDER `_synth_lock` and skipped while a
        synth is in flight, so admission can never free the model out from
        under an active forward. Mirrors
        `QwenEngine.maybe_free_idle_design`, with one deliberate difference:
        it calls `_drop_model_locked()` rather than nulling `_tts` inline,
        because Coqui's teardown also restores `_device` (#1730 gap 3) and
        clears the cached speaker manifest.

        The reclaim runs AFTER the lock is released, and this method is called
        synchronously on the event loop by `_idle_evict_steps` — see
        `_reclaim_after_drop`.

        COQUI-RESIDENCY-POLICY — this is mechanism B (sidecar, demand-driven,
        reactive): one step in the generic `_idle_evict_steps` admission
        ladder. Node also evicts Coqui proactively at generation-plan phase
        boundaries via `evictCoquiForQwenPhase` / `evictQwenForCoquiPhase`
        in `server/src/tts/synthesise-chapter.ts` — this method is therefore
        not the only path that drops the model. The keep-both ruling and the
        full cross-reference are in
        `docs/features/264-vram-aware-gpu-placement.md`.
        """
        # Cheap, lock-free fast-outs first: nothing loaded, mid-forward, or
        # used recently. Skipping the lock here matters — a forward can run
        # for seconds and admission must not block on it.
        if self._tts is None or self._in_flight.busy:
            return False
        if time.monotonic() - self._last_used <= ttl_seconds:
            return False
        # Re-validate under the lock: `synthesize` claims `_in_flight`
        # and refreshes `_last_used` BEFORE taking the lock, so a check that
        # still finds it idle here cannot be racing a forward.
        with self._synth_lock:
            if self._tts is None or self._in_flight.busy:
                return False
            if time.monotonic() - self._last_used <= ttl_seconds:
                return False
            dropped, torch_module = self._drop_model_locked()
        if not dropped:
            return False
        self._reclaim_after_drop(torch_module, reason="freed (idle)")
        return True

    def synthesize(
        self, model: str, voice: str, text: str, language: Optional[str] = None,
        device: Optional[str] = None,
    ) -> SynthResult:
        # Load OUTSIDE the lock: a cold XTTS pull is ~90 s and must not hold
        # off /unload (the Stop button) for its duration. `_ensure_loaded`
        # single-flights it under `_cold_load_lock` (Wave 3c Task 8) and takes
        # `_synth_lock` only to publish (#1918), so calling it here rather than
        # inside the `with self._synth_lock:` blocks below keeps those blocks a
        # fresh, non-reentrant acquisition. `device` (#6417) is the admitted
        # card for a cold load, here and in the re-ensure below.
        self._ensure_loaded(model, device=device)
        # Claim BEFORE the acquire (#1894). The counter alone is NOT enough and
        # neither is the timestamp — `QwenEngine.design_voice` spells out the
        # same TOCTOU for Qwen: an evict can read a stale `_last_used` and free
        # the model in the gap between the ensure above and the forward's
        # acquire. The pair (`_in_flight` claimed here + the re-ensure below)
        # closes it. `InFlightCounter.claim()` decrements in its own `finally`,
        # so a failing forward can't leave the guard stuck — and it is the SAME
        # object `maybe_free_idle` reads (`.busy`), which is the only thing that
        # makes a claim mean anything. `clone_voice` claims the same counter.
        with self._in_flight.claim():
            self._last_used = time.monotonic()
            # Re-stamp on the way out in an INNER finally, BEFORE the claim's
            # own decrement runs (#1917) — `maybe_free_idle` is called with
            # `ttl=0.0` from the admission path, so a decrement that lands
            # before this re-stamp leaves a window where `.busy` reads False
            # while `_last_used` is still the pre-forward value, which reads
            # as "idle" and gets evicted.
            try:
                # Re-ensure AFTER the claim: an admission-path `maybe_free_idle`
                # can free the model in the gap between the ensure above and the
                # claim, so a call that entered warm can find `_tts` already
                # None. No-op on the warm path (`_ensure_loaded` early-returns
                # when `_tts` is set).
                #
                # This call sits OUTSIDE `with self._synth_lock:`. The fs-38
                # Wave 3c merge (#1936) moved it here from inside the lock with
                # `lock_held=True` — that was the last production caller of
                # that path (plan 273 §1.2); only a test drives `lock_held=True`
                # now. It cannot go back inside, for a structural reason:
                # `_synthesize_claimed` below does not run under one
                # enclosing acquisition — its cloned-voice branch must do
                # seconds of latents disk I/O OFF the lock and take
                # `_synth_lock` only around the GPU forward — so there is no
                # single block to put a re-ensure inside. Pushing it into
                # either branch's own block instead would DEADLOCK:
                # `threading.Lock` is non-reentrant and `_ensure_loaded`'s
                # publish acquires `_synth_lock` itself. Sibling engines'
                # `_ensure_loaded` is lock-free too (QwenEngine, WhisperEngine
                # — the latter also moved its re-ensure outside its lock,
                # plan 273 T7) and re-ensures at the same outside-the-lock
                # spot. Do NOT "fix" this into looking asymmetric by moving
                # this line under the lock.
                #
                # What that costs: a window between this line and each branch's
                # `with self._synth_lock:` below. `maybe_free_idle` cannot use
                # it — it declines while `_in_flight.busy`, both in its
                # lock-free fast-out and again under the lock — so only an
                # explicit `/unload` (the user pressing Stop) can win it, and
                # both forwards below re-read `self._tts` under the lock and
                # fail LOUD rather than asserting if they lost that race.
                self._ensure_loaded(model, device=device)
                return self._synthesize_degen_guarded(model, voice, text, language)
            finally:
                self._last_used = time.monotonic()

    def _synthesize_degen_guarded(
        self, model: str, voice: str, text: str, language: Optional[str] = None
    ) -> SynthResult:
        """Wraps `_synthesize_claimed` with the Coqui output-degeneracy guard
        (#2026 defect 3 — see `_coqui_synth_is_degenerate`'s module-level
        docstring for the detection rationale and how it differs from the
        Qwen guard's own escalation).

        Called from inside `synthesize`'s `_in_flight.claim()` block, so a
        retry here needs no re-`_ensure_loaded()` of its own: the model can't
        be evicted out from under an in-flight claim, and XTTS's forward
        itself is already guarded by `_synth_lock` inside `_synthesize_claimed`
        (both branches). Each attempt is a fresh call — for the cloned-voice
        branch that re-reads the cached latents (cheap, no re-derive) and
        re-runs the GPU forward with a fresh stochastic draw; for the
        catalogue branch, just a fresh forward.
        """
        for attempt in range(1, _COQUI_DEGEN_SYNTH_ATTEMPTS + 1):
            result = self._synthesize_claimed(model, voice, text, language)
            audio_ms = _audio_duration_ms(np.frombuffer(result.pcm, dtype="<i2"), result.sample_rate)
            if not _COQUI_DEGEN_GUARD_ENABLED or not _coqui_synth_is_degenerate(text, audio_ms):
                return result
            if attempt < _COQUI_DEGEN_SYNTH_ATTEMPTS:
                log.warning(
                    "coqui synth degenerate (attempt %d/%d): voice=%s text_len=%d "
                    "audio_ms=%.0f — implausibly short audio for the input; "
                    "retrying with a fresh stochastic draw (no reload needed).",
                    attempt, _COQUI_DEGEN_SYNTH_ATTEMPTS, voice, len(text), audio_ms,
                )
                continue
            log.warning(
                "coqui synth STILL degenerate after %d attempts: voice=%s text_len=%d "
                "audio_ms=%.0f — no model reload/recycle to try (XTTS's failure "
                "here is a per-call sampling fluke, not a corrupted resident "
                "model); failing this request loud rather than shipping it.",
                _COQUI_DEGEN_SYNTH_ATTEMPTS, voice, len(text), audio_ms,
            )
            raise RuntimeError(
                f"Coqui synth degenerate (implausibly short audio: {audio_ms:.0f}ms "
                f"for {len(text)} chars) persisted across {_COQUI_DEGEN_SYNTH_ATTEMPTS} "
                "attempts."
            )
        # Unreachable (the final attempt always returns or raises above); present so
        # a static analyzer sees a definite return on every path.
        raise AssertionError("unreachable: degeneracy loop exited without returning")

    def _synthesize_claimed(
        self, model: str, voice: str, text: str, language: Optional[str] = None
    ) -> SynthResult:
        """The forward itself. CALLER MUST have claimed `_in_flight` and
        re-ensured the model — see `synthesize`.

        Does NOT hold `_synth_lock` on entry, unlike `main`'s
        `_synthesize_locked` which this replaces: the cloned-voice branch below
        has to run `_load_voice_latents` (disk I/O, seconds) OFF the lock — its
        own docstring's stated requirement — and take `_synth_lock` only around
        the GPU forward. So each branch acquires the lock for itself rather
        than the whole body running under one acquisition.

        Each branch then binds `self._tts` to a local up front (#1894) so the
        forward never re-reads an attribute a concurrent unload could null.
        That local capture is a cheap invariant, NOT the race guard — the guard
        is the caller's `_in_flight` claim plus its re-ensure. Because the
        re-ensure sits OUTSIDE the lock here (see `synthesize`), an explicit
        `/unload` landing in the gap is reachable, so each capture is checked
        with a loud `RuntimeError` rather than a bare `assert`, which `-O`
        strips.
        """
        effective_language = language or self._language

        # Cloned-voice branch — MUST precede the `self._speakers` membership
        # check below: `xtts-<uuid>` is never in the loaded model's manifest,
        # so without this branch a cloned-voice request would fall through
        # and silently substitute FALLBACK_SPEAKER (Property 1 violation).
        # Gated on the storage-key prefix (`XTTS_KEY_PREFIX`) — every
        # `xtts-<uuid>` request reaching this engine came from
        # `cloneStorageKey('coqui', uuid)` (clone-engines.ts), for EITHER a
        # provenance==='cloned' OR a provenance==='designed' slot: fs-38
        # Wave 3c Task 20a gave Coqui a "designed" voice concept too
        # (`libraryVoiceForEngine` mints this same `xtts-<uuid>` shape for
        # both provenances — Task 16 review), so the prefix alone no longer
        # tells you which. This branch has NO catalogue fallback either way —
        # `_load_voice_latents` raises `VoiceNotDesignedError` (below) if the
        # `.pt` is missing, unconditionally. On the CHAPTER-RENDER path, the
        # Node side's pre-render pre-pass (`resolveDesignedVoicesForChapter`'s
        # coqui arm, clone-voice-resolver.ts) removes a designed voice's coqui
        # slot ahead of synth so a raise here doesn't kill a chapter that
        # could have rendered on a catalogue voice (D-F's fail-SOFT arm).
        #
        # GATE 1 I-3 — that pre-pass is NOT a guarantee this branch never
        # fires on a chapter render, and this comment used to claim it was
        # ("only ever reaches this engine with cached latents actually
        # available"). It is the same overclaim already corrected on the Node
        # side's twin guard (`server/src/tts/sidecar.ts`, the
        # `x-voice-substituted-from` branch); keep the two readings the same.
        # The pre-pass drops the slot only when there is NO artifact on disk
        # AND the voice-library entry does not read `cloned`
        # (clone-voice-resolver.ts's `if (!ptExists && entry?.provenance !==
        # 'cloned')`). Two deliberate exceptions follow from that:
        #   - a STALE-but-present `.pt` is kept rather than downgraded (it
        #     still renders correctly today), so the slot survives;
        #   - an entry reading `cloned` with no artifact at all keeps its slot
        #     ON PURPOSE — soft-removing a real person's voice would be a
        #     Property-1 substitution, so D-F's fail-LOUD arm applies and the
        #     raise below IS the intended outcome, not a leak.
        # So a chapter-render `xtts-<uuid>` can still arrive here with no
        # cached latents; that is by design, and this branch is what makes it
        # loud. The pre-pass also does NOT run ahead of every caller —
        # `routes/voice-sample.ts` and the voice-
        # library `/sample` route reach this engine directly with a
        # `pickVoiceForEngine`-resolved `xtts-<uuid>`, so THIS branch (the
        # `.pt`-presence check below) is still the only thing standing
        # between those callers and a stranded designed voice. A
        # non-`xtts-`-prefixed request (a baked catalog speaker name, or any
        # other id) skips this branch entirely and falls through to the
        # existing fail-soft substitution logic, unchanged.
        #
        # The prefix test is CASE-FOLDED (GATE 1 sweep — third instance of
        # this class: Task 10a fixed the first in voice-override-linked.ts,
        # the C4 fix the second). `_voice_paths` builds `f"{safe}.pt"` and
        # `_load_voice_latents` does `os.path.isfile` on it, and NTFS/APFS
        # resolve paths case-insensitively — so on this project's primary dev
        # box `XTTS-<uuid>` IS `xtts-<uuid>.pt` on disk. A case-SENSITIVE gate
        # sent `XTTS-<uuid>` straight past this branch into the catalogue
        # substitution path below, and the Node-side fail-loud guard
        # (`tts/sidecar.ts`'s `substitutedFrom.startsWith('xtts-')`) missed it
        # for the identical reason — both layers blind to the same input,
        # which is precisely what defence-in-depth must not do.
        #
        # A case-varied PREFIX is then rejected outright rather than
        # normalised, and the raw `voice` stays the key for every downstream
        # lookup. Both halves of that are deliberate:
        #   - Normalising (`_load_voice_latents(voice.lower())`) would lower
        #     the UUID too, and a mixed-case uuid is legitimate — Node derives
        #     the path from its OWN `cloneStorageKey`, so on a case-SENSITIVE
        #     filesystem the sidecar would look for a file Node never wrote,
        #     and `purgeCloneArtifacts` would delete a path the cache no
        #     longer matches. Writing and reading must agree byte-for-byte
        #     with Node's key.
        #   - Folding only the TEST and then caching under the raw string
        #     would key `_latents_cache`/`_evict_epoch` by `XTTS-<uuid>`,
        #     so a render warmed that way would survive a revoke of
        #     `xtts-<uuid>` — trading a substitution hole for a Property 2
        #     one.
        # Failing loud costs nothing real: the only shipped producer
        # (`derive-engine-artifact.ts` / `cloneStorageKey`) always emits the
        # canonical lower-case prefix, and `/xtts/clone-voice` requires it on
        # the write side for the same reason.
        if voice.lower().startswith(self.XTTS_KEY_PREFIX):
            if not voice.startswith(self.XTTS_KEY_PREFIX):
                raise VoiceNotDesignedError(
                    f"Voice '{voice}' is not a canonical cloned-voice key — the "
                    f"'{self.XTTS_KEY_PREFIX}' prefix is case-sensitive. Refusing rather than "
                    "falling through to catalogue substitution."
                )
            # GATE 1 MIN-2 — this runs AFTER `_ensure_loaded` released
            # `_synth_lock` and BEFORE the `with self._synth_lock:` below, so a
            # racing `POST /unload` (Stop button, or the Analysing screen
            # auto-evicting Coqui for the analyzer LLM) can null `self._tts`
            # exactly here. Reading `self._tts` TWICE — once for the assert,
            # once for the deref — meant the second read could see None: an
            # `AssertionError`, or under `python -O` (asserts stripped) an
            # `AttributeError: 'NoneType' object has no attribute
            # 'synthesizer'`, either way a generic 500 mid-render.
            #
            # Fixed with a single local capture rather than by taking
            # `_synth_lock`: holding the lock here would serialise this read
            # behind any in-flight multi-second forward and so delay the
            # `_load_voice_latents` disk read below, which that method's own
            # docstring deliberately keeps OFF the lock. The capture is
            # atomic under the GIL, and keeping our own reference means the
            # model object cannot be torn out from under the deref.
            #
            # `del tts` is load-bearing, not tidiness: a local reference held
            # across the (seconds-long) latents load + forward would keep the
            # OLD model alive past `unload()`'s `self._tts = None`, so its
            # `gc.collect()` + `empty_cache()` could not reclaim that VRAM and
            # the next idempotent `/load` would allocate a SECOND copy — the
            # exact leak `unload()`'s docstring describes. Only the extracted
            # list of language codes outlives this block.
            tts = self._tts
            if tts is None:
                raise RuntimeError(
                    "Coqui model was unloaded before this render started — reload it and retry."
                )
            supported_languages = list(tts.synthesizer.tts_model.config.get("languages", []))
            del tts
            # Config-faithful language gate `[AC-C3]` — mirrors `Xtts.synthesize`'s
            # own guard (xtts.py:422-423) EXACTLY, quirk included: that upstream
            # assert is `"zh-cn" if language == "zh" else language in
            # self.config.languages`, which — because "zh-cn" is a non-empty
            # string and therefore always truthy — always accepts language="zh"
            # regardless of whether the loaded model's config actually lists it.
            # The low-level `inference()` `_infer_from_latents` calls skips this
            # check entirely (its own docstring), so without it here an
            # unsupported language would reach deep into the GPT forward before
            # failing, instead of failing loud with an actionable error now.
            language_ok = (
                True if effective_language == "zh" else effective_language in supported_languages
            )
            if not language_ok:
                # GATE 1 MIN-4 — a DISTINCT error type, not a bare
                # `VoiceNotDesignedError`: /synthesize maps the latter to
                # "Voice '<v>' has not been designed yet", whose implied remedy
                # (clone it again) is wrong and cannot help — the voice IS
                # cloned, the loaded model just can't speak this language.
                # Subclasses `VoiceNotDesignedError` so every OTHER handler
                # keeps treating it exactly as before (fail loud, no
                # catalogue fallback — Property 1); only /synthesize, which
                # catches this narrower type first, reports the real reason.
                raise VoiceLanguageUnsupportedError(
                    f"Voice '{voice}' cannot render in language '{effective_language}' — "
                    f"not supported by the loaded XTTS model (supported: {supported_languages})."
                )
            gpt_cond_latent, speaker_embedding, latents_epoch = self._load_voice_latents(voice)
            # `_infer_from_latents` must be called under `_synth_lock` (its own
            # docstring) — the shared helper Task 9 built so a cloned voice
            # renders identically whether reached via clone_voice's audition or
            # this cached-latents synth branch.
            with self._synth_lock:
                # A loud guard, not `assert self._tts is not None` (GATE 1
                # MIN-2): `_load_voice_latents` above releases `_latents_lock`
                # across its own (possibly slow) disk I/O before this lock is
                # even acquired, so an explicit `/unload` (Stop button /
                # analyzer auto-evict) landing in that gap is reachable — it
                # checks only `_synth_lock`, not any in-flight claim. A bare
                # assert is stripped under `python -O`, and even live it
                # reads as a programmer error rather than a reachable runtime
                # race.
                if self._tts is None:
                    raise RuntimeError(
                        "Coqui model was unloaded before this render started — reload it and retry."
                    )
                # Task 11a — re-check the epoch here, immediately before the
                # GPU forward: `_load_voice_latents` can return well before
                # this lock is acquired (it releases `_latents_lock` across
                # its own I/O), so an evict landing in that gap was
                # otherwise never observed again — the forward would run
                # anyway and `/xtts/evict-voice` reporting success would NOT
                # mean rendering stopped (Property 2). This closes the
                # window down to the (unavoidable, undetectable) gap between
                # this check and the `_infer_from_latents` call immediately
                # below it — it does NOT abort a forward already inside
                # `tts_model.inference()` by the time an evict lands; an
                # evict landing after this check passes still lets that
                # in-flight GPU call finish and its audio be returned.
                with self._latents_lock:
                    if self._evict_epoch.get(voice, 0) != latents_epoch:
                        raise VoiceNotDesignedError(
                            f"Voice '{voice}' was revoked while a render was in "
                            "flight — aborted before the GPU forward."
                        )
                audio, sample_rate = self._infer_from_latents(
                    gpt_cond_latent, speaker_embedding, text, effective_language
                )
            pcm = _float_audio_to_int16_le(audio)
            # Never substituted — a cloned voice renders as itself or fails
            # loud above (Property 1). `substituted_from` stays None.
            return SynthResult(pcm=pcm, sample_rate=sample_rate, substituted_from=None)

        # Serialise the forward — see `_synth_lock` in __init__ (the XTTS
        # model isn't thread-safe for concurrent `tts()` calls, mirroring
        # QwenEngine's Base model). NOT nested with `_ensure_loaded` above:
        # that call already acquired and released `_synth_lock` internally
        # before returning, so by this point the load is guaranteed complete
        # and re-acquiring here is a fresh, non-reentrant acquisition.
        with self._synth_lock:
            # Bind `self._tts` to a local up front (#1894) so the forward — and
            # the `output_sample_rate` read after it — never re-reads an
            # attribute a concurrent unload could null. This is a LOUD guard,
            # not a bare `assert tts is not None` — `synthesize`'s re-ensure
            # sits just outside this lock (see its comment — `_ensure_loaded`
            # self-locks and is non-reentrant), so an explicit `/unload`
            # landing in that gap is reachable. Under `python -O` a bare
            # assert is stripped and the next line would raise
            # `AttributeError: 'NoneType' object has no attribute 'tts'`
            # — the same GATE 1 MIN-2 defect already fixed on the cloned-voice
            # branch above.
            tts = self._tts
            if tts is None:
                raise RuntimeError(
                    "Coqui model was unloaded before this render started — reload it and retry."
                )
            # Pre-flight validation. If the caller's `voice` isn't in this
            # model's manifest, substitute the fallback rather than letting
            # XTTS fail with a cryptic embedding index error mid-chapter. The
            # actual_voice carries forward into the synth so the swap is
            # invisible at the protocol level except for the
            # X-Voice-Substituted-From header set by the route handler.
            actual_voice = voice
            substituted_from: Optional[str] = None
            if self._speakers and voice not in self._speakers:
                substituted_from = voice
                actual_voice = (
                    self.FALLBACK_SPEAKER
                    if self.FALLBACK_SPEAKER in self._speakers
                    else self._speakers[0]
                )
                log.warning(
                    "Speaker '%s' not in XTTS v2 manifest — substituting '%s'. "
                    "Update the Node-side voice catalog (server/src/tts/voice-mapping.ts) "
                    "to remove this name. Valid sample: %s",
                    voice, actual_voice, ", ".join(self._speakers[:8]),
                )

            # XTTS returns a list[float] at the model's sample rate. We convert
            # to int16 LE bytes here so the network payload is half the size of
            # float32 (and Node side already speaks 16-bit PCM).
            #
            # fp16 path: wrap inference in `torch.autocast`. Unlike a global
            # `model.half()`, autocast leaves LayerNorm + input tensors in fp32
            # (where mixed-precision would otherwise hit `expected Float but found
            # Half`) and casts only the matmul/attention ops that benefit from
            # tensor cores. This is the supported PyTorch pattern for fp16
            # inference on a model that wasn't trained mixed-precision.
            if self._use_half and self._torch is not None:
                with self._torch.autocast(device_type="cuda", dtype=self._torch.float16):
                    audio = tts.tts(
                        text=text,
                        speaker=actual_voice,
                        language=effective_language,
                    )
            else:
                audio = tts.tts(
                    text=text,
                    speaker=actual_voice,
                    language=effective_language,
                )
            sample_rate = int(getattr(tts.synthesizer, "output_sample_rate", 24000))
        pcm = _float_audio_to_int16_le(audio)
        return SynthResult(pcm=pcm, sample_rate=sample_rate, substituted_from=substituted_from)

    def _infer_from_latents(
        self, gpt_cond_latent: Any, speaker_embedding: Any, text: str, language: str,
    ) -> tuple[Any, int]:
        """Config-faithful low-level XTTS inference from already-derived
        conditioning latents. Mirrors `Xtts.synthesize`'s own build of
        `inference_settings` — temperature/length_penalty/repetition_penalty/
        top_k/top_p pulled from the loaded model's config (`xtts.py:432-437`)
        — and its `enable_text_splitting=True` (`xtts.py:438` via `tts()`'s
        default, `api.py:300`). The bare low-level `Xtts.inference()` instead
        hardcodes temperature=0.75/repetition_penalty=10.0/top_p=0.85 and
        defaults `enable_text_splitting=False` (`xtts.py:448-462`), then
        asserts `text_tokens.shape[-1] < gpt_max_text_tokens` (`xtts.py:516`)
        — so a sentence that renders fine on a stock catalogue voice can
        hard-crash a cloned one. Deliberately does NOT replicate
        `Xtts.synthesize`'s `language in self.config.languages` guard (with
        its zh/zh-cn special case, `xtts.py:423`) — that validation is
        Task 10's stated scope for the cached-latents synth branch.

        CALLER MUST HOLD `_synth_lock` — this touches `self._tts` and does
        not serialise itself, mirroring how `synthesize()`'s own forward
        body lives inside its `with self._synth_lock:` block rather than
        behind a second acquisition (the lock is NON-REENTRANT). Shared by
        `clone_voice`'s audition preview and (from Task 10) the
        cached-latents `/synthesize` branch, so both render a cloned voice
        identically instead of one path hitting XTTS's low-fidelity
        low-level-API defaults.

        `enable_text_splitting=True` needs spacy (`requirements/base.txt`
        declares plain `spacy`, #2017) — `get_spacy_lang` raises `ImportError`
        without it. Belt-and-braces: an `ImportError` from the inference call
        is caught and retried with `enable_text_splitting=False`, logged
        loudly rather than silently, so a stale/broken venv degrades instead
        of 500ing outright. Do NOT flip the primary `True` above to `False`
        — this catch is a fallback, not the fix.

        Returns (audio, sample_rate).
        """
        # A loud guard, not `assert self._tts is not None` (GATE 1 MIN-2):
        # both callers document holding `_synth_lock` across their own
        # pre-check, but an explicit `/unload` checks only `_synth_lock` —
        # never any in-flight claim — so the same reachable-race shape
        # already fixed on the other bare asserts in this file applies here
        # too, and a bare assert would be stripped under `python -O`.
        tts = self._tts
        if tts is None:
            raise RuntimeError(
                "Coqui model was unloaded before this render started — reload it and retry."
            )
        tts_model = tts.synthesizer.tts_model
        config = tts_model.config
        inference_settings = {
            key: config.get(key, default)
            for key, default in (
                ("temperature", 0.75),
                ("length_penalty", 1.0),
                ("repetition_penalty", 10.0),
                ("top_k", 50),
                ("top_p", 0.85),
            )
        }
        try:
            result = tts_model.inference(
                text=text,
                language=language,
                gpt_cond_latent=gpt_cond_latent,
                speaker_embedding=speaker_embedding,
                enable_text_splitting=True,
                **inference_settings,
            )
        except ImportError as e:
            # Belt-and-braces (#2017): `enable_text_splitting=True` reaches
            # upstream's `get_spacy_lang`, which raises ImportError if spacy
            # isn't installed. spacy (and, for `ja`, SudachiPy +
            # sudachidict-core — #2038) are NOT in `requirements/base.txt`: they
            # ride the opt-in Coqui install's third pip step. A Coqui install made
            # before 1.15 lacks them, and the server adds them at boot (#4961,
            # `coqui-extras-autoinstall.ts`, before the sidecar starts); this
            # fires only if that did not (or could not) run, or the packages are
            # broken. The advice names the installer script, not "restart":
            # a restart retries nothing for a present-but-broken package with no
            # failed-check marker, or with auto-start off (#4961 M4).
            # Degrade LOUDLY rather than 500ing outright.
            # `enable_text_splitting=False` skips sentence splitting entirely,
            # which risks the `assert text_tokens.shape[-1] <
            # gpt_max_text_tokens` in `xtts.py:516` on very long input — a real
            # but rarer failure than every cloned-voice render 500ing.
            log.error(
                "Coqui text-splitting import failed (%s) — spacy%s missing or "
                "broken in the sidecar venv; retrying WITHOUT sentence "
                "splitting (enable_text_splitting=False). To fix it, run "
                "`node server/tts-sidecar/scripts/install-coqui.mjs --extras-only "
                "--force-reinstall` from the Castwright folder (it adds a missing "
                "package and repairs a broken one in place, leaving Coqui itself alone), "
                "then restart Castwright.",
                e,
                " / SudachiPy (the `spacy[ja]` extra)" if language == "ja" else "",
            )
            result = tts_model.inference(
                text=text,
                language=language,
                gpt_cond_latent=gpt_cond_latent,
                speaker_embedding=speaker_embedding,
                enable_text_splitting=False,
                **inference_settings,
            )
        sample_rate = int(getattr(tts.synthesizer, "output_sample_rate", 24000))
        return result["wav"], sample_rate

    def clone_voice(
        self,
        voice_id: str,
        ref_audio: Any,
        ref_sr: int,
        audition_text: str,
        language: Optional[str] = None,
        model: str = "xtts_v2",
        device: Optional[str] = None,
    ) -> SynthResult:
        """Derive engine-config-faithful XTTS conditioning latents from a
        CALLER-supplied reference clip and persist them for later
        cloned-voice synthesis (Task 10 reads what this writes). Mirrors
        QwenEngine.clone_voice's shape (distil -> persist -> audition), but
        XTTS has no transcript input — `get_conditioning_latents` is purely
        acoustic — and the low-level `tts_model` API is entered directly
        rather than through the catalogue `tts.tts()` wrapper `synthesize()`
        uses.

        D-C (design decision, do not reverse): latents are hand-rolled via
        `get_conditioning_latents` + `_atomic_torch_save`, NOT Coqui's
        built-in `CloningMixin` (`Xtts.clone_voice`/`_clone_voice`) — the
        built-in slugifies its own filename and writes it with a plain,
        non-atomic `torch.save`, so purge could not reliably reach it and a
        crash mid-write would leave a corrupt artifact.

        Does NOT seed any in-memory cache — Task 10 owns `_latents_cache`'s
        epoch contract. The derived tensors here live only as local
        variables and are dropped (GC-eligible) the moment this call
        returns; the only durable trace is the `.pt`/`.json` pair on disk,
        which Property 2's purge path already reaches via `_voice_paths`.
        """
        import torch  # noqa: PLC0415  — never `self._torch`, unload() nulls it (AC-I3)

        # (#1965) This `import TTS` runs BEFORE `_ensure_loaded` below, so on a
        # broken Coqui install it is the frame that raises — and it used to do
        # so without recording anything, leaving `coqui_import_ok` at None on
        # exactly the #1944 failure shape. Record the FAILURE here (any
        # exception class, per #1962 review finding 3) and re-raise unchanged.
        #
        # Deliberately does NOT record success: `import TTS` is a strictly
        # weaker import than the `from TTS.api import TTS` the flag documents —
        # the speechbrain lazy-proxy collision fires inside `TTS.api`'s own
        # import chain, which this package-level import never enters. Claiming
        # True off it would be the overclaim #1965 is about. The success case
        # needs no help anyway: `_ensure_loaded` on the next line does the real
        # import and records it either way.
        try:
            prepare_coqui_import()
            import TTS as _tts_pkg  # noqa: PLC0415
        except BaseException:
            _record_coqui_import_result(False)
            raise

        # (#1967, PR #1978) Deliberately OUTSIDE the recording wrapper above:
        # `xtts_audio_io` is our own shim, not the Coqui package, so a failure
        # here says nothing about whether coqui-tts imports. Recording it as
        # `coqui_import_ok = False` would be the same mis-attribution #1965
        # separated `torch` out of `_load_qwen_model` to avoid.
        from xtts_audio_io import patched_xtts_load_audio  # noqa: PLC0415

        self._ensure_loaded(model, device=device)
        # Claim BEFORE the acquire -- mirrors `synthesize()`'s TOCTOU guard
        # (GATE 2 A-1): the counter alone is not enough and neither is the
        # timestamp on its own. Without this, a warm-idle admission evict
        # (`_idle_evict_steps` -> `maybe_free_idle`) or an explicit `/unload` landing
        # in the gap between the ensure above and the `with self._synth_lock:`
        # below drops the model out from under this derive -- `maybe_free_idle`
        # declines while `_in_flight.busy` (both its lock-free fast-out and its
        # re-validation under the lock), and a fresh `_last_used` stops it
        # reading a stale idle timestamp.
        #
        # Claims the SAME `InFlightCounter` (#1917) `synthesize` and
        # `maybe_free_idle` use, not a private counter: a claim the evictor
        # does not read is not a claim. `claim()` decrements in its own
        # `finally`, so a failed derive can't leave the guard stuck, and the
        # `_last_used` re-stamp below sits in an INNER finally so it lands
        # BEFORE that decrement -- a decrement-then-restamp order leaves a
        # window where `.busy` reads False while `_last_used` is still the
        # pre-derive value, which the admission path's `ttl=0.0` call reads as
        # idle and evicts.
        with self._in_flight.claim():
            self._last_used = time.monotonic()
            try:
                # Re-ensure AFTER the claim -- see `synthesize()`'s identical
                # comment: an idle evict can still free the model in the narrow
                # gap between the ensure above and the claim just taken. No-op on
                # the warm path (`_ensure_loaded` early-returns when `self._tts`
                # is set).
                self._ensure_loaded(model, device=device)
                effective_language = (language or self._language).strip() or self._language

                # Serialise the derive AND the audition forward under the SAME lock
                # `synthesize()` uses (`_synth_lock` in __init__) — both touch the
                # shared `self._tts` model, and Task 8's over-serialization verdict
                # is intentional/spec-mandated (see `_synth_lock`'s docstring): a
                # concurrent /synthesize must never interleave with a derive-in-
                # flight against the same model object. Mirrors QwenEngine.clone_voice,
                # which holds `_synth_lock` across its own distil+persist+audition.
                with self._synth_lock:
                    # A loud guard, not `assert self._tts is not None` (GATE 2
                    # A-1): the claim above closes the admission-evict window, but
                    # an explicit `/unload` (Stop button / analyzer auto-evict)
                    # doesn't check `_in_flight` at all -- only `_synth_lock`
                    # -- so it can still win the gap between the re-ensure above and
                    # this acquisition. A bare assert here is the same GATE 1
                    # MIN-2 shape already fixed on `synthesize()`'s two branches:
                    # compiled out under `-O`, and even live it reads as a
                    # programmer error rather than a reachable runtime race.
                    tts = self._tts
                    if tts is None:
                        raise RuntimeError(
                            "Coqui model was unloaded before this clone finished -- reload it and retry."
                        )
                    tts_model = tts.synthesizer.tts_model
                    config = tts_model.config

                    # Trap 1: config-faithful get_conditioning_latents kwargs. A bare
                    # call defaults to gpt_cond_len=6 — LOWER fidelity than the
                    # engine's own tts()/synthesize() path. Mirror `Xtts.synthesize`'s
                    # own kwarg build (`xtts.py:425-431`) exactly: pull each key from
                    # the loaded model's config, falling back to
                    # get_conditioning_latents' OWN signature default only when the
                    # config lacks it.
                    import inspect  # noqa: PLC0415

                    sig = inspect.signature(tts_model.get_conditioning_latents)

                    def _cfg(config_key: str, param_name: str) -> Any:
                        return config.get(config_key, sig.parameters[param_name].default)

                    derive_kwargs = {
                        "gpt_cond_len": _cfg("gpt_cond_len", "gpt_cond_len"),
                        "gpt_cond_chunk_len": _cfg("gpt_cond_chunk_len", "gpt_cond_chunk_len"),
                        "max_ref_length": _cfg("max_ref_len", "max_ref_length"),
                        "sound_norm_refs": _cfg("sound_norm_refs", "sound_norm_refs"),
                    }

                    os.makedirs(self._voices_dir, exist_ok=True)
                    pt_path, json_path = self._voice_paths(voice_id)

                    # Trap 2: get_conditioning_latents takes an audio PATH, not an
                    # array (`xtts.py:331`) — write the normalised PCM to a temp WAV
                    # beside the artifact, derive, then ALWAYS delete it (including
                    # on a derive exception — it's scratch, never a durable
                    # artifact, so `os.remove` runs in a `finally`).
                    tmp_wav_path = os.path.splitext(pt_path)[0] + ".derive-src.tmp.wav"
                    _atomic_wav_save(_float_audio_to_int16_le(ref_audio), int(ref_sr), tmp_wav_path)
                    try:
                        # #1967 — XTTS's own reference loader goes through torchaudio's
                        # loader, which needs FFmpeg's shared libs and so fails on a
                        # static ffmpeg build. Decode the WAV we just wrote ourselves.
                        # This `with` sits inside `self._synth_lock` (taken above), which
                        # is what makes mutating a third-party module global safe here.
                        with patched_xtts_load_audio():
                            gpt_cond_latent, speaker_embedding = tts_model.get_conditioning_latents(
                                audio_path=tmp_wav_path, **derive_kwargs
                            )
                    finally:
                        try:
                            os.remove(tmp_wav_path)
                        except OSError:
                            pass

                    _atomic_torch_save(
                        torch,
                        {"gpt_cond_latent": gpt_cond_latent, "speaker_embedding": speaker_embedding},
                        pt_path,
                    )

                    # A re-clone of the SAME voice_id (repair/re-derive from fresh
                    # reference audio — the same pattern already shipped for Qwen via
                    # `resolveClonedVoicesForChapter`'s re-derive branch,
                    # clone-voice-resolver.ts:301-334) must invalidate any latents
                    # for this voice already resident in `_latents_cache` from an
                    # earlier synth. Without this, `_load_voice_latents` would keep
                    # serving the OLD tensors on a cache hit — indefinitely, with
                    # `substituted_from` staying None — which is exactly Property 1's
                    # silent-substitution shape, just via a stale cache instead of a
                    # stale file. `_bump_evict_epoch` is idempotent/cheap when
                    # nothing is cached yet (the common first-clone case).
                    self._bump_evict_epoch(voice_id)

                    # model_id resolution mirrors `_ensure_loaded`'s own mapping.
                    model_id = {
                        "xtts_v2": "tts_models/multilingual/multi-dataset/xtts_v2",
                    }.get(model, model)
                    coqui_version = getattr(_tts_pkg, "__version__", "unknown")

                    import json as _json  # noqa: PLC0415

                    # GATE 1 MIN-5 — atomic, matching the `.pt` beside it. D-C above
                    # rejected Coqui's `CloningMixin` partly because "a crash mid-write
                    # would leave a corrupt artifact", then wrote this sibling manifest
                    # with exactly the plain `open(..., "w")` it rejected: a kill
                    # between truncate and write left a TRUNCATED manifest where a
                    # valid one had been. Serialise to a string first so `_json.dump`
                    # can never half-write the target — only a fully-formed document
                    # is ever `os.replace`d into place.
                    _atomic_json_write(
                        _json.dumps(
                            {
                                "voiceId": voice_id,
                                "clone": True,
                                "coquiVersion": coqui_version,
                                "modelId": model_id,
                            },
                            ensure_ascii=False, indent=2,
                        ),
                        json_path,
                    )

                    # Audition preview — via the shared low-level inference helper
                    # Task 10's cached-latents synth branch will also call, so both
                    # paths render a cloned voice identically instead of hitting
                    # XTTS's raw low-fidelity low-level `inference()` defaults.
                    audio, sample_rate = self._infer_from_latents(
                        gpt_cond_latent, speaker_embedding, audition_text, effective_language
                    )

                log.info("Cloned + cached Coqui voice '%s' from caller clip.", voice_id)
                return SynthResult(pcm=_float_audio_to_int16_le(audio), sample_rate=sample_rate)
            finally:
                self._last_used = time.monotonic()


# eSpeak (Kokoro's pronunciation) calls exit(), which ends the whole sidecar,
# when it cannot open its data path (#6394). It keeps the path in a fixed buffer
# (160 characters on macOS and Linux, 230 on Windows), and on Windows it cannot
# open a path with a character outside ASCII, however short.
def _espeak_max_bytes() -> int:
    return 220 if sys.platform == "win32" else 150


def _espeak_can_open(path: os.PathLike[str] | str) -> bool:
    text = str(path)
    if sys.platform == "win32" and not text.isascii():
        return False
    return len(text.encode("utf-8")) <= _espeak_max_bytes()


def _short_espeak_data_path() -> Optional[str]:
    """The folder eSpeak must be given instead of espeakng-loader's own.

    None when eSpeak can open the installed path. Otherwise a copy of the data
    (about 18 MB) in the first folder it can open. A copy, not a link:
    phonemizer resolves the path, which would turn a link back into the
    installed one."""
    try:
        import espeakng_loader  # type: ignore
    except ImportError:
        return None
    source = Path(espeakng_loader.get_data_path()).resolve()
    if _espeak_can_open(source):
        return None
    message = (
        "Kokoro could not prepare its pronunciation data. "
        "Check that the disk has free space, then try again."
    )
    try:
        candidates = _espeak_copy_places()
        places = [p for p in candidates if _espeak_can_open(p)]
        if not places:
            # With nowhere to look at all, moving Castwright would not help.
            if candidates:
                message = (
                    "Kokoro cannot start from this folder. Move Castwright to a folder "
                    "with a short path without accents or other special letters, then "
                    "start it again."
                )
            raise OSError(f"eSpeak can open neither {source} nor a folder for a copy")
        for target in places:
            try:
                _copy_espeak_data(source, target)
                return str(target)
            except OSError as e:
                if target == places[-1]:
                    raise
                log.warning("Could not copy eSpeak's data to %s: %s", target, e, exc_info=True)
    except Exception as e:
        log.error("Could not give eSpeak a data path it can open: %s", e, exc_info=True)
        if os.environ.get("ESPEAK_DATA_PATH"):
            return None
        raise RuntimeError(message) from e


def _espeak_copy_places() -> list[Path]:
    """Where a copy of eSpeak's data may go, in order of preference. ProgramData
    is for a Windows home folder that eSpeak cannot open either. Each account
    has its own folder there, because one may not replace another's files."""
    version = importlib.metadata.version("espeakng-loader")
    try:
        home: Optional[Path] = Path.home()
    except RuntimeError:
        home = None
    roots = [home / ".castwright" / "espeak"] if home else []
    if sys.platform == "win32" and os.environ.get("ProgramData"):
        account = hashlib.sha256(str(home or "").encode("utf-8")).hexdigest()[:12]
        roots.append(Path(os.environ["ProgramData"]) / "Castwright" / "espeak" / account)
    return [(root / version / "espeak-ng-data").resolve() for root in roots]


def _is_espeak_copy(source: Path, target: Path) -> bool:
    """Whether every file of `source` is in `target` with the same bytes. A file
    that a scanner removed or a power cut zeroed would end the process too."""
    files = [f for f in source.rglob("*") if f.is_file()]
    try:
        # Read each time: `filecmp` remembers its answer by size and time, both
        # of which a zeroed file and its repair can share.
        return bool(files) and all(
            f.read_bytes() == (target / f.relative_to(source)).read_bytes() for f in files
        )
    except OSError:
        return False


def _copy_espeak_data(source: Path, target: Path) -> None:
    """Make `target` a copy of `source`, keeping one that is already there."""
    if _is_espeak_copy(source, target):
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    # Copied to a side name and renamed into place, so a half-made copy never
    # carries the final name. The side name is no longer than the final one.
    side = target.with_name(f"tmp-{uuid.uuid4().hex[:8]}")
    try:
        shutil.copytree(source, side)
        # Windows refuses the rename while a virus scanner holds a new file.
        deadline = time.monotonic() + 3.0
        while True:
            try:
                # Looked at again each time: another process may have made it.
                if os.path.lexists(target):
                    if _is_espeak_copy(source, target):
                        return
                    shutil.rmtree(target)
                os.rename(side, target)
                return
            except OSError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.1)
    finally:
        shutil.rmtree(side, ignore_errors=True)


def _espeak_config_kwargs(data_path: Optional[str]) -> dict[str, Any]:
    """Keyword arguments for one Kokoro build. Every build sets eSpeak's data
    path for the whole process, so all of them must pass the short one. A new
    EspeakConfig each time, because the tokenizer writes to it."""
    if data_path is None:
        return {}
    from kokoro_onnx import EspeakConfig  # type: ignore

    return {"espeak_config": EspeakConfig(data_path=data_path)}


class KokoroEngine(Engine):
    """Kokoro v1 via the `kokoro-onnx` package. Tuned for quality, not VRAM
    thrift: fp32 ONNX, CUDA execution provider when available with CPU
    fallback. Eagerly loaded on sidecar startup (the model is small enough
    that the cold-start cost isn't worth gating behind a /load button).

    The bundled voices-v1.0.bin manifest carries ~54 voices across 8
    languages; this project surfaces only the 28 English voices (American
    and British, female and male). The filter is hardcoded — if you ever
    need another language, extend ENGLISH_VOICE_PREFIXES and restart.
    """

    name = "kokoro"

    # American/British × female/male. Filters Kokoro's multilingual catalog
    # down to the English subset (28 voices) at load time so every consumer
    # — /speakers, /synthesize substitution, the Node-side base-voices
    # aggregator, the picker UI — sees the same shortlist. Non-English
    # voice IDs requested by /synthesize fall back to FALLBACK_VOICE the
    # same way XTTS substitutes unknown speakers.
    ENGLISH_VOICE_PREFIXES = ("af_", "am_", "bf_", "bm_")

    # Most-cited "narrator-quality" Kokoro voice in 2026 surveys. Used when
    # the requested voice isn't in the English manifest — synth still
    # completes rather than failing the whole chapter.
    FALLBACK_VOICE = "af_heart"

    # Kokoro v1 native output sample rate. Hardcoded because kokoro-onnx
    # versions have shuffled where they expose this; matching XTTS's 24 kHz
    # keeps the Node-side MP3 encoder on a single sample-rate path.
    NATIVE_SAMPLE_RATE = 24000

    def __init__(self) -> None:
        self._kokoro: Any = None
        self._loading: bool = False
        self._load_lock: asyncio.Lock = asyncio.Lock()
        # #6417 — `_drop_lock` is held only to drop the model, never across a
        # load or a forward. Re-entrant: `_in_flight` shares it, and
        # `maybe_free_idle` reads `busy` while holding it, so a synth cannot
        # claim between that read and the `unload()`.
        self._drop_lock = threading.RLock()
        self._in_flight = InFlightCounter(lock=self._drop_lock)
        self._last_used = 0.0
        # Default weight paths live next to this file under voices/kokoro/.
        # The install-kokoro.ps1 script downloads them there. Env overrides
        # let the user park the ~330 MB of weights on a different drive.
        default_dir = os.path.join(os.path.dirname(__file__), "voices", "kokoro")
        self._model_path = os.environ.get(
            "KOKORO_MODEL_PATH",
            os.path.join(default_dir, "kokoro-v1.0.onnx"),
        )
        self._voices_path = os.environ.get(
            "KOKORO_VOICES_PATH",
            os.path.join(default_dir, "voices-v1.0.bin"),
        )
        # Kokoro's language codes use the espeak-ng convention ("en-us",
        # "en-gb"). The voice itself encodes accent (af_ = American, bf_ =
        # British), so the language code is largely a phonemiser hint;
        # default to en-us and let users override if they hit edge cases.
        self._language = os.environ.get("KOKORO_LANGUAGE", "en-us")
        # English subset of the voice manifest, populated at load time.
        self._voices: list[str] = []
        # DirectML self-test outcome (AMD-Windows): None when not applicable,
        # 'directml' when the one-time synth proved DML runs the model, or
        # 'fallback-cpu' when it failed and we rebuilt on the CPU EP.
        self._dml_status: Optional[str] = None
        # KOKORO_DEVICE=cuda:N — captured here so the sess-replacement in
        # _ensure_loaded can pin the ORT InferenceSession to the indexed GPU.
        # Mirrors CoquiEngine's `_device`/`_requested_device` split (#2631
        # review S4): `_device` is the MUTABLE per-load decision (env pin,
        # then overwritten by an admitted `device=` argument for that cold
        # load); `_requested_device` is the PRISTINE env-derived value,
        # never mutated after __init__, so `unload()` has something to
        # restore `_device` from. Before this split, an admitted "cpu"
        # overwrote `_requested_device` itself, with no teardown restore —
        # a CPU admission then stuck for the rest of the process lifetime.
        self._device: str = _read_device_env("KOKORO_DEVICE") or "auto"
        self._requested_device: str = self._device  # preserved before any per-load admission
        # Ground truth for `_engine_actual_card` (#2631 review B3), mirroring
        # CoquiEngine's `_resolved_device`: `_device` is the PREF (env pin /
        # admitted placement), only ever meaningful once a load has actually
        # published it; `_resolved_device` is what the ORT session actually
        # landed on, read via `_kokoro_session_device` at publish time. Unlike
        # Coqui, Kokoro's ORT introspection can itself fail (kokoro-onnx API
        # drift, or any other exception) — and "cpu" is also a genuine
        # resolved placement, so it CANNOT double as "unknown" the way Coqui's
        # unloaded-state default does (#2647): a "cpu" init/reset value is
        # indistinguishable from an honest cpu resolution, which made the
        # honest-"unknown" reconcile in `_engine_actual_card` unreachable for
        # Kokoro and let API drift assert a confident but false "cpu" claim.
        # `None` is the distinct "not known yet" sentinel — `_parse_device`
        # already maps a falsy value to "auto", which is exactly what routes
        # `_engine_actual_card` into its reconcile-or-"unknown" path.
        self._resolved_device: Optional[str] = None
        # #6319: whether the loaded session was built with the CUDA provider,
        # so a rendered line knows to check that it is still there.
        self._built_with_cuda: bool = False

    @staticmethod
    def _resolve_ort_providers() -> list[str]:
        """The ONNX Runtime provider list to pass to Kokoro, parsed from the
        KOKORO_ORT_PROVIDERS env var (a JSON string list the server injects from
        the accelerator profile, e.g. ["DmlExecutionProvider","CPUExecutionProvider"]).
        Returns [] when the env is unset/blank/malformed. In production the
        server (spawn-sidecar.ts) injects this unconditionally for every
        accelerator profile, nvidia included, so [] here means a sidecar
        launched standalone (start.ps1/start.sh set nothing), not the
        NVIDIA default -- see `_default_ort_providers` for what fills that
        gap."""
        raw = os.environ.get("KOKORO_ORT_PROVIDERS")
        if not raw:
            return []
        try:
            parsed = json.loads(raw)
        except (ValueError, TypeError):
            return []
        if isinstance(parsed, list) and all(isinstance(p, str) for p in parsed):
            return parsed
        return []

    def _default_ort_providers(self, device: Optional[str] = None) -> list[str]:
        """Providers to use when KOKORO_ORT_PROVIDERS is unset (#2631) --
        the standalone-launch case: the server (spawn-sidecar.ts) injects
        KOKORO_ORT_PROVIDERS unconditionally for every accelerator profile,
        nvidia included, so this only fires for a sidecar launched directly
        via start.ps1/start.sh, which set nothing. Even there we must NOT
        let kokoro-onnx's own auto-detect decide: its `find_spec(
        'onnxruntime-gpu')` check is not a valid module identifier, so it
        always resolves to None and silently forces CPU regardless of what
        hardware is actually present. Instead resolve a candidate list from
        ORT's own reported runtime state -- `get_available_providers()` plus
        the `cuda_version` build signal `_preload_ort_cuda_dlls` already uses
        -- with a CPU tail so ORT itself falls back if CUDA turns out
        unusable. An explicit KOKORO_DEVICE=cpu is honoured: no CUDA is
        offered even if the box has it.

        `device` (#2631 review B2): the device THIS cold load resolved to.
        Defaults to `self._device` for any other caller, but `_ensure_loaded`
        passes its own local so this reads the load-in-progress decision
        without `self._device` having been written yet -- see that method's
        publish-on-success comment."""
        family, _ = _parse_device(device if device is not None else self._device)
        if family == "cpu":
            return ["CPUExecutionProvider"]
        try:
            import onnxruntime as rt  # type: ignore
        except ImportError:
            return []
        try:
            available = set(rt.get_available_providers())
        except Exception:
            available = set()
        has_cuda_build = bool(getattr(rt, "cuda_version", ""))
        if "CUDAExecutionProvider" in available and has_cuda_build:
            return ["CUDAExecutionProvider", "CPUExecutionProvider"]
        return ["CPUExecutionProvider"]

    def _dml_marker_path(self) -> str:
        """Sidecar-side marker recording that the DirectML self-test passed, so
        it runs at most once per install (sits next to the Kokoro weights)."""
        return os.path.join(os.path.dirname(self._model_path), ".kokoro-dml-selftest-ok")

    def _directml_selftest_or_fallback(
        self, kokoro_cls: Any, kokoro: Any, espeak_data_path: Optional[str] = None
    ) -> Any:
        """One-time DirectML proof-of-life. Returns the Kokoro instance to keep:
        the DML one if a tiny synth succeeds (and caches a PASS marker), else a
        fresh CPU-EP instance. Sets self._dml_status to 'directml' | 'fallback-cpu'."""
        if os.path.isfile(self._dml_marker_path()):
            self._dml_status = "directml"
            return kokoro
        voice = self._voices[0] if self._voices else self.FALLBACK_VOICE
        try:
            kokoro.create("ok", voice, 1.0, self._language)
        except Exception as e:
            log.warning("Kokoro DirectML self-test failed (%s); falling back to CPU EP.", e)
            self._dml_status = "fallback-cpu"
            # Same session-building path as the main load: kokoro_cls (0.5.0)
            # doesn't accept providers= in its constructor either (#2631), so
            # build the CPU-EP session ourselves and hand it to from_session
            # rather than relying on kokoro-onnx's own broken auto-detect.
            if hasattr(kokoro_cls, "from_session"):
                import onnxruntime as rt  # type: ignore
                session = rt.InferenceSession(
                    self._model_path, providers=["CPUExecutionProvider"]
                )
                return kokoro_cls.from_session(
                    session, self._voices_path, **_espeak_config_kwargs(espeak_data_path)
                )
            return kokoro_cls(
                self._model_path,
                self._voices_path,
                **_espeak_config_kwargs(espeak_data_path),
            )
        self._dml_status = "directml"
        try:
            with open(self._dml_marker_path(), "w", encoding="utf-8") as f:
                f.write("ok\n")
        except OSError:
            pass
        return kokoro

    def _cuda_selftest_or_warn(self, session: Any, build_providers: list[str]) -> None:
        """Castwright#2709: real-session CUDA self-test, modeled on
        `_directml_selftest_or_fallback` above -- same "inspect the session
        that's already been built" idiom, warn-and-continue severity (never
        raise, never rebuild). Rides the load `_ensure_loaded` is already
        doing; does not trigger any additional load of its own, and must
        never be called from `_run_device_probe`/`_start_device_probe` (that
        would force every box to eagerly load Kokoro's weights even with
        PRELOAD_KOKORO=0, the documented default).

        `build_providers` is the exact provider list THIS load just built the
        session with (reused, not re-derived, matching `_ensure_loaded`'s own
        "no second decision" discipline elsewhere in this method)."""
        global _cuda_verification_state
        if "CUDAExecutionProvider" not in build_providers:
            # CUDA wasn't requested for this load -- not applicable, not a
            # failure. Leave verified=None rather than manufacturing a
            # confident answer to a question that wasn't asked.
            _cuda_verification_state = {
                "verified": None,
                "detail": "CUDA was not requested for this load.",
            }
            return
        try:
            actual_providers = list(session.get_providers())
        except Exception:
            log.exception("Failed to read the real session's providers")
            _cuda_verification_state = {
                "verified": None,
                "detail": "Could not read the real session's providers (API error or kokoro-onnx drift).",
            }
            return
        # Correctly check if CUDA actually landed (not just that CPU wasn't first).
        # Empty provider list or non-CUDA providers (DirectML, etc.) mean CUDA
        # did not land, even though it was requested above.
        cuda_landed = "CUDAExecutionProvider" in actual_providers
        if cuda_landed:
            _cuda_verification_state = {
                "verified": True,
                "detail": None,
            }
        else:
            # CUDA was requested (guarded by the early return above) but did not
            # land in the real session. Log and record the failure.
            detail = (
                "CUDAExecutionProvider was requested but did not land in the real session."
            )
            log.warning("Kokoro CUDA self-test: %s (Castwright#2709)", detail)
            _cuda_verification_state = {
                "verified": False,
                "detail": detail,
            }

    @staticmethod
    def _card_is_unsupported(device: Optional[str]) -> bool:
        """#6319: True when ONNX Runtime is built for CUDA 13 or newer and this
        PyTorch has no code for the chosen card (its capability is below the
        lowest `sm_` entry of the arch list). ONNX Runtime for CUDA 12, on a
        runtime that was not updated, still runs on such a card. No torch, no
        list or any error means "supported": only a readable answer may move
        Kokoro off the card."""
        try:
            import onnxruntime as rt  # type: ignore
            import torch  # type: ignore

            if int(rt.cuda_version.split(".")[0]) < 13:
                return False
            _, index = _parse_device(device)
            major, minor = torch.cuda.get_device_capability(index or 0)
            floor = min(
                int(m.group(1))
                for m in (re.match(r"sm_(\d+)", a) for a in torch.cuda.get_arch_list())
                if m
            )
            return major * 10 + minor < floor
        except Exception:
            return False

    def _recheck_cuda_after_line(self) -> None:
        """#6319: ONNX Runtime drops CUDAExecutionProvider from a session it
        moves to the CPU, so the answer is read again after a real line. Only
        ever lowers the state; a read error changes nothing."""
        global _cuda_verification_state
        if not self._built_with_cuda:
            return
        try:
            providers = list(self._kokoro.sess.get_providers())
        except Exception:
            return
        # Still listed leaves the state alone (never back to True); already
        # False was reported once, so one warning per load.
        if "CUDAExecutionProvider" in providers:
            return
        if _cuda_verification_state["verified"] is False:
            return
        detail = "Kokoro was moved to the CPU while rendering."
        log.warning("%s", detail)
        _cuda_verification_state = {"verified": False, "detail": detail}

    def _ensure_loaded(self, model: str, device: Optional[str] = None) -> None:
        global _cuda_verification_state
        if self._kokoro is not None:
            return
        # Capacity-aware placement (task 2, vram-aware-placement plan): a
        # concrete `device` from an admitted reservation overrides the
        # env-derived pin for THIS cold load; `None` resolves to `_device`
        # (already set from KOKORO_DEVICE at __init__, or restored from
        # `_requested_device` by the last `unload()`), so env resolution
        # stays byte-for-byte unchanged. `_requested_device` itself is never
        # written here — see #2631 review S4.
        #
        # Resolved into a LOCAL, not written to `self._device` here (#2631
        # review B2, mirrors CoquiEngine's `_resolve_runtime_options` +
        # `_publish_loaded_locked` split): everything below that can raise —
        # the kokoro-onnx import, the weights-missing checks, InferenceSession
        # construction, Kokoro.from_session — sits between here and the
        # publish at the end of this method. Writing `self._device` up front
        # (the pre-fix shape) meant a failed load left the admitted device
        # permanently stuck in the mutable field with `self._kokoro` still
        # `None`, which makes `unload()`'s `self._kokoro is None: return`
        # idempotence guard skip the restore forever — a CPU admission then
        # outlives its own failed load for the rest of the process lifetime,
        # exactly the outcome S4 was raised to prevent. Publishing only on
        # success means a failed load never touches `self._device` at all, so
        # there is nothing for `unload()` to restore.
        resolved_device = device if device is not None else self._device
        try:
            from kokoro_onnx import Kokoro  # type: ignore
            _record_kokoro_import_result(True)
        except BaseException as e:
            # Record on ANY failure, not just ImportError (#1965, same shape as
            # #1962 review finding 3 for Coqui). A duplicate kernel-registration
            # RuntimeError out of the onnxruntime/torch stack is NOT an
            # ImportError, so an ImportError-only record would leave
            # `kokoro_import_ok` at None (or stale True) while the engine is
            # genuinely unstartable — which is precisely the "advertises an
            # engine that cannot start" defect this flag exists to close.
            # Non-ImportError failures re-raise unchanged so their own
            # diagnostic isn't swallowed by the kokoro-onnx install message.
            _record_kokoro_import_result(False)
            if not isinstance(e, ImportError):
                raise
            # Profile-aware remediation: the right ONNX-runtime package depends on
            # this box's accelerator profile (injected as CASTWRIGHT_ACCELERATOR_
            # PROFILE), not a hard-coded "needs an NVIDIA GPU".
            profile = os.environ.get("CASTWRIGHT_ACCELERATOR_PROFILE", "nvidia")
            if profile == "amd" and os.name == "nt":
                ort_pkg, ort_note = (
                    "onnxruntime-directml",
                    "onnxruntime-directml runs Kokoro on AMD-Windows via DirectML",
                )
            elif profile == "nvidia":
                ort_pkg, ort_note = (
                    "onnxruntime-gpu",
                    "onnxruntime-gpu needs an NVIDIA GPU",
                )
            else:
                ort_pkg, ort_note = (
                    "onnxruntime",
                    "plain onnxruntime is the CPU / macOS / AMD-Linux runtime",
                )
            raise RuntimeError(
                f"Failed to import kokoro-onnx ({e}). Install with: "
                f"`.\\.venv\\Scripts\\python.exe -m pip install kokoro-onnx {ort_pkg}` "
                f"in server/tts-sidecar (accelerator profile '{profile}': {ort_note})."
            ) from e

        if not os.path.isfile(self._model_path):
            raise RuntimeError(
                f"Kokoro model not found at {self._model_path}. "
                "Run server/tts-sidecar/scripts/install-kokoro.ps1 to download weights."
            )
        if not os.path.isfile(self._voices_path):
            raise RuntimeError(
                f"Kokoro voices manifest not found at {self._voices_path}. "
                "Run server/tts-sidecar/scripts/install-kokoro.ps1 to download weights."
            )

        # Before any session or Kokoro is built (#6394): a path eSpeak cannot
        # hold must fail this load here, not end the process at the first synth.
        espeak_data_path = _short_espeak_data_path()

        log.info("Loading Kokoro model=%s voices=%s ...", self._model_path, self._voices_path)
        # ORT providers: honour the injected KOKORO_ORT_PROVIDERS -- the server
        # (spawn-sidecar.ts) resolves and injects this for every accelerator
        # profile, nvidia included, so it is set in the normal server-spawned
        # case (CUDA+CPU on nvidia, CPU-only on amd/cpu -- see
        # accelerator-profile.mjs's ortProviders()). When it's unset -- a
        # sidecar launched standalone via start.ps1/start.sh, which set
        # nothing -- resolve our own default rather than falling through to
        # kokoro-onnx's own construction, whose auto-detect is broken
        # upstream and always forces CPU (#2631). Either way we build the ORT session ourselves
        # and hand it to Kokoro.from_session() -- Kokoro.__init__ doesn't
        # accept a providers= kwarg in version 0.5.0 (upstream limitation),
        # and letting kokoro-onnx pick providers on its own is exactly the
        # bug we're avoiding.
        # CPU intent must win over the provider list regardless of where that
        # list came from (#2631 review B1). The server injects
        # KOKORO_ORT_PROVIDERS unconditionally on every spawn -- CUDA on the
        # nvidia profile -- and `_default_ort_providers` only fires when that
        # env is unset; neither is a device decision. `resolved_device`
        # already folds in both the admitted `device=` argument (the VRAM
        # ledger's placement) and KOKORO_DEVICE, so resolving it FIRST and
        # short-circuiting to CPU-only here is the single point that makes a
        # CPU decision authoritative over an injected/derived provider list.
        family, _ = _parse_device(resolved_device)
        if family == "cpu":
            providers = ["CPUExecutionProvider"]
        else:
            providers = self._resolve_ort_providers() or self._default_ort_providers(resolved_device)
        # #2643: resolve THIS LOAD's real intent before the load runs, for
        # `_engine_actual_card` to publish below. `family` above still reads
        # "auto" whenever nothing pinned/admitted a concrete device -- with
        # KOKORO_DEVICE unset, the PRELOAD_KOKORO warm path and every
        # admission-off `synthesize` and `/load` (with admission on, those two
        # routes pass the admitted card as `device=`). `_engine_actual_card` compares
        # this published intent against "cuda" literally, so a comparison
        # left at the literal string "auto" can never equal "cuda" and
        # `fell_back` was structurally dead on that path.
        #
        # Derive the concrete intent from `providers` -- the EXACT list this
        # load is about to build its ORT session with -- rather than
        # re-running the CUDA probe separately. Reusing the already-computed
        # decision (not making a second one) is what guarantees this can only
        # ever describe the placement decided above, never diverge from it:
        # actual placement is unchanged by this line. The probe itself
        # (`_default_ort_providers` -> `rt.get_available_providers()` /
        # `rt.cuda_version`) reads ORT's own build/runtime metadata -- no
        # session or CUDA context is created by it.
        #
        # No CUDA execution provider (`providers` has no CUDA entry) resolves
        # the intent to "cpu": nothing asked for cuda on this load, so landing
        # on cpu is not a fallback -- see `test_engine_actual_card_kokoro_auto_intent_cpu_result_is_not_fell_back`.
        # Note: this test does not cover DirectML or ROCm providers, which are
        # also GPUs but not CUDA. They are currently unreachable in shipping
        # because `accelerator-profile.mjs` gates CUDA-only to the nvidia profile.
        intent_device = resolved_device
        if family == "auto":
            intent_device = "cuda" if "CUDAExecutionProvider" in providers else "cpu"
        # Indexed CUDA pin (KOKORO_DEVICE=cuda:1): resolved BEFORE the
        # initial build so it can be folded into that single build, rather
        # than building once unpinned (implicitly landing on CUDA device_id
        # 0) and rebuilding afterward. The old build-then-rebuild sequence
        # briefly put a real CUDA context on GPU 0 -- a card the VRAM
        # placement ledger never admitted -- before moving it to the
        # requested index (#2631 review S3). Only fires for an indexed pin;
        # cpu / auto / plain cuda leave provider_options unset, so those
        # paths build exactly as before.
        po = _kokoro_provider_options(resolved_device, providers)
        if po is not None:
            build_providers, provider_options = po if isinstance(po, tuple) else (providers, po)
        else:
            build_providers, provider_options = providers, None

        # #6319: a card this PyTorch has no code for is not tried. `intent_device`
        # above stays "cuda", so the CPU landing is reported as a fallback.
        unsupported_card = (
            "CUDAExecutionProvider" in build_providers
            and self._card_is_unsupported(resolved_device)
        )
        if unsupported_card:
            build_providers, provider_options = ["CPUExecutionProvider"], None
            detail = "This graphics card is not supported by this version of CUDA."
            log.warning("Kokoro: %s", detail)
            _cuda_verification_state = {"verified": False, "detail": detail}

        if build_providers and hasattr(Kokoro, "from_session"):
            log.debug("Creating ONNX session with providers=%s", build_providers)
            import onnxruntime as rt  # type: ignore
            session_kwargs: dict[str, Any] = {"providers": build_providers}
            if provider_options is not None:
                session_kwargs["provider_options"] = provider_options
            session = rt.InferenceSession(self._model_path, **session_kwargs)
            kokoro = Kokoro.from_session(
                session, self._voices_path, **_espeak_config_kwargs(espeak_data_path)
            )
            # An unsupported card already has its answer; the self-test would
            # overwrite it with "CUDA was not requested".
            if not unsupported_card:
                self._cuda_selftest_or_warn(session, build_providers)
            # NOTE: _cuda_verification_state is published here, but self._kokoro
            # is not set until line 3530, creating a narrow window where the state
            # reflects a verdict for a load that hasn't fully completed yet. A
            # concurrent unload() racing this exact window is a known, unaddressed
            # edge case with low real-world reachability (requires hand-set
            # CUDA+DirectML provider lists to matter; unload's #12 fix already
            # ensures stale state is cleared going forward).
            if provider_options is not None:
                log.info(
                    "Kokoro pinned to %s via provider device_id (session built once).",
                    resolved_device,
                )
        else:
            if build_providers:
                log.warning(
                    "kokoro-onnx has no Kokoro.from_session (API drift) -- "
                    "falling back to Kokoro(...), whose own auto-detect is "
                    "broken upstream and will force CPU regardless of the "
                    "resolved providers=%s.",
                    build_providers,
                )
                # Record CUDA fallback if CUDA was requested but the API-drift
                # path forces CPU regardless (#2582: confirmed fallback, not just
                # silent one). This is a different cause than
                # `_cuda_selftest_or_warn`'s "session inspection revealed CPU",
                # so detail text must be distinguishable.
                if "CUDAExecutionProvider" in build_providers:
                    detail = (
                        "An internal API drift issue in Kokoro (from_session method unavailable) "
                        "always forces CPU, despite CUDA being requested."
                    )
                    _cuda_verification_state = {
                        "verified": False,
                        "detail": detail,
                    }
            else:
                # No providers were requested (build_providers is empty);
                # _cuda_verification_state stays at its default (not applicable).
                pass
            kokoro = Kokoro(
                self._model_path,
                self._voices_path,
                **_espeak_config_kwargs(espeak_data_path),
            )

        # Enumerate the voice manifest. The API has drifted across kokoro-
        # onnx versions: older releases expose `voices` as a dict, newer
        # ones add a `get_voices()` method. Try both; if neither works,
        # log and leave the list empty so /speakers reports nothing rather
        # than crashing the load.
        all_voices: list[str] = []
        try:
            getter = getattr(kokoro, "get_voices", None)
            if callable(getter):
                all_voices = list(getter())
            else:
                voices_attr = getattr(kokoro, "voices", None)
                if isinstance(voices_attr, dict):
                    all_voices = list(voices_attr.keys())
                elif voices_attr is not None:
                    all_voices = list(voices_attr)
        except Exception as e:
            log.warning(
                "Could not enumerate Kokoro voices (%s). /speakers will be empty "
                "and substitution will skip pre-validation.",
                e,
            )
            all_voices = []

        # English-only filter — the load-bearing line that keeps non-
        # English voices out of every downstream consumer.
        self._voices = sorted(
            v for v in all_voices
            if isinstance(v, str) and v.startswith(self.ENGLISH_VOICE_PREFIXES)
        )

        # DirectML self-test (AMD-Windows). The Kokoro DML path has a known
        # ConvTranspose risk (spike S0.1, OWED on real AMD hw): prove DML actually
        # runs the model with one tiny synth on first load, and fall back to the
        # CPU EP if it can't — so generation still works (honestly reported as cpu
        # in /health via the session providers). Cached via a marker so later loads
        # skip the ~1 s probe. Only runs when DirectML is in the providers (amd-win);
        # other profiles and a Qwen-only session never reach this (Kokoro unloaded).
        self._dml_status = None
        if "DmlExecutionProvider" in providers:
            kokoro = self._directml_selftest_or_fallback(Kokoro, kokoro, espeak_data_path)

        self._kokoro = kokoro
        self._built_with_cuda = "CUDAExecutionProvider" in build_providers
        # Publish the admitted device ONLY on success (#2631 review B2) --
        # everything above this line can raise, and a raise must leave
        # `self._device` untouched so `unload()`'s `self._kokoro is None`
        # guard (which is correct: nothing was ever loaded) doesn't also
        # have to restore a field this failed attempt never should have
        # written. `_resolved_device` (#2631 review B3, mirrors Coqui's
        # own `_resolved_device`/`_device` split) is the GROUND TRUTH the
        # ORT session actually landed on, read via `_kokoro_session_device`
        # now that `self._kokoro` is set -- not `resolved_device`, which is
        # only the intent and can diverge from it (a silent CPU fallback).
        # #2647: do NOT fall back to `resolved_device` (the intent) when the
        # session read comes back None (kokoro-onnx API drift, or any other
        # exception) -- that would manufacture a confident but false claim.
        # Leave `_resolved_device` at its "unknown" value (None, from
        # __init__ or the last `unload()`) so `_engine_actual_card` takes
        # its honest reconcile-or-"unknown" path instead.
        #
        # Publish `intent_device` (#2643), not `resolved_device`: on the
        # "auto" branch it is the CONCRETE card this load actually attempted
        # ("cuda" or "cpu"), computed above from the same `providers` list
        # that built the session -- resolved_device would otherwise publish
        # the literal string "auto" forever on every unset-env load, which
        # `_engine_actual_card` can never compare equal to "cuda". Off the
        # "auto" branch `intent_device == resolved_device` unchanged (an env
        # pin or an admitted `device=` argument keeps winning).
        self._device = intent_device
        self._resolved_device = _kokoro_session_device(self)

        log.info(
            "Kokoro loaded. English voices: %d (filtered from %d total in manifest).",
            len(self._voices), len(all_voices),
        )

    def unload(self) -> None:
        """Drop the Kokoro model. Idempotent. NOT rarely called in
        production (#2631 review N7, correcting the prior docstring here):
        Kokoro is eagerly preloaded only when PRELOAD_KOKORO=1, which is
        OFF by default (fs-60) — the ordinary case is lazy, on-demand
        loading, and this fires on every `/unload` request PLUS two
        automatic VRAM-eviction call sites (the VoiceDesign-load eviction
        above, and the Qwen 1.7B-Base-mint eviction) whenever Kokoro happens
        to be resident; both evict-then-reload on the next synth. Restore the
        env/admission pin here (mirrors CoquiEngine's `_drop_model_locked`
        restoring `self._device = self._requested_device`, the #1730 gap-3
        fix) — otherwise a CPU admission from the load this is dropping
        would stick as the device for every future load until process
        restart (#2631 review S4). This restore is now reachable ONLY for a
        load that actually published (#2631 review B2) — `self._device` is
        no longer written until `_ensure_loaded` succeeds, so a failed load
        never reaches this guard in the first place and has nothing here to
        restore; see that method's publish-on-success comment."""
        if self._kokoro is None:
            return
        self._kokoro = None
        self._voices = []
        self._device = self._requested_device
        # Ground truth follows the pref back to "nothing loaded" (#2631
        # review B3, mirrors CoquiEngine's `_drop_model_locked`) — otherwise
        # `_engine_actual_card` would keep reporting the last-loaded card's
        # ORT providers for an engine that is no longer resident. `None`
        # (#2647), not "cpu" — this engine has no model, so it has no
        # resolved device at all, and `_engine_actual_card`'s top-level
        # `self._kokoro is None` gate means this value is never read while
        # unloaded regardless; keeping it at the same "unknown" sentinel as
        # __init__ avoids reintroducing a value that reads as a real
        # placement if that gate is ever loosened.
        self._resolved_device = None
        self._built_with_cuda = False
        global _cuda_verification_state
        # Clear CUDA verification state to avoid stale reads across unload/reload
        # cycles (#2719). The next load's _ensure_loaded will re-run the self-test
        # and repopulate with the current load's actual state, so a stale verified=True
        # or verified=False from a previous load does not leak into /health or other
        # callers until the new load's verification is fresh.
        _cuda_verification_state = {
            "verified": None,
            "detail": None,
        }
        log.info("Kokoro model unloaded.")

    def maybe_free_idle(self, ttl_seconds: float) -> bool:
        """Free the model when no synth is in flight and none has finished in
        the last `ttl_seconds`. Returns True if it freed. Driven only by the
        model-load step of the admission ladder (#6417, `_add_load_steps`)."""
        if self._kokoro is None or self._in_flight.busy:
            return False
        if time.monotonic() - self._last_used < ttl_seconds:
            return False
        with self._drop_lock:
            if self._kokoro is None or self._in_flight.busy:
                return False
            if time.monotonic() - self._last_used < ttl_seconds:
                return False
            self.unload()
        _reclaim_host_and_vram()
        return True

    def synthesize(
        self, model: str, voice: str, text: str, language: Optional[str] = None,
        device: Optional[str] = None,
    ) -> SynthResult:
        # Resident-VRAM exclusion: never let this Kokoro forward overlap a
        # VoiceDesign forward (the three-way 8 GB spill). Held around load+create
        # so a design can't evict Kokoro out from under an in-flight synth.
        with _VD_KOKORO.kokoro_synth():
            # #6417 — claimed around load and forward so `maybe_free_idle`
            # declines; `_last_used` is stamped before the claim ends.
            with self._in_flight.claim():
                try:
                    self._ensure_loaded(model, device=device)
                    assert self._kokoro is not None

                    # Pre-flight voice validation. Non-English voice IDs (ef_*, ff_*,
                    # etc.) or unknown names fall back to FALLBACK_VOICE. The Node
                    # side reads X-Voice-Substituted-From and surfaces a warning so
                    # the upstream catalog can be fixed.
                    actual_voice = voice
                    substituted_from: Optional[str] = None
                    if self._voices and voice not in self._voices:
                        substituted_from = voice
                        actual_voice = (
                            self.FALLBACK_VOICE
                            if self.FALLBACK_VOICE in self._voices
                            else self._voices[0]
                        )
                        log.warning(
                            "Voice '%s' not in Kokoro English subset — substituting '%s'. "
                            "Valid sample: %s",
                            voice, actual_voice, ", ".join(self._voices[:8]),
                        )

                    # kokoro-onnx's create() returns (samples, sample_rate). samples is
                    # a numpy float32 array in [-1, 1]; sample_rate is the model's
                    # native rate (24 kHz for v1). Wrap defensively in case a future
                    # release changes the return shape.
                    gen_start = time.perf_counter()
                    result = self._kokoro.create(
                        text,
                        voice=actual_voice,
                        speed=1.0,
                        lang=self._language,
                    )
                    gen_ms = (time.perf_counter() - gen_start) * 1000.0
                    if isinstance(result, tuple) and len(result) == 2:
                        audio, sample_rate = result
                    else:
                        audio = result
                        sample_rate = self.NATIVE_SAMPLE_RATE
                    audio_ms = _audio_duration_ms(audio, int(sample_rate))
                    log.info(
                        "kokoro synth: voice=%s text_len=%d gen_ms=%.0f audio_ms=%.0f rtf=%.2f",
                        actual_voice, len(text), gen_ms, audio_ms,
                        (gen_ms / audio_ms if audio_ms > 0 else 0.0),
                    )
                    pcm = _float_audio_to_int16_le(audio)
                    self._recheck_cuda_after_line()
                    return SynthResult(
                        pcm=pcm,
                        sample_rate=int(sample_rate),
                        substituted_from=substituted_from,
                    )
                finally:
                    self._last_used = time.monotonic()


def _float_audio_to_int16_le(audio: Any) -> bytes:
    """Coqui returns either numpy float32 or a python list of floats in
    [-1.0, 1.0]. Convert to 16-bit signed LE mono PCM."""
    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim > 1:
        # mono if multi-channel by averaging
        arr = arr.mean(axis=-1)
    arr = np.clip(arr, -1.0, 1.0)
    scaled = (arr * 32767.0).astype("<i2")  # int16 little-endian
    return scaled.tobytes()


# Per-emotion output gain (fs-55): whisper variants rendered quieter, angry
# louder. Keyed on the variant voice's `__<emotion>` suffix, so it applies in
# NORMAL chapter generation (single + batch), not just auditions. Survives the
# chapter loudnorm as RELATIVE dynamics — loudnorm applies one integrated-
# loudness offset and preserves between-line levels — so a quieter whisper /
# louder shout stays that way in the final book. Env-tunable: QWEN_GAIN_<EMOTION>
# (e.g. QWEN_GAIN_WHISPER=0.5). Gain>1 clips via _float_audio_to_int16_le's clamp.
_EMOTION_OUTPUT_GAIN: dict[str, float] = {"whisper": 0.45, "angry": 1.5}

# Per-emotion output gain for the liveInstruct path (fs-57).  Keyed on the
# explicit `emotion` field in the batch item (not the voice name suffix, which
# is absent on the liveInstruct path).  Env-tunable via QWEN_LIVE_GAIN_<EMOTION>
# (e.g. QWEN_LIVE_GAIN_WHISPER=0.4), mirroring the QWEN_GAIN_* pattern above.
_LIVE_INSTRUCT_GAIN: dict[str, float] = {
    "whisper": 0.35,
    "angry": 1.7,
    "sad": 0.6,
    "excited": 1.15,
}


def _emotion_output_gain(voice: str) -> float:
    if not isinstance(voice, str) or "__" not in voice:
        return 1.0
    emo = voice.rsplit("__", 1)[1].lower()
    raw = os.environ.get(f"QWEN_GAIN_{emo.upper()}")
    if raw is not None:
        try:
            return float(raw)
        except ValueError:
            pass
    return _EMOTION_OUTPUT_GAIN.get(emo, 1.0)


def _live_instruct_gain(emotion: Optional[str]) -> float:
    """Per-emotion output gain for the liveInstruct path.

    Uses `_LIVE_INSTRUCT_GAIN` (separate from `_EMOTION_OUTPUT_GAIN` so the
    anchored-variant / 0.6B path is UNCHANGED).  Env-override:
    ``QWEN_LIVE_GAIN_<EMOTION>`` (e.g. ``QWEN_LIVE_GAIN_WHISPER=0.4``).
    Returns 1.0 for absent / unknown emotions.
    """
    emo = (emotion or "").lower()
    if not emo:
        return 1.0
    raw = os.environ.get(f"QWEN_LIVE_GAIN_{emo.upper()}")
    if raw is not None:
        try:
            return float(raw)
        except ValueError:
            pass
    return _LIVE_INSTRUCT_GAIN.get(emo, 1.0)


def _gain_for_item(item: dict, live_instruct: bool) -> float:
    """Return the output gain multiplier for a batch item.

    On the liveInstruct path, uses the item's explicit ``emotion`` field via
    `_live_instruct_gain`.  On the standard (anchored-variant) path, derives
    the gain from the voice name's ``__<emotion>`` suffix via
    `_emotion_output_gain`.  This keeps the two paths strictly independent.
    """
    if live_instruct:
        return _live_instruct_gain(item.get("emotion"))
    return _emotion_output_gain(item.get("voice") or "")


def _apply_emotion_gain(audio: Any, voice: Optional[str]) -> Any:
    """Scale `audio` by the per-emotion output gain for `voice` (no-op at 1.0)."""
    g = _emotion_output_gain(voice) if isinstance(voice, str) else 1.0
    if g == 1.0:
        return audio
    return np.asarray(audio, dtype=np.float32) * g


def _audio_duration_ms(audio: Any, sample_rate: int) -> float:
    """Duration in ms of an audio array at the given sample rate. Drives the
    real-time-factor (rtf) perf logs; rtf = gen_ms / audio_ms, so <1 is
    faster-than-realtime synthesis. Frame count is the leading axis (mono
    (n,) or (n, channels))."""
    arr = np.asarray(audio)
    n = arr.shape[0] if arr.ndim >= 1 else 0
    return (n / sample_rate * 1000.0) if sample_rate > 0 else 0.0


def _device_index(idx: str) -> Optional[int]:
    """`int(idx)` for a plain ASCII decimal device index, else None.

    #3061 review C4 — `idx.isdigit()` alone was NOT a safe guard for the
    `int(idx)` that followed it, in three separate ways, and all three are
    reachable from an `X-Device-Hint` header (Starlette decodes headers as
    latin-1, so a raw socket can send them even where an HTTP client would
    refuse):

    - `'²'` (U+00B2, in latin-1) is `isdigit()` but `int()` REJECTS it →
      an uncaught `ValueError` out of a function whose callers all assume a
      total parse.
    - `'1' * 5000` is plain ASCII and `isdigit()`, but exceeds CPython's
      int↔str conversion limit (4300) → `ValueError` again, from an input
      any HTTP client can send.
    - `'٣'` (Arabic-Indic) and `'１'` (fullwidth) are `isdigit()` AND
      `int()` accepts them, so `cuda:٣` was SILENTLY equivalent to `cuda:3`
      — a device pin via a spelling no operator could have typed into the
      registry, and one no `==` against a `f"cuda:{n}"` candidate key would
      ever surface.

    Requiring ASCII closes all three of the accept-cases and the `²` raise;
    the length bound closes the digit-limit raise. Fixed HERE rather than at
    the header parser so every device-value entry point (registry knobs,
    env pins, the hint) gets it — the same-grammar-everywhere rule
    `_parse_device`'s own docstring states."""
    return int(idx) if idx.isascii() and idx.isdigit() and len(idx) <= 9 else None


def _parse_device(value: Optional[str]) -> tuple[str, Optional[int]]:
    """Split a device knob value into (family, index). The single place that
    understands the cuda:N / rocm:N grammar — every engine routes through it so
    an indexed pin can't silently degrade. Malformed index ('cuda:x') keeps
    family, drops index. "Malformed" is `_device_index`'s definition — plain
    ASCII decimal only — not bare `str.isdigit()`; see there.

    `rocm:N` is handled explicitly, not just `cuda:N`-then-normalised (#2678
    review N1): admission hands engines an ALREADY-indexed device string, and
    on a real AMD box that string can itself read `"rocm:N"` directly (not
    only the torch-native `"cuda:N"` that `_qwen_resident_device_key`
    normalises via `_cuda_is_rocm()`). Without this branch a `"rocm:0"` input
    fell through to the final `return (p, None)` with the WHOLE string
    (`"rocm:0"`) as the family — never splitting the index — so every caller
    gating on `fam in ("cuda", "rocm")` silently treated a resident ROCm
    engine as absent."""
    p = (value or "auto").strip().lower()
    if p in ("", "auto"):
        return ("auto", None)
    if p in ("cpu", "mps"):
        return (p, None)
    # #6605 — admission hands an engine "mps:0".
    if p.startswith("mps:"):
        return ("mps", _device_index(p.partition(":")[2]))
    if p.startswith("cuda"):
        _, _, idx = p.partition(":")
        return ("cuda", _device_index(idx))
    if p.startswith("rocm"):
        _, _, idx = p.partition(":")
        return ("rocm", _device_index(idx))
    return (p, None)


def _sample_card(idx: int, torch_module: Any) -> dict:
    """One card's discovery row via `mem_get_info`. On the display-attached
    Windows card it was measured on, another program's allocations did not
    show in it (#4995; not measured as a rule for every card).
    Deliberate here — the hard-recycle free-floor guard this feeds must not
    recycle a sidecar that holds nothing just because another program filled
    the card, so do not swap in NVML's driver-wide figure. The reusable
    primitive Wave 2's ledger wraps per-sample."""
    props = torch_module.cuda.get_device_properties(idx)
    free, total = torch_module.cuda.mem_get_info(idx)
    return {
        "uuid": str(getattr(props, "uuid", "")) or f"idx-{idx}",
        "idx": idx,
        "name": props.name,
        "total_mb": round(total / 1_000_000),
        "free_mb": round(free / 1_000_000),
    }


def _enumerate_cuda_devices(torch_module: Any = None) -> list[dict]:
    """[{uuid,idx,name,total_mb,free_mb}] per visible CUDA device, [] when CUDA is
    unavailable. torch_module is injectable for tests (default → local import).

    Defined here (ahead of _resolve_uuid_to_index, its only caller at module-
    import time) rather than near DeviceLedger/_sample_card's other Wave 2
    call sites further down the file: ENGINES = {"qwen": QwenEngine(), ...}
    constructs its entries at MODULE-IMPORT time, and QwenEngine.__init__
    reads QWEN_DEVICE through _read_device_env -> _resolve_uuid_to_index. A
    'cuda-uuid:<uuid>' value reaching that constructor needs this function
    already bound in the module namespace — being defined later in the file
    is a NameError waiting to fire on the very first cold boot with a
    UUID-keyed device override already on disk (reproduced on real hardware
    during Plan 2a's on-box acceptance: the Node-side spawn-time cache in
    getLastKnownGpuDevices() is empty before the frontend's first GET
    /api/gpu/devices poll, so buildSidecarEnv passes the RAW 'cuda-uuid:...'
    string through unresolved on a fresh server boot, not the pre-resolved
    'cuda:N' form a warm cache would produce)."""
    try:
        if torch_module is None:
            import torch as torch_module  # type: ignore
        if not torch_module.cuda.is_available():
            return []
        return [_sample_card(i, torch_module) for i in range(torch_module.cuda.device_count())]
    except Exception:
        return []


def _resolve_uuid_to_index(value: Optional[str], torch_module: Any = None) -> Optional[str]:
    """Front seam for Plan 2's UUID identity: a 'cuda-uuid:<uuid>' knob value
    resolves to the box's CURRENT 'cuda:N' index via live enumeration. Any
    other value (auto/cpu/mps/cuda:N/None) passes through unchanged. Returns
    None when the uuid matches no visible card — the caller decides the
    fallback; this function never silently substitutes a different card."""
    if not value or not value.startswith("cuda-uuid:"):
        return value
    target_uuid = value[len("cuda-uuid:"):]
    for card in _enumerate_cuda_devices(torch_module):
        if card["uuid"] == target_uuid:
            return f"cuda:{card['idx']}"
    return None


# (var, raw) pairs whose uuid_unresolved warning has already been logged. The
# pin is read per /synthesize call (#4997), so an unresolvable pin would
# otherwise log once per sentence. Keyed on the raw value, so changing the env
# value re-arms the warning.
_UUID_UNRESOLVED_WARNED: set = set()


def _read_device_env(var_name: str) -> Optional[str]:
    """Read a *_DEVICE env var, resolving a Plan-2 UUID form to this box's
    current index. Every device-knob env read should go through this instead
    of a bare os.environ.get, so a UUID-keyed assignment (portable across a
    box's own restarts, robust to index renumbering) always resolves against
    the box's LIVE card list."""
    raw = os.environ.get(var_name)
    resolved = _resolve_uuid_to_index(raw)
    if raw and raw.startswith("cuda-uuid:") and resolved is None:
        if (var_name, raw) not in _UUID_UNRESOLVED_WARNED:
            _UUID_UNRESOLVED_WARNED.add((var_name, raw))
            log.warning("%s=%s did not match any visible GPU (uuid_unresolved) — falling back to auto.", var_name, raw)
        return "auto"
    return resolved


def _engine_env_pin(engine_id: str) -> Optional[str]:
    """Concrete device key an engine's env pins it to, or None for auto/unset/cpu.

    Config validation (`server/src/config/registry.ts`) only ever lets an
    operator legally set an indexed pin as "cuda:N" -- never "rocm:N" -- so
    `fam` here always reads "cuda" on a real ROCm box too. Re-tagged to
    "rocm:N" via `_report_rocm_device_key` before returning (#2813 review
    finding 2): the admission ledger's own candidate keys
    (`PlacementController._device_key`, built from `probe_capacity()`'s
    `kind`) are "rocm:N" on that box, and a pin left at "cuda:N" can never
    match one -- every pinned engine would report permanent `noCapacity`."""
    env_var = _ENGINE_DEVICE_ENV.get(engine_id)
    if env_var is None:
        return None
    fam, idx = _parse_device(_read_device_env(env_var))
    if fam in ("cuda", "rocm") and idx is not None:
        return _report_rocm_device_key(f"{fam}:{idx}")
    return None


_ENGINE_DEVICE_ENV = {
    "coqui": "COQUI_DEVICE",
    "kokoro": "KOKORO_DEVICE",
    "qwen": "QWEN_DEVICE",
    "asr": "ASR_DEVICE",
    "spk": "SPK_DEVICE",
}


def _engine_env_cpu(engine_id: str) -> bool:
    """#6417 — True when the engine's env setting is `cpu`. Its routes then skip
    GPU admission and hand the engine no device, as the ASR and SPK routes do:
    an admitted card would otherwise win over the operator's setting."""
    env_var = _ENGINE_DEVICE_ENV.get(engine_id)
    return env_var is not None and _parse_device(_read_device_env(env_var))[0] == "cpu"


def _capacity_retry(req: Request) -> bool:
    """#6417 — `X-Capacity-Retry: 1`: Node's retry after a `noCapacity`, sent
    once its levers have nothing more to free. Only this retry may be admitted
    beside the other resident Qwen tier. NEVER RAISES."""
    try:
        return (req.headers.get("X-Capacity-Retry") or "").strip() == "1"
    except Exception:
        return False


def _coqui_runs_on_cpu(engine_id: str, devices: list[dict], constraint: Optional[str]) -> bool:
    """#6605 — True when admission must place `engine_id` on the processor:
    Coqui with `COQUI_DEVICE` unset or `auto`, when the probe lists no graphics
    device and nothing (residency or a pin) names a card. A full card is not
    "no graphics device", and neither is a card `probe_capacity` omitted because
    its memory query raised. `COQUI_DEVICE=cpu` never reaches admission
    (`_engine_env_cpu`)."""
    if engine_id != "coqui":
        return False
    # The raw value, not `_read_device_env`: an unresolvable `cuda-uuid:` pin
    # reads there as "auto", and it names a card.
    family, _ = _parse_device(os.environ.get("COQUI_DEVICE"))
    return (
        family == "auto"
        and constraint is None
        and all(d["kind"] == "cpu" for d in devices)
        and _cuda_device_count() == 0
    )


# An X-Device-Hint value is a device KEY ("cuda:1", "cuda-uuid:<36-char
# uuid>"), never free text. Anything materially longer than the uuid form is
# not a device key, and admitting it only widens the parser's exposure to
# adversarial input (#3061 review C4 reached a 500 with a 5000-character
# value). Rejected before the parse runs, so nothing downstream ever sees it.
_DEVICE_HINT_MAX_LEN = 64


def _parse_device_hint(raw: Optional[str]) -> Optional[str]:
    """Validate/normalise an X-Device-Hint header value into a concrete
    PREFERRED device key, or None when the header is absent/blank/unparsable.

    The returned key is ADVISORY (#3061 review C3): it is threaded into
    `reservation(preferred=...)`, which tries that device FIRST and then
    falls back to unconstrained best-fit, NOT into `pinned`, which restricts
    `_gpu_candidates` to one device with no fallback at all. A hard pin here
    would be strictly worse than sending no hint: on a box where the hinted
    card is the busy one, the derive cannot fit, the ladder (targeted at the
    pinned card since #4164) can only free IDLE ladder engines there and
    cannot clear a card busy with work nothing can evict, so the fit never
    succeeds, `withCapacityRetry` burns ~60 s, and the resolver
    soft-fails the voice — the character then renders in a stock catalogue
    voice. A preference degrades to today's placement instead. If a hard pin
    is ever wanted it must be a separate, explicit, fail-fast opt-in.

    Deliberately reuses the SAME grammar `_engine_env_pin` applies to
    `COQUI_DEVICE`/`QWEN_DEVICE` (`_resolve_uuid_to_index` for the
    `cuda-uuid:UUID` form, then `_parse_device` for `cuda:N`/`rocm:N`) rather
    than inventing a second parser that could silently drift from the
    registry's own validation. Consequences worth stating rather than
    leaving to be rediscovered:

    - Only GPU keys are expressible. `cpu` and `mps` parse fine but are not
      admission-ledger candidate keys (`PlacementController._gpu_candidates`
      considers GPUs only), so they are rejected with the same warning as
      any other unusable value (#3061 review N3). "Send this one derive to
      the CPU" is not something this header can express; it would need its
      own mechanism.
    - An unparsable value is handled exactly like an invalid registry device
      value: logged and ignored, so the caller falls back to whatever it
      would have used had no hint been supplied at all.

    NEVER RAISES — and that is now enforced rather than asserted. The
    docstring made this claim before #3061 review C4 found two header values
    that broke it (`cuda:²`, and `cuda:` + 5000 digits, the latter a plain
    HTTP 500). `_device_index` fixes the underlying grammar for every entry
    point; the length bound and the blanket `except Exception` here are the
    belt to that braces, because this parse sits ABOVE its caller's own
    `try:` and anything escaping it answers 500."""
    raw = (raw or "").strip()
    if not raw:
        return None
    if len(raw) > _DEVICE_HINT_MAX_LEN:
        log.warning(
            "X-Device-Hint of %d chars exceeds the %d-char device-key bound — ignoring hint.",
            len(raw), _DEVICE_HINT_MAX_LEN,
        )
        return None
    try:
        resolved = _resolve_uuid_to_index(raw)
        if raw.startswith("cuda-uuid:") and resolved is None:
            log.warning(
                "X-Device-Hint=%s did not match any visible GPU (uuid_unresolved) — ignoring hint.",
                raw,
            )
            return None
        fam, idx = _parse_device(resolved)
        if fam in ("cuda", "rocm") and idx is not None:
            return _report_rocm_device_key(f"{fam}:{idx}")
        if fam not in ("auto",):
            log.warning("X-Device-Hint=%s is not a valid device key — ignoring hint.", raw)
        return None
    except Exception:
        log.warning("X-Device-Hint could not be parsed — ignoring hint.", exc_info=True)
        return None


# --- Cross-vendor capacity probe (task 1, vram-aware-placement) ---
#
# GET /capacity feeds the capacity-aware placement admission check: before
# routing a job to a device, the caller wants an honest "what's free where"
# snapshot across every vendor this sidecar can target, not just CUDA. Every
# helper below is individually monkeypatchable (that's the whole point — the
# per-device try/except in probe_capacity is exercised in tests without a
# real GPU) and never raises; a broken device is omitted, never fatal.


def _cuda_device_count() -> int:
    """Visible CUDA-API device count (0 when torch/CUDA is unavailable).
    Never raises — a torch import failure reads the same as "no GPU"."""
    try:
        import torch  # type: ignore

        if not torch.cuda.is_available():
            return 0
        return torch.cuda.device_count()
    except Exception:
        return 0


def _cuda_mem_get_info(index: int) -> tuple[int, int]:
    """(free_bytes, total_bytes) for one CUDA-API device index — torch's
    reading (blind to other processes on the Windows card #4995 measured),
    same primitive
    `_sample_card` uses. Deliberately allowed to raise (a
    poisoned context, a vanished card): probe_capacity's per-device
    try/except is what turns that into "omit this device", not this
    function itself."""
    import torch  # type: ignore

    return torch.cuda.mem_get_info(index)


def _cuda_label(index: int) -> str:
    """Human-readable label for a CUDA-API device index. Falls back to a
    generic 'cuda:<n>' string if the driver properties can't be read."""
    try:
        import torch  # type: ignore

        return torch.cuda.get_device_properties(index).name
    except Exception:
        return f"cuda:{index}"


def _cuda_uuid(index: int) -> Optional[str]:
    """torch's UUID for a CUDA-API device index (no `GPU-` prefix) — the key
    `_DriverMemReader` matches NVML's cards on. None on any failure or when
    torch exposes none; never raises."""
    try:
        import torch  # type: ignore

        return str(torch.cuda.get_device_properties(index).uuid) or None
    except Exception:
        return None


def _cuda_is_rocm() -> bool:
    """True when the visible CUDA-API device is actually an AMD ROCm/HIP
    build (torch aliases HIP under torch.cuda — same vendor-neutral note as
    `_cuda_vram_mb`'s docstring). Never raises."""
    try:
        import torch  # type: ignore

        return bool(getattr(torch.version, "hip", None))
    except Exception:
        return False


def _qwen_batch_in_flight() -> bool:
    """#6605 — True while a Qwen Base forward runs. A warm `/synthesize-batch`
    holds no booking, so these counters are what show it."""
    qwen = ENGINES.get("qwen")
    return isinstance(qwen, QwenEngine) and (qwen._base_in_flight.busy or qwen._base17_in_flight.busy)


def _mps_available() -> bool:
    """True on an Apple-Silicon box with a torch MPS backend visible.
    Never raises."""
    try:
        import torch  # type: ignore

        return bool(torch.backends.mps.is_available())
    except Exception:
        return False


def _host_mem_mb() -> tuple[int, int]:
    """(total_mb, free_mb) host RAM for the mps/cpu capacity rows. Prefers
    the module-level `psutil` (guarded import near the process-memory
    instrumentation above, ~line 780) since it's already a hard transitive
    dep in practice; degrades to a platform syscall when psutil is None (a
    stripped install) so the cpu row is still a real reading, never a raise
    and never a made-up sentinel."""
    if psutil is not None:
        vm = psutil.virtual_memory()
        return int(vm.total // 1_048_576), int(vm.available // 1_048_576)
    if os.name == "nt":
        try:
            import ctypes

            class _MemoryStatusEx(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_uint64),
                    ("ullAvailPhys", ctypes.c_uint64),
                    ("ullTotalPageFile", ctypes.c_uint64),
                    ("ullAvailPageFile", ctypes.c_uint64),
                    ("ullTotalVirtual", ctypes.c_uint64),
                    ("ullAvailVirtual", ctypes.c_uint64),
                    ("sullAvailExtendedVirtual", ctypes.c_uint64),
                ]

            stat = _MemoryStatusEx()
            stat.dwLength = ctypes.sizeof(_MemoryStatusEx)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat))  # type: ignore[attr-defined]
            return int(stat.ullTotalPhys // 1_048_576), int(stat.ullAvailPhys // 1_048_576)
        except Exception:
            return (0, 0)
    try:
        page_size = os.sysconf("SC_PAGE_SIZE")
        total_pages = os.sysconf("SC_PHYS_PAGES")
        avail_pages = os.sysconf("SC_AVPHYS_PAGES")
        return int(page_size * total_pages // 1_048_576), int(page_size * avail_pages // 1_048_576)
    except Exception:
        return (0, 0)


def probe_capacity() -> list[dict]:
    """Cross-vendor VRAM/RAM inventory: [{kind, index, label, totalMb,
    freeMb}]. `kind` is 'cuda'/'rocm'/'mps'/'cpu'; always ends with a `cpu`
    row so a placement decision always has somewhere to fall back to.

    #4995 — a `cuda` row also carries `driverFreeMb` (NVML's driver-wide free
    reading in MiB, matched by UUID; null when unavailable or switched off).
    `freeMb` is NOT affected: it stays torch's per-process figure, so placement
    and eviction behave exactly as before. `rocm` / `mps` / `cpu` rows are
    unchanged and never touch NVML.

    NEVER raises. Each CUDA/ROCm device is probed independently — a single
    poisoned context or vanished card (the 'GPU is lost' failure mode) is
    caught and that device is simply omitted, not fatal to the whole probe."""
    devices: list[dict] = []
    kind = "rocm" if _cuda_is_rocm() else "cuda"
    for i in range(_cuda_device_count()):
        try:
            free_b, total_b = _cuda_mem_get_info(i)
            row = {
                "kind": kind,
                "index": i,
                "label": _cuda_label(i),
                "totalMb": total_b // 1_048_576,
                "freeMb": free_b // 1_048_576,
            }
            if kind == "cuda":
                # #4995 — `freeMb` stays torch's per-process figure (placement,
                # the eviction ladder and noCapacity all read it); the driver's
                # reading rides alongside and is never substituted.
                row["driverFreeMb"] = (
                    _DRIVER_MEM.free_mib(_cuda_uuid(i)) if _capacity_driver_free_enabled() else None
                )
            devices.append(row)
        except Exception:
            continue
    if _mps_available():
        total_mb, free_mb = _host_mem_mb()
        devices.append({"kind": "mps", "index": 0, "label": "apple-mps", "totalMb": total_mb, "freeMb": free_mb})
    total_mb, free_mb = _host_mem_mb()
    devices.append({"kind": "cpu", "index": 0, "label": "cpu", "totalMb": total_mb, "freeMb": free_mb})
    return devices


# Peak-under-load VRAM seeds (MB) per engine/tier — mirrors the maintained
# table in docs/local-llm.md (parity enforced by test_footprints.py). These
# are COLD-START PRIORS only: once FootprintTable has accumulated
# >= _FOOTPRINT_MIN_SAMPLES real per-op observations for a key, the learned
# windowed p95 (see FootprintTable.peak_mb) supersedes the seed entirely —
# the seed is a starting point, not a floor. Values are measured real per-op
# decode peaks (0.6B ~1952 MB, 1.7B mint ~5654 MB) rounded up with margin so
# a cold start still fits the target card (0.6B on a 6 GB card, 1.7B on an
# 8 GB card).
SEED_FOOTPRINTS_MB: dict[str, int] = {
    "kokoro": 1200,
    "qwen": 3072,
    "qwen.1.7b": 6144,
    # The two 1.7B design-family ops (VoiceDesign `design_voice` and the
    # base+base co-load `mint_variant`) are far heavier than the plain 1.7B
    # synth hot path (~3915 MB) and vastly rarer, so they get their OWN keys
    # rather than being drowned in the synth-dominated p95 window (#1738).
    # Cold-start priors only — each learns its own windowed p95 from real ops.
    # Both measured on-box (8 GB 4070, per-op allocated peak incl. cold load):
    #   mint:   base(0.6B)+base(1.7B) co-load — ~5654 MB.
    #   design: VoiceDesign-1.7B + a 0.6B-Base audition — ~5440 MB (#1742).
    # 6144 keeps a ~9-13% margin over both and still admits on a bare 8 GB
    # card (headroom ~6659 MB), so a first-ever design/mint isn't refused
    # before its window warms.
    "qwen.1.7b.mint": 6144,
    "qwen.1.7b.design": 6144,
    "coqui": 3584,
    "asr": 400,
    # #2094 — a conservative cold-start prior for an ALREADY-RESIDENT ASR
    # model's incremental per-forward cost (feature extraction + attention
    # buffers for one short sentence), not weight materialisation. No on-box
    # measurement exists yet for this specific figure (the observed 3707 MB
    # that motivated #2094 was the CONTAMINATED cold "asr" learned estimate,
    # not a warm one) — deliberately conservative rather than measured.
    # #2094 originally routed a warm ASR forward through the same device-wide
    # free-memory DELTA (`PlacementController._device_free_mb`) the COLD "asr"
    # key still uses (see there), reasoning that `_observed_mb` (torch's
    # caching-allocator peak) would read ~0 since CTranslate2 (faster-
    # whisper's backend) allocates its own weights/buffers entirely outside
    # torch's allocator. #2682 found that premise didn't hold in practice: the
    # device-wide delta essentially never returned positive for `asr.warm`
    # (unlike the genuinely-noisy-but-real cold-load delta), so the learned
    # estimate could never move off this seed at all — worse than the ~0
    # `_observed_mb` was expected to give. `reservation()` now measures
    # `asr.warm` via `_observed_mb` like every other key, on the theory that a
    # resident forward's OWN torch-side activity (feature extraction,
    # attention buffers) is enough for the allocator peak to see, even though
    # CTranslate2's own weights/buffers aren't. The device-wide delta remains
    # in place for the COLD "asr" key only, where it keeps working as #2094
    # designed it.
    #
    # #2930/#3012 disproved that theory too, on real CUDA hardware: CTranslate2
    # never routes ANY of its work — weights or per-forward activations alike —
    # through PyTorch's caching allocator, so `_observed_mb` structurally reads
    # 0 for `asr.warm` regardless of load state. The learned estimate is
    # confirmed stuck on this 128 MB seed permanently under the current
    # measurement technique; see docs/testing/onbox-e12-results/
    # step-1-rework-run.md and `FootprintTable.snapshot()` (which now makes
    # this observable via `GET /debug/memory`'s `footprints` block). A real
    # fix needs either a CTranslate2-side memory query or reverting to the
    # device-wide delta with the same foreign-PID/concurrent-reservation
    # guards `reservation()` already has for the cold "asr" key above — not
    # done here; tracked in #3036.
    #
    # #3265 (child 1 of the #3036 chain) built that third option's NVML
    # OWN-PROCESS delta: `usedGpuMemory` from
    # `nvmlDeviceGetComputeRunningProcesses`, filtered to `os.getpid()`,
    # diffed across a resident forward (`PlacementController.
    # _own_process_used_mb`). A per-process reading is contamination-immune
    # by construction, so it needs none of the foreign-PID guards the
    # device-wide delta required. REAL ON-BOX OUTCOME: DID NOT CONVERGE on
    # this 4070-Laptop box — the machinery works (our own PID IS present in
    # NVML's compute-process list) but the Windows WDDM driver returns
    # `usedGpuMemory=None` for it even with hundreds of MB of live CUDA
    # allocations, so `_own_process_used_mb` correctly returns None, every
    # warm sample is discarded, and the learned estimate stays on this
    # seed. Evidence (pasted /debug/memory JSON + standalone NVML probe
    # output): docs/testing/onbox-3036-results/step-1-nvml.md. The
    # device-wide-delta fallback with own-process-style attribution guards
    # is tracked in #3266.
    #
    # #3266 (child 2 of the #3036 chain) built that fallback: the warm
    # branch now measures `asr.warm` through the SAME device-wide
    # `_device_free_mb` delta as the COLD "asr" key above, carrying the
    # full foreign-PID / concurrent-reservation guard set #2094's original
    # warm attempt already had — #2682 dropped it for warm when it narrowed
    # this measurement to cold-only (see the #2682 paragraph above); #3266
    # restores it. REAL ON-BOX OUTCOME: ALSO DID NOT
    # CONVERGE on this 4070-Laptop box. On a provably uncontaminated
    # window (card idle at precheck, no foreign PID at either snapshot,
    # no other engine holding the device, and the cold "asr" key took its
    # device-wide sample in the SAME session — the readings are alive),
    # the resident-forward delta still produced zero accepted samples:
    # CTranslate2 allocates its arena at load and reuses it per forward,
    # so device-wide free VRAM does not measurably move across a warm
    # forward, and non-positive deltas are dropped by `record()`'s own
    # `<= 0` guard. This CONFIRMS #2682's own noise-floor conclusion — the
    # instrument's noise floor exceeds this model's actual warm VRAM delta,
    # independent of guards — rather than disproving a contamination
    # theory: #2682 never claimed contamination, and the guards were
    # already in place before #2682 narrowed the measurement to cold-only;
    # restoring them here changed nothing. BOTH directions from #3036 have
    # now been tried on real
    # hardware and documented non-viable (step-1-nvml.md,
    # step-2-device-delta.md). This seed therefore REMAINS AUTHORITATIVE:
    # no measurement technique currently available on this box can move
    # it. The technique ACTIVE in shipped code for `asr.warm` is this
    # child's device-wide delta — NOT the pre-#3036 `_observed_mb`
    # fall-through (structurally 0 for a CTranslate2 engine, #2930/
    # #3012) and not #3265's `_own_process_used_mb` (retired from
    # production by #3266 and deleted in #3336). A real fix still needs a CTranslate2-
    # side memory query or driver-level per-process accounting this
    # box's WDDM does not provide; tracked onward via #3036/#3267.
    "asr.warm": 128,
    "spk": 200,
    # #4102 - a RESIDENT ECAPA forward's incremental cost, not the cold-load
    # peak. Unmeasured conservative prior mirroring `asr.warm`; NOT learned
    # (#4163's cold-only gate: a warm op's baseline is voided, so it records nothing).
    "spk.warm": 128,
}

# A wide Qwen batch (large tokenBudget) has a higher true decode peak than the
# default-config seed above.
_QWEN_WIDE_TOKEN_BUDGET = 4800
_QWEN_WIDE_PEAK_MB = 6144

# The cold "asr" seed above (400 MB) is sized for the small default tiers
# (tiny/base/small). It is not a reasonable cold-load prior for large(-v3):
# faster-whisper/CTranslate2 large-v3 typically needs well over 1x what
# tiny/base need. Deliberately conservative (#2094); unlike asr.warm's
# unmeasurable 128 MB entry above, this seed was measured: a real on-box
# large-v3 cold load peaked at 2,371 and 2,339 MiB (2026-12-04), and a squeezed card refused this seed on
# 2026-12-11 (register row A110 was discharged and removed from the register
# — #3347/#3357).
_ASR_SMALL_MODEL_TAGS = ("tiny", "base", "small")
_ASR_LARGE_MODEL_SEED_MB = 2560


def _asr_model_is_small_tier(model: Optional[str]) -> bool:
    """True when `model` (as configured via `ASR_MODEL`/the `qa.asr.model`
    registry key) names a small-tier Whisper size (tiny/base/small, including
    `.en` variants). `qa.asr.model` is free-form — no `pattern`, unlike its
    sibling `qa.asr.device` — and `WhisperModel` itself accepts a converted
    CTranslate2 model directory or an HF repo id as well as a bare size name.
    A naive substring scan over the whole string (the original #3357 shape)
    misclassifies a path like `D:\\whisper-models\\base\\faster-whisper-
    large-v3-ct2` as small-tier, because "base" appears as a directory
    component. Only the basename is inspected, and a tag must match a whole
    token split on non-alphanumerics — not an arbitrary substring — so an
    unrelated large-model path can't accidentally contain one of the three
    tags. A "large"/"medium" token anywhere in the basename wins outright
    over a coincidental small-tag token elsewhere in the same basename (e.g.
    an HF repo id like `org/base-of-large-v3-models`) — the larger tier is
    the safer misread for an admission gate, so ambiguity resolves toward
    NOT bumping down."""
    if not model:
        return False
    basename = re.split(r"[\\/]", model.strip().lower())[-1]
    tokens = set(re.split(r"[^a-z0-9]+", basename))
    if "large" in tokens or "medium" in tokens:
        return False
    return any(tag in tokens for tag in _ASR_SMALL_MODEL_TAGS)


# FootprintTable's learned-estimate tuning: a bounded ring of recent per-op
# observations per key, and the percentile used to summarize it. p95 (not
# max) so a single outlier spike ages out of the window instead of pinning
# the reservation forever; MIN_SAMPLES gates the learned estimate behind
# enough data to trust over the seed.
_FOOTPRINT_WINDOW = 64
_FOOTPRINT_MIN_SAMPLES = 5
_FOOTPRINT_PERCENTILE = 95


class FootprintTable:
    """Per-(engine, model, config) peak-under-load VRAM estimate that
    capacity-aware admission reserves. `peak_mb` returns the learned p95 of
    the last `_FOOTPRINT_WINDOW` real per-op observations once at least
    `_FOOTPRINT_MIN_SAMPLES` have been recorded; below that it falls back to
    the seed (a cold-start prior only, not a floor — the learned estimate
    can go below it)."""

    def __init__(self) -> None:
        self._obs: dict[str, deque[int]] = {}

    @staticmethod
    def _key(engine: str, model: Optional[str], cfg: Optional[dict], resident: bool = False) -> str:
        model_str = (model or "").lower()
        cfg = cfg or {}
        if engine == "qwen" and "1.7b" in model_str:
            # The design-family routes tag their reservation cfg with `op` so a
            # rare heavy design/mint doesn't share the frequent synth's window
            # and get its (under-)reservation (#1738). Plain synth passes no op.
            op = cfg.get("op")
            if op == "mint":
                return "qwen.1.7b.mint"
            if op == "design":
                return "qwen.1.7b.design"
            return "qwen.1.7b"
        # #2094 — an already-resident ASR model needs only its per-call
        # activation footprint for the forward, not the cold-load peak (weights
        # materialisation + first CUDA-context touch) that "asr" otherwise books
        # UNCONDITIONALLY regardless of residency. Tracked under its own key so
        # its learned p95 warms independently of — and can't be diluted by, or
        # (per #2094's still-open device-wide `max_memory_allocated`
        # contamination question) leak contamination into — the cold-load pool.
        if engine == "asr" and resident:
            return "asr.warm"
        # #4102 - same split for SPK (ECAPA): a resident model books only its
        # incremental forward cost ("spk.warm"), not the cold-load "spk" seed.
        if engine == "spk" and resident:
            return "spk.warm"
        return engine

    @staticmethod
    def _seed_mb(key: str, engine: str, cfg: Optional[dict], model: Optional[str] = None) -> int:
        seed = SEED_FOOTPRINTS_MB.get(key, 0)
        cfg = cfg or {}
        if engine == "qwen" and key == "qwen" and cfg.get("tokenBudget", 0) >= _QWEN_WIDE_TOKEN_BUDGET:
            seed = max(seed, _QWEN_WIDE_PEAK_MB)
        if engine == "asr" and key == "asr":
            if model and not _asr_model_is_small_tier(model):
                seed = max(seed, _ASR_LARGE_MODEL_SEED_MB)
        return seed

    def _learned_mb(self, key: str) -> int:
        dq = self._obs.get(key)
        if dq is None or len(dq) < _FOOTPRINT_MIN_SAMPLES:
            return 0
        s = sorted(dq)
        idx = min(len(s) - 1, int(math.ceil(_FOOTPRINT_PERCENTILE / 100 * len(s))) - 1)
        return s[idx]

    def peak_mb(
        self, engine: str, model: Optional[str], cfg: Optional[dict] = None, resident: bool = False,
    ) -> int:
        key = self._key(engine, model, cfg, resident)
        learned = self._learned_mb(key)
        if learned > 0:
            return learned
        return self._seed_mb(key, engine, cfg, model)

    def record(
        self, engine: str, model: Optional[str], cfg: Optional[dict], observed_mb: int, resident: bool = False,
    ) -> None:
        if observed_mb <= 0:
            return
        key = self._key(engine, model, cfg, resident)
        self._obs.setdefault(key, deque(maxlen=_FOOTPRINT_WINDOW)).append(int(observed_mb))

    def snapshot(self) -> dict[str, dict[str, Any]]:
        """Per-key {seed_mb, learned_mb, sample_count} for every key that has
        either a seed or at least one recorded observation — the read-back
        `/debug/memory` needs (rework of #3011/#3012): without this, whether
        a key's learned estimate has moved off its seed is unobservable from
        outside the process. `learned_mb` is 0 (not None) below
        `_FOOTPRINT_MIN_SAMPLES`, matching `peak_mb`'s own fallback-to-seed
        semantics; `sample_count` is what tells the two apart."""
        keys = set(SEED_FOOTPRINTS_MB) | set(self._obs)
        out: dict[str, dict[str, Any]] = {}
        for key in sorted(keys):
            dq = self._obs.get(key)
            # Route through `_seed_mb` (not a raw `SEED_FOOTPRINTS_MB` lookup)
            # so a model-tier bump (#3347/#3352) is reflected here too — a
            # flat lookup reports the seed admission USED TO use, not the one
            # it actually booked. `model` is only knowable for "asr": the
            # engine is a process-wide singleton (`ASR._model_name`), unlike
            # "qwen"'s bump, which is keyed off a per-request `cfg` this
            # snapshot has no call to reconstruct — that key still reports
            # its unbumped base seed, same as before this change.
            model = ASR._model_name if key == "asr" else None
            out[key] = {
                "seed_mb": self._seed_mb(key, key, {}, model),
                "learned_mb": self._learned_mb(key),
                "sample_count": len(dq) if dq is not None else 0,
            }
        return out


def _device_reserve_mb(total_mb: int, cap: int) -> int:
    """The VRAM safety cushion held back on a device with `total_mb` VRAM,
    given the operator-configured ceiling `cap` (GPU_RESERVE_MB). 5% of the
    card, capped at `cap` — right-sized to the device instead of a flat
    number that over-provisions a small card (fragmentation risk there is
    real but small) and under-provisions a large one relative to its size."""
    return min(round(0.05 * total_mb), cap)


def _soft_capacity_mib(total_mib: int) -> Optional[int]:
    """#6417 — the soft recycle threshold of a card with `total_mib` of VRAM,
    in MiB, or None when it is disabled. `_vram_recycle_soft_threshold_mb`
    works in DECIMAL MB (bytes / 1e6), admission in MiB, so convert both ways."""
    soft_mb = _vram_recycle_soft_threshold_mb(total_mib * 1048576 / 1e6)
    if not (math.isfinite(soft_mb) and soft_mb > 0):
        return None
    return int(soft_mb * 1e6 / 1048576)


class ReservationLedger:
    """Per-device VRAM reservations held for the duration of a load/synth
    op. All mutation and reads go through this class's own `threading.Lock`
    — callers never hold it across a model load or synth forward."""

    def __init__(self, soft_capacity_mib: Optional[Callable[[int], Optional[int]]] = None) -> None:
        self._lock = threading.Lock()
        # #6417 — card total (MiB) -> soft capacity (MiB) or None. Applies only
        # to a `load=True` fit check.
        self._soft_capacity_mib = soft_capacity_mib
        self._by_device: dict[str, dict[int, tuple[int, str]]] = {}
        self._next_token_id = 1

    def reserved_mb(self, device_key: str) -> int:
        with self._lock:
            return sum(mb for mb, _ in self._by_device.get(device_key, {}).values())

    def hold(self, device_key: str, mb: int, engine: str) -> tuple[str, int]:
        """Reserve `mb` on `device_key` for `engine`; returns an opaque token
        (which encodes the device) that `release` needs to give it back."""
        with self._lock:
            token_id = self._next_token_id
            self._next_token_id += 1
            self._by_device.setdefault(device_key, {})[token_id] = (mb, engine)
            return (device_key, token_id)

    def release(self, token: tuple[str, int]) -> None:
        device_key, token_id = token
        with self._lock:
            self._by_device.get(device_key, {}).pop(token_id, None)

    def card_held_by(self, engine: str) -> Optional[str]:
        """#6417 — a card on which `engine` holds a reservation, or None."""
        with self._lock:
            for key, held in self._by_device.items():
                if any(e == engine for _, e in held.values()):
                    return key
            return None

    def engines_holding(self, device_key: str) -> set[str]:
        """Engine keys with a live reservation on `device_key`.

        The authority for "this engine's operation is already admitted" (#1920B).
        A reservation spans the WHOLE op — taken before the handler offloads to a
        worker thread, released after it returns — whereas the engine's in-flight
        counter only covers the forward itself. The gap between the two is
        exactly the window in which an admission-path evict could throw away a
        model whose op was already admitted.
        """
        with self._lock:
            return {engine for _, engine in self._by_device.get(device_key, {}).values()}

    def soft_capacity(self, total_mb: int) -> Optional[int]:
        """The soft capacity in MiB a load aims to stay under, or None."""
        return None if self._soft_capacity_mib is None else self._soft_capacity_mib(total_mb)

    def _headroom(self, key: str, free_mb: int, total_mb: int, reserve_cap: int, load: bool = False) -> int:
        """Available headroom for `key` given its live free/total and the
        reservations already held on it. The safety cushion subtracted is
        PER-DEVICE — `_device_reserve_mb(total_mb, reserve_cap)`, i.e. 5% of
        this device's own VRAM capped at `reserve_cap` — not a flat number
        applied to every candidate regardless of size. `load` (#6417) is an op
        that loads a model: on a GPU the cushion then also covers everything
        above the soft capacity. Caller MUST hold `self._lock`."""
        reserved = sum(mb for mb, _ in self._by_device.get(key, {}).values())
        cushion = _device_reserve_mb(total_mb, reserve_cap)
        if load and key.startswith(("cuda:", "rocm:")):
            soft = self.soft_capacity(total_mb)
            if soft is not None:
                cushion = max(cushion, total_mb - soft)
        return min(free_mb, total_mb - reserved) - cushion

    def try_hold(
        self, candidates: list[tuple[str, int, int]], peak: int, reserve_cap: int, engine: str,
        *, load: bool = False,
    ) -> Optional[tuple[str, int]]:
        """Atomically pick the roomiest candidate that fits `peak` and hold it
        for `engine`. `candidates` = [(device_key, freeMb, totalMb), ...].
        `reserve_cap` is the GPU_RESERVE_MB ceiling — each candidate's actual
        reserve is computed per-device from its own totalMb (see `_headroom`).
        Returns the token or None if none fit. The fit-check AND the hold happen
        under a SINGLE lock acquisition, so two concurrent admits can't both
        pass the check and double-book the same VRAM — the TOCTOU the per-op
        reservation exists to prevent (decide+hold atomic, per the design)."""
        with self._lock:
            best_key: Optional[str] = None
            best_headroom = -1
            for key, free_mb, total_mb in candidates:
                headroom = self._headroom(key, free_mb, total_mb, reserve_cap, load)
                if headroom >= peak and headroom > best_headroom:
                    best_key, best_headroom = key, headroom
            if best_key is None:
                return None
            token_id = self._next_token_id
            self._next_token_id += 1
            self._by_device.setdefault(best_key, {})[token_id] = (peak, engine)
            return (best_key, token_id)

    def best_fit(
        self, candidates: list[tuple[str, int, int]], peak: int, reserve_cap: int,
        *, load: bool = False,
    ) -> Optional[str]:
        """Read-only twin of `try_hold`: the device_key that would win, or None,
        WITHOUT holding. For the pure `admit()` decision (e.g. /load placement) —
        advisory only; the binding decision is `reservation()`'s atomic
        `try_hold`. `reserve_cap` mirrors `try_hold`'s (per-device reserve,
        see `_headroom`)."""
        with self._lock:
            best_key: Optional[str] = None
            best_headroom = -1
            for key, free_mb, total_mb in candidates:
                headroom = self._headroom(key, free_mb, total_mb, reserve_cap, load)
                if headroom >= peak and headroom > best_headroom:
                    best_key, best_headroom = key, headroom
            return best_key

    def get_headroom(
        self, device_key: str, free_mb: int, total_mb: int, reserve_cap: int, *, load: bool = False
    ) -> int:
        """Get the available headroom for a device, accounting for reservations
        already held on it. For tolerance comparisons that need actual headroom
        values (not just best-fit selection) — e.g. device-hint tolerances
        that compare against unconstrained placement."""
        with self._lock:
            return self._headroom(device_key, free_mb, total_mb, reserve_cap, load)


# #1993 review (n11) — `gc.collect()` + `empty_cache()` failures are
# best-effort and swallowed (see the docstring below), but a broken CUDA
# context can make EVERY admission fail, and the retry loop
# (`GPU_CAPACITY_MAX_ATTEMPTS`, up to 30 attempts) would otherwise log a full
# traceback on each one. Latched module-level: the first failure logs
# `exc_info=True`, every one after that in this process logs the message
# only. Never resets — if CUDA is broken it stays broken until restart, so a
# second full trace teaches nothing the first didn't already say.
_reclaim_failure_traced = False


def _reclaim_device_cache(device_key: str) -> bool:
    """Bare `gc.collect()` + `_empty_torch_cache`, with no target model
    to unload first (#1976). Returns True if the reclaim ran (CUDA or Apple's
    GPU available + no exception), False otherwise.

    Every reclaim ELSEWHERE in this file — `unload()`, `unload_design()`,
    `maybe_free_idle*` (Qwen/Coqui), the `_idle_evict_steps` ladder — is a
    side effect of freeing a specific *resident* model's tensors; that
    residency check is what makes their own `empty_cache()` call effective
    (there's something just-freed for it to return to the driver). But a
    chapter render leaves a caching-allocator pool behind on the render card
    even after the engine reports unloaded: the model itself was already
    freed and `empty_cache()`'d at unload time, yet the driver still shows
    several GB reserved on that card (measured ~3.9 GB, #1976's table) —
    fully reclaimable (a load/unload cycle on the SAME stranded state
    recovered it), just never reclaimed, because nothing is resident anymore
    for any existing reclaim path to key off. This function is the only one
    of the shape "reclaim regardless of what (if anything) is resident" —
    see `PlacementController._reclaim_stranded_cache` for why it runs as its
    own last-resort phase, once, only on the admission-failure path, rather
    than as another `_idle_evict_steps` entry.

    `device_key` does NOT scope which device's cache gets freed (#1993
    review M2 — corrects this docstring's earlier, wrong claim). Verified
    against the installed torch 2.11.0+cu128: `torch.cuda.empty_cache()`
    takes no device argument, and neither does `torch._C._cuda_emptyCache()`
    underneath it — `NativeCachingAllocator::emptyCache()` loops every
    device's allocator internally. An earlier version of this function
    wrapped the call in `with torch.cuda.device(idx):`, which did nothing to
    scope it (the call ignores torch's "current device" concept entirely) —
    removed rather than left in place implying a guarantee that was never
    real. `device_key` is kept as the parameter only for the log message
    below and as the seam the tests inject a fake `reclaim` hook through
    (`PlacementController.__init__`'s `reclaim=`); see
    `PlacementController._reclaim_stranded_cache` for the two guards
    (in-use check + per-device cooldown) that exist BECAUSE this call is
    global, not despite it — freeing another device's cache while a real op
    is running there forces that op to pay a fresh `cudaMalloc`, and
    `cudaFree` synchronises the whole device, not just one card.

    `gc.collect()` first (but only once CUDA is confirmed available, #1993
    review m9 — a CPU-only box shouldn't pay a full-heap collection on every
    failed admission), same reasoning as `unload()`: dropped `nn.Module`
    reference cycles keep their tensors alive past a plain `del`/None
    assignment until the collector runs, which would otherwise make
    `empty_cache()` a no-op. Safe to run even when something else IS
    resident on ANY device — `empty_cache()` only returns cache blocks the
    allocator holds but nothing currently references; it can never evict a
    live model's own tensors. That half of the old "never competes" claim
    stays true; the "with a real resident model's memory" half does not (see
    above) — it competes for cycles and for the freshly-emptied cache blocks
    themselves, just never for a live tensor.

    Best-effort: any torch/CUDA failure (no CUDA build, a poisoned context) is
    swallowed here, matching every other reclaim path in this file — this is
    a last-resort cushion, not a step whose failure should propagate. Returns
    False so callers can distinguish "ran" from "did not run"."""
    global _reclaim_failure_traced
    try:
        import torch  # type: ignore

        if not torch.cuda.is_available() and not _mps_available():
            return False
        gc.collect()
        _empty_torch_cache(torch)
        return True
    except Exception:
        log.warning(
            "stranded-cache reclaim failed for %s",
            device_key,
            exc_info=not _reclaim_failure_traced,
        )
        _reclaim_failure_traced = True
        return False


# #1993 review (C1) — the per-device reclaim cooldown. A module constant, not
# an env knob: this isn't an operator-facing tunable (per CLAUDE.md, a new
# knob needs a config-registry entry + wiki row; this doesn't rise to that —
# there's one defensible value, not a tradeoff an operator would want to
# make), just a guard against the retry-storm shape below. See
# `PlacementController._reclaim_stranded_cache` for why it exists.
_RECLAIM_COOLDOWN_SECONDS = 30.0

# #4995 — an outside-usage refusal needs the card's outside share to clear this
# floor (MiB): the per-process and driver readings are taken at different
# instants while our own ops allocate, so a smaller gap is noise, not a signal.
_FOREIGN_NOISE_FLOOR_MB = 256
# Rate-limit window for the "admitted despite the driver figure" log (per card).
_FOREIGN_LOG_WINDOW_S = 60.0


def _load_pynvml():
    """#2094 — lazy, guarded import of the optional `pynvml` (package name
    `nvidia-ml-py`) dependency `PlacementController._foreign_pid_holds_device`
    uses for per-process VRAM attribution. A separate top-level function (not
    inlined into the caller) so tests can monkeypatch it directly to script
    "NVML unavailable" or a fake module's process list, without needing the
    real optional dependency installed or a real device to query. Returns the
    module, or `None` when it isn't importable — never raises."""
    try:
        import pynvml  # type: ignore

        return pynvml
    except Exception:
        return None


def _capacity_driver_free_enabled() -> bool:
    """#4995 — kill switch for the driver-wide free-VRAM reading in
    `probe_capacity`. Default ON; `SIDECAR_CAPACITY_DRIVER_FREE=0` turns the
    reading off (CUDA rows still carry `driverFreeMb: null`, so the row shape
    never depends on the switch).
    Parsed with `_parse_bool`: `0`/`false`/`no`/`off` all disable it (a sidecar
    started outside the server gets the raw string)."""
    return _parse_bool(os.environ.get("SIDECAR_CAPACITY_DRIVER_FREE"), True)


class _DriverMemReader:
    """#4995 — the driver-wide (NVML) free VRAM per CUDA card.

    On the display-attached Windows card this was measured on, a card another
    program had filled still read as nearly empty in `torch.cuda.mem_get_info`
    (an earlier eGPU run saw other processes there). NVML is the driver-wide one.
    Cards are matched to torch's by UUID (`GPU-` prefix dropped, lowercased) —
    never by index, which NVML and torch order differently.

    NVML is initialised ONCE per process and never shut down: the C library
    reference-counts nvmlInit/nvmlShutdown, so the init/shutdown pair
    `PlacementController._foreign_pid_holds_device` brackets each call in only
    moves the count between our 1 and 2 and cannot invalidate our handles.
    Only HANDLES are kept — a free-memory figure is read fresh on every call (a
    cached one is stale right after an unload, which is when Node retries).

    `free_mib` NEVER raises. pynvml missing latches "unavailable" for good (one
    log line); a failed nvmlInit answers None (one log line) and is retried
    after `_REBUILD_INTERVAL_S`, so the probe behaves exactly as it did before
    until NVML comes up. A handle that errors (GPU lost)
    answers None for that card and marks the map stale; a stale map is rebuilt
    at most once per `_REBUILD_INTERVAL_S`. One lock guards all state: it is
    warmed on a worker thread and read from the event loop."""

    _REBUILD_INTERVAL_S = 30.0

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._nvml: Any = None
        self._unavailable = False
        # A FAILED nvmlInit is retried after the rebuild throttle (a sidecar that
        # boots before the driver / an eGPU is ready must heal, as the per-call
        # init in `_foreign_pid_holds_device` always did); only a missing
        # pynvml import is permanent. `_init_failed_at` is the clock reading of
        # the last failed attempt; `_init_failure_logged` keeps the log to once.
        self._init_failed_at: Optional[float] = None
        self._init_failure_logged = False
        self._handles: dict[str, Any] = {}
        self._built = False
        self._stale = False
        self._last_build = 0.0

    @staticmethod
    def _normalise(uuid: Any) -> str:
        s = str(uuid).strip().lower()
        return s[4:] if s.startswith("gpu-") else s

    def _latch_unavailable(self, reason: str) -> None:
        self._unavailable = True
        log.warning(
            "driver-wide free VRAM unavailable (%s) — capacity uses torch's per-process figure",
            reason,
        )

    def _ensure_ready_locked(self) -> bool:
        """Init NVML (once) and build the handle map (once, then only when
        stale and past the throttle). True when NVML is usable."""
        if self._unavailable:
            return False
        if self._nvml is None:
            now = self._clock()
            if self._init_failed_at is not None and now - self._init_failed_at < self._REBUILD_INTERVAL_S:
                return False
            nvml = _load_pynvml()
            if nvml is None:
                self._latch_unavailable("pynvml not installed")
                return False
            try:
                nvml.nvmlInit()
            except Exception as exc:
                self._init_failed_at = now
                if not self._init_failure_logged:
                    self._init_failure_logged = True
                    log.warning(
                        "driver-wide free VRAM unavailable (nvmlInit failed: %s) — capacity uses "
                        "torch's per-process figure; will retry on the next capacity read, at most every %.0f s",
                        exc, self._REBUILD_INTERVAL_S,
                    )
                return False
            self._nvml = nvml
            if self._init_failed_at is not None:
                self._init_failed_at = None
                log.info("driver-wide free VRAM available again (nvmlInit succeeded)")
        now = self._clock()
        if not self._built or (self._stale and now - self._last_build >= self._REBUILD_INTERVAL_S):
            self._rebuild_locked(now)
        return True

    def _rebuild_locked(self, now: float) -> None:
        """Re-read NVML's card list. The map is marked stale again when the
        build was empty or incomplete (a count error, a card whose handle or
        UUID failed), so the next call past the throttle retries it instead of
        trusting a short map forever."""
        handles: dict[str, Any] = {}
        incomplete = False
        try:
            count = int(self._nvml.nvmlDeviceGetCount())
            for i in range(count):
                try:
                    h = self._nvml.nvmlDeviceGetHandleByIndex(i)
                    handles[self._normalise(self._nvml.nvmlDeviceGetUUID(h))] = h
                except Exception:
                    incomplete = True  # one unreadable card must not hide the others
            incomplete = incomplete or not handles
        except Exception:
            incomplete = True
        self._handles = handles
        self._built = True
        self._stale = incomplete
        self._last_build = now

    def _handle_locked(self, uuid: Any) -> Any:
        """The NVML handle for a torch UUID, or None. An unknown UUID marks the
        map stale (a card added since the build) — still one rebuild per
        throttle window. Caller holds the lock."""
        if not uuid or str(uuid).startswith("idx-"):
            return None
        if not self._ensure_ready_locked():
            return None
        handle = self._handles.get(self._normalise(uuid))
        if handle is None:
            self._stale = True
        return handle

    def handle_for(self, uuid: Optional[str]) -> Any:
        """The NVML device handle for a torch UUID (the same match
        `free_mib` uses), or None when unknown / NVML unavailable. Never
        raises."""
        try:
            with self._lock:
                return self._handle_locked(uuid)
        except Exception:
            return None

    def warm(self) -> None:
        """Load the NVML DLL and build the map off the event loop (called via
        `asyncio.to_thread` at startup). No-op with the kill switch off or no
        NVIDIA card; never raises."""
        try:
            if not _capacity_driver_free_enabled() or _cuda_is_rocm() or _cuda_device_count() == 0:
                return
            with self._lock:
                self._ensure_ready_locked()
        except Exception:
            pass

    def free_mib(self, uuid: Optional[str]) -> Optional[int]:
        """The card's driver-wide free VRAM in MiB, or None when unknown. Never
        raises."""
        try:
            with self._lock:
                handle = self._handle_locked(uuid)
                if handle is None:
                    return None
                try:
                    return int(self._nvml.nvmlDeviceGetMemoryInfo(handle).free) // 1_048_576
                except Exception:
                    self._stale = True
                    return None
        except Exception:
            return None


_DRIVER_MEM = _DriverMemReader()


def _admission_model_label(engine: str, model: Optional[str]) -> str:
    """The ` model=...` part of an admission warning, or "" with no name to print."""
    if model:
        return f" model={model}"
    # The 0.6B is requested with no model name (#6729).
    return " model=0.6b" if engine == "qwen" else ""


class PlacementController:
    """Capacity-aware admission: decides which device (or cpu, or no
    capacity) a model load / synth op may proceed on, and reserves the
    FootprintTable's peak-mb estimate for the winning device so a second
    concurrent op can't double-book VRAM the first one already claimed."""

    def __init__(
        self,
        probe: Callable[[], list[dict]] = probe_capacity,
        footprints: Optional["FootprintTable"] = None,
        ledger: Optional["ReservationLedger"] = None,
        reserve_mb: Optional[Callable[[], int]] = None,
        idle_evict_steps: Optional[Callable[[str, str], list["EvictStep"]]] = None,
        is_resident: Optional[Callable[[str], Optional[str]]] = None,
        reclaim: Optional[Callable[[str], bool]] = None,
        own_resident_tier: Optional[Callable[[str, Optional[str], Optional[dict]], tuple[Optional[str], int, Optional[str]]]] = None,
        any_model_resident: Optional[Callable[[str], bool]] = None,
        will_load: Optional[Callable[[str, Optional[str], Optional[dict]], bool]] = None,
        add_load_steps: Optional[
            Callable[[str, str, Optional[str], Optional[dict], list["EvictStep"]], list["EvictStep"]]
        ] = None,
        kept_tier_card: Optional[Callable[[str, Optional[str], Optional[dict]], Optional[tuple]]] = None,
    ) -> None:
        self.probe = probe
        # #6417 — what `_kept_qwen_tier_card` reports about a resident model this
        # op must not evict and may be admitted beside, else None.
        self.kept_tier_card = kept_tier_card if kept_tier_card is not None else (lambda engine, model, cfg: None)
        # #6417 — extra eviction steps, run for a model load only.
        self.add_load_steps = (
            add_load_steps if add_load_steps is not None
            else (lambda device_key, engine, model, cfg, steps: steps)
        )
        # #6417 — True when admitting this op would load a model; such an op
        # aims to stay under the ledger's soft capacity.
        self.will_load = will_load if will_load is not None else (lambda engine, model, cfg: False)
        # #4079 — `(evict_step_name, weights_mb, card)` for the request's OWN tier
        # when it is already resident, else `(None, 0, None)`. The step is never
        # run on the request's behalf (it would unload the model the request is
        # about to use). `weights_mb` is added to `card`'s FREE memory for THIS
        # request's fit check only, and the request is restricted to `card`: the
        # resident weights are already out of the free VRAM the probe reads, so
        # the cold peak double-counts them. The ledger still books the FULL
        # peak, so every other admission sees `total - peak` and a reload stays
        # covered.
        self.own_resident_tier = own_resident_tier if own_resident_tier is not None else (lambda engine, model, cfg: (None, 0, None))
        # Evict-step names a live reservation needs resident (name -> holders),
        # so another admission's ladder cannot run them between this
        # reservation's hold and the op's own in-flight claim.
        self._protected_steps: dict[str, int] = {}
        self.footprints = footprints if footprints is not None else FootprintTable()
        self.ledger = ledger if ledger is not None else ReservationLedger()
        # `reserve_mb` is the GPU_RESERVE_MB CAP/ceiling, not a flat reserve —
        # the actual per-device cushion is `_device_reserve_mb(total, cap)`,
        # min(5% of that device's own VRAM, this cap). See `_device_reserve_mb`.
        self.reserve_mb = reserve_mb if reserve_mb is not None else (lambda: int(os.environ.get("GPU_RESERVE_MB", 500)))
        self.idle_evict_steps = idle_evict_steps if idle_evict_steps is not None else (lambda device_key, engine: [])
        self.is_resident = is_resident if is_resident is not None else (lambda engine: None)
        # #4163 — gates the learned sample: True = an op admitted now is WARM and
        # records nothing. Default reuses `is_resident` so test doubles keep meaning.
        self.any_model_resident = (
            any_model_resident if any_model_resident is not None
            else (lambda engine: self.is_resident(engine) is not None)
        )
        # #1976 — injectable so tests can assert call count / sequence a fake
        # probe against without a real allocator; see `_reclaim_stranded_cache`.
        self.reclaim = reclaim if reclaim is not None else _reclaim_device_cache
        # #1993 review (C1) — last `time.monotonic()` a reclaim actually ran,
        # per device_key. Read/written only by `_reclaim_stranded_cache`'s
        # cooldown guard; see there for why.
        self._last_reclaim: dict[str, float] = {}
        # #4995 — rate limit for the "admitted despite the driver figure" log;
        # the clock is injectable for tests.
        self._foreign_log_last: dict[str, float] = {}
        self._foreign_log_clock: Callable[[], float] = time.monotonic
        # Serialises the admission-RESOLUTION phase only (probe -> try_hold ->
        # evict -> resolve) across concurrent `reservation()` calls (plan 273,
        # T4) — NOT the `yield`/`finally` (that would serialise every op
        # against every other op for its whole duration, not just admission).
        # Needed because T2 made `_evict_until` suspend at its
        # `asyncio.to_thread` call: two concurrent handlers could otherwise
        # interleave probe -> evict -> try_hold and over-evict, or decide
        # against a stale probe (§2.4). `admit()` deliberately does NOT take
        # this lock — see its docstring.
        self._admit_lock = asyncio.Lock()

    @staticmethod
    def _device_key(d: dict) -> str:
        return "cpu" if d["kind"] == "cpu" else f"{d['kind']}:{d['index']}"

    def _gpu_candidates(
        self, devices: list[dict], resident_or_pinned: Optional[str]
    ) -> list[tuple[str, int, int]]:
        """[(device_key, freeMb, totalMb)] to consider. A resident engine (or
        one pinned by operator env config) is restricted to ONLY that device
        (no migration) — and only if that device is still present in the
        probe (a dropped eGPU yields no candidates → noCapacity). Otherwise
        every GPU device is a candidate."""
        gpus = [
            (self._device_key(d), d["freeMb"], d["totalMb"])
            for d in devices
            if d["kind"] != "cpu"
        ]
        if resident_or_pinned is not None:
            return [c for c in gpus if c[0] == resident_or_pinned]
        return gpus

    @staticmethod
    def _credit_candidates(
        candidates: list[tuple[str, int, int]], card: Optional[str], credit_mb: int
    ) -> list[tuple[str, int, int]]:
        """#4079 — the own-tier fit view: the resident weights added to `card`'s
        free memory (callers already restrict candidates to `card` through the
        placement constraint). Identity when there is no credit."""
        if card is None or credit_mb <= 0:
            return candidates
        return [(k, free + credit_mb if k == card else free, total) for k, free, total in candidates]

    def _live_credit(
        self, engine: str, model: Optional[str], cfg: Optional[dict],
        protect: str | tuple[str, ...] | None, credit_card: Optional[str], credit_mb: int,
    ) -> int:
        """#4102 — the credit to add to a RE-probe: re-read residency, because the
        idle watchdog runs on its own thread and may free a credited model during
        a ladder step. The re-probe then already counts the freed weights, so the
        up-front credit would count them twice. A changed tier or card drops the
        credit; a partly freed one (e.g. only the 0.6B base) shrinks it. So the
        tiers are compared without `qwen.base`, which `_qwen_protect` adds or
        drops as the 0.6B comes and goes."""
        if credit_card is None or credit_mb <= 0:
            return credit_mb
        now_protect, now_mb, now_card = self.own_resident_tier(engine, model, cfg)
        def tier(steps):
            return [s for s in (steps if isinstance(steps, tuple) else (steps,)) if s not in (None, "qwen.base")]

        if tier(now_protect) != tier(protect) or now_card != credit_card:
            return 0
        return min(now_mb, credit_mb)

    def _worst_device_key(self, devices: list[dict]) -> Optional[str]:
        """The GPU device with the MOST headroom (closest to fitting) — the one
        Node should try to free the analyzer's share from, since it's where an
        evict is likeliest to cross the threshold. None if the probe shows no
        GPU. (Diverges deliberately from an earlier 'largest shortfall' note:
        max-headroom is the recoverable device, not the least-recoverable one.)

        #1993 review (M3) — on a multi-GPU box this is systematically the
        WRONG card to target for `_reclaim_stranded_cache` (#1976): a
        stranded caching-allocator pool REDUCES a device's apparent headroom,
        so the device holding one is the one this function is least likely
        to pick. Demonstrated on a two-device simulation
        (`test_reclaim_target_is_the_wrong_card_on_a_two_device_box` in
        test_placement.py): pool on cuda:0, this returns cuda:1. Harmless in
        practice only because `_reclaim_device_cache` reclaims EVERY device's
        cache, not just the passed-in one (#1993 review M2) — so the wrong
        pick still frees the right pool as a side effect. Do not read
        "reclaim target" as "the device whose cache gets freed"; it isn't."""
        reserve_cap = self.reserve_mb()
        best_key: Optional[str] = None
        best_headroom: Optional[int] = None
        for d in devices:
            if d["kind"] == "cpu":
                continue
            key = self._device_key(d)
            headroom = min(d["freeMb"], d["totalMb"] - self.ledger.reserved_mb(key)) - _device_reserve_mb(
                d["totalMb"], reserve_cap
            )
            if best_headroom is None or headroom > best_headroom:
                best_key, best_headroom = key, headroom
        return best_key

    async def _evict_until(
        self,
        device_key: str,
        engine: str,
        fits: Callable[[], Any],
        protect: str | tuple[str, ...] | None = None,
        model: Optional[str] = None,
        cfg: Optional[dict] = None,
        load: bool = False,
    ) -> Any:
        """Run eviction steps one at a time, re-probing after each, and stop the
        moment `fits()` reports success (#1920A).

        `fits` is the caller's own retry — `try_hold` for `reservation()` (which
        holds), `best_fit` for `admit()` (which does not) — so "enough freed" is
        decided by LIVE capacity, never by a boolean 'something was freed'.
        Returns whatever `fits()` returned on success, or None.

        A step that raises is skipped, not fatal: eviction is best-effort, and
        one engine's teardown failing must not deny the whole admission.

        `step.run()` runs on a worker thread via `asyncio.to_thread` (plan
        273, T2/T3) — an engine lock is never acquired from the event loop.
        Contention is resolved by *waiting*, but the wait — and everything
        downstream of it, including a step's `gc.collect()`/`empty_cache()`
        reclaim — happens off the loop. The `maybe_free_idle*` methods keep
        their blocking `acquire()` and re-validate legs byte for byte; only
        the CALLER of `step.run()` moved. This mirrors the idle watchdogs
        (`:6703`, `:6706`, `:6764`, `:6840`), which already offload these
        same methods so the event loop and /health stay live.
        """
        steps = self.idle_evict_steps(device_key, engine)
        # #6417 — the two Qwen tiers never evict each other, warm op or load.
        if engine == "qwen" and "1.7b" not in (model or ""):
            steps = [step for step in steps if step.name != "qwen.base17"]
        if load:
            steps = self.add_load_steps(device_key, engine, model, cfg, steps)
        for step in steps:
            if step.name in _step_names(protect) or self._protected_steps.get(step.name, 0) > 0:
                # #4079 — a resident tier an admitted op (or this request) is
                # about to use: evicting it would unload the model it needs.
                continue
            # Re-read on every iteration, not once before the loop: nothing
            # here awaits today (every `reservation()` call site enters this
            # synchronously on the event loop), so a snapshot taken up front
            # would be safe in practice — but re-reading is one lock-guarded
            # set comprehension per step (<=5 iterations) and keeps the
            # #1920B guard correct even if a future step becomes async or is
            # offloaded to a thread, instead of relying on an undocumented
            # assumption that could go silently stale on the last, most
            # expensive step.
            held_by = self.ledger.engines_holding(device_key)
            if step.reserved_key is not None and step.reserved_key in held_by:
                # This engine's op is already admitted and holds VRAM for it
                # (#1920B) — the reservation spans the whole op, including the
                # window before its worker thread claims the in-flight counter.
                continue
            try:
                if not await asyncio.to_thread(step.run):
                    continue
            except Exception:
                log.warning("evict step %s failed", step.name, exc_info=True)
                continue
            log.info("admission ladder (%s): evicted step %s on %s", engine, step.name, device_key)
            got = fits()
            if got is not None:
                return got
        return None

    async def _reclaim_stranded_cache(self, device_key: str) -> None:
        """The #1976 last-resort reclaim: a bare `gc.collect()` +
        `_empty_torch_cache`, called by `admit()` /
        `_resolve_admission()` AFTER `_evict_until`'s residency ladder has
        already run and failed.

        Deliberately NOT another `_idle_evict_steps` entry (see that
        function's own #1976 note for the full reasoning): this reclaim has
        no residency precondition — there's no "nothing loaded here, skip"
        case for it the way every real eviction step has — so it belongs
        outside that per-engine, cheapest-reload-first list, as its own
        unconditional final phase instead.

        Two guards (#1993 review C1) sit in front of the actual reclaim —
        each is a plain early return, so `admit()`/`_resolve_admission()`
        need no changes of their own to get both:

        1. **In use → skip.** `ledger.engines_holding(device_key)` is the
           existing "don't touch what's in flight" authority (#1920B,
           already used by `_evict_until` for the identical reasoning). A
           STRANDED pool is by definition one nothing is using — if this
           returns non-empty, `device_key` isn't stranded, it's live, and
           reclaiming would instead be racing `_reclaim_device_cache`'s
           process-wide `empty_cache()` (#1993 review M2) against that op's
           own allocator.
        2. **Cooldown → skip.** `_RECLAIM_COOLDOWN_SECONDS` per `device_key`,
           except on Apple's GPU (below).
           Without this, a genuine `noCapacity` 503 gets retried by Node's
           `withCapacityRetry` (`server/src/gpu/capacity-retry.ts`) up to
           `GPU_CAPACITY_MAX_ATTEMPTS` (default 30) every
           `GPU_CAPACITY_POLL_MS` (default 2000ms) — EVERY retry re-enters
           here, so an unrelated refused op (an ASR transcribe, a voice
           design) during a chapter render would fire up to 30
           `gc.collect()` + `empty_cache()` cycles into the render's own
           allocator, each one running under `reservation()`'s
           `_admit_lock` and each one's `cudaFree` implicitly synchronising
           the device.

        #6605 — an `mps:` key has no cooldown. Metal keeps the previous
        line's working memory cached, which on a Mac short of memory is what
        refuses the next line, so it is emptied before every refusal. Guard 1
        still holds, and a warm Qwen batch, which holds no booking, also skips
        the reclaim there (`_qwen_batch_in_flight`); a request refused over and
        over pays one collection per retry.

        Runs on a worker thread via `asyncio.to_thread`, same reasoning as
        every `step.run()` in `_evict_until`: `empty_cache()` can block on
        the CUDA allocator's own lock, and this must not stall the event
        loop (`/health` etc.) any more than a real eviction step would."""
        if self.ledger.engines_holding(device_key):
            return
        if device_key.startswith("mps:") and _qwen_batch_in_flight():
            return
        now = time.monotonic()
        last = self._last_reclaim.get(device_key)
        if not device_key.startswith("mps:") and last is not None and (now - last) < _RECLAIM_COOLDOWN_SECONDS:
            return
        self._last_reclaim[device_key] = now
        await asyncio.to_thread(self.reclaim, device_key)

    async def admit(
        self,
        engine: str,
        model: Optional[str],
        cfg: Optional[dict],
        cpu_capable: bool,
        heavy: bool,
        pinned: Optional[str] = None,
        preferred: Optional[str] = None,
    ) -> dict:
        """PURE placement DECISION — holds NO reservation (that is
        `reservation()`'s job). Returns `{"device": key}` | `{"device": "cpu"}`
        | `{"noCapacity": {"neededMb", "deviceKey"}}`. Fit-checks the resident
        device too: a resident model's transient decode peak must still fit
        alongside whatever (e.g. a co-resident analyzer) grew into its VRAM —
        being resident is not a free pass. `deviceKey`/`analyzerEvictWouldHelp`
        note: the sidecar reports only `{neededMb, deviceKey}`; Node computes
        `evictWouldHelp` from /api/ps. `pinned` is an operator-configured
        device key (e.g. from an engine's *_DEVICE env) restricting candidates
        to that one device when the engine isn't already resident — residency
        always takes precedence since the model is already loaded there.
        `preferred` tries that device first via the read-only `best_fit`
        (never `try_hold` — this function holds nothing), then falls back to
        the unconstrained candidates below if it doesn't fit or isn't given.
        NOTE: unlike `reservation()`'s `preferred` handling, this function does
        NOT apply the #3097/#3165 75%-tolerance check before trying the hinted
        device. Since `admit()` has no production caller today (see
        test_placement.py), the asymmetry carries no runtime impact; if one
        ever appears, this difference should be reconciled or the new caller
        should use `reservation()` instead.

        Deliberately does NOT take `_admit_lock` (plan 273, T4), unlike
        `reservation()` — two reasons, not one:
        (1) `asyncio.Lock` is non-reentrant, and `test_placement.py` calls
        `admit()` from INSIDE an open `with pc.reservation(...)` block —
        taking the lock here symmetrically would deadlock.
        (2) It's unnecessary: `admit()` holds NO reservation (see above), so
        it cannot double-book anything the lock would need to protect — it's
        a pure decision, always re-checked live by its caller."""
        # #2094 review R11 — consult residency before booking, same as
        # `_resolve_admission`/`reservation()` (the binding decision this
        # advisory `admit()` must not disagree with, e.g. for a resident ASR
        # engine's `neededMb`).
        resident = self.is_resident(engine)
        peak = self.footprints.peak_mb(engine, model, cfg, resident is not None)
        protect, credit_mb, credit_card = self.own_resident_tier(engine, model, cfg)
        constraint = credit_card if credit_card is not None else (resident if resident is not None else pinned)
        reserve_cap = self.reserve_mb()
        devices = self.probe()
        if _coqui_runs_on_cpu(engine, devices, constraint):
            return {"device": "cpu"}
        candidates = self._credit_candidates(self._gpu_candidates(devices, constraint), credit_card, credit_mb)

        key = None
        if preferred is not None and constraint is None:
            key = self.ledger.best_fit(
                [c for c in candidates if c[0] == preferred], peak, reserve_cap
            )
        if key is None:
            key = self.ledger.best_fit(candidates, peak, reserve_cap)
        if key is not None:
            return {"device": key}
        if cpu_capable and not heavy:
            return {"device": "cpu"}

        # The credited, resident or pinned card (whichever `constraint` names)
        # is the only card this request can run on, so it is also the
        # ladder's target (#4079, #4164).
        worst = constraint if constraint is not None else self._worst_device_key(devices)
        if worst is not None:
            def _fits():
                probed = self.probe()
                live = self._live_credit(engine, model, cfg, protect, credit_card, credit_mb)
                return self.ledger.best_fit(
                    self._credit_candidates(self._gpu_candidates(probed, constraint), credit_card, live),
                    peak, reserve_cap,
                )

            key = await self._evict_until(worst, engine, _fits, protect, model, cfg, load=False)
            if key is not None:
                return {"device": key}
            worst = constraint if constraint is not None else self._worst_device_key(self.probe())
        # A resident engine can only ever run on its own device, so point Node
        # at THAT device to evict from — not a roomier non-resident GPU where an
        # evict wouldn't let this (non-migratable) model fit. A pinned (but not
        # yet resident) op needs Node to evict from ITS pinned card too.
        device_key = credit_card if credit_card is not None else (
            resident if resident is not None else (pinned if pinned is not None else worst)
        )
        # Last resort before reporting noCapacity (#1976): `_evict_until` above
        # only frees RESIDENT engines — a stranded, reserved-but-unallocated
        # pool left behind by an earlier unload has nothing there for it to
        # evict, so it falls straight through unreclaimed even after the whole
        # ladder ran. One bare reclaim + one re-probe, only here on the
        # failure path, so a stranded pool can never by itself cause a refusal.
        if device_key is not None:
            await self._reclaim_stranded_cache(device_key)
            probed = self.probe()
            live = self._live_credit(engine, model, cfg, protect, credit_card, credit_mb)
            key = self.ledger.best_fit(
                self._credit_candidates(self._gpu_candidates(probed, constraint), credit_card, live),
                peak, reserve_cap,
            )
            if key is not None:
                return {"device": key}
        return {"noCapacity": {"neededMb": max(peak - credit_mb, 0), "deviceKey": device_key}}

    @staticmethod
    def _observed_mb(device_key: Optional[str], baseline_mb: Optional[int] = None) -> int:
        """Best-effort VRAM THIS op added, used to ratchet FootprintTable's
        learned estimate (#4163): `max_memory_allocated - baseline_mb`, floored
        at 0. The baseline is the memory already allocated on the card when the
        op started, so the sample is the op's own increment, not everything
        torch holds. Returns 0 (a discarded sample, `record` drops <= 0) when
        torch/CUDA isn't available, the device wasn't a CUDA one, on any
        exception, or when `baseline_mb is None` (unreadable or a warm op)."""
        if not device_key or not device_key.startswith(("cuda:", "rocm:")):
            return 0
        if baseline_mb is None:
            return 0
        try:
            import torch  # type: ignore

            index = int(device_key.split(":", 1)[1])
            return max(int(torch.cuda.max_memory_allocated(index) // 1_048_576) - baseline_mb, 0)
        except Exception:
            return 0

    @staticmethod
    def _reset_peak_mb(device_key: Optional[str]) -> Optional[int]:
        """Resets CUDA's peak-allocated counter for `device_key` right before
        an op starts and returns the baseline (#4163): the memory already
        allocated on the card at that instant, in MB, read AFTER the reset.
        The paired `_observed_mb` subtracts it, so the sample is the op's own
        increment. Returns None for a non-CUDA/ROCm key, when torch is
        missing, or on any exception (None = discard the sample)."""
        if not device_key or not device_key.startswith(("cuda:", "rocm:")):
            return None
        try:
            import torch  # type: ignore

            index = int(device_key.split(":", 1)[1])
            torch.cuda.reset_peak_memory_stats(index)
            return int(torch.cuda.memory_allocated(index) // 1_048_576)
        except Exception:
            return None

    @staticmethod
    def _device_free_mb(device_key: Optional[str]) -> Optional[int]:
        """#2094 — device-level free VRAM (`torch.cuda.mem_get_info`), in MB.

        `_observed_mb`/`_reset_peak_mb` above read torch's OWN caching
        allocator peak — which is exactly right for a torch-resident engine
        (Qwen, Coqui, ECAPA), but blind to an allocation torch never sees.
        faster-whisper's CTranslate2 backend allocates its weights/buffers via
        its own CUDA context, entirely outside torch's allocator, so a COLD
        ASR load measured via `_observed_mb` reads whatever residual torch
        activity happened to be co-resident — a plausible source of the
        contaminated 3707 MB `asr` figure that motivated #2094 in the first
        place. (#2682: a resident "asr.warm" forward was moved off this
        method onto `_observed_mb`, on the theory that its own torch-side
        activity, unlike CTranslate2's weights, is enough for the allocator
        peak to see; #2930/#3012 disproved that on real hardware and #3036
        tried an NVML per-process reading instead. As of #3266 the resident
        case is back HERE — a device-wide free-memory delta with the same
        foreign-PID/concurrent-reservation guards the cold case uses, so this
        method serves BOTH `asr` branches and no longer cold-only.)

        A before/after DELTA of this device-wide free-memory reading — not a
        single snapshot — is what `_resolve_admission`/`reservation()` use for
        a COLD `asr` load specifically (see there): it sees ANY allocation on
        the device, CTranslate2's included, at the cost of also seeing every
        OTHER engine's. That attribution problem is NOT fully solved here —
        `reservation()`'s ASR branch discards a measurement instead of trusting
        it whenever another engine holds a concurrent reservation on the same
        device, which narrows but cannot eliminate it (a foreign, non-sidecar
        process on the same card is invisible to the ledger). Returns `None`
        (not 0) on any failure so callers can tell "measured a real value" from
        "couldn't measure" — 0 would look like a legitimate delta."""
        if not device_key or not device_key.startswith(("cuda:", "rocm:")):
            return None
        try:
            import torch  # type: ignore

            index = int(device_key.split(":", 1)[1])
            free_b, _total_b = torch.cuda.mem_get_info(index)
            return int(free_b // 1_048_576)
        except Exception:
            return None

    @staticmethod
    def _foreign_pid_holds_device(device_key: Optional[str]) -> Optional[bool]:
        """#2094 — per-process VRAM attribution via NVML, closing the
        cold-bucket gap the two existing guards leave open: Guard 1
        (`ledger.engines_holding`) only knows about SIDECAR-tracked
        reservations, and Guard 2 (the implausible-delta ceiling in
        `reservation()`) is WARM-only. A foreign, non-sidecar process on the
        same card — a concurrent worktree's pytest suite holding VRAM is the
        documented failure mode — is invisible to both, and a COLD ASR
        reservation's delta has no ceiling at all, so it can be contaminated
        exactly like #2094's own 3707 MB finding.

        Enumerates the device's compute processes via
        `nvmlDeviceGetComputeRunningProcesses` and reports whether any PID
        OTHER than this process currently holds memory there.

        Returns:
          - `True`  — a foreign PID is present; the caller must discard the
            sample.
          - `False` — NVML was queried successfully and every process
            holding memory on the device (if any) is this one; a positive
            confirmation the reading is attributable.
          - `None`  — could not determine (non-CUDA device, `pynvml` not
            installed, NVML init/query failure, an unexpected shape). The
            caller MUST treat `None` exactly like `True` (discard) — an
            unattributable reading must never become a learned p95.

        Never raises. NVML covers NVIDIA only — a `rocm:` device_key returns
        `None` (AMD's equivalent is `amdsmi`, out of scope here)."""
        if not device_key or not device_key.startswith("cuda:"):
            return None
        pynvml = _load_pynvml()
        if pynvml is None:
            return None
        try:
            index = int(device_key.split(":", 1)[1])
            pynvml.nvmlInit()
            try:
                # #4995 — torch's index and NVML's enumeration order differ
                # (and CUDA_VISIBLE_DEVICES remaps), so resolve the card by
                # UUID. A UUID NVML does not list is unknown (None), never a
                # guess at another card; only a torch with no UUID at all
                # falls back to the index.
                uuid = _cuda_uuid(index)
                if uuid is not None:
                    handle = _DRIVER_MEM.handle_for(uuid)
                    if handle is None:
                        return None
                else:
                    handle = pynvml.nvmlDeviceGetHandleByIndex(index)
                procs = pynvml.nvmlDeviceGetComputeRunningProcesses(handle)
            finally:
                pynvml.nvmlShutdown()
            own_pid = os.getpid()
            return any(getattr(p, "pid", None) != own_pid for p in procs)
        except Exception:
            return None

    def _foreign_shortfall(
        self,
        devices: list[dict],
        candidates: list[tuple[str, int, int]],
        preferred: Optional[str],
        constraint: Optional[str],
        credit_card: Optional[str],
        credit_mb: int,
        peak: int,
        reserve_cap: int,
    ) -> Optional[dict]:
        """#4995 — would this op be admitted today on a card whose DRIVER-wide
        free memory says it does not fit, because other processes hold the
        difference? Holds nothing and evicts nothing.

        The card K is the one `try_hold` would pick without running the
        ladder: the same preferred-first-then-all `best_fit` over the same
        credited per-process candidates. `None` (caller falls through to the
        unchanged path) unless K exists, its row has a driver figure, the op
        does NOT fit on that figure under the same credit / reservation /
        reserve rules, and the outside share (`freeMb - driverFreeMb`) is at
        least `_FOREIGN_NOISE_FLOOR_MB` — the two readings are taken at
        different instants while our own ops allocate."""
        k: Optional[str] = None
        if preferred is not None and constraint is None:
            k = self.ledger.best_fit([c for c in candidates if c[0] == preferred], peak, reserve_cap)
        if k is None:
            k = self.ledger.best_fit(candidates, peak, reserve_cap)
        if k is None:
            return None
        row = next(
            (d for d in devices if d["kind"] != "cpu" and self._device_key(d) == k), None
        )
        if row is None:
            return None
        drv = row.get("driverFreeMb")
        if drv is None:
            return None
        driver_view = self._credit_candidates([(k, drv, row["totalMb"])], credit_card, credit_mb)
        headroom = self.ledger.get_headroom(k, driver_view[0][1], row["totalMb"], reserve_cap)
        if headroom >= peak:
            return None
        # The bare noise floor is the whole test: K fitting on the per-process
        # figure already implies `freeMb - driverFreeMb >= peak - headroom`
        # (min(free, x) - min(drv, x) <= free - drv, and any credit is added to
        # both views), so a "shortfall on the driver figure" clause could never
        # bind. Do not add one.
        foreign_mb = row["freeMb"] - drv
        if foreign_mb < _FOREIGN_NOISE_FLOOR_MB:
            return None
        return {"deviceKey": k, "foreignMb": foreign_mb}

    def _log_foreign_admit(self, engine: str, device_key: str, foreign_mb: int, probe: bool = False) -> None:
        """#4995 — an op the driver figure says does not fit, admitted anyway on
        the per-process figure because the caller allow-listed the card. Once
        per card per `_FOREIGN_LOG_WINDOW_S`, so a per-sentence synth does not
        log on every call."""
        now = self._foreign_log_clock()
        last = self._foreign_log_last.get(device_key)
        if last is not None and (now - last) < _FOREIGN_LOG_WINDOW_S:
            return
        self._foreign_log_last[device_key] = now
        if probe:
            # A probe loads nothing: say what will happen, not that it is admitting.
            log.info(
                "admission (%s): %s is short by the driver's figure only; ~%d MB is held by other "
                "processes — Castwright is in a back-off for this card, so the model will load on the "
                "per-process figure as before (may spill into shared memory and run slowly)",
                engine, device_key, foreign_mb,
            )
            return
        log.info(
            "admission (%s): %s is short by the driver's figure only; ~%d MB is held by other "
            "processes — admitting on the per-process figure as before (may spill into shared "
            "memory and run slowly)",
            engine, device_key, foreign_mb,
        )

    def _admission_view(
        self, engine: str, model: Optional[str], cfg: Optional[dict], pinned: Optional[str]
    ) -> tuple:
        """The read-only front of `_resolve_admission` — residency, the op's
        peak, the own-tier credit, the placement constraint and the credited
        per-process candidates. Holds and evicts nothing; shared with
        `foreign_probe` so the dry run classifies on exactly the same inputs a
        real admission would."""
        resident = self.is_resident(engine)
        # #2094 — consult residency BEFORE booking: an already-resident engine
        # (currently only distinguished for "asr", see `FootprintTable._key`)
        # needs an incremental forward-only reservation, not the cold-load peak
        # unconditionally booked before this.
        peak = self.footprints.peak_mb(engine, model, cfg, resident is not None)
        protect, credit_mb, credit_card = self.own_resident_tier(engine, model, cfg)
        constraint = credit_card if credit_card is not None else (resident if resident is not None else pinned)
        if constraint is None and engine == "qwen":
            # #6417 — the Qwen models share one engine-wide card. While another
            # Qwen op holds a booking (its cold load still running, so nothing
            # is resident yet), this op is admitted to that card too.
            constraint = self.ledger.card_held_by("qwen")
        reserve_cap = self.reserve_mb()
        devices = self.probe()
        candidates = self._credit_candidates(self._gpu_candidates(devices, constraint), credit_card, credit_mb)
        return resident, peak, protect, credit_mb, credit_card, constraint, reserve_cap, devices, candidates

    async def foreign_probe(
        self,
        engine: str,
        model: Optional[str],
        cfg: Optional[dict],
        pinned: Optional[str],
        foreign: dict,
    ) -> Optional[dict]:
        """#4995 — CHECK-ONLY twin of the outside-usage refusal. Answers the
        advisory `noCapacity` body a real `reservation()` with this `foreign`
        policy would answer, or `None` when it would not refuse advisorily.
        Takes no reservation, runs no ladder / reclaim / CPU fallback and
        changes no engine state; it only waits for `_admit_lock`, so it never
        classifies in the middle of another admission's eviction ladder."""
        async with self._admit_lock:
            (
                _resident, peak, _protect, credit_mb, credit_card, constraint, reserve_cap, devices, candidates,
            ) = self._admission_view(engine, model, cfg, pinned)
            outside = self._foreign_shortfall(
                devices, candidates, None, constraint, credit_card, credit_mb, peak, reserve_cap
            )
        if outside is None:
            return None
        if outside["deviceKey"] in (foreign.get("allow") or ()):
            # Same rate-limited line a real admission writes for an allow-listed card, so a back-off leaves a trace
            # for a Qwen render too (a probe has no load to carry it).
            self._log_foreign_admit(engine, outside["deviceKey"], outside["foreignMb"], probe=True)
            return None
        return {
            "neededMb": max(peak - credit_mb, 0),
            "deviceKey": outside["deviceKey"],
            "foreignOnly": True,
            "foreignMb": outside["foreignMb"],
        }

    async def _resolve_admission(
        self,
        engine: str,
        model: Optional[str],
        cfg: Optional[dict],
        cpu_capable: bool,
        heavy: bool,
        pinned: Optional[str],
        preferred: Optional[str] = None,
        foreign: Optional[dict] = None,
        retry: bool = False,
    ) -> tuple[dict, Optional[tuple], bool, Optional[int], bool, Optional[int], tuple[str, ...], Optional[int]]:
        """The probe -> try_hold -> evict -> resolve body of `reservation()`
        (plan 273, T4) — extracted so `reservation()` can run it under
        `_admit_lock` while keeping the `yield`/`finally` (release) OUTSIDE
        the lock. Returns `(admission, held, resident, mem_before_mb,
        foreign_before, warm_before_mb, protected_step, peak_baseline_mb)`
        (#4163: `peak_baseline_mb` is the per-reservation torch baseline, None
        when unreadable or the op is warm, meaning "discard the sample");
        `held` is the ledger token
        `reservation()` must release on exit, or None (cpu / noCapacity —
        nothing was held).
        `resident` (#2094) is whether `engine` was already loaded BEFORE this
        reservation — `reservation()` threads it through to
        `footprints.record()` so the observation lands in the same peak-mb
        bucket (`FootprintTable._key`) the reservation itself was booked
        under. `mem_before_mb` (#2094 review) is the `_device_free_mb`
        snapshot taken for a COLD `engine == "asr"` load specifically (#2682
        narrowed this from ASR generally to cold-only) — `None` for every
        other engine, for a resident ("asr.warm") ASR forward, and when the
        snapshot itself failed — so `reservation()` can measure a cold ASR
        load's peak via a device-wide free-memory DELTA instead of torch's
        allocator, which CTranslate2 (faster-whisper's backend) allocates its
        weights entirely outside of. `foreign_before` (#2094
        per-process attribution) is whether `_foreign_pid_holds_device`
        reported (or could not rule out) a non-sidecar process on the device
        at this SAME snapshot point — `False` for every non-ASR engine;
        `reservation()` ORs it with an equivalent after-snapshot check so a
        foreign process present at either end of the window discards the
        sample. `warm_before_mb` (#3036; technique changed by #3266) is the
        RESIDENT-`asr` counterpart of `mem_before_mb`: a second
        `_device_free_mb` device-wide free-VRAM reading taken at this SAME
        point for `engine == "asr"` when the
        model is ALREADY resident — `None` for every other engine, for a
        cold load, and when the reading itself failed. It is a separate
        element rather than an overload of `mem_before_mb` because the two
        branches are mutually exclusive (a reservation is either cold or
        resident, never both) — NOT because they measure different things:
        since #3266 both read device-wide free bytes and both set
        `foreign_before` from `_foreign_pid_holds_device` at this same point.
        `reservation()` pairs it with an after-reading into the `asr.warm`
        delta."""
        (
            resident, peak, protect, credit_mb, credit_card, constraint, reserve_cap, devices, candidates,
        ) = self._admission_view(engine, model, cfg, pinned)
        # #6417 — only the fit checks that decide what is HELD take `load`; the
        # hints and the outside-usage classification keep the raw rule.
        load = self.will_load(engine, model, cfg)

        # #3061 review C3 — `preferred` is an ADVISORY placement preference
        # (today: the X-Device-Hint header on /xtts/clone-voice). One extra
        # try_hold restricted to that device, and if it doesn't fit we fall
        # straight through to the ordinary unconstrained path below —
        # candidates, evict ladder, reclaim, noCapacity key, every one of
        # them untouched by the preference.
        # Residency and an operator's env pin both outrank it: if
        # `constraint` is set the engine either cannot migrate or the
        # operator has said where it goes, and a per-request hint must not
        # overrule either.
        # #3097 / #3165 — `preferred` wins only if its free headroom is at
        # least 75% of the unconstrained winner's; otherwise placement falls
        # through to the unconstrained winner. On failing the tolerance check
        # we null out `preferred` itself rather than rewriting `candidates`,
        # letting the guard below skip straight to the unconstrained `try_hold`.
        if preferred is not None and constraint is None and candidates:
            all_gpus = self._gpu_candidates(devices, None)
            if len(all_gpus) > 1:
                preferred_candidates = [c for c in candidates if c[0] == preferred]
                if preferred_candidates:
                    # #3097 / #3165 — prefer only wins if its headroom is ≥ 75% of
                    # the unconstrained winner's. Use actual headroom (accounting for
                    # ledger reservations), not raw freeMb, so a card that is already
                    # booked by a pending reservation doesn't get treated as free.
                    pref_key, pref_free, pref_total = preferred_candidates[0]
                    preferred_headroom = self.ledger.get_headroom(
                        pref_key, pref_free, pref_total, reserve_cap
                    )
                    # Compute winner headroom across all GPUs
                    winner_headroom = -1
                    for key, free_mb, total_mb in all_gpus:
                        headroom = self.ledger.get_headroom(key, free_mb, total_mb, reserve_cap)
                        if headroom > winner_headroom:
                            winner_headroom = headroom
                    # If preferred is not competitive, drop it
                    if preferred_headroom < 0.75 * winner_headroom:
                        preferred = None

        # #6605 — nothing to hold for a processor run.
        if _coqui_runs_on_cpu(engine, devices, constraint):
            return ({"device": "cpu"}, None, resident is not None, None, False, None, (), None)

        # #4995 — outside-usage classification for a caller that opted in. It
        # runs BEFORE anything is held or evicted and only ever answers an
        # advisory refusal; every other outcome falls straight through to the
        # unchanged path below (`foreign` None = today's behaviour exactly).
        if foreign is not None and (foreign.get("refuse") or foreign.get("allow")):
            outside = self._foreign_shortfall(
                devices, candidates, preferred, constraint, credit_card, credit_mb, peak, reserve_cap
            )
            if outside is not None:
                if foreign.get("refuse") and outside["deviceKey"] not in (foreign.get("allow") or ()):
                    return (
                        {
                            "noCapacity": {
                                "neededMb": max(peak - credit_mb, 0),
                                "deviceKey": outside["deviceKey"],
                                "foreignOnly": True,
                                "foreignMb": outside["foreignMb"],
                            }
                        },
                        None, resident is not None, None, False, None, (), None,
                    )
                if outside["deviceKey"] in (foreign.get("allow") or ()):
                    self._log_foreign_admit(engine, outside["deviceKey"], outside["foreignMb"])

        held: Optional[tuple] = None
        if preferred is not None and constraint is None:
            held = self.ledger.try_hold(
                [c for c in candidates if c[0] == preferred], peak, reserve_cap, engine, load=load
            )
        if held is None:
            held = self.ledger.try_hold(candidates, peak, reserve_cap, engine, load=load)
        if held is None and not (cpu_capable and not heavy):
            worst = constraint if constraint is not None else self._worst_device_key(devices)
            if worst is not None:
                def _fits():
                    probed = self.probe()
                    live = self._live_credit(engine, model, cfg, protect, credit_card, credit_mb)
                    return self.ledger.try_hold(
                        self._credit_candidates(self._gpu_candidates(probed, constraint), credit_card, live),
                        peak, reserve_cap, engine, load=load,
                    )

                held = await self._evict_until(worst, engine, _fits, protect, model, cfg, load=load)
            if held is None:
                devices = self.probe()
                # Last resort before noCapacity (#1976) — see `admit()`'s twin
                # step / `_reclaim_stranded_cache`'s docstring: `_evict_until`
                # above only frees RESIDENT engines, so a stranded,
                # reserved-but-unallocated pool left behind by an earlier
                # unload survives the whole ladder untouched. One bare
                # reclaim + one re-probe + one re-`try_hold`, only here on the
                # failure path, so a stranded pool can never by itself cause
                # a refusal.
                reclaim_key = constraint if constraint is not None else self._worst_device_key(devices)
                if reclaim_key is not None:
                    await self._reclaim_stranded_cache(reclaim_key)
                    devices = self.probe()
                    live = self._live_credit(engine, model, cfg, protect, credit_card, credit_mb)
                    held = self.ledger.try_hold(
                        self._credit_candidates(self._gpu_candidates(devices, constraint), credit_card, live),
                        peak, reserve_cap, engine, load=load,
                    )

        # #6417 — the soft capacity is a target, never a refusal line: a load
        # that still misses it is held on the raw rule, as any op is.
        if load and held is None:
            devices = self.probe()
            live = self._live_credit(engine, model, cfg, protect, credit_card, credit_mb)
            fresh = self._credit_candidates(self._gpu_candidates(devices, constraint), credit_card, live)
            # Read before holding: afterwards our own hold would count.
            over_soft = self.ledger.best_fit(fresh, peak, reserve_cap, load=True) is None
            if preferred is not None and constraint is None:
                held = self.ledger.try_hold(
                    [c for c in fresh if c[0] == preferred], peak, reserve_cap, engine
                )
            if held is None:
                held = self.ledger.try_hold(fresh, peak, reserve_cap, engine)
            if held is not None and over_soft:
                total_mb = next(total for key, _, total in fresh if key == held[0])
                soft = self.ledger.soft_capacity(total_mb)
                if soft is not None:
                    log.warning(
                        "admission (%s): loading%s over the soft recycle threshold on %s: "
                        "needs %d MiB, soft capacity %d MiB; admitted anyway",
                        engine, _admission_model_label(engine, model), held[0], max(peak - credit_mb, 0), soft,
                    )

        # #6417 — warm op or load: the ladder above never frees the other Qwen
        # tier. The numbers cannot tell whether that tier or something else
        # (another program, the analyzer) is what is short, so an op that does
        # not fit beside it answers noCapacity first and Node frees what it
        # can. Only Node's retry (`retry`, sent once its levers have nothing
        # more to free; `/synthesize-batch` passes it at once, as it never
        # refuses) is admitted beside the other tier, and only when that tier
        # is what stops it fitting.
        if held is None and retry:
            kept = self.kept_tier_card(engine, model, cfg)
            if kept is not None:
                card, other, other_mb, own_warm_mb, own_load_mb = kept
                rows = [c for c in self._gpu_candidates(devices, constraint) if c[0] == card]
                own_mb = self._live_credit(engine, model, cfg, protect, credit_card, credit_mb) + own_warm_mb
                # Three tests. No other op's booking (that clears on release).
                # Nothing is freed here, so weights still to be loaded must fit
                # in what is free now. And the op must fit once the other
                # tier's memory (and its own resident weights) count as free.
                if (
                    rows
                    and not self.ledger.reserved_mb(card)
                    and rows[0][1] >= own_load_mb
                    and self.ledger.best_fit(
                        self._credit_candidates(rows, card, own_mb + other_mb), peak, reserve_cap
                    )
                ):
                    held = self.ledger.hold(card, peak, engine)
                    _, free_mb, total_mb = rows[0]
                    # #6729 — claim only what is known. NVML lists compute processes
                    # only, their memory use is not read here, the list can come
                    # back empty (WSL2) and there is no answer on a Mac.
                    foreign = self._foreign_pid_holds_device(card)
                    if foreign is False:
                        remainder_owner = (
                            "no other compute program is listed on the card, so probably this "
                            "sidecar's own CUDA context, cache and other models; display programs "
                            "and unlisted ones cannot be ruled out"
                        )
                    elif foreign is True:
                        remainder_owner = (
                            "this sidecar's own CUDA context, cache and other models, and possibly other "
                            "programs: another process is listed on the card, but not how much it uses"
                        )
                    else:
                        remainder_owner = "could be this sidecar itself or other programs"
                    # The fit rule asks a loaded 0.6B for its full peak, so it can
                    # refuse an op that has room: name the rule, not the room. The
                    # need leaves out what this op already has loaded.
                    log.warning(
                        "admission (%s): %s%s is over the usual booking limit on %s: needs %d MiB "
                        "beside the loaded Qwen %s model (~%d MiB), which is never unloaded for it, and "
                        "~%d MiB more in use on the card (%s); admitted anyway",
                        engine, "loading" if load else "running", _admission_model_label(engine, model), card,
                        max(peak - credit_mb - own_warm_mb, 0),
                        other, other_mb, max(total_mb - free_mb - own_mb - other_mb, 0), remainder_owner,
                    )

        mem_before_mb: Optional[int] = None
        peak_baseline_mb: Optional[int] = None
        foreign_before = False
        warm_before_mb: Optional[int] = None
        if held is not None:
            admission: dict = {"device": held[0]}
            # Device-wide reset, not scoped to this op. #4163 — the learned
            # sample is this op's OWN increment above `peak_baseline_mb`, and
            # only for a COLD op (no model of this engine present at admission,
            # read under `_admit_lock` right after the reset). A warm op's
            # baseline is voided (None -> sample discarded). Residuals NOT
            # fixed here: (1) torch's peak counter is per device and process,
            # so a concurrent op on the same card can truncate this op's window
            # with its own reset or inflate it with its own increment; (2) a
            # model another op loads or frees during the window is attributed
            # to this op's sample. The reserve cushion + p95 windowing absorb
            # the noise.
            peak_baseline_mb = self._reset_peak_mb(held[0])
            if engine != "asr" and self.any_model_resident(engine):
                peak_baseline_mb = None
            # #2094 review — ASR-specific: snapshot device-wide free VRAM here,
            # at the SAME point `_reset_peak_mb` brackets from, so `reservation()`
            # can pair it with an after-snapshot into a delta. See
            # `_device_free_mb`'s docstring for why a COLD ASR load needs this
            # instead of the torch-allocator peak every other engine uses.
            # `resident` (#2682) is `None` for a cold load — a RESIDENT
            # ("asr.warm") forward no longer takes this branch; see
            # `reservation()`'s `finally` for why.
            if engine == "asr" and resident is None:
                mem_before_mb = self._device_free_mb(held[0])
                # #2094 per-process attribution — only bother querying NVML
                # when the free-mb snapshot itself succeeded; a failed
                # snapshot already discards the sample downstream (see
                # `reservation()`'s `mem_before_mb is not None` guard), so
                # there's nothing for this to protect. `True` (foreign PID
                # present) AND `None` (couldn't determine) both mean
                # "discard"; only a positive `False` clears this snapshot.
                if mem_before_mb is not None:
                    foreign_before = self._foreign_pid_holds_device(held[0]) is not False
            elif engine == "asr" and resident is not None:
                # #3036/#3266 — the RESIDENT ("asr.warm") counterpart of the
                # cold snapshot above: the SAME device-wide free-VRAM reading,
                # taken at the SAME point `_reset_peak_mb` brackets from, and
                # with the SAME foreign-PID guard. Child 1 (#3265) wired this
                # branch to the `_own_process_used_mb` NVML per-process
                # reading instead; that is retired here (see `reservation()`'s
                # `finally` for why). `None` (couldn't measure) is not an error
                # — it routes the sample to the same discard fall-through as a
                # failed cold snapshot.
                warm_before_mb = self._device_free_mb(held[0])
                # Mirrors the cold branch exactly: only bother querying NVML
                # when the snapshot itself succeeded, since a failed snapshot
                # already discards downstream. `True` (foreign PID present) AND
                # `None` (couldn't determine) both mean "discard"; only a
                # positive `False` clears this snapshot.
                if warm_before_mb is not None:
                    foreign_before = self._foreign_pid_holds_device(held[0]) is not False
        elif cpu_capable and not heavy:
            admission = {"device": "cpu"}
            # #6728 — say so for a load only: once on the processor, every later
            # synth takes this branch with `load` False. With no card listed
            # (or the pinned one missing), nothing ran short.
            if load and self._gpu_candidates(devices, constraint):
                log.warning(
                    "admission (%s): loading%s on the processor: %s has no room for %d MiB",
                    engine, _admission_model_label(engine, model),
                    constraint if constraint is not None else self._worst_device_key(devices),
                    max(peak - credit_mb, 0),
                )
        else:
            device_key = constraint if constraint is not None else self._worst_device_key(devices)
            # A credited refusal reports what must be free BESIDE the resident
            # weights on the credited card, which is what Node compares against
            # that card's raw free memory (#4079).
            admission = {"noCapacity": {"neededMb": max(peak - credit_mb, 0), "deviceKey": device_key}}
            # #4997 — a cold, pinned engine that another card could take: say
            # the pin is what blocks it. Report only; the pin still wins.
            # `best_fit` is the admission's own headroom reading (reserve and
            # held reservations included) and picks the roomiest card that fits.
            # A card whose driver-wide figure (#4995) is smaller must fit on
            # that one too, else the hint names a card other programs filled.
            if credit_card is None and resident is None and pinned is not None:
                driver = {
                    self._device_key(d): d["driverFreeMb"]
                    for d in devices
                    if d["kind"] != "cpu" and isinstance(d.get("driverFreeMb"), int)
                }
                others = [
                    (k, min(free, driver.get(k, free)), total)
                    for k, free, total in self._gpu_candidates(devices, None)
                    if k != pinned
                ]
                room = self.ledger.best_fit(others, peak, reserve_cap)
                if room is not None:
                    admission["noCapacity"].update(pinBlocked=True, roomDeviceKey=room)
        protected_step: tuple[str, ...] = ()
        if held is not None and protect is not None:
            # From the hold until release, no OTHER admission's ladder may
            # evict the tier this op was admitted against (#4079): the op only
            # claims the engine's in-flight guard once its worker thread starts.
            # Registered here, under the same lock and from the same read as the
            # credit, so nothing can raise between the hold and `reservation()`'s
            # `try`.
            protected_step = _step_names(protect)
            for name in protected_step:
                self._protected_steps[name] = self._protected_steps.get(name, 0) + 1
        return (
            admission, held, resident is not None, mem_before_mb, foreign_before, warm_before_mb, protected_step,
            peak_baseline_mb,
        )

    @contextmanager
    def protect_steps(self, *names: str):
        """#6417 — keep these ladder steps off every admission's ladder for the
        span, as an admitted op's `protect` does from its hold to its release."""
        for name in names:
            self._protected_steps[name] = self._protected_steps.get(name, 0) + 1
        try:
            yield
        finally:
            for name in names:
                self._protected_steps[name] -= 1

    @asynccontextmanager
    async def reservation(
        self,
        engine: str,
        model: Optional[str],
        cfg: Optional[dict],
        cpu_capable: bool = False,
        heavy: bool = False,
        pinned: Optional[str] = None,
        preferred: Optional[str] = None,
        foreign: Optional[dict] = None,
        retry: bool = False,
    ):
        """Atomically admits AND holds the peak reservation for the op, yields
        the Admission, and on exit (success OR exception) releases the hold and
        records the observed peak — VRAM bookkeeping only; callers still take
        their own `_synth_lock`/`_infer_lock`/load lock around the actual
        forward. Unlike `admit()`, this path performs the hold (via the ledger's
        atomic `try_hold`), so two concurrent reservations can't double-book.
        `pinned` mirrors `admit()`'s operator-pin constraint (residency still
        takes precedence). `preferred` is the weaker, ADVISORY sibling
        (#3061 review C3): try that device first, then fall back to ordinary
        unconstrained placement — it can never by itself produce a
        `noCapacity`. Residency and `pinned` both outrank it. See
        `_resolve_admission` for the mechanics and `_parse_device_hint` for
        why the X-Device-Hint header takes this parameter and not `pinned`.
        `retry` (#6417) is Node's retry after a `noCapacity`
        (`X-Capacity-Retry: 1`, `_capacity_retry`): only then is a Qwen op
        admitted beside the other resident Qwen tier.

        Async since plan 273 (T4): the admission-RESOLUTION phase
        (`_resolve_admission` — probe/try_hold/evict) runs under
        `_admit_lock` so two concurrent reservations' eviction phases can't
        interleave (T2 made `_evict_until` suspend at its worker-thread hop,
        which is what makes that interleaving possible in the first place —
        see §2.4). The `yield` and the `finally` release are deliberately
        OUTSIDE the lock: holding it across the caller's own forward would
        serialise every admitted op against every other one, not just the
        admission decision.

        Hazard: `asyncio.Lock` binds to the first event loop that awaits it.
        Reusing one `PlacementController` across two separate `asyncio.run()`
        calls raises "bound to a different event loop" — not reachable in
        production (uvicorn owns one loop for the process lifetime), but a
        real hazard for tests, which must therefore each drive this
        `PlacementController` under exactly one `asyncio.run()`."""
        async with self._admit_lock:
            (
                admission, held, resident, mem_before_mb, foreign_before, warm_before_mb, protected_step,
                peak_baseline_mb,
            ) = await self._resolve_admission(
                engine, model, cfg, cpu_capable, heavy, pinned, preferred, foreign, retry
            )
        try:
            yield admission
        finally:
            for name in protected_step:
                self._protected_steps[name] -= 1
            if held is not None:
                device_key = held[0]
                # #2094 review — ASR-specific free-memory-DELTA measurement,
                # captured BEFORE releasing our own hold (so `engines_holding`
                # still includes it and the "any OTHER engine" check below is
                # correct) and BEFORE the generic torch-allocator path runs.
                # `mem_before_mb` is only ever non-None for a COLD ASR load
                # (see `_resolve_admission`) — the RESIDENT ("asr.warm") case
                # is measured separately below, but since #3266 with the SAME
                # `_device_free_mb` technique and the SAME guard set.
                asr_observed_mb: Optional[int] = None
                asr_warm_mb: Optional[int] = None
                if engine == "asr" and mem_before_mb is not None:
                    mem_after_mb = self._device_free_mb(device_key)
                    other_engines = self.ledger.engines_holding(device_key) - {engine}
                    # #2094 per-process attribution — the AFTER-snapshot's own
                    # NVML check. `foreign_before` (captured in
                    # `_resolve_admission`) covers the start of the window;
                    # this covers the end. A foreign PID present at EITHER
                    # point contaminates the delta, since it may have
                    # allocated/freed at any point during the window.
                    foreign_after = self._foreign_pid_holds_device(device_key) is not False
                    if (
                        mem_after_mb is not None
                        and not other_engines
                        and not foreign_before
                        and not foreign_after
                    ):
                        # Not capped against a "warm ceiling" here — this
                        # branch is COLD-only now (#2682), and FootprintTable's
                        # own p95 windowing is what tames a cold-side outlier,
                        # matching every other key's "up OR down" learning.
                        asr_observed_mb = mem_before_mb - mem_after_mb
                    # else: another engine holds a concurrent reservation on
                    # this device, the after-snapshot itself failed, or a
                    # foreign (non-sidecar) PID was seen holding memory on the
                    # device at either snapshot point (`_foreign_pid_holds_
                    # device`, #2094 per-process attribution — closes the
                    # residual this comment used to describe as unsolved: a
                    # concurrent worktree's pytest suite on the same card is
                    # no longer invisible) — the measurement is contaminated
                    # or unattributable, so it is discarded (asr_observed_mb
                    # stays None -> record() below sees 0 via the `or 0` and
                    # its own `<= 0` guard drops it) rather than attributed to
                    # ASR.
                # #3036/#3266 — RESIDENT ("asr.warm") DEVICE-WIDE free-memory
                # DELTA, the warm sibling of the cold block above and now
                # measured by the SAME technique with the SAME guard set.
                # Child 1 (#3265) built this branch on the `_own_process_used_mb`
                # NVML per-process delta instead; that method was retired
                # here and deleted in #3336 — on this box Windows' WDDM driver returns
                # `usedGpuMemory=None` for OUR OWN PID even with hundreds of MB
                # of live CUDA allocations, so every warm sample was discarded
                # and `asr.warm` could never move off its seed
                # (docs/testing/onbox-3036-results/step-1-nvml.md). The theory
                # this retry tests (#3036's Direction 2, first tried at #2094
                # and narrowed to cold-only by #2682): the earlier device-wide
                # warm delta already carried the foreign-PID / concurrent-
                # reservation guards the cold path has today — #2682 dropped
                # them for warm specifically, on the theory that the signal
                # itself, not contamination, was the problem. This retry
                # restores those guards to see whether it was contamination,
                # rather than driver-level noise on the delta, that had
                # actually suppressed it.
                # `warm_before_mb` is only ever non-None for a resident ASR
                # load (see `_resolve_admission`), where it is now a
                # `_device_free_mb` reading; the after-reading is taken HERE,
                # before releasing our own hold, so both snapshots bracket the
                # forward the same way the cold pair brackets the load. A
                # non-positive delta falls through to `record()`'s own `<= 0`
                # guard; a delta above the `asr` seed ceiling is discarded by
                # the warm-ceiling check below (docs/local-llm.md).
                if engine == "asr" and resident and warm_before_mb is not None:
                    warm_after_mb = self._device_free_mb(device_key)
                    warm_other_engines = self.ledger.engines_holding(device_key) - {engine}
                    # Same before/after bracketing as the cold block: a foreign
                    # PID present at EITHER end of the window contaminates a
                    # device-wide delta, because it may have allocated or freed
                    # anywhere in between. `warm_before_mb is not None` already
                    # implies `foreign_before` was queried for this branch.
                    warm_foreign_after = (
                        self._foreign_pid_holds_device(device_key) is not False
                    )
                    if (
                        warm_after_mb is not None
                        and not warm_other_engines
                        and not foreign_before
                        and not warm_foreign_after
                    ):
                        warm_delta_mb = warm_before_mb - warm_after_mb
                        # A same-process sibling reservation (e.g. Kokoro
                        # `/load` or Qwen `/design-voice`/`/mint`) that opens
                        # AND closes entirely inside this measurement window
                        # is invisible to the three guards above — they only
                        # catch a foreign PID or a hold that spans the whole
                        # window. A WARM reading above the `asr` cold seed is
                        # implausible (a resident forward should never need
                        # more than a cold load would), so it is discarded
                        # rather than attributed to ASR (docs/local-llm.md's
                        # `asr.warm` section documents this ceiling). The cold
                        # seed itself is model-tier-aware (#3347/#3352:
                        # `FootprintTable._seed_mb` bumps it for a non-small
                        # `ASR_MODEL`), so the ceiling must go through the same
                        # function rather than the flat `SEED_FOOTPRINTS_MB`
                        # lookup — otherwise a large-model ceiling stays
                        # pinned to the small-model seed and rejects a
                        # perfectly plausible large-model warm delta.
                        # `FootprintTable._seed_mb` is called directly (not
                        # via `self.footprints`) because `self.footprints`
                        # can be a test double with only `peak_mb`/`record`
                        # (`_RecordingFootprints`, test_asr_footprint_
                        # measurement.py) — the seed lookup itself has no
                        # per-instance state, so the real function is always
                        # the right one to call regardless of what's
                        # injected for `peak_mb`/`record`.
                        warm_ceiling_mb = FootprintTable._seed_mb("asr", "asr", cfg, model)
                        if not (warm_ceiling_mb > 0 and warm_delta_mb > warm_ceiling_mb):
                            asr_warm_mb = warm_delta_mb
                    # else: the after-snapshot failed, another engine held a
                    # concurrent reservation on this device, or a foreign
                    # (non-sidecar) PID was seen at either snapshot point — the
                    # reading is contaminated or unattributable, so it is
                    # discarded (asr_warm_mb stays None -> record() below sees 0
                    # via the `or 0` and its own `<= 0` guard drops it) rather
                    # than attributed to a warm ASR forward.
                self.ledger.release(held)
                # `resident` (#2094) is the PRE-op snapshot `_resolve_admission`
                # booked the reservation under — recording under that same key
                # (not a freshly re-checked residency) keeps the observation in
                # the bucket its own peak_mb() estimate came from. Three-way
                # per-engine measurement: a COLD ASR load uses the device-wide
                # free-memory delta above (or is dropped, per the guards
                # there); a RESIDENT ("asr.warm") ASR forward uses the SAME
                # device-wide free-memory delta with the SAME guard set
                # (#3266 — child 1's NVML own-process delta (#3036) is no
                # longer called from here, and the pre-#3036 fall-through to
                # the torch-allocator peak stays out: #2930/#3012 proved it
                # reads structurally 0 for a CTranslate2-backed engine,
                # pinning the learned estimate at its seed forever); every
                # other engine keeps the torch-allocator peak — #4163: taken
                # ABOVE this reservation's own baseline (`peak_baseline_mb`),
                # and only for a cold op; a warm op's baseline is None, so it
                # records nothing).
                if engine == "asr" and not resident:
                    observed_mb = asr_observed_mb
                elif engine == "asr" and resident:
                    observed_mb = asr_warm_mb
                else:
                    observed_mb = self._observed_mb(device_key, peak_baseline_mb)
                self.footprints.record(engine, model, cfg, observed_mb or 0, resident)


# Task 4 (vram-aware-placement plan) — capacity-aware admission for every heavy
# GPU op (#1720). Default ON since #1720 shipped and plan 264's acceptance
# passed: unset/anything-but-"0" enables it; `SEG_CAPACITY_ADMISSION=0` is the
# explicit opt-out that restores the pre-admission behaviour byte-for-byte (the
# rollback path).
def _capacity_admission_enabled() -> bool:
    return os.environ.get("SEG_CAPACITY_ADMISSION", "1") != "0"


def _no_capacity(adm: dict) -> JSONResponse:
    nc = adm["noCapacity"]
    return JSONResponse(
        {
            "noCapacity": True,
            "neededMb": nc["neededMb"],
            "deviceKey": nc["deviceKey"],
            "foreignOnly": nc.get("foreignOnly", False),
            "foreignMb": nc.get("foreignMb", 0),
            "pinBlocked": nc.get("pinBlocked", False),
            "roomDeviceKey": nc.get("roomDeviceKey"),
        },
        status_code=503,
    )


# #4995 — request opt-in for the outside-usage (advisory) refusal. Headers are
# bounded like `_DEVICE_HINT_MAX_LEN`; anything absent, malformed or oversized
# is ignored, so a request that does not opt in is admitted exactly as before.
_FOREIGN_HDR_MAX_LEN = 16
_FOREIGN_ALLOW_MAX_LEN = 128
_FOREIGN_ALLOW_MAX_ENTRIES = 8
_FOREIGN_ALLOW_RE = re.compile(r"(cuda|rocm):[0-9]{1,2}")


def _foreign_policy(req: Request) -> dict:
    """`{refuse: bool, allow: frozenset[str]}` from `X-Capacity-Foreign: refuse`
    and `X-Capacity-Foreign-Allow: cuda:0[,cuda:1]`. NEVER RAISES.

    `X-Capacity-Foreign: probe` is `refuse` plus a `probe: True` key (present
    only then). ONLY the two Qwen `/load` branches read `probe` — as a
    check-only dry run that loads nothing. Every other site reads the policy
    through `refuse` alone, so an unexpected sender of `probe` gets exactly the
    `refuse` behaviour there and can never turn a real op into a no-op."""
    refuse = False
    probe = False
    allow: frozenset[str] = frozenset()
    try:
        raw = (req.headers.get("X-Capacity-Foreign") or "").strip()
        value = raw.lower() if len(raw) <= _FOREIGN_HDR_MAX_LEN else ""
        refuse = value in ("refuse", "probe")
        probe = value == "probe"
        raw_allow = req.headers.get("X-Capacity-Foreign-Allow") or ""
        if len(raw_allow) <= _FOREIGN_ALLOW_MAX_LEN:
            parts = [p.strip() for p in raw_allow.split(",")][:_FOREIGN_ALLOW_MAX_ENTRIES]
            allow = frozenset(p for p in parts if _FOREIGN_ALLOW_RE.fullmatch(p))
    except Exception:
        return {"refuse": False, "allow": frozenset()}
    if probe:
        return {"refuse": True, "probe": True, "allow": allow}
    return {"refuse": refuse, "allow": allow}


async def _qwen_load_probe(model: Optional[str], policy: dict) -> JSONResponse:
    """#4995 — the `X-Capacity-Foreign: probe` answer for the two Qwen `/load`
    branches: runs ONLY the outside-usage classification for the op a real
    `/load` of this tier would request (same engine / tier / pin arguments as
    that branch's `reservation()`), loads nothing and holds nothing. Advisory
    503 when the card is full of outside usage, else 200 `probe`. A `cpu`
    setting never needs the card (#6417, `_engine_env_cpu`)."""
    if _capacity_admission_enabled() and not _engine_env_cpu("qwen"):
        nc = await _placement.foreign_probe("qwen", model, {}, _engine_env_pin("qwen"), policy)
        if nc is not None:
            return _no_capacity({"noCapacity": nc})
    return JSONResponse({"status": "probe", "wouldRefuse": False})


# Per-engine admission profile for the three /synthesize engines: qwen/coqui
# are GPU-heavy bespoke models with no meaningful CPU path; kokoro is cheap
# enough to run on CPU in a pinch and never counts as "heavy". Engines not
# listed here (shouldn't happen — /synthesize 400s on an unknown engine_id
# before this is ever consulted) default to the conservative heavy/no-cpu case.
_ENGINE_CAPACITY_PROFILE: dict[str, dict[str, bool]] = {
    "qwen": {"cpu_capable": False, "heavy": True},
    "coqui": {"cpu_capable": False, "heavy": True},
    "kokoro": {"cpu_capable": True, "heavy": False},
}


def _is_resident(engine_id: str) -> Optional[str]:
    """PlacementController.is_resident: the device_key ("cuda:N"/"rocm:N")
    `engine_id` is currently loaded on, or None when unloaded / on cpu / not
    cheaply knowable. Reuses `_engine_actual_card` (the same loaded-model
    probe /health's `gpus` payload already relies on) rather than duplicating
    the per-engine attribute digging here.

    An honest "unknown" `family` (kokoro-onnx API drift defeating the ORT
    session read, #2647) must not cost residency TRACKING the way it rightly
    costs the /health `fell_back` claim: a model genuinely loaded onto a GPU
    still occupies that GPU's VRAM even when we can no longer read back
    confirmation of it. When the actual-card probe comes back "unknown" for
    a LOADED engine (`card` is not None), fall back to this load's own
    intent (`_device`) -- this load's resolved intent (the device family
    the load actually requested, from either a pin, an admission, or on
    an unpinned auto load, from provider availability). For an auto load,
    that intent was "cuda" even when no admission/pin was involved, so a
    phantom ~1GB conservative VRAM booking may linger until the load
    unwinds. This is the best remaining evidence of where the weights
    actually live. This keeps `PlacementController` booking VRAM against the right card instead
    of silently dropping the constraint and admitting a second heavy engine
    onto a card that is already full.

    Re-tagged via `_report_rocm_device_key` before returning (#2813 review
    finding 2): `card["family"]`/`intent_fam` read "cuda" even on a real
    ROCm box for every engine whose `self._device`/`.device` is normalised
    to torch-native "cuda:N" (Coqui, Qwen, ASR, SPK -- all route an admitted
    device through `_normalise_rocm_device_key` before publishing it), and
    the admission ledger's own candidate keys are "rocm:N" there -- an
    un-retagged "cuda:N" residency key could never match one, so a
    genuinely resident engine would still report permanent `noCapacity` on
    its own next admission. **Exception (#2813 review finding 9):** Kokoro
    does NOT route through that normalisation -- `KokoroEngine._ensure_loaded`
    publishes `self._device` straight from the admitted value whenever
    `family` isn't literally "auto" (the `intent_device = resolved_device`
    branch), so a Kokoro engine admitted onto "rocm:N" keeps that literal
    string. Harmless today only because `_report_rocm_device_key` is
    idempotent on an already-"rocm:N" input -- NOT via a conditional check of
    the actual hardware, but because its `fam == "cuda" and _cuda_is_rocm()`
    guard short-circuits on the family test alone: a "rocm:N" input parses to
    `fam == "rocm"`, so the guard is already False and `_cuda_is_rocm()` is
    never even called; the value is returned unchanged unconditionally, not
    because the box was re-confirmed to be ROCm. Not because Kokoro
    was normalised. This is currently unreachable in shipping regardless
    (the amd accelerator profile has no CUDA ORT provider for a Kokoro
    index to attach to), which is the only reason relying on that
    idempotence hasn't mattered yet."""
    named: dict[str, Any] = dict(ENGINES)
    named["asr"] = ASR
    named["spk"] = SPK
    engine = named.get(engine_id)
    if engine is None:
        return None
    # #6417 — Qwen keeps ONE `_device` for all its models, so ANY resident one
    # (the 1.7B alone included, which `_engine_actual_card` does not see) holds
    # every Qwen admission to that card; else a second tier loads on another card.
    if engine_id == "qwen":
        key = _qwen_resident_device_key(engine)
        if key is not None:
            return key
    card = _engine_actual_card(engine)
    if card is None:
        return None
    if card["family"] not in ("cuda", "rocm"):
        if card["family"] == "unknown":
            intent_fam, intent_idx = _parse_device(getattr(engine, "_device", None))
            if intent_fam in ("cuda", "rocm"):
                return _report_rocm_device_key(f"{intent_fam}:{intent_idx if intent_idx is not None else 0}")
        return None
    index = card["index"] if card["index"] is not None else 0
    return _report_rocm_device_key(f"{card['family']}:{index}")


def _qwen_resident_device_key(qwen: Any) -> Optional[str]:
    """Concrete "cuda:N"/"rocm:N" device key for a QwenEngine, valid whenever
    ANY of its models are resident or in-flight -- the Base 0.6B (`_base is
    not None`), the 1.7B-Base (`_base17 is not None`), or the transient
    VoiceDesign (`_design is not None` or `_design_in_flight.busy`).

    `_base17` residency counts for the same reason `_base` does (#2678 review
    N3): `_ensure_base17_loaded` mirrors `_ensure_base_loaded` exactly --
    same `_cold_load_lock`, same `_ensure_device_resolved()` call setting the
    ONE shared `self._device` before its weights pull -- so a resident-only-
    `_base17` engine is genuinely on a concrete device, same as a
    resident-only-`_base` one; the sentinel used elsewhere for this tier is
    `health()`'s own `qwen_base17_loaded = qwen._base17 is not None`.
    Omitting it reproduced, for `_base17`, the exact `_engine_actual_card`
    blindness this function exists to fix for `_base`/`_design`.

    Deliberately NOT `_is_resident("qwen")` / `_engine_actual_card` (#2678
    review N1): that path resolves a model-presence gate scanning
    `_model`/`_kokoro`/`_base`/`_tts` and returns None whenever only the
    VoiceDesign is loaded/in-flight and Base isn't loaded -- exactly the
    scenario `qwen_design_resident` exists to catch (a resident/in-flight
    design independent of Base), so gating the design's OWN device on Base's
    residency disarmed it entirely (also making `/api/sidecar/load`'s
    noCapacity/design-wait path structurally unreachable, since that route
    only reaches it when `_base IS None`).

    Qwen keeps ONE engine-wide `_device` shared by both `_base` and
    `_design` (set by `_ensure_device_resolved`, called by both
    `_ensure_base_loaded` and `_ensure_design_loaded` before their weights
    pull begins), so reading it directly answers "which card is Qwen on"
    from either model's residency without needing Base to be non-None.
    `_ensure_device_resolved` does run before the weights pull itself
    starts -- but NOT necessarily before `_design_in_flight.busy` goes
    True: `design_voice()` claims `_design_in_flight` (its `with
    self._design_in_flight.claim():`) well before it reaches
    `_ensure_design_loaded()` -- the Kokoro/base17 eviction and the
    per-card lock acquire in between can block for real time -- so on a
    genuinely cold engine (`_device` still at its unresolved
    `_device_pref`, typically "auto") there IS a real window where `.busy`
    is already True and `_device` has not yet resolved to a concrete
    "cuda:N"/"rocm:N". That's handled, not ignored: `_parse_device("auto")`
    returns `("auto", None)`, `fam` is not in `("cuda", "rocm")` below, and
    this function correctly returns None for that window -- the fail-closed
    behaviour this codebase's design principle calls for, not a crash or a
    stale/wrong device key.

    This also correctly reflects an admitted `device=` argument onto a
    NON-default card (#2678 review N2): `_resolve_torch_device` returns an
    explicit (non-"auto") "cuda:N" pref unchanged, so an admission's
    concrete "cuda:1" survives resolution intact -- only the unset/
    env-default "auto" pref resolves via availability (cuda:0 first).
    **Updated for #2813**: `_resolve_torch_device` now converts an explicit
    "rocm:N" pref to "cuda:N" too (a ROCm/HIP torch build only understands
    "cuda:N" at the `.to()` level), so `qwen._device` itself is NEVER
    literally "rocm:N" post-resolution any more -- it reads "cuda:N" even
    on a genuinely ROCm-admitted load. The `_report_rocm_device_key` re-tag
    below is what restores the "rocm:N" identity for the ledger's own
    reporting/matching vocabulary; this function's return value still
    reflects the admitted card correctly, just via that re-tag rather than
    a literal pass-through. Verified against `_resolve_torch_device`'s own
    source, not assumed."""
    if not isinstance(qwen, QwenEngine):
        return None
    resident = (
        qwen._base is not None
        or qwen._base17 is not None
        or qwen._design is not None
        or qwen._design_in_flight.busy
    )
    if not resident:
        return None
    fam, idx = _parse_device(qwen._device)
    if fam not in ("cuda", "rocm"):
        return None
    # Re-tag cuda -> rocm via the shared _report_rocm_device_key helper (the
    # #2678 review F2 idiom, extracted by #2813 review finding 2 so every
    # re-tag site shares ONE _cuda_is_rocm() check instead of a second ad
    # hoc test that could drift from it).
    return _report_rocm_device_key(f"{fam}:{idx if idx is not None else 0}")


def _engine_any_model_resident(engine_id: str) -> bool:
    """#4163 — True when ANY model of `engine_id` is present (or in flight), so
    an op admitted now is a WARM op and must not learn a footprint sample.

    Deliberately NOT `_is_resident`: for Qwen that reaches only the 0.6B via
    `_engine_actual_card` (`_model`/`_kokoro`/`_base`/`_tts`), so a 1.7B synth
    beside a resident 1.7B-Base would read as cold; and Qwen ops free sibling
    Qwen models mid-op (`design_voice` unloads the 1.7B-Base, `mint_variant`
    the VoiceDesign), so a "cold" op beside a resident sibling would learn its
    peak minus the freed sibling. Qwen therefore uses the same four terms as
    `_qwen_resident_device_key` WITHOUT its device-family gate (an in-flight
    design whose `_device` has not resolved yet still counts). Every other
    engine counts as resident when its model is loaded, whatever device it
    sits on (`_engine_actual_card`, not `_is_resident`, which answers None for
    a CPU-loaded model). Any exception, an unknown engine id, or a
    non-`QwenEngine` object, returns True: unknown residency discards the
    sample rather than learning it."""
    try:
        if engine_id == "qwen":
            qwen = ENGINES.get("qwen")
            if not isinstance(qwen, QwenEngine):
                return True
            return bool(
                qwen._base is not None
                or qwen._base17 is not None
                or qwen._design is not None
                or qwen._design_in_flight.busy
            )
        # Model presence, not GPU residency: an engine whose model is loaded
        # on the CPU (Kokoro on the AMD profile, or after a CUDA fallback)
        # still holds a GPU it was admitted to, and a warm op there must not
        # learn another op's allocation as its own footprint.
        named: dict[str, Any] = dict(ENGINES)
        named["spk"] = SPK
        engine = named.get(engine_id)
        return engine is None or _engine_actual_card(engine) is not None
    except Exception:
        return True


def _same_card(resident: Optional[str], target: str) -> bool:
    """True when a resident engine's device string sits on the same card as
    `target` (a probed device key from `_worst_device_key`/`_device_key` --
    "cuda:N" on an NVIDIA box, "rocm:N" on a ROCm/HIP box, per
    `probe_capacity()`'s own `kind`). cpu / mps / auto / unparseable never
    match — an engine that isn't on the target card holds no VRAM there, so
    evicting it couldn't help the admitting op. Unindexed "cuda"/"rocm"
    normalises to card 0 (torch's default). This is `shares_device`'s
    card-comparison tail without its auto-resolution / torch import: both
    inputs here are already concrete (a resident engine's device + a probed
    device key), so the "auto -> cuda:0" resolution `shares_device` does is
    unwanted, and the hot admission path shouldn't import torch just to
    compare two strings.

    Both sides are normalised to the torch-native "cuda:N" family via the
    shared `_normalise_rocm_device_key` helper before comparing (#2813
    review finding 7): `target` is ALWAYS probe-native, so on a ROCm box it
    reads "rocm:N" while a resident engine's own device string is (with one
    documented exception, Kokoro -- see `_is_resident`'s docstring) always
    "cuda:N" post-#2813 -- an un-normalised comparison could therefore never
    match on that hardware, no matter how the eviction ladder was called,
    silently emptying every `_idle_evict_steps` step and sending every
    admission that needed an eviction straight to `noCapacity` instead."""
    fam_r, idx_r = _parse_device(_normalise_rocm_device_key(resident))
    fam_t, idx_t = _parse_device(_normalise_rocm_device_key(target))
    if fam_r != "cuda" or fam_t != "cuda":
        return False
    return (idx_r or 0) == (idx_t or 0)


class EvictStep(NamedTuple):
    """One candidate eviction on the admission path.

    `name` is for logs and tests. `reserved_key` is the engine key the
    reservation ledger would record for an op using this model, or None when
    the ledger's engine granularity is the WRONG granularity for this step
    (see the Qwen steps below). `run` frees it and reports whether it did.
    """

    name: str
    reserved_key: Optional[str]
    run: Callable[[], bool]


def _idle_evict_steps(device_key: str, engine: str) -> list["EvictStep"]:
    """The eviction candidates that apply on `device_key` for an op belonging to
    `engine`, ORDERED CHEAPEST-RELOAD-FIRST.

    Ordering is load-bearing because `PlacementController` re-probes after each
    step and stops as soon as the starved request fits (#1920A): the first
    sufficient step is the only one that runs, so the cheapest must be tried
    first. Reload costs: ECAPA ~200 MB / ~1 s, ASR ~400 MB / ~1 s, Qwen
    VoiceDesign + 1.7B-Base seconds, Coqui XTTS ~3 GB / ~90 s.

    Device-targeted (#1721): an engine whose resident card is not `device_key`
    yields no step — freeing it could not admit this op. An engine on cpu is
    likewise skipped.

    Coqui (#1894) is the only PRIMARY synth engine on the list, so it is omitted
    entirely when the admitting op is itself Coqui: evicting would unload the
    model that op is about to reload. It also uses a real idle TTL rather than
    the 0.0 the transient models take.

    NOTE (#1976): this list is deliberately residency-only — every step here
    frees a *specific resident engine's* tensors. The bare "reclaim whatever
    the allocator is holding regardless of what's resident" fallback lives
    OUTSIDE this list, as `PlacementController._reclaim_stranded_cache` /
    `_reclaim_device_cache`, run once by `admit()`/`_resolve_admission()`
    after this whole ladder has already been tried and failed. It is not a
    step here on purpose: unlike every step above, it always has *something*
    to try (there's no "not resident, skip" case for it), so folding it into
    this cheapest-first, re-probe-after-each list would mean it fires on
    EVERY admission failure BEFORE the resident-engine steps below even
    where nothing is stranded — turning "cheapest first" into "run every
    time first" and forcing every idle-evict test in test_devices.py to
    special-case an always-present leading entry. Keeping it as a separate
    final phase instead means: this list, and everything that pins its
    ordering/contents, is unchanged by #1976; the stranded-cache reclaim
    still runs exactly once, only after residency-based eviction has already
    had its chance and failed.
    """
    steps: list["EvictStep"] = []
    if _same_card(getattr(SPK, "device", None), device_key):
        steps.append(EvictStep("spk", "spk", lambda: SPK.maybe_free_idle(0.0)))
    if _same_card(getattr(ASR, "_device", None), device_key):
        steps.append(EvictStep("asr", "asr", lambda: ASR.maybe_free_idle(0.0)))
    qwen = ENGINES.get("qwen")
    if isinstance(qwen, QwenEngine) and _same_card(qwen._device, device_key):
        # `reserved_key=None` deliberately. EVERY Qwen route reserves under the
        # bare key "qwen" — /load base (:7071), /load 1.7b (:7046),
        # /design_voice (:7284), /clone (:7406), /mint (:7502), /synthesize
        # (:7693) — so the ledger cannot tell Qwen's three models apart. With
        # reserved_key="qwen", one Qwen op holding a reservation would make a
        # SECOND starved Qwen op skip both cheap Qwen steps and fall through to
        # evicting Coqui: a ~90 s XTTS reload taken to avoid freeing an idle
        # 5 GB design model. Qwen's per-model in-flight guards
        # (`_design_in_flight`, `_base17_in_flight`) are the right granularity
        # and already cover the forward itself.
        #
        # KNOWN RESIDUAL: this leaves #1920B open for Qwen specifically — a
        # /design_voice admitted but not yet at its `_design_in_flight` claim
        # can have a warm VoiceDesign model evicted underneath it, the same
        # window the ledger closes for Coqui/ASR/ECAPA. #4102 closed it for a
        # design whose VoiceDesign was resident at admission (and #4079 for
        # base17): `_protected_steps["qwen.design"]` keeps other admissions'
        # ladders off it. A design admitted COLD is still open. Closing it
        # properly means recording
        # FootprintTable._key(...) (`qwen.1.7b.design` / `.mint` / `qwen.1.7b` /
        # `qwen`) in the ledger instead of the bare engine — out of scope here.
        steps.append(EvictStep("qwen.design", None, lambda: qwen.maybe_free_idle_design(0.0)))
        steps.append(EvictStep("qwen.base17", None, lambda: qwen.maybe_free_idle_base17(0.0, "evicted for admission")))
    if engine != "coqui":
        coqui = ENGINES.get("coqui")
        if isinstance(coqui, CoquiEngine) and _same_card(getattr(coqui, "_device", None), device_key):
            # COQUI-RESIDENCY-POLICY — this step is one entry in the generic
            # cross-engine admission ladder above; it is not a Coqui-specific
            # idle evict. Node also evicts Coqui proactively at generation-plan
            # phase boundaries (`evictCoquiForQwenPhase` in
            # `server/src/tts/synthesise-chapter.ts`). The keep-both ruling
            # and the full cross-reference are in
            # `docs/features/264-vram-aware-gpu-placement.md`.
            steps.append(EvictStep("coqui", "coqui", lambda: coqui.maybe_free_idle(_coqui_idle_ttl())))
    return steps


def _add_load_steps(
    device_key: str, engine: str, model: Optional[str], cfg: Optional[dict], steps: list["EvictStep"]
) -> list["EvictStep"]:
    """#6417 — PlacementController.add_load_steps: the steps only a model load
    runs, on top of `_idle_evict_steps`: an idle Kokoro, then an idle Qwen 0.6B
    Base, on the target card. Both go immediately before Coqui (last when there
    is no Coqui step).

    The two Qwen tiers never evict each other: the 0.6B step is offered to
    another engine's load only (`_evict_until` drops `qwen.base17`)."""
    added: list["EvictStep"] = []
    kokoro = ENGINES.get("kokoro")
    if engine != "kokoro" and kokoro is not None and _same_card(_is_resident("kokoro"), device_key):
        added.append(EvictStep("kokoro", "kokoro", lambda: kokoro.maybe_free_idle(0.0)))
    qwen = ENGINES.get("qwen")
    if engine != "qwen" and isinstance(qwen, QwenEngine) and _same_card(qwen._device, device_key):
        # `reserved_key=None` for the reason given on the other Qwen steps.
        added.append(EvictStep(
            "qwen.base", None, lambda: qwen.maybe_free_idle_base(0.0, "evicted for admission")
        ))
    at = next((i for i, step in enumerate(steps) if step.name == "coqui"), len(steps))
    return [*steps[:at], *added, *steps[at:]]


def _module_weights_mb(loaded: Any) -> int:
    """Parameter + buffer bytes of a loaded model's `.model` (or the object
    itself) in MB, 0 when it cannot be read (#4079, the 1.7B-Base weights
    measurement). Deterministic, unlike a `memory_allocated` delta, which also
    sees any other engine's forward running on the same card. Never raises."""
    module = getattr(loaded, "model", loaded)
    try:
        tensors = list(module.parameters()) + list(module.buffers())
        return int(sum(t.numel() * t.element_size() for t in tensors) // 1_048_576)
    except Exception:
        return 0


# #4079 — fallback resident-weights size of the 1.7B-Base, used only when
# `_ensure_base17_loaded` could not measure the real figure (the loaded
# model's `.parameters()` cannot be read). A plain 1.7b synth whose model is already resident has these weights
# out of the free VRAM the probe reads, so its fit check adds them back (see
# `PlacementController.own_resident_tier`); otherwise the full cold booking
# double-counts them and sends the request down the ladder to evict (and then
# reload) the very model it was about to use. #4102: a mint with the base
# resident gets the same fit-only credit, and a design with VoiceDesign resident
# gets it from `_QWEN_DESIGN_WEIGHTS_MB`; both still book the FULL peak.
_QWEN_BASE17_WEIGHTS_MB = 3400
# #4102 - the same fallback for the transient 1.7B VoiceDesign model (the same
# model class and size as the 1.7B-Base), used when its load did not measure.
_QWEN_DESIGN_WEIGHTS_MB = 3400
# #4102 - and for the 0.6B audition base `design_voice` always leaves resident
# (`_ensure_base_loaded`): a warm design's probe has it out of free VRAM, and the
# design's peak includes it, so its fit check credits it beside VoiceDesign (or,
# with VoiceDesign cold, alone). A mint's peak co-loads it too (#4237).
_QWEN_BASE_WEIGHTS_MB = 1200
# #6605 - XTTS v2 resident on Apple's GPU (its checkpoint is about this size).
_COQUI_WEIGHTS_MB = 1800


def _own_qwen_card(qwen: Any) -> Optional[str]:
    """The card a resident Qwen's weights are credited on: "mps:0" on Apple's
    GPU (#6605), which `_qwen_resident_device_key` does not report."""
    if isinstance(qwen, QwenEngine) and _parse_device(qwen._device)[0] == "mps":
        return "mps:0"
    return _qwen_resident_device_key(qwen)


def _step_names(protect: str | tuple[str, ...] | None) -> tuple[str, ...]:
    """#6417 — an `own_resident_tier` `protect` as step names: none, one, or
    several (a mint or design also keeps the resident 0.6B)."""
    if protect is None:
        return ()
    return (protect,) if isinstance(protect, str) else tuple(protect)


def _own_resident_qwen_card(engine: str, model: Optional[str]) -> Optional[tuple[str, int]]:
    """`(card, weights_mb)` when a 1.7b Qwen request finds the 1.7B-Base
    resident (card from `_qwen_resident_device_key`), else None."""
    if engine != "qwen" or "1.7b" not in (model or "").lower():
        return None
    qwen = ENGINES.get("qwen")
    if not isinstance(qwen, QwenEngine) or qwen._base17 is None:
        return None
    card = _own_qwen_card(qwen)
    if card is None:
        return None
    return (card, getattr(qwen, "_base17_weights_mb", 0) or _QWEN_BASE17_WEIGHTS_MB)


def _own_resident_design(engine: str, model: Optional[str]) -> tuple[Optional[str], int, Optional[str]]:
    """`(protect, weights_mb, card)` for a 1.7b Qwen design (#4102). VoiceDesign
    resident: `protect` is `qwen.design`, credited with the resident 0.6B audition
    base too, which the design itself uses and its peak already contains. VoiceDesign
    cold but the 0.6B resident (#4237, mirroring `_own_resident_mint`): credited
    with the 0.6B alone, since `design_voice` reuses it. A resident 0.6B adds
    `qwen.base` to `protect` (#6417): another engine's load must not free it
    before the design claims it. `(None, 0, None)` when neither is resident."""
    if engine != "qwen" or "1.7b" not in (model or "").lower():
        return (None, 0, None)
    qwen = ENGINES.get("qwen")
    if not isinstance(qwen, QwenEngine):
        return (None, 0, None)
    has_design = qwen._design is not None
    has06 = getattr(qwen, "_base", None) is not None
    if not has_design and not has06:
        return (None, 0, None)
    card = _own_qwen_card(qwen)
    if card is None:
        return (None, 0, None)
    weights = 0
    if has_design:
        weights += getattr(qwen, "_design_weights_mb", 0) or _QWEN_DESIGN_WEIGHTS_MB
    if has06:
        weights += getattr(qwen, "_base_weights_mb", 0) or _QWEN_BASE_WEIGHTS_MB
    return (_qwen_protect("qwen.design" if has_design else None, has06), weights, card)


def _own_resident_mint(engine: str, model: Optional[str]) -> tuple[Optional[str], int, Optional[str]]:
    """`(protect, weights_mb, card)` for a 1.7b Qwen mint (#4237). A mint's peak
    (`qwen.1.7b.mint`) co-loads the 0.6B audition base with the 1.7B-Base, and
    both stay resident after it, so both are credited (fit check only) the way
    `_own_resident_design` credits VoiceDesign + the 0.6B. `protect` is
    `qwen.base17` when the 1.7B-Base is resident, plus `qwen.base` when the 0.6B
    is (#6417). `(None, 0, None)` when nothing is resident."""
    if engine != "qwen" or "1.7b" not in (model or "").lower():
        return (None, 0, None)
    qwen = ENGINES.get("qwen")
    if not isinstance(qwen, QwenEngine):
        return (None, 0, None)
    has17 = qwen._base17 is not None
    has06 = getattr(qwen, "_base", None) is not None
    if not has17 and not has06:
        return (None, 0, None)
    card = _own_qwen_card(qwen)
    if card is None:
        return (None, 0, None)
    weights = 0
    if has17:
        weights += getattr(qwen, "_base17_weights_mb", 0) or _QWEN_BASE17_WEIGHTS_MB
    if has06:
        weights += getattr(qwen, "_base_weights_mb", 0) or _QWEN_BASE_WEIGHTS_MB
    return (_qwen_protect("qwen.base17" if has17 else None, has06), weights, card)


def _qwen_protect(step: Optional[str], has06: bool) -> str | tuple[str, ...] | None:
    """`step`, plus `qwen.base` when the 0.6B is resident (#6417)."""
    if not has06:
        return step
    return "qwen.base" if step is None else (step, "qwen.base")


def _own_resident_tier(
    engine: str, model: Optional[str], cfg: Optional[dict]
) -> tuple[Optional[str], int, Optional[str]]:
    """PlacementController.own_resident_tier: `_own_resident_weights`, with the
    credit limited on Apple's GPU."""
    protect, weights, card = _own_resident_weights(engine, model, cfg)
    if card == "mps:0":
        # #6605 — weights measured there can exceed the booked peak, which would
        # leave no working memory to check.
        weights = min(weights, _QWEN_BASE17_WEIGHTS_MB + _QWEN_BASE_WEIGHTS_MB)
    return (protect, weights, card)


def _own_resident_weights(
    engine: str, model: Optional[str], cfg: Optional[dict]
) -> tuple[Optional[str], int, Optional[str]]:
    """`("qwen.base17", weights_mb, card)`
    for a 1.7b Qwen synth while the 1.7B-Base is resident, else `(None, 0, None)`.
    A mint (`op == "mint"`, #4102/#4237) is `_own_resident_mint`: the same, with
    the resident 0.6B added to the weights, and `qwen.base` added to `protect`
    (#6417, so `protect` may name two steps). `card` is the device Qwen is on
    (`_qwen_resident_device_key`, which sees `_base17` where `_is_resident` does
    not); `weights_mb` is the footprint measured at load, else the fallback. It
    is credited in the fit check only; the ledger books the FULL peak.
    A design (`op == "design"`, #4102) with VoiceDesign resident protects
    `qwen.design` the same way, and credits a resident 0.6B with VoiceDesign cold
    too; a resident 0.6B adds `qwen.base` (`_own_resident_design`).
    A resident GPU ASR or SPK (ECAPA) model (#4102) is protected on its card
    with NO credit (`("asr"|"spk", 0, card)`); the warm booking covers it.
    So is a resident 0.6B for a 0.6B synth, `/load` or clone (#6417,
    `("qwen.base", 0, card)`): another engine's load must not free it before
    the op's worker thread claims it.
    On Apple's GPU (#6605) a loaded Coqui, and a loaded 0.6B, are credited with
    their weights too: free memory there already excludes them. Memory Metal
    keeps cached is not credited: `_reclaim_stranded_cache` empties it."""
    if engine in ("asr", "spk"):
        card = _is_resident(engine)
        return (engine, 0, card) if card is not None else (None, 0, None)
    if engine == "coqui":
        coqui = ENGINES.get("coqui")
        loaded = _engine_actual_card(coqui) if coqui is not None else None
        if loaded is not None and loaded["family"] == "mps":
            return (None, _COQUI_WEIGHTS_MB, "mps:0")
        return (None, 0, None)
    if (cfg or {}).get("op") == "design":
        return _own_resident_design(engine, model)
    if (cfg or {}).get("op") == "mint":
        return _own_resident_mint(engine, model)
    if engine == "qwen" and "1.7b" not in (model or "").lower():
        qwen = ENGINES.get("qwen")
        if isinstance(qwen, QwenEngine) and qwen._base is not None:
            card = _own_qwen_card(qwen)
            if card is not None:
                # Only Apple's GPU credits the weights themselves (#6605).
                return ("qwen.base", _QWEN_BASE_WEIGHTS_MB if card == "mps:0" else 0, card)
    found = _own_resident_qwen_card(engine, model)
    if found is None:
        return (None, 0, None)
    card, weights = found
    return ("qwen.base17", weights, card)


def _kept_qwen_tier_card(
    engine: str, model: Optional[str], cfg: Optional[dict]
) -> Optional[tuple[str, str, int, int, int]]:
    """#6417 — PlacementController.kept_tier_card: for a synth, `/load` or clone
    op while the OTHER Qwen tier is resident, `(card, other_tier, other_mb,
    own_warm_mb, own_load_mb)`, else None. `other_mb` is what the other tier
    holds. The op's own weights are `own_load_mb` when still to be loaded, else
    `own_warm_mb` when resident and not already in `_own_resident_tier`'s credit
    (the 0.6B; the 1.7B is, and on Apple's GPU both are)."""
    if engine != "qwen" or (cfg or {}).get("op") not in (None, "clone"):
        return None
    qwen = ENGINES.get("qwen")
    if not isinstance(qwen, QwenEngine):
        return None
    mb06 = getattr(qwen, "_base_weights_mb", 0) or _QWEN_BASE_WEIGHTS_MB
    mb17 = getattr(qwen, "_base17_weights_mb", 0) or _QWEN_BASE17_WEIGHTS_MB
    wants17 = "1.7b" in (model or "")
    own, other = (qwen._base17, qwen._base) if wants17 else (qwen._base, qwen._base17)
    card = None if other is None else _own_qwen_card(qwen)
    if card is None:
        return None
    if card == "mps:0":
        # #6605 — the same limit as the own-tier credit on Apple's GPU.
        mb06, mb17 = min(mb06, _QWEN_BASE_WEIGHTS_MB), min(mb17, _QWEN_BASE17_WEIGHTS_MB)
    own_mb = mb17 if wants17 else mb06
    return (
        card,
        "0.6B" if wants17 else "1.7B",
        mb06 if wants17 else mb17,
        own_mb if own is not None and not wants17 and card != "mps:0" else 0,
        own_mb if own is None else 0,
    )


def _will_load_model(engine: str, model: Optional[str], cfg: Optional[dict]) -> bool:
    """#6417 — PlacementController.will_load: True when admitting this op would
    load a model. ASR, SPK, an unknown engine and any error answer False."""
    try:
        if engine == "kokoro":
            return ENGINES["kokoro"]._kokoro is None
        if engine == "coqui":
            return ENGINES["coqui"]._tts is None
        if engine == "qwen":
            qwen = ENGINES["qwen"]
            if "1.7b" not in (model or "").lower():
                return qwen._base is None
            if (cfg or {}).get("op") == "design":
                return qwen._design is None
            return qwen._base17 is None
        return False
    except Exception:
        return False


# Module-level admission instance /synthesize reserves against when the flag
# is on. `probe`/`idle_evict_steps`/`is_resident` are real deps (not test
# doubles); tests monkeypatch `_placement.probe` (and the env flag) for
# determinism — see test_devices.py.
_placement = PlacementController(
    probe=probe_capacity,
    footprints=FootprintTable(),
    ledger=ReservationLedger(soft_capacity_mib=_soft_capacity_mib),
    reserve_mb=lambda: int(os.environ.get("GPU_RESERVE_MB", 500)),
    idle_evict_steps=_idle_evict_steps,
    is_resident=_is_resident,
    own_resident_tier=_own_resident_tier,
    any_model_resident=_engine_any_model_resident,
    will_load=_will_load_model,
    add_load_steps=_add_load_steps,
    kept_tier_card=_kept_qwen_tier_card,
)


def _kokoro_provider_options(device: Optional[str], providers: list[str]):
    """ORT provider_options for an indexed Kokoro CUDA pin (KOKORO_DEVICE=cuda:1).

    Returns None when there is no index to pin (cpu / auto / plain cuda) so the
    existing no-pin path stays exactly as-is. When ``providers`` is empty --
    the server always injects KOKORO_ORT_PROVIDERS, so in practice this only
    happens for a standalone-launched sidecar whose own resolution also came
    back empty -- SYNTHESIZE a ``["CUDAExecutionProvider","CPUExecutionProvider"]``
    list and return ``(providers, options)`` as a tuple so the device_id has
    somewhere to attach. When ``providers`` is already populated (the normal
    case), return a ``list[dict]`` aligned to it so the caller can pass it
    directly as ``provider_options``."""
    family, index = _parse_device(device)
    if family != "cuda" or index is None:
        return None
    if not providers:
        synth = ["CUDAExecutionProvider", "CPUExecutionProvider"]
        opts = [{"device_id": index}, {}]
        return (synth, opts)
    return [{"device_id": index} if p == "CUDAExecutionProvider" else {} for p in providers]


def _normalise_rocm_device_key(value: Optional[str]) -> Optional[str]:
    """Convert an explicit 'rocm:N' device key to 'cuda:N' (index preserved)
    -- the single normalisation every consumer of an ADMITTED device value
    needs before it reaches a real device call, since none of torch,
    CTranslate2, or speechbrain understand 'rocm:N' at the API level
    (#2813). This is the SAME conversion `_resolve_torch_device` applies to
    its own explicit (non-'auto') pref -- extracted here so `_ct2_kwargs`,
    `_spk_run_device`, and the WhisperEngine/SpeakerEngine load chokepoints
    can reuse it directly rather than each growing a second ad hoc check
    (review finding 1: those three call sites received the identical
    admitted 'rocm:N' this normalisation exists to close, but none of them
    routed through it). Every value outside the 'rocm' family (cuda:N, cpu,
    auto, mps, an already-'cuda:N' key, None) is returned unchanged --
    EXCEPT a bare, unindexed 'rocm' (no ':N'), which becomes 'cuda:0', not
    'rocm' unchanged (#2813 review finding 10): index 0 is torch's own
    default card, the same substitution `_resolve_torch_device`'s 'auto'
    branch and `_same_card`'s unindexed-'cuda' handling both already make.
    Unreachable at every current call site (each formats an indexed key
    before calling this, and config validation never lets an unindexed
    'rocm' reach the sidecar in the first place) -- documented here because
    a future caller passing a bare family string gets card 0 silently
    substituted, not a pass-through."""
    fam, idx = _parse_device(value)
    if fam == "rocm":
        return f"cuda:{idx if idx is not None else 0}"
    return value


def _report_rocm_device_key(value: Optional[str]) -> Optional[str]:
    """Re-tag a torch-native 'cuda:N' device key as 'rocm:N' (index
    preserved) for the admission ledger's own honest ROCm-vs-CUDA reporting
    vocabulary -- `probe_capacity()`'s `kind` field, the format
    `PlacementController._device_key`'s candidate keys already use. Every
    function that FEEDS `admit()`/`reservation()` a residency or pin key
    (`_is_resident`, `_engine_env_pin`) must return its answer in that same
    vocabulary, or it can never match a probed 'rocm:N' candidate -- a real
    ROCm box then reports permanent `noCapacity` for a resident OR pinned
    engine alike (#2813 review finding 2). This is the exact reverse
    direction of `_normalise_rocm_device_key` above. Extracted from
    `_qwen_resident_device_key`'s original inline check (#2678 review F2) so
    every re-tag site shares ONE `_cuda_is_rocm()` call rather than a second
    ad hoc test that could drift from it. Every value outside the 'cuda'
    family (cpu, auto, mps, an already-'rocm:N' key, None) is returned
    unchanged -- EXCEPT a bare, unindexed 'cuda' (no ':N') OR an unresolved
    'cuda-uuid:<uuid>' on a genuinely ROCm box, either of which becomes
    'rocm:0', not passed through as-is (#2813 review finding 10): both
    parse to family 'cuda' with no index, and index 0 is torch's own
    default card, the same substitution `_normalise_rocm_device_key` above
    makes in the opposite direction. Unreachable at every current call
    site (each formats an indexed key before calling this) -- documented
    here because a future caller passing an unindexed or unresolved value
    gets card 0 silently substituted, not a pass-through."""
    fam, idx = _parse_device(value)
    if fam == "cuda" and _cuda_is_rocm():
        return f"rocm:{idx if idx is not None else 0}"
    return value


def _spk_run_device(value: Optional[str]) -> str:
    """speechbrain run_opts device. speechbrain accepts the full 'cuda:N' form
    (unlike CT2), so 'cuda:1' stays 'cuda:1'; 'cuda' stays 'cuda'; anything
    else → 'cpu'. An admitted 'rocm:N' is normalised to 'cuda:N' first
    (#2813 review finding 1) -- speechbrain, like torch, has no 'rocm'
    device of its own; ROCm hardware is driven through the same 'cuda:N'
    string HIP masquerades as."""
    family, index = _parse_device(_normalise_rocm_device_key(value))
    if family == "cuda":
        return f"cuda:{index}" if index is not None else "cuda"
    return "cpu" if family in ("cpu", "auto") else family


def _ct2_kwargs(device: str, compute_type: str) -> dict:
    """CTranslate2 WhisperModel kwargs. CT2 wants device='cuda' + a separate
    device_index (it RAISES on 'cuda:1'); cpu/auto → device='cpu'. An
    admitted 'rocm:N' is normalised to 'cuda:N' first (#2813 review finding
    1) -- CT2 has no 'rocm' device at all, and would otherwise be handed the
    literal string 'rocm', which it does not recognise either."""
    family, index = _parse_device(_normalise_rocm_device_key(device))
    dev = "cuda" if family == "cuda" else ("cpu" if family in ("cpu", "auto") else family)
    kw: dict = {"device": dev, "compute_type": compute_type}
    if family == "cuda" and index is not None:
        kw["device_index"] = index
    return kw


def _validate_cuda_index(device: str, torch_module: Any) -> None:
    """Raise ValueError when a cuda:N pin references a non-existent card.

    Surfaces a clear load error instead of a raw CUDA crash that the sidecar
    supervisor would crash-loop. No-op for cpu/auto/mps/plain-cuda (no index)
    and when CUDA is unavailable (let the normal cpu-fallback path handle it)."""
    family, index = _parse_device(device)
    if family == "cuda" and index is not None and torch_module.cuda.is_available():
        n = torch_module.cuda.device_count()
        if index >= n:
            raise ValueError(f"{device} out of range; only {n} CUDA device(s) visible")


def _resolve_torch_device(pref: str, torch_module: Any) -> str:
    """Resolve a QWEN_DEVICE preference to a concrete torch device string.

    'auto' (the default) picks cuda:0 -> mps (Apple Silicon) -> cpu by
    availability. An explicit value (e.g. 'cuda:1', 'cpu', 'mps') is returned
    unchanged so multi-GPU pins and forced devices are respected.

    An explicit 'rocm:N' is converted to 'cuda:N' (#2813) via the shared
    `_normalise_rocm_device_key` helper: the admission layer's own
    accounting vocabulary distinguishes ROCm from real CUDA (`probe()`'s
    `kind`, mirrored back by `_report_rocm_device_key`), but a ROCm/HIP
    torch build masquerades as CUDA at the API level -- `torch.device()`
    only ever understands 'cuda:N', never 'rocm:N' -- so an admitted
    'rocm:N' has to be re-tagged before it reaches a real `.to()` call."""
    p = (pref or "auto").strip().lower()
    if p != "auto":
        return _normalise_rocm_device_key(pref)
    if torch_module.cuda.is_available():
        return "cuda:0"
    backends = getattr(torch_module, "backends", None)
    mps = getattr(backends, "mps", None) if backends is not None else None
    if mps is not None and mps.is_available():
        return "mps"
    return "cpu"


def shares_device(device_a: Optional[str], device_b: Optional[str], torch_module: Any = None) -> bool:
    """True when two device knob values resolve to the SAME concrete card.
    'auto' resolves via the existing _resolve_torch_device (every engine
    shares Wave 1's device grammar) so two engines both left at 'auto' are
    correctly treated as sharing whichever card auto picks — not as
    never-coupled. cpu/mps never "share" in the VRAM-contention sense this
    gates (only cuda:N contention matters)."""
    if torch_module is None:
        import torch as torch_module  # type: ignore
    resolved_a = _resolve_torch_device(device_a or "auto", torch_module)
    resolved_b = _resolve_torch_device(device_b or "auto", torch_module)
    fam_a, idx_a = _parse_device(resolved_a)
    fam_b, idx_b = _parse_device(resolved_b)
    if fam_a != "cuda" or fam_b != "cuda":
        return False
    return (idx_a or 0) == (idx_b or 0)


def _qwen_configured_card_idx() -> int:
    """Best-effort resolved card index for QWEN_DEVICE, used to pick the
    per-card mutex the 1.7B-Base design-load path acquires (Task 5). Routes
    through _read_device_env (Task 10) for the same reason
    _compute_vd_kokoro_shares_device does — see its docstring."""
    fam, idx = _parse_device(_read_device_env("QWEN_DEVICE"))
    return idx or 0


def _compute_vd_kokoro_shares_device() -> bool:
    """Resolve whether QWEN_DEVICE and KOKORO_DEVICE currently share a card.
    Routes through _read_device_env (Task 10) so a UUID-keyed override
    resolves to its real current index BEFORE shares_device sees it — reading
    raw env here would misparse 'cuda-uuid:<uuid>' as unindexed 'cuda' in
    _parse_device (startswith('cuda') matches, the uuid fragment isn't a
    digit) and silently default both engines to card 0. Any failure defaults
    True — the SAFE, conservative choice (stay coupled)."""
    try:
        return shares_device(_read_device_env("QWEN_DEVICE"), _read_device_env("KOKORO_DEVICE"))
    except Exception:
        return True


def cosine_distance(a: Any, b: Any) -> float:
    """Cosine distance between two embedding vectors (pure numpy, no weights).

    Returns 0.0 for identical vectors and 1.0 for orthogonal ones.  The inputs
    are promoted to float64 to match the precision used by the spike metrics and
    avoid float32 cancellation noise in near-identical embeddings."""
    a = np.asarray(a, np.float64).ravel()
    b = np.asarray(b, np.float64).ravel()
    denom = (np.linalg.norm(a) * np.linalg.norm(b)) or 1.0
    return float(1.0 - (a @ b) / denom)


def _resample24k(wav: Any, sr: int) -> "np.ndarray":
    """Return a float32 mono array at 24 kHz — the sample rate expected by
    QwenEngine._base.model.extract_speaker_embedding.

    Uses nearest-sample resampling (integer index stepping) so the helper
    stays dependency-free (no librosa/torchaudio).  The ECAPA speaker encoder
    is robust to this coarse resampling; all we need is a comparable
    representation on *both* clips for a relative distance metric."""
    a = np.asarray(wav, dtype=np.float32).ravel()
    if int(sr) == 24000:
        return a
    idx = np.arange(0, len(a), sr / 24000.0).astype(np.int64)
    idx = idx[idx < len(a)]
    return a[idx]


class VoiceNotDesignedError(RuntimeError):
    """Base voice has no cached .pt — design it before minting a variant."""


class VoiceLoadFailedError(RuntimeError):
    """A voice's cached file exists but cannot be loaded (corrupt, truncated,
    undeserializable), or a batch asked for one that is absent (#6423).
    Deliberately NOT a `VoiceNotDesignedError` subclass: the server fails the
    chapter at once and tells the user to re-clone or re-design `voice`. The
    message carries only the voice id — never the underlying exception text."""

    def __init__(self, voice: str) -> None:
        super().__init__(f"Voice '{voice}' could not be loaded.")
        self.voice = voice


def _is_environment_failure(exc: Exception) -> bool:
    """True for a failed file read that is not a property of the file: host
    memory, a locked or unreadable disk, and a poisoned CUDA context."""
    if isinstance(exc, (MemoryError, OSError)):
        return True
    return bool(_CUDA_POISON_RE.search(f"{exc}"))  # exc-text-safe: exception text used only for CUDA poison classification, never reaches response


def _raise_voice_load_failed(voice: str, exc: Exception) -> NoReturn:
    """Call from the `except` around a per-voice file read. Raises
    `VoiceLoadFailedError(voice)`, except for an environment failure, which is
    re-raised as it is (the routes must still see a poisoned context)."""
    if _is_environment_failure(exc):
        raise exc
    log.warning("voice '%s' could not be loaded", voice, exc_info=exc)
    raise VoiceLoadFailedError(voice) from exc


def _pt_file_sig(path: str) -> "Optional[tuple[int, int, int]]":
    """(inode/file-id, size, mtime_ns) of a voice .pt, or None if it is absent.
    A rename over the path (the Node server's staged-design landing) changes
    the file id; an in-place rewrite changes the mtime/size. Used to validate
    QwenEngine's in-memory prompt cache against the file on disk (#4040)."""
    try:
        st = os.stat(path)
    except OSError:
        return None
    return (st.st_ino, st.st_size, st.st_mtime_ns)


def _file_sha256(path: str) -> Optional[str]:
    """Hex sha256 of a file's bytes, or None if it can't be read. Identifies
    the base .pt a 1.7B prompt was derived from by CONTENT rather than file
    id, so a copied or renamed base (the series mint copies a whole family,
    `__1.7b.pt` included) still matches its derived prompt (#4040). A base
    .pt is tens of KB, so hashing it costs far less than the torch.load."""
    try:
        with open(path, "rb") as fh:
            return hashlib.sha256(fh.read()).hexdigest()
    except OSError:
        return None


# #4040 — marks a `<voice>__1.7b.pt` saved as {format, base_sha256, prompt}:
# the derived prompt plus the sha256 of the base .pt it was derived from. A
# file without it (written before #4040) can't be proven current and is
# re-derived once.
_PROMPT17_FORMAT = "castwright-1.7b-prompt/v1"


class VoiceLanguageUnsupportedError(VoiceNotDesignedError):
    """The voice EXISTS and its artifact loaded fine — the loaded model just
    doesn't list the requested language (GATE 1 MIN-4). Deliberately a
    SUBCLASS of `VoiceNotDesignedError`: both are fail-loud, no-fallback
    conditions (Property 1), so every existing `except VoiceNotDesignedError`
    keeps its current behaviour unchanged. The split exists only so
    /synthesize can report the actual reason instead of "has not been
    designed yet", whose implied remedy (re-clone the voice) is wrong here —
    re-cloning cannot add a language to the model's config."""


class DesignContentionTimeoutError(RuntimeError):
    """A synth needed to evict the transient VoiceDesign model, but a design
    stayed in flight past `unload_design()`'s bounded wait (#2070).

    The eviction-policy call (design wins): a design is short, user-initiated
    and interactive — someone is watching it render in cast review — so
    killing it destroys visible work with no recovery path. A synth is
    batch/background and can absorb a wait instead. Reaching this error means
    the design outlived even that bounded wait (sized above its own ~120s
    cold-design server budget, see `unload_design`), i.e. it is genuinely
    wedged, not merely slow — the caller should retry the synth shortly."""


class Base17ContentionTimeoutError(RuntimeError):
    """`design_voice()` needed to evict the resident 1.7B-Base model, but a
    base17 load/mint stayed in flight past `unload_base17()`'s bounded wait.

    Mirrors `DesignContentionTimeoutError`'s "design wins" policy in the same
    direction, not the reverse: a VoiceDesign load is user-initiated and
    interactive (someone watching it render in cast review), so it must not
    be starved waiting on a batch mint. Reaching this error means the base17
    load outlived even that bounded wait, i.e. it is genuinely wedged, not
    merely slow — the caller should retry the design shortly."""


class Base17UnavailableError(Exception):
    """The 1.7B-Base model can't be used for an anchored mint for a
    deterministic reason the separate VoiceDesign model won't share. The
    mint route maps it to a 503 the server treats as a design-voice fallback
    signal. `reason` is 'not-installed' (weights absent) or 'corrupt' (weights
    present but the load raised a non-OOM error). A CUDA OOM is NOT this — it
    re-raises as a generic error (no fallback)."""

    def __init__(self, reason: str) -> None:
        super().__init__(f"Qwen 1.7B-Base unavailable ({reason}).")
        self.reason = reason


# #2070 — how long `unload_design()` waits for an in-flight `design_voice()`
# call to clear before giving up and raising `DesignContentionTimeoutError`
# instead of silently nulling `_design` out from under it. Sized ABOVE the
# documented ~120s cold-design server budget (design_voice's own comment:
# "pushed cold designs past the 120s server budget") because #2064's review
# found the race window contains a FULL 0.6B cold load — a bound tighter than
# a design's own request budget would trip on a design that is merely slow,
# not wedged, defeating the "design wins" policy this exists to implement. A
# design still running past its OWN budget is wedged, not slow, so only that
# case reaches the timeout. Not exposed as an env knob (deliberately — a new
# registry knob needs a Settings row / .env.example line per this repo's
# CLAUDE.md; a fixed conservative bound is simpler and this is the only caller).
_DESIGN_CONTENTION_WAIT_S_DEFAULT = 150.0
_DESIGN_CONTENTION_POLL_S_DEFAULT = 0.5

# #2752 — how long `unload_base17()` waits for an in-flight base17 load/mint
# to clear before giving up and raising `Base17ContentionTimeoutError`
# instead of silently nulling `_base17` out from under it. Kept below
# `_DESIGN_CONTENTION_WAIT_S_DEFAULT`: a plain base17 load/mint is lighter
# than a full VoiceDesign forward+load, so it doesn't need the same headroom.
# Not exposed as an env knob (deliberately — a new registry knob needs a
# Settings row / .env.example line per this repo's CLAUDE.md; a fixed
# conservative bound is simpler and this is the only caller).
_BASE17_CONTENTION_WAIT_S_DEFAULT = 60.0
_BASE17_CONTENTION_POLL_S_DEFAULT = 0.5


class QwenEngine(Engine):
    """Qwen3-TTS as a per-character BESPOKE-voice engine (plan 108).

    Unlike Kokoro (a fixed 28-voice catalog), Qwen voices are DESIGNED once
    from a natural-language persona and then reused consistently across a
    whole book via the official design → clone → cache → reuse recipe:

      1. design  — VoiceDesign model: `generate_voice_design(text, language,
                   instruct)` synthesises a short reference clip that matches
                   a persona like "a warm, gentle teenage girl".
      2. clone   — Base model: `create_voice_clone_prompt(ref_audio, ref_text)`
                   distils that clip into a reusable speaker embedding
                   (x-vector + ICL tokens).
      3. cache   — the prompt object is saved to voices/qwen/<voiceId>.pt with
                   a sidecar <voiceId>.json manifest (instruct/language/ref_text).
      4. reuse   — synth: Base model `generate_voice_clone(text, language,
                   voice_clone_prompt)` re-uses the cached embedding for every
                   sentence, so the voice identity is identical across the book.

    `synthesize(model, voice, text)` treats `voice` as a designed voiceId and
    fails fast if that voice hasn't been designed yet (no profile-inference
    fallback — bespoke voices are explicit). Voice creation is a separate
    operation (`design_voice`, driven by POST /qwen/design-voice).

    Lazy-loaded (opt-in PRELOAD_QWEN=1): a second always-resident engine would
    break the 8 GB VRAM budget the dual-model flag exists to gate. The Base
    model (~1.2 GB) is the resident synth model; the heavier VoiceDesign model
    is loaded transiently only during voice creation and can be evicted after.

    NOTE (empirical verification owed): the exact `qwen_tts` method signatures,
    the clone-prompt object's serialisation, and that a designed preset yields a
    CONSISTENT identity across calls are confirmed against the real weights when
    the model is downloaded (see scripts/install-qwen3.mjs). The integration is
    isolated to the small `_qwen_*` shims below so a signature drift is a
    one-place fix. Output is numpy float → `_float_audio_to_int16_le` like the
    other engines; sample rate comes straight off the model return.
    """

    name = "qwen"

    # Synthesis (clone) model — small, resident. Base variant does the cloning
    # + the per-sentence generate_voice_clone.
    BASE_MODEL = os.environ.get(
        "QWEN_BASE_MODEL", "Qwen/Qwen3-TTS-12Hz-0.6B-Base"
    )
    # 1.7B-Base model — larger resident synth model needed for the anchored
    # emotion-variant workflow (fs-55). Loaded on demand via /load {model:"1.7b"}
    # or eagerly via PRELOAD_QWEN_BASE17=1. Distinct from the 0.6B-Base (clone
    # synth) and the 1.7B-VoiceDesign (transient, design-only).
    BASE17_MODEL = os.environ.get(
        "QWEN_BASE_17B_MODEL", "Qwen/Qwen3-TTS-12Hz-1.7B-Base"
    )
    # Voice-design model — produces the reference clip from a persona. There is
    # no confirmed 0.6B VoiceDesign at time of writing, so default to the 1.7B
    # one; loaded transiently during design only. Override via env once a 0.6B
    # VoiceDesign ships.
    VOICEDESIGN_MODEL = os.environ.get(
        "QWEN_VOICEDESIGN_MODEL", "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"
    )
    # Default language for English-first books. Per-voice language is stored in
    # each voice's manifest and overrides this at synth time.
    DEFAULT_LANGUAGE = os.environ.get("QWEN_LANGUAGE", "English")
    # Calibration line spoken when designing a voice (gives the model enough
    # phonetic coverage to fix a timbre). Also reused as the audition preview.
    CALIBRATION_TEXT = (
        "The quick brown fox jumps over the lazy dog, "
        "and she wondered what tomorrow would bring."
    )
    # fs-41/fs-50 (seam 5) — language-aware calibration. The English
    # CALIBRATION_TEXT above stays the default; a non-English voice needs a
    # phonetically rich line in ITS OWN language so the design reference clip +
    # clone prompt fix the timbre on the right phoneme set. An English ref_text
    # on a Spanish voice (the "quick brown fox" baked into every es voice) was
    # the gap the Spanish canary surfaced. Values are well-known per-language
    # pangrams + a reflective tail mirroring the English line's prosody. Keys are
    # the sidecar language WORD (sidecarLanguageName → e.g. 'Spanish').
    CALIBRATION_TEXTS = {
        "Spanish": (
            "El veloz murciélago hindú comía feliz cardillo y kiwi, "
            "y se preguntaba qué traería el mañana."
        ),
        "French": (
            "Portez ce vieux whisky au juge blond qui fume, "
            "et demandez-vous ce que demain réserve."
        ),
        "German": (
            "Zwölf Boxkämpfer jagen Viktor quer über den großen Sylter Deich, "
            "und sie fragte sich, was der morgige Tag bringen würde."
        ),
        "Russian": (
            "Съешь же ещё этих мягких французских булок да выпей чаю, "
            "и она подумала, что принесёт завтрашний день."
        ),
        # fs-59 (W4a) — CJK rows. No Latin pangram convention applies here, so
        # these are phonetically varied, natural sentences instead (tones +
        # a broad initial/final spread for Chinese; a mix of kanji, hiragana,
        # and katakana for Japanese). A native reviewer refines the exact
        # reference sentences at W5.
        "Chinese": (
            "春天的清晨，她走在熙熙攘攘的街道上，好奇明天会带来什么惊喜。"
        ),
        "Japanese": (
            "春の朝、彼女は賑やかな街を歩きながら、明日は何が起こるだろうと"
            "静かにワクワクしていた。"
        ),
    }

    # C2 gate (fs-57, Task 5): canonical no-op instruct value for sentences
    # that carry no delivery direction on the live-instruct synth path (Task 6).
    #
    # Measurement: _icl_instruct_synth was driven with instruct="" and with a
    # neutral-placeholder string ("Delivered in a calm, natural narration voice.")
    # on the real 1.7B-Base (dev box, 2026-06-24).  Both produced valid, non-empty
    # PCM.  The empty string is adopted as the canonical no-op because:
    #   1. It minimises token overhead — _build_instruct_text("") produces only
    #      the chat-template wrapper tokens (<|im_start|>user\n<|im_end|>\n) with
    #      NO content tokens, which is the closest structural analogue to
    #      instruct_ids=None (the true skip path in generate()).
    #   2. A fixed-wording placeholder drifts if the model is retrained; the
    #      empty template is model-agnostic.
    #   3. The smoke test (tests/golden/instruct_smoke.py) already confirmed that
    #      instruct_ids=[None] (truly no instruct) produces natural narration on
    #      the 1.7B-Base; the empty-template produces the same token structure.
    #
    # Task 6 and Task 8 import this constant — never a bare "".
    NEUTRAL_INSTRUCT: str = ""

    def _calibration_text(self, language: Optional[str]) -> str:
        """Short, phonetically rich calibration/ref_text line in `language` (the
        sidecar language WORD, e.g. 'Spanish'). Falls back to the English
        CALIBRATION_TEXT for English/unknown languages, so English behaviour is
        byte-identical and an unmapped language degrades to English, never fails."""
        lang = (language or "").strip()
        return self.CALIBRATION_TEXTS.get(lang, self.CALIBRATION_TEXT)

    def __init__(self) -> None:
        self._base: Any = None  # resident clone/synth model (0.6B-Base)
        self._base17: Any = None  # resident 1.7B-Base model (fs-55 variant workflow)
        self._design: Any = None  # transient voice-design model
        self._loading: bool = False
        self._load_lock: asyncio.Lock = asyncio.Lock()
        self._device_pref = _read_device_env("QWEN_DEVICE") or "auto"
        # PYTORCH_ENABLE_MPS_FALLBACK lets unsupported mps ops fall back to CPU
        # instead of raising. Read per-op at dispatch, so set it early whenever
        # mps is in play. Concrete device is resolved lazily at load time (torch
        # isn't imported yet here).
        if self._device_pref.strip().lower() in ("auto", "mps") or "mps" in self._device_pref.lower():
            os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
        self._device = self._device_pref
        # In-memory designed-voice cache: voiceId -> (clone_prompt, language).
        # Without it every /synthesize re-reads <voiceId>.pt + <voiceId>.json
        # off disk; across a book that's the same two files re-loaded hundreds
        # of times for the same voice. Guarded by a lock because synth runs on
        # asyncio.to_thread worker threads — a double-load on a cold-cache race
        # is harmless, but the lock is cheap and keeps hit/miss accounting honest.
        self._prompt_cache: dict[str, tuple[Any, str]] = {}
        # #4040 — the on-disk identity (`_pt_file_sig`) of the .pt each
        # `_load_voice_prompt` entry above was read from. A hit is served only
        # while the file on disk still matches, so a .pt replaced behind the
        # sidecar's back (the Node server lands a base redesign by renaming a
        # staged .pt over it, and its evict call afterwards is best-effort) is
        # reloaded rather than served stale. An entry with no signature here is
        # a miss.
        self._prompt_cache_sig: dict[str, tuple[int, int, int]] = {}
        # #4040 — for each `<voice>__1.7b` entry above: the base .pt's
        # (`_pt_file_sig`, sha256) it was derived from. The sig is the cheap
        # per-call check; only when it moved is the base re-hashed, and a
        # changed hash re-derives. An entry with no record here is a miss.
        self._prompt17_base: dict[str, tuple[tuple[int, int, int], str]] = {}
        self._cache_lock = threading.Lock()
        # Serialises the GPU model forward. The Qwen Base model's batched
        # `generate_voice_clone` is NOT thread-safe: two overlapping forwards of
        # different batch sizes (which the Node side issues when GPU_VRAM_BUDGET>1
        # runs N workers — e.g. a full batch of 8 overlapping a chapter's 7-item
        # remainder) collide on shared model state and raise "size of tensor a
        # (8) must match tensor b (7)". Synth runs on asyncio.to_thread worker
        # threads, so a plain threading.Lock here serialises same-engine forwards
        # without blocking the event loop (asyncio offload + /health stay live).
        # Per-engine: a concurrent Kokoro synth still runs in parallel (separate
        # engine instance, separate lock). Batching — not concurrency — is the
        # throughput lever on a single autoregressive model anyway.
        self._synth_lock = threading.Lock()
        # Serialises EVERY cold Qwen model load — 0.6B-Base, 1.7B-Base (fs-55),
        # AND the transient VoiceDesign — under ONE lock. `_ensure_*_loaded` run
        # on asyncio.to_thread worker threads (the synth path, the /load route,
        # design_voice and mint_variant all offload there), so a plain
        # threading.Lock — NOT the asyncio `_load_lock` above, which a worker
        # thread can't acquire — is what makes the loads single-flight. Two
        # reasons ONE lock, not per-model:
        #   1. Single-flight per model: without it, two workers that both observe
        #      `self._base is None` on a cold start each call `from_pretrained` +
        #      `.to(device)`, and the racing loads leave the model in a half-cast
        #      dtype state → every later forward dies with "expected mat1 and mat2
        #      to have the same dtype, float != BFloat16". Double-checked inside.
        #   2. Capacity-aware device-steer (task 3, vram-aware-placement plan):
        #      the set-pref + `_ensure_device_resolved` + load all read/write the
        #      SINGLE engine-wide `self._device`/`self._device_pref`. A design and
        #      a mint admitted to DIFFERENT cards (the concurrent-multi-GPU
        #      scenario admission targets) would, under SEPARATE per-model locks,
        #      interleave: A resolves `_device=cuda:1`, B overwrites it to
        #      `cuda:0` before A's `_load_qwen_model` reads it, and A's model lands
        #      on the wrong card the reservation ledger didn't book (verified by
        #      the interleaving test in test_design_mint_admission.py). Only a lock
        #      shared across ALL three cold loads makes set-pref→resolve→load
        #      atomic against the shared device fields. A concurrent Kokoro/Coqui
        #      load stays parallel — those are separate engine instances with their
        #      own `_device`. Deadlock-free: no `_ensure_*_loaded` calls another
        #      while holding this lock, and neither `_ensure_device_resolved` nor
        #      `_load_qwen_model` re-acquires it.
        self._cold_load_lock = threading.Lock()
        # #6417 — the 0.6B Base's in-flight guard and last-use stamp, mirroring
        # the 1.7B-Base pair below. Only a model load's admission frees it
        # (`maybe_free_idle_base`); there is deliberately no idle watchdog.
        self._base_last_used: float = 0.0
        self._base_in_flight = InFlightCounter()
        # Idle-lifecycle bookkeeping for the resident 1.7B-Base (issue #1024).
        # mint_variant() + the 1.7B synth/batch paths keep it WARM across
        # back-to-back calls (the old per-mint unload/reload fragmented the CUDA
        # allocator and OOM'd a full-library re-mint); the idle watchdog frees it
        # once QWEN_BASE17_IDLE_TTL elapses since the last use. Mirrors the
        # VoiceDesign `_design_last_used` / `_design_in_flight` pair: the
        # in-flight guard stops the watchdog freeing it mid-forward.
        # Thread-safe (#1917) — see `InFlightCounter`.
        self._base17_last_used: float = 0.0
        self._base17_in_flight = InFlightCounter()
        # #4079 — parameter + buffer bytes of the last-loaded 1.7B-Base
        # load (MB); 0 = not measured. Read by `_own_resident_tier`.
        self._base17_weights_mb: int = 0
        self._design_weights_mb: int = 0  # #4102, like `_base17_weights_mb`
        self._base_weights_mb: int = 0  # #4102, the 0.6B audition base
        # Monotonic timestamp of the last voice-design activity. The startup
        # idle watchdog frees the heavy transient VoiceDesign model once this
        # goes stale (QWEN_DESIGN_IDLE_TTL), so a cast-review session's rapid
        # back-to-back designs stay warm (no reload) while a pause reclaims
        # ~4–5 GB. 0.0 until the first design.
        self._design_last_used: float = 0.0
        # Count of in-flight design_voice() calls. The idle watchdog must NOT
        # free the VoiceDesign model out from under an active design — the
        # plan-161 A/B compare makes the user dwell long enough for the idle TTL
        # to elapse mid-design, and a watchdog free in the unguarded window
        # between _ensure_design_loaded() and the _synth_lock forward nulls
        # `_design` → "'NoneType' object has no attribute 'generate_voice_design'".
        # Claimed at entry / released in a finally; `maybe_free_idle_design`
        # bails while `.busy`. Thread-safe (#1917) — see `InFlightCounter`: a
        # plain int here can silently lose a decrement and disable this
        # engine's eviction for the rest of the process lifetime. This guard
        # just stops the wasteful, racy free during an in-flight design; it is
        # NOT a backstop against a concurrent explicit /unload landing mid-
        # design — both the DESIGN forward (#2021) and the AUDITION forward
        # (#1975, plan 273 T7/T8) now capture `_design`/`_base` UNDER
        # `_synth_lock` and raise a typed `RuntimeError` if that race is lost,
        # rather than silently re-pulling the model (the DESIGN forward's
        # `_ensure_design_loaded()` alone is the heaviest weights pull in this
        # engine, ~4-5 GB — re-pulling it while already holding `_synth_lock`
        # was the residual defect #2021 closed).
        self._design_in_flight = InFlightCounter()
        # Designed-voice embeddings cache. Default lives next to this file
        # under voices/qwen/ (exact back-compat when QWEN_VOICES_DIR unset).
        # The Node server points QWEN_VOICES_DIR at the per-workspace tree
        # (<workspaceDir>/voices/qwen) so a sidecar restart / cwd change /
        # workspace move can't orphan designed voices (a latent ENOENT on
        # torch.load at synth time).
        legacy_voices_dir = os.path.join(os.path.dirname(__file__), "voices", "qwen")
        self._voices_dir = os.environ.get("QWEN_VOICES_DIR") or legacy_voices_dir
        self._migrate_legacy_voices(legacy_voices_dir)

    # --- qwen_tts integration shims (the only model-API-coupled surface) ---

    def _load_qwen_model(self, model_id: str) -> Any:
        """Load a Qwen3TTSModel onto self._device. Isolated so the import +
        from_pretrained signature lives in exactly one place.

        Two facts about the real qwen_tts API + this transformers/accelerate
        stack drive the load shape (both confirmed against logs/tts.err.log):

          1. `Qwen3TTSModel` is a thin WRAPPER, not an nn.Module — it holds the
             real module at `.model` and caches the device at `.device`. It has
             NO `.to()`, so calling `model.to(device)` raises AttributeError. We
             move `model.model` ourselves and resync `model.device`; the wrapper
             sends generate-time inputs to `self.device`
             (qwen3_tts_model.py: `input_ids.to(self.device)`), so a stale CPU
             value there would mismatch the GPU weights mid-synth.
          2. Passing `device_map` routes the load through accelerate's
             dispatch_model, which on this composite model (talker /
             code_predictor / encoder sub-modules built from default configs)
             leaves some params on the `meta` device and then 500s moving them
             ("Cannot copy out of meta tensor"). We avoid device_map entirely.
             An intermittent meta fault on a submodule the checkpoint doesn't
             cover can still slip through (~90 fault lines over a week on
             Transformers 4). Transformers 5 ignores `low_cpu_mem_usage`, so
             only the retry loop below guards against it, clearing it
             in-process rather than recycling the whole sidecar.

        Attention impl defaults to sdpa (PyTorch-native, no extra dep, the right
        default for the autoregressive decode loop); QWEN_ATTN_IMPL overrides it
        (e.g. "eager" to bench the baseline, "flash_attention_2" with a wheel).
        A build that *rejects* the kwarg retries without it — the load never
        hardens into a failure over the attention knob."""
        # torch and qwen_tts are imported SEPARATELY (#1965). They used to share
        # one `try`, which meant a missing/broken PyTorch would have been
        # recorded as `qwen_import_ok=False` and mis-attributed the fault to the
        # qwen-tts-hf package — sending the operator to reinstall the wrong thing.
        # Only the qwen_tts import feeds the flag.
        try:
            import torch  # type: ignore
        except ImportError as e:
            raise RuntimeError(
                f"Failed to import torch, which qwen_tts needs ({e}). Install "
                "with: `.\\.venv\\Scripts\\python.exe -m pip install torch "
                "torchaudio` in server/tts-sidecar."
            ) from e
        try:
            _check_qwen_package_pair()
            from qwen_tts import Qwen3TTSModel  # type: ignore
            _record_qwen_import_result(True)
        except BaseException as e:
            # Record on ANY failure, not just ImportError (#1965, same shape as
            # #1962 review finding 3 for Coqui): a non-ImportError failure out
            # of the import chain leaves the engine just as unstartable, and an
            # ImportError-only record would leave `qwen_import_ok` at None (or
            # stale True) while claiming health it doesn't have. Non-ImportError
            # failures re-raise unchanged so their own diagnostic survives.
            _record_qwen_import_result(False)
            if not isinstance(e, ImportError):
                raise
            raise RuntimeError(
                f"Failed to import qwen_tts ({e}). PyTorch IS importable in "
                "this venv, so this is not a missing-PyTorch problem. Use "
                "Repair on the Qwen card in the Model Manager, or run "
                "`.\\.venv\\Scripts\\python.exe -m pip install "
                '"qwen-tts-hf==0.1.1.post1" "transformers>=5.15.1,<5.16"` '
                "in server/tts-sidecar."
            ) from e
        _apply_torch_perf_flags(torch)
        _validate_cuda_index(self._device, torch)
        codec_device = _resolve_codec_device(_codec_device_pref(), self._device)
        if codec_device is not None:
            try:
                _validate_cuda_index(codec_device, torch)
            except ValueError as e:
                log.warning(
                    "QWEN_CODEC_DEVICE=%s invalid (%s) -- leaving codec on CPU.",
                    codec_device, e,
                )
                codec_device = None
        attn_impl = os.environ.get("QWEN_ATTN_IMPL", "sdpa")
        # A composite submodule the checkpoint doesn't cover can land on the meta
        # device intermittently ("copy out of meta tensor"). Transformers 5 ignores
        # `low_cpu_mem_usage`, so no load kwarg guards against it; the retry loop
        # below recovers it in-process.
        common = {"dtype": torch.bfloat16}
        # Given a model name and no network, the library retries each optional
        # file the model does not have before it uses the cached ones (#6342).
        model_source = _local_hf_snapshot(model_id, _QWEN_SNAPSHOT_FILES)
        # Reclaim-on-failure (side-11 / 2026-05-31): a load that raises AFTER it
        # has materialised weights — most commonly `inner.to(device)` hitting a
        # CUDA OOM partway through the move when the card is already pressured —
        # leaves a partially-built model whose nn.Module reference CYCLES keep its
        # tensors alive past this failing frame. Refcount alone won't free them
        # (cycles need gc.collect), and `_ensure_*_loaded` never assigned them to
        # `self._base`/`self._design`, so nothing else reclaims either. Repeated
        # failed reloads then accumulate orphaned VRAM (the measured ~9.9 GB
        # CUDA-allocated with `base_loaded=false`). Mirror unload(): drop the
        # partial and run the gc+empty_cache reclaim before re-raising, so a
        # failed (re)load leaves the allocator where it started.
        # The intermittent meta-tensor `.to(device)` fault does NOT reproduce on
        # every load — a fresh from_pretrained in THIS SAME process has been seen
        # to load cleanly right after a fault (see _QWEN_META_LOAD_ATTEMPTS), so
        # retry the whole load in-process on that fault class before falling back
        # to the self-recycle. ANY non-meta failure (CUDA OOM &c.) re-raises the
        # true error with NO recycle — whether it's the first attempt or a retry
        # after a meta fault — so a fresh process is only ever spun up for a
        # PERSISTENT meta fault (every attempt meta), never masking a real error.
        for attempt in range(1, _QWEN_META_LOAD_ATTEMPTS + 1):
            model = None
            try:
                try:
                    with _suppress_code_predictor_log():
                        model = Qwen3TTSModel.from_pretrained(
                            model_source, attn_implementation=attn_impl, **common
                        )
                except (ValueError, TypeError) as e:
                    # Only an old transformers/qwen_tts build that doesn't know the
                    # kwarg lands here — retry with library-default attention. (A
                    # device_map fallback is deliberately NOT used: it is the path that
                    # 500s with the meta-tensor NotImplementedError on this stack.)
                    log.warning(
                        "Qwen load: attn_implementation=%r rejected (%s); retrying without it.",
                        attn_impl, e,
                    )
                    with _suppress_code_predictor_log():
                        model = Qwen3TTSModel.from_pretrained(model_source, **common)
                # Move the inner nn.Module to the device and resync the wrapper's cached
                # device (the wrapper has no `.to()` — see docstring point 1).
                inner = getattr(model, "model", None)
                if inner is not None and hasattr(inner, "to"):
                    inner.to(self._device)
                else:  # defensive: wrapper-API drift moved the module — move the object.
                    model.to(self._device)
                try:
                    model.device = torch.device(self._device)
                except Exception:
                    pass
                if codec_device is not None:
                    _move_codec_to_device(model, codec_device, torch)
                _float32_codec_on_slow_bf16_cpu(model, torch)
                _disable_nnpack_for_mac_cpu_codec(model, torch)
                _apply_codec_chunk_size(
                    model,
                    _read_int_env("QWEN_CODEC_CHUNK_SIZE"),
                    _read_int_env("QWEN_CODEC_LEFT_CONTEXT_SIZE"),
                )
                # Surface the impl that actually took effect (getattr-guarded — the
                # nested attribute path can drift across qwen_tts/transformers versions).
                resolved = getattr(getattr(model, "model", None), "config", None)
                resolved_impl = getattr(resolved, "_attn_implementation", "unknown")
                if attempt > 1:
                    log.info(
                        "Qwen model=%s recovered on in-process retry (attempt %d/%d) — "
                        "no sidecar recycle needed.",
                        model_id, attempt, _QWEN_META_LOAD_ATTEMPTS,
                    )
                log.info(
                    "Qwen model=%s attn_implementation=%s device=%s",
                    model_id, resolved_impl, self._device,
                )
                return model
            except Exception as e:
                # Classify BEFORE dropping the model so the meta-fault diagnostic can
                # still introspect which submodule landed on the meta device.
                # Matched on two independent phrases from PyTorch's exact message
                # ("Cannot copy out of meta tensor; no data! ... use
                # torch.nn.Module.to_empty() ...") so a partial future rewording
                # that keeps either one still fires this path.
                _msg = str(e).lower()  # exc-text-safe: fault-type classification only, never returned
                is_meta_fault = isinstance(e, NotImplementedError) and (
                    "meta tensor" in _msg or "to_empty" in _msg
                )
                # Introspect WHICH submodule landed on meta while the model is still in
                # scope, then drop every reference to the partial — the `model`/`inner`
                # locals AND the exception traceback, whose `.to()` frames pin it just
                # as surely — so the gc+empty_cache reclaim (side-11) can actually free
                # it. Only the message string survives.
                if is_meta_fault:
                    _log_meta_device_params(model)
                detail = str(e)  # exc-text-safe: re-raised for the supervisor's meta-fault classification + restart-log diagnostic; sidecar routes never serialize exception text into a response body
                model = None
                inner = None
                e.__traceback__ = None
                _reclaim_host_and_vram()

                # ANY non-meta fault re-raises the TRUE error and schedules NO recycle
                # — a plain CUDA OOM, OR a retry (after an earlier meta fault) that hit
                # a different, possibly DETERMINISTIC error. Masking it as the meta
                # fault would endlessly recycle on an error a fresh process can't clear,
                # and a code-44 recycle would race the design route's CUDA-poison exit.
                # Design-route poison latch / base17-mint OOM->500 all fire on the true
                # error exactly as before this change.
                if not is_meta_fault:
                    raise

                # Meta fault. Retry while attempts remain and no recycle is already
                # pending (the pending check keeps a loader that arrived after another
                # thread scheduled the recycle from burning a second doomed reload,
                # without touching healthy unrelated loads — they never reach here).
                if attempt < _QWEN_META_LOAD_ATTEMPTS and not _restart_pending:
                    log.warning(
                        "Qwen model=%s hit the meta-tensor load fault (attempt %d/%d) — "
                        "reclaimed VRAM and retrying the load in-process.",
                        model_id, attempt, _QWEN_META_LOAD_ATTEMPTS,
                    )
                    continue

                # Every attempt hit the meta fault (persistent) — behave EXACTLY as the
                # pre-retry code did: schedule the single code-44 recycle a fresh
                # process is known to clear, and raise the meta NotImplementedError.
                # One exit path, classified identically to a first-shot meta fault;
                # fresh exception (traceback already nulled) so nothing re-pins the
                # partial.
                _schedule_model_load_fault_restart(model_id, detail)
                raise NotImplementedError(detail) from None

    def _ensure_device_resolved(self) -> None:
        """Resolve a 'auto' device preference to a concrete torch device once
        torch is importable. Idempotent — an already-concrete self._device (or an
        explicit pref like 'cuda:1'/'cpu'/'mps') is unchanged. Called by BOTH the
        base and design load paths because design_voice loads the VoiceDesign
        model BEFORE the base model, so resolving only in _ensure_base_loaded left
        a design-first cold start doing `.to("auto")`."""
        import torch  # type: ignore
        self._device = _resolve_torch_device(self._device_pref, torch)

    def _ensure_base_loaded(self, device: Optional[str] = None) -> None:
        # Fast path: already loaded, no lock needed (the assignment below is the
        # only writer and it publishes a fully-built model).
        if self._base is not None:
            return
        # Single-flight the cold load — see `_cold_load_lock`. Double-checked so
        # the loser of the race returns the winner's model instead of loading a
        # second copy (which would corrupt the dtype state).
        with self._cold_load_lock:
            if self._base is None:
                # Capacity-aware placement (task 2, vram-aware-placement
                # plan): a concrete `device` from an admitted reservation
                # overrides the env-derived pref for THIS cold load, done
                # under the lock (same as the resolve call it precedes).
                # `None` leaves `_device_pref` untouched.
                if device is not None:
                    self._device_pref = device
                self._ensure_device_resolved()
                log.info("Loading Qwen Base model=%s on %s …", self.BASE_MODEL, self._device)
                self._base = self._load_qwen_model(self.BASE_MODEL)
                self._base_weights_mb = _module_weights_mb(self._base)
                _install_codec_timing(self._base)
                import torch  # injected into the compile hook for testability
                _maybe_compile_codec(self._base, torch)
                log.info("Qwen Base loaded.")

    def _ensure_base17_loaded(self, device: Optional[str] = None) -> None:
        """Load the 1.7B-Base model (fs-55 anchored variant workflow).

        Mirrors `_ensure_base_loaded`, sharing the single `_cold_load_lock` so the
        device-steer (set-pref + resolve + load) stays atomic against a concurrent
        0.6B-Base or VoiceDesign cold load over the shared `self._device` (task 3,
        vram-aware-placement plan — see the lock's definition). Double-checked
        inside to avoid a second copy."""
        if self._base17 is not None:
            return
        with self._cold_load_lock:
            if self._base17 is None:
                if device is not None:
                    self._device_pref = device
                self._ensure_device_resolved()
                log.info(
                    "Loading Qwen 1.7B-Base model=%s on %s …",
                    self.BASE17_MODEL, self._device,
                )
                model = self._load_qwen_model(self.BASE17_MODEL)
                # Stamp before publishing: a load counts as a use, or the next
                # idle-watchdog tick frees a just-loaded model (#6727).
                self._base17_last_used = time.monotonic()
                self._base17 = model
                self._base17_weights_mb = _module_weights_mb(self._base17)
                _install_codec_timing(self._base17)
                import torch
                _maybe_compile_codec(self._base17, torch)
                log.info("Qwen 1.7B-Base loaded.")

    def _ensure_base17_for_mint(self, device: Optional[str] = None) -> None:
        """Mint-only: ensure the 1.7B-Base is available, raising a typed
        Base17UnavailableError the mint route maps to the 503 fallback signal.
        A CUDA OOM is re-raised unchanged (generic 500, no fallback). Other
        callers keep using _ensure_base17_loaded() and are unaffected.

        `device` (task 3, vram-aware-placement plan) forwards an admitted
        reservation's card straight into `_ensure_base17_loaded`, which sets the
        pref + resolves + loads atomically under its own load lock (task 2). `None`
        is byte-for-byte the pre-admission path."""
        import torch  # type: ignore

        if not _qwen_base17_weights_present():
            raise Base17UnavailableError("not-installed")
        try:
            self._ensure_base17_loaded(device=device)
        except Exception as e:  # noqa: BLE001 — classify then re-raise
            msg = str(e).lower()  # exc-text-safe: OOM-branch classification only, never returned
            if "out of memory" in msg or isinstance(
                e, getattr(torch.cuda, "OutOfMemoryError", ())
            ):
                raise  # OOM → generic 500, NEVER a fallback
            raise Base17UnavailableError("corrupt") from e

    def unload_base17(
        self,
        wait_seconds: float = 0.0,
        poll_seconds: float = _BASE17_CONTENTION_POLL_S_DEFAULT,
    ) -> None:
        """Drop the 1.7B-Base model and free VRAM. Idempotent.

        Mirrors `unload` but targets only the 1.7B-Base. Acquires `_synth_lock`
        before nulling — same rationale as `unload` (prevents a concurrent
        synth forward from seeing a null mid-generate).

        #2752 — mirrors `unload_design()`'s wait-then-evict shape (#2070): a
        base17 load/mint can be in flight with `_base17` still `None` for the
        entire load, so an unconditional null here could kill that load's
        result out from under whatever's waiting on it. This waits (bounded
        by `wait_seconds`, polling every `poll_seconds`) for `_base17_in_flight`
        to clear before nulling, rather than nulling it out from under an
        active forward. The wait is bounded, never unbounded — a genuinely
        wedged load must not hang the caller forever — so a load still in
        flight past `wait_seconds` raises `Base17ContentionTimeoutError`
        instead.

        `wait_seconds` DEFAULTS TO 0.0, unlike `unload_design`'s 150s default —
        deliberately, not an oversight. The bare call (the `/unload
        {model:'1.7b'}` Stop route) must stay non-blocking and NEVER raise:
        #1975 already established that a Stop must always succeed.
        `maybe_free_idle_base17` does NOT go through this method at all — it
        nulls `_base17` inline under its own re-validated lock, because a call
        here would re-acquire the non-reentrant `_synth_lock` and deadlock
        (see that method's own docstring) — it is unaffected by this default
        either way. At `wait_seconds <= 0.0` (the bare/Stop-route case), this
        unconditionally nulls `_base17` without waiting or raising, mirroring
        the sibling `unload()` method's stop semantics. Only `design_voice()`'s
        eviction guard opts into the bounded wait, passing
        `_BASE17_CONTENTION_WAIT_S_DEFAULT`/`_POLL_S_DEFAULT` explicitly,
        because that call site's whole purpose is to wait for a
        wedged-looking-but-still-loading base17 rather than race it."""
        if wait_seconds <= 0.0:
            # Bare call (Stop route, or idle eviction): never block, never raise.
            # Unconditionally null the model, matching unload()'s semantics.
            # The early return below skips `_reclaim_host_and_vram()` on
            # purpose — nothing was resident, so there's nothing to reclaim.
            with self._synth_lock:
                if self._base17 is None:
                    return
                self._base17 = None
            _reclaim_host_and_vram()
            return

        # Bounded wait for a callee that passed explicit wait_seconds > 0
        # (currently only design_voice()'s contention guard): wait for the
        # in-flight load to clear, or raise if it doesn't within the budget.
        deadline = time.monotonic() + wait_seconds
        while self._base17_in_flight.busy:
            if time.monotonic() >= deadline:
                raise Base17ContentionTimeoutError(
                    f"Qwen 1.7B-Base has been in flight for over "
                    f"{wait_seconds:.0f}s — refusing to evict it out from "
                    "under an active load. Retry the design shortly."
                )
            time.sleep(poll_seconds)
        with self._synth_lock:
            if self._base17 is None:
                return
            self._base17 = None
        _reclaim_host_and_vram()

    @contextmanager
    def _base17_activity(self):
        """Bracket a 1.7B-Base forward (mint OR 1.7B synth/batch): refresh the
        idle timestamp and hold the in-flight guard so the idle watchdog can't
        free the model mid-forward (issue #1024). Mirrors design_voice's
        `_design_in_flight` bracketing, factored because three sites drive the
        1.7B-Base (mint_variant + synthesize + synthesize_batch). Thread-safe
        (#1917) — see `InFlightCounter`.

        Exit ordering is load-bearing: the re-stamp lives in an INNER
        `finally`, run BEFORE the `claim()` context manager's own `finally`
        decrements the count. `maybe_free_idle_base17` is reached with
        `ttl=0.0` from the admission path, so a decrement that lands before
        the re-stamp opens a window where `.busy` reads False while
        `_base17_last_used` is still the pre-forward value — which reads as
        idle and gets evicted."""
        self._base17_last_used = time.monotonic()
        with self._base17_in_flight.claim():
            try:
                yield
            finally:
                self._base17_last_used = time.monotonic()

    def maybe_free_idle_base17(self, ttl_seconds: float, reason: str = "idle watchdog") -> bool:
        """Free the resident 1.7B-Base model once it's idled past `ttl_seconds`
        since the last load / mint / 1.7B synth. Returns True if it freed. Mirrors
        `maybe_free_idle_design`: rapid back-to-back mints stay warm (no per-mint
        reload — the issue #1024 fragmentation fix), but a quiet pause reclaims
        ~3.4 GB. Cheap no-op when nothing is resident.

        Race-guarded exactly like `maybe_free_idle_design`: the idle test is
        re-validated UNDER `_synth_lock` and skipped while a forward is in flight
        (`_base17_in_flight`), so the watchdog can never null `_base17` out from
        under an active mint or 1.7B generate. Nulls inline (calling
        `unload_base17()` would re-acquire the non-reentrant `_synth_lock` →
        deadlock); the gc/empty_cache reclaim runs after the lock is released."""
        if self._base17 is None or self._base17_in_flight.busy:
            return False
        if time.monotonic() - self._base17_last_used <= ttl_seconds:
            return False
        with self._synth_lock:
            if self._base17 is None or self._base17_in_flight.busy:
                return False
            if time.monotonic() - self._base17_last_used <= ttl_seconds:
                return False
            self._base17 = None
        _reclaim_host_and_vram()
        log.info("Qwen 1.7B-Base unloaded (%s).", reason)
        return True

    @contextmanager
    def _base_activity(self):
        """#6417 — `_base17_activity()` for the 0.6B Base. Enter it BEFORE
        `_ensure_base_loaded()`, so the model can't be freed between the load
        and the forward that uses it."""
        self._base_last_used = time.monotonic()
        with self._base_in_flight.claim():
            try:
                yield
            finally:
                self._base_last_used = time.monotonic()

    def maybe_free_idle_base(self, ttl_seconds: float, reason: str = "idle watchdog") -> bool:
        """#6417 — free the resident 0.6B Base if nothing is using it. Returns
        True if it freed. Also declines while the 1.7B-Base or VoiceDesign is in
        flight, because mint and design use the 0.6B. Same re-check under
        `_synth_lock` as `maybe_free_idle_base17`."""

        def in_use() -> bool:
            return (
                self._base is None
                or self._base_in_flight.busy
                or self._base17_in_flight.busy
                or self._design_in_flight.busy
                or time.monotonic() - self._base_last_used <= ttl_seconds
            )

        if in_use():
            return False
        with self._synth_lock:
            if in_use():
                return False
            self._base = None
            # Cached clone-prompt tensors hold GPU memory, as in `unload()`.
            # A resident 1.7B-Base keeps its own `__1.7b` entries.
            keep17 = self._base17 is not None
            with self._cache_lock:
                for key in list(self._prompt_cache):
                    if not (keep17 and key.endswith("__1.7b")):
                        del self._prompt_cache[key]
        _reclaim_host_and_vram()
        log.info("Qwen 0.6B Base unloaded (%s).", reason)
        return True

    def _icl_instruct_synth(
        self,
        prompt_items: list,
        text: str,
        instruct: str,
        lang: str,
    ) -> "tuple[Any, int]":
        """Synth `text` via the 1.7B-Base raw `model.generate()` bypass.

        Combines a voice-clone ICL prompt (from `prompt_items`, derived from the
        base voice's stored `.pt`) with an instruct clause so the model performs
        `text` in the emotion/style described by `instruct`.  The public
        `qwen_tts` wrapper never wires these two additive branches together, so
        we call `self._base17.model.generate()` directly.

        The call sequence mirrors `modeling_qwen3_tts.py` lines 2085-2089 +
        2246 in qwen-tts-hf 0.1.1.post1 — **pin `qwen-tts-hf==0.1.1.post1`** and
        re-verify the private method signatures before bumping (fs-55 guard test
        `test_qwen_tts_pinned_for_raw_bypass`).

        Requires `_base17` to be loaded before calling (the caller is
        responsible via `_ensure_base17_loaded()`).

        `ref_code=None` on a prompt item skips the ICL trim (the "trim" strips
        the reference audio from the decoded output so only the generation
        remains). When ref_code is a real tensor (GPU path, tested by Task 0's
        instruct_smoke.py), `torch.cat` prepends it so the tokenizer can decode
        it then the trim cuts it back off. The non-GPU unit test passes
        ref_code=None to skip this branch cleanly."""
        import torch  # noqa: PLC0415

        w = self._base17
        m = w.model

        vcp = w._prompt_items_to_voice_clone_prompt(prompt_items)
        input_ids = w._tokenize_texts([w._build_assistant_text(text)])

        rt = getattr(prompt_items[0], "ref_text", None)
        ref_ids = [w._tokenize_texts([w._build_ref_text(rt)])[0]] if rt else [None]

        instruct_ids = w._tokenize_texts([w._build_instruct_text(instruct)])

        gk = w._merge_generate_kwargs()
        # fs-55 emotion tuning: the anchored mint distils the 1.7B instruct synth
        # down to a 0.6B clone, which softens emotion. Raise sampling temperature
        # (main + subtalker acoustic) so the source synth performs the emotion
        # harder before distillation. Tunable via QWEN_INSTRUCT_TEMP /
        # QWEN_INSTRUCT_SUBTALKER_TEMP for on-box intensity calibration.
        import os as _os  # noqa: PLC0415
        gk["temperature"] = float(_os.environ.get("QWEN_INSTRUCT_TEMP", "1.6"))
        gk["subtalker_temperature"] = float(
            _os.environ.get("QWEN_INSTRUCT_SUBTALKER_TEMP", "1.8")
        )
        gk["top_p"] = float(_os.environ.get("QWEN_INSTRUCT_TOP_P", "0.90"))
        # #5578 — cap the decode at a length scaled to the text (see the
        # derivation above `_qwen_max_new_tokens`). Its only caller is the
        # mint's 1.7B emotion-source take (`mint_variant`), which is
        # deliberately capped: an uncapped runaway there would stall and
        # recycle the sidecar, and a truncated take only logs the cap-hit WARN.
        # The mint audition and the audition/clone calls stay uncapped.
        gk["max_new_tokens"] = _qwen_max_new_tokens([text])

        with torch.no_grad():
            codes, _ = m.generate(
                input_ids=input_ids,
                ref_ids=ref_ids,
                instruct_ids=instruct_ids,
                voice_clone_prompt=vcp,
                languages=[lang],
                non_streaming_mode=True,
                **gk,
            )

        # ICL trim: prepend the ref_code tokens so the decoder produces the
        # reference clip before the generation, then cut those samples off —
        # leaving only the instructed generation. Skip when ref_code is None
        # (non-GPU unit test) or when codes is a bare scalar sentinel.
        rcl = vcp.get("ref_code")
        if rcl and rcl[0] is not None and hasattr(codes[0], "shape"):
            cfd = [
                torch.cat([rcl[i].to(c.device), c], dim=0)
                for i, c in enumerate(codes)
            ]
        else:
            cfd = codes

        wavs, sr = m.speech_tokenizer.decode([{"audio_codes": c} for c in cfd])
        wav = wavs[0]

        # Trim the reconstructed reference prefix from the waveform.
        if rcl and rcl[0] is not None and hasattr(cfd[0], "shape"):
            total = max(int(cfd[0].shape[0]), 1)
            ref_len = int(rcl[0].shape[0])
            cut = int(ref_len / total * wav.shape[0])
            wav = wav[cut:]

        # #5578 — WARN when the take ran to the cap (same line as the batch).
        if _qwen_cap_hits([_audio_duration_ms(wav, int(sr))], gk["max_new_tokens"]):
            log.warning(
                "qwen decode cap hit: model=%s items=%d hit=%s max_new_tokens=%d "
                "cap_ms=%.0f text_lens=%s",
                "1.7b", 1, [0], gk["max_new_tokens"],
                gk["max_new_tokens"] * _QWEN_MS_PER_TOKEN, [len(text)],
            )

        return wav, int(sr)

    def _icl_instruct_synth_batch(
        self,
        prompt_items_per_item: "list[list]",
        texts: "list[str]",
        instructs: "list[str]",
        langs: "list[str]",
    ) -> "tuple[list[Any], int]":
        """Batched twin of `_icl_instruct_synth` (fs-57 Task 6): synth N items in
        ONE `model.generate()` raw-bypass forward, each carrying its OWN
        per-item instruct.

        The public `generate_voice_clone` wrapper can't carry an instruct, and a
        single batched forward can't mix the wrapper with the raw bypass — so the
        whole 1.7B-liveInstruct batch runs here (P-C1). The inner
        `model.generate(...)` (qwen-tts-hf 0.1.1.post1, modeling_qwen3_tts.py ~2031)
        natively accepts PARALLEL per-item lists: it iterates `instruct_ids`
        per index, treating a `None` entry as "no instruct for that item". We
        build a HETEROGENEOUS `instruct_ids` list — each item's `instruct` (or
        `NEUTRAL_INSTRUCT` when absent) tokenised via `_build_instruct_text` —
        so a neutral item rides the same single forward as an instructed one,
        never the wrapper.

        Mirrors the single-item helper's ICL trim, but per item: the trim is
        guarded per-item with `hasattr(rc, "to")` (real ref_code is a tensor;
        the non-GPU unit-test fakes pass non-tensor markers / None → trim
        skipped) so it matches `generate_voice_clone`'s per-item demux exactly.

        Requires `_base17` loaded; the CALLER holds `_synth_lock` +
        `_base17_activity()` (the production idiom — same as the single path)."""
        import inspect  # noqa: PLC0415
        import torch  # noqa: PLC0415

        w = self._base17
        m = w.model

        # fs-57 Task 7 (M2): drift guard — verify the raw `generate()` on the
        # inner qwen_tts model still accepts BOTH `instruct_ids` AND
        # `voice_clone_prompt` before we call it.  Pure signature introspection:
        # weight-free, runs on every box.  If a future qwen_tts upgrade drops or
        # renames either param the error here is clear ("generate() missing param
        # 'instruct_ids'") rather than a silent mis-synthesis that looked like it
        # worked but ignored the instruct or used the wrong voice.
        #
        # A function with a VAR_KEYWORD (**kwargs) parameter accepts any keyword
        # argument, so we only flag drift when the explicit named params are absent
        # AND no catch-all **kwargs is present.
        _gen_sig = inspect.signature(m.generate)
        _has_var_kw = any(
            p.kind == inspect.Parameter.VAR_KEYWORD
            for p in _gen_sig.parameters.values()
        )
        if not _has_var_kw:
            _missing = [
                p for p in ("instruct_ids", "voice_clone_prompt")
                if p not in _gen_sig.parameters
            ]
            if _missing:
                raise RuntimeError(
                    f"qwen_tts model.generate() signature drift detected — "
                    f"missing required parameter(s): {_missing}. "
                    f"Upgrade may have renamed or dropped them; "
                    f"update _icl_instruct_synth_batch."
                )

        # Flatten each item's (length-1) prompt-item list into ONE prompt item
        # per text, then merge to a single parallel-list voice_clone_prompt dict
        # — exactly as generate_voice_clone does for a batch.
        flat_items = []
        for pis in prompt_items_per_item:
            pis = pis if isinstance(pis, list) else [pis]
            flat_items.append(pis[0])
        vcp = w._prompt_items_to_voice_clone_prompt(flat_items)

        # Per-item parallel lists for the batched forward.
        input_ids = [
            w._tokenize_texts([w._build_assistant_text(t)])[0] for t in texts
        ]
        ref_ids = []
        for pi in flat_items:
            rt = getattr(pi, "ref_text", None)
            ref_ids.append(
                w._tokenize_texts([w._build_ref_text(rt)])[0] if rt else None
            )
        instruct_ids = [
            w._tokenize_texts([w._build_instruct_text(ins)])[0] for ins in instructs
        ]

        gk = w._merge_generate_kwargs()
        # fs-55 emotion tuning (same knobs as the single path — keep in sync).
        import os as _os  # noqa: PLC0415
        gk["temperature"] = float(_os.environ.get("QWEN_INSTRUCT_TEMP", "1.6"))
        gk["subtalker_temperature"] = float(
            _os.environ.get("QWEN_INSTRUCT_SUBTALKER_TEMP", "1.8")
        )
        gk["top_p"] = float(_os.environ.get("QWEN_INSTRUCT_TOP_P", "0.90"))
        # #5578 — one scalar for the lockstep batch: the max over its items.
        gk["max_new_tokens"] = _qwen_max_new_tokens(texts)

        with torch.no_grad():
            codes, _ = m.generate(
                input_ids=input_ids,
                ref_ids=ref_ids,
                instruct_ids=instruct_ids,
                voice_clone_prompt=vcp,
                languages=list(langs),
                non_streaming_mode=True,
                **gk,
            )

        # Per-item ICL trim — prepend each item's ref_code so the decoder emits
        # the reference clip, then cut it back off. Guarded per item so a None /
        # non-tensor ref_code (unit-test fakes) skips cleanly.
        rcl = vcp.get("ref_code") or [None] * len(codes)
        cfd = []
        for i, c in enumerate(codes):
            rc = rcl[i] if i < len(rcl) else None
            if rc is not None and hasattr(rc, "to") and hasattr(c, "shape"):
                cfd.append(torch.cat([rc.to(c.device), c], dim=0))
            else:
                cfd.append(c)

        wavs, sr = m.speech_tokenizer.decode([{"audio_codes": c} for c in cfd])

        out: list[Any] = []
        for i, wav in enumerate(wavs):
            rc = rcl[i] if i < len(rcl) else None
            if rc is not None and hasattr(rc, "shape") and hasattr(cfd[i], "shape"):
                total = max(int(cfd[i].shape[0]), 1)
                ref_len = int(rc.shape[0])
                cut = int(ref_len / total * wav.shape[0])
                out.append(wav[cut:])
            else:
                out.append(wav)

        return out, int(sr)

    def speaker_distance(
        self,
        wav_a: Any,
        sr_a: int,
        wav_b: Any,
        sr_b: int,
    ) -> float:
        """Cosine distance between two audio clips in speaker-embedding space.

        Resamples both clips to 24 kHz (the sample rate asserted by
        extract_speaker_embedding), extracts embeddings from the resident 0.6B
        Base model, and returns cosine_distance(embed_a, embed_b).

        0.0 means the clips sound like the same speaker; 1.0 means maximally
        different.  Used by the fs-55 identity regression to detect drift
        between the anchored reference and an emotion-variant synthesis.

        Requires the 0.6B Base model to be loaded (`_ensure_base_loaded`)."""
        with self._base_activity():
            self._ensure_base_loaded()
            m = self._base.model
            ea = m.extract_speaker_embedding(audio=_resample24k(wav_a, sr_a), sr=24000)
            eb = m.extract_speaker_embedding(audio=_resample24k(wav_b, sr_b), sr=24000)
            return cosine_distance(ea.detach().cpu().float().numpy(), eb.detach().cpu().float().numpy())

    def _ensure_design_loaded(self, device: Optional[str] = None) -> None:
        # Fast path: already loaded, no lock needed (the assignment below is the
        # only writer and it publishes a fully-built model).
        if self._design is not None:
            return
        # Single-flight the cold load under the shared `_cold_load_lock` so the
        # set-pref + resolve + load are ONE atomic acquisition (task 3,
        # vram-aware-placement plan): a concrete `device` from an admitted
        # reservation overrides the env-derived pref for THIS cold load without a
        # concurrent mint/base cold load on a DIFFERENT admitted card being able to
        # clobber the shared `self._device`/`self._device_pref` between this
        # resolve and `_load_qwen_model`'s read of it (the TOCTOU this fix closes —
        # see the lock's definition). `None` leaves `_device_pref` untouched
        # (flag-off byte-for-byte). Double-checked so the loser of a race returns
        # the winner's model instead of loading a second copy.
        with self._cold_load_lock:
            if self._design is None:
                if device is not None:
                    self._device_pref = device
                self._ensure_device_resolved()
                log.info(
                    "Loading Qwen VoiceDesign model=%s on %s (transient) …",
                    self.VOICEDESIGN_MODEL, self._device,
                )
                self._design = self._load_qwen_model(self.VOICEDESIGN_MODEL)
                self._design_weights_mb = _module_weights_mb(self._design)
                global _QWEN_DESIGN_EVER_LOADED
                _QWEN_DESIGN_EVER_LOADED = True
                log.info("Qwen VoiceDesign loaded.")

    def _voice_paths(self, voice_id: str) -> tuple[str, str]:
        # Filename-safe id. For an already-ASCII voice_id this is the identity
        # (so every voice designed before plan 219 keeps its exact filename — no
        # orphaning). When the sanitisation IS lossy — a non-Latin (e.g.
        # Cyrillic) id, where `re.sub` would flatten every char to `_` and two
        # distinct characters could collide on the same file — append a short
        # stable hash of the ORIGINAL id so the mapping stays injective.
        safe = re.sub(r"[^A-Za-z0-9_.-]", "_", voice_id)
        if safe != voice_id:
            digest = hashlib.sha1(voice_id.encode("utf-8")).hexdigest()[:8]
            safe = f"{safe}-{digest}"
        return (
            os.path.join(self._voices_dir, f"{safe}.pt"),
            os.path.join(self._voices_dir, f"{safe}.json"),
        )

    def _voice_master_wav_path(self, voice_id: str) -> str:
        """Path for a DESIGNED voice's retained reference clip — the SAME
        sanitised-id scheme as `_voice_paths`, keyed with a `__master` suffix
        (mirroring the `__1.7b` derived-prompt cache key) so Node's path
        builder (`qwenVoiceWavPath`) resolves the identical filename:
        `<safe-voice_id>__master.wav`. §2.3 (fs-38 Wave 3b2) — lets a
        DESIGNED voice re-derive a fresh embedding from the same reference
        clip after a base-model upgrade (M-4 review: Node's reader resamples
        this clip to a fixed 24kHz before re-deriving, so the result isn't
        byte-identical to the original design — same clip content, not an
        identical embedding), mirroring the `master.wav` a CLONED voice
        already keeps from its uploaded sample (Wave 3b1)."""
        pt_path, _json_path = self._voice_paths(f"{voice_id}__master")
        return os.path.splitext(pt_path)[0] + ".wav"

    def _evict_17b_prompt(self, voice_id: str) -> None:
        """Drop BOTH the in-memory and on-disk 1.7B-native prompt cache for a
        voice. Called anywhere the base (0.6B) embedding is replaced or evicted
        — design_voice, mint_variant, /qwen/evict-voice — so a stale
        `<voice_id>__1.7b.pt` left over from the previous embedding can never
        be served again (`_load_voice_prompt_17b` reads that file back on a
        cache miss instead of always re-deriving)."""
        cache_key = f"{voice_id}__1.7b"
        with self._cache_lock:
            self._prompt_cache.pop(cache_key, None)
            self._prompt17_base.pop(cache_key, None)
        pt_path, _json_path = self._voice_paths(cache_key)
        try:
            os.remove(pt_path)
        except FileNotFoundError:
            pass
        except OSError as e:
            log.warning("Failed to evict stale 1.7B prompt file %s: %s", pt_path, e)

    def _migrate_legacy_voices(self, legacy_dir: str) -> None:
        """One-time move of designed voices from the legacy __file__-relative
        dir into the configured QWEN_VOICES_DIR (the per-workspace tree).

        Runs only when QWEN_VOICES_DIR relocates the cache AND the legacy dir
        actually holds embeddings AND the target is empty/missing — so it's a
        no-op on the back-compat default and after the first migration.
        Fully defensive: any failure is logged and swallowed (never crashes
        startup), because losing the move just falls back to designing the
        voice again, not to a hard error."""
        try:
            if os.path.abspath(self._voices_dir) == os.path.abspath(legacy_dir):
                return  # unset / default — nothing to relocate.
            legacy_pts = (
                [fn for fn in os.listdir(legacy_dir) if fn.endswith(".pt")]
                if os.path.isdir(legacy_dir)
                else []
            )
            if not legacy_pts:
                return  # legacy dir has no designed voices — nothing to move.
            target_has_voices = os.path.isdir(self._voices_dir) and any(
                fn.endswith(".pt") for fn in os.listdir(self._voices_dir)
            )
            if target_has_voices:
                return  # already migrated (or workspace already populated).
            os.makedirs(self._voices_dir, exist_ok=True)
            moved = 0
            for fn in os.listdir(legacy_dir):
                if fn.endswith(".pt") or fn.endswith(".json"):
                    src = os.path.join(legacy_dir, fn)
                    dst = os.path.join(self._voices_dir, fn)
                    if not os.path.exists(dst):
                        shutil.move(src, dst)
                        moved += 1
            log.info(
                "Migrated %d Qwen voice file(s) from legacy %s to %s.",
                moved, legacy_dir, self._voices_dir,
            )
        except Exception as e:  # pragma: no cover - defensive guard
            log.warning("Qwen voice migration skipped (non-fatal): %s", e)

    def unload(self) -> None:
        """Drop both Qwen models and free VRAM. Idempotent.

        Acquires `_synth_lock` before nulling the models — like `unload_design`,
        and for the same reason. Without it, an `/unload` that lands mid-synth
        nulls `_base` while a clone/synth forward is still running on it; the
        running thread keeps the old model alive past the null, so the
        `gc.collect()`+`empty_cache()` below can't reclaim its VRAM, and the
        next (idempotent) `/load` — seeing `_base is None` — loads a SECOND copy.
        Two copies cross the 8 GB card into the Windows sysmem fallback and the
        GPU thrashes (the 2026-06-01 reload spill). Waiting on the lock lets the
        in-flight forward finish and drop its reference first, so the reload is
        clean. MUST NOT be called while already holding `_synth_lock` (it is a
        non-reentrant threading.Lock) — only the /unload route calls this, and
        it holds no lock."""
        with self._synth_lock:
            had = self._base is not None or self._design is not None
            self._base = None
            self._design = None
            # Drop cached clone-prompt tensors too: they hold GPU memory and
            # would otherwise survive empty_cache() below, defeating the unload.
            with self._cache_lock:
                self._prompt_cache.clear()
        if had:
            # Collect the dropped Base + VoiceDesign reference cycles before
            # reclaiming VRAM — see _reclaim_host_and_vram (2026-05-30 leak).
            _before_reserved = _cuda_vram_mb()[1]
            gc.collect()
            try:
                import torch  # type: ignore

                _empty_torch_cache(torch)
            except Exception:
                pass
            # Log the reserved-VRAM delta so a unload that FAILS to free (an
            # already-spilled/fragmented pool empty_cache can't compact, or a
            # surviving reference) is visible rather than silent — that's the
            # state in which a subsequent /load doubles VRAM. The VRAM watchdog
            # is the backstop: a still-high reserved pool trips its recycle.
            _after_reserved = _cuda_vram_mb()[1]
            if _before_reserved is not None and _after_reserved is not None:
                log.info(
                    "Qwen models unloaded — reserved VRAM %.0f→%.0fMB (freed %.0fMB).",
                    _before_reserved, _after_reserved, _before_reserved - _after_reserved,
                )
            else:
                log.info("Qwen models unloaded.")

    def unload_design(
        self,
        wait_seconds: float = _DESIGN_CONTENTION_WAIT_S_DEFAULT,
        poll_seconds: float = _DESIGN_CONTENTION_POLL_S_DEFAULT,
    ) -> None:
        """Drop only the heavy VoiceDesign model, keeping the resident Base
        synth model loaded. Lock-guarded so it can't null the model out from
        under a concurrent design/synth forward (which holds `_synth_lock` —
        we wait for it). MUST NOT be called while already holding `_synth_lock`:
        it is a non-reentrant threading.Lock. Idempotent.

        #2070 — `synthesize()`/`synthesize_batch()` call this UNCONDITIONALLY
        whenever a design is resident, with no regard for whether that design
        is still rendering: an ordinary synth on another voice used to be able
        to null `_design` mid-`design_voice()`, which then failed loud with
        "VoiceDesign model was unloaded before this design could render" —
        silently killing visible, user-initiated work for a batch job that
        could simply have waited. The eviction-policy call is that the DESIGN
        WINS: this waits (bounded by `wait_seconds`, polling every
        `poll_seconds`) for `_design_in_flight` to clear before evicting,
        rather than nulling it out from under an active forward. The wait is
        bounded, never unbounded — a genuinely wedged design must not hang
        every subsequent render forever — so a design still in flight past
        `wait_seconds` raises `DesignContentionTimeoutError` instead."""
        deadline = time.monotonic() + wait_seconds
        while self._design_in_flight.busy:
            if time.monotonic() >= deadline:
                raise DesignContentionTimeoutError(
                    f"Qwen VoiceDesign has been in flight for over "
                    f"{wait_seconds:.0f}s — refusing to evict it out from "
                    "under an active design. Retry the synth shortly."
                )
            time.sleep(poll_seconds)
        with self._synth_lock:
            if self._design is None:
                return
            self._design = None
        # The VoiceDesign 1.7B is the heaviest transient model and this fires on
        # the first generation after a design session — collect its cycles
        # before freeing VRAM or the ~3.4 GB host copy lingers (the dominant
        # contributor to the 2026-05-30 54 GB leak: ~15 design cycles × 3.4 GB).
        gc.collect()
        try:
            import torch  # type: ignore

            _empty_torch_cache(torch)
        except Exception:
            pass
        log.info("Qwen VoiceDesign unloaded (Base stays resident).")

    def maybe_free_idle_design(self, ttl_seconds: float) -> bool:
        """Free the transient VoiceDesign model when it's been idle longer than
        `ttl_seconds` since the last design. Returns True if it freed. Driven by
        the startup watchdog: rapid back-to-back designs keep it warm (no
        per-design reload — the user's explicit preference), but a quiet pause
        reclaims ~4–5 GB. Cheap no-op when nothing is resident.

        The idle test is re-validated UNDER `_synth_lock` and skipped entirely
        while a design is in flight (`_design_in_flight`), so the watchdog can
        never free `_design` out from under an active design — the plan-161
        race. Nulls `_design` inline rather than calling `unload_design()`
        (which re-acquires the non-reentrant `_synth_lock` → deadlock); the
        gc/empty_cache reclaim runs after the lock is released."""
        # Cheap, lock-free fast-outs first (no model, or recently used).
        if self._design is None or self._design_in_flight.busy:
            return False
        if time.monotonic() - self._design_last_used <= ttl_seconds:
            return False
        # Re-validate under the lock: design_voice refreshes `_design_last_used`
        # and runs its forward while holding `_synth_lock`, so a check that still
        # finds it idle here cannot be mid-forward.
        with self._synth_lock:
            if self._design is None or self._design_in_flight.busy:
                return False
            if time.monotonic() - self._design_last_used <= ttl_seconds:
                return False
            self._design = None
        # Mirror unload_design()'s reclaim: collect the dropped VoiceDesign
        # reference cycles before freeing VRAM (the 2026-05-30 host leak).
        gc.collect()
        try:
            import torch  # type: ignore

            _empty_torch_cache(torch)
        except Exception:
            pass
        log.info("Qwen VoiceDesign unloaded (Base stays resident).")
        return True

    def list_voices(self) -> list[str]:
        """Designed voice ids = the .json manifests under voices/qwen/."""
        try:
            names = [
                fn[:-5]
                for fn in os.listdir(self._voices_dir)
                if fn.endswith(".json")
            ]
            return sorted(names)
        except FileNotFoundError:
            return []

    def design_voice(
        self, voice_id: str, instruct: str, language: Optional[str],
        calibration_text: Optional[str], voice_uuid: Optional[str] = None,
        report_progress: Optional[Callable[[str], None]] = None,
        mint_method: Optional[str] = None,
        fallback_for: Optional[dict] = None,
        device: Optional[str] = None,
    ) -> SynthResult:
        """Design + cache a reusable bespoke voice from a persona `instruct`.
        Returns an audition preview (the calibration line spoken in the new
        voice) so the UI can play it back before the user commits."""
        import torch  # type: ignore

        lang = (language or self.DEFAULT_LANGUAGE).strip() or self.DEFAULT_LANGUAGE
        # The reference clip + clone prompt only need a few seconds of
        # phonetically rich audio to fix the voice's timbre — the persona
        # (`instruct`) defines the identity; the words are just a carrier. So
        # voice the SHORT CALIBRATION_TEXT here, never the caller's evidence
        # quote (up to 320 chars). The reference is generated on the heavy 1.7B
        # VoiceDesign model, and voicing a long quote there at design-RTF ~10 is
        # what pushed cold designs past the 120s server budget. fs-41/fs-50
        # (seam 5) — in the voice's OWN language, not a hardcoded English line.
        ref_text = self._calibration_text(lang)
        # The audition preview speaks the caller's own calibration line, so the
        # UI plays back the character's actual words AND the MP3 the design
        # route caches matches the "Play 12s" player's cache key (the server
        # keys it on this exact text). Falls back to CALIBRATION_TEXT when the
        # caller sent nothing.
        audition_text = (calibration_text or self.CALIBRATION_TEXT).strip() or self.CALIBRATION_TEXT

        # Mark the design model active up front AND register an in-flight design
        # so the idle watchdog can't free the VoiceDesign model out from under
        # it. The timestamp alone is a TOCTOU (the watchdog can read a stale value
        # and free in the gap before the _synth_lock forward); `_design_in_flight`
        # + the re-ensure under the lock below close that race. Released in
        # `claim()`'s own finally so a failure can't leave the guard stuck.
        # Re-stamped on the way out in an INNER finally, BEFORE the claim's
        # own decrement runs (#1917) — see CoquiEngine.synthesize for why
        # the ordering matters.
        self._design_last_used = time.monotonic()
        with self._design_in_flight.claim():
            try:
                # Phase timer (mirrors the synth path's load_ms/gen_ms). `t0` brackets
                # the whole operation so the structured timing line below can split a
                # slow design into its phases — see that log.info for the field map.
                t0 = time.perf_counter()
                def _phase(name: str) -> None:
                    if report_progress is not None:
                        try:
                            report_progress(name)
                        except Exception:  # best-effort: never fail a design on progress
                            pass
                # Resident-VRAM exclusion (root fix): a VoiceDesign forward and a
                # Kokoro synth must not co-reside on the 8 GB card. Take the arbiter
                # (waits for any in-flight Kokoro synth to drain, blocks new ones),
                # then evict residents to make headroom. Kokoro reloads on the next
                # synth (~1s); when no generation ran it isn't resident, so its
                # eviction is a no-op.
                _kokoro_pre = ENGINES.get("kokoro")
                if isinstance(_kokoro_pre, KokoroEngine) and _kokoro_pre._kokoro is not None:
                    _phase("freeing-vram")

                # The 1.7B-Base (~3.4 GB) and the 1.7B VoiceDesign (~3.4-5 GB)
                # can't co-reside on an 8 GB card. A bulk "Design full cast" run
                # interleaves variant mints (which leave _base17 resident) with
                # base designs; evict the lingering 1.7B-Base before the
                # VoiceDesign load — symmetric with the synth path's
                # unload_design() (synthesize/synthesize_batch) and the Kokoro
                # evict above. design_voice never uses _base17, so this is safe;
                # the idle watchdog would reclaim it eventually, but not within
                # the seconds-long bulk-loop gap (→ the per-voice recycle storm).
                #
                # #2070 review R5 — deliberately OUTSIDE the _VD_KOKORO.design()
                # block below, not inside it. Since #2070, unload_base17() can wait
                # up to ~150s for an in-flight base17 load to clear (the design-wins
                # policy). `_VD_KOKORO.design()` sets `_design_active` for its ENTIRE
                # span, and `kokoro_synth()` blocks while that's set — so a wait
                # held inside that block would stall EVERY Kokoro synth for up to
                # 150s during exactly the bulk "Design full cast" run this eviction
                # exists to support. Evicting here keeps any such wait off the
                # arbiter (and the design-active flag) entirely; the only real
                # ordering requirement — evict-before-load — still holds, since the
                # VoiceDesign load happens later in this same function, still inside
                # the block below.
                #
                # #2752 — the widened guard (below) includes
                # `_base17_in_flight.busy`: `_base17` stays `None` for the ENTIRE
                # duration of a mint/synth load, so an in-flight-but-unassigned
                # load was previously invisible here (the #1156 OOM shape) —
                # `design_voice()` proceeded straight into the VoiceDesign load
                # with both models resident. `unload_base17()` now waits
                # (bounded) for that load to clear before evicting, same
                # "design wins" direction as `unload_design()`.
                #
                # #2790 — the evict-through-load sequence now holds
                # `_DEVICE_LEDGER.card_lock()` to prevent a concurrent
                # `mint_variant()` call from loading base17 in the gap between the
                # eviction check and the VoiceDesign load. `mint_variant()` already
                # holds this lock while loading base17 (see line ~7011), so both
                # paths serialize their check-residency->evict->load sequences on
                # the same per-card mutex. The lock holds only through model load
                # (not GPU forwards), to close the race: evict base17 → load
                # VoiceDesign → (release card_lock) → GPU forwards. A concurrent
                # mint_variant() can reload base17 after VoiceDesign load finishes,
                # since VoiceDesign is then resident and doesn't compete for VRAM
                # with base17 (VoiceDesign is freed after design completes).
                # card_lock and _VD_KOKORO.design() do NOT nest congruently — one
                # is not simply "outside" the other. card_lock is acquired BEFORE
                # design() opens (it must cover the base17 eviction, which per the
                # #2070 R5 note above has to stay outside design()) and is released
                # PARTWAY THROUGH design()'s span (once model load finishes, so the
                # GPU forwards run lock-free). The two spans therefore overlap
                # without either containing the other, which is why both are driven
                # manually below rather than as two stacked `with` blocks.
                # The acquire is bounded (not unbounded) to prevent indefinite hangs
                # if a concurrent mint_variant() holds the lock for an extended period.
                card_lock = _DEVICE_LEDGER.card_lock(_qwen_configured_card_idx())
                if not card_lock.acquire(timeout=_BASE17_CONTENTION_WAIT_S_DEFAULT):
                    raise Base17ContentionTimeoutError(
                        f"Could not acquire per-card lock for Qwen design — a concurrent "
                        f"base17 load/mint or another design's model load has held it for over "
                        f"{_BASE17_CONTENTION_WAIT_S_DEFAULT:.0f}s. Retry the design shortly."
                    )
                # Manually manage _VD_KOKORO.design() and card_lock so their lifetimes can
                # overlap without nesting congruently: card_lock must be held from acquire
                # through model load (not GPU forwards, #2790), while _VD_KOKORO.design()
                # must span model load through GPU forwards (not the base17 eviction wait,
                # #2070 review R5) — the two release points don't coincide with either
                # `with` block's natural exit, so both are entered/exited manually with an
                # explicit `card_lock_released` flag guarding against double-release/no-release
                # on every raise path (eviction, design-context entry, model load, forwards).
                card_lock_released = False
                try:
                    if self._base17 is not None or self._base17_in_flight.busy:
                        log.info("Evicting resident/in-flight Qwen 1.7B-Base to free VRAM for VoiceDesign load.")
                        # Bounded wait, not the 0.0 default — this call's whole
                        # point is to wait out a still-loading base17 rather
                        # than race it (see unload_base17's docstring for why
                        # 0.0 is right everywhere else). Deliberately OUTSIDE
                        # _VD_KOKORO.design() (#2070 review R5) — this wait can
                        # run up to _BASE17_CONTENTION_WAIT_S_DEFAULT and holding
                        # it inside the arbiter would stall every Kokoro synth
                        # for that long during exactly the bulk "Design full
                        # cast" run this eviction exists to support. It can also
                        # RAISE (Base17ContentionTimeoutError) — the outer
                        # `finally` below is what keeps that from leaking
                        # card_lock (#2809 review pass 2).
                        self.unload_base17(
                            wait_seconds=_BASE17_CONTENTION_WAIT_S_DEFAULT,
                            poll_seconds=_BASE17_CONTENTION_POLL_S_DEFAULT,
                        )

                    # Enter design context AFTER eviction completes.
                    # #2070 review R5 — deliberately OUTSIDE the eviction wait,
                    # not inside it. Manually manage context so design() outlives
                    # card_lock release: card_lock is released AFTER model load
                    # (inner finally), design() remains active through GPU forwards
                    # (outer finally).
                    design_context = _VD_KOKORO.design()
                    design_context.__enter__()
                    try:
                        _kokoro_eng = ENGINES.get("kokoro")
                        if isinstance(_kokoro_eng, KokoroEngine) and _kokoro_eng._kokoro is not None:
                            log.info("Evicting resident Kokoro to free VRAM for VoiceDesign load.")
                            _kokoro_eng.unload()
                        _phase("loading-model")
                        # Capacity-aware placement (task 3, vram-aware-placement plan):
                        # a concrete `device` from an admitted reservation overrides the
                        # env-derived pref for this design. `device` is threaded straight
                        # into each ensure call so the set-pref + resolve + load are ONE
                        # atomic acquisition under that model's own load lock — a
                        # concurrent design/mint admitted to a DIFFERENT card can't clobber
                        # `_device_pref` in the gap between set and resolve (the TOCTOU
                        # this closes). The design load runs first and sets `_device_pref`,
                        # so the base load inherits the same card; passing it here too is
                        # belt-and-suspenders for the warm-design / cold-base case. `None`
                        # leaves `_device_pref` untouched (flag-off byte-for-byte).
                        try:
                            self._ensure_design_loaded(device=device)
                            self._ensure_base_loaded(device=device)
                        finally:
                            # Release card_lock once model load is done — GPU forwards
                            # below run with the lock released (#2790: a concurrent
                            # mint_variant() can reload base17 once VoiceDesign is
                            # resident, since the two don't compete for VRAM) but still
                            # inside _VD_KOKORO.design() (#2809: Kokoro stays excluded
                            # for the full design span, including the forwards).
                            # Flag set BEFORE the release, not after: if
                            # `release()` itself raised, the lock is already
                            # unlocked (that is the only way it raises), so the
                            # outer `finally` must NOT try again — a second
                            # release would raise "release unlocked lock" and
                            # mask the original error.
                            card_lock_released = True
                            card_lock.release()

                        # Phase boundary: model load above holds card_lock; GPU forwards below
                        # release it but remain inside _VD_KOKORO.design(). `load_ms` isolates
                        # the cold-start cost (the transient 1.7B VoiceDesign load the operator
                        # suspects) from the design forward itself. Card lock release above allows
                        # concurrent base17 load/mint from mint_variant(), since VoiceDesign resident
                        # doesn't compete with base17 (design frees VoiceDesign after completion).
                        load_ms = (time.perf_counter() - t0) * 1000.0
                        # Serialise the GPU forwards against any concurrent synth/design — see
                        # `_synth_lock` in __init__ (the Base model isn't thread-safe).
                        with self._synth_lock:
                            # Capture UNDER the lock instead of silently re-ensuring
                            # (#2021 — extends #1975's AUDITION-forward pattern to
                            # this, the heaviest forward in the process:
                            # `_ensure_design_loaded()` pulls the ~4-5 GB VoiceDesign
                            # model, the longest possible Stop-blocking pull in
                            # QwenEngine. Every in-place nuller of `_design`/`_base`
                            # (the idle watchdog, a concurrent /synthesize's
                            # unload_design, a full /unload) holds `_synth_lock`, so
                            # a model ensured before we took the lock may have been
                            # freed in the gap — raise loud instead of silently
                            # absorbing that race with an in-lock re-pull that would
                            # itself hold `_synth_lock` for the whole cold load.
                            design = self._design
                            if design is None:
                                # #2070 fixed the ordinary-synth race this used to
                                # cover: `unload_design()` now waits (bounded) on
                                # `_design_in_flight` before nulling `_design`, and
                                # THIS call is what holds it busy, so a concurrent
                                # /synthesize's unload_design can no longer land
                                # here mid-design. What remains is a genuinely
                                # explicit action — a full /unload landing in the
                                # gap between `_ensure_design_loaded()` above and
                                # this lock acquire — which deliberately is NOT
                                # gated by the design-wins policy (an explicit
                                # Stop must still be able to free the model). Raise
                                # loud rather than silently absorbing that race
                                # with an in-lock re-pull that would itself hold
                                # `_synth_lock` for the whole cold load.
                                raise RuntimeError(
                                    "Qwen VoiceDesign model was unloaded before "
                                    "this design could render — reload it and "
                                    "retry."
                                )
                            base = self._base
                            if base is None:
                                raise RuntimeError(
                                    "Qwen Base model was unloaded before this "
                                    "design could render — reload it and retry."
                                )
                            # 1. design a reference clip from the persona instruction.
                            _phase("designing")
                            _t = time.perf_counter()
                            ref_wavs, ref_sr = design.generate_voice_design(
                                text=ref_text, language=lang, instruct=instruct
                            )
                            design_fwd_ms = (time.perf_counter() - _t) * 1000.0
                            ref_audio = ref_wavs[0]

                            # 2. distil into a reusable clone prompt on the Base model.
                            _phase("distilling")
                            _t = time.perf_counter()
                            prompt = base.create_voice_clone_prompt(
                                ref_audio=(ref_audio, ref_sr), ref_text=ref_text
                            )
                            distil_ms = (time.perf_counter() - _t) * 1000.0
                    finally:
                        # Pass the in-flight exception through rather than
                        # (None, None, None) — the CM must see it to run any
                        # exception-aware cleanup (#2809 review pass 2).
                        # `sys.exc_info()` can in principle report a STALE outer
                        # exception on the success path (if a caller invoked us
                        # from inside an `except:` block), but that is both
                        # unreachable here — every caller arrives via
                        # `asyncio.to_thread` on a fresh stack — and harmless if
                        # it were: `design()` is a @contextmanager whose cleanup
                        # is a plain `finally`, so a thrown-in exception still
                        # clears the refcount and re-propagates as the same
                        # object, which `__exit__` returns False for rather than
                        # raising. Left as-is deliberately; a `try/except` here
                        # would be error handling for an impossible scenario.
                        design_context.__exit__(*sys.exc_info())
                finally:
                    # Belt-and-suspenders: card_lock is normally released above,
                    # inside design(), once model load completes. This only fires
                    # if we never got that far — unload_base17(),
                    # design_context.__enter__(), or the resident-Kokoro
                    # _kokoro_eng.unload() raised — so card_lock would
                    # otherwise leak for the process lifetime (card_lock
                    # instances are cached per card index and never recreated,
                    # so a leak wedges every later design AND mint on that card
                    # until the sidecar restarts).
                    if not card_lock_released:
                        card_lock.release()

                # 3. cache prompt + manifest to disk (workspace-shared, keyed by voiceId).
                os.makedirs(self._voices_dir, exist_ok=True)
                pt_path, json_path = self._voice_paths(voice_id)
                _atomic_torch_save(torch, prompt, pt_path)
                import json as _json

                with open(json_path, "w", encoding="utf-8") as fh:
                    _json.dump(
                        {
                            "voiceId": voice_id,
                            "voiceUuid": voice_uuid,
                            "instruct": instruct,
                            "language": lang,
                            "refText": ref_text,
                            "baseModel": self.BASE_MODEL,
                            "designModel": self.VOICEDESIGN_MODEL,
                            **({"mintMethod": mint_method} if mint_method else {}),
                            **({"fallbackFor": fallback_for} if fallback_for else {}),
                        },
                        fh,
                        ensure_ascii=False,
                        indent=2,
                    )

                # 3b. retain the reference clip as WAV (§2.3, fs-38 Wave 3b2) — lets
                # this DESIGNED voice re-derive a fresh embedding from the same
                # clip after a base-model upgrade (not byte-identical — Node's
                # reader resamples it to a fixed 24kHz first), the way a CLONED
                # voice already can from its retained `master.wav` (Wave 3b1).
                # Strictly additive: the HTTP
                # response, the audition PCM, and the `.pt`/`.json` above are
                # already complete by this point, so a failure here must never
                # break voice design — it's a future re-derivation aid, not part
                # of the design contract. Log-and-continue, not propagate.
                try:
                    _atomic_wav_save(
                        _float_audio_to_int16_le(ref_audio),
                        int(ref_sr),
                        self._voice_master_wav_path(voice_id),
                    )
                except Exception:
                    log.warning(
                        "Failed to persist reference clip for voice '%s' — "
                        "continuing (design itself is unaffected).",
                        voice_id, exc_info=True,
                    )

                log.info("Designed + cached Qwen voice '%s' (instruct=%r).", voice_id, instruct[:80])

                # Evict any stale in-memory entry so a RE-designed voice can't keep
                # serving the previous embedding — the next synth reloads the fresh
                # .pt we just wrote. (We don't warm it here: the audition preview
                # below uses `prompt` directly, and the first real synth's single
                # disk load is negligible.) Also evict the derived 1.7B-native
                # prompt (in-memory AND on-disk) — it was derived from the OLD
                # embedding and must be re-derived from this new one.
                with self._cache_lock:
                    self._prompt_cache.pop(voice_id, None)
                self._evict_17b_prompt(voice_id)

                # 4. audition preview — speak the caller's calibration line in the new
                #    voice (the full evidence quote, NOT the short reference text).
                # The silent degenerate-load OUTPUT guard (#1593) is intentionally NOT
                # applied to this audition forward: it's a cast-review preview the
                # operator hears live (not shipped chapter audio), and a degenerate
                # preview is re-run by clicking re-audition — no silent bad ship.
                _phase("rendering")
                _t = time.perf_counter()
                # Re-ensure BEFORE the lock (plan 273 T7/T8, #1975): `_ensure_base_loaded`
                # can run a full cold load (unbounded — a real weights pull), and
                # `/unload` also takes `_synth_lock`, so doing that pull INSIDE the lock
                # would hold a Stop off for its whole duration. Capture the model under
                # the lock and raise loud if a concurrent /unload won the narrow gap
                # between this ensure and the acquire below.
                self._ensure_base_loaded()
                with self._synth_lock:
                    base = self._base
                    if base is None:
                        raise RuntimeError(
                            "Qwen Base model was unloaded before the design audition "
                            "could render — reload it and retry."
                        )
                    wavs, sr = base.generate_voice_clone(
                        text=[audition_text], language=[lang], voice_clone_prompt=prompt
                    )
                audition_ms = (time.perf_counter() - _t) * 1000.0
                # Structured timing line, mirroring the synth path. Field map:
                #   load_ms        Kokoro-evict + (cold) 1.7B VoiceDesign / 0.6B load
                #   design_fwd_ms  the 1.7B VoiceDesign reference-clip forward
                #   distil_ms      0.6B clone-prompt distil from the reference clip
                #   audition_ms    0.6B audition-preview synth of the calibration line
                # A single grep over this line tells us where a slow design spends its
                # time, with no guesswork.
                total_ms = (time.perf_counter() - t0) * 1000.0
                log.info(
                    "qwen voice design: voice=%s lang=%s load_ms=%.0f design_fwd_ms=%.0f "
                    "distil_ms=%.0f audition_ms=%.0f total_ms=%.0f",
                    voice_id, lang, load_ms, design_fwd_ms, distil_ms, audition_ms, total_ms,
                )
            finally:
                self._design_last_used = time.monotonic()
            return SynthResult(pcm=_float_audio_to_int16_le(wavs[0]), sample_rate=int(sr))

    def clone_voice(
        self, voice_id: str, ref_audio: Any, ref_sr: int, ref_text: str,
        audition_text: Optional[str], language: Optional[str] = None,
        voice_uuid: Optional[str] = None, device: Optional[str] = None,
    ) -> SynthResult:
        """Distil a CALLER-supplied reference clip into a reusable clone prompt
        (0.6B Base only — no VoiceDesign model) and return an audition preview.
        Mirrors design_voice's clip->.pt block but with a real clip + real
        transcript instead of a synthetic VoiceDesign reference."""
        import torch  # type: ignore

        lang = (language or self.DEFAULT_LANGUAGE).strip() or self.DEFAULT_LANGUAGE
        audition = (audition_text or ref_text or self.CALIBRATION_TEXT).strip() or self.CALIBRATION_TEXT

        # Re-ensure BEFORE the lock (#2021, mirrors design_voice/mint_variant):
        # `_ensure_base_loaded` can run a full cold load (unbounded — a real
        # weights pull), and `/unload` also takes `_synth_lock`, so doing that
        # pull INSIDE the lock would hold a Stop off for its whole duration.
        # The raise-vs-silent-reload split across these #2021/#2022 sites does
        # NOT track "has a `withTtsRetry` net" — that net only exists on the
        # Node side for synthesize()/synthesize_batch()
        # (server/src/tts/synthesise-chapter.ts), yet design_voice's design-
        # and audition-forward and mint_variant's 1.7B anchoring forward all
        # raise despite having none either. The real discriminator is whether
        # the site already had a pre-ensure BEFORE #2021: sites that did
        # (design_voice's two forwards, mint_variant's 1.7B forward) keep
        # raising on a losing race; sites that never had one — clone_voice
        # here, and mint_variant's distil/audition phases below — keep the
        # old "reload and proceed" shape. Keep it here too: the in-lock
        # re-ensure below is a cheap no-op on the (overwhelming) common path
        # and only pays the cold-reload cost in the rare gap.
        with self._base_activity():
            self._ensure_base_loaded(device=device)
            with self._synth_lock:
                self._ensure_base_loaded(device=device)
                # 1. distil the caller's clip into a reusable clone prompt.
                prompt = self._base.create_voice_clone_prompt(
                    ref_audio=(ref_audio, ref_sr), ref_text=ref_text
                )
                # 2. cache prompt + manifest to disk (workspace-shared, keyed by voiceId).
                os.makedirs(self._voices_dir, exist_ok=True)
                pt_path, json_path = self._voice_paths(voice_id)
                _atomic_torch_save(torch, prompt, pt_path)
                import json as _json
                with open(json_path, "w", encoding="utf-8") as fh:
                    _json.dump(
                        {
                            "voiceId": voice_id,
                            "voiceUuid": voice_uuid,
                            "refText": ref_text,
                            "language": lang,
                            "baseModel": self.BASE_MODEL,
                            "designModel": None,
                            "clone": True,
                        },
                        fh, ensure_ascii=False, indent=2,
                    )
                # 3. audition preview — speak the audition line in the cloned voice.
                wavs, sr = self._base.generate_voice_clone(
                    text=[audition], language=[lang], voice_clone_prompt=prompt
                )
        # Warm the in-memory cache + drop any stale 1.7B-native prompt, OUTSIDE
        # the synth lock (mirrors design_voice's post-lock cache handling).
        sig = _pt_file_sig(self._voice_paths(voice_id)[0])
        with self._cache_lock:
            self._prompt_cache[voice_id] = (prompt, lang)
            if sig is not None:
                self._prompt_cache_sig[voice_id] = sig
        self._evict_17b_prompt(voice_id)
        log.info("Cloned + cached Qwen voice '%s' from caller clip.", voice_id)
        return SynthResult(pcm=_float_audio_to_int16_le(wavs[0]), sample_rate=int(sr))

    def mint_variant(
        self,
        base_voice_id: str,
        variant_voice_id: str,
        emotion_instruct: str,
        language: Optional[str],
        calibration_text: Optional[str],
        voice_uuid: Optional[str] = None,
        report_progress: Optional[Callable[[str], None]] = None,
        device: Optional[str] = None,
    ) -> "SynthResult":
        """Mint an emotion variant anchored to `base_voice_id`'s identity.

        Decodes the base `.pt`'s `ref_code` through the 1.7B-Base model,
        re-derives an ICL prompt (preserving the base speaker identity), applies
        `emotion_instruct` via instruct-synth, then distils the result to a new
        0.6B clone prompt saved as `variant_voice_id`.

        Raises `VoiceNotDesignedError` if the base `.pt` is absent — design
        the base voice first via `design_voice`.

        The audition preview speaks `calibration_text` (or `CALIBRATION_TEXT`)
        in the new variant voice."""
        import torch  # type: ignore

        lang = (language or self.DEFAULT_LANGUAGE).strip() or self.DEFAULT_LANGUAGE
        # fs-41/fs-50 (seam 5) — language-aware ref_text (see design_voice).
        ref_text = self._calibration_text(lang)
        audition_text = (calibration_text or self.CALIBRATION_TEXT).strip() or self.CALIBRATION_TEXT

        base_pt, _base_json = self._voice_paths(base_voice_id)
        if not os.path.isfile(base_pt):
            # Absolute path omitted from the message (it may reach the client
            # body) — mirrors _load_voice_prompt's raise below.
            raise VoiceNotDesignedError(
                f"base voice '{base_voice_id}' not designed (no cached embedding)."
            )
        base_prompt, _b, _ = self._load_voice_prompt(base_voice_id)
        base_items = base_prompt if isinstance(base_prompt, list) else [base_prompt]
        base_item = base_items[0]

        # --- 1.7B phase: decode ref_code from base identity → ICL re-derive ---
        # Evict Kokoro before the 1.7B load (mirrors design_voice lines ~1704-1708).
        # Keep the 1.7B-Base WARM across back-to-back mints (issue #1024): the old
        # per-mint `unload_base17()` here reloaded the ~3.4 GB model on EVERY mint,
        # which fragmented the Windows CUDA allocator's reserved pool and OOM'd a
        # full-library re-mint after ~20-60 mints (empty_cache, which the unload
        # already ran, frees blocks but can't compact a fragmented pool).
        # `_base17_activity()` refreshes the idle timestamp + guards the in-flight
        # window; the idle watchdog frees the model once a mint batch goes quiet
        # (QWEN_BASE17_IDLE_TTL). The 0.6B distil phase below no longer races a
        # resident 1.7B for VRAM only because the watchdog reclaims it on idle —
        # during a mint the two are co-resident (validated on the 8 GB box).
        def _phase(name: str) -> None:
            if report_progress is not None:
                try:
                    report_progress(name)
                except Exception:  # best-effort: never fail a design on progress
                    pass
        t0 = time.perf_counter()
        _kok_pre = ENGINES.get("kokoro")
        if isinstance(_kok_pre, KokoroEngine) and _kok_pre._kokoro is not None:
            _phase("freeing-vram")
        # The 1.7B VoiceDesign model (used by design_voice) and this 1.7B-Base
        # can't co-reside on an 8 GB card. A bulk "Design full cast" run
        # designs a base (leaving _design resident) then mints its variants
        # here — evict the lingering VoiceDesign before the 1.7B-Base load,
        # mirroring the synth path's unload_design(). mint_variant never uses
        # _design, so this is safe. Without it the two heavy 1.7B models stack
        # and trip the VRAM recycle ceiling once per voice (the OOM sawtooth).
        #
        # #2070 review R5 — deliberately OUTSIDE the card_lock/base17_activity/
        # Kokoro-design-arbiter block below, not inside it. Since #2070,
        # unload_design() can wait up to ~150s for an in-flight design to
        # clear (the design-wins policy). `_VD_KOKORO.design()` sets
        # `_design_active` for its ENTIRE span, and `kokoro_synth()` blocks
        # while that's set — so a wait held inside that block would stall
        # EVERY Kokoro synth for up to 150s during exactly the bulk
        # "Design full cast" run this eviction exists to support. Evicting
        # here keeps any such wait off the arbiter (and the card lock)
        # entirely; the only real ordering requirement — evict-before-load —
        # still holds, since the 1.7B-Base load happens later in this same
        # function, still inside the block below.
        #
        # #2678 — Tradeoff: the widened guard (below) includes `_design_in_flight.busy`,
        # so if mint_variant arrives while VoiceDesign is in flight, `unload_design()` waits
        # (bounded by 150s) for the design to finish (the full design_voice() call, not just
        # the model load) before evicting. This undoes the "kept warm across a cast-review
        # session" behavior in favor of preventing render stalls during heavyweight design runs.
        if self._design is not None or self._design_in_flight.busy:
            log.info("Evicting resident Qwen VoiceDesign to free VRAM for 1.7B-Base mint.")
            self.unload_design()
        with _DEVICE_LEDGER.card_lock(_qwen_configured_card_idx()), self._base17_activity(), _VD_KOKORO.design():
            kok = ENGINES.get("kokoro")
            if kok is not None and hasattr(kok, "unload"):
                kok.unload()
            _phase("loading-model")
            # Capacity-aware placement (task 3, vram-aware-placement plan):
            # mirrors design_voice — a concrete `device` from an admitted
            # reservation overrides the env-derived pref for this mint. `device`
            # is threaded into `_ensure_base17_for_mint`, which forwards it to
            # `_ensure_base17_loaded` where set-pref + resolve + load are ONE
            # atomic acquisition under the shared `_cold_load_lock` — so a
            # concurrent design/mint/base cold load admitted to a DIFFERENT card
            # can't clobber the shared `self._device` between this resolve and
            # `_load_qwen_model`'s read of it (the TOCTOU this closes). `None`
            # leaves `_device_pref` untouched (flag-off byte-for-byte).
            self._ensure_base17_for_mint(device=device)
            # Phase boundary: Kokoro-evict + (cold) 1.7B-Base load above.
            load_ms = (time.perf_counter() - t0) * 1000.0
            with self._synth_lock:
                # Capture UNDER the lock instead of silently re-ensuring (#2021,
                # #2022 — matches design_voice's audition-forward / #1975
                # pattern): a concurrent `/unload {model:'1.7b'}` winning the
                # narrow gap between the pre-ensure above and this acquire must
                # raise the typed error below, not a bare AttributeError from
                # dereferencing `self._base17` directly (#2022).
                base17 = self._base17
                if base17 is None:
                    raise RuntimeError(
                        "Qwen 1.7B-Base model was unloaded before this mint's "
                        "anchoring forward started — reload it and retry."
                    )
                rc = base_item.ref_code
                # Move onto the card the resident 1.7B is ACTUALLY on, read off
                # the wrapper itself (published atomically with the model at load
                # — the same value it feeds its own `input_ids.to(...)`). NOT the
                # shared engine-wide `self._device`, which a concurrent
                # design/mint admitted to another card can clobber in the
                # unlocked gap between load and this forward (#1730 gap 1).
                rc = rc.to(base17.device) if hasattr(rc, "to") else rc
                _t = time.perf_counter()
                _phase("anchoring")
                ref_wavs, ref_sr = base17.model.speech_tokenizer.decode(
                    [{"audio_codes": rc}]
                )
                icl = base17.create_voice_clone_prompt(
                    ref_audio=(ref_wavs[0], ref_sr), ref_text=ref_text
                )
                icl = icl if isinstance(icl, list) else [icl]
                icl_ms = (time.perf_counter() - _t) * 1000.0
                _t = time.perf_counter()
                _phase("performing")
                emo_wav, emo_sr = self._icl_instruct_synth(icl, ref_text, emotion_instruct, lang)
                instruct_ms = (time.perf_counter() - _t) * 1000.0

        # --- 0.6B phase: distil the emotion clip into a variant clone prompt ---
        _phase("distilling")
        _t = time.perf_counter()
        # Re-ensure BEFORE the lock (#2021 — same rationale as clone_voice):
        # the split here isn't "has a `withTtsRetry` net" (mint_variant has
        # none on the Node side, same as clone_voice) — it's whether THIS
        # site already had a pre-ensure before #2021. This distil phase (and
        # the audition phase ~40 lines below) never did, so both keep "reload
        # and proceed" (silent in-lock re-ensure) rather than raise-on-race,
        # while still moving the common-case cold load out from under
        # `_synth_lock`. Note the consequence within this one call: the 1.7B
        # anchoring forward above (around line 5931) already had a pre-ensure
        # and so RAISES on a losing race, while this distil phase and the
        # audition phase below silently reload on the same shape of race —
        # one `mint_variant` call runs two different policies back to back;
        # don't be surprised by it.
        with self._base_activity():
            self._ensure_base_loaded()
            with self._synth_lock:
                self._ensure_base_loaded()
                prompt = self._base.create_voice_clone_prompt(
                    ref_audio=(emo_wav, emo_sr), ref_text=ref_text
                )
        distil_ms = (time.perf_counter() - _t) * 1000.0
        os.makedirs(self._voices_dir, exist_ok=True)
        pt_path, json_path = self._voice_paths(variant_voice_id)
        torch.save(prompt, pt_path)
        import json as _json

        with open(json_path, "w", encoding="utf-8") as fh:
            _json.dump(
                {
                    "voiceId": variant_voice_id,
                    "voiceUuid": voice_uuid,
                    "instruct": emotion_instruct,
                    "language": lang,
                    "refText": ref_text,
                    "baseModel": self.BASE_MODEL,
                    "designModel": self.BASE17_MODEL,
                    "anchoredTo": base_voice_id,
                    "mintMethod": "anchored-icl-instruct",
                },
                fh,
                ensure_ascii=False,
                indent=2,
            )
        log.info(
            "Minted anchored variant '%s' from base '%s' (instruct=%r).",
            variant_voice_id, base_voice_id, emotion_instruct[:80],
        )
        with self._cache_lock:
            self._prompt_cache.pop(variant_voice_id, None)
        self._evict_17b_prompt(variant_voice_id)

        # audition preview — speak the calibration line in the new variant voice.
        # As in design_voice, the degenerate-load OUTPUT guard (#1593) is
        # intentionally NOT applied to this preview forward (live cast-review, not
        # shipped audio; re-run by re-auditioning).
        _phase("rendering")
        _t = time.perf_counter()
        # Re-ensure BEFORE the lock (#2021 — same rationale as the distil
        # phase above): reload-and-proceed, not raise-on-race.
        with self._base_activity():
            self._ensure_base_loaded()
            with self._synth_lock:
                self._ensure_base_loaded()
                wavs, sr = self._base.generate_voice_clone(
                    text=[audition_text], language=[lang], voice_clone_prompt=prompt
                )
        audition_ms = (time.perf_counter() - _t) * 1000.0
        # Structured timing line, mirroring design_voice. Field map:
        #   load_ms      Kokoro-evict + (cold) 1.7B-Base load
        #   icl_ms       ref_code decode + ICL clone-prompt re-derive (1.7B)
        #   instruct_ms  the 1.7B instruct-synth of the emotion clip (the big one)
        #   distil_ms    0.6B clone-prompt distil from the emotion clip
        #   audition_ms  0.6B audition-preview synth
        total_ms = (time.perf_counter() - t0) * 1000.0
        log.info(
            "qwen mint variant: voice=%s base=%s lang=%s load_ms=%.0f icl_ms=%.0f "
            "instruct_ms=%.0f distil_ms=%.0f audition_ms=%.0f total_ms=%.0f",
            variant_voice_id, base_voice_id, lang, load_ms, icl_ms, instruct_ms,
            distil_ms, audition_ms, total_ms,
        )
        return SynthResult(pcm=_float_audio_to_int16_le(wavs[0]), sample_rate=int(sr))

    def _read_voice_language(self, voice: str) -> str:
        """Read just the `language` field from a designed voice's JSON
        manifest, without touching its (potentially large) .pt embedding.
        Falls back to DEFAULT_LANGUAGE if the manifest is absent/unreadable —
        same fallback `_load_voice_prompt` uses, kept as a single source of
        truth so the two never drift."""
        _pt_path, json_path = self._voice_paths(voice)
        lang = self.DEFAULT_LANGUAGE
        if os.path.isfile(json_path):
            try:
                import json as _json

                with open(json_path, encoding="utf-8") as fh:
                    lang = _json.load(fh).get("language", lang) or lang
            except Exception:
                pass
        return lang

    def _load_voice_prompt(self, voice: str) -> tuple[Any, str, bool]:
        """Return (clone_prompt, language, cache_hit) for a designed voice.

        Reads <voiceId>.pt + <voiceId>.json off disk only on a cache MISS;
        a hit skips both. Shared by synthesize + synthesize_batch so the
        single- and batched-synth paths can never drift on prompt loading or
        language resolution. Fails fast (no catalog fallback) if the voice
        hasn't been designed. The cache lock is released across the
        torch.load so a slow disk read can't block other threads' lookups —
        a concurrent double-miss just loads twice (benign, same content).

        #4040 — a hit also requires the .pt on disk to be the file the entry
        was read from (`_pt_file_sig`: one stat per call), so a replaced .pt is
        reloaded and a deleted one fails as undesigned. The stat is taken
        BEFORE the load, so a file swapped between the two is recorded against
        the older signature and reloaded on the next call."""
        import torch  # type: ignore

        pt_path, _json_path = self._voice_paths(voice)
        sig = _pt_file_sig(pt_path)
        with self._cache_lock:
            cached = self._prompt_cache.get(voice)
            fresh = sig is not None and self._prompt_cache_sig.get(voice) == sig
        if cached is not None and fresh:
            prompt, lang = cached
            return prompt, lang, True

        if sig is None or not os.path.isfile(pt_path):
            # Typed so the /synthesize route can map it to a clear 409 instead
            # of the opaque 500 (#1063). The absolute path is omitted from the
            # message (it may reach the client body) — the voice id is enough to
            # act on; the disk location stays in the server-side log.
            raise VoiceNotDesignedError(
                f"Qwen voice '{voice}' has not been designed yet (no cached "
                "embedding). Design it first via POST /qwen/design-voice."
            )
        lang = self._read_voice_language(voice)
        try:
            prompt = _load_qwen_voice_pt(torch, pt_path)
        except Exception as e:
            _raise_voice_load_failed(voice, e)
        with self._cache_lock:
            self._prompt_cache[voice] = (prompt, lang)
            self._prompt_cache_sig[voice] = sig
        return prompt, lang, False

    def _load_voice_prompt_17b(self, voice: str) -> tuple[Any, str, bool]:
        """Return (clone_prompt_17b, language, cache_hit) for a designed voice,
        using the 1.7B-Base model's native prompt format.

        Cache key is `<voice>__1.7b` — stored as `<voice>__1.7b.pt` alongside
        the standard 0.6B prompt.  On a cache MISS the 0.6B prompt's `ref_code`
        is decoded through the 1.7B-Base's speech_tokenizer, re-derived as a
        1.7B-native clone prompt via `create_voice_clone_prompt`, and saved so
        subsequent calls are cache hits.

        Requires `_base17` to already be loaded before calling (the caller is
        responsible via `_ensure_base17_loaded()`); raises a typed
        `RuntimeError` (#2022) rather than an `AttributeError` if a concurrent
        `/unload` won the gap between that ensure and this call.

        Language is inherited from the base voice's manifest — the same language
        used for the 0.6B path.

        #4040 — the derived prompt is only ever served while it was derived
        from the CURRENT base .pt, whether or not an evict ran: the base's
        sha256 is recorded with it (in memory, and inside the saved
        `__1.7b.pt`), and a mismatch re-derives. In memory the base's file sig
        is checked first (one stat), so the hash is re-read only when the base
        file moved. Content, not file id, because the series mint copies the
        family to a new key and a copied matching pair must stay a hit. Both
        are taken BEFORE the derive, so a base swapped mid-derive is recorded
        against the older content and re-derived on the next call."""
        import torch  # type: ignore

        cache_key = f"{voice}__1.7b"
        base_pt, _base_json = self._voice_paths(voice)
        base_sig = _pt_file_sig(base_pt)
        with self._cache_lock:
            cached = self._prompt_cache.get(cache_key)
            record = self._prompt17_base.get(cache_key)
        base_sha: Optional[str] = None
        if cached is not None and record is not None and base_sig is not None:
            if record[0] == base_sig:
                prompt, lang = cached
                return prompt, lang, True
            base_sha = _file_sha256(base_pt)
            if base_sha is not None and base_sha == record[1]:
                with self._cache_lock:
                    self._prompt17_base[cache_key] = (base_sig, base_sha)
                prompt, lang = cached
                return prompt, lang, True
        if base_sha is None and base_sig is not None:
            base_sha = _file_sha256(base_pt)

        pt_path, _json_path = self._voice_paths(cache_key)

        # A prior process may already have derived and persisted this voice's
        # 1.7B-native prompt (e.g. before a sidecar restart wiped the
        # in-memory cache) — load it instead of re-deriving, which is an
        # expensive GPU decode + create_voice_clone_prompt call (side-11:
        # every restart was forcing full re-derivation for every voice
        # touched again, regardless of an existing on-disk .pt). Reported as
        # a MISS (like the sibling 0.6B disk-load path below) — it's a real
        # disk read with non-trivial load_ms, not a warm in-memory hit. Only
        # needs `lang` here — read cheaply straight from the base voice's JSON
        # manifest rather than via _load_voice_prompt, which would also
        # torch.load the full 0.6B .pt just to throw it away; that full load
        # is only needed below, on the actual re-derivation path. #4040 — only
        # a file recording the current base's sha256 is reused; a stale one
        # (its evict failed) or a pre-#4040 one falls through to re-derive.
        if base_sha is not None and os.path.isfile(pt_path):
            try:
                saved = _load_qwen_voice_pt(torch, pt_path)
            except FileNotFoundError:
                # Evicted (redesign / mint-variant / /qwen/evict-voice, all of
                # which call _evict_17b_prompt) between the isfile check above
                # and this load — fall through and re-derive instead of
                # surfacing a benign race as a synth failure.
                pass
            except Exception as e:
                # #6423 — a corrupt derived file is a bad cache, not a bad
                # voice: re-derive it from the base .pt, as if it were absent.
                if _is_environment_failure(e):
                    raise
                log.warning(
                    "1.7B prompt for voice '%s' could not be loaded; re-deriving.",
                    voice,
                    exc_info=e,
                )
            else:
                if (
                    isinstance(saved, dict)
                    and saved.get("format") == _PROMPT17_FORMAT
                    and saved.get("base_sha256") == base_sha
                ):
                    prompt = saved["prompt"]
                    lang = self._read_voice_language(voice)
                    with self._cache_lock:
                        self._prompt_cache[cache_key] = (prompt, lang)
                        self._prompt17_base[cache_key] = (base_sig, base_sha)
                    return prompt, lang, False
                log.info(
                    "1.7B prompt for voice '%s' was not derived from its current base; re-deriving.",
                    voice,
                )

        # Cache MISS (in-memory AND on-disk) — load the base (0.6B) prompt to
        # get ref_code + language for the re-derivation below.
        base_items, lang, _ = self._load_voice_prompt(voice)
        base_items = base_items if isinstance(base_items, list) else [base_items]
        base_item = base_items[0]

        # Capture `_base17` into a local and guard it (#2022): the docstring's
        # "requires _base17 already loaded" contract is enforced by the
        # CALLER's `_ensure_base17_loaded()`, but this method runs OUTSIDE
        # `_synth_lock` (synthesize()'s 1.7B path, synthesize_batch()'s 1.7B
        # loop), so a concurrent `/unload {model:'1.7b'}` can land in the
        # unguarded window between that ensure and this call and null
        # `_base17` first. Without this guard the derefs below raised a bare
        # "'NoneType' object has no attribute 'device'" instead of the same
        # typed, actionable `RuntimeError` #1975 established elsewhere.
        base17 = self._base17
        if base17 is None:
            # Generic "render", not "batch render": this method is shared by
            # synthesize()'s single-utterance 1.7B path AND
            # synthesize_batch()'s 1.7B loop.
            raise RuntimeError(
                "Qwen 1.7B-Base model was unloaded before this render "
                "could derive the voice prompt — reload it and retry."
            )
        # Decode ref_code through the 1.7B speech_tokenizer to get a waveform,
        # then re-derive a 1.7B-native clone prompt (mirrors mint_variant ~1831-1836).
        # Move onto the resident 1.7B's OWN card (read off the wrapper, immune to
        # a concurrent clobber of the shared `self._device` — #1730 gap 1; see
        # mint_variant's matching forward for the full rationale).
        rc = base_item.ref_code
        rc = rc.to(base17.device) if hasattr(rc, "to") else rc
        ref_wavs, ref_sr = base17.model.speech_tokenizer.decode(
            [{"audio_codes": rc}]
        )
        prompt = base17.create_voice_clone_prompt(
            ref_audio=(ref_wavs[0], ref_sr), ref_text=base_item.ref_text
        )

        # Persist to disk so re-runs and restarts skip the derivation step.
        # Written to an exclusively-owned temp file (tempfile.mkstemp — atomic,
        # OS-guaranteed unique even across threads of the SAME process, unlike
        # a pid-based name: concurrent cold-cache synths for the same voice run
        # as separate threads via asyncio.to_thread, not separate processes, so
        # os.getpid() alone would collide) then atomically replaced into place
        # — a concurrent _load_voice_prompt_17b call for the same cold-cache
        # voice (e.g. two sibling chapters rendering at once) can then only
        # ever see pt_path fully-written or not-yet-existing, never torn.
        os.makedirs(self._voices_dir, exist_ok=True)
        tmp_fd, tmp_path = tempfile.mkstemp(
            dir=self._voices_dir, prefix=f"{os.path.basename(pt_path)}.", suffix=".tmp"
        )
        os.close(tmp_fd)  # mkstemp only needed to atomically allocate the unique name
        try:
            torch.save(
                {"format": _PROMPT17_FORMAT, "base_sha256": base_sha, "prompt": prompt},
                tmp_path,
            )
            os.replace(tmp_path, pt_path)
        except BaseException:
            try:
                os.remove(tmp_path)
            except OSError:
                pass
            raise
        with self._cache_lock:
            self._prompt_cache[cache_key] = (prompt, lang)
            if base_sig is not None and base_sha is not None:
                self._prompt17_base[cache_key] = (base_sig, base_sha)
        log.info("Derived 1.7B-native prompt for voice '%s' (saved %s).", voice, pt_path)
        return prompt, lang, False

    def _guarded_base_synth(
        self,
        base_attr: str,
        ensure_loaded: Callable[[], None],
        model_name: str,
        text: str,
        lang: str,
        prompt: Any,
    ) -> tuple[Any, Any, float, float]:
        """Run a single-utterance Base forward with the output-degeneracy guard.

        Wraps `generate_voice_clone` so the SILENT #1558 degenerate-load — a
        forward that returns near-empty audio for substantial text (see
        `_qwen_synth_is_degenerate`) — is caught rather than shipped: on detection,
        drop and RELOAD the Base model in-process and retry ONCE; if it is STILL
        degenerate, escalate to the SAME supervised code-44 self-recycle the
        persistent meta fault uses and raise, so this request fails loud instead of
        shipping a broken/near-silent sentence.

        `base_attr` is the model member name (``'_base'`` / ``'_base17'``),
        `ensure_loaded` its `_ensure_*_loaded` method, `model_name` the HF id used
        in the recycle log. Re-ensures the model BEFORE `_synth_lock` is taken
        (plan 273 T8) — `ensure_loaded` can run a full cold load (unbounded: a
        real weights pull), and `/unload` also takes `_synth_lock`, so doing that
        pull INSIDE the lock would hold a Stop off for its whole duration. Each
        attempt still gets its own re-ensure; only the LOCK's span moved. The
        degeneracy-guard's own retry-reload below (drop under the lock, then
        reclaim + `ensure_loaded()` OUTSIDE it) was already compliant and is
        untouched. Returns `(audio, sr, gen_ms, audio_ms)` for the caller's perf
        log + result assembly."""
        cap = _qwen_max_new_tokens([text])  # #5578 — once per call, same on retry
        for attempt in range(1, _QWEN_DEGEN_SYNTH_ATTEMPTS + 1):
            gen_start = time.perf_counter()
            # Re-ensure BEFORE the lock: an idle-evict/unload can free the
            # model in the gap since the last check (the caller's own
            # pre-ensure, or the previous attempt's forward), so one ensured
            # earlier can be gone by now. No-op on the warm path.
            ensure_loaded()
            with self._synth_lock:
                model = getattr(self, base_attr)
                if model is None:
                    # An explicit unload() (or, in principle, an idle-evict)
                    # can still win the narrow gap between the re-ensure
                    # above and this acquire — the only window left once the
                    # cold load itself is out of the lock. Loud and typed.
                    # #2022: friendly name, not the raw attribute — every
                    # OTHER typed message in this engine says "Qwen Base" /
                    # "Qwen 1.7B-Base"; this one used to leak `_base` verbatim
                    # ("Qwen _base model…"), the one outlier.
                    friendly = {"_base": "Base", "_base17": "1.7B-Base"}.get(base_attr, base_attr)
                    raise RuntimeError(
                        f"Qwen {friendly} model was unloaded before this "
                        "render started — reload it and retry."
                    )
                wavs, sr = model.generate_voice_clone(
                    text=[text], language=[lang], voice_clone_prompt=prompt,
                    max_new_tokens=cap,
                )
            gen_ms = (time.perf_counter() - gen_start) * 1000.0
            audio = wavs[0]
            audio_ms = _audio_duration_ms(audio, int(sr))
            # #5578 — WARN when the take ran to the cap (same line as the batch).
            if _qwen_cap_hits([audio_ms], cap):
                log.warning(
                    "qwen decode cap hit: model=%s items=%d hit=%s max_new_tokens=%d "
                    "cap_ms=%.0f text_lens=%s",
                    model_name, 1, [0], cap, cap * _QWEN_MS_PER_TOKEN, [len(text)],
                )
            # Guard disabled OR output healthy → return the forward's result as-is
            # (disabled short-circuits on the first pass — behaviour identical to
            # the pre-guard single forward).
            if not _QWEN_DEGEN_GUARD_ENABLED or not _qwen_synth_is_degenerate(text, audio_ms):
                return audio, sr, gen_ms, audio_ms

            if attempt < _QWEN_DEGEN_SYNTH_ATTEMPTS:
                log.warning(
                    "qwen synth degenerate (attempt %d/%d): model=%s text_len=%d "
                    "audio_ms=%.0f — near-empty audio (silent meta-load variant); "
                    "reloading Base model in-process and retrying once.",
                    attempt, _QWEN_DEGEN_SYNTH_ATTEMPTS, model_name, len(text), audio_ms,
                )
                # Drop the degenerate model under `_synth_lock` (mirrors unload():
                # a concurrent forward must not see a half-freed model), reclaim its
                # VRAM, then the next `ensure_loaded()` cold-loads a fresh copy.
                with self._synth_lock:
                    setattr(self, base_attr, None)
                _reclaim_host_and_vram()
                ensure_loaded()
                continue

            # Persistent across the reload+retry — behave as the persistent meta
            # fault does: schedule the single code-44 recycle a fresh process is
            # known to clear (classified/logged identically), then fail this request
            # loud rather than shipping the near-empty audio.
            log.warning(
                "qwen synth STILL degenerate after an in-process Base reload: "
                "model=%s text_len=%d audio_ms=%.0f — escalating to the supervised "
                "self-recycle (code %d) so a fresh process clears it.",
                model_name, len(text), audio_ms, _MODEL_LOAD_FAULT_EXIT_CODE,
            )
            _schedule_model_load_fault_restart(
                model_name,
                f"Base synth emitted near-empty audio ({audio_ms:.0f}ms for "
                f"{len(text)} chars) that an in-process reload+retry did not clear",
            )
            raise RuntimeError(
                f"Qwen Base synth degenerate (near-empty audio: {audio_ms:.0f}ms "
                f"for {len(text)} chars) persisted across an in-process reload+"
                "retry; scheduled a supervised recycle so a fresh process clears it."
            )
        # Unreachable (the final attempt always returns or raises above); present so
        # a static analyzer sees a definite return on every path.
        raise AssertionError("unreachable: degeneracy loop exited without returning")

    def synthesize(
        self, model: str, voice: str, text: str, language: Optional[str] = None,
        device: Optional[str] = None,
    ) -> SynthResult:
        """`voice` is a designed voiceId. Loads its cached clone prompt and
        reuses it — identical identity across the book. Fails fast (no
        catalog fallback) if the voice hasn't been designed.

        When `model` is ``'1.7b'`` the synthesis runs through the resident
        1.7B-Base model with a lazily derived native prompt (cached as
        ``<voice>__1.7b.pt``).  The 0.6B path is used for all other model
        values."""
        # Leaving design mode: a real synth means generation/sampling, not
        # designing — free the heavy VoiceDesign model so it can't squeeze
        # generation VRAM. Auditions inside design_voice use _base directly
        # (not synthesize), so the design→refine loop stays warm. Also handles
        # the case where design_voice() is in flight: `unload_design()` waits
        # (bounded by 150s) for `_design_in_flight` to clear (the full
        # design_voice() call, not just the model load) before evicting. This
        # tradeoff costs warm-reuse across a cast-review session for any render
        # arriving mid-design, but it keeps render from starving during
        # heavyweight audition runs (#2678). No-op once freed.
        # Must precede any _synth_lock acquire (unload_design takes that
        # lock; it is non-reentrant).
        if self._design is not None or self._design_in_flight.busy:
            self.unload_design()

        if model == "1.7b":
            # ── 1.7B-Base path (fs-55 Quality tier) ──────────────────────────
            # Ensure the 1.7B-Base model is resident before deriving the prompt.
            # `_base17_activity()` keeps it warm across the book's batches and
            # stops the idle watchdog freeing it mid-generate (issue #1024).
            with self._base17_activity():
                self._ensure_base17_loaded(device=device)
                load_start = time.perf_counter()
                prompt, lang, cache_hit = self._load_voice_prompt_17b(voice)
                # #1951 — the caller's language WINS over the manifest's when
                # supplied. See the 0.6B path below for the full rationale.
                lang = language or lang
                load_ms = (time.perf_counter() - load_start) * 1000.0

                # Guarded forward (re-ensures BEFORE `_synth_lock` is taken, each
                # attempt; serialises the forward itself under the lock; reloads+
                # retries once, then self-recycles, on a silent degenerate-load).
                audio, sr, gen_ms, audio_ms = self._guarded_base_synth(
                    "_base17", self._ensure_base17_loaded, self.BASE17_MODEL,
                    text, lang, prompt,
                )

            log.info(
                "qwen synth (1.7b): voice=%s text_len=%d cache=%s load_ms=%.1f "
                "gen_ms=%.0f audio_ms=%.0f rtf=%.2f",
                voice, len(text), "hit" if cache_hit else "miss", load_ms,
                gen_ms, audio_ms, (gen_ms / audio_ms if audio_ms > 0 else 0.0),
            )
            return SynthResult(
                pcm=_float_audio_to_int16_le(_apply_emotion_gain(audio, voice)),
                sample_rate=int(sr),
                cap_hit=bool(_qwen_cap_hits([audio_ms], _qwen_max_new_tokens([text]))),
            )

        # ── 0.6B-Base path (default) ──────────────────────────────────────────
        # Resolve the voice prompt first so an undesigned voice still fails
        # fast WITHOUT paying the (heavy) Base-model load.
        load_start = time.perf_counter()
        prompt, lang, cache_hit = self._load_voice_prompt(voice)
        # #1951 — the caller's language WINS over the voice manifest's when one
        # is supplied; the manifest stays the FALLBACK. This argument was
        # accepted and silently ignored before, which is why a cloned voice
        # (whose manifest always says "English", its derive never having sent
        # X-Language) rendered every book in every language as English.
        #
        # The sidecar deliberately does NOT decide what a clone is: Node holds
        # the authoritative `hasClonedProvenance` answer and signals it purely
        # by WHETHER it sends this field. Absent → manifest language → today's
        # behaviour byte-for-byte, which is what keeps designed voices
        # unchanged. Never default to English here.
        lang = language or lang
        load_ms = (time.perf_counter() - load_start) * 1000.0

        with self._base_activity():
            self._ensure_base_loaded(device=device)
            # Guarded forward (re-ensures BEFORE `_synth_lock` is taken, each attempt;
            # serialises the forward itself under the lock; reloads and retries once,
            # then self-recycles, on a silent degenerate-load).
            audio, sr, gen_ms, audio_ms = self._guarded_base_synth(
                "_base", self._ensure_base_loaded, self.BASE_MODEL, text, lang, prompt,
            )
        log.info(
            "qwen synth: voice=%s text_len=%d cache=%s load_ms=%.1f "
            "gen_ms=%.0f audio_ms=%.0f rtf=%.2f",
            voice, len(text), "hit" if cache_hit else "miss", load_ms,
            gen_ms, audio_ms, (gen_ms / audio_ms if audio_ms > 0 else 0.0),
        )
        return SynthResult(
            pcm=_float_audio_to_int16_le(_apply_emotion_gain(audio, voice)),
            sample_rate=int(sr),
            cap_hit=bool(_qwen_cap_hits([audio_ms], _qwen_max_new_tokens([text]))),
        )

    def synthesize_batch(
        self, model: str, items: list[dict], live_instruct: bool = False, device: Optional[str] = None
    ) -> SynthBatchResult:
        """TRUE batching (plan 112): synth N sentences in ONE batched forward.

        Each item is `{voice, text}` (plus an optional `instruct` on the 1.7B
        live-instruct path, and an optional `language` that OVERRIDES that
        item's manifest language — #1951). We load every item's cached clone
        prompt + manifest language and pass parallel lists to a single
        `generate_voice_clone(text=[…], language=[…], voice_clone_prompt=[…])`
        call, so the model runs one batched forward per decode step instead of
        N separate ones. Two properties make this safe where plan 70d's
        fold-into-one-string was not:
          - each item keeps its OWN prompt → a batch may MIX voices (narrator +
            dialogue) with no cross-bleed;
          - each sentence is an INDEPENDENT sequence (not concatenated text) →
            no shared decode context, so no mid-chunk voice drift.

        A batch must be SINGLE-MODEL: the Node partition (synthesise-chapter.ts)
        ensures 1.7B and 0.6B groups never share a batch (the prompt tensor
        shapes differ between models; mixing would cause a dim mismatch inside
        generate_voice_clone).

        Fails fast (RuntimeError naming the item index) if any voice hasn't
        been designed — the whole batch fails and the caller retries / fails
        the chapter exactly as a single call would.

        fs-57 Task 6 — `live_instruct` (1.7B ONLY): when True, EVERY item runs
        the raw `model.generate()` instruct bypass in one batched forward
        (`_icl_instruct_synth_batch`) — each item's `instruct` (or
        `NEUTRAL_INSTRUCT` when absent) carried in a heterogeneous per-item
        `instruct_ids` list. Path selection is BATCH-level, not per item (P-C1):
        a single forward can't mix the `generate_voice_clone` wrapper with the
        raw bypass, so the flag — not "any item has an instruct" — keeps the
        whole 1.7B tier on one path. `live_instruct=False` (default) keeps the
        existing wrapper path and ignores `instruct`. The 0.6B branch ignores
        `live_instruct` entirely (no live instruct on 0.6B)."""
        # NOTE (#1593): the silent degenerate-load OUTPUT guard that `synthesize`
        # applies via `_guarded_base_synth` is INTENTIONALLY NOT wired here yet — a
        # batch retry needs a full-batch re-run and the 1.7B live-instruct bypass
        # (`_icl_instruct_synth_batch`) doesn't route through `generate_voice_clone`,
        # so a uniform batch guard is materially more complex. Deferred to a
        # follow-up; the single-synth path is guarded.
        # See synthesize(): a real batch synth means generation, so free the
        # transient VoiceDesign model first. Like synthesize(), also handles
        # design_voice() in flight: `unload_design()` waits (bounded by 150s)
        # for `_design_in_flight` to clear (the full design_voice() call, not
        # just the model load) before evicting (trading warm-reuse for
        # generation isolation #2678). No-op once freed. Before any _synth_lock
        # acquire — the lock is non-reentrant.
        if self._design is not None or self._design_in_flight.busy:
            self.unload_design()
        if not items:
            raise RuntimeError("synthesize_batch called with no items.")

        load_start = time.perf_counter()
        texts: list[str] = []
        langs: list[str] = []
        prompts: list[Any] = []

        if model == "1.7b":
            # ── 1.7B-Base batch path (fs-56 Quality tier) ────────────────────
            # Ensure the 1.7B-Base model is resident before deriving any prompt.
            # Prompt derivation must happen BEFORE the _synth_lock so we don't
            # hold the synth lock during potentially slow prompt loading.
            # `_base17_activity()` keeps it warm across the book's batches and
            # stops the idle watchdog freeing it mid-generate (issue #1024).
            # Per-item prompt LISTS (kept un-flattened) so the live-instruct
            # bypass can build heterogeneous per-item instruct_ids; the wrapper
            # path flattens them just like 0.6B.
            prompt_lists: list[Any] = []
            instructs: list[str] = []
            with self._base17_activity():
                self._ensure_base17_loaded(device=device)
                for i, item in enumerate(items):
                    voice = item.get("voice")
                    text = item.get("text")
                    if not isinstance(voice, str) or not voice:
                        raise RuntimeError(f"batch item {i}: `voice` is required.")
                    if not isinstance(text, str) or not text.strip():
                        raise RuntimeError(f"batch item {i}: `text` is required.")
                    try:
                        prompt, lang, _cache_hit = self._load_voice_prompt_17b(voice)
                    except VoiceLoadFailedError:
                        raise  # #6423 — the route needs the type and `.voice`
                    except VoiceNotDesignedError as e:
                        raise VoiceLoadFailedError(voice) from e
                    except RuntimeError as e:
                        raise RuntimeError(f"batch item {i} (voice={voice!r}): {e}") from e
                    texts.append(text)
                    # #1951 — PER-ITEM language override (see the 0.6B loop
                    # below for the full rationale). Per-item, not per-batch:
                    # a batch may MIX voices, so one batch can hold a cloned
                    # character's line (takes the book's language) beside a
                    # designed narrator's (keeps its manifest language).
                    langs.append(item.get("language") or lang)
                    prompt_lists.append(prompt if isinstance(prompt, list) else [prompt])
                    # Flatten per-voice prompt-item list (same rationale as the 0.6B
                    # path below; see comment there for the list-of-lists danger).
                    prompts.extend(prompt if isinstance(prompt, list) else [prompt])
                    # Per-item instruct for the live-instruct path. A neutral item
                    # (no instruct) rides NEUTRAL_INSTRUCT through the SAME bypass —
                    # never the wrapper (P-C1). Ignored when live_instruct=False.
                    raw = item.get("instruct")
                    instructs.append(raw if isinstance(raw, str) and raw else NEUTRAL_INSTRUCT)
                load_ms = (time.perf_counter() - load_start) * 1000.0

                gen_start = time.perf_counter()
                # #5578 — the live_instruct bypass computes the same value itself.
                cap = _qwen_max_new_tokens(texts)
                # Re-ensure BEFORE the lock (plan 273 T7/T8, #1975) — same rationale
                # as synthesize(): `_ensure_base17_loaded` can run a full cold load
                # (unbounded — a real weights pull), and `unload_base17()` also
                # takes `_synth_lock`, so doing that pull INSIDE the lock would hold
                # a Stop off for its whole duration. NOTE: this is the MAIN
                # chapter-render path and does not route through
                # `_guarded_base_synth`'s retry wrapper (see the NOTE #1593
                # comment above), so a raise here fails the WHOLE batch, not
                # one sentence — still the right fix; the alternative is the
                # defect.
                self._ensure_base17_loaded()
                with self._synth_lock:
                    base17 = self._base17
                    if base17 is None:
                        raise RuntimeError(
                            "Qwen 1.7B-Base model was unloaded before this batch "
                            "render started — reload it and retry."
                        )
                    # #5874 — start line first, so a batch a recycle kills is named.
                    _log_batch_synth_start(model, items, texts, langs)
                    # #5578 — "before" is read here, inside the lock and past the
                    # lazy model load / prompt derivation, so the climb is the
                    # forward's own, not the weights'.
                    _vram_before = _cuda_vram_mb()
                    # #5874 — in-forward peak sampler; see the 0.6B branch.
                    _sampler = _VramPeakSampler()
                    _sampler.start()
                    try:
                        try:
                            with _codec_compiled_for_batch(base17):
                                if live_instruct:
                                    # P-C1: EVERY item runs the raw instruct bypass in ONE
                                    # batched forward — heterogeneous per-item instruct_ids.
                                    wavs, sr = self._icl_instruct_synth_batch(
                                        prompt_lists, texts, instructs, langs
                                    )
                                else:
                                    wavs, sr = base17.generate_voice_clone(
                                        text=texts, language=langs, voice_clone_prompt=prompts,
                                        max_new_tokens=cap,
                                    )
                        except Exception as e:
                            _log_batch_synth_failed(
                                model, items, texts, langs, load_ms, gen_start,
                                _vram_before, _sampler.stop(), e
                            )
                            raise
                        # "after" is read here, still inside the lock, so a batch
                        # waiting on it cannot land its forward in this one's window.
                        _vram_after = _cuda_vram_mb()
                        _peak = _sampler.stop()
                    finally:
                        _sampler.stop()  # idempotent; covers BaseException and every other exit
                gen_ms = (time.perf_counter() - gen_start) * 1000.0
        else:
            # ── 0.6B-Base batch path (default) ───────────────────────────────
            for i, item in enumerate(items):
                voice = item.get("voice")
                text = item.get("text")
                if not isinstance(voice, str) or not voice:
                    raise RuntimeError(f"batch item {i}: `voice` is required.")
                if not isinstance(text, str) or not text.strip():
                    raise RuntimeError(f"batch item {i}: `text` is required.")
                try:
                    prompt, lang, _cache_hit = self._load_voice_prompt(voice)
                except VoiceLoadFailedError:
                    raise  # #6423 — the route needs the type and `.voice`
                except VoiceNotDesignedError as e:
                    raise VoiceLoadFailedError(voice) from e
                except RuntimeError as e:
                    raise RuntimeError(f"batch item {i} (voice={voice!r}): {e}") from e
                texts.append(text)
                # #1951 — PER-ITEM language override: the caller's `language`
                # wins over this voice's manifest language, which stays the
                # FALLBACK for items that omit it.
                #
                # THIS is the path that matters for a book. Qwen chapter
                # SENTENCES batch through here (QWEN_BATCH_SIZE defaults to 32, 4 on a Mac);
                # the only single /synthesize in a chapter is the title beat. A
                # fix applied to `synthesize` alone would ship a German title
                # over an entirely English book.
                #
                # Per-item rather than per-call because a batch may MIX voices
                # (see this method's docstring): a cloned character's line must
                # take the book's language while a designed narrator's line in
                # the SAME batch keeps its manifest language. A batch-level
                # field could not express that.
                #
                # The sidecar never learns what a clone is — Node decides that
                # (`hasClonedProvenance`) and signals it purely by whether the
                # field is present. Absent → manifest language → byte-identical
                # to today.
                langs.append(item.get("language") or lang)
                # A designed voice's cached prompt is a LIST of VoiceClonePromptItem
                # (qwen_tts create_voice_clone_prompt's return shape), normally
                # length 1. generate_voice_clone wants a FLAT prompt-item list with
                # one item per text — it does `[it.ref_code for it in items]`
                # internally. Appending the per-voice list verbatim builds a
                # list-of-LISTS, so `it` is a list → "'list' object has no attribute
                # 'ref_code'". Flatten so prompt item i lines up with text i. (The
                # single /synthesize path passes the whole length-1 list for its one
                # text, which is why it never tripped this.)
                prompts.extend(prompt if isinstance(prompt, list) else [prompt])
            load_ms = (time.perf_counter() - load_start) * 1000.0

            # Ensure BEFORE the lock (plan 273 T7/T8, #1975) — a concurrent /unload
            # holds `_synth_lock` to null `_base` (see synthesize()), and
            # `_ensure_base_loaded` can run a full cold load (unbounded — a real
            # weights pull); doing that pull INSIDE the lock would hold a Stop off
            # for its whole duration. NOTE: this is the MAIN chapter-render path
            # (see the "THIS is the path that matters for a book" comment in the
            # loop above) and does not route through `_guarded_base_synth`'s
            # retry wrapper (see the NOTE #1593 comment near the top of this
            # method), so a raise here fails the WHOLE batch, not one sentence —
            # still the right fix; the alternative is the defect.
            with self._base_activity():
                self._ensure_base_loaded(device=device)
                # Serialise the forward — see `_synth_lock` in __init__. Without this,
                # two concurrent batches of different sizes (e.g. a full 8 overlapping a
                # 7-item remainder, which GPU_VRAM_BUDGET>1 schedules in parallel) race
                # on shared model state → "size of tensor a (8) must match tensor b (7)".
                gen_start = time.perf_counter()
                cap = _qwen_max_new_tokens(texts)  # #5578 — depends only on texts
                with self._synth_lock:
                    base = self._base
                    if base is None:
                        raise RuntimeError(
                            "Qwen Base model was unloaded before this batch render "
                            "started — reload it and retry."
                        )
                    # #5874 — start line first (see the 1.7B branch).
                    _log_batch_synth_start(model, items, texts, langs)
                    # #5578 — read inside the lock, past the lazy load (see 1.7B).
                    _vram_before = _cuda_vram_mb()
                    # #5874 — the peak is sampled every `_VRAM_PEAK_POLL_S` plus once
                    # after the forward, so a spike shorter than that can be missed; it
                    # is process-wide on the current card: anything else loading or
                    # running there during the forward (a concurrent other-tier load,
                    # a QA model) is included.
                    _sampler = _VramPeakSampler()
                    _sampler.start()
                    try:
                        try:
                            with _codec_compiled_for_batch(base):
                                wavs, sr = base.generate_voice_clone(
                                    text=texts, language=langs, voice_clone_prompt=prompts,
                                    max_new_tokens=cap,
                                )
                        except Exception as e:
                            _log_batch_synth_failed(
                                model, items, texts, langs, load_ms, gen_start,
                                _vram_before, _sampler.stop(), e
                            )
                            raise
                        # Read inside the lock, right after the forward (see 1.7B).
                        _vram_after = _cuda_vram_mb()
                        _peak = _sampler.stop()
                    finally:
                        _sampler.stop()  # idempotent; covers BaseException and every other exit
                gen_ms = (time.perf_counter() - gen_start) * 1000.0
        # Hard invariant: one wav per input item, in order. A mismatch means a
        # library API drift — fail loudly rather than silently misalign audio
        # with sentences (which would scramble the chapter).
        if len(wavs) != len(items):
            raise RuntimeError(
                f"generate_voice_clone returned {len(wavs)} wavs for "
                f"{len(items)} items — batch demux would misalign."
            )
        # #5578 — both batch branches (0.6B and 1.7B) share this check.
        _cap_hit = _qwen_cap_hits([_audio_duration_ms(w, int(sr)) for w in wavs], cap)
        if _cap_hit:
            log.warning(
                "qwen decode cap hit: model=%s items=%d hit=%s max_new_tokens=%d "
                "cap_ms=%.0f text_lens=%s",
                model, len(items), _cap_hit, cap, cap * _QWEN_MS_PER_TOKEN,
                [len(texts[i]) for i in _cap_hit],
            )
        # Batch-path perf log. The single /synthesize path logs a per-call
        # `qwen synth: … rtf=` line; without a batch equivalent the FAST batched
        # path — the one that actually drives chapter generation — is invisible,
        # so the only rtf in the log is the slow per-sample audition path (~8),
        # not the batched chapter throughput (target ~1). `rtf` here is the
        # AGGREGATE gen_ms / Σ audio_ms over the whole batch (one forward, N
        # sentences) — a throughput figure, not a per-sentence one. Same `rtf=`
        # token as the single line so a grep across the log catches both;
        # `batch synth` vs `synth` distinguishes them.
        audio_ms = sum(_audio_duration_ms(w, int(sr)) for w in wavs)
        n_voices = len({item.get("voice") for item in items})
        # The trailing tokens are the #5578 VRAM-climb evidence and the #5874
        # in-forward peak; append only.
        log.info(
            "qwen batch synth: model=%s items=%d voices=%d text_len=%d load_ms=%.1f "
            "gen_ms=%.0f audio_ms=%.0f rtf=%.2f "
            "max_text_len=%d langs=%s vram_alloc_mb=%s vram_reserved_mb=%s "
            "vram_peak_alloc_mb=%s vram_peak_reserved_mb=%s",
            model, len(items), n_voices, sum(len(t) for t in texts), load_ms,
            gen_ms, audio_ms, (gen_ms / audio_ms if audio_ms > 0 else 0.0),
            max(len(t) for t in texts), ",".join(sorted(set(langs))) or "-",
            _fmt_vram_delta(_vram_before[0], _vram_after[0]),
            _fmt_vram_delta(_vram_before[1], _vram_after[1]),
            _fmt_vram_mb(_peak[0]),
            _fmt_vram_mb(_peak[1]),
        )
        pcms = [
            _float_audio_to_int16_le(
                np.asarray(w, dtype=np.float32) * g
                if (g := _gain_for_item(items[i], live_instruct)) != 1.0
                else w
            )
            for i, w in enumerate(wavs)
        ]
        return SynthBatchResult(
            pcms=pcms, sample_rate=int(sr), gen_ms=gen_ms, audio_ms=audio_ms,
            cap_hits=_cap_hit,
        )


# #2131 — the construction failures that are about the MODEL (its name or its
# weights) and so fail the same way until `qa.asr.model` changes. An allow-list,
# so anything unrecognised stays a plain, retried 500: out of memory, device and
# compute-type failures are about the machine (often a model elsewhere holding
# VRAM), and a network failure fetching the weights heals itself.
_ASR_MODEL_FAILURE_RE = re.compile(
    r"Invalid model size"  # faster-whisper: the name is not a known size or repo
    r"|Repository Not Found|Revision Not Found"  # huggingface_hub: no such repo
    r"|Unable to open file '[^']*' in model"  # ctranslate2: weights missing or unreadable
    r"|Unsupported model binary version"  # ctranslate2: weights from a newer converter
    # huggingface_hub `validate_repo_id` (HFValidationError): a name with a `/` that is
    # not a valid repo id (a URL, a path, a trailing slash, a space) is rejected locally,
    # before any network call, so it fails the same way every time.
    r"|Repo id must"  # not a string / not 'name' or 'ns/name' / bad characters or length
    r"|Cannot have -- or \.\. in repo_id"
    r"|Repo_id cannot end by '\.git'",
    re.IGNORECASE,
)


class AsrModelLoadError(RuntimeError):
    """The `WhisperModel(...)` construction failed for a reason about the model
    itself (#2131) — an unresolvable or corrupt `ASR_MODEL`; see
    `_ASR_MODEL_FAILURE_RE` — as opposed to one transcribe failing, or the
    machine being unable to hold it. `/transcribe` marks its answer so the
    server treats it as permanent. The original exception text stays in the
    message so the route's CUDA-poison pattern match still sees it."""


class AsrDeviceChanged(RuntimeError):
    """#6319 — the model under `_infer_lock` is not on the device the route
    decided on (another request loaded or dropped it in between). Internal:
    `/transcribe` decides once more."""


# #6319 — CTranslate2's error for a cuBLAS 12 it cannot load. Matched BEFORE
# `_CUDA_POISON_RE`, whose `cublas` would call it a broken CUDA context.
_CUBLAS_LOAD_RE = re.compile(r"is not found or cannot be loaded")


def _is_cpu_device(device: str) -> bool:
    return _parse_device(_normalise_rocm_device_key(device))[0] == "cpu"


# #6319 — CTranslate2 is built for CUDA 12, so Whisper on the card needs cuBLAS 12
# beside the CUDA 13 libraries. `cublas` links against `cublasLt`: that one first.
def _site_packages_dir() -> str:
    return sysconfig.get_paths()["purelib"]


def _cublas_package_files() -> Optional[list[str]]:
    """Full paths of the installed `nvidia-cublas-cu12` libraries, in load order,
    or None when they are not (completely) there. pip writes `RECORD` last, so a
    half-written package is never loaded."""
    site = _site_packages_dir()
    sub, names = (
        ("bin", ("cublasLt64_12.dll", "cublas64_12.dll"))
        if sys.platform == "win32"
        else ("lib", ("libcublasLt.so.12", "libcublas.so.12"))
    )
    files = [os.path.join(site, "nvidia", "cublas", sub, name) for name in names]
    record = os.path.join(glob.escape(site), "nvidia_cublas_cu12-*.dist-info", "RECORD")
    return files if glob.glob(record) and all(os.path.isfile(f) for f in files) else None


def _load_cublas(files: Optional[list[str]]) -> bool:
    """Load cuBLAS 12 from `files`, or from the machine's own CUDA 12 toolkit when
    `files` is None. Never raises."""
    try:
        if files is None:
            if sys.platform == "win32":
                files = [ctypes.util.find_library(n) for n in ("cublasLt64_12", "cublas64_12")]
                if not all(files):
                    return False
            else:
                files = ["libcublasLt.so.12", "libcublas.so.12"]
        for path in files:
            if sys.platform == "win32":
                ctypes.CDLL(path)
            else:
                ctypes.CDLL(path, mode=ctypes.RTLD_GLOBAL)
        return True
    except Exception as e:
        log.warning("Whisper: cuBLAS 12 did not load (%s).", e)  # exc-text-safe: server log only
        return False


class WhisperEngine:
    """ASR (speech-to-text) for the per-sentence content-QA gate (srv-31).

    Transcribes one synthesised sentence's PCM so the SERVER can word-error-rate
    the transcript against the manuscript text and catch a "fluent but wrong
    words" generation — the one defect class the signal-based segment QA
    (`segment-qa.ts`: dead-RMS / silence-run / duration-drift) provably can't
    see. This engine only TRANSCRIBES; the WER policy lives in TypeScript
    (`segment-asr-qa.ts`) where the expected text + thresholds already are.

    Deliberately NOT in the synth `ENGINES` map: it consumes audio and emits
    text, so it doesn't share the `Engine.synthesize` contract.

    VRAM story (8 GB box): CPU-first by default (`ASR_DEVICE=cpu`) so the
    "every sentence" pass costs ZERO VRAM and never competes with synth on the
    GPU. `ASR_DEVICE=cuda` opts into the GPU — a `tiny`/`base` int8 model is
    only ~150–400 MB, fits the ~1–2 GB generation headroom, and is gated by the
    sidecar's own admission (`PlacementController.reservation`, ledger-booked,
    the resident model protected from its own admission's ladder) plus
    the idle-evict watchdog below. Decode is deterministic + hallucination-
    resistant (greedy, temperature 0, no cross-sentence carryover, VAD filter)
    so a QA verdict is idempotent run-to-run and Whisper doesn't invent words on
    near-silence.
    """

    name = "whisper"
    # faster-whisper expects 16 kHz mono float32; synth PCM is 24 kHz int16.
    TARGET_SAMPLE_RATE = 16000

    def __init__(self) -> None:
        self._model: Any = None
        # #6319 — id(model) -> the device it was loaded on. Per model, because
        # cold loads take no lock, so `self._device` can belong to another one.
        self._model_devices: dict[int, str] = {}
        self._loading: bool = False
        # Serialises concurrent cold loads (mirrors the synth engines' pattern).
        self._load_lock: asyncio.Lock = asyncio.Lock()
        # CTranslate2 inference isn't guaranteed reentrant; serialise forwards
        # the same way QwenEngine guards its Base model with `_synth_lock`.
        self._infer_lock = threading.Lock()
        # Claimed BEFORE `_infer_lock` so `maybe_free_idle` can fast-out
        # without blocking the admission path on a whole forward (#1894).
        # Thread-safe (#1917) — see `InFlightCounter`.
        self._in_flight = InFlightCounter()
        # Monotonic timestamp of the last transcribe — drives the idle watchdog.
        self._last_used: float = 0.0
        self._device = (os.environ.get("ASR_DEVICE", "cpu").strip().lower() or "cpu")
        self._requested_device = self._device  # preserved for /health fell_back detection
        # #6319 — `gpu_ready()` state: a success is remembered for the process; the
        # failed mark is for a library that loaded and then failed in use;
        # `_gpu_health` is the last answer /health reports (None = nothing to say).
        self._gpu_library_loaded = False
        self._gpu_library_failed = False
        self._gpu_health: Optional[bool] = None
        self._model_name = (os.environ.get("ASR_MODEL", "base").strip() or "base")
        # #2131 — name of the model whose construction last failed, reported on
        # /health. Only the name: the exception text stays in the log.
        self._load_failed_model: Optional[str] = None
        # #2047 — optional HuggingFace revision pin for the resolved weights
        # repo (e.g. faster-whisper's "base" -> Systran/faster-whisper-base).
        # Unset by default: production ASR compares a fresh transcript against
        # the MANUSCRIPT text at a real (non-zero) WER tolerance, so which
        # upstream checkpoint it has is harmless there, and production doesn't
        # need a pin. The golden content-drift gate is the one consumer
        # that DOES need this: it diffs against a RECORDED transcript at
        # tolerance 0 (#1911/#2004), so an unpinned revision is a silent input
        # to that gate — `tests/golden/test_golden_regression.py`'s
        # `_make_whisper()` sets this env var outright the same way it pins
        # ASR_MODEL/ASR_DEVICE/ASR_COMPUTE_TYPE. Deliberately NOT a config-
        # registry knob (CLAUDE.md's "new env var MUST be a knob" applies to
        # operator-facing settings; this mirrors the already-unregistered
        # golden-tier-only env vars like GOLDEN_BLESS/GOLDEN_REBLESS_CONTENT).
        self._model_revision = (os.environ.get("ASR_MODEL_REVISION", "").strip() or None)

    def _requests_cuda(self) -> bool:
        return _parse_device(_normalise_rocm_device_key(self._requested_device))[0] == "cuda"

    def gpu_ready(self) -> Optional[bool]:
        """Whether Whisper can use the card: CTranslate2 has CUDA support and
        cuBLAS 12 loads. None when `ASR_DEVICE` does not ask for cuda. Blocking
        (imports CTranslate2, loads libraries), so call it off the event loop."""
        if not self._requests_cuda():
            return None
        if self._gpu_library_failed:
            self._gpu_health = False
            return False
        if self._gpu_library_loaded:
            return True
        try:
            import ctranslate2  # type: ignore

            has_cuda = ctranslate2.get_cuda_device_count() > 0
        except Exception as e:
            log.warning("Whisper: CTranslate2 cannot report a CUDA device (%s).", e)  # exc-text-safe: server log only
            has_cuda = False
        if not has_cuda:
            self._gpu_health = False
            return False
        files = _cublas_package_files()
        loaded = _load_cublas(files)
        self._gpu_library_loaded = loaded
        # A missing package is repaired by a download, so /health says "unknown"
        # rather than "not working" (#6319).
        self._gpu_health = True if loaded else (None if files is None else False)
        return loaded

    def device_for_request(self) -> str:
        """The device the next transcription runs on: the loaded model's, else
        the requested one, or "cpu" when the card cannot be used."""
        model = self._model
        if model is not None:
            return self._model_device(model)
        return "cpu" if self.gpu_ready() is False else self._requested_device

    def _model_device(self, model: Any) -> str:
        """The device `model` was loaded on."""
        return self._model_devices.get(id(model), self._device)

    def mark_gpu_library_failed(self) -> None:
        """cuBLAS failed in use: CPU until the voice engine restarts."""
        self._gpu_library_failed = True
        self._gpu_health = False

    def _is_stale_model(self) -> bool:
        """Whether the loaded model has to go before the next decision: on the
        card after the library failed, or a CPU fallback that is idle now that
        the card can be used."""
        model = self._model
        if model is None or not self._requests_cuda():
            return False
        if not _is_cpu_device(self._model_device(model)):
            return self._gpu_library_failed
        return not self._in_flight.busy and self.gpu_ready() is True

    def drop_stale_model(self) -> None:
        """Unload a stale model, so the next load is on the right device.
        Blocking — call it off the event loop, without `_infer_lock`."""
        if not self._is_stale_model():
            return
        with self._infer_lock:
            # Asked again: a transcription may have started while this waited.
            dropped = self._is_stale_model() and self._drop_model_locked()
        if dropped:
            self._reclaim_after_drop()

    def _compute_type(self, device: Optional[str] = None) -> str:
        """int8 on CPU (fast, tiny); int8_float16 on GPU (small VRAM, fast).
        Override via ASR_COMPUTE_TYPE for a roomier card. `device` (#1730 gap 2)
        computes the type off the load's threaded card rather than the shared
        `self._device`; `None` falls back to it (the pre-admission behaviour).

        #2014 — the config-registry knob (`qa.asr.computeType`) can't ship a
        single static default that matches this method's own device-dependent
        fallback, so its registry default is the sentinel string
        "sidecar-default". An explicit ASR_COMPUTE_TYPE=sidecar-default is
        therefore treated identically to unset/empty here.

        PR #2176 review finding 1 — the sentinel was originally named "auto",
        which SHADOWED CTranslate2's own distinct "auto" compute type
        ("automatically select the fastest computation type supported on
        this system and device" — the one value that can never raise CT2's
        "device or backend do not support efficient X computation" error).
        Intercepting it here made CT2's real `auto` unreachable by any enum
        member and silently changed behaviour for anyone who had hand-set
        ASR_COMPUTE_TYPE=auto. The sentinel now lives outside CT2's
        vocabulary, so "auto" falls through and reaches WhisperModel
        verbatim like any other concrete value.

        #6319 — on a CPU fallback (cuda requested, cpu loaded) it is always int8:
        an override meant for the card would raise on the CPU."""
        family, _ = _parse_device(device if device is not None else self._device)
        if family == "cpu" and self._requests_cuda():
            return "int8"
        default = "int8_float16" if family == "cuda" else "int8"
        raw = os.environ.get("ASR_COMPUTE_TYPE", "").strip()
        return default if raw in ("", "sidecar-default") else raw

    def _ensure_loaded(self, device: Optional[str] = None) -> None:
        if self._model is not None:
            # Cold loads take no lock, so one can fail after another succeeded.
            self._load_failed_model = None
            return
        # Capacity-aware placement (#1730 gap 2): the admitted card threads in as
        # a PARAMETER and drives THIS cold load — mirroring the /load path —
        # rather than the route pre-mutating the shared `self._device` before an
        # unlocked load, where a concurrent multi-GPU first cold-load admitted to
        # another card could clobber it. `None` keeps the env-derived default
        # byte-for-byte. Normalised here (#2813 review finding 1) so an admitted
        # "rocm:N" is "cuda:N" before it reaches `_compute_type`/`_ct2_kwargs`
        # (also self-normalising, but the chokepoint is here so `self._device`
        # below, and the cuda-family checks that read it, see the same value).
        dev = _normalise_rocm_device_key(device if device is not None else self._device)
        try:
            from faster_whisper import WhisperModel  # type: ignore
            _record_whisper_import_result(True)
        except BaseException as e:
            # Record on ANY failure, not just ImportError (#1965, same shape as
            # #1962 review finding 3 for Coqui). faster-whisper pulls in
            # ctranslate2, whose CUDA/cuDNN loader raises plain RuntimeErrors on
            # a mismatched runtime — not ImportError — so an ImportError-only
            # record would leave `whisper_import_ok` at None (or stale True)
            # while ASR is genuinely unstartable. Non-ImportError failures
            # re-raise unchanged so their own diagnostic isn't swallowed.
            _record_whisper_import_result(False)
            if not isinstance(e, ImportError):
                raise
            raise RuntimeError(
                f"Failed to import faster-whisper ({e}). Install with: "
                "`.\\.venv\\Scripts\\python.exe -m pip install faster-whisper` "
                "in server/tts-sidecar."
            ) from e
        log.info(
            "Loading Whisper ASR model=%s device=%s compute=%s revision=%s ...",
            self._model_name, dev, self._compute_type(dev), self._model_revision or "(unpinned)",
        )
        # #2047/R8 — `revision` is passed CONDITIONALLY, not as
        # `revision=self._model_revision` unconditionally: `WhisperModel.__init__`
        # forwards **model_kwargs straight through to
        # `ctranslate2.models.Whisper`, and `requirements/base.txt` floors
        # faster-whisper at >=1.2 (not an exact pin) — a release without the named
        # `revision` parameter would raise `TypeError` on `revision=None` and break
        # EVERY ASR load, pinned or not. Omitting the kwarg entirely when unset (the
        # common case) is what actually makes this a byte-for-byte no-op for a
        # caller that doesn't set ASR_MODEL_REVISION, rather than just
        # "harmless on the faster-whisper version this was tested against."
        # #2131 — only the construction is wrapped, and only its model-name /
        # weights failures are converted: an import, inference, out-of-memory,
        # device or compute-type failure must never be reported as a model that
        # cannot load. Those re-raise unchanged and keep the retried 500.
        # A connection that hangs stalls a load by name even with the model on
        # disk (#6342). A folder is already at its revision.
        source = _local_whisper_snapshot(self._model_name, self._model_revision)
        revision = self._model_revision if source == self._model_name else None
        try:
            model = WhisperModel(
                source,
                **({"revision": revision} if revision else {}),
                **_ct2_kwargs(dev, self._compute_type(dev)),
            )
            # A folder we chose can lack preprocessor_config.json, which `base`
            # never has but `large-v3` needs; by name it is downloaded.
            if source != self._model_name and _whisper_mel_mismatch(model):
                log.warning(
                    "Whisper model=%s is incomplete on disk -- loading it by name.",
                    self._model_name,
                )
                model = None  # free the first one before loading again
                pinned = self._model_revision
                model = WhisperModel(
                    self._model_name,
                    **({"revision": pinned} if pinned else {}),
                    **_ct2_kwargs(dev, self._compute_type(dev)),
                )
            self._model_devices[id(model)] = dev  # before the model is visible
            self._last_used = time.monotonic()  # #6759: a load counts as a use
            self._model = model
        except Exception as e:
            if not _ASR_MODEL_FAILURE_RE.search(f"{e}"):  # exc-text-safe: pattern match only
                raise
            if self._model is None:
                self._load_failed_model = self._model_name
            raise AsrModelLoadError(
                f"Whisper model '{self._model_name}' failed to load: {e}"  # exc-text-safe: the route uses this only for CUDA-poison matching and logging; the response body is hardcoded
            ) from e
        # Reflect the resolved card for /health fell_back detection once loaded.
        self._device = dev
        self._load_failed_model = None
        log.info("Whisper ASR loaded (model=%s device=%s).", self._model_name, dev)

    @staticmethod
    def _pcm_to_float32_16k(pcm: bytes, sample_rate: int) -> Any:
        """int16 LE mono PCM → float32 [-1, 1] resampled to 16 kHz. Linear
        interpolation is plenty for ASR and avoids a scipy dependency."""
        import numpy as np  # type: ignore

        samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        if sample_rate != WhisperEngine.TARGET_SAMPLE_RATE and samples.size > 0:
            duration = samples.size / float(sample_rate)
            target_n = int(round(duration * WhisperEngine.TARGET_SAMPLE_RATE))
            if target_n > 0:
                src = np.linspace(0.0, samples.size - 1, target_n)
                samples = np.interp(src, np.arange(samples.size), samples).astype(np.float32)
        return samples

    def transcribe(
        self, pcm: bytes, sample_rate: int, language: Optional[str] = None,
        word_timestamps: bool = False, device: Optional[str] = None,
    ) -> dict[str, Any]:
        """Transcribe one clip's PCM. Returns the text plus Whisper's
        intrinsic signals — `avg_logprob` (lower = less confident),
        `no_speech_prob` (higher = more likely silence), `compression_ratio`
        (higher = repetition/loop hallucination) — aggregated worst-case across
        segments so the server can tell "audio is wrong" from "transcript is
        untrustworthy" without re-deriving them.

        `word_timestamps=True` (fs-52 caption export, whole-chapter calls
        only) requests faster-whisper's per-word alignment AND switches
        `condition_on_previous_text` to True — a distinct, caption-tuned
        decode profile from the QA path's deterministic-idempotent one below.
        Captions want cross-window coherence on a long chapter; the QA path
        wants no cross-sentence hallucination carryover on an isolated clip.
        The two call sites never overlap (only the caption export path ever
        sets word_timestamps), so this is additive, not a behaviour change
        for the existing QA caller.

        `device` (#1730 gap 2) threads an admitted card straight into the cold
        load, so nothing reads the shared `self._device` across the unlocked
        route→load gap; `None` is the pre-admission path. A given device that
        the loaded model does not match (CPU against card) raises
        `AsrDeviceChanged` (#6319).

        Plan 273 T7: the re-ensure below runs BEFORE `_infer_lock` is
        acquired, not inside it. `_ensure_loaded` constructs `WhisperModel(...)`,
        which downloads HF weights on first use — an unbounded network pull,
        not the "~1s" warm-cache figure — and `unload()` also takes
        `_infer_lock`, so a cold load performed INSIDE this lock would hold
        `unload()` off for that whole pull. Mirrors `CoquiEngine.synthesize`'s
        re-ensure-after-the-claim placement."""
        self._ensure_loaded(device=device)
        audio = self._pcm_to_float32_16k(pcm, sample_rate)
        with self._in_flight.claim():
            self._last_used = time.monotonic()
            # Re-stamp on the way out in an INNER finally, BEFORE the claim's
            # own decrement runs (#1917) — see CoquiEngine.synthesize for why
            # the ordering matters.
            try:
                # Re-ensure AFTER the claim, BEFORE the lock (plan 273 T7): an
                # idle-evict/unload can free the model in the gap between the
                # pre-claim ensure above and here, so one ensured before the
                # claim can be gone by now. No-op on the warm path. Kept OUT
                # of `_infer_lock` — see the docstring above for why a cold
                # load must never run while that lock is held.
                self._ensure_loaded(device=device)
                with self._infer_lock:
                    model = self._model
                    if device is not None:
                        # #6319 — never run a card model without admission, nor a
                        # CPU model under a card booking. A model dropped for the
                        # failed library is the same change of device.
                        if model is None:
                            changed = self._gpu_library_failed and not _is_cpu_device(device)
                        else:
                            changed = _is_cpu_device(self._model_device(model)) != _is_cpu_device(device)
                        if changed:
                            raise AsrDeviceChanged("Whisper ASR changed device; decide again.")
                    if model is None:
                        # An explicit unload() (or, in principle, an
                        # idle-evict) can still win the narrow gap between
                        # the re-ensure above and this acquire — the only
                        # window left once the cold load itself is out of
                        # the lock. Loud and typed, not a bare `assert`
                        # (`-O` strips those) and not a `None` deref.
                        raise RuntimeError(
                            "Whisper ASR model was unloaded before this "
                            "transcribe started — reload it and retry."
                        )
                    self._last_used = time.monotonic()
                    segments, info = model.transcribe(
                        audio,
                        language=language,
                        beam_size=1,                     # greedy
                        temperature=0.0,                 # deterministic → idempotent verdicts
                        condition_on_previous_text=word_timestamps,  # True only for captions
                        vad_filter=True,                 # drop non-speech so silence isn't "transcribed"
                        word_timestamps=word_timestamps,
                    )
                    segs = list(segments)
            finally:
                self._last_used = time.monotonic()
        text = " ".join((s.text or "").strip() for s in segs).strip()
        logprobs = [s.avg_logprob for s in segs if s.avg_logprob is not None]
        no_speech = [s.no_speech_prob for s in segs if s.no_speech_prob is not None]
        compression = [s.compression_ratio for s in segs if s.compression_ratio is not None]
        words: Optional[list[dict[str, Any]]] = None
        if word_timestamps:
            words = [
                {"word": w.word, "start": w.start, "end": w.end}
                for s in segs
                for w in (s.words or [])
            ]
        return {
            "text": text,
            "language": getattr(info, "language", language),
            # Worst-case aggregation: the weakest segment governs the verdict.
            "avg_logprob": (min(logprobs) if logprobs else None),
            "no_speech_prob": (max(no_speech) if no_speech else None),
            "compression_ratio": (max(compression) if compression else None),
            "words": words,
        }

    def _drop_model_locked(self) -> bool:
        """Reset the model field. CALLER MUST HOLD `_infer_lock`. Returns
        whether a model was actually dropped, so callers skip the reclaim +
        log when there was nothing to drop.

        Split out (#1894) so `maybe_free_idle` can re-validate + drop under
        the lock without going through the public `unload()` — `_infer_lock`
        is non-reentrant, so calling `unload()` while already holding it
        would self-deadlock. Mirrors `CoquiEngine._drop_model_locked`.
        """
        if self._model is None:
            return False
        self._model_devices.pop(id(self._model), None)
        self._model = None
        # Restore the env pref (mirrors CoquiEngine/#1730 gap-3, KokoroEngine/#2631
        # S4): `_ensure_loaded` overwrote `self._device` with the resolved card
        # on a CPU admission, so a later reload must re-resolve from the
        # ORIGINAL request, not stick on the last admitted card.
        self._device = self._requested_device
        return True

    def _reclaim_after_drop(self) -> None:
        """Host-RAM + VRAM reclaim for a model just dropped. MUST run with
        `_infer_lock` RELEASED — not to protect the event loop (since plan
        273 T2/T4, every caller reaches this via `asyncio.to_thread`, so it
        already runs off the loop regardless of the lock); it's released
        because holding `_infer_lock` across this multi-second reclaim would
        block concurrent transcribe calls that only need the lock briefly,
        for no benefit."""
        _reclaim_host_and_vram()
        log.info("Whisper ASR model unloaded.")

    def unload(self) -> bool:
        """Drop the model + reclaim. Idempotent. Returns True iff a model was
        actually freed, reporting whether a model was freed to the callers
        (`maybe_free_idle` and the test suite).

        Acquires `_infer_lock` so it cannot null the model out from under an
        in-flight transcribe (#1894). The reclaim runs after the lock is
        released — this is reached from `_idle_evict_steps` on the event loop.
        """
        with self._infer_lock:
            dropped = self._drop_model_locked()
        if dropped:
            self._reclaim_after_drop()
        return dropped

    def maybe_free_idle(self, ttl_seconds: float) -> bool:
        """Free the model once it has idled past the TTL — mirrors
        `QwenEngine.maybe_free_idle_design`. Matters mainly on the cuda path
        (reclaims VRAM); on cpu it just frees host RAM. No-op while in use.

        Cheap, lock-free fast-outs first: nothing loaded, mid-forward, or
        used recently — skipping the lock here matters, a forward can run
        for seconds and admission must not block on it. Re-validated UNDER
        the lock before dropping (#1894): `transcribe` claims
        `_in_flight` and refreshes `_last_used` BEFORE taking the lock,
        so a counter that flips to nonzero WHILE this is queued on the lock
        is otherwise invisible to the cheap check above. Calls
        `_drop_model_locked()` directly rather than `unload()` — re-entering
        `_infer_lock` here would self-deadlock.
        """
        if self._model is None or self._in_flight.busy:
            return False
        if self._last_used and (time.monotonic() - self._last_used) < ttl_seconds:
            return False
        with self._infer_lock:
            if self._model is None or self._in_flight.busy:
                return False
            if self._last_used and (time.monotonic() - self._last_used) < ttl_seconds:
                return False
            dropped = self._drop_model_locked()
        if not dropped:
            return False
        self._reclaim_after_drop()
        return True


# ASR is a standalone singleton (not a synth `Engine`) — audio in, text out.
ASR = WhisperEngine()


def _make_speechbrain_proxies_walk_safe() -> None:
    """(#6427) speechbrain means to skip its lazy import when `inspect` is the
    caller, but tests for "/inspect.py", which a Windows path never matches. So
    an `inspect.getmodule()` walk on another thread — a Qwen or Coqui cold load's,
    while the speaker import is still running and the disarm below has not
    happened — died on the missing `k2`. An unresolved proxy has no `__file__`:
    say so without importing anything. Never raises."""
    try:
        from speechbrain.utils.importutils import LazyModule

        def __getattr__(self, attr):
            if attr == "__file__" and self.lazy_module is None:
                raise AttributeError(attr)
            return getattr(self.ensure_module(1), attr)  # as upstream

        LazyModule.__getattr__ = __getattr__
    except Exception:
        log.debug("Could not make speechbrain's lazy proxies walk-safe.", exc_info=True)


def _disarm_speechbrain_lazy_modules() -> list[str]:
    """(#1944) speechbrain 1.1.0 leaves several lazy-proxy modules in
    `sys.modules` after an ECAPA import — deprecated-path redirects and
    optional-integration shims (`speechbrain.utils.importutils.LazyModule` /
    its `DeprecatedModuleRedirect` subclass) whose `__getattr__` raises
    `ImportError` (not `AttributeError`) when the backing optional dep (e.g.
    `k2`) is missing. CPython's `inspect.getmodule()` walks every entry in
    `sys.modules` on a cache miss and does `hasattr(module, '__file__')` on
    each one; `hasattr` only swallows `AttributeError`, so the proxy's
    `ImportError` escapes and detonates whatever unrelated code triggered the
    walk — observed as `import TTS.api` failing only in a process that has
    already served an ECAPA `/embed`.

    Unconditional eviction ONLY — never probe a proxy (no `ensure_module`, no
    `importlib.import_module` of its target, no touching `__file__`).
    Probing forces a half-import of the backing package (e.g. `transformers`),
    which breaks the subsequent `TTS.api` import a SECOND, more confusing way
    (a duplicate `wait_tensor` kernel-registration `RuntimeError`) — measured
    during this issue's investigation, see #1944's implementation brief.

    Returns the names evicted. Never raises: if a future speechbrain
    renames/drops `LazyModule`, this no-ops rather than breaking ECAPA
    loading, which currently works."""
    try:
        from speechbrain.utils.importutils import LazyModule
    except Exception:
        return []
    try:
        evicted = [
            name for name, module in list(sys.modules.items())
            if isinstance(module, LazyModule)
        ]
        for name in evicted:
            del sys.modules[name]
        return evicted
    except Exception:
        return []


class SpeakerEngine:
    """ECAPA-TDNN speaker embedding (srv-36). Defaults to CPU (zero VRAM); the
    optional cuda path (srv-47, SPK_DEVICE=cuda) is gated by the sidecar's own
    admission (`PlacementController.reservation`) and idle-evicted here. NOT in the synth ENGINES map — like
    WhisperEngine it consumes audio and emits a vector."""
    TARGET_SR = 16000

    def __init__(self):
        self._model = None
        self._load_lock = asyncio.Lock()
        self._infer_lock = threading.Lock()
        # Claimed BEFORE `_infer_lock` so `maybe_free_idle` can fast-out
        # without blocking the admission path on a whole forward (#1894).
        # Thread-safe (#1917) — see `InFlightCounter`.
        self._in_flight = InFlightCounter()
        # Monotonic timestamp of the last embed — drives the idle watchdog.
        self._last_used: float = 0.0
        self.device = os.environ.get("SPK_DEVICE", "cpu")
        self._requested_device = self.device  # preserved before any cpu-demotion

    def _load_on(self, device: str):
        """Synchronous ECAPA load on a concrete device. Run via to_thread."""
        # (#6427) Before the import below: the proxies are already planted while
        # the rest of it runs (0.17-0.46 s measured).
        _make_speechbrain_proxies_walk_safe()
        from speechbrain.inference.speaker import EncoderClassifier
        # (#1944) Disarm speechbrain's lazy-proxy modules immediately after
        # this import plants them — see _disarm_speechbrain_lazy_modules's
        # doc comment for why eviction is unconditional. Without this, a
        # later `import TTS.api` in the SAME process can die on an unrelated
        # proxy's ImportError.
        evicted = _disarm_speechbrain_lazy_modules()
        if evicted:
            log.info(
                "Disarmed %d speechbrain lazy-proxy module(s) after ECAPA import (#1944): %s",
                len(evicted), ", ".join(sorted(evicted)),
            )
        # A connection that hangs stalls a load by name even with the model on
        # disk (#6342). The override is needed because hyperparams.yaml points
        # `pretrained_path` back at the online name.
        source = _local_hf_snapshot(_SPK_REPO, _SPK_SNAPSHOT_FILES)
        local = {} if source == _SPK_REPO else {"overrides": {"pretrained_path": source}}
        return EncoderClassifier.from_hparams(
            source=source,
            run_opts={"device": device},
            **local,
        )

    async def ensure_loaded(self, device: Optional[str] = None):
        if self._model is not None:
            return
        async with self._load_lock:
            if self._model is not None:
                return
            # Capacity-aware placement (#1730 gap 2): apply the admitted card
            # UNDER the load lock, threaded in as a parameter — not mutated by
            # the route before the lock, where a concurrent multi-GPU first
            # cold-load could clobber it. `None` keeps the env-derived default.
            # Normalised here (#2813 review finding 1): an admitted "rocm:N"
            # is "cuda:N" before it reaches `self.device` — the cuda-presence
            # guard and the cpu-demotion fallback just below are both gated on
            # `family == "cuda"`, and were silently skipped for a raw "rocm:N"
            # (no such gate ever fires, so ECAPA's bare `raise` reached /embed
            # unfiltered), same as `_spk_run_device` (also self-normalising,
            # but the chokepoint is here so `self.device` and both gates below
            # see the same normalised value).
            if device is not None:
                self.device = _normalise_rocm_device_key(device)
            # srv-47: a requested cuda device that isn't actually present
            # degrades to cpu rather than crashing.  Use _parse_device so an
            # indexed pin (cuda:1) is treated the same as plain 'cuda'.
            if _parse_device(self.device)[0] == "cuda":
                try:
                    import torch  # type: ignore
                    if not torch.cuda.is_available():
                        log.warning("SPK_DEVICE=cuda but no CUDA device — using cpu.")
                        self.device = "cpu"
                except Exception:
                    self.device = "cpu"
            try:
                model = await asyncio.to_thread(self._load_on, _spk_run_device(self.device))
                # #6759: a load counts as a use. Stamped before publishing, so
                # the idle watchdog never sees the model with an old stamp.
                self._last_used = time.monotonic()
                self._model = model
            except Exception as e:
                # A poison-class load failure corrupts the shared CUDA context —
                # re-raise so the /embed fence marks poison + recycles. Any other
                # cuda failure (cuDNN/driver mismatch on a "present" GPU) demotes
                # to cpu once and reloads.
                if _parse_device(self.device)[0] == "cuda" and not _CUDA_POISON_RE.search(f"{e}"):  # exc-text-safe: exception text used only for CUDA poison classification, never reaches response
                    log.warning("ECAPA cuda load failed (%s) — demoting to cpu.", e)
                    self.device = "cpu"
                    model = await asyncio.to_thread(self._load_on, _spk_run_device(self.device))
                    self._last_used = time.monotonic()  # #6759, as above
                    self._model = model
                else:
                    raise

    def embed(self, pcm: bytes, sample_rate: int) -> list[float]:
        if self._model is None:
            raise RuntimeError("call await ensure_loaded() before embed()")
        import torch
        audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
        if sample_rate != self.TARGET_SR:  # numpy resample (no torchaudio dep)
            n = int(round(len(audio) * self.TARGET_SR / sample_rate))
            audio = np.interp(np.linspace(0, len(audio), n, endpoint=False),
                              np.arange(len(audio)), audio).astype(np.float32)
        t = torch.from_numpy(audio).unsqueeze(0)
        with self._in_flight.claim():
            self._last_used = time.monotonic()
            # Re-stamp on the way out in an INNER finally, BEFORE the claim's
            # own decrement runs (#1917) — see CoquiEngine.synthesize for why
            # the ordering matters.
            try:
                with self._infer_lock, torch.no_grad():
                    # `ensure_loaded` is async here, so this method — sync,
                    # already inside `_infer_lock` — cannot reload even if it
                    # wanted to. WhisperEngine's `_ensure_loaded` is sync/
                    # lock-free and COULD be called here, it just no longer is
                    # (plan 273 T7 moved its re-ensure outside `_infer_lock`
                    # too, to avoid holding the lock across an unbounded
                    # weights pull) — so both engines now share the same
                    # outside-the-lock re-ensure, for different reasons.
                    # Re-check and surface the documented precondition here.
                    # The `_in_flight` claim above is what actually stops an
                    # idle-evict getting here (#1894).
                    model = self._model
                    if model is None:
                        raise RuntimeError("model was unloaded during embed()")
                    emb = model.encode_batch(t).squeeze().cpu().numpy().astype(np.float32)
            finally:
                self._last_used = time.monotonic()
        norm = float(np.linalg.norm(emb))
        return (emb / norm if norm > 0 else emb).tolist()

    def _drop_model_locked(self) -> bool:
        """Reset the model field. CALLER MUST HOLD `_infer_lock`. Returns
        whether a model was actually dropped, so callers skip the reclaim +
        log when there was nothing to drop.

        Split out (#1894) so `maybe_free_idle` can re-validate + drop under
        the lock without going through the public `unload()` — `_infer_lock`
        is non-reentrant, so calling `unload()` while already holding it
        would self-deadlock. Mirrors `CoquiEngine._drop_model_locked`.
        """
        if self._model is None:
            return False
        self._model = None
        # Restore the env pref (mirrors WhisperEngine._drop_model_locked, #2642):
        # a cuda->cpu self-demotion in ensure_loaded() overwrote self.device with
        # the fallback card, so a later reload must re-resolve from the ORIGINAL
        # request, not stick on cpu forever.
        self.device = self._requested_device
        return True

    def _reclaim_after_drop(self) -> None:
        """Host-RAM + VRAM reclaim for a model just dropped. MUST run with
        `_infer_lock` RELEASED — not to protect the event loop (since plan
        273 T2/T4, every caller reaches this via `asyncio.to_thread`, so it
        already runs off the loop regardless of the lock); it's released
        because holding `_infer_lock` across this multi-second reclaim would
        block concurrent embed calls that only need the lock briefly, for no
        benefit."""
        _reclaim_host_and_vram()
        log.info("ECAPA speaker model unloaded.")

    def unload(self) -> bool:
        """Drop the model + reclaim. Idempotent. Returns True iff a model was
        actually freed, reporting whether a model was freed to the callers
        (`maybe_free_idle` and the test suite).

        Acquires `_infer_lock` so it cannot null the model out from under an
        in-flight embed (#1894). The reclaim runs after the lock is
        released — this is reached from `_idle_evict_steps` on the event loop.
        """
        with self._infer_lock:
            dropped = self._drop_model_locked()
        if dropped:
            self._reclaim_after_drop()
        return dropped

    def maybe_free_idle(self, ttl_seconds: float) -> bool:
        """Free the model once it has idled past the TTL. Reclaims VRAM only on
        the cuda path. On cpu, a no-op UNLESS the engine was demoted from cuda
        (in which case the reload-churn cost is paid). No-op while recently used.

        Cheap, lock-free fast-outs first (check for model, then demotion/cuda
        device, then in-flight work, then recency) — skipping the lock matters,
        a forward can run for seconds and admission must not block on it.
        Re-validated UNDER the lock before dropping (#1894): `embed` claims
        `_in_flight` and refreshes `_last_used` BEFORE taking the lock,
        so a counter that flips to nonzero WHILE this is queued on the lock
        is otherwise invisible to the cheap check above. Calls
        `_drop_model_locked()` directly rather than `unload()` — re-entering
        `_infer_lock` here would self-deadlock.

        Trade-off (#2750): when the device pin is restored from a prior cpu
        self-demotion, a persistently-failing cuda load will re-attempt cuda
        capacity reservation on every reload and can return `_no_capacity` → 503
        under GPU contention, where before it would have silently stayed on cpu.
        This trade-off was accepted to fix the permanent pin-corruption bug.
        """
        if self._model is None:
            return False
        # #2750: demoted is family-aware (not string-exact) so indexed cuda
        # (cuda:0) is not confused with a cpu demotion. Currently the demoted
        # flag's value doesn't change the gate outcome in any reachable state
        # (when device is cuda, the gate's second part is False regardless);
        # this is defensive correctness for possible future code paths.
        demoted = _parse_device(self._requested_device)[0] == "cuda" and _parse_device(self.device)[0] != "cuda"
        if not demoted and _parse_device(self.device)[0] != "cuda":
            return False
        if self._in_flight.busy:
            return False
        if self._last_used and (time.monotonic() - self._last_used) < ttl_seconds:
            return False
        with self._infer_lock:
            if self._model is None:
                return False
            # Re-validate demoted under lock (see fast-out comment above).
            demoted = _parse_device(self._requested_device)[0] == "cuda" and _parse_device(self.device)[0] != "cuda"
            if not demoted and _parse_device(self.device)[0] != "cuda":
                return False
            if self._in_flight.busy:
                return False
            if self._last_used and (time.monotonic() - self._last_used) < ttl_seconds:
                return False
            dropped = self._drop_model_locked()
        if not dropped:
            return False
        self._reclaim_after_drop()
        return True


# SPK is a standalone singleton (not a synth `Engine`) — audio in, embedding out.
SPK = SpeakerEngine()


ENGINES: dict[str, Engine] = {
    "coqui": CoquiEngine(),
    "kokoro": KokoroEngine(),
    "qwen": QwenEngine(),
}

# fs-57 C2 gate — canonical no-op instruct value for the live-instruct synth path
# (Task 6).  Re-exported at module level so callers import `main.NEUTRAL_INSTRUCT`
# rather than going through the class.  The authoritative definition + rationale
# comment lives on QwenEngine.NEUTRAL_INSTRUCT above.
NEUTRAL_INSTRUCT: str = QwenEngine.NEUTRAL_INSTRUCT


# Default seconds of voice-design inactivity before the watchdog frees the
# transient Qwen VoiceDesign model. Override via QWEN_DESIGN_IDLE_TTL.
_DESIGN_IDLE_TTL_DEFAULT = 120.0
# Handle to the background idle watchdog task so shutdown can cancel it.
_design_idle_task: "Optional[asyncio.Task[None]]" = None
# fs-45 v1 — one-way, process-lifetime flag. Set the first time VoiceDesign is
# loaded; the sticky CUDA reserved pool stays design-sized afterward, so the
# Node telemetry only samples qwen:synth/coqui from a process where this is False.
_QWEN_DESIGN_EVER_LOADED = False


def _design_idle_ttl() -> float:
    """Resolve QWEN_DESIGN_IDLE_TTL (seconds) with a safe default + floor. A
    zero/negative/tiny TTL would thrash (free immediately, reload next design),
    defeating warm reuse — clamp to the default below the 5 s floor."""
    try:
        ttl = float(os.environ.get("QWEN_DESIGN_IDLE_TTL", _DESIGN_IDLE_TTL_DEFAULT))
    except (TypeError, ValueError):
        return _DESIGN_IDLE_TTL_DEFAULT
    return ttl if ttl >= 5.0 else _DESIGN_IDLE_TTL_DEFAULT


def _base17_idle_ttl() -> float:
    """Resolve QWEN_BASE17_IDLE_TTL (seconds) with a safe default + 5 s floor —
    mirrors `_design_idle_ttl`. Keeps a full-library re-mint's back-to-back mints
    warm while a quiet pause reclaims the ~3.4 GB 1.7B-Base (issue #1024)."""
    try:
        ttl = float(os.environ.get("QWEN_BASE17_IDLE_TTL", _DESIGN_IDLE_TTL_DEFAULT))
    except (TypeError, ValueError):
        return _DESIGN_IDLE_TTL_DEFAULT
    return ttl if ttl >= 5.0 else _DESIGN_IDLE_TTL_DEFAULT


# #4079 — render leases: holder -> monotonic expiry. The server renews one
# only while a Quality (1.7B) chapter render is registered; the 1.7B-Base idle watchdog skips its
# free while any is live. Self-expiring, so a dead server cannot pin VRAM.
_RENDER_LEASE_MAX_S = 300.0
_render_leases: dict[str, float] = {}


def _render_lease_set(holder: str, ttl_seconds: float) -> None:
    if ttl_seconds <= 0:
        _render_leases.pop(holder, None)
        return
    _render_leases[holder] = time.monotonic() + min(ttl_seconds, _RENDER_LEASE_MAX_S)


def _render_lease_active() -> bool:
    now = time.monotonic()
    for holder in [h for h, exp in _render_leases.items() if exp <= now]:
        _render_leases.pop(holder, None)
    return bool(_render_leases)


async def _qwen_design_idle_watchdog() -> None:
    """Periodically free each Qwen engine's transient heavy models once they have
    idled past their TTL — the VoiceDesign 1.7B (~4–5 GB, after a cast-review
    session goes quiet) and the 1.7B-Base (~3.4 GB, after a mint batch / 1.7B
    render goes quiet — issue #1024). Rapid back-to-back designs/mints stay warm
    (no per-call reload). Each free runs in a worker thread (the unload waits on
    the engine's threading `_synth_lock`) so the event loop and /health stay live."""
    ttl = _design_idle_ttl()
    base17_ttl = _base17_idle_ttl()
    interval = min(30.0, max(5.0, min(ttl, base17_ttl) / 4))
    while True:
        try:
            await asyncio.sleep(interval)
            for engine in ENGINES.values():
                if isinstance(engine, QwenEngine):
                    freed = await asyncio.to_thread(engine.maybe_free_idle_design, ttl)
                    if freed:
                        log.info("Qwen VoiceDesign freed after >%.0fs idle (watchdog).", ttl)
                    # A live render lease means the server has a Quality (1.7B)
                    # chapter render registered: its ASR-QA gaps must not cost it the 1.7B-Base.
                    freed17 = (
                        False if _render_lease_active()
                        else await asyncio.to_thread(engine.maybe_free_idle_base17, base17_ttl)
                    )
                    if freed17:
                        log.info("Qwen 1.7B-Base freed after >%.0fs idle (watchdog).", base17_ttl)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # a watchdog must never die on a transient error
            log.warning("Qwen idle watchdog tick failed (%s).", e)


async def _start_design_idle_watchdog() -> None:
    """Launch the Qwen idle watchdog (frees VoiceDesign + 1.7B-Base on idle;
    see _qwen_design_idle_watchdog)."""
    global _design_idle_task
    _design_idle_task = asyncio.create_task(_qwen_design_idle_watchdog())
    log.info(
        "Qwen idle watchdog started (design ttl=%.0fs, 1.7B-Base ttl=%.0fs).",
        _design_idle_ttl(), _base17_idle_ttl(),
    )


async def _stop_design_idle_watchdog() -> None:
    global _design_idle_task
    if _design_idle_task is not None:
        _design_idle_task.cancel()
        try:
            await _design_idle_task
        except asyncio.CancelledError:
            pass
        _design_idle_task = None


# Default seconds of ASR inactivity before the watchdog frees the Whisper model
# (srv-31). Mirrors the Qwen VoiceDesign idle-evict. Mainly reclaims VRAM on the
# ASR_DEVICE=cuda path; on cpu it just frees host RAM. Override via ASR_IDLE_TTL.
_ASR_IDLE_TTL_DEFAULT = 120.0
_asr_idle_task: "Optional[asyncio.Task[None]]" = None


def _asr_idle_ttl() -> float:
    """Resolve ASR_IDLE_TTL (seconds) with a safe default + 5 s floor — a tiny
    TTL would thrash (free immediately, reload next sentence), defeating the
    warm-across-a-chapter reuse the per-sentence pass relies on."""
    try:
        ttl = float(os.environ.get("ASR_IDLE_TTL", _ASR_IDLE_TTL_DEFAULT))
    except (TypeError, ValueError):
        return _ASR_IDLE_TTL_DEFAULT
    return ttl if ttl >= 5.0 else _ASR_IDLE_TTL_DEFAULT


async def _asr_idle_watchdog() -> None:
    """Free the Whisper ASR model once it idles past the TTL — reclaims VRAM
    (cuda path) / host RAM (cpu) between chapters without churning it mid-pass.
    The free runs on a worker thread so the event loop and /health stay live."""
    ttl = _asr_idle_ttl()
    interval = min(30.0, max(5.0, ttl / 4))
    while True:
        try:
            await asyncio.sleep(interval)
            freed = await asyncio.to_thread(ASR.maybe_free_idle, ttl)
            if freed:
                log.info("Whisper ASR freed after >%.0fs idle (watchdog).", ttl)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # a watchdog must never die on a transient error
            log.warning("ASR idle watchdog tick failed (%s).", e)


async def _start_asr_idle_watchdog() -> None:
    global _asr_idle_task
    _asr_idle_task = asyncio.create_task(_asr_idle_watchdog())
    log.info("Whisper ASR idle watchdog started (ttl=%.0fs).", _asr_idle_ttl())


async def _stop_asr_idle_watchdog() -> None:
    global _asr_idle_task
    if _asr_idle_task is not None:
        _asr_idle_task.cancel()
        try:
            await _asr_idle_task
        except asyncio.CancelledError:
            pass
        _asr_idle_task = None


# Default seconds of speaker-embed inactivity before the watchdog frees the
# ECAPA model. Frees on cuda, and also on cpu if the engine was demoted from
# cuda. Override via SPK_IDLE_TTL. Must match the registry sidecar.spkIdleTtl
# default (srv-47 R2-A invariant).
_SPK_IDLE_TTL_DEFAULT = 120.0
_spk_idle_task: "Optional[asyncio.Task[None]]" = None


def _spk_idle_ttl() -> float:
    """Resolve SPK_IDLE_TTL (seconds) with a safe default + 5 s floor."""
    try:
        ttl = float(os.environ.get("SPK_IDLE_TTL", _SPK_IDLE_TTL_DEFAULT))
    except (TypeError, ValueError):
        return _SPK_IDLE_TTL_DEFAULT
    return ttl if ttl >= 5.0 else _SPK_IDLE_TTL_DEFAULT


# Default seconds of Coqui inactivity before an ADMISSION-PATH evict may free
# the resident XTTS model (#1894). Override via COQUI_IDLE_TTL. Must match the
# registry sidecar.coquiIdleTtl default.
#
# 30, not the 120 its neighbours use, because Coqui deliberately has NO
# background watchdog: those TTLs answer "how long before we reclaim
# proactively", while this one only answers "was this in use just now", and it
# is consulted solely when another op is already starved. At 120 the lever
# would refuse in most real chapter gaps and the starved op would fail instead.
_COQUI_IDLE_TTL_DEFAULT = 30.0


def _coqui_idle_ttl() -> float:
    """Resolve COQUI_IDLE_TTL (seconds) with a safe default + 5 s floor —
    mirrors `_spk_idle_ttl`. Too small and a mixed-engine book evicts XTTS
    between groups and pays the ~90 s reload; too large and the lever declines
    while a render fails for want of the VRAM."""
    try:
        ttl = float(os.environ.get("COQUI_IDLE_TTL", _COQUI_IDLE_TTL_DEFAULT))
    except (TypeError, ValueError):
        return _COQUI_IDLE_TTL_DEFAULT
    return ttl if ttl >= 5.0 else _COQUI_IDLE_TTL_DEFAULT


async def _spk_idle_watchdog() -> None:
    """Free the ECAPA speaker model once it idles past the TTL. Reclaims VRAM
    on the cuda path between chapters without churning it mid-pass. On cpu,
    skipped unless the engine was demoted from cuda. The free runs on a worker
    thread so the event loop and /health stay live."""
    ttl = _spk_idle_ttl()
    interval = min(30.0, max(5.0, ttl / 4))
    while True:
        try:
            await asyncio.sleep(interval)
            freed = await asyncio.to_thread(SPK.maybe_free_idle, ttl)
            if freed:
                log.info("ECAPA speaker model freed after >%.0fs idle (watchdog).", ttl)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # a watchdog must never die on a transient error
            log.warning("SPK idle watchdog tick failed (%s).", e)


async def _start_spk_idle_watchdog() -> None:
    global _spk_idle_task
    _spk_idle_task = asyncio.create_task(_spk_idle_watchdog())
    log.info("ECAPA speaker idle watchdog started (ttl=%.0fs).", _spk_idle_ttl())


async def _stop_spk_idle_watchdog() -> None:
    global _spk_idle_task
    if _spk_idle_task is not None:
        _spk_idle_task.cancel()
        try:
            await _spk_idle_task
        except asyncio.CancelledError:
            pass
        _spk_idle_task = None


async def _start_device_probe() -> None:
    """side-14 — resolve per-engine devices in the background. Runs on a worker
    thread (torch import takes seconds); /health reports devices_state='pending'
    until it lands. Fire-and-forget: a probe failure degrades to 'error'."""
    asyncio.create_task(asyncio.to_thread(_run_device_probe))
    # #4995 — load NVML's DLL + build the card map off the event loop so the
    # first /capacity read never pays for it. Same worker-thread shape; kept in
    # this step so the pinned lifespan sequence is unchanged.
    asyncio.create_task(asyncio.to_thread(_DRIVER_MEM.warm))


# --- Host-memory watchdog: soft reclaim + hard process-recycle ---
#
# Logs process RSS each tick (the leak curve — greppable as `sidecar memory:`).
# Two thresholds:
#   * SOFT (SIDECAR_RSS_WARN_MB): force a gc+empty_cache. This reclaims the
#     design-cycle leak (plan 141) but NOT the dominant leak — confirmed
#     2026-05-30: the real driver is VARIABLE-INPUT-SHAPE host-workspace
#     accumulation during generation (fixed-shape batches hold flat; variable
#     ones climb the floor unbounded; CUDA stays flat — pytorch #32596 / the
#     Qwen-leak research report). gc/empty_cache reclaim ~0 against it.
#   * HARD (SIDECAR_RESTART_MB): self-exit so the server's sidecar supervisor
#     (srv-15) respawns a FRESH process — the report-endorsed "process recycling"
#     mitigation, the only thing that reliably bounds a native variable-shape
#     host leak. srv-16 (skip-completed-on-resume) means only the single in-flight
#     chapter re-renders. Keyed on COMMITTED-PRIVATE bytes, not RSS: that's the
#     OOM-relevant metric — the 2026-05-30 crash was ~54 GB committed-private on a
#     64 GB box while RSS lagged ~1.7-1.9x lower, so an RSS-keyed ceiling would
#     have fired too late (private hits the cliff long before RSS reaches it).
#     (This replaces the earlier "never self-exit" stance, correct ONLY before
#     srv-15 added respawn — a bare exit used to just stall the run.)
_MEM_WATCHDOG_INTERVAL = 60.0  # how often to LOG the memory line + run the reclaim
# How often to SAMPLE + evaluate the ceilings — finer than the log cadence so a
# transient committed spike between batches (the leak oscillates ~8→39 GB per
# batch) is OBSERVED and trips the soft recycle promptly, instead of a
# once-a-minute sample landing in a trough and missing it (the 2026-06-02 run
# grazed the soft ceiling for minutes without ever flipping recycle_pending).
_MEM_WATCHDOG_SAMPLE_INTERVAL = 15.0
_mem_watchdog_task: "Optional[asyncio.Task[None]]" = None
_restart_scheduled = False
# srv-17c — drain-before-recycle. `_restart_pending` flips True the moment a
# recycle is scheduled; while it's set, /synthesize + /synthesize-batch fast-fail
# with a (non-poisoned) 503 so no NEW chapter enters the dying process and the
# server's in-worker recovery rides out the respawn. `_inflight_synth` counts
# live synth, transcribe, and embed calls (incremented on the event loop around
# each to_thread offload); the recycle drains it to 0 (bounded by
# SIDECAR_DRAIN_GRACE_MS) before exiting so the in-flight chapter finishes here
# instead of failing. Both are read by the drain thread — a plain int read is
# atomic under the GIL, eventual consistency is all the drain needs.
_restart_pending = False
_inflight_synth = 0
# side-11 item 2 — SOFT recycle signal. Set True by the watchdog once committed
# crosses SIDECAR_RECYCLE_SOFT_MB (below the HARD SIDECAR_RESTART_MB ceiling).
# Advisory only: it does NOT drain or exit — it is surfaced in /health so the
# generation worker can trigger a CLEAN recycle (POST /recycle) between two
# batches or at the chapter boundary, before the hard watchdog would fire
# mid-chapter. Plain bool read under the GIL, no lock (same reasoning as
# _restart_pending above).
_recycle_pending = False


def _disable_mkldnn() -> bool:
    """Whether to set `torch.backends.mkldnn.enabled = False` at model load
    (side-11 variable-shape host-leak probe — see `_apply_torch_perf_flags`).
    Default OFF (opt-in); `SIDECAR_DISABLE_MKLDNN` in {1,true,yes,on} enables it,
    anything else (incl. garbage) keeps it off."""
    raw = os.environ.get("SIDECAR_DISABLE_MKLDNN", "").strip().lower()
    return raw in ("1", "true", "yes", "on")


def _mem_warn_threshold_mb() -> float:
    """RSS (MB) above which the watchdog forces a gc+empty_cache reclaim + warns.
    Default 8192. Override SIDECAR_RSS_WARN_MB; <=0 keeps per-tick logging but
    disables the (largely futile against the variable-shape leak) reclaim."""
    try:
        return float(os.environ.get("SIDECAR_RSS_WARN_MB", "8192"))
    except (TypeError, ValueError):
        return 8192.0


def _process_commit_mb() -> Optional[float]:
    """Committed-private memory in MB — the OOM-relevant metric the recycle keys
    on. The 2026-05-30 crash was ~54 GB committed-private on a 64 GB box while RSS
    sat ~1.7-1.9x lower, so keying on RSS would fire too late. Windows:
    pmem.private. Elsewhere: memory_full_info().uss (the cross-platform private
    analog). None when unavailable — the caller falls back to RSS."""
    if _PROC is None:
        return None
    try:
        private = getattr(_PROC.memory_info(), "private", None)  # Windows pmem.private
        if private is not None:
            return private / 1_000_000.0
    except Exception:
        pass
    try:
        return _PROC.memory_full_info().uss / 1_000_000.0  # Linux / macOS
    except Exception:
        return None


def _cuda_vram_mb() -> tuple[Optional[float], Optional[float], Optional[float]]:
    """(allocated, reserved, total) device VRAM in MB, or (None, None, None) when
    CUDA is unavailable. `reserved` is the caching allocator's footprint — the
    metric the VRAM recycle keys on. On Windows torch has no `expandable_segments`
    (logged at load), so a fragmented reserved pool that creeps past the physical
    card spills into the NVIDIA sysmem fallback and collapses RTF; `empty_cache()`
    can't compact it back, so only a fresh process resets it. That's why a
    reserved-VRAM ceiling (not allocated) is the right recycle trigger.

    Vendor-neutral (AMD phase 2): a ROCm torch build reports `torch.cuda.is_
    available()` True (HIP aliases the CUDA API), so memory_reserved /
    get_device_properties read the AMD card and the VRAM recycle protects ROCm
    boxes the same as NVIDIA. A box with no torch-visible GPU (DirectML-only, or
    torch CUDA/ROCm unavailable) returns (None, None, None) → the ceilings below
    derive to 0 (disabled) and the host-RAM watchdog governs instead (the
    unknown-VRAM fail-safe — never guess a ceiling that could fire on a healthy box)."""
    try:
        import torch  # type: ignore

        if not torch.cuda.is_available():
            return (None, None, None)
        allocated = torch.cuda.memory_allocated() / 1_000_000.0
        reserved = torch.cuda.memory_reserved() / 1_000_000.0
        # #1997 — `allocated`/`reserved` above already read the CURRENT device
        # (torch's no-arg default); `total` must match, or the ratio this feeds
        # to the recycle watchdog mixes two different cards on a multi-GPU box.
        total = torch.cuda.get_device_properties(torch.cuda.current_device()).total_memory / 1_000_000.0
        return (allocated, reserved, total)
    except Exception:
        return (None, None, None)


def _fmt_vram_delta(before: Optional[float], after: Optional[float]) -> str:
    """`<before>-><after>` in whole MB for a log line; `n/a` if either is unknown."""
    if before is None or after is None:
        return "n/a"
    return f"{round(before)}->{round(after)}"


def _fmt_vram_mb(x: Optional[float]) -> str:
    """Whole-MB rendering of one VRAM reading for a log line; `n/a` if unknown."""
    if x is None:
        return "n/a"
    return str(round(x))


# #5874: VRAM peak sampling interval (seconds); deliberately not a config knob.
_VRAM_PEAK_POLL_S = 0.25


class _VramPeakSampler:
    """Background sampler of the peak `memory_allocated` / `memory_reserved`
    (MB, 1e6 bytes) over its own lifetime, for the in-forward peak that the
    before/after point readings in the batch log miss (#5874).

    It samples, so a spike shorter than the poll interval can be missed; it
    reports the peak over the sampler's own lifetime, not torch's global peak
    counter. It never calls `reset_peak_memory_stats` (the admission controller
    resets and reads that device-wide counter for footprint learning, #4163).

    CURRENT-DEVICE-ONLY, like `_cuda_vram_mb()` (#1976): it samples
    `torch.cuda.current_device()`, not necessarily the card the forward runs on
    (e.g. `QWEN_DEVICE=cuda:1` on a two-GPU box). That is deliberate: the
    before/after `vram_alloc_mb` / `vram_reserved_mb` tokens on the same log line
    read the current device too, so the line stays internally consistent."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._torch = None
        self._index = 0
        self._active = False
        self._stopped = False
        self._max_alloc: Optional[float] = None
        self._max_reserved: Optional[float] = None
        self._result: tuple[Optional[float], Optional[float]] = (None, None)

    def start(self) -> None:
        try:
            import torch  # type: ignore

            if not torch.cuda.is_available():
                return
            self._index = torch.cuda.current_device()
            self._torch = torch
            self._active = True
            self._sample()
            self._thread = threading.Thread(
                target=self._run, name="vram-peak-sampler", daemon=True
            )
            self._thread.start()
        except Exception:
            self._active = False

    def _run(self) -> None:
        while not self._stop.wait(_VRAM_PEAK_POLL_S):
            self._sample()

    def _sample(self) -> None:
        # A failed read leaves both maxima unchanged.
        torch = self._torch
        if torch is None:
            return
        try:
            alloc = torch.cuda.memory_allocated(self._index) / 1_000_000.0
            reserved = torch.cuda.memory_reserved(self._index) / 1_000_000.0
        except Exception:
            return
        with self._lock:
            if self._max_alloc is None or alloc > self._max_alloc:
                self._max_alloc = alloc
            if self._max_reserved is None or reserved > self._max_reserved:
                self._max_reserved = reserved

    def stop(self) -> tuple[Optional[float], Optional[float]]:
        """Idempotent. Stops and joins the thread (bounded), takes one final
        sample (the reading immediately after the forward), returns
        `(max_alloc_mb, max_reserved_mb)`; `(None, None)` if inactive or no
        read ever succeeded."""
        if self._stopped:
            return self._result
        self._stopped = True
        if self._active:
            self._stop.set()
            if self._thread is not None:
                self._thread.join(timeout=2.0)
            self._sample()
        with self._lock:
            self._result = (self._max_alloc, self._max_reserved)
        return self._result


def _log_batch_synth_start(model: str, items: list, texts: list, langs: list) -> None:
    """#5874 — the batch that never finishes. Written when the forward begins, so a
    recycle that kills the batch (restart limit, drain-and-exit) still leaves its
    identity in `logs/tts.err.log`; the done/failed lines are never reached then."""
    log.info(
        "qwen batch synth start: model=%s items=%d text_len=%d max_text_len=%d langs=%s",
        model, len(items), sum(len(t) for t in texts),
        max(len(t) for t in texts), ",".join(sorted(set(langs))) or "-",
    )


def _log_batch_synth_failed(
    model: str,
    items: list,
    texts: list,
    langs: list,
    load_ms: float,
    gen_start: float,
    vram_before: tuple,
    peak: tuple,
    err: BaseException,
) -> None:
    """#5578 — the `qwen batch synth failed:` twin of the success line, for a batch
    whose forward raised (an OOM is the batch the telemetry is for). Same tokens as
    `qwen batch synth:` minus `audio_ms`/`rtf` (no wavs came back), plus `error=`;
    the #5874 peak tokens trail `error=`. The caller re-raises; this only logs."""
    vram_after = _cuda_vram_mb()
    log.warning(
        "qwen batch synth failed: model=%s items=%d voices=%d text_len=%d load_ms=%.1f "
        "gen_ms=%.0f max_text_len=%d langs=%s vram_alloc_mb=%s vram_reserved_mb=%s "
        "error=%s vram_peak_alloc_mb=%s vram_peak_reserved_mb=%s",
        model, len(items), len({item.get("voice") for item in items}),
        sum(len(t) for t in texts), load_ms,
        (time.perf_counter() - gen_start) * 1000.0,
        max(len(t) for t in texts), ",".join(sorted(set(langs))) or "-",
        _fmt_vram_delta(vram_before[0], vram_after[0]),
        _fmt_vram_delta(vram_before[1], vram_after[1]),
        type(err).__name__,
        _fmt_vram_mb(peak[0]),
        _fmt_vram_mb(peak[1]),
    )


def _cuda_vram_mb_per_device() -> dict[str, dict[str, float]]:
    """{"cuda:N": {"reserved_mb", "total_mb"}} for every CUDA-API-visible
    device — the multi-GPU-safe complement to `_cuda_vram_mb()` above.

    `_cuda_vram_mb()` deliberately stays current-device-only (it feeds the
    recycle watchdog, which is intentionally scoped that way — see its own
    docstring); it is NOT touched here. But that same current-device reading
    is also what `/health` surfaces as `vram_reserved_mb`, and on a box where
    `torch.cuda.current_device()` isn't device 0 (any code path that called
    `set_device()` elsewhere in the process) that field silently reports the
    WRONG card — measured on #1976's box: `50` while nvidia-smi showed 3587
    MiB reserved on cuda:0. Rather than change the existing scalar field's
    meaning (a live Node consumer reads it, `server/src/routes/sidecar-
    health.ts`) or redesign the health payload, this adds an unambiguous
    per-device breakdown alongside it. Never raises; {} when CUDA is
    unavailable — same fail-open contract as `_cuda_vram_mb`."""
    try:
        import torch  # type: ignore

        if not torch.cuda.is_available():
            return {}
        out: dict[str, dict[str, float]] = {}
        for i in range(torch.cuda.device_count()):
            out[f"cuda:{i}"] = {
                "reserved_mb": torch.cuda.memory_reserved(i) / 1_000_000.0,
                "total_mb": torch.cuda.get_device_properties(i).total_memory / 1_000_000.0,
            }
        return out
    except Exception:
        return {}


def _cuda_memory_stats_per_device() -> dict[str, dict[str, int]]:
    """{"cuda:N"|"rocm:N": {"reserved", "allocated", "inactive_split",
    "num_alloc_retries"}} for every CUDA-API-visible device, sourced from
    `torch.cuda.memory_stats(i)` (#2423 — instrument for #1996's design
    question).

    Neither `_cuda_vram_mb_per_device` above (only `reserved_mb`/`total_mb`)
    nor `debug_memory`'s `cuda` block (current-device-only, no
    `inactive_split`) can discriminate #1996's two candidate causes:
    uncollected cache (a scheduled reclaim fixes it) vs allocator
    fragmentation (`empty_cache()` can never return it) — `inactive_split`
    is the field that tells them apart. Values are raw units straight from
    `memory_stats` (bytes for the byte-valued keys, a count for
    `num_alloc_retries`) — deliberately NOT converted to MB like the
    neighboring `_mb` fields, since these are new keys with their own
    semantics, not a replacement for them.

    Device keys use `probe_capacity`'s `{kind}:{i}` format (`kind = "rocm"
    if _cuda_is_rocm() else "cuda"`), NOT a hardcoded `cuda:` prefix like
    `_cuda_vram_mb_per_device` — copying that pattern would mislabel an
    AMD/ROCm box's devices. `torch.cuda.memory_stats` is a CUDA/ROCm-only
    API, so non-GPU kinds (`cpu`, `mps`) are simply never emitted here.

    Never raises; {} when CUDA is unavailable — same fail-open contract as
    `_cuda_vram_mb_per_device`."""
    try:
        import torch  # type: ignore

        if not torch.cuda.is_available():
            return {}
        kind = "rocm" if _cuda_is_rocm() else "cuda"
        out: dict[str, dict[str, int]] = {}
        for i in range(torch.cuda.device_count()):
            stats = torch.cuda.memory_stats(i)
            out[f"{kind}:{i}"] = {
                "reserved": stats.get("reserved_bytes.all.current", 0),
                "allocated": stats.get("allocated_bytes.all.current", 0),
                "inactive_split": stats.get("inactive_split_bytes.all.current", 0),
                "num_alloc_retries": stats.get("num_alloc_retries", 0),
            }
        return out
    except Exception:
        return {}


class DeviceLedger:
    """Thread-safe per-card VRAM reader wrapping the Wave-1 sampler
    (_sample_card). Read from three thread contexts (the _memory_watchdog
    asyncio loop, /health+/devices' sync threadpool threads, to_thread
    workers) — ONE threading.Lock serialises every sample so concurrent
    readers never race torch's CUDA context.

    NEVER caches an index across calls without re-validating it: every sample
    re-resolves get_device_properties(idx) and asserts its uuid still matches
    what was seen at that index on a PRIOR sample. A driver/OS renumber (rare,
    but explicitly called out by the spec) would otherwise have a cached idx
    silently read the WRONG physical card. A uuid mismatch reports the card as
    vanished (ceiling 0 downstream) — never silently substituted.

    CAVEAT (raised by a round-2 adversarial review, not fixed here — see Task
    9's on-box checklist): this guarantee depends on torch actually exposing
    a real per-card uuid via get_device_properties(idx).uuid. _sample_card
    (Wave 1; moved near _resolve_uuid_to_index in Plan 2a — see its docstring)
    falls back to a synthetic f"idx-{idx}" string when
    that attribute is absent — on a torch build/driver where it's absent, the
    fallback uuid is DERIVED FROM THE INDEX ITSELF, so a renumber can never
    produce a mismatch and this detection silently no-ops. Confirm real uuids
    are present on the target box during Task 9's on-box acceptance before
    trusting this guarantee in production; if they're absent, this class's
    "never substitutes a renumbered card" claim only holds when torch exposes
    uuids, not unconditionally.

    `_sample_locked` factors the no-lock-acquisition body out of `sample`/
    `sample_all` so `sample_all` can loop calling it WITHOUT re-entering the
    (non-reentrant) lock — `sample_all` calling the public `sample()` while
    already holding `self._lock` would deadlock."""

    def __init__(self, torch_module: Any = None) -> None:
        self._lock = threading.Lock()
        self._torch_module = torch_module  # injectable for tests
        self._known_uuids: dict[int, str] = {}  # idx -> uuid last seen at that idx
        self._card_locks: dict[int, threading.Lock] = {}  # Task 5 consumes this

    def _torch(self) -> Any:
        if self._torch_module is not None:
            return self._torch_module
        import torch  # type: ignore
        return torch

    def _sample_locked(self, tm: Any, idx: int) -> Optional[dict]:
        """Body of sample(); caller MUST already hold self._lock."""
        try:
            if not tm.cuda.is_available() or idx >= tm.cuda.device_count():
                return None
            row = _sample_card(idx, tm)
        except Exception:
            return None
        seen = self._known_uuids.get(idx)
        if seen is None:
            self._known_uuids[idx] = row["uuid"]
        elif seen != row["uuid"]:
            # Renumbered: flag THIS sample as vanished (never silently
            # substitute the old reading for the new card), but re-seed the
            # known uuid so the watchdog resumes protecting whatever card is
            # now physically at this index on the NEXT sample — otherwise a
            # renumber permanently blinds _check_per_card_ceilings to this
            # idx for the rest of the process, losing OOM protection on a
            # card that's present and correctly enumerated.
            self._known_uuids[idx] = row["uuid"]
            return None
        return row

    def sample(self, idx: int) -> Optional[dict]:
        with self._lock:
            return self._sample_locked(self._torch(), idx)

    def sample_all(self) -> list[dict]:
        with self._lock:
            tm = self._torch()
            try:
                n = tm.cuda.device_count() if tm.cuda.is_available() else 0
            except Exception:
                n = 0
            out = []
            for i in range(n):
                row = self._sample_locked(tm, i)
                if row is not None:
                    out.append(row)
            return out

    def card_lock(self, idx: int) -> threading.Lock:
        """Per-card mutex for a check-residency->evict->load sequence sharing
        this card (Task 5). Lazily created; one Lock per idx for the process
        lifetime — cards don't appear/disappear mid-process on a supported box."""
        with self._lock:
            lock = self._card_locks.get(idx)
            if lock is None:
                lock = threading.Lock()
                self._card_locks[idx] = lock
            return lock


_DEVICE_LEDGER = DeviceLedger()


# Reserved-VRAM recycle fractions of device total (defaults; absolute MB env
# overrides below). Soft flags a clean recycle; hard self-exits. Both
# key on RESERVED crossing the card — the spill trigger on Windows.
_VRAM_SOFT_FRACTION = 0.90
_VRAM_HARD_FRACTION = 0.98


def _memory_guard_override_mb(name: str) -> Optional[float]:
    """The override (MB) of one of the three memory guards, or None for the
    automatic value: unset, unreadable and 0 are automatic (#6775). Below 0 is
    off, returned as 0; so are nan and inf, which /health cannot serialise."""
    try:
        mb = float(os.environ.get(name, ""))
    except ValueError:
        return None
    if mb == 0:
        return None
    return mb if math.isfinite(mb) and mb > 0 else 0.0


def _vram_recycle_soft_threshold_mb(total_mb: Optional[float]) -> float:
    """Reserved-VRAM (MB) at which the watchdog sets `recycle_pending` (the SAME
    flag the host soft-recycle uses, so the server's clean recycle
    fires unchanged). Default = `_VRAM_SOFT_FRACTION` × device total (auto-scales
    to the card). Override SIDECAR_VRAM_RECYCLE_SOFT_MB (absolute MB; 0 = auto,
    -1 = off). Automatic with no readable total → 0 (disabled)."""
    override = _memory_guard_override_mb("SIDECAR_VRAM_RECYCLE_SOFT_MB")
    if override is not None:
        return override
    if total_mb and total_mb > 0:
        return _VRAM_SOFT_FRACTION * total_mb
    return 0.0


def _vram_restart_threshold_mb(total_mb: Optional[float]) -> float:
    """Reserved-VRAM (MB) HARD ceiling → self-exit (code 43) so the supervisor
    respawns a fresh CUDA context (the only thing that resets a spilled pool).
    Default = `_VRAM_HARD_FRACTION` × device total. Override
    SIDECAR_VRAM_RESTART_MB (absolute MB; 0 = auto, -1 = off; the per-card
    check in `_check_per_card_ceilings` does not read it). Automatic with no
    readable total → 0 (disabled)."""
    override = _memory_guard_override_mb("SIDECAR_VRAM_RESTART_MB")
    if override is not None:
        return override
    if total_mb and total_mb > 0:
        return _VRAM_HARD_FRACTION * total_mb
    return 0.0


def _sidecar_vram_free_floor_mb() -> float:
    """Absolute per-card free-VRAM floor (MB) — the ONLY OOM guard for an
    ORT/CT2-only card (Kokoro/Whisper), which never shows up in torch's
    reserved-memory metric. Deliberately ABSOLUTE, not a fraction: a
    fraction-based floor would self-satisfy on an idle low-VRAM display card
    and never trip. Default 1024 MB (Round 5 decision — tune during Wave 2
    on-box acceptance, not before); override SIDECAR_VRAM_FREE_FLOOR_MB."""
    env = os.environ.get("SIDECAR_VRAM_FREE_FLOOR_MB")
    if env is not None:
        try:
            return float(env)
        except (TypeError, ValueError):
            pass
    return 1024.0


def _card_reserved_ceiling_mb(total_mb: float) -> float:
    """Per-card reserved-VRAM HARD ceiling — the same _VRAM_HARD_FRACTION
    already used for the device-0 scalar ceiling, applied per-card."""
    return _VRAM_HARD_FRACTION * total_mb if total_mb and total_mb > 0 else 0.0


# A card with at least this much torch-RESERVED VRAM is "torch-managed": torch's
# caching allocator is actively working the card, so driver-free legitimately
# dips near 0 at batch peaks (allocator grabs as needed; reserved + CUDA context
# + display compositor ≈ the whole card). The free floor below must NOT apply
# there — it read a routine 1.7B batch peak as OOM and hard-recycled mid-chapter
# every few minutes (all 6 recycles on 2026-07-06; the recycle-storm breaker
# then paused the queue). Torch-managed cards keep the reserved-VRAM ceilings.
# KNOWN TRADEOFF (review 2026-07-06): non-torch VRAM growth (ORT/CT2) on a
# torch-ACTIVE card is now unguarded — the reserved ceiling is blind to it and
# the floor is skipped. Accepted: on a torch-active card "free < floor" is the
# NORMAL steady state, so the floor could never guard that mix without the very
# false-positive storm this fixes; the co-resident ORT engines are also small
# and bounded (Kokoro ~1 GB, ASR int8 ~150–400 MB, both idle-evicted).
_TORCH_ACTIVE_RESERVED_MB = 256.0


def _check_per_card_ceilings(ledger: "DeviceLedger", torch_module: Any = None) -> Optional[dict]:
    """OR-rule per-card breach: for each visible card, freshly sampled via the
    ledger, breach if EITHER (torch-only) reserved VRAM crosses THIS card's own
    fraction ceiling OR — on a card torch is NOT actively managing — free_mb
    falls below the absolute floor. The floor is the ORT/CT2-only guard
    (Kokoro/Whisper VRAM is invisible to torch's reserved metric — see
    _sidecar_vram_free_floor_mb); on a torch-active card low driver-free is a
    NORMAL batch peak and the reserved ceiling owns OOM protection instead.
    Returns the FIRST breaching card's {uuid, idx, reason, metric_mb,
    threshold_mb} (metric/threshold are the breaching reading and its limit, so
    the caller's log names real numbers), or None. Each card's readings are
    independently fresh — never a stale/cached value from another card's check."""
    floor = _sidecar_vram_free_floor_mb()
    for card in ledger.sample_all():
        reserved: Optional[float] = None
        try:
            tm = torch_module
            if tm is None:
                import torch as tm  # type: ignore
            reserved = tm.cuda.memory_reserved(card["idx"]) / 1_000_000.0
            ceiling = _card_reserved_ceiling_mb(card["total_mb"])
            if ceiling > 0 and reserved >= ceiling:
                return {
                    "uuid": card["uuid"], "idx": card["idx"],
                    "reason": "reserved_vram_ceiling",
                    "metric_mb": reserved, "threshold_mb": ceiling,
                }
        except Exception:
            reserved = None  # torch unreadable → treat the card as non-torch below
        torch_active = reserved is not None and reserved >= _TORCH_ACTIVE_RESERVED_MB
        if not torch_active and card["free_mb"] < floor:
            return {
                "uuid": card["uuid"], "idx": card["idx"],
                "reason": "driver_free_floor",
                "metric_mb": card["free_mb"], "threshold_mb": floor,
            }
    return None


# #6775 (owner, 2026-12-29): the automatic RAM limit is never below this. With the
# Qwen 1.7B model a render passes 24 GB about 3 minutes after the load and levels off
# at about 30 GB (docs/testing/onbox-2026-12-11/M4A-rerun-logs/sidecar-tts.err.log);
# 70% of 16 GB is about 12 GB.
_MEM_RESTART_AUTO_FLOOR_MB = 32000.0


def _mem_restart_threshold_mb() -> float:
    """Committed-private (MB) at which the sidecar self-exits for the supervisor
    to respawn it (process recycling). Default = 70% of total physical RAM, at
    least 32 GB, so it scales with the box (~45 GB on 64 GB) — below the ~85% commit cliff that
    crashed the run on 2026-05-30 (private ~54 GB), with margin for the watchdog's
    60 s sampling. Override SIDECAR_RESTART_MB (absolute MB; 0 = auto, -1 = off).
    Returns 0 (disabled) when psutil can't read total RAM and no override is
    set — never guess a ceiling that might fire on a healthy box."""
    override = _memory_guard_override_mb("SIDECAR_RESTART_MB")
    if override is not None:
        return override
    if psutil is not None:
        try:
            total_mb = psutil.virtual_memory().total / 1_000_000.0
            return max(0.70 * total_mb, _MEM_RESTART_AUTO_FLOOR_MB)
        except Exception:
            return 0.0
    return 0.0


def _mem_recycle_soft_threshold_mb() -> float:
    """Committed-private (MB) at which the sidecar sets `recycle_pending` in
    /health (the side-11 item-2 SOFT signal — does NOT exit). The generation
    worker reads it and triggers a CLEAN recycle between two batches or at the
    chapter boundary, so the recycle lands with nothing in flight and EARLIER
    than the hard ceiling
    (sustained RTF). Default 0 (DISABLED) — opt-in until a live GPU run tunes it
    (same default-OFF convention as SIDECAR_DISABLE_MKLDNN). Override
    SIDECAR_RECYCLE_SOFT_MB (absolute MB); <=0 / garbage → 0 (disabled).
    Recommended live value: a few GB below SIDECAR_RESTART_MB."""
    try:
        return float(os.environ.get("SIDECAR_RECYCLE_SOFT_MB", "0"))
    except (TypeError, ValueError):
        return 0.0


def _should_restart(commit_mb: float, threshold_mb: float) -> bool:
    """Pure decision: recycle when a positive ceiling is set and committed
    memory meets it."""
    return threshold_mb > 0 and commit_mb >= threshold_mb


def _should_soft_recycle(commit_mb: float, soft_mb: float, hard_mb: float) -> bool:
    """Pure decision for the SOFT recycle signal (side-11 item 2): flag a
    pending recycle when a positive soft ceiling is set and committed meets it,
    but ONLY while still below the hard ceiling. At/above the hard ceiling the
    watchdog's existing hard branch owns the exit, so the two thresholds never
    race."""
    return soft_mb > 0 and commit_mb >= soft_mb and not _should_restart(commit_mb, hard_mb)


def _restart_now(exit_code: int = _RESTART_EXIT_CODE) -> None:  # pragma: no cover - hard process exit; patched in tests
    os._exit(exit_code)


def _drain_grace_ms() -> int:
    """Max ms to wait for in-flight synth to drain before a recycle self-exit
    (srv-17c). Default 180000 — comfortably covers a long chapter so the
    in-flight one finishes here instead of failing on the server. 0 disables
    draining → immediate exit (the pre-srv-17c behaviour). Override
    SIDECAR_DRAIN_GRACE_MS; garbage falls back to the default."""
    try:
        return int(os.environ.get("SIDECAR_DRAIN_GRACE_MS", "180000"))
    except (TypeError, ValueError):
        return 180000


# side-13 — cap synth input length. The server sends one item per sentence, so a
# real payload is a few hundred chars; a pathological item (a manuscript-parse
# bug, a run-on "sentence", or a degenerate back-matter blob) can drive unbounded
# CPU/VRAM and hang the synth call for the full 600s server timeout (the
# 2026-05-31 ch29 ChapterSynthTimeoutError). A generous cap fails such input FAST
# with a 400 (non-transient → the server skips the chapter) instead of a 10-min
# hang, and the 400 carries the offending length so the bad input is identifiable.
_DEFAULT_MAX_TEXT_LENGTH = 8000


def _max_text_length() -> int:
    """Max characters allowed in a single synth item's `text`. Default 8000
    (well above any real per-sentence payload); override MAX_TEXT_LENGTH. A
    value <= 0 disables the cap. Garbage falls back to the default."""
    try:
        return int(os.environ.get("MAX_TEXT_LENGTH", str(_DEFAULT_MAX_TEXT_LENGTH)))
    except (TypeError, ValueError):
        return _DEFAULT_MAX_TEXT_LENGTH


def _drain_then_restart(grace_ms: int, exit_code: int = _RESTART_EXIT_CODE) -> None:
    """Wait (bounded by `grace_ms`) for `_inflight_synth` to reach 0, then arm the
    flush-delayed hard exit. Runs on a daemon thread so it never needs an event
    loop (the watchdog schedules it; tests call _schedule_restart_exit directly).
    Best-effort: if the grace expires with synth still running we exit anyway —
    the server's srv-17c in-worker recovery re-renders that chapter."""
    waited_ms = 0
    poll_ms = 500
    while grace_ms > 0 and _inflight_synth > 0 and waited_ms < grace_ms:
        time.sleep(poll_ms / 1000.0)
        waited_ms += poll_ms
    if _inflight_synth > 0:
        log.warning(
            "sidecar recycle: drain grace %dms expired with %d synth still in-flight "
            "— self-exiting anyway (the server re-renders the in-flight chapter).",
            grace_ms, _inflight_synth,
        )
    else:
        log.info("sidecar recycle: in-flight synth drained — self-exiting now.")
    threading.Timer(_POISON_EXIT_DELAY_MS / 1000.0, _restart_now, args=(exit_code,)).start()


_last_restart_card: Optional[dict] = None

_RESTART_BREADCRUMB_PATH = os.path.join(os.path.dirname(__file__), ".run", "last-restart-trip.json")


def _write_restart_breadcrumb(card: Optional[dict], metric_label: str) -> None:
    """Best-effort persisted trip info so the NODE SUPERVISOR (a separate,
    longer-lived process) can learn WHICH CARD triggered a code-43 self-exit —
    onChildExit only gets (code, signal), no card. Written synchronously
    BEFORE the drain thread starts, so it's on disk well before this process
    can vanish. A write failure here must never block the exit path — logged
    and swallowed, since Plan 2's auto-revert simply lacks card info for that
    one trip if it can't be written.

    Also persists the full device enumeration (`devices`), not just this
    card's resident-engine names — found in review (PR #3113 pass 3): the
    Node-side auto-revert that consumes this breadcrumb needs to pick a
    DIFFERENT card with free VRAM, but by the time it runs the sidecar
    process that could answer a live `/devices` query is the one that just
    exited. `_enumerate_cuda_devices()` is already called here for the
    resident-engine lookup one line below — this is the one moment its full
    per-card free-VRAM reading is available at zero extra cost, since it is
    computed from the box's live state a moment before the crash rather than
    fetched after it."""
    try:
        # #6775: drop the last exit's record first, so a failed write below cannot
        # leave it to describe this exit (its reason, card or devices).
        with contextlib.suppress(FileNotFoundError):
            os.remove(_RESTART_BREADCRUMB_PATH)
        os.makedirs(os.path.dirname(_RESTART_BREADCRUMB_PATH), exist_ok=True)
        resident = []
        devices: list[dict] = []
        if card is not None:
            devices = _enumerate_cuda_devices()
            by_card = _resident_engines_by_card(devices)
            resident = [r["engine"] for r in by_card.get(card["idx"], [])]
        body = json.dumps({
            "card": card,
            "reason": metric_label,
            "residentEngines": resident,
            "devices": devices,
            "ts": time.time(),
        })
        # Write-then-rename: os.replace is atomic on the same volume (POSIX and
        # Windows both), so a hard kill mid-write can never leave a truncated/
        # partial breadcrumb for the reader to trip over — the very trip that
        # most needs this diagnostic (a crash severe enough to interrupt this
        # write) is exactly the one a torn file would otherwise degrade.
        tmp_path = f"{_RESTART_BREADCRUMB_PATH}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as f:
            f.write(body)
        os.replace(tmp_path, _RESTART_BREADCRUMB_PATH)
    except Exception as e:
        log.warning("could not write restart breadcrumb (%s) — a downstream auto-revert will lack card info for this trip.", e)


def _schedule_recycle_exit(
    exit_code: int, log_message: str, breadcrumb_reason: str, card: Optional[dict] = None,
) -> bool:
    """Shared idempotent-schedule + breadcrumb + drain + hard-exit flow behind
    every self-recycle trigger (memory-watchdog ceilings, the Qwen load-fault
    self-recycle, and any future trigger). Flips `_restart_pending` (new synth
    now fast-fails 503) and hands off to a drain thread that waits out any
    in-flight chapter/design (srv-17c) before the flush-delayed exit at
    `exit_code`. Idempotent across ALL triggers (a later call is a no-op)
    since at most one restart may ever be in flight regardless of cause.
    Returns True if this call scheduled the exit, False if one was already
    pending. Callers own their own pre-formatted `log_message` (the metric-
    breach vs load-fault framings read very differently) and `breadcrumb_reason`."""
    global _restart_scheduled, _restart_pending, _last_restart_card
    if _restart_scheduled:
        return False
    _restart_scheduled = True
    _restart_pending = True
    _last_restart_card = card
    _write_restart_breadcrumb(card, breadcrumb_reason)
    grace_ms = _drain_grace_ms()
    log.warning(log_message)
    threading.Thread(target=_drain_then_restart, args=(grace_ms, exit_code), daemon=True).start()
    return True


def _schedule_restart_exit(
    metric_mb: float, threshold_mb: float, metric_label: str = "committed memory",
    card: Optional[dict] = None,
) -> None:
    """Schedule a single hard self-exit so srv-15 respawns a fresh sidecar.
    Idempotent (a later over-ceiling tick won't double-schedule — see
    `_schedule_recycle_exit`). `metric_label` names the ceiling that tripped
    (host "host RAM" vs "reserved VRAM") so the log says which one
    fired. `card` is None for the pre-existing host-RAM/device-0-VRAM
    triggers, and the breaching card's dict for a per-card trigger."""
    card_suffix = f" (card {card['idx']})" if card else ""
    _schedule_recycle_exit(
        _RESTART_EXIT_CODE,
        (
            # "breached ... limit" is deliberately direction-NEUTRAL: reserved-VRAM
            # trips are metric ABOVE ceiling, driver_free_floor trips are free
            # BELOW floor — the old "crossed the restart ceiling" wording read
            # backwards for the floor case (review finding, 2026-07-06).
            f"sidecar {metric_label} {metric_mb:.0f}MB breached the restart limit "
            f"{threshold_mb:.0f}MB{card_suffix} — "
            f"draining {_inflight_synth} in-flight synth (grace {_drain_grace_ms()}ms) "
            f"then self-exiting (code {_RESTART_EXIT_CODE}) so the server respawns a "
            "fresh process. Completed chapters are skipped (srv-16); the in-flight "
            "chapter finishes here or is re-rendered by the server (srv-17c). Raise "
            "the ceiling to recycle less often."
        ),
        metric_label,
        card=card,
    )


def _schedule_model_load_fault_restart(model_id: str, detail: str) -> None:
    """Schedule a self-exit after a Qwen model-load fault that in-process
    retries could NOT clear — the intermittent "Cannot copy out of meta
    tensor; no data!" `.to(device)` failure in `_load_qwen_model` (recurring
    since 2026-05-26: some submodule the checkpoint doesn't cover lands on the
    meta device even without `device_map`). `_load_qwen_model` now
    retries the load in-process first (`_QWEN_META_LOAD_ATTEMPTS`) because a
    fresh from_pretrained in the same process usually clears it; this recycle
    is the LAST resort, reached only when every attempt hit the fault. Shares
    `_schedule_recycle_exit`'s idempotent-schedule + drain + hard-exit flow
    with `_schedule_restart_exit` (so at most one restart is ever in flight
    regardless of trigger), but uses `_MODEL_LOAD_FAULT_EXIT_CODE` instead of
    `_RESTART_EXIT_CODE` so the Node supervisor's code-43 streak-trip ("device
    structurally too small") never fires for this unrelated fault class."""
    _schedule_recycle_exit(
        _MODEL_LOAD_FAULT_EXIT_CODE,
        (
            f"Qwen model={model_id} failed to load ({detail}) — the known "
            "intermittent meta-tensor load fault persisted across all in-process "
            f"retries ({_QWEN_META_LOAD_ATTEMPTS}); a fresh process is known to clear it. "
            f"Draining {_inflight_synth} in-flight synth (grace {_drain_grace_ms()}ms) "
            f"then self-exiting (code {_MODEL_LOAD_FAULT_EXIT_CODE}) so the server "
            "respawns a clean sidecar."
        ),
        f"qwen model-load fault ({model_id})",
    )


async def _memory_watchdog() -> None:
    """See the block comment above. Never dies on a transient error.

    Watches TWO independent pressures, each with a soft+hard tier:
      * HOST committed-private RAM — the variable-shape side-11 leak (the
        2026-05-30 OOM). Hard self-exits; soft flags `recycle_pending`.
      * RESERVED VRAM — a reload/fragmentation pool creeping past the card and
        spilling into the Windows sysmem fallback (the 2026-06-01 reload spill).
        Same soft/hard tiers, SAME `recycle_pending` flag so the server's
        clean recycle fires unchanged.
    Both hard branches are evaluated before either soft branch so a hard ceiling
    never races the soft signal."""
    global _recycle_pending
    warn_threshold = _mem_warn_threshold_mb()
    restart_threshold = _mem_restart_threshold_mb()
    soft_threshold = _mem_recycle_soft_threshold_mb()
    # Rolling peaks across the (slower) log window — reported on the periodic log
    # line so the operator sees how high committed/VRAM spiked between samples,
    # even though the recycle DECISION is made per-sample below.
    commit_peak = 0.0
    vram_peak = 0.0
    elapsed_since_log = 0.0
    while True:
        try:
            await asyncio.sleep(_MEM_WATCHDOG_SAMPLE_INTERVAL)
            mem = _process_mem()
            rss = mem.get("rss_mb", 0.0)
            if not rss:
                continue  # psutil unavailable — nothing to report
            commit = _process_commit_mb()
            _vram_alloc, vram_reserved, vram_total = _cuda_vram_mb()
            vram_soft = _vram_recycle_soft_threshold_mb(vram_total)
            vram_hard = _vram_restart_threshold_mb(vram_total)
            # HARD ceilings first (host then VRAM) — recycling is the only
            # effective lever against the variable-shape leak / spilled pool, so
            # don't waste a tick on the futile soft reclaim once at a ceiling.
            # Host keys on committed-private (the OOM metric), falling back to RSS.
            # Evaluated EACH sample (every _MEM_WATCHDOG_SAMPLE_INTERVAL) so a
            # spike is caught promptly, not once a minute.
            recycle_metric = commit if commit is not None else rss
            commit_peak = max(commit_peak, recycle_metric)
            if vram_reserved is not None:
                vram_peak = max(vram_peak, vram_reserved)
            if _should_restart(recycle_metric, restart_threshold):
                _schedule_restart_exit(recycle_metric, restart_threshold, "host RAM")
                continue
            if vram_reserved is not None and _should_restart(vram_reserved, vram_hard):
                _schedule_restart_exit(vram_reserved, vram_hard, "reserved VRAM")
                continue
            per_card_breach = _check_per_card_ceilings(_DEVICE_LEDGER)
            if per_card_breach is not None:
                # Pass the breaching reading + its limit so the trip log names
                # real numbers (this line used to print "0MB crossed ... 0MB",
                # which hid that every 2026-07-06 recycle was the same guard).
                _schedule_restart_exit(
                    per_card_breach.get("metric_mb", 0.0),
                    per_card_breach.get("threshold_mb", 0.0),
                    f"card {per_card_breach['idx']} {per_card_breach['reason']}",
                    card=per_card_breach,
                )
                continue
            # SOFT recycle: below the hard ceilings, flag a pending recycle so the
            # generation worker recycles cleanly between batches or chapters. Set
            # once; no drain, no exit here — the hard branches remain the backstop.
            if _should_soft_recycle(recycle_metric, soft_threshold, restart_threshold):
                if not _recycle_pending:
                    _recycle_pending = True
                    log.warning(
                        "sidecar committed %.0fMB crossed the SOFT recycle threshold "
                        "%.0fMB (hard ceiling %.0fMB) — surfacing recycle_pending in "
                        "/health so the server recycles between batches or chapters. "
                        "No exit here (the hard watchdog remains the backstop).",
                        recycle_metric, soft_threshold, restart_threshold,
                    )
            if vram_reserved is not None and _should_soft_recycle(
                vram_reserved, vram_soft, vram_hard
            ):
                if not _recycle_pending:
                    _recycle_pending = True
                    log.warning(
                        "sidecar reserved VRAM %.0fMB crossed the SOFT recycle threshold "
                        "%.0fMB (hard ceiling %.0fMB, card %.0fMB) — surfacing "
                        "recycle_pending so the server recycles between batches or "
                        "chapters, before the pool spills into host RAM. No exit here.",
                        vram_reserved, vram_soft, vram_hard, vram_total or 0.0,
                    )
            # Throttled (every _MEM_WATCHDOG_INTERVAL): the memory log line, the
            # VRAM-spill alarm, and the (heavier, mostly-futile) gc reclaim — none
            # of which need to run on every fine sample.
            elapsed_since_log += _MEM_WATCHDOG_SAMPLE_INTERVAL
            if elapsed_since_log >= _MEM_WATCHDOG_INTERVAL:
                elapsed_since_log = 0.0
                log.info(
                    "sidecar memory: rss=%.0fMB%s%s",
                    rss,
                    f" committed={commit:.0f}MB (peak {commit_peak:.0f}MB)"
                    if commit is not None
                    else "",
                    f" vram_reserved={vram_reserved:.0f}/{vram_total:.0f}MB (peak {vram_peak:.0f}MB)"
                    if vram_reserved is not None and vram_total is not None
                    else "",
                )
                # Loud, distinct alarm when reserved VRAM has already crossed the
                # physical card: on Windows that means the NVIDIA "CUDA – Sysmem
                # Fallback Policy" is mapping the overflow into host RAM, so the GPU
                # thrashes over PCIe at ~100% util (RTF collapse) instead of OOM-ing.
                # The hard branch above recycles us out of it, but the durable fix is
                # to disable sysmem fallback for python.exe (see the sidecar README).
                if (
                    vram_reserved is not None
                    and vram_total is not None
                    and vram_reserved > vram_total
                ):
                    log.warning(
                        "sidecar VRAM SPILL: reserved %.0fMB exceeds the %.0fMB card — "
                        "NVIDIA sysmem fallback is mapping VRAM into host RAM (GPU is "
                        "thrashing, not OOM-ing). Recycling will clear it; disable "
                        "'CUDA – Sysmem Fallback Policy' for python.exe to prevent it.",
                        vram_reserved, vram_total,
                    )
                if warn_threshold > 0 and rss >= warn_threshold:
                    await asyncio.to_thread(_reclaim_host_and_vram)
                    after = _process_mem().get("rss_mb", rss)
                    log.warning(
                        "sidecar memory crossed %.0fMB (rss=%.0fMB) — forced "
                        "gc+empty_cache reclaimed %.0fMB (now %.0fMB). If this "
                        "recurs the leak is outliving model unload (expected for the "
                        "variable-shape leak; the restart ceiling is the real guard).",
                        warn_threshold, rss, rss - after, after,
                    )
                commit_peak = recycle_metric
                vram_peak = vram_reserved if vram_reserved is not None else 0.0
        except asyncio.CancelledError:
            raise
        except Exception as e:  # a watchdog must never die on a transient error
            log.warning("sidecar memory watchdog tick failed (%s).", e)


async def _start_memory_watchdog() -> None:
    """Launch the host-memory watchdog (see _memory_watchdog)."""
    global _mem_watchdog_task
    _mem_watchdog_task = asyncio.create_task(_memory_watchdog())
    restart = _mem_restart_threshold_mb()
    soft = _mem_recycle_soft_threshold_mb()
    _a, _r, vram_total = _cuda_vram_mb()
    vram_soft = _vram_recycle_soft_threshold_mb(vram_total)
    vram_hard = _vram_restart_threshold_mb(vram_total)
    log.info(
        "sidecar memory watchdog started (warn/reclaim at %.0fMB rss; "
        "host soft-recycle at %s, process-recycle at %s; "
        "VRAM soft-recycle at %s, process-recycle at %s).",
        _mem_warn_threshold_mb(),
        f"{soft:.0f}MB committed" if soft > 0 else "DISABLED",
        f"{restart:.0f}MB committed" if restart > 0 else "DISABLED",
        f"{vram_soft:.0f}MB reserved" if vram_soft > 0 else "DISABLED",
        f"{vram_hard:.0f}MB reserved" if vram_hard > 0 else "DISABLED",
    )


async def _stop_memory_watchdog() -> None:
    global _mem_watchdog_task
    if _mem_watchdog_task is not None:
        _mem_watchdog_task.cancel()
        try:
            await _mem_watchdog_task
        except asyncio.CancelledError:
            pass
        _mem_watchdog_task = None


def _import_tts_api_for_pin() -> None:
    """Synchronous half of `_pin_coqui_import_order`, run via `to_thread`.
    A bare `import` statement — its only job is the ordering side effect of
    pulling `TTS.api` (and therefore `transformers`/`torch`) into
    `sys.modules` before anything else (namely `SpeakerEngine._load_on`'s
    ECAPA import) gets a chance to.

    The `to_thread` offload buys nothing here and is NOT a latency
    optimisation (#1962 review finding 5): this runs inside `_lifespan`
    startup, where nothing else is scheduled and uvicorn has not yet bound
    the listening socket, so `await`ing it blocks boot exactly as a direct
    call would. Measured: 14.6 s before /health answers, versus 2.9 s with
    the pin skipped. The cost is "sidecar unreachable", not "sidecar slow" —
    do not assume /health responds during this import."""
    prepare_coqui_import()
    import TTS.api  # noqa: F401


async def _pin_coqui_import_order() -> None:
    """(#1944) Belt-and-braces defense in depth alongside
    `_disarm_speechbrain_lazy_modules`: synchronously import `TTS.api` during
    startup, before ECAPA (or anything else) can import speechbrain and plant
    its lazy-proxy modules in `sys.modules`. Measured on-box: importing
    `TTS.api` first avoids the collision entirely; a narrow pre-import of a
    single torch submodule does NOT (`TTS.api`'s own import reaches other
    inspect/`custom_op` paths) — only the full ordering works. See #1944's
    implementation brief for the measured evidence; do not reintroduce the
    narrow-pre-import candidate.

    Behind COQUI_PIN_IMPORT_ORDER (registry key tts.coqui.pinImportOrder),
    default ON — but gated on this install ACTUALLY USING COQUI, see below.
    The pin costs real startup latency, which is why
    `CoquiEngine._ensure_loaded`'s normal lazy-import design exists in the
    first place (so the process can start, and /health respond, before the
    heavy ML deps load). Turning it off leaves
    `_disarm_speechbrain_lazy_modules` (called from `SpeakerEngine._load_on`)
    as the remaining protection.

    **Weights-gated (#1962 review finding 2).** Measured on this box: the pin
    holds the listening socket CLOSED for 14.6 s versus 2.9 s without it —
    uvicorn binds only after lifespan startup returns, so the cost is
    "sidecar unreachable", not "sidecar slow". Paying +11.7 s on every boot
    for every install would tax Qwen-only and Kokoro-only users, who can
    never hit a collision that requires BOTH cloning (which calls /embed) and
    Coqui rendering. So the package being importable is not the gate — the
    XTTS v2 WEIGHTS being on disk is.

    (#1965 corrects the reason this docstring used to give. It claimed
    `coqui-tts` "ships as an ordinary dependency and is always present", which
    is false: `coqui-tts` appears in no requirements file's install lines, and
    both `requirements/nvidia-cuda.txt:4` and `requirements/amd-rocm.txt:7` say
    Coqui is opt-in, pip-installed from the Model Manager. The gate is still
    correct, but by CORRELATION rather than by the package being universal —
    the same Model Manager action installs the package and fetches the ~2 GB
    `model.pth`, so weights-present implies package-present in practice, while
    the weights are the stricter and more durable "this install uses Coqui"
    signal (a package can linger after the weights are purged). Note the
    package check above still runs first and still skips the pin on its own;
    the weights check only narrows it further.)

    Same reasoning that flipped PRELOAD_KOKORO off in fs-60: an always-paid,
    engine-specific cost stops being a good default once not everyone uses
    that engine.

    The Python default here MUST match the registry knob's default (a known
    past bug class in this repo — see `_QWEN_DEGEN_GUARD_ENABLED` /
    `PRELOAD_KOKORO` for the same caution) — both are True.

    Never aborts boot: skipped (with a log line) when the knob is off, the
    coqui package isn't installed, or the weights are absent; an unexpected
    import failure is caught and logged as a warning rather than propagated."""
    if not _parse_bool(os.environ.get("COQUI_PIN_IMPORT_ORDER"), True):
        log.info(
            "COQUI_PIN_IMPORT_ORDER=0 -- skipping the eager TTS.api import-order "
            "pin; the speechbrain lazy-proxy disarm is the remaining protection."
        )
        return
    if not _coqui_package_installed():
        log.info("Coqui package not installed -- skipping the TTS.api import-order pin.")
        return
    if not _coqui_weights_present():
        log.info(
            "Coqui XTTS weights absent -- this install does not use Coqui, so "
            "skipping the eager TTS.api import-order pin (it would cost ~12 s of "
            "startup for a collision this install cannot hit). The speechbrain "
            "lazy-proxy disarm still runs on every ECAPA load."
        )
        return
    try:
        await asyncio.to_thread(_import_tts_api_for_pin)
        _record_coqui_import_result(True)
        log.info("Pinned TTS.api import order at startup (COQUI_PIN_IMPORT_ORDER=1).")
    except Exception as e:
        _record_coqui_import_result(False)
        log.warning(
            "Eager TTS.api import-order pin failed (%s); startup continues -- "
            "the speechbrain disarm and the per-request lazy import remain.",
            e,
        )


async def _preload_default_engines() -> None:
    """Engine preload at startup.

    Coqui: opt-in via PRELOAD_COQUI=1 (off by default — the in-app Load
    button warms it on demand to avoid eating ~30 s of boot time and ~3 GB
    of VRAM the user may not need yet).

    Kokoro: lazy by default (PRELOAD_KOKORO unset/0), opt-in via
    PRELOAD_KOKORO=1 (fs-60). The default agrees with the registry knob
    tts.preload.kokoro=false — buildSidecarEnv omits the env var when it's
    at that default, so this Python fallback must ALSO be False or the two
    would drift and Kokoro would eager-load despite the registry saying off.
    Opting in costs ~1 s cold start and ~1 GB VRAM for an always-hot engine;
    left off, Kokoro warms on demand on first synth (KokoroEngine.synthesize
    calls _ensure_loaded) or via POST /load. Failure-tolerant when eager: if
    the weights aren't installed yet (fresh clone before install-kokoro.ps1
    runs), log a warning and keep the sidecar alive so the Coqui path still
    works."""
    if os.environ.get("PRELOAD_COQUI", "0") == "1":
        coqui_model = os.environ.get("PRELOAD_COQUI_MODEL", "xtts_v2")
        coqui = ENGINES.get("coqui")
        if isinstance(coqui, CoquiEngine):
            try:
                log.info("Preloading Coqui (model=%s) at startup…", coqui_model)
                await asyncio.to_thread(coqui._ensure_loaded, coqui_model)
                # `_ensure_loaded` can now discard a load rather than publish it
                # (#1918) — check residency instead of assuming the call above
                # means "loaded".
                if coqui._tts is not None:
                    log.info("Coqui preload complete — /synthesize will respond fast on first call.")
                else:
                    log.info("Coqui preload discarded (unloaded or superseded while loading).")
            except Exception as e:
                # Don't crash the process — the user still gets /health and a
                # diagnostic on the first real /synthesize call.
                log.warning("Coqui preload failed (%s). Will retry lazily on first request.", e)
    else:
        log.info("PRELOAD_COQUI is not set — skipping eager Coqui load; use POST /load to warm the model.")

    if _parse_bool(os.environ.get("PRELOAD_KOKORO"), False):
        kokoro = ENGINES.get("kokoro")
        if isinstance(kokoro, KokoroEngine):
            try:
                log.info("Preloading Kokoro at startup (PRELOAD_KOKORO=1)…")
                await asyncio.to_thread(_kokoro_ensure_loaded_guarded, kokoro, "v1")
                log.info("Kokoro preload complete — /synthesize is hot.")
            except Exception as e:
                log.warning(
                    "Kokoro preload failed (%s). The Coqui path still works; run "
                    "server/tts-sidecar/scripts/install-kokoro.ps1 to install Kokoro weights.",
                    e,
                )
    else:
        log.info("PRELOAD_KOKORO not enabled — Kokoro warms on demand on first synth.")

    # Qwen: opt-in via PRELOAD_QWEN=1 (off by default). A second always-resident
    # engine would break the 8 GB VRAM budget the dual-model flag gates, so Qwen
    # warms on demand via POST /load (the Node side loads it when a book uses a
    # Qwen voice and the dual-model flag is on). Only the resident Base model is
    # eagerly warmed here; the VoiceDesign model stays transient.
    if _parse_bool(os.environ.get("PRELOAD_QWEN"), False):
        qwen = ENGINES.get("qwen")
        if isinstance(qwen, QwenEngine):
            try:
                log.info("Preloading Qwen Base at startup (PRELOAD_QWEN=1)…")
                await asyncio.to_thread(qwen._ensure_base_loaded)
                log.info("Qwen Base preload complete.")
            except Exception as e:
                log.warning(
                    "Qwen preload failed (%s). Run "
                    "server/tts-sidecar/scripts/install-qwen3.mjs to install weights; "
                    "the other engines still work.",
                    e,
                )
    else:
        log.info("PRELOAD_QWEN is not set — Qwen warms on demand via POST /load.")

    # Qwen 1.7B-Base: opt-in via PRELOAD_QWEN_BASE17=1 (off by default).
    # Needed for the anchored emotion-variant workflow (fs-55). A second
    # always-resident engine would break the 8 GB VRAM budget, so this is
    # opt-in — the operator enables it when they want the 1.7B always ready.
    if _parse_bool(os.environ.get("PRELOAD_QWEN_BASE17"), False):
        qwen = ENGINES.get("qwen")
        if isinstance(qwen, QwenEngine):
            try:
                log.info("Preloading Qwen 1.7B-Base at startup (PRELOAD_QWEN_BASE17=1)…")
                await asyncio.to_thread(qwen._ensure_base17_loaded)
                log.info("Qwen 1.7B-Base preload complete.")
            except Exception as e:
                log.warning(
                    "Qwen 1.7B-Base preload failed (%s); warms on demand via /load model=1.7b.",
                    e,
                )


def _warn_if_cuda_env_shadow_active() -> None:
    """Plan 2 §2.5 cutover nudge: CUDA_VISIBLE_DEVICES/CUDA_DEVICE_ORDER are
    raw env, not knobs — the picker can surface them (server-side, Task 11)
    but can't CLEAR them (that's a manual .env edit, documented in
    docs/local-llm.md). WARN once at boot so an operator who's moved to the
    picker knows a stale env var is still shadowing it."""
    if os.environ.get("CUDA_VISIBLE_DEVICES") or os.environ.get("CUDA_DEVICE_ORDER"):
        log.warning(
            "CUDA_VISIBLE_DEVICES/CUDA_DEVICE_ORDER is set in the environment — it overrides "
            "every per-engine device pin set via the Advanced Configuration picker. If you've "
            "moved to per-engine pins, remove these two lines from server/.env (see "
            "docs/local-llm.md's cutover section)."
        )


async def _startup_cuda_env_shadow_check() -> None:
    _warn_if_cuda_env_shadow_active()


def _qwen_package_installed() -> bool:
    """True if the `qwen_tts` package is importable WITHOUT importing it (no
    torch pull, no weight load). Cheap enough to call on every /health poll."""
    try:
        import importlib.util

        return importlib.util.find_spec("qwen_tts") is not None
    except Exception:
        # A broken/partial install can make find_spec raise — treat as absent.
        return False


def _coqui_package_installed() -> bool:
    """True if the `TTS` (Coqui) package is importable without importing it."""
    try:
        import importlib.util

        return importlib.util.find_spec("TTS") is not None
    except Exception:
        return False


def _coqui_installed_version() -> Optional[str]:
    """The currently-installed coqui-tts version, WITHOUT importing TTS (same
    non-importing cost class as `_coqui_package_installed` above — this is
    called on every /health poll, and importing TTS pulls torch + a slow
    startup). Uses `importlib.metadata`, which reads the installed
    distribution's metadata directly off disk.

    fs-38 Wave 3c Task 19 — this is the Node-side clone-voice resolver's
    "current coqui version" oracle (`currentArtifactVersion('coqui')` in
    synthesise-chapter.ts), compared against each voice's stored
    `coquiVersion` to decide staleness. It MUST return the same string
    `CoquiEngine.clone_voice` stamps into a cloned voice's manifest as
    `coquiVersion` — `getattr(_tts_pkg, "__version__", "unknown")` off
    `import TTS as _tts_pkg` (search `coqui_version = getattr` in this file).
    `importlib.metadata.version("coqui-tts")` (the pip distribution name;
    the import name is `TTS`) reads the package's OWN installed-metadata
    version rather than its `__version__` module attribute — for a normal
    pip install these agree (coqui-tts sets `__version__` from its own
    package metadata at build time), but they are not the SAME READ and can
    diverge for an editable/dev install or a hand-patched `__version__`.

    GATE 2 A-3 — a divergence is not a one-off: every healthy coqui-cloned
    voice classifies stale on EVERY chapter while it persists, each
    re-derive is a real GPU round trip, and the re-derive re-stamps the
    SAME `__version__` into the manifest, so the stored side never
    converges back to this one. Deliberately left as two separate reads
    rather than unified onto one source: `clone_voice` stamping
    `importlib.metadata.version("coqui-tts")` instead of `__version__`
    would change what a hand-patched `__version__` does to a cloned
    voice's manifest, a behaviour
    `test_manifest_write_is_atomic_a_failed_write_leaves_the_previous_one_intact`
    (test_xtts_clone_voice.py) exercises on purpose. Normal pip installs
    never see the loop (hence Minor); an editable/dev install is the
    realistic trigger.

    None (not "unknown") on any failure — the Node side's staleness
    predicate treats an empty/missing current version as "not stale", the
    same fail-safe posture as an unset stored version."""
    try:
        import importlib.metadata

        return importlib.metadata.version("coqui-tts")
    except Exception:
        return None


_XTTS_MODEL_DIR_NAME = "tts_models--multilingual--multi-dataset--xtts_v2"


def _coqui_tts_data_dir() -> str:
    """Resolve the `TTS` lib's user-data dir exactly as trainer.io's
    `get_user_data_dir("tts")` does, WITHOUT importing TTS/trainer (same
    non-importing cost class as `_qwen_weights_present` — this runs on every
    /health poll). Mirrors `coqui-install-detect.ts`'s `ttsDataDir()` on the
    Node side, field-for-field (TTS_HOME -> XDG_DATA_HOME -> platform
    default), so the wire probe and the Node-side local-disk probe can never
    disagree on where XTTS v2 weights land."""
    tts_home = os.environ.get("TTS_HOME")
    xdg = os.environ.get("XDG_DATA_HOME")
    if tts_home:
        base = tts_home
    elif xdg:
        base = xdg
    elif sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or os.path.join(
            os.path.expanduser("~"), "AppData", "Local"
        )
    elif sys.platform == "darwin":
        base = os.path.join(os.path.expanduser("~"), "Library", "Application Support")
    else:
        base = os.path.join(os.path.expanduser("~"), ".local", "share")
    return os.path.join(base, "tts")


def _coqui_weights_present() -> bool:
    """True if the XTTS v2 model blob (`model.pth`) is present under the
    resolved TTS user-data dir. Mirrors `coqui-install-detect.ts`'s
    `coquiWeightsPresent()` — same directory resolution, same "requires the
    real blob, not just metadata" caution.

    fs-38 Wave 3c, Task 20 fix round 1 (IMPORTANT-1) — this is the wire
    counterpart of `qwen_weights_present`: before this field existed,
    `sidecar-health.ts`'s `deriveCoquiInstallState` fell back to a LOCAL
    stat() of THIS box's disk whenever `coqui_package_installed` came back
    true, which silently disagreed with a remote/Pinokio sidecar (weights
    live on the sidecar's box, not this one) and permanently classified
    every coqui-cloned voice as `weights-missing` -> `engineUnavailable` ->
    a hard chapter failure that never self-corrected (Coqui isn't loaded
    until first synth, and the pre-pass runs before that). Reporting this on
    the wire — the same fix `qwen_weights_present` already applied — closes
    that gap the same way qwen closed it."""
    model_dir = os.path.join(_coqui_tts_data_dir(), _XTTS_MODEL_DIR_NAME)
    return os.path.isfile(os.path.join(model_dir, "model.pth"))


def _kokoro_package_installed() -> bool:
    """True if the `kokoro_onnx` package is importable without importing it."""
    try:
        import importlib.util

        return importlib.util.find_spec("kokoro_onnx") is not None
    except Exception:
        return False


def _whisper_package_installed() -> bool:
    """True if the `faster_whisper` package is importable without importing it."""
    try:
        import importlib.util

        return importlib.util.find_spec("faster_whisper") is not None
    except Exception:
        return False


def _qwen_hub_cache_dir() -> str:
    """Resolve the Hugging Face hub cache the same way huggingface_hub does, so
    the weights probe looks exactly where QwenEngine.from_pretrained downloads
    to: HF_HUB_CACHE → HF_HOME/hub → $XDG_CACHE_HOME/huggingface/hub →
    ~/.cache/huggingface/hub. (install-qwen3.mjs prefetches into this same
    default cache — see its comment about an earlier HF_HOME bug.)"""
    hub = os.environ.get("HF_HUB_CACHE")
    if hub:
        return hub
    home = os.environ.get("HF_HOME")
    if home:
        return os.path.join(home, "hub")
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "huggingface", "hub")


# Every file a Qwen3TTSModel load reads.
_QWEN_SNAPSHOT_FILES = (
    "config.json",
    "generation_config.json",
    "merges.txt",
    "model.safetensors",
    "preprocessor_config.json",
    "tokenizer_config.json",
    "vocab.json",
    "speech_tokenizer/config.json",
    "speech_tokenizer/model.safetensors",
    "speech_tokenizer/preprocessor_config.json",
)


# Every file an ECAPA speaker-model load reads.
_SPK_REPO = "speechbrain/spkrec-ecapa-voxceleb"
_SPK_SNAPSHOT_FILES = (
    "hyperparams.yaml",
    "embedding_model.ckpt",
    "mean_var_norm_emb.ckpt",
    "classifier.ckpt",
    "label_encoder.txt",
)


def _local_hf_snapshot(repo_id: str, files: tuple) -> str:
    """The cached snapshot folder of `repo_id` when every one of `files` is in
    it; otherwise `repo_id` unchanged, so the library downloads what is
    missing."""
    repo_dir = os.path.join(
        _qwen_hub_cache_dir(), "models--" + repo_id.replace("/", "--")
    )
    try:
        with open(os.path.join(repo_dir, "refs", "main"), encoding="utf-8") as fh:
            snapshot = os.path.join(repo_dir, "snapshots", fh.read().strip())
        if all(os.path.isfile(os.path.join(snapshot, name)) for name in files):
            return snapshot
    except OSError:
        pass
    return repo_id


def _whisper_mel_mismatch(model: Any) -> bool:
    """True if a loaded WhisperModel computes a different number of mel bins
    from the one its network takes."""
    try:
        return model.model.n_mels != model.feature_extractor.mel_filters.shape[0]
    except AttributeError:
        return False


def _local_whisper_snapshot(name: str, revision: Optional[str]) -> str:
    """The cached folder faster-whisper would load `name` from, when every file
    a load needs is in it; otherwise `name` unchanged."""
    if os.path.isdir(name):
        return name
    try:
        from faster_whisper import download_model  # type: ignore

        folder = download_model(
            name,
            local_files_only=True,
            **({"revision": revision} if revision else {}),
        )
        present = {e.name for e in os.scandir(folder) if e.is_file()}
        if {"config.json", "model.bin", "tokenizer.json"} <= present and any(
            f.startswith("vocabulary.") for f in present
        ):
            return folder
    except Exception:
        pass
    return name


_QWEN_WEIGHT_SUFFIXES = (".safetensors", ".bin", ".gguf", ".pt")


def _qwen_weights_present() -> bool:
    """True if the Base model snapshot holds at least one real weight file in
    the HF cache. Requires a weight blob (not just metadata) so a half-finished
    download doesn't read as `ready`."""
    repo_dir = os.path.join(
        _qwen_hub_cache_dir(), "models--" + QwenEngine.BASE_MODEL.replace("/", "--")
    )
    snapshots = os.path.join(repo_dir, "snapshots")
    if not os.path.isdir(snapshots):
        return False
    try:
        for _root, _dirs, files in os.walk(snapshots):
            for fname in files:
                if fname.endswith(_QWEN_WEIGHT_SUFFIXES):
                    return True
    except OSError:
        return False
    return False


def _qwen_base17_weights_present() -> bool:
    """True if the 1.7B-Base snapshot holds at least one real weight blob.
    Mirrors `_qwen_weights_present` but targets `QwenEngine.BASE17_MODEL` (the
    anchored emotion-variant engine, fs-55). Read the constant at call time so
    a QWEN_BASE_17B_MODEL env override is honoured."""
    repo_dir = os.path.join(
        _qwen_hub_cache_dir(),
        "models--" + QwenEngine.BASE17_MODEL.replace("/", "--"),
    )
    snapshots = os.path.join(repo_dir, "snapshots")
    if not os.path.isdir(snapshots):
        return False
    try:
        for _root, _dirs, files in os.walk(snapshots):
            for fname in files:
                if fname.endswith(_QWEN_WEIGHT_SUFFIXES):
                    return True
    except OSError:
        return False
    return False


def _qwen_install_state(qwen_loaded: bool) -> str:
    """One of: 'not-installed' (pip package absent) | 'weights-missing'
    (package present, Base weights not downloaded) | 'ready' (package + weights
    present, not resident) | 'loaded' (Base model resident in memory). Side-
    effect free + cheap so /health can compute it every poll."""
    if qwen_loaded:
        return "loaded"
    if not _qwen_package_installed():
        return "not-installed"
    if not _qwen_weights_present():
        return "weights-missing"
    return "ready"


# --- side-14: per-engine device ground-truth -------------------------------
# A background startup probe imports torch/onnxruntime ONCE and caches what
# device each engine WOULD resolve to, using each engine's own resolver so the
# prediction can't drift from load-time reality. /health composes the map at
# read time with loaded-engine actuals overriding predictions. The probe adds
# torch's ~300-500 MB committed footprint at boot — paid anyway the moment a
# torch engine loads, and far below every recycle ceiling.
_device_probe: dict[str, Optional[str]] = {"kokoro": None, "coqui": None, "qwen": None}
_device_probe_state: str = "pending"  # 'pending' | 'ready' | 'error'

# Castwright#2709: real-session CUDA self-test result, KOKORO-ONLY. Measures
# whether Kokoro's ORT session successfully landed on CUDA, distinct from
# `_device_probe` (an availability-only prediction made at startup, before
# any real session exists) and distinct from other engines (Qwen, Coqui,
# Whisper) which may have different CUDA outcomes. Populated the first time
# `_ensure_loaded` actually constructs a Kokoro session that requested CUDA
# (first real synth call, or PRELOAD_KOKORO=1's eager preload) -- never by
# the background device probe, which must not force an eager load.
# `verified=None` is the expected, honest steady-state on a box that never
# triggers a Kokoro load. A caller checking overall box GPU health should NOT
# treat `cuda_verified: true` as proof every engine is on GPU — only Kokoro's
# placement is certified here.
_cuda_verification_state: dict[str, Any] = {
    "verified": None,
    "detail": None,
}


def _torch_is_hip(torch_module: Any) -> bool:
    """True when torch is a ROCm/HIP build (torch.version.hip set). On AMD the
    runtime device string is still 'cuda' (HIP aliases the CUDA API), so this is
    how we tell rocm apart from cuda for honest reporting."""
    try:
        return bool(getattr(getattr(torch_module, "version", None), "hip", None))
    except Exception:
        return False


def _ort_providers_to_family(providers: Any) -> str:
    """Map an ONNX Runtime provider list to a device family, in bind-priority
    order (the accelerated EP that actually takes the session). DirectML (AMD-
    Windows) → directml, CUDA → cuda, ROCm → rocm, else cpu."""
    provs = list(providers)
    if "DmlExecutionProvider" in provs:
        return "directml"
    if "CUDAExecutionProvider" in provs:
        return "cuda"
    if "ROCMExecutionProvider" in provs:
        return "rocm"
    return "cpu"


def _normalize_device_family(raw: Optional[str], torch_module: Any = None) -> Optional[str]:
    """'cuda:0'/'cuda:1' → 'cuda'; mps/cpu/rocm/directml pass through; anything
    else (None, '', an unresolved 'auto' pref) → None so callers fall back to
    prediction. When a HIP torch build is supplied, a 'cuda' family is reported
    honestly as 'rocm' (the AMD device string is 'cuda' but it's really ROCm)."""
    if not raw:
        return None
    fam = str(raw).strip().lower().split(":", 1)[0]
    if fam == "cuda" and _torch_is_hip(torch_module):
        return "rocm"
    return fam if fam in ("cuda", "rocm", "directml", "mps", "cpu") else None


def _predict_kokoro_device(ort_module: Any) -> Optional[str]:
    """Predict which device family Kokoro would land on IF neither deciding
    input were set -- this reads ONLY ORT's own reported available
    providers, and ignores BOTH `KokoroEngine._device` (the KOKORO_DEVICE
    env pin / an admitted placement, which forces CPU-only regardless of
    what's available -- see `_ensure_loaded`'s CPU-forcing check) and
    KOKORO_ORT_PROVIDERS (the server's per-accelerator-profile injection,
    which can hand down a CPU-only list on a box where CUDA is otherwise
    available). On an nvidia box with either of those set to something
    other than CUDA, this prediction diverges from the real decision
    (#2631 review N5 -- corrects the prior docstring's claim, which
    described a real prediction rather than this best-effort ORT-only
    guess). NOT kokoro-onnx's own auto-selection, which is broken upstream
    (its `find_spec("onnxruntime-gpu")` check is not a valid module
    identifier, always resolves to None, and so always forces CPU
    regardless of what hardware is present; see `_default_ort_providers`).
    DirectML → directml, CUDA → cuda, ROCm → rocm, else cpu. Tolerates a
    broken/absent onnxruntime (→ cpu)."""
    try:
        providers = list(ort_module.get_available_providers())
    except Exception:
        return "cpu"
    return _ort_providers_to_family(providers)


def _compute_device_predictions(
    torch_module: Any, ort_module: Any
) -> dict[str, Optional[str]]:
    """Per-engine would-be devices. Modules are injected for testability (same
    pattern as CoquiEngine._resolve_runtime_options). Never raises."""
    out: dict[str, Optional[str]] = {"kokoro": None, "coqui": None, "qwen": None}
    if ort_module is not None:
        out["kokoro"] = _predict_kokoro_device(ort_module)
    if torch_module is not None:
        qwen = ENGINES.get("qwen")
        pref = (
            qwen._device_pref
            if isinstance(qwen, QwenEngine)
            else _read_device_env("QWEN_DEVICE") or "auto"
        )
        out["qwen"] = _normalize_device_family(
            _resolve_torch_device(pref, torch_module), torch_module
        )
        coqui = ENGINES.get("coqui")
        if isinstance(coqui, CoquiEngine):
            out["coqui"] = _normalize_device_family(
                coqui._resolve_runtime_options(torch_module)["device"], torch_module
            )
            # #6605 — an unresolved uuid pin reads as "auto" here, but admission
            # refuses it rather than using the processor: predict nothing.
            if out["coqui"] == "cpu" and _parse_device(os.environ.get("COQUI_DEVICE"))[0] == "cuda":
                out["coqui"] = None
    return out


def _run_device_probe() -> None:
    """Blocking probe body — run via asyncio.to_thread from the startup hook.
    Imports the heavy modules HERE so module import (and therefore boot +
    /health) stays instant. torch.cuda.is_available() / backends.mps.
    is_available() query availability WITHOUT creating a CUDA context or
    allocating VRAM — never call anything heavier here. Must never raise."""
    global _device_probe, _device_probe_state
    ort_module = None
    torch_module = None
    try:
        import onnxruntime as ort_module  # type: ignore  # noqa: F811
    except Exception as e:
        log.warning("Device probe: onnxruntime unavailable (%s).", e)
    try:
        import torch as torch_module  # type: ignore  # noqa: F811
    except Exception as e:
        log.warning("Device probe: torch unavailable (%s).", e)
    try:
        _device_probe = _compute_device_predictions(torch_module, ort_module)
        _device_probe_state = "ready" if torch_module is not None else "error"
        log.info(
            "Device probe complete: %s (state=%s).", _device_probe, _device_probe_state
        )
    except Exception as e:  # belt-and-braces — predictions already never raise
        _device_probe_state = "error"
        log.warning("Device probe failed (%s) — devices_state=error.", e)


def _kokoro_session_device(engine: "KokoroEngine") -> Optional[str]:
    """Actual ONNX Runtime providers of the LOADED Kokoro session → family.
    kokoro-onnx internals drift across releases, so every access is guarded;
    None → caller keeps the prediction."""
    try:
        sess = getattr(engine._kokoro, "sess", None)
        if sess is None:
            return None
        providers = list(sess.get_providers())
        return _ort_providers_to_family(providers)
    except Exception:
        return None


def _engine_actual_card(engine: Any) -> Optional[dict]:
    """(family, index, fell_back) for a LOADED engine, else None. index is the
    real torch ordinal for torch engines, the parsed "cuda:N" ordinal for
    engines with no torch device (CT2 Whisper, Qwen), and None for ORT
    Kokoro (family only).
    fell_back = requested cuda but resolved cpu (the silent-CPU signal)."""
    model = (
        getattr(engine, "_model", None)
        or getattr(engine, "_kokoro", None)
        or getattr(engine, "_base", None)
        or getattr(engine, "_tts", None)  # CoquiEngine keeps its model here
    )
    if model is None:
        return None
    # #2647: compare THIS LOAD's actual intent, not the pristine env pin.
    # `_requested_device` (Coqui/Kokoro/Whisper) is written ONCE at __init__
    # from the env var and never touched again — so on the shipped default
    # (no KOKORO_DEVICE/COQUI_DEVICE/ASR_DEVICE pin), it reads "auto" forever,
    # even on a load the VRAM-ledger admission ITSELF steered onto "cuda:N"
    # for capacity reasons. `_parse_device("auto")` never equals "cuda", so
    # `fell_back` below could never fire on that (the shipped) default —
    # dead code, not a working detector, and exactly the regression #2636
    # introduced. `_device` is the field that actually carries this load's
    # intent: it starts from the same env pin, but an admitted `device=`
    # argument (VRAM-ledger placement) overwrites it BEFORE the load runs,
    # and a successful load leaves it holding that same concrete decision
    # (Coqui `_publish_loaded_locked`, Kokoro `_ensure_loaded`, Qwen
    # `_ensure_device_resolved`/`_ensure_base_loaded` all converge here) — so
    # comparing THAT against the actual outcome is a real, load-scoped
    # comparison instead of a config-scoped one. Engines with no such split
    # (SPK: only `.device`, which itself doubles as the actual outcome after
    # a self-demotion — there is no separate pre-outcome intent value left to
    # read) fall back to `_requested_device` unchanged; SPK's and Whisper's
    # own admission call sites (`/embed`, `/transcribe`) only ever admit a
    # GPU placement when the env pin ALREADY says cuda/rocm, so
    # `_requested_device` already reflects this load's real intent for them
    # regardless. Qwen has `_device` too, so it takes the `_device` branch
    # below, but it's a genuine no-op there rather than a bug: `Qwen3TTSModel`
    # (the qwen_tts wrapper `_base`/`_base17`/`_design` all hold) exposes no
    # `.parameters()`, so the top-of-function torch introspection above never
    # actually reaches it for Qwen (verified against the installed qwen_tts
    # package — `getattr(wrapper, "parameters", None)` is None) and `family`
    # below falls through to this SAME `_device` string, making
    # `requested_fam == family` structurally, by construction, on every Qwen
    # load — `fell_back` cannot fire, correctly, since a real torch `.to()`
    # failure raises rather than silently landing elsewhere.
    #
    # Whisper ALSO has a `_device` attribute (unlike SPK), so it would
    # wrongly take the branch below if dispatched purely on `hasattr` — but
    # unlike Coqui/Kokoro/Qwen, Whisper's `_device` is NOT a stable per-load
    # intent: `WhisperEngine._ensure_loaded` overwrites it with the load's
    # own actual placement at the end (`self._device = dev`), with no
    # separate `_resolved_device` ground truth the way Coqui/Kokoro have. So
    # reading `_device` for both `requested_fam` and `family` (the latter via
    # the same string fallback below) would compare that field to itself —
    # tautologically equal, never able to flag a fallback — which is exactly
    # the regression this `isinstance` carve-out closes (#2647 follow-up).
    # Whisper is routed to the SAME `_requested_device` branch SPK already
    # uses, restoring the pre-#2647 comparison the paragraph above describes.
    # The two diverge on a CPU fallback (#6319): the card was requested and
    # cannot be used, so the model is loaded on the CPU. (Admission itself never
    # diverges them: /transcribe passes cpu_capable=False.)
    if isinstance(engine, WhisperEngine):
        requested_fam, _ = _parse_device(getattr(engine, "_requested_device", None))
    elif hasattr(engine, "_device"):
        requested_fam, _ = _parse_device(getattr(engine, "_device"))
    else:
        requested_fam, _ = _parse_device(getattr(engine, "_requested_device", None))
    # actual device: prefer the loaded torch module's real device; fall back to the string attr
    family = index = None
    try:
        params = getattr(model, "parameters", None)
        if callable(params):
            dev = next(params()).device
            family, index = ("cuda" if dev.type == "cuda" else dev.type), dev.index
    except Exception:
        pass
    if family is None:  # ORT (Kokoro) or no params(): use the string attr (+ its index when there is no _resolved_device)
        # Prefer the RESOLVED device (Coqui AND Kokoro, since #2631 review B3,
        # keep the actual in _resolved_device and the pref in _device) so a
        # cpu fallback isn't masked by the cuda pref; then `device` (SPK,
        # demoted to cpu on failure) and `_device` (Whisper, which has no
        # `_resolved_device` split — see #2631 review N10).
        #
        # `_resolved_device` must be checked via `hasattr`, not folded into the
        # same `or` chain as the fallbacks (#2647): Coqui/Kokoro engines ALWAYS
        # carry this attribute, but Kokoro's can genuinely be `None` — "not
        # known yet" (init, or the ORT session read failed under kokoro-onnx
        # API drift) — which is a real answer, not an absent one. Folding it
        # into `or` treated "unknown" the same as "attribute doesn't exist"
        # and fell through to `_device` (the pref/intent), manufacturing a
        # false confident claim from what was only ever requested. An engine
        # that has no `_resolved_device` split at all (SPK, Whisper) still
        # falls through to the pref, unchanged.
        if hasattr(engine, "_resolved_device"):
            family, _ = _parse_device(getattr(engine, "_resolved_device"))
        else:
            family, index = _parse_device(
                getattr(engine, "device", None) or getattr(engine, "_device", None)
            )
            # #4456: an engine here has no `_resolved_device` split and no torch
            # `.parameters()` (CT2 Whisper, Qwen's wrapper), so the string
            # attr IS its placement (Whisper/Qwen publish the admitted "cuda:N"
            # there); without the index `_is_resident` maps it to cuda:0.
            # Kokoro never reaches this line (it has `_resolved_device`).
            if family not in ("cuda", "rocm"):
                index = None
    if family in (None, "auto"):  # Kokoro: reconcile via ORT providers (the only ground truth)
        ks = _kokoro_session_device(engine)
        if ks:
            family = ks
    if family in (None, "auto"):
        family = "unknown"
    # #2647 (behaviour decision): when this load's intent was "auto" — no env
    # pin AND no VRAM-ledger admission ever overrode it — `requested_fam` is
    # "auto", never "cuda", so `fell_back` stays False however the load
    # actually landed. That is deliberate, not a gap this comparison misses:
    # nothing ever asked for cuda on that load, so a cpu outcome is simply
    # "unconfigured, ran wherever it ran," not a silent fallback from
    # anything. The badge exists to catch "this load intended cuda (an env
    # pin or an admitted placement) and silently got cpu anyway" — pinned by
    # `test_engine_actual_card_kokoro_auto_intent_cpu_result_is_not_fell_back`
    # in test_kokoro.py.
    fell_back = (requested_fam == "cuda" and family == "cpu")
    return {"family": family, "index": index, "fell_back": fell_back}


def _resident_engines_by_card(cards: list[dict]) -> dict:
    """{card_idx: [{engine, actual_card, stale_reason?}]} over the loaded engines.
    Engines live in ENGINES (coqui/kokoro/qwen) + the ASR/SPK singletons — NOT as
    bare COQUI/QWEN globals."""
    named = list(ENGINES.items()) + [("asr", ASR), ("spk", SPK)]
    out: dict = {}
    for name, eng in named:
        card = _engine_actual_card(eng)
        if card is None:
            continue
        idx = card["index"] if card["index"] is not None else -1  # -1 bucket = unindexed/cpu
        entry = {"engine": name, "actual_card": card["index"]}
        if card["fell_back"]:
            entry["stale_reason"] = "cpu_fallback"
        out.setdefault(idx, []).append(entry)
    return out


def _build_gpus_payload(torch_module: Any = None) -> list[dict]:
    cards = _enumerate_cuda_devices(torch_module)
    resident = _resident_engines_by_card(cards)
    try:
        if torch_module is None:
            import torch as torch_module  # type: ignore
        for c in cards:
            c["torch_reserved_mb"] = round(torch_module.cuda.memory_reserved(c["idx"]) / 1_000_000)
    except Exception:
        for c in cards:
            c["torch_reserved_mb"] = 0
    for c in cards:
        c["free_floor_mb"] = _sidecar_vram_free_floor_mb()
        c["reserved_ceiling_mb"] = _card_reserved_ceiling_mb(c["total_mb"])
    for c in cards:
        c["resident"] = resident.get(c["idx"], [])
    # ORT engines (Kokoro) and any cpu-fallen engine carry index=None
    # → the -1 bucket, which no real card claims. Surface it as a synthetic
    # entry so a cpu_fallback (stale_reason) is visible in gpus[] rather than
    # silently dropped. Only emitted when the bucket is non-empty, so a fully
    # indexed box sees no change.
    unindexed = resident.get(-1, [])
    if unindexed:
        cards.append({
            "uuid": None, "idx": -1, "name": "unindexed (cpu / ORT / CT2)",
            "total_mb": 0, "free_mb": 0, "torch_reserved_mb": 0, "resident": unindexed,
            # The free floor is a global absolute (not per-card), so it still
            # applies here — this bucket IS the Kokoro/Whisper CPU-fallback
            # engines the floor exists to protect. reserved_ceiling_mb has no
            # meaning without a real total_mb (matches this row's total_mb: 0).
            "free_floor_mb": _sidecar_vram_free_floor_mb(), "reserved_ceiling_mb": 0.0,
        })
    return cards


@app.get("/health")
def health() -> dict[str, Any]:
    """Liveness + load-state probe. `model_loaded` / `loading` / `device` let
    the Node proxy render the right state in the Coqui Load/Stop pill;
    `kokoro_loaded` / `kokoro_loading` do the same for the Kokoro pill.
    Both engines' state fan out from this single response so the frontend's
    consolidated useTtsLifecycle hook stays on one /health poll per tick.

    `poisoned: true` signals "this process needs to be restarted before
    synthesis will work again" — set the first time ANY engine hits a
    context-fatal CUDA error (see `_process_poisoned` / `_CUDA_POISON_RE`). The
    UI shows a red banner; the supervised self-exit respawns a fresh process."""
    coqui = ENGINES.get("coqui")
    model_loaded = False
    loading = False
    device: Optional[str] = None
    _vram_alloc, _vram_reserved, _vram_total = _cuda_vram_mb()
    # Process-wide — a CUDA context is shared by every engine, so poison is not
    # Coqui-specific (a Qwen / Kokoro CUDA error corrupts it just the same).
    poisoned = _process_poisoned
    if isinstance(coqui, CoquiEngine):
        model_loaded = coqui._tts is not None
        loading = coqui._loading
        device = coqui._resolved_device if model_loaded else None
    # Kokoro load state — `model_loaded` / `loading` above stay Coqui-specific
    # for back-compat (the Node proxy reads them as the Coqui pill's state).
    # Kokoro gets its own pair of fields so the new Kokoro pill (top bar +
    # Generation view) can read it from the same single /health response,
    # preserving the one-poll invariant the consolidated useTtsLifecycle hook
    # enforces.
    kokoro_loaded = False
    kokoro_loading = False
    kokoro = ENGINES.get("kokoro")
    if isinstance(kokoro, KokoroEngine):
        kokoro_loaded = kokoro._kokoro is not None
        kokoro_loading = kokoro._loading
    # Qwen load state — its own pair of fields, same pattern as Kokoro, so the
    # Node proxy + useTtsLifecycle hook read every engine's state off one poll.
    # `_base is not None` is "ready to synth" (the resident clone model);
    # the transient VoiceDesign model's own residency/device are surfaced
    # separately below (`qwen_design_resident` / `qwen_device_key`, #2678).
    qwen_loaded = False
    qwen_base17_loaded = False
    qwen_loading = False
    qwen_design_resident = False
    qwen = ENGINES.get("qwen")
    if isinstance(qwen, QwenEngine):
        qwen_loaded = qwen._base is not None
        qwen_base17_loaded = qwen._base17 is not None
        qwen_loading = qwen._loading
        qwen_design_resident = qwen._design is not None or qwen._design_in_flight.busy
    # Install-state (distinct from load-state): lets the Node proxy tell
    # "Qwen not installed" apart from "installed but cold", which drives the
    # conditional default (Qwen-when-installed) + the install-check warning.
    qwen_package_installed = _qwen_package_installed()
    qwen_weights_present = _qwen_weights_present()
    qwen_install_state = _qwen_install_state(qwen_loaded)
    # side-14 — per-engine device map: loaded engines report their ACTUAL
    # device; unloaded ones the startup probe's prediction. For Qwen/Coqui the
    # two paths share the same resolver, so they only disagree if availability
    # was misread — in which case loaded truth wins. Kokoro is the exception
    # (#2631 review N8, corrects this comment to match `_predict_kokoro_device`'s
    # own docstring): its prediction deliberately ignores `_device`
    # (KOKORO_DEVICE / an admitted placement) and KOKORO_ORT_PROVIDERS, both of
    # which the real load honours — so an admitted `cpu` or an env pin diverges
    # the two paths on an otherwise-unremarkable box, not just on a misread.
    # Composed at read time so engine load/unload and probe completion are
    # order-independent.
    devices = dict(_device_probe)
    # A loaded torch engine has already imported torch; never import it here.
    torch_module = sys.modules.get("torch")
    if isinstance(coqui, CoquiEngine) and model_loaded:
        devices["coqui"] = (
            _normalize_device_family(coqui._resolved_device, torch_module) or devices["coqui"]
        )
    if isinstance(kokoro, KokoroEngine) and kokoro_loaded:
        devices["kokoro"] = _kokoro_session_device(kokoro) or devices["kokoro"]
    if isinstance(qwen, QwenEngine) and qwen_loaded:
        devices["qwen"] = _normalize_device_family(qwen._device, torch_module) or devices["qwen"]
    return {
        "ok": True,
        "protocol_version": SIDECAR_PROTOCOL_VERSION,
        "__version__": __sidecar_version__,
        "engines": sorted(ENGINES.keys()),
        "model_loaded": model_loaded,
        "loading": loading,
        "kokoro_loaded": kokoro_loaded,
        "kokoro_loading": kokoro_loading,
        "qwen_loaded": qwen_loaded,
        "qwen_base17_loaded": qwen_base17_loaded,
        # #4995 — this sidecar understands `X-Capacity-Foreign: probe` on the Qwen `/load`
        # branches (a check-only dry run). An older sidecar would do a REAL load on it, so the
        # Node render pre-flight only runs when this key is true.
        "capacity_foreign_probe": True,
        "qwen_design_ever_loaded": _QWEN_DESIGN_EVER_LOADED,
        # LIVE counterpart to the latch above -- true only while a VoiceDesign is
        # actually resident or mid-load/mid-design right now.
        "qwen_design_resident": qwen_design_resident,
        # #2678 review finding — the device `qwen_design_resident` above is
        # true on, as a concrete "cuda:N" (or None off a GPU / unresolvable).
        # `_base`/`_design` share one QwenEngine instance and therefore one
        # `_device`, so this is equally the design model's card whenever
        # `qwen_design_resident` is true. Node-side capacity-retry.ts uses it
        # to qualify the design-residency wait extension: a resident design on
        # a DIFFERENT card than the one this admission was denied on can never
        # free the blocked device, so it must not extend that wait.
        #
        # NOT `_is_resident("qwen")` (#2678 review N1/N2) -- that gates on a
        # LOADED-MODEL presence scan (`_model`/`_kokoro`/`_base`/`_tts`) that
        # never checks `_design`, so it returns None whenever only the
        # VoiceDesign is resident/in-flight and Base isn't loaded, disarming
        # this field for exactly the scenario it exists to cover. See
        # `_qwen_resident_device_key`'s own docstring for the full reasoning.
        "qwen_device_key": _qwen_resident_device_key(qwen),
        "qwen_loading": qwen_loading,
        "qwen_package_installed": qwen_package_installed,
        "qwen_weights_present": qwen_weights_present,
        "qwen_base17_weights_present": _qwen_base17_weights_present(),
        "qwen_install_state": qwen_install_state,
        "coqui_package_installed": _coqui_package_installed(),
        # (#1944) Sticky, real-import-attempt truth — distinct from
        # coqui_package_installed's find_spec-only probe above, which can say
        # "installed" for a package that genuinely cannot load. None until a
        # real `from TTS.api import TTS` has been attempted (the eager startup
        # pin or a real cold-load); True/False after that. See
        # _COQUI_IMPORT_OK's doc comment.
        "coqui_import_ok": _COQUI_IMPORT_OK,
        "coqui_weights_present": _coqui_weights_present(),
        "coqui_version": _coqui_installed_version(),
        "kokoro_package_installed": _kokoro_package_installed(),
        "whisper_package_installed": _whisper_package_installed(),
        # (#1965) The same real-import-attempt truth for the other three
        # engines, alongside their find_spec-only `*_package_installed` probes.
        # Tri-state in all four cases: None = nothing has tried to import this
        # engine yet in this process (fall back to the find_spec probe — never
        # read None as "broken"); True/False = the most recent REAL import
        # attempt returned / raised.
        #
        # These are recorded opportunistically at each engine's own cold-load
        # chokepoint, so unlike Coqui there is no startup pin that can populate
        # them before first use. `qwen_import_ok` in particular means only that
        # `from qwen_tts import Qwen3TTSModel` returned — the rest of
        # `_load_qwen_model` (from_pretrained, the .to(device) move, the
        # meta-tensor retry loop) can still fail with this True.
        "kokoro_import_ok": _KOKORO_IMPORT_OK,
        "qwen_import_ok": _QWEN_IMPORT_OK,
        "whisper_import_ok": _WHISPER_IMPORT_OK,
        # ASR (srv-31) load state — its own pair, same pattern as the synth
        # engines, so the one-poll invariant holds. `asr_device` lets an
        # operator confirm whether transcription is on the GPU or CPU.
        "asr_loaded": ASR._model is not None,
        # #2131 — the Whisper model that failed to load, else null.
        "asr_load_failed_model": ASR._load_failed_model if ASR._model is None else None,
        "asr_device": ASR._device,
        # #6319 — the last `gpu_ready()` answer; /health never loads a library.
        "asr_gpu_ready": ASR._gpu_health,
        "spk_loaded": SPK._model is not None,
        "spk_device": SPK.device,
        "devices": devices,
        "gpus": _build_gpus_payload(),
        "devices_state": _device_probe_state,
        "device": device,
        "poisoned": poisoned,
        # Castwright#2709: real-session CUDA self-test result, KOKORO-ONLY
        # (distinct from `devices`/`gpus`, which are availability predictions
        # or per-request `stale_reason` badges). Measures Kokoro's ORT session
        # only; other engines (Qwen, Coqui) may have different CUDA outcomes.
        # None/None until the first real Kokoro load actually requests CUDA.
        "cuda_verified": _cuda_verification_state["verified"],
        "cuda_verification_detail": _cuda_verification_state["detail"],
        # `poison_reason` (raw exception text) is deliberately NOT surfaced here —
        # it would leak a stack-trace fragment to any /health caller (CodeQL
        # py/stack-trace-exposure). The trigger lives in the server-side log +
        # the internal `_process_poison_reason` global only.
        # side-11 item 2 — SOFT recycle signal. `recycle_pending` flips True once
        # committed crosses SIDECAR_RECYCLE_SOFT_MB OR reserved VRAM crosses the
        # VRAM soft ceiling (below either hard ceiling); the generation worker
        # reads it off this same poll and triggers a clean recycle.
        # `committed_mb` / `vram_reserved_mb` / `vram_total_mb` (may be None) give
        # the recycle decision observability without a separate /debug/memory hit.
        "recycle_pending": _recycle_pending,
        "inflight_synth": _inflight_synth,
        "committed_mb": _process_commit_mb(),
        # CURRENT-DEVICE-ONLY (#1976) — `_cuda_vram_mb()` reads
        # `torch.cuda.current_device()`, not necessarily the render/recycle
        # card, so this can under-report on a multi-GPU box. Kept as-is for
        # back-compat (`server/src/routes/sidecar-health.ts` reads it); use
        # `vram_reserved_mb_by_device` for an unambiguous per-card reading.
        "vram_reserved_mb": _vram_reserved,
        "vram_total_mb": _vram_total,
        "vram_reserved_mb_by_device": _cuda_vram_mb_per_device(),
        # EFFECTIVE hard recycle ceilings (committed RAM / reserved VRAM, MB) —
        # what this process will actually self-exit (code 43) at, after resolving
        # env + auto defaults. The Node spawn-gate compares these against its
        # configured ceilings to detect a sidecar started under a DIFFERENT
        # config (e.g. a dev launch with no .env → auto ceiling) and refuse to
        # adopt it. None when disabled / VRAM total unreadable.
        "mem_restart_mb": (_mem_restart_threshold_mb() or None),
        "vram_restart_mb": (_vram_restart_threshold_mb(_vram_total) or None),
    }


@app.get("/devices")
def devices() -> dict:
    return {"devices": _enumerate_cuda_devices(), "cpu": True}


@app.get("/capacity")
def capacity() -> dict:
    """Cross-vendor VRAM/RAM inventory for capacity-aware placement (task 1,
    vram-aware-placement plan). See probe_capacity()'s docstring for the
    per-device contract."""
    return {"devices": probe_capacity()}


@app.get("/debug/memory")
def debug_memory() -> dict[str, Any]:
    """On-demand memory readout for leak diagnosis — pairs with the per-tick
    `sidecar memory:` log line so the host-RAM curve is observable without
    attaching a profiler. Reports process RSS/private bytes, Python GC stats,
    each engine's resident-model + cache footprint, and torch CUDA
    alloc/reserved, so you can see WHICH layer is holding memory. (Added after
    the 2026-05-30 host-RAM leak.)"""
    out: dict[str, Any] = {"process": _process_mem()}
    # Surface the SAME metric the hard-recycle keys on (committed-private, the
    # OOM-relevant signal) so the leak-slope bench (scripts/bench-tts.py
    # --mem-sample) can state its success bar in the recycle's own units rather
    # than RSS. `_process_mem` already carries `private_mb` on Windows; this adds
    # the cross-platform name (uss elsewhere) under one key.
    commit = _process_commit_mb()
    if commit is not None:
        out["process"]["committed_mb"] = commit
    out["gc"] = {
        "counts": list(gc.get_count()),
        "garbage": len(gc.garbage),
        "tracked_objects": len(gc.get_objects()),
    }
    # #1996 — surface the pending-synth counter (process-wide, not engine-
    # specific) so an idle probe can read a positive "nothing generating" signal
    # instead of inferring it from a fixed wall-clock wait. Same plain GIL-safe
    # int read the drain-before-recycle path already does.
    out["inflight_synth"] = _inflight_synth
    engines: dict[str, Any] = {}
    qwen = ENGINES.get("qwen")
    if isinstance(qwen, QwenEngine):
        with qwen._cache_lock:
            prompt_cache_entries = len(qwen._prompt_cache)
        engines["qwen"] = {
            "base_loaded": qwen._base is not None,
            "design_loaded": qwen._design is not None,
            "base17_loaded": qwen._base17 is not None,
            "prompt_cache_entries": prompt_cache_entries,
        }
    coqui = ENGINES.get("coqui")
    if isinstance(coqui, CoquiEngine):
        engines["coqui"] = {"model_loaded": coqui._tts is not None}
    kokoro = ENGINES.get("kokoro")
    if isinstance(kokoro, KokoroEngine):
        engines["kokoro"] = {"model_loaded": kokoro._kokoro is not None}
    engines["whisper"] = {"model_loaded": ASR._model is not None, "device": ASR._device}
    out["engines"] = engines
    cuda: dict[str, Any] = {}
    try:
        import torch  # type: ignore

        if torch.cuda.is_available():
            cuda = {
                "allocated_mb": torch.cuda.memory_allocated() / 1_000_000.0,
                "reserved_mb": torch.cuda.memory_reserved() / 1_000_000.0,
                # total card size — `reserved_mb` crossing this is the spill line
                # the VRAM recycle keys on (see _cuda_vram_mb / _memory_watchdog).
                # #1997 review (M1) — `allocated_mb`/`reserved_mb` above already
                # read the CURRENT device (no-arg calls); `total_mb` must match,
                # or an operator sees two different totals disagree between this
                # endpoint and /health once _cuda_vram_mb() was fixed to be
                # current-device-consistent but this sibling reading wasn't.
                "total_mb": torch.cuda.get_device_properties(torch.cuda.current_device()).total_memory / 1_000_000.0,
            }
            # side-11 leak attribution: CUDA PINNED host memory (cudaHostAlloc
            # staging buffers for H2D/D2H copies). torch's caching host
            # allocator never returns pinned blocks to the OS, so this pool is
            # a candidate for the committed-RAM climb that persists with the
            # oneDNN primitive cache capped. Reporting it splits the climb into
            # "pinned staging" vs "CPU-side native heap (codec scratchpads /
            # allocator retention)" without a profiler. Guarded: the API is
            # torch>=2.6; absent/failing → the keys are simply omitted.
            try:
                host = torch.cuda.host_memory_stats()
                # Host-allocator keys have NO ".all." segment (unlike device
                # memory_stats): "allocated_bytes.current" = pinned blocks owned
                # by the allocator (active + cached — the never-returned pool),
                # "active_bytes.current" = the subset checked out to callers.
                cuda["host_pinned_owned_mb"] = (
                    host.get("allocated_bytes.current", 0) / 1_000_000.0
                )
                cuda["host_pinned_active_mb"] = (
                    host.get("active_bytes.current", 0) / 1_000_000.0
                )
            except Exception:
                pass
    except Exception:
        pass
    out["cuda"] = cuda
    # #2423 — per-device memory_stats() block (reserved/allocated/
    # inactive_split/num_alloc_retries), the instrument #1996's design
    # decision needs. Additive: the `cuda` block above is untouched.
    out["memory_stats"] = _cuda_memory_stats_per_device()
    # #3012 — FootprintTable per-key seed-vs-learned state, previously
    # unobservable from outside the process (see the class's `snapshot()`
    # docstring). Guarded the same way as every other block here: a broken
    # read degrades to omission, never a 500.
    try:
        out["footprints"] = _placement.footprints.snapshot()
    except Exception:
        pass
    return out


@app.get("/debug/codec-timing")
async def debug_codec_timing() -> dict:
    return _codec_timing_snapshot()


@app.post("/debug/codec-timing/reset")
async def debug_codec_timing_reset() -> dict:
    _codec_timing_reset()
    return {"ok": True}


@app.post("/debug/reclaim")
def debug_reclaim() -> dict[str, Any]:
    """One bare `_reclaim_device_cache()` bracketed by before/after per-device
    `memory_stats` snapshots, in a single response (#2423). #1996's design
    decision (scheduled reclaim vs a boundary-recycle redesign) hinges on
    whether a bare reclaim recovers the stranded pool — this is the only
    surface that brackets `empty_cache()` with nothing else in between (a
    load/unload cycle would conflate the reclaim with an allocation pass).

    Not inert: it frees real memory when it runs. The memory watchdog checks
    an RSS threshold (see main.py:8662, `if warn_threshold > 0 and rss >= ...`)
    before calling `_reclaim_host_and_vram()`; this route calls `_reclaim_device_cache`
    directly without that check, so it can trigger the identical `gc.collect()` +
    `empty_cache()` operation regardless of RSS — even below the watchdog's
    threshold. No auth wrapper, matching every other `/debug` route in this family
    (`debug_codec_timing`/`debug_codec_timing_reset` above) — loopback-bound by
    default via LOCAL_TTS_HOST configuration."""
    before = _cuda_memory_stats_per_device()
    reclaimed = _reclaim_device_cache("debug-reclaim")
    after = _cuda_memory_stats_per_device()
    return {"before": before, "reclaimed": reclaimed, "after": after}


def _kokoro_ensure_loaded_guarded(
    kokoro: "KokoroEngine", model: str, device: Optional[str] = None
) -> None:
    """Take `_VD_KOKORO.kokoro_synth()` around a cold Kokoro load (#3086/#3101).

    `KokoroEngine.synthesize()` wraps its whole forward (load + create) in the
    arbiter, but `/load` calls `_ensure_loaded` directly, bypassing it. A cold
    load isn't just bookkeeping: on the DirectML profile it runs a real one-shot
    forward (`_directml_selftest_or_fallback`'s `kokoro.create("ok", ...)`) to
    prove the provider actually works — exactly the "raw Kokoro synth" that must
    not co-reside with an active VoiceDesign forward. Routing the cold `/load`
    through the same gate `synthesize()` uses closes that bypass. The startup
    preload path also goes through this wrapper for consistency, though the
    lifespan startup completes before uvicorn accepts requests, so no design
    forward can be in flight at that point."""
    # B4 ruling: this gate is unconditional on the device being GPU (even if a
    # CPU-admitted load arrives via `device="cpu"` from capacity admission). The
    # blanket exclusion is simpler than scoping to GPU devices only; CPU loads
    # that wait for GPU designs are delayed but don't actually contend, and this
    # rare path (capacity admission hitting the GPU limit) is acceptable.
    with _VD_KOKORO.kokoro_synth():
        kokoro._ensure_loaded(model, device=device)


@app.post("/load")
async def load_model(req: Request) -> JSONResponse:
    """Load a TTS engine's model into memory. Idempotent — returns `ready`
    immediately if the model is already resident.

    Body: `{ engine?: 'coqui' | 'kokoro', model?: str }`. `engine` defaults
    to `'coqui'` for back-compat with existing callers; `model` defaults to
    `xtts_v2` for Coqui and `v1` for Kokoro. Each engine has its own
    `_load_lock` so concurrent UI clicks against the same engine serialise,
    but a Coqui load and a Kokoro load can proceed in parallel."""
    try:
        body = await _read_json_body(req)
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    engine_id = body.get("engine")
    if not isinstance(engine_id, str) or engine_id not in {"coqui", "kokoro", "qwen"}:
        engine_id = "coqui"

    # srv-17c drain fence (same as /synthesize): while a recycle is draining, the
    # model is still resident, so the per-engine branches below would answer
    # `ready` INSTANTLY — but /synthesize fast-fails 503 until the respawn. That
    # split made the server's readiness gate (ensureSidecarEngineReady → /load)
    # see `ready` and march a queued chapter straight into a 503, dropping every
    # chapter a free worker picked up during the ~2-min drain window (the
    # 2026-05-31 cascade). Report not-ready here too so the gate POLLS through
    # the drain+respawn instead of trusting a model that won't accept synth yet.
    if _restart_pending:
        return JSONResponse(
            {"detail": "Voice engine is recycling to free memory; retry shortly."},
            status_code=503,
        )

    # Capacity-aware placement (task 2, vram-aware-placement plan): mirrors
    # /synthesize's admission wrapping (`SEG_CAPACITY_ADMISSION`, default
    # ON, opt-out with =0). Held ACROSS the cold load (peak reservation covers the load's own
    # transient VRAM spike, not just steady-state residency) and released on
    # exit either way. Flag-OFF/`None` device leaves env resolution
    # byte-for-byte unchanged.
    if engine_id == "kokoro":
        kokoro = ENGINES.get("kokoro")
        if not isinstance(kokoro, KokoroEngine):
            return JSONResponse(
                {"status": "error", "error": "kokoro engine missing"}, status_code=500
            )
        if kokoro._kokoro is not None:
            return JSONResponse({"status": "ready"})
        async with kokoro._load_lock:
            if kokoro._kokoro is not None:
                return JSONResponse({"status": "ready"})
            kokoro._loading = True
            try:
                if _capacity_admission_enabled() and not _engine_env_cpu("kokoro"):
                    cap = _ENGINE_CAPACITY_PROFILE.get("kokoro", {"cpu_capable": True, "heavy": False})
                    async with _placement.reservation(
                        "kokoro", None, {},
                        cpu_capable=cap["cpu_capable"], heavy=cap["heavy"],
                        pinned=_engine_env_pin("kokoro"),
                        foreign=_foreign_policy(req),
                    ) as adm:
                        if "noCapacity" in adm:
                            return _no_capacity(adm)
                        await asyncio.to_thread(
                            _kokoro_ensure_loaded_guarded, kokoro, "v1", adm["device"]
                        )
                else:
                    await asyncio.to_thread(_kokoro_ensure_loaded_guarded, kokoro, "v1")
            except Exception as e:
                return error_response(e, log, status=500)
            finally:
                kokoro._loading = False
        return JSONResponse({"status": "ready"})

    if engine_id == "qwen":
        qwen = ENGINES.get("qwen")
        if not isinstance(qwen, QwenEngine):
            return JSONResponse(
                {"status": "error", "error": "qwen engine missing"}, status_code=500
            )
        qwen_model_sel = body.get("model")
        qwen_policy = _foreign_policy(req)  # `probe` is honoured on these two branches only
        if qwen_model_sel == "1.7b":
            # 1.7B-Base variant (fs-55 anchored emotion workflow). Same
            # single-flight pattern as the 0.6B branch; uses _base17 sentinel.
            if qwen._base17 is not None:
                return JSONResponse({"status": "ready"})
            if qwen_policy.get("probe"):
                return await _qwen_load_probe("1.7b", qwen_policy)
            async with qwen._load_lock:
                if qwen._base17 is not None:
                    return JSONResponse({"status": "ready"})
                qwen._loading = True
                try:
                    if _capacity_admission_enabled() and not _engine_env_cpu("qwen"):
                        cap = _ENGINE_CAPACITY_PROFILE.get("qwen", {"cpu_capable": False, "heavy": True})
                        async with _placement.reservation(
                            "qwen", "1.7b", {},
                            cpu_capable=cap["cpu_capable"], heavy=cap["heavy"],
                            pinned=_engine_env_pin("qwen"),
                            foreign=_foreign_policy(req),
                            retry=_capacity_retry(req),
                        ) as adm:
                            if "noCapacity" in adm:
                                return _no_capacity(adm)
                            await asyncio.to_thread(qwen._ensure_base17_loaded, device=adm["device"])
                    else:
                        await asyncio.to_thread(qwen._ensure_base17_loaded)
                except Exception as e:
                    return error_response(e, log, status=500)
                finally:
                    qwen._loading = False
            return JSONResponse({"status": "ready"})
        # Default (no model or model != "1.7b"): warm the resident 0.6B-Base.
        if qwen._base is not None:
            return JSONResponse({"status": "ready"})
        if qwen_policy.get("probe"):
            return await _qwen_load_probe(None, qwen_policy)
        async with qwen._load_lock:
            if qwen._base is not None:
                return JSONResponse({"status": "ready"})
            qwen._loading = True
            try:
                if _capacity_admission_enabled() and not _engine_env_cpu("qwen"):
                    cap = _ENGINE_CAPACITY_PROFILE.get("qwen", {"cpu_capable": False, "heavy": True})
                    async with _placement.reservation(
                        "qwen", None, {},
                        cpu_capable=cap["cpu_capable"], heavy=cap["heavy"],
                        pinned=_engine_env_pin("qwen"),
                        foreign=_foreign_policy(req),
                        retry=_capacity_retry(req),
                    ) as adm:
                        if "noCapacity" in adm:
                            return _no_capacity(adm)
                        # Warms the resident Base (clone/synth) model only;
                        # the heavy VoiceDesign model loads transiently
                        # during design_voice.
                        await asyncio.to_thread(qwen._ensure_base_loaded, device=adm["device"])
                else:
                    # Warms the resident Base (clone/synth) model only; the heavy
                    # VoiceDesign model loads transiently during design_voice.
                    await asyncio.to_thread(qwen._ensure_base_loaded)
            except Exception as e:
                return error_response(e, log, status=500)
            finally:
                qwen._loading = False
        return JSONResponse({"status": "ready"})

    model = body.get("model")
    if not isinstance(model, str) or not model.strip():
        model = "xtts_v2"

    coqui = ENGINES.get("coqui")
    if not isinstance(coqui, CoquiEngine):
        return JSONResponse({"status": "error", "error": "coqui engine missing"}, status_code=500)

    if coqui._tts is not None:
        return JSONResponse({"status": "ready"})

    async with coqui._load_lock:
        # Re-check under the lock — another concurrent request may have just
        # finished loading while we were waiting on the mutex.
        if coqui._tts is not None:
            return JSONResponse({"status": "ready"})
        coqui._loading = True
        try:
            if _capacity_admission_enabled() and not _engine_env_cpu("coqui"):
                cap = _ENGINE_CAPACITY_PROFILE.get("coqui", {"cpu_capable": False, "heavy": True})
                async with _placement.reservation(
                    "coqui", None, {},
                    cpu_capable=cap["cpu_capable"], heavy=cap["heavy"],
                    pinned=_engine_env_pin("coqui"),
                    foreign=_foreign_policy(req),
                ) as adm:
                    if "noCapacity" in adm:
                        return _no_capacity(adm)
                    await asyncio.to_thread(coqui._ensure_loaded, model, device=adm["device"])
            else:
                await asyncio.to_thread(coqui._ensure_loaded, model)
        except Exception as e:
            return error_response(e, log, status=500)
        finally:
            coqui._loading = False
    # `_ensure_loaded` can discard a load rather than publish it (#1918) — a
    # Stop pressed mid-load lands here with nothing resident. Report the
    # engine's ACTUAL residency rather than assuming the call above means
    # "ready": on this ticket's own headline scenario (Load clicked, Stop
    # pressed mid-load), the sidecar must not tell Node the model is ready
    # while `coqui._tts is None`.
    return JSONResponse({"status": "ready" if coqui._tts is not None else "idle"})


@app.post("/render-lease")
async def render_lease(req: Request) -> JSONResponse:
    """#4079 — the server renews this only while a Quality (1.7B) chapter render is registered; the
    idle watchdog will not unload the 1.7B-Base while any lease is live. Body:
    `{ holder: str, ttl_seconds: number }`; `ttl_seconds <= 0` releases. A lease
    that is not renewed expires on its own (capped at `_RENDER_LEASE_MAX_S`), so
    a crashed server cannot pin VRAM."""
    try:
        body = await _read_json_body(req)
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    holder = body.get("holder")
    ttl = body.get("ttl_seconds")
    if (
        not isinstance(holder, str) or not holder or isinstance(ttl, bool)
        or not isinstance(ttl, (int, float)) or not math.isfinite(ttl)
    ):
        # NaN / inf never expire (`nan <= now` is False), which would defeat
        # "a crashed server cannot pin VRAM".
        return JSONResponse({"error": "holder (string) and a finite ttl_seconds (number) required"}, status_code=400)
    _render_lease_set(holder, float(ttl))
    return JSONResponse({"status": "ok", "active": _render_lease_active()})


@app.post("/unload")
async def unload_model(req: Request) -> JSONResponse:
    """Drop a TTS engine's loaded model and free GPU memory. Idempotent —
    returns `idle` whether or not the engine had a model resident.

    Body: `{ engine?: 'coqui' | 'kokoro' }`, default `'coqui'`. Coqui unload
    is what the Analysing screen fires automatically to evict TTS before
    warming the analyzer LLM. Kokoro unload is reachable the same way this
    route's own body suggests — the in-app Stop pill — but that is not the
    only, or even the ordinary, path (#2631 review N9, correcting this
    docstring to match `KokoroEngine.unload()`'s own): `PRELOAD_KOKORO` is
    OFF by default (fs-60), so Kokoro loads lazily on demand rather than
    eagerly at sidecar start, and this route is also called automatically by
    two VRAM-eviction sites (the VoiceDesign-load eviction, and the Qwen
    1.7B-Base-mint eviction) whenever Kokoro happens to be resident — both
    evict-then-reload on the next synth, with no Stop pill involved."""
    try:
        body = await _read_json_body(req)
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    engine_id = body.get("engine")
    if not isinstance(engine_id, str) or engine_id not in {"coqui", "kokoro", "qwen"}:
        engine_id = "coqui"

    if engine_id == "kokoro":
        kokoro = ENGINES.get("kokoro")
        if isinstance(kokoro, KokoroEngine):
            await asyncio.to_thread(kokoro.unload)
        return JSONResponse({"status": "idle"})

    if engine_id == "qwen":
        qwen = ENGINES.get("qwen")
        if isinstance(qwen, QwenEngine):
            qwen_model_sel = body.get("model")
            if qwen_model_sel == "1.7b":
                await asyncio.to_thread(qwen.unload_base17)
            else:
                await asyncio.to_thread(qwen.unload)
        return JSONResponse({"status": "idle"})

    coqui = ENGINES.get("coqui")
    if isinstance(coqui, CoquiEngine):
        await asyncio.to_thread(coqui.unload)
    return JSONResponse({"status": "idle"})


@app.post("/parent")
async def adopt_parent(req: Request) -> JSONResponse:
    """#4054 -- a server that adopted this sidecar says so: `{pid, startMs}`.
    Re-arms the parent watch on that pid and cancels a pending grace exit (the
    old server died, e.g. a `tsx watch` reload). Loopback callers only: the
    server reaches the sidecar on 127.0.0.1. `armed: false` when this sidecar
    has no watcher (hand-launched) -- it is then left as it was; `reason: "exiting"` when the grace already ran out and this
    sidecar is on its way out."""
    if (req.client.host if req.client else "") not in ("127.0.0.1", "::1"):
        return JSONResponse({"error": "loopback only"}, status_code=403)
    try:
        body = await _read_json_body(req)
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    pid, start_ms = body.get("pid"), body.get("startMs")
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return JSONResponse({"error": "pid must be a positive integer"}, status_code=400)
    armed = parent_watch.rearm(pid, start_ms if isinstance(start_ms, int) else None)
    if not armed and parent_watch.is_exiting():
        return JSONResponse({"armed": False, "reason": "exiting"})
    return JSONResponse({"armed": armed})


def _recycle_thresholds_label(soft_mb: float, hard_mb: float) -> str:
    """The thresholds beside one reading in the `/recycle` log line. 0 or less is
    off, in the start-up line's word. The soft figure is named only when a soft
    threshold was crossed (`_recycle_pending`)."""
    soft, hard = (f"{mb:.0f}MB" if mb > 0 else "DISABLED" for mb in (soft_mb, hard_mb))
    return f"(soft threshold {soft}, hard ceiling {hard})" if _recycle_pending else f"(hard ceiling {hard})"


def _planned_recycle_message(commit_mb: float) -> str:
    """The log line for a server-requested recycle (#6729). Unlike
    `_schedule_restart_exit`'s breach line, nothing here says a hard ceiling
    tripped: it prints the thresholds beside the current reading. The VRAM part
    is left out when there is no reading."""
    vram_part = ""
    try:
        _alloc, reserved, total = _cuda_vram_mb()
        if reserved is not None:
            thresholds = _recycle_thresholds_label(
                _vram_recycle_soft_threshold_mb(total), _vram_restart_threshold_mb(total)
            )
            vram_part = f"; reserved VRAM {reserved:.0f}MB {thresholds}"
    except Exception:
        vram_part = ""
    crossed = " after a soft recycle threshold was crossed" if _recycle_pending else ""
    committed = _recycle_thresholds_label(_mem_recycle_soft_threshold_mb(), _mem_restart_threshold_mb())
    return (
        f"sidecar planned recycle, asked for by the server{crossed}: "
        f"committed {commit_mb:.0f}MB {committed}"
        f"{vram_part} — draining {_inflight_synth} in-flight synth (grace {_drain_grace_ms()}ms) "
        f"then self-exiting (code {_RESTART_EXIT_CODE}) so the server respawns a fresh process."
    )


@app.post("/recycle")
async def recycle() -> JSONResponse:
    """Server-triggered CLEAN recycle (side-11 item 2). The generation worker
    POSTs this between two batches or at a chapter boundary after seeing
    `recycle_pending` in /health, so the leak-forced recycle lands with nothing in
    flight rather than at the hard ceiling.
    The server's supervisor also POSTs it, on a timer, to an
    adopted sidecar that reports `recycle_pending` or is over its committed-memory
    adopt ceiling, so the route cannot assume either. Reuses the hard watchdog's drain->exit path:
    `_schedule_recycle_exit` flips `_restart_pending` (new synth fast-fails 503),
    drains `_inflight_synth` bounded by SIDECAR_DRAIN_GRACE_MS, then os._exit(43)
    so srv-15 respawns a fresh process; the server's readiness gate rides out the
    respawn. Idempotent — a second call (or a concurrent hard tick) is a no-op via
    the `_restart_scheduled` guard. Returns 202 immediately; the drain runs on a
    daemon thread."""
    commit = _process_commit_mb() or 0.0
    _schedule_recycle_exit(_RESTART_EXIT_CODE, _planned_recycle_message(commit), "committed memory", card=None)
    return JSONResponse({"status": "recycling", "committed_mb": commit}, status_code=202)


@app.get("/speakers")
def speakers() -> dict[str, Any]:
    """List the voice names each loaded engine knows about. Used by the
    Node-side base-voices aggregator (server/src/tts/base-voices.ts) to
    populate the cast picker with the live catalog rather than a stale
    hardcoded list. Engine keys are present even when empty (model not
    loaded yet or manifest enumeration failed) so the consumer can tell
    "no voices" from "engine unknown".

    Kokoro's list is the English subset (28 voices) — non-English voices
    are filtered out at engine load time per the project's English-only
    scope."""
    out: dict[str, Any] = {}
    coqui = ENGINES.get("coqui")
    if isinstance(coqui, CoquiEngine):
        out["coqui"] = coqui._speakers
    kokoro = ENGINES.get("kokoro")
    if isinstance(kokoro, KokoroEngine):
        out["kokoro"] = kokoro._voices
    # Qwen's "catalog" is the set of DESIGNED voices (read from the cached
    # manifests under voices/qwen/), not a fixed list — bespoke per-character
    # voices, available even when the model isn't loaded.
    qwen = ENGINES.get("qwen")
    if isinstance(qwen, QwenEngine):
        out["qwen"] = qwen.list_voices()
    return out


@app.post("/qwen/design-voice")
async def qwen_design_voice(req: Request) -> Response:
    """Design + cache a reusable bespoke Qwen voice from a persona, and return
    an audition preview (PCM, same wire shape as /synthesize) of the calibration
    line spoken in the new voice.

    Body: `{ voiceId, instruct, language?, calibrationText? }`. `instruct` is the
    natural-language persona (e.g. "a warm, gentle teenage girl, mid-paced, with
    a hint of anxiety"); the caller composes it from the character's profile.
    Idempotent-ish — re-designing the same voiceId overwrites its embedding."""
    try:
        body = await _read_json_body(req)
    except Exception:
        raise HTTPException(status_code=400, detail="Body must be JSON.")
    voice_id = body.get("voiceId")
    instruct = body.get("instruct")
    language = body.get("language")
    calibration_text = body.get("calibrationText")
    voice_uuid = body.get("voiceUuid") if isinstance(body.get("voiceUuid"), str) else None
    mint_method = body.get("mintMethod") if isinstance(body.get("mintMethod"), str) else None
    fallback_for = body.get("fallbackFor") if isinstance(body.get("fallbackFor"), dict) else None
    if not isinstance(voice_id, str) or not voice_id.strip():
        raise HTTPException(status_code=400, detail="`voiceId` is required.")
    if not isinstance(instruct, str) or not instruct.strip():
        raise HTTPException(status_code=400, detail="`instruct` is required.")
    _cap = _max_text_length()
    if _cap > 0 and len(instruct) > _cap:
        raise HTTPException(
            status_code=400,
            detail=f"`instruct` too long ({len(instruct)} chars > {_cap} cap).",
        )
    if _cap > 0 and isinstance(calibration_text, str) and len(calibration_text) > _cap:
        raise HTTPException(
            status_code=400,
            detail=f"`calibrationText` too long ({len(calibration_text)} chars > {_cap} cap).",
        )

    qwen = ENGINES.get("qwen")
    if not isinstance(qwen, QwenEngine):
        return JSONResponse({"detail": "qwen engine missing"}, status_code=500)

    progress_token = body.get("progressToken") if isinstance(body.get("progressToken"), str) else None
    progress_url = body.get("progressUrl") if isinstance(body.get("progressUrl"), str) else None
    _report = (
        (lambda ph: _post_progress(progress_url, progress_token, ph))
        if progress_token and progress_url
        else None
    )

    # srv-17c drain fence (see /synthesize): while a recycle is draining,
    # fast-fail new designs with a 503 instead of letting one start on a
    # process that's about to hard-exit — _inflight_synth below only protects
    # a design/mint call already IN FLIGHT when the recycle was scheduled.
    if _restart_pending:
        return JSONResponse(
            {"detail": "Voice engine is recycling to free memory; retry shortly."},
            status_code=503,
        )

    global _inflight_synth
    _inflight_synth += 1
    try:
        # Capacity-aware placement (task 3, vram-aware-placement plan): mirrors
        # /qwen/load's admission wrapping (`SEG_CAPACITY_ADMISSION`, default
        # ON, opt-out with =0). Held across the (possibly cold) VoiceDesign + Base load AND the
        # design forward, released on exit either way. Flag-OFF leaves the call
        # byte-for-byte unchanged (no device arg).
        if _capacity_admission_enabled() and not _engine_env_cpu("qwen"):
            async with _placement.reservation(
                "qwen", "1.7b", {"op": "design"},
                cpu_capable=False, heavy=True,
                pinned=_engine_env_pin("qwen"),
                foreign=_foreign_policy(req),
            ) as adm:
                if "noCapacity" in adm:
                    return _no_capacity(adm)
                result = await asyncio.to_thread(
                    qwen.design_voice,
                    voice_id.strip(),
                    instruct.strip(),
                    language if isinstance(language, str) else None,
                    calibration_text if isinstance(calibration_text, str) else None,
                    voice_uuid,
                    _report,
                    mint_method,
                    fallback_for,
                    adm["device"],
                )
        else:
            result = await asyncio.to_thread(
                qwen.design_voice,
                voice_id.strip(),
                instruct.strip(),
                language if isinstance(language, str) else None,
                calibration_text if isinstance(calibration_text, str) else None,
                voice_uuid,
                _report,
                mint_method,
                fallback_for,
            )
    except Base17ContentionTimeoutError as exc:
        # #2752 finding — design_voice() needed to evict the resident 1.7B-Base
        # model, but a base17 load/mint stayed in flight past unload_base17()'s
        # bounded wait. Same non-poisoned, retry-safe 503 shape as the analogous
        # DesignContentionTimeoutError mapping — this route was missing the arm
        # entirely and fell into the generic 500 below.
        log.warning("/qwen/design-voice: base17 contention timeout: %s", exc)
        return JSONResponse(
            {"detail": str(exc), "code": "base17_in_flight"},  # exc-text-safe: Base17ContentionTimeoutError message is a curated static template plus a timeout number; never a traceback or third-party string
            status_code=503,
        )
    except Exception as e:
        err_str = f"{e}"  # exc-text-safe: err_str is used only for pattern matching (_CUDA_POISON_RE.search) and logging; the response body is hardcoded
        if _CUDA_POISON_RE.search(err_str):
            log.warning("/qwen/design-voice CUDA poison (voiceId=%s): %s", voice_id, e)
            _mark_cuda_poisoned(err_str)
            return JSONResponse(
                {
                    "detail": (
                        "GPU is out of memory — likely another job (generation/analysis/design) "
                        "is using it. Free up GPU memory and try again."
                    ),
                    "poisoned": True,
                    "code": "gpu_poisoned",
                },
                status_code=503,
            )
        log.exception("/qwen/design-voice failed (voiceId=%s)", voice_id)
        return JSONResponse({"detail": "Internal error."}, status_code=500)
    finally:
        # Counted regardless of outcome — a load-fault self-recycle scheduled
        # WHILE this design is in flight (main.py _schedule_model_load_fault_restart)
        # must wait for it to actually finish before the process hard-exits.
        _inflight_synth -= 1

    return Response(
        content=result.pcm,
        media_type=f"audio/L16;codec=pcm;rate={result.sample_rate}",
        headers={"X-Sample-Rate": str(result.sample_rate)},
    )


@app.post("/qwen/clone-voice")
async def qwen_clone_voice(req: Request) -> Response:
    """Distil a caller-supplied reference clip (raw s16le mono PCM body) into a
    reusable Qwen clone prompt and return an audition preview (PCM, same wire
    shape as /synthesize). Headers: X-Sample-Rate (required), X-Voice-Id
    (required, the qwen-<uuid> id), X-Ref-Text (base64 UTF-8 transcript,
    required), X-Audition-Text (base64, optional), X-Language (optional).
    Uses the 0.6B Base model only — never VoiceDesign. Fails loud (no
    FALLBACK) on distil/audition error."""
    import base64 as _b64
    import numpy as np  # type: ignore

    if _process_poisoned:
        return JSONResponse(
            {"detail": "Voice engine is in a poisoned CUDA state and must be restarted.", "poisoned": True},
            status_code=503,
        )
    if _restart_pending:
        return JSONResponse(
            {"detail": "Voice engine is recycling to free memory; retry shortly."},
            status_code=503,
        )

    pcm = await req.body()
    if not pcm:
        raise HTTPException(status_code=400, detail="empty PCM body")
    try:
        sample_rate = int(req.headers.get("X-Sample-Rate", "0"))
    except (TypeError, ValueError):
        sample_rate = 0
    if sample_rate <= 0:
        raise HTTPException(status_code=400, detail="X-Sample-Rate header (>0) is required.")
    voice_id = (req.headers.get("X-Voice-Id") or "").strip()
    if not voice_id:
        raise HTTPException(status_code=400, detail="X-Voice-Id header is required.")
    try:
        ref_text = _b64.b64decode(req.headers.get("X-Ref-Text", "")).decode("utf-8")
    except Exception:
        raise HTTPException(status_code=400, detail="X-Ref-Text must be base64 UTF-8.")
    if not ref_text.strip():
        raise HTTPException(status_code=400, detail="X-Ref-Text header (base64 transcript) is required.")
    audition_text: Optional[str] = None
    _aud = req.headers.get("X-Audition-Text")
    if _aud:
        try:
            audition_text = _b64.b64decode(_aud).decode("utf-8")
        except Exception:
            audition_text = None
    language = req.headers.get("X-Language") or None

    qwen = ENGINES.get("qwen")
    if not isinstance(qwen, QwenEngine):
        return JSONResponse({"detail": "qwen engine missing"}, status_code=500)

    ref_audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0

    global _inflight_synth
    _inflight_synth += 1
    try:
        if _capacity_admission_enabled() and not _engine_env_cpu("qwen"):
            async with _placement.reservation(
                "qwen", "0.6b", {"op": "clone"},
                cpu_capable=False, heavy=True,
                pinned=_engine_env_pin("qwen"),
                foreign=_foreign_policy(req),
                retry=_capacity_retry(req),
            ) as adm:
                if "noCapacity" in adm:
                    return _no_capacity(adm)
                result = await asyncio.to_thread(
                    qwen.clone_voice, voice_id, ref_audio, sample_rate,
                    ref_text, audition_text, language, None, adm["device"],
                )
        else:
            result = await asyncio.to_thread(
                qwen.clone_voice, voice_id, ref_audio, sample_rate,
                ref_text, audition_text, language,
            )
    except Exception as e:
        err_str = f"{e}"  # exc-text-safe: err_str is used only for pattern matching (_CUDA_POISON_RE.search) and logging; the response body is hardcoded
        if _CUDA_POISON_RE.search(err_str):
            log.warning("/qwen/clone-voice CUDA poison (voiceId=%s): %s", voice_id, e)
            _mark_cuda_poisoned(err_str)
            return JSONResponse(
                {"detail": ("GPU is out of memory — likely another job is using it. "
                            "Free up GPU memory and try again."),
                 "poisoned": True, "code": "gpu_poisoned"},
                status_code=503,
            )
        log.exception("/qwen/clone-voice failed (voiceId=%s)", voice_id)
        return JSONResponse({"detail": "Internal error."}, status_code=500)
    finally:
        _inflight_synth -= 1

    return Response(
        content=result.pcm,
        media_type=f"audio/L16;codec=pcm;rate={result.sample_rate}",
        headers={"X-Sample-Rate": str(result.sample_rate), "X-Base-Model": qwen.BASE_MODEL},
    )


@app.post("/qwen/mint-variant")
async def qwen_mint_variant(req: Request) -> Response:
    """Mint an emotion variant anchored to an existing base voice and return an
    audition preview (PCM, same wire shape as /synthesize).

    Body: `{ baseVoiceId, variantVoiceId, emotionInstruct, language?,
    calibrationText?, voiceUuid? }`. `baseVoiceId` must have been designed first
    via POST /qwen/design-voice; `emotionInstruct` is the natural-language emotion
    modifier (e.g. "Delivered angrily, with raised intensity and edge.").

    Returns 409 when `baseVoiceId` has no cached embedding (design it first)."""
    try:
        body = await _read_json_body(req)
    except Exception:
        raise HTTPException(status_code=400, detail="Body must be JSON.")
    base_voice_id = body.get("baseVoiceId")
    variant_voice_id = body.get("variantVoiceId")
    emotion_instruct = body.get("emotionInstruct")
    language = body.get("language")
    calibration_text = body.get("calibrationText")
    voice_uuid = body.get("voiceUuid") if isinstance(body.get("voiceUuid"), str) else None
    if not isinstance(base_voice_id, str) or not base_voice_id.strip():
        raise HTTPException(status_code=400, detail="`baseVoiceId` is required.")
    if not isinstance(variant_voice_id, str) or not variant_voice_id.strip():
        raise HTTPException(status_code=400, detail="`variantVoiceId` is required.")
    if not isinstance(emotion_instruct, str) or not emotion_instruct.strip():
        raise HTTPException(status_code=400, detail="`emotionInstruct` is required.")

    qwen = ENGINES.get("qwen")
    if not isinstance(qwen, QwenEngine):
        return JSONResponse({"detail": "qwen engine missing"}, status_code=500)

    progress_token = body.get("progressToken") if isinstance(body.get("progressToken"), str) else None
    progress_url = body.get("progressUrl") if isinstance(body.get("progressUrl"), str) else None
    _report = (
        (lambda ph: _post_progress(progress_url, progress_token, ph))
        if progress_token and progress_url
        else None
    )

    # srv-17c drain fence — see /synthesize and /qwen/design-voice.
    if _restart_pending:
        return JSONResponse(
            {"detail": "Voice engine is recycling to free memory; retry shortly."},
            status_code=503,
        )

    global _inflight_synth
    _inflight_synth += 1
    try:
        # Capacity-aware placement (task 3, vram-aware-placement plan): mirrors
        # /qwen/design-voice above. Mint co-loads 0.6B-Base + 1.7B-Base (~5654 MB
        # measured), heavier than the plain 1.7B synth (~3915 MB) and far rarer,
        # so it reserves its OWN `qwen.1.7b.mint` footprint rather than sharing —
        # and being drowned in — the synth-dominated window (#1738). Flag-OFF
        # leaves the call byte-for-byte unchanged (no device arg).
        if _capacity_admission_enabled() and not _engine_env_cpu("qwen"):
            async with _placement.reservation(
                "qwen", "1.7b", {"op": "mint"},
                cpu_capable=False, heavy=True,
                pinned=_engine_env_pin("qwen"),
                foreign=_foreign_policy(req),
            ) as adm:
                if "noCapacity" in adm:
                    return _no_capacity(adm)
                result = await asyncio.to_thread(
                    qwen.mint_variant,
                    base_voice_id.strip(),
                    variant_voice_id.strip(),
                    emotion_instruct.strip(),
                    language if isinstance(language, str) else None,
                    calibration_text if isinstance(calibration_text, str) else None,
                    voice_uuid,
                    _report,
                    adm["device"],
                )
        else:
            result = await asyncio.to_thread(
                qwen.mint_variant,
                base_voice_id.strip(),
                variant_voice_id.strip(),
                emotion_instruct.strip(),
                language if isinstance(language, str) else None,
                calibration_text if isinstance(calibration_text, str) else None,
                voice_uuid,
                _report,
            )
    except DesignContentionTimeoutError as exc:
        # #2070 review R6 — mint_variant() also calls unload_design() (to
        # evict a lingering VoiceDesign before its own 1.7B-Base load, see
        # QwenEngine.mint_variant), so it can raise this the same way
        # /synthesize and /synthesize-batch can. Same non-poisoned, retry-safe
        # 503 shape as those two — this route was missing the arm entirely and
        # fell into the generic 500 below.
        log.warning("/qwen/mint-variant: design contention timeout: %s", exc)
        return JSONResponse(
            {"detail": str(exc), "code": "design_in_flight"},  # exc-text-safe: DesignContentionTimeoutError message is a curated static template plus a timeout number; never a traceback or third-party string
            status_code=503,
        )
    except VoiceNotDesignedError as exc:
        log.warning("/qwen/mint-variant: base voice not designed — %s", exc)
        return JSONResponse(
            {"detail": f"Base voice '{base_voice_id}' has not been designed yet."},
            status_code=409,
        )
    except Base17UnavailableError as exc:
        log.warning("/qwen/mint-variant: 1.7B-Base %s", exc.reason)
        return JSONResponse(
            {
                "code": "base17-unavailable",
                "reason": exc.reason,
                "detail": f"Qwen 1.7B-Base unavailable ({exc.reason}).",  # exc-text-safe: exc.reason is constrained to 'not-installed' or 'corrupt' (set in Base17UnavailableError.__init__)
            },
            status_code=503,
        )
    except Exception as e:
        err_str = f"{e}"  # exc-text-safe: err_str is used only for pattern matching (_CUDA_POISON_RE.search) and logging; the response body is hardcoded
        if _CUDA_POISON_RE.search(err_str):
            log.warning("/qwen/mint-variant CUDA poison (baseVoiceId=%s): %s", base_voice_id, e)
            _mark_cuda_poisoned(err_str)
            return JSONResponse(
                {
                    "detail": (
                        "GPU is out of memory — likely another job (generation/analysis/design) "
                        "is using it. Free up GPU memory and try again."
                    ),
                    "poisoned": True,
                    "code": "gpu_poisoned",
                },
                status_code=503,
            )
        log.exception("/qwen/mint-variant failed (baseVoiceId=%s)", base_voice_id)
        return JSONResponse({"detail": "Internal error."}, status_code=500)
    finally:
        _inflight_synth -= 1

    return Response(
        content=result.pcm,
        media_type=f"audio/L16;codec=pcm;rate={result.sample_rate}",
        headers={"X-Sample-Rate": str(result.sample_rate)},
    )


@app.post("/qwen/evict-voice")
async def qwen_evict_voice(req: Request) -> Response:
    """Drop a designed voice from the in-memory clone-prompt cache so the next
    synth re-reads its embedding from disk.

    Used by the server's voice-design 'promote' step (plan 161), which moves a
    previewed embedding onto a stable voiceId behind the sidecar's back. Since
    #4040 a cached prompt is already re-validated against the .pt on disk on
    every lookup (`_pt_file_sig`), so a stale embedding is no longer served
    without this call; it still frees the old entry eagerly and deletes the
    derived `__1.7b.pt` (which the next 1.7B render would otherwise re-check
    and re-derive). Idempotent: a miss is a no-op `evicted: false`."""
    try:
        body = await _read_json_body(req)
    except Exception:
        raise HTTPException(status_code=400, detail="Body must be JSON.")
    voice_id = body.get("voiceId")
    if not isinstance(voice_id, str) or not voice_id.strip():
        raise HTTPException(status_code=400, detail="`voiceId` is required.")
    qwen = ENGINES.get("qwen")
    evicted = False
    if isinstance(qwen, QwenEngine):
        stripped_id = voice_id.strip()
        with qwen._cache_lock:
            evicted = qwen._prompt_cache.pop(stripped_id, None) is not None
        qwen._evict_17b_prompt(stripped_id)
    return JSONResponse({"ok": True, "evicted": evicted})


@app.post("/xtts/clone-voice")
async def xtts_clone_voice(req: Request) -> Response:
    """Distil a caller-supplied reference clip (raw s16le mono PCM body) into
    persisted XTTS conditioning latents (`CoquiEngine.clone_voice`, Task 9)
    and return an audition preview (PCM, same wire shape as /synthesize).
    Headers: X-Sample-Rate (required), X-Voice-Id (required, the
    `xtts-<uuid>` storage key — CoquiEngine.XTTS_KEY_PREFIX),
    X-Audition-Text (base64, optional — falls back to
    CoquiEngine.DEFAULT_AUDITION_TEXT when absent or undecodable),
    X-Language (optional). No X-Ref-Text: unlike Qwen's clone prompt,
    XTTS's `get_conditioning_latents` is purely acoustic and takes no
    transcript. Fails loud (no fallback) on derive/audition error — a
    cloned voice is provenance==='cloned', which is a fail-loud contract
    (Property 1)."""
    import base64 as _b64
    import numpy as np  # type: ignore

    if _process_poisoned:
        return JSONResponse(
            {"detail": "Voice engine is in a poisoned CUDA state and must be restarted.", "poisoned": True},
            status_code=503,
        )
    if _restart_pending:
        return JSONResponse(
            {"detail": "Voice engine is recycling to free memory; retry shortly."},
            status_code=503,
        )

    pcm = await req.body()
    if not pcm:
        raise HTTPException(status_code=400, detail="empty PCM body")
    try:
        sample_rate = int(req.headers.get("X-Sample-Rate", "0"))
    except (TypeError, ValueError):
        sample_rate = 0
    if sample_rate <= 0:
        raise HTTPException(status_code=400, detail="X-Sample-Rate header (>0) is required.")
    voice_id = (req.headers.get("X-Voice-Id") or "").strip()
    if not voice_id:
        raise HTTPException(status_code=400, detail="X-Voice-Id header is required.")
    # GATE 1 MIN-6 — enforce at the boundary that WRITES the artifact the
    # invariant `synthesize()` later relies on. That method enters its
    # cloned-voice branch ONLY for `voice.startswith(XTTS_KEY_PREFIX)`; a
    # clone accepted under a non-prefixed id would persist a perfectly good
    # `.pt`, return a 200 + audition, and then at render time fall through to
    # the catalogue substitution path — a successful clone whose renders are
    # silently swapped for a stock speaker (Property 1's exact shape). The
    # only shipped producer of this header (derive-engine-artifact.ts) always
    # sends `cloneStorageKey(engine, voiceUuid)`, so this is defence in depth
    # — but the invariant was asserted only in a comment and never checked.
    if not voice_id.startswith(CoquiEngine.XTTS_KEY_PREFIX):
        raise HTTPException(
            status_code=400,
            detail=(
                f"X-Voice-Id must be a cloned-voice storage key starting with "
                f"'{CoquiEngine.XTTS_KEY_PREFIX}' — /synthesize routes cloned voices on that "
                "prefix, so a clone stored under any other id would render as a "
                "substituted catalogue speaker."
            ),
        )

    coqui = ENGINES.get("coqui")
    if not isinstance(coqui, CoquiEngine):
        return JSONResponse({"detail": "coqui engine missing"}, status_code=500)

    # X-Audition-Text decode. Local `_b64` import (see the verified trap on
    # /qwen/clone-voice above) — a bare module-scope `_b64` doesn't exist, so
    # this must be imported in THIS function too. Falls back to
    # DEFAULT_AUDITION_TEXT on a missing/empty/undecodable header — unlike
    # QwenEngine.clone_voice, CoquiEngine.clone_voice's `audition_text` param
    # has no engine-side fallback of its own (no ref_text to fall back to),
    # so the route must always hand it a concrete non-empty string.
    audition_text = coqui.DEFAULT_AUDITION_TEXT
    _aud = req.headers.get("X-Audition-Text")
    if _aud:
        try:
            decoded = _b64.b64decode(_aud).decode("utf-8").strip()
        except Exception:
            decoded = ""
        if decoded:
            audition_text = decoded
    language = req.headers.get("X-Language") or None

    ref_audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0

    # X-Device-Hint (optional) — a device PREFERENCE carried on this one
    # /xtts/clone-voice call, distinct from COQUI_DEVICE's process-lifetime
    # pin. Used by the lazy Coqui derive (derive-engine-artifact.ts via
    # clone-voice-resolver.ts) to land THIS derive on a specific GPU (e.g.
    # cuda:1) while Qwen stays resident elsewhere, without ever touching the
    # engine's own env pin.
    #
    # LIFETIME (#3061 review C5 — this used to read "per-REQUEST", which was
    # false in effect): the header decides WHICH CARD A COLD LOAD LANDS ON,
    # and nothing more. XTTS cannot migrate cards without a reload, so once
    # a hinted cold load publishes, `_publish_loaded_locked` writes
    # `self._device = device` and Coqui stays on that card for the REST OF
    # ITS RESIDENCY — every later /synthesize and every later unhinted
    # derive included — until `unload()` restores `_requested_device`. The
    # hint is per-request only in the sense that it is never persisted and
    # never overwrites `_requested_device`. Against an ALREADY-RESIDENT
    # engine it is a no-op in the other direction: `_ensure_loaded` returns
    # early on a live `_tts`, and `_resolve_admission` skips `preferred`
    # whenever `constraint` (residency, else the env pin) is set, so a hint
    # can neither move a loaded model nor mis-book its VRAM.
    #
    # It goes to `reservation(preferred=...)`, NOT
    # `pinned` (#3061 review C3): the hinted card is tried first and
    # ordinary unconstrained placement is the fallback, so a busy or absent
    # hinted card degrades to today's behaviour instead of a 60-second
    # capacity-retry stall ending in a stock-catalogue-voice substitution.
    # The operator's own `COQUI_DEVICE` pin still wins outright — a
    # per-request preference must not overrule a `risk: 'high'` registry
    # knob the operator set deliberately. Absent header -> byte-for-byte the
    # prior behaviour; an invalid header value is treated the same as an
    # invalid registry device value (see `_parse_device_hint`) — logged and
    # ignored, never fatal.
    device_hint = _parse_device_hint(req.headers.get("X-Device-Hint"))

    global _inflight_synth
    _inflight_synth += 1
    try:
        if _capacity_admission_enabled() and not _engine_env_cpu("coqui"):
            cap = _ENGINE_CAPACITY_PROFILE.get("coqui", {"cpu_capable": False, "heavy": True})
            async with _placement.reservation(
                "coqui", None, {},
                cpu_capable=cap["cpu_capable"], heavy=cap["heavy"],
                pinned=_engine_env_pin("coqui"),
                preferred=device_hint,
                foreign=_foreign_policy(req),
            ) as adm:
                if "noCapacity" in adm:
                    return _no_capacity(adm)
                result = await asyncio.to_thread(
                    coqui.clone_voice, voice_id, ref_audio, sample_rate, audition_text,
                    language=language, device=adm["device"],
                )
        else:
            result = await asyncio.to_thread(
                coqui.clone_voice, voice_id, ref_audio, sample_rate, audition_text,
                language=language,
            )
    except Exception as e:
        err_str = f"{e}"  # exc-text-safe: err_str is used only for pattern matching (_CUDA_POISON_RE.search) and logging; the response body is hardcoded
        if _CUDA_POISON_RE.search(err_str):
            log.warning("/xtts/clone-voice CUDA poison (voiceId=%s): %s", voice_id, e)
            _mark_cuda_poisoned(err_str)
            return JSONResponse(
                {"detail": ("GPU is out of memory — likely another job is using it. "
                            "Free up GPU memory and try again."),
                 "poisoned": True, "code": "gpu_poisoned"},
                status_code=503,
            )
        log.exception("/xtts/clone-voice failed (voiceId=%s)", voice_id)
        return JSONResponse({"detail": "Internal error."}, status_code=500)
    finally:
        _inflight_synth -= 1

    # X-Coqui-Version / X-Model-Id come from the manifest `clone_voice` just
    # persisted (Task 9's json_path — `coquiVersion`/`modelId`), rather than
    # re-derived here, so the response can never disagree with what's on
    # disk. `modelId` is the FULL resolved model string (e.g.
    # "tts_models/multilingual/multi-dataset/xtts_v2"), not the short
    # "xtts_v2" alias — this route is the first consumer of that field and
    # deliberately echoes it verbatim rather than inventing a second form.
    #
    # fs-38 Wave 3c Task 19 fix round 1 (IMPORTANT-2) — coqui_version's
    # not-yet-known default MUST be "" (empty), never "unknown". Node's
    # derive-engine-artifact.ts stores this header verbatim as a voice's
    # `coquiVersion`, and `isArtifactVersionStale` only treats an EMPTY
    # stored/current version as "not stale" — "unknown" is truthy, so under
    # Task 19's live oracle a manifest-read failure here would have
    # permanently misclassified that voice as stale (every classify triggers
    # a spurious GPU re-derive, which can itself fail to re-read the
    # manifest and re-stamp "unknown" — an infinite loop). Under Task 18's
    # permanent '' current-version this was inert (isArtifactVersionStale
    # never fires when current is empty, however stored reads); Task 19's
    # real oracle made it live. `model_id`'s "unknown" default is untouched
    # — modelId is never a staleness comparand, only coquiVersion is.
    coqui_version = ""
    model_id = "unknown"
    _pt_path, json_path = coqui._voice_paths(voice_id)
    try:
        with open(json_path, "r", encoding="utf-8") as fh:
            manifest = json.load(fh)
        coqui_version = manifest.get("coquiVersion", coqui_version)
        model_id = manifest.get("modelId", model_id)
    except Exception:
        log.warning("Could not read cloned-voice manifest '%s' for response headers.", json_path)

    return Response(
        content=result.pcm,
        media_type=f"audio/L16;codec=pcm;rate={result.sample_rate}",
        headers={
            "X-Sample-Rate": str(result.sample_rate),
            "X-Coqui-Version": coqui_version,
            "X-Model-Id": model_id,
        },
    )


@app.post("/xtts/evict-voice")
async def xtts_evict_voice(req: Request) -> Response:
    """Drop a cloned XTTS voice's in-memory conditioning-latents cache entry
    and bump its evict epoch (`CoquiEngine._bump_evict_epoch`, Task 10's
    cache-epoch contract). Mirrors /qwen/evict-voice's shape and idempotence,
    but the payload is Property 2 ("erasure is total"): called by the
    server's clone-revoke/purge flow (Task 13's `purgeCloneArtifacts`) AFTER
    it deletes the on-disk `.pt`/`.json` AND the `.derive-src.tmp.wav`
    reference-audio leftover a hard/external process kill can strand beside
    them (Task 13's job, not this route's — this route only ever touches the
    in-memory cache), so neither a stale resident cache entry NOR an
    in-flight `torch.load` racing the purge can keep a revoked voice
    renderable — `_load_voice_latents` re-checks the epoch immediately
    before installing into the cache. Deliberately NOT gated on the engine's
    load state (`coqui._tts`): a voice can have warm latents cached from an
    earlier synth even after the model itself was later unloaded (e.g. the
    UI's Stop button), and revoke must still reach it. Idempotent: a miss is
    a no-op `evicted: false`.

    WHAT THIS RESPONSE DOES NOT GUARANTEE (Task 11a): this route deliberately
    never takes `_synth_lock` — it must return immediately and can never
    block or deadlock behind a multi-second forward — so `{"ok": true}` means
    "the cache entry and epoch are updated", NOT "any in-flight render for
    this voice has stopped". `synthesize()` re-checks the epoch immediately
    before its GPU forward and aborts on a mismatch, which closes the window
    to (at most) a single forward already past that check — a render that
    had already entered `tts_model.inference()` before this call landed
    still completes and its audio is still returned to that caller."""
    try:
        body = await _read_json_body(req)
    except Exception:
        raise HTTPException(status_code=400, detail="Body must be JSON.")
    voice_id = body.get("voiceId")
    if not isinstance(voice_id, str) or not voice_id.strip():
        raise HTTPException(status_code=400, detail="`voiceId` is required.")
    coqui = ENGINES.get("coqui")
    evicted = False
    if isinstance(coqui, CoquiEngine):
        # GATE 1 MIN-3 — ONE critical section for the membership read and the
        # pop (`_bump_evict_epoch` returns whether it dropped an entry), so
        # the reported flag can never disagree with what was actually
        # evicted. The previous shape read membership under its own
        # `_latents_lock` acquisition and popped under a second one, which let
        # a `_load_voice_latents` install this voice in the gap and be
        # silently dropped while the response still said `evicted: false`.
        #
        # NOT case-folded, deliberately: `synthesize` keys `_latents_cache`/
        # `_evict_epoch` by the RAW voice id (see its cloned branch — it
        # refuses a case-varied prefix outright rather than normalising, so
        # the only keys that can ever be cached are byte-identical to Node's
        # own `cloneStorageKey`). Folding here would look up a key that can
        # never exist and silently evict nothing.
        evicted = coqui._bump_evict_epoch(voice_id.strip())
    return JSONResponse({"ok": True, "evicted": evicted})


@app.post("/synthesize")
async def synthesize(req: Request) -> Response:
    try:
        body = await _read_json_body(req)
    except Exception:
        raise HTTPException(status_code=400, detail="Body must be JSON.")

    engine_id = body.get("engine")
    model = body.get("model")
    voice = body.get("voice")
    text = body.get("text")
    language = body.get("language")  # fs-60 — optional per-request language (Coqui only honors it)

    if not isinstance(engine_id, str) or engine_id not in ENGINES:
        return JSONResponse(
            {"detail": f"unknown engine '{engine_id}'. Available: {sorted(ENGINES)}"},
            status_code=400,
        )
    if not isinstance(model, str) or not model:
        raise HTTPException(status_code=400, detail="`model` is required.")
    if not isinstance(voice, str) or not voice:
        raise HTTPException(status_code=400, detail="`voice` is required.")
    if not isinstance(text, str) or not text.strip():
        raise HTTPException(status_code=400, detail="`text` is required.")
    _cap = _max_text_length()
    if _cap > 0 and len(text) > _cap:
        raise HTTPException(
            status_code=400,
            detail=f"`text` too long ({len(text)} chars > {_cap} cap).",
        )

    engine = ENGINES[engine_id]

    # Cross-request poison fence. A CUDA device-side assert corrupts the
    # whole CUDA context for the lifetime of this Python process — every
    # subsequent CUDA call (including the next /synthesize) raises the same
    # error. Without this gate, the Node side hits the same 500 once per
    # chapter and the cascade detector takes ~2 chapters to bail. With it,
    # we fail fast and give the Node side a single fatal classification
    # that surfaces a clear "restart the sidecar" banner.
    if _process_poisoned:
        # The poison trigger (raw exception text) is logged server-side via
        # _mark_cuda_poisoned's caller; it is NEVER echoed into the response
        # body (CodeQL py/stack-trace-exposure).
        return JSONResponse(
            {
                "detail": (
                    "Voice engine is in a poisoned CUDA state from a prior CUDA "
                    "error and must be restarted. A fresh process is being "
                    "respawned automatically; retry once /health responds again."
                ),
                "poisoned": True,
            },
            status_code=503,
        )

    # srv-17c drain fence: while a recycle is draining, fast-fail new synth with
    # a NON-poisoned 503 so no fresh chapter enters the dying process. The server
    # classifies this as transient (5xx, not poisoned) and its in-worker recovery
    # waits out the respawn — the in-flight chapter already counted below drains.
    if _restart_pending:
        return JSONResponse(
            {"detail": "Voice engine is recycling to free memory; retry shortly."},
            status_code=503,
        )

    global _inflight_synth
    _inflight_synth += 1
    try:
        # CRITICAL: offload to a worker thread.
        #
        # XTTS inference is CPU-bound Python (numpy/torch) and takes 30s–3min
        # per call. Running it inline on the event loop blocks the entire
        # process from accepting *any* inbound request — including the Node
        # proxy's /health probe, which then times out at 2s and the UI's
        # sidecar pill flips to "unreachable" the instant generation starts,
        # even though the sidecar is busy doing exactly what it should.
        #
        # asyncio.to_thread runs the sync call on a worker thread and yields
        # control back to the event loop, so /health stays sub-50ms during
        # synthesis. This is the single biggest UX fix in the sidecar.
        #
        # SEG_CAPACITY_ADMISSION (task 4, vram-aware-placement plan, default
        # ON, opt-out with =0): when on, hold a peak-VRAM reservation across the forward so a
        # concurrent op can't double-book the same headroom, and refuse with a
        # `noCapacity` 503 up front rather than let the forward OOM. This ALSO
        # covers any lazy cold-load inside engine.synthesize, since the full
        # peak is held before the call starts (#4079: a resident 1.7B-Base only
        # changes this request's own fit check, never the booking, and the
        # reservation keeps other admissions from evicting that base until
        # release). Off (the default): unchanged behaviour. An engine set to
        # `cpu` is not admitted to a GPU (#6417, `_engine_env_cpu`).
        if _capacity_admission_enabled() and not _engine_env_cpu(engine_id):
            cap = _ENGINE_CAPACITY_PROFILE.get(engine_id, {"cpu_capable": False, "heavy": True})
            async with _placement.reservation(
                engine_id, model, {}, cpu_capable=cap["cpu_capable"], heavy=cap["heavy"],
                pinned=_engine_env_pin(engine_id),
                foreign=_foreign_policy(req),
                retry=_capacity_retry(req),
            ) as adm:
                if "noCapacity" in adm:
                    return _no_capacity(adm)
                # A cold lazy load goes to the card the reservation is on.
                result = await asyncio.to_thread(
                    engine.synthesize, model, voice, text, language, adm["device"]
                )
        else:
            result = await asyncio.to_thread(engine.synthesize, model, voice, text, language)
    except VoiceLanguageUnsupportedError as exc:
        # GATE 1 MIN-4 — MUST precede the `VoiceNotDesignedError` arm below
        # (this is a subclass of it, so the broader arm would otherwise
        # swallow it). The voice is cloned and its artifact loaded; the loaded
        # XTTS model simply doesn't list this language. Reporting that as
        # `voice_not_designed` told the user to clone the voice again — a
        # remedy that cannot work. `str(exc)` is safe to echo: the message is
        # built entirely from the requested voice/language and the model's own
        # config language list (see `CoquiEngine.synthesize`), never from a
        # traceback or a third-party exception string.
        log.warning(
            "/synthesize: language unsupported — engine=%s voice=%s: %s",
            engine_id, voice, exc,
        )
        return JSONResponse(
            {"detail": str(exc), "code": "voice_language_unsupported"},  # exc-text-safe: voice_language_unsupported echoes the curated VoiceLanguageUnsupportedError literal (audit at main.py:2808-2811, the raise; class at main.py:6255-6263), built from voice/config strings, never a traceback or third-party string
            status_code=409,
        )
    except VoiceNotDesignedError as exc:
        # #1063 — the requested voice/variant has no cached embedding on disk.
        # That's a bad-input condition (design the voice/variant first), not an
        # engine fault, so surface a clear, actionable 409 instead of the opaque
        # 500 below. Mirrors the /qwen/mint-variant handler. The CUDA-poison
        # fence is intentionally skipped — a missing .pt never poisons the
        # context — so the process keeps serving other voices.
        log.warning(
            "/synthesize: voice not designed — engine=%s voice=%s: %s",
            engine_id, voice, exc,
        )
        return JSONResponse(
            {"detail": f"Voice '{voice}' has not been designed yet.", "code": "voice_not_designed"},
            status_code=409,
        )
    except VoiceLoadFailedError as exc:
        # #6423 — the voice's cached file cannot be loaded. A property of that
        # one voice, not an engine fault: no poison marking, and the body names
        # the voice under its own code so the server never matches on text.
        log.warning(
            "/synthesize: voice load failed — engine=%s voice=%s", engine_id, exc.voice,
        )
        return JSONResponse(
            {"detail": f"Voice '{exc.voice}' could not be loaded.", "code": "voice_load_failed", "voice": exc.voice},  # exc-text-safe: exc.voice is the voice id the caller sent, never exception text
            status_code=409,
        )
    except DesignContentionTimeoutError as exc:
        # #2070 — the design-wins eviction policy timed out. Non-poisoned 503
        # (mirrors the srv-17c drain fence above): transient, safe to retry,
        # not a CUDA/process fault.
        log.warning(
            "/synthesize: design contention timeout — engine=%s voice=%s: %s",
            engine_id, voice, exc,
        )
        return JSONResponse(
            {"detail": str(exc), "code": "design_in_flight"},  # exc-text-safe: DesignContentionTimeoutError message is a curated static template plus a timeout number; never a traceback or third-party string
            status_code=503,
        )
    except Exception as e:
        # Internal-only — feeds CUDA-poison detection + the server-side log,
        # never a response body (the body stays generic below).
        err_str = f"{e}"  # exc-text-safe: err_str is used only for pattern matching (_CUDA_POISON_RE.search) and logging; the response body is hardcoded
        # Forensic log: the offending text + speaker + language make a
        # post-mortem possible. Without these, "synth failed" with no
        # context means we keep hitting the same input bug blind. Truncated
        # to ~200 chars so log lines stay scannable; the full text is
        # already in the manuscript so this is just a beacon.
        truncated = text if len(text) <= 200 else text[:200] + "…"
        log.exception(
            "synth failed (engine=%s model=%s voice=%s text_len=%d text_preview=%r)",
            engine_id, model, voice, len(text), truncated,
        )

        # CUDA-poisoned detection. PyTorch/NVIDIA semantics: once a kernel
        # raises a device-side assert, the CUDA context is corrupted for the
        # lifetime of the process — empty_cache(), del model, even creating
        # a fresh model won't reset it. Only a process restart will.
        # Flag the engine so subsequent /synthesize calls fail-fast with a
        # 503 + structured detail (handled at the top of this route), AND
        # schedule a deferred os._exit(_POISON_EXIT_CODE) so the start.ps1
        # supervisor wraps us in a while-loop and brings up a fresh process
        # with a clean CUDA context. The user sees a brief "click Retry"
        # window while uvicorn rebinds :9000 (~2 s, model lazy-loads on the
        # next /synthesize).
        if _CUDA_POISON_RE.search(err_str):
            log.error(
                "CUDA poisoned — scheduling self-exit so the supervisor "
                "respawns a fresh process. Trigger: engine=%s model=%s voice=%s "
                "text_preview=%r",
                engine_id, model, voice, truncated,
            )
            _mark_cuda_poisoned(err_str)
            return JSONResponse(
                {"detail": "Internal error.", "poisoned": True},
                status_code=503,
            )

        return JSONResponse({"detail": "Internal error."}, status_code=500)
    finally:
        _inflight_synth -= 1  # srv-17c: clears the recycle drain regardless of outcome

    headers = {"X-Sample-Rate": str(result.sample_rate)}
    if result.substituted_from is not None:
        # Tell the Node side we couldn't honour the requested voice. The
        # synth still completed (with a fallback voice), so this isn't a
        # failure — just a signal that the upstream catalog has drifted.
        headers["X-Voice-Substituted-From"] = result.substituted_from
    if result.cap_hit:
        # #5578 — the take ran to the decode cap (a runaway); the Node segment
        # QA marks it suspect whatever its duration ratio.
        headers["X-Decode-Cap-Hit"] = "1"
    return Response(
        content=result.pcm,
        media_type=f"audio/L16;codec=pcm;rate={result.sample_rate}",
        headers=headers,
    )


@app.post("/transcribe")
async def transcribe(req: Request) -> Response:
    """ASR content-QA (srv-31). Transcribe one synthesised sentence's PCM so the
    server can word-error-rate the transcript against the manuscript text and
    catch a "fluent but wrong words" generation.

    Body: raw int16 LE mono PCM (the same bytes /synthesize emits). Headers:
    `X-Sample-Rate` (required) and optional `X-Language` (Whisper language hint;
    non-English books pass their language or the WER is meaningless). Returns
    JSON `{ text, language, avg_logprob, no_speech_prob, compression_ratio }`.

    Offloaded to a worker thread like /synthesize so /health stays sub-50 ms
    while a transcribe runs. Honours the same poison + recycle-drain fences."""
    if _process_poisoned:
        # Trigger text is server-side log only — never echoed to the response.
        return JSONResponse(
            {
                "detail": (
                    "Voice engine is in a poisoned CUDA state and must be restarted."
                ),
                "poisoned": True,
            },
            status_code=503,
        )
    if _restart_pending:
        return JSONResponse(
            {"detail": "Voice engine is recycling to free memory; retry shortly."},
            status_code=503,
        )

    pcm = await req.body()
    if not pcm:
        raise HTTPException(status_code=400, detail="empty PCM body")
    try:
        sample_rate = int(req.headers.get("X-Sample-Rate", "0"))
    except (TypeError, ValueError):
        sample_rate = 0
    if sample_rate <= 0:
        raise HTTPException(status_code=400, detail="X-Sample-Rate header (>0) is required.")
    language = req.headers.get("X-Language") or None
    word_timestamps = req.headers.get("X-Word-Timestamps") is not None

    global _inflight_synth
    _inflight_synth += 1
    try:
        # #6319: a change of device (another request loaded the model between
        # the decision and the lock) and a cuBLAS load error each decide once
        # more, from the start.
        device_changed = library_failed = False
        while True:
            try:
                # Off the event loop: an unload reclaims, and the first
                # `device_for_request` loads libraries.
                await asyncio.to_thread(ASR.drop_stale_model)
                # Capacity-aware placement (task 4, vram-aware-placement plan): only
                # when ASR is GPU-configured (ASR_DEVICE=cuda/rocm) — the cpu-default
                # path (zero VRAM) never touches _placement, flag-on or off. A no-fit
                # probe 503s before the (possibly cold) load ever runs.
                # #6319: asked off the event loop — the first call loads libraries.
                device = await asyncio.to_thread(ASR.device_for_request)
                on_gpu = _parse_device(device)[0] in ("cuda", "rocm")
                if on_gpu and _capacity_admission_enabled():
                    async with _placement.reservation(
                        "asr", ASR._model_name, {},
                        cpu_capable=False, heavy=False,
                        pinned=_engine_env_pin("asr"),
                        foreign=_foreign_policy(req),
                    ) as adm:
                        if "noCapacity" in adm:
                            return _no_capacity(adm)
                        # Thread the admitted card as a param (#1730 gap 2) — the load
                        # honours it under the lock; nothing pre-mutates the shared
                        # ASR._device across the unlocked gap.
                        result = await asyncio.to_thread(
                            ASR.transcribe, pcm, sample_rate, language, word_timestamps,
                            adm["device"],
                        )
                else:
                    # #6319: a CPU fallback names the device, so the load does not go
                    # back to the requested card.
                    fallback = not on_gpu and _parse_device(ASR._requested_device)[0] in ("cuda", "rocm")
                    result = await asyncio.to_thread(
                        ASR.transcribe, pcm, sample_rate, language, word_timestamps,
                        "cpu" if fallback else None,
                    )
                break
            except AsrDeviceChanged:
                if device_changed:
                    raise
                device_changed = True
            except Exception as e:
                if library_failed or not _CUBLAS_LOAD_RE.search(f"{e}"):  # exc-text-safe: pattern match only
                    raise
                library_failed = True
                log.warning("Whisper: cuBLAS 12 failed in use; using the CPU until restart.", exc_info=True)
                ASR.mark_gpu_library_failed()
    except Exception as e:
        # Internal-only — CUDA-poison detection + server-side log, never a body.
        err_str = f"{e}"  # exc-text-safe: err_str is used only for pattern matching (_CUDA_POISON_RE.search) and logging; the response body is hardcoded
        log.exception("transcribe failed (sample_rate=%d bytes=%d)", sample_rate, len(pcm))
        # Same CUDA-poison fence as /synthesize — a device-side assert here
        # corrupts the shared context just the same.
        # #6319 — a cuBLAS load error that survived the CPU retry is still not a
        # broken CUDA context.
        if not _CUBLAS_LOAD_RE.search(err_str) and _CUDA_POISON_RE.search(err_str):
            _mark_cuda_poisoned(err_str)
            return JSONResponse({"detail": "Internal error.", "poisoned": True}, status_code=503)
        # #2131 — a model whose name or weights cannot load is permanent, not a
        # mid-restart blip (out-of-memory and device failures never get here).
        # Checked after the poison fence: a poisoned load still needs a recycle.
        if isinstance(e, AsrModelLoadError):
            return JSONResponse({"detail": "Internal error.", "asrLoadFailed": True}, status_code=500)
        return JSONResponse({"detail": "Internal error."}, status_code=500)
    finally:
        _inflight_synth -= 1  # srv-31: clears the recycle drain regardless of outcome
    return JSONResponse(result)


@app.post("/embed")
async def embed(req: Request) -> Response:
    """Speaker embedding (srv-36). Accepts raw int16 LE mono PCM and returns a
    192-d unit-norm ECAPA-TDNN embedding for speaker-similarity scoring.

    Body: raw int16 LE mono PCM. Header: `X-Sample-Rate` (required).
    Returns JSON `{ "embedding": float[192], "dim": 192, "sample_rate": 16000 }`.

    Offloaded to a worker thread so /health stays sub-50 ms while an embed
    runs. Honours the same poison + recycle-drain fences as /transcribe."""
    if _process_poisoned:
        return JSONResponse(
            {
                "detail": (
                    "Voice engine is in a poisoned CUDA state and must be restarted."
                ),
                "poisoned": True,
            },
            status_code=503,
        )
    if _restart_pending:
        return JSONResponse(
            {"detail": "Voice engine is recycling to free memory; retry shortly."},
            status_code=503,
        )

    pcm = await req.body()
    if not pcm:
        raise HTTPException(status_code=400, detail="empty PCM body")
    try:
        sample_rate = int(req.headers.get("X-Sample-Rate", "0"))
    except (TypeError, ValueError):
        sample_rate = 0
    if sample_rate <= 0:
        raise HTTPException(status_code=400, detail="X-Sample-Rate header (>0) is required.")

    global _inflight_synth
    _inflight_synth += 1
    try:
        # Capacity-aware placement (task 4, vram-aware-placement plan): only
        # when SPK is GPU-configured (SPK_DEVICE=cuda/rocm) — the cpu-default
        # path never touches _placement. The cold load happens inside
        # ensure_loaded(), so the reservation must wrap BOTH the load and the
        # embed call.
        on_gpu = _parse_device(SPK.device)[0] in ("cuda", "rocm")
        if on_gpu and _capacity_admission_enabled():
            async with _placement.reservation(
                "spk", None, {},
                cpu_capable=False, heavy=False,
                pinned=_engine_env_pin("spk"),
                foreign=_foreign_policy(req),
            ) as adm:
                if "noCapacity" in adm:
                    return _no_capacity(adm)
                # Thread the admitted card as a param (#1730 gap 2) — applied
                # under ensure_loaded()'s load lock, not pre-mutated outside it.
                await SPK.ensure_loaded(adm["device"])  # srv-47 R2-B: a cuda LOAD poison must be fenced too
                embedding = await asyncio.to_thread(SPK.embed, pcm, int(sample_rate))
        else:
            await SPK.ensure_loaded()  # srv-47 R2-B: a cuda LOAD poison must be fenced too
            embedding = await asyncio.to_thread(SPK.embed, pcm, int(sample_rate))
    except Exception as e:
        err_str = f"{e}"  # exc-text-safe: err_str is used only for pattern matching (_CUDA_POISON_RE.search) and logging; the response body is hardcoded
        log.exception("embed failed (sample_rate=%d bytes=%d)", sample_rate, len(pcm))
        if _CUDA_POISON_RE.search(err_str):
            _mark_cuda_poisoned(err_str)
            return JSONResponse({"detail": "Internal error.", "poisoned": True}, status_code=503)
        return JSONResponse({"detail": "Internal error."}, status_code=500)
    finally:
        _inflight_synth -= 1  # srv-36: clears the recycle drain regardless of outcome
    return JSONResponse({"embedding": embedding, "dim": len(embedding), "sample_rate": SPK.TARGET_SR})


@app.post("/synthesize-batch")
async def synthesize_batch(req: Request) -> Response:
    r"""TRUE batching (plan 112) — Qwen-only. Synthesises N sentences in ONE
    batched forward and returns them as a single length-prefixed binary frame:

        {"sampleRate":24000,"lengths":[l0,l1,…]}\n<pcm0><pcm1>…

    The header is one minified-JSON line (newline-free) terminated by the FIRST
    \n; the body is each item's 16-bit LE mono PCM concatenated in item order,
    sliced by `lengths`. Binary (not base64) avoids ~33 % inflation per chapter
    and parses with the Node client's existing arrayBuffer() read."""
    try:
        body = await _read_json_body(req)
    except Exception:
        raise HTTPException(status_code=400, detail="Body must be JSON.")

    engine_id = body.get("engine")
    model = body.get("model")
    items = body.get("items")
    # fs-57 Task 6: batch-level live-instruct flag. Default False so legacy
    # callers (no key) keep the wrapper path. Per-item `instruct` rides on each
    # items[] entry and is only honoured on the 1.7B live-instruct path.
    live_instruct = bool(body.get("liveInstruct", False))

    # Batching is a Qwen-only capability: only generate_voice_clone runs a true
    # batched forward. Coqui/Kokoro have no list API, so the Node side never
    # routes them here (it falls back to per-call /synthesize for them).
    if engine_id != "qwen":
        return JSONResponse(
            {"detail": f"/synthesize-batch is qwen-only, got engine '{engine_id}'."},
            status_code=400,
        )
    if not isinstance(model, str) or not model:
        raise HTTPException(status_code=400, detail="`model` is required.")
    if not isinstance(items, list) or not items:
        raise HTTPException(status_code=400, detail="`items` must be a non-empty list.")
    for i, item in enumerate(items):
        if not isinstance(item, dict):
            raise HTTPException(status_code=400, detail=f"item {i} must be an object.")
        if not isinstance(item.get("voice"), str) or not item["voice"]:
            raise HTTPException(status_code=400, detail=f"item {i}: `voice` is required.")
        if not isinstance(item.get("text"), str) or not item["text"].strip():
            raise HTTPException(status_code=400, detail=f"item {i}: `text` is required.")
        _cap = _max_text_length()
        if _cap > 0 and len(item["text"]) > _cap:
            raise HTTPException(
                status_code=400,
                detail=f"item {i}: `text` too long ({len(item['text'])} chars > {_cap} cap).",
            )
        # fs-57 Task 7 (m4): cap per-item `instruct` on the live-instruct path.
        # A pathologically long instruct (copy-paste accident, fuzzer input) can
        # overflow the tokenizer context just as an oversized `text` can.  Mirror
        # the text cap exactly: same _cap constant, same HTTP 400 shape.  Only
        # enforced when live_instruct is on (the instruct key is ignored otherwise).
        instruct_val = item.get("instruct")
        if live_instruct and isinstance(instruct_val, str) and _cap > 0 and len(instruct_val) > _cap:
            raise HTTPException(
                status_code=400,
                detail=f"item {i}: `instruct` too long ({len(instruct_val)} chars > {_cap} cap).",
            )
        # #1951 — OPTIONAL per-item `language` (the sidecar language WORD, e.g.
        # "German"). Absent is the normal case and means "use this voice's
        # manifest language"; Node sends it only for a cloned voice, whose
        # manifest language is meaningless for book synth. There is deliberately
        # NO route-level language field and no `synthesize_batch` signature
        # change — the value rides on the item dict, which is handed to the
        # engine verbatim.
        #
        # Present-but-not-a-string is a caller bug, and silently ignoring it
        # would render a whole chapter in the wrong language with no signal at
        # all — 400 it, exactly as `voice`/`text` are validated above. Do NOT
        # coerce: str(42) would be accepted downstream as a language word.
        if "language" in item and not isinstance(item["language"], str):
            raise HTTPException(
                status_code=400,
                detail=f"item {i}: `language` must be a string when present.",
            )

    engine = ENGINES["qwen"]

    # Same process-wide poison fence as /synthesize: once the CUDA context is
    # corrupted, every batched forward re-raises until a fresh process — fail
    # fast with the structured 503 so the Node side surfaces the restart banner
    # instead of retrying into the dead context.
    if _process_poisoned:
        return JSONResponse(
            {
                "detail": (
                    "Voice engine is in a poisoned CUDA state from a prior CUDA "
                    "error and must be restarted. A fresh process is being "
                    "respawned automatically; retry once /health responds again."
                ),
                "poisoned": True,
            },
            status_code=503,
        )

    # srv-17c drain fence — same as /synthesize: a recycling sidecar fast-fails
    # new batches with a non-poisoned 503 so the server's in-worker recovery
    # rides out the respawn instead of a fresh batch entering the dying process.
    if _restart_pending:
        return JSONResponse(
            {"detail": "Voice engine is recycling to free memory; retry shortly."},
            status_code=503,
        )

    global _inflight_synth
    _inflight_synth += 1
    try:
        # Offload like /synthesize so /health stays responsive while the
        # (potentially multi-second) batched forward runs on a worker thread.
        #
        # #6417 — this is normally where a render's Qwen model loads, so a batch
        # that would load one frees idle models first. This route never refuses
        # a load: one that still does not fit goes ahead with a warning, and one
        # beside the other Qwen tier is admitted at once (`retry=True`: no Node
        # retry is coming). A warm batch takes no reservation, and neither does
        # a `cpu` setting (`_engine_env_cpu`).
        if (
            _capacity_admission_enabled()
            and not _engine_env_cpu("qwen")
            and _placement.will_load("qwen", model, {})
        ):
            cap = _ENGINE_CAPACITY_PROFILE.get("qwen", {"cpu_capable": False, "heavy": True})
            async with _placement.reservation(
                "qwen", model, {}, cpu_capable=cap["cpu_capable"], heavy=cap["heavy"],
                pinned=_engine_env_pin("qwen"),
                retry=True,
            ) as adm:
                if "noCapacity" in adm:
                    card = adm["noCapacity"]["deviceKey"]  # None: the probe lists no card
                    log.warning(
                        "admission (qwen): loading%s: needs %d MiB and %s; loading anyway",
                        _admission_model_label("qwen", model), adm["noCapacity"]["neededMb"],
                        f"does not fit {card}" if card else "no graphics card is listed",
                    )
                # A refusal carries no "device": the engine's own pref then applies.
                result = await asyncio.to_thread(
                    engine.synthesize_batch, model, items, live_instruct, adm.get("device")
                )
        else:
            # #6417 — a warm batch holds no reservation, so its model is kept
            # before the thread hop: another engine's load must not free it
            # ahead of the engine's own claim. The 0.6B is claimed. The 1.7B
            # is kept off other admissions' ladders instead: a claim here would
            # be held while `synthesize_batch` waits for an in-flight design
            # (`unload_design`), and that design waits for the claim to clear
            # (`unload_base17`), so the design would time out.
            if not isinstance(engine, QwenEngine):
                claim = nullcontext()
            elif model == "1.7b":
                claim = _placement.protect_steps("qwen.base17")
            else:
                claim = engine._base_activity()
            with claim:
                result = await asyncio.to_thread(
                    engine.synthesize_batch, model, items, live_instruct
                )
    except VoiceLoadFailedError as exc:
        # #6423 — same shape as /synthesize; also covers an absent file in a
        # batch. No poison marking, no exception text in the body.
        log.warning(
            "/synthesize-batch: voice load failed (model=%s items=%d voice=%s)",
            model, len(items), exc.voice,
        )
        return JSONResponse(
            {"detail": f"Voice '{exc.voice}' could not be loaded.", "code": "voice_load_failed", "voice": exc.voice},  # exc-text-safe: exc.voice is the voice id the caller sent, never exception text
            status_code=409,
        )
    except DesignContentionTimeoutError as exc:
        # #2070 — same design-wins eviction policy as /synthesize.
        log.warning(
            "/synthesize-batch: design contention timeout (model=%s items=%d): %s",
            model, len(items), exc,
        )
        return JSONResponse(
            {"detail": str(exc), "code": "design_in_flight"},  # exc-text-safe: DesignContentionTimeoutError message is a curated static template plus a timeout number; never a traceback or third-party string
            status_code=503,
        )
    except Exception as e:
        # Internal-only — forensic log + CUDA-poison detection, never a body.
        err_str = f"{e}"  # exc-text-safe: err_str is used only for pattern matching (_CUDA_POISON_RE.search) and logging; the response body is hardcoded
        # Forensic beacon: model + item count + the failing message.
        log.exception(
            "batch synth failed (engine=qwen model=%s items=%d): %s",
            model, len(items), err_str,
        )
        # A CUDA error here corrupts the shared context exactly as in /synthesize
        # — flag poison + schedule the supervised restart (was Coqui-only, which
        # left the Qwen batch path wedging the whole run).
        if _CUDA_POISON_RE.search(err_str):
            _mark_cuda_poisoned(err_str)
            return JSONResponse({"detail": "Internal error.", "poisoned": True}, status_code=503)
        return JSONResponse({"detail": "Internal error."}, status_code=500)
    finally:
        _inflight_synth -= 1  # srv-17c: clears the recycle drain regardless of outcome

    import json as _json

    # genMs/audioMs ride in the header so the server can surface a LIVE per-batch
    # RTF (gen_ms ÷ audio_ms) as each batch lands — the per-chapter rollup is too
    # coarse to act on. Additive keys; older clients ignore them. capHits (#5578)
    # lists the items whose take ran to the decode cap, so the Node segment QA
    # can mark them suspect whatever their duration ratio.
    header = _json.dumps(
        {
            "sampleRate": result.sample_rate,
            "lengths": [len(p) for p in result.pcms],
            "genMs": round(result.gen_ms, 1),
            "audioMs": round(result.audio_ms, 1),
            "capHits": result.cap_hits,
        },
        separators=(",", ":"),
    )
    frame = header.encode("utf-8") + b"\n" + b"".join(result.pcms)
    return Response(
        content=frame,
        media_type="application/octet-stream",
        headers={"X-Sample-Rate": str(result.sample_rate)},
    )


