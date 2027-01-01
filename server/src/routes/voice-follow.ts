/* Plan 317 part 3, the follow step: "X has another voice now. Who changes with her?" This file holds
   what happens BEFORE X's write. `findFollowers` finds the rows whose link chain leads to X and
   writes what can only be written while X is still on her old voice: the mark of a follower saved
   before the mark existed (once X has moved, the shared file that proves it is gone), and the voice
   of a follower who has none stored and must not change. It is called with no book-op and no cast
   lock held and takes one book at a time. */
import { resolve } from 'node:path';
import { resolveReusedVoiceFields } from '../tts/hydrate-reused-voice.js';
import { createWorkspaceCastLoader } from '../tts/hydrate-reused-voice-workspace.js';
import { hasClonedProvenance } from '../tts/clone-engines.js';
import { engineForModelKey } from '../tts/model-keys.js';
import { normaliseCastCharacter } from '../tts/normalise-cast-character.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import { loadCastIdHistory } from '../store/cast-id-history.js';
import { buildCastResolver } from '../store/cast-resolve.js';
import { BOOK_GONE, withBookOp } from '../workspace/book-op-lock.js';
import { withCastLock } from '../workspace/cast-lock.js';
import { markedForItsLink, markFilled, oldLent, playingEngine } from '../workspace/linked-voice.js';
import { castJsonPath } from '../workspace/paths.js';
import { bookStateLanguage, findBookByBookId } from '../workspace/scan.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { getResolvedTtsModelKey } from '../workspace/user-settings.js';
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
import { labelled, rendered, type Row as LinkRow } from './prepare-link.js';
import { mintVoiceCopy, onCopy, VoiceFilesMissingError, type VoiceCopy } from './qwen-voice.js';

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

/* The row she is linked to, from the file it is in now, through a renamed id. */
async function linkedRow(row: Row): Promise<Row | undefined> {
  const { bookId, characterId } = row.matchedFrom ?? {};
  if (!bookId) return undefined;
  const book = await findBookByBookId(bookId);
  if (!book) return undefined;
  const rows = (await readHeldCast<{ characters?: Row[] }>(book.bookDir)).cast?.characters ?? [];
  const id = characterId ?? row.id;
  return (
    rows.find((c) => c.id === id) ??
    buildCastResolver<Row>(rows, await loadCastIdHistory(book.bookDir)).resolve(id)?.character
  );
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

/* One follower, under the cast lock of her book (the caller holds her book-op). Answers her row as a
   render shows it, or undefined
   when she is gone. */
function visit(
  bookDir: string,
  characterId: string,
  x: { confirmed: boolean; language: string | undefined },
): Promise<Row | undefined> {
  return withCastLock(bookDir, async () => {
    const cast = await readJson<{ characters: Row[] }>(castJsonPath(bookDir));
    const at = cast?.characters.findIndex((c) => c.id === characterId) ?? -1;
    if (!cast || at < 0) return undefined;
    const stored = cast.characters[at];
    let row: Row = structuredClone(normaliseCastCharacter(stored));
    const linked = await linkedRow(row);
    let changed = false;

    if (!markedForItsLink(row) && linked) {
      const unmarked: Row = { ...row };
      delete unmarked.linkedVoice; // a mark for an earlier link must not stop `oldLent`
      const [seen, lender] = await labelled([unmarked, linked]);
      const mark = oldLent(seen, lender);
      if (mark) {
        row = { ...row, linkedVoice: mark };
        changed = true;
      }
    }

    const shown = await rendered(row);
    const state = await readBookState(bookDir);
    const mustStay =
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
    library cannot be scanned. The caller holds no book-op and no cast lock. */
export async function findFollowers(p: {
  bookId: string;
  characterId: string;
}): Promise<Followers> {
  const book = await findBookByBookId(p.bookId);
  if (!book) throw new CharacterGoneError();
  const rows = await rowsIn(book.bookDir);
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
    scan.histories,
    rows,
    undefined,
    p.bookId,
  );
  const facts = {
    confirmed: await readBookCastConfirmed(book.bookDir),
    language: scan.language,
  };

  const out: Followers = { scan, followers: [], failed: [] };
  for (const { dir, bookId, characterId } of chain) {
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
