/* POST /api/books/:bookId/cast/link-prior

   Manual continuity link: the user has just declared "this character in
   my current book is the same person as that character from a prior
   book in the same series." Complements the auto-matcher
   (POST /api/books/:bookId/voice-match) — used when the name-score
   floor in voice-match.ts dropped a legitimate match (e.g.
   "Hartwell Brennan Vale" vs "Hart" — token Jaccard is 0, so the matcher
   never surfaced the candidate).

   Side effect (the durable bit): the SOURCE character's name (and any
   of its aliases) is appended to the TARGET character's aliases list
   in the prior book's cast.json (atomic-rename). Case-insensitive
   dedup, target's own name filtered out — same alias contract as the
   in-book merge (server/src/routes/cast-merge.ts::mergeAliases). On a
   future voice-match run for any book in the series, the matcher's
   alias-aware name score will now hit because the prior record carries
   both surface forms.

   Response shape: { matchedFrom: { bookId, characterId, bookTitle,
   confidence: 1 }, voiceId }. The frontend dispatches a single-row
   castActions.applyManualMatch with this payload so the "Continuity
   preserved" footer + "Sync profile" checkbox light up on the source
   book's confirm card, identical to the auto-match flow. (Except on a
   locked or tuned source: the reducer records no matchedFrom there, so no
   footer, and voiceId is the source's own, #3842.)

   Guard: targetBookId must share (author, series) with the source book
   and neither side may be a standalone. Cross-series linking is out of
   scope (same boundary plan 09 / series-cast-scan.ts call out). */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { BOOK_GONE, peekBook, withBookOps } from '../workspace/book-op-lock.js';
import { asLinkTarget } from '../workspace/borrowed-voice-link.js';
import { castJsonPath } from '../workspace/paths.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { withCastLocks } from '../workspace/cast-lock.js';
import { refuseUnreadRepairedBooks } from '../workspace/repaired-book-gate.js';
import { normaliseForMatch } from './analysis.js';
import type { CharacterOutput } from '../handoff/schemas.js';
import type { TtsEngine } from '../tts/index.js';
import { characterHasClonedSlot } from '../tts/clone-engines.js';
import { markLinkedCloneSlots } from '../tts/mark-linked-clone-slots.js';
import { bookUnreadRefusal, holdsUuid, RetryableForkError, scanVoiceHolders, voiceHeldBy, type LinkFollower } from '../workspace/voice-uuid-fork.js';
import { refuseIfScanBlind } from '../workspace/scan-blind.js';

export const castLinkPriorRouter = Router();

/* cast.json on disk carries voiceId + the bespoke-voice fields (written by
   the post-confirm pipeline / voice-design flow) even though the analyzer's
   CharacterOutput schema doesn't declare them. Widen the read shape here so
   the link-prior response can echo the target's voiceId back to the frontend
   AND so the link can denormalise the designed qwen voice onto the source. */
type PersistedCharacter = Omit<CharacterOutput, 'matchedFrom'> & {
  matchedFrom?: (CharacterOutput['matchedFrom'] & { bookId?: string }) | null;
  voiceId?: string;
  /** srv-43 — immutable per-voice identity (nanoid) minted at design time. */
  voiceUuid?: string;
  ttsEngine?: TtsEngine | null;
  /** [ADV-C3][EX-10] — widened to carry `libraryUuid`/`provenance` so a
      cloned slot's identity is type-visible here too, mirroring the
      canonical shape in voice-mapping.ts and hydrate-reused-voice.ts. */
  overrideTtsVoices?: Partial<
    Record<TtsEngine, { name: string; libraryUuid?: string; provenance?: 'designed' | 'cloned' | 'imported' }>
  > | null;
};
interface CastFile {
  characters: PersistedCharacter[];
}

interface LinkPriorBody {
  sourceCharacterId?: unknown;
  targetBookId?: unknown;
  targetCharacterId?: unknown;
}

castLinkPriorRouter.post('/:bookId/cast/link-prior', async (req: Request, res: Response) => {
  const sourceBookId = req.params.bookId;
  const body = (req.body ?? {}) as LinkPriorBody;
  const sourceCharacterId =
    typeof body.sourceCharacterId === 'string' ? body.sourceCharacterId.trim() : '';
  const targetBookId = typeof body.targetBookId === 'string' ? body.targetBookId.trim() : '';
  const targetCharacterId =
    typeof body.targetCharacterId === 'string' ? body.targetCharacterId.trim() : '';

  if (!sourceBookId || !sourceCharacterId || !targetBookId || !targetCharacterId) {
    return res.status(400).json({
      error:
        'bookId (path), sourceCharacterId, targetBookId, and targetCharacterId are all required.',
    });
  }
  if (sourceBookId === targetBookId) {
    return res.status(400).json({
      error:
        'targetBookId must differ from the path bookId — use POST /:bookId/cast/merge for in-book merges.',
    });
  }

  /* #3713 -- the path book is gated by the app-level repairedBookGate; the TARGET is named in the
     body (and its cast.json is written below), so the path gate cannot see it. */
  if (await refuseUnreadRepairedBooks([targetBookId], req, res)) return;

  /* F7 — a relink to a book the row declined moves its followers too: plan them
     lock-free so their books are locked with the two (re-decided under the locks). */
  const plannedFollowers = await planRelinkFollowers(sourceBookId, sourceCharacterId, targetBookId);

  /* #3711 -- both books' book-op (sorted, so the opposite-role call cannot AB/BA),
     then both cast locks; the handles are resolved UNDER the locks, so a rename
     of either book queued behind this call lands after it. F7 -- plus the books
     of the source's planned followers. */
  const bookIds = [...new Set([sourceBookId, targetBookId, ...plannedFollowers.map((f) => f.bookId)])];
  const outcome = await withBookOps(bookIds, async (books) => {
    const sourceLocated = books.find((b) => b.bookId === sourceBookId)!;
    const targetLocated = books.find((b) => b.bookId === targetBookId)!;

    /* Series-scope guard: same author + series, neither standalone.
       Mirrors the filter scanSeriesCharactersForBookId applies, so the
       frontend's dropdown and the server's accept-set stay aligned. */
    if (
      sourceLocated.state.author !== targetLocated.state.author ||
      sourceLocated.state.series !== targetLocated.state.series ||
      sourceLocated.state.isStandalone === true ||
      targetLocated.state.isStandalone === true
    ) {
      return res.status(404).json({
        error: 'Target book is not a series-mate of the source book.',
      });
    }

    /* #1981 (Task 8) -- this route touches TWO books' cast.json (target's
       aliases write, source's profile/voice write). withCastLocks holds both
       for the whole read-through-write span, sorted so a concurrent call with
       the books in the opposite role (this book as someone else's target)
       can't AB/BA against it. The read and every decision derived from it
       (aliasesChanged, voiceIdChanged, shouldDenormaliseVoice, profileChanged)
       live inside the lock, per rule 2. */
    return withCastLocks(books.map((b) => b.bookDir), async () => {
    const sourceCast = await readJson<CastFile>(castJsonPath(sourceLocated.bookDir));
    const targetCast = await readJson<CastFile>(castJsonPath(targetLocated.bookDir));
    if (!sourceCast?.characters?.length) {
      return res
        .status(409)
        .json({ error: 'Source book has no cast on disk yet. Run analysis before linking.' });
    }
    if (!targetCast?.characters?.length) {
      return res.status(409).json({ error: 'Target book has no cast on disk.' });
    }

    const source = sourceCast.characters.find((c) => c.id === sourceCharacterId);
    if (!source)
      return res
        .status(404)
        .json({ error: `Source character "${sourceCharacterId}" not found.` });
    const targetRow = targetCast.characters.find((c) => c.id === targetCharacterId);
    const target = targetRow && asLinkTarget(targetRow, targetCast.characters); // #6243
    if (!targetRow || !target)
      return res
        .status(404)
        .json({ error: `Target character "${targetCharacterId}" not found.` });

    /* Append source.name + source.aliases to target.aliases (case-insensitive
       dedup, drop target.name itself). The matcher uses these on future
       books to recognise either surface form. Skip the write entirely when
       no new alias would land — keeps the call idempotent on the disk side. */
    const nextAliases = appendAliases(target, source);
    const aliasesChanged = !arraysShallowEqual(target.aliases ?? [], nextAliases ?? []);
    /* Written below, after every check that can refuse the link (F7's follower
       re-check): a refused link writes nothing (review pass 1). */

    /* Unify the propagation key (plan 122). Aliases alone let the matcher
       RECOGNISE both surface forms, but they don't make the two rows share the
       series-override write key `voiceId ?? id` — so a later "Propose voices"
       approve would skip the source book. Stamp the source character's voiceId
       with the target's canonical key so a manual continuity link truly unifies
       them. Idempotent: skip the write when it already matches. */
    const canonicalVoiceId = target.voiceId ?? target.id;
    /* A locked or tuned source keeps its own voice, exactly as the client's
       `applyManualMatch` does (#3842): no voiceId unification, no voice
       denormalisation below. The profile merge still applies. */
    const keepSourceVoice = source.voiceState === 'locked' || source.voiceState === 'tuned';
    const voiceIdChanged = !keepSourceVoice && source.voiceId !== canonicalVoiceId;
    /* #6283 — a hand link ends the row's "own voice" state, or later writes to the
       linked voice would keep skipping it. */
    const rejoins = !keepSourceVoice && !!(source as { ownVoiceId?: string }).ownVoiceId;

    /* Denormalise the bespoke (qwen) voice onto the source at link time. A
       reused character whose own `overrideTtsVoices.qwen` is empty would
       otherwise resolve to '' at generation and fall back to Kokoro — the
       reused-voice consistency bug. Copying the target's designed voice (engine
       + override) here keeps the source's cast.json self-complete, so it no
       longer depends on read-time hydration. Only fills when the source lacks
       its own qwen voice and the target carries one; never clobbers an explicit
       source override. The persona (`voiceStyle`) rides along the same gate
       (srv-18) — copied from the target only when the source lacks its own, so
       the reused row carries the persona on disk without a backfill.

       [Task 6a] — a source that already carries a CLONED voice on ANY
       clone-capable engine (e.g. coqui) must never be denormalised onto the
       target's qwen slot: `sourceHasQwen` is a name-only test on the qwen slot
       specifically, so a coqui-cloned character (which genuinely has no qwen
       slot) read as `!sourceHasQwen` and inherited the target's qwen voice via
       `{ ...target.overrideTtsVoices, ...source.overrideTtsVoices }` — planting
       another character's designed voice on a real person's cloned record, and
       (via the `ttsEngine` fallback below) retargeting them onto qwen for
       generation. FAIL-SAFE test (`characterHasClonedSlot`, provenance only,
       no libraryUuid validation) — this is a destructive/preserving guard, so
       a malformed cloned slot must still count as cloned and stay protected.
       Cloned source: fail loud/preserve (never denormalise, never retarget
       engine). Designed/no-voice source: unchanged fail-soft denormalise below.

       [#1885] — the OTHER half of the same laundering shape: this route is a
       MANUAL link (the client supplies targetBookId/targetCharacterId
       directly), so — unlike the auto-matcher's candidate list, which
       `library-cast-scan.ts` already filters to exclude any character
       carrying a cloned slot on any engine — nothing upstream of this route
       guarantees the target isn't itself a real person's consented clone. If
       the target carries ANY clone-capable engine's cloned slot, denormalising
       `{ ...target.overrideTtsVoices, ...source.overrideTtsVoices }` below
       would copy that clone (its qwen slot, or any other engine's cloned
       slot the spread pulls in unfiltered) onto the source's book — a
       cross-book consent bypass, not the Task 6a engine-force shape. Same
       FAIL-SAFE test as the source-side guard above, applied to the target. */
    /* #5811 — a LINKED COPY of a cloned voice (#5766: a `designed`-labelled slot
       whose library entry is `cloned`) is a clone for this guard too. The test
       runs on a COPY of each row: relabelling in place would share
       `overrideTtsVoices` with `mergedTarget` / `mergedSource` below and save
       `provenance: 'cloned'` into cast.json. Fails closed on an unreadable
       entry whose voice bytes exist: that is a retryable 503 that writes nothing
       (as voice-library.ts's save-to-library gate does), never a 200 with a
       silently missed adopt. */
    let unreadableUuid: string | undefined;
    const asRelabelled = async (c: PersistedCharacter): Promise<PersistedCharacter> => {
      const copy = structuredClone(c);
      await markLinkedCloneSlots([copy], undefined, {
        failClosed: true,
        onUnreadable: (uuid) => {
          unreadableUuid ??= uuid;
        },
      });
      return copy;
    };
    const sourceIsCloned = characterHasClonedSlot(await asRelabelled(source));
    const targetIsCloned = characterHasClonedSlot(await asRelabelled(target));
    if (unreadableUuid) {
      console.warn(`[cast-link-prior] voice-library entry ${unreadableUuid} unreadable with its bytes on disk; link refused`);
      return res.status(503).json({
        error: "Couldn't read this voice's details just now, so the link wasn't saved. Try again in a moment.",
      });
    }
    const sourceHasQwen = !!source.overrideTtsVoices?.qwen?.name;
    const targetQwen = target.overrideTtsVoices?.qwen?.name;
    const shouldDenormaliseVoice =
      !keepSourceVoice && !sourceIsCloned && !targetIsCloned && !sourceHasQwen && !!targetQwen;

    /* Carry the prior character's PROFILE content onto the source at link time.
       A manual continuity link declares "these are the same person", so the
       reused row should inherit the canonical character's representative quotes
       and descriptors — not just its voice. Without this a roster-carried row
       (e.g. The Floodmark "Dame Linnet" with zero of its own detected lines) stays
       blank after linking, which reads as "the link did nothing". Merge rules
       mirror the in-book merge (cast-merge.ts): union the list fields (evidence,
       attributes) source-first so the current book's own quotes lead, and
       fill-if-missing the scalar fields (description, tone, gender, ageRange) so
       a richer local profile is never clobbered. */
    const mergedEvidence = mergeEvidence(source.evidence, target.evidence);
    const mergedAttributes = unionStrings(source.attributes, target.attributes);
    const mergedDescription =
      source.description && source.description.trim() ? source.description : target.description;
    const mergedTone =
      source.tone || target.tone ? { ...target.tone, ...source.tone } : undefined;
    const mergedGender = source.gender ?? target.gender;
    const mergedAgeRange = source.ageRange ?? target.ageRange;

    const profileChanged =
      !evidenceEqual(source.evidence, mergedEvidence) ||
      !arraysShallowEqual(source.attributes ?? [], mergedAttributes ?? []) ||
      source.description !== mergedDescription ||
      source.gender !== mergedGender ||
      source.ageRange !== mergedAgeRange ||
      JSON.stringify(source.tone ?? null) !== JSON.stringify(mergedTone ?? null);

    /* #3992 — an explicit manual link to a book supersedes an earlier "Don't
       reuse" of it. The marker is server-owned (the cast PUT takes it from disk),
       so this is the only place the client's re-link can clear it. */
    const declinedFrom = (source as { declinedVoiceFrom?: string[] }).declinedVoiceFrom ?? [];
    const declinedUuids = (source as { declinedVoiceUuids?: string[] }).declinedVoiceUuids ?? [];
    const targetUuid = (target as { voiceUuid?: string | null }).voiceUuid;
    const declineCleared =
      declinedFrom.includes(targetBookId) || (!!targetUuid && declinedUuids.includes(targetUuid));
    const remainingDeclined = declinedFrom.filter((b) => b !== targetBookId);
    const remainingUuids = declinedUuids.filter((u) => u !== targetUuid);

    /* F7 (owner decision: adopt Book 1's voice) — a relink to the book the row
       declined puts it back on that book's voice: its `voiceUuid` (none, for a
       legacy target, so it renders the target's legacy key again) and its qwen
       slot, variants included, as a link shares them. The voice the row designed
       after the decline is dropped from the row; its files stay on disk (the
       startup variant sweep only removes files no row names). Not for a locked or
       tuned row (it keeps its own voice, as above), nor across a cloned slot on
       either side. Its followers (rows on its own voice whose link chain leads to
       it) move with it, as a decline moves them. */
    const sourceUuid = source.voiceUuid ?? undefined;
    /* Owner decision (review pass 1, (b)): nothing is restamped at Confirm, so a
       row designed before its book's cast was confirmed keeps its own voice while
       still linked; a hand relink to the book it links to moves it onto the target
       character's voice the same way (also when it is re-pointed to another
       character of that book). A library-assigned slot is a deliberate pick and
       stays. Review pass 3 (owner decisions A and B): a re-point ALWAYS adopts the
       new target's voice, whoever else holds the row's old one, and moves ONLY the
       re-pointed row: no other book, no follower and no same-book sibling is
       written by this arm (the sibling carry is the decline relink's alone). */
    const linkedToTarget =
      (source as { matchedFrom?: { bookId?: string } | null }).matchedFrom?.bookId === targetBookId &&
      !source.overrideTtsVoices?.qwen?.libraryUuid;
    const wantsAdopt =
      (declineCleared || linkedToTarget) &&
      !keepSourceVoice &&
      !sourceIsCloned &&
      !targetIsCloned &&
      sourceUuid !== (targetUuid ?? undefined);
    const targetQwenSlot = target.overrideTtsVoices?.qwen;
    /* #6304 — a library slot is named by its libraryUuid, so it leaves the row's uuid as it is. */
    const takesTargetUuid = shouldDenormaliseVoice && !targetQwenSlot?.libraryUuid;
    const adoptVoice = <C extends PersistedCharacter>(c: C): C => {
      const next: C = { ...c };
      if (targetUuid) next.voiceUuid = targetUuid;
      else delete next.voiceUuid;
      const { qwen: _dropped, ...otherSlots } = c.overrideTtsVoices ?? {};
      void _dropped;
      next.overrideTtsVoices = targetQwenSlot ? { ...otherSlots, qwen: targetQwenSlot } : otherSlots;
      return next;
    };
    /* #6304 — the slots besides qwen that the copy below puts on the row: the client
       mirrors them too, or its next cast save drops them. */
    const { qwen: _qwen, ...targetOtherSlots } = target.overrideTtsVoices ?? {};
    void _qwen;
    const copiedOtherSlots =
      shouldDenormaliseVoice && Object.keys(targetOtherSlots).length ? targetOtherSlots : undefined;
    let followers: LinkFollower[] = [];
    /* Decided inside the locks, on a fresh scan that leaves the target book out. */
    let scan: Awaited<ReturnType<typeof scanVoiceHolders>> | undefined;
    try {
      scan = wantsAdopt && declineCleared ? await scanVoiceHolders(sourceLocated.bookDir, source, voiceHeldBy(source), targetBookId) : undefined;
    } catch (e) {
      /* #5426 — a library folder it cannot list hides books that may hold the voice: a retryable 409, nothing written. */
      if (refuseIfScanBlind(e, res)) return;
      throw e;
    }
    const adopt = wantsAdopt;
    if (adopt && declineCleared && sourceUuid && scan) {
      const key = (fs: LinkFollower[]) => fs.map((f) => `${f.bookId}|${f.characterId}`).sort().join('\n');
      const locked = new Set(books.map((b) => b.bookId));
      /* A follower set other than the planned one is not what the locks were taken
         for, and a series book that cannot be read may hold one (F1's rule). */
      const changed = key(scan.followers) !== key(plannedFollowers) || scan.followers.some((f) => !locked.has(f.bookId));
      if (scan.chainUnreadable || changed) {
        const refusal = scan.chainUnreadable
          ? bookUnreadRefusal('The link was not saved', scan.chainUnreadable)
          : new RetryableForkError('A book in this series changed while the link was being saved; try again.');
        return res.status(500).json({ error: refusal.message });
      }
      followers = scan.followers;
    }

    if (aliasesChanged) {
      const mergedTarget: CharacterOutput = { ...targetRow, aliases: nextAliases };
      const nextTargetCharacters = targetCast.characters.map((c) =>
        c.id === targetCharacterId ? mergedTarget : c,
      );
      await writeJsonAtomic(castJsonPath(targetLocated.bookDir), {
        characters: nextTargetCharacters,
      });
    }

    /* Review pass 1 — the same-book rows on the row's own voice and link id (the
       rows a decline moved with it, `movedSameBook`) move back with it. */
    const sourceLinkId = source.voiceId ?? source.id;
    const movedCharacterIds = adopt && declineCleared
      ? sourceCast.characters
          .filter((c) => c.id !== sourceCharacterId && c.voiceUuid === sourceUuid && (c.voiceId ?? c.id) === sourceLinkId)
          .map((c) => c.id)
      : [];
    if (voiceIdChanged || rejoins || shouldDenormaliseVoice || profileChanged || declineCleared || adopt) {
      const mergedSource: PersistedCharacter = {
        ...source,
        ...(declineCleared
          ? {
              declinedVoiceFrom: remainingDeclined.length ? remainingDeclined : undefined,
              declinedVoiceUuids: remainingUuids.length ? remainingUuids : undefined,
            }
          : {}),
        voiceId: keepSourceVoice ? source.voiceId : canonicalVoiceId,
        evidence: mergedEvidence,
        attributes: mergedAttributes,
        description: mergedDescription,
        tone: mergedTone,
        gender: mergedGender,
        ageRange: mergedAgeRange,
      };
      if (rejoins) delete (mergedSource as { ownVoiceId?: string }).ownVoiceId;
      if (shouldDenormaliseVoice) {
        mergedSource.ttsEngine = source.ttsEngine ?? target.ttsEngine ?? 'qwen';
        mergedSource.overrideTtsVoices = {
          ...(target.overrideTtsVoices ?? {}),
          ...(source.overrideTtsVoices ?? {}),
        };
        mergedSource.voiceStyle = source.voiceStyle ?? target.voiceStyle;
        /* #6304 — the render reads `qwen-<voiceUuid>`, so the copied slot's identity wins:
           the row takes the target's uuid, or none (a uuid on a row with no slot is a
           leftover). `hydrateCharacterVoice` follows the same rule for a leftover. */
        if (takesTargetUuid) {
          if (targetUuid) mergedSource.voiceUuid = targetUuid;
          else delete mergedSource.voiceUuid;
        }
      }
      const landedSource = adopt ? adoptVoice(mergedSource) : mergedSource;
      const movedSet = new Set(movedCharacterIds);
      const nextSourceCharacters = sourceCast.characters.map((c) =>
        c.id === sourceCharacterId ? landedSource : movedSet.has(c.id) ? adoptVoice(c) : c,
      );
      /* F7 — the followers first; a failed source write puts them back. */
      const written: Array<{ dir: string; before: CastFile }> = [];
      try {
        for (const dir of new Set(followers.map((f) => f.dir))) {
          const cast = await readJson<CastFile>(castJsonPath(dir));
          if (!cast?.characters) continue;
          const ids = new Set(followers.filter((f) => f.dir === dir).map((f) => f.characterId));
          const linkIds = new Set(cast.characters.filter((c) => ids.has(c.id)).map((c) => c.voiceId ?? c.id));
          let changed = false;
          const characters = cast.characters.map((c) => {
            if (c.voiceUuid !== sourceUuid || !linkIds.has(c.voiceId ?? c.id)) return c;
            changed = true;
            return adoptVoice(c);
          });
          if (!changed) continue;
          await writeJsonAtomic(castJsonPath(dir), { ...cast, characters });
          written.push({ dir, before: cast });
        }
        await writeJsonAtomic(castJsonPath(sourceLocated.bookDir), {
          characters: nextSourceCharacters,
        });
      } catch (e) {
        for (const w of written.reverse()) {
          await writeJsonAtomic(castJsonPath(w.dir), w.before).catch((err) =>
            console.error('[cast-link-prior] could not roll a follower back', err),
          );
        }
        throw e;
      }
    }

    console.log(
      `[cast-link-prior] ${sourceBookId}/${sourceCharacterId} → ${targetBookId}/${targetCharacterId}` +
        (aliasesChanged ? ' (alias added)' : ' (no-op: alias already present)') +
        (voiceIdChanged ? ` (voiceId → ${canonicalVoiceId})` : '') +
        (profileChanged ? ' (merged profile)' : ''),
    );

    return res.json({
      matchedFrom: {
        bookId: targetBookId,
        characterId: targetCharacterId,
        bookTitle: targetLocated.state.title,
        confidence: 1,
      },
      /* The voice the row KEEPS: a locked/tuned source keeps its own. */
      voiceId: keepSourceVoice ? source.voiceId : canonicalVoiceId,
      /* F7, #6304 — present when the link moved the row onto the target's voice: the
         uuid (null: the target has none) and qwen slot to mirror. A cast save keeps a
         client's leftover uuid if the row on disk no longer has one. */
      voice:
        adopt || (takesTargetUuid && sourceUuid !== (targetUuid ?? undefined))
          ? {
              voiceUuid: targetUuid ?? null,
              qwen: targetQwenSlot ?? null,
              otherSlots: copiedOtherSlots,
              movedCharacterIds,
            }
          : undefined,
      /* Echo the merged profile so the frontend updates the open drawer +
         redux without a reload. Only present when something changed. */
      profile: profileChanged
        ? {
            evidence: mergedEvidence,
            attributes: mergedAttributes,
            description: mergedDescription,
            tone: mergedTone,
            gender: mergedGender,
            ageRange: mergedAgeRange,
          }
        : undefined,
    });
    });
  });
  if (outcome === BOOK_GONE) {
    /* Which side vanished only matters for the sentence; peekBook is read-only. */
    const source = await peekBook(sourceBookId);
    return res.status(404).json({
      error: source ? `Target book "${targetBookId}" not found.` : `Source book "${sourceBookId}" not found.`,
    });
  }
  return outcome;
});

/* F7 — the source row's followers on its own voice (rows whose link chain leads to
   it), for a relink to a book it declined; lock-free and read-only (the route
   re-decides under its locks). Empty when there is nothing to move or a read
   fails (the locked step then finds the real set and refuses on a mismatch). */
async function planRelinkFollowers(
  sourceBookId: string,
  sourceCharacterId: string,
  targetBookId: string,
): Promise<LinkFollower[]> {
  try {
    const peeked = await peekBook(sourceBookId);
    if (!peeked) return [];
    const cast = await readJson<CastFile>(castJsonPath(peeked.bookDir));
    const source = cast?.characters?.find((c) => c.id === sourceCharacterId) as
      | (PersistedCharacter & { declinedVoiceFrom?: string[]; declinedVoiceUuids?: string[] })
      | undefined;
    if (!source?.voiceUuid) return [];
    if (!source.declinedVoiceFrom?.includes(targetBookId) && !source.declinedVoiceUuids?.length) return [];
    return (await scanVoiceHolders(peeked.bookDir, source, holdsUuid(source.voiceUuid), targetBookId)).followers;
  } catch {
    return [];
  }
}

/* Build the aliases list to write back on target. Identical to
   cast-merge.ts::mergeAliases in spirit: target's existing aliases
   first, then source.name (the new alias to learn), then source's
   existing aliases. Drop target.name (no self-aliases). Lower-case
   dedup. Inlined rather than imported so this route file stays
   self-contained — see plan 09 §Manual continuity link for the
   shared-helper extraction note. */
function appendAliases(target: CharacterOutput, source: CharacterOutput): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  const ownName = target.name.trim().toLowerCase();
  const push = (name: string | undefined) => {
    if (!name) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (key === ownName) return;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  for (const a of target.aliases ?? []) push(a);
  push(source.name);
  for (const a of source.aliases ?? []) push(a);
  return out.length ? out : undefined;
}

function arraysShallowEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/* Union two evidence (representative-quote) lists, source-first, dedup on
   normalised quote text so smart/straight-quote variants don't double up.
   Mirrors cast-merge.ts::mergeEvidence — inlined to keep this route file
   self-contained (same rationale as appendAliases above). */
function mergeEvidence(
  a: CharacterOutput['evidence'] | undefined,
  b: CharacterOutput['evidence'] | undefined,
): CharacterOutput['evidence'] {
  if (!a?.length && !b?.length) return undefined;
  const seen = new Set<string>();
  const out: NonNullable<CharacterOutput['evidence']> = [];
  for (const e of [...(a ?? []), ...(b ?? [])]) {
    const norm = normaliseForMatch(e.quote);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push({ ...e });
  }
  return out.length ? out : undefined;
}

/* True when two evidence lists carry the same set of normalised quotes
   (order-insensitive) — used to detect a no-op profile merge. */
function evidenceEqual(
  a: CharacterOutput['evidence'] | undefined,
  b: CharacterOutput['evidence'] | undefined,
): boolean {
  const keys = (e: CharacterOutput['evidence'] | undefined) =>
    new Set((e ?? []).map((x) => normaliseForMatch(x.quote)).filter(Boolean));
  const ka = keys(a);
  const kb = keys(b);
  if (ka.size !== kb.size) return false;
  for (const k of ka) if (!kb.has(k)) return false;
  return true;
}

/* Union two string lists, source-first, lower-case dedup, preserving
   first-seen casing. Mirrors cast-merge.ts::unionStrings. */
function unionStrings(a: string[] | undefined, b: string[] | undefined): string[] | undefined {
  if (!a?.length && !b?.length) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of [...(a ?? []), ...(b ?? [])]) {
    const key = s.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out.length ? out : undefined;
}
