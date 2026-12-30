# B115: a real stage 2 analysis of a Russian book (#6593)

Run on 2026-12-30 on the RTX 5070 Ti by Claude (Opus 5.6).

## Set-up

- Server commit `66d353210`, Ollama 0.40.26, `qwen38-cw-iq3-80k:latest`, context 32768, schema output, reasoning default (off).
- Structure engine on, no cloud fallback, no TTS, scratch workspace.
- A present-day Russian novel: 3 chapters, 87,557 characters.

## Outcome

The analysis finished in 22 min 45 s: 1,651 sentences, 17 cast entries.

**Short format** (the default for Russian on a local model since PR #6837): 14 short replies, 12 accepted, 2 redone in full:

- 1 `unknown-speaker`: an id one letter away from a cast id;
- 1 `shifted`: tag evidence, with 165 of 166 first words in step.

The run predates the rule that a Russian title is no name. The 14 saved short replies were put through the resolver of the code that ships (no model call): every speaker id comes out as in the run, so 12 are still accepted.

**Dash lines:** 464, of which 255 with narration. All were measured and read.

**Narration pieces inside dialogue lines:** 273.

| Sections | On the narrator |
|---|---|
| The 12 in the short format | 234 of 235. The other one is on a character with its dash kept (0.4%, plan 318's first known limit: it does not need work on this book) |
| The 2 redone in full | 2 of 38. The other 36 are inside one sentence with the speech |

After reading the pieces on a character: 27 are really wrong (26 of them in the 2 sections redone in full), 9 are a character retelling a dialogue, 1 is a miscount.

**Speech:** all on one character in 255 of 255 lines, none on the narrator.

**A tag that names a cast member:** 110 lines, speech on another character in 0. This is weaker than it looks, because the engine corrects speakers with the same parser. A reading found none wrong either.

**App-leg checks of plan 308 for `ru`:**

- The analysis finished.
- Every source sentence is stored once and in order, and there is no `[tag]` in the text.
- The stored text is identical to the book except one word in chapter 5, placed in a section redone in full.
- The progress counter reached its total (620 of 620) in the event stream.
- Not done: the on-screen counter was not watched, and no matching `full` run was made.

**Left over:** [#6841](https://github.com/dudarenok-maker/Castwright/issues/6841): in the full format, tags stay in the character's voice.
