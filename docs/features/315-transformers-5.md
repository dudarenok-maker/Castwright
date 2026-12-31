---
status: active
shipped: null
owner: null
---

# Transformers 5 for the voice engine (#1228)

> Status: active (implemented on the branch; manual acceptance 1 to 4 run on 2026-12-28; step 5 passed on 2026-12-29 (register row A156, discharged 2026-12-29, removed from the register); other on-box checks owed)
> Key files: `server/tts-sidecar/requirements/{base,speaker-qa,nvidia-cuda,amd-rocm}.txt`, `docker/constraints.txt`, `server/tts-sidecar/scripts/install-qwen3.mjs`, `server/tts-sidecar/scripts/qwen-dist-cleanup.mjs` (new), `server/tts-sidecar/coqui_compat.py` (new), `server/tts-sidecar/scripts/install-coqui.mjs`, `server/src/index.ts`, `server/tts-sidecar/main.py`
> URL surface: none
> OpenAPI ops: none

**Goal:** move the voice engine to Transformers 5 in v1.19.0, which clears CVE-2026-4372 and unblocks `huggingface_hub` 1.x.

## Why not wait

`qwen-tts` 0.1.1 pins `transformers==4.57.3` exactly, and Qwen has released nothing since February. [QwenLM/Qwen3-TTS#360](https://github.com/QwenLM/Qwen3-TTS/pull/360) adds Transformers 5 support and is unmerged. Its author publishes it on PyPI as `qwen-tts-hf`, with the same `qwen_tts` import name. The owner approved using it on 2026-12-26.

**Approaches considered**

| Approach | Why not |
|---|---|
| `qwen-tts-hf` (chosen) | We depend on a third-party build until Qwen catches up |
| Wait for Qwen | No sign of a release |
| Native Qwen3-TTS in Transformers (huggingface/transformers#44517) | Unmerged, and our Qwen code would need a rewrite |
| Our own fork | The same patch, but ours to maintain. The fallback if the package goes away |

## Benefit

- **User:** no change to how voices sound (see Trial).
- **Technical:** clears a high-severity advisory in the default engine, and ends the `<5.0` cap.
- **Architectural:** the Transformers and `huggingface_hub` parts of #893 are done. The torch part is #6319.

## Global constraints

1. Pins, copied exactly: `qwen-tts-hf==0.1.1.post1`, `transformers>=5.15.1,<5.16`, `huggingface_hub==1.33.0`. The last one stays exact, as today, and moves from `speaker-qa.txt` to `base.txt`: that is the constraint file for every Repair and Coqui install, so they all get the tested version. `speaker-qa.txt` itself stays, with its speechbrain line: `venv-migration.mjs` reads it, and a missing file would disable the update check. A comment in `venv-migration.test.ts` (near 220) goes stale and is corrected. 5.16 moves `rope_theta`, which can break other models in the same process (QwenLM/Qwen3-TTS#400).
2. No `qwen-tts` line may stay in any overlay. Both packages own the `qwen_tts` folder.
3. **Nothing may run `pip uninstall qwen-tts` once `qwen-tts-hf` is installed.** It deletes the new package's files (measured).
4. Do not change `apply.ts`, `bootstrap-venv.mjs` or `install-ort.mjs`. #6170 changes them. The old release's updater runs anyway, so a fix for existing installs has to live in the sidecar or at server start.
   `coqui-tts` stays at 0.27.5 for the same reason: the updater never touches it.
5. Do not change torch, torchaudio, onnxruntime, the NVIDIA library pins or the index URL. #6319 changes them.
6. The `torch==` and `torchaudio==` lines stay top-level in `nvidia-cuda.txt` (`requirements-layout.test.ts`).
7. Installing the Qwen package pulls plain `onnxruntime` back in next to `onnxruntime-gpu`, as before. Every path that installs it already redoes the swap; keep it that way.
8. Tests never run a real pip. Only the existing Pester tests for `run-golden-tests.ps1` start the runtime's Python, and they never start a real golden run.

## What happens to an existing install

The requirements change, so an in-app update runs pip under the **old** release's `apply.ts`. It installs `qwen-tts-hf` over `qwen-tts`. Measured on a copy of a working runtime: the new files are in place, and `qwen_tts-0.1.1.dist-info` is left behind. pip prints a conflict for it and still succeeds.

The leftover is not harmless. A later `pip install qwen-tts==0.1.1` (going back to v1.18, for example) would count as already satisfied while the files are the new package's. So the server removes that record at start. It decides by file content, because after going back and forward again both records can exist with the **old** files in place. In that case Qwen needs one **Repair** after the return to v1.19: the start-up step removes the wrong record, Qwen reports the mismatch, and its card shows Repair, which then really installs.

**Coqui breaks without a fix.** `coqui-tts` 0.27.5 imports `isin_mps_friendly` from `transformers.pytorch_utils`, and Transformers 5 removed it. It declares `transformers>=4.57` with no upper limit, so pip reports nothing, and Repair does nothing because 0.27.5 is already installed. The fix is a small stand-in for that one function, put in place before Coqui is imported. Moving to 0.28 or later would drop the import, but existing installs would not get it, and those versions keep the weights somewhere our detection does not look (#6136).

**If the update is rolled back after pip has run,** v1.18 runs on Transformers 5. Qwen should still work there, since the new package is in place, but Coqui does not import. Updating again fixes it, unless Coqui was repaired on v1.18 in between. That moves Transformers back to 4.x, and the updater then sees no change in requirements and skips pip. The new Qwen package does not work on 4.x, although it still imports, so nothing would offer Repair. Task 3 makes Qwen report a mismatched pair of packages as broken. Its card then shows **Repair**, which brings Transformers 5 back, because `qwen-tts-hf` requires `transformers>=5.15.1`.

## Landing, and the on-box gate before the merge

Tasks 1 to 4 land in **one PR**. The new pins without the stand-in break Coqui on `main`. Inside the branch the stand-in comes first, together with the changed Qwen pin test. The branch's worktree has the new packages installed, and its pre-push hook runs the sidecar suite there, so the first commit holds the stand-in, all its calls, the two calls before `importorskip`, and the changed pin test. The one-line test fix from Task 4 goes in as a commit before it, because that test fails in the normal order too when no graphics card is visible.

CI has no full voice engine runtime, so there the tests that need torch, Coqui or the runtime's Python skip, and a green CI run does not prove them. The same goes for an agent in any other checkout. The worktree `wt-1228-transformers5` has a runtime with the new packages (`server/tts-sidecar/.venv`); nobody reinstalls or repairs it. **The PR does not merge until these have run in that worktree, or on another machine with the new packages, and the results are in the PR:**

- [ ] The full sidecar suite (`npm run test:sidecar`), Coqui included. Look at the skip list: `test_qwen3.py`, `test_xtts_audio_io.py`, `test_xtts_clone_voice.py` and `test_qwen_design_base17_exclusion.py` must have run.
- [ ] The script suite (`npm run test:scripts`), including the "Coqui found" test for `run-golden-tests.ps1`.
- [ ] The golden sidecar suite with Coqui (`GOLDEN_COQUI=1`), and the Qwen duration golden.

## Task 1: Packages

**Files:** the four requirements files, `docker/constraints.txt`, `install-qwen3.mjs`, `main.py`, `server/tts-sidecar/README.md`, `INSTALL.md`, `docs/wiki/Installing-Castwright.md`, `tests/golden/test_qwen_duration_golden.py`, `tests/golden/instruct_smoke.py`, `scripts/verify-cache.mjs`, plans 164 and 220.
**Tests:** `requirements-layout.test.ts`, `install-qwen3-helpers.test.ts`, `tests/test_requirements.py`, `tests/test_qwen3.py`, `tests/test_engine_import_ok.py`, `scripts/tests/docker-files.test.mjs`.

- [ ] Failing tests first:
  - `nvidia-cuda.txt` and `amd-rocm.txt` contain the exact line `qwen-tts-hf==0.1.1.post1` and no line whose package is `qwen-tts`; `cpu.txt` has neither. `/^qwen-tts\b/` also matches `qwen-tts-hf`, so compare the parsed package name. This changes `test_requirements.py` (`test_qwen_present_in_gpu_overlays`, `test_qwen_absent_from_cpu_overlay`) and three assertions in `requirements-layout.test.ts` (near 32, 55 and 68).
  - `base.txt` has the exact, non-comment line `transformers>=5.15.1,<5.16`.
  - `base.txt` has the exact line `huggingface_hub==1.33.0`, and no other requirements file names the package. If the old `==0.36.2` stayed anywhere, no profile would resolve.
  - `docker/constraints.txt` has the exact lines `transformers==5.15.1`, `huggingface_hub==1.33.0` and `qwen-tts-hf==0.1.1.post1` (the Qwen version equal to the one in `nvidia-cuda.txt`), and no `qwen-tts` line. Put this test in `scripts/tests/docker-files.test.mjs`, and give that step both `docker/constraints.txt` and `server/tts-sidecar/requirements/**` as inputs in `scripts/verify-cache.mjs`.
  - `qwenPipInstallArgs(p)` equals `['-m', 'pip', 'install', 'qwen-tts-hf==0.1.1.post1', '-c', p]`, and that version equals the one in `nvidia-cuda.txt`.
  - `test_qwen_tts_pinned_for_raw_bypass` reads `version("qwen-tts-hf")` and expects exactly `0.1.1.post1`.
  - The "Failed to import qwen_tts" error says to use Repair on the Qwen card in the Model Manager, and gives the command `pip install "qwen-tts-hf==0.1.1.post1" "transformers>=5.15.1,<5.16"`. The old advice would install the old package over the new one. The Qwen version in the text equals the one in `nvidia-cuda.txt`. Assert it in `test_engine_import_ok.py`, which stubs torch and so runs in CI; the check in `test_qwen3.py` matches both names and skips without torch.
  - `logging.getLogger("httpx").level == logging.WARNING` after `main` is imported (the level set on it, not the effective one). `huggingface_hub` 1.x logs every web request at INFO.
  - No script under `server/tts-sidecar/scripts` or `docker` runs `pip uninstall` on `qwen-tts` (constraint 3).
- [ ] Change the pins, the installer, the error text and the logger level. In `docker/constraints.txt` use the versions the trial resolved: `transformers==5.15.1`, `huggingface_hub==1.33.0`, `qwen-tts-hf==0.1.1.post1`.
- [ ] Correct the comments that become false: the "Shared transformers lockstep" block in `base.txt` (including that Coqui needs the stand-in from Task 2 on this range), the `huggingface_hub` note in `speaker-qa.txt`, the `qwen-tts==0.1.1` notes in `nvidia-cuda.txt`, `amd-rocm.txt` and `_icl_instruct_synth` (and its cited line numbers), and the three `low_cpu_mem_usage` comments in `main.py` (near lines 7444, 7499 and 11514). Transformers 5 ignores that argument, so only the retry loop guards against the "meta tensor" load fault. Remove the argument there and in `instruct_smoke.py`, and remove only the three assertions about it in `test_qwen3.py` (near 1252, 1291 and 1309); keep those tests.
- [ ] Update plans 220 (the `<5.0` cap, the 4.x checks, and the `pip uninstall qwen-tts` step, which now breaks the install) and 164 (the cap is no longer deliberate).
- [ ] `_qwen_tts_version()` in the duration golden reads `qwen-tts-hf`.
- [ ] Search `server/`, `docker/`, `INSTALL.md` and `docs/wiki/` for `qwen-tts` not followed by `-hf`. Change every mention that names the package we install. What may stay: tests that use it as made-up text, the code and comments about the leftover record, and the troubleshooting sentence from Task 4.
- [ ] The new "set a HF_TOKEN" and Coqui config warnings in the log stay as they are. They are harmless, and hiding them could hide real ones.
- [ ] Run the six test files. What skips without the runtime belongs to the on-box gate.

## Task 2: Keep Coqui working

**Files:** `server/tts-sidecar/coqui_compat.py` (new), `main.py`, `scripts/install-coqui.mjs`, `run-golden-tests.ps1`, `tests/golden/prereq.py`, `tests/golden/test_cross_engine_sanity.py`.
**Tests:** `tests/test_coqui_compat.py` (new), `tests/test_xtts_audio_io.py`, `tests/test_xtts_clone_voice.py`, `install-coqui-steps.test.ts`, `tests/test_golden_sanity_gating.py`, `scripts/tests/run-golden-tests.Tests.ps1` and a new fixture folder for it.

```python
def prepare_coqui_import() -> None:
    """Give transformers.pytorch_utils an isin_mps_friendly(elements, test_elements) if it has none.
    It returns torch.isin(elements, test_elements), passed by position: named arguments break when
    test_elements is a plain int (pytorch#126045), and Coqui does pass one.
    Never raises: any error is logged at DEBUG, and the TTS import that follows reports the real problem."""
```

- [ ] Failing tests, all with stub modules so they run in CI without torch:
  - The name is missing: it is added, and calling it with `elements=` and `test_elements=` (the keywords Coqui uses) returns what the stub `torch.isin` returns for the same two values. The stub `isin` accepts positional arguments only, and one case passes an int as `test_elements`.
  - The name exists: it is left alone.
  - `transformers` is absent, or importing `pytorch_utils` raises `AttributeError` or `ValueError` (a bare fake `torch` causes `torch.__spec__ is None`): no exception.
  - One source-order test per call site, so that removing any call fails: `_import_tts_api_for_pin`, `_ensure_loaded`, `clone_voice`, and both `COQUI_VERIFY_CODE` (before `import TTS.tts.models.xtts`) and `COQUI_PREFETCH_CODE`. `patched_xtts_load_audio` needs no call: everything that uses it has imported `TTS` already. Look for the call inside that function's or string's own text, before its `TTS` import. In `clone_voice` match `import TTS as _tts_pkg`, because a comment above it also says `import TTS`.
  - One test by behaviour: `_ensure_loaded` with a stub `TTS` that imports `isin_mps_friendly` gets past the import.
- [ ] Implement it and add the calls. In `_ensure_loaded` and `clone_voice` it goes inside the `try` that records the import result.
- [ ] Call it before the `importorskip` in `test_xtts_audio_io.py` (near 233) and `test_xtts_clone_voice.py` (near 924). `importorskip` skips only a missing module, so on Transformers 5 both would fail.
- [ ] In its own commit, make the golden Coqui checks fail, not skip, on a broken install. Today `test_coqui_sanity` and `test_coqui_sanity_ru` skip on any error, and `prereq.py` treats "failed to import coqui-tts" as "not installed".
  - Remove that marker. A missing package still matches "no module named", because the message quotes the original error. Remove "pytorch missing from this venv" for the same reason: `main.py` uses it for a damaged torch too. Narrow "no module named" to the engines' own packages (`TTS`, `kokoro_onnx`, `qwen_tts`, `torch`), including the closing quote, so that `torchaudio` does not match `torch`. Treat a bare `ImportError` the same way, by its message (an existing test builds one without a `name`). A missing `six`, for example, is a broken install and must fail.
  - Classifier tests: `Failed to import coqui-tts (No module named 'TTS')` gives a skip reason; `Failed to import coqui-tts (cannot import name 'isin_mps_friendly' ...)` gives `None`; `No module named 'six'` gives `None`.
  - In `test_golden_sanity_gating.py`, run `test_coqui_sanity` and `test_coqui_sanity_ru` with a fake engine that raises the `isin_mps_friendly` error. Expect that error text, not a skip. `_StubCoquiEngine` needs a `FALLBACK_SPEAKER` and a `language` argument first.
  - Give `synthesise_or_skip` keyword arguments that it passes on (the Russian check needs `language="ru"`), and use it in both tests and in `test_qwen_sanity`, which also skips on any error.
- [ ] In `run-golden-tests.ps1`, keep the `import TTS` probe, but call the stand-in first: pass `$here` to Python as an argument and add it to `sys.path`, import `prepare_coqui_import` from `coqui_compat`, call it, then `import TTS`. The two existing fixtures and their tests stay as they are. Add a Pester test for "Coqui found", with a new fixture folder that holds:
  - a stub `transformers` package (`__init__.py` and `pytorch_utils.py`) without `isin_mps_friendly`, and a stub `torch.py` that has `isin` and reports no CUDA;
  - a stub `TTS.py` that imports `isin_mps_friendly` from `transformers.pytorch_utils`, so the test fails if the stand-in is not called;
  - a stub `pytest.py` that prints a marker, so no real golden run starts. The test expects that marker.
- [ ] Add `server/tts-sidecar/coqui_compat.py` to the `test:scripts` inputs in `scripts/verify-cache.mjs`.
- [ ] Run the tests above. The full sidecar suite on the new packages belongs to the on-box gate.

## Task 3: Leftover package record, and Repair

**Files:** `server/tts-sidecar/scripts/qwen-dist-cleanup.mjs` (new), `server/src/index.ts`, `main.py`; tests `server/src/tts/qwen-dist-cleanup.test.ts` (new), `server/src/index.test.ts`, `tests/test_engine_import_ok.py`.

```js
/** When both `qwen_tts-*.dist-info` and `qwen_tts_hf-*.dist-info` exist, deletes the one whose RECORD does not
 *  match `qwen_tts/core/models/modeling_qwen3_tts.py`. Records only, never throws.
 *  RECORD holds the sha256 as unpadded base64url, not hex: Node's `digest('base64url')`. */
export function removeStaleQwenDist(venvDir, log = () => {}, { rm = rmSync, rename = renameSync } = {}) // 'removed-old' | 'removed-hf' | 'noop'
```

- [ ] Failing tests on a fake venv (Windows and POSIX layouts):
  - Both records with the new files: `'removed-old'`. The `qwen_tts/` folder and the new record are untouched.
  - Both records with the old files: `'removed-hf'`, and the log line says that if Qwen fails to load, use Repair on its card. (In a container the update that follows usually fixes it.)
  - The RECORD lines in the fake runtime use the format pip writes. One test checks the encoding against a literal: a file with the content `hello\n` has the RECORD hash `sha256=WJG1tSLV3whtD_CxEPvZ0hu0_HFjrzTQgoai6Eb2vgM`.
  - Files that match neither, only one record, or no runtime: `'noop'`, nothing deleted.
  - An `rm` that throws: the result is still `'removed-old'` or `'removed-hf'`, there is no exception, and no `.dist-info` folder of that package is left, because the rename already took it out of pip's sight. The next call deletes the renamed folder.
  - A `rename` that throws: `'noop'`, nothing changed. A second call after a clean run: `'noop'`.
  - `main()` in `index.ts` calls it after `ensureOrtMarker(` (source-order test, like the one for `bootWarnWorkspaceOverride`). Search from the `ensureOrtMarker(` call onwards, because the call inside `bootUpdateRuntime` comes earlier in the file.
  - Any leftover `*.castwright-removed` folder is deleted on every call, also when only one record exists.
  - `bootUpdateRuntime` calls it before it returns `'updated'`, and not on its other outcomes. A container runs its update pip there, later in the same start. Test this by behaviour with the existing `bootUpdateRuntime` tests in `index.test.ts`, using their temporary repo root with a fake runtime that has both records; a source search would find the definition and pass anyway.
- [ ] Implement it with `sitePackagesDir` from `install-ort.mjs`. Match `/^qwen_tts-\d[^/\\]*\.dist-info$/` and `/^qwen_tts_hf-\d[^/\\]*\.dist-info$/`. Rename the record to `<name>.castwright-removed` before deleting it, so a half-finished delete leaves nothing pip reads.
- [ ] Call it in `server/src/index.ts` directly after `ensureOrtMarker`, with the same arguments, and inside `bootUpdateRuntime` just before `return 'updated'`.
- [ ] In `_load_qwen_model` in `main.py`, inside the `try` that records the import result and before `from qwen_tts import`, raise an `ImportError` for a mismatched pair. It is then recorded as `qwen_import_ok = False`, and the Qwen card shows Repair. Read the versions with `importlib.metadata`; a version that cannot be read means no mismatch. Tests in `test_engine_import_ok.py`, with a stub `qwen_tts` and the versions set in the test:

  | `qwen-tts-hf` | `qwen-tts` | `transformers` | Result |
  |---|---|---|---|
  | yes | any | 4.57.3 | `False`, and the error names Transformers |
  | no | yes | 5.15.1 | `False`, and the error names `qwen-tts-hf` |
  | yes | no | 5.15.1 | `True` |
  | no | yes | 4.57.3 | `True` (a source install that has not updated its runtime keeps working) |
  | yes | yes | 5.15.1 | `True` (both records: after an update or a Repair, until the next server start) |
  | no | no | any | `True` |

  The rule: a mismatch is (`qwen-tts-hf` present and Transformers below 5) or (`qwen-tts-hf` absent, `qwen-tts` present, and Transformers 5 or later). Nothing else is one. The three existing tests near lines 174, 185 and 195 of that file must set the versions too, because otherwise they read the machine's own package records.

## Task 4: Release notes, register, side fix

**Files:** `docs/release-notes-next.md`, `RELEASE_NOTES.md`, `docs/testing/onbox-acceptance-register.md` and its live view, `docs/features/INDEX.md`, `INSTALL.md`, `docs/wiki/Installing-Castwright.md`.

- [ ] Both release notes: the security fix, that the update downloads new voice engine packages, and that if the update is held back, users should update again and not use Repair on v1.18. For v1.16 users: if the update fails, stop the voice engine and try again; on NVIDIA machines, since #6319, "update to v1.18.0 first" instead. For source installs: run the bootstrap again to get the new packages. Superseded for v1.16 on Windows with an NVIDIA card: see the `.req-hash` command in `INSTALL.md` (#6590, [evidence](../testing/onbox-2026-12-28/6590-updates-from-v116-and-v118.md)).
- [ ] Register rows: manual acceptance 1 to 4, worded as **must pass before the v1.19.0 tag**; an AMD card and a Mac (Blocked: no machine).
- [ ] Troubleshooting text in `INSTALL.md` and the wiki page: if a model download stalls, set `HF_HUB_DISABLE_XET=1`, which turns off the new download path. And for the one state Repair cannot fix, someone having run `pip uninstall qwen-tts` by hand: `pip install --force-reinstall --no-deps qwen-tts-hf==0.1.1.post1`.
- [ ] Found in passing, in its own commit, before the stand-in (#6343): `test_design_voice_evicts_base17_outside_kokoro_design_block` (`tests/test_qwen_design_base17_exclusion.py`) fails after any test that starts the app, when Qwen and Kokoro do not share a graphics card. Starting the app sets `_VD_KOKORO._shares_device` from the real machine. Set it to `True` with `monkeypatch` in that test. Two files reproduce it: `tests/test_smoke.py`, then this one.
- [ ] Comment on #893: its Transformers and `huggingface_hub` parts are done.

## Review focus

1. Updating from v1.16, v1.17 or v1.18 through the app: the old updater runs, and Qwen loads after the restart. On NVIDIA machines since #6319, the update from v1.16 stops at pip and goes through v1.18.0. On Windows that second step needs the `.req-hash` command first (#6590, [evidence](../testing/onbox-2026-12-28/6590-updates-from-v116-and-v118.md)).
2. **Repair** on the Qwen card must not bring `qwen-tts` 0.1.1 back.
3. Installing Coqui from the Model Manager after the change: `base.txt` is its constraint file.
4. A CPU-only install: it has no Qwen, but it does get Transformers 5 and `huggingface_hub` 1.x through `base.txt`.
5. Voices designed before the change still load. Their `.pt` files hold a pickled `qwen_tts` class.

## Trial

Run on 2026-12-26 on the RTX 4070 Laptop (8 GB), torch 2.11.0+cu128 in both runtimes, same code, voices and seeds. Old: `transformers` 4.57.3, `huggingface_hub` 0.36.2, `qwen-tts` 0.1.1. New: 5.15.1, 1.33.0, `qwen-tts-hf` 0.1.1.post1.

- **Audio:** all 32 clips have identical samples. They cover single lines and a batch on the 0.6B model, Russian, a cloned voice, a designed voice, a voice minted for the 1.7B model, and a 15-line pass on the 1.7B model with live instructions. The stored voice prompts are identical too.
- **Limits:** no line hit the length cap. Peak video memory differs by at most 13 MB (6,488 MB at most).
- **Speed:** the first run looked slower because other programs had the CPU at 100%. Alternating batches with both versions loaded, the new one takes 0.96 of the old one's time on the 0.6B model, with the same CPU use. On the 1.7B model with live instructions, in alternating (old, new, new, old) runs of three batches, the median batch takes 24.2 s against 25.1 s.
- **Coqui:** does not import without the stand-in. With it, every clip (English, a 19 s passage, Russian, Japanese, Chinese, and a cloned voice) is identical to the old one.
- **Whisper and the speaker check:** Whisper transcribes on the new packages, and the speaker embeddings are identical.
- **Repair from Transformers 4.x:** with 4.57.3 put back by hand, `qwen_tts` still imports, and the installer's pip step moves Transformers to 5.15.1 and `huggingface_hub` to 1.33.0. torch stays the same. (Seen in the trial; the log was not kept.)
- **Load retries:** none in either run ("meta tensor" fault), and none in 15 more loads of the 0.6B model on the new packages.
- **The uninstall trap (constraint 3):** after `pip uninstall qwen-tts` only `_transformers_compat.py` is left, and the import fails.
- **Fresh download:** with an empty model cache, the installer's download command for Qwen 0.6B, Whisper `base` and the speaker model all download and run.
- **No network, full cache:** when name lookups fail, the old packages cannot load Qwen. Whisper and the speaker model were only tried on the old packages against a dead proxy, which the old `huggingface_hub` treats as fatal, so that says nothing about an ordinary outage. The new packages load all three. Qwen takes about 2.5 to 6 minutes, depending on how the network fails, because `huggingface_hub` retries each optional file first. #6342 covers the wait.
- **The old updater's pip command:** `pip install -r requirements/nvidia-cuda.txt`, as v1.18 runs it, on a second copy of a v1.18 runtime while another process held the old libraries open: exit 0, only the packages named here changed, both records present, and Qwen loads. pip replaced only pure-Python packages here, so this does not show what happens when a compiled file it must replace is in use. The work on #6319 reported that this set also runs on torch 2.14.1+cu132 (Kokoro, Qwen 0.6B and Coqui all generate); its record is with that issue.
- **Both engines in one process:** Qwen then Coqui, and Coqui then Qwen, give identical audio.
- **Not covered:** AMD, macOS, an install from `cpu.txt` (the CPU runs used the NVIDIA build with the card hidden), both engines in one process on the graphics card, a real updater run (manual acceptance), Coqui speed, and any other torch version. #6319 repeats the check on its own torch.
- **Existing sidecar tests on the new packages:** four failures. Three are covered above (the Qwen pin test and the two tests that import Coqui). The fourth is the test in Task 4 (#6343), which fails on the old packages too. A full run in the normal order, without a graphics card, gave the same four.

## Manual acceptance

**1 to 4 run before the v1.19.0 tag, and a failure holds the tag.** Users update with their old release's updater, so nothing can be fixed for them afterwards. Build a release-candidate zip from `main` and stage it into a real installed release. Keep the pip output, and `pip list` before and after the first start, in the register row. They were run on 2026-12-28 on the NVIDIA card and are recorded in the [evidence](../testing/onbox-2026-12-28/6590-updates-from-v116-and-v118.md). Step 3 without an NVIDIA card was run with a CPU runtime on the same box as a stand-in. Nothing in 1 to 4 holds the tag any more.

1. From v1.18.0 with Coqui installed: the update finishes, the log has no import error, and `pip list` shows `qwen-tts-hf` but not `qwen-tts` after the first start.
2. In that install, in one session: a chapter on Qwen with voices designed on v1.18, a line on Coqui, then a new Qwen voice. Restart and do Coqui first, then Qwen.
3. The same update from v1.16.0. On an NVIDIA machine (#6319) it stops at pip, `pip list` is unchanged except for our `onnxruntime` marker, v1.16 stays current and Qwen still loads there; then the update through v1.18.0 works. On other machines: its updater runs pip while the voice engine is running, which can fail on Windows whatever this change does (#5770, fixed in v1.17). If it fails that way, the old release must stay current, and the update must work with the voice engine stopped. Record what the failed attempt left behind (`pip list`) and whether Qwen still loads on v1.16 at that point. Run on 2026-12-28: on Windows the update through v1.18.0 failed (#5770, #5771) and passes with the `.req-hash` command in `INSTALL.md` (#6590, [evidence](../testing/onbox-2026-12-28/6590-updates-from-v116-and-v118.md)). On a CPU runtime (`ACCELERATOR=cpu`, a stand-in for a computer with no NVIDIA card) the update straight to 1.19.0 passed with the voice engine on; Kokoro spoke after a restart.
4. Hold the update back after pip has run, look at what v1.18 shows, then update again. Qwen and Coqui both work.
5. In the container: a manual `verify.yml` run for the NVIDIA image, then a Coqui install. The run passed on 2026-12-28; the Coqui install passed on 2026-12-29, register row A156 (discharged 2026-12-29, removed from the register; [evidence](../testing/onbox-2026-12-29/A156-E126.md)).
6. During 1 to 4, count the `meta tensor` and `recovered on in-process retry` lines in the log.
7. After the merge, update the primary checkout's runtime. Branches that have not merged `main` then fail the Qwen pin test until they do.

## Out of scope

- The newer torch, CUDA 13 and the driver check (#6319).
