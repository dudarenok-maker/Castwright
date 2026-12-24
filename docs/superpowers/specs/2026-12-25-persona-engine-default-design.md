---
status: draft
issue: 6222
backlog-id: srv-101
area: srv
---

# Voice design without a Gemini key: the persona engine default (srv-101)

## Intent

Before a voice is designed, a model writes a short description of how the character sounds (the persona). The setting that picks that model, `analyzer.personaGeneration.engine`, defaults to `gemini`. On an install without a Gemini key, "Design full cast" fails for every character that has no persona yet, although a local model or an endpoint has just analysed the whole book. That affects every install type.

After this change, voice design works with whatever the user set up for analysis, and first-start setup says so.

## Owner decisions (2026-12-25)

1. **Approach A:** with nothing chosen, use Gemini when a Gemini key exists, otherwise the model that analyses books.
2. **First start tells people** what happens if they do not provide a Gemini key.
3. Its own design and ticket chain, separate from #433.

This replaces Q2 of the srv-48 design (#1038) for the *not chosen* case only. Its other rule stays: no silent switch to another provider when the selected one fails.

## Approaches considered

| | No key | Local analysis plus a key | Cost |
|---|---|---|---|
| **A. Key decides, else the analysis model (chosen)** | works | unchanged (Gemini) | adding or removing a key changes the writer |
| B. Always the analysis model | works | changes to the local model on update | persona quality changes without a choice |
| C. Keep `gemini`, ask before designing | works after a question | unchanged | an extra step for every keyless user |

## Goals

- A fresh install with only a local model, or only an OpenAI-compatible endpoint, designs a full cast without opening Advanced Settings.
- Installs that work today behave the same.
- People see which model writes the descriptions, in setup and where they start a design.
- When no model can do it, the job says so once, before the first character.

## Non-goals and anti-goals

- No change to the persona prompt, the persona format or its language (English).
- No fallback to another model when the selected one fails.
- An engine the user picked is never overridden. `gemini` picked with no key stays an error.
- No new download, and no model choice added to the wizard.

## Design

### 1. A new value, `auto`

`analyzer.personaGeneration.engine` gets the value `auto`, labelled "Automatic", and it becomes the registry default. `local`, `gemini` and endpoint model ids keep their meaning. A saved override or `PERSONA_GEN_ENGINE` wins as before, so somebody who saved `gemini` keeps exactly that. Nothing is migrated.

`auto` resolves in this order:

1. A Gemini key resolves (`getResolvedGeminiApiKey()`): Gemini, with the voice-style model.
2. Otherwise, the model a book analysis started with no per-run pick would use, by the same rules as `selectAnalyzer`, including a local model chosen under the Gemini engine:
   - local: "Persona local model" when set, else the resolved Ollama model;
   - endpoint: the endpoint and model of the default analysis model.
3. Otherwise (analysis set to Gemini and no key): nothing usable. See 3.

The analyzer's phase-specific models are not used.

### 2. One resolution per job

The answer decides more than the model: a persona model on the Qwen card must finish before VoiceDesign loads (`personaSharesGpu`, `preparePersonaBatch`). The selection is therefore resolved once, when a design job or a persona request starts, and passed to every step. Saving or deleting a key while a job runs does not change that job.

### 3. One clear stop

A missing Gemini key is today a per-character failure, repeated for the whole cast. It becomes a stop for the whole job, checked before the first character and only if a persona is needed. Characters that already have a persona do not need the model, so a job made only of those still runs.

Texts:

- Nothing usable: "No model is set up to write voice descriptions. Add a Gemini key or set up a local model in Model Manager."
- `gemini` picked, no key: "Voice descriptions are set to Gemini, but there is no Gemini key. Add one in Model Manager, or change Persona generation engine in Advanced settings."

An unreachable Ollama or endpoint already stops the job; that stays.

### 4. First-start setup

The Analysis step shows a note under the Gemini key field. It follows the key's state live.

```
 Online via Gemini
 Uses Google's free Gemini tier. No local GPU required. Just paste an API key.
 [ API key ............................ ] [Save]

 No key saved:
   Without a Gemini key
   You can still analyse books and design voices. The model that analyses your
   books then also writes the short description behind each designed voice.
   Those descriptions may be less detailed. You can add a key later in
   Model Manager.

 Key saved:
   With this key
   Gemini also writes the short description behind each designed voice. For
   that, up to six lines each character says are sent to Google, even if your
   books are analysed on this computer. To change this, set Persona generation
   engine in Advanced settings.
```

The note is information only: it never blocks a step. If no analysis model is set up either, the step's existing status already says that analysis needs one. The sentence "may be less detailed" is kept only if the comparison in 6 supports it. Copy gets a pass against the Castwright voice rules before it ships.

### 5. Where a design starts

The "Design full cast" scope picker, the voice-readiness dialog and the profile drawer show one line: "Voice descriptions: Gemini" or "Voice descriptions: qwen3.5:4b (this computer)", or the endpoint's name. If nothing is usable, the line is the text from 3.

This line is what tells people on an existing install, who never see setup again. The same text goes in the release notes.

The browser must not work out the answer itself. The server reports the resolved model next to the saved value, as it does for `analyzer.fallback.target`, and the settings picker shows "Automatic: Gemini" or "Automatic: qwen3.5:4b". The "pause the running generation?" question (`use-local-analyzer-guard`) uses the resolved model, not the word `auto`. The report must be fresh after a key is saved or removed, or the analysis model changes.

### 6. A comparison first

Nobody has compared the descriptions. Before the wording is final, the cast of `the-coalfall-commission.md` is run through Gemini and through the default local model, and the two sets are put side by side, with designed voices for three characters. The result goes to the owner. It decides the "less detailed" sentence. If the local descriptions are unusable, stop and ask the owner.

### 7. Documents

Registry help, `server/.env.example`, the wiki pages Designing a Voice (which says a key is required), Advanced Settings, Model Manager, Troubleshooting ("Can I design voices without a Gemini API key?") and Getting a Gemini API Key, plus both release-notes files.

## Effect on existing installs

| Install | Today | After |
|---|---|---|
| Key present, engine never chosen | Gemini | Gemini |
| No key, engine never chosen | every new persona fails | the analysis model writes it |
| Engine chosen | that engine | that engine |
| No key, analysis set to Gemini | every new persona fails | one stop that says what to do |

## Tests

- Resolution: every row of section 1, plus saved override and env, plus a key present with each analysis engine.
- One job, one selection: a key saved mid-job changes neither the model nor the GPU ordering.
- The stop: one error, no character touched; a job whose characters all have personas runs without any model.
- Setup note in both states, switching when a key is saved or removed.
- Start line and pause question use the resolved model.
- End to end in mock mode: setup with no key shows the note, and the cast page names the local model.
- On the box, recorded in the acceptance register: a keyless install designs a full cast with a local model.

## Order

Implementation starts after PR #6153 (#433) merges, because that PR changes the setup wizard. The comparison in 6 can run earlier, once the Docker checks no longer need the graphics card.
