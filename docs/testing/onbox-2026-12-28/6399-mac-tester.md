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

## BLK116: PyTorch 2.14.1 on a Mac (partly done)

Same run, torch 2.14.1 and torchaudio 2.11.1 in a new environment.

- **Qwen:** the 1.7B VoiceDesign and 0.6B Base models both logged `attn_implementation=sdpa device=mps:0`. Designing the voice took about 128 s. A three-sentence chapter was Qwen throughout, passed the audio check, and Whisper read back every word. Nobody has listened to it yet.
- **Kokoro:** the same chapter in 3.3 s for 16.8 s of audio.

| Qwen run | Time | Audio | Times slower than real time |
|---|---:|---:|---:|
| Other work running, about 30 GB Ollama model loaded | 519.90 s | 17.40 s | 29.88 |
| That model unloaded | 444.82 s | 17.56 s | 25.33 |

The cause of the slow speed is not known. It is tracked in [#6703](https://github.com/dudarenok-maker/Castwright/issues/6703).

## BLK117: nothing closed

`c3333604e` is older than the #6605 change (merge `e7052a292`), so this run says nothing about it.
