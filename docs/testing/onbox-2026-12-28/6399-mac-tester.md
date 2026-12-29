# Mac results from the tester in #6399

Run by the reporter of [#6399](https://github.com/dudarenok-maker/Castwright/issues/6399) on an Apple M5 Pro with 64 GB, macOS 27.0.1 (arm64) and Python 3.12.15. We have no Mac, so these are their reports, not our own runs. The owner agreed on 2026-12-29 to close BLK112 and BLK113 on them.

## BLK113: Kokoro from a long install path (closed)

[2026-12-27](https://github.com/dudarenok-maker/Castwright/issues/6399#issuecomment-8118903612), `713e9ce11`, real Kokoro weights, a temporary home folder, `ESPEAK_DATA_PATH` not set.

- With the old sidecar and a 167-byte eSpeak data path, the first line still ended the process with the `phontab` error.
- The new sidecar spoke. The tester listened to the whole sentence. A 196-byte path also worked.
- All 364 files in the short copy matched the source.
- A restart used the copy again without rewriting it. A damaged `phontab` in the copy was repaired at the next start.

## BLK112: Transformers 5 on a Mac (closed)

[2026-12-28](https://github.com/dudarenok-maker/Castwright/issues/6399#issuecomment-8167261613), `c3333604e`.

- The voice engine installed with Transformers 5.15.1 and `qwen-tts-hf` 0.1.1.post1, and `pip check` found nothing broken.
- Kokoro spoke. Coqui was not installed, so its part moved to BLK116, which already asks for a Coqui chapter.

## BLK116: PyTorch 2.14.1 on a Mac (closed 2026-12-29, see below)

Same run, torch 2.14.1 and torchaudio 2.11.1 in a new environment.

- **Qwen:** the 1.7B VoiceDesign and 0.6B Base models both logged `attn_implementation=sdpa device=mps:0`. Designing the voice took about 128 s. A three-sentence chapter was Qwen throughout, passed the audio check, and Whisper read back every word. Nobody has listened to it yet.
- **Kokoro:** the same chapter in 3.3 s for 16.8 s of audio.

| Qwen run | Time | Audio | Times slower than real time |
|---|---:|---:|---:|
| Other work running, about 30 GB Ollama model loaded | 519.90 s | 17.40 s | 29.88 |
| That model unloaded | 444.82 s | 17.56 s | 25.33 |

The cause of the slow speed is not known. It is tracked in [#6703](https://github.com/dudarenok-maker/Castwright/issues/6703).

## BLK117: nothing closed on 2026-12-28

`c3333604e` is older than the #6605 change (merge `e7052a292`), so this run says nothing about it.

## 2026-12-29: Qwen after the first fix (BLK116, closed)

[Report](https://github.com/dudarenok-maker/Castwright/issues/6399#issuecomment-8171244777), `c656b1379`, same Mac, Qwen 0.6B on `mps:0`, a fresh sidecar for each run.

| Run | Render | Audio | Render time / audio |
|---|---:|---:|---:|
| Three sentences plus title, default (log: `Qwen codec runs in float32`) | 15.21 s | 18.44 s | 0.82 |
| The same, `QWEN_CODEC_DEVICE=auto` | 15.76 s | 18.36 s | 0.86 |
| Chapter One of *The Coalfall Commission*, 51 sentence IDs, default (batches up to 32) | 693.69 s | 233.32 s | 2.97 |
| The same, NNPACK off | 98.65 s | 230.92 s | 0.43 |
| The same, `QWEN_BATCH_SIZE=4` | 104.20 s | 227.08 s | 0.46 |

- The tester listened: the short clips had the right words and a clear voice (one soft thump in the default take), and the beginning, middle and end of each chapter were clear. All three chapters passed the audio check with every sentence in order.
- Swap use peaked at 7.2 GiB, up from 2.8 GiB, with NNPACK off, and did not rise in the other two runs.
- From these numbers the Mac default became 4 and NNPACK is turned off on a Mac ([#6703](https://github.com/dudarenok-maker/Castwright/issues/6703)). Nobody has run that build on a Mac yet; the default of 4 is the measured setting.

**Closing BLK116.** The Qwen listening, Coqui and speed checks are done. On 2026-12-29 the owner chose not to pursue the other two, an in-app update from v1.18.0 and a comparison with an older version. They were not run.

## 2026-12-29: Coqui (BLK116 and part of BLK117)

[Report](https://github.com/dudarenok-maker/Castwright/issues/6399#issuecomment-8172037219), `b86e9cb49`, coqui-tts 0.27.5, Transformers 5.15.1, `COQUI_DEVICE` not set.

- Coqui loaded on `mps:0`. A short chapter took 18.78 s for 17.60 s of audio, and a 51-line chapter 88.23 s for 261.87 s. No line was refused.
- The audio check marked the long chapter Suspect. 11 lines had extra speech after a stray closing quote ([#6758](https://github.com/dudarenok-maker/Castwright/issues/6758)). It came from the text splitter, not from the Mac. With a filter for those quotes the chapter took 78.90 s for 240.57 s of audio and passed.
- Otherwise the words were right, except that "Harbor" was a little slurred in the short chapter's title, and an extra word after "Oduvan" stayed in the filtered chapter. Neither is explained.

## 2026-12-29: book backups (A160, two of three checks)

Same report as the Qwen runs, real server, Chrome 159, disposable libraries.

- A 533 MB backup with about 7 h 23 min of audio and 13 cast members came back in an empty library with the cast, the corrected manuscript and the audio matching byte for byte. The audio was made outside Castwright and joined into its chapter files.
- Imported again beside the original, it got a new book ID and opened without a voice-change warning.
- A small Qwen book with a designed voice: the copy had its own voice ID and its own files. No new voice was designed in the copy.
