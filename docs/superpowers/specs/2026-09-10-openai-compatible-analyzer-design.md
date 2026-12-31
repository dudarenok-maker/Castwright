---
status: draft
issue: 3084
date: 2026-09-10
---

# OpenAI-compatible analyzer endpoints, and request controls for every analyzer engine

**Issue:** #3084 (reporter feature request). **Prerequisite bugs found during this design:** #3139, #3141.
**Decisions:** made one area at a time with the repo owner on 2026-09-10, then revised three times, each after an adversarial assumption check:
- in-session, 2026-09-10;
- by an independent reviewer, 2026-09-11;
- by a third independent reviewer, 2026-09-11.

It was then corrected with facts verified while writing the implementation plan (2026-09-11; see "Verified during planning"). No decision changed.

On 2026-09-13 the owner reviewed the spec and plan and settled seven comments (F1–F7):
- decision 4's fallback becomes a target chosen in Advanced Settings, or off (§4);
- decision 8 drops the Gemini 2.5 thinking-budget control (§8);
- the Gemini thinking window (§7) and the reasoning-overflow stop (§7) are approved;
- malformed endpoint entries are validated on save, and every drop is visible (§9);
- every chunk-size input stays user-editable before acceptance (§6);
- endpoints get a dedicated wiki page (Documentation).

The plan records them as P30–P34 and in its updated P5, P9, P10, P20, P25 and P27.

Each decision is recorded with its rationale.

## Problem

The #3084 reporter asks for five things: (1) an OpenAI-compatible endpoint (base URL, API key, model) for script generation, (2) chunk-size control, (3) max-tokens control, (4) reasoning-effort control, and (5) a custom JSON payload merged into the request. Their setup is Windows 10 with 2× GTX 1060 6 GB and a GTX 1050 Ti 4 GB, on v1.14.0.

**The reporter's stall.** A Gemini chapter "buffered" for 30 minutes. Their follow-up on #3084 (2026-09-10) adds:
- the model was `gemini-3.6-flash`, a thinking model with built-in limits of 5 RPM / 20 RPD (`server/src/analyzer/rate-limit.ts:42`);
- the chapter was 20,000 characters;
- no settings were changed;
- it reproduces: the run buffers "on detected characters indefinitely".

The attached `server.log` shows no analysis request at all: no `[analysis]` milestone and no `[gemini] stream idle` retry line (`gemini.ts:590`). The screenshot shows the view still Idle with **Start analysis** visible, while phase 0 renders a spinner and a "streaming" chip, because `derivePhaseState` marked phase 0 active before any start. That UI defect was handed off as its own bug, separately from this design, and is fixed on `main`: `derivePhaseState` now takes a `started` flag and yields `pending` for a never-started run (`src/lib/analysis-phase-state.ts:16-23`).

What the code does today:

- **Exactly two analyzer engines, hard-coded as a pair.**
  - `local` goes to Ollama's native `/api/chat` (`server/src/analyzer/ollama.ts:694`).
  - `gemini` goes through `@google/genai` (`server/src/analyzer/gemini.ts:725`).
  - The union `'local' | 'gemini'` is spelled out literally in dozens of places, some of them TTS uses of the same words. It is fixed in:
    - `analysisEngine`'s enum (`openapi.yaml:4682`, `:4916`; `server/src/workspace/user-settings.ts:174`);
    - `ModelOption.engine` (`src/lib/models.ts:17`);
    - run snapshots (`server/src/store/analysis-state.ts:52`, `server/src/workspace/active-analyses.ts:47`);
    - `getResolvedAnalysisEngine`, which coerces anything that isn't `gemini` to `local` (`user-settings.ts:1009-1011`);
    - persona generation's engine enum (`server/src/config/registry.ts:1171-1181`).
- **Two separate stage runners.** `OllamaAnalyzer` and `GeminiAnalyzer` each implement prompt building, `parseAndValidate` and a validation retry (`ollama.ts` ~470-614; `gemini.ts:441-521`). They differ in their retry policy:
  - **On invalid JSON:** Ollama drops the assistant turn and raises the temperature (`ollama.ts:560-572`). Gemini replays the model turn at the same temperature (`gemini.ts:484-493`).
  - **Forensics:** Ollama writes `rawAttemptPath` files (`ollama.ts:540`, `:594`); Gemini does not.
  - **Escalation:** Gemini returns `null` for every error except an abort, `DailyQuotaExhaustedError` included (`gemini.ts:403-439`); Ollama rethrows abort and unreachable errors (`ollama.ts:456-457`).

  Persona generation adds two more direct LLM calls: `generatePersonaViaOllama` (`ollama.ts:939`) and a Gemini `generateContent` call (`server/src/analyzer/voice-style.ts:198-220`).
- **The engine is inferred from the model id's shape.** `:` means Ollama; anything else means Gemini.
  - **Explicit inference:** duplicated on the server (`server/src/analyzer/index.ts:194`) and the frontend (`src/lib/models.ts:109`, used at `:121`, `:128`).
  - **Implicit reuses:**
    - `getResolvedOllamaModel` (`config/ollama-resolved.ts:35-39`), which persona generation inherits (`voice-style.ts:68-71`);
    - `ollama-health.ts:199,205,218`;
    - `setup-diagnosis.ts:300,302`;
    - `model-vram-stats.ts:34,179`;
    - `analyzer-eval-stats.ts:55`;
    - `models-inventory.ts:131`.
- **Structured output differs by engine.**
  - **Ollama** sends the per-stage Zod schema as `format` (`ollama.ts:505`, `:644`).
  - **Gemini** sends only `responseMimeType: 'application/json'` (`gemini.ts:729`); its runner ignores the grammar schema (`_grammarSchema`, `gemini.ts:446`).
  - **Unsupported keywords:** the generated schemas contain `$schema`, `minLength` and `exclusiveMinimum`, none of which are in Gemini's supported `responseJsonSchema` subset (`server/node_modules/@google/genai/dist/genai.d.ts:5651-5666`).
  - **Parsing:** `parseAndValidate` (`gemini.ts:1006-1053`) strips code fences and trailing prose. A leading `<think>` block defeats it, because `trimTrailingProse` slices from index 0 (`gemini.ts:1220-1255`).
- **HTTP errors carry no structure.** A non-OK Ollama response is thrown as a plain `Error` with the status only in its message text (`ollama.ts:714-716`). The taxonomy maps a typed 5xx to `analyzer-unreachable` (`failure-taxonomy.ts:562-563`), and the plan-29 rule says reachable-but-misbehaving must not read as unreachable (`index.ts:250-255`).
- **Long local calls need a special HTTP client.** Ollama sends no response headers until the first generated token.
  - **Dispatcher:** `ANALYZER_DISPATCHER` (`ollama.ts:121-134`) disables undici's header and body timeouts. It keeps a 10 s connect timeout so a down daemon still fails fast into the fallback path.
  - **"Unreachable":** `UNREACHABLE_CODES` (`ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `ECONNRESET`, `UND_ERR_SOCKET`; `ollama.ts:148-154`), a bare `fetch failed`, or an abort before the first byte (`ollama.ts:1044-1061`).
- **Gemini's stream watchdog runs before the first chunk.** `STREAM_IDLE_TIMEOUT_MS = 45_000` (`gemini.ts:60`) is armed before the stream call (`gemini.ts:724`). An idle stream is retried within `MAX_TOTAL_MS` 90 s (`gemini.ts:541-542`), and each retry re-acquires the rate limiter.
- **Chunk budgets branch on the engine name.** Every resolver treats anything that isn't `local` as Gemini cloud.
  - **Local:** `resolveStage1ChunkCharBudget` and `resolveStage2ChunkCharBudget` derive from Ollama `num_ctx` × `analyzer.stage{1,2}.localInputFraction` (0.7 / 0.3) at a fixed 2 chars/token, with no reservation (`server/src/analyzer/stage1-chunk.ts:96-126`, `stage2-chunk.ts:59-82`). Local chapter-level passes reuse stage 1's budget (`server/src/analyzer/chapter-chunker.ts:136`).
  - **Cloud:** bodies are sized by `cloudBodyCharBudget` from `analyzer.gemini.maxInputTokensPerRequest` (default 12000; `server/src/analyzer/token-budget.ts:30-51`), using `charsPerTokenForText` (`token-budget.ts:10-28`) and fixed token reservations.
  - **Ceilings:** `analyzer.stage1.chunkCharBudget` 24000, `analyzer.stage2.chunkCharBudget` 9000 and `analyzer.gemini.outputHeavyChunkChars` 32000 (`registry.ts:83-131`).
- **Output caps are static per engine.**
  - **Ollama:** `num_predict` defaults to −1, unlimited (`registry.ts:41-47`).
  - **Gemini:** `maxOutputTokens` (`ANALYZER_MAX_OUTPUT_TOKENS`) defaults to 8192, within min 256 / max 32768 (`registry.ts:51-58`). On Gemini thinking models, thinking tokens count against that cap.
  - **Empty output at the cap:** an empty `MAX_TOKENS` response becomes `AnalyzerTruncatedError`, deliberately, as a size problem that splitting recovers, observed on `gemma-4-31b-it` (`gemini.ts:784-804`). Splitting goes up to depth 3 (`stage1-chunk.ts:156`, `stage2-chunk.ts:341`), and does not shrink reasoning.
- **Reasoning is controlled only on Ollama** (`think: false`, `ollama.ts:652`). **No custom request payload exists.**
- **GPU coordination keys on Ollama.**
  - **Forward guard:** reads `ui.selectedModel` (`src/hooks/use-local-analyzer-guard.tsx:64`, `:78`).
  - **Reverse guard:** reads `analysis.activeStream.engine`, captured when the stream starts (`src/hooks/use-reverse-local-analyzer-guard.tsx:34-36`).
  - **TTS capacity eviction:**
    - It is keyed by device (`${kind}:${index}`) and gated on Ollama's VRAM figure (`server/src/gpu/capacity-retry.ts:270-281`).
    - It is skipped while `isAnalysisInFlight()`, which counts only `acquireAnalyzerSlot` holders (`server/src/tts/sidecar.ts:193-194`, `analyzer-concurrency.ts:60-72`), and only Ollama acquires those (`ollama.ts:689`, `:980`).

Two defects in this area were split out as prerequisites. Both are now merged (#3141's fix, PR #3192, on 2026-09-13 at `80be2f1d`); their chains were:

- **#3139** — Advanced Settings rate-limit overrides are stored and shown, but `resolveLimits` (`rate-limit.ts:76-84`) reads only `process.env`. Children: #3147 → #3146 (adds `registry-knob-read.guard.test.ts`) → #3145.
- **#3141** — five analyzer-model overrides are never read. The analysing view's phase swap writes account settings, and falsely claims to apply "from the next chapter". Children: #3158 → #3157 → #3156 → #3155 → #3154 → #3153 → #3152, with rework #3167 and re-verify #3168.

## Goals

- Any number of **named OpenAI Chat Completions-compatible endpoints**: llama.cpp / llama-swap, LM Studio, vLLM, LiteLLM, OpenRouter and similar, usable side by side, including across analysis phases.
- Structured output, model catalogs, rate limits, chunk sizing, output caps, reasoning and custom parameters behave **consistently across Ollama, Gemini and every endpoint**, through **one stage runner**.
- Persona generation can use any engine or endpoint the analyzer can.
- Every behaviour that changes what the model receives is **explicit in Settings, with its impact stated**. Nothing is downgraded, and no label claims more than was observed.
- An endpoint is never offered for analysis before its sizing, GPU coordination and concurrency exist.

## Non-goals

- Bundling or managing llama.cpp or any other server. Serving is left to whatever tool the user runs.
- A true mid-run model swap for a live job (#3141 settled this as a pre-run pick).
- OpenAI `strict: true` structured outputs: `server/src/handoff/schemas.ts` relies on optional, nullable and union constructs.
- Learning rate limits from response headers.
- Environment-variable overrides for OpenAI-compatible endpoint settings. Endpoints are configured in Settings only.
- Unifying the two runners' retry policies or the two budget formula families. Both stay as they are today until measured.
- The analysing view's idle-state rendering bug (handed off separately).

## Decisions

| # | Area | Decision | Why |
|---|---|---|---|
| 1 | Stage runner & transports | **One stage runner** for every engine (prompt, schema, parse, validation retry, persistence, payload merge, reasoning mapping). Each engine is a **transport**: `OllamaTransport` (today's `chat()`), `GeminiTransport` (from `generateWithLimiter`/`generate`), `OpenAITransport`. Today's per-engine retry differences are kept as a **per-transport retry policy**, and each current failure-taxonomy outcome is kept. Both are pinned by characterisation tests written before extraction. | Every cross-engine rule is written and tested once, without changing either engine's behaviour. |
| 1b | Transport library | The **official `openai` npm SDK** (7.x, zero runtime dependencies), using undici's own `fetch`. | Offloads protocol code, mirroring the `@google/genai` precedent. |
| 1c | Long calls, aborts & fallback | **Client:** the SDK gets `fetch: undici.fetch` plus a long-call dispatcher from the same undici package (no header/body timeout, 10 s connect timeout), with SDK retries off. **Ceiling:** a per-endpoint absolute ceiling (default 30 min) is our own timer, started after limiter and semaphore acquisition. **Idle watchdog:** arms after the first delta. **Abort detection:** the SDK ends a stream **silently** on abort, so the transport never trusts a clean loop end; it checks its own signals. **Classification, in order:** (1) caller aborted → `AnalysisAbortedError`; (2) unreachable codes before response headers → unreachable, may fall back; (3) ceiling fired or `APIConnectionTimeoutError` → timeout; (4) a stream that ended without `finish_reason` → incomplete, retried like an idle stream. | Node's global fetch rejects an npm-undici `Agent`. The SDK's `timeout` stops at headers for streams, and its streaming iterator returns without throwing on abort (`openai` `core/streaming.ts:171-186`). |
| 2 | Structured output | Per engine/endpoint setting `schema` / `json` / `off`. **Defaults:** Ollama `schema` (today), Gemini `json` (today) until on-box measurement, endpoints `schema`. Repair and retry stay on in every mode. A **per-provider schema adapter** rewrites the schema into the provider's supported subset and records what it dropped. **The label states only what was observed:** "schema (partial)" when constraints were dropped, "schema (not enforced)" when the Test action saw the schema ignored. Our validator still enforces the full schema on every response. | llama.cpp has ignored `response_format` while the model is thinking and still returned 200 (ggml-org/llama.cpp#20345). That issue was closed with a fix (#20223), but later reports say it recurs on Qwen3.6 and gpt-oss, and #27279 (schema output stopping mid-object) is open, so enforcement cannot be assumed per model. |
| 2b | Test action | **Test once, never guess.** A **Test** action per model (endpoint, Gemini or Ollama) records what the model accepts and enforces. **Requests:** a control request first, then the configured structured-output mode and reasoning level; a mode or level is `rejected` only if the control request succeeded. **Schema check:** uses the largest real stage schema plus one required marker key with a single-value enum that the prompt never mentions, so it records `enforced` / `ignored` / `rejected`. **Scope and cost:** "Test all modes and levels" is optional, with its request count shown. Every request goes through the limiter; a local test goes through the forward GPU guard. **Record lifetime:** records are invalidated when the endpoint's base URL (or Ollama URL) changes. **At run time:** a mode or level recorded `rejected` refuses the run before it starts. **A 400 never triggers a downgrade or retry-without:** it fails as `analyzer-request-rejected`, with the provider's error and the settings that shape the request named. | A 400 has many causes, and an ignored field returns 200. Only a controlled probe with a control request can attribute either. |
| 2c | Live validation | The Test action, plus a real chapter, on `gemma-*`, `gemini-*` and a llama-swap endpoint with thinking on and off, recorded before defaults ship. | Owner rule. |
| 3 | Endpoints & model ids | **Named endpoints list** in user settings. Model ids are `openai:<endpointId>::<model>`, with `endpointId` matching `[a-z0-9-]+`. Gemini and Ollama ids are unchanged. Every site that sniffs `:` or coerces the engine to two values is updated. **Live catalogs for every engine and endpoint** via a cached `GET /api/analyzer/models`, with curated overlay, static fallback, and one `modelLabel(id)` resolver. | A local server and a cloud gateway coexist; new free Gemini models appear with no code change. |
| 3b | Endpoint context size | **Required when adding an endpoint.** It is prefilled only from fields that report the **served** context (vLLM `max_model_len`; llama.cpp `/v1/models` `meta.n_ctx`, the per-slot context; `context_length` from OpenRouter, or from llama-swap when its config declares one), never llama.cpp's training context (`meta.n_ctx_train`) or a gateway's catalogue limit (LiteLLM `max_input_tokens`). An on-demand **Detect** button reads llama.cpp `/props` `default_generation_settings.n_ctx`, or llama-swap `/props?model=<id>` with a warning that it may load the model. Nothing probes the endpoint automatically. | Training context overstates what a small card serves, which seeds the overflow this field exists to prevent; llama-swap's `/props` needs a model and may load it. |
| 3c | Endpoint API keys | Each key is stored **bound to its base URL's origin** and sent only when the origin still matches; changing the host requires re-entering the key. The unload URL must share the base URL's origin and is sent with the same key. | The SDK sends the key as a Bearer token to whatever base URL is saved, and the app is served over the LAN. |
| 4 | GPU & fallback | **Card picker:** per endpoint, `none` / `any` / a detected device (`cuda:N`). The default is `any` for a `localhost` / `127.0.0.1` / `::1` host, else `none`. Guards and eviction act only when TTS targets the same card; `any` counts as every card. **Source:** the endpoint's `gpu` and optional unload URL come from saved settings, not the catalog. **Unload URL:** may contain `{model}`, for per-model unload such as llama-swap's `/api/models/unload/{model}`. **Eviction gate:** it counts endpoint calls in flight. **Fallback:** only for "unreachable" (1c), one hop, to the target chosen in Advanced Settings (`analyzer.fallback.target`: `off`, `local`, `gemini` or an endpoint model; default `gemini`; §4). | Eviction is per card, and both this box and the reporter's have several. An all-models unload on a shared llama-swap would evict another card's model. Owner rule (2026-09-13): fallback is optional, and the user chooses where it goes. |
| 5 | Rate limits & concurrency | One model-keyed limiter for Gemini and every endpoint. Limits resolve **env (Gemini only, existing `GEMINI_{RPM,TPM,RPD}_<slug>`) → per-model Settings map → built-in table → engine default** (Gemini 5 rpm / 100k tpm / 50 rpd; endpoints unlimited). Per-endpoint concurrency (default 1). One shared retry helper; SDK retries off. | Live-listed models need editable limits without code. |
| 6 | Chunk sizing | **Capacity model for all engines, byte-identical today.** A capacity descriptor carries today's formula family: **context-governed** (Ollama's fraction × context at 2 chars/token) or **request-cap-governed** (Gemini's `cloudBodyCharBudget` with its reservations). Endpoints are context-governed, additionally capped by their optional max-input-per-request and TPM limit. Each pass keeps the resolver and ceiling it uses today. A pinning test locks today's budgets; defaults change only after on-box measurement. Every input to the effective chunk size stays user-editable, and no control waits on acceptance (§6). | Large-context local models make local defaults stale, but nothing changes before it is measured. |
| 7 | Max output tokens | **Setting:** per engine/endpoint, **Auto** or an integer; Auto is `0` in the existing integer knobs. **Gemini's default becomes Auto (model limit)**, and Gemini requests thought summaries so thinking streams as activity (§7); Ollama's −1 is already its Auto. **Clamp:** a manual value is clamped to the model's limit. **At the limit:** a `length` finish with answer text splits the chunk, as today. A `length` finish with no answer text **and evidence of reasoning** fails as `analyzer-reasoning-overflow` instead of splitting, which stops new spend and tells the user which settings to change (§7); without that evidence it splits, as today. | Thinking tokens count against Gemini's 8192 cap on the reporter's model, and splitting never shrinks reasoning. An empty non-thinking response (Gemma) is a size problem that splitting does fix. |
| 8 | Reasoning | **Levels per engine family and per endpoint control style,** so only choices that can take effect are offered. **Endpoint styles:** `reasoning_effort`, `enable_thinking` (llama.cpp `chat_template_kwargs`) or `not controllable`. **Gemini and Ollama:** levels follow the model family; Gemini 2.5 ids get `model default` only. **Defaults preserve today:** Ollama `off`, Gemini and endpoints `model default`. The Test action records what each model accepts. Every parse strips an inline `<think>` block. | Servers disagree: llama.cpp passes any `reasoning_effort` string to the chat template unvalidated (`none` turns thinking off), vLLM validates `none` to `max`, and some templates key only on `enable_thinking`. Gemini levels differ per model: 3.x cannot turn thinking off, 3.7/3.8 Flash reject `minimal`, Gemma 4 is on/off. Ollama returns 400 for `think` on a model that does not think. |
| 9 | Custom payload | Per engine/endpoint JSON object, **merged last** into the native request: top-level keys, plus the transport's owned containers (Ollama `options`, Gemini `config`, endpoint `chat_template_kwargs`) key by key; `null` removes a key but never an owned container. Keys the pipeline owns, or that change capacity, VRAM, parsing or reasoning control, are refused at save with a message naming them. A payload temperature sets the first attempt only; the transport's retry policy still applies on retry. The label shows "+ custom params". The payload is never logged, and its longer string values are redacted from upstream error text. | Provider-specific options (the reporter's `top_k`, `min_p`, `presence_penalty`) without letting a payload break parsing, capacity, the retry contract or the model. |
| 10 | Persona generation | Its engine choice becomes **any engine or endpoint**, running through the same transports, limiter, reasoning setting and custom payload. Structured output does not apply, because personas are free text. | A user with only an OpenAI-compatible endpoint can still design voices. |

## Design

### 1. Stage runner and transports

- **The transport contract.** `ChatTransport.send({ messages, system, structuredOutput, temperature, maxOutputTokens, reasoning, extraParams, signal, onChunk })` returns `{ text, reasoningSeen: boolean, finish: 'stop' | 'length' | 'blocked', usage? }`.
  - `usage` carries `reasoningTokens` when the provider reports it: Gemini `thoughtsTokenCount` (`genai.d.ts:5917`), OpenAI `completion_tokens_details.reasoning_tokens`.
  - Transports own the wire format, HTTP client, streaming, rate-limiter and concurrency acquisition, and the shared retry helper (429 with retry-after, daily-quota detection, 5xx, idle or incomplete stream; extracted from `gemini.ts:536-652`).
- **Typed HTTP errors.** Every non-OK HTTP response is thrown as `AnalyzerHttpError { status, bodyExcerpt }`, replacing the plain `Error` at `ollama.ts:714-716`. Wave 1 keeps every current taxonomy outcome. In particular, an Ollama 5xx does not become `analyzer-unreachable` (`failure-taxonomy.ts:562-563`; the plan-29 rule at `index.ts:250-255`). Characterisation tests pin the outcomes for Ollama 400, 404, 500 and 503 bodies.
- **What the runner owns.** The stage runner, generalised from the two existing runners, owns:
  - `writeInbox`, skill/system-instruction loading, schema generation and adaptation;
  - the first attempt, `parseAndValidate`, and the validation retry, run through the transport's **retry policy**:
    - **Ollama:** on invalid JSON, drop the assistant turn and raise the temperature (`ollama.ts:560-572`), and write `rawAttemptPath`.
    - **Gemini:** replay the model turn at the same temperature (`gemini.ts:484-493`).

    The retry's temperature is applied after the custom payload merge.
  - persistence (`persistResponse`, `rawAttemptPath`, `errorPath`) and failure mapping;
  - escalation (`runAttributionEscalation`: no validation retry, `null` on unusable output) and non-story classification, through the runner's single-attempt path. Each transport keeps its escalation error policy: Gemini returns `null` for every error except an abort (`gemini.ts:403-439`); Ollama rethrows abort and unreachable (`ollama.ts:456-457`). Transport-level retries (Gemini's 429 / 5xx / idle-stream retries) still apply inside an escalation call, as today.
- **Characterisation first.** Before extraction, tests pin each difference above and the taxonomy outcomes. `gemini.test.ts` has no assertion on the retry request shape today, so it gets one for the replayed turn and temperature. Extraction is accepted only with these green.
- **The Ollama transport.** `OllamaTransport` is today's `OllamaAnalyzer.chat()` body (`ollama.ts:624-928`), including:
  - `keep_alive`, `num_ctx`, `num_gpu`;
  - `acquireAnalyzerSlot` and eval-timing telemetry;
  - `ANALYZER_DISPATCHER`;
  - its unreachable classifier (`ollama.ts:1044-1061`, abort-before-first-byte included).
- **The Gemini transport.** `GeminiTransport` is `generateWithLimiter` + `generate` (`gemini.ts:536-860`): limiter, idle watchdog, token-count reconciliation, `MAX_TOKENS` / SAFETY / RECITATION → `finish`. Thought parts (`thought: true`) set `reasoningSeen` and count as stream activity; they are never appended to `text`.
- **The OpenAI transport.** `OpenAITransport` creates one client per endpoint.
  - **Client.** `new OpenAI({ baseURL, apiKey, maxRetries: 0, timeout: <ceiling>, fetch: undici.fetch, fetchOptions: { dispatcher: <long-call Agent> } })`, with `fetch` and `Agent` from the same `undici` package (`server/node_modules/undici`) and streaming on.
  - **Signals.**
    - The ceiling is an `AbortSignal.timeout(requestCeilingMs)`, created **after** limiter and semaphore acquisition, so queue time is not charged to the request (the trap `ollama.ts:981-988` documents).
    - It is combined with the caller signal through `AbortSignal.any`.
    - The SDK `timeout` alone clears when headers arrive (`openai` `client.ts:1576,1600-1602`; no stream timer at `:1012-1019`).
  - **Deltas.**
    - The idle watchdog arms after the first delta.
    - A reasoning delta, `reasoning_content` (llama.cpp), `reasoning` (vLLM, where `reasoning_content` is deprecated) or a non-empty `reasoning_details` array (OpenRouter), counts as activity and feeds the route heartbeat. It sets `reasoningSeen` but is never parsed as answer text.
    - `finish_reason: 'length'` → `length`.
  - **Classification.** Verified by running openai 7.15.0 against a local server during planning: an abort **after** response headers (caller or ceiling) ends the streaming iterator without throwing (`openai` `core/streaming.mjs:134-141`, `:375-383`); an abort **before** headers throws `APIUserAbortError` whose `cause` is the signal's reason. "Headers received" means `create()` resolved. So after the loop ends, and in every `catch`, the transport classifies in this order:
    1. The caller signal aborted → `AnalysisAbortedError`, the contract `FallbackAnalyzer` (`index.ts:266`) and the route rely on.
    2. The error is connection-level (`APIConnectionError` or its timeout subclass, or a transport error raised before `create()` resolved), and its cause chain (two levels down, `err.cause.cause.code`) holds a connect-phase code: `ECONNREFUSED`, `ENOTFOUND`, `EHOSTUNREACH`, `ENETUNREACH` or `UND_ERR_CONNECT_TIMEOUT`, or it is a bare `fetch failed` with no code → `AnalyzerUnreachableError`. A reset or DNS hiccup before headers (`ECONNRESET`, `UND_ERR_SOCKET`, `EAI_AGAIN`) comes from a server that may be up, so it is retried as an incomplete stream and never triggers a fallback. An `APIError` that carries an HTTP status is never unreachable: the SDK copies the response body's `error.code` onto it, so a proxy's 502 reporting `ECONNREFUSED` must not trigger a fallback.
    3. The ceiling signal aborted, or `APIConnectionTimeoutError` → `AnalyzerTimeoutError`, never a fallback. A llama.cpp request waiting for a busy slot receives no headers (headers are sent when a slot starts the prompt), so it ends here, not as unreachable.
    4. An `APIError` with an HTTP status → `AnalyzerHttpError`; 429 and 5xx go through the shared retry helper first.
    5. An `APIError` without a status (an error event inside an open stream) → `AnalyzerHttpError` with status 0, not retried.
    6. Headers were received, and either the server dropped the socket (a plain `TypeError` "terminated" with `UND_ERR_SOCKET`) or the loop ended with no `finish_reason` → `AnalyzerStreamIncompleteError`, retried by the shared helper like an idle stream.
  - **Release.** The semaphore and limiter slot are released in `finally` on every path.
- **Unreachable errors.** `AnalyzerUnreachableError` replaces `LocalUnreachableError` as `FallbackAnalyzer`'s trigger (`index.ts:256-404`). The Ollama transport's classification is unchanged. Endpoints do not inherit "abort before first byte", because their pre-first-byte abort is the caller or the ceiling.
- **Engine value.** `AnalysisEngine` becomes `'local' | 'gemini' | 'openai'`, updated in:
  - the settings enum and `openapi.yaml` (regenerating `src/lib/api-types.ts`);
  - `AnalyzerSelection`, `ModelOption.engine` and persona generation's engine setting;
  - `getResolvedAnalysisEngine` (`user-settings.ts:1009-1011`, which must accept `openai`);
  - both run snapshots (`analysis-state.ts:52`, `active-analyses.ts:47`).
- **Classifying `'local'` branches.** A planning task lists every `'local'` engine comparison (TTS uses excluded) and classifies each as "Ollama-specific" (stays on the engine) or "shares the GPU" (reads decision 4's `gpu`). The plan carries that list as a table.

### 2. Structured output

| Mode | Ollama | Gemini | OpenAI-compatible |
|---|---|---|---|
| `schema` | `format: <adapted schema>` | `responseMimeType` + `responseJsonSchema: <adapted schema>` | `response_format: { type: 'json_schema', json_schema: { name, schema: <adapted>, strict: false } }` |
| `json` | `format: 'json'` | `responseMimeType` only | `response_format: { type: 'json_object' }` |
| `off` | no `format` | neither | no `response_format` |

- **Schema adapters.** Each provider has an adapter: a pure function from the draft-07 schema (`z.toJSONSchema(..., { target: 'draft-07', reused: 'inline' })`) to `{ schema, dropped: string[] }`.
  - The Gemini adapter keeps only the documented keywords (`genai.d.ts:5652-5667`), removes `$schema`, and turns `exclusiveMinimum: n` into `minimum` on integers (next integer). Gemini's docs say it ignores unsupported keywords rather than rejecting them, so the adapter changes what is sent only by removing constraints Gemini would not enforce; its value is the honest `dropped` list behind "schema (partial)".
  - The Ollama adapter is today's pass-through; the Ollama `format` test (`server/src/analyzer/ollama.test.ts:386-410`) stays valid.
  - The OpenAI-compatible adapter removes `$schema` only.
- **Label and help.**
  - **Label:** `dropped` feeds "schema (partial)". A Test record of `ignored` for the configured reasoning level shows "schema (not enforced)" plus a one-time warning.
  - **Logging:** a debug line lists the dropped keywords, never values.
  - **Help text:** says that llama.cpp ignores the schema while thinking, that some servers reject `json` mode (for example LM Studio), and that the Test action shows which.
- **Settings.**
  - `analyzer.ollama.structuredOutput` (default `schema`) and `analyzer.gemini.structuredOutput` (default `json`) are enum registry knobs, each with a Settings row, `.env.example` line and `config:sync`.
  - Each endpoint carries its own field (default `schema`).
  - Gemini's default flips to `schema` only after the on-box row records attribution quality, not just conformance.
- **The Test action** (`POST /api/analyzer/models/test`, body `{ modelId, scope: 'configured' | 'all' }`).
  - **Requests.**
    - **Control:** no structured output (`off` mode), at the engine's current reasoning default. It uses the same prompt and the same output cap as the probes: the model's resolved Auto cap, clamped to context minus estimated input.
      - **One change per step:** each later request differs from the one before it in exactly one field (the reasoning level in wave 5, then the structured-output mode), so a failure is attributable to that field. Control and level steps prove acceptance only, so a `length` stop on them counts as accepted.
      - **Why not a tiny cap:** thinking tokens count against the cap, so a trivial output cap would end a thinking model's request with `length`.
      - **Why not `json`:** some servers reject `json` mode (LM Studio returns 400), which would make every test there fail. `json` is probed like any other mode.
    - **Configured check:** the configured structured-output mode at the configured reasoning level (reasoning levels from wave 5). In `schema` mode it uses the largest real stage schema plus one required marker key with a single-value enum the prompt never mentions.
    - **`scope: 'all'`:** adds every mode and every offered level.
    - **Order and limiter:** requests run sequentially through the model's limiter. The UI shows the request count first, and for Gemini notes that the requests count against today's quota.
  - **Classification.**
    - **Control fails:** the test reports `failed` with the redacted error, records nothing as `rejected`, and **keeps any previous record**.
    - **Control succeeds, then a 400:** the step's field is recorded `rejected`, unless the provider's message names a context, token or length limit. That case is inconclusive, like a 5xx, timeout, or `length` / `blocked` finish on a probe: no record is saved and the route returns 502.
    - **Where records are kept:** each record is keyed by the reasoning level actually sent.
    - **Cancelling:** the route passes the client's abort signal, so leaving the page cancels a queued or running test.
    - A 200 whose output contains the marker key with its enum value → `enforced`.
    - A 200 without the marker → `ignored`.
    - Modes other than `schema`, and reasoning levels, record `accepted` / `rejected`.
  - **Record.** `analyzerCapabilitiesByModel[modelId] = { serverUrl, structuredOutput: {…}, reasoning: {…}, testedAt }`. A record whose `serverUrl` no longer matches the endpoint's base URL (or the Ollama URL) is discarded.
    - **Merging (wave 5).** A Test merges the verdicts it probed into the model's record for the same server. Each verdict keeps the date of the Test that recorded it (`verdictTestedAt`).
    - **Model identity.** An Ollama record also carries the model's `digest` from `/api/tags`. A Test whose digest differs from the stored record's replaces the record instead of merging, so a re-pulled tag keeps no verdict it was never tested for. Ollama keys are read through `normalizeModelTag`, so a record saved under `qwen3:latest` is found by a Test of `qwen3` and rewritten under `qwen3`.
    - **Endpoints** expose no digest. A different model served under the same name is caught on its first call that the new model refuses (`analyzer-request-rejected`).
  - **Local models.** A test of a local model (Ollama, or an endpoint whose `gpu` isn't `none`) goes through the forward GPU guard first.
  - **Pre-run check.** Before a run's first call, a configured mode or level recorded as `rejected` refuses the run, naming the setting and the date of the Test that recorded that verdict.
- **Failure codes** in `server/src/routes/failure-taxonomy.ts`:
  - `analyzer-request-rejected`: a 400 from the provider. It carries the redacted provider error and names the structured-output, reasoning, custom-payload and context-size settings for that engine or endpoint, plus "Test this model".
  - `analyzer-invalid-output`: validation failed after retry, with a mode-aware hint that names "schema (not enforced)" when that is the recorded state.
  - `analyzer-timeout`: decision 1c.
  - `analyzer-reasoning-overflow`: decision 7.
  - `analyzer-endpoint-missing`: §3.
  - 401/403 map to the existing `auth` code, naming the engine or endpoint key.
- **`<think>` strip.** `parseAndValidate` strips a leading `<think>…</think>` block before its existing candidates, following the regex precedent at `voice-style.ts:149-153`. An unterminated leading `<think>` block sets `reasoningSeen` and leaves no answer text.

### 3. Endpoints, model ids and catalogs

- **Storage.** `analyzerEndpoints` lives in user settings, as `Array<{ id, name, baseUrl, gpu, unloadUrl?, concurrency, requestCeilingMs, structuredOutput, reasoningStyle, reasoning, maxOutputTokens, contextTokens, maxInputTokensPerRequest?, extraParams? }>`. `contextTokens` is required.
- **Context size (decision 3b).**
  - **Prefill:** the add-endpoint form fills `contextTokens` from `/v1/models`, first match wins: `max_model_len` (vLLM), `meta.n_ctx` (llama.cpp's per-slot context, or llama-swap's configured one), `context_length` (OpenRouter, or llama-swap's configured one). llama.cpp's `meta.n_ctx_train` and LiteLLM's catalogue `max_input_tokens` are never used.
  - **Detect:** reads, only when clicked, `GET /props` → `default_generation_settings.n_ctx` (llama.cpp), or `GET /props?model=<id>` (llama-swap) behind a "may load the model" confirmation. Since #4980, a router-mode llama-server (`role: "router"`, `n_ctx` 0) is read the same way: no model chosen fails with "choose a model first", a chosen one asks for the same confirmation (400 `model-load-confirmation-required` until `allowModelLoad: true`), then `/props?model=` is read once. A server with no usable `/props` fails with advice to type the context size by hand.
  - **Otherwise:** the user enters the value, and the form refuses to save without it.
  - **No mock:** Detect talks to the local machine and joins CLAUDE.md's documented local-machine exception set.
- **API keys (decision 3c).**
  - **Storage:** keys are stored separately per endpoint id as `{ origin, key }`. They are written only through a dedicated endpoint, never returned by the settings GET, and stripped from the general PUT, following the Gemini key precedent (`user-settings.ts:275-283`).
  - **Key format:** a key containing any control character (including CR, LF or NUL) is refused when written. The HTTP client would otherwise echo the whole header value in its error.
  - **Origin check:** every call, catalog listing, Test, Detect and unload POST compares `new URL(url).origin` with the stored origin. On mismatch no request is sent, and the call fails as `auth` ("re-enter the key for <endpoint name>").
  - **Host change:** the Settings form prompts for the key when the host changes.
  - **Unload URL:** saving refuses an unload URL whose origin differs from the base URL's.
- **Deleting an endpoint.** Blocked while any saved setting references its ids (`defaultAnalysisModel`; the Advanced Settings phase-model knobs `analyzer.phase0.model` / `analyzer.phase1.model`, which #3192 moved out of user-settings fields into `configOverrides`; persona engine; fallback target); the error lists the references.
  - **References that can't be blocked:** env (`ANALYZER_PHASE0_MODEL` / `ANALYZER_PHASE1_MODEL`, read through `resolveKnob` at `select-analyzer.ts:96`; `PERSONA_GEN_ENGINE`, `registry.ts:1172`) and #3141's per-run phase pick.
  - **For those:** a pre-run check fails the run as `analyzer-endpoint-missing` before its first call, naming the id and where it came from.
- **Id grammar.**
  - **Shape:** `openai:<endpointId>::<model>`.
  - **Inference, in order:** matches `^openai:[a-z0-9-]+::` → `openai`; contains `:` → `local`; else → `gemini`. An Ollama tag such as `openai:latest` cannot match, because it has no `::`. Ollama allows `::` only inside a host segment, which is followed by `/` (`types/model/name.go`); the analyzer never selects host-qualified Ollama names, and the case table records that shape.
  - **One table:** one shared test table drives both `engineForModelId` (frontend) and `inferEngineFromModelId` (server).
  - **Every site that handles a selected model id applies the same inference,** so an `openai:` id never reaches Ollama. Examples:
    - `getResolvedOllamaModel` (`config/ollama-resolved.ts:35-39`), and through it persona generation's local model (`voice-style.ts:68-71`);
    - `ollama-health.ts:199,205,218`;
    - `POST /api/ollama/load` (`ollama-health.ts:491-492`), which passes a requested model straight to Ollama;
    - `src/lib/models.ts:121,128`.
  - **Sites that handle Ollama's own tag lists stay unchanged.** These include pull status, setup pull checks, VRAM statistics and evaluation statistics (`model-pull-status.tsx:294`, `setup/step-analysis.tsx:21,75-76`, `setup-diagnosis.ts:300,302`, `model-vram-stats.ts`, `analyzer-eval-stats.ts`). An id inference there would misread a colonless Ollama tag such as `llama2` as Gemini.
  - **Classification:** the plan's `'local'` classification table records every site's category and its reason, re-grepped during planning.
- **Catalogs.** `GET /api/analyzer/models` returns grouped catalogs with a short server-side cache and an explicit refresh.
  - **Sources:**
    - **Ollama:** `/api/tags`.
    - **Gemini:** `models.list()` (`genai.d.ts:11032`), only when a key is set, filtered to `supportedActions` containing `generateContent`. The listing has no output-modality field, so text-output models are selected by a name rule that excludes embedding, `-tts`, `-image` and `-live` models.
    - **Each endpoint:** `/v1/models` via the SDK, plus free-text entry.
  - **Entries:** each carries the model's served context and output limits when known, plus its Test record.
  - **Curated overlay:** curated entries (`MODEL_OPTIONS`, `src/lib/models.ts:20-96`) overlay labels and hints, extending `buildLocalModelOptions(liveTags, curated)` (`models.ts:157`).
  - **Failure:** each group fails independently and shows its error.
    - **Gemini:** a failed listing falls back to the curated list.
    - **Ollama:** keeps plan 221's installed-only rule (`src/lib/models.ts:145-156`), so a failed `/api/tags` lists no local models rather than offering ones that are not installed.
    - **Endpoints:** stay listed from saved settings, with free-text entry.
  - **Preview:** the add-endpoint form lists an unsaved server's models through a separate preview call, `POST /api/analyzer/models/preview`, with the base URL and key from the form, to prefill the context size. The catalog lists saved endpoints only.
- **Labels.** `modelLabel(id)` replaces the ~9 `MODEL_OPTIONS.find((m) => m.id === id)?.label ?? id` sites. It resolves the curated label, then the live `displayName`, then the model part of the id prefixed with the endpoint name.
- **Contract and mocks.** Every new settings field, the catalog response, endpoint CRUD, the per-endpoint key write, the Test action, `analyzerCapabilitiesByModel`, `analyzerRateLimitsByModel`, `analyzerExtraParamsByEngine`, `droppedEndpointEntries` with its acknowledge route (§9), and the analysis failure's `fixes` (§7) get:
  - an `openapi.yaml` schema, with `src/lib/api-types.ts` regenerated;
  - a mock-mode counterpart in `src/lib/api.ts`, because the E2E runs in mock mode. Detect is the exception above.

### 4. GPU coordination and fallback

- **Endpoint `gpu`.** Values are `none`, `any` or a device key in the `${kind}:${index}` form that `capacity-retry.ts:274-275` uses. The picker lists devices from the existing capacity probe.
- **Forward guard.** `use-local-analyzer-guard.tsx:78-81` resolves the selected id to its engine or endpoint from saved settings.
  - It treats `local` as today.
  - It treats an endpoint whose `gpu` is `any` or matches the TTS target device as sharing the card.
  - It treats an endpoint id missing from settings as `any`, so it fails closed.
- **Reverse guard.** The `activeStream` snapshot gains `gpu`, captured at stream start alongside `engine` (`use-reverse-local-analyzer-guard.tsx:34-36`), so the guard keys on what is actually running.
- **Busy accounting for endpoints.** An endpoint whose `gpu` is not `none` is busy on a card while any analyzer run using it is active, or any call to it is in flight.
  - **Why run-level:** a run is still busy between two chunk calls; a per-call check would read that gap as idle.
  - **Cards counted:** an endpoint counts for the card named in its `gpu`, or for every card when `gpu` is `any`.
  - **Remote endpoints:** an endpoint with `gpu: none` never blocks eviction, as a Gemini call does not today.
  - **Ollama:** its eviction keeps today's gate (`sidecar.ts:193-194`, `server/src/gpu/capacity-retry.ts:236-237`) with its text unchanged, read before each `evictOllama()`, and keeps its own once-per-call `evicted` latch. Endpoint activity on any card does not change it. The endpoint lever is separate and has no latch: it is reached only on an iteration where Ollama was not evicted, and bounded by one unload POST per (endpoint, model) per admission.
- **Eviction.**
  - **Where:** directly after Ollama's lever in `server/src/gpu/capacity-retry.ts:278-282`, passed through `server/src/tts/sidecar.ts:428-438`. It does not share Ollama's `evicted` latch and has none of its own. Endpoints are gated by their own busy state (above), not by Ollama's `!isAnalysisInFlight()` check, which stays as it is. An admission is one `withCapacityRetry` call, and the sidecar provider makes one per synthesize call (`/synthesize` and `/synthesize-batch`), not per chapter, so every cost below is per denied synth op.
  - **Bound:** each (endpoint, model) gets at most one unload ATTEMPT per admission, marked before it is sent so a hang counts; a busy skip spends nothing. An attempt is one POST, or two when the server asks for `instance_id` (probe + retry, #4993), each with its own 10 s timeout, so up to ~20 s for that model. A probe whose retry is skipped because the endpoint turned busy hands its slot back (which also clears the record the model-less `{}` suppression reads), so it may be sent again on a later poll. The worst case is Σ (served models on matching endpoints) × 20 s per admission.
  - **What:** for each endpoint with an `unloadUrl` whose `gpu` is `any` or equals `noCap.deviceKey`, the server POSTs that URL best-effort, alongside `evictOllama`.
    - **Busy re-check:** the endpoint's busy state on the denied card is checked again immediately before each POST, and a busy endpoint is skipped.
    - **`{model}`:** replaced by each model whose request was sent to that endpoint since the server started (one POST per model). Runs, Tests and requests that then fail all count; only one aborted while still queued does not. An unload that answers 2xx removes that model from the set (the server no longer holds it), so the set tracks what may still be loaded. Since #4980 a 404 (an unknown model or a wrong route, never "not running": llama-swap answers 200 for that) and a 2xx whose JSON body has a top-level `error` key (LM Studio answers 200 to any wrong route) are failures like a 5xx: the model stays in the set and is tried again on a later admission. The one non-2xx that is not a failure is a JSON error whose message says `not running` or `not loaded` (router-mode llama-server 400, LM Studio 404): the server no longer holds the model, so it leaves the set and counts as neither freed nor failed (admission is not retried on its account, and the give-up note says so). The POST carries the JSON body `{"model": "<id>"}` (router-mode llama-server requires it; llama-swap ignores it; LM Studio needs `instance_id` instead: since #4993, a per-model POST answered 400 whose JSON error names `instance_id` as the missing parameter (`error.param`, or a message with `instance_id` and `required`/`missing`) is retried once, at once, in the same attempt slot with `{"instance_id": "<id>"}` and judged by that second answer; the first 400 is neither logged as a warning nor counted, and a busy endpoint is re-checked before the retry (if it became busy the retry is not sent and the slot is handed back). The model-less `{}` POST and every other 400 are not retried. Measured on LM Studio 0.4.29: 200 loaded, 404 `is not loaded`; Unload URL `http://127.0.0.1:1234/api/v1/models/unload`).
    - **Key:** each request carries the endpoint's key under the origin rule.
    - **All-models URLs:** an unload URL without `{model}` is POSTed once per served model (once, with `{}`, when none has served, and never with `{}` after a per-model POST in the same admission), each with the model in the body; a refused `{}` POST is reported as "Castwright has no model on record for it" (none has run since Castwright started, or those that did were already unloaded or reported gone), not as a wrong URL, and never advises running an analysis, which would load a model back onto the card; a server that ignores the body unloads everything on that server, which can include another card's model. Saving one shows a warning naming that risk.
  - **No VRAM figure:** `analyzerEvictWouldHelp` reads Ollama's VRAM, which endpoints lack. Endpoint eviction is therefore not gated on it; it is attempted whenever an endpoint matches.
  - **Async unload:** an unload POST blocks until the server has stopped the model. After a 2xx the retry loop retries admission at once; if that attempt is denied again, the next iteration re-probes capacity before either lever runs, so Ollama's gate and the idle-TTS lever see post-unload free memory. A POST that failed does not retry at once; the loop waits its normal poll.
  - **Outside-usage path (#4995, plan 296).** The lever above runs when the sidecar REFUSES an op for lack of per-process free memory. On the Windows display-attached card it was measured on (card 0; an eGPU run saw other processes) that reading does not see another program's allocations (an endpoint's model included), so a card filled by an endpoint's model used to admit the load and spill. Now a caller that opts in is also told, by an advisory refusal (`foreignOnly`), when the card is full only by the driver's figure; `withCapacityRetry` then runs a restricted form of this lever: endpoints whose `gpu` is exactly that card (`any` only on a single-CUDA-device box), per-model POSTs for models on record (never the model-less `{}`), the same per-endpoint busy re-check, a 3 s wait for the driver figure to rise and a 25 s budget for the whole phase. If nothing is unloaded it loads anyway, as before, logs one line, and skips the phase for that card for a back-off (30 s, doubling each time another phase runs within 10 minutes, at most 10 minutes). It also covers a Qwen book render's `/synthesize-batch` (which has admission only when it would load a model, never refuses a load and does not read `X-Capacity-Foreign`) by one check-only probe `/load` before the render starts (it loads nothing). Design: `docs/features/296-driver-wide-free-vram.md`.
  - **Give-up message:** names every sharing endpoint still holding the card and why — no unload URL, busy for the whole wait, every unload POST failed, unloaded what it could and still short, or the server answering that it no longer holds the model, or no model on record at all. Each clause is judged by the endpoint's record when the note is written, not by what happened earlier in the wait: busy for the whole wait (also when a model is on record behind a refused `{}`); every unload POST failed; unloaded what it could and still short, naming any failed or still-busy remainder and concluding "free VRAM elsewhere" only when none; the server no longer holds the model, concluding "something else is holding the card" only when nothing failed and nothing is busy or still on record; or Castwright has no model on record for it (none has run since the server started, or the ones that did were already unloaded or reported gone), so there was no model name to send, with the advice to unload on the server if it still holds one.
  - **During a run:** the forward and reverse guard prompts are the protection, as for Ollama today.
- **Fallback (Advanced Settings; owner rule, 2026-09-13).** From PR 3d, a chosen target replaces today's Ollama → Gemini rule under `allowCloudFallback` (`server/src/analyzer/index.ts:215`). Before 3d that rule is untouched.
  - **Classification unchanged:** only connect-phase errors are unreachable (§1). A proxy's 502 or a socket reset is retried and never falls back. `AnalyzerTransportError` never falls back.
  - **The knob:** `analyzer.fallback.target` (env `ANALYZER_FALLBACK_TARGET`), in Advanced Settings' `analyzer-models` group (wiki §4 "Analyzer models & endpoints"), knob type `'analyzer-engine'`.
    - **Values:** `off` | `local` | `gemini` | `openai:<endpointId>::<model>`. Default `gemini`.
    - `local` means `getResolvedOllamaModel()` (`server/src/config/ollama-resolved.ts:35-39`: a `:`-tagged `defaultAnalysisModel`, else env `OLLAMA_MODEL` → Advanced `analyzer.ollama.model` override → default); the Settings row shows that concrete model and warns if it isn't installed. `gemini` means the resolved `GEMINI_MODEL` and needs a Gemini key.
  - **Resolution:** `resolveAnalyzerFallbackTarget()` in `server/src/analyzer/fallback-target.ts`, in order:
    1. env;
    2. saved override;
    3. **legacy,** only when the knob's source is `default`: `getResolvedAllowCloudFallback() === false` → `off`. That is the saved `allowCloudFallback === false`, or, before the first settings read, the existing env `ANALYZER_ALLOW_CLOUD_FALLBACK=0`;
    4. default `gemini`.

    There is no write-migration. `allowCloudFallback` stays in the user-settings schema (`user-settings.ts:224`), read only for that legacy step; nothing writes it any more. Model Manager's "Cloud fallback" row (`src/components/model-settings-form.tsx:452-466`) is removed, and the "Analyzer engine" sublabel (`:440`) points to Advanced Settings → Analyzer fallback instead of "Cloud fallback below".
  - **Semantics.**
    - One global target, one hop: the fallback analyzer is never itself wrapped.
    - It applies when the selected primary (Ollama `local` or an endpoint) throws `AnalyzerUnreachableError`. A Gemini primary never falls back, as today; it raises no unreachable error.
    - There is no wrap when the target is `off`; is `local` and the primary is `local` (whatever the two models); equals an endpoint primary; is `gemini` with no key; or names an endpoint that no longer exists.
    - **A deleted endpoint:** that last case logs a warning. The runtime is authoritative for it: an endpoint deleted after the target was saved is skipped at run time, whatever the save check accepted.
    - `fallbackSelectionFor(primary)` in `server/src/analyzer/index.ts` builds the target selection; `selectAnalyzer` wraps with `FallbackAnalyzer(primary, target)` only when it is non-null.
    - `findEndpointReferences` counts the knob, so deleting an endpoint the fallback names is handled like any other reference (§3).
  - **When fallback activates.**
    - The target runs with its own limiter, concurrency, key-origin check and capability check; a capability refusal fails the call naming the target.
    - A GPU-bound target (`local`, or an endpoint whose `gpu` is not `none`) takes the same in-flight and run busy marks a primary would, so TTS eviction never unloads it mid-call. The marks are taken only when fallback activates, never at selection. A switch after the job's release has run takes no mark.
    - **After a switch:** later chunking uses the target's capacity (§6), and phase-1 events carry the target engine.
      - **Chunks already sized:** up to K chapters (the pool width, default 2) can already be sized for the primary. Before routing any call to the target, `FallbackAnalyzer` checks the prompt body's characters against the input budget the chunker would compute for that pass on the target's capacity: `resolveStage1ChunkCharBudget(targetCapacity, body)`, `resolveStage2ChunkCharBudget(targetCapacity, body)` or `chapterChunkBudget(targetCapacity, …)`. That is fraction × context at 2 chars/token, bounded by the per-request cap and the pass ceiling, so split halves keep room to answer. It never compares `estimateInputTokens` against raw `contextTokens`. The check covers every analyzer call a fallback can serve:
        - **Passes that split on `AnalyzerTruncatedError`** (stage 1 chunks, stage 2, script review): an oversized prompt throws it, so the existing split path splits the chunk and retries on the target. When such a pass cannot split further (max split depth, or an unsplittable span) and the `AnalyzerTruncatedError` reason is `'input-over-target-budget'`, it is converted to `AnalyzerTargetInputTooLargeError` before it escapes, so it classifies with the input-too-large copy, never "response truncated".
        - **Passes that cannot split** (emotion annotation, instruct annotation, attribution escalation, non-story classification, whole-book stage 1): the call fails with `AnalyzerTargetInputTooLargeError(transport, model, targetLabel, limitTokens, family: 'context' | 'requestCap')`, never a silently truncated prompt. It maps to `analyzer-request-rejected` with its own copy naming the fallback target and its input limit, never an HTTP status. It is not an `AnalyzerTruncatedError` and is not retried. Non-story classification keeps its story default when it catches this error, but logs a warning naming the target. An attribution-escalation refusal is caught at the escalation call site and skips that window with a warning, per the escalation contract in `server/src/analyzer/index.ts`; it does not fail the phase-1 chapter.
        - **Why:** only a switch to a smaller-context target can trigger this, and #3084's configurable fallback introduces that case. So nothing regresses, and a visible failure beats corrupted analysis.
    - `onFallback` names both the primary and the target; a fallback is never silent.
    - **Announced behaviour changes (3d):**
      - **Every method announces:** on `80be2f1d` five `FallbackAnalyzer` methods fall back without calling `onFallback` (`runStage1`, `runEmotionChapter`, `runStage3Chapter`, `runAttributionEscalation`, `runNonStoryClassification`). From 3d all eight announce.
      - **The switch note names both:** it renders the server's `fallbackReason`, for example `Ollama unreachable (<model>) — switched to <target>`, replacing `Switched to Gemini — Ollama unreachable`.
      - **Script review copy:** the warm-fail copy "turn on Cloud fallback in Settings → analyzer" becomes "choose an analyzer fallback in Advanced Settings → Analyzer fallback".
      - **Release notes:** they say Gemini is the default fallback for endpoint users, and that a fallback to a smaller model splits or clearly fails oversized requests instead of truncating them.
    - If the target is also unreachable, the run fails naming both.
  - **Save validation:** a target naming a missing endpoint, or `gemini` with no key saved, is refused at save with a message. The Advanced Settings row shows the effective target, including a legacy `off`, and reads "Gemini — no API key, fallback inactive" when the target is `gemini` with no key.
  - **Unchanged:** persona generation never falls back (§10, `registry.ts:1175`).

### 5. Rate limits and concurrency

- **Limiter.** `GeminiRateLimiter` (`rate-limit.ts:158`) becomes the analyzer limiter, keyed by full model id, and is used by the Gemini and OpenAI transports, the Test action and persona generation (today `voice-style.ts:214`).
- **Limit resolution.**
  - **Gemini ids:** env → `analyzerRateLimitsByModel` (a user-settings map, following `analyzerKeepAliveByModel`, `user-settings.ts:317`) → `BUILTIN_LIMITS` → Gemini default.
  - **Endpoint ids:** `analyzerRateLimitsByModel` → unlimited.
- **Migrating the Gemma knobs.** The six `rate.*.gemma*` knobs wired by #3139 migrate into the map and are removed.
  - **Guard:** the #3146 guard's `rate.*` dynamic-reader entry and `KNOWN_UNREAD` handling are updated in the same change. Because the map is not a registry knob, that guard cannot see it, so a paired limiter test asserts that the map is read.
  - **Env still read:** the computed env read at `rate-limit.ts:80-82` keeps reading `GEMINI_{RPM,TPM,RPD}_<slug>`. It stays a documented blind spot (`direct-env-reader-guard.test.ts:57-68`), covered by its existing tests.
  - **Env documentation:** that family is documented by a hand-written `.env.example` entry outside the generated block. `server/scripts/sync-env-example.ts` rewrites only the `BEGIN`/`END` managed block.
- **Settings editor.** Settings gains a per-model limits editor listing catalog models.
- **Concurrency.** Per-endpoint concurrency gates calls with the same count-semaphore mechanism as `acquireAnalyzerSlot` (`server/src/analyzer/analyzer-concurrency.ts:60`), one semaphore per endpoint, reporting into the in-flight stats (§4).

### 6. Capacity model

`EngineCapacity { family: 'context' | 'requestCap', contextTokens, maxOutputTokens, perRequestInputCap? }`, resolved per model:

- **Ollama.**
  - `family: 'context'`.
  - `contextTokens` is the `num_ctx` sent (`ollama.ts:276`), exactly as today, with no clamp. Clamping to `/api/show`'s native context length would shrink budgets for short-context tags before measurement, so it is recorded for the recalibration row instead.
  - Large local windows are enabled by raising `analyzer.ollama.numCtx`, which remains the VRAM-bearing choice.
- **Gemini.**
  - `family: 'requestCap'`.
  - `contextTokens` / `maxOutputTokens` come from the cached `models.list()` `inputTokenLimit` / `outputTokenLimit`. On a cache miss with a failed listing, they fall back to today's values (12000 cap, 8192 output).
  - `perRequestInputCap` = min(`analyzer.gemini.maxInputTokensPerRequest` (default 12000, unchanged), the model's TPM limit).
- **Endpoints.**
  - `family: 'context'`.
  - `contextTokens` is the required endpoint field (decision 3b).
  - `perRequestInputCap` = min(the endpoint's `maxInputTokensPerRequest`, its TPM limit), each only if set. When a cap is set, the context-family budget is further limited by `cloudBodyCharBudget` at that cap.
- **Budget formulas are today's, selected by family.**
  - **Context family:** `analyzer.stage{1,2}.localInputFraction` × `contextTokens` at 2 chars/token, no reservation (`stage1-chunk.ts:119-124`). The two fraction knobs keep their keys and defaults and apply to every context-family capacity; their help text says so.
  - **Request-cap family:** `cloudBodyCharBudget` with `charsPerTokenForText` and the existing reservations (`STAGE1_CLOUD_RESERVED_TOKENS`, `OUTPUT_HEAVY_CLOUD_RESERVED_TOKENS`, roster chars).
- **Ceilings stay per pass, as today.**
  - **Stage 1:** `analyzer.stage1.chunkCharBudget` (24000).
  - **Stage 2:** `analyzer.stage2.chunkCharBudget` (9000).
  - **Cloud chapter-level passes:** `analyzer.gemini.outputHeavyChunkChars` (32000).
  - **Context-family chapter-level passes:** keep using stage 1's budget (`chapter-chunker.ts:136`).
  - **Endpoints:** no per-endpoint chunk-size field; these ceilings apply.
- **Resolver signatures.** `resolveStage1ChunkCharBudget`, `resolveStage2ChunkCharBudget` and `chapterChunkBudget` take a capacity descriptor instead of an engine name.
- **Pinning test.** For `qwen3.5:4b` at `num_ctx` 32768 and `gemini-3.5-flash-lite` at the 12000 cap, resolved budgets for every resolver and representative Latin, Cyrillic and CJK chapters equal today's values exactly. The expected values are captured from `main` before the change, not computed by hand.
- **User control (owner rule, 2026-09-13).** Every input to the effective chunk size stays user-editable before any on-box row runs. No task hides, disables, locks or defers one pending acceptance; on-box rows tune defaults only.
  - **Advanced Settings → Analyzer chunking:** `analyzer.stage1.chunkCharBudget`, `analyzer.stage2.chunkCharBudget`, `analyzer.stage1.localInputFraction`, `analyzer.stage2.localInputFraction`, `analyzer.gemini.outputHeavyChunkChars`.
  - **Advanced Settings → LLM sampling:** `analyzer.gemini.maxInputTokensPerRequest`.
  - **Ollama:** `analyzer.ollama.numCtx`.
  - **Per endpoint:** `contextTokens`, `maxInputTokensPerRequest`.
  - **Help text** on those knobs, and on the two endpoint form fields, says how the effective budget is derived for its family, so the user knows which control moves it:
    - context family: min(input fraction × context tokens × 2 chars/token, the pass ceiling);
    - request-cap family: `cloudBodyCharBudget` at min(max input tokens per request, the model's TPM limit), bounded by the pass ceiling.

    It is written with the resolver change (2a) and extended for endpoints (3c).
  - **Gemini input cap maximum:** `analyzer.gemini.maxInputTokensPerRequest` has `max: 60000` today (`registry.ts:71-79`). It is lifted to `1_000_000` in the PR that adds the TPM bound (2b). The TPM bound now protects the request, and a 60 000 ceiling blocks larger chunks on Gemini 3.x (1M-token input). The default stays 12000, and its help text keeps the TPM guidance true.

### 7. Max output tokens

- **Settings.**
  - **Gemini:** `analyzer.gemini.maxOutputTokens` keeps its key and env (`ANALYZER_MAX_OUTPUT_TOKENS`). Its minimum becomes 0 (`0` = Auto), its maximum is lifted, and its default becomes `0`. An explicit env or override value keeps its meaning.
  - **Ollama:** `analyzer.ollama.numPredict` is unchanged; −1 is already Ollama's Auto, because the context governs.
  - **Endpoints:** each endpoint's `maxOutputTokens` accepts `0` (Auto, default) or an integer.
  - **Clamp:** a manual value is clamped to the model's output limit when known.
- **Auto.**
  - **Gemini:** the model's `outputTokenLimit`, or 8192 when the listing is unavailable.
  - **Endpoints:** min(the served output limit if known, `contextTokens` − estimated input − a safety margin of max(1024, 10% of `contextTokens`)).
    - Endpoints send `max_tokens`.
    - The margin exists because the input size is an estimate, and strict servers reject a prompt plus `max_tokens` above the served context.
    - A 400 naming a token limit points to the endpoint's max-output setting.
  - **Payload override:** a custom payload that sets or removes `max_tokens` / `max_completion_tokens` disables Auto for that endpoint, shown in the label. OpenAI reasoning models need `max_completion_tokens`, and help text says so.
- **Gemini thinking stays visible.** Gemini's pre-first-chunk idle watchdog (45 s, `gemini.ts:60`, `:724`) would kill a long think that Auto now allows.
  - **Thought summaries:** a model that thinks, by a static id rule (never the live catalog, so behaviour is stable per model), sets `thinkingConfig.includeThoughts: true` (`genai.d.ts:14398`). Thought parts count as stream activity and are dropped from the answer text. Gemma is outside the rule until a reasoning level turns its thinking on (§8).
  - **Owned key:** this `thinkingConfig` field is owned by the transport (decision 9).
  - **Thinking window (approved by the owner 2026-09-13):** a new `analyzer.gemini.thinkingIdleTimeoutMs` knob (env `GEMINI_THINKING_IDLE_MS`, integer 0–290 000, `0` = automatic) bounds every silent gap until the first **answer** text arrives: the wait for the first chunk, and each gap between thought parts.
    - **Default:** automatic, which is 2 min (120 000 ms) for thinking models and today's 45 s for other models.
    - **Adjustable:** the default is adjustable in Advanced Settings. Help text: "Automatic = 2 minutes for thinking models. Raise it if long thinks time out; maximum 290 seconds."
    - **Measurement never moves it:** the wave-2 on-box measurement informs a later default change; it never changes the default by itself.
    - **Maximum:** 290 s, a deliberate local ceiling (the owner kept it in #3724). It was first set below the 300 s undici timeouts the SDK's global `fetch` carried; from `@google/genai` 2.29 the SDK no longer inherits them.
    - **After answer text starts:** today's 45 s idle watchdog applies unchanged.
    - **On timeout:** a request that times out before answer text fails as `analyzer-timeout`, naming this setting. It is not retried, because it already exceeds the 90 s retry budget, and no retry is announced.
    - **Trade-off:** a stalled request on a thinking model fails once, after up to 2 min, instead of two 45 s attempts. In return a think is not killed while it stays silent, or streams summaries, for up to 2 min at a time.
    - **Why this replaces a probe:** measuring streaming per model with a probe could not be made representative of real chapters.
  - **Ceiling:** every Gemini request is bounded by `analyzer.gemini.requestCeilingMs` (default 30 min), the same mechanism as decision 1c. Both knobs get a Settings row, `.env.example` line and `config:sync`.
  - **Measurement:** the transport logs time to first chunk, time to first answer text, and the number of thought parts before the answer. An on-box row records them on real chapters to tune the default. It does not gate the wave.
- **Truncation.**
  - **Split:** a `length` finish raises `AnalyzerTruncatedError`, which splits the chunk as today (`ollama.ts:839`, `gemini.ts:801,816`), in either case:
    - it has answer text;
    - it has no answer text and **no** reasoning evidence. This keeps the Gemma size-problem recovery (`gemini.ts:784-804`) at Gemma's default level and at `off`. Gemma at `on` asks for thoughts, so its thought tokens are evidence and an empty finish there fails as below.
  - **Reasoning evidence** is any of: `usage.reasoningTokens > 0`, `reasoningSeen` (reasoning deltas, Gemini thought parts), or an unterminated `<think>` block. A Gemini `thoughtsTokenCount` becomes `usage.reasoningTokens` only on a request whose wire sent `includeThoughts`, stage or free text.
  - **Fail:** a `length` finish with no answer text and reasoning evidence raises `AnalyzerReasoningOverflowError`. It maps to `analyzer-reasoning-overflow` and never splits.
    - **Stop new spend (approved by the owner 2026-09-13):** the run starts no new model calls; in-flight chapters finish and cache; resume continues from there.
    - **The failure names what happened:** for `analyzer-reasoning-overflow`, `classifyAnalysisFailure` (`server/src/routes/failure-taxonomy.ts:492`) returns a `userMessage` that is the headline: it names the chapter, the model and the engine or endpoint, and says the model spent its whole output budget thinking and gave no answer, with no "then retry". `remediation` lists the steps in plain words and ends with "then resume — finished chapters are kept". So the chapter is named on every path, the subset (Retry) route's Phase-1 loop gains the catch that records the chapter.
    - **Structured fixes:** `AnalysisFailure` (`failure-taxonomy.ts:400`), the SSE error payload and OpenAPI gain an optional `fixes: AnalysisFailureFix[]`, built by `reasoningOverflowFixes(ctx)`. Each fix is `{ label, settingKey?, endpointField?: { endpointId, field }, wikiPage? }`. `wikiPage` is a page name: `src/lib/wiki-links.ts` forbids `#anchor` fragments, so the frontend builds `WIKI_BASE/<page>`. Wiki links are their own `Read:` entries. `reasoningOverflowFixes` returns `[...fixes, ...reads]`, so every `{ label: 'Read: <section title>', wikiPage }` entry comes after every actionable fix, and only `Read:` entries carry `wikiPage`. `AnalysisFailureFix` and `reasoningOverflowFixes` live in `server/src/routes/failure-taxonomy.ts`, and `ctx` is `{ transport, model, endpointId? }`. No transport throws `AnalyzerReasoningOverflowError`. Two runner sites do: `mapFinish`, called from `StageRunner.send` as `mapFinish(withThinkEvidence(result), { … })`, and `runFreeText`'s inline throw on the persona path (W4). Its constructor is `(transport, model, reasoningTokens, opts?: { endpointId?, reasoningLevel? })`. `endpointId` arrives in 3b and comes from `OpenAIAnalyzer`, never `OpenAITransport`. It is set on both exits: a thrown error, via `withEndpointId`, and an escalation overflow reported through `StageCall.onReasoningOverflow`, whose hook `OpenAIAnalyzer` wraps. `reasoningLevel` is added to the same object in 5a, never positional, and both throw sites pass it: `mapFinish`'s ctx gains it, `runFreeText`'s throw sets it, and `StageRunner` supplies the level it resolved for that request. Wave 5a adds `reasoningSetting?: { engine: 'gemini' | 'ollama'; model }`, because Gemini and Ollama reasoning levels live in the per-model `analyzerReasoningByEngine` map, which is neither a registry key nor an endpoint field.
    - **What each engine offers** — only settings that exist at that wave:
      - **Gemini:** smaller chunks (`analyzer.gemini.maxInputTokensPerRequest`, `analyzer.gemini.outputHeavyChunkChars`); max output tokens (`analyzer.gemini.maxOutputTokens`, only when set below the model's limit); a label-only "Switch to another model" (2b); lower the reasoning level (copy and fix from 5a only, linked through `reasoningSetting`).
        - **Reasoning gating:** the level fix is offered only when the level the failing request ran at has a lower rung. That level is the explicit level, or at `model default` the row's documented `defaultLevel` (§8): 3.8 / 3.7 and 3.6 / 3.5 Flash `medium`, Gemini 3 Flash (`gemini-3-flash-preview`) `high`, 3.5 / 3.1 Flash-Lite `minimal`, 3.1 Pro `high`. So Flash-Lite at its default gets no level fix.
        - **Gemma:** `on` gets "turn reasoning off"; `off` and its default get none.
      - **Ollama:** `analyzer.ollama.numCtx` (the binding limit); stage input fractions; "turn reasoning off" for that model (from wave 5, linked through `reasoningSetting`), offered when the level sent was `on`, a named level or `model default` (an Ollama model can think by default), and never when it was `off`.
      - **Endpoints:** the endpoint's `maxOutputTokens` and `contextTokens` (must match the server); stage input fractions; reasoning level (from wave 5); payload `max_tokens` (from 5b).
      - **Never offered:** the thinking window, which bounds time, not output.
    - **Guard test:** it fails if any `settingKey` is not a registry key, or any `endpointField.field` is not a key of the endpoint schema's shape, so the warning can never point at a setting that does not exist. From 5a it also fails if `reasoningSetting.engine` is not `gemini` or `ollama`, or if a level fix is offered for a model with no lower rung. It checks that each `wikiPage` file exists. It lives in `server/src/routes/failure-taxonomy-fixes.test.ts`, and each wave that adds a fix extends it. It is proven able to fail: a mutated `settingKey` goes red, and the guard runs with the conditional `maxOutputTokens` fix enabled.
      - **How that fix appears:** the guard seeds the catalog with `_seedGeminiCatalogForTest(apiKey, models)`, exported in 2b beside `_resetGeminiCatalogForTest`.
      - **Wiki path:** it resolves `docs/wiki/` from `import.meta.url`.
      - **Model ids:** its Gemini model ids come from an explicit one-id-per-row fixture, checked to resolve back to its row, not from regex text.
    - **Loud:**
      - The analysis failure surface renders a "How to fix" list with those links.
      - **Notification:** raised in `src/store/analysis-stream-middleware.ts`'s `AnalysisError` branch, which owns the stream that survives navigation. It is a persistent toast carrying `fixes` under `dedupeKey: 'analysis-stream'`, replacing the plain 6 s toast for this code. Both `setHalted` dispatchers (the middleware, and the Analysing view's own catch) carry `fixes` into the halted state. The Analysing view renders `haltFixes` for a halted run, so navigating away and back in the same session still shows them. `fixes` are not stored on the #3004 last-outcome record, because no frontend code reads the rejoin event's `priorOutcome`.
      - A `settingKey` links to `#/advanced?focus=<settingKey>`; Advanced Settings scrolls to and highlights that row. The advanced route takes no parameter today (`src/lib/router.ts:49-50`).
        - **2b:** the `Stage` union's `'advanced'` member gains `focusKey`.
        - **How:** `stageToHash` and `stageEqual` in `src/lib/router.ts` emit and compare it. `AdvancedRoute` reads it with `useSearchParams` + `useHydrateStage`, as `HelpRoute` does with `?code=` (`src/routes/index.tsx:491-496`). Both halves ship with tests.
        - **5a:** adds `reasoningFocus` the same way.
        - **Routing is react-router:** there is no `parseHash` any more (`src/routes/index.tsx:1126`).
      - An `endpointField` (3d) links to `#/models?endpoint=<id>&field=<field>`. The `Stage` union's `'model-manager'` member gains `endpointId` and `endpointField`, `uiActions.openModelManager(payload?)` takes them, and Model Manager opens that endpoint's editor with the field focused. A fix with both `settingKey` and `endpointField` keeps the `settingKey` link.
      - A `reasoningSetting` (5a) links to `#/advanced?reasoningEngine=<engine>&reasoningModel=<encodeURIComponent(model)>`, and Advanced Settings scrolls to and highlights that model's reasoning row. It uses two parameters because Ollama tags contain `:`, following the help route's `?code=` precedent.
    - **Wiki link entries:** `reasoningOverflowFixes` builds `fixes` (actionable) and `reads` (`{ label: 'Read: <section title>', wikiPage }` entries), and returns `[...fixes, ...reads]`. Every `Read:` entry comes after every actionable fix, a list may carry more than one, and later waves push into the right array. No actionable fix carries `wikiPage`.
      - **Gemini and Ollama (2b):** `{ label: 'Read: When a model thinks past its output limit', wikiPage: 'Analysis-and-the-Analyzer' }`.
      - **Endpoints (3d):** the same label with `wikiPage: 'OpenAI-Compatible-Analyzer-Endpoints'`, which has the same-named section (Documentation).
      - **5b:** when its payload fix fires, 5b also pushes `{ label: 'Read: Custom payload', wikiPage: 'OpenAI-Compatible-Analyzer-Endpoints' }` into `reads`.
    - **Staging:**
      - 2b: the Gemini and Ollama fixes, the field, router focus, rendering, notification and guard test;
      - 3b: the endpoint fixes;
      - 3d: the endpoint-editor deep link and the endpoint wiki page link;
      - 5a: the reasoning-level fixes;
      - 5b: the payload fix.
- **Default changes before measurement.**
  - Gemini Auto **raises the default cap from 8192 to the model limit**.
  - Gemini thinking models gain thought summaries on the wire.
  - Gemini thinking models wait up to 2 min of silence for answer text (the thinking window) instead of 45 s.
  - The reasoning-overflow rule applies, and stops the run's new spend.

  These are the only default behaviour changes this design makes before measurement. They only affect calls that were being truncated or that think, and they are covered by an on-box row.

### 8. Reasoning

- **Endpoint control style.** Each endpoint has a `reasoningStyle`, which decides the levels offered:
  - `reasoning_effort`: `model default` (omitted) / `none` / `minimal` / `low` / `medium` / `high`, sent as `reasoning_effort`.
  - `enable_thinking`: `model default` (omitted) / `off` / `on`, sent as `chat_template_kwargs: { enable_thinking }`.
  - `not controllable`: `model default` only.
- **Gemini, by model.** Levels come from a per-model table matched on the id, because support differs within a family.
  - **Focus (owner, 2026-09-13):** the table, examples and test fixtures are built around the current 3.x Flash family — `gemini-3.5-flash`, `gemini-3.6-flash`, `gemini-3.7-flash`, `gemini-3.8-flash` — plus the Flash-Lite ids the repo already ships (`gemini-3.5-flash-lite`, the default; `gemini-3.1-flash-lite`, the persona model). Levels were verified 2026-09-13 (planning facts §C).
  - **Gemini 3.8 and 3.7 Flash:** `model default` / `low` / `medium` / `high`. `minimal` returns an error, so it is not offered.
  - **Gemini 3.6 and 3.5 Flash:** `model default` / `minimal` / `low` / `medium` / `high`.
  - **Gemini 3.5 and 3.1 Flash-Lite:** `model default` / `minimal` / `low` / `medium` / `high`.
  - **Gemini 3.1 Pro:** `model default` / `low` / `medium` / `high`.
  - **No off on 3.x:** thinking cannot be disabled on 3.x, so no `off` is offered. Every 3.x level is sent as `thinkingLevel`.
  - **Documented default, for fixes only:** each row records `defaultLevel`, the level ai.google.dev's thinking page names as the model's default (read twice on 2026-09-13): 3.8 / 3.7 Flash `medium`, 3.6 / 3.5 Flash `medium`, Gemini 3 Flash (`gemini-3-flash-preview`) `high` (its own row or an override, not the 3.x Flash row's `medium`), 3.5 / 3.1 Flash-Lite `minimal`, 3.1 Pro `high`. It decides only whether an overflow at `model default` has a lower rung to suggest (§7). The wire still omits the field at `model default`, so no request depends on it.
  - **Gemma 4:** `model default` / `off` (`thinkingLevel: minimal`) / `on` (`thinkingLevel: high`).
  - **Gemini 2.5 and unknown ids:** `model default` only. The 2.5 `thinkingBudget` control is dropped: the owner directs focus to the current 3.x Flash family, 2.5 is legacy, and a budget branch would be code and tests for a family Google is retiring.
  - **Invariant:** a request never carries both `thinkingLevel` and `thinkingBudget`; Gemini rejects that with a 400. Nothing sends `thinkingBudget`, and a test pins that no Gemini request carries it. The Test action confirms each level.
- **Ollama.** The reasoning setting is stored **per model**, with default `off`. Persona generation's local model uses its own entry.
  - **Values:** `model default` omits `think`; `off` sends `think: false` (today's default, which Ollama accepts even from models that do not think); `on` sends `think: true`.
  - **Rejection:** Ollama rejects `think: true` or a level with a 400 on a model that does not think, and the Test action records it.
  - **Named levels:** `low` / `medium` / `high` can be saved only for a model whose own Test record accepted them. With thinking on, Ollama still enforces `format` on the answer by re-running generation once the answer starts, which costs a second prefill.
- **Defaults** preserve today: Ollama `off`; Gemini and endpoints `model default`.
- **Support.** The Test action records `accepted` / `rejected` per offered level (from wave 5). A level recorded `rejected` refuses the run before it starts. Help text states that a server may accept a level and ignore it, and that this cannot be observed.

### 9. Custom payload

- **Storage.** Stored per engine (`analyzerExtraParamsByEngine.ollama` / `.gemini`) and per endpoint (`extraParams`), edited in Advanced Settings' analyzer section, validated on save as a JSON object.
- **Merge.**
  - **Order:** merged last into the native request.
  - **Scope:** top-level keys replace. The transport's owned containers are merged key by key: Ollama `options`, Gemini `config`, and endpoint `chat_template_kwargs`. The last is merged so a payload key cannot delete the `enable_thinking` value the reasoning setting sends.
  - **Gemini:** a payload is scoped to `config`. Top-level `model` and `contents` are protected, and any other top-level key is refused.
  - **Removal:** `null` removes a key. It is refused on an owned container itself (`options: null`, `config: null`, `chat_template_kwargs: null`).
  - **Output cap keys:** a payload `max_completion_tokens` makes the endpoint transport drop its own `max_tokens`, so the request never carries both.
  - **Validation:** reasoning levels and protected keys are validated when settings are written, never when they are read. `readUserSettings` falls back to defaults for the whole file when its content parses but fails the schema (`user-settings.ts:579-582`), so validating on read could wipe every setting. An *unparseable* file is a separate path — recovered from its `.bak.N` backups, else in-memory defaults with a corruption flag (`:535-554`) — and does not reject. The risk being avoided is a refinement wiping a valid file. The one exception read *does* make is the per-entry endpoint parse: it hooks into `performUserSettingsRead` between the legacy migrations (`migrateLegacyEagerLoadFields`, then #3192's `migrateLegacyAnalyzerModelFields`, `:570-571`) and that whole-file `safeParse` (`:579`), drops only the offending entry, and never sets the corruption flag (which means the file itself was unreadable, not that one entry failed its schema).
  - **Endpoint entries are validated on save (owner rule, 2026-09-13).**
    - **Where:** endpoint create/update, the key write and the settings PUT validate every endpoint field before writing (server 3b, UI 3d). In the settings PUT that check runs after #3192's retired-field rejection (`routes/user-settings.ts:122-130`) and before `writeUserSettings` (`:131`).
    - **Refusal:** a malformed entry is refused with HTTP 400 `{ error, code, issues: [{ path: string[], message }] }`. `path` is an array of segments (`[]` for a refusal naming no single field), and `code` is the machine-readable refusal kind. Issue messages are field-aware templates that state units, never raw zod text, and never echo a key or a field value.
    - **UI:** each issue is shown inline next to its field.
    - Nothing is written, and nothing is silently dropped at save.
  - **Every drop on load is visible (3b).** The read-time drop above stays exactly as planned: only the offending entry, archived first, never a file reset, never `corruptSettingsFile`.
    - **Exposure:** `GET /api/user/settings` returns the dropped entries read-only as `droppedEndpointEntries`, each `{ archiveId: string | null, kind: 'endpoint' | 'key', endpointId?, name?, origin?, issues, droppedAt }`. `issues` are `path: code` strings from the schema, never values. Key entries carry the origin only, and `name` is capped at 80 characters. The field is in `FORBIDDEN_KEYS`, like `corruptSettingsFile`.
    - **Pending archive:** an entry whose archive append has not yet succeeded (P25's append-failure path) is still listed, with `archiveId: null`, because the user must still be told. It cannot be acknowledged until it is archived.
    - **Acknowledge:** `POST /api/user/settings/dropped-endpoint-entries/acknowledge` (operationId `acknowledgeDroppedEndpointEntries`, body `{ archiveIds }`) resolves each id to its archive record's `contentHash` and records those hashes in a sidecar file, `user-settings.invalid-endpoints.acknowledged.json`, beside the archive. The sidecar stores acknowledged content hashes, not `archiveId`s. The archive stays append-only; each archive record gains `archiveId` and a server-only `contentHash`. So the same unchanged entry is archived once and stays acknowledged across restarts, while a changed or new entry shows again. A key row's `contentHash` covers only the origin-only projection plus the endpoint id, never the key. So a changed but still-malformed key under the same origin stays acknowledged. That is accepted, so that no key-derived material is ever on disk. Acknowledgement is serialised. A `null` or unknown id is ignored, not refused. Acknowledged entries are no longer listed.
    - **Banner (3d):** Model Manager → Analyzer endpoints, and Advanced Settings' analyzer section, show a warning for each unacknowledged dropped entry: its name or id, what was wrong, that it was removed to protect the rest of the settings, and that a copy was saved to `user-settings.invalid-endpoints.json`, "next to `user-settings.json` in your workspace folder". It never shows an absolute path: the GET carries none, and an absolute workspace path must not reach a LAN client. "Got it" acknowledges; a changed or new entry shows again. The `console.warn` stays.
    - **Before 3d:** the GET exposure has no UI. That is acceptable because endpoints are not selectable before 3d.
  - **Temperature:** a payload `temperature` / `options.temperature` sets the first attempt's temperature only; the retry policy's temperature applies after the merge (§1).
- **Protected keys,** refused at save **and removed again at merge time**, so a value stored before a rule existed never reaches the wire:
  - **Endpoints:**
    - request shape and parsing: `model`, `messages`, `stream`, `stream_options`, `n`, `stop`, `tools`, `tool_choice`, `response_format`, `grammar`, `json_schema`;
    - reasoning: `reasoning_effort`, `reasoning`, `reasoning_format`, `reasoning_budget_tokens`, `thinking_budget_tokens`, `include_reasoning`, and `chat_template_kwargs.enable_thinking` when `reasoningStyle` is `enable_thinking`.
    - **Amended by #3904 (owner decision):** an endpoint does not record which server it is, so the list also refuses llama.cpp's and vLLM's spellings, plus LiteLLM's `thinking`, of a control Castwright owns (other servers' spellings, e.g. OpenRouter and LM Studio, were not checked): `structured_outputs`, `guided_json`, `guided_regex`, `guided_choice`, `guided_grammar`, `guided_decoding_backend`, `guided_whitespace_pattern` and `structural_tag` (vLLM's structured-output spellings of `response_format`), `thinking_token_budget` (vLLM's reasoning budget) and `stop_token_ids` (vLLM's spelling of `stop`). `chat_template_kwargs.enable_thinking` is now refused unless `reasoningStyle` is `not_controllable`, not only under `enable_thinking`, because vLLM lets an explicit `enable_thinking` override `reasoning_effort`; LiteLLM's top-level `thinking` (e.g. `{"type":"enabled","budget_tokens":16000}`) is gated on exactly the same condition (owner decision 2, 2026-10-31); an absent style fails closed. **Extended by #3921:** LiteLLM's request-body `additional_drop_params` and `drop_params` are always refused (not style-gated), because a request value wins over the proxy's deployment config and the first can strip any owned control while the second silently sends a request without a parameter the target rejects; dropping unsupported parameters and fallbacks belong in the proxy's own config. The same PR's review round also refuses, always, `extra_body` (the OpenAI SDK merges it over the body, so it can replace any owned control), `fallbacks`, `context_window_fallbacks` and `content_policy_fallbacks` (a fallback target is applied over the request on retry, re-carrying a refused key or replacing `model`), `output_config` (its `effort` outranks `reasoning_effort`) and `router_settings_override` (the proxy lifts the three fallback keys out of it into the request); `reasoning`, its sibling carrier, was already protected. Read from LiteLLM `main` at `837f36e8`, not tested on a live proxy.
  - **Ollama:** `model`, `messages`, `stream`, `format`, `think`, `keep_alive`, `tools`, `options.num_ctx`, `options.num_gpu`, `options.main_gpu`, `options.stop`.
  - **Gemini:** the payload is an **allowlist** of `config` keys: `temperature`, `topP`, `topK`, `maxOutputTokens`, `presencePenalty`, `frequencyPenalty`, `seed`, `safetySettings`. Every other key is refused, including `httpOptions`, whose `baseUrl`, `headers` and `extraBody` would let a payload redirect the API key or reinject any protected field. The installed SDK applies `config.httpOptions` per request.
- **Stale stored values:** a stored reasoning level the current table no longer offers refuses the run before its first call, with the setting named, rather than failing inside a request. Settings are read per call, so a level saved during a run applies from the next call. A value no save can produce (a hand-edited file) that reaches a call mid-run fails that call with the same coded refusal.
- **Saves replace maps whole:** a settings save replaces each sent map (`analyzerReasoningByEngine`, `analyzerExtraParamsByEngine`) as a whole, so an engine left out of a sent map loses its entries. An endpoint update judges its level and payload only when that value or its reasoning style changes, as the settings save does.
- **Test action:** Test probes include the configured payload, so a record describes the request a run sends.
- **Unprotected output keys.** Endpoint `max_tokens` / `max_completion_tokens`, Ollama `options.num_predict` and Gemini `config.maxOutputTokens` are allowed. Setting or removing one disables Auto for that engine or endpoint, and the run label shows it. The payload value also becomes the capacity model's output cap, which the reasoning-overflow rule and the request-cap chunk budget use, so the wire and the budget never disagree. Context-family chunk budgets do not depend on the output cap.
- **Privacy.**
  - **Label:** shows "+ custom params".
  - **Logs and files:** the payload is excluded from logs and persisted analyzer files.
  - **Upstream errors:** before logging or display, every payload string value of 8 or more characters is replaced wherever it appears in upstream error text (`ollama.ts:713-716`, `gemini.ts:853-860`, the failure detail at `failure-taxonomy.ts:410-427`). Shorter values (`"json"`, `"auto"`) are not redacted, because they would blank ordinary words in the provider's message.

### 10. Persona generation

- **Engine setting.** `analyzer.personaGeneration.engine` becomes a model-id-style selection: `local` / `gemini` / any `openai:<endpointId>::<model>`. It uses the `'analyzer-engine'` knob type, which now arrives in PR 3d with the fallback target (§4); wave 4 reuses it.
- **Transport.** `generatePersonaViaOllama` and the Gemini persona call become transport calls through the runner's free-text path (no structured output), with the limiter, reasoning setting and custom payload applied. The payload's output-cap keys (`max_tokens`, `max_completion_tokens`, `n_predict`, `options.num_predict`, `config.maxOutputTokens`) are dropped from a persona request before the merge, so a persona keeps its own output length. Its other payload keys apply.
  - **Request shape:** a free-text request sends only what today's persona calls send. The Gemini call has no temperature, system instruction, output cap or JSON mode (`voice-style.ts:216-220`). The Ollama call stays non-streaming, keeps its keep-alive, CPU placement and 600 s bound, and keeps its slot-leak guarantee (`ollama-timeout.test.ts:149-215`).
  - **Length stops:** a persona reply cut off by a length stop with answer text is kept, as today.
  - **Behaviour changes** (A5), each announced in the release notes:
    - Gemini persona calls gain the shared transport retry (429, 5xx, idle stream), which today's single `generateContent` call lacks.
    - A blocked Gemini reply fails as `GeminiContentBlockedError` (`analyzer-content-blocked`). Today the empty text reports the empty-persona error.
    - A reply that is only an unterminated `<think>` block is the empty-persona error. Today that text is saved, because `cleanPersona` strips only a closed block.
    - A length stop with no answer and reasoning evidence fails as `analyzer-reasoning-overflow`. The evidence is Ollama's `thinking` or an unterminated `<think>` on any engine, and from wave 5 the thought tokens of a Gemini level that asks for thoughts. Today it is the empty-persona error. A Gemini persona at its default level asks for no thoughts, so its thought-token count is not evidence.
- **Unchanged.** The "no silent cross-provider fallback" rule in its help text (`registry.ts:1175`) is unchanged: persona generation never falls back, whatever the analyzer fallback target (§4).

## Data flow (one analyzer call)

1. **Selection.** The route resolves engine/endpoint + model exactly as `selectAnalyzerForPhase` does (`select-analyzer.ts:86-124`: env → per-run phase pick → request model → saved Advanced override → default), capacity, and that engine/endpoint's settings. Pre-run checks:
   - the endpoint exists;
   - the key origin matches;
   - the Test record does not mark the configured mode or level rejected.
2. **Chunking.** The chunker sizes the chapter from capacity, using the family's formula and the pass's ceiling.
3. **Request.** The runner builds messages and the adapted structured-output request.
4. **Send.** The transport:
   - acquires limiter and concurrency, then starts the ceiling;
   - merges the custom payload last, then applies retry-owned values;
   - sends, streams, and normalises `finish` and reasoning evidence;
   - classifies aborts, per decision 1c, before handing over any text.
5. **Parse.** The runner strips `<think>`, repairs, validates and retries under the transport's retry policy.
6. **Outcome.**
   - `length` splits, except for an empty answer with reasoning evidence, which fails as reasoning overflow.
   - An unreachable failure from Ollama or an endpoint falls back, one hop, to the configured `analyzer.fallback.target`, unless that target is `off` or unusable (§4).
   - A reasoning overflow stops the run's new spend, and the failure lists how to fix it (§7).
   - A caller abort ends quietly.
   - Everything else maps to a failure-taxonomy code.

## Error handling summary

| Condition | Behaviour |
|---|---|
| Caller abort (pause, disconnect) | `AnalysisAbortedError`, dropped quietly as today |
| Unreachable (1c classification) | `AnalyzerUnreachableError` → one-hop fallback to the configured `analyzer.fallback.target`, unless it is `off`, is `local` with a `local` primary, is the endpoint primary itself, is `gemini` with no key, or names a missing endpoint (skipped at run time with a warning); else a hard fail naming the endpoint. A target that is also unreachable fails naming both |
| Ceiling, or timeout after connecting | `analyzer-timeout`, never a fallback |
| Stream ended without a finish reason | `AnalyzerStreamIncompleteError`, retried like an idle stream |
| 401/403, or key origin mismatch | `auth`, naming the engine/endpoint key |
| Any 400 | `analyzer-request-rejected` with the redacted provider error and the request-shaping settings named; no retry-without |
| Configured mode/level recorded as rejected by Test | Run refused before its first call |
| Endpoint id missing (env or per-run pick) | `analyzer-endpoint-missing` before the first call |
| 429 / 5xx / idle stream | Shared retry helper; limiter records rejections; Ollama 5xx keeps today's taxonomy outcome |
| `length` finish with answer text, or empty with no reasoning evidence | `AnalyzerTruncatedError` → chunk split |
| `length` finish, empty answer, reasoning evidence | `analyzer-reasoning-overflow`, no split; the run starts no new calls, and the failure carries "How to fix" `fixes` |
| Validation fails after retry | `analyzer-invalid-output`, mode-aware hint |
| Invalid payload / protected key / owned container nulled / endpoint still referenced by settings / unload URL off-origin / missing context size / malformed endpoint field / fallback target naming a missing endpoint, or `gemini` with no key | Refused at save (400; an endpoint refusal is `{ error, code, issues }`) |
| Endpoint entry fails its schema when settings load | Dropped and archived, never a file reset; listed in `droppedEndpointEntries` and shown as a banner until acknowledged |

## Testing

- **Characterisation before wave 1 (1a).** Pin each runner difference listed in §1 and the taxonomy outcomes for Ollama 400/404/500/503. This includes a new `gemini.test.ts` assertion on the retry request's replayed turn and temperature.
- **Transport contract suite (Ollama and Gemini in 1b; OpenAI in 3b).** It runs against all three transports over a **real `http.createServer` and a real undici `Agent`**, following `server/src/analyzer/ollama-timeout.test.ts:61,112-114`; a stubbed `fetch` would bypass the dispatcher and could not fail. Every case asserts the **error class**, not just that the call ended:
  - streamed text and `finish` mapping;
  - a refused port and an unroutable host → `AnalyzerUnreachableError`;
  - a post-connect stall → `AnalyzerTimeoutError`;
  - a **long silent prefill** that must not time out before the ceiling;
  - a **header-then-silence** server that the ceiling ends → `AnalyzerTimeoutError`, with the semaphore released;
  - a **caller abort mid-stream** → `AnalysisAbortedError`, never parsed text;
  - a stream that closes without `finish_reason` → `AnalyzerStreamIncompleteError`;
  - a server that drops the socket mid-stream → `AnalyzerStreamIncompleteError`;
  - an error event inside an open stream → `AnalyzerHttpError` with status 0, sent once;
  - a ceiling that fires before headers (the SDK throws `APIUserAbortError`) → `AnalyzerTimeoutError`;
  - `reasoning_content` and `reasoning` deltas keeping the idle watchdog alive and setting `reasoningSeen`;
  - ceiling time not charged while the call waits on the semaphore.
- **Runner.** Existing `ollama.test.ts` / `gemini.test.ts` stage behaviours move to runner tests without weakening assertions (1b). Also:
  - the `<think>` strip, including the unterminated case (1b);
  - reasoning overflow versus truncation, including an empty Gemma `MAX_TOKENS` with no reasoning evidence still splitting (2b);
  - a 400 producing `analyzer-request-rejected` with no second request (3b);
  - pre-run refusal from a Test record (3c);
  - a payload temperature not overriding the retry temperature (5b);
  - the persona free-text path (4).
- **Test action (3c; the level step in 5a).**
  - A failing control request records nothing as `rejected`.
  - The marker-key probe → `enforced` / `ignored` / `rejected`.
  - Records are discarded after a base-URL change.
  - `scope: 'all'` request counts.
- **Pure functions.**
  - Schema adapters, including a snapshot of `dropped` for every stage schema per provider (3b).
  - The id-grammar table, run against every listed `:` site (3a).
  - Catalog merge and fallback, and served-context prefill field selection (3c).
  - Limiter resolution order, including the map-read test (3c).
  - Capacity and budgets, with the pinning test captured from `main` (2a); Auto output tokens (Gemini 2b, endpoints 3b).
  - The reasoning level sets per style and family, and that no Gemini request carries `thinkingBudget` (5a).
  - Fallback target resolution (env, saved override, legacy `allowCloudFallback`, default) and each no-wrap case of `fallbackSelectionFor` (3d).
  - `reasoningOverflowFixes` per engine, and the guard `failure-taxonomy-fixes.test.ts` that every `settingKey`, `endpointField.field` and `wikiPage` exists (2b; extended in 3b, 5a and 5b).
  - Payload merge, protected keys, owned-container null refusal, and redaction length rule (5b).
  - Key-origin matching; unload URL `{model}` substitution (3b).
- **Eviction (3d).** No unload POST while an endpoint call is in flight or a run using the endpoint is active (the run-level mark). An unload POST only for a matching card. Ollama keeps its own latch; the endpoint lever has none, and an endpoint idle only at a later poll is still asked, with every model of a `{model}` URL still eligible after a mid-loop busy skip. At most one POST per (endpoint, model) per admission, a hang included. A 2xx, or an answer saying the model is not running / not loaded, removes the model from the served set; a 404 is a failure and the model stays (#4980). Capacity is re-probed after an unload. Tests drive several endpoints, several models and several polls, not a single stub.
- **Routes.**
  - `GET /api/analyzer/models` and the Test action (3c), and Detect (3b).
  - Endpoint CRUD, including these refusals: delete-while-referenced, missing context, off-origin unload URL (3b).
  - The per-endpoint key write and settings validation, including a 400 with `issues` for a malformed endpoint on every write path (3b).
  - `droppedEndpointEntries` on the settings GET, and its acknowledge route (3b).
- **E2E (Playwright, mock mode).**
  - Add an endpoint (context size required) and pick its model in the picker; the run label shows mode and "schema (not enforced)" from a mocked Test record (3d.9), and "+ custom params" (5b, Task 5.12 extends the same spec).
  - The GPU guard prompts for an endpoint on the TTS card and not for one on another card (3d.9).
  - Editing the host prompts for the key (3d.9).
  - A reasoning-overflow failure shows its "How to fix" links, and a setting link focuses that Advanced Settings row (a new 2b Playwright task).
  - The fallback target, a dropped endpoint entry's banner until "Got it", and a fix's endpoint deep link (3d.9).
- **Mutation proofs** for each resolver, adapter, classifier and guard, per repo practice, in the wave that adds it.

## Documentation

- **Endpoints wiki page (owner rule, 2026-09-13).** `docs/wiki/OpenAI-Compatible-Analyzer-Endpoints.md` is written in PR 3d, when endpoints become selectable. It is extended in 5a (reasoning style per server) and 5b (custom payload examples per server).
  - **Outline:**
    1. what an endpoint is, and when to use one instead of local Ollama or Gemini;
    2. the fields: name; base URL; API key and the origin rule; the `openai:<endpointId>::<model>` id; context size (required; how List models and Detect prefill it); GPU card (`none` / `any` / `cuda:N`, and why it matters for TTS eviction); unload URL with `{model}` and the all-models warning; concurrency; request ceiling; structured output mode; max output tokens (Auto); max input tokens per request;
    3. one setup section per server;
    4. fallback (§4);
    5. chunk size (§6);
    6. "When a model thinks past its output limit" (the section §7's endpoint fixes name);
    7. a troubleshooting table: unreachable vs a 502 or reset; key origin mismatch; a 400 naming a token limit; "schema (partial)" / "schema (not enforced)"; dropped malformed entries (§9).
  - **Servers:** llama.cpp (llama-server), llama-swap, LM Studio, vLLM, LiteLLM, OpenRouter. Each section gives:
    - when to pick it;
    - a complete, copy-pasteable launch command or config file;
    - the exact base URL, key handling, the context size to enter and where it comes from;
    - the GPU card setting, the unload URL (or "none"), and the structured-output mode that works;
    - reasoning style (5a) and custom payload examples (5b);
    - pitfalls, with the exact error the user sees and the fix.
  - **Examples are verified, never invented:** each is checked at implementation time against that tool's current documentation, and against the planning-facts probe findings where they exist. Each example block records the tool version it was checked against.
  - **Linked from:** `docs/wiki/_Sidebar.md`; `docs/wiki/Analysis-and-the-Analyzer.md` "Choosing an analyzer"; `docs/wiki/Advanced-Settings.md` §4 "Analyzer models & endpoints"; the endpoint form's help link in Model Manager; and the overflow fix links (§7).
- **Advanced Settings wiki.** A PR that adds or changes an Advanced Settings knob updates the matching section of `docs/wiki/Advanced-Settings.md` in the same PR: for example the thinking window, request ceiling and lifted input-cap maximum in 2b, and the fallback target in 3d. `scripts/tests/knob-docs-sync.test.mjs` (#2012) already fails when a registry knob's label has no row there, and asserts the "— N knobs across M groups" count in `Advanced-Settings.md:14`, which 2b (two knobs) and 3d (one) each update.
- **Privacy help topics (3d).** In `src/data/help-topics.ts`, `is-my-data-private` (`:331-342`; its Gemini sentence `:338-341`) says the one thing that can leave the machine is the optional Gemini analyzer, used only when the local model isn't running. 3d rewrites it, `does-it-work-offline` (`:344-355`) and `picked-local-but-ran-on-gemini` (`:319-329`), so the copy names every path by which text can leave the machine:
  - Gemini analysis;
  - a remote analyzer endpoint;
  - a fallback target once it activates;
  - Gemini TTS when chosen (`server/src/tts/gemini.ts`);
  - persona generation, which has its own engine (`analyzer.personaGeneration.engine`, `registry.ts:1171`, default `gemini`) and sends dialogue quotes;
  - cloud escalation (`analyzer.structure.escalation: 'cloud'`, `registry.ts:1325`).
  - **Offline topic:** it keeps main's persona sentence (`:352-354`) and never re-adds "Voice design follows the same analyzer engine".
  - **`picked-local-but-ran-on-gemini`:** its "turn off Cloud fallback in analyzer settings" points at Advanced Settings → Analyzer fallback instead, with a guard or test case.
  - **No "keep local" switch:** a single keep-everything-local switch stays out of scope, and the owner is told.
- **Analyzer wiki.** 2b adds the "When a model thinks past its output limit" section to `docs/wiki/Analysis-and-the-Analyzer.md`.
- **Publishing.** The wiki is published by `npm run wiki:sync` (`scripts/sync-wiki.mjs`), a manual step after merge; each PR's post-merge checklist says so.

## On-box acceptance owed (register rows)

- **Live structured output:** the Test action, plus a real chapter in `schema` mode, on `gemma-*`, `gemini-*` and a llama-swap endpoint with thinking on and off. Record:
  - the Test's `enforced` / `ignored` result against observed conformance;
  - what the Gemini adapter drops;
  - Gemini `schema` attribution quality against `json`.

  This row gated Gemini's `schema` default. The owner closed it on 2026-12-29 without the measurement: making `schema` the default is not planned, and would need a measurement first.
- **Thinking-model output:** `gemini-3.6-flash` on a 20,000-character chapter with Auto output. Record time to first chunk and whether thought summaries stream during thinking, plus idle retries, truncation, reasoning-overflow and request counts, against the 8192 baseline.
- **Long silent prefill:** a llama-swap endpoint on the slower card with a 64k+ prompt completes within the default ceiling, without timeout or fallback.
- **Same-card eviction:** a llama-swap endpoint with `gpu` set to one card and a per-model unload URL.
  - With the analyzer idle, a Qwen TTS load on that card evicts it instead of failing with out-of-memory.
  - A TTS load on the other card does not evict it.
  - During a run, no unload happens and the guard prompts.
- **Context overrun after a fallback switch:** after a switch to a smaller-context Ollama target and to a llama.cpp endpoint target, observe what happens when prompt plus output approach the served context (context shift, stop or error), and confirm the pre-send guard leaves room to answer.
- **Capacity recalibration:** a large-context local model on a 16 GB card, comparing chunk counts, truncation rate and attribution quality against today's defaults. It also compares Ollama `num_ctx` against `/api/show` native context for short-context tags, before any capacity default changes.

## Sequencing

Each wave is its own plan section. A wave may land as several PRs; nothing is offered in a picker before its wave's last PR.

- **Wave 0 (cleared 2026-09-13):** #3139 (PR #3163) and #3141 (PR #3192, merged at `80be2f1d`). Wave 1 can start; its first task re-derives every citation against post-#3192 `main`.
- **Wave 1:** characterisation tests, then the shared runner + Ollama/Gemini transports + typed `AnalyzerHttpError` (taxonomy outcomes unchanged) + `<think>` strip. Behaviour-preserving apart from the strip.
- **Wave 2:** capacity model + max output tokens (Gemini Auto, with thought summaries, the first-chunk timeout and the request ceiling, per §7) + the reasoning-overflow rule, on today's engines, with the pinning test (decisions 6, 7).
- **Wave 3:** endpoints become selectable for analysis in this wave's last PR. It covers decisions 1b, 1c, 2, 2b, 3, 3b, 3c, 4 and 5:
  - OpenAI transport;
  - endpoints (required context size with Detect, key origin binding, card picker);
  - id grammar and every `:` site;
  - catalogs;
  - structured output with adapters;
  - the Test action (structured output only);
  - GPU guards, in-flight accounting and eviction;
  - the fallback target in Advanced Settings, dropped-entry visibility, limits and concurrency;
  - the endpoints wiki page.
- **Wave 4:** persona generation (decision 10).
- **Wave 5:** reasoning settings, control styles, and their Test coverage + custom payload (decisions 8, 9).
- **After measurement:** Gemini `schema` default; any capacity default change.

## Verified during planning (2026-09-11)

Sources:
- **Ran:** `openai` 7.15.0 with `undici` 8.10.0 on Node 24.15 against local test servers.
- **Read:**
  - source at llama.cpp `451b89ba`, llama-swap `41ec321b`, Ollama `b68b112b`, vLLM `5c642796` and LiteLLM `362033cb`;
  - Gemini's docs and the installed `@google/genai` 2.19.0 types.

Findings:
- **`openai` + `undici`.**
  - Streaming works with `fetch: undici.fetch` plus the dispatcher; Node's global fetch rejects that `Agent`.
  - Aborts and cause chains behave as §1's classification lists.
  - The SDK `timeout` clears when headers arrive.
  - Unknown request keys (`chat_template_kwargs`, `top_k`, `reasoning_effort`) reach the wire untouched.
  - Reasoning deltas and the usage chunk are yielded as sent, and `models.list()` keeps unknown fields.
  - Port 9 cannot be used in a connect-timeout test: undici refuses it as a "bad port".
- **llama.cpp.**
  - Streaming headers are sent when a slot starts the prompt.
  - `/props` `n_ctx` and `/v1/models` `meta.n_ctx` are the per-slot served context; `meta.n_ctx_train` is training context.
  - `reasoning_effort` is not validated, and `none` turns thinking off.
  - The key is read from `Authorization` or `X-Api-Key`, and `/props` and `/v1/models` require it.
  - #20345 is closed with a fix, but recurrence is reported and #27279 is open.
- **llama-swap.**
  - `/props?model=` and `/upstream/<model>/props` load the model.
  - `POST /api/models/unload/{model}` unloads one model and needs the key.
  - Context fields in its `/v1/models` come only from its own config.
- **vLLM:** streams reasoning as `reasoning`; `reasoning_effort` accepts `none` to `max`.
- **OpenRouter:** streams a `reasoning_details` array.
- **LM Studio:** rejects `response_format: json_object` with a 400 (user reports); its served context is `/api/v1/models` `loaded_instances[].config.context_length`.
- **Ollama.**
  - A name contains `::` only in a host segment, which is followed by `/`.
  - `think: false` is accepted by models that do not think; `think: true` or a level returns 400 on them.
  - Levels are `low` / `medium` / `high` / `max`.
  - `format` with thinking on is enforced through a second prefill.
- **Gemini.**
  - Thought summaries are documented as "rolling, incremental summaries during generation" (documentation only).
  - Levels differ per model (§8); sending both `thinkingLevel` and `thinkingBudget` is a 400.
  - Re-verified 2026-09-13 (planning facts §C): 3.8 / 3.7 Flash reject `minimal`; 3.6 / 3.5 Flash and 3.5 / 3.1 Flash-Lite accept it; 3.1 Pro has no `minimal`; no 3.x model can turn thinking off; the thinking page documents the defaults as `medium` for 3.8 / 3.7 and 3.6 / 3.5 Flash, `minimal` for Flash-Lite and `high` for 3.1 Pro (read twice; an earlier `low` read for 3.8 / 3.7 was wrong).
  - `models.list()` has `inputTokenLimit`, `outputTokenLimit`, `supportedActions` and `thinking`, but no modality field.
  - Unsupported `responseJsonSchema` keywords are documented as ignored; size limits are not published.
  - `thoughtsTokenCount` sits in `usageMetadata`, and `maxOutputTokens` includes thinking tokens.
  - `gemini-3.6-flash` and `gemini-3.5-flash-lite` each have a 65,536-token output limit.
  - Free-tier limits are not published.
- **`'local'` comparisons and `:` sites.** They are classified in the plan's table. The re-grep added `src/components/model-pull-status.tsx:294` and `src/components/setup/step-analysis.tsx:21,75-76`.

## Still owed (on-box, carried as plan gate tasks and register rows)

- How long Gemini thinking models take to their first chunk on real chapters, and whether thought parts arrive during thinking. The wave 2 on-box row measures this from the transport's logs to tune `analyzer.gemini.thinkingIdleTimeoutMs` (within its 290 s maximum); it does not gate the wave.
- Per-model llama.cpp schema enforcement while thinking. The Test action and the live structured-output row cover it.
- Gemini's response to the largest stage schema's size and nesting. The same Test action and row cover it.

## Decisions owed outside #3084

- **Gemini 3.x temperature policy.** Found in passing on 2026-09-13; recorded here, not implemented by #3084.
  - **Google's guidance:** Google recommends temperature 1.0 for all Gemini 3 models: "Changing the temperature (setting it below 1.0) may lead to unexpected behavior, such as looping or degraded performance" (ai.google.dev/gemini-api/docs/gemini-3).
  - **Google Cloud:** its Gemini 3.8 Flash developer guide says temperature, top_p and top_k are ignored by the backend (docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-3-8-flash).
  - **Castwright today:** `analyzer.gemini.temperature` defaults to 0.2 (`registry.ts:61-69`), and the Gemini validation retry replays at that temperature (`gemini.ts:484-493`).
  - **The decision owed:** keep 0.2, default to 1.0, or send no temperature to 3.x. The evidence is in planning facts §C.
  - **Recommendation (2026-09-17, for whoever takes the decision):** make it model-family-aware — **send no temperature to `gemini-3.*`**, and **keep 0.2 for `gemma-*`**. One rule satisfies both of Google's statements (keep the 1.0 default; strip the field for 3.8 Flash), and `gemma-*` is where a low temperature is both useful and unwarned-against. The knob stays overridable. Two things ride along: the registry help text ("lower values reduce run-to-run variance and stay closer to the schema") is folk reasoning that was never measured here and should be corrected with the change, and schema conformance is already carried by `responseMimeType`/`responseSchema` plus parse-and-validate-with-retry, not by temperature. The real cost of raising it is more run-to-run variance in extraction across re-analyses, which is a judgement call for a book pipeline — hence a decision, not a fix. It cannot be proven in a PR (it wants a real book on `gemini-3.5-flash-lite`, 0.2 vs no-temperature, comparing loop/truncation rate and extraction stability), so it owes an on-box row when taken.
