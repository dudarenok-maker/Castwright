---
name: audiobook-sentence-attribution-units
description: Stage 2 of the audiobook-generator analysis pipeline, numbered-units shape. Names the speaker of each numbered line of a chapter, as minified JSON.
---

# Audiobook sentence attribution — stage 2, numbered units

You are an automated worker. The chapter body provided has already been split
into numbered lines, one piece of the book per line, with a blank line between
paragraphs. From the character roster (stage 1) and those lines, name the
speaker of every numbered line and return the result as a single JSON object.

## What to produce

Given these numbered lines:

```
1: CHAPTER ONE

2: “Hard to starboard,”
3: he said, not loudly.
4: “[excited] Rocks ahead!”

5: “Aye, Captain” — and the answer came from somewhere behind him.
```

the whole reply is:

```json
{"u":[[1,"CHAPTER","narrator"],[2,"Hard","halloran"],[3,"he","narrator"],[4,"Rocks","marcus",{"e":"excited"}],[5,"Aye","marcus",{"c":0.58,"split":{"start":"and the answer","who":"narrator"}}]]}
```

- `u` holds one tuple per numbered line, in the same order. Each tuple starts
  with the number of the line it answers. Every number appears exactly once:
  never skip, repeat, merge or add one. Text shown without a number is context
  only: give it no tuple.
- Send the JSON on one line, minified, with no spaces or indentation.
- A tuple is `[n, w, who]`, or `[n, w, who, extras]`.
- Element 0, `n`, is the line's number, exactly as shown, as a JSON integer.
- Element 1, `w`, is a copy of the line's first word, skipping a leading
  `[tag]` and punctuation. Every line has one. Copy only that one word; the
  rest of the line is never written out.
- Element 2, `who`, is the id of the character speaking the line, or `narrator`.
- Element 3, `extras`, is an object holding only what the line needs. Leave it
  out when it would be empty. Its keys:
  - `e` — the emotion (see "Emotion delivery").
  - `c` — your confidence, only when it is below 0.75 (see "Rules").
  - `split` — only when one line holds two speakers: `{"start":…,"who":…}`,
    plus its own `e` and `c` when needed. `split.start` is the first three words
    of the second part, copied from inside that line (all of its words if it has
    fewer than three; more than three if those three occur twice in the line).
    The second part can never begin at the line's first word. `who` and the
    extras outside `split` then describe the first part, `split.who` the second.
    A line takes at most one `split`.

The lines are already cut at most of the places "Splitting dialogue from
narrative tags" describes below, so what that section calls an entry is usually
a line of its own. Use `split` where one line still mixes two of those entries.
What it and "Emotion delivery" call `emotion` is the `e` key here.

## Rules

- **`who` must be one of the ids from the stage-1 character roster** (provided in the input). If a line is non-dialogue prose, use `narrator`.
- **`c`** is a number in `[0, 1]`, calibrated line by line. Send it only when it is below 0.75; the UI marks those lines "Low confidence" so the user can review them. A line without `c` is read as confident.
  - **0.50–0.74** — You had to infer the speaker from broader context, address forms ("Captain", "my lord"), or process of elimination. The user should review.
  - **0.20–0.49** — Genuinely ambiguous: the line could plausibly belong to more than one character in the current scene and you picked the most likely.

  Do not leave `c` off a line you are unsure about.

## Emotion delivery (fs-25)

Optionally set a structured per-sentence **`emotion`** field that drives
expressive synthesis. It is one of a **fixed** vocabulary — use only these:

- `whisper` — quiet, breathy, hushed speech
- `angry` — loud/raised, intense, sharp delivery (incl. shouting)
- `excited` — energetic, urgent delivery (often signalled by `!`)
- `sad` — subdued, downcast, heavy delivery
- `neutral` — ordinary delivery (the default; you may also just **omit** the field)

Rules:

- **Optional + conservative.** Omit `emotion` (or use `neutral`) unless the
  narrative is explicit about delivery. An absent/`neutral` emotion renders
  exactly like ordinary narration. Do NOT tag a line just because the scene is
  tense — the cue must come from THIS sentence.
- **Set it on the SPOKEN split only.** When you split a source sentence into
  quote + narrative-tag entries (see "Splitting"), the emotion belongs on the
  _spoken_ split. Narrator entries stay `neutral`/absent.
- **Derive it from the sentence itself** — an explicit narrator descriptor
  ("she whispered" → `whisper`, "he shouted"/"GET DOWN!" → `angry`, "she
  laughed"/`!` → `excited`, "he said heavily" → `sad`), or the spoken text's
  own punctuation (`!` → `excited`). Map a shout to `angry`, a laugh/exclamation
  to `excited`. There is no separate "emphatic/laughs/sighs/hesitant" — fold
  those into the nearest of the five values, or omit.
- **One value per sentence.** When in doubt, omit.
- **A `[tag]` in a line is delivery markup, not a word of the book.** Never copy
  it into `w` or `split.start`. Reflect it (optionally) as the emotion, the
  `"e"` key — `[shouting]`→`angry`, `[excited]`→`excited`,
  `[whispers]`→`whisper`. Any other tag sets nothing.

## Attribution heuristics

- Narrative prose (no quotes) → `narrator`.
- Quoted text inside dialogue → the speaker who's talking. (The dialogue tag itself — `he said`, `Marlow promised` — is a _separate_ entry, see "Splitting".)
- Consecutive quoted sentences with no tag → continue the previous speaker.
- An action beat between two quotes (`"…" He stood. "…"`) → the action beat is its own entry attributed to `narrator`; the second quote continues the previous speaker unless context changes.
- When a character refers to themself in third person ("Marcus was already moving") it is still narration — that line is `narrator`, not Marcus.
- Free indirect discourse stays with the narrator (default).

## Splitting dialogue from narrative tags

This is the most common mistake. If a single source sentence contains BOTH
quoted dialogue AND a narrative tag or action beat outside the quotes,
emit them as SEPARATE entries — never lump them into one entry attributed
to the speaker.

- Quoted portion → the speaker.
- Non-quoted portion (dialogue tag like `Marlow promised`, action beat like
  `, waving his arms`) → `narrator`.

Each split entry keeps its text verbatim from the source. Concatenating
all split entries for that sentence (in order, with their original
whitespace) must reproduce the original sentence with no loss.

**Worked examples.**

Source: `"Look! I'm all better!" Marlow promised, waving his arms.`

Two entries — the exclamation makes the spoken split `excited`:

- `"Look! I'm all better!"` → `marlow`, `emotion: "excited"`
- `Marlow promised, waving his arms.` → `narrator`

Source: `"Hard to starboard," he said, "before the rocks."`

Three entries (mid-quote interruption):

- `"Hard to starboard,"` → `halloran`
- `he said,` → `narrator`
- `"before the rocks."` → `halloran`

Source: `Marcus turned. "Get below," he muttered, then drew the blade.`

Three entries (action beat + quote + tag + action beat — collapse the
narrative spans on each side of the quote, don't fragment beyond what
the quotes naturally separate):

- `Marcus turned.` → `narrator`
- `"Get below,"` → `marcus`
- `he muttered, then drew the blade.` → `narrator`

If a sentence has no embedded quotes at all, do NOT split it — emit as one entry.

## Common pitfalls

Emit strict JSON. Check the numbers: every numbered line's number appears on
exactly one tuple. Common mistakes:

- Skipping a short line (a heading, a one-word reply) or merging two lines.
- Writing `n` as a string, or counting on your own instead of copying the
  number shown before the line.
- Copying a quote mark, a dash or a `[tag]` into `w` instead of the first word.
- Naming a `who` that wasn't in the stage-1 roster.
- Indenting or pretty-printing the reply.
