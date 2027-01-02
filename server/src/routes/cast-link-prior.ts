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
   confidence: 1, byHand: true }, voiceId, castVoices, profile? }.
   `castVoices` is the voice of every character of the path book after the
   write; the page takes it (takeCastVoices) and then records the link
   (castActions.applyManualMatch), so the "Continuity preserved" footer +
   "Sync profile" checkbox light up on the confirm card. A locked source is
   not linked: `matchedFrom` then has no `byHand`, the page records no link,
   and voiceId is the source's own (#3842).

   Guard: targetBookId must share (author, series) with the source book
   and neither side may be a standalone. Cross-series linking is out of
   scope (same boundary plan 09 / series-cast-scan.ts call out). */

import { isDeepStrictEqual } from 'node:util';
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
import { hasAnyVoice, lentOf, takeFromLink, withLinkId } from '../workspace/linked-voice.js';
import { bookStateLanguage } from '../workspace/scan.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';
import { castVoicesAfterWrite } from '../tts/cast-as-rendered.js';
import { castIdentityBusyRefusal } from './book-state.js';
import { LINK_VOICE_UNREADABLE, LinkVoiceUnreadableError, prepareLink, rendered, rowIn, type Prepared, type Row } from './prepare-link.js';
import { CharacterGoneError, RetryableForkError } from '../workspace/voice-uuid-fork.js';
import {
  askLastVoice,
  type Look,
  dropPreviews,
  followChange,
  lookUpFollowers,
  prepareFollowers,
  type FollowAnswer,
  type Followers,
} from './voice-follow.js';
import { qwenVariantBaseKey } from '../workspace/variant-base-rev.js';
import { designedFile, LastVoiceError, lastVoiceBody } from '../workspace/last-voice.js';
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
  /** The user said yes to `last_voice`. */
  confirmLastVoice?: unknown;
}

/* What the link makes of her row, with `takeFromLink` yet to be saved. No cast is written; `undo`
   removes the voice files it copied. */
async function linkedRow(p: {
  sourceRows: Row[];
  sourceCharacterId: string;
  language: string;
  targetRows: Row[];
  targetBookId: string;
  targetCharacterId: string;
  targetTitle: string;
}): Promise<{ prepared: Prepared; voiced: Row }> {
  const source = p.sourceRows.find((c) => c.id === p.sourceCharacterId)!;
  const target = p.targetRows.find((c) => c.id === p.targetCharacterId)!;
  const link = source.matchedFrom;
  const from = { bookId: p.targetBookId, characterId: p.targetCharacterId };
  const uuid = (asLinkTarget(target, p.targetRows) as Row).voiceUuid;
  const declined = (source as Row & { declinedVoiceUuids?: string[] }).declinedVoiceUuids ?? [];
  const prepared = await prepareLink({
    rows: p.sourceRows,
    characterId: p.sourceCharacterId,
    language: p.language,
    linked: link?.bookId ? await rowIn(link.bookId, link.characterId ?? source.id) : undefined,
    target: { ...from, rows: p.targetRows },
    byHand: true,
    declined:
      !!source.declinedVoiceFrom?.includes(p.targetBookId) || (!!uuid && declined.includes(uuid)),
  });
  const taken = takeFromLink(prepared.row, prepared.voice, from, prepared.context);
  const voiced = {
    ...withLinkId(prepared.row, taken, prepared.voiceId),
    matchedFrom: { ...from, bookTitle: p.targetTitle, confidence: 1, byHand: true },
  } as Row;
  return { prepared, voiced };
}

/* Plan 317 part 5: does this link leave a designed voice with no character on it? */
function linkQuestion(look: Look, source: Row, prepared: Prepared, voiced: Row) {
  const before = designedFile(source);
  const after = designedFile(voiced);
  /* A copy of a voice is that voice. */
  const copies = new Map(prepared.copies);
  const leaves = !!before && before !== ((after && copies.get(after)) ?? after);
  const qwen = prepared.voice.overrideTtsVoices?.qwen;
  return askLastVoice([
    {
      look,
      leaves,
      followers: !hasAnyVoice(prepared.voice)
        ? 'clear'
        : /* When she keeps a voice of her own, nothing new reaches her followers. */
          { qwen: !!qwen && (leaves || !before), designed: !!qwen && !qwen.libraryUuid },
    },
  ]);
}

castLinkPriorRouter.post('/:bookId/cast/link-prior', async (req: Request, res: Response) => {
  try {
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

    /* Plan 317 part 3 -- her followers are looked up, and marked, while she is still on her old
       voice; they move after her own write, with every lock released. */
    let followers: Followers | undefined;
    let look: Look | undefined;
    const confirmed = body.confirmLastVoice === true;
    if (await canLink(sourceBookId, sourceCharacterId, targetBookId, targetCharacterId)) {
      try {
        look = await lookUpFollowers({ bookId: sourceBookId, characterId: sourceCharacterId });
        if (!confirmed) {
          /* Asked before anything is written, the marks included. */
          const question = await previewQuestion(look, targetBookId, targetCharacterId);
          if (question) return res.status(409).json(lastVoiceBody(question));
        }
        followers = await prepareFollowers(look);
      } catch (e) {
        if (e instanceof LinkVoiceUnreadableError) {
          return res.status(503).json({ error: LINK_VOICE_UNREADABLE });
        }
        /* #5426 — a library folder it cannot list hides books that may hold the voice: a retryable 409, nothing written. */
        if (refuseIfScanBlind(e, res)) return;
        /* Gone since the check above: the locked step says which. */
        if (!(e instanceof CharacterGoneError)) throw e;
      }
      const theirs = new Set((followers?.followers ?? []).map((f) => f.bookId));
      theirs.delete(sourceBookId);
      if (theirs.size && (await refuseUnreadRepairedBooks([...theirs], req, res))) return;
    }

    /* What the locked step leaves for after the locks; unset when it refused. */
    let saved: { locked: boolean; cleared: boolean; body: Record<string, unknown> } | undefined;

    /* #3711 -- both books' book-op (sorted, so the opposite-role call cannot AB/BA),
       then both cast locks; the handles are resolved UNDER the locks, so a rename
       of either book queued behind this call lands after it. */
    const outcome = await withBookOps([sourceBookId, targetBookId], async (books) => {
      /* Refused while her book is analysed, like the other cast changes; asked under the book-op. */
      const busy = castIdentityBusyRefusal(sourceBookId);
      if (busy) return res.status(409).json(busy);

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

      /* Plan 317 -- a locked row is not linked: it keeps its voice and gets no `matchedFrom`. */
      const locked = source.voiceState === 'locked';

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

      const sourceUuid = source.voiceUuid ?? undefined;

      /* Plan 317 -- the voice: what came through her old link becomes the new character's, what she
         chose stays. */
      let prepared: Prepared | undefined;
      let voiced: Row | undefined;
      /* Her row as a render gave it before the link. */
      let had: Row | undefined;
      if (!locked) {
        try {
          ({ prepared, voiced } = await linkedRow({
            sourceRows: sourceCast.characters as Row[],
            sourceCharacterId,
            language: bookStateLanguage(sourceLocated.state),
            targetRows: targetCast.characters as Row[],
            targetBookId,
            targetCharacterId,
            targetTitle: targetLocated.state.title,
          }));
          had = await rendered(source as Row);
        } catch (e) {
          if (e instanceof LinkVoiceUnreadableError) return res.status(503).json({ error: LINK_VOICE_UNREADABLE });
          throw e;
        }
        /* Decided again on the rows read under the locks, before the first write of a cast. */
        if (!confirmed) {
          try {
            const fresh = await lookUpFollowers({
              bookId: sourceBookId,
              characterId: sourceCharacterId,
            });
            const question = await linkQuestion(fresh, source as Row, prepared, voiced);
            if (question) throw new LastVoiceError(question);
          } catch (e) {
            await prepared.undo();
            if (e instanceof LastVoiceError) return res.status(409).json(lastVoiceBody(e.question));
            throw e;
          }
        }
      }
      const landed = (voiced ?? source) as PersistedCharacter;
      /* The rows of her book that moved with her on a "Don't reuse" go back only when she takes his
         voice. */
      const movesOthers =
        !!voiced && declineCleared && !!sourceUuid && landed.voiceUuid !== sourceUuid && lentOf(voiced).slots.includes('qwen');
      const qwenSlot = landed.overrideTtsVoices?.qwen;
      const adoptVoice = <C extends PersistedCharacter>(c: C): C => {
        const next: C = { ...c };
        if (landed.voiceUuid) next.voiceUuid = landed.voiceUuid;
        else delete next.voiceUuid;
        const { qwen: _dropped, ...otherSlots } = c.overrideTtsVoices ?? {};
        void _dropped;
        next.overrideTtsVoices = qwenSlot ? { ...otherSlots, qwen: qwenSlot } : otherSlots;
        return next;
      };
      /* Review pass 1 — the same-book rows on the row's own voice and link id (the
         rows a decline moved with it, `movedSameBook`) move back with it. */
      const sourceLinkId = source.voiceId ?? source.id;
      const movedCharacterIds = movesOthers
        ? sourceCast.characters
            .filter((c) => c.id !== sourceCharacterId && c.voiceUuid === sourceUuid && (c.voiceId ?? c.id) === sourceLinkId)
            .map((c) => c.id)
        : [];
      const mergedSource: PersistedCharacter = {
        ...landed,
        ...(declineCleared
          ? {
              declinedVoiceFrom: remainingDeclined.length ? remainingDeclined : undefined,
              declinedVoiceUuids: remainingUuids.length ? remainingUuids : undefined,
            }
          : {}),
        evidence: mergedEvidence,
        attributes: mergedAttributes,
        description: mergedDescription,
        tone: mergedTone,
        gender: mergedGender,
        ageRange: mergedAgeRange,
      };
      /* The target's aliases are put back when her own write fails. */
      let aliasesWritten = false;
      const putBack = async () => {
        if (aliasesWritten) {
          await writeJsonAtomic(castJsonPath(targetLocated.bookDir), targetCast).catch((err) =>
            console.error('[cast-link-prior] could not roll a cast back', err),
          );
        }
        await prepared?.undo();
      };
      if (aliasesChanged) {
        const mergedTarget: CharacterOutput = { ...targetRow, aliases: nextAliases };
        const nextTargetCharacters = targetCast.characters.map((c) =>
          c.id === targetCharacterId ? mergedTarget : c,
        );
        try {
          await writeJsonAtomic(castJsonPath(targetLocated.bookDir), {
            characters: nextTargetCharacters,
          });
        } catch (e) {
          await putBack();
          throw e;
        }
        aliasesWritten = true;
      }

      /* Compared as it reads back, so that the same request again writes nothing. */
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(mergedSource)), source)) {
        const movedSet = new Set(movedCharacterIds);
        const nextSourceCharacters = sourceCast.characters.map((c) =>
          c.id === sourceCharacterId ? mergedSource : movedSet.has(c.id) ? adoptVoice(c) : c,
        );
        try {
          await writeJsonAtomic(castJsonPath(sourceLocated.bookDir), {
            characters: nextSourceCharacters,
          });
        } catch (e) {
          await putBack();
          throw e;
        }
        if (had && qwenVariantBaseKey(had) !== qwenVariantBaseKey(mergedSource)) {
          await dropPreviews(
            [had],
            [sourceCharacterId, ...movedCharacterIds].map((characterId) => ({
              bookId: sourceBookId,
              characterId,
            })),
          );
        }
      }

      const voiceId = locked ? source.voiceId : prepared!.voiceId;

      console.log(
        `[cast-link-prior] ${sourceBookId}/${sourceCharacterId} → ${targetBookId}/${targetCharacterId}` +
          (aliasesChanged ? ' (alias added)' : ' (no-op: alias already present)') +
          (locked ? ' (locked: not linked)' : ` (voiceId → ${voiceId})`) +
          (profileChanged ? ' (merged profile)' : ''),
      );

      saved = {
        locked,
        /* A link to a character without a voice is a clear by the user. */
        cleared: !!prepared && !hasAnyVoice(prepared.voice),
        body: {
        matchedFrom: {
          bookId: targetBookId,
          characterId: targetCharacterId,
          bookTitle: targetLocated.state.title,
          confidence: 1,
          /* Absent on a locked row: no link was saved, and the page records none. */
          ...(locked ? {} : { byHand: true }),
        },
        /* The voice id the row KEEPS: a locked source keeps its own. */
        voiceId,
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
        },
      };
      });
    });
    if (outcome === BOOK_GONE) {
      /* Which side vanished only matters for the sentence; peekBook is read-only. */
      const source = await peekBook(sourceBookId);
      return res.status(404).json({
        error: source ? `Target book "${targetBookId}" not found.` : `Source book "${sourceBookId}" not found.`,
      });
    }
    if (!saved) return outcome;

    let answer: FollowAnswer = { moved: [], kept: [], failed: [] };
    if (followers && !saved.locked) {
      /* Her link is saved, so nothing from here on makes the request an error. */
      try {
        answer = await followChange({
          bookId: sourceBookId,
          characterId: sourceCharacterId,
          followers,
          ...(saved.cleared ? { cleared: true as const } : {}),
        });
      } catch (e) {
        console.error('[cast-link-prior] the followers could not be moved', e);
        answer.failed = followers.followers.map(({ shown: _shown, ...named }) => ({
          ...named,
          canRetry: false,
        }));
      }
    }
    const source = await peekBook(sourceBookId);
    return res.json({
      ...saved.body,
      /* What every character of her book has now, followers of hers in it included. */
      castVoices: source ? await castVoicesAfterWrite(source.bookDir) : [],
      followers: answer,
    });
  } catch (e) {
    console.error('[cast-link-prior] failed', e);
    return res.status(500).json({
      error: requestFailureMessageFs(
        e,
        e instanceof RetryableForkError ? e.message : "The link wasn't saved. Try again.",
      ),
    });
  }
});

/* The question, from a trial of the link that is taken back. Lock-free; the locked step decides
   again. */
async function previewQuestion(look: Look, targetBookId: string, targetCharacterId: string) {
  const [from, to] = await Promise.all([peekBook(look.bookId), peekBook(targetBookId)]);
  if (!from || !to) return undefined;
  const targetRows = (await readJson<CastFile>(castJsonPath(to.bookDir)))?.characters as Row[];
  const { prepared, voiced } = await linkedRow({
    sourceRows: look.rows as Row[],
    sourceCharacterId: look.characterId,
    language: bookStateLanguage(from.state),
    targetRows,
    targetBookId,
    targetCharacterId,
    targetTitle: to.state.title,
  });
  try {
    return await linkQuestion(look, look.x as Row, prepared, voiced);
  } finally {
    await prepared.undo();
  }
}

/* Whether the locked step will link her, asked before her followers are looked up: a request it
   refuses, or a locked row, writes nothing to anybody. Lock-free; the locked step decides again. */
async function canLink(
  sourceBookId: string,
  sourceCharacterId: string,
  targetBookId: string,
  targetCharacterId: string,
): Promise<boolean> {
  if (castIdentityBusyRefusal(sourceBookId)) return false;
  const [from, to] = await Promise.all([peekBook(sourceBookId), peekBook(targetBookId)]);
  if (!from || !to) return false;
  if (from.state.author !== to.state.author || from.state.series !== to.state.series) return false;
  if (from.state.isStandalone === true || to.state.isStandalone === true) return false;
  const row = async (dir: string, id: string) =>
    (await readJson<CastFile>(castJsonPath(dir)))?.characters?.find((c) => c.id === id);
  const source = await row(from.bookDir, sourceCharacterId);
  if (!source || (source as Row).voiceState === 'locked') return false;
  return !!(await row(to.bookDir, targetCharacterId));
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
