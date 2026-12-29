import type { ConfigGroup, ConfigKnob } from './types.js';

export const GROUPS: ConfigGroup[] = [
  { id: 'analyzer-sampling', label: 'LLM sampling parameters', help: 'Temperature and token limits for the analysis model.', risk: 'medium', collapsedByDefault: false },
  { id: 'analyzer-chunking', label: 'Analyzer chunking & truncation guards', help: 'How chapters are split and how truncation/loops are detected.', risk: 'medium', collapsedByDefault: false },
  { id: 'analyzer-prompts', label: 'Analyzer prompts & skills', help: 'The instructions sent to the analysis model. Editing forks a local copy.', risk: 'high', collapsedByDefault: true },
  { id: 'analyzer-models', label: 'Analyzer models & endpoints', help: 'Which model/endpoint runs the analysis.', risk: 'medium', collapsedByDefault: false },
  { id: 'tts-engine', label: 'Voice engine & device', help: 'Voice engine device, language, and preload behaviour.', risk: 'high', collapsedByDefault: true },
  { id: 'tts-batching', label: 'Voice batching & throughput', help: 'Batch sizing and generation concurrency.', risk: 'medium', collapsedByDefault: false },
  { id: 'qa-gates', label: 'Per-sentence QA gates', help: 'Acoustic and ASR checks applied before assembly.', risk: 'low', collapsedByDefault: false },
  { id: 'audio-loudness', label: 'Audio loudness targets', help: 'EBU R128 normalization targets.', risk: 'low', collapsedByDefault: false },
  { id: 'gpu-lifecycle', label: 'GPU arbitration, memory & lifecycle', help: 'Idle-eviction TTLs, the per-device VRAM reserve, and sidecar recycle/restart thresholds. Footguns live here.', risk: 'high', collapsedByDefault: true },
  { id: 'rate-limits', label: 'Analyzer rate limits', help: 'Per-model request/token/day caps for Gemini models and OpenAI-compatible endpoints. Edit them in the per-model table in this section; GEMINI_{RPM,TPM,RPD}_<slug> env vars still win for Gemini ids.', risk: 'low', collapsedByDefault: false },
  { id: 'lan-access', label: 'LAN access & device tokens', help: 'Lifetime of browser/device authorizations minted from Admin.', risk: 'low', collapsedByDefault: false },
  { id: 'analyzer-structure', label: 'Dialogue-structure attribution', help: 'Deterministic structure engine that corrects/flags stage-2 attributions.', risk: 'medium', collapsedByDefault: false },
];

export const KNOBS: ConfigKnob[] = [
  // ── analyzer-sampling ────────────────────────────────────────────────────
  {
    key: 'analyzer.ollama.temperature',
    env: 'OLLAMA_TEMPERATURE',
    group: 'analyzer-sampling',
    label: 'Ollama temperature',
    help: 'Sampling temperature for the first analysis attempt; lower values stay closer to the schema.',
    type: 'number', min: 0, max: 2, step: 0.1,
    default: 0.2, // ← DEFAULT_TEMPERATURE in analyzer/ollama.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.ollama.retryTemperature',
    env: 'OLLAMA_RETRY_TEMPERATURE',
    group: 'analyzer-sampling',
    label: 'Ollama retry temperature',
    help: 'Temperature used on invalid-JSON retries to escape the failure path.',
    type: 'number', min: 0, max: 2, step: 0.1,
    default: 0.6, // ← INVALID_JSON_RETRY_TEMPERATURE in analyzer/ollama.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.ollama.numPredict',
    env: 'ANALYZER_NUM_PREDICT',
    group: 'analyzer-sampling',
    label: 'Ollama num_predict',
    help: 'Output-token cap for Ollama; -1 means predict until context window fills.',
    type: 'integer', min: -1, step: 1,
    default: -1, // ← resolveNumPredict() default in analyzer/ollama.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.gemini.maxOutputTokens',
    env: 'ANALYZER_MAX_OUTPUT_TOKENS',
    group: 'analyzer-sampling',
    label: 'Gemini max output tokens',
    help: "Per-request output-token cap for Gemini, including the model's thinking tokens. 0 = Auto: the model's own output limit from Gemini's model list (8192 when the list is unavailable). A value above the model's limit is clamped to it; any other value is sent as set.",
    type: 'integer', min: 0, max: 1_048_576,
    default: 0, // ← 0 = Auto; resolved by resolveGeminiMaxOutputTokens() in analyzer/capacity.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.gemini.temperature',
    env: 'GEMINI_TEMPERATURE',
    group: 'analyzer-sampling',
    label: 'Gemini temperature',
    help: 'Sampling temperature for cloud Gemini/Gemma analysis; lower values reduce run-to-run variance and stay closer to the schema.',
    type: 'number', min: 0, max: 2, step: 0.1,
    default: 0.2,
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.gemini.maxInputTokensPerRequest',
    env: 'ANALYZER_MAX_INPUT_TOKENS_PER_REQUEST',
    group: 'analyzer-sampling',
    label: 'Gemini max input tokens per request',
    help: 'Per-request INPUT-token cap for cloud analyzer passes (stage-1, stage-2, script-review/emotion/instruct). Body chunks are sized to the smaller of this and the model TPM (Gemma free tier = 16000/min), so the system prompt + roster fit even when this is set higher than a given model allows. Raise it for a model with more headroom (Gemini 3.x accepts up to 1,000,000 input tokens). Feeds the request-cap family\'s body sizing (cloudBodyCharBudget): stage 1 sizes its body from this alone (no further ceiling); stage 2 and the output-heavy passes additionally cap the result at their own char ceiling (analyzer.stage2.chunkCharBudget / analyzer.gemini.outputHeavyChunkChars). Default 12000.',
    type: 'integer', min: 1000, max: 1_000_000,
    default: 12000,
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.ollama.structuredOutput',
    env: 'ANALYZER_OLLAMA_STRUCTURED_OUTPUT',
    group: 'analyzer-sampling',
    label: 'Ollama structured output',
    help: '"schema" (default) sends the stage\'s JSON schema as Ollama `format`, so the model can only produce JSON of that shape. "json" asks only for syntactically valid JSON. "off" sends no format. Every reply is still validated against the full schema and retried once in every mode. A mode the server rejects fails the run as "analyzer rejected the request" — it is never dropped silently.',
    type: 'enum', options: ['schema', 'json', 'off'],
    default: 'schema', // ← today's Ollama request: format = the stage schema (ollama.ts:644 at 80be2f1d; Part 3 re-pin: every ollama.ts line +1 from 46e62a34, import hunk at :40)
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.gemini.structuredOutput',
    env: 'ANALYZER_GEMINI_STRUCTURED_OUTPUT',
    group: 'analyzer-sampling',
    label: 'Gemini structured output',
    help: '"json" (default) sets responseMimeType application/json only — today\'s request. "schema" also sends the stage schema as responseJsonSchema, reduced to the keywords Gemini documents (length, pattern and non-integer exclusive-minimum constraints are dropped and listed in the debug log). "off" sends neither. Every reply is still validated against the full schema and retried once in every mode. One exception: while no mode is set (no environment value and no saved setting), the short stage-2 reply on a gemini- model is sent as "schema", unless a model Test recorded "schema" as rejected. A mode you set applies to that reply too, "json" included.',
    type: 'enum', options: ['schema', 'json', 'off'],
    default: 'json', // ← today's Gemini request: responseMimeType only (gemini.ts:729 on 46e62a34)
    explicitDefaultMatters: true,
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.gemini.thinkingIdleTimeoutMs',
    env: 'GEMINI_THINKING_IDLE_MS',
    group: 'analyzer-sampling',
    label: 'Gemini thinking idle timeout (ms)',
    help: "How long a Gemini analysis request may stay silent before its answer starts: the wait for the first streamed chunk, and each gap between the model's thought summaries. Automatic = 2 minutes (0, 120000 ms) for thinking models (Gemini 2.5 Pro and 2.5 Flash, and every Gemini 3.x model); non-thinking models keep the 45 s stream idle window. A positive value applies to every Gemini model. Raise it if long thinks time out; when this window runs out the request fails as analyzer-timeout and is not retried, while a model that does not think, at the automatic value, keeps today's idle retry instead. Once the answer starts, the 45 s idle window applies whatever this is set to. Maximum 290000 (290 seconds): a deliberate local ceiling on how long a single request may stay silent.",
    type: 'integer', min: 0, max: 290_000,
    default: 0, // ← 0 = automatic; resolved by resolveGeminiThinkingIdleTimeoutMs() in analyzer/transports/gemini-transport.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.gemini.requestCeilingMs',
    env: 'ANALYZER_GEMINI_REQUEST_CEILING_MS',
    group: 'analyzer-sampling',
    label: 'Gemini request ceiling (ms)',
    help: "Absolute time limit for one Gemini analysis request attempt, counted after rate-limit waits and including the wait for the first chunk. A request that reaches it fails as analyzer-timeout and is not retried. Default 1800000 (30 min).",
    type: 'integer', min: 60_000, max: 14_400_000,
    default: 1_800_000,
    apply: 'live', risk: 'medium',
  },

  // ── analyzer-chunking ─────────────────────────────────────────────────────
  {
    key: 'analyzer.stage2.chunkCharBudget',
    env: 'STAGE2_CHUNK_CHAR_BUDGET',
    group: 'analyzer-chunking',
    label: 'Stage-2 chunk char budget',
    help: 'Maximum characters per stage-2 attribution chunk before the chapter is pre-emptively split. This value is the ceiling for BOTH families: local (context-family) engines derive max(1000, min(analyzer.stage2.localInputFraction × Ollama num_ctx × ~2 chars/token, this ceiling)); cloud (Gemini) engines derive min(this ceiling, the body sized from analyzer.gemini.maxInputTokensPerRequest).',
    type: 'integer',
    default: 9000, // ← DEFAULT_STAGE2_CHUNK_CHAR_BUDGET in analyzer/stage2-chunk.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.stage2.localInputFraction',
    env: 'ANALYZER_STAGE2_LOCAL_INPUT_FRACTION',
    group: 'analyzer-chunking',
    label: 'Stage-2 local input fraction',
    help: 'Fraction of local num_ctx reserved for stage-2 INPUT (rest is output — per-sentence JSON, which scales with section size). Lower it for a verbose local model whose output overflows the window (qwen3.5:4b / gemma4-e4b). Default 0.3. Feeds the max(1000, min(fraction × num_ctx × ~2 chars/token, analyzer.stage2.chunkCharBudget)) formula above; local engines only — Gemini ignores this knob. OpenAI-compatible endpoints use it too: Stage 2 chunks are at most this fraction × the endpoint\'s Context size × 2 chars/token, capped by the pass ceiling, and an endpoint\'s Max input tokens per request (or its TPM limit, whichever is smaller) lowers that further. Both endpoint fields are edited in Model Manager → Analyzer endpoints.',
    type: 'number', min: 0.1, max: 0.9, step: 0.05,
    default: 0.3,
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.stage1.chunkCharBudget',
    env: 'STAGE1_CHUNK_CHAR_BUDGET',
    group: 'analyzer-chunking',
    label: 'Stage-1 chunk char budget',
    help: 'Maximum characters per stage-1 cast-detection chunk before the chapter is split. Local (context-family) engines derive the effective budget as max(2000, min(analyzer.stage1.localInputFraction × Ollama num_ctx × ~2 chars/token, this ceiling)), so a large or non-Latin chapter can never overflow the context window. Cloud (Gemini) engines ignore this knob entirely: their body is sized instead from analyzer.gemini.maxInputTokensPerRequest alone, with no further ceiling (stage 1 is the one pass that has none — see that knob\'s own help).',
    type: 'integer',
    default: 24000, // ← DEFAULT_STAGE1_CHUNK_CHAR_BUDGET in analyzer/stage1-chunk.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.stage1.localInputFraction',
    env: 'ANALYZER_STAGE1_LOCAL_INPUT_FRACTION',
    group: 'analyzer-chunking',
    label: 'Stage-1 local input fraction',
    help: 'Fraction of local num_ctx reserved for stage-1 INPUT (rest is prompt+output). Lower it for a verbose local model that overflows the window. Default 0.7. Feeds the max(2000, min(fraction × num_ctx × ~2 chars/token, analyzer.stage1.chunkCharBudget)) formula above; local engines only — Gemini ignores this knob. OpenAI-compatible endpoints use it too: Stage 1 chunks are at most this fraction × the endpoint\'s Context size × 2 chars/token, capped by the pass ceiling, and an endpoint\'s Max input tokens per request (or its TPM limit, whichever is smaller) lowers that further. Both endpoint fields are edited in Model Manager → Analyzer endpoints.',
    type: 'number', min: 0.1, max: 0.9, step: 0.05,
    default: 0.7,
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.gemini.outputHeavyChunkChars',
    env: 'ANALYZER_GEMINI_OUTPUT_HEAVY_CHUNK_CHARS',
    group: 'analyzer-chunking',
    label: 'Gemini output-heavy chunk chars',
    help: "Per-chunk INPUT char budget for the OUTPUT-heavy Gemini passes (script review, emotion detection, instruct annotation) — each emits per-sentence output, so a large chapter (Night Watch-sized) would overrun Gemini's output-token cap (MAX_TOKENS) in a single call. Splitting the chapter into <= this many input chars per call keeps each call's output under the cap. Larger than the local num_ctx-derived budget (Gemini has more headroom, and fewer calls eases RPM/RPD), but FINITE — unlike stage-1 cast detection, whose tiny roster output stays one call per chapter. A residual overrun is caught by script review's force-split. Default 32000. Local (context-family) engines ignore this knob and use the stage-1 cast-detection budget instead (chapterChunkBudget delegates to resolveStage1ChunkCharBudget for that family).",
    type: 'integer', min: 2000,
    default: 32000, // ← chapterChunkBudget(request-cap capacity) in analyzer/chapter-chunker.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.stage2.minCoverage',
    env: 'STAGE2_MIN_COVERAGE',
    group: 'analyzer-chunking',
    label: 'Coverage min ratio',
    help: 'Attributed/source word-ratio floor below which a chapter is treated as truncated.',
    type: 'number', min: 0, max: 1, step: 0.05,
    default: 0.6, // ← DEFAULT_STAGE2_COVERAGE_THRESHOLDS.minCoverageRatio in analyzer/stage2-coverage.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.stage2.maxCoverage',
    env: 'STAGE2_MAX_COVERAGE',
    group: 'analyzer-chunking',
    label: 'Coverage max ratio',
    help: 'Attributed/source word-ratio ceiling above which a chapter is treated as a repeat-loop.',
    type: 'number', min: 1, max: 5, step: 0.1,
    default: 1.6, // ← DEFAULT_STAGE2_COVERAGE_THRESHOLDS.maxCoverageRatio in analyzer/stage2-coverage.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.stage2.endingTailWords',
    env: 'STAGE2_ENDING_TAIL_WORDS',
    group: 'analyzer-chunking',
    label: 'Ending tail words',
    help: 'How many trailing source words must appear in the output for the chapter ending to be considered present.',
    type: 'integer',
    default: 8, // ← DEFAULT_STAGE2_COVERAGE_THRESHOLDS.endingTailWords in analyzer/stage2-coverage.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.stage2.minDupRun',
    env: 'STAGE2_MIN_DUP_RUN',
    group: 'analyzer-chunking',
    label: 'Min duplicated-sentence run',
    help: 'Smallest contiguous run of duplicated sentences (constant offset) flagged as a repeat-loop.',
    type: 'integer',
    default: 4, // ← DEFAULT_STAGE2_COVERAGE_THRESHOLDS.minDupRun in analyzer/stage2-coverage.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.stage2.coverageRetries',
    env: 'STAGE2_COVERAGE_RETRIES',
    group: 'analyzer-chunking',
    label: 'Coverage-guard retries',
    help: 'Number of re-runs when stage-2 coverage fails; 0 disables the guard.',
    type: 'integer',
    default: 2, // ← resolveStage2CoverageRetries() default in routes/analysis.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.stage2.outputShape',
    env: 'STAGE2_OUTPUT_SHAPE',
    group: 'analyzer-chunking',
    label: 'Stage-2 output shape',
    help: 'What the model returns when it attributes sentences. "full": every sentence with its text. "compact" (default): the server numbers the sentences and the model answers with speakers only, which is much less output; a reply that fails the checks is redone in full. "shadow" is a measurement mode: it runs the compact call and two full calls, uses the first full call, and writes a comparison record per call (about three times the generation cost). "compact" and "shadow" apply to English, German, Spanish, French, Japanese and Chinese books analysed by a local model, English, German, Spanish and French books analysed by Gemini, and English books analysed by an OpenAI-compatible endpoint, with the dialogue-structure engine on and the attribution prompt unedited, to chapters without line breaks inside their paragraphs, or, in English only, whose broken lines can be joined first (PDFs and text files often have them); any other call runs "full".',
    type: 'enum', options: ['full', 'shadow', 'compact'],
    default: 'compact',
    apply: 'live', risk: 'medium',
  },

  // ── qa-gates ─────────────────────────────────────────────────────────────
  {
    key: 'qa.seg.maxRerecords',
    env: 'SEG_QA_MAX_RERECORDS',
    group: 'qa-gates',
    label: 'Signal QA max re-records',
    help: 'How many times a suspect sentence is re-recorded before keeping the best take; 0 disables the gate.',
    type: 'integer',
    default: 2, // ← resolveSegmentQaRerecords() default in routes/generation.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.seg.silenceRms',
    env: 'SEG_QA_SILENCE_RMS',
    group: 'qa-gates',
    label: 'Silence RMS threshold',
    help: 'Mean RMS at or below this value marks a segment as dead/near-silent.',
    type: 'number', min: 0, max: 0.1, step: 0.001,
    default: 0.003, // ← DEFAULT_SEGMENT_QA_THRESHOLDS.silenceRms in tts/segment-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.seg.noiseFloor',
    env: 'SEG_QA_NOISE_FLOOR',
    group: 'qa-gates',
    label: 'Noise floor',
    help: 'Normalised sample amplitude below which a sample is counted as silent for the internal-silence-run scan.',
    type: 'number', min: 0, max: 0.1, step: 0.001,
    default: 0.01, // ← DEFAULT_SEGMENT_QA_THRESHOLDS.noiseFloor in tts/segment-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.seg.maxInternalSilenceSec',
    env: 'SEG_QA_MAX_INTERNAL_SILENCE_SEC',
    group: 'qa-gates',
    label: 'Max internal silence (s)',
    help: 'Longest contiguous near-silent run above this (seconds) marks a segment as suspect.',
    type: 'number', min: 0.1, max: 10, step: 0.1,
    default: 1.5, // ← DEFAULT_SEGMENT_QA_THRESHOLDS.maxInternalSilenceSec in tts/segment-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.seg.minRatio',
    env: 'SEG_QA_MIN_RATIO',
    group: 'qa-gates',
    label: 'Duration min ratio',
    help: 'Duration/expected ratio below this marks a segment as truncated.',
    type: 'number', min: 0, max: 5, step: 0.1,
    default: 0.4, // ← DEFAULT_SEGMENT_QA_THRESHOLDS.minDurationRatio in tts/segment-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.seg.maxRatio',
    env: 'SEG_QA_MAX_RATIO',
    group: 'qa-gates',
    label: 'Duration max ratio',
    help: 'Duration/expected ratio above this marks a segment as runaway/garbled.',
    type: 'number', min: 0, max: 5, step: 0.1,
    default: 2.5, // ← DEFAULT_SEGMENT_QA_THRESHOLDS.maxDurationRatio in tts/segment-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.seg.minRunawaySec',
    env: 'SEG_QA_MIN_RUNAWAY_SEC',
    group: 'qa-gates',
    label: 'Runaway absolute floor (s)',
    help: 'A segment is only flagged "runaway" when its rendered audio is at least this many seconds long. Stops one-word lines (sub-second expected duration) from false-flagging. 0 disables the floor.',
    type: 'number', min: 0, max: 30, step: 0.5,
    default: 3.0, // ← DEFAULT_SEGMENT_QA_THRESHOLDS.minRunawaySec in tts/segment-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.enabled',
    env: 'SEG_ASR_ENABLED',
    group: 'qa-gates',
    label: 'ASR QA enabled',
    help: 'Enable Whisper-based content verification; requires the sidecar venv with faster-whisper installed.',
    type: 'boolean',
    default: false, // ← asrEnabled() default (env not set → false) in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.maxRerecords',
    env: 'SEG_ASR_MAX_RERECORDS',
    group: 'qa-gates',
    label: 'ASR max re-records',
    help: 'Re-record budget for ASR drift; 0 = detect and flag only.',
    type: 'integer',
    default: 2, // ← resolveAsrRerecords() default in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.sampleEvery',
    env: 'SEG_ASR_SAMPLE_EVERY',
    group: 'qa-gates',
    label: 'ASR sample rate',
    help: 'Transcribe 1-in-N sentences; 1 = every sentence.',
    type: 'integer',
    default: 1, // ← resolveAsrSampleEvery() default in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.maxWer',
    env: 'SEG_ASR_MAX_WER',
    group: 'qa-gates',
    label: 'ASR max WER',
    help: 'Word-error-rate above this threshold is flagged as content drift.',
    type: 'number', min: 0, max: 1, step: 0.05,
    default: 0.4, // ← DEFAULT_ASR_THRESHOLDS.maxWer in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },
  // Per-language ASR max WER (#1084 scaffold). The ASR gate's English-tuned 0.4
  // cap went live on non-English books at 3a56bf74 without per-language
  // validation. On-box calibration (D1, docs/testing/onbox-batch-results/d1.md):
  // a real GPU-rendered chapter each for es/fr/de/ru (Coalfall demo books, PR
  // #1568 casts) run through the real ASR content-QA gate, per-line WER
  // distribution inspected (58-80 scored lines/language). The dominant driver
  // of the observed >0.4 tail in all four languages was a short-reference-line
  // Whisper trailing-filler-token insertion artifact (not the two risks this
  // row set out to check — gendered-number mismatch and Russian oblique-case
  // declension — which this run's dialogue didn't happen to exercise), so each
  // default was raised to a uniform 0.45, bounded above by the 0.5
  // substitution floor below — not each language's own p75-p80 band: es
  // (0.20/0.29) and de (0.27/0.33) both sit well under it, so 0.45 is
  // justified by fr (0.40/0.40) and ru (0.33/0.50) alone, and es/de's own
  // distributions did not call for any raise. Deliberately kept BELOW 0.5:
  // segment-asr-qa.test.ts pins real
  // substitution-heavy content drift (half a short sentence's words wrong) at
  // WER 0.5-0.6, and raising past that would blunt genuine-drift detection to
  // chase this run's noise. All four stay comfortably below the independent
  // `qa.asr.catastrophicWer` floor (0.85), so this does not weaken the
  // catastrophic-mismatch backstop (segment-asr-qa.ts's
  // `Math.max(catastrophicWer, maxWer)`). `perLanguageMaxWer()` now treats a
  // per-language default that differs from the global as itself the signal
  // that a language has been calibrated (previously the scaffold only ever
  // honoured an explicit env/app override, so editing these defaults alone
  // would have been silently inert).
  // resolveAsrThresholds(_, language) consults qa.asr.maxWer.<lang> when set.
  {
    key: 'qa.asr.maxWer.es',
    env: 'SEG_ASR_MAX_WER_ES',
    group: 'qa-gates',
    label: 'ASR max WER (Spanish)',
    help: 'Spanish-specific WER drift cap; calibrated on-box from a real chapter render (#1084, D1): 58 scored lines, p75/p80 0.20/0.29, kept below 0.5 to preserve genuine-drift detection.',
    type: 'number', min: 0, max: 1, step: 0.05,
    default: 0.45,
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.maxWer.ru',
    env: 'SEG_ASR_MAX_WER_RU',
    group: 'qa-gates',
    label: 'ASR max WER (Russian)',
    help: 'Russian-specific WER drift cap; calibrated on-box from a real chapter render (#1084, D1): 79 scored lines, p75/p80 0.33/0.50, kept below 0.5 to preserve genuine-drift detection.',
    type: 'number', min: 0, max: 1, step: 0.05,
    default: 0.45,
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.maxWer.fr',
    env: 'SEG_ASR_MAX_WER_FR',
    group: 'qa-gates',
    label: 'ASR max WER (French)',
    help: 'French-specific WER drift cap; calibrated on-box from a real chapter render (#1084, D1): 58 scored lines, p75/p80 0.40/0.40, kept below 0.5 to preserve genuine-drift detection.',
    type: 'number', min: 0, max: 1, step: 0.05,
    default: 0.45,
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.maxWer.de',
    env: 'SEG_ASR_MAX_WER_DE',
    group: 'qa-gates',
    label: 'ASR max WER (German)',
    help: 'German-specific WER drift cap; calibrated on-box from a real chapter render (#1084, D1): 80 scored lines, p75/p80 0.27/0.33, kept below 0.5 to preserve genuine-drift detection (see segment-asr-qa.test.ts\'s pinned 0.5/0.6-WER German drift cases).',
    type: 'number', min: 0, max: 1, step: 0.05,
    default: 0.45,
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.speaker.enabled',
    env: 'SEG_SPK_ENABLED',
    group: 'qa-gates',
    label: 'Render-integrity QA (voice match)',
    help: 'When on, each rendered line of a stochastic-engine character is embedded '
        + '(ECAPA speaker model) and checked for acoustic match against the '
        + "character's voice centroid, flagging misfires. Off by default. CPU (zero VRAM).",
    type: 'boolean',
    default: false,
    apply: 'live',
    risk: 'low',
  },
  {
    key: 'qa.speaker.device',
    env: 'SPK_DEVICE',
    group: 'qa-gates',
    label: 'Voice-QA device',
    help: '"cpu" (default) uses zero VRAM and never competes with synthesis. '
        + '"cuda" runs the embed on the GPU — only worthwhile when there is '
        + 'spare capacity, since it otherwise contends with synth for the '
        + 'same device and is likely slower than cpu. Changing the device '
        + 'restarts the sidecar.',
    type: 'string',
    // #2224 — SPK_DEVICE routes through the same `_parse_device` sidecar
    // helper qa.asr.device does, so it gets the identical validated grammar
    // — see the pattern comment on qa.asr.device below for the full
    // derivation, INCLUDING why "mps"/"rocm" are NOT in it despite an
    // earlier pass in this same review round briefly widening to include
    // them (reverted — see that comment).
    pattern: /^(cpu|auto|cuda|cuda:\d+)$/i,
    default: 'cpu',
    apply: 'restart-sidecar',
    risk: 'medium',
  },
  {
    key: 'qa.asr.device',
    env: 'ASR_DEVICE',
    group: 'qa-gates',
    label: 'Content-QA (Whisper) device',
    help: '"cpu" (default) uses zero VRAM. "cuda" runs Whisper on the GPU; pin a card with "cuda:1". Changing the device restarts the sidecar.',
    type: 'string',
    // #2180 correction 1 — this was free-form `type: 'string'` with no
    // closed option set, so "cuda", "cuda:1", and a typo like "cuda1" were
    // all equally "valid" at the coercion layer. An enum doesn't fit (the
    // card index in "cuda:<n>" is unbounded), so a validated pattern
    // constrains it instead — see the new `pattern` capability in
    // resolver.ts's coerceAndValidate.
    //
    // #2224 — a pass in this same review round widened this to
    // /^(cpu|auto|mps|rocm|cuda|cuda:\d+)$/i, reasoning that main.py treats
    // "mps"/"rocm" as first-class INPUT device families. That was wrong and
    // was reverted — checked directly against main.py, not merely asserted:
    //   - "rocm" is a DERIVED REPORTING label, never a valid OPERATOR input.
    //     On AMD, HIP aliases the CUDA API, so the runtime device string an
    //     operator must set is STILL "cuda"/"cuda:<n>" — `_torch_is_hip`
    //     (:10217) and `_normalize_device_family` (:10241) exist
    //     specifically to re-label an already-"cuda" value as "rocm" for
    //     HONEST REPORTING after the fact (`scripts/accelerator-profile.mjs`'s
    //     runtimeBackend doc comment says the same: "we REPORT 'rocm' for
    //     honesty; the sidecar still uses device='cuda'"). This pattern is
    //     therefore still correct as-is — an operator never needs to type
    //     "rocm" — but the paragraph that used to follow this one was wrong,
    //     and #2813 (PR #2835) is the proof: it claimed nothing upstream of
    //     `_parse_device` ever PRODUCES family "rocm" from a real input, so
    //     the `fam in ("cuda","rocm")` checks scattered through main.py were
    //     "unreachable dead code." They are not. The VRAM-ledger admission
    //     layer (`PlacementController.admit()`) hands engines an admitted
    //     device key built from `probe_capacity()`'s own `kind` field, which
    //     genuinely IS "rocm:N" on a ROCm/HIP box (`probe_capacity` at
    //     :4041's `kind = "rocm" if _cuda_is_rocm() else "cuda"`, :4050) — a real,
    //     internal producer this validated ENV KNOB never sees, but every
    //     engine's cold-load path does. Before #2813, that "rocm:N" reached
    //     torch/CTranslate2/speechbrain unconverted and crashed every GPU
    //     engine load on a real AMD box; #2813 fixed the class by converting
    //     it to "cuda:N" at every consumer (`_resolve_torch_device`,
    //     `_ct2_kwargs`, `_spk_run_device`, `WhisperEngine._ensure_loaded`,
    //     `SpeakerEngine.ensure_loaded`) via the shared
    //     `_normalise_rocm_device_key` helper, and fixed the reverse
    //     mismatch (an operator's validated "cuda:N" pin never matching the
    //     ledger's own "rocm:N" candidate keys, permanent `noCapacity`) by
    //     re-tagging `_engine_env_pin`'s and `_is_resident`'s output back to
    //     "rocm:N" via the shared `_report_rocm_device_key` helper. This
    //     knob's OWN pattern needed no change either way — the fix lives
    //     entirely sidecar-side, converting between the two vocabularies at
    //     their seams, not in what an operator is allowed to type here.
    //   - "mps" IS a real torch device (Apple Silicon), but ONLY for
    //     PyTorch-backed engines (Coqui/Qwen). CTranslate2 (Whisper's
    //     backend) has no Metal/MPS backend, so `ASR_DEVICE=mps` would
    //     crash `WhisperModel(device="mps")` outright — a NET REGRESSION
    //     versus the unwidened pattern, which rejected "mps" and fell back
    //     to a working cpu default. Not added to qa.speaker.device either
    //     (torch/speechbrain genuinely accept "mps" there) — that is a
    //     separate, deliberately out-of-scope decision: `pair-rules.ts`'s
    //     `asrDeviceFamily` maps anything not starting with "cuda" to
    //     'cpu', so accepting "mps" there needs that helper (and its
    //     compute-type pairing), the help text, and `.env.example` updated
    //     together — a design surface of its own, not a delta-sized fix.
    pattern: /^(cpu|auto|cuda|cuda:\d+)$/i,
    default: 'cpu',
    apply: 'restart-sidecar', risk: 'medium',
  },
  {
    key: 'qa.asr.model',
    env: 'ASR_MODEL',
    group: 'qa-gates',
    label: 'Content-QA (Whisper) model',
    help: 'faster-whisper model size/name (default "base"). Cap at "base" on an 8 GB card — a larger model competes with synth for VRAM on ASR_DEVICE=cuda. Changing the model restarts the sidecar.',
    type: 'string',
    default: 'base',
    apply: 'restart-sidecar', risk: 'medium',
  },
  {
    key: 'qa.asr.computeType',
    env: 'ASR_COMPUTE_TYPE',
    group: 'qa-gates',
    label: 'Content-QA (Whisper) compute type',
    help: 'CTranslate2 compute type for the Whisper model. "sidecar-default" '
        + '(the default) leaves this to the sidecar\'s own device-dependent '
        + 'fallback — int8 on cpu, int8_float16 on cuda (main.py\'s '
        + '`_compute_type`); a single static registry default cannot represent '
        + 'that (#2014), so "sidecar-default" is a sentinel main.py treats '
        + 'identically to unset. "auto" is a DIFFERENT, genuine CTranslate2 '
        + 'value — "automatically select the fastest computation type '
        + 'supported on this system and device" — and reaches WhisperModel '
        + 'verbatim like any other concrete choice (PR #2176 review finding '
        + '1: it used to be shadowed by the sentinel, making CT2\'s own auto '
        + 'unreachable). Pick a concrete type (e.g. "float16") to force it on '
        + 'a roomier card — ASR_DEVICE and this must agree, or a cpu device '
        + 'with a cuda-only type 500s every /transcribe. Changing this '
        + 'restarts the sidecar.',
    type: 'enum',
    options: ['sidecar-default', 'auto', 'default', 'int8', 'int8_float32', 'int8_float16', 'int8_bfloat16', 'int16', 'float16', 'bfloat16', 'float32'],
    default: 'sidecar-default', // no ASR_COMPUTE_TYPE env, OR the literal string
                                 // "sidecar-default" → main.py's _compute_type()
                                 // treats both as "resolve the device-dependent
                                 // default" (#2014). "auto" is CT2's OWN member —
                                 // outside this sentinel — and passes through
                                 // (PR #2176 review finding 1).
    apply: 'restart-sidecar', risk: 'medium',
  },
  {
    key: 'qa.speaker.autoRepair',
    env: 'SEG_SPK_AUTO_REPAIR',
    group: 'qa-gates',
    label: 'Auto-fix voice mismatches',
    help: 'When on, severe voice-mismatch lines are re-rendered and replaced if the '
        + 'fresh take matches. Off until calibration confirms a low false-positive rate.',
    type: 'boolean',
    default: false,
    apply: 'live',
    risk: 'medium',
  },
  {
    key: 'qa.asr.maxDeletionRun',
    env: 'SEG_ASR_MAX_DELETION_RUN',
    group: 'qa-gates',
    label: 'ASR max deletion run',
    help: 'Longest contiguous deletion run above this signals truncation/drop drift.',
    type: 'integer',
    default: 4, // ← DEFAULT_ASR_THRESHOLDS.maxDeletionRun in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.minChars',
    env: 'SEG_ASR_MIN_CHARS',
    group: 'qa-gates',
    label: 'ASR min chars',
    help: 'Sentences shorter than this (trimmed chars) are not scored — too short for reliable WER.',
    type: 'integer',
    default: 12, // ← DEFAULT_ASR_THRESHOLDS.minChars in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.minRefWords',
    env: 'SEG_ASR_MIN_REF_WORDS',
    group: 'qa-gates',
    label: 'ASR min reference words',
    help: 'On 2-word references a single ASR substitution is routed to inconclusive instead of drift — one homophone on a two-word line is weak evidence. 1-word refs and deletions/insertions still flag. 0 disables.',
    type: 'integer', min: 0, max: 10,
    default: 2, // ← DEFAULT_ASR_THRESHOLDS.minRefWords in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.maxBridgeRun',
    env: 'SEG_ASR_MAX_BRIDGE_RUN',
    group: 'qa-gates',
    label: 'ASR max compound-bridge run',
    help: 'Longest adjacent token run rejoined to a single manuscript token when Whisper splits an invented name (e.g. "Scapegrace" → "scape a grace"). 3 catches three-token splits; set to 2 to restore pair-only bridging.',
    type: 'integer', min: 2, max: 4,
    default: 3, // ← DEFAULT_ASR_THRESHOLDS.maxBridgeRun in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.homophone1Word',
    env: 'SEG_ASR_HOMOPHONE_1WORD',
    group: 'qa-gates',
    label: 'ASR 1-word homophone tolerance',
    help: 'On a single-word reference, a lone substitution within one edit of what was heard ("Uneventfully" → "Unaventfully") is treated as a spelling variant (inconclusive) rather than drift. Disable to flag every 1-word mismatch. Far-apart substitutions still drift.',
    type: 'boolean',
    default: true, // ← DEFAULT_ASR_THRESHOLDS.homophone1Word in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.maxCompression',
    env: 'SEG_ASR_MAX_COMPRESSION',
    group: 'qa-gates',
    label: 'ASR max compression ratio',
    help: "Whisper compression_ratio above this indicates a loop/repeat hallucination regardless of WER.",
    type: 'number', min: 1, max: 10, step: 0.1,
    default: 2.4, // ← DEFAULT_ASR_THRESHOLDS.maxCompressionRatio in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.minAvgLogprob',
    env: 'SEG_ASR_MIN_AVG_LOGPROB',
    group: 'qa-gates',
    label: 'ASR min avg log-prob',
    help: 'Whisper avg_logprob below this makes the transcript untrustworthy (inconclusive, not a re-record).',
    type: 'number', min: -5, max: 0, step: 0.1,
    default: -1.0, // ← DEFAULT_ASR_THRESHOLDS.minAvgLogprob in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.maxNoSpeech',
    env: 'SEG_ASR_MAX_NO_SPEECH',
    group: 'qa-gates',
    label: 'ASR max no-speech prob',
    help: 'Whisper no_speech_prob above this makes the transcript untrustworthy (inconclusive).',
    type: 'number', min: 0, max: 1, step: 0.05,
    default: 0.6, // ← DEFAULT_ASR_THRESHOLDS.maxNoSpeechProb in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'qa.asr.catastrophicWer',
    env: 'SEG_ASR_CATASTROPHIC_WER',
    group: 'qa-gates',
    label: 'ASR catastrophic WER override',
    help: 'An untrustworthy transcript (low avg-logprob / high no-speech-prob) normally '
        + 'stays inconclusive rather than becoming drift — re-recording on a guess is how '
        + 'false-positive loops start. When its WER against the reference is at or above '
        + 'this (always at least ASR max WER, including any per-language override) AND '
        + 'it looks like a real collapse (long-enough reference, comparably-long heard '
        + 'transcript, no outsized deletion run), it is treated as drift instead: a '
        + 'wrong-language Coqui collapse forced through the book’s decode language '
        + 'looks low-confidence too, and a mismatch this severe is compounding evidence '
        + '(#2055). A judgement call — retune here if it under- '
        + 'or over-fires; no release needed.',
    type: 'number', min: 0, max: 2, step: 0.05,
    default: 0.85, // ← DEFAULT_ASR_THRESHOLDS.catastrophicWer in tts/segment-asr-qa.ts
    apply: 'live', risk: 'low',
  },

  // ── tts-batching ─────────────────────────────────────────────────────────
  {
    key: 'tts.batch.size',
    env: 'QWEN_BATCH_SIZE',
    group: 'tts-batching',
    label: 'Qwen batch size',
    help: 'Hard width cap: max sentences packed into one batched Qwen forward. Set to 1 to disable batching entirely (every Qwen sentence becomes its own call). Only affects Qwen — Coqui/Kokoro/Gemini always synth one-per-call. The default is 4 on a Mac: about as fast there as 32, with less memory.',
    type: 'integer', min: 1,
    default: 32, // shipped default; read per render by tts/synthesise-chapter.ts
    platformDefaults: { darwin: 4 }, // #6703 — the codec runs on the CPU on a Mac
    formerDefaults: [32], // older .env.example files shipped an active 32, so Clean up offers it on a Mac
    apply: 'live', risk: 'medium', // read per render (each chapter start), not at import
  },
  {
    key: 'tts.batch.tokenBudget',
    env: 'QWEN_BATCH_TOKEN_BUDGET',
    group: 'tts-batching',
    label: 'Qwen batch token budget',
    help: 'Variable-width packing budget (normalised chars): keep adding sentences to a batch while (count+1) × maxLen ≤ budget. Short/dialogue batches pack wider; long batches stay narrow. Set to 0 for exact fixed-width slicing (QWEN_BATCH_SIZE only, kill-switch).',
    type: 'integer', min: 0,
    default: 3600, // shipped default; read per render by tts/synthesise-chapter.ts
    apply: 'live', risk: 'medium', // read per render (each chapter start), not at import
  },
  {
    key: 'tts.batch.size17b',
    env: 'QWEN_BATCH_SIZE_17B',
    group: 'tts-batching',
    label: 'Qwen 1.7B batch size',
    help: 'Hard width cap for the 1.7B Quality-tier specifically. Defaults to the same 32 as the 0.6B tier: once the 0.6B base is no longer co-resident (#1162 readiness-gate fix evicts the unused tier), a 1.7B render fits 32/3600 on an 8 GB card (measured peak ~5.7 GB, ~1.7 GB margin under the recycle line) at ~2× real-time. Lower this (and the budget below) on a smaller card if you hit a recycle storm. Only affects 1.7B groups. The default is 4 on a Mac, where this size has not been timed.',
    type: 'integer', min: 1,
    default: 32, // shipped default (matches the 0.6B tier post-#1162); read per render by tts/synthesise-chapter.ts
    platformDefaults: { darwin: 4 }, // #6703 — same codec as the 0.6B tier
    formerDefaults: [32], // older .env.example files shipped an active 32, so Clean up offers it on a Mac
    apply: 'live', risk: 'medium', // read per render (each chapter start), not at import
  },
  {
    key: 'tts.batch.tokenBudget17b',
    env: 'QWEN_BATCH_TOKEN_BUDGET_17B',
    group: 'tts-batching',
    label: 'Qwen 1.7B batch token budget',
    help: 'Variable-width packing budget (normalised chars) for the 1.7B Quality tier only. Defaults to the same 3600 as the 0.6B tier (safe on an 8 GB card post-#1162, since the unused 0.6B base no longer co-resides). Lower it on a smaller card if a 1.7B render trips the VRAM recycle. Set to 0 for exact fixed-width slicing on the 1.7B tier (tts.batch.size17b only).',
    type: 'integer', min: 0,
    default: 3600, // shipped default; read per render by tts/synthesise-chapter.ts
    apply: 'live', risk: 'medium', // read per render (each chapter start), not at import
  },
  {
    key: 'tts.batch.bucket',
    env: 'QWEN_BATCH_BUCKET',
    group: 'tts-batching',
    label: 'Qwen batch length bucketing',
    help: 'Sort batchable Qwen groups by normalised text length before slicing into batches, so similar-length sentences share a batch (less padding waste). Output is byte-identical regardless of batch composition. Set to false to revert to index order.',
    type: 'boolean',
    default: true, // shipped default; read per render by tts/synthesise-chapter.ts
    apply: 'live', risk: 'medium', // read per render (each chapter start), not at import
  },
  {
    key: 'tts.gen.workers',
    env: 'GEN_WORKERS',
    group: 'tts-batching',
    label: 'Generation workers',
    help: 'Number of chapters the generation queue synthesises concurrently. Queue/synthesis concurrency only — VRAM is guarded elsewhere (per-engine concurrency limiter, sidecar capacity admission). Default 1: the Qwen forward is serialised, so a 2nd same-book worker just contends on the lock, doubles per-chapter RTF, and accelerates the host-memory leak toward a recycle. Raise only on a multi-GPU / non-Qwen setup.',
    type: 'integer', min: 1, max: 4,
    default: 1, // ← getResolvedGenerationWorkers() default in workspace/user-settings.ts
    apply: 'restart-server', risk: 'medium', // GEN_WORKERS is a Node-server knob, not sidecar — needs an app restart
  },

  // ── tts-engine ────────────────────────────────────────────────────────────
  {
    key: 'tts.accelerator',
    env: 'ACCELERATOR',
    group: 'tts-engine',
    label: 'Accelerator profile',
    help: 'Which GPU stack the voice engines install + run on. "auto" (default) detects your hardware (NVIDIA → CUDA, AMD → ROCm/DirectML, Apple → Metal, else CPU). Pin "nvidia", "amd", or "cpu" to override. Changing this is NOT instant: it REBUILDS the Python environment (a different torch / ONNX-runtime install) and restarts the sidecar — your books and voices are untouched. AMD (ROCm/DirectML) is an experimental preview.',
    type: 'enum', options: ['auto', 'nvidia', 'amd', 'cpu'],
    default: 'auto', // 'auto' → no ACCELERATOR env → resolveInstallProfile detects hardware
    apply: 'rebuild', risk: 'high',
  },
  {
    key: 'tts.coqui.device',
    env: 'COQUI_DEVICE',
    group: 'tts-engine',
    label: 'Coqui device',
    help: 'Device for Coqui XTTS v2. "auto" (default) picks a graphics card, then Mac graphics (Apple Silicon), then the processor. "cpu" forces the processor. Changing this requires a sidecar restart.',
    type: 'device',
    default: 'auto',
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'tts.kokoro.device',
    env: 'KOKORO_DEVICE',
    group: 'tts-engine',
    label: 'Kokoro device',
    help: 'Device for Kokoro (onnxruntime). "auto" lets the sidecar pick; pin a card with "cuda:1" or force "cpu". Changing this requires a sidecar restart.',
    type: 'device',
    default: 'auto',
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'tts.qwen.device',
    env: 'QWEN_DEVICE',
    group: 'tts-engine',
    label: 'Qwen device',
    help: 'PyTorch device for Qwen3-TTS. "auto" (default) picks cuda:0 → mps (Apple Silicon) → cpu. Pin a specific GPU with "cuda:1", or force "cpu" / "mps". Changing this requires a sidecar restart.',
    type: 'device',
    default: 'auto', // ← QWEN_DEVICE resolver in tts-sidecar/main.py (_resolve_torch_device)
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'tts.qwen.attnImpl',
    env: 'QWEN_ATTN_IMPL',
    group: 'tts-engine',
    label: 'Qwen attention impl',
    help: '"sdpa" is the PyTorch-native default and requires no extra deps. "flash_attention_2" needs the flash-attn wheel and benchmarks ≈ SDPA on the 4070 (TTS is decode-bound, not prefill-bound). Changing this requires a sidecar restart.',
    type: 'enum', options: ['sdpa', 'flash_attention_2'],
    default: 'sdpa', // ← QWEN_ATTN_IMPL default in tts-sidecar/main.py (line 1022)
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'tts.qwen.codecDevice',
    env: 'QWEN_CODEC_DEVICE',
    group: 'tts-engine',
    label: 'Qwen codec device',
    help: '"cpu" (default) keeps the Code2Wav codec decode on CPU, matching today\'s behaviour. "auto" moves it onto whichever device this Qwen instance itself resolved to (NOT an independent cuda→mps→cpu probe — it always follows the model, so the codec can never land on a different card). Pin an explicit "cuda:1" to force a specific card regardless of where the model landed. Changing this requires a sidecar restart.',
    type: 'device',
    default: 'cpu', // ← QWEN_CODEC_DEVICE default in tts-sidecar/main.py (_resolve_codec_device)
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'tts.qwen.codecChunkSize',
    env: 'QWEN_CODEC_CHUNK_SIZE',
    group: 'tts-engine',
    label: 'Qwen codec chunk size',
    help: 'Codec decode chunk size (time-axis frames). Bounds the GPU activation peak when tts.qwen.codecDevice moves the codec off CPU — lower it if a tight card OOMs during decode. Library default 300; unset uses that default unchanged. Applied regardless of `QWEN_CODEC_DEVICE`; only matters for activation-peak shaping when the codec is actually on GPU. Changing this requires a sidecar restart.',
    type: 'integer', min: 1,
    default: 300, // ← chunked_decode's own chunk_size default in the qwen_tts package
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'tts.qwen.codecLeftContextSize',
    env: 'QWEN_CODEC_LEFT_CONTEXT_SIZE',
    group: 'tts-engine',
    label: 'Qwen codec left-context size',
    help: 'Codec decode left-context overlap (time-axis frames) between chunks. Library default 25; unset uses that default unchanged. Larger values cost more overlap compute for smoother chunk boundaries. Applied regardless of `QWEN_CODEC_DEVICE`; only matters for activation-peak shaping when the codec is actually on GPU. Changing this requires a sidecar restart.',
    type: 'integer', min: 0,
    default: 25, // ← chunked_decode's own left_context_size default in the qwen_tts package
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'tts.qwen.degenGuard',
    env: 'QWEN_DEGEN_GUARD',
    group: 'tts-engine',
    label: 'Qwen degeneracy guard',
    help: 'Master on/off for the Qwen output-degeneracy guard (#1594). When on (default), each Qwen Base synth checks that a substantial line rendered a plausible amount of audio (≈20 ms per speakable character); an implausibly short render triggers one in-process Base-model reload + retry, then a supervised sidecar recycle, rather than silently shipping near-empty audio. Turn off only to disable that protection (e.g. to isolate a suspected false-positive on unusual text) — the detection thresholds themselves are fixed, not tunable here. Changing this requires a sidecar restart.',
    type: 'boolean',
    default: true, // ← QWEN_DEGEN_GUARD default in tts-sidecar/main.py (_QWEN_DEGEN_GUARD_ENABLED, _parse_bool default=True)
    apply: 'restart-sidecar', risk: 'medium',
  },
  {
    key: 'tts.coqui.degenGuard',
    env: 'COQUI_DEGEN_GUARD',
    group: 'tts-engine',
    label: 'Coqui degeneracy guard',
    help: 'Master on/off for the Coqui XTTS output-degeneracy guard (#2026). Same detection idea as the Qwen guard above (a substantial line must render a plausible amount of audio, ≈20 ms per speakable character); an implausibly short render retries once with a fresh stochastic draw — no model reload/recycle, since XTTS has no fixed seed and a degenerate render here is a per-call sampling fluke, not a corrupted resident model. Turn off only to disable that protection (e.g. to isolate a suspected false-positive on unusual text) — the detection thresholds themselves are fixed, not tunable here. Changing this requires a sidecar restart.',
    type: 'boolean',
    default: true, // ← COQUI_DEGEN_GUARD default in tts-sidecar/main.py (_COQUI_DEGEN_GUARD_ENABLED, _parse_bool default=True)
    apply: 'restart-sidecar', risk: 'medium',
  },
  {
    key: 'tts.preload.coqui',
    env: 'PRELOAD_COQUI',
    group: 'tts-engine',
    label: 'Preload Coqui at startup',
    help: 'When true, the sidecar eagerly loads Coqui XTTS v2 at startup (~30-60 s, ~3 GB VRAM). When false (default), Coqui loads on demand via the in-app Load button. Changing this requires a sidecar restart.',
    type: 'boolean',
    default: false, // ← PRELOAD_COQUI default in tts-sidecar/main.py (line 2289, "0")
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'tts.preload.kokoro',
    env: 'PRELOAD_KOKORO',
    group: 'tts-engine',
    label: 'Preload Kokoro at startup',
    help: 'When true, the sidecar eagerly loads Kokoro v1 at startup (~1 s, ~1 GB VRAM). When false (default), Kokoro warms on demand on the first synth that needs it — fs-60: non-English books can now use Coqui too, so an always-hot English-only engine is a less universally good default. Changing this requires a sidecar restart.',
    type: 'boolean',
    default: false, // fs-60 — was `true`; see help text above
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'tts.preload.qwen',
    env: 'PRELOAD_QWEN',
    group: 'tts-engine',
    label: 'Preload Qwen at startup',
    help: 'When true, the sidecar eagerly loads the Qwen Base synth model (~1.2 GB VRAM) at startup. When false (default), Qwen warms on demand via the in-app Load button. Only the Base model is eagerly warmed — the VoiceDesign model stays transient. Changing this requires a sidecar restart.',
    type: 'boolean',
    default: false, // ← PRELOAD_QWEN default in tts-sidecar/main.py (line 2325, _parse_bool default=False)
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'tts.preload.qwenBase17',
    env: 'PRELOAD_QWEN_BASE17',
    group: 'tts-engine',
    label: 'Preload Qwen 1.7B-Base at startup',
    help: 'When true, the sidecar eagerly loads the Qwen 1.7B-Base model (~3.4 GB VRAM) at startup. Required for the anchored emotion-variant workflow (fs-55). When false (default), the 1.7B-Base warms on demand via the in-app Load button or POST /load {engine:"qwen", model:"1.7b"}. Changing this requires a sidecar restart.',
    type: 'boolean',
    default: false, // ← PRELOAD_QWEN_BASE17 default in tts-sidecar/main.py (_parse_bool default=False)
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'tts.coqui.pinImportOrder',
    env: 'COQUI_PIN_IMPORT_ORDER',
    group: 'tts-engine',
    label: 'Pin Coqui import order at startup',
    help: 'When true (default), a sidecar that ACTUALLY USES COQUI synchronously imports TTS.api at startup, before an ECAPA (#1944) speaker-embed can plant speechbrain\'s lazy-proxy modules in sys.modules and make a later Coqui load fail with a misleading ImportError. Gated on the XTTS v2 weights being present on disk, not merely on the coqui-tts package (which is opt-in, installed from the Model Manager) — so Qwen-only and Kokoro-only installs pay nothing. Where it does apply the cost is real and measured: the sidecar is UNREACHABLE for ~14.6 s at boot versus ~2.9 s without it, because uvicorn binds its socket only after startup completes. Turning this off leaves the sidecar\'s unconditional sys.modules eviction (which runs on every ECAPA load, always on) as the remaining protection. Changing this requires a sidecar restart.',
    type: 'boolean',
    default: true, // ← COQUI_PIN_IMPORT_ORDER default in tts-sidecar/main.py (_pin_coqui_import_order, _parse_bool default=True)
    apply: 'restart-sidecar', risk: 'medium',
  },

  // ── gpu-lifecycle ─────────────────────────────────────────────────────────
  {
    key: 'gpu.reserveMb',
    env: 'GPU_RESERVE_MB',
    group: 'gpu-lifecycle',
    label: 'GPU VRAM reserve cap (MB)',
    help: 'Ceiling on the VRAM safety cushion held back from every capacity admission. The actual per-device cushion is min(5% of that device\'s own VRAM, this cap) — right-sized to the card rather than a flat subtraction. Read by the sidecar (its primary consumer) at process start, so a change needs a sidecar restart to fully take effect.',
    type: 'integer', min: 0,
    default: 500,
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'sidecar.qwenDesignIdleTtl',
    env: 'QWEN_DESIGN_IDLE_TTL',
    group: 'gpu-lifecycle',
    label: 'Qwen VoiceDesign idle TTL (s)',
    help: 'Seconds of voice-design inactivity before the watchdog frees the transient Qwen VoiceDesign 1.7B model (reclaiming ~4–5 GB VRAM). Values below 5 fall back to the default (120) to avoid reload thrash. A real /synthesize also frees it immediately.',
    type: 'integer', min: 0,
    default: 120, // ← _DESIGN_IDLE_TTL_DEFAULT in tts-sidecar/main.py (line 1714)
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'sidecar.qwenBase17IdleTtl',
    env: 'QWEN_BASE17_IDLE_TTL',
    group: 'gpu-lifecycle',
    label: 'Qwen 1.7B-Base idle TTL (s)',
    help: 'Seconds of inactivity before the watchdog frees the resident Qwen 1.7B-Base model (reclaiming ~3.4 GB VRAM). It stays warm across back-to-back emotion-variant mints and 1.7B (Quality-tier) synths so a full-library re-mint runs in one pass without fragmenting the CUDA allocator (issue #1024); lower this to shrink the warm window on a small card. Values below 5 fall back to the default (120) to avoid reload thrash.',
    type: 'integer', min: 0,
    default: 120, // ← _DESIGN_IDLE_TTL_DEFAULT reused by _base17_idle_ttl() in tts-sidecar/main.py
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'sidecar.asrIdleTtl',
    env: 'ASR_IDLE_TTL',
    group: 'gpu-lifecycle',
    label: 'ASR (Whisper) idle TTL (s)',
    help: 'Seconds of ASR inactivity before the sidecar frees the Whisper model. Mainly reclaims VRAM on ASR_DEVICE=cuda; on cpu it frees host RAM. Values below 5 fall back to the default (120) to avoid reload thrash.',
    type: 'integer', min: 0,
    default: 120, // ← _ASR_IDLE_TTL_DEFAULT in tts-sidecar/main.py (line 1775)
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'sidecar.spkIdleTtl',
    env: 'SPK_IDLE_TTL',
    group: 'gpu-lifecycle',
    label: 'Speaker-embed (ECAPA) idle TTL (s)',
    help: 'Seconds of speaker-embed inactivity before the sidecar frees the ECAPA model. Reclaims VRAM only on SPK_DEVICE=cuda; on cpu, skipped unless the engine demoted from cuda (incurring reload thrash). Values below 5 fall back to the default (120) to avoid reload thrash.',
    type: 'integer', min: 0,
    default: 120, // ← _SPK_IDLE_TTL_DEFAULT in tts-sidecar/main.py (Task 4)
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'sidecar.coquiIdleTtl',
    env: 'COQUI_IDLE_TTL',
    group: 'gpu-lifecycle',
    label: 'Coqui (XTTS) idle TTL (s)',
    help: 'Seconds of Coqui inactivity before a VRAM-starved operation may reclaim the resident XTTS model (~3 GB). Unlike the other idle TTLs there is no background watchdog — this only ever fires when another operation would otherwise fail for want of VRAM. Raise it if a mixed-engine book keeps reloading XTTS between chapters (a reload costs ~90s); lower it if renders still fail while an idle Coqui is loaded. Values below 5 fall back to the default (30) to avoid reload thrash.',
    type: 'integer', min: 0,
    default: 30, // ← _COQUI_IDLE_TTL_DEFAULT in tts-sidecar/main.py
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'sidecar.disableMkldnn',
    env: 'SIDECAR_DISABLE_MKLDNN',
    group: 'gpu-lifecycle',
    label: 'Disable torch MKLDNN',
    help: 'When true, sets torch.backends.mkldnn.enabled = False at model load to curb the variable-shape CPU host-RAM leak (pytorch#32596). CPU-only flag — a no-op if the leak is on the CUDA allocator side. Default off (opt-in until a live A/B proves the committed slope flattens).',
    type: 'boolean',
    default: false, // ← _disable_mkldnn() default in tts-sidecar/main.py (line 1882, returns raw in {"1","true","yes","on"} → default false)
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'sidecar.recycleSoftMb',
    env: 'SIDECAR_RECYCLE_SOFT_MB',
    group: 'gpu-lifecycle',
    label: 'Soft recycle threshold (MB committed RAM)',
    help: 'Committed-private RAM (MB) at which the sidecar sets recycle_pending in /health, triggering a clean recycle (between batches or chapters) rather than a mid-chapter hard exit. 0 = disabled (default). Set a few GB below SIDECAR_RESTART_MB.',
    type: 'integer', min: 0,
    default: 0, // ← _mem_recycle_soft_threshold_mb() default in tts-sidecar/main.py ("0")
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'sidecar.restartMb',
    env: 'SIDECAR_RESTART_MB',
    group: 'gpu-lifecycle',
    label: 'Hard restart threshold (MB committed RAM)',
    help: 'Committed-private RAM (MB) at which the sidecar self-exits so the supervisor respawns a fresh process (process recycling). 0 = auto (default): uses 70% of total physical RAM, at least 32000 MB, when psutil can read it, or disabled when it cannot. -1 = off. Any other value is an absolute MB limit.',
    type: 'integer', min: -1,
    default: 0, // ← _mem_restart_threshold_mb() in tts-sidecar/main.py (unset or 0 → automatic, below 0 → off)
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'sidecar.vramRecycleSoftMb',
    env: 'SIDECAR_VRAM_RECYCLE_SOFT_MB',
    group: 'gpu-lifecycle',
    label: 'Soft VRAM recycle threshold (MB reserved)',
    help: 'Reserved VRAM (MB) at which the sidecar sets recycle_pending in /health. 0 = auto (default): uses 90% of device total VRAM when readable. -1 = off. Any other value is an absolute MB limit, to tune for your card.',
    type: 'integer', min: -1,
    default: 0, // ← _vram_recycle_soft_threshold_mb() in tts-sidecar/main.py (unset or 0 → _VRAM_SOFT_FRACTION×total, below 0 → off)
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'sidecar.vramRestartMb',
    env: 'SIDECAR_VRAM_RESTART_MB',
    group: 'gpu-lifecycle',
    label: 'Hard VRAM restart threshold (MB reserved)',
    help: 'Reserved VRAM (MB) at which the sidecar self-exits so the supervisor respawns a fresh CUDA context (the only thing that resets a spilled/fragmented VRAM pool). 0 = auto (default): uses 98% of device total VRAM when readable. -1 = off (the separate per-card check at 98% stays on). Any other value is an absolute MB limit.',
    type: 'integer', min: -1,
    default: 0, // ← _vram_restart_threshold_mb() in tts-sidecar/main.py (unset or 0 → _VRAM_HARD_FRACTION×total, below 0 → off)
    apply: 'restart-sidecar', risk: 'high',
  },
  {
    key: 'sidecar.vramFreeFloorMb',
    env: 'SIDECAR_VRAM_FREE_FLOOR_MB',
    group: 'gpu-lifecycle',
    label: 'Per-card VRAM free floor (MB)',
    help: 'Absolute free-VRAM headroom below which a card is treated as critically low and the sidecar recycles. The only OOM guard for Kokoro/Whisper (their VRAM is invisible to the torch-reserved metric). Default 1024MB.',
    type: 'integer',
    default: 1024,
    min: 0,
    apply: 'restart-sidecar', risk: 'medium',
  },

  // ── analyzer-sampling (additions) ─────────────────────────────────────────
  {
    key: 'analyzer.ollama.numCtx',
    env: 'ANALYZER_NUM_CTX',
    group: 'analyzer-sampling',
    label: 'Ollama num_ctx',
    help: 'Context-window size handed to Ollama on every /api/chat call. Ollama keys the KV cache by (model, num_ctx), so warming with default 32768 and then changing it forces a re-load. Larger = more KV-cache VRAM; 32768 gives large/non-Latin chapters headroom (the stage-1/2 chunkers handle anything still over budget). Lower it if a bigger analyzer model strains the GPU. Feeds max(2000|1000, min(analyzer.stage{1,2}.localInputFraction × this × ~2 chars/token, analyzer.stage{1,2}.chunkCharBudget)) — floor 2000 for stage 1, 1000 for stage 2 — for local (context-family) engines; Gemini engines ignore this knob entirely. When the context of a fallback target, or the window Ollama serves a primary model (its native context from /api/show, when below this setting), is below 32768, stage 1, stage 2 and the later passes cap each chunk at (context - 4000) / 4 x 2 characters so the answer fits (6192 at 16384); the escalation and non-story calls keep the plain budget. On such a primary, stage 1 also subtracts its fixed prompt, and sends only the part of the running character roster that fits (the most frequent and most recent characters), warning you when it trims it; a window smaller than the prompt itself still runs, with a warning. Smaller chunks mean slower runs, and a verbose model on a window this small can still truncate; 32768 or more is recommended. This is a ceiling: a model whose native context (read from Ollama /api/show) is smaller is sent its native context instead.',
    type: 'integer', min: 0,
    default: 32768, // ← ANALYZER_NUM_CTX constant in analyzer/ollama.ts
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.ollama.numGpu',
    env: 'ANALYZER_NUM_GPU',
    group: 'analyzer-sampling',
    label: 'Ollama num_gpu',
    help: 'Number of GPU layers for Ollama (999 = all layers). Ollama treats this as part of its load-time cache key alongside num_ctx, so mismatching values between /load and /api/chat can force redundant model swaps. Hardcoded today; registering this env name lifts it to a runtime knob.',
    type: 'integer', min: 0,
    default: 999, // ← ANALYZER_NUM_GPU constant in analyzer/ollama.ts (line 150)
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.ollama.concurrency',
    env: 'ANALYZER_OLLAMA_CONCURRENCY',
    group: 'analyzer-sampling',
    label: 'Ollama analyzer concurrency (K)',
    help: 'Max analyzer /api/chat calls in flight at once — the width of both the global analyzer limiter and the chapter/chunk worker pool. Takes effect on the NEXT analysis run (no restart). Concurrency is bounded per resident model by a GPU lease, so raising K is safe (no cross-engine OOM) and does NOT change TTS width. Set K to what the resident model\'s spare VRAM fits: 6GB big-model 1, 8GB small-model 2, dual-card 4. CRITICAL: also set Ollama-side OLLAMA_NUM_PARALLEL >= K — otherwise Ollama serves 1 slot and the calls serialise regardless of K.',
    type: 'integer', min: 1,
    default: 2,
    apply: 'live', risk: 'high',
  },
  {
    key: 'analyzer.ollama.warmTimeoutMs',
    env: 'ANALYZER_OLLAMA_WARM_TIMEOUT_MS',
    group: 'analyzer-sampling',
    label: 'Ollama warm timeout (ms)',
    help: 'How long to wait for a cold Ollama model to load into VRAM (the keep_alive warm call the Analysing screen fires before the first chapter, and the manual Load button). Default 120000 (2 min) — a large model (e.g. 15 GB) on a slow disk can exceed the old hard 30s and read as "unreachable" when it was only loading. A connection refusal is still reported immediately; only a genuine load wait is bounded by this.',
    type: 'integer', min: 1000,
    default: 120_000, // ← WARM_TIMEOUT_MS fallback in routes/ollama-health.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'analyzer.evalStats.enabled',
    env: 'CASTWRIGHT_EVAL_SAMPLE',
    group: 'analyzer-sampling',
    label: 'Analyzer eval-rate telemetry',
    help: 'Record per-pass Ollama decode speed (tok/s) to a JSONL log shown in '
        + "the Admin analyzer-throughput panel. Best-effort; turn off to disable capture.",
    type: 'boolean',
    default: true,
    apply: 'live', risk: 'low',
  },
  {
    key: 'gpu.split.probe',
    env: 'CASTWRIGHT_GPU_SPLIT_PROBE',
    group: 'analyzer-sampling',
    label: 'GPU-split detection probe',
    help: 'Enable on-demand nvidia-smi probes to detect whether the analyzer\'s Ollama model is split across multiple GPUs. '
        + 'Cached for 60s per probe. Default on; turn off to skip the diagnostic overhead if this information is not needed.',
    type: 'boolean',
    default: true,
    apply: 'live', risk: 'low',
  },

  // ── audio-loudness ────────────────────────────────────────────────────────
  {
    key: 'audio.loudnorm.enabled',
    env: 'AUDIO_LOUDNORM_ENABLED',
    group: 'audio-loudness',
    label: 'Loudnorm enabled',
    help: 'Enable EBU R128 two-pass loudness normalisation; disable to skip normalisation entirely.',
    type: 'boolean',
    default: true, // ← finalize-chapter-write.ts: enabled unless env === 'false'
    apply: 'live', risk: 'low',
  },
  {
    key: 'audio.loudnorm.targetLufs',
    env: 'AUDIO_LOUDNORM_TARGET',
    group: 'audio-loudness',
    label: 'Target LUFS',
    help: 'Integrated loudness target in LUFS; -16 matches the Audible/ACX audiobook spec.',
    type: 'number',
    default: -16, // ← DEFAULT_LOUDNORM_OPTIONS.target in tts/loudnorm.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'audio.loudnorm.lra',
    env: 'AUDIO_LOUDNORM_LRA',
    group: 'audio-loudness',
    label: 'Loudness range (LRA)',
    help: 'Target loudness range in LU; 11 is the audiobook community standard.',
    type: 'number',
    default: 11, // ← DEFAULT_LOUDNORM_OPTIONS.lra in tts/loudnorm.ts
    apply: 'live', risk: 'low',
  },
  {
    key: 'audio.loudnorm.truePeak',
    env: 'AUDIO_LOUDNORM_TP',
    group: 'audio-loudness',
    label: 'True-peak ceiling (dBTP)',
    help: 'True-peak ceiling; -1.5 leaves headroom for codec inter-sample peaks.',
    type: 'number',
    default: -1.5, // ← DEFAULT_LOUDNORM_OPTIONS.tp in tts/loudnorm.ts
    apply: 'live', risk: 'low',
  },

  // ── analyzer-models ───────────────────────────────────────────────────────
  {
    key: 'analyzer.ollama.url',
    env: 'OLLAMA_URL',
    group: 'analyzer-models',
    label: 'Ollama URL',
    help: 'Base URL of the local Ollama daemon.',
    type: 'string',
    default: 'http://localhost:11434', // ← OLLAMA_URL default in server/.env.example (line 22)
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.ollama.model',
    env: 'OLLAMA_MODEL',
    group: 'analyzer-models',
    label: 'Ollama model',
    help: 'Ollama model tag used for local analysis when no analysis model is chosen in Model Manager (the picker reads "Automatic"). OLLAMA_MODEL beats this setting; a model chosen in the picker beats both. A name without a tag (llama2, library/llama2) is used as the name Ollama reports (llama2:latest).',
    type: 'string',
    default: 'qwen3.5:4b', // ← the shipped Ollama model: used when nothing is chosen and neither OLLAMA_MODEL nor an override is set
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.gemini.model',
    env: 'GEMINI_MODEL',
    group: 'analyzer-models',
    label: 'Gemini analyzer model',
    help: 'Gemini model used when the analyzer engine is Gemini and no Gemini model is chosen in Model Manager, and as the fallback when Analyzer fallback is gemini. GEMINI_MODEL beats this setting; a Gemini model chosen in the picker beats both for a Gemini run. Ships defaulting to gemini-3.5-flash-lite (500 RPD, comfortably parses a novel). Switch to a gemma-* model (30 RPM / 14,400 RPD, its own free-tier bucket) to avoid the RECITATION content filter that can block copyrighted-book chapters on gemini-* models.',
    type: 'string',
    // #2179 — analyzer/index.ts, routes/analysis.ts, and run-eval-cli.ts used
    // to read process.env.GEMINI_MODEL directly with a hardcoded
    // `?? 'gemma-4-31b-it'` last-resort fallback, deliberately different from
    // this default (RECITATION-safe). That divergence depended on
    // server/.env.example always shipping this line ACTIVE so the two values
    // matched in practice; once the emitter started shipping the generated
    // block commented out (#2179), the divergence would have silently become
    // real for every fresh install. All three sites were converted to
    // configValue('analyzer.gemini.model') instead, so this default is now
    // the only fallback — the gemma-4-31b-it literal is retired.
    default: 'gemini-3.5-flash-lite', // ← GEMINI_MODEL default mirrored in server/.env.example
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.fallback.target',
    env: 'ANALYZER_FALLBACK_TARGET',
    group: 'analyzer-models',
    label: 'Analyzer fallback',
    help: 'Where analysis goes, one hop, when the local Ollama daemon or an OpenAI-compatible endpoint is unreachable (connection refused or timed out before a reply). "off": no fallback, the run fails naming the server. "local": the Ollama model a local run uses (the Ollama model chosen in Model Manager; when none is chosen, or the chosen model is not an Ollama model, OLLAMA_MODEL, else the Advanced Settings analyzer.ollama.model override, else the shipped default). "gemini" (default): the Gemini analyzer model, only when a Gemini API key is set. Or pick an endpoint model. A reply that breaks off mid-stream or a proxy 502 is retried, never a fallback. The fallback is never itself wrapped, a Gemini run never falls back, and persona generation never falls back. Saving a target whose endpoint is missing, or "gemini" with no key, is refused. An install that switched the old Model Manager "Cloud fallback" off reads as "off" until this is set.',
    type: 'analyzer-engine',
    options: ['off', 'local', 'gemini'],
    /* off | local | gemini | an endpoint model id — the grammar of analyzer/model-id.ts, repeated as a
       literal because registry.ts must stay pure data (registry-imports.guard.test.ts); registry.test.ts
       pins it against parseEndpointModelId. The only 'analyzer-engine' pattern that admits `off`. */
    pattern: /^(off|local|gemini|openai:[a-z0-9-]{1,40}::.+)$/,
    default: 'gemini',
    apply: 'live',
    risk: 'medium',
  },
  {
    key: 'analyzer.gemini.voiceStyleModel',
    env: 'VOICE_STYLE_MODEL',
    group: 'analyzer-models',
    label: 'Voice-style model',
    help: 'Gemini model used to design each cast member\'s natural-language voice persona (one call per character). Pinned to gemini-3.1-flash-lite (its own free-tier RPD bucket). Routes through the same per-model rate limiter as the main analyzer.',
    type: 'string',
    default: 'gemini-3.1-flash-lite', // ← VOICE_STYLE_MODEL default in server/.env.example (line 47, commented default)
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.personaGeneration.engine',
    env: 'PERSONA_GEN_ENGINE',
    group: 'analyzer-models',
    label: 'Persona generation engine',
    help: 'Which model writes the short voice description behind each designed voice. "auto" (default) uses Gemini when a Gemini key is saved, otherwise your default analysis model. "gemini" uses the Gemini API (Voice-style model); the exception is PERSONA_GEN_ENGINE=gemini in server/.env or the environment with no Gemini key, which counts as "auto". "local" uses Ollama (Persona local model). An OpenAI-compatible endpoint model (openai:<endpoint>::<model>, picked from the list) uses that endpoint, with its rate limits, concurrency and GPU card. If the chosen model fails, no other one is tried: you get a clear message. Saving an endpoint model whose endpoint is not configured is refused.',
    type: 'analyzer-engine',
    options: ['auto', 'local', 'gemini'],
    /* auto | local | gemini | an endpoint model id — the grammar of analyzer/model-id.ts, repeated as a literal
       because registry.ts must stay pure data (registry-imports.guard.test.ts); registry.test.ts pins it
       against parseEndpointModelId over the shared id case table. Case-sensitive, like the old enum. */
    pattern: /^(auto|local|gemini|openai:[a-z0-9-]{1,40}::.+)$/,
    default: 'auto',
    formerDefaults: ['gemini'],
    apply: 'live',
    risk: 'medium',
  },
  {
    key: 'analyzer.personaGeneration.localModel',
    env: 'PERSONA_GEN_LOCAL_MODEL',
    group: 'analyzer-models',
    label: 'Persona local model',
    help: 'Ollama model tag (e.g. qwen3.5:9b) used when Ollama writes the voice descriptions (persona generation engine "local", or "auto" with a local default analysis model). Blank inherits the analyzer\'s resolved local model, so a box that has run local analysis needs no extra download.',
    type: 'string',
    default: '',
    apply: 'live',
    risk: 'low',
  },
  {
    key: 'analyzer.phase0.model',
    env: 'ANALYZER_PHASE0_MODEL',
    group: 'analyzer-models',
    label: 'Phase-0 model override',
    help: 'When set, drives Phase 0 (cast detection) with this specific model while Phase 1 uses ANALYZER_PHASE1_MODEL. Leave empty to use the selected analyzer engine (chosen in Admin → Model Manager) for both phases. The two analyzers hit independent rate-limit buckets, so quota is effectively doubled.',
    type: 'string',
    default: '', // ← ANALYZER_PHASE0_MODEL unset by default in server/.env.example (line 60)
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.phase1.model',
    env: 'ANALYZER_PHASE1_MODEL',
    group: 'analyzer-models',
    label: 'Phase-1 model override',
    help: 'When set, drives Phase 1 (sentence attribution) with this specific model while Phase 0 uses ANALYZER_PHASE0_MODEL. Leave empty to use the selected analyzer engine (chosen in Admin → Model Manager).',
    type: 'string',
    default: '', // ← ANALYZER_PHASE1_MODEL unset by default in server/.env.example (line 61)
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.phase1.minLagChapters',
    env: 'ANALYZER_PHASE1_MIN_LAG_CHAPTERS',
    group: 'analyzer-models',
    label: 'Phase-1 minimum lag (chapters)',
    help: 'Minimum number of Phase-0 chapters that must complete ahead of any Phase-1 dispatch. Ensures the roster is populated before attribution starts. Set to 0 to release the lag entirely. Only active when the per-phase model split is configured.',
    type: 'integer', min: 0,
    default: 10, // ← DEFAULT_PHASE1_MIN_LAG_CHAPTERS in analyzer/select-analyzer.ts (line 136)
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.ollama.expectedDevice',
    env: 'ANALYZER_EXPECTED_DEVICE',
    group: 'analyzer-models',
    label: 'Expected analyzer GPU',
    help: 'Declare the GPU index you\'ve pinned Ollama to via the OS-level steps '
        + '(e.g. "0"; the nvidia-smi index, which Castwright assumes matches the voice engine\'s CUDA index). '
        + 'This app cannot pin an external Ollama daemon\'s device (see docs/local-llm.md '
        + '"Pinning the analyzer to 100% GPU"), so the value is a declaration. It is used for two things: a '
        + 'detected split that contradicts it is called out in the Advanced Configuration warning below, '
        + 'and on a box with more than one CUDA card it tells Castwright which card the analyzer lives on, '
        + 'so it may unload the idle Ollama model to make room for a voice model on THAT card when '
        + 'something outside Castwright is filling it. Left blank on a multi-GPU box, Ollama is not '
        + 'unloaded for that purpose.',
    type: 'string',
    pattern: /^\d*$/,
    default: '', // no coded default — empty string means "no declared expectation"
    apply: 'live', risk: 'low',
  },

  // ── analyzer-prompts ──────────────────────────────────────────────────────
  {
    key: 'prompt.castDetection',
    env: '',
    group: 'analyzer-prompts',
    label: 'Cast detection prompt',
    help: 'The skill file sent to the analysis model for Phase-0 cast detection. Editing forks a local copy at the path below; the server reads the file on every analysis call so changes take effect without a restart.',
    type: 'string', isPrompt: true,
    default: 'skills/audiobook-character-detection-per-chapter.md', // ← confirmed exists at skills/audiobook-character-detection-per-chapter.md
    apply: 'live', risk: 'high',
  },
  {
    key: 'prompt.sentenceAttribution',
    env: '',
    group: 'analyzer-prompts',
    label: 'Sentence attribution prompt',
    help: 'The skill file sent to the analysis model for Phase-1 sentence attribution. Editing forks a local copy; changes take effect without a restart.',
    type: 'string', isPrompt: true,
    default: 'skills/audiobook-sentence-attribution.md', // ← confirmed exists at skills/audiobook-sentence-attribution.md
    apply: 'live', risk: 'high',
  },
  {
    key: 'prompt.emotionAnnotation',
    env: '',
    group: 'analyzer-prompts',
    label: 'Emotion annotation prompt',
    help: 'The skill file sent to the analysis model for per-quote emotion annotation. Editing forks a local copy; changes take effect without a restart.',
    type: 'string', isPrompt: true,
    default: 'skills/audiobook-emotion-annotation.md', // ← confirmed exists at skills/audiobook-emotion-annotation.md
    apply: 'live', risk: 'high',
  },
  {
    key: 'prompt.scriptReview',
    env: '',
    group: 'analyzer-prompts',
    label: 'Script review prompt',
    help: 'The skill file sent to the analysis model for per-chapter script review (strip_tag/split/extract_dialogue/merge/fix_emotion ops). Editing forks a local copy; changes take effect without a restart.',
    type: 'string', isPrompt: true,
    default: 'skills/audiobook-script-review.md', // ← confirmed exists at skills/audiobook-script-review.md
    apply: 'live', risk: 'high',
  },
  {
    key: 'prompt.instructAnnotation',
    env: '',
    group: 'analyzer-prompts',
    label: 'Instruct-annotation prompt',
    help: 'The skill file sent to the analysis model for per-chapter instruct-annotation (delivery directions + vocalization flags). Editing forks a local copy; changes take effect without a restart.',
    type: 'string', isPrompt: true,
    default: 'skills/audiobook-instruct-annotation.md', // ← confirmed exists at skills/audiobook-instruct-annotation.md
    apply: 'live', risk: 'high',
  },
  {
    key: 'prompt.voiceStyle',
    env: '',
    group: 'analyzer-prompts',
    label: 'Voice-style prompt',
    help: 'The skill file sent to the model for voice-persona generation (one call per cast member). Editing forks a local copy; revert restores the shipped prompt.',
    type: 'string', isPrompt: true,
    default: 'skills/audiobook-voice-style.md', // ← shipped skill file (extracted from voice-style.ts)
    apply: 'live', risk: 'high',
  },

  // ── lan-access ───────────────────────────────────────────────────────────
  {
    key: 'lan.deviceTokenTtlDays',
    env: 'LAN_DEVICE_TTL_DAYS',
    group: 'lan-access',
    label: 'Device authorization lifetime (days)',
    help: 'How long a NEWLY authorized browser or device stays valid. Changing this does not extend authorizations that already exist — re-authorize a device to give it the new lifetime.',
    type: 'integer', min: 1, max: 400,
    default: 365,
    apply: 'live', risk: 'low',
  },

  // ── analyzer-structure ────────────────────────────────────────────────────
  {
    key: 'analyzer.structure.enabled',
    env: 'STRUCTURE_ENGINE',
    group: 'analyzer-structure',
    label: 'Structure engine',
    help: 'Deterministic dialogue-structure pass that checks attributions against speech tags and derives honest confidence. Off = pre-engine behaviour.',
    type: 'boolean',
    default: true,
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.structure.escalation',
    env: 'ATTRIBUTION_ESCALATION',
    group: 'analyzer-structure',
    label: 'Attribution escalation',
    help: "Second-pass re-query of unresolved dialogue windows: 'local' (default) uses the configured analyzer, 'cloud' the Gemini-API Gemma model, 'off' disables.",
    type: 'enum', options: ['off', 'local', 'cloud'],
    default: 'local',
    apply: 'live', risk: 'medium',
  },
  {
    key: 'analyzer.structure.maxWindowsPerChapter',
    env: 'ESCALATION_MAX_WINDOWS_PER_CHAPTER',
    group: 'analyzer-structure',
    label: 'Escalation windows per chapter',
    help: 'Cap on re-queried conversation windows per chapter.',
    type: 'integer', min: 0,
    default: 120,
    apply: 'live', risk: 'low',
  },
  {
    key: 'analyzer.structure.maxWindowsPerBook',
    env: 'ESCALATION_MAX_WINDOWS_PER_BOOK',
    group: 'analyzer-structure',
    label: 'Escalation windows per book',
    help: 'Cap on re-queried conversation windows per full-book analysis.',
    type: 'integer', min: 0,
    default: 600,
    apply: 'live', risk: 'low',
  },
];

/** The default that applies on `platform`. The frontend mock catalogue loads this module in
    the browser, which has no `process`, so it gets the static `default`. */
export function knobDefault(
  knob: ConfigKnob,
  platform = typeof process === 'undefined' ? undefined : process.platform,
): number | boolean | string {
  return (platform && knob.platformDefaults?.[platform]) ?? knob.default;
}

export function allKnobs(): ConfigKnob[] {
  return KNOBS;
}
export function getKnob(key: string): ConfigKnob | undefined {
  return KNOBS.find((k) => k.key === key);
}
export function knobByEnv(env: string): ConfigKnob | undefined {
  return KNOBS.find((k) => k.env === env);
}
export function knobsInGroup(groupId: string): ConfigKnob[] {
  return KNOBS.filter((k) => k.group === groupId);
}
