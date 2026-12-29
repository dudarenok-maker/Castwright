# #3084 OpenAI-compatible analyzer — on-box acceptance run sheet

> **This is a working document.** Fill in the `Result:` lines AS you run each
> section, on the stated hardware. Do not pre-fill them.
>
> Design of record: [`docs/superpowers/specs/2026-09-10-openai-compatible-analyzer-design.md`](../superpowers/specs/2026-09-10-openai-compatible-analyzer-design.md)
> Implementation plan: [`docs/superpowers/plans/2026-09-11-openai-compatible-analyzer.md`](../superpowers/plans/2026-09-11-openai-compatible-analyzer.md)
> Regression plan: [`docs/features/284-openai-compatible-analyzer.md`](../features/284-openai-compatible-analyzer.md)
> Issue: [#3084](https://github.com/dudarenok-maker/Castwright/issues/3084)
>
> Register rows: A113 (discharged 2026-12-29, removed from the register; §6), A116 (§9), E110 (§1), E111 (§2), E112 (discharged 2026-11-28 (#4728), removed from the register; §5), A109 (§10 below, rewritten by #3777; the id is unchanged), A118 (§11, endpoint reasoning styles on llama-swap), A119 (§14, custom payload on real servers) (discharged 2026-12-04 (#4926), removed from the register), B107 (discharged 2026-11-26 (#4699), removed from the register; §12, Ollama reasoning levels and Test attribution), E114 (§13, Gemini reasoning levels) and E115 (discharged 2026-11-28 (#4738), removed from the register; §15, Gemini config payload).

---

## 1. Gemini thinking-window timing on real chapters — register row E110 (discharged 2026-12-11, removed from the register)

**A measurement that gates nothing.** Wave 2 gives a thinking Gemini model a
thinking window of 120 000 ms (`GEMINI_THINKING_IDLE_TIMEOUT_MS`): every silent
gap before its answer text starts, including the wait for the first chunk, may
last that long. Any other model keeps today's 45 s (plan decision P5). No real
chapter has measured those waits. This section records them and whether the
default should change; a change is its own follow-up PR, within the knob's
290 000 ms maximum.

**Hardware:** any machine with a Gemini API key; no GPU. **Quota:** one chapter
on each of three models. `gemini-3.6-flash` allows 20 requests a day, and §2
also uses it, so run §1 and §2 on different days.

### Preconditions

- [ ] A book with one chapter of 19,000–21,000 characters. Record its title,
      chapter id and exact character count.
- [ ] `GEMINI_THINKING_IDLE_MS` and `ANALYZER_MAX_OUTPUT_TOKENS` are unset
      in `server/.env`, and Advanced Settings has no override for "Gemini
      thinking idle timeout (ms)" or "Gemini max output tokens".
- [ ] The app is started with `npm start`, so that `logs/server.log` is written.
- [ ] A second terminal follows the log: `Get-Content logs/server.log -Wait`
      (PowerShell) or `tail -f logs/server.log` (Git Bash).

### Procedure

For each model in turn — `gemini-3.5-flash-lite`, `gemini-3.6-flash`,
`gemma-4-31b-it`:

1. Select the model for both analysis phases and start a fresh analysis of the
   chapter, so stage 1 (cast detection) and stage 2 (attribution) both call it.
2. Watch the Analysing view. When it moves from cast detection to attribution,
   note the last `[gemini] stream-timing` line printed so far: lines up to it
   are stage 1, lines after it are stage 2. If the view shows both phases
   running at once, record the two stages together and say so.
3. For each stage, record from its `[gemini] stream-timing model=<model> …` lines:
   - the number of lines (request attempts);
   - the largest and the median `firstChunkMs`, and the largest and the median
     `firstAnswerMs`;
   - the largest `thoughtPartsBeforeAnswer`;
   - every `firstAnswerMs=none` line, every `[gemini] stream idle` line, and
     every `analyzer-timeout` failure that names the thinking window.

### Decision

- **Lower the thinking default** if every thinking-model `firstAnswerMs` is far
  below 120 000; record the largest value seen.
- **Raise it, to at most 290 000,** if a thinking-model request failed with
  `analyzer-timeout` naming `analyzer.gemini.thinkingIdleTimeoutMs`. 290 000 is
  the knob's maximum, a deliberate local ceiling (the owner kept it in #3724;
  it is not a limit the SDK imposes, so a larger value is not ruled out by
  mechanism). If a request still fails at 290 000, record that attempt's
  `stream-timing` line values `firstChunkMs` and `thoughtPartsBeforeAnswer`, and
  that it ran to 290 000 with no answer (its `firstAnswerMs` prints `none`, so
  there is no value to record), and leave raising the ceiling to the owner
  rather than recommending a larger value.
- Otherwise record **keep**.

### Result

`gemini-3.5-flash-lite` — Result: stage 1: 2 attempts, firstChunkMs/firstAnswerMs largest 5631, median 5116.5, thoughts 0. Stage 2: 19 attempts, largest 7299, median 2844, thoughts 0, one none. No idle or timeout line. Evidence: onbox-batch-3-results/E110/.

`gemini-3.6-flash` — Result: stage 1: 1 attempt, 42723 / 56468, thoughts 11. Stage 2: 16 attempts, firstChunkMs largest 101683, median 32573.5; firstAnswerMs largest 116669, median 52732.5; thoughts 25; no none, idle or timeout line. Evidence: onbox-batch-3-results/E110/.

`gemma-4-31b-it` — Result: stage 1: 6 attempts, firstChunkMs largest 38185, firstAnswerMs 81381 (one answer), thoughts 75, five none. Stage 2 INCOMPLETE: 12 attempts, firstChunkMs largest 28148, firstAnswerMs 192639 (one answer), thoughts 266, eleven none, one stream idle. Evidence: onbox-batch-3-results/E110/.

`gemma-4-31b-it` stage 2 (2026-12-11, 19,911-character chapter, defaults) — Result: the run completed (362 sentences). Stage 1: 1 request, firstChunkMs 8729, firstAnswerMs 80609, 108 thought parts. Stage 2: 18 stream-timing lines; firstChunkMs n=16, largest 44339, median 21169.5; firstAnswerMs n=15, largest 272865, median 139172; largest thoughtPartsBeforeAnswer 1186; three firstAnswerMs=none (a 429 attempt, a 503, one stream idle); one `stream idle 45000ms` retry; no thinking-window analyzer-timeout (Gemma is outside the thinking-model rule). Evidence: onbox-2026-12-11/GEMINI-ROWS.md, E110-server.log.txt.

Recommendation (keep / lower to … / raise to …, at most 290000): keep (120000). Run 2026-11-29, claude lane (#4933), 4b2b3de8. The 2026-12-11 Gemma stage-2 measurement does not change it.

Run by / date / SHA: claude lane (#4705) / 2026-11-26 / see commit `docs(docs): on-box B107 result (#4699)` claude lane / 2026-11-26 / main a3a0ff6e

---

## 2. Thinking-model output with Auto max output tokens, and Gemma's split — register row E111

**Hardware:** any machine with a Gemini API key; no GPU. **Quota:**
`gemini-3.6-flash` allows 20 requests a day, and this section runs one chapter
on it twice (Auto, then the 8192 baseline). Start on a fresh daily quota.

### Preconditions

- [ ] The same chapter as §1 (19,000–21,000 characters). Record its title,
      chapter id and exact character count.
- [ ] `ANALYZER_MAX_OUTPUT_TOKENS` is unset in `server/.env`, and Advanced
      Settings has no override for "Gemini max output tokens" (Auto).
- [ ] The app is started with `npm start`, so that `logs/server.log` is written.

### Procedure

1. Analyse the chapter with `gemini-3.6-flash` at Auto.
2. From `logs/server.log` and the Analysing view, record:
   - the `firstChunkMs` and `firstAnswerMs` of each `[gemini] stream-timing` line;
   - whether the chunk heartbeat moved while the model was thinking;
   - every `[gemini] stream idle` line;
   - every `output truncated` line;
   - any `analyzer-reasoning-overflow` failure (it stops the run) and any
     `analyzer-timeout`;
   - the number of Gemini requests the chapter took (AI Studio's RPD counter
     before and after).
3. Set Advanced Settings → "Gemini max output tokens" to `8192`, re-run the
   same chapter, and record the same fields.
4. **Gemma split.** Select `gemma-4-31b-it` for both phases, set its reasoning
   level to **`off`** (`analyzerReasoningByEngine.gemini["gemma-4-31b-it"] =
   "off"`, or Advanced settings → Analyzer request controls), set "Gemini max
   output tokens" to `64`, and analyse the same chapter. A 64-token cap is far
   below any chapter's reply, so Gemma must stop at `MAX_TOKENS`. At Gemma's
   default (reasoning on), an `analyzer-reasoning-overflow` after a `bytes=0`
   truncation is the by-design outcome (#4723). Record:
   - the `thoughtPartsBeforeAnswer` of each `[gemini] stream-timing` line;
   - every `[gemini] output truncated reason=MAX_TOKENS bytes=0` line;
   - whether a `section N/M` re-split log line follows each of them;
   - any `analyzer-reasoning-overflow` failure;
   - whether the chapter completes. At a 64-token cap it may not; that is
     recorded, not judged.

   At reasoning `off` a `bytes=0` truncation is not required (#4851): at `off`
   Gemma's 64-token truncations have carried answer text.
5. Clear the override (back to Auto), and set Gemma's reasoning level back to
   the model default.

### Pass

- Auto completes the chapter with no `analyzer-timeout` and no
  reasoning-overflow failure.
- Auto uses no more requests than the 8192 run.
- On `gemma-4-31b-it` with reasoning `off` at `64`, every `stream-timing` line
  whose `firstChunkMs` is not `none` shows `thoughtPartsBeforeAnswer=0`, any
  `bytes=0` truncation that appears is followed by a re-split, and no
  `analyzer-reasoning-overflow` failure occurs. At Gemma's default (reasoning
  on), an `analyzer-reasoning-overflow` after a `bytes=0` truncation is the
  by-design outcome (#4723).
- A truncation or overflow in the 8192 run is the baseline being recorded, not
  a failure of this row.

### Result

Auto — Result: NOT RUN — gemini-3.6-flash 503 UNAVAILABLE on 3 attempts (also 3.7-flash 503, 3.5-flash daily quota); chapter was 19,928 chars.

8192 baseline — Result: NOT RUN — same 503.

Auto (re-run) — Result: PASS (completion bullet only) — "Chapter One — The Knock", chapter 1, 19,928 chars, gemini-3.6-flash: 19 requests, 1,183 s, firstChunkMs/firstAnswerMs first 19621/19652, max 97488/105321; 192 heartbeat events, moving during thinking; no stream idle, truncation, retry, analyzer-timeout or reasoning overflow; 380 sentences, chapter flagged attribution-incomplete (the input repeats its own opening paragraphs). Evidence: onbox-gemini-rerun-results/E111/part2-*.

8192 baseline (re-run) — Result: NOT RUN on gemini-3.6-flash — first request 429, free-tier limit 20 requests a day, retry in 8h26m. Substitute gemini-3.7-flash (served as gemini-3.8-flash on the probe), PASS-on-substitute for recording the baseline only: 7 requests, firstChunkMs/firstAnswerMs first 31254/50605, max 31294/87628; 106 heartbeat events; 3 MAX_TOKENS truncations, 1 retry (503), 1 analyzer-timeout (thinking window, 120016 ms), no reasoning overflow; chapter not completed.

Auto uses no more requests than 8192 — Result: STILL OWED — 19 (3.6, completed) and 7 (substitute, stopped early) do not compare.

Gemma split — Result: FAIL — bytes=0 MAX_TOKENS reproduced twice at 64, but followed by analyzer-reasoning-overflow, no re-split (bug #4723).

Gemma split (reasoning off) — Result: FAIL — 19,928 chars at 64: both streams that answered showed thoughtPartsBeforeAnswer=1 (empty thought part, bug #4851); no bytes=0 truncation (two truncations, bytes=188 and 187, each followed by a smaller request; section 1/5 logged after the first); no analyzer-reasoning-overflow — NOT PROVEN (no empty truncation occurred; see #4851); chapter not completed (idle stream, then 503). Evidence: onbox-gemini-rerun-results/E111/.

Gemma split (reasoning off), re-run 2026-12-11 — Result: PASS on the criteria as amended (#4851). `analyzerReasoningByEngine.gemini["gemma-4-31b-it"]="off"`, cap 64, 19,911 chars: every answered stream thoughtPartsBeforeAnswer=0 (4 streams); four MAX_TOKENS truncations (bytes 187-188) all carried answer text, so no bytes=0 occurred and the re-split clause was not exercised; no analyzer-reasoning-overflow; chapter not completed (cast pass failed after 3 attempts, section too large), recorded not judged. Evidence: onbox-2026-12-11/GEMINI-ROWS.md, E111-gemma-off64-lines.txt.

Auto uses no more requests than 8192 (2026-12-11) — Result: STILL OWED — not run: gemini-3.6-flash allows 20 requests a day, the Auto run alone took 19 and that day's E114 runs had used 9.

Run by / date / SHA: claude lane (#4729, Gemma split only) / 2026-11-28 / main ddf1b3f0; claude lane (#4730, thinking-model runs) / 2026-11-28 / d1c89dca (main ddf1b3f0 plus docs); Claude Sonnet 5.5 (Gemma split re-run) / 2026-12-11 / main 2f696284

> **2026-11-28 — criterion amended (#4851, owner decision, second round):** an
> empty `thought: true` part no longer counts as reasoning evidence (fixed on
> main, PR #4996), and the
> at-least-one-`bytes=0` requirement is dropped at reasoning `off`: all three
> 64-token truncations captured at `off` on 2026-11-28 (two in the app, one
> direct) carried answer text (`onbox-gemini-rerun-results/E111/`). The Gemma
> `Result:` lines above were judged against the earlier criterion. Nothing was
> run for this note.
>
> **Row verdict: KEEP — still owed:** `thoughtPartsBeforeAnswer=0` at reasoning
> `off` on a real key with this fix, plus the other items register row E111
> lists as owed.

---

## 3. Capacity recalibration before any capacity default changes — register row B102

**Not a pass/fail acceptance of shipped behaviour.** Wave 2 kept every chunk
budget byte-identical (`server/src/analyzer/capacity-pinning.test.ts`). This
section records the measurement that must exist **before** anyone changes a
capacity default: `analyzer.ollama.numCtx`, the two
`analyzer.stage{1,2}.localInputFraction` knobs, or a clamp to `/api/show`'s
native context (spec §6, "After measurement").

**Hardware:** the 16 GB card, a real Ollama daemon, no TTS engine resident.

### Preconditions

- [ ] A large-context local model is pulled. Record its tag and its
      `/api/show` `model_info.*.context_length`.
- [ ] At least two short-context tags are pulled whose native context is below
      32768. Record each tag and value.
- [ ] *Ночной дозор* (Night Watch), or another book with chapters over 60,000
      characters.

### Procedure

1. **Baseline.** Analyse three large chapters at today's defaults (`num_ctx`
   32768, fractions 0.7 / 0.3). Record per chapter:
   - stage-1 and stage-2 section counts (the "section N/M" log lines);
   - the `output truncated` line count;
   - attribution quality (`scripts/measure-attribution.mjs`, as in register
     row E9, discharged 2026-12-12 and removed from the register).
2. **Large context.** Set `analyzer.ollama.numCtx` to the large model's served
   context — no higher than fits the card; record the value and `ollama ps`
   VRAM. Re-run the same three chapters and record the same figures.
3. **Short-context tags.** For each short-context tag, record `num_ctx` sent
   (32768) against its native context. Run one chapter and record its
   truncation count.
4. **Short-context tags after the #5801 clamp.** Re-run `gemma2:2b` (8192) and `phi3:3.8b-mini-4k` (4096) through a full-book analysis, and judge a LATE chapter (one analysed after the cast has grown to at least 40 characters), not only chapter 1: on a small window the running roster is trimmed to fit (and, for a series book, the characters carried over from earlier books share that budget), with the section held at its 2000-character floor, so a near-empty roster would pass on a build that truncates every late chapter or trims the roster to nothing. Record N, the running roster size at that chapter before any trim, `num_ctx` sent, the `/api/show` native context, the stage-1 section count, whether Ollama logs "truncating input prompt", the `output truncated` count, and whether the chapter completes. `gemma2:2b` passes with no "truncating input prompt" for a stage-1 section, no "token repeat limit reached", and the trim is OBSERVED. K and N are defined once, from the late chapter's own logged stage-1 prompt: N is the running roster size at that chapter before any trim, and K is the number of `"role"` entries that prompt carries (series-prior entries are counted apart, under `"fromBookTitles"`). The criterion is 0 < K < N; a build that sends all N, or trims to zero, fails. Record the `context-window-too-small` toast text separately and do not judge K or N by it: the toast describes the FIRST trimmed call, which on a series book is chapter 1, where it lists only the series entries (for example "7 of 40 characters from earlier books in the series") and no count of this book's characters. `phi3:3.8b-mini-4k` (4096, below the roughly 6.4k-token stage-1 prompt) is expected to run at the 2000-character floor, show and log the `context-window-too-small` warning toast (record its text), still be truncated by Ollama, and NOT be refused.

### Result

Baseline — Result: 2026-12-12, qwen3.5:4b (native 262144) at num_ctx 32768, 0.7 / 0.3, 5070 Ti 16 GB, chapters 1 / 2 / 7 (Night Watch, 112k / 80k / 89k chars; analysed as a full run with the other six chapters excluded because the book's cache was legacy). Stage-1 sections 5 / 4 / 8; stage-2 sections 13 / 11 / 16; `output truncated` 0 / 0 / 1 (total 1); coverage-check failures 20 / 32 / 5 (57); stage-2 wall-clock 77m / 89m / 18m. measure-attribution (3 chapters): share 32.2%, modelNarrator 315, demotedNarrator 0, unknownOriginNarrator 0, unattributedSpeech 58, orphanSpoken 8, splitSpeech 46, castCount 40. Wall-clock not single-tenant (see evidence). Detail: [onbox-2026-12-12/B102.md](onbox-2026-12-12/B102.md).

Large context — Result: PARTIAL (one chapter, not three). qwen3.5:4b at numCtx 131072 (native 262144), `ollama ps` 6.05 GB / 100% GPU / 131072 (3.82 GB at 32768), ch7 only: stage-1 sections 8 and stage-2 sections 16, both identical to baseline (the 24,000 / 9,000 char ceilings bind at both contexts); `output truncated` 1 (345 KB runaway, ~20 min) vs 1 (64 KB, 2m41s) at baseline; attribution narratorIdSpoken 37 vs 49, unattributedSpeech 1 vs 3, orphanSpoken 0 vs 1. Ch1 / ch2 and a different large model (qwen3.5:9b at 131072, predicted 10.1 GiB by Ollama) not run. Detail: [onbox-2026-12-12/B102.md](onbox-2026-12-12/B102.md).

Short-context tags — Result: num_ctx sent 32768 in every call; Ollama served the model's native window. gemma2:2b (native 8192, served 8192): `output truncated` 8 and 8 on two runs of ch2, Ollama "truncating input prompt" to 4099 tokens on every stage-1 section (prompts 8.3k-13.2k tokens), chapter failed with "token repeat limit reached". phi3:3.8b-mini-4k (native 4096, served 4096): `output truncated` 0, input prompts truncated to 2050 tokens (10.0k-16.8k), Phase 0 failed with the same abort. Detail: [onbox-2026-12-12/B102.md](onbox-2026-12-12/B102.md).

Short-context tags after the #5801 clamp — Result:

Run by / date / SHA: Claude Sonnet 5.5 / 2026-12-12 / d6e0dd2f

## 4. Ollama structured-output modes — register row B105 — removed from the register 2026-11-28 by owner ruling, #4883

Book: *The Coalfall Commission* chapter one (`server/src/__fixtures__/the-coalfall-commission.md`).

Prerequisites: a real Ollama daemon with `qwen3.5:4b` pulled; no TTS engine resident.

1. Default (`schema`): analyse chapter one. Note the validation retries (count `*.attempt1.raw.txt` files).
   Result: chapter validated first attempt, 0 retries (no `*.attempt1.raw.txt`), 6 characters; request `format` was the schema object. Evidence: onbox-batch-2-results/B105/.
2. Set `analyzer.ollama.structuredOutput` = `json`. Re-analyse chapter one. Confirm the inbox request had `format: "json"`. Note retries and outcome.
   Result: request body had `format:"json"` (seen on the wire via a logging proxy; the inbox file holds prompt text only); 0 retries, validated, 6 characters.
3. Set it to `off`. Re-analyse. Confirm the request had no `format` key. Note retries and outcome.
   Result: request body had no `format` key; 0 retries, validated, 5 characters.
4. Restore `schema`. Done: mode was set via server env only, nothing saved to restore.

Run by / date / SHA: claude lane (#4704) / 2026-11-26 / fb95fffe (base; evidence commit on chore/ops-onbox-batch-2).

## 5. Gemini `schema` mode — register row E112 (discharged 2026-11-28 (#4728), removed from the register)

Book: as §4. Prerequisites: a Gemini API key; no local analyzer needed.

1. Set `analyzer.gemini.structuredOutput` = `schema`. Analyse chapter one on `gemma-4-31b-it`. Record: HTTP 400 or accepted; the debug "schema adapter dropped" list; first-attempt conformance.
   Result: not observed — 503 UNAVAILABLE (high demand) on all 9 attempts over 3 runs (2026-11-26 18:41–18:46); no HTTP 400 seen; "schema adapter dropped" list logged and matches the `gemini / stage1Chapter` snapshot (6 minLength keys). Evidence: onbox-batch-2-results/E112/.
   Result (2026-11-28 re-run): accepted, no HTTP 400; dropped list = the 6 `gemini / stage1Chapter` snapshot keys exactly; first reply conformed (6 characters, 0 validation retries), on the third transport attempt after two 503s. Evidence: onbox-gemini-rerun-results/E112/.
2. Repeat on `gemini-3.5-flash-lite`.
   Result: accepted, no HTTP 400; dropped list = the 6 snapshot keys exactly; first attempt conformed (5 characters, 0 validation retries). Evidence: onbox-batch-2-results/E112/.
3. Restore `json`.

Run by / date / SHA: claude lane (#4701) / 2026-11-26 / 035ff80a (base; evidence commit on chore/ops-onbox-batch-2). Step 3: structuredOutput was set via server env only, nothing saved to restore.

Run by / date / SHA (step 1 re-run): claude lane (#4731) / 2026-11-28 / 68849e3a (docs-only over main ddf1b3f0; evidence commit on chore/ops-onbox-gemini-rerun). Step 3: server env only again, nothing saved to restore.

## 6. Live structured output — register row A113 (discharged 2026-12-29, removed from the register)

**Closed 2026-12-29 by owner decision; items 1 to 10 were not run as written.** The row gated Gemini `schema` as the default, which is not planned. The Test action was live-checked on several Gemini and Gemma models (§13, E114), and the llama-swap schema leg of the [#2366 run](2366-stage2-units-onbox-acceptance.md) had 0 fallbacks. **Not run:** Test on Ollama, on llama-swap with thinking on and off, and on a small-context endpoint.

Register rows: A113 (this PR; id minted from Group A's next-id marker); wave 3's last
PR extends it and adds the eviction and long-prefill rows. Prerequisites: the GPU box,
Ollama with `qwen3.5:4b`, a Gemini API key, llama-swap serving a Qwen3 model (thinking
switchable) with a per-model unload endpoint, and either a vLLM endpoint started with a
small `--max-model-len` or an OpenRouter key.

1. Advanced Settings → Analyzer rate limits. For each of `qwen3.5:4b`, one `gemma-*`,
   one `gemini-*`, and the llama-swap model (thinking on, then off): click **Test**, confirm
   the request count (2; 1 for a model whose configured mode is `off`), run. Then **Test**
   with "Test every structured-output mode" (3: the off-mode control, `schema`, `json`).
   Result: not run (see above).
2. For each `schema` outcome, send one request by hand in `schema` mode and note whether the
   reply contains `cw_probe_marker`. `enforced` ⇔ present, `ignored` ⇔ absent.
   Result: not run (see above).
3. Thinking models: `gemini-3.6-flash` (default `json`) and the llama-swap Qwen3 model with
   thinking on each end with a saved record, not 502 `finish=length`. Note the
   `max_tokens` / `maxOutputTokens` every request carried; all requests of one test carry
   the same value. Result: not run (see above).
4. Small context: on the small-context vLLM endpoint (or an OpenRouter model whose output
   cap exceeds its remaining context), **Test every mode**. No mode is recorded `rejected`
   because of size; note any 502 "inconclusive" message verbatim. Result: not run (see above).
5. Failed test keeps the record: stop llama-swap, **Test** its model → the 502 says the
   control request failed; the Settings row still shows the earlier outcome. Result: not run (see above).
6. `GET /api/analyzer/models` → note each Gemini entry's `structuredOutput.dropped`.
   Result: not run (see above).
7. Change the llama-swap endpoint's base URL (e.g. `localhost` → `127.0.0.1`): the entry's
   `capability` is gone and the label no longer says "not enforced".
   Result: not run (see above).
7a. Re-pulled Ollama model: note the saved record's `digest` for `qwen3.5:4b`; pull a different
   build of the tag (new digest in `ollama list`); the catalog entry has no `capability`, and an
   analysis on it starts rather than refusing. Old digest ___ new digest ___ Result: not run (see above).

### Real chapters (added in W3d, extends A113)

8. Pick the llama-swap model as the per-run model; analyse one chapter with thinking on,
   then off (`chat_template_kwargs` / server config). Result: not run (see above).
9. Same chapter on `gemma-4-31b-it` and `gemini-3.6-flash` in `schema`, then `json`
   (Advanced → `analyzer.gemini.structuredOutput`). Compare attributions. Result: not run (see above).
10. For the thinking-on llama-swap model and `gemini-3.6-flash`: did any call end
    `analyzer-reasoning-overflow` in a mode the Test recorded `enforced`/`accepted`? Result: not run (see above).

Run by / date / SHA: not run; closed by owner decision, recorded by Claude, 2026-12-29.

## 7. Long silent prefill — register row A115

1. Endpoint on the slower card, context ≥ 64k; chapter whose stage-1 prompt > 64k tokens.
2. Time to first token: ___  Total: ___  Timeouts/retries/fallbacks in the log: ___
   Result:

Run by / date / SHA:

## 8. Fallback to a smaller context — register row A117

1. Endpoint (context ≥ 64k) primary, target `local` with `num_ctx` ≤ 16k; stop `llama-server` during phase 0.
   Per target chunk: `prompt_eval_count` ___ `eval_count` ___ `num_ctx` ___ `done_reason` ___ context shift or error ___
   Result: **FAIL (2026-12-11, Claude Sonnet, 2-card box)** — 7 of 39 target chunks ended `done_reason: length` with `prompt_eval_count + eval_count` == `num_ctx` 16384 and truncated JSON; the run ended `analyzer-truncated` ([#5625](https://github.com/dudarenok-maker/Castwright/issues/5625) B1; label and copy defect [#5626](https://github.com/dudarenok-maker/Castwright/issues/5626)). Evidence: `onbox-2026-12-11/A117.md`.
2. Ollama primary, llama.cpp target started with `-c 16384`; stop Ollama mid-run.
   Per request: `timings.prompt_n` ___ `timings.predicted_n` ___ context-shift or "exceeds the available context size" lines ___
   Result: **NARROW (2026-12-11, Claude Sonnet, 2-card box)** — the switch happened with no context-shift or "exceeds the available context size" line, every slot `truncated=0`, max `prompt_n + predicted_n` 14195 (under 16384); but 4 of 16 requests stopped at the app's own `max_tokens` with 2.2k to 5.7k tokens free ([#5625](https://github.com/dudarenok-maker/Castwright/issues/5625) B2), and the attribution was aborted at 6 of 13 sections, so completion is unproven. Evidence: `onbox-2026-12-11/A117.md`.
3. A chunk the target cannot take: input-too-large failure (or escalation-skip warning) logged, no request in the target's log. Result: **PASS (2026-12-11, Claude Sonnet, 2-card box)** — refused with the target-too-small sentence at `num_ctx` 16384 and 2048 with zero requests reaching Ollama; still refused at 32768, sent at 65536; the emotion pass does not split and the escalation skip-warning path was not exercised. Evidence: `onbox-2026-12-11/A117.md`.

A117 finding (2026-12-11, qwen3.5:4b at `num_ctx` 16384): 7 of 39 target chunks ended `done_reason: length` with `prompt_eval_count + eval_count` equal to `num_ctx`, and stage 2 ended `analyzer-truncated`. Expectation now: on a fallback target below 32768 tokens, stage 1 (cast detection), stage 2 and the other output-heavy passes cap each chunk at (context - 4000) / 4 x 2 characters, so a 16k target gets chunks of at most 6192 chars in every one of them and no `done_reason: length` at the sum equal to `num_ctx`, in a stage-1 chunk as well as a stage-2 one (A117's first truncation was a stage-1 chunk: 8395 prompt + 7989 output tokens). A stage-1 chunk the model still truncates is a failure of this expectation, not an accepted split-and-retry. The run may still be slow (more calls). A verbose or looping model may still truncate a later-pass chunk; record that, it is not a failure of the guard. A `length` ending in a stage-1 chunk is.

Run by / date / SHA:

## 9. Same-card eviction — register row A116

1. Idle, one served model: Qwen on the endpoint's card → one unload POST logged, Qwen loaded. Result: PASS (2026-12-04, single card) — `"swapa" no longer holds ma (HTTP 200)` once, load 200 in 10.0 s, no `loading anyway` line. Evidence: a138-a116-a136-onbox-2026-12-04.md.
2. Qwen on the other card → no unload POST. Result:
3. Mid-run, between two chunk calls (log shows a finished chunk, the next not yet sent): Qwen
   load on the endpoint's card → no unload POST; the next chunk call needs no model reload;
   Resume prompts. Timestamps of chunk end / Qwen request / next chunk start: ___ Result:
4. Two served models (phase 0 and phase 1 on different models of the endpoint), run finished →
   two unload POSTs, both models unloaded. Unload Qwen, load it again without analysing → no
   unload POST (the models left the served set). Result: PASS (2026-12-04) — two `no longer holds` lines (ma, mb), `/running` empty; the second load: 200 in 9.2 s, no unload POST, no line. Evidence: a138-a116-a136-onbox-2026-12-04.md.
5. Unload URL without `{model}` → the Settings warning shows; the save succeeds. Result:
6. Unload URL removed → NoCapacityError text names "Unload URL" and the endpoint. Result: PASS WITH A NOTE (2026-12-04) — the load succeeded (200 in 9.3 s) with no unload POST and one `loading anyway, as before` line whose parenthetical names the endpoint and says it has no Unload URL (not a NoCapacityError). Evidence: a138-a116-a136-onbox-2026-12-04.md.
7. Run starts during a blocking unload POST (time the Qwen load so the next chunk call begins
   while the POST is out): chapter continues, one model reload, admission retries, and exactly
   one "busy; not unloading" line for that admission. Timestamps: ___ Result:
8. Restart with the endpoint still holding a model, no analysis yet, then load Qwen on its card:
   no unload POST, and the failure names the endpoint and "since Castwright started". Result: PASS WITH A NOTE (2026-12-04) — no unload POST; the load succeeded (200 in 12.7 s) with one `loading anyway` line naming the endpoint and saying Castwright has no model on record (none has run since Castwright started); not a failure. Evidence: a138-a116-a136-onbox-2026-12-04.md.
9. Unload URL points at a server that never answers (or answers past 10 s), two served models:
   load Qwen on its card and let the admission poll several times before giving up. Exactly ONE
   unload POST per model across the whole admission (two), the lever's share of the wait near
   2 × 10 s (Σ served models × 10 s), not `maxAttempts` × 10 s, and the failure says every unload
   request to that endpoint failed. Then render a chapter on that card: number of denied synth
   ops ___, time lost ___ (each denied synthesize call repays the bound). Result: PASS WITH A NOTE (2026-12-04) — one attempt per model (10 s each, phase 20 s), load 200 in 29.5 s, the line says every unload request failed; the render behind it logged one phase and one `loading anyway` line (wall 663.4 s on an overloaded card, no baseline). A cold Coqui load behind it took the older own-short path (47.3 s) and did not exercise this. Evidence: a138-a116-a136-onbox-2026-12-04.md.
10. Two endpoints on one card, analysis running on B only: Qwen load → A unloaded at once, one
    "busy; not unloading" line for B. B's run ends while the admission polls → B unloaded within
    the same admission; or, if it gave up first, the failure names B as busy for the whole wait.
    Timestamps of A's POST / B's run end / B's POST: ___ Result: PARTLY RUN (2026-12-04) — A unloaded at once (17:07:03.129), B `busy; not unloading` (17:07:03.130), no further line; B's run ending during the admission was not run. Evidence: a138-a116-a136-onbox-2026-12-04.md.
11. Compound case (#5026): the never-answering Unload URL with two served models, plus another
    program reloading an Ollama model on the same card each time it is evicted, logging a timestamp
    per reload (Castwright logs no line for its own Ollama eviction; on a 2-card boot
    `analyzer.ollama.expectedDevice` must be that card's `nvidia-smi` index, and no analysis job may
    be running). Render a Kokoro or Coqui chapter (per-sentence `/synthesize`; a Qwen render runs
    the outside-usage phase once per chapter, so it cannot show this) that runs for at least about 280 s of wall time, with the outside reloader active throughout (a long Coqui chapter, or several Kokoro chapters rendered back to back; the playing time of the audio does not count)
    on that card. From `logs/server.err.log` count the
    `unload request … failed` lines per model (the line names only the endpoint; take the model from
    the hanging server's own record of request bodies) and add up the total phase time. Expect
    at most 5 failed requests per model over 10 minutes, with growing gaps (about 54 s, 86 s,
    150 s (at least about 130 s), ... and never under the pause of 30 s, 60 s, 120 s, ... up to 10 minutes; a request goes
    out only in a phase after its pause ends, so a gap can run longer), against about 12 per model
    at roughly 50 s spacing on `main` (#5026), while the Ollama eviction keeps happening about once
    per 30 s. A render that ran under about 280 s of wall time with fewer than 3 failed requests per model is too short to tell this build from `main` (which fails at about 10 s, 63 s, 116 s, 169 s, 222 s and 275 s): run it again for longer. At 280 s or more, fewer than 3 failed requests per model means the requests are not being sent (for example the endpoint was skipped: check its GPU binding and settings) or the build is wrong. That is a setup problem or a failure, not a reason to run longer; record it. A `loading anyway, as before` line from a phase that skipped both models (for example one
    whose re-check after the Ollama eviction was refused) names the endpoint with "its unload
    requests failed recently, so Castwright did not send them again this time"; if the render prints
    no such line, record that. Failed lines per model: ___ Gaps: ___ Wall time: ___ Total phase time: ___
    Ollama reload timestamps: ___ Result:

Run by / date / SHA:

## 10. Persona generation on a same-card endpoint — register row A109

**Hardware:** a single 8 GB card, a real OpenAI-compatible server (llama.cpp/llama-swap or
LM Studio) holding a model on that same card (the endpoint's `gpu` = the card Qwen targets),
Qwen VoiceDesign. Two books whose characters have no voice description (a fresh import each;
steps 1-2 design every character of the first, and step 3 needs a second one that is still
undesigned), and a third book with a chapter you can render.

**Preconditions.** Advanced Settings → Persona generation engine MUST be set to the endpoint's
model (`openai:<endpointId>::<model>`). The default is `gemini`; left alone, the run never
touches the endpoint and proves nothing. Follow the endpoint's server log.

1. No render streaming, and VoiceDesign NOT resident at the start (idle past `QWEN_DESIGN_IDLE_TTL`,
   default 120 s, so there is a load line to order against). Start Design full cast. The
   endpoint's server log shows the persona requests arriving before VoiceDesign loads. First persona request at ___, VoiceDesign load at ___.
   Result:
2. W3d's eviction unloads the endpoint's model before VoiceDesign loads, and VoiceDesign loads and
   designs without an OOM. Unload line at ___, VoiceDesign load at ___. Result:
3. With a chapter render streaming on that card, open the SECOND undesigned book (not the one
   steps 1-2 designed: Design full cast is disabled there, and a book whose characters have a
   voice description never prompts) and start Design full cast. "Pause audio generation
   to design voices?" shows. Choose **Pause and design**: the render's abort is acknowledged
   before the first persona request (the pause route aborts and answers at once; the design
   starts only after that answer). It does not wait for an in-flight sidecar synth, so record
   whether the last synth's tail overlapped the first persona requests, and whether that caused
   an OOM. Pause acknowledged at ___ (the browser devtools Network panel: the response to
   `POST /api/books/<bookId>/generation/pause` and to `POST /api/queue/pause`; the server logs
   nothing for the pause route), last synth ended at ___, first persona request at ___.
   Overlap: yes / no. OOM: yes / no. Result:
4. The reverse order is also safe: with VoiceDesign resident on that card, run an analysis
   against the same-card endpoint. It does not OOM and does not silently fall back to another
   engine. Result:
5. After both complete (the design and the reverse-order analysis in step 4), a chapter render
   on that card succeeds. Result:

Run by / date / SHA:

## 11. Endpoint reasoning styles on llama-swap — register row A118 (discharged 2026-12-11 and removed from the register)

**Hardware:** the GPU box with llama-swap serving a Qwen3.6 model. Follow the endpoint's server log.

### Preconditions

- An OpenAI-compatible endpoint on that llama-swap, saved twice (or edited between runs): once with
  reasoning control `reasoning_effort`, once with `chat_template_kwargs.enable_thinking`.
- A chapter to analyse, and a Test available on the endpoint.

### Procedure

1. `reasoning_effort` endpoint: set Reasoning to `none` and analyse the chapter. Watch for
   `reasoning_content` deltas (`reasoningSeen`, or the route heartbeat continuing before any answer text).
   Repeat at `high`.
2. `enable_thinking` endpoint: repeat step 1 at `off` and at `on`.
3. At `on`, run the Test. Its schema step sends a bounded schema (every array `maxItems: 1`) with
   `cw_probe_marker` as its first key, so expect a recorded verdict in bounded time. `enforced` means
   the server honours a bounded schema, not a production-size unbounded one. Record the
   structured-output probe verdict (`enforced` or `ignored`) and whether the run label shows
   "schema (not enforced)". If it ends inconclusive, record the finish and elapsed time and the server
   log line; a `finish=length` would be a string loop the bound does not cover.

### Pass

- At `none` (and `off`) no reasoning deltas stream; at `high` (and `on`) they do.
- The run label shows "schema (not enforced)" only for a level whose probe was recorded `ignored`.
- At `on` the Test reports success with a recorded `enforced` or `ignored` verdict (not a 502). A
  recorded verdict already proves the schema request ended `stop`, since the Test records nothing
  else. To see the finish itself, read `finish_reason: stop` in the logging proxy's request log.

`reasoning_effort` `none` / `high`: deltas 0, 0, 0 / 4892, 2626, 318, 245 Result: PASS

`enable_thinking` `off` / `on`: deltas 0, 0, 0 / 4137, 4474, 1882 Result: PASS

Before #5048's probe change: Probe at `on`: no verdict in 2 real Tests (both inconclusive) label: "schema (not enforced)" seen only for an `ignored` record made with a stand-in server Result: FAIL (#5048). Evidence: onbox-batch-3-results/A118/.

Run by / date / SHA: claude lane (#4942) / 2026-12-04 / 95b175f9

Probe at `on` (bounded probe, after #5048): verdict `enforced` finish `stop` elapsed 8.3 s (437 tokens, `cw_probe_marker` first, finite JSON; the whole Test returned 200 in 25.2 s with the cold load, inside the 1,800 s ceiling) label "schema" (read from the catalog API's label text; at `off` the Test returned 200 in 9.1 s, recorded `enforced`, and streamed 0 reasoning deltas against 217 at `on`). The `ignored` side, "schema (not enforced)", was re-confirmed with the proxy stripping `response_format`, a stand-in because real llama-swap enforces the schema. Result: PASS (label read via the API, not a UI screenshot). Evidence: `onbox-2026-12-11/A118.md`.

Run by / date / SHA: Claude on-box run / 2026-12-11 / 2f696284

## 12. Ollama reasoning levels and Test attribution — register row B107 (discharged 2026-11-26 (#4699), removed from the register)

**Hardware:** local Ollama only; one thinking tag (for example `qwen3.5:4b`) and one non-thinking tag.

### Preconditions

- Both tags pulled. A chapter to analyse.

### Procedure

1. Non-thinking tag: Test with scope `all`. Record each level's verdict.
2. Thinking tag: Test with scope `all`. Open Advanced settings → Analyzer request controls and check
   both models' rows.
3. Set a level the Test recorded `rejected` and start an analysis. Record when it fails and the copy.
4. A2: after step 2, re-pull the same tag so its build changes (`ollama pull <tag>`; `ollama list` shows
   a new digest). Test with scope `configured` and read the stored record.

### Pass

- Non-thinking tag: `on`, `low`, `medium` and `high` `rejected`; `off` and `model-default` `accepted`.
- Thinking tag: `low` `accepted`, and `low` is offered in that model's row and not in the other's.
- The `rejected` level fails the run before the first chapter, naming the level and the date of the
  Test that recorded it.
- After the re-pull, the record keeps only the verdict this Test probed.

Non-thinking verdicts: llama3.1:8b — on/low/medium/high rejected, off/model-default accepted. Result: PASS

Thinking-tag verdicts and rows: qwen3.5:4b — low accepted; offered in its row, not in llama3.1:8b's. Result: PASS

Refusal copy: level `on`: "Model llama3.1:8b rejected reasoning=on when it was last tested (2026-11-26T10:15:25.431Z)…", before chapter 1. Result: PASS

A2 record after re-pull: tag re-created (new digest) not re-pulled; stored reasoning is only {off: accepted}. Result: PASS

Run by / date / SHA:

## 13. Gemini reasoning levels — register row E114

**Hardware:** any machine with a Gemini API key; no GPU. **Quota:** `gemini-3.6-flash` allows 20 requests
a day, and §1 and §2 also use it; run this on a different day.

### Preconditions

- A Gemini API key. A chapter long enough to exhaust the output cap (for G1) and an ordinary stage-2 chapter.

### Procedure

1. Test with scope `all` on `gemini-3.6-flash`, `gemini-3.8-flash` and `gemma-4-31b-it`.
2. Analyse a stage-2 chapter on `gemini-3.6-flash` at `model-default`, then at `high`. Record
   `thoughtsTokenCount` for each.
3. Analyse on `gemma-4-31b-it` at `off`, then at `on`. Record thought tokens, and whether the `on` step
   of the Test was `accepted` (A8: whether `thinkingLevel: HIGH` takes `includeThoughts`).
4. G1: on the long chapter, run Gemma at `on` and at its default level; record each outcome.
5. Stale `minimal`: with no analysis running, hand-set `minimal` for `gemini-3.8-flash` in `user-settings.json`,
   then reload the app. Do not Save from the reasoning card before reloading: the settings slice is fetched only
   once at boot, so it would send the stale whole map and overwrite the hand edit. Start an analysis and record
   the refusal copy and the Advanced settings row. Restore the saved level, then reload again.

### Pass

- Every offered level `accepted` (a `length` stop on a level step still counts). The `gemini-3.8-flash`
  result lists `model-default`, `low`, `medium` and `high` with no `minimal` step, and its Advanced
  settings reasoning row does not offer `minimal`.
- With `minimal` hand-set for `gemini-3.8-flash` in `user-settings.json` and the app reloaded, starting an
  analysis is refused before it starts ("is not offered for this model"), and the row shows `minimal` selected
  so it can be changed.
- `high` reports a larger `thoughtsTokenCount` than `model-default`; Gemma `on` differs from `off`.
- Gemma `on` with an empty `MAX_TOKENS` answer fails as `analyzer-reasoning-overflow`; at its default
  level the chunk splits and recovers (#528).
- If the Gemma `on` step is `rejected`, record it: the `on` fragment must drop `includeThoughts`, a
  decision to reopen.

Test verdicts: 3.6-flash all five levels accepted; 3.8-flash and gemma-4-31b-it NOT RUN (API 503 / thinking-window stop, 5 attempts each). Result: partial
Result (2026-11-28 re-run): gemma-4-31b-it `model-default`, `off`, `on` all accepted (PASS); 3.8-flash nothing recorded (its four level requests returned 200, then the schema check hit the daily quota); 3.8-flash Advanced row offers no `minimal`. Result: partial

Thought tokens (`model-default` / `high`; Gemma `off` / `on`): not measured (3.6-flash chapter run gave no answer inside 120 s). Result: NOT RUN
Result (2026-11-28 re-run): Gemma `off` no `thoughtsTokenCount` / `on` 3169 on the same stage-1 request (PASS); 3.6-flash not measured (daily quota). Result: partial

A8, Gemma `on` step: no verdict (503 inconclusive). Result: STILL OWED
Result (2026-11-28 re-run): `on` accepted (`thinkingLevel: HIGH` with `includeThoughts`, HTTP 200). Result: PASS

G1, `on` vs default: not attempted (Gemma 503). Result: NOT RUN
Result (2026-11-28 re-run, `config.maxOutputTokens=1200` on both legs, 31,140-byte chapter): `on` empty `MAX_TOKENS` → `analyzer-reasoning-overflow`, run stopped (PASS); default level also → `analyzer-reasoning-overflow`, no split, 2 of 2 (FAIL against this section; owner decision owed in #4851). Result: on PASS, default FAIL

Stale `minimal` refusal and row: refusal PASS (analyzer-request-rejected, when=before-start); row display not opened in a browser. Result: partial
Result (2026-11-28 re-run, row display only): the row shows `minimal` selected beside the offered levels; refusal not re-run. Result: PASS

Run by / date / SHA: claude lane (#4702) / 2026-11-26 / main 035ff80a; evidence docs/testing/onbox-batch-2-results/E114/

Result (2026-12-11): Test on gemini-3.8-flash, scope all: control ok; model-default, low, medium, high all accepted, no minimal key; schema enforced, json and off accepted; catalog offeredReasoningLevels exactly those four. Result: PASS

Result (2026-12-11): thought tokens on gemini-3.6-flash, one 3,157-character chapter twice (sized for the 20-a-day quota): model-default stage 1 thoughtsTokenCount 3066, stage 2 11129; high stage 1 5393, stage 2 26259. Result: PASS (high is larger on both stages)

Result (2026-12-11): G1, default level, 31,010-character chapter, maxOutputTokens=1200: MAX_TOKENS bytes=0, 51 thought parts, thoughtsTokenCount 1197, analyzer-reasoning-overflow, no re-split (1 of 1). Result: default FAIL against this section (the by-design outcome of #4723; owner decision on wording owed in #4851)

Run by / date / SHA (re-run): claude lane (#4732) / 2026-11-28 / 2d6dcd62 (docs-only over main ddf1b3f0; evidence commit on chore/ops-onbox-gemini-rerun); evidence docs/testing/onbox-gemini-rerun-results/E114/. Step 5: an isolated settings file was used and restored. Run 2026-12-11: Claude Sonnet 5.5 / main 2f696284; evidence docs/testing/onbox-2026-12-11/GEMINI-ROWS.md.

## 14. Custom payload on real servers — register row A119 (discharged 2026-12-04 (#4926), removed from the register)

**Hardware:** the GPU box with llama-swap and Ollama; one thinking model on an endpoint. Follow the
endpoint's request log and `logs/server.log`.

### Preconditions

- An OpenAI-compatible endpoint on llama-swap, and a local Ollama model. A chapter to analyse.
- A thinking model on the endpoint (for the overflow check in step 5).

### Procedure

1. Endpoint with Custom parameters `{"top_k": 20, "min_p": 0.05, "presence_penalty": 1.5}`: analyse a
   chapter. Read llama-swap's request log for those fields. Note the run label.
2. Ollama with `{"options": {"min_p": 0.05}}` in its custom payload: analyse a chapter.
3. Redaction: save `{"grammar_note": "castwright-onbox-probe-value"}` on a server that rejects unknown
   fields, or `{"options": {"num_keep": "castwright-onbox-probe-value"}}` on Ollama, and analyse. Read the
   failure on screen and in `logs/server.log`.
4. Endpoint Max output tokens: with a custom output cap in the payload, check the field is read-only with
   the note "Ignored while custom parameters set the output cap." and keeps its stored value.
5. 5b-D1 / 5b-D2 / 5b-D3: set the thinking-model endpoint's custom parameters to `{"max_tokens": 64}` and
   analyse. It overflows (`analyzer-reasoning-overflow`). Read the remediation and the fix list. Then set
   `{"max_tokens": null}` and repeat.

### Pass

- Step 1 and step 2 complete a chapter; llama-swap's log shows the three fields. The run label reads
  "+ custom params".
- Step 3 fails with `[redacted]` in place of the value, on screen and in `logs/server.log`; the value
  appears in neither.
- Step 4: Max output tokens is read-only with that note, and its stored value is unchanged.
- Step 5, `{"max_tokens": 64}`: the failure is `analyzer-reasoning-overflow`; its remediation names
  `max_tokens` ("Raise the custom parameter …"); its fixes include that payload fix and
  `Read: Custom payload`, and offer no `Lower <name>'s max output tokens`. With `{"max_tokens": null}` the
  wording is "Set a value for the custom parameter …".

Fields in the request log (step 1): top_k 20, min_p 0.05, presence_penalty 1.5 label: "+ custom params" Result: PASS

Ollama payload chapter: completed, each request carried min_p 0.05 Result: PASS

Redaction, screen / `server.log`: [redacted] / [redacted], raw value 0 hits Result: PASS (rejection produced by llama-server with a scratch chat template)

Max output tokens read-only and note: read-only, "Ignored while custom parameters set the output cap.", stored 8192 kept Result: PASS

Overflow wording and fixes, `max_tokens` 64 / null: "Raise the custom parameter" / "Set a value for"; Read: Custom payload offered, no Lower max output tokens Result: PASS. Evidence: onbox-batch-3-results/A119/.

Run by / date / SHA: claude lane (#4943) / 2026-12-04 / 0a0d8dcd

## 15. Gemini config payload — register row E115 (discharged 2026-11-28 (#4738), removed from the register)

**Hardware:** any machine with a Gemini API key; no GPU.

### Preconditions

- A Gemini API key. A chapter to analyse. The Gemini payload editor is always shown in Advanced settings,
  with or without a key.

### Procedure

1. Set the Gemini payload to `{"config": {"topK": 40}}` and analyse a chapter.
2. Set `{"config": {"maxOutputTokens": 2048}}` and read the run label.
3. Set `{"config": {"safetySettings": [{"category": "castwright-onbox-probe-value", "threshold": "BLOCK_NONE"}]}}`
   (a value Gemini rejects) and analyse. Read the failure on screen and in `logs/server.log`.
4. Try to save `{"config": {"httpOptions": {"baseUrl": "http://127.0.0.1:1"}}}`.

### Pass

- Step 1 completes a chapter.
- Step 2: the label reads "max output set by custom params".
- Step 3 returns `analyzer-request-rejected`, with the value redacted on screen and in `logs/server.log`.
- Step 4 is refused on save, naming `config.httpOptions`.

topK chapter: 3 chapters, 14 characters, no error Result: PASS

Label with `maxOutputTokens`: "+ custom params", "max output set by custom params" Result: PASS

Rejected safetySettings, screen / `server.log`: value [redacted], code analyzer-request-rejected / value [redacted], 0 probe-value hits Result: PASS (2026-11-28, #4738; the 2026-11-26 run was FAIL with code unknown, #4718)

`httpOptions` refusal: 400 naming config.httpOptions Result: PASS

Run by / date / SHA: claude / 2026-11-26 / 035ff80a (main); rejected-value step re-run by claude / 2026-11-28 / f36e7873 (fix/server-4718-gemini-400-classify)
