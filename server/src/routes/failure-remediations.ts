/* fs-19 / fe-29 — canonical failure copy, shared by the server taxonomy
   (failure-taxonomy.ts pulls each signature's strings from here) and the
   frontend Help view (src/views/help.tsx imports this file across the package
   boundary; Vite bundles it statically so Help works offline).

   RULES:
   - Import NOTHING. This file must type-check identically under both the
     server (NodeNext) and frontend (bundler) tsconfigs and must never pull
     server-only code into the frontend bundle.
   - Keys must exactly equal the FailureCode union in failure-taxonomy.ts and
     the OpenAPI FailureCode enum — pinned by a test on the server side and a
     `satisfies` check on the frontend side.
   - `helpDetail` is OPTIONAL longer prose rendered only by the Help view. */

export interface FailureRemediationCopy {
  userMessage: string;
  remediation: string;
  helpDetail?: string;
}

/* The way out for damaged cast and voice files (#6868). The in-app "Restore from backup" brings back
   state.json only, so these name the full backup and the label of the library's import button. It
   adds a second book: the damaged one stays in the way until it is parsed again or deleted. */
export const IMPORT_FULL_BACKUP =
  'If you have a full backup (.zip) of this book, choose "Import portable bundle" in the library: the ' +
  'book comes back beside this one, with the voices in the backup.';
export const OR_DELETE_IF_IMPORTED = 'or delete it if you have imported a full backup (.zip) of it';
/** With a damaged state.json the app can't parse the book again, but it can restore a snapshot
 *  of it (#7012). */
export const REPLACE_DAMAGED_BOOK =
  'Restore a snapshot of that book in the library. If it has none, import a full backup (.zip) of it, or its manuscript, then delete the damaged book. Then try again.';

export const FAILURE_REMEDIATIONS = {
  'synth-timeout': {
    userMessage:
      'Voice synthesis timed out for this chapter — the local engine stalled (often the ' +
      'voice engine reclaiming memory mid-render). Skipped so the queue advances; click Retry to re-render.',
    remediation:
      'Click Retry on this chapter. If it times out repeatedly, restart the voice engine to clear ' +
      'a wedged GPU state, then retry.',
  },
  'sidecar-unreachable': {
    userMessage: 'Local voice engine not running — start it and resume.',
    remediation:
      'Start the voice engine (npm start launches it automatically), wait for the voice engine pill to ' +
      'go green, then resume the run.',
  },
  'recycle-storm': {
    userMessage: 'The voice engine kept restarting while rendering this chapter.',
    remediation:
      'The voice engine is likely thrashing — the host-memory leak (side-11) or too little ' +
      'VRAM/RAM headroom. Restart the voice engine and/or lower generation concurrency, then Retry. ' +
      'The RAM limit can be the cause too: raise "Hard restart threshold" in Advanced Configuration ' +
      '(the wiki page Advanced Settings explains how).',
  },
  'vram-spill': {
    userMessage:
      'The GPU ran out of video memory (VRAM) mid-render — too many models were resident at once.',
    remediation:
      'Unload any models you are not generating with (the analyzer Ollama, or a second voice engine) ' +
      'from the model pills, then retry. On an 8 GB card keep only one heavy voice engine loaded.',
  },
  oom: {
    userMessage:
      'The voice engine was killed by the operating system — the machine ran out of host RAM.',
    remediation:
      'Close other memory-heavy apps and retry. If it recurs, the voice engine is leaking — restart it ' +
      'to reset its host memory, then resume.',
  },
  'disk-full': {
    userMessage: 'The workspace volume is out of disk space — the chapter audio could not be written.',
    remediation:
      'Free up disk space on the workspace volume (delete old exports, or move the workspace to a ' +
      'larger drive), then retry the chapter.',
  },
  'analyzer-rate-limit': {
    userMessage: 'Gemini TTS rate-limited — stopped run; resume later or switch to a local engine.',
    remediation:
      'Wait for the quota window to reset (Gemini free-tier resets daily), or switch to a local ' +
      'engine (Kokoro / Qwen) in the engine picker, then resume.',
  },
  'analyzer-unreachable': {
    userMessage:
      'The analyzer could not be reached or stopped responding — the local Ollama daemon is down, ' +
      'or the analyzer service returned a server error.',
    remediation:
      'Check that Ollama is running (ollama serve), or switch the analyzer to Gemini in ' +
      'Admin → Model Manager with a GEMINI_API_KEY. Then retry the chapter or resume the run.',
    helpDetail:
      'Analyzer fallback in Advanced settings decides where analysis goes when Ollama cannot be reached. ' +
      'By default it is Gemini, which needs a Gemini API key, so this error usually means there was no fallback ' +
      'to use (no key, or Analyzer fallback is Off), or that the fallback failed too. ' +
      'If the analyzer is Gemini, this is a Google-side outage: retry the chapter or resume the run later. ' +
      'Nothing in your setup needs changing.',
  },
  'analyzer-content-blocked': {
    userMessage:
      "Gemini blocked this chapter — its recitation filter refused the source text. The gemini-* " +
      "models reject text they recognise as copyrighted, and a published book's opening chapter is " +
      'the classic trigger.',
    remediation:
      'Switch the analyzer to a gemma-* model (set GEMINI_MODEL=gemma-4-31b-it in server/.env — the ' +
      'gemma family is not subject to the recitation filter) or to Local Ollama in ' +
      'Admin → Model Manager, then click Retry.',
    helpDetail:
      'The block is deterministic — retrying the same model on the same text fails identically, so ' +
      'it is not a transient error. gemma-* runs on a separate API bucket without recitation ' +
      'filtering; any local Ollama model (e.g. qwen3.5:4b) avoids the filter entirely and is the ' +
      'most robust choice for copyrighted manuscripts.',
  },
  'analyzer-truncated': {
    userMessage:
      'The analyzer model cut its reply short — a chapter section was too large for one ' +
      'analyzer call, even after automatic re-splitting.',
    remediation:
      'Retry the chapter. If it recurs, lower STAGE1_CHUNK_CHAR_BUDGET (for a cast-detection failure) or ' +
      'STAGE2_CHUNK_CHAR_BUDGET (for an attribution failure) in server/.env (or Advanced Settings), or ' +
      'switch to a stronger analyzer model.',
  },
  'analyzer-reasoning-overflow': {
    userMessage:
      'The analyzer model spent its whole output budget reasoning and returned no answer, so the analysis ' +
      'stopped: the same settings would overflow again on every chapter, and splitting never shrinks reasoning.',
    /* #3084 F7 — a step list, ending in the sentence F7 requires verbatim.
       classifyAnalysisFailure prepends per-instance sentences to this text: a
       reasoning lead (#3084 wave 5a, 5.5-D1) — 'Lower reasoning in <control>.'
       when reasoningOverflowFixes offers a reasoning fix (level above the
       control's floor), otherwise 'Reasoning: <control>.'
       (failure-taxonomy.ts reasoningRemediationLead) — then, when a custom
       payload set the output cap, the payload key to raise (wave 5b,
       payloadCapRemediationLead). reasoningOverflowFixes carries the matching
       structured fixes. */
    remediation:
      "Give the model more room: for Gemini, if you set 'Gemini max output tokens' in Advanced Settings below " +
      "Auto, raise it or set it back to 0 (Auto, the model's own limit), otherwise switch to a different " +
      "analyzer model; for Ollama, if you set 'Ollama num_predict' (ANALYZER_NUM_PREDICT) above -1, raise it or set it " +
      "back to -1 (unlimited), otherwise raise 'Ollama num_ctx' (ANALYZER_NUM_CTX), the context window the " +
      'prompt and the whole reply must fit in. Or switch to a different analyzer model. Then resume — ' +
      'finished chapters are kept.',
  },
  'analyzer-timeout': {
    userMessage:
      'The analyzer request was stopped because it ran past a time limit without finishing, instead of ' +
      'being left to hang.',
    remediation:
      "Retry the chapter. If it recurs: when a thinking Gemini model stayed silent before answering, raise " +
      "'Gemini thinking idle timeout' (analyzer.gemini.thinkingIdleTimeoutMs, GEMINI_THINKING_IDLE_MS; at most " +
      "290000 ms, a deliberate local ceiling); when a request ran too long overall, raise 'Gemini request " +
      "ceiling' (ANALYZER_GEMINI_REQUEST_CEILING_MS) in Advanced Settings, or the endpoint's request time limit " +
      'for an OpenAI-compatible endpoint. Or switch to a faster analyzer model.',
  },
  'analyzer-daily-quota': {
    userMessage: "The analyzer's free-tier daily quota is exhausted.",
    remediation:
      'Switch to a different analyzer model (GEMINI_MODEL in server/.env or Advanced Settings — ' +
      'each model has its own daily bucket), use the local Ollama analyzer, or wait for the quota ' +
      'reset shown in the error.',
  },
  'attribution-incomplete': {
    userMessage:
      "Some lines in this chapter may be unattributed — the analyzer's answer did not cover every " +
      'sentence, so the best take was kept and the chapter was flagged.',
    remediation:
      'Click Retry on this chapter to re-run attribution. Already-attributed lines are kept; a ' +
      'retry usually fills the gaps.',
  },
  'attribution-collapse': {
    /* #2342 item 2 — distinct from `attribution-incomplete`: every sentence
       WAS covered here, so "did not cover every sentence" / "retry usually
       fills the gaps" is false on every count. The cast was ignored (every
       spoken line handed to the narrator) or the dialogue markers themselves
       were lost, not dropped prose. */
    userMessage:
      "This chapter's cast was not used — every (or nearly every) spoken line was attributed to the " +
      'narrator instead of the character speaking it, or the dialogue markers were lost outright.',
    remediation:
      "Click Retry on this chapter to re-run attribution. If it repeats, check that the book's " +
      'language is set correctly on the confirm screen — a dash-convention language is what makes ' +
      'this check active at all.',
  },
  'attribution-ungrounded': {
    /* #5145 — the model returned sentences that are not in the chapter at all
       (seen on a one-line chapter), so the take was thrown away rather than
       saved. The sentence must hold on a first analysis too, where the chapter
       had nothing before (#5197). */
    userMessage:
      'The analysis returned text that is not in this chapter, so it was not saved, and nothing for this chapter was changed.',
    remediation:
      'Click Retry on this chapter. If it happens again, try a different or larger analyzer model, and ' +
      "check that the chapter's text came through the upload correctly.",
  },
  auth: {
    userMessage: 'Authentication failed — an API key or access setting is missing, wrong or expired.',
    remediation:
      'Check the API key or access setting of the service that failed, then retry: the Gemini API key (Settings, or ' +
      'GEMINI_API_KEY in server/.env, which takes precedence; restart the server after changing it), ' +
      "the Ollama server's access settings, or the endpoint's API key.",
  },
  'xtts-speaker-desync': {
    userMessage:
      'Local voice engine rejected a speaker — the voice catalog is out of sync with the loaded model. ' +
      'Stop the voice engine, re-run the speaker manifest audit, and regenerate.',
    remediation:
      'Stop the voice engine, re-run the speaker-manifest audit, then restart the voice engine and ' +
      'regenerate this chapter.',
  },
  'cuda-poisoned': {
    userMessage:
      'Local voice engine hit a CUDA error and is auto-restarting (the CUDA context is corrupted ' +
      'process-wide; only a fresh Python process recovers). Wait ~10 seconds for the voice engine pill ' +
      'to go green again, then click Retry on this chapter. The offending text is in the voice engine ' +
      'log (text_preview=) — usually a stray zero-width or control char in the manuscript.',
    remediation:
      'Wait ~10 seconds for the voice engine to respawn (the pill goes green), then click Retry. If it ' +
      'recurs on the same chapter, check the voice engine log text_preview= for a stray control char.',
  },
  'gpu-acceleration-unavailable': {
    userMessage:
      'GPU acceleration is unavailable, so the voice engine is running on the CPU (slower, ' +
      'but it still works). Common on AMD: the GPU driver is too old, the GPU model isn’t ' +
      'in the supported set, or a DirectML operation isn’t supported and Kokoro fell back ' +
      'to CPU.',
    remediation:
      'Update your GPU driver (AMD: the latest Adrenalin). Confirm your GPU is supported for ' +
      'ROCm/DirectML — some integrated/older cards are not. AMD support is an experimental ' +
      'preview; if it won’t accelerate, set the Accelerator to CPU in Advanced settings to ' +
      'silence this, or switch back to a supported NVIDIA/Apple machine for full speed.',
  },
  'model-not-loaded': {
    userMessage:
      'The voice engine is not loaded yet — synthesis was requested before the model ' +
      'finished loading.',
    remediation:
      'Load the engine from its model pill (or wait for the auto-load to finish — the pill turns ' +
      'green), then retry the chapter.',
  },
  'voice-not-designed': {
    userMessage:
      'A non-English chapter needs a designed voice for every speaking character — the English-only ' +
      'Kokoro fallback cannot stand in.',
    remediation: 'Design the missing voice(s) in the cast view, then retry the chapter.',
  },
  'voice-load-failed': {
    userMessage: 'A voice file could not be loaded.',
    remediation:
      'Re-design it (designed voice) or re-clone it (cloned voice) in the cast view. Then retry the chapter.',
  },
  'cloned-voice-broken': {
    /* fs-38 Wave 3b2 (T7) — a cloned voice must never be silently substituted
       with another, so the resolver fails the chapter instead. This copy is
       deliberately reason-NEUTRAL (never names Qwen specifically, so a
       wrong-engine break — the character just doesn't route to Qwen this
       run, which Qwen itself may be perfectly healthy — can never misread as
       "Qwen is unavailable"). The reason-specific detail (which voice, and
       why: revoked / missing sample / wrong engine / re-derive failed) rides
       in the chapter's own errorReason line, sourced straight from
       UnresolvableClonedVoiceError's message (see generation.ts's short-
       circuit before describeSynthesisError, mirroring the isStall/
       isRecycleStorm precedent) — this static copy is the fallback shown by
       the offline Help view.

       #1979 — the `derive-failed` clause below is worded from
       UnresolvableClonedVoiceError.fromList's own live remedy ("re-run the
       clone for <engine> and check the sidecar log", clone-voice-resolver.ts)
       rather than a second, drifting phrasing — engine name dropped to keep
       this copy reason-neutral like the rest of it.

       #2023 — the `misattributed-substitution` reason (a healthy cloned
       narrator refusing to borrow an orphaned characterId's line) has no
       cast row to reassign and nothing wrong with the voice to repair, so
       its own remedy ("re-attribute … in the Manuscript view",
       clone-voice-resolver.ts's `fromList`) is added alongside the others
       here too, for the same reason-neutral, list-every-possible-fix
       precedent the `derive-failed` clause set. */
    userMessage:
      "A cloned voice in this chapter can't be used as itself — a real person's voice is never " +
      'substituted with another. See the reason above for which voice and why.',
    remediation:
      "Re-upload the voice's sample, restore consent, re-run the clone and check the sidecar log, " +
      'switch the book to the engine the voice was cloned for, re-attribute the affected sentence(s) ' +
      'in the Manuscript view, or reassign the character — then generate again.',
  },
  'lock-contention': {
    /* #2260 — one operation on a book waited too long for another to release
       that book's file lock. Nothing is broken; the work simply queued behind
       something else and gave up after ten seconds.

       `userMessage` here is the OFFLINE HELP prose. The live analysis path
       substitutes `LOCK_CONTENTION_REQUEST_ERROR` (workspace/file-lock.ts) —
       the same sentence the merge routes return — because this file may not
       import anything, so it cannot share that constant. Keep the two saying
       the same thing; deliberately neither names a file, a key or a path,
       which is the entire reason the curated copy exists. */
    userMessage:
      'Another operation on this book was still holding its file lock, so this one gave up waiting ' +
      '— that is contention, not a problem with the book or with what you asked for.',
    remediation:
      'Wait for the other operation to finish (a large library makes removing a voice from My voices ' +
      'the slowest one), then try again. Reload first to see whether the change landed anyway.',
    helpDetail:
      'Castwright takes a book aside while it changes anything about your cast, so two changes can ' +
      'never overwrite each other. A second change waits its turn and gives up after ten seconds ' +
      'rather than waiting forever. It is almost always over by the time you retry.',
  },
  'cast-unreadable': {
    /* #4031 - a re-analysis refused to start because the book's existing cast.json
       (or, #6862, the voices waiting after a Re-parse) could not be used as the prior
       cast. The live message and remediation are chosen by reason (transient vs damaged)
       in `classifyAnalysisFailure`; this is the offline Help prose covering both. */
    userMessage:
      "The book's cast, or the voices saved for it, could not be read, so the re-analysis was stopped and left them as they were.",
    remediation:
      'If something else briefly had the file open, wait a few seconds and run the analysis again. If ' +
      `the file is damaged, re-parse the book first. ${IMPORT_FULL_BACKUP}`,
  },
  'saved-voices-damaged': {
    /* #6868 - the file the voices wait in after a Re-parse is damaged. The run stops before a cast
       is written, and goes on only for the button this remediation names (the analysis screen
       shows it for this code alone). */
    userMessage: "This book's saved voices are damaged, so the analysis stopped and left the damaged file as it was.",
    remediation:
      `${IMPORT_FULL_BACKUP} Or choose "Analyse without the ` +
      'saved voices" on the analysis screen: the characters then get new voices, and the damaged file is kept.',
  },
  'saved-edits-unreadable': {
    /* #5197 - an analysis run refused to start because the book's saved edits could not be
       read right now. Nothing was changed: the edits file is as it was, and no chapter ran.
       The live message is the error's own fixed sentence; this is the offline Help prose. */
    userMessage: "Couldn't read this book's saved edits. Try again in a moment.",
    remediation:
      "Wait a few seconds (something else may have the book's files open), then run the analysis " +
      'again. Your saved edits were not changed.',
  },
  'language-unset': {
    /* #2515 — a chapter was rendered without a book language, so the voice
       engine had no language mapping for the cast. The chapter is skipped
       rather than guessed. */
    userMessage:
      "This book doesn't have a language set yet, so the voice engine can't pick the right voice for " +
      'the cast. Set the language in the book settings and try again.',
    remediation:
      'Open the book settings, choose a language for the book, then retry the chapter.',
  },
  'analyzer-request-rejected': {
    /* #3084 — a 400 from Ollama, Gemini or an OpenAI-compatible endpoint. The
       live message carries the provider's own (redacted) text and names the
       settings that shape the request; this is the offline Help copy. */
    userMessage:
      'The analyzer refused the request as invalid (HTTP 400) — something about how the request ' +
      'was shaped is not accepted by this model or server.',
    remediation:
      'Change one of the settings named in the error for this engine or endpoint, then retry. ' +
      'Castwright never retries a rejected request with a setting silently removed.',
    helpDetail:
      'A 400 has many causes: a structured-output mode the server does not support (LM Studio ' +
      'rejects "json", for example), a context or output size larger than the server allows, or an ' +
      "option the model does not accept. The provider's message is shown with any saved keys removed.",
  },
  'analyzer-invalid-output': {
    userMessage:
      "The analyzer's reply did not match the expected structure, even after an automatic retry.",
    remediation:
      'Retry the chapter. If it keeps failing, check the Structured output setting for this engine or ' +
      'endpoint, or pick a stronger model.',
  },
  'analyzer-endpoint-missing': {
    userMessage:
      'The run names an analyzer model it cannot use: the endpoint is not configured (it may have been deleted), ' +
      'or it is the saved default analysis model while the analyzer engine is not set to OpenAI-compatible, ' +
      'or the analyzer engine is OpenAI-compatible and the saved model is not an endpoint model.',
    remediation:
      'Pick a different model for this run, or make the analyzer engine and the default analysis model agree: ' +
      'an endpoint model needs the OpenAI-compatible engine, and any other model needs the engine it belongs to. ' +
      'If the model came from ANALYZER_PHASE0_MODEL / ANALYZER_PHASE1_MODEL in server/.env, fix or clear that value.',
  },
  unknown: {
    /* Rendered by the Help view only — the live unknown path shows trimRaw(raw) instead
       (a node fs error shows the curated fs sentence instead, #4233). */
    userMessage:
      'Something failed in a way the app does not recognise — the raw error message is shown in place of this line.',
    remediation:
      'Click Retry on this chapter. If it keeps failing, check the server / voice engine logs for the full ' +
      'error and report it.',
  },
} as const satisfies Record<string, FailureRemediationCopy>;
