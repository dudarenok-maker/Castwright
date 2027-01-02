/* Plan 317 part 3, the follow step: "X has another voice now. Who changes with her?" This file holds
   what happens BEFORE X's write. `findFollowers` finds the rows whose link chain leads to X and
   writes what can only be written while X is still on her old voice: the mark of a follower saved
   before the mark existed (once X has moved, the shared file that proves it is gone), and the voice
   of a follower who has none stored and must not change. `followChange` runs AFTER X's write and
   moves the followers down the chain. `followConfirm` runs the same walk when a cast is confirmed.
   `keepFollowers` is the other choice, "Only this book": the direct followers keep what they play.
   All are called with no book-op and no cast lock held and take one book at a time. */
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { resolveReusedVoiceFields } from '../tts/hydrate-reused-voice.js';
import { createWorkspaceCastLoader, voiceFileThere } from '../tts/hydrate-reused-voice-workspace.js';
import { hasClonedProvenance } from '../tts/clone-engines.js';
import { engineForModelKey } from '../tts/model-keys.js';
import { normaliseCastCharacter } from '../tts/normalise-cast-character.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import { followableHistory, loadCastIdHistory } from '../store/cast-id-history.js';
import { withOwnVoice } from '../workspace/borrowed-voice-link.js';
import { buildCastResolver } from '../store/cast-resolve.js';
import { BOOK_GONE, withBookOp } from '../workspace/book-op-lock.js';
import { withCastLock } from '../workspace/cast-lock.js';
import {
  hasAnyVoice,
  holdsOwnVoice,
  lentByPlay,
  lentOf,
  markedForItsLink,
  markFilled,
  oldLent,
  playingEngine,
  takeFromLink,
  withLinkId,
} from '../workspace/linked-voice.js';
import { castJsonPath, castReuseCarryoverJsonPath } from '../workspace/paths.js';
import { bookStateLanguage, collectBooks, findBookByBookId } from '../workspace/scan.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { getResolvedTtsModelKey } from '../workspace/user-settings.js';
import { designedFile, lastUse, type LastVoice } from '../workspace/last-voice.js';
import { withoutDeadSlots } from '../workspace/borrowed-voice-link.js';
import {
  chainFollowers,
  CharacterGoneError,
  differentLanguage,
  readBookCastConfirmed,
  readBookState,
  readHeldCast,
  scanVoiceHolders,
  stateLanguage,
  voiceHeldBy,
  type VoiceScan,
} from '../workspace/voice-uuid-fork.js';
import { qwenVariantBaseKey } from '../workspace/variant-base-rev.js';
import { labelled, prepareLink, rendered, type Row as LinkRow } from './prepare-link.js';
import {
  dropStagedPreviews,
  mintVoiceCopy,
  onCopy,
  setKeepFollowStep,
  VoiceFilesMissingError,
  type VoiceCopy,
} from './qwen-voice.js';

type Row = LinkRow & { name?: string; voiceState?: string };

export type Named = { bookId: string; title: string; characterId: string; name: string };

/** `shown`: her row as a render gave it before X's write. Absent when she could not be read. */
export type Follower = Named & { shown?: Row };

export interface Followers {
  /** The one library scan, for the later steps. */
  scan: VoiceScan;
  /** Nearest book first. */
  followers: Follower[];
  /** Those who could not be read or written. X's change goes on without them. */
  failed: Named[];
}

const rowsIn = async (bookDir: string): Promise<Row[]> =>
  (await readJson<{ characters?: Row[] }>(castJsonPath(bookDir)))?.characters ?? [];

/* A merge of `from` into `to` in book `bookId`. */
interface Merged {
  bookId: string;
  from: string;
  to: string;
}

/* The row she is linked to, and the cast it is in, from the file it is in now, through a renamed
   id. An id that only a catch-all row took over names nobody. `merged` answers for a merge whose
   history could not be written. */
export async function linkedCast(
  row: Row,
  merged?: Merged,
): Promise<{ rows: Row[]; linked: Row } | undefined> {
  const { bookId, characterId } = row.matchedFrom ?? {};
  if (!bookId) return undefined;
  const book = await findBookByBookId(bookId);
  if (!book) return undefined;
  const rows = (await readHeldCast<{ characters?: Row[] }>(book.bookDir)).cast?.characters ?? [];
  const id = characterId ?? row.id;
  const linked =
    rows.find((c) => c.id === id) ??
    buildCastResolver<Row>(rows, followableHistory(await loadCastIdHistory(book.bookDir))).resolve(
      id,
    )?.character ??
    (merged?.bookId === bookId && merged.from === id
      ? rows.find((c) => c.id === merged.to)
      : undefined);
  return linked && { rows, linked };
}

/* `row` with the voice she plays stored on it, when she stores none for that engine: otherwise she
   would change the moment X does. Lent, unless she is locked. A clone is never stored, and a designed
   voice with no uuid is stored as a copy with one, never as a second row on X's file name. Undefined
   when there is nothing to store. */
async function storePlayed(
  row: Row,
  shown: Row,
  language: string,
  linked: Row | undefined,
): Promise<{ next: Row; undo?: VoiceCopy['undo'] } | undefined> {
  const engine = playingEngine(shown, {
    engine: engineForModelKey(getResolvedTtsModelKey()),
    language,
  });
  if (!engine) return undefined;
  const held = row.overrideTtsVoices?.[engine];
  if (held?.name || held?.libraryUuid || hasClonedProvenance(shown, engine)) return undefined;

  let slot = shown.overrideTtsVoices![engine]!;
  let filled: Row = { ...row, ttsEngine: row.ttsEngine ?? engine };
  let copy: VoiceCopy | undefined;
  const lenderUuid =
    (await resolveReusedVoiceFields(row, createWorkspaceCastLoader()))?.voiceUuid ??
    linked?.voiceUuid;
  if (engine === 'qwen') {
    if (!row.voiceStyle && shown.voiceStyle) filled.voiceStyle = shown.voiceStyle;
    if (!slot.libraryUuid) {
      if (shown.voiceUuid) filled.voiceUuid = shown.voiceUuid;
      else delete filled.voiceUuid;
      /* A voice designed for her and never saved keeps its own name. */
      if (row.voiceUuid && row.voiceUuid === shown.voiceUuid && row.voiceUuid !== lenderUuid) {
        slot = { name: `qwen-${row.voiceUuid}` };
      }
    }
  }
  filled.overrideTtsVoices = { ...row.overrideTtsVoices, [engine]: slot };
  if (engine === 'qwen' && !slot.libraryUuid && !filled.voiceUuid) {
    try {
      copy = await mintVoiceCopy(qwenStorageKey(shown, row.id), true, true);
    } catch (e) {
      if (e instanceof VoiceFilesMissingError) return undefined; // no voice to lose
      throw e;
    }
    filled = onCopy(filled, slot, copy) as Row;
  }

  let next = filled;
  if (row.voiceState !== 'locked') next = markFilled(row, filled, lenderUuid);
  else if (!markedForItsLink(row)) {
    const { bookId, characterId } = row.matchedFrom ?? {};
    if (bookId && characterId) next = { ...filled, linkedVoice: { from: { bookId, characterId } } };
  }
  return { next, undo: copy?.undo };
}

/** What was lent on `row`, a row with no mark for its link, before a write: judged against
    `linked`, the row she is linked to. `proofOnly`: only one designed file on both proves it, so an
    equal voice does not count (a locked row, "Only this book"). */
export async function lentBefore(
  row: Row,
  linked: Row,
  state: Awaited<ReturnType<typeof readBookState>>,
  proofOnly: boolean,
): Promise<ReturnType<typeof oldLent>> {
  const unmarked: Row = { ...row };
  delete unmarked.linkedVoice; // a mark for an earlier link must not stop `oldLent`
  const [seen, lender] = await labelled([unmarked, linked]);
  return proofOnly || !state
    ? oldLent(seen, lender)
    : lentByPlay(seen, await rendered(linked), {
        engine: engineForModelKey(getResolvedTtsModelKey()),
        language: bookStateLanguage(state),
        shown: await rendered(unmarked),
      });
}

/* "Only this book": nothing on her is lent any more, and a Qwen voice that was, or that is stored
   now, gets the own-voice mark. */
function ownByNow(stored: Row, row: Row, linkedId: string): Row {
  const { bookId, characterId } = row.matchedFrom!;
  const mark = markedForItsLink(row) ? row.linkedVoice! : undefined;
  const lent = lentOf(row);
  const wasLent = !!mark && (lent.slots.length > 0 || lent.ttsEngine || lent.voiceStyle);
  const gained = !stored.overrideTtsVoices?.qwen && !!row.overrideTtsVoices?.qwen;
  let next: Row = {
    ...row,
    linkedVoice: { from: mark?.from ?? { bookId: bookId!, characterId: characterId ?? linkedId } },
  };
  if ((wasLent || gained) && next.overrideTtsVoices?.qwen) {
    const voiceId = next.voiceId ?? next.id;
    next = { ...withOwnVoice(next), voiceId, ownVoiceId: voiceId };
  }
  return next;
}

/* One follower, under the cast lock of her book (the caller holds her book-op). Answers her row as a
   render shows it, or undefined
   when she is gone. `only`: "Only this book" on the character `only.characterId` of `only.bookId`;
   undefined too when she does not follow that one directly, or declined the book. */
function visit(
  bookDir: string,
  characterId: string,
  x: {
    confirmed: boolean;
    language: string | undefined;
    keep?: true;
    only?: { bookId: string; characterId: string };
  },
): Promise<Row | undefined> {
  return withCastLock(bookDir, async () => {
    const cast = await readJson<{ characters: Row[] }>(castJsonPath(bookDir));
    const at = cast?.characters.findIndex((c) => c.id === characterId) ?? -1;
    if (!cast || at < 0) return undefined;
    const stored = cast.characters[at];
    let row: Row = structuredClone(normaliseCastCharacter(stored));
    const linked = (await linkedCast(row))?.linked;
    let changed = false;

    if (x.only) {
      if (row.matchedFrom?.bookId !== x.only.bookId || linked?.id !== x.only.characterId) {
        return undefined;
      }
      if (row.declinedVoiceFrom?.includes(x.only.bookId)) return undefined;
      /* A locked row with a voice stored has it for good. */
      if (row.voiceState === 'locked' && hasAnyVoice(row)) return rendered(row);
    }

    if (!markedForItsLink(row) && linked) {
      /* Before X's write an equal voice is the link's too, so that she goes along. Not for a locked
         row, and not for "Only this book". */
      const mark = await lentBefore(
        row,
        linked,
        await readBookState(bookDir),
        !!x.only || row.voiceState === 'locked',
      );
      if (mark) {
        row = { ...row, linkedVoice: mark };
        changed = true;
      }
    }

    /* A uuid with no slot that is her linked row's came through the link. Once X has moved, nothing
       says so any more, and it would pass for a voice designed for her. */
    if (
      linked?.voiceUuid &&
      row.voiceUuid === linked.voiceUuid &&
      !row.overrideTtsVoices?.qwen &&
      row.linkedVoice?.voiceUuid !== row.voiceUuid
    ) {
      const { bookId, characterId } = row.matchedFrom ?? {};
      const from = { bookId: bookId!, characterId: characterId ?? linked.id };
      const mark = markedForItsLink(row) ? row.linkedVoice! : { from };
      row = { ...row, linkedVoice: { ...mark, voiceUuid: row.voiceUuid ?? undefined } };
      changed = true;
    }

    const shown = await rendered(row);
    const state = await readBookState(bookDir);
    const mustStay =
      !!x.keep ||
      row.voiceState === 'locked' ||
      !x.confirmed ||
      !(await readBookCastConfirmed(bookDir)) ||
      differentLanguage(stateLanguage(state), x.language);
    const kept =
      mustStay && state
        ? await storePlayed(row, shown, bookStateLanguage(state), linked)
        : undefined;
    if (kept) {
      row = kept.next;
      changed = true;
    }
    if (x.only) {
      const own = ownByNow(stored, row, x.only.characterId);
      changed ||= !isDeepStrictEqual(own, row);
      row = own;
    }
    if (!changed) return shown;

    /* A link that gets its first mark was there already: it counts as made by hand, so that the
       automatic match leaves it alone. */
    if (!markedForItsLink(stored) && markedForItsLink(row)) {
      row = { ...row, matchedFrom: { ...row.matchedFrom!, byHand: true } as Row['matchedFrom'] };
    }
    cast.characters[at] = row;
    try {
      await writeJsonAtomic(castJsonPath(bookDir), cast);
    } catch (e) {
      await kept?.undo?.();
      throw e;
    }
    return shown;
  });
}

/** Before X's write: finds her followers, marks the old ones, keeps what must not change. A follower
    who cannot be read or written is named in `failed` and stops nothing. Throws when X is gone or the
    library cannot be scanned. `keep`: X is about to lose a voice and nobody follows her afterwards (an
    analysis, decision 16), so every follower stores what she plays. The caller holds no book-op and
    no cast lock. */
export async function findFollowers(p: {
  bookId: string;
  characterId: string;
  keep?: true;
  /** Of the followers' books, those this change does not reach: nothing is read or written there. */
  leave?: (dirs: string[]) => Promise<ReadonlySet<string>>;
}): Promise<Followers> {
  return prepareFollowers(await lookUpFollowers(p), p.leave);
}

/** The reading half of `findFollowers`: it writes nothing. */
export interface Look {
  bookId: string;
  characterId: string;
  dir: string;
  /** The rows of X's book, X among them. */
  rows: Row[];
  x: Row;
  scan: VoiceScan;
  books: { dir: string; rows: Row[] }[];
  chain: Awaited<ReturnType<typeof chainFollowers>>;
  keep?: true;
}

export async function lookUpFollowers(p: {
  bookId: string;
  characterId: string;
  keep?: true;
}): Promise<Look> {
  const book = await findBookByBookId(p.bookId);
  if (!book) throw new CharacterGoneError();
  let rows = await rowsIn(book.bookDir);
  /* An analysis can ask about a book whose rows still wait to be written into its cast.json. */
  if (p.keep && !rows.length) {
    rows =
      (await readJson<{ characters?: Row[] }>(castReuseCarryoverJsonPath(book.bookDir)))
        ?.characters ?? [];
  }
  const x = rows.find((c) => c.id === p.characterId);
  if (!x) throw new CharacterGoneError();

  const scan = await scanVoiceHolders(book.bookDir, x, voiceHeldBy(x));
  const own = { dir: resolve(book.bookDir), bookId: p.bookId, rows };
  const books = [own, ...scan.books];
  /* Every row of the chain, on her voice or not: one with nothing stored holds no voice. A row that
     declined her book is no follower, and neither are those behind her. */
  const chain = await chainFollowers(
    own.dir,
    x,
    (y) => {
      const declined = y.declinedVoiceFrom ?? [];
      const from = (y.matchedFrom as Row['matchedFrom'])?.bookId;
      return !declined.includes(p.bookId) && !(from && declined.includes(from));
    },
    books,
    new Set(x.declinedVoiceFrom ?? []),
    async (dir) => followableHistory(await scan.histories(dir)),
    rows,
    undefined,
    p.bookId,
  );
  return {
    bookId: p.bookId,
    characterId: p.characterId,
    dir: own.dir,
    rows,
    x,
    scan,
    books: books as Look['books'],
    chain,
    keep: p.keep,
  };
}

/** The writing half: the marks, and what a follower who must stay keeps. */
export async function prepareFollowers(
  look: Look,
  leave?: (dirs: string[]) => Promise<ReadonlySet<string>>,
): Promise<Followers> {
  const { scan, books, chain } = look;
  const facts = {
    confirmed: await readBookCastConfirmed(look.dir),
    language: scan.language,
    keep: look.keep,
  };

  const left = leave && (await leave(chain.map((c) => resolve(c.dir))));
  const out: Followers = { scan, followers: [], failed: [] };
  for (const { dir, bookId, characterId } of chain) {
    if (left?.has(resolve(dir))) continue;
    const name = books.find((b) => b.dir === dir)?.rows.find((c) => c.id === characterId)?.name;
    const named: Named = { bookId, title: '', characterId, name: name ?? characterId };
    try {
      named.title = (await findBookByBookId(bookId))?.state.title ?? '';
      const shown = await withBookOp(bookId, ({ bookDir }) => visit(bookDir, characterId, facts));
      if (shown === BOOK_GONE || !shown) continue; // no row, no voice to keep
      out.followers.push({ ...named, shown });
    } catch (e) {
      console.warn(`[voice-follow] could not prepare ${characterId} in book ${bookId}`, e);
      out.followers.push(named);
      out.failed.push(named);
    }
  }
  return out;
}

/* What a change does to the followers: a clear takes their lent voice away, `keep` leaves them what
   they play, and otherwise they take the new voice: `qwen` when it brings a Qwen voice, `designed`
   when that is a designed one. */
export type FollowerChange = 'clear' | 'keep' | { qwen: boolean; designed: boolean };

export interface LastVoiceChange {
  look: Look;
  /** X leaves the file of her voice: another voice, none, or her row goes. */
  leaves: boolean;
  followers: FollowerChange;
}

/* Is the Qwen voice stored on her own, so that the change leaves it? */
async function ownQwen(row: Row, linked: Row, bookDir: string): Promise<boolean> {
  if (!row.overrideTtsVoices?.qwen) return false;
  if (markedForItsLink(row)) return !lentOf(row).slots.includes('qwen');
  const mark = await lentBefore(row, linked, await readBookState(bookDir), false);
  return !mark || !lentOf({ ...row, linkedVoice: mark }).slots.includes('qwen');
}

/* Does this follower, whose lender takes the change, take it too, now or at her confirm? */
async function takesChange(
  row: Row,
  linked: Row,
  dir: string,
  look: Look,
  change: FollowerChange,
): Promise<boolean> {
  if (change === 'keep' || row.voiceState === 'locked') return false;
  if (change === 'clear') {
    /* Decision 11: after an Auto she keeps hers in an unconfirmed book, for good. */
    if (!(await readBookCastConfirmed(look.dir)) || !(await readBookCastConfirmed(dir))) {
      return false;
    }
  } else {
    if (!change.qwen) return false;
    const language = stateLanguage(await readBookState(dir));
    if (change.designed && differentLanguage(language, look.scan.language)) return false;
  }
  return !(await ownQwen(row, linked, dir));
}

/** Plan 317 part 5: would these changes leave a designed voice with no character on it? Reads only,
    so it can be asked before the first write and again under the locks. `kept`: files that the
    change leaves in use. */
export async function askLastVoice(
  changes: LastVoiceChange[],
  kept?: ReadonlySet<string>,
): Promise<LastVoice | undefined> {
  const books = new Map<string, Row[]>();
  const waiting = new Map<string, Row[]>();
  let unreadable = false;
  for (const { look } of changes) {
    for (const book of look.books) books.set(resolve(book.dir), book.rows);
    for (const book of look.scan.waiting) waiting.set(resolve(book.dir), book.rows as Row[]);
    const { unreadableDirs, lostCast, waitingHidden } = look.scan;
    unreadable ||= unreadableDirs.length > 0 || !!lostCast || !!waitingHidden;
  }

  const leaving = new Map<string, { dir: string; bookId: string; characterId: string }>();
  for (const { look, leaves } of changes) {
    if (!leaves) continue;
    const { dir, bookId, characterId } = look;
    leaving.set(rowKeyOf(bookId, characterId), { dir, bookId, characterId });
  }
  for (const { look, followers } of changes) {
    const goes = new Set([rowKeyOf(look.bookId, look.characterId)]);
    /* Nearest book first, so a lender is judged before those who follow her. */
    for (const { dir, bookId, characterId } of look.chain) {
      const at = resolve(dir);
      const stored = books.get(at)?.find((c) => c.id === characterId);
      if (!stored) continue;
      const row: Row = normaliseCastCharacter(stored);
      let takes = false;
      try {
        const linked = (await linkedCast(row))?.linked;
        takes =
          !!linked &&
          goes.has(rowKeyOf(row.matchedFrom!.bookId!, linked.id)) &&
          (await takesChange(row, linked, dir, look, followers));
        /* One who stays with nothing stored plays her voice through the link. */
        if (!takes && !row.overrideTtsVoices?.qwen) {
          const shown = await rendered(row);
          books.set(at, books.get(at)!.map((c) => (c.id === characterId ? shown : c)));
        }
      } catch (e) {
        console.warn(`[voice-follow] could not judge ${characterId} in book ${bookId}`, e);
      }
      if (!takes) continue;
      goes.add(rowKeyOf(bookId, characterId));
      leaving.set(rowKeyOf(bookId, characterId), { dir, bookId, characterId });
    }
  }

  const listed = (from: Map<string, Row[]>) => [...from].map(([dir, rows]) => ({ dir, rows }));
  const gone = [...leaving.values()];
  const answer = lastUse(gone, { books: listed(books), waiting: listed(waiting), unreadable });
  if (!answer.files.some((file) => !kept?.has(file))) return undefined;
  return {
    books: new Set(gone.map((row) => row.bookId)).size,
    ...(answer.unreadable ? { unreadable: true as const } : {}),
  };
}

/** `askLastVoice` for a write that gives every row of `rows` another voice, or none. Reads only.
    The library is not scanned when no row has a designed voice to leave and nobody follows one. */
export async function lastVoiceOf(
  rows: { bookId: string; characterId: string }[],
  followers: FollowerChange,
  kept?: ReadonlySet<string>,
): Promise<LastVoice | undefined> {
  let atStake = false;
  for (const { bookId, characterId } of rows) {
    const book = await findBookByBookId(bookId);
    if (!book) continue;
    const theirs = await rowsIn(book.bookDir);
    /* A slot that no file backs is no voice to lose. */
    const row = (await withoutDeadSlots(theirs)).find((c) => c.id === characterId);
    const file = row && designedFile(row);
    atStake =
      (!!file && !kept?.has(file)) ||
      (await followedRows(bookId, theirs, book.bookDir)).has(characterId);
    if (atStake) break;
  }
  if (!atStake) return undefined;
  const changes: LastVoiceChange[] = [];
  for (const row of rows) {
    try {
      changes.push({ look: await lookUpFollowers(row), leaves: true, followers });
    } catch (e) {
      if (!(e instanceof CharacterGoneError)) throw e;
    }
  }
  return askLastVoice(changes, kept);
}

/** A follower `keepFollowers` could not write. */
export class FollowerNotKeptError extends Error {
  constructor(
    readonly follower: Named,
    cause: unknown,
  ) {
    super('a linked character could not keep her voice', { cause });
    this.name = 'FollowerNotKeptError';
  }
}

/** "Only this book", before X's write: her direct followers keep what they play, as their own. Their
    own followers go on following them and are not touched. Answers those in a confirmed book.
    Throws when one could not be written; X must then not be changed, and those already written
    play what they played. `row`: X before her write. The caller holds no book-op and no cast lock. */
export async function keepFollowers(p: {
  bookId: string;
  characterId: string;
  row: CastCharacter & { declinedVoiceFrom?: string[] };
}): Promise<Named[]> {
  const book = await findBookByBookId(p.bookId);
  if (!book) throw new CharacterGoneError();
  const theirs = await followedRows(p.bookId, await rowsIn(book.bookDir), book.bookDir);
  const facts = {
    confirmed: await readBookCastConfirmed(book.bookDir),
    language: stateLanguage(await readBookState(book.bookDir)),
    keep: true as const,
    only: { bookId: p.bookId, characterId: p.characterId },
  };
  const out: Named[] = [];
  for (const named of theirs.get(p.characterId) ?? []) {
    if (p.row.declinedVoiceFrom?.includes(named.bookId)) continue;
    try {
      const done = await withBookOp(named.bookId, async ({ bookDir }) => {
        const shown = await visit(bookDir, named.characterId, facts);
        return shown && (await readBookCastConfirmed(bookDir));
      });
      if (done === true) out.push(named);
    } catch (e) {
      throw new FollowerNotKeptError(named, e);
    }
  }
  return out;
}

export type FollowAnswer = {
  moved: Named[];
  kept: Named[];
  failed: (Named & { canRetry: boolean })[];
};

const rowKeyOf = (bookId: string, characterId: string) => `${bookId}|${characterId}`;

/* What a render of her book plays for `shown`: the file of a Qwen voice, else the voice's name. */
function heard(shown: Row, language: string): string {
  const engine = playingEngine(shown, {
    engine: engineForModelKey(getResolvedTtsModelKey()),
    language,
  });
  if (!engine) return 'automatic';
  const slot = normaliseCastCharacter(shown).overrideTtsVoices![engine]!;
  if (engine !== 'qwen') return `${engine}:${slot.name}`;
  return slot.libraryUuid ? `qwen-${slot.libraryUuid}` : qwenStorageKey(shown, shown.id);
}

/* What is stored of her voice, and the file her Qwen voice is on. */
function storedVoice(stored: Row) {
  const row = normaliseCastCharacter(stored);
  return {
    slots: row.overrideTtsVoices ?? {},
    voiceUuid: row.voiceUuid ?? undefined,
    ttsEngine: row.ttsEngine ?? undefined,
    voiceStyle: row.voiceStyle,
    file: row.overrideTtsVoices?.qwen ? qwenStorageKey(row, row.id) : undefined,
  };
}

/* X has no voice for something `row` was lent, and the user did not clear it: her own value stands
   in on X's side, so that `takeFromLink` leaves it where it is, still lent. */
function withoutRemovals(voice: Row, row: Row): Row {
  const lent = lentOf(row);
  const held = normaliseCastCharacter(row).overrideTtsVoices ?? {};
  const next: Row = { ...voice, overrideTtsVoices: { ...voice.overrideTtsVoices } };
  const stoodIn = lent.slots.filter((engine) => {
    const slot = next.overrideTtsVoices![engine];
    return !slot?.name && !slot?.libraryUuid && slot?.provenance !== 'cloned';
  });
  for (const engine of stoodIn) {
    next.overrideTtsVoices![engine] = held[engine];
    if (engine !== 'qwen') continue;
    if (row.voiceUuid) next.voiceUuid = row.voiceUuid;
    else delete next.voiceUuid;
  }
  if (lent.voiceStyle && !next.voiceStyle) next.voiceStyle = row.voiceStyle;
  if (lent.ttsEngine && (!next.ttsEngine || stoodIn.includes(row.ttsEngine!))) {
    next.ttsEngine = row.ttsEngine;
  }
  return next;
}

/** Drops what `who` staged under the Qwen key of each of `rows`: a Keep could otherwise carry it onto
    the voice they have now. Best effort, because the change is saved. */
export async function dropPreviews(
  rows: Row[],
  who: { bookId: string; characterId: string }[],
): Promise<void> {
  try {
    for (const key of new Set(rows.map(qwenVariantBaseKey))) await dropStagedPreviews(key, who);
  } catch (e) {
    console.warn('[voice-follow] could not drop the old staged previews', e);
  }
}

interface Step {
  moved: boolean;
  kept: boolean;
  /** Something of her voice changed, so the rows below her are visited. */
  below: boolean;
}

/* One follower after X's write, under the cast lock of her book (the caller holds her book-op).
   Undefined when she is gone, declined X's book, or the row she is linked to did not change. */
function moveOne(
  bookDir: string,
  follower: Follower & { shown: Row },
  p: {
    bookId: string;
    cleared?: true;
    language: string | undefined;
    changed: Set<string>;
    /** The copies made on the way down, by the file copied to: the file it was copied from. */
    copies: Map<string, string>;
    merged?: Merged;
    /** A confirm: a row with no mark that `oldLent` does not recognise is left alone. */
    markedOnly?: true;
    /** The save of a design. */
    design?: boolean;
  },
): Promise<Step | undefined> {
  const { bookId, characterId } = follower;
  return withCastLock(bookDir, async () => {
    const cast = await readJson<{ characters: Row[] }>(castJsonPath(bookDir));
    const at = cast?.characters.findIndex((c) => c.id === characterId) ?? -1;
    if (!cast || at < 0) return undefined;
    const stored = cast.characters[at];
    let row: Row = normaliseCastCharacter(stored);
    const from = row.matchedFrom;
    const source = await linkedCast(row, p.merged);
    if (!from?.bookId || !source) return undefined;
    if (!p.changed.has(rowKeyOf(from.bookId, source.linked.id))) return undefined;
    if (row.declinedVoiceFrom?.includes(p.bookId)) return undefined;

    const untouched: Step = { moved: false, kept: false, below: false };
    if (row.voiceState === 'locked') return { ...untouched, kept: true };
    const x = await findBookByBookId(p.bookId);
    if (!x || !(await readBookCastConfirmed(x.bookDir))) return untouched;
    if (!(await readBookCastConfirmed(bookDir))) return untouched;

    if (p.markedOnly && !markedForItsLink(row)) {
      const unmarked: Row = { ...row };
      delete unmarked.linkedVoice; // a mark for an earlier link must not stop `oldLent`
      const [seen, lender] = await labelled([unmarked, source.linked]);
      const mark = oldLent(seen, lender);
      /* Not written to; the rows below her are still visited. */
      if (!mark) return { ...untouched, below: true };
      row = { ...row, linkedVoice: mark };
      cast.characters[at] = row;
    }

    const state = await readBookState(bookDir);
    if (!state) throw new Error(`no state.json for book ${bookId}`);
    const language = bookStateLanguage(state);
    /* Her own voice, designed and never saved, whose file is not there: the follow step leaves such
       a row alone (decision 14). She goes on playing what the link gives her. */
    if (
      row.voiceUuid &&
      !row.overrideTtsVoices?.qwen &&
      row.voiceUuid !== source.linked.voiceUuid &&
      row.voiceUuid !== row.linkedVoice?.voiceUuid &&
      !(await voiceFileThere(`qwen-${row.voiceUuid}`))
    ) {
      const moved = heard(follower.shown, language) !== heard(await rendered(row), language);
      /* A preview of hers is staged under this uuid. */
      if (moved) await dropPreviews([row], [{ bookId, characterId }]);
      return { moved, kept: false, below: moved };
    }
    const link = { bookId: from.bookId, characterId: source.linked.id };
    const prepared = await prepareLink({
      rows: cast.characters,
      characterId,
      language,
      linked: source.linked,
      target: { ...link, rows: source.rows },
      byHand: false,
      follow: true,
      shown: follower.shown,
    });
    for (const [to, original] of prepared.copies) p.copies.set(to, original);
    /* A copy of a voice is that voice: she, and those behind her, do not take another one. */
    const voiceOf = (key: string | undefined) => (key && p.copies.get(key)) ?? key;
    try {
      const voice = p.cleared ? prepared.voice : withoutRemovals(prepared.voice, prepared.row);
      const taken = takeFromLink(
        prepared.row,
        voice,
        /* The link keeps the id it names, which can be one that was renamed since. */
        { bookId: from.bookId, characterId: from.characterId ?? source.linked.id },
        prepared.context,
      );
      let next: Row = withLinkId(prepared.row, taken, prepared.voiceId);
      const before = storedVoice(row);
      const after = storedVoice(next);

      /* A designed voice has one language in its file (#7011): another one does not reach her. */
      const slot = after.slots.qwen;
      if (
        differentLanguage(stateLanguage(state), p.language) &&
        hasAnyVoice(follower.shown) &&
        slot?.name &&
        !slot.libraryUuid &&
        !hasClonedProvenance(next, 'qwen') &&
        voiceOf(after.file) !== voiceOf(storedVoice(follower.shown).file)
      ) {
        await prepared.undo();
        return { ...untouched, kept: true };
      }

      const stays =
        voiceOf(heard(follower.shown, language)) ===
        voiceOf(heard(await rendered(next), language));
      const own = holdsOwnVoice(next, source.linked.voiceUuid);
      /* A design does not put its voice behind one of her own where she has no Qwen voice: with
         its uuid on her row, a later design of hers would write his file. */
      if (p.design && stays && own && !before.slots.qwen && after.slots.qwen) {
        await prepared.undo();
        return { ...untouched, kept: true };
      }
      const write = !isDeepStrictEqual(before, after);
      if (write) {
        if (!markedForItsLink(stored)) {
          next = { ...next, matchedFrom: { ...next.matchedFrom!, byHand: true } as Row['matchedFrom'] };
        }
        cast.characters[at] = next;
        await writeJsonAtomic(castJsonPath(bookDir), cast);
      } else {
        await prepared.undo();
      }

      /* Only for one who takes another voice. With nothing stored, the voice she had is the one a
         render gave her. */
      if (write && voiceOf(storedVoice(follower.shown).file) !== voiceOf(after.file)) {
        await dropPreviews([row, follower.shown], [{ bookId, characterId }]);
      }
      return { moved: !stays, kept: stays && own, below: write || !stays };
    } catch (e) {
      await prepared.undo();
      throw e;
    }
  });
}

/* Can the same action move her a second time? Only with her mark: without one, nothing on disk says
   any more that her voice came from X. Read without the lock, which may be what failed. */
async function marked(bookId: string, characterId: string): Promise<boolean> {
  try {
    const book = await findBookByBookId(bookId);
    const row = book && (await rowsIn(book.bookDir)).find((c) => c.id === characterId);
    return !!row && markedForItsLink(row);
  } catch {
    return false;
  }
}

/** After X's write has landed. `cleared`: the user took the voice away. `merged`: the id a merge
    folded into X, whose followers these are. Goes down the chain, nearest
    book first, reading every voice from disk under the follower's lock. The branch below a follower
    stops when nothing of hers changed or when she could not be written. The caller holds no book-op
    and no cast lock. */
export async function followChange(p: {
  bookId: string;
  characterId: string;
  followers: Followers;
  cleared?: true;
  merged?: string;
  markedOnly?: true;
  design?: boolean;
}): Promise<FollowAnswer> {
  const out: FollowAnswer = { moved: [], kept: [], failed: [] };
  const changed = new Set([rowKeyOf(p.bookId, p.characterId)]);
  const facts = {
    bookId: p.bookId,
    cleared: p.cleared,
    language: p.followers.scan.language,
    changed,
    copies: new Map<string, string>(),
    merged: p.merged ? { bookId: p.bookId, from: p.merged, to: p.characterId } : undefined,
    markedOnly: p.markedOnly,
    design: p.design,
  };
  for (const follower of p.followers.followers) {
    const { shown, ...named } = follower;
    const { bookId, characterId } = named;
    const fail = async () =>
      out.failed.push({ ...named, canRetry: await marked(bookId, characterId) });
    /* With no picture of her from before X's write, what she must keep is not known. */
    if (!shown) {
      await fail();
      continue;
    }
    try {
      const step = await withBookOp(bookId, ({ bookDir }) =>
        moveOne(bookDir, { ...named, shown }, facts),
      );
      if (step === BOOK_GONE || !step) continue;
      if (step.below) changed.add(rowKeyOf(bookId, characterId));
      if (step.moved) out.moved.push(named);
      if (step.kept) out.kept.push(named);
    } catch (e) {
      console.warn(`[voice-follow] could not move ${characterId} in book ${bookId}`, e);
      await fail();
    }
  }
  return out;
}

/* The rows of the book `bookId` that a row of some book is linked to, with those who are. Casts
   only: the library scan is `findFollowers`', and is run for these rows alone. */
export async function followedRows(
  bookId: string,
  rows: Row[],
  bookDir: string,
): Promise<Map<string, Named[]>> {
  const resolver = buildCastResolver<Row>(rows, followableHistory(await loadCastIdHistory(bookDir)));
  const out = new Map<string, Named[]>();
  for (const book of await collectBooks()) {
    let theirs: Row[];
    try {
      theirs = await rowsIn(book.bookDir);
    } catch (e) {
      console.warn(`[voice-follow] could not read the cast of book ${book.state.bookId}`, e);
      continue;
    }
    for (const row of theirs) {
      if (row.matchedFrom?.bookId !== bookId) continue;
      const id = row.matchedFrom.characterId ?? row.id;
      const followed = rows.find((c) => c.id === id) ?? resolver.resolve(id)?.character;
      if (!followed) continue;
      const named = {
        bookId: book.state.bookId,
        title: book.state.title,
        characterId: row.id,
        name: row.name ?? row.id,
      };
      out.set(followed.id, [...(out.get(followed.id) ?? []), named]);
    }
  }
  return out;
}

/* The linked row `characterId` takes the present values of the row she is linked to, where hers are
   lent: one step of the walk, as if that row had just changed. */
async function takePresent(
  bookId: string,
  characterId: string,
  copies: Map<string, string>,
): Promise<{ named: Named; step: Step } | undefined> {
  const done = await withBookOp(bookId, async ({ bookDir, state }) => {
    const stored = (await rowsIn(bookDir)).find((c) => c.id === characterId);
    if (!stored) return undefined;
    const row: Row = normaliseCastCharacter(stored);
    const lenderId = row.matchedFrom?.bookId;
    const source = await linkedCast(row);
    const lender = lenderId ? await findBookByBookId(lenderId) : null;
    if (!lenderId || !source || !lender) return undefined;
    const named = { bookId, title: state.title, characterId, name: row.name ?? characterId };
    const step = await moveOne(
      bookDir,
      { ...named, shown: await rendered(row) },
      {
        bookId: lenderId,
        language: stateLanguage(await readBookState(lender.bookDir)),
        changed: new Set([rowKeyOf(lenderId, source.linked.id)]),
        copies,
        markedOnly: true,
      },
    );
    return step && { named, step };
  });
  return done === BOOK_GONE ? undefined : done;
}

/** After the cast of `bookId` was confirmed: every linked row of the book takes what the row she is
    linked to has by now, then the followers of the book's rows move. Nothing is removed. Best
    effort, because the confirm is saved: it never throws, and no try again is offered, since a
    second confirm does nothing. The caller holds no book-op and no cast lock. */
export async function followConfirm(bookId: string): Promise<FollowAnswer> {
  const moved = new Map<string, Named>();
  const kept = new Map<string, Named>();
  const failed = new Map<string, Named>();
  const add = (to: Map<string, Named>, who: Named) =>
    to.set(rowKeyOf(who.bookId, who.characterId), who);
  try {
    const book = await findBookByBookId(bookId);
    if (!book) return { moved: [], kept: [], failed: [] };
    const rows = await rowsIn(book.bookDir);

    /* Before anything moves, as for any change: an unmarked follower is known by the file she
       shares. */
    const lookups: { characterId: string; followers: Followers }[] = [];
    for (const [characterId, theirs] of await followedRows(bookId, rows, book.bookDir)) {
      try {
        lookups.push({ characterId, followers: await findFollowers({ bookId, characterId }) });
      } catch (e) {
        console.warn(`[voice-follow] could not look up the followers of ${characterId}`, e);
        for (const who of theirs) add(failed, who);
      }
    }

    const copies = new Map<string, string>();
    for (const row of rows) {
      if (!row.matchedFrom?.bookId) continue;
      try {
        const done = await takePresent(bookId, row.id, copies);
        if (done?.step.moved) add(moved, done.named);
        if (done?.step.kept) add(kept, done.named);
      } catch (e) {
        console.warn(`[voice-follow] could not move ${row.id} in book ${bookId}`, e);
        add(failed, { bookId, title: book.state.title, characterId: row.id, name: row.name ?? row.id });
      }
    }

    for (const { characterId, followers } of lookups) {
      const answer = await followChange({ bookId, characterId, followers, markedOnly: true });
      for (const who of answer.moved) add(moved, who);
      for (const who of answer.kept) add(kept, who);
      for (const { canRetry: _, ...who } of answer.failed) add(failed, who);
    }
  } catch (e) {
    console.warn(`[voice-follow] could not follow the confirm of book ${bookId}`, e);
  }
  return {
    moved: [...moved.values()],
    kept: [...kept.values()],
    failed: [...failed.values()].map((who) => ({ ...who, canRetry: false })),
  };
}

/* The Keep of a design (qwen-voice.ts, promote-voice): it can change X's voice by itself. */
setKeepFollowStep(async ({ bookId, characterId, bookDir, rows }) => {
  if (!(await followedRows(bookId, rows, bookDir)).has(characterId)) return undefined;
  const followers = await findFollowers({ bookId, characterId });
  return () => followChange({ bookId, characterId, followers, design: true });
});
