# Castwright on a Mac

Castwright runs on Apple Silicon Macs, on the Mac's own graphics chip. This page is for version 1.19.0 and newer. Version 1.18.0 also runs on a Mac, but Qwen is far slower there, so update first.

We don't own a Mac. The results below come from one tester with an M5 Pro, 64 GB of memory and macOS 27. A Mac with less memory may be slower, or may not have room for the bigger voice engines.

## What you need

- **Apple Silicon**, M1 or newer. The voice engine cannot be installed on an Intel Mac.
- **macOS 14** or newer.
- Python 3.12, Node.js and ffmpeg. Pinokio brings its own.

Follow [Install — macOS](Installing-Castwright#install--macos), or use [Pinokio](Installing-Castwright#install--pinokio-one-click). There is no driver to install and no graphics setting to change.

Run Castwright directly on macOS. In Docker or a Linux virtual machine, the voice engines can't use the Mac's graphics chip, so they run on the processor.

## Which voice engine to use

| Engine | Where it runs on a Mac | Tested speed | Good to know |
|---|---|---|---|
| **Qwen** | Graphics chip, with the last step on the processor | A chapter of 3 min 47 s took 1 min 44 s | The one to use for designed voices |
| **Kokoro** | Processor | A chapter of 17 s took 3 s | The fastest, with ready-made voices |
| **Coqui** | Graphics chip | A chapter of 4 min 22 s took 1 min 28 s | An optional add-on |

The Qwen figure is for the standard 0.6B size, making 4 sentences at a time. The 1.7B size has not been timed on a Mac. Designing one voice took about two minutes on an earlier build, before Qwen's speed was fixed.

[Voice Engines](Voice-Engines) explains what each engine is for.

## Settings that differ on a Mac

**Qwen batch size** is how many sentences Qwen makes at once. On a Mac the default is **4**; on other computers it is 32. Before this change, the chapter that now takes 1 min 44 s took 11 min 34 s, because large batches used a slow part of PyTorch. Castwright now turns that part off on a Mac as well.

You can change the number under **Advanced Settings → Voice batching & throughput**, or with `QWEN_BATCH_SIZE` in `server/.env`. **Qwen 1.7B batch size** (`QWEN_BATCH_SIZE_17B`) works the same way. A bigger batch needs more memory: at 32, a Mac with 64 GB used more of its disk as extra memory, and the chapter was only about 5 seconds faster. If you installed Castwright before version 1.15.0, your settings file may still say 32. Open Advanced Settings and press **Clean up** when it offers to, or set both to 4.

You can leave these alone:

| Setting in `server/.env` | What it does |
|---|---|
| `QWEN_DEVICE`, `COQUI_DEVICE` | Castwright picks the graphics chip (`mps`). Set `cpu` to use the processor, which is slower. |
| `QWEN_CODEC_DEVICE` | Qwen's last step runs on the processor. Moving it with `auto` made no real difference in our tester's run. |

## Finding the characters

The local analysis model runs through Ollama. Click **Install Ollama** in the Model Manager, or see [Analysis & the Analyzer](Analysis-and-the-Analyzer). The Mac shares one pool of memory between everything, so a large analysis model leaves less for the voices. Closing other big programs helps too.

## If something goes wrong

- **Qwen is slow.** Check that you have 1.19.0 or newer, then that both Qwen batch sizes are 4. In the voice engine's log, `device=mps:0` means the graphics chip is in use.
- **macOS says a program is from an "unidentified developer".** Allow it once under **System Settings → Privacy & Security**.
- **The update stopped because of your macOS version or an Intel processor.** Your old version keeps working. In Pinokio, don't press **Update** or **Reset** on such a Mac. See [Macs and 1.19.0](Troubleshooting#macs-and-1190).

## What has been tried

**Works:** a new installation, finding the characters with a local model, designing a voice, making chapters with Qwen, Kokoro and Coqui, listening, exporting, and moving a book of more than seven hours to another library with a backup.

**Not tried yet:** updating from inside the app, the 1.7B Qwen size for a whole chapter, and Macs with less than 64 GB.

If you run Castwright on another Mac, [tell us how it goes](https://github.com/dudarenok-maker/Castwright/issues): the Mac model, its memory, the engine, and how long a chapter took.
