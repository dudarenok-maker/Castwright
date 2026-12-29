# Updates to 1.19.0 from v1.18.0 and v1.16.0, 2026-12-28

Plan [315](../../features/315-transformers-5.md), "Manual acceptance", steps 1 to 4; plan [313](../../features/313-cuda-13.md), "Manual acceptance walkthrough", step 7 ([#1228](https://github.com/dudarenok-maker/Castwright/issues/1228), [#6319](https://github.com/dudarenok-maker/Castwright/issues/6319), [#6590](https://github.com/dudarenok-maker/Castwright/issues/6590)). Run by Claude (Opus 5.6) on the GPU box: Windows 11, RTX 4070 pinned. Real versioned installs built from the published v1.18.0 and v1.16.0 zips, each with Kokoro, Qwen and Coqui, its own runtime, workspace and settings file. The new release is a zip of `main` at `8d86156a2` with the version set to 1.19.0.

Logs, `pip list` files and clips stayed in the test folder on the box and are not committed.

"Old voice" below means the Qwen library voice designed on the old release.

## From v1.18.0, in the app. Passed

- Updated through the app's own updater, 13:34 to 13:42.
- `pip list` changes: torch 2.11.0+cu128 to 2.14.1+cu132, torchaudio 2.11.0+cu128 to 2.11.1+cu132, onnxruntime and onnxruntime-gpu 1.26.0 to 1.32.0, transformers 4.57.3 to 5.15.1, huggingface_hub 0.36.2 to 1.33.0, `qwen-tts` 0.1.1 to `qwen-tts-hf` 0.1.1.post1; added hf-xet 1.8.2, nvidia-cudnn-cu13 9.24.0.43, nvidia-cublas 13.4.1.3, nvidia-cufft 12.2.0.57, nvidia-cuda-runtime, nvidia-cuda-nvrtc and nvidia-nvjitlink.
- `qwen-tts` was gone after the first start (`[qwen-dist] removed the leftover qwen-tts package record.`).
- First session: a Qwen chapter of 57 lines, audio QA `ok`, with voices designed on v1.18; a Coqui line; a new Qwen design; the old voice.
- After a restart: Coqui first, then the old voice, then another new design. All worked.
- In the logs: 0 `meta tensor`, 0 `recovered on in-process retry`, 0 import errors.
- Before the update began, v1.18.0's own start-up cleanup removed 8 emotion-variant files, the emotion takes of the two characters redesigned on v1.18.0. This is intended ([#4040](https://github.com/dudarenok-maker/Castwright/issues/4040)).

## Held back after pip

Not repeated here. See [`6319-cuda13.md`](6319-cuda13.md), step 11.

## From v1.16.0 straight to 1.19.0, in the app. Refused, as planned

- pip stopped with `Could not find a version that satisfies the requirement torch==2.14.1+cu132`.
- The only change in `pip list` was our `onnxruntime` marker, which was gone.
- v1.16.0 stayed current. Qwen and Coqui still spoke.

## From v1.16.0 to 1.18.0 without the command. Failed

Run on the same install, after the refused update above.

| Voice engine during the update | Result |
|---|---|
| Running | `[WinError 5] Access is denied` on `onnxruntime\capi\onnxruntime_providers_shared.dll` ([#5770](https://github.com/dudarenok-maker/Castwright/issues/5770)). |
| Off ("Auto-start with server" off) | `pip install --force-reinstall --no-deps onnxruntime-gpu>=1.26,<1.27 exited 1`, because `<` is read as redirection ([#5771](https://github.com/dudarenok-maker/Castwright/issues/5771)). No ONNX Runtime was left. |

After the first failure and a restart, Qwen failed on v1.16.0 with `ImportError: cannot import name 'set_default_logger_callback'`. Coqui still spoke.

## With the one command, after a failed update. Passed

- A clean copy of the v1.16.0 install. The update to 1.18.0 failed with `[WinError 5]`.
- Stopped the app, ran the `.req-hash` command from [`INSTALL.md`](../../../INSTALL.md#from-116-on-windows-with-an-nvidia-card), started it again.
- Updated in the app to 1.18.0: no pip step, `pip list` unchanged.
- Updated in the app to 1.19.0: the same package changes as from v1.18.0.
- On 1.19.0: the voice designed on v1.16, a Coqui line and a new Qwen design all worked.

It was run a second time, after the `onnxruntime-gpu` failure:

- A second clean copy of the v1.16.0 install, voice engine off ("Auto-start with server" off). The update to 1.18.0 failed with `onnxruntime-gpu>=1.26,<1.27 exited 1` (15:23 to 15:24), and `onnxruntime` and `onnxruntime-gpu` were gone from `pip list`.
- Stopped the app, turned auto-start on again, ran the command, started it.
- Updated to 1.18.0: no pip step, `pip list` unchanged.
- Updated to 1.19.0 (15:26 to 15:37): `onnxruntime` and `onnxruntime-gpu` 1.32.0, `qwen-tts-hf` 0.1.1.post1, torch 2.14.1+cu132, `pip check` clean.
- On 1.19.0: the voice designed on v1.16, a Coqui line and a new Qwen design all worked; 0 `meta tensor`, 0 `recovered on in-process retry`, 0 import errors.

A first try at this second run was thrown away, because the clean copy had landed on top of an old test folder.

Both in-app runs used the command without the `if (-not (Test-Path venv\.req-hash))` guard that `INSTALL.md` now has. It writes the same file on these installs, which had no `.req-hash` before. The guard was checked on its own in Windows PowerShell 5.1: a missing file is written with the stamp's hash, and an existing file is left alone.

## By hand

**From a clean v1.16.0, with the Windows commands now in `INSTALL.md`. Passed.** Extract, `npm ci` twice, `bootstrap-venv.mjs` with `SIDECAR_VENV_DIR`, `.current-version`, 14:32 to 14:39. On 1.19.0 the voice designed on v1.16, a Coqui line and a new Qwen design all worked.

**From the broken install, by a different route. Passed.** After both failures above: `scripts/setup-versioned-install.mjs --apply` with 1.19.0, then `POST /api/setup/venv/bootstrap` with `{"update": true}` (the desktop app has no button for it). This is not the list of commands in `INSTALL.md`.

- Before the runtime update, 1.19.0 said `Voice engine ready.` although no ONNX Runtime was installed.
- After it, the old voice and Coqui worked. A first new design was refused with `Not enough GPU memory for qwen (6144MB)`; the other test copy was rendering on the same card at about that time.
- After a restart, Coqui, the old voice and a new design all worked.

**From a broken install, with the Windows commands now in `INSTALL.md`. Passed.** A clean copy of v1.16.0, voice engine off. The update to 1.18.0 failed with `onnxruntime-gpu>=1.26,<1.27 exited 1` and left no ONNX Runtime. Auto-start was turned on again, then the by-hand commands were run; they ended at 16:08. On 1.19.0 `pip check` was clean, and the voice designed on v1.16, a Coqui line and a new Qwen design all worked; 0 `meta tensor`, 0 `recovered on in-process retry`, 0 import errors.

## From v1.16.0 to 1.19.0 on a CPU runtime, in the app. Passed

A stand-in for a computer with no NVIDIA card, run on the same box: a v1.16.0 install with `ACCELERATOR=cpu` and the card hidden, its runtime built by v1.16.0's own bootstrap (stamp profile `cpu`). This runtime had Kokoro only; Qwen and Coqui were not in it.

- Straight to 1.19.0 with the voice engine on: passed first time, 16:20 to 16:24.
- `pip list` changes: torch and torchaudio 2.11.0 to 2.14.1 and 2.11.1, transformers 4.57.6 to 5.15.1, huggingface_hub 0.36.2 to 1.33.0, plus their new dependencies. `pip check` clean.
- Kokoro spoke before the update, and after a restart on 1.19.0.
- One line sent 6 seconds after the update got `sidecar_down`. The server log shows 1.19.0 replacing the leftover 1.16.0 voice engine by itself at that moment (`replaced stale sidecar`, 16:24:24). The next line was sent after a restart, so whether it speaks after the update without a restart was not checked.
- The update with the voice engine stopped was not needed and not run.

## Listening

Nobody listened to the clips. The test run transcribed the clips of both v1.18.0 sessions and of the first v1.16.0 checks with Whisper and found the text right. The transcripts were not saved.

## Not run

- Linux.
- v1.15 or older.
- A real computer with no NVIDIA card (the CPU run above is a stand-in).
- The container with a Coqui install (plan 315, "Manual acceptance", step 5). Owed at the time as register row A156 (discharged 2026-12-29, removed from the register).
- The `INSTALL.md` commands for macOS and Linux.
