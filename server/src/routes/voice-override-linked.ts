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
   field writes to `applyOverrideToCastFiles`. After a Qwen write the group
   shares a key, so future plain series writes reach all of them too. After a
   write of another engine, or a clear, that holds only for the rows that got
   the key (#6798, below).

   Targets = across the source book + every confirmed series-mate, the rows that are the same
   person as the source (`samePerson`, plan 317 part 4: name or alias, link chain, or the same
   link id where that means one person) and are not kept apart by a "Don't reuse". An equal
   link id alone is not enough (#6597). A link id is `voiceId ?? id`, except for a row that only
   borrowed its link (#6243), whose link id is its own; such a row loses the link when this route
   writes it, unless it keeps its ids (#6798, below). A pair marked `notLinkedTo` never matches,
   whichever of these it would match by (#6604). Fold buckets
   (`unknown-male`/`unknown-female`/`narrator`) never match by name.

   The key is the source's link id. When a row outside the group has that link id, the key is
   the own id of the topmost character of the source's link chain instead (`seriesGroupKey`).

   A source with no Qwen voice may name one that a group row plays in any book (#6604); the rows
   on disk prove it, and a cloned voice never counts; a row in a book of the source's language is
   taken first. A design, the source's own or such a row's, speaks one language (#7053,
   `booksApartFromDesign`), and a book of another one is not written. The source itself is refused
   such a design. A voice with no uuid, the source's own
   included (#6792), reaches the group as a copy of its file, as others may play that file too.

   A voice of another engine, or a clear, says nothing about the Qwen voices of the group (#6798):
   a row on another Qwen voice than the source's keeps its ids. So a later plain series write by
   the source's `voiceId` passes over it. It used to reach it, as this route had put every row on
   that id; sharing the `voiceId` alone could leave rows behind at the next design. The others get
   the shared ids, so that a later design still reaches them together. A row with no slot and no
   uuid keeps another link id than the source's while a voice file is under it: after a clear that
   can be its own voice, and nothing on the row says if it is. Which rows those are is decided for every book before
   the first is written: a row can have its voice through a link to another row of the group.

   Body: { override: { engine, name } | null }  (null clears the engine map).
   Response: { canonicalVoiceId, updated: [{bookId,bookTitle,characterId,saved}],
   failed: [{bookId,bookTitle,error,reason?}], unreadableBooks: [title] }. 207 when `failed` or
   `unreadableBooks` (#6601: books that are, or may be, in the series and cannot be read) has an
   entry, else 200.
   A series whose matched mate is a repaired book (#3713) is refused whole (409 book_repaired_reload) on a
   request without the current repair epoch, before the source is written. */

import { resolve } from 'node:path';
import { Router } from 'express';
import type { Request, Response } from '../http.js';
import { BOOK_GONE, withBookOp } from '../workspace/book-op-lock.js';
import { castJsonPath } from '../workspace/paths.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { withCastLock } from '../workspace/cast-lock.js';
import { qwenVariantBaseKey } from '../workspace/variant-base-rev.js';
import { dropPreviews, lastVoiceOf } from './voice-follow.js';
import { lastVoiceBody } from '../workspace/last-voice.js';
import { anyFollowers, beforeSeriesWrite, marker } from './voices-auto.js';
import { onCopy } from './assign-series-all.js';
import { itemFailureReason, requestFailureMessageFs } from '../workspace/file-lock.js';
import { refuseUnreadRepairedBooks } from '../workspace/repaired-book-gate.js';
import {
  booksOfOtherLanguage,
  declinerUuidsOf,
  inGroup,
  seriesGroupKey,
  sourceChain,
  splitChainTest,
  type ChainRow,
} from '../workspace/series-voice-group.js';
import {
  readBookState,
  RetryableForkError,
  stateLanguage,
  voiceFileRenderedOutside,
} from '../workspace/voice-uuid-fork.js';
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
import { isCloneEntry, isLibraryVoiceUuidOnRecheck, readEntry } from '../workspace/voice-library.js';
import {
  forgetSeparatedVoice,
  lookAtDeclineRecords,
  markDeclineSeparatedVoice,
  readSplitFromSync,
  recordSeparatedVoice,
  UNNAMED_OWN_STAMP,
} from '../workspace/separated-voices.js';
import { readCopiedFromOnRecheck } from '../workspace/variant-base-rev.js';
import { onRecheck } from '../workspace/rename-optional.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import {
  asRejoining,
  borrowsVoiceLink,
  hasSlot,
  voiceFileGone,
  voiceLinkId,
  withoutVoiceLink,
} from '../workspace/borrowed-voice-link.js';
import { castAsRendered, normaliseCastCharacter } from '../tts/cast-as-rendered.js';
import { resolveVoiceForCopy } from '../tts/resolve-voice-for-copy.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { OR_DELETE_IF_IMPORTED } from './failure-remediations.js';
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

/* `mark`: the row's `linkedVoice` mark, from the row as it was. `changed`: a written row whose Qwen
   voice is another one now, as it was before. */
interface WriteHooks {
  mark?: (was: CastCharacter, next: CastCharacter, bookDir: string) => CastCharacter;
  changed?: (before: PersistedCharacter) => void;
}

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

/* #6604 -- the My voices slot another book's row has, which every written row takes whole. Set
   only after the route read the entry and found it is not a clone. */
interface HandedSlot {
  name?: string;
  libraryUuid: string;
  provenance?: 'designed' | 'cloned' | 'imported';
}

/* #6604 -- the row of the group, and its book, that proves a voice the source does not have. */
interface Holder {
  row: PersistedCharacter;
  bookDir: string;
  rows: PersistedCharacter[];
}

/* The first row, in the order given, that plays exactly `asked` (lower case) and has no cloned
   slot. */
function findHolder(asked: string, candidates: Holder[]): Holder | undefined {
  return candidates.find(({ row }) => {
    if (!hasSlot(row) || characterHasClonedSlot(row)) return false;
    const lib = row.overrideTtsVoices?.qwen?.libraryUuid;
    return (lib ? `qwen-${lib}` : qwenStorageKey(row, row.id)).toLowerCase() === asked;
  });
}

/* #7053 -- the book folders, among `dirs`, that the design of `writer` does not go to. It speaks
   its book's language; for a book with none, that of the other rows on the same voice, and
   failing those the source's. */
async function booksApartFromDesign(
  writer: Holder,
  sourceDir: string,
  series: Holder[],
  dirs: string[],
): Promise<ReadonlySet<string>> {
  const languageIn = async (dir: string) => stateLanguage(await readBookState(dir).catch(() => null));
  let origins = [writer.bookDir];
  if (!(await languageIn(writer.bookDir))) {
    const key = qwenStorageKey(writer.row, writer.row.id);
    const onVoice = series.filter(
      ({ row }) =>
        hasSlot(row) &&
        !characterHasClonedSlot(row) &&
        !row.overrideTtsVoices?.qwen?.libraryUuid &&
        qwenStorageKey(row, row.id) === key,
    );
    const told: string[] = [];
    for (const { bookDir } of onVoice) if (await languageIn(bookDir)) told.push(bookDir);
    origins = told.length ? [...new Set(told)] : [sourceDir];
  }
  const [first, ...rest] = await Promise.all(origins.map((dir) => booksOfOtherLanguage(dir, dirs)));
  return new Set([...first].filter((dir) => rest.every((apart) => apart.has(dir))));
}

/* #6792 -- was the row given a voice, on any engine? `row` is as the render sees it: a linked
   voice and the old single pick count, and so does a link that cannot be read (#6798). A Qwen
   voice whose file is gone does not. */
async function hasVoiceToLose(row: PersistedCharacter): Promise<boolean> {
  if (Object.entries(row.overrideTtsVoices ?? {}).some(([e, v]) => e !== 'qwen' && v?.name)) return true;
  if (!hasSlot(row)) {
    const copy = await resolveVoiceForCopy(row);
    if (copy.kind === 'unreadable') return true;
    if (copy.kind !== 'voice') return false;
    /* #6715 -- the link has a voice: render the row once more, as the first look may have missed it. */
    const [again] = (await castAsRendered([row as CastCharacter])) as PersistedCharacter[];
    return hasSlot(again) && hasVoiceToLose(again);
  }
  const lib = row.overrideTtsVoices?.qwen?.libraryUuid;
  return !(await voiceFileGone(lib ? `qwen-${lib}` : qwenStorageKey(row, row.id)));
}

const cannotBeUsed = (c: PersistedCharacter): string =>
  `"${c.name ?? c.id}" was not changed: the chosen voice cannot be used for this ` +
  `character here. Design a voice for the character and try once more.`;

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
    /* Plan 317, "Series writes": the followers of the written rows (undefined until asked, null when
       there are none or they could not be looked up), and the rows' marks. */
    let followers: Awaited<ReturnType<typeof beforeSeriesWrite>> | null | undefined;
    /* The rows whose followers the source step asks for before it runs again. */
    let lookFirst: Parameters<typeof beforeSeriesWrite>[0] | undefined;
    let leave: Parameters<typeof beforeSeriesWrite>[2];
    let mark: Awaited<ReturnType<typeof marker>> | undefined;
    const writeBook = async (
      bookDir: string,
      w: { bookId: string; bookTitle: string; ids: string[] },
      canonicalVoiceId: string,
      canonicalVoiceUuid: string | undefined,
      keep: KeepRow,
      name: string | undefined,
      left: LeftVoice | undefined,
      handOn: HandedSlot | undefined,
      keepsIds: ReadonlySet<string> | undefined,
    ): Promise<void> => {
      const changed: { characterId: string; before: PersistedCharacter }[] = [];
      try {
        const wrote = await applyToBook(
          bookDir,
          w.ids,
          canonicalVoiceId,
          canonicalVoiceUuid,
          override && name ? { ...override, name } : override,
          keep,
          left,
          handOn,
          keepsIds,
          {
            mark,
            changed: (before) => changed.push({ characterId: before.id, before }),
          },
        );
        for (const { characterId: id, before } of changed) {
          await dropPreviews([before as CastCharacter], [{ bookId: w.bookId, characterId: id }]);
        }
        for (const { id, saved } of wrote) {
          /* As after a design that moves a row: Keep still takes a preview waiting on the old key. */
          if (left?.copy && saved.voiceUuid === left.copy.voiceUuid) await notePreviewRowMoved(left.fromKey, left.copy.key, w.bookId, id);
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
    const runSource = () => withBookOp(bookId, async (sourceLocated) => {
      let sourceCast: CastFile | null;
      try {
        sourceCast = await readJson<CastFile>(castJsonPath(sourceLocated.bookDir));
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        console.warn(`[voice-override-linked] unreadable source cast: ${sourceLocated.bookDir}`, err);
        return res.status(409).json({
          error: `The cast of "${sourceLocated.state.title}" could not be read, so nothing was changed. Re-parse that book, ${OR_DELETE_IF_IMPORTED}, then try again.`,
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
      const { records: siblings, unreadable, unconfirmed } = await scanSeriesFullCharactersForBookId(bookId);
      const unreadableBooks = [...new Set(unreadable.map((b) => b.bookTitle))].sort();

      /* The group decision (series-voice-group.ts). The decliner uuids and the link chains are
         read once, here, before the walk over the books. */
      const seriesRows = [...sourceCast.characters, ...siblings.map((r) => r.character as PersistedCharacter)];
      const declinerUuids = declinerUuidsOf(seriesRows);
      /* #6715 -- looked at once here, for every synchronous step below and inside the cast locks. */
      const declineCheck = await lookAtDeclineRecords(seriesRows.map((r) => r.voiceUuid));
      /* #6712 -- a book whose cast is not confirmed neither joins the halves of a split voice nor
         records a split. */
      const { castConfirmed } = sourceLocated.state;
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
        chainOf: chain.chainOf,
        linkIdOf: (row: PersistedCharacter, rows: PersistedCharacter[]) => voiceLinkId(asRejoining(row), rows),
        declinerUuids,
        declined: declineCheck,
        splitChain: castConfirmed
          ? await splitChainTest({ row: source as ChainRow, bookId, declinerUuids, declined: declineCheck })
          : undefined,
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
      /* #7011 -- the voice designed for the source is for the books of its language; a row in another
         one keeps what it has. Any other voice is handed to every book, as before. */
      const savesDesign = override?.engine === 'qwen' && override.name === qwenStorageKey(source, source.id);
      const siblingDirs = [...new Set(siblings.map((rec) => rec.bookDir))];
      const seriesHolders: Holder[] = [
        ...sourceCast.characters.map((row) => ({ row, bookDir: sourceLocated.bookDir, rows: sourceCast.characters })),
        ...siblings.map((rec) => ({
          row: rec.character as PersistedCharacter,
          bookDir: rec.bookDir,
          rows: bookRows.get(rec.bookId) ?? [],
        })),
      ];
      const apartFromDesignOf = (writer: Holder) =>
        booksApartFromDesign(writer, sourceLocated.bookDir, seriesHolders, [sourceLocated.bookDir, ...siblingDirs]);
      let otherLanguage: ReadonlySet<string> = new Set();
      if (savesDesign) {
        otherLanguage = await apartFromDesignOf({ row: source, bookDir: sourceLocated.bookDir, rows: sourceCast.characters });
      }
      if (otherLanguage.size && (await isLibraryVoiceUuidOnRecheck(source.voiceUuid))) otherLanguage = new Set();
      for (const rec of siblings) {
        const cand = rec.character as PersistedCharacter;
        if (!inGroup(groupSource, cand, rec.bookId, bookRows.get(rec.bookId) ?? [])) continue;
        if (otherLanguage.has(resolve(rec.bookDir))) continue;
        const entry = byBook.get(rec.bookId) ?? { bookTitle: rec.bookTitle, ids: [] };
        if (!entry.ids.includes(cand.id)) entry.ids.push(cand.id);
        byBook.set(rec.bookId, entry);
      }

      /* #6604 -- a source with no Qwen voice may name one the same person has in the group. The
         rows on disk prove the name, never the request: the source's book first, then the others.
         The source's own key is looked for too: with no uuid it can be the other row's key.
         #6792 -- a source on a My voice hands that on itself, as another book's row would. */
      let holder: Holder | undefined;
      const wanted = override?.engine === 'qwen' ? override.name.toLowerCase() : undefined;
      const ownLibrary = !!source.overrideTtsVoices?.qwen?.libraryUuid;
      if (wanted && (!hasSlot(source) || ownLibrary)) {
        /* #7053 -- the same name can be on a row of each language, as an old shared voice is. */
        const foreign = await booksOfOtherLanguage(sourceLocated.bookDir, siblingDirs);
        const inForeign = ({ bookDir }: Holder): number => Number(foreign.has(resolve(bookDir)));
        const candidates: Holder[] = [
          ...sourceCast.characters
            .filter((c) => sourceIds.includes(c.id))
            .map((row) => ({ row, bookDir: sourceLocated.bookDir, rows: sourceCast.characters })),
          ...siblings
            .filter((rec) => byBook.get(rec.bookId)?.ids.includes(rec.character.id))
            .map((rec) => ({
              row: rec.character as PersistedCharacter,
              bookDir: rec.bookDir,
              rows: bookRows.get(rec.bookId) ?? [],
            })),
        ].filter(({ row }) => !ownLibrary || row === source);
        holder = findHolder(wanted, candidates.sort((a, b) => inForeign(a) - inForeign(b)));
      }
      let handOn: HandedSlot | undefined;
      const held = holder?.row.overrideTtsVoices?.qwen;
      if (held?.libraryUuid) {
        const entry = await readEntry(held.libraryUuid);
        if (entry && !isCloneEntry(entry)) {
          handOn = { name: held.name, libraryUuid: held.libraryUuid, provenance: held.provenance };
        }
        holder = undefined;
      }
      /* #6792 -- a file that is gone is no voice to take another row's for. */
      if (holder && (await voiceFileGone(qwenStorageKey(holder.row, holder.row.id)))) holder = undefined;

      /* #7053 -- the holder's own design speaks one language. Before anything counts, copies or
         writes a book. */
      if (holder && !(await isLibraryVoiceUuidOnRecheck(holder.row.voiceUuid))) {
        const apart = await apartFromDesignOf(holder);
        /* Another row tells a language that is not the source's: nothing is written. */
        if (apart.has(resolve(sourceLocated.bookDir))) {
          failed.push({ bookId, bookTitle: sourceLocated.state.title, error: cannotBeUsed(source) });
          return res.status(207).json({ canonicalVoiceId, updated, failed, unreadableBooks });
        }
        for (const rec of siblings) if (apart.has(resolve(rec.bookDir))) byBook.delete(rec.bookId);
      }

      /* #3713 -- a matched mate that is a repaired book, on a request without the current epoch: refuse
         the whole fan-out before the source (or any mate) is written. */
      if (await refuseUnreadRepairedBooks([...byBook.keys()], req, res)) return res;

      /* Plan 317 -- the followers of every written row are looked up before the first write, with no
         book-op held: this step lets go, and runs again once they are. */
      const written = [
        ...sourceIds.map((id) => ({ bookDir: sourceLocated.bookDir, bookId, characterId: id })),
        ...siblings
          .filter((rec) => byBook.get(rec.bookId)?.ids.includes(rec.character.id))
          .map((rec) => ({ bookDir: rec.bookDir, bookId: rec.bookId, characterId: rec.character.id })),
      ];
      /* Plan 317 part 5, before anything is written, copies included. A voice of another engine
         leaves the Qwen slot where it is. The written rows are no users of what they leave. */
      if (req.body?.confirmLastVoice !== true && (override === null || override.engine === 'qwen')) {
        const from = holder?.row ?? source;
        const to = handOn ? undefined : holder ? holder.row.voiceUuid : canonicalVoiceUuid;
        const last = await lastVoiceOf(
          written,
          override === null ? 'clear' : { qwen: true, designed: !handOn },
          override === null
            ? undefined
            : new Set([
                handOn ? `qwen-${handOn.libraryUuid}` : qwenStorageKey(from, from.id),
                to ? `qwen-${to}` : qwenStorageKey({ voiceId: canonicalVoiceId }, source.id),
              ]),
        );
        if (last) return res.status(409).json(lastVoiceBody(last));
      }
      if (followers === undefined) {
        if (await anyFollowers(written)) {
          lookFirst = written;
          /* #7053 -- a design has one language: a linked character in a book of another one is not
             taken through the follow step, and goes on playing what her link gives her. */
          const writer = holder ?? { row: source, bookDir: sourceLocated.bookDir, rows: sourceCast.characters };
          if (override?.engine === 'qwen' && !handOn && !(await isLibraryVoiceUuidOnRecheck(writer.row.voiceUuid))) {
            leave = (dirs) => booksApartFromDesign(writer, sourceLocated.bookDir, seriesHolders, dirs);
          }
          return res; // nothing is answered: the caller runs this step again
        }
        followers = null;
      }
      /* Judged before the first write: a written linked row is lent when her lender is written. */
      if (override) mark = await marker(written, override.engine, { engines: [override.engine] });

      /* #6585 -- the rows this write leaves on one voice must not leave it on a uuid somebody
         else holds too, or the next design of one overwrites the other's. Then they take
         another. A row with no uuid whose link id changes needs one too, to keep its voice, and
         so does one whose old voice the request names (#6792), unless its file is gone. A
         clone is refused below. A holder's voice (#6604) is judged in the source's place; one
         with no uuid, or with a My voices entry's, always needs another. A handed-on My voice
         stamps no uuid, unless the source that has it must leave a shared one (#6792). */
      const voice = holder ?? { row: source, bookDir: sourceLocated.bookDir, rows: sourceCast.characters };
      let uuid = handOn ? undefined : holder ? holder.row.voiceUuid : canonicalVoiceUuid;
      let name = override?.name;
      let left: LeftVoice | undefined;
      const slot = voice.row.overrideTtsVoices?.qwen;
      const sourceKey = qwenStorageKey(source, source.id);
      const moves = holder
        ? !holder.row.voiceUuid || (await isLibraryVoiceUuidOnRecheck(holder.row.voiceUuid))
        : hasSlot(source) &&
          !source.voiceUuid &&
          !slot?.libraryUuid &&
          (canonicalVoiceId !== (source.voiceId ?? source.id) ||
            (wanted === sourceKey.toLowerCase() && !(await voiceFileGone(sourceKey))));
      /* #6792 -- nor is a gone file a voice to stamp on the group, whatever the request calls it,
         when a written row has a voice to lose for it. A My voice that is not handed on (`stays`)
         reaches only the rows that are on it already, and counts as gone when its entry is gone too
         (#6798): the render can make a clone's file again from its master, and an entry that cannot
         be read may be such a clone. A slot marked as a clone is refused below. */
      const stays =
        !handOn && slot?.libraryUuid && name === `qwen-${slot.libraryUuid}` ? slot.libraryUuid : undefined;
      const givenLibrary = handOn?.libraryUuid ?? stays;
      const given = givenLibrary
        ? `qwen-${givenLibrary}`
        : moves
          ? qwenStorageKey(voice.row, voice.row.id)
          : qwenStorageKey({ voiceUuid: uuid, voiceId: canonicalVoiceId }, source.id);
      if (
        wanted &&
        !(stays && ((await isLibraryVoiceUuidOnRecheck(stays)) || characterHasClonedSlot(voice.row))) && // #6665
        (await voiceFileGone(given))
      ) {
        const written: PersistedCharacter[] = [];
        for (const [ids, rows] of [
          [sourceIds, sourceCast.characters] as const,
          ...[...byBook].map(([id, b]) => [b.ids, bookRows.get(id) ?? []] as const),
        ]) {
          const shown = (await castAsRendered(rows as CastCharacter[])) as PersistedCharacter[];
          const reached = (c: PersistedCharacter) =>
            !stays || c.overrideTtsVoices?.qwen?.libraryUuid === stays;
          written.push(...shown.filter((c) => ids.includes(c.id) && reached(c)));
        }
        if ((await Promise.all(written.map(hasVoiceToLose))).includes(true)) {
          for (const [id, title] of [
            [bookId, sourceLocated.state.title],
            ...[...byBook].filter(([id]) => id !== bookId).map(([id, b]) => [id, b.bookTitle]),
          ]) {
            failed.push({ bookId: id, bookTitle: title, error: cannotBeUsed(source) });
          }
          return res.status(207).json({ canonicalVoiceId, updated, failed, unreadableBooks });
        }
      }
      if ((handOn ? ownLibrary && source.voiceUuid : uuid || moves) && !characterHasClonedSlot(voice.row)) {
        try {
          const writes = new Map([...byBook].map(([id, b]) => [id, b.ids]));
          writes.set(bookId, sourceIds);
          const fromKey = qwenStorageKey(voice.row, voice.row.id);
          /* #6601 -- a proposal a later design moved the row off, before it failed: the row's own
             key holds that voice now. */
          const asked = name?.toLowerCase();
          /* #6715 -- a record still hidden leaves the old name, which `applyToBook` refuses: it is
             not the key of the voice the rows are on. */
          if ((await readCopiedFromOnRecheck(fromKey)).some((k) => k.toLowerCase() === asked)) name = fromKey;
          if (moves || (await voiceFileRenderedOutside(voice.bookDir, voice.rows, voice.row, writes))) {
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
            const copy = override ? await voiceToLeaveWith(voice.row, fromKey, played, ownFile) : undefined;
            /* A "Don't reuse" voice stays one on the uuid it moves to. #6792 -- with no uuid there is
               no record to ask, only the row's own mark (as mustSeparateOnDesign has it). */
            const from = voice.row.voiceUuid;
            const declined = from
              ? declineCheck(from, declinerUuids.has(from))
              : !!voice.row.declinedVoiceFrom?.length;
            if (copy && declined) {
              /* #6712 -- a book that cannot be read stays on the voice left here. */
              const earlier = readSplitFromSync(from);
              const splits = castConfirmed && (earlier.length || unreadable.length || unconfirmed.length);
              const split = splits ? [fromKey, ...earlier] : undefined;
              await markDeclineSeparatedVoice(copy.voiceUuid, split);
            }
            left = { fromKey, fromUuid: from, copy };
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

      /* #6798 -- before the first write; this book is that one, and decides inside its lock. */
      const keptIds = new Map<string, Set<string>>();
      if (override?.engine !== 'qwen') {
        for (const [id, { ids }] of byBook) {
          keptIds.set(id, await rowsKeepingIds(bookRows.get(id) ?? [], new Set(ids), canonicalVoiceId, uuid, left));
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
        handOn,
        undefined,
      );
      return {
        canonicalVoiceId,
        canonicalVoiceUuid: uuid,
        name,
        left,
        handOn,
        keptIds,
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
    let sourceStep = await runSource();
    if (lookFirst) {
      try {
        followers = await beforeSeriesWrite(lookFirst, override === null, leave);
      } catch (e) {
        /* A follower who is not looked up keeps her voice; the write goes on. */
        console.warn(`[voice-override-linked] the followers could not be looked up`, e);
        followers = null;
      }
      if (followers && (await refuseUnreadRepairedBooks(followers.bookIds, req, res))) return res;
      lookFirst = undefined;
      sourceStep = await runSource();
    }
    if (sourceStep === BOOK_GONE) return res.status(404).json({ error: `Book "${bookId}" not found.` });
    if (!('byBook' in sourceStep)) return sourceStep;
    const { canonicalVoiceId, canonicalVoiceUuid, name, left, handOn, keptIds, stillInGroup, byBook, series, unreadableBooks } =
      sourceStep;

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
          handOn,
          keptIds.get(siblingBookId),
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

    /* Only the followers of a row that was written move. */
    const wrote = new Set(updated.map((u) => `${u.bookId}|${u.characterId}`));
    const moved = await followers?.after((book, id) => wrote.has(`${book}|${id}`));
    const named = !!moved && moved.moved.length + moved.kept.length + moved.failed.length > 0;

    const incomplete = failed.length > 0 || unreadableBooks.length > 0;
    return res.status(incomplete ? 207 : 200).json({
      canonicalVoiceId,
      updated,
      failed,
      unreadableBooks,
      ...(named ? { followers: moved } : {}),
    });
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
    /* #6792: by the file, as a row with no uuid can be on an entry's by its link id. */
    const fileId = key.slice('qwen-'.length);
    if (await isLibraryVoiceUuidOnRecheck(fileId)) {
      const entry = await readEntry(fileId);
      if (!entry || isCloneEntry(entry)) {
        throw new RetryableForkError('It is a My voices file that cannot be copied. Assign the character a voice again.');
      }
    }
    try {
      return await mintVoiceCopy(key, true, true);
    } catch (e) {
      if (!(e instanceof VoiceFilesMissingError)) throw e;
      /* Only a file that is gone: not a voices folder that is away, nor an emotion left alone. */
      /* #6715 -- all the moods at one look, then all once more. */
      const emotionLeft = await onRecheck(async () =>
        VARIANT_EMOTIONS.some((emotion) => existsSync(qwenVoicePtPath(`${key}__${emotion}`))),
      );
      if (emotionLeft || (played && !(await voiceFileGone(key)))) {
        throw new RetryableForkError('Its voice file could not be read. Check that the voices folder is there.');
      }
    }
  }
  const voiceUuid = nanoid();
  await recordSeparatedVoice(voiceUuid, UNNAMED_OWN_STAMP);
  return { voiceUuid, key: `qwen-${voiceUuid}`, emotions: [], undo: () => forgetSeparatedVoice(voiceUuid) };
}

/* #6604 -- the holder's My voice slot on `c`. The row's emotion variants stay only when they
   are this voice's. */
function handedSlot(
  c: PersistedCharacter,
  handOn: HandedSlot,
  asked: string,
): NonNullable<SavedRow['qwen']> {
  const prior = c.overrideTtsVoices?.qwen as
    | (HandedSlot & { variants?: Record<string, { name: string }> })
    | undefined;
  const prefix = `qwen-${handOn.libraryUuid}__`.toLowerCase();
  const variants = Object.entries(prior?.variants ?? {}).filter(
    ([, v]) => prior?.libraryUuid === handOn.libraryUuid || v.name.toLowerCase().startsWith(prefix),
  );
  return {
    name: handOn.name ?? asked,
    libraryUuid: handOn.libraryUuid,
    ...(handOn.provenance ? { provenance: handOn.provenance } : {}),
    ...(variants.length ? { variants: Object.fromEntries(variants) } : {}),
  };
}

/* #6798 -- is the row on another Qwen voice than the ids the group gets name? Then a write that
   names no Qwen voice leaves its ids, `voiceId` too: with that shared but not the uuid, the next
   design of the group would find rows of one id on two files. `shown` is the row as the render
   sees it. A row whose voice file is gone has none, as in `hasVoiceToLose`. */
async function hasOtherQwenVoice(
  row: PersistedCharacter,
  shown: PersistedCharacter,
  rows: PersistedCharacter[],
  voiceId: string,
  voiceUuid: string | undefined,
  left: LeftVoice | undefined,
  again = false,
): Promise<boolean> {
  /* A My voice plays whatever the ids say; the row's uuid is where its next design goes. */
  if (shown.overrideTtsVoices?.qwen?.libraryUuid) {
    return row.voiceUuid !== voiceUuid && !(left && row.voiceUuid === left.fromUuid);
  }
  const key = qwenStorageKey(shown, row.id);
  const gone = await voiceFileGone(key);
  if (!hasSlot(shown)) {
    /* After a clear, or designed and not saved yet: the row's ids can still name its own file. With
       no uuid nothing says that the old file under its link id is the row's: another link id than
       the group's is kept, as that loses nothing, and the group's own is shared. */
    const named = !!row.voiceUuid || (row.voiceId ?? row.id) !== voiceId;
    if (gone || !named || borrowsVoiceLink(asRejoining(row), rows)) {
      const copy = await resolveVoiceForCopy(shown);
      if (copy.kind === 'unreadable') return true;
      if (copy.kind !== 'voice' || again) return false;
      /* #6715 -- the link has a voice: render the row once more, as the first look may have missed it. */
      const [seen] = (await castAsRendered([row as CastCharacter])) as PersistedCharacter[];
      return hasSlot(seen) && hasOtherQwenVoice(row, seen, rows, voiceId, voiceUuid, left, true);
    }
  }
  if (gone) return false;
  /* #6585 -- a row on the file the source leaves goes along to the copy, unless there is none
     because the source itself plays a My voice. */
  if (left && key === left.fromKey) return !!left.copy && (await voiceFileGone(left.copy.key));
  return key !== qwenStorageKey({ voiceUuid, voiceId }, row.id);
}

/* #6798 -- the rows among `ids` that keep their ids when no Qwen voice is written. */
async function rowsKeepingIds(
  rows: PersistedCharacter[],
  ids: ReadonlySet<string>,
  voiceId: string,
  voiceUuid: string | undefined,
  left: LeftVoice | undefined,
): Promise<Set<string>> {
  const kept = new Set<string>();
  const shown = (await castAsRendered(rows as CastCharacter[])) as PersistedCharacter[];
  /* Together, so that the rows' second looks share the wait. */
  await Promise.all(
    rows.map(async (c, i) => {
      if (ids.has(c.id) && (await hasOtherQwenVoice(c, shown[i], rows, voiceId, voiceUuid, left))) kept.add(c.id);
    }),
  );
  return kept;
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
  handOn?: HandedSlot,
  keepsIds?: ReadonlySet<string>,
  hooks?: WriteHooks,
): Promise<Array<{ id: string; saved: SavedRow }>> {
  /* #1981 — the read is inside the lock; every guard/throw below (cloned-slot
     refusal, the reserved-prefix consent check) is a decision derived from
     THIS in-lock read of the target book. I3 — `canonicalVoiceId` /
     `canonicalVoiceUuid` / `handOn` are NOT derived from it: they come from
     the route handler's own unlocked reads (the source's row, or since #6604
     the holder's), computed once above and threaded through every target
     book's write unchanged. That is deliberate — the whole point is stamping
     one identity onto the series, not re-deriving it per target — but it does
     leave a staleness window against a concurrent redesign between that
     unlocked read and a given target's write. Cross-book propagation
     staleness is tracked on #2006, not fixed here. */
  return withCastLock(bookDir, () =>
    applyToBookLocked(bookDir, ids, canonicalVoiceId, canonicalVoiceUuid, override, keep, left, handOn, keepsIds, hooks),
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
  handOn?: HandedSlot,
  keepsIds?: ReadonlySet<string>,
  hooks?: WriteHooks,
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
       READ from an on-disk voiceUuid (the SOURCE character's, or since #6604
       that of a group row that plays the name, or of the copy the server
       made), not taken from this request's body. That is weaker than "server-controlled": nothing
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
       consent-breach) another person's real cloned artifact.

       (c) #6604 — it is the key of `handOn`, a My voice a group row plays
       whose entry the route read and found is not a clone. */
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
        const matchesHandedOn = handOn !== undefined && nameLower === `qwen-${handOn.libraryUuid}`.toLowerCase();
        if (!matchesOwnLibrary && !matchesCanonical && !matchesHandedOn) {
          throw new Error(cannotBeUsed(c));
        }
      }
    }
  }

  /* #6798 -- the written rows whose ids stay: those the route found before its first write
     (`keepsIds`), and those that have another Qwen voice only now. */
  const keptNow =
    override?.engine === 'qwen'
      ? undefined
      : await rowsKeepingIds(cast.characters, want, canonicalVoiceId, canonicalVoiceUuid, left);

  const wrote: Array<{ id: string; saved: SavedRow }> = [];
  const changed: PersistedCharacter[] = [];
  let dirty = false;
  cast.characters = cast.characters.map((stored) => {
    if (!want.has(stored.id)) return stored;
    /* #6798 -- the old single pick is a voice too: it goes into the map, not away. A Qwen one on a
       linked row stays as it is: the link's voice wins over it, but not over a slot. */
    const singleStays =
      stored.overrideTtsVoice?.engine === 'qwen' &&
      !!stored.matchedFrom?.bookId &&
      override !== null &&
      override.engine !== 'qwen';
    const c = singleStays ? stored : (normaliseCastCharacter(stored as CastCharacter) as PersistedCharacter);
    const keeps = !!keepsIds?.has(c.id) || !!keptNow?.has(c.id);
    /* #6243 -- a written row that only borrowed its link loses it, as before a design
       (readRowForDesign): with no slot of its own, its uuid may be the lender's. #6798 -- so a
       clear takes the link off a row that keeps its uuid too, or the next write would drop that. */
    let own = c;
    const linkGoes = !keeps || (override === null && !!c.voiceUuid && hasSlot(c));
    if (linkGoes && borrowsVoiceLink(asRejoining(c), cast.characters)) {
      own = withoutVoiceLink(c);
      if (!hasSlot(c)) delete own.voiceUuid;
    }
    /* #6585 -- nor is it left on the file the write is moving off. */
    if (!keeps && left?.fromUuid && own.voiceUuid === left.fromUuid) {
      own = { ...own };
      delete own.voiceUuid;
    }
    const next: PersistedCharacter = { ...own };
    if (!keeps) {
      next.voiceId = canonicalVoiceId;
      /* #6283 — another row's id as `voiceId` reads as a borrowed link without this mark. */
      delete next.ownVoiceId; // the rebaseline puts the row on the shared voice again
      if (canonicalVoiceId === c.id) delete next.sharedVoiceId;
      else next.sharedVoiceId = canonicalVoiceId;
      if (canonicalVoiceUuid) next.voiceUuid = canonicalVoiceUuid;
    }
    if (override === null) {
      delete next.overrideTtsVoices;
    } else if (handOn) {
      next.overrideTtsVoices = { ...(c.overrideTtsVoices ?? {}), qwen: handedSlot(c, handOn, override.name) };
      next.ttsEngine = override.engine;
      /* #6456 -- an entry's uuid is never a row's: a later design would write the entry's file. */
      if (next.voiceUuid === handOn.libraryUuid) delete next.voiceUuid;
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
    if (!singleStays) delete next.overrideTtsVoice; // fold away the legacy singular field
    if (!keeps && left?.copy && next.overrideTtsVoices?.qwen && !next.overrideTtsVoices.qwen.libraryUuid) {
      next.overrideTtsVoices = { ...next.overrideTtsVoices, qwen: onCopy(next.overrideTtsVoices.qwen, left) };
    }
    dirty = true;
    wrote.push({ id: c.id, saved: { voiceUuid: next.voiceUuid, qwen: next.overrideTtsVoices?.qwen } });
    /* A staged preview goes where her Qwen voice changed. A move to a copy is the same voice. */
    const copied = !!left?.copy && next.voiceUuid === left.copy.voiceUuid;
    const before = stored as CastCharacter;
    if (
      !copied &&
      (override === null ||
        qwenVariantBaseKey(before) !== qwenVariantBaseKey(next as CastCharacter) ||
        stored.overrideTtsVoices?.qwen?.libraryUuid !== next.overrideTtsVoices?.qwen?.libraryUuid)
    ) {
      changed.push(stored);
    }
    return hooks?.mark
      ? (hooks.mark(before, next as CastCharacter, bookDir) as PersistedCharacter)
      : next;
  });
  if (dirty) await writeJsonAtomic(castJsonPath(bookDir), cast);
  for (const before of changed) hooks?.changed?.(before);
  return wrote;
}
