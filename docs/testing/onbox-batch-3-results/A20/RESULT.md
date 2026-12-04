# On-box A20: golden-audio bless guards (parent #4926, child #4938)

- **Run date:** 2026-12-04 (09:39 to 10:04 +11:00)
- **Lane:** `claude`
- **Hardware used:** one RTX 4070 Laptop GPU, 8 GB, driver 621.01; AMD Ryzen 7 8845HS; Windows 11; AC power, power scheme "AI Multi-Cards". No eGPU.
- **Commit:** `4336017e` on `chore/ops-onbox-batch-3`. torch 2.11.0+cu128, transformers 4.57.3, qwen-tts 0.1.1, onnxruntime-gpu 1.26.0, faster-whisper 1.2.1, ctranslate2 4.8.0.
- **Ports / server:** none. Both suites load their engines inside pytest, so no server or sidecar was started.
- **Pre-flight and hashes:** `preflight.txt`.

## Bullet 1: "On a quiet box (check `nvidia-smi` first; the bless contention warning must print nothing)..."

**FAIL** (the bless refused). Filed as #5007.

Command: `npm run test:golden-audio -- --bless --sidecar-only`, with every `GOLDEN_REBLESS_*` variable removed from the environment and `-s` passed to pytest through `PYTEST_ADDOPTS=-s` (`run-bless.ps1.txt`). Exit code 1. Console: `bless-console.txt`.

- Quiet box: `nvidia-smi` read 0 MiB and 0 % before the run. No `[contention]` line was printed.
- The refusal, from the console:
  `E   AssertionError: refusing to bless: tolerances would move beyond epsilon 0.0 (rtf_max: 0.2500) -- was {'identity_cosine_max': 0.15, 'loudness_dbfs_abs': 4.0, 'rtf_max': 1.0}, now {'identity_cosine_max': 0.15, 'loudness_dbfs_abs': 4.0, 'rtf_max': 1.25} -- set GOLDEN_REBLESS_THRESHOLDS=1 to confirm this is intentional`
  `rtf_max` 1.25 means the measured batched rtf was in (0.800, 0.833].
- `instruct-baseline.json` was **not written** (SHA-256 unchanged, not in `git status`). Its `tolerances`, `identity` and `loudness_dbfs` blocks are untouched only because nothing was written; that is not evidence for the noise-preserving path.
- Neither `[golden-bless] identity moved within epsilon ...` nor `[golden-bless] loudness_dbfs moved ...` was printed: the `tolerances` guard raises first and echoes are flushed only after a successful write. The `loudness_dbfs` guard was not reached.
- `kokoro-baseline.json` **was written** (`bless-baseline.diff`, `kokoro-baseline.after-bless.json`): one transcript comma change ("keeper watch" to "keeper, watch"), `text_edits` unchanged, plus three added metadata keys (`faster_whisper_version`, `ctranslate2_version`, `whisper_model_revision`). Restored with `git checkout --`; all golden JSON hashes equal the pre-run values.
- Side observation: during the Kokoro tests onnxruntime logged that `onnxruntime_providers_cuda.dll` could not load `cudnn64_9.dll` for the first session. It was not investigated; it is not the refusal.

## Bullet 2: "Diagnose the throughput level shift first..."

**PASS** (diagnosed: not a throughput regression in the repo's synth code; the measured configuration is slower than the blessed one). Part of the gap stays unexplained, listed below.

15-sentence `expressive_passage` batched render. "per step" = `gen_ms` / longest item's audio seconds, because one batched forward runs as long as its longest item and rtf also depends on how the sampled lengths fall.

| Run | Whisper in process | passage rtf | per step (s/s) | Evidence |
|---|---|---|---|---|
| unflagged bless (above) | yes | 0.800 to 0.833 (derived) | not captured | `bless-console.txt` |
| full golden suite, assert mode, 2 runs | yes | 0.778, 0.826 | 8.62, 8.13 | `throughput-suite.txt` full-1, full-2 |
| full golden suite, `GOLDEN_ASR=0`, 1 run | no | 0.609 | 6.59 | `throughput-suite.txt` full-noasr |
| instruct golden alone, 2 runs | no | 0.666, 0.613 | 6.72, 6.64 | `throughput-suite.txt` alone-1, alone-2 |
| standalone probe, current code, 6 passes | no | 0.584 to 0.645 | 6.57 to 6.84 | `throughput-ab.txt` new-A, new-B |
| standalone probe, code at blessing commit `1f213e4e`, same venv, 6 passes | no | 0.590 to 0.644 | 6.52 to 7.11 | `throughput-ab.txt` old-A, old-B |

Committed reference: `rtf.batched` 0.5089, `metadata.blessed_at` 2026-06-25, `box` "8GB CUDA GPU (Windows 11), Qwen3-TTS-12Hz-1.7B-Base, warm, clean VRAM at start".

- **Not a synth-code regression.** The blessing commit's sidecar, exported with `git archive` to a scratch directory and run alternately with the current one, is no faster (mean per step about 6.79 s/s against 6.66 s/s current).
- **The largest part of the shift is suite configuration.** The Whisper content check joined Suite A on 2026-07-31 (`8b98cf0e`), after the blessing. With Whisper loaded in the same pytest process the passage is about 20 to 30 % slower per step. Removing it (`GOLDEN_ASR=0`, or running the instruct test alone) returns the standalone figure and puts rtf at or under the 0.667 point where `rtf_max` stays 1.0.
- **Device and model:** Qwen3-TTS 1.7B-Base, `attn sdpa device cuda:0`, about 4.4 GB peak allocated in the standalone probe.
- **GPU and CPU state:** while busy (samples above 10 % utilisation) the GPU averaged about 1070 to 1250 MHz, 12 to 15 W of a 140 W limit and 32 to 35 % utilisation, with throttle reason `0x1` (GPU idle) in most samples and `0x400` in the rest (`gpu-*.csv`). CPU performance counter averaged 98 % of base frequency during the A/B (`cpu-ab.txt`). The passage render used about 4.3 CPU cores (`proc_cpu_s` / `wall_s`). From this I infer the render is host-bound; no profiler was run.
- **Not explained:** (a) today's no-Whisper 0.58 to 0.67 is still above 0.5089, and the blessing-time code does not reproduce 0.5089 either. The cause is outside the repo's sidecar code, but which environment change it is cannot be told: the venv was reinstalled on 2026-07-03 (torch and qwen-tts pins are the same as at bless time; installed versions at bless time are not recorded) and the baseline records no driver or power state. (b) Why a loaded CPU Whisper slows the Qwen forward. (c) Whether the live sidecar pays the same cost with ASR and Qwen co-resident.
- No `GOLDEN_REBLESS_*` flag was set and no epsilon, tolerance, baseline or code was changed. The suite instrumentation is a scratch pytest plugin loaded from outside the repo (`a20plugin.py.txt`), used only on assert-mode runs, which write no baseline.

## Differences from the register row and brief

- The row says measured rtf is about 0.87 to 1.03; today's unflagged bless implies 0.800 to 0.833.
- The row's "With that flag forced, the bless then refused on `loudness_dbfs`" was not retested (no flag allowed on this run).

## Clean-up

Samplers and pytest processes exited; no server, sidecar or Ollama model was started. `nvidia-smi` after the last run: 0 MiB, 0 %. Scratch export and probe files stay in the run's temp directory.

**Row verdict: KEEP — still owed: bullet 1 (the routine unflagged `--bless --sidecar-only` refuses on `tolerances.rtf_max`, #5007)**
