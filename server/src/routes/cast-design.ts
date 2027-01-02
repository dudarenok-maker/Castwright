/* "Design full cast" bulk-design job — server-owned, SSE-streamed.

   POST /api/books/:bookId/cast/design        — start a job (with characterIds)
                                                 OR re-subscribe to an in-flight
                                                 one (bare body, no list).
   GET  /api/books/:bookId/cast/design/status — is a job live? (cold-boot probe)
   POST /api/books/:bookId/cast/design/pause   — cancel the book's job.

   One in-memory job per book (`inFlightByBook`). It KEEPS RUNNING when its last
   SSE subscriber disconnects (unlike generation's orphan-abort) so a browser
   reload can re-attach via the bare POST and resume the pill — that's the
   reload-resilience the third status pill promises. Each designed voice is
   persisted to cast.json the instant it completes (idempotent), so a server
   restart loses only the live pill, never work: re-clicking finishes the rest.

   The per-character work reuses the EXACT single-design path:
     - `generateVoiceStylePersona` (the selected persona engine) when the character has no persona,
     - `designQwenVoiceForCharacter` (sidecar design + audition cache, serialized
       per-book + GPU-fair via the shared design lock + semaphore),
     - `applyOverrideToCastFiles` to persist the override the way the drawer does
       (series scope for a series book, workspace scope for a standalone — which
       still writes the current book; the series filter would skip standalones).

   Concurrency hardening (targeted):
     - freshness-skip: re-read each character first; skip if it already has a
       Qwen voice (designed meanwhile, or a linked duplicate already got it),
     - mutual exclusion: refuse to start while an analysis run is live for the
       book (re-analysis rewrites the whole cast), and the single-design route
       refuses while THIS job is live (shared `design-lock` busy registry).

   Pairs with docs/features/NNN-design-full-cast.md. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { withGeneratedPersona } from '../workspace/linked-voice.js';
import { designedKeyOf } from '../workspace/series-voice-group.js';
import { requireBookStateLanguage, BookLanguageUnsetError } from '../workspace/scan.js';
import { BOOK_GONE } from '../workspace/book-op-lock.js';
import { runBookJob } from '../workspace/book-jobs.js';
import { refuseGatedSeriesFanOut } from '../workspace/repaired-series-refusal.js';
import { sidecarLanguageName } from '../tts/language.js';
import { castJsonPath } from '../workspace/paths.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { withCastLock } from '../workspace/cast-lock.js';
import { withoutDeadSlots } from '../workspace/borrowed-voice-link.js';
import { dropStaleVariants } from '../workspace/variant-base-rev.js';
import {
  isLockAcquisitionTimeout,
  itemFailureReason,
  requestFailureMessage,
  requestFailureMessageFs,
} from '../workspace/file-lock.js';
import { isTtsModelKey, TTS_MODEL_LABELS, type TtsModelKey } from '../tts/index.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import type { Emotion } from '../handoff/schemas.js';
import {
  DesignSlotTakenError,
  SeriesCloneRefusedError,
  VARIANT_EMOTIONS,
  designQwenVoiceForCharacter,
  hasDeclineMarker,
  persistEmotionVariant,
  moodNotAddedRefusal,
  hasMyVoiceQwenSlot,
  myVoiceVariantRefusal,
  readRowForDesign,
  resolveVariantPersona,
  seriesClonedOnRowsVoice,
  nameUnreadableSeriesBook,
} from './qwen-voice.js';
import { sampleScopeForCharacter } from '../tts/voice-sample-cache.js';
import {
  applyOverrideToCastFiles,
  findClonedVoiceIdsAmongMatches,
} from './voices.js';
import { followDesignSave } from './voices-auto.js';
import { characterHasClonedSlot } from '../tts/clone-engines.js';
import { castVoicesAfterWrite } from '../tts/cast-as-rendered.js';
import { isSeparatedVoice } from '../workspace/separated-voices.js';
import { ScanBlindError } from '../workspace/scan-blind.js';
import {
  personaSharesGpu,
  generateVoiceStylePersona,
  resolvePersonaSelection,
  type PersonaSelection,
} from '../analyzer/voice-style.js';
import {
  AnalysisAbortedError,
  AnalyzerUnreachableError,
  AnalyzerEndpointMissingError,
  AnalyzerTimeoutError,
  AnalyzerReasoningUnavailableError,
  AnalyzerCapabilityRejectedError,
  endpoint404Hint,
} from '../analyzer/errors.js';
import { classifyAnalysisFailure } from './failure-taxonomy.js';
import { preparePersonaBatch } from '../tts/persona-gpu-plan.js';
import { findAuthorSeriesForBookId } from '../workspace/series-cast-scan.js';
import {
  markDesignBusy,
  clearDesignBusy,
  designBusyKind,
  isAnalysisBusy,
  isDesignBusy,
} from '../tts/design-lock.js';
import { ensureSidecarEngineReady } from '../tts/ensure-sidecar-loaded.js';

type DesignScope = 'bases' | 'variants' | 'both';
interface VariantTask {
  characterId: string;
  emotions: Exclude<Emotion, 'neutral'>[];
}
/** One unit of work for the serial loop: a base voice (no emotion) or a variant. */
interface DesignTask {
  characterId: string;
  emotion?: Exclude<Emotion, 'neutral'>;
}

/** bases → base task per id; variants → one task per (char, emotion); both →
    for each character, its base (if requested) then its variant emotions, so a
    just-designed base is in place before its variants run. */
function buildTaskList(
  scope: DesignScope,
  characterIds: string[],
  variantTasks: VariantTask[],
): DesignTask[] {
  if (scope === 'bases') return characterIds.map((id) => ({ characterId: id }));
  if (scope === 'variants')
    return variantTasks.flatMap((t) => t.emotions.map((e) => ({ characterId: t.characterId, emotion: e })));
  const variantsById = new Map(variantTasks.map((t) => [t.characterId, t.emotions]));
  const ids = [...new Set([...characterIds, ...variantTasks.map((t) => t.characterId)])];
  const out: DesignTask[] = [];
  for (const id of ids) {
    if (characterIds.includes(id)) out.push({ characterId: id });
    for (const e of variantsById.get(id) ?? []) out.push({ characterId: id, emotion: e });
  }
  return out;
}

export const castDesignRouter = Router();

/* A back-to-back bulk run is statistically guaranteed to eventually hit a
   sidecar recycle (the committed/VRAM ceiling self-exit + supervisor respawn).
   When that lands mid-design the in-flight call fails with an "unreachable"-class
   error; rather than halt the whole job (the old behaviour — every remaining
   character would then fail identically), we wait for the respawn and RETRY the
   same character. Bounded so a genuinely-dead sidecar still stops the run
   instead of grinding forever. */
export const MAX_RECYCLE_RIDEOUTS = 2;

/* The error-message shapes that mean "the sidecar is down / recycling" (vs. a
   per-character synthesis failure that should be recorded and skipped past).
   Widened to also recognize the existing drain-fence "recycling" 503
   ("Voice engine is recycling to free memory; retry shortly.") — that
   transient case never matched this regex before and was wrongly treated as
   an ordinary per-character failure (found auditing every 503 shape this
   route can return, see the design spec's review-findings section). */
const SIDECAR_DOWN_RE = /unreachable|did not complete within|stopped responding|recycling/i;

/* Bounded pause between GPU-busy ride-out retries. Deliberately short and
   NOT test-configurable (kept simple per the spec's non-goals) — real
   contention from another job almost always outlasts any reasonable
   constant anyway, so this only meaningfully helps a brief, sub-second
   blip; its main job is to not hammer the same busy resource in a tight
   loop before giving up and halting with a clear message. */
const GPU_BUSY_RIDEOUT_MS = 1_000;

/* Abort-aware setTimeout — same idiom as ensure-sidecar-loaded.ts:217,
   retry.ts:103, analyzer/gemini.ts:821 (each file keeps its own local copy
   rather than a shared export, matching this codebase's existing
   convention for this exact helper). */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('cast-design GPU-busy ride-out sleep aborted', 'AbortError'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/* "Sidecar is down or restarting" — a connection-level failure OR the
   sidecar's own CUDA-poison classification (which schedules a supervised
   restart, see server/tts-sidecar/main.py's _mark_cuda_poisoned). The
   existing ensureSidecarEngineReady health-poll is the right wait for both:
   it already treats a `poisoned: true` /health response as "keep waiting". */
function isSidecarRestartClass(e: unknown, message: string): boolean {
  return SIDECAR_DOWN_RE.test(message) || (e as { code?: string } | null)?.code === 'gpu_poisoned';
}

/* "GPU busy, no sidecar restart involved" — the Node-side GpuBusyError
   thrown by withGpuLoad when the local Ollama analyzer is resident and busy.
   Reusing ensureSidecarEngineReady for this would immediately re-throw
   ANOTHER GpuBusyError (it wraps the same withGpuLoad check), not resolve
   "ready" — so this class gets its own short explicit sleep instead. */
function isGpuBusyClass(e: unknown): boolean {
  return (e as { code?: string } | null)?.code === 'GPU_BUSY';
}

interface CastFile {
  characters: CastCharacter[];
}

/* #1981 — the fresh-read/write pair shared by runPersonaPrePass and
   runDesignJob for persisting a generated persona onto a single character.
   Both call sites already re-read `fresh` immediately before writing
   (freshness-skip against a concurrent edit) — this just locks that
   existing read-through-write span rather than the (multi-second) LLM
   call above it, which stays outside the lock on purpose (see this file's
   per-site design note in the #1981 plan). Exported so the cross-writer
   race test can drive it directly — a full route call can't be timed
   against the job's internal write step deterministically, since the job
   runs detached from the request that started it.

   #1981 review fix round — also reused by voice-style.ts's `/generate-all`
   (widened here rather than forked: the review's own instruction). Return
   type widened from `void` to `boolean` — `true` when the character was
   found and the write landed, `false` when it had already been deleted by
   the time this write's OWN fresh read ran. `/generate-all` needs that
   signal to report results honestly: a character removed mid-batch by a
   concurrent edit is a silent, intentional SKIP (never resurrected by a
   stale write), not a false "success". This file's own two call sites
   still ignore the return value — a widened return type is safe for any
   caller that doesn't read it. */
export async function writeVoiceStylePersona(
  bookDir: string,
  characterId: string,
  persona: string,
): Promise<boolean> {
  return withCastLock(bookDir, async () => {
    const fresh = await readJson<CastFile>(castJsonPath(bookDir));
    const idx = fresh?.characters?.findIndex((c) => c.id === characterId) ?? -1;
    if (fresh && idx !== -1) {
      fresh.characters[idx] = withGeneratedPersona(fresh.characters[idx], persona);
      await writeJsonAtomic(castJsonPath(bookDir), fresh);
      return true;
    }
    return false;
  });
}

interface DesignSubscriber {
  send: (payload: unknown) => void;
  res: Response;
  keepAlive: ReturnType<typeof setInterval>;
}

interface DesignFailure {
  characterId: string;
  name: string;
  error: string;
}

/** GATE 2 fix-lane-1b — a character skipped by the clone-protection guard
    below (never designed at all, not even attempted), distinct from an
    ordinary freshness-skip or a mid-run character_failed: the sweep must
    REPORT who it protected, not just fold them silently into `skipped`. */
interface ClonedSkip {
  characterId: string;
  name: string;
}

interface DesignJob {
  controller: AbortController;
  subscribers: Set<DesignSubscriber>;
  bookId: string;
  bookDir: string;
  total: number;
  done: number;
  skipped: number;
  clonedSkips: ClonedSkip[];
  failures: DesignFailure[];
  currentCharacterId: string | null;
  currentName: string | null;
}

/** One job per book (keyed by bookId). */
const inFlightByBook = new Map<string, DesignJob>();

/** Heartbeat cadence during a single (≤180s) design so the pill's 30s stall
    heuristic doesn't trip while the run is healthy. */
const HEARTBEAT_MS = 6000;

function broadcast(job: DesignJob, ev: unknown): void {
  for (const sub of job.subscribers) {
    try {
      sub.send(ev);
    } catch {
      /* dead socket — skip */
    }
  }
}

function endJob(job: DesignJob, finalEv?: unknown): void {
  if (finalEv) broadcast(job, finalEv);
  for (const sub of job.subscribers) {
    clearInterval(sub.keepAlive);
    try {
      sub.res.end();
    } catch {
      /* socket already gone */
    }
  }
  job.subscribers.clear();
  if (inFlightByBook.get(job.bookId) === job) inFlightByBook.delete(job.bookId);
  clearDesignBusy(job.bookDir, 'bulk');
}

/** Heartbeat cadence during the persona pre-pass — same value as the design
    loop's HEARTBEAT_MS so the pill's 30s stall heuristic never trips during
    either phase. */
const PERSONA_HEARTBEAT_MS = 6000;

/** SHARED-GPU persona engines only (local Ollama, or an OpenAI-compatible endpoint on the
    Qwen card — `personaSharesGpu()`, #3084 W4): generate `voiceStyle` personas for all
    base-task characters that lack one, BEFORE the design loop touches the sidecar — so
    persona generation and VoiceDesign don't interleave per-character on one card.
    (Historically this pre-pass also let `preparePersonaBatch`
    reverse-evict the idle resident sidecar model once on a constrained GPU;
    that eviction step is retired — VRAM arbitration for the sidecar's own
    engines now lives in its capacity admission when SEG_CAPACITY_ADMISSION
    is on, or the sequential cast-review/render workflow when it's off.)

    A persona engine that shares no GPU (gemini, or an endpoint on no card / another card)
    keeps its lazy-interleaved persona-gen inside `runDesignJob` unchanged — this function
    returns immediately for it.

    Failure modes:
    - `AnalyzerUnreachableError` (incl. Ollama's `LocalUnreachableError`),
      `AnalyzerEndpointMissingError`, `AnalyzerTimeoutError`, and any error the failure
      taxonomy codes `auth` (`AnalyzerKeyOriginError`, `AnalyzerHttpError` 401/403, a 400
      whose body is Google's rejected-key text), `AnalyzerReasoningUnavailableError` (a stored
      reasoning level the rules no longer offer) and `AnalyzerCapabilityRejectedError` (a level the
      model's own Test rejected) → PROPAGATE (wholesale job abort — every remaining character
      would fail identically).
    - A pause that aborted the call (the job signal reaches the transport) → return;
      nothing is recorded.
    - Any other per-character error → recorded to `job.failures` +
      `character_failed` broadcast + continue (design loop will skip
      characters whose persona we could not set). */
async function runPersonaPrePass(
  job: DesignJob,
  tasks: DesignTask[],
  sharesGpu: boolean,
  selection: PersonaSelection,
): Promise<void> {
  if (!sharesGpu) return;

  // Deduplicate to base tasks only — variants always reuse the base persona.
  const baseIds = [...new Set(tasks.filter((t) => !t.emotion).map((t) => t.characterId))];
  if (baseIds.length === 0) return;

  // One GPU decision (evict / CPU-fallback) for the entire batch.
  const prep = await preparePersonaBatch(job.bookDir, selection, job.controller.signal);

  // Emit the same `heartbeat` event type the design loop uses so the pill's
  // stall heuristic resets on a known event.
  const beat = setInterval(() => {
    broadcast(job, { type: 'heartbeat', characterId: job.currentCharacterId });
  }, PERSONA_HEARTBEAT_MS);

  try {
    for (const characterId of baseIds) {
      if (job.controller.signal.aborted) return;

      const cast = await readJson<CastFile>(castJsonPath(job.bookDir));
      const rows = await withoutDeadSlots(cast?.characters ?? []);
      const character = rows.find((c) => c.id === characterId);
      if (!character) continue; // deleted mid-run — silently skip

      // Idempotent: already has a persona or is already designed.
      if ((character.voiceStyle ?? '').trim()) continue;
      if (character.overrideTtsVoices?.qwen?.name) continue;

      try {
        const persona = await generateVoiceStylePersona(
          character,
          { ...prep, signal: job.controller.signal },
          selection,
        );
        // Minimal-patch write so a concurrent edit to another character survives. Inside the same
        // try as the generate, like the lazy path: an fs error here fails this character, not the run.
        await writeVoiceStylePersona(job.bookDir, characterId, persona);
      } catch (err) {
        /* A pause aborted the call (the job signal reaches the transport): a clean stop, not a failure. */
        if (job.controller.signal.aborted) return;
        if (
          err instanceof AnalyzerUnreachableError ||
          err instanceof AnalyzerEndpointMissingError ||
          err instanceof AnalyzerTimeoutError ||
          /* #3084 wave 5 (P17, 5.4-D1): a stored persona reasoning level the rules no longer offer, or one the
             model's own Test rejected, refuses every character identically. */
          err instanceof AnalyzerReasoningUnavailableError ||
          err instanceof AnalyzerCapabilityRejectedError ||
          /* Owner decision B2: the taxonomy decides what is a refused key (key-origin, 401/403, and a 400 whose
             body is Google's rejected-key text), so this clause never drifts from the failure codes. */
          classifyAnalysisFailure(err, 'Persona generation').code === 'auth'
        ) {
          throw err; // wholesale — every remaining character would fail the same way
        }
        // Per-character failure: record + skip; the design loop will skip this char.
        const message = (err as Error).message || 'Persona generation failed.';
        const reason = `${itemFailureReason(err, requestFailureMessageFs(err, message))}${endpoint404Hint(err)}`;
        job.failures.push({ characterId, name: character.name ?? characterId, error: reason });
        broadcast(job, {
          type: 'character_failed',
          characterId,
          name: character.name ?? characterId,
          errorReason: reason,
        });
      }
    }
  } finally {
    clearInterval(beat);
  }
}

/** The serial design loop — runs detached in the background; broadcasts to
    whatever subscribers are currently attached (zero during a reload gap). */
async function runDesignJob(
  job: DesignJob,
  tasks: DesignTask[],
  modelKey: TtsModelKey,
  language: string,
  seriesFilter: { author: string; series: string } | undefined,
  castConfirmed: boolean,
): Promise<void> {
  /* Decided ONCE per job: the pre-pass and the per-character lazy-skip below must agree, or a
     mid-job flip leaves a persona-less character that neither of them records. The writer is picked
     once too (#6222): with `auto`, a key saved mid-job must not switch it. */
  const selection = resolvePersonaSelection();
  const sharesGpu = personaSharesGpu(selection);
  await runPersonaPrePass(job, tasks, sharesGpu, selection);
  if (job.controller.signal.aborted) {
    endJob(job, {
      type: 'idle',
      done: job.done,
      total: job.total,
      skipped: job.skipped,
      clonedSkips: job.clonedSkips,
      failures: job.failures,
    });
    return;
  }

  /* #2718 review round 1 — the per-character `hasClonedSlotAmongMatches`
     calls below each re-walk the WHOLE series when `seriesFilter` is set,
     even though `findClonedVoiceIdsAmongMatches` exists specifically to
     answer this in ONE batched walk instead of O(characters × books)
     (see that function's own header). Precomputed once, up front, so both
     branches below do an O(1) Set lookup per character instead. Same
     staleness tradeoff this PR already accepts everywhere else: a clone
     appearing on a later book mid-sweep is still caught by the write-time
     residual-window backstop inside applyOverrideToCastFiles /
     persistEmotionVariant, so a stale upfront scan here costs at most one
     wasted GPU design call, never a silently-persisted clobber. Left as a
     per-book scan (seriesClonedOnRowsVoice) below when `seriesFilter` is
     absent — that scan is already onlyBookDir-restricted (fs-61) and cheap
     regardless of how many characters this loop visits. */
  /* Review pass 5 (F8/C) -- a design in an unconfirmed book writes only that book, so a clone
     (or an unreadable cast) on another book is not one it could touch: the scans cover this
     book alone, decided once per job. */
  const scanSeries = castConfirmed ? seriesFilter : undefined;
  const seriesClonedVoiceIds = scanSeries
    ? await findClonedVoiceIdsAmongMatches(scanSeries).catch(async (e) => {
        for (const { characterId, emotion } of tasks) {
          await nameUnreadableSeriesBook({ bookId: job.bookId, bookDir: job.bookDir, characterId, emotion }, e).catch((named) => {
            if (named !== e) throw named;
          });
        }
        throw e;
      })
    : null;
  /* #4074 -- a row on a "Don't reuse"-separated uuid counts only the clones on rows of that
     uuid (seriesClonedOnRowsVoice), which the precomputed per-voiceId set cannot answer.
     #4948 -- nor can the set leave out the rows kept apart from this one, so a character it
     flags is checked again with its own row as the origin. */
  const clonedOnLinkedBook = async (character: CastCharacter): Promise<boolean> => {
    const separated = !!character.voiceUuid && (await isSeparatedVoice(character.voiceUuid));
    if (!separated && seriesClonedVoiceIds && !seriesClonedVoiceIds.has(character.voiceId ?? character.id)) {
      return false;
    }
    return seriesClonedOnRowsVoice(character, scanSeries, job.bookDir);
  };
  /* #5426 -- the gate above runs outside the per-character try below, and a library folder it
     cannot list rejects with a `ScanBlindError`: that must fail THIS character (nothing written for
     it, the fixed path-free message), not escape into the run's outer backstop and end the job. It
     is returned, not thrown, so the call sites keep their short-circuit conditions. */
  const clonedGate = async (character: CastCharacter): Promise<boolean | ScanBlindError> => {
    try {
      return await clonedOnLinkedBook(character);
    } catch (e) {
      if (e instanceof ScanBlindError) return e;
      throw e;
    }
  };
  const failBlindGate = (characterId: string, character: CastCharacter, e: ScanBlindError): void => {
    const reason = itemFailureReason(e, requestFailureMessageFs(e, e.message));
    job.failures.push({ characterId, name: character.name ?? characterId, error: reason });
    broadcast(job, {
      type: 'character_failed',
      characterId,
      name: character.name ?? characterId,
      errorReason: reason,
    });
  };

  /* #4948 -- a variant of a My voice fails its item with the reason. */
  const failVariant = (characterId: string, character: CastCharacter, refusal: (name: string) => string): void => {
    const name = character.name ?? characterId;
    const reason = refusal(name);
    job.failures.push({ characterId, name, error: reason });
    broadcast(job, { type: 'character_failed', characterId, name, errorReason: reason });
  };
  const failMyVoiceVariant = (characterId: string, character: CastCharacter): void =>
    failVariant(characterId, character, myVoiceVariantRefusal);

  for (const task of tasks) {
    if (job.controller.signal.aborted) break;
    const { characterId, emotion } = task;

    /* Re-read fresh each iteration so a concurrent edit (rename, a manual
       design) is reflected, and the override write below races the smallest
       possible window. #6243 -- a borrowed voice link is dropped here, which can
       wait for the cast lock: a throw fails this character, not the run. */
    let character: CastCharacter | undefined;
    try {
      character = await readRowForDesign(job.bookDir, characterId, !!emotion, true);
    } catch (e) {
      const reason = itemFailureReason(e, requestFailureMessageFs(e, (e as Error).message));
      job.failures.push({ characterId, name: characterId, error: reason });
      broadcast(job, { type: 'character_failed', characterId, name: characterId, errorReason: reason });
      continue;
    }
    if (!character) {
      /* Deleted/merged mid-run — silently skip (not a failure). */
      job.skipped += 1;
      broadcast(job, { type: 'character_skipped', characterId });
      continue;
    }

    /* Plan 317 -- her Qwen voice before this design, for the save after it. */
    const qwenBefore = designedKeyOf(character);

    if (!emotion) {
      /* Base voice — freshness-skip: someone designed this character (or a
         linked duplicate) since the list was captured — never clobber it. */
      if (character.overrideTtsVoices?.qwen?.name) {
        job.skipped += 1;
        broadcast(job, { type: 'character_skipped', characterId });
        continue;
      }

      /* GATE 2 fix-lane-1b — a design sweep must not retarget a cloned
         character off its clone. The applyOverrideToCastFiles call below
         pins ttsEngine = 'qwen' unconditionally; if this character already
         carries a cloned voice on coqui (the fail-safe, provenance-only
         characterHasClonedSlot test — the same guard I-B1 used at the
         voice-override route, not the uuid-validating resolution
         predicates in clone-engines.ts), that pin would silently retarget
         it off its clone while the marker stays intact — the wave's core
         never-silent-substitution property failing in disguise. The
         freshness-skip above already guarantees qwen itself has no name
         here, so a positive here can only be the OTHER clone-capable
         engine (coqui). The owner's decision (GATE 2 review): skip this
         character and report it — refusing the whole sweep would let one
         cloned character block designing the rest; retargeting is the
         defect itself.
         #4074 exception: a row carrying a "Don't reuse" marker
         (`declinedVoiceFrom`) may be moved onto a new voice uuid by the design
         itself (after the render), so a clone on the voice it is leaving —
         the declined book's — is not one this design could retarget. Only its
         own slots are checked here; the series scan runs in the design's
         landing (refuseIfSeriesCloned), after the uuid step and before
         anything is written, scoped to the rows on the new uuid (#4069), and
         reports through the same `clonedSkips` channel; the write-time check in
         applyOverrideToCastFiles below stays as the residual-window backstop. */
      const baseGate = characterHasClonedSlot(character) || hasDeclineMarker(character) ? null : await clonedGate(character);
      if (baseGate instanceof ScanBlindError) {
        failBlindGate(characterId, character, baseGate);
        continue;
      }
      if (characterHasClonedSlot(character) || baseGate === true) {
        job.skipped += 1;
        job.clonedSkips.push({ characterId, name: character.name ?? characterId });
        broadcast(job, {
          type: 'character_skipped',
          characterId,
          name: character.name ?? characterId,
          reason: 'already_cloned',
        });
        continue;
      }
    } else {
      /* #1954 — the variant branch gets the clone gate the base branch above
         has had since GATE 2 fix-lane-1b. It was missing here, and that is
         what made the wrong-anchor mint reachable: the only pre-existing
         check is `overrideTtsVoices?.qwen?.name`, and a CLONED slot carries a
         name (`qwen-<libraryUuid>`), so a cloned character read as "base is
         designed, go ahead". The mint then anchored on
         `qwenStorageKey(...)` — a designed-voice key that cannot name a
         clone's artifact. See designQwenVoiceForCharacter (qwen-voice.ts) for
         why the resolution is refusal rather than correct anchoring.

         Same disposition as the base branch, and for the same reason: SKIP
         and report, don't fail the run — refusing the whole sweep would let
         one cloned character block designing everyone else's variants.
         Reported through the existing `clonedSkips` channel, which the UI
         already renders as "already cloned: <names>"
         (src/store/cast-design-stream-middleware.ts). */
      /* #2006 Task 8 — upgraded to the same series-wide fresh check the base
         branch above uses (GATE 2 fix-lane-1b): a clone on a linked sibling
         book must refuse this character too, not just a clone on this book. */
      const variantGate = characterHasClonedSlot(character) ? null : await clonedGate(character);
      if (variantGate instanceof ScanBlindError) {
        failBlindGate(characterId, character, variantGate);
        continue;
      }
      if (characterHasClonedSlot(character) || variantGate === true) {
        job.skipped += 1;
        job.clonedSkips.push({ characterId, name: character.name ?? characterId });
        broadcast(job, {
          type: 'character_skipped',
          characterId,
          name: character.name ?? characterId,
          reason: 'already_cloned',
        });
        continue;
      }

      if (hasMyVoiceQwenSlot(character)) {
        failMyVoiceVariant(characterId, character);
        continue;
      }

      /* Variant — skip when the base is missing (can't make a variant without
         a base) or the variant is already designed (idempotent). #4040 — a
         variant whose base was redesigned since is not designed: it is re-minted. */
      const baseName = character.overrideTtsVoices?.qwen?.name;
      const already = (await dropStaleVariants([character]))[0].overrideTtsVoices?.qwen?.variants?.[emotion];
      if (!baseName || already) {
        job.skipped += 1;
        broadcast(job, { type: 'character_skipped', characterId });
        continue;
      }
    }

    job.currentCharacterId = characterId;
    job.currentName = character.name ?? characterId;
    broadcast(job, {
      type: 'progress',
      characterId,
      name: job.currentName,
      done: job.done,
      total: job.total,
    });

    const heartbeat = setInterval(() => broadcast(job, { type: 'heartbeat', characterId }), HEARTBEAT_MS);
    try {
      /* Persona fallback: when the character has no persona, generate one.
         Computed ONCE before the ride-out loop — a recycle retry re-renders the
         voice, not the persona. (Variants always have a base so a persona must
         already exist — but we apply the same fallback for safety.)

         ENGINE SPLIT: a SHARED-GPU persona engine (local Ollama, or an endpoint on the
         Qwen card) must NOT fall back here. The pre-pass (`runPersonaPrePass`) owns its
         persona-gen; it runs before VoiceDesign loads and uses a safe GPU plan (CPU for
         Ollama when busy). If it failed for this character it already recorded a
         `character_failed` and the character ends up in `job.failures`. Retrying here —
         with VoiceDesign already resident on the GPU — would load the persona model onto
         that card inside `withGpuLoad`, the exact plan-108 OOM this pre-pass was built to
         prevent. Skip without retrying — and without a second `character_failed` when the
         pre-pass already recorded one. */
      let persona: string;
      try {
        /* A variant is designed from its base's persona: when the row records none,
           the one the base design stored (same helper as the single route). */
        persona = await resolveVariantPersona(character as CastCharacter, characterId, '', emotion);
      } catch (e) {
        const message = (e as Error).message || 'Persona unavailable.';
        job.failures.push({ characterId, name: character.name ?? characterId, error: message });
        broadcast(job, { type: 'character_failed', characterId, name: character.name ?? characterId, errorReason: message });
        continue;
      }
      if (!persona) {
        if (sharesGpu) {
          /* Skip — the pre-pass owns shared-GPU persona-gen; retrying here while VoiceDesign loads
             on the same card is the plan-108 OOM. The pre-pass records a failure only for a base
             task it tried, so a character it never reached (a `scope: 'variants'` run builds no
             base tasks) has no outcome yet: record it, once, or it vanishes from every count. */
          if (!job.failures.some((f) => f.characterId === characterId)) {
            const message = 'No voice persona available for this character.';
            job.failures.push({ characterId, name: character.name ?? characterId, error: message });
            broadcast(job, {
              type: 'character_failed',
              characterId,
              name: character.name ?? characterId,
              errorReason: message,
            });
          }
          continue;
        }
        /* Gemini persona fallback — a throw here must be a PER-CHARACTER
           failure, not a job halt. This call (and the persona write) sit in
           the OUTER try with only a heartbeat-clear `finally`; the inner
           ride-out loop's per-item catch (below) does not cover them, so a
           throw used to escape the whole loop and land in the route handler's
           backstop `endJob({type:'error'})` → client `halt` — a bare "Halted"
           with no designed/failed/skipped summary (#3027 second half). The
           LOCAL engine's persona failures are already handled per-character in
           the pre-pass (runPersonaPrePass), so the non-local path here is the
           only one that needs this wrapper. */
        try {
          persona = await generateVoiceStylePersona(
            character,
            { signal: job.controller.signal },
            selection,
          );
          await writeVoiceStylePersona(job.bookDir, characterId, persona);
        } catch (e) {
          /* #3084 W4 — a pause aborted the call (the job signal now reaches the transport): a clean
             stop, not a failure. Mirrors the pre-pass catch, but `break`s the loop instead of returning:
             this catch is inside `for (const task of tasks)`, and breaking reaches the final idle
             `endJob`, which closes the stream; a `return` would skip it and leak the job.
             Without the check the abort would be recorded as a `character_failed` against the
             character the user paused on, and the loop's abort check would then end the job
             `idle` carrying that spurious failure. */
          if (job.controller.signal.aborted) break;
          /* Route through the SAME per-character-failure shape the inner ride
             loop uses (lines 688-696): record to job.failures, broadcast
             character_failed, and continue to the NEXT character. Do not
             rethrow — one persona failure must not fail the other N. */
          const message = (e as Error).message || 'Persona generation failed.';
          const reason = `${itemFailureReason(e, requestFailureMessageFs(e, message))}${endpoint404Hint(e)}`;
          job.failures.push({ characterId, name: character.name ?? characterId, error: reason });
          broadcast(job, {
            type: 'character_failed',
            characterId,
            name: character.name ?? characterId,
            errorReason: reason,
          });
          continue;
        }
      }

      /* bug #1411 code-review follow-up: must match sample-scope.ts's
         sampleScopeFor / voices.ts's read-side scope, or a bulk-designed
         voiceId-less character's audition caches under a scope the Voices
         Library never looks up and reads back as "Not sampled".
         sampleScopeForCharacter is the single shared source of this formula
         (voice-sample-cache.ts) — don't recompute it inline here. */
      const baseSampleVoiceId = sampleScopeForCharacter(
        { id: characterId, voiceId: character.voiceId },
        job.bookId,
      );
      const sampleVoiceId = emotion
        ? `${baseSampleVoiceId}__${emotion}`
        : baseSampleVoiceId;

      /* Ride-out retry loop: a recycle mid-design fails this attempt with an
         "unreachable"-class error while the supervisor respawns the sidecar.
         Wait for it to come back (ensureSidecarEngineReady polls /load through
         the respawn) and retry THIS character, up to MAX_RECYCLE_RIDEOUTS. */
      /* srv-43 — mint/persist a voiceUuid before the core names the .pt, but
         ONLY for a BASE design. A base design writes the `.pt` at the resulting
         `qwen-<uuid>` key, so minting is safe. A VARIANT must NOT mint: it
         doesn't write the base `.pt`, so stamping a fresh uuid would flip the
         base's storage key to `qwen-<uuid>` while its embedding still sits at the
         old key — orphaning it (silent Kokoro fallback on re-render; the variant
         mint then can't load its base). #1057: this is exactly how a bulk
         "Emotion variants" run orphaned every base. A variant anchors on the
         base's CURRENT key, so it reuses the character's existing voiceUuid
         (separating a row declined before "Don't reuse" did that first, never
         minting). */
      let rideouts = 0;
      for (;;) {
        try {
          /* The uuid step runs inside the per-character try (it was once computed
             above the loop; since #4028 it runs inside designQwenVoiceForCharacter):
             a `LockAcquisitionTimeoutError` (or any other throw) out of
             ensureCharacterVoiceUuid must land in the SAME
             per-character catch below that already covers
             applyOverrideToCastFiles/persistEmotionVariant — not escape the
             loop and halt the whole job on the first contended character
             (#3027 follow-up, N1). */
          /* Plan 317 -- her followers are looked up while she is still on her old voice. */
          const following = emotion
            ? undefined
            : await followDesignSave({ bookDir: job.bookDir, characterId, seriesFilter });
          const { voiceId, fellBackToDesignVoice, fallbackReason, seriesShared } = await designQwenVoiceForCharacter({
            bookId: job.bookId,
            bookDir: job.bookDir,
            seriesFilter,
            character,
            characterId,
            persona,
            sampleVoiceId,
            modelKey,
            language,
            emotion,
            persistSlot: !emotion,
            skipIfSlotted: !emotion,
            refuseIfSeriesCloned: !emotion && hasDeclineMarker(character),
            signal: job.controller.signal,
          });

          if (!emotion) {
            /* Base path — persist the override exactly as the drawer does. Match
               key is the character's voiceId/id, the name is the `qwen-…` id.
               fs-61 — pass job.bookDir so a standalone (no seriesFilter) writes
               ONLY this book instead of sweeping every book in the workspace
               sharing the same bare character id (e.g. "narrator"). */
            const matchKey = character.voiceId ?? character.id;
            /* F8 — not shared by the core (an unconfirmed book): this book only. */
            const { updated, skipped, keptOwnSlot } = await applyOverrideToCastFiles(
              matchKey,
              { engine: 'qwen', name: voiceId },
              seriesShared ? seriesFilter : undefined,
              job.bookDir,
              { bookDir: job.bookDir, characterId },
              { bookDir: job.bookDir, characterId, qwenBefore },
              undefined,
              undefined,
              await following!.mark(voiceId, qwenBefore, !!seriesShared),
            );
            /* #4031 -- a voice picked after the landing released its lock: the
               override declined this row under the book's lock. */
            if (keptOwnSlot) {
              job.skipped += 1;
              broadcast(job, { type: 'character_skipped', characterId });
              break;
            }
            /* Series-wide veto, mirroring the variant branch's own clone-skip
               reporting below: a cloned slot exists somewhere in the scope,
               caught fresh at write time (residual window after the upfront
               check above). Report it through the same clonedSkips channel
               the UI already renders, rather than discarding the outcome or
               failing the whole character. */
            if (updated === 0 && skipped.length > 0) {
              job.skipped += 1;
              job.clonedSkips.push({ characterId, name: character.name ?? characterId });
              broadcast(job, {
                type: 'character_skipped',
                characterId,
                name: character.name ?? characterId,
                reason: 'already_cloned',
              });
            } else {
              job.done += 1;
              const followers = await following!.after();
              const castVoices = await castVoicesAfterWrite(job.bookDir); // #6429 — moved rows too
              broadcast(job, { type: 'character_designed', characterId, voiceId, castVoices,
                ...(followers.moved.length + followers.kept.length + followers.failed.length ? { followers } : {}) });
            }
          } else {
            /* Variant path — record the slot and propagate it across the
               series (linked cast), the same scope the base voice uses. */
            /* F8 — not shared by the core (an unconfirmed book): this book only. */
            const outcome = await persistEmotionVariant(job.bookDir, characterId, emotion, voiceId, seriesShared ? seriesFilter : undefined);
            if (outcome === 'skippedClone') {
              job.skipped += 1;
              job.clonedSkips.push({ characterId, name: character.name ?? characterId });
              broadcast(job, {
                type: 'character_skipped',
                characterId,
                name: character.name ?? characterId,
                reason: 'already_cloned',
              });
            } else if (outcome === 'skippedMyVoice') {
              failMyVoiceVariant(characterId, character);
            } else if (outcome === 'notFound') {
              failVariant(characterId, character, moodNotAddedRefusal); // #6715 -- put on nobody
            } else {
              job.done += 1;
              const castVoices = await castVoicesAfterWrite(job.bookDir); // #6259
              broadcast(job, { type: 'variant_designed', characterId, emotion, voiceId, castVoices,
                ...(fellBackToDesignVoice ? { viaFallback: true, fallbackReason } : {}) });
            }
          }
          break;
        } catch (e) {
          /* #4031 -- a voice picked while the render ran, caught under the lock at the
             landing: the same freshness skip as above, not a failure. */
          if (e instanceof DesignSlotTakenError) {
            job.skipped += 1;
            broadcast(job, { type: 'character_skipped', characterId });
            break;
          }
          /* #4074 -- the landing refused the design (a clone on a row of its new uuid)
             before writing anything: the same skip as the early gate. */
          if (e instanceof SeriesCloneRefusedError) {
            job.skipped += 1;
            job.clonedSkips.push({ characterId, name: character.name ?? characterId });
            broadcast(job, {
              type: 'character_skipped',
              characterId,
              name: character.name ?? characterId,
              reason: 'already_cloned',
            });
            break;
          }
          const message = (e as Error).message || 'Voice design failed.';
          /* #4236 -- the restart scan reads the CURATED text, never the raw message: an fs error and a lock
             timeout both embed a path (the lock key), and a book / author / series titled "The Unreachable"
             would match SIDECAR_DOWN_RE and halt the run as a sidecar restart. Computed once -- it logs. */
          const curated = requestFailureMessageFs(e, message);
          if (isSidecarRestartClass(e, curated)) {
            /* Sidecar down/recycling/poison-restarting. Ride out the respawn
               and retry this character — unless we've exhausted the budget
               (genuinely dead) or the job was cancelled, in which case stop
               the run. */
            if (!job.controller.signal.aborted && rideouts < MAX_RECYCLE_RIDEOUTS) {
              rideouts += 1;
              broadcast(job, { type: 'heartbeat', characterId }); // keep the pill alive through the respawn
              try {
                await ensureSidecarEngineReady('qwen', job.controller.signal);
              } catch {
                /* Only a genuine run-level abort is a clean stop here — the
                   outer loop's abort-check ends the job. Anything else (e.g.
                   ensureSidecarEngineReady's own withGpuLoad wrap throwing a
                   GpuBusyError mid-wait) falls through to retry instead of
                   silently dropping this character's accounting (bug found
                   during spec review — the old code broke unconditionally on
                   ANY throw here). rideouts is already bounded above. */
                if (job.controller.signal.aborted) break;
              }
              continue; // retry this character
            }
            /* Exhausted ride-outs (or aborted): a still-down sidecar would fail
               every remaining character identically — stop with a catastrophic
               error instead of grinding through N timeouts. */
            clearInterval(heartbeat);
            endJob(job, {
              type: 'error',
              code: 'sidecar_unavailable',
              message: `${curated} (${job.done} of ${job.total} designed before this happened.)`,
            });
            return;
          }
          if (isGpuBusyClass(e)) {
            /* GPU busy (no restart involved) — a short bounded pause, then
               retry; NOT the sidecar health-poll (that would just re-throw
               the same GpuBusyError immediately, not actually wait). */
            if (!job.controller.signal.aborted && rideouts < MAX_RECYCLE_RIDEOUTS) {
              rideouts += 1;
              broadcast(job, { type: 'heartbeat', characterId });
              try {
                await sleep(GPU_BUSY_RIDEOUT_MS, job.controller.signal);
              } catch {
                break; // aborted during the wait — clean stop
              }
              continue; // retry this character
            }
            clearInterval(heartbeat);
            endJob(job, {
              type: 'error',
              code: 'gpu_contention',
              message: `${message} (${job.done} of ${job.total} designed before this happened.)`,
            });
            return;
          }
          /* Per-character synthesis failure — record it and move on.
             #2292 (owner decision) — a `LockAcquisitionTimeoutError` out of
             the persist steps in this try (`ensureCharacterVoiceUuid`,
             `designQwenVoiceForCharacter`, `applyOverrideToCastFiles`,
             `persistEmotionVariant`) keeps this per-character shape — one
             contended character must not fail the other N — but reports
             contention rather than implying the character itself is at fault.
             The same string on both surfaces so the live toast and the
             end-of-job `failures` list can't disagree. */
          const reason = itemFailureReason(e, curated);
          job.failures.push({ characterId, name: character.name ?? characterId, error: reason });
          broadcast(job, {
            type: 'character_failed',
            characterId,
            name: character.name ?? characterId,
            errorReason: reason,
          });
          break;
        }
      }
    } finally {
      clearInterval(heartbeat);
    }
  }

  job.currentCharacterId = null;
  job.currentName = null;
  endJob(job, {
    type: 'idle',
    done: job.done,
    total: job.total,
    skipped: job.skipped,
    clonedSkips: job.clonedSkips,
    failures: job.failures,
  });
}

/** #5154 — runs a design request with a slot for the claim it holds. A claim still in the slot when
    `fn` settles (an early return or a throw before the job took it over) is released. */
async function releasingDesignClaim<T>(
  fn: (claim: { bookDir: string | null }) => Promise<T>,
): Promise<T> {
  const claim: { bookDir: string | null } = { bookDir: null };
  try {
    return await fn(claim);
  } finally {
    if (claim.bookDir !== null) clearDesignBusy(claim.bookDir, 'bulk');
  }
}

castDesignRouter.post('/:bookId/cast/design', async (req: Request, res: Response) => {
  const { bookId } = req.params;
  const body = (req.body ?? {}) as {
    characterIds?: unknown;
    modelKey?: unknown;
    scope?: unknown;
    variantTasks?: unknown;
  };
  const characterIds = Array.isArray(body.characterIds)
    ? body.characterIds.filter((x): x is string => typeof x === 'string')
    : null;

  const scope: DesignScope =
    body.scope === 'variants' || body.scope === 'both' ? body.scope : 'bases';
  const variantTasks: VariantTask[] = Array.isArray(body.variantTasks)
    ? (body.variantTasks as unknown[])
        .map((t) => t as { characterId?: unknown; emotions?: unknown })
        .filter(
          (t): t is VariantTask =>
            typeof t.characterId === 'string' &&
            Array.isArray(t.emotions) &&
            t.emotions.every(
              (e) => typeof e === 'string' && (VARIANT_EMOTIONS as string[]).includes(e),
            ),
        )
        .map((t) => ({ characterId: t.characterId, emotions: t.emotions as VariantTask['emotions'] }))
    : [];

  const hasWork =
    (characterIds !== null && characterIds.length > 0) ||
    (scope !== 'bases' && variantTasks.length > 0);

  /* #3711 — the whole design run is a registered `design` job: a folder move/delete is
     refused (409 book_busy) while it runs; it holds no book-op. Detached: `fn` runs the
     pre-start checks against the lease (the book as resolved under book-op), opens the
     SSE stream, then awaits the run; the handler awaits only the registration. A
     gone book / timed-out registration never reached `fn`, so no header is flushed
     yet and the failure is a plain JSON status. */
  let registered;
  try {
    registered = await runBookJob(bookId, 'design', (located) => releasingDesignClaim(async (claim) => {
  const { bookDir } = located;

  const existing = inFlightByBook.get(bookId);
  const isStart = hasWork && !existing;

  /* Start-path validation BEFORE we flush SSE headers (so a 4xx is a real
     status code, not an SSE error event). */
  let modelKey: TtsModelKey | null = null;
  if (isStart) {
    if (isAnalysisBusy(bookDir)) {
      return res.status(409).json({
        error:
          'Analysis is running for this book. Wait for it to finish before designing the full cast (re-analysis rewrites the cast).',
      });
    }
    if (isDesignBusy(bookDir)) {
      return res.status(409).json({
        error:
          designBusyKind(bookDir) === 'single'
            ? 'A single voice design is in progress for this book. Wait for it to finish before designing the full cast.'
            : 'A "Design full cast" run is already in progress for this book.',
      });
    }
    if (!isTtsModelKey(body.modelKey)) {
      return res
        .status(400)
        .json({ error: `modelKey must be one of: ${Object.keys(TTS_MODEL_LABELS).join(', ')}` });
    }
    modelKey = body.modelKey;
    /* #5154 -- claim before awaiting: taken in the same synchronous span as the busy checks, so no
       analysis or design start can pass its own check while this one is still preparing. The job's
       `endJob` clears it; until the job takes it over, `releasingDesignClaim` does. */
    markDesignBusy(bookDir, 'bulk');
    claim.bookDir = bookDir;
    /* #3713 -- a start decides, once: a job that would write a repaired series-mate is refused (409,
       before any job or stream exists) unless the request carries the current repair epoch, so a running
       job never reports a skip and re-attaching to one checks nothing. */
    if (located.state?.isStandalone !== true) {
      const gateSeries = await findAuthorSeriesForBookId(bookId);
      if (await refuseGatedSeriesFanOut(gateSeries ?? undefined, req, res)) return;
    }
  }

  /* ── SSE setup (mirrors the analysis route's framing). */
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write(':ok\n\n');
  const keepAlive = setInterval(() => {
    try {
      res.write(':ka\n\n');
    } catch {
      /* socket gone */
    }
  }, 15_000);
  /* A throw after the flush but before a subscriber's own `close` handler exists (the start path's
     second series read) must not leak the timer; `close` fires after `res.end()` too. */
  res.on('close', () => clearInterval(keepAlive));
  const send = (payload: unknown) => {
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      /* dead socket */
    }
  };

  /* ── Subscribe path: re-attach to a live job, or idle if there's nothing
     to resume (a bare cold-boot probe POST for a book with no job). */
  if (!isStart) {
    if (!existing) {
      send({ type: 'idle', done: 0, total: 0, skipped: 0, failures: [] });
      clearInterval(keepAlive);
      return res.end();
    }
    const subscriber: DesignSubscriber = { send, res, keepAlive };
    existing.subscribers.add(subscriber);
    send({
      type: 'resume_from',
      total: existing.total,
      done: existing.done,
      currentName: existing.currentName,
    });
    res.on('close', () => {
      if (res.writableEnded) return;
      existing.subscribers.delete(subscriber);
      clearInterval(keepAlive);
      /* Do NOT abort — the job keeps running so a reload can re-attach. */
    });
    return;
  }

  /* ── Start path: register the job + run the loop detached. */
  let language: string;
  try {
    language = sidecarLanguageName(requireBookStateLanguage(located.state));
  } catch (e) {
    /* Task 6 (#2246) — two distinct literal `code:` sends so the
       openapi-design-parity guard stays regex-visible: `language_unset`
       for a book that never stated a language, `unsupported_language` for
       a deprecated code the sidecar does not serve. */
    const unset = e instanceof BookLanguageUnsetError;
    if (unset) {
      send({ type: 'error', code: 'language_unset', message: (e as Error).message });
    } else {
      send({ type: 'error', code: 'unsupported_language', message: (e as Error).message });
    }
    clearInterval(keepAlive);
    return res.end();
  }
  const isStandalone = located.state?.isStandalone === true;
  const seriesInfo = isStandalone ? null : await findAuthorSeriesForBookId(bookId);
  const seriesFilter = seriesInfo ?? undefined;

  const tasks = buildTaskList(scope, characterIds ?? [], variantTasks);

  const job: DesignJob = {
    controller: new AbortController(),
    subscribers: new Set(),
    bookId,
    bookDir,
    total: tasks.length,
    done: 0,
    skipped: 0,
    clonedSkips: [],
    failures: [],
    currentCharacterId: null,
    currentName: null,
  };
  inFlightByBook.set(bookId, job);
  claim.bookDir = null; // the job owns the claim now
  const subscriber: DesignSubscriber = { send, res, keepAlive };
  job.subscribers.add(subscriber);
  res.on('close', () => {
    if (res.writableEnded) return;
    job.subscribers.delete(subscriber);
    clearInterval(keepAlive);
    /* Sticky: keep running for a reload re-attach. */
  });

  await runDesignJob(job, tasks, modelKey!, language, seriesFilter, located.state?.castConfirmed === true).catch((e) => {
    /* Defensive — the loop catches per-character; a throw here is unexpected.
       #2260 FINAL ROUND (B2) — curated all the same. The REACHABLE contention
       path in this route is per-character and already reports
       `LOCK_CONTENTION_ITEM_REASON`; this outer handler is the backstop, and a
       backstop that leaks is still a leak. No fixture drives it (nothing is
       known to reach it), so this is consistency, not a covered fix. */
    /* #2260 FINAL ROUND (B2) nit — 'unknown' left this backstop unable to reach
       the Help entry `helpHrefForFailureCode` (src/lib/router.ts) links for a
       lock-contention failure, same as the analysis path's own
       `classifyAnalysisFailure` (failure-taxonomy.ts) already does. */
    if (isLockAcquisitionTimeout(e)) {
      endJob(job, {
        type: 'error',
        code: 'lock-contention',
        message: requestFailureMessage(e, (e as Error).message || 'Cast design failed.'),
      });
    } else if (e instanceof AnalysisAbortedError && job.controller.signal.aborted) {
      /* #3084 W4 — defence in depth for a pause. Both persona paths now stop cleanly before this
         point: the pre-pass returns on abort, and the lazy call's own per-character catch
         breaks out of the loop on abort too. Nothing routinely reaches this branch;
         it exists so that any abort that DOES escape the loop reads as a clean stop rather than a
         `code: 'unknown'` halt. */
      endJob(job, {
        type: 'idle',
        done: job.done,
        total: job.total,
        skipped: job.skipped,
        clonedSkips: job.clonedSkips,
        failures: job.failures,
      });
    } else {
      /* #3084 W4 — every other error that escapes the design loop carries the analysis failure
         taxonomy's code: `auth` for a refused key (401/403) or a key bound to another origin,
         `analyzer-endpoint-missing`, `analyzer-timeout`, and `unknown` only when the taxonomy
         recognises nothing. In practice that is the pre-pass's wholesale rethrows. The LAZY
         persona call does NOT arrive here: it has had its own per-character catch since
         `6222e483` (second half of #3027), so its failure is a `character_failed` carrying a
         reason string and the job carries on — which is what #3230 asked for, and is P20's
         voice-design carve-out. The code is a variable, not a literal: the taxonomy owns this
         set, and `CastDesignEvent.code` admits any `FailureCode`. The message stays the curated one. */
      endJob(job, {
        type: 'error',
        code: classifyAnalysisFailure(e, 'Persona generation').code,
        message: requestFailureMessageFs(e, (e as Error).message || 'Cast design failed.'),
      });
    }
  });
    }));
  } catch (e) {
    console.error('[cast-design] job registration failed', e);
    return res.status(500).json({ error: requestFailureMessage(e, 'Could not start the cast design.') });
  }
  if (registered === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
  registered.done.catch((e) => {
    console.error('[cast-design] design job failed', e);
    /* A `fn` that threw before it answered: curated 500 (nothing else will respond). */
    if (!res.headersSent) {
      res.status(500).json({ error: requestFailureMessage(e, 'Could not start the cast design.') });
    } else if (!res.writableEnded) {
      /* The stream is already open (a throw after the SSE flush): end it with a terminal error frame
         so the client does not wait forever. The keep-alive timer clears on the response's `close`. */
      try {
        res.write(
          `data: ${JSON.stringify({
            type: 'error',
            code: classifyAnalysisFailure(e, 'Persona generation').code,
            message: requestFailureMessageFs(e, (e as Error).message || 'Cast design failed.'),
          })}\n\n`,
        );
      } catch {
        /* dead socket */
      }
      res.end();
    }
  });
});

castDesignRouter.get('/:bookId/cast/design/status', (req: Request, res: Response) => {
  const job = inFlightByBook.get(req.params.bookId);
  if (!job) return res.status(200).json({ active: false });
  return res.status(200).json({
    active: true,
    total: job.total,
    done: job.done,
    skipped: job.skipped,
    clonedSkips: job.clonedSkips,
    currentName: job.currentName,
    state: 'running',
    failures: job.failures,
  });
});

castDesignRouter.post('/:bookId/cast/design/pause', (req: Request, res: Response) => {
  const job = inFlightByBook.get(req.params.bookId);
  if (job && !job.controller.signal.aborted) job.controller.abort();
  return res.status(200).json({ ok: true, cancelled: !!job });
});
