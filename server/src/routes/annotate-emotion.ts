/* fs-33 — emotion-only backfill route. Streams a lightweight LLM pass that
   reads a book's already-attributed sentences and emits per-sentence delivery
   emotions WITHOUT re-attributing. The route never writes a file: it streams
   `annotation` events and the FRONTEND applies them through the same
   manuscript-slice → persistence-middleware → manuscript-edits.json path that
   manual per-quote emotion tags use today (so synth picks them up via
   rebuildCacheFromEdits, and manual tags always win via fill-only-empty).

   Non-sticky by design: a disconnect aborts the in-flight analyzer call.
   Already-streamed chapters are already applied client-side, so a re-run just
   fills the remaining empties. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { peekBook } from '../workspace/book-op-lock.js';
import { loadPostFoldSentencesByChapter } from '../store/post-fold-sentences.js';
import { selectAnalyzerForPhase } from '../analyzer/select-analyzer.js';
import { endpointIdsForModelIds, markEndpointRunActive } from '../analyzer/analyzer-concurrency.js';
import { makeThrottledHeartbeat } from './analysis-heartbeat.js';
import { AnalysisAbortedError } from '../analyzer/ollama.js';
import { AnalyzerReasoningOverflowError, AnalyzerTargetInputTooLargeError, endpoint404Hint } from '../analyzer/errors.js';
import { DailyQuotaExhaustedError } from '../analyzer/rate-limit.js';
import { FAILURE_REMEDIATIONS } from './failure-remediations.js';
import type { StageCall, AnalyzerSelection } from '../analyzer/index.js';
import { withPassEval } from '../analyzer/analyzer-eval-stats.js';
import type { SentenceOutput } from '../handoff/schemas.js';
import { analyzerSelectionErrorEvent } from './failure-taxonomy.js';
import { readUserSettings } from '../workspace/user-settings.js';
import { preflightTargets, resolvePreflightDigests, runAnalyzerPreflight } from '../analyzer/preflight.js';
import {
  chunkSentencesByBudget,
  chunkWithContext,
  chapterChunkBudget,
  OUTPUT_HEAVY_CLOUD_RESERVED_TOKENS,
} from '../analyzer/chapter-chunker.js';
import { resolveCapacity, warmCapacityFor } from '../analyzer/capacity.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';
import {
  buildCharsByChapter,
  chapterPacingPhaseFields,
  accumulateChapterPacing,
} from '../analyzer/chapter-pacing.js';

export const annotateEmotionRouter = Router();

/* Build the per-chapter emotion-annotation prompt. We send the FULL chapter
   sentence sequence (narrator splits included) so the model has the
   dialogue-tag context that signals delivery ("she whispered" is a narrator
   split adjacent to the spoken line) — but the skill only annotates spoken
   lines. Only id/characterId/text go out; the model returns {sentenceId,
   emotion}. */
export function buildEmotionChapterInbox(
  manuscriptId: string,
  chapterId: number,
  sentences: SentenceOutput[],
): string {
  const payload = sentences.map((s) => ({
    sentenceId: s.id,
    characterId: s.characterId,
    text: s.text,
  }));
  return `---
manuscriptId: ${manuscriptId}
task: emotion-annotation
chapterId: ${chapterId}
---

## Sentences (already attributed — do NOT re-attribute)

\`\`\`json
${JSON.stringify(payload, null, 2)}
\`\`\`
`;
}

annotateEmotionRouter.post(
  '/:bookId/annotate-emotion',
  async (req: Request, res: Response): Promise<void> => {
    const { bookId } = req.params;

    /* #3711 — read-only: this route writes nothing in the book folder. */
    const located = await peekBook(bookId);
    if (!located) {
      res.status(404).json({ error: 'Book not found.' });
      return;
    }
    const manuscriptId = located.state.manuscriptId;
    if (!manuscriptId) {
      res.status(409).json({ error: 'Book has not been analysed yet.' });
      return;
    }

    const byChapter = await loadPostFoldSentencesByChapter(manuscriptId, located.bookDir);
    /* Skip chapters the user excluded from narration (front/back-matter they
       opted out of). Mirrors the generation route's `!c.excluded` filter
       (analysis.ts) so emotion detection never burns analyzer calls on
       chapters that will never be rendered. */
    const excludedChapterIds = new Set<number>(
      located.state.chapters.filter((c) => c.excluded).map((c) => c.id),
    );
    /* fs-35 — optional per-chapter scope. When the client sends a chapterId,
       narrow the pass to that single chapter (still respecting `excluded`). An
       absent/excluded chapter yields an empty set → the existing
       no_attribution path below. Deliberately NOT a distinct no_such_chapter
       code (see the fs-35 design doc): the UI disables the per-chapter trigger
       on empty chapters, so this is unreachable through the button. */
    const scopeChapterId =
      typeof req.body?.chapterId === 'number' ? req.body.chapterId : null;
    const chapterIds = [...byChapter.keys()]
      .filter((id) => !excludedChapterIds.has(id))
      .filter((id) => scopeChapterId == null || id === scopeChapterId)
      .sort((a, b) => a - b);

    /* SSE setup (mirrors analysis.ts). */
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
    const send = (payload: unknown): void => {
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        /* dead socket */
      }
    };

    const controller = new AbortController();
    let closed = false;
    res.on('close', () => {
      closed = true;
      controller.abort();
      clearInterval(keepAlive);
    });

    if (chapterIds.length === 0) {
      send({
        kind: 'error',
        code: 'no_attribution',
        message: 'Run analysis first — there are no attributed sentences to annotate.',
      });
      clearInterval(keepAlive);
      res.end();
      return;
    }

    const heartbeat = makeThrottledHeartbeat(send, 2000);
    try {
      /* N7 — from disk, as the analysis POSTs do: a cold cache after a restart would make
         every saved endpoint look missing. */
      const settings = await readUserSettings();
      const targets = preflightTargets(['phase1'], req.body?.model, settings);
      runAnalyzerPreflight(targets, settings, await resolvePreflightDigests(targets)); // A3: Ollama only, fail-open
    } catch (err) {
      /* #3084 P23/P14 — the one coded event every selection call site sends (3b Task 3b.1a). */
      send(analyzerSelectionErrorEvent(err));
      clearInterval(keepAlive);
      res.end();
      return;
    }
    let selection: AnalyzerSelection;
    try {
      selection = selectAnalyzerForPhase({ phase: 'phase1', model: req.body?.model });
    } catch (err) {
      /* #3084 P23 — the SSE headers are already flushed, so a throw escaping here
         would end the stream with no error event. Every selection error is sent with
         its classified code (analyzer-endpoint-missing, auth for a key-origin
         mismatch, …) and the stream ends; nothing is rethrown. */
      send(analyzerSelectionErrorEvent(err));
      clearInterval(keepAlive);
      res.end();
      return;
    }

    let totalAnnotations = 0;
    let annotatedChapters = 0;
    let actualMsTotal = 0;
    let actualCharsTotal = 0;
    const charsByChapter = buildCharsByChapter(chapterIds, byChapter);
    /* #3084 P1 — this pass calls the analyzer once per chapter, minutes apart, so the gaps
       between those calls must not read as idle to TTS eviction. Assigned as the first
       statement INSIDE the try below, whose finally every path reaches (A4). */
    let releaseEndpointRun: () => void = () => {};
    /* #3084 P30 — the fallback target is marked busy only once the pass switches to it. */
    let releaseFallbackRun: (() => void) | undefined;
    /* #3084 wave 3d — the switch is sticky (FallbackAnalyzer), so after it every later chapter is sized for,
       and labelled with, the target: reassigned together on the switch (spec §4). */
    let activeEngine = selection.engine;
    let activeModel = selection.model;
    let onFallbackTarget = false; // #5625 — only a pass running on the fallback target reserves output room
    try {
      releaseEndpointRun = markEndpointRunActive(endpointIdsForModelIds([selection.model]));
      for (let i = 0; i < chapterIds.length; i += 1) {
        if (closed) break;
        const chapterId = chapterIds[i];
        const phaseEvent: Record<string, unknown> = {
          kind: 'phase',
          phaseId: 0,
          progress: i / chapterIds.length,
          label: 'Detecting emotions',
          chapterId,
          ...chapterPacingPhaseFields({
            index: i,
            totalChapters: chapterIds.length,
            actualMsTotal,
            actualCharsTotal,
            charsByChapter,
            remainingChapterIds: chapterIds.slice(i),
          }),
        };
        send(phaseEvent);

        const chapterStartedAt = Date.now();
        const sentences = byChapter.get(chapterId) ?? [];
        await warmCapacityFor({ engine: activeEngine, model: activeModel }, controller.signal); // #5801
        let primarySized = !onFallbackTarget; // this chapter's chunks were sized for the primary (cleared once they are re-cut for the target)
        const chunkFor = (list: typeof sentences) =>
          chunkSentencesByBudget(list, {
            charBudget: chapterChunkBudget(
              resolveCapacity({ engine: activeEngine, model: activeModel }),
              0,
              list.map((s) => s.text).join(' '),
              OUTPUT_HEAVY_CLOUD_RESERVED_TOKENS, // reserve system-prompt overhead so the whole request clears the Gemma TPM guard (#1682)
              onFallbackTarget,
            ),
            overlap: 3,
            serialize: (s) =>
              JSON.stringify({ sentenceId: s.id, characterId: s.characterId, text: s.text }),
          });
        let chunks = chunkFor(sentences);

        try {
          /* Lifted to a named per-chapter const (Task 3) so every chunk in
             this chapter's pass shares the SAME StageCall — withPassEval
             folds all their onEvalTiming sub-calls into one record. */
          const emotionCall: StageCall = {
            signal: controller.signal,
            onChunk: (info) =>
              heartbeat(0, chapterId, {
                receivedBytes: info.receivedBytes,
                elapsedMs: info.elapsedMs,
                sinceLastChunkMs: info.sinceLastChunkMs,
              }),
            onThrottle: (waitMs, reason) =>
              send({
                kind: 'throttle',
                phaseId: 0,
                chapterIndex: chapterId,
                model: activeModel,
                waitMs,
                reason,
              }),
            /* #3084 P30 — the fallback target is marked busy only once the pass switches to it. */
            onFallback: ({ reason }) => {
              console.log(`[annotate-emotion] ${reason}`);
              if (selection.fallbackModel && selection.fallbackEngine) {
                activeModel = selection.fallbackModel;
                activeEngine = selection.fallbackEngine;
                onFallbackTarget = true;
              }
              if (selection.fallbackModel && !releaseFallbackRun) {
                releaseFallbackRun = markEndpointRunActive(endpointIdsForModelIds([selection.fallbackModel]));
              }
            },
          };
          await withPassEval(
            emotionCall,
            {
              manuscriptId,
              bookTitle: located.state.title ?? null,
              stage: 'emotion',
              chapterId,
            },
            async () => {
              for (let c = 0; c < chunks.length; c += 1) {
                if (closed) break;
                const chunk = chunks[c];
                const prompt = buildEmotionChapterInbox(
                  manuscriptId,
                  chapterId,
                  chunkWithContext(chunk),
                );
                let result;
                try {
                  result = await selection.analyzer.runEmotionChapter(
                    manuscriptId,
                    chapterId,
                    prompt,
                    {
                      ...emotionCall,
                      inputBody: chunk.core.map((s) => JSON.stringify({ sentenceId: s.id, characterId: s.characterId, text: s.text })).join(''),
                    },
                  );
                } catch (err) {
                  /* #5625 — the switch fired in THIS chapter, whose chunks were sized for the primary: the target
                     refused one before running it, so re-chunk what is left for the target and carry on. */
                  if (!(err instanceof AnalyzerTargetInputTooLargeError) || !primarySized || !onFallbackTarget) throw err;
                  primarySized = false;
                  await warmCapacityFor({ engine: activeEngine, model: activeModel }, controller.signal); // #5801 — learn the target's served context before re-cutting for it
                  const done = chunks.slice(0, c).reduce((n, k) => n + k.core.length, 0);
                  const rest = chunkFor(sentences.slice(done));
                  /* The re-cut starts mid-chapter: carry the sentences just before it as the first chunk's leading context, as the chunker would. */
                  if (rest.length) rest[0] = { ...rest[0], contextBefore: sentences.slice(Math.max(0, done - 3), done) };
                  chunks = [...chunks.slice(0, c), ...rest];
                  c -= 1;
                  continue;
                }
                const owned = result.annotations.filter((a) => chunk.coreIds.has(a.sentenceId));
                if (owned.length) {
                  send({ kind: 'annotation', chapterId, annotations: owned });
                  totalAnnotations += owned.length;
                }
              }
            },
            () => null,
          );
          annotatedChapters += 1;
        } catch (err) {
          if (err instanceof AnalysisAbortedError) break;
          if (err instanceof DailyQuotaExhaustedError) {
            send({
              kind: 'error',
              code: 'quota_exhausted',
              message:
                'Daily analyzer quota exhausted. Already-detected chapters are applied — re-run to finish.',
              resetAt: err.resetAt instanceof Date ? err.resetAt.toISOString() : undefined,
            });
            clearInterval(keepAlive);
            if (!closed) res.end();
            return;
          }
          /* #3084 P20 — a reasoning overflow stops the pass exactly as a daily
             quota does: the same settings overflow again on every chapter, each
             time spending a full output budget on thinking. Already-streamed
             chapters stay applied client-side. One chapter runs at a time, so
             nothing else is in flight. */
          if (err instanceof AnalyzerReasoningOverflowError) {
            send({
              kind: 'error',
              code: 'analyzer-reasoning-overflow',
              message: err.message,
              model: err.model,
              remediation: FAILURE_REMEDIATIONS['analyzer-reasoning-overflow'].remediation,
            });
            clearInterval(keepAlive);
            if (!closed) res.end();
            return;
          }
          /* One bad chapter shouldn't kill the whole pass — report it and
             carry on so the rest of the book still gets annotated. */
          console.error('[annotate-emotion] chapter failed', chapterId, err);
          send({ kind: 'chapter-failed', chapterId, message: `${requestFailureMessageFs(err, (err as Error).message)}${endpoint404Hint(err)}` });
        } finally {
          /* A failed chapter still took real wall-clock time — count it
             toward the pacing rate so the next chapter's ETA stays honest. */
          ({ actualMsTotal, actualCharsTotal } = accumulateChapterPacing(
            { actualMsTotal, actualCharsTotal },
            chapterStartedAt,
            charsByChapter.get(chapterId) ?? 0,
          ));
        }
      }
    } finally {
      releaseEndpointRun();
      releaseFallbackRun?.();
      clearInterval(keepAlive);
    }

    if (!closed) {
      send({ kind: 'phase', phaseId: 0, progress: 1, label: 'Done' });
      send({ kind: 'result', done: true, annotatedChapters, totalAnnotations });
      res.end();
    }
  },
);
