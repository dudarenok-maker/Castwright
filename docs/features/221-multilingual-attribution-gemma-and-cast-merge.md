---
status: active
shipped: null
owner: null
---

# 221 — Multilingual attribution: Russian prompt guards + local model + cast de-duplication

> Status: active — **Wave A shipped** (#852, narrator-default heuristic + dash-tag
> guard); **Wave D shipped** (#856, localized cast buckets); **Wave B core already
> works** via #851's model picker + the existing `defaultAnalysisModel` setting
> (set gemma in Account → Model settings — admin-selectable, no hardcoding; only
> per-language auto-default would be net-new, optional); **Wave C RE-OPENED + SHIPPED**
> (2026-06-20, branch `fix/server-ru-cast-dedup-and-tone`) — the "OBSOLETE, 0 dups"
> re-measure was a **false negative** (a single stochastic gemma probe got consistent
> ids; a real run drifts). User hit byte-identical duplicate display names with
> transliterated ids (`ольга`/`olga`, `ilya`/`илья`, `semen`/`семен`,
> `тигренок`/`tigrenok`) on a real gemma4-e4b run. Fixed model-independently via a
> finalization `dedupeRosterByName` pass (Tier-1 exact + Tier-2a full-vs-short
> auto-merge + Tier-2b diminutive SUGGESTIONS), canonical id = `safeId(name)`, with
> a voiceState-ranked prior-cast remap so designed voices follow the merge, plus a
> two-schema `runStage` (required-tone GRAMMAR / tolerant VALIDATION) + deterministic
> `fillToneFromAttributes` backstop closing the tone-0% root cause (tone was
> `.optional()` in the constrained-decoding schema). Follow-ups srv-44 #960 +
> srv-45 #961 **SHIPPED 2026-06-20** (branch `fix/server-ru-dedup-followups`): srv-44
> = an ambiguity-guarded same-name fallback in `seedReuseGuardsFromPriorCast` so the
> subset-route reuse-guard seam (which runs after dedup on the raw prior cast) bridges
> a collapsed legacy id → canonical survivor by name; srv-45 = a Gemini slow-tier
> tone-less validation lock mirroring the Ollama one. Design+plan:
> `docs/superpowers/{specs,plans}/2026-06-20-russian-cast-dedup-and-tone*` (+ follow-up
> plan `docs/superpowers/plans/2026-06-20-russian-cast-dedup-followups.md`).
> **Wave E implemented** (2026-06-19, `fix/server-ru-cast-tone-localization-aliases`):
> Russian cast-field under-population — tone 0%→100% + localized role/description via
> a `languagePreamble` cast-field guard, plus same-id alias capture in the roster merge.
> **Wave F implemented** (2026-06-19, `fix/server-ru-descriptor-fold-phrases`): Russian
> descriptor-phrase fold (safe-tier `isDescriptorName` widening — function-word phrases +
> оператор/водитель), closing Wave D's stated `isDescriptorName` limitation. Byline-author
> mis-roster (author ate Anton's lines) split out to **bug #938** for a dedicated brainstorm.
> The Russian pipeline is functional end-to-end. Investigation reproduced cold; the
> **prompt-guard fix is empirically validated**, model choice settled. Extends [162 (fs-2 multilanguage)](archive/162-fs2-multilanguage.md)
> and [187 (large-chapter stage-2 + attribution coverage)](archive/187-large-chapter-stage2-and-attribution-coverage.md).
> Trigger: full analysis of a Russian book (Ночной дозор / Night Watch, 9 ch,
> 43-char cast, run on the **local** engine with `qwen3.5:9b`) never completes —
> stage-2 attribution fails the coverage guard, and the cast is full of
> un-merged duplicates.

## Benefit / Rationale

- **User:** a non-English manuscript (Russian first) completes a full local
  analysis, with sentences attributed *correctly* (dialogue to speakers,
  narration to the narrator), the cast collapsed to the real people, and one-off
  background speakers folded into localized generic voices.
- **Technical:** the stage-2 attribution prompt becomes script-aware (Russian
  dash-dialogue + third-person-narration rules); the recommended local model for
  non-English is one proven robust on Cyrillic dialogue; cross-chapter roster
  merging stops minting duplicates.
- **Architectural:** no contract change — `language` stays an open BCP-47 string
  (162); model id stays a free string routed by `selectAnalyzer`.

---

## Root cause (reproduced, with correctness measured — not just coverage)

Driven through the **real** pipeline (real EPUB parse → real chunker → real
skill prompt → exact Ollama `/api/chat` body). Probe scripts:
`server/repro-*.mts` (untracked scratch — delete before any commit).

**Critical methodology note:** the stage-2 coverage guard (`stage2-coverage.ts`)
**never inspects `characterId`** — `ok` is computed purely from word-overlap of
sentence *text*. So "coverage PASS (ratio 0.9)" means *"~90% of words were
transcribed back"*, NOT *"speakers are correct."* All model judgements below
were therefore re-measured on **attribution correctness** (per-sentence speaker
labels), not coverage.

### Defect 3 — stage-2 under-production + mis-attribution on Russian dialogue (blocker)

`qwen3.5:9b`, under constrained JSON decoding, attributes the opening narration
then **collapses at the first em-dash («—») dialogue line**, emits a tiny valid
JSON, and stops (`done_reason: stop`, not `length` — the truncation guard never
fires; only coverage catches it). **Stochastic — ~⅔ of attempts fail** at temp
0.2 (small-N estimate), which is why all 3 coverage retries failed. The current
coverage-guard retry re-runs the **identical call at the same temperature**;
bumping temperature made it *worse* in testing — grammar-off ~doubled Qwen's
completion rate but didn't fix it.

Independently, **both** Qwen and Gemma mis-handle two Russian-specific things
even when they complete:
1. **Third-person narration labelled as the character** (`Егор засунул руки в
   карманы` → `egor`) instead of `narrator` — would read narration in the
   character's voice.
2. **Dash-dialogue narrative *tags*** (`— коротко сказал юноша`, `— Девушка
   улыбнулась`) attributed to a speaker instead of `narrator`. Root cause: the
   attribution skill's "split dialogue from tags" rules + examples are
   English-quote-centric (`"…," he said`); Russian `— speech — tag` gets
   segmented into tag-fragments that look like speech.

### Defect 1 — cross-chapter cast merge is exact-id only

`mergeRosterChapter` (`server/src/routes/analysis.ts:545`, key line `:550`
`roster.get(incoming.id)`) merges by **exact id**, with no name/alias fallback.
The analyzer emits divergent ids for the same Russian person across chapters
(transliteration + name-form drift) → 43 unmerged duplicates, every
`aliases: []`: `boris-ignatyevich`/`boris-ignatievich`/`shef`,
`anton`/`anton-gorodetsky`, `egor`/`yegor`, `tigrenok`/`tigerlet`,
`olga`/`olya`, `svet`/`svetlana`/`svetlana-nazarova`. This is *also* the source
of the residual attribution slips — e.g. the young vampire "юноша" has **no
roster character**, so his lines (`— Сильнее`) land on `egor`/`yegor`. No
prompt or model fixes a missing roster entry.

### Defect 2 — `unknown-male/female` fold never ran + is English-only

`foldMinorCast` (`server/src/analyzer/fold-minor-cast.ts`) runs **post-stage-2**
(needs line counts; main call `analysis.ts:~3787`). Stage-2 failed (Defect 3) →
the fold never ran → **buckets never created** (as observed). And it's
English-only: `GENERIC_ROLE_TAIL` can't catch девушка/парень/Депутат/Следователь;
`makeBucket` hardcodes English names; and the **canonicalizer invariant**
(`fold-minor-cast.ts:368-373`) *re-stamps* `name:'Unknown male'/'Unknown female'`
on every fold pass — so localizing `makeBucket` alone is a no-op unless the
canonicalizer is localized too (it has no `language` in scope today).

---

## Empirical findings (this is the new core — measured on the failing section)

Same section (7576 chars / 1095 words), production-shaped inbox, real 43-char
roster, `think:false`, `num_ctx 32768`, RTX 4070 (8 GB).

**Prompt guards are the biggest quality lever** (Russian narration rule +
dash-tag splitting, injected into the system instruction):

| | Gemma e4b, **no guards** | Gemma e4b, **+ guards** |
|---|---|---|
| narrator ratio | 67% | **88%** |
| Narration-about-Egor correct | ❌ many → `egor` | ✅ **9/10** (one `[11]` straggler) |
| Dialogue tags → narrator | ❌ → speaker | ✅ mostly |
| Completes / deterministic | ✅ | ✅ |

Guards are **model-specific**: they sharply help Gemma; they *regressed* Qwen
(53% narrator — Qwen keys on the many mid-sentence dashes in Russian prose).

**Model comparison (with guards, correctness + speed):**

| Model | gen tok/s | prefill | quality | verdict |
|---|---|---|---|---|
| **gemma e4b UD-Q4** (`gemma4-e4b-8gb`) | **~56** | <2 s | 88% narr, `[11]` stray | ✅ **production pick** |
| gemma e4b UD-Q5 (`gemma4-e4b-q5`) | ~52 | low | 83–86% narr, `[11]` stray | ≈ Q4, no gain — skip |
| gemma 12B (`gemma4-12b-8gb`) | **~7** | **~50 s** | 91% narr, `[11]` fixed | ❌ ~24 h/book, 16k didn't help |
| qwen3.5:9b | ~22–26 | — | 85% narr *when it completes* (~⅓) | ❌ unreliable; guards hurt it |
| qwen3.5:4b | — | — | unparseable JSON | ❌ |

**Conclusions:** (1) `gemma4-e4b` **UD-Q4** + guards is the sweet spot — fast,
fits, reliable, good quality. (2) Climbing quant (Q5) or size (12B) yields no
usable gain — Q5 ≈ Q4, the 12B is fatally slow on an 8 GB card (compute/bandwidth
bound; KV reduction to 16k did not help). (3) Residual errors (`[11]`
action-narration, the missing "юноша") are **prompt + roster**, not model
fidelity. (4) **Wall-clock is a real constraint**: even the fast e4b is ~158 s
per ~9k-char section → **~3 h for this ~72-section book.** The 12B would be
~24 h. This bounds any model choice.

---

## The plan

TDD throughout (CLAUDE.md): each behaviour ships a paired test; each fix a
regression test that fails before. Implementation branches off `main` (the
current `fix/server-gpu-eviction-…` branch holds unrelated work).

### Wave A — Russian attribution prompt guards (the validated quality fix) — IMPLEMENTED

**Status: shipped.** Implemented as a deterministic post-model heuristic plus a
preamble guard, rather than guard-text-only:

1. **Narrator-default heuristic** (`server/src/analyzer/narrator-default.ts`,
   wired into `attributeChapterStage2` in `server/src/routes/analysis.ts`, gated
   on `isNonEnglish(language)`): after stage-2 returns, every NON-spoken sentence
   is forced to `narrator`. Mechanically catches third-person narration labelled
   as a character (`Егор засунул руки в карманы` → `narrator`) without trusting
   the model. Runs after coverage (which keys on text, not `characterId`), so the
   verdict is unchanged; English is a byte-identical no-op. Empirically (the
   model's narration correctness 0–1/6 → a deterministic 6/6 every run, dialogue
   untouched). See [162](archive/162-fs2-multilanguage.md) for the full write-up.

> **Update (2026-06-20, bug #954 / PR #955):** the narrator-default heuristic was generalized to ALL languages — `applyNonEnglishNarratorDefault` renamed `applyNarratorDefault`, the `isNonEnglish` gate dropped — to fix English close-third-person narration being voiced as the POV character. `isSpokenLine` recognized all common quote conventions (US double, UK/Irish single, guillemet, dash; a word-boundary-anchored straight-single matcher ignored apostrophes/possessives) via one language-blind regex bundle — **superseded 2026-08, #2245:** it is now driven per-language by the same `LanguageConventions` tables the structure engine uses, the straight-single matcher is gone (English's `quotePairs` carries no same-glyph `'`/`'` pair), and the unconditional leading-dash rule is gone (a leading dash only reads as spoken where a language's own `dialogueOpen` matches) — and the first sentence of each demoted block is flagged low-confidence (both language paths). English is therefore NO LONGER a no-op. Design: `docs/superpowers/specs/2026-06-20-english-narrator-default-attribution-design.md`.
2. **Russian dash-dialogue tag guard** in `languagePreamble`
   (`server/src/analyzer/gemini.ts`): the one class the heuristic deliberately
   leaves to the model is the dashed narrative TAG (`— сказал юноша`,
   `— Девушка улыбнулась`), which looks spoken — the Russian preamble now tells
   the model that such a line is the narrator, only the spoken words → the
   speaker.

- **Tests:** `server/src/analyzer/narrator-default.test.ts` (pure unit:
  `isSpokenLine`, `forceNarratorOnNonSpokenLines`, `applyNonEnglishNarratorDefault`,
  + the `foldMinorCast` interaction); `server/src/analyzer/gemini.test.ts`
  (dash-tag guard present for `ru`, absent for `en`/absent).
- **Known limitation:** a genuine spoken line with no leading dash/quote and no
  quoted span would be wrongly forced to `narrator` (model-marker-preservation
  dependency). The deterministic narration rule from the original guard-text plan
  (heavy stage-2-only guard block threading the stage through `languagePreamble`)
  was superseded by the code-side heuristic, which is more reliable; untagged
  dashed-line speaker-continuation remains a model-only concern (Wave C roster).

### Wave B — language-aware local default model for non-English  *(reconciled with PR #851)*

**Reconciliation (2026-06-16):** a concurrent effort — **PR #851 `feat/dynamic-analyzer-models` (OPEN, also tagged "plan 221 Part A")** — overlaps this wave and **subsumes its selection mechanics**. #851 ships: analyzer-model pickers rendering the UNION of curated `MODEL_OPTIONS` + **live Ollama tags** (so a pulled `…gemma-4-E4B-it-GGUF:UD-Q4_K_XL` is selectable with no code change), `pullable` models from the server `DEFAULT_ALLOWED_MODELS` install list, a list-independent `engineForModelId()` `:`-heuristic (GPU-contention guard fires for uncurated tags), and the `ANALYZER_KEEP_ALIVE` knob (default `'5m'`). So **"add gemma to the list" / "make it selectable + pullable" / engine-classification / keep-alive are DONE by #851** — do NOT re-implement them here.

Also note the residency landscape changed: **plan 222 / #840** shipped a GPU-residency system on main (`withGpuLoad` + `residency.ts` + `vram-state.ts`, `keepAliveFor(model, accelerator)`, extended `RESIDENT_MODELS`); the measured-VRAM eviction half is **deferred to #845 / fs-45**. Wave B must layer on #840's residency, not fight it.

**What remains UNIQUE to Wave B (the actual deliverable): an ADMIN-SELECTABLE default analyzer model — NO hardcoded model choices.** #851 is per-run user selection; nothing yet lets the operator set the *default*. The hard requirement (user-stated, critical): **the default model must be selectable in Admin; do NOT hardcode any model (no `isNonEnglish → gemma4-e4b` code rule, no baked tag).** Code provides plumbing + the picker; the *choice* lives in settings.

1. **Admin-settable default(s):** surface the default analyzer model in the **Admin** UI using #851's picker (the union of curated `MODEL_OPTIONS` + live Ollama tags), persisted to user-settings. Support **per-language defaults** (e.g. an admin sets the default model for `ru`, separately from the global/English default) so a Russian book can default to a Cyrillic-robust model **because the admin chose it**, not because code hardwired it. Absent an admin choice for a language, fall through to the existing global default. No language→model mapping in code.
2. **Resolution order (all data-driven):** explicit per-run pick (#851) → admin per-language default (settings) → admin global default (settings) → existing `DEFAULT_OLLAMA_MODEL`/`OLLAMA_MODEL` fallback. Nothing in this chain is a hardcoded model literal beyond the pre-existing `DEFAULT_OLLAMA_MODEL` last-resort.
3. **Install presence:** `gemma4-e4b` must be *pullable/selectable* in Admin (it already is via #851's live-tags ∪ `DEFAULT_ALLOWED_MODELS`). Confirm the canonical tag is in the install allowlist so the admin can pick it without hunting — but it is offered, never auto-selected.
4. **Residency + fallback:** whatever model the admin selects is kept warm via #840's `keepAliveFor`/`RESIDENT_MODELS` (reconcile with #840; do NOT touch the #845-deferred measured-eviction). If an admin-chosen default isn't installed, fall back to the existing default + an actionable "pull <tag>" diagnostic (reuse #851's `pullable` surface). Never hard-fail.

- **Recommendation lives in DOCS/Help, not code:** the Help/troubleshooting copy *recommends* a Cyrillic-robust model (e.g. gemma4-e4b) for non-English and notes the qwen collapse — but the operator makes the call in Admin.
- **Depends on #851 merging first** (builds on its picker + `engineForModelId` + keep-alive knob). **Interim path until Wave B:** in Admin/the picker, pull `gemma-4-E4B-it-GGUF:UD-Q4_K_XL` and select it (post-#851), or set `OLLAMA_MODEL` — then re-run the Russian analysis (Wave A's heuristic applies to the completed output).
- **Tests:** unit on the data-driven resolution order (admin per-language default wins over global; explicit per-run pick wins over both; unset → existing fallback; **no test encodes a language→model constant**); admin persistence round-trip; model-missing fallback path.

> **⚠ Adversarial review corrections (2026-06-17) — apply before coding:**
> - **Wave B:** the default-model setting lives in **`src/components/model-settings-form.tsx` (Account view)**, already wired to #851's picker (`buildModelOptionGroups`/`AnalysisModelPicker`) — NOT `src/views/admin.tsx` (a diagnostics console with no settings write-path). Structural prerequisite: `selectAnalyzerForPhase` (analysis.ts:1978/4195) runs **before** `bookLanguage` is resolved (2113/4275) — must hoist `resolveBookLanguageForManuscript` ahead of selection in both route entrypoints and add a `language?` param. Per-language default = real schema+precedence surface (interacts with `analyzerPhase{0,1}Model`); **v1 = single admin-settable global default** unless per-language is explicitly wanted. "No hardcoding" = no *language→model* code rule; pre-existing engine literals (`DEFAULT_OLLAMA_MODEL`, Gemini-fallback id, factory default) stay.
> - **Wave C: RE-MEASURE on current `main` FIRST.** The duplicate set in Defect 1 below is **pre-219** (transliteration removed in 219; ids are now Cyrillic via `unicodeKebab`; roster threaded into later chunks). The real residual must be re-collected before designing the tiering. Use `normaliseNameKey` (`safe-id.ts:76`), not `normaliseForMatch` (no combining-mark stripping). Run the fuzzy merge **once at finalisation** (analysis.ts:~3795), NOT inside the per-rebuild `mergeRosterChapter` (order-sensitive live-SSE path — keep that exact-id). **Tier-1 (exact normalized-name) only for v1** — Russian patronymic/surname token-sharing makes Tier-2 false-merge-prone (219 notes the 4B smears surnames). Russian `DIALOGUE_VERBS` extension needs the `.mjs` drift-copy + verb-initial word-order pattern, and may be redundant with Wave A.
> - **Wave D:** thread `language` through `previewFoldForLiveView` AND the exported `buildInterimCast` (signature change + 6 preview call sites) or live/interim buckets show English then flip; `cast-merge.ts:84` `makeBucket` has no book language in scope — resolve it from the book record. Russian descriptor detection (`isDescriptorName`) is English-structured (no "the", inflection) → partial coverage for v1, state the limitation.

### Wave C — name/alias-aware cross-chapter merge (Defect 1) — ✅ RE-OPENED + SHIPPED 2026-06-20 (branch `fix/server-ru-cast-dedup-and-tone`)

> **The "OBSOLETE" verdict below was a FALSE NEGATIVE.** It rested on one stochastic
> gemma4-e4b probe run that happened to emit consistent Cyrillic ids. A real
> full-book run on the SAME model drifts: 2026-06-20 the user's persisted `cast.json`
> showed duplicate pairs, each a byte-identical display name with one Cyrillic-kebab
> id + one Latin-transliterated id (`ольга`/`olga`, `ilya`/`илья`, `semen`/`семен`,
> `тигренок`/`tigrenok`). Root cause is model-INDEPENDENT: the analyzer's emitted
> character `id` is trusted verbatim and `mergeRosterChapter` merges by exact id only.
> **Gender gate, as of #6853:** Tier-1 leaves a same-name group alone only when it holds both
> `male` and `female`. `neutral` means the text did not say: the group merges and the known gender
> wins (`mergeCharacterFields`, so also across chapters for one id; the narrator keeps `neutral`).
> Tier-2a, Tier-3 and the suggestions still treat `neutral` against `male`/`female` as a conflict.
> A series link refuses a merge only when both rows are linked and the links name different earlier
> entries (`sameSeriesEntry`: `bookId` and `characterId`; a link with no `characterId` means the
> row's own id). Confidence does not count, `null` is no link, voice ids do not count (#6243), and
> no other earlier book is followed. With one link or one shared entry the rows merge, and an
> unlinked survivor takes the other's link and voice as one set (`takeSeriesVoice`), never a
> declined one.
> After a stopped run or a failed chapter the unlinked survivor is already on disk, so the finishing
> run gives it the set only when a run added it, it holds no picked voice (`voiceId`, `voiceUuid`, a
> voice slot), no "Don't reuse" and no "not the same person" mark for that entry, and the other row
> is untouched or still holds the same link and voice (`giveSeriesVoice`). Other edits on the
> survivor do not stop it, and they stay: an engine, a lock or a persona the user set is kept beside
> the voice it takes (#6889). That holds only when the linked entry has the same name: next to a
> linked entry under another name ("Pell" and "Pell Arden" may be two people) an engine, a lock or a
> persona keeps the voice away, as before. If the other entry's voice was changed in
> between, the survivor has no voice only until the next one or two analyses, which put all lines
> on the changed row.
> **Edits after a stopped run or a failed chapter, as of #6889:**
> - The run-start clean-up can keep the edited row, which has no voice, and drop the linked one (every
>   profile save writes `voiceState: 'tuned'`). The row that stays then takes the dropped row's link and voice, and
>   keeps its lock, `tuned`, engine and persona. "Don't reuse" on any unlinked row of the group stops the join (#7033).
> - A gender the user corrected on either row goes to the row that has the lines, and to the other
>   one if that stays on disk, so the next clean-up can join the two. Two different corrections leave
>   both rows as they are. Only when the name has exactly two entries (owner decision, 2027-01-01):
>   every row of that name on disk counts, also one this analysis did not find, and so does an
>   analyzer row of that name that is not on disk. With three or more, two of them may be a man and a
>   woman, and the correction does not say who is who, so no other row takes it. Known limit: after
>   an interrupted run the corrected gender can then stay on a row without lines, as before #6889.
>   No other row takes the gender either when the clean-up would then ask about the two, because their
>   voices, engines or personas differ or one has "Don't reuse" for the series voice of the other
>   (`joinLosesVoice`): they stay as they are. A voice, an engine or a persona on only one row
>   does not stop the join, because the clean-up keeps it (#7033). Only between rows of one name (`normaliseNameKey`): a short and a full name
>   that an analysis joined may be two people, and no clean-up joins those rows. Corrected means: the gender on disk is not the one the app last wrote,
>   which the row's ledger entry records (`LedgerEntry.gender`, `genderCorrected`). What the analyzer
>   says now does not count, because it can change by itself. A row without that record (no run added
>   it, or an older version did) is not corrected.
> A `neutral` and a known-gender row linked to different earlier entries were merged silently by the
> run-start heal at the second analysis before #6853, dropping one voice. They now stay two entries,
> both voices kept, with one merge suggestion until the user answers (owner decision, 2026-12-31).
> This includes a link to an id that an earlier book has since merged away. The heal reads the links
> too (#6889), and every other voice field (#7033).
> **Different voices stay apart, as of #7033 (owner decision, 2027-01-01):** rows of one name whose
> voices, engines or personas differ are not joined by the heal, whether the voice came with a link
> or the user picked it. The heal adds the suggestion when none is open and the pair is not answered.
> If the suggestions cannot be read, nothing is merged and nothing is written to them. A voice is a
> series link, a `voiceId`, a `voiceUuid`, a slot in `overrideTtsVoices` or the old
> `overrideTtsVoice`. On a row without a link, a `voiceId` that is the row's own id is none (it stays behind when a link is
> removed). On a linked row it counts: it is the earlier character's id, often the same as the row's own. `voiceState` is no voice. No difference (`voicesDiffer`): a voice on only one row; a voice
> that is part of the other's, such as the same voice without the series link; an engine or a persona that only one row holds.
> An engine does differ from an unlinked voice that is for other engines only.
> - Joined rows lose none of it. The row that stays is the one it was before #7033: `locked`, then `tuned`, then a
>   designed voice, then a link, and at a tie more lines. It takes the link, the voice, the engine and the persona
>   it lacks from the other rows, and the Qwen quality tier (`ttsModelKey`) when it speaks with Qwen. It keeps
>   its id, its lock and its profile. Different tiers are no difference: it keeps its own. One exception: a voice that
>   did not come with a link stays on a row that has it. Known limit: when only one row has such a voice,
>   a lock or a profile edit on the other one is lost.
> - A series voice for which the unlinked row has "Don't reuse" is a difference too. Before, it was dropped
>   when the clean-up kept that row. A row marked "not the same person" as the other, or as its
>   earlier entry, is not joined and not asked about here, as before #7033.
> - Three or more rows: when two of them differ, only rows that hold exactly the same are joined, and
>   every other pair gets a question. Two voices and a row without one are three questions, because
>   nothing says whose the third row is.
>
> The question points at the row with a designed voice, then at
> one with a link or a `voiceId`, then at the better voice, then at the one with more lines.
> Known limit: while that question is open, an analysis that finds the `neutral` one and the known
> one again under new ids adds one more entry, for the `neutral` one, with questions against both.
> Later analyses add no more (2, 3, 3 entries with 1, 3, 3 questions; before #6893 it was 2, 4, 6 entries with 1, 6, 15 questions).
> Since #7033 this also goes for two rows kept apart by their voices, which the heal joined before
> (then 1 entry and no question). Characters found under ids that are on disk add no entry. Four analyses under new ids:
> - Mostly one entry more, and then no more (3 entries with 3 questions).
> - Two men on disk and a man and a woman found: 4 entries, and then no more (before #7110: 4, then 5).
> - Two men and a woman found in every analysis: 4, 6, 8, 10 entries beside a `neutral` and a `female`
>   row. A man and a woman on disk already grew like that before #7033.
>
> **A known gender picks the entry, as of #6893:** when a new analysis finds a character under a new id
> and several entries on disk have that name, a `male` or `female` one takes the only entry of its
> gender, with its id, voice and audio, and no question. The rule and its exceptions are in
> [plan 291](archive/291-reanalysis-single-matcher.md), *Global Constraints*. Known limits:
> - Two entries of that gender stay a question, also when an earlier analysis added the second one for
>   the same person. Once the user merged the extra entries, a full analysis adds no more; dismissing
>   the questions does not stop it.
> - A chapter analysed again on its own can still add entries, also after such a merge: when the
>   analyzer gives new ids there while other chapters keep the earlier ids, those chapters' rows
>   already have the entries. With a man and a woman: 4 entries with 4 questions, and since #7110 no
>   more after that (before it: 4, then 6 entries with 4, then 12 questions).
> - Two characters of that gender found in one analysis both stay a question. When exactly one entry
>   has the open question and is not of the other known gender (#7110), they go to that entry.
> - A gender the analyzer got wrong can pick the other person's entry.
> - Another man of that name takes the old man's entry and voice when the old man is not found in that
>   analysis (the same for two women). A single entry of the name already worked this way.
> - A `neutral` and a `male` or `female` find of one person beside a man and a woman on disk: the known
>   one takes its entry, the `neutral` one becomes an entry of its own with a question. Before #6893
>   the two became one new entry when the other person was not found in that analysis, and two new
>   entries when she was.
> **A known gender also counts at the open-question entry, as of #7110 (owner decision, 2027-01-02):**
> a `male` character does not join a `female` entry that has the open question, nor the other way
> round. It takes the open entry of its own gender, or gets a new entry with a question against each
> entry of the name. With `neutral` or no gender on either side everything is as before: the two join
> when the entry has a question against every other entry of the name. The gender of the
> entry is the one on disk, so one the user set counts, but not for a stopped analysis that is
> continued: it keeps what it had already decided. A turned-away character usually costs one
> more entry, which later analyses then use (the last limit is the exception). Known limits:
> - Two women (or two men) of one analysis who are turned away share the one new entry. Before, they
>   shared the other gender's.
> - When that new entry stands beside the only old entry of its gender, the old one is no longer the
>   only one (#6893), so that character then goes to the new entry until the user merges the two.
> - The one-name rule looks at the entries, not at the name found. With two men "Pell" and an open man and woman
>   "Pell" from one analysis, a man "Pell Arden" and a man "Pell Marsh" found together both go to the open man,
>   without a question. Before #7110 that happened only when the open entry asked about everyone.
> - A woman "Pell" who is turned away from a man "Pell Arden" gets an entry "Pell". Since #7141 a later
>   man "Pell" does not join it while it has an open question: he gets an entry too.
> - When only the surname matches and the entries have different names, an open entry must have a
>   question against every one of them, whatever their gender. If both a man and a woman have an open
>   entry, a "Pell" beside "Pell Arden" and "Pell Marsh" can therefore get one more entry "Pell".
>   Later ones of that name and gender go there; one of the other gender gets an entry too (#7141).
> - Some casts now grow with every analysis that gives new ids, until the user merges entries. New
>   entries of one analysis have no question against each other, so several women (or men) added
>   together can leave their gender without an entry that asks about all the others. Before, a man
>   found alone in the next analysis got an entry that asks about everyone, and the women joined it
>   too. Now he goes to the open man's entry, and the women get new entries each time. Example: two
>   men on disk, then a man and two women, then a man, then a man, a woman and a `neutral` each time:
>   5, 6, 6, 6, 6, 6 entries before, 5, 5, 7, 10, 13, 16 now. Casts could grow like this before too,
>   and more sequences stop growing than start. Counted over six analyses, the last four with the same
>   characters (a cast counts as growing when each of the last three analyses adds entries):
>   - all 109,744 sequences with one name: 538 grow before and after, 318 only before, 104 only now;
>   - 41,154 that find the short name from the third analysis on: 146, 68 and 18;
>   - 60,000 random ones with several names: 178, 20 and 1.
> **A known gender also counts at the only entry with exactly that name, as of #7141 (owner decision,
> 2027-01-02):** while that entry has an open merge question, a `male` character does not join it when
> it is `female`, nor the other way round. The question may have been asked about either of its two
> characters; an answered one, or one about a character that is gone, does not count. The
> turned-away character goes to an open entry of its own gender that asks about every entry its name
> fits ("Pell", "Pell Arden", "Pell Marsh"), or gets a new entry with a question against each of them.
> Without an open question the entry takes either gender, so an ordinary character with one entry is
> not split when the analyzer changes its gender. Known limits:
> - It usually costs one more entry, which later analyses use. Counted over nine analyses, the last
>   eight with the same characters, all 157,464 sequences with one or two entries on disk, one or two
>   characters per analysis and the names of the example: 145,282 casts have as many entries as before,
>   11,700 one more, 482 two more. None of them grows in each of the last three analyses.
> - When an analysis finds two or more characters of one name and gender, a few casts can now add
>   entries in every analysis where they did not before, until the user merges some. Two examples
>   with three characters per analysis, and the number of entries after each:
>   - a woman and a man "Pell Arden" on disk; then a man "Pell Marsh" and a man "Pell"; then a woman
>     and a man "Pell Marsh"; then two women and a man "Pell" each time: 3, 3, 4, 4, 4 before, 3, 4, 7,
>     9, 11 now;
>   - a woman and a man "Pell" on disk; then a woman "Pell Arden"; then a man "Pell Arden" and two men
>     "Pell"; then two women and a man "Pell" each time: 3, 4, 5, 5, 5, 5 before, 3, 4, 6, 8, 10, 12 now.
> - "Not the same person" answers can start the same growth:
>   a man "Pell" and a woman "Pell" told apart, then two women "Pell" under new ids each time, 4, 6, 8,
>   10 entries (before: 3, because both women went to the man's entry). A man and a woman on disk
>   without a question already grew like that. With one woman nothing is added.
> - An old entry that a question asks about has an open question too. If the analyzer then gives that
>   character the other gender, it gets one more entry.
> - Two characters with different names can share the open entry without a question: a woman "Pell
>   Marsh" turned away from a man "Pell Marsh" goes to the open woman "Pell", also when that analysis
>   finds a woman "Pell" too. Two that the same entry turns away in one analysis also share their new
>   entry; it then has the questions of both. After an answer on that entry, the one with the other
>   name can get her own entry and be asked about once more.
> - Only exact names: a woman "Pell" still joins a man "Pell Arden" when he is the only entry her name
>   fits, also while he has a question.
>
> The run-start heal of the prior cast (`dedupePriorCastByName`) follows the same split: a group
> holding both `male` and `female` is left alone (before #6853 it was merged, losing one person).
> A `neutral` and a known-gender row are still merged there, unless their voices, engines or personas
> differ (#7033).
> **A known gender over `neutral` on a row that is already on disk (#6889):** the heal, a merge the
> user makes or accepts (`performCastMerge`) and a run-added row take it only while there is no audio
> of any of the merged rows (`takesKnownGender`), because the change would raise `Gender` drift on
> the rendered chapters. Audio means any take in the book's `audio/` folder that names the character,
> kept earlier takes included; what cannot be read counts as audio (`readCharacterAudio`). A gender
> corrected between two runs follows the same rule. Never the narrator, and never from or to
> `unknown-male` / `unknown-female`, which also hold people whose gender is not known.
> Known limits: a merge the user makes replaces a `neutral` the user chose too. The heal keeps one
> only when the row's ledger entry shows that the user set it. After a correction to `neutral` on
> the second row, the next analysis can write the analyzer's gender on the row with the lines once
> more; the heal after it joins the two as `neutral`.
>
> **Shipped fix** (subagent-driven TDD, 12 tasks, 3× adversarially reviewed spec +
> opus whole-branch review): a finalization `dedupeRosterByName` pass — **Tier-1**
> exact normalized-name auto-merge (gender-gated, narrator-safe, canonical id =
> `safeId(name)`); **Tier-2a** full-vs-short token-subset auto-merge (single-superset
> gate); **Tier-2b** diminutive → SUGGESTION only (sibling `cast-merge-suggestions.json`
> + list/accept/dismiss routes + cast-review cards) — with a `kind:'dedup'` journal,
> sentence-id rewrite + transitive `composeRewrites`, and a voiceState-ranked
> `applyRewriteToPriorCast` so designed voices follow `olga→ольга` (the carry-forward
> BLOCKER). Tone-0% (the other defect) fixed via two-schema `runStage` +
> `fillToneFromAttributes`. Design+plan: `docs/superpowers/{specs,plans}/2026-06-20-russian-cast-dedup-and-tone*`.
> Follow-ups: srv-44 [#960](https://github.com/dudarenok-maker/Castwright/issues/960),
> srv-45 [#961](https://github.com/dudarenok-maker/Castwright/issues/961) — both ✅ **SHIPPED
> 2026-06-20** (branch `fix/server-ru-dedup-followups`): srv-44 = ambiguity-guarded same-name
> fallback in `seedReuseGuardsFromPriorCast` (the subset chapter-retry route runs the reuse-guard
> seam after dedup on the raw prior cast, so a collapsed legacy id → canonical survivor now
> bridges by name; the main route's pre-dedup seam is already id-aligned, so the guard is a safe
> no-op there); srv-45 = Gemini slow-tier tone-less validation lock.

_Obsolete-verdict evidence retained for history:_

**Re-measured 2026-06-17 on current `main` (real Phase-0, all 9 chapters, gemma4-e4b): 17 distinct characters, ZERO same-person duplicate groups.** Plan 219 (transliteration removed → Cyrillic `unicodeKebab` ids + accumulated roster threaded into each chapter's detection prompt) already deduplicates the cast. The 43-character pre-219 duplicate set (egor/yegor, boris-ignatyevich/boris-ignatievich/shef, anton/anton-gorodetsky…) no longer occurs — a single `anton` ("Антон Сергеевич Городецкий"), single `egor`, single `boris-ignatiyevich`, etc. **Do NOT build the cross-chapter fuzzy merge — it would solve an already-fixed problem** (the adversarial-review BLOCKER on this was confirmed). Residuals (NOT dedup; possible small follow-ups): stage-1 occasionally emits schema-invalid JSON on a chapter (bare probe lost ch1/ch7; the real `runStage1WithRosterGuard` + parse-retry likely recovers); cosmetic id↔name model quirks.

_Original (obsolete) design retained for history:_

Add a name/alias fallback to `mergeRosterChapter` when exact-id misses. Tiered:
(1) exact normalized-name/alias match → merge (safe; kills the
`boris-ignatyevich`≡`boris-ignatievich`, `egor`≡`yegor`, `tigrenok`≡`tigerlet`
duplicates); (2) high token-overlap → merge with a single-dominant-candidate +
high-floor guard (`Антон`/`Антон Городецкий`); (3) diminutives/epithets
(`Оля`/`Ольга`, `шеф`) → manual UI for v1. Reuse `text-match.ts`
(`normaliseForMatch`/`nameTokens`/`jaccard`) and export/reimplement
`exactNameOverlap` (currently private in `voice-match.ts`).

- **Scope caveat:** `mergeRosterChapter` returns `void`, has no sentence access,
  and is called from 5+ sites incl. intra-chapter chunk union (first-wins) —
  so a sentence-`characterId` rewrite must be threaded out as a rewrite-table
  (parallel to `foldMinorCast.rewrites`), and the fuzzy match must be
  order-deterministic. This is a structural change, not a one-line fallback.
- **Tests:** unit fixtures — identical-name/drifted-id merge; token-overlap
  merge; **non-merge** of two distinct same-token names; gender-disagreement
  (`tigrenok`/`tigerlet`) without corrupting gender; chunk-union determinism.

### Wave D — localized minor-cast fold (Defect 2)

Thread `language` into `foldMinorCast` → `makeBucket` **and** the canonicalizer
(`:368-373`); Russian → **Незнакомый Парень** / **Незнакомая Девушка**. Make
`isDescriptorName`/`GENERIC_ROLE_TAIL` language-keyed (add девушка/парень/
мужчина/женщина/незнакомец/незнакомка/человек/голос). Localize `cast-merge.ts`
manual-downgrade `makeBucket` call too.

- **Tests:** `makeBucket('ru')` names survive the canonicalizer; Russian
  `isDescriptorName` positives/negatives; fold threads language.

### Wave E — Russian cast-field under-population (tone + localization + same-id aliases) — IMPLEMENTED

**Status: implemented** (`fix/server-ru-cast-tone-localization-aliases`). A separate
defect from the attribution ones above, found 2026-06-19 on the same _Ночной дозор_
book: cast **metadata** comes back under-populated even when attribution completes.

**Root cause (measured on the persisted analysis cache + a live gemma4-e4b probe).**
Across **188 raw per-chapter character emissions**, gemma4-e4b emitted `gender` and
`ageRange` **100%** but `tone` **0%** and `aliases` **0%**. The per-chapter detection
skill says _"`tone`: Skip a field rather than guess"_, so the model takes the skip
option for every character on Russian → the drawer falls back to a neutral 50/50/50/50
(`profile-drawer.tsx:213`). Role/description came back in mixed English/Russian
(the skill's English JSON example leaks; the preamble never told it to localize).
Alias forms (Антон / Антон Городецкий) were never captured: the model reuses the
short name under one id, and `mergeRosterChapter` (`analysis.ts`) **dropped** any
divergent same-id name form instead of recording it.

**Fix (two surgical changes, both TDD'd):**

1. **`languagePreamble` cast-field guard** (`gemini.ts`, reaches the local path via
   `ollama.ts:305`): for any non-English manuscript, instruct the model to ALWAYS
   emit `tone`, and to write `role`/`description`/`attributes` (incl. the narrator)
   in the manuscript's language. Phrased "when you output a character" so it is a
   no-op for the stage-2 attribution pass. **Live-validated: tone 0% → 100%, role +
   description returned in Russian** on gemma4-e4b. English is byte-identical (empty
   preamble). Tests: `gemini.test.ts` "Russian cast-field guards".
2. **Same-id alias capture in `mergeRosterChapter`** (`analysis.ts`): a divergent
   name form for the same id (plus any incoming `aliases`) is appended to `aliases`
   (case-insensitive dedup, never the display name) instead of dropped — runs at the
   Phase-1 finalisation rebuild. Tests: `analysis.test.ts` "mergeRosterChapter".

**Deliberately NOT done (evidence-backed decisions):**
- **No deterministic attribute→tone fill** — the prompt nudge already hits 100%, and
  a fill keyed on attributes would be fragile once attributes are localized.
- **No prompt `aliases` nudge** — the model ignored an explicit alias instruction in
  both live probes (0% compliance).
- **No automatic cross-id fuzzy fold** (`anton`≡`anton-gorodetsky`). On this book the
  full name was mis-attributed once to the **narrator's id** (12k lines); a name-based
  fold would merge the narrator into Anton. Cross-id same-person linking stays a
  **manual merge at cast review** (which already records aliases) — confirming Wave C's
  obsolete/risky verdict. Re-confirms: exact-name Tier-1 wouldn't catch full-vs-short anyway.

- **Acceptance:** full re-analysis of _Ночной дозор_ on local gemma4-e4b → cast carries
  Russian role/description + populated tone; same-id name drift surfaces as aliases.

### Wave F — Russian descriptor-phrase fold (closes the Wave D `isDescriptorName` limitation) — IMPLEMENTED

**Status: implemented** (`fix/server-ru-descriptor-fold-phrases`, #938-adjacent). Wave D
flagged its own gap: Russian `isDescriptorName` was "English-structured… partial coverage
for v1." Observed live on _Ночной дозор_ (2026-06-19): the model names nameless background
speakers with multi-word **descriptive phrases** ("женщина с двумя овчарками на поводке",
"молодой в яркой оранжевой куртке", "женщина — с сонным малышом") that the bare-single-noun
rule missed, so they leaked into the live cast instead of folding.

**Fix (safe-tier widening of `isDescriptorName`, Russian path only — TDD'd):**

1. A multi-word phrase carrying a standalone **function-word** token (preposition/conjunction:
   `с/во/в/на/у/из/к/и…`, see `RU_FUNCTION_WORDS`) is a description, not a proper name — a real
   Russian name (first · patronymic · surname · diminutive) structurally never contains one.
   Near-zero false-positive risk. Leading/trailing dashes are stripped per token so a "Имя — с …"
   dash beat tokenises cleanly.
2. Bare occupational role nouns added to `GENERIC_ROLE_RU`: `оператор`, `водитель`.

**Deliberately NOT done (precision over recall — the #938 lesson):** no "`<adjective> <role-noun>`"
rule, so "Тёмный маг" is **not** folded by name (it can be a meaningful faction role); it falls to
the post-stage-2 line-count fold if genuinely minor (<3 lines). The guard tests assert Антон /
Антон Городецкий / Сергей Лукьяненко / Борис Игнатьевич / Светлана Назарова / Завулон never fold;
the widening is Russian-only (no effect under `en`/undefined).

**Not addressed here (separate, bug #938):** the byline **author** (`Сергей Лукьяненко`) being
rostered as a speaking character and absorbing the protagonist's dialogue — a roster-inclusion /
attribution defect, not a fold gap. Tracked for a dedicated brainstorm.

- **Tests:** `fold-minor-cast.test.ts` "Wave E — Russian descriptor phrases (safe tier)" (function-word
  phrases, bare role nouns, the proper-name guard, the adjective+role-noun exclusion, Russian-only
  scoping, and a `foldMinorCast` integration that folds a 6-line phrase descriptor while keeping a
  4-line Anton).

### Cross-cutting — reliable completion + wall-clock

- **Perturbed retry (required, not optional):** on a coverage failure, retry
  with a perturbation chosen *empirically* — grammar-off is the lever that
  helped (temperature-up made it worse). Bounds the all-fail probability for any
  model. Extend `runStage2WithCoverageGuard`.
- **Wall-clock:** measure full-chapter (all 13 sections of ch1) end-to-end with
  the chosen model; confirm full-book time against an acceptable target before
  declaring done.

---

## Open questions

1. **Local non-English default = `gemma4-e4b` UD-Q4** — confirm the canonical
   Ollama tag to ship (the tuned `gemma4-e4b-8gb` vs an upstream tag).
2. **Wave C aggressiveness** — Tier 1 (exact-name, safe) only, or +Tier 2
   (token-overlap)?
3. **How does gemma reach installs** — Model Manager auto-fetch, installer
   bundle, or documented manual pull (with qwen fallback) for now?
4. **Cloud-gemini on Russian untested** — the shipped default (cloud
   `gemini-3.1-flash-lite`) was never run on this book; if cloud handles Russian
   well, the local fix is the only gap. Worth one confirmation run.

## Out of scope (v1)

- Automatic diminutive/epithet merging (Оля/Ольга, шеф) — manual UI.
- CJK / non-Russian tuning (no data; no claims).
- Chunker / coverage thresholds (187) — unchanged.
- Quant above UD-Q4 / models larger than e4b — measured, no usable gain on 8 GB.
