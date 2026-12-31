# A manual install and a CPU install of v1.19.0, 2026-12-28

Plan [313](../../features/313-cuda-13.md), "Manual acceptance walkthrough", steps 8 and 10 ([#6319](https://github.com/dudarenok-maker/Castwright/issues/6319)). Run by Claude (Opus 5.6) on Windows 11 with an RTX 4070 Laptop (8 GB). A v1.19.0 zip built from `main` before the tag, unpacked in an empty folder, with a throwaway library.

## Step 10: the commands from INSTALL.md

**With the steps as they were** (`python -m venv`, `pip install -r requirements/manual.txt`): everything installed, `pip check` was clean, and Kokoro, an older Qwen voice and a new Qwen design spoke. But Kokoro ran on the CPU, and the app did not say so ([#6602](https://github.com/dudarenok-maker/Castwright/issues/6602)). Those steps install no `onnxruntime-gpu` and write no `.venv-stamp.json`, so the server chose the CPU. Adding the GPU package by hand did not change that.

**With the setup script** (`node server\tts-sidecar\scripts\bootstrap-venv.mjs`, now in INSTALL.md): 11 minutes, profile `nvidia`, `pip check` clean. **Passed:** Kokoro on the card, `cuda_verified: true`. Qwen was not run again on this runtime.

| Second of two lines, about 6 s of audio | Kokoro ran on | Time |
|---|---|---|
| Old steps | CPU | 2.1 s |
| Old steps, plus `install-ort.mjs` by hand | CPU | 2.7 s |
| Setup script | the card | 0.7 s |

**Rebuild on a hand-made runtime** (the call behind **Rebuild the runtime** in the Model Manager, on the runtime from the old steps with the GPU package added): 10 minutes with the packages already downloaded. It wrote the stamp (profile `nvidia`), `pip check` was clean, and Kokoro ran on the card, `cuda_verified: true`. **Passed.**

## Step 8: a fresh install with `ACCELERATOR=cpu`

`$env:ACCELERATOR = 'cpu'`, then `node server\tts-sidecar\scripts\bootstrap-venv.mjs py -3.12`: 6.5 minutes, profile `cpu`, no NVIDIA packages, `pip check` clean. The app was then started without the variable.

- **Kokoro: passed.** On the CPU, 5.2 s for 5.8 s of audio.
- **Coqui: failed.** It installed through the app, but a line was refused with a 503 (`noCapacity`): the capacity check has no CPU case for Coqui ([#6605](https://github.com/dudarenok-maker/Castwright/issues/6605)). With `SEG_CAPACITY_ADMISSION=0` it spoke on the CPU: 58 s for 7 s of audio, about 18 s of it loading.

A Whisper transcription of one line each from Kokoro on the card, Kokoro on the CPU and Coqui on the CPU gave the right words, except "lamplighter" in two of them.

### Coqui again, with #6605 fixed, 2026-12-29

Run by Claude (Opus 5.6) on the same machine with PR #6670 (`9dd69180a`), which contains #6417 and #6562. A new throwaway `ACCELERATOR=cpu` runtime (320 s, profile `cpu`, no NVIDIA packages), Coqui 0.27.5 from its installer (208 s), `pip check` clean after both. The app was started without `ACCELERATOR`, `COQUI_DEVICE` or `SEG_CAPACITY_ADMISSION`, and Coqui reported `cpu`.

**Passed.** Two voice samples through the app, both HTTP 200:

| Line | Audio | Time |
|---|---|---|
| First, with the model loading | 6.1 s | 59.0 s |
| Second | 6.6 s | 25.6 s |

The app's own Whisper gave the right words, except "lamp light across" for "lamplighter crossed". Other programs were using the whole processor, so an idle computer should be faster. A chapter was not rendered.
