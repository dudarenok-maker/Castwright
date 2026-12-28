/* POST /api/books/:bookId/cast/:characterId/voice-style/generate
   POST /api/books/:bookId/cast/voice-style/generate-all

   Generate (and persist) Gemini voice-design personas for cast members
   (plan 108, Wave 4 dependency). A persona is a short natural-language
   instruct — "a warm, gravelly older man, slow and deliberate, weary but
   kind" — that seeds the Qwen sidecar's bespoke voice-design flow.

   ONE Gemini call PER CHARACTER (never batched) so a persona can't be
   contaminated by a neighbouring character's traits; the batch route loops
   sequentially and is robust to per-character failures (collect + report,
   don't abort). The narrator is skipped by default — there's no character
   to design a voice for — but an explicit `includeNarrator: true` overrides
   that for the rare case the user wants a designed narrator voice.

   Persisted on the character in cast.json as `voiceStyle`, alongside
   `voiceId` / `gender` / the override map — it's part of the character's
   voice identity and round-trips through analysis reparses + reloads. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { BOOK_GONE } from '../workspace/book-op-lock.js';
import { runBookJob } from '../workspace/book-jobs.js';
import { castJsonPath } from '../workspace/paths.js';
import {
  itemFailureReason,
  requestFailureMessage,
  requestFailureMessageFs,
} from '../workspace/file-lock.js';
import { readJson } from '../workspace/state-io.js';
import { generateVoiceStylePersona, resolvePersonaSelection } from '../analyzer/voice-style.js';
import { NARRATOR_CHARACTER_IDS } from '../analyzer/narrator-identity.js';
import { preparePersonaBatch } from '../tts/persona-gpu-plan.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { writeVoiceStylePersona } from './cast-design.js';

export const voiceStyleRouter = Router();

interface CastFile {
  characters: CastCharacter[];
}

/* Narrator detection mirrors routes/voices.ts:isNarratorId — by id (the
   shared NARRATOR_CHARACTER_IDS pair, #1895) or by name. The narrator stays
   on a Kokoro preset (plan 108), so it has no bespoke persona by default. */
function isNarrator(c: CastCharacter): boolean {
  const lid = (c.id ?? '').toLowerCase();
  if (NARRATOR_CHARACTER_IDS.includes(lid)) return true;
  return (c.name ?? '').toLowerCase() === 'narrator';
}

voiceStyleRouter.post(
  '/:bookId/cast/:characterId/voice-style/generate',
  async (req: Request, res: Response<{ voiceStyle: string } | { error: string }>) => {
    const { bookId, characterId } = req.params;

    /* #3711 — LONG job (an LLM loop with no few-second bound): registered so a folder
       move/delete is refused (409 book_busy) while it runs; it holds no book-op. The
       resolve comes from the lease, so a delete that landed first is a 404. */
    let reg;
    try {
      reg = await runBookJob(bookId, 'design', async (lease) => {
        const { bookDir } = lease;

      /* #1981 review fix round 2 — this NO LONGER holds the book's cast lock
         across the LLM call. `generateVoiceStylePersona` is a Gemini/Ollama
         round-trip, and on the Gemini path it sits behind
         `geminiRateLimiter.acquire`'s unbounded sleep — the same defect class
         `/generate-all` was just fixed for (see that handler's own comment
         below). Same recipe here: this read is OUTSIDE any lock and only
         decides whether the character exists and what to feed the generator —
         it is not the source of truth for the write. The persist goes through
         `writeVoiceStylePersona` (cast-design.ts), which re-reads the cast
         FRESH inside its own short-lived per-character lock immediately before
         writing. A character deleted between this read and the persist is not
         resurrected — `writeVoiceStylePersona` returns `false`, which this
         handler turns into the same 404 an unknown character gets up front. */
      const cast = await readJson<CastFile>(castJsonPath(bookDir));
      if (!cast?.characters?.length) {
        return res.status(409).json({
          error: 'Book has no cast on disk yet. Run analysis before generating voice styles.',
        });
      }

      const idx = cast.characters.findIndex((c) => c.id === characterId);
      if (idx === -1) {
        return res.status(404).json({ error: `Character "${characterId}" not found.` });
      }

      try {
        const selection = resolvePersonaSelection();
        const prep = await preparePersonaBatch(bookDir, selection);
        const voiceStyle = await generateVoiceStylePersona(cast.characters[idx], prep, selection);
        const written = await writeVoiceStylePersona(bookDir, characterId, voiceStyle);
        if (!written) {
          return res.status(404).json({ error: `Character "${characterId}" not found.` });
        }
        console.log(
          `[voice-style] book=${bookId} character=${characterId} → "${voiceStyle.slice(0, 60)}"`,
        );
        return res.json({ voiceStyle });
      } catch (e) {
        console.error('[voice-style] generate failed', e);
        return res
          .status(500)
          .json({
            error: requestFailureMessageFs(
              e,
              /* #2260 FINAL ROUND (B2) — `writeVoiceStylePersona` takes a cast
                 lock. The BATCH sibling reports contention per item through
                 `itemFailureReason`; this single-character route fails the whole
                 request, so it takes the whole-request counterpart. */
              (e as Error).message || 'Voice-style generation failed.',
            ),
          });
      }
      });
    } catch (e) {
      console.error('[voice-style] generate registration failed', e);
      return res.status(500).json({ error: requestFailureMessage(e, 'Voice-style generation failed.') });
    }
    if (reg === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
    await reg.done;
  },
);

voiceStyleRouter.post(
  '/:bookId/cast/voice-style/generate-all',
  async (
    req: Request,
    res: Response<
      { voiceStyles: Record<string, string>; failures: Record<string, string> } | { error: string }
    >,
  ) => {
    const { bookId } = req.params;
    const includeNarrator = (req.body ?? {})?.includeNarrator === true;

    /* #3711 — LONG job (an LLM loop per character): registered so a folder move/delete
       is refused (409 book_busy) while it runs; it holds no book-op. */
    let reg;
    try {
      reg = await runBookJob(bookId, 'design', async (lease) => {
    const { bookDir } = lease;

    /* #1981 review fix round — this NO LONGER holds the book's cast lock
       across the batch. The original mechanical conversion wrapped
       `preparePersonaBatch` + every `generateVoiceStylePersona` LLM call +
       the final write in one `withCastLock`, which on a 30-character cast
       holds the book's hottest lock for MINUTES — every other writer on
       this book (`/assign`, `add-alias`, the cast slice of `PUT
       /:bookId/state`) would block for the whole batch. That's the exact
       shape `cast-design.ts`'s bulk design job was deliberately carved OUT
       of locking this broadly, for this exact reason — this route just
       hadn't caught up.

       This initial read is OUTSIDE any lock and is NOT the source of truth
       for what gets written — it only decides which characters to ATTEMPT
       a persona for. Each attempt persists through `writeVoiceStylePersona`
       (cast-design.ts), which re-reads the cast FRESH inside its OWN
       per-character lock immediately before writing — so a concurrent edit
       elsewhere in the batch's runtime is never clobbered, and neither is a
       concurrent edit from a completely different route. */
    const cast = await readJson<CastFile>(castJsonPath(bookDir));
    if (!cast?.characters?.length) {
      return res.status(409).json({
        error: 'Book has no cast on disk yet. Run analysis before generating voice styles.',
      });
    }

    const voiceStyles: Record<string, string> = {};
    const failures: Record<string, string> = {};

    /* Resolve the writer (#6222) and the GPU plan once for the whole batch — one evict / one decision,
       not per-character — then thread prep into every generateVoiceStylePersona
       call. ONE Gemini/Ollama call per character; the shared rate limiter gates
       cadence. A per-character throw is caught and recorded so one bad character
       can't abort the batch. Neither this nor the LLM call below ever runs
       inside a cast lock. */
    const selection = resolvePersonaSelection();
    const prep = await preparePersonaBatch(bookDir, selection);
    for (const c of cast.characters) {
      if (!includeNarrator && isNarrator(c)) continue;
      try {
        const voiceStyle = await generateVoiceStylePersona(c, prep, selection);
        /* Semantic change from the pre-fix-round behaviour: each character's
           persona now lands via its OWN locked read-modify-write the moment
           it's generated, against whatever the cast looks like AT THAT
           MOMENT — not the single stale snapshot read at the top of this
           handler. That's what lets a concurrent edit elsewhere survive a
           long-running batch instead of being blocked for its duration or
           silently overwritten at the end.

           It also means a character deleted mid-batch (by a concurrent
           merge/unlink/etc.) is explicitly handled, not accidentally
           resurrected: `writeVoiceStylePersona` returns `false` when its own
           fresh read no longer finds the character, and that write is a
           genuine no-op. Such a character is deliberately left out of BOTH
           `voiceStyles` and `failures` below — the LLM call still "succeeded"
           in isolation, but reporting it as a persisted win would be
           misleading, and it isn't a failure either. */
        const written = await writeVoiceStylePersona(bookDir, c.id, voiceStyle);
        if (written) voiceStyles[c.id] = voiceStyle;
      } catch (e) {
        /* #2292 (owner decision) — `writeVoiceStylePersona` takes the book's
           cast lock, so ordinary contention lands here. Keep the per-character
           `failures` shape (one contended character must not fail the batch),
           but say contention rather than letting the user read it as "this
           character's persona could not be generated". */
        failures[c.id] = itemFailureReason(
          e,
          requestFailureMessageFs(e, (e as Error).message || 'Voice-style generation failed.'),
        );
        console.error(`[voice-style] book=${bookId} character=${c.id} failed`, e);
      }
    }

    console.log(
      `[voice-style] book=${bookId} generate-all → ${Object.keys(voiceStyles).length} ok, ` +
        `${Object.keys(failures).length} failed`,
    );
    return res.json({ voiceStyles, failures });
      });
    } catch (e) {
      console.error('[voice-style] generate-all registration failed', e);
      return res.status(500).json({ error: requestFailureMessage(e, 'Voice-style generation failed.') });
    }
    if (reg === BOOK_GONE) return res.status(404).json({ error: 'Book not found.' });
    await reg.done;
  },
);
