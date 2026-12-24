---
status: draft
issue: 6222
backlog-id: srv-101
area: srv
---

# Voice design without a Gemini key: the persona engine default (srv-101)

## Intent

Before a voice is designed, a model writes a short description of how the character sounds (the persona). The setting that picks that model, `analyzer.personaGeneration.engine`, defaults to `gemini`. On an install without a Gemini key, "Design full cast" fails for every character that has no persona yet, although a local model or an endpoint analyses their books. That affects every install type.

After this change, voice design works with the saved default analysis model, and first-start setup says so.

## Owner decisions (2026-12-25)

1. **Approach A:** with nothing chosen, use Gemini when a Gemini key exists, otherwise the model that analyses books.
2. **First start tells people** what happens if they do not provide a Gemini key.
3. Its own design and ticket chain, separate from #433, built on the Docker branch and merged after PR #6153.

This replaces Q2 of the srv-48 design (#1038) for the *not chosen* case only. Its other rule stays: no silent switch to another provider when the selected one fails.

## Approaches considered

| | No key | Local analysis plus a key | Cost |
|---|---|---|---|
| **A. Key decides, else the analysis model (chosen)** | works | unchanged (Gemini) | adding or removing a key changes the writer |
| B. Always the analysis model | works | changes to the local model on update | persona quality changes without a choice |
| C. Keep `gemini`, ask before designing | works after a question | unchanged | an extra step for every keyless user |

## Goals

- A fresh install whose saved default analysis model is local, or on an OpenAI-compatible endpoint, designs a full cast without opening Advanced Settings.
- Whatever works today keeps working the same way, including designing characters that already have a persona when no model can write one.
- People see which model writes the descriptions, in setup, where they enter a key, and where they start a design.

## Non-goals and anti-goals

- No change to the persona prompt, the persona format or its language (English).
- No fallback to another model when the selected one fails.
- No change to when a design job stops and when it fails one character. Today an engine that shares the Qwen card stops the job when it is unreachable; any other engine fails character by character. Tests pin both (`cast-design.test.ts`), and they stay.
- No new download, and no model choice added to the wizard.

## Design

### 1. A new value, `auto`

`analyzer.personaGeneration.engine` gets the value `auto`, labelled "Automatic", and it becomes the registry default. `local`, `gemini` and endpoint model ids keep their meaning. The knob's pattern must admit `auto`, and `resolvePersonaSelection` must handle it explicitly, because unknown values fall through to Gemini today.

`auto` resolves in this order:

1. A Gemini key resolves (`getResolvedGeminiApiKey()`): Gemini, with the voice-style model.
2. Otherwise the saved default analysis model, by the rules `selectAnalyzer()` applies when a request names no model:
   - it runs on Ollama (including a local model picked under the Gemini engine): "Persona local model" when that is set, else that model;
   - it is an endpoint model whose endpoint is saved: that endpoint and model.
3. Otherwise **none**. This covers every state in which `selectAnalyzer()` refuses: analysis set to Gemini with no key, an endpoint engine with no model or a deleted endpoint, and a saved default that does not belong to the saved engine.

The rules must be shared with `selectAnalyzer()`, not copied.

**Known limits.** A model picked only for one run, and the per-phase models, are not considered. Someone who uses only those sees "none" or their Ollama default, and picks an engine in Advanced settings.

**The line old installers wrote.** The `server/.env.example` of v1.10.0 to v1.14.0 had an active `PERSONA_GEN_ENGINE=gemini`, and setup copied it. It cannot be told apart from a choice. Rule: `gemini` from the environment with **no key** counts as `auto`. With a key it means Gemini, as `auto` does, so nothing that works changes. `gemini` saved in Advanced settings is always a choice and never replaced. "Clean up" must keep offering to remove the old line even though it no longer equals the default.

### 2. One selection per job

A persona model on the Qwen card must finish before VoiceDesign loads (`personaSharesGpu`, `preparePersonaBatch`). Today each step resolves the engine again. With `auto`, a key saved during a job could change the answer in between. A design job or persona request resolves the selection once and passes it to every step. Credentials are still read per call, so deleting a key during a job fails the remaining personas, as today.

### 3. When no model can write descriptions

The job still runs: characters with a persona are designed, the others fail without a network call, and the closing summary gives the reason once, as it does today. Only the text changes, and the same text appears before the start (section 5):

- None: "No model is set up to write voice descriptions. Add a Gemini key or choose a default analysis model in Model Manager."
- `gemini` saved in Advanced settings, no key: "Voice descriptions are set to Gemini, but there is no Gemini key. Add one in Model Manager, or change Persona generation engine in Advanced settings."

The persona routes outside the job (`voice-style/generate`, `generate-all`) use the same texts. Both keep an error code the client already treats as a missing key.

### 4. The server says who writes

The server resolves the writer and reports it with the account settings response: the engine in the setting's own grammar (`local`, `gemini`, an endpoint id, or none), a display label, and the text from section 3 when there is none. The browser never works it out.

That response already comes back when a key or the default analysis model is saved. Saving the engine in Advanced settings refetches it (`config-slice` may import `account-slice`, not the reverse). The settings picker labels the default "Automatic: Gemini" or "Automatic: Ollama, qwen3.5:4b".

The "pause the running generation?" question (`use-local-analyzer-guard`) uses the reported **engine**. It exempts local Ollama by comparing with `local`, so a model name there would make it ask for no reason.

### 5. What people read

**Under the Gemini key field**, in the wizard's Analysis step and in Model Manager, which use the same field:

```
 Key saved, Gemini writes:
   With this key, Gemini writes the short description behind each designed
   voice. For that, the character's name, profile and up to six of their lines
   are sent to Google, even if your books are analysed by a local model.
   To change this, set Persona generation engine in Advanced settings.

 No key, another model writes:
   Without a Gemini key, <Ollama, qwen3.5:4b> also writes the short description
   behind each designed voice. You can add a key at any time.

 No key, no model yet:
   Without a Gemini key, the model you set up for analysis also writes the
   short description behind each designed voice. Until one is set up, voices
   can be designed only for characters that already have a description.

 Key saved, another engine picked:
   Voice descriptions are written by <label>, not Gemini.
```

If a saved key also makes Gemini the fallback for analysis (`analyzer.fallback.target`), one more sentence says that chapter text goes to Google when the local model or endpoint cannot be reached.

The note never blocks a step. A sentence about quality is added to the second text only if the comparison in section 6 supports it, and only for the model that was compared.

**Where a design starts:** the "Design full cast" scope picker, the voice-readiness dialog and the profile drawer show "Voice descriptions: <label>", or the text from section 3. The label says "Ollama", never "this computer", because Ollama can run elsewhere. The new-character toast, Rebaseline and the compare window get no line: they are one-click follow-ups, and their failure text is the one from section 3. The drawer's existing missing-key warning is replaced by this line.

Existing users never see setup again, so the line and the release notes are what tell them. Copy gets a pass against the Castwright voice rules before it ships.

### 6. A comparison

Nobody has compared the descriptions. The cast of `the-coalfall-commission.md` is run through Gemini and through the default local model, and the two sets go to the owner side by side, with designed voices for three characters. It needs the graphics card and runs as an on-box step before the PR merges. If the local descriptions are unusable, stop and ask the owner.

### 7. Documents

Registry help, `server/.env.example`, in-app Help (`src/data/help-topics.ts`: keyless design, "Is my data private?", offline), plan 284, both release-notes files, and the wiki: Designing a Voice (says a key is required), Advanced Settings, Model Manager, Troubleshooting, Getting a Gemini API Key, OpenAI-Compatible Analyzer Endpoints.

## Effect on existing installs

| Install | Today | After |
|---|---|---|
| Key present, engine never chosen | Gemini | Gemini |
| No key, engine never chosen | every new persona fails | the default analysis model writes it |
| No key, `PERSONA_GEN_ENGINE=gemini` in `.env` | every new persona fails | the default analysis model writes it |
| `gemini` saved in Advanced settings, no key | every new persona fails | the same, with a text that says what to do |
| Any other engine chosen | that engine | that engine |
| No key, analysis set to Gemini | every new persona fails | the same, with a text that says what to do |

## Tests

- Resolution: each row of section 1 and of the table above, and each `selectAnalyzer()` refusal.
- "Clean up" offers the old `gemini` line.
- One job, one selection: a key saved during a job changes neither the model nor the GPU ordering.
- No writer: characters with a persona are designed, the others fail with the new text and no network call. The existing per-character and job-stop tests stay unchanged.
- The report is correct after saving and removing a key, changing the default analysis model, and changing the engine in Advanced settings.
- The note in all four states, in the wizard and in Model Manager; the fallback sentence.
- The start line in three places. The pause question is not asked for a local writer.
- End to end in mock mode: setup without a key shows the note, and the cast page names the writer.
- On the box, recorded in the acceptance register: a keyless install designs a full cast with a local model.

## Order

The branch is built on the Docker branch (`feat/ops-433-docker-image`), because PR #6153 changes the wizard. Its own PR merges only after #6153 has merged.

## Review record

Revision 2, after an adversarial review on 2026-12-25 (2 critical, 10 significant, 2 minor; all applied). The first draft stopped the whole job when no model could write personas. That was dropped, because it would have stopped jobs that design described characters today.
