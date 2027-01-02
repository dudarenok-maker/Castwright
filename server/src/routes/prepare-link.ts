/* Plan 317 part 2, "What happens before `takeFromLink`". `takeFromLink` trusts the rows it is
   given. The hand link, the automatic match and the follow step all make them ready here, so that
   no voice is lost and no clone is lent. No cast.json is written. The caller holds the cast lock of
   her book, or, like a cast save, runs this before the lock and takes the result only while her row
   on disk is still the one it was made from. */
import type { CharacterOutput } from '../handoff/schemas.js';
import { loadCastIdHistory } from '../store/cast-id-history.js';
import { buildCastResolver } from '../store/cast-resolve.js';
import { castAsRendered } from '../tts/cast-as-rendered.js';
import { characterHasClonedSlot, hasClonedProvenance } from '../tts/clone-engines.js';
import {
  createWorkspaceCastLoader,
  voiceFileThere,
} from '../tts/hydrate-reused-voice-workspace.js';
import { markLinkedCloneSlots } from '../tts/mark-linked-clone-slots.js';
import { engineForModelKey } from '../tts/model-keys.js';
import { normaliseCastCharacter } from '../tts/normalise-cast-character.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import { asLinkTarget, hasSlot, withoutDeadSlots } from '../workspace/borrowed-voice-link.js';
import {
  lendCopy,
  lendDeclined,
  lentOf,
  oldLent,
  ownValue,
  type RenderContext,
  type takeFromLink,
} from '../workspace/linked-voice.js';
import { castJsonPath, castReuseCarryoverJsonPath } from '../workspace/paths.js';
import { findBookByBookId } from '../workspace/scan.js';
import { readUntouchedCopy } from '../workspace/separated-voices.js';
import { readJson } from '../workspace/state-io.js';
import { getResolvedTtsModelKey } from '../workspace/user-settings.js';
import { CharacterGoneError } from '../workspace/voice-uuid-fork.js';
import { mintVoiceCopy, onCopy, VoiceFilesMissingError, type VoiceCopy } from './qwen-voice.js';

export type Row = Parameters<typeof takeFromLink>[0] & {
  matchedFrom?: CharacterOutput['matchedFrom'] & { bookId?: string };
  declinedVoiceFrom?: string[];
};

export const LINK_VOICE_UNREADABLE =
  "Couldn't read this voice's details just now, so the link wasn't saved. Try again in a moment.";

/** A My voices entry could not be read: answer `LINK_VOICE_UNREADABLE` with a 503. */
export class LinkVoiceUnreadableError extends Error {
  constructor() {
    super(LINK_VOICE_UNREADABLE);
    this.name = 'LinkVoiceUnreadableError';
  }
}

export interface PrepareLinkInput {
  /** The cast of her book, as the caller read it under its locks. */
  rows: Row[];
  characterId: string;
  /** The language of her book (`bookStateLanguage`). */
  language: string;
  /** The row she is linked to now; absent when it cannot be found. */
  linked?: Row;
  /** The new character: its book, and that book's cast. */
  target: { bookId: string; characterId: string; rows: Row[] };
  /** A hand link (decision 14): it replaces a never saved voice of hers whose file is missing. The
      automatic match and the follow step leave such a voice on her. */
  byHand: boolean;
  /** A hand link back to the book she declined (decision 18): her designed Qwen voice is lent. */
  declined?: boolean;
  /** The automatic match: every value on her row is her own already (the caller stored what came
      through the old link), so the row is not judged against any old link. */
  allOwn?: boolean;
  /** The follow step. The row she is linked to has moved already, so she is not judged against it
      (that was done before the move), and a link that names the target does not mean she is on his
      file: a voice of her own on the file he moved to gets its copy. */
  follow?: true;
  /** Her row as a render shows it, when it had to be read earlier (step 19b). */
  shown?: Row;
}

export interface Prepared {
  /** The row to hand to `takeFromLink`, with its old `matchedFrom`. */
  row: Row;
  /** The new character's row as a render shows it, clones relabelled. */
  voice: Row;
  /** For the book of `row`. */
  context: RenderContext;
  /** The link id of the new character's row as it is now. */
  voiceId: string;
  /** Each file a voice of hers was copied to, with the one it was copied from: the same voice. */
  copies: [to: string, from: string][];
  /** Removes a file that was copied, if the caller's write fails. */
  undo: () => Promise<void>;
}

/* Copies of `rows` in which a linked copy of a clone is labelled as one. The labels are for
   deciding and rendering only: nothing the caller saves is taken from these copies. */
export async function labelled(rows: Row[]): Promise<Row[]> {
  const copies = rows.map((row) => structuredClone(normaliseCastCharacter(row)));
  let unreadable: string | undefined;
  await markLinkedCloneSlots(copies, undefined, {
    failClosed: true,
    onUnreadable: (uuid) => {
      unreadable ??= uuid;
    },
  });
  if (unreadable) {
    console.warn(
      `[prepare-link] voice-library entry ${unreadable} unreadable with its bytes on disk; link refused`,
    );
    throw new LinkVoiceUnreadableError();
  }
  return copies;
}

/* The row as a render shows it, clones relabelled. The loader does not fail closed, so that an
   entry it cannot read reaches `labelled` and refuses the link. */
export async function rendered(row: Row): Promise<Row> {
  const [shown] = await castAsRendered([row], createWorkspaceCastLoader());
  return (await labelled([shown]))[0];
}

/* A designed voice on Qwen: not a clone and not a My voice. */
const designed = (row: Row): boolean => {
  const slot = row.overrideTtsVoices?.qwen;
  return !!slot?.name && !slot.libraryUuid && !hasClonedProvenance(row, 'qwen');
};

/* The file the row's own Qwen voice is on; none when it stores no voice there. */
function qwenFile(stored: Row): string | undefined {
  const row = normaliseCastCharacter(stored);
  const entry = row.overrideTtsVoices?.qwen?.libraryUuid;
  if (entry) return `qwen-${entry}`;
  return row.voiceUuid || hasSlot(row) ? qwenStorageKey(row, row.id) : undefined;
}

export async function rowIn(bookId: string, characterId: string): Promise<Row | undefined> {
  try {
    const book = await findBookByBookId(bookId);
    if (!book) return undefined;
    const cast =
      (await readJson<{ characters?: Row[] }>(castJsonPath(book.bookDir))) ??
      (await readJson<{ characters?: Row[] }>(castReuseCarryoverJsonPath(book.bookDir)));
    const rows = cast?.characters ?? [];
    return (
      rows.find((c) => c.id === characterId) ??
      buildCastResolver<Row>(rows, await loadCastIdHistory(book.bookDir)).resolve(characterId)
        ?.character
    );
  } catch {
    return undefined; // the chain ends at a book that cannot be read
  }
}

/* The rows above `start` in its link chain. */
async function rowsAbove(start: Row, bookId: string): Promise<Row[]> {
  const above: Row[] = [];
  const seen = new Set([`${bookId}|${start.id}`]);
  for (let at = start; ;) {
    const from = at.matchedFrom;
    if (!from?.bookId || at.declinedVoiceFrom?.includes(from.bookId)) return above;
    const next = await rowIn(from.bookId, from.characterId ?? at.id);
    if (!next || seen.has(`${from.bookId}|${next.id}`)) return above;
    seen.add(`${from.bookId}|${next.id}`);
    above.push(next);
    at = next;
  }
}

export async function prepareLink(input: PrepareLinkInput): Promise<Prepared> {
  const { rows, characterId, language, linked, target, byHand } = input;
  const at = rows.findIndex((c) => c.id === characterId);
  const targetAt = target.rows.findIndex((c) => c.id === target.characterId);
  if (at < 0 || targetAt < 0) throw new CharacterGoneError();

  /* The new character first: an entry that cannot be read refuses the link before any copy. */
  const him = asLinkTarget(target.rows[targetAt], target.rows);
  const theirs = await withoutDeadSlots(target.rows.map((c, i) => (i === targetAt ? him : c)));
  const voice = await rendered(theirs[targetAt]);
  await labelled([him]);
  const cloneAhead = characterHasClonedSlot(voice);

  let row: Row = structuredClone(normaliseCastCharacter(rows[at]));
  const [seen] = await labelled([row]);
  /* A linked copy of a clone is hers: nothing of it stays lent. */
  const linkedCopy = hasClonedProvenance(seen, 'qwen') && !hasClonedProvenance(row, 'qwen');
  if (linkedCopy) row = ownValue(row, 'qwen');

  /* 1. A row saved before the mark existed is judged against the row it is linked to now. */
  if (input.allOwn) {
    delete row.linkedVoice;
  } else if (linked && !input.follow) {
    const mark = oldLent(seen, (await labelled([linked]))[0]);
    if (mark) row = { ...row, linkedVoice: mark };
  }

  /* 2. A uuid with no slot: one that came through the link goes; any other is a voice designed for
     her and never saved, and gets its slot. */
  if (row.voiceUuid && !row.overrideTtsVoices?.qwen) {
    if (row.voiceUuid === linked?.voiceUuid || row.voiceUuid === row.linkedVoice?.voiceUuid) {
      delete row.voiceUuid;
    } else if (!byHand || (await voiceFileThere(`qwen-${row.voiceUuid}`))) {
      row.overrideTtsVoices = {
        ...row.overrideTtsVoices,
        qwen: { name: `qwen-${row.voiceUuid}` },
      };
    } else if (!cloneAhead) {
      delete row.voiceUuid; // decision 14: a hand link replaces a voice with no file
    }
  }

  /* 3. No slot that names a voice it only borrowed and whose file is gone. */
  row = (await withoutDeadSlots(rows.map((c, i) => (i === at ? row : c))))[at];
  const newLink = { bookId: target.bookId, characterId: target.characterId };
  const unlinked = !row.matchedFrom;
  if (input.declined) row = lendDeclined(row, newLink);
  if (byHand && unlinked && row.voiceUuid) {
    /* Decision 19: an untouched "Don't reuse" copy is lent, also on the way back to the book she
       declined: so is a ready-made voice the record names. A linked copy of a clone is not. */
    const copy = await readUntouchedCopy(row.voiceUuid);
    if (copy) row = lendCopy(row, newLink, linkedCopy ? { ...copy, designed: false } : copy);
  }

  const undos: Array<() => Promise<void>> = [];
  const copies: Prepared['copies'] = [];
  const undo = async (): Promise<void> => {
    for (const u of undos) {
      await u().catch((e) => console.warn('[prepare-link] could not remove a copied voice', e));
    }
  };
  /* `on` moved to a copy of its Qwen voice, emotions included, with no group root: a root would
     put her in that row's group. With no file to copy it stays as it is. */
  const onOwnCopy = async (on: Row): Promise<Row> => {
    let copy: VoiceCopy;
    const from = qwenStorageKey(on, on.id);
    try {
      copy = await mintVoiceCopy(from, true, true);
    } catch (e) {
      if (e instanceof VoiceFilesMissingError) return on;
      throw e;
    }
    undos.push(copy.undo);
    copies.push([copy.key, from]);
    return onCopy(on, on.overrideTtsVoices?.qwen ?? undefined, copy) as Row;
  };

  try {
    const keeps = (): boolean =>
      designed(row) && (cloneAhead || !lentOf(row).slots.includes('qwen'));

    /* 4. A voice she keeps gets a uuid: without one its file goes by `voiceId`, which the link
       changes. */
    if (keeps() && !row.voiceUuid) row = await onOwnCopy(row);

    /* 5. A kept voice on the file that the new character, or one above him, plays. */
    const linkedToHim =
      !input.follow &&
      row.matchedFrom?.bookId === target.bookId &&
      row.matchedFrom?.characterId === target.characterId;
    if (keeps() && row.voiceUuid && !linkedToHim) {
      const file = qwenFile(row);
      const others = [him, ...(await rowsAbove(him, target.bookId))];
      if (others.some((o) => qwenFile(o) === file)) row = await onOwnCopy(row);
    }

    /* 6, 7. Her row and his as a render shows them, clones relabelled. */
    let shown = input.shown ? (await labelled([input.shown]))[0] : await rendered(row);
    /* With a clone ahead she also keeps a voice she only has through the link. */
    if (cloneAhead && !row.overrideTtsVoices?.qwen && designed(shown) && !shown.voiceUuid) {
      shown = await onOwnCopy(shown);
    }

    return {
      row,
      voice,
      context: { engine: engineForModelKey(getResolvedTtsModelKey()), language, shown },
      voiceId: him.voiceId ?? him.id,
      copies,
      undo,
    };
  } catch (e) {
    await undo();
    throw e;
  }
}
