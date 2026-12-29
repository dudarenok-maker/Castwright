/* POST /api/books/:bookId/cast/:characterId/voice-override-linked

   The keystone of the plan-122 durable rebaseline fix. The "Rebaseline the
   series" modal collapses recurring characters by name/alias even when the
   books never shared a `voiceId` (see `src/lib/merge-series-cast.ts`). A plain
   series-scoped override (`PUT /api/voices/:voiceId/override`) propagates only
   to books whose `voiceId ?? id` already matches — so approving such a
   collapsed row would silently skip the books on a divergent key.

   This route closes that gap: given a source (book, character), it rediscovers
   the SAME name/alias group the modal collapsed (mirroring
   `cast-series-patch.ts`'s `tokensFor`/`intersects` rule, which itself mirrors
   `series-prior-dedup.ts`), then for every member across the series it (a)
   unifies `voiceId` to one canonical key and (b) writes the voice override
   (`overrideTtsVoices[engine] = { name }`, `ttsEngine = engine`) — identical
   field writes to `applyOverrideToCastFiles`. After this, the group shares a
   key, so future plain series writes reach all of them too.

   Targets = across the source book + every confirmed series-mate, the rows that are the same
   person as the source (`samePerson`, plan 317 part 4: name or alias, link chain, or the same
   link id where that means one person) and are not kept apart by a "Don't reuse". An equal
   link id alone is not enough (#6597). A link id is `voiceId ?? id`, except for a row that only
   borrowed its link (#6243), whose link id is its own; such a row loses the link when this route
   writes it. A pair marked `notLinkedTo` never matches. Fold buckets
   (`unknown-male`/`unknown-female`/`narrator`) never match by name.

   The key is the source's link id. When a row outside the group has that link id, the key is
   the own id of the topmost character of the source's link chain instead (`seriesGroupKey`).

   Body: { override: { engine, name } | null }  (null clears the engine map).
   Response: { canonicalVoiceId, updated: [{bookId,bookTitle,characterId,saved}],
   failed: [{bookId,bookTitle,error,reason?}], unreadableBooks: [title] }. 207 when `failed` or
   `unreadableBooks` (#6601: books that are, or may be, in the series and cannot be read) has an
   entry, else 200.
   A series whose matched mate is a repaired book (#3713) is refused whole (409 book_repaired_reload) on a
   request without the current repair epoch, before the source is written. */

import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { BOOK_GONE, withBookOp } from '../workspace/book-op-lock.js';
import { castJsonPath } from '../workspace/paths.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { withCastLock } from '../workspace/cast-lock.js';
import { itemFailureReason, requestFailureMessageFs } from '../workspace/file-lock.js';
import { refuseUnreadRepairedBooks } from '../workspace/repaired-book-gate.js';
import {
  declinerUuidsOf,
  inGroup,
  seriesGroupKey,
  sourceChain,
  type ChainRow,
} from '../workspace/series-voice-group.js';
import { RetryableForkError, voiceFileRenderedOutside } from '../workspace/voice-uuid-fork.js';
import {
  mintVoiceCopy,
  notePreviewRowMoved,
  VARIANT_EMOTIONS,
  VoiceFilesMissingError,
  type VoiceCopy,
} from './qwen-voice.js';
import { existsSync } from 'node:fs';
import { nanoid } from 'nanoid';
import { qwenVoicePtPath } from '../workspace/paths.js';
import { isCloneEntry, isLibraryVoiceUuid, readEntry } from '../workspace/voice-library.js';
import {
  forgetSeparatedVoice,
  isDeclineSeparatedVoiceSync,
  markDeclineSeparatedVoice,
  recordSeparatedVoice,
  UNNAMED_OWN_STAMP,
} from '../workspace/separated-voices.js';
import { readCopiedFrom } from '../workspace/variant-base-rev.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import {
  asRejoining,
  borrowsVoiceLink,
  hasSlot,
  voiceFileGone,
  voiceLinkId,
  withoutVoiceLink,
} from '../workspace/borrowed-voice-link.js';
import { scanSeriesFullCharactersForBookId } from '../workspace/series-full-cast-scan.js';
import type { CharacterOutput } from '../handoff/schemas.js';
import {
  characterHasClonedSlot,
  isCloneEngine,
  manifestSlotFor,
  cloneStorageKey,
  libraryVoiceForEngine,
} from '../tts/clone-engines.js';

export const voiceOverrideLinkedRouter = Router();

type Engine = 'coqui' | 'gemini' | 'piper' | 'kokoro' | 'qwen';

/* cast.json carries fields the analyzer schema doesn't declare — widen here so
   the round-trip read/write preserves them. libraryUuid/provenance are the
   fields fs-38 Wave 3c Task 4 fixes this route to stop dropping — a slot
   carrying `provenance: 'cloned'` identifies a consented clone, never a
   catalog/designed voice safe to silently replace. */
type PersistedCharacter = CharacterOutput & {
  voiceId?: string;
  /** srv-43 — immutable per-voice identity (nanoid) minted at design time. */
  voiceUuid?: string;
  /* A full link names a book; the analyzer schema declares only the title and confidence. */
  matchedFrom?: { bookId?: string } | null;
  overrideTtsVoices?: Partial<
    Record<Engine, { name: string; libraryUuid?: string; provenance?: 'designed' | 'cloned' | 'imported' }>
  >;
  overrideTtsVoice?: { engine: string; name?: string } | null; // legacy singular field — dropped on write
  ttsEngine?: Engine | null;
  notLinkedTo?: Array<{ bookId: string; characterId: string }>;
  /** #3992 "Don't reuse" marker (store/declined-voice.ts). */
  declinedVoiceFrom?: string[];
};
interface CastFile {
  characters: PersistedCharacter[];
}

/* The consented-clone refusal in applyToBookLocked: the 207 failed entry carries
   reason: 'clone_protected' so the client need not match the sentence (#4104). */
class CloneProtectedError extends Error {}

/* Does a targeted row still belong to the group? The route's whole group decision (inGroup:
   the "Don't reuse" rules, the shared key, the name/alias match and `notLinkedTo`), re-run on
   the row as read inside its book's cast lock, among that read's rows. */
type KeepRow = (c: PersistedCharacter, rows: PersistedCharacter[]) => boolean;

/* #6585 -- the source's file is also somebody else's, so the written rows leave it: `copy` is
   the voice they take instead (none when there is nothing to copy it for). */
interface LeftVoice {
  fromKey: string;
  fromUuid?: string;
  copy?: VoiceCopy;
}

function parseOverride(value: unknown): { engine: Engine; name: string } | null | 'invalid' {
  if (value === null) return null;
  if (typeof value !== 'object') return 'invalid';
  const v = value as { engine?: unknown; name?: unknown };
  if (typeof v.engine !== 'string' || typeof v.name !== 'string') return 'invalid';
  if (!['coqui', 'gemini', 'piper', 'kokoro', 'qwen'].includes(v.engine)) return 'invalid';
  if (v.name.trim().length === 0) return 'invalid';
  return { engine: v.engine as Engine, name: v.name.trim() };
}

voiceOverrideLinkedRouter.post(
  '/:bookId/cast/:characterId/voice-override-linked',
  async (req: Request, res: Response) => {
    const { bookId, characterId } = req.params;
    if (!bookId || !characterId) {
      return res.status(400).json({ error: 'bookId and characterId are required.' });
    }
    const override = parseOverride((req.body ?? {}).override);
    if (override === 'invalid') {
      return res
        .status(400)
        .json({ error: 'Body must include `override: { engine, name }` or `override: null`.' });
    }

    const updated: Array<{ bookId: string; bookTitle: string; characterId: string; saved: SavedRow }> = [];
    const failed: Array<{ bookId: string; bookTitle: string; error: string; reason?: 'clone_protected' }> = [];
    const writeBook = async (
      bookDir: string,
      w: { bookId: string; bookTitle: string; ids: string[] },
      canonicalVoiceId: string,
      canonicalVoiceUuid: string | undefined,
      keep: KeepRow,
      name: string | undefined,
      left: LeftVoice | undefined,
    ): Promise<void> => {
      try {
        const wrote = await applyToBook(
          bookDir,
          w.ids,
          canonicalVoiceId,
          canonicalVoiceUuid,
          override && name ? { ...override, name } : override,
          keep,
          left,
        );
        for (const { id, saved } of wrote) {
          /* As after a design that moves a row: Keep still takes a preview waiting on the old key. */
          if (left?.copy) await notePreviewRowMoved(left.fromKey, left.copy.key, w.bookId, id);
          updated.push({ bookId: w.bookId, bookTitle: w.bookTitle, characterId: id, saved });
        }
      } catch (err) {
        /* #2292 (owner decision) — `applyToBook` writes inside that book's
           cast lock, so contention on one series-mate lands here. Per-book
           `failed` entry as before (the other books' writes stand), with a
           reason that names contention rather than that book's cast. */
        failed.push({
          bookId: w.bookId,
          bookTitle: w.bookTitle,
          error: itemFailureReason(
            err,
            requestFailureMessageFs(err, err instanceof Error ? err.message : String(err)),
          ),
          ...(err instanceof CloneProtectedError ? { reason: 'clone_protected' as const } : {}),
        });
      }
    };

    /* #3711 -- one book-op per book, never nested: the source's span resolves it,
       reads its row, discovers the group and writes the source; each series-mate
       is then resolved AND written inside its OWN step (never a resolve in the
       loop body), so a rename of any one book lands before or after its write. */
    const sourceStep = await withBookOp(bookId, async (sourceLocated) => {
      let sourceCast: CastFile | null;
      try {
        sourceCast = await readJson<CastFile>(castJsonPath(sourceLocated.bookDir));
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        console.warn(`[voice-override-linked] unreadable source cast: ${sourceLocated.bookDir}`, err);
        return res.status(409).json({
          error: `The cast of "${sourceLocated.state.title}" could not be read, so nothing was changed. Restore that book from a backup or parse it again, then try once more.`,
        });
      }
      if (!sourceCast?.characters?.length) {
        return res
          .status(409)
          .json({ error: 'Source book has no cast on disk yet — run analysis first.' });
      }
      const source = sourceCast.characters.find((c) => c.id === characterId);
      if (!source) {
        return res
          .status(404)
          .json({ error: `Character "${characterId}" not found in book "${bookId}".` });
      }

      /* #6243 -- a borrowing source is written under its own id, and with no slot of its own its
         uuid may be the lender's, so it is not spread. */
      const sourceLinkId = voiceLinkId(asRejoining(source), sourceCast.characters);
      const canonicalVoiceUuid =
        borrowsVoiceLink(asRejoining(source), sourceCast.characters) && !hasSlot(source)
          ? undefined
          : source.voiceUuid;
      /* Series-mates (confirmed, same author+series, source book excluded). */
      const { records: siblings, unreadable } = await scanSeriesFullCharactersForBookId(bookId);
      const unreadableBooks = [...new Set(unreadable.map((b) => b.bookTitle))].sort();

      /* The group decision (series-voice-group.ts). The decliner uuids and the link chains are
         read once, here, before the walk over the books. */
      const chain = await sourceChain({
        row: source as ChainRow,
        bookId,
        bookDir: sourceLocated.bookDir,
        rows: sourceCast.characters as ChainRow[],
      });
      const groupSource = {
        row: source,
        bookId,
        linkId: sourceLinkId,
        leadsTo: (from: PersistedCharacter, toBookId: string, toId: string) =>
          chain.leadsTo(from as ChainRow, toBookId, toId),
        linkIdOf: (row: PersistedCharacter, rows: PersistedCharacter[]) => voiceLinkId(asRejoining(row), rows),
        declinerUuids: declinerUuidsOf([
          ...sourceCast.characters,
          ...siblings.map((r) => r.character as PersistedCharacter),
        ]),
      };

      /* #6597 -- the key the group gets, chosen from the same read the group is made from. */
      const canonicalVoiceId = seriesGroupKey<PersistedCharacter>(chain.top.row, {
        linkId: sourceLinkId,
        books: chain.seriesBooks,
        linkIdOf: groupSource.linkIdOf,
        isMember: (c, inBookId, rows) => inGroup(groupSource, c, inBookId, rows),
      });

      /* PR #4109 review passes 4 (🟠2) and 5 (🟠1) -- the scan above is lock-free, and a decline
         or a "Not the same character" locks only its own books, so either can land between the scan
         and a series-mate's write. CLAUDE.md's cast.json rule 2: the decision goes inside the lock,
         so each book's write re-runs the whole of inGroup on its in-lock row (a decline's record is
         read fresh, and the not-linked-to route writes the pair to both sides, so the candidate's
         own edge is enough) and skips a row that no longer belongs. */
      const stillInGroup =
        (candBookId: string): KeepRow =>
        (cand, rows) =>
          inGroup(groupSource, cand, candBookId, rows);

      /* Source book: the source char + any in-group sibling rows in the same book. */
      const sourceIds = sourceCast.characters
        .filter((c) => inGroup(groupSource, c, bookId, sourceCast.characters))
        .map((c) => c.id);
      if (!sourceIds.includes(source.id)) sourceIds.push(source.id);

      const byBook = new Map<string, { bookTitle: string; ids: string[] }>();
      /* #6243 -- whether a row borrowed its link is decided among its own book's rows. */
      const bookRows = new Map<string, PersistedCharacter[]>();
      for (const rec of siblings) {
        const rows = bookRows.get(rec.bookId) ?? [];
        rows.push(rec.character as PersistedCharacter);
        bookRows.set(rec.bookId, rows);
      }
      for (const rec of siblings) {
        const cand = rec.character as PersistedCharacter;
        if (!inGroup(groupSource, cand, rec.bookId, bookRows.get(rec.bookId) ?? [])) continue;
        const entry = byBook.get(rec.bookId) ?? { bookTitle: rec.bookTitle, ids: [] };
        if (!entry.ids.includes(cand.id)) entry.ids.push(cand.id);
        byBook.set(rec.bookId, entry);
      }

      /* #3713 -- a matched mate that is a repaired book, on a request without the current epoch: refuse
         the whole fan-out before the source (or any mate) is written. */
      if (await refuseUnreadRepairedBooks([...byBook.keys()], req, res)) return res;

      /* #6585 -- the rows this write leaves on one voice must not leave it on a uuid somebody
         else holds too, or the next design of one overwrites the other's. Then they take
         another. A row with no uuid whose link id changes needs one too, to keep its voice. A
         clone is refused below. */
      let uuid = canonicalVoiceUuid;
      let name = override?.name;
      let left: LeftVoice | undefined;
      const slot = source.overrideTtsVoices?.qwen;
      const moves =
        hasSlot(source) && !source.voiceUuid && !slot?.libraryUuid && canonicalVoiceId !== (source.voiceId ?? source.id);
      if ((canonicalVoiceUuid || moves) && !characterHasClonedSlot(source)) {
        try {
          const writes = new Map([...byBook].map(([id, b]) => [id, b.ids]));
          writes.set(bookId, sourceIds);
          const fromKey = qwenStorageKey(source, source.id);
          /* #6601 -- a proposal a later design moved the row off, before it failed: the row's own
             key holds that voice now. */
          const asked = name?.toLowerCase();
          if ((await readCopiedFrom(fromKey)).some((k) => k.toLowerCase() === asked)) name = fromKey;
          if (moves || (await voiceFileRenderedOutside(sourceLocated.bookDir, sourceCast.characters, source, writes))) {
            /* A clear leaves them no voice, so there is nothing to take. A request that names
               the voice plays it, on a row with a slot or without. */
            const sent = name?.toLowerCase();
            /* A new design goes under the row's own key, beside a My voice its slot plays. */
            const ownFile = sent === fromKey.toLowerCase() && fromKey !== `qwen-${slot?.libraryUuid}`;
            const named = !!override && [fromKey, slot?.name].some((n) => n?.toLowerCase() === sent);
            const played =
              named ||
              sourceCast.characters.some((c) => sourceIds.includes(c.id) && hasSlot(c)) ||
              [...byBook].some(([id, b]) => bookRows.get(id)?.some((c) => b.ids.includes(c.id) && hasSlot(c)));
            const copy = override ? await voiceToLeaveWith(source, fromKey, played, ownFile) : undefined;
            /* A "Don't reuse" voice stays one on the uuid it moves to. */
            const from = source.voiceUuid;
            if (copy && from && isDeclineSeparatedVoiceSync(from, groupSource.declinerUuids.has(from))) {
              await markDeclineSeparatedVoice(copy.voiceUuid);
            }
            left = { fromKey, fromUuid: source.voiceUuid, copy };
            uuid = copy?.voiceUuid;
            if (copy && named && (ownFile || !slot?.libraryUuid)) {
              name = copy.key;
            }
          }
        } catch (err) {
          const error = `"${source.name ?? source.id}" shares a voice that could not be copied, so nothing was changed. ${requestFailureMessageFs(
            err,
            err instanceof Error ? err.message : String(err),
          )}`;
          for (const [id, title] of [
            [bookId, sourceLocated.state.title],
            ...[...byBook].filter(([id]) => id !== bookId).map(([id, b]) => [id, b.bookTitle]),
          ]) {
            failed.push({ bookId: id, bookTitle: title, error: itemFailureReason(err, error) });
          }
          return res.status(207).json({ canonicalVoiceId, updated, failed, unreadableBooks });
        }
      }

      await writeBook(
        sourceLocated.bookDir,
        { bookId, bookTitle: sourceLocated.state.title, ids: sourceIds },
        canonicalVoiceId,
        uuid,
        stillInGroup(bookId),
        name,
        left,
      );
      return {
        canonicalVoiceId,
        canonicalVoiceUuid: uuid,
        name,
        left,
        stillInGroup,
        byBook,
        unreadableBooks,
        series: { author: sourceLocated.state.author, series: sourceLocated.state.series },
      };
    }).catch((err) => {
      /* #6601 -- the source could not be read or locked; the window shows this sentence. */
      console.error(`[voice-override-linked] source=${bookId}/${characterId} failed`, err);
      return res.status(500).json({ error: requestFailureMessageFs(err, 'The voice could not be saved.') });
    });
    if (sourceStep === BOOK_GONE) return res.status(404).json({ error: `Book "${bookId}" not found.` });
    if (!('byBook' in sourceStep)) return sourceStep;
    const { canonicalVoiceId, canonicalVoiceUuid, name, left, stillInGroup, byBook, series, unreadableBooks } = sourceStep;

    for (const [siblingBookId, { bookTitle, ids }] of byBook) {
      try {
      await withBookOp(siblingBookId, async (sibling) => {
        /* Re-apply the scope on the FRESH state: a book renamed out of the
           series since the scan is skipped. (BOOK_GONE is skipped, as before.) */
        if (
          sibling.state.isStandalone === true ||
          sibling.state.author !== series.author ||
          sibling.state.series !== series.series
        ) {
          return;
        }
        await writeBook(
          sibling.bookDir,
          { bookId: siblingBookId, bookTitle, ids },
          canonicalVoiceId,
          canonicalVoiceUuid,
          stillInGroup(siblingBookId),
          name,
          left,
        );
      });
      } catch (err) {
        /* book-op acquisition timeout (curated): a per-book `failed` entry too. */
        failed.push({
          bookId: siblingBookId,
          bookTitle,
          error: itemFailureReason(
            err,
            requestFailureMessageFs(err, err instanceof Error ? err.message : String(err)),
          ),
        });
      }
    }

    if (updated.length === 0) await left?.copy?.undo();

    console.log(
      `[voice-override-linked] source=${bookId}/${characterId} voiceId=${canonicalVoiceId} ` +
        `updated=${updated.length} failed=${failed.length}`,
    );

    const incomplete = failed.length > 0 || unreadableBooks.length > 0;
    return res.status(incomplete ? 207 : 200).json({ canonicalVoiceId, updated, failed, unreadableBooks });
  },
);

/* What a write left on a row, for the page that mirrors it. */
interface SavedRow {
  voiceUuid?: string;
  qwen?: NonNullable<PersistedCharacter['overrideTtsVoices']>['qwen'];
}

/* #6585 -- the voice the written rows take when `row`'s is somebody else's too: a copy of its
   file, or a new uuid with no file when it has none to copy (a My voice plays the library's
   file, unless the request names the row's `ownFile`; a voice whose file is gone). A clone is
   never copied, and a voice that cannot be read is not one that is gone, unless no written row
   plays one (`played`). */
async function voiceToLeaveWith(
  row: PersistedCharacter,
  key: string,
  played: boolean,
  ownFile: boolean,
): Promise<VoiceCopy> {
  if (ownFile || !row.overrideTtsVoices?.qwen?.libraryUuid) {
    if (isLibraryVoiceUuid(row.voiceUuid)) {
      const entry = await readEntry(row.voiceUuid!);
      if (!entry || isCloneEntry(entry)) {
        throw new RetryableForkError('It is a My voices file that cannot be copied. Assign the character a voice again.');
      }
    }
    try {
      return await mintVoiceCopy(key, true, true);
    } catch (e) {
      if (!(e instanceof VoiceFilesMissingError)) throw e;
      /* Only a file that is gone: not a voices folder that is away, nor an emotion left alone. */
      const emotionLeft = VARIANT_EMOTIONS.some((emotion) => existsSync(qwenVoicePtPath(`${key}__${emotion}`)));
      if (emotionLeft || (played && !(await voiceFileGone(key)))) {
        throw new RetryableForkError('Its voice file could not be read. Check that the voices folder is there.');
      }
    }
  }
  const voiceUuid = nanoid();
  await recordSeparatedVoice(voiceUuid, UNNAMED_OWN_STAMP);
  return { voiceUuid, key: `qwen-${voiceUuid}`, emotions: [], undo: () => forgetSeparatedVoice(voiceUuid) };
}

/* #6585 -- `qwen`, with each name under the key left behind on the copy's. A variant the copy
   does not carry goes. */
export function onCopy(qwen: NonNullable<SavedRow['qwen']>, { fromKey, copy }: Pick<LeftVoice, 'fromKey' | 'copy'>): NonNullable<SavedRow['qwen']> {
  const slot = { ...qwen } as NonNullable<SavedRow['qwen']> & { variants?: Record<string, { name: string }> };
  if (slot.name === fromKey) slot.name = copy!.key;
  const variants = Object.entries(slot.variants ?? {}).flatMap(([emotion, v]) => {
    if (!v.name.startsWith(`${fromKey}__`)) return [[emotion, v] as const];
    return copy!.emotions.includes(emotion) ? [[emotion, { ...v, name: `${copy!.key}__${emotion}` }] as const] : [];
  });
  if (variants.length) slot.variants = Object.fromEntries(variants);
  else delete slot.variants;
  return slot;
}

/* Set voiceId + the voice override on the given character ids in ONE book.
   Returns the ids actually written (present in that book's cast).

   fs-38 Wave 3c Task 4 — a series rebaseline is a designed-voice operation;
   silently repointing or clearing a CONSENTED CLONE is never correct (on
   qwen, dropping a cloned slot's libraryUuid makes the resolver fall back to
   the character's own voiceUuid — which this same write also unifies to the
   canonical one — so a completely different person's voice renders, with no
   error). Refuse the whole book's write, before touching anything, if any
   targeted character's slot would be removed (clear) or replaced (set) while
   carrying `provenance: 'cloned'`. A designed/imported slot rebaselines
   exactly as before.

   fs-38 Wave 3c, Task 20 fix round 1 (MINOR-1) — exported (was module-
   private) so `synthesise-chapter-cloned-resolver.test.ts`'s Task-4 mutator
   test can drive the REAL guard here directly (a temp bookDir with its own
   cast.json is enough — this function has no other dependency on the route's
   express req/res or the series-discovery scan above it), rather than
   re-stating `characterHasClonedSlot`/`hasClonedProvenance` next to a
   fixture built one line earlier — a tautology that stays green even if this
   function's guard collapsed onto the uuid-validating `clonedSlotForEngine`.

   fs-38 Wave 3c, Task 10a (consent-defect fix) — a SECOND, narrower guard
   below closes a gap the CRITICAL-2 guard above doesn't cover: `name` is a
   client string with no format validation (parseOverride only checks
   non-empty), and for a clone-capable engine a name shaped like THIS
   engine's OWN manifest-slot storage-key prefix (`manifestSlotFor(engine) +
   '-'`, e.g. 'xtts-' or 'qwen-') is not just a display label — per
   voice-mapping.ts's `pickVoiceForEngine`, once a target character's slot
   has no validated library uuid of its own, that raw name IS the literal
   storage key the sidecar loads a .pt/latents file from. A character whose
   slot is absent, or has a bare `libraryUuid` with no `provenance`, or
   `provenance:'designed'`/`'cloned'` with no usable `libraryUuid` (legacy
   drift), is unguarded by the CRITICAL-2 check above (which only fires on
   `provenance:'cloned'` WITH a validated uuid to compare) — so nothing
   stopped a planted `xtts-<someone-else's-uuid>` from reaching the sidecar
   and rendering that other person's real consented clone.

   Case fold, deliberately: the prefix test and both allow-arms below compare
   lower-cased strings. The sidecar builds `f"{safe}.pt"` and does
   `os.path.isfile` on it, and NTFS/APFS are case-insensitive — so
   `XTTS-<uuid>` on disk IS `xtts-<uuid>.pt`. A case-SENSITIVE `startsWith`
   check here would let `{engine:'coqui', name:'XTTS-<victimUuid>'}` sail
   past undetected (it doesn't start with lower-case 'xtts-') while still
   resolving to the victim's real artifact at render time — reintroducing
   the exact consent breach this guard exists to close, just one shift-key
   away. */
export async function applyToBook(
  bookDir: string,
  ids: string[],
  canonicalVoiceId: string,
  canonicalVoiceUuid: string | undefined,
  override: { engine: Engine; name: string } | null,
  keep?: KeepRow,
  left?: LeftVoice,
): Promise<Array<{ id: string; saved: SavedRow }>> {
  /* #1981 — the read is inside the lock; every guard/throw below (cloned-slot
     refusal, the reserved-prefix consent check) is a decision derived from
     THIS in-lock read of the target book. I3 — `canonicalVoiceId` /
     `canonicalVoiceUuid` are NOT derived from it: they come from the route
     handler's own unlocked read of the SOURCE book's character, computed
     once above and threaded through every target book's write unchanged.
     That is deliberate — the whole point is stamping the source's canonical
     identity onto the series, not re-deriving it per target — but it does
     leave a staleness window against a concurrent redesign of the source
     between that unlocked read and a given target's write. Cross-book
     propagation staleness is tracked on #2006, not fixed here. */
  return withCastLock(bookDir, () =>
    applyToBookLocked(bookDir, ids, canonicalVoiceId, canonicalVoiceUuid, override, keep, left),
  );
}

async function applyToBookLocked(
  bookDir: string,
  ids: string[],
  canonicalVoiceId: string,
  canonicalVoiceUuid: string | undefined,
  override: { engine: Engine; name: string } | null,
  keep?: KeepRow,
  left?: LeftVoice,
): Promise<Array<{ id: string; saved: SavedRow }>> {
  const cast = await readJson<CastFile>(castJsonPath(bookDir));
  if (!cast?.characters?.length) throw new Error('Cast on disk is empty');
  /* PR #4109 review passes 4 and 5 -- a row that left the group since the route's scan (a
     "Don't reuse" or a "Not the same character" landed) is skipped: neither written nor failed,
     like a book that left the series. */
  const want = new Set(
    ids.filter((id) => {
      const c = cast.characters.find((r) => r.id === id);
      if (!c || !keep || keep(c, cast.characters)) return true;
      console.log(`[voice-override-linked] ${bookDir}/${id}: skipped, it left the group since the group was read`);
      return false;
    }),
  );

  for (const c of cast.characters) {
    if (!want.has(c.id)) continue;
    /* fs-38 Wave 3c Task 4 CRITICAL-2 fix: this guard must test provenance
       ALONE, never the uuid-validating clonedSlotForEngine — a cloned slot
       with a missing/malformed libraryUuid is still a consented clone. A
       guard deciding whether to *preserve* a slot must fail safe (preserve
       when in doubt); only code that needs the uuid to resolve/derive/purge
       an artifact should validate it.

       GATE 2 I-B1 — the SET path used to narrow that to
       `hasClonedProvenance(c, override.engine)`: the engine BEING WRITTEN,
       and only that one. But the write below does not just fill a slot, it
       pins `next.ttsEngine = override.engine` — so a character cloned on the
       OTHER clone-capable engine passed the guard and was silently retargeted
       off its clone. The marker survived on disk and became inert:
       `resolveCharacterEngine` routes every one of that character's lines to
       the incoming engine's voice instead, with no error, no per-book `failed`
       entry, and no warning. Property 1's failure mode wearing a disguise —
       and flatly contrary to this guard's own message, which promises a
       series rebaseline "refuses to remove or replace it".

       So both paths now use the whole-character `characterHasClonedSlot`,
       which is exactly the predicate Task 6a used to close the identical
       engine-retarget shape in cast-link-prior.ts (there, `sourceIsCloned` /
       `targetIsCloned` veto the `ttsEngine` assignment as well as the
       denormalise). Refusing a cloned character's series rebaseline outright
       is the intended cost: a bulk propagation reaching a book the user isn't
       looking at is precisely where a silent mute lands unseen, and the
       refusal names the character and tells the user to reassign it
       directly. */
    const blocked = characterHasClonedSlot(c);
    if (blocked) {
      throw new CloneProtectedError(
        `Character "${c.name ?? c.id}" has a consented cloned voice — series rebaseline refuses to ` +
          `remove or replace it. Reassign the character directly instead.`,
      );
    }

    /* Task 10a — reject a planted clone/library storage key (see the
       function-level comment above). Only fires when `override.name` is
       actually shaped like THIS engine's reserved manifest-slot prefix
       (case-folded — see above); an ordinary display name (the common case
       — a designed voice's human-readable label, or a catalog name) is
       untouched: proven by the "ordinary display name … is untouched" test
       below, not just asserted here. Allowed when the name is provably this
       write's own already-consented identity (both comparisons case-folded
       for the same reason as the prefix test):
       (a) `c`'s OWN existing slot already resolves to that exact key via
       the uuid-validating `libraryVoiceForEngine` — structurally this is a
       no-op check: render always prefers the slot's OWN `libraryUuid` over
       `name` once one is set (see voice-mapping.ts), so `name` is inert
       here either way. This arm exists for defence-in-depth and matters
       once coqui voice-library propagation lands through this route — until
       then it is a deferred OVER-block: a client that deliberately restates
       a target's own already-consented key gets accepted, but nothing today
       exercises that path, or (b) it matches
       `cloneStorageKey(engine, canonicalVoiceUuid)` — canonicalVoiceUuid is
       READ from the SOURCE character's on-disk voiceUuid, not taken from
       this request's body. That is weaker than "server-controlled": nothing
       here stops a PRIOR request (e.g. `PUT /api/books/:bookId` with
       `slice:'cast'`, which persists the client's cast wholesale — voiceUuid
       is not in that route's `PRESERVED_DESIGN_FIELDS`) from having stamped
       an attacker-chosen voiceUuid onto the source first. That gap is
       real, is filed separately, and is NOT this guard's job to close — it
       already exists independently of this route (that same PUT writes
       `overrideTtsVoices` directly with no guard at all), so this fix still
       narrows a real path even though it doesn't close every path to
       `canonicalVoiceUuid`. What arm (b) DOES correctly authenticate is
       "this name matches what THIS series-unify call itself is about to
       stamp everywhere" — which is exactly how a bespoke (non-library) Qwen
       design's storage key legitimately propagates across a series via this
       route (rebaseline-modal.tsx's Approve step writes `{engine:'qwen',
       name: <voiceId returned by designQwenVoice>}` with no libraryUuid at
       all — the qwen branch of `pickVoiceForEngine` ignores `name` entirely
       when no libraryUuid is set, so this arm's role is authorisation, not
       resolution). Anything else is a foreign key — e.g.
       'xtts-<someone-else's-uuid>' (or a case-varied 'XTTS-<uuid>', folded
       away by the comparisons above) — that would otherwise render (and
       consent-breach) another person's real cloned artifact. */
    if (override !== null && isCloneEngine(override.engine)) {
      const engine = override.engine;
      const prefix = `${manifestSlotFor(engine)}-`; // manifestSlotFor already returns lower-case
      const nameLower = override.name.toLowerCase();
      if (nameLower.startsWith(prefix)) {
        const ownLib = libraryVoiceForEngine(c, engine);
        const matchesOwnLibrary =
          ownLib !== undefined &&
          nameLower === cloneStorageKey(engine, ownLib.libraryUuid).toLowerCase();
        const matchesCanonical =
          canonicalVoiceUuid !== undefined &&
          nameLower === cloneStorageKey(engine, canonicalVoiceUuid).toLowerCase();
        if (!matchesOwnLibrary && !matchesCanonical) {
          throw new Error(
            `Character "${c.name ?? c.id}" — refusing to write "${override.name}" as its ${engine} ` +
              `voice: it doesn't match this character's own consented voice.`,
          );
        }
      }
    }
  }

  const wrote: Array<{ id: string; saved: SavedRow }> = [];
  let dirty = false;
  cast.characters = cast.characters.map((c) => {
    if (!want.has(c.id)) return c;
    /* #6243 -- a written row that only borrowed its link loses it, as before a design
       (readRowForDesign): with no slot of its own, its uuid may be the lender's. */
    let own = c;
    if (borrowsVoiceLink(asRejoining(c), cast.characters)) {
      own = withoutVoiceLink(c);
      if (!hasSlot(c)) delete own.voiceUuid;
    }
    /* #6585 -- nor is it left on the file the write is moving off. */
    if (left?.fromUuid && own.voiceUuid === left.fromUuid) {
      own = { ...own };
      delete own.voiceUuid;
    }
    const next: PersistedCharacter = { ...own, voiceId: canonicalVoiceId };
    /* #6283 — another row's id as `voiceId` reads as a borrowed link without this mark. */
    delete next.ownVoiceId; // the rebaseline puts the row on the shared voice again
    if (canonicalVoiceId === c.id) delete next.sharedVoiceId;
    else next.sharedVoiceId = canonicalVoiceId;
    if (canonicalVoiceUuid) next.voiceUuid = canonicalVoiceUuid;
    if (override === null) {
      delete next.overrideTtsVoices;
    } else {
      /* Spread the existing slot (voices.ts:781's shape) so a re-baseline
         keeps what it does not change. #6429 -- except a library entry under a
         name that is not its own: the render would still play the entry. A clone
         is left to its own guard above. */
      const slot = { ...(c.overrideTtsVoices?.[override.engine] ?? {}), name: override.name };
      if (
        slot.libraryUuid &&
        slot.provenance !== 'cloned' &&
        isCloneEngine(override.engine) &&
        override.name !== cloneStorageKey(override.engine, slot.libraryUuid)
      ) {
        delete slot.libraryUuid;
        delete slot.provenance;
      }
      next.overrideTtsVoices = { ...(c.overrideTtsVoices ?? {}), [override.engine]: slot };
      next.ttsEngine = override.engine;
    }
    delete next.overrideTtsVoice; // fold away the legacy singular field
    if (left?.copy && next.overrideTtsVoices?.qwen && !next.overrideTtsVoices.qwen.libraryUuid) {
      next.overrideTtsVoices = { ...next.overrideTtsVoices, qwen: onCopy(next.overrideTtsVoices.qwen, left) };
    }
    dirty = true;
    wrote.push({ id: c.id, saved: { voiceUuid: next.voiceUuid, qwen: next.overrideTtsVoices?.qwen } });
    return next;
  });
  if (dirty) await writeJsonAtomic(castJsonPath(bookDir), cast);
  return wrote;
}
