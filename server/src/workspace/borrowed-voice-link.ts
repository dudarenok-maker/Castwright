/* #6243: a voice link that an old "Assign" left on a row. It names another character's voice but
   holds no voice, and a design of the row would write to that character's voice through it. */
import { opendir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hasClonedProvenance } from '../tts/clone-engines.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import { qwenVoicePtPath } from './paths.js';
import { existsOnRecheck } from './rename-optional.js';

export interface BorrowableRow {
  id: string;
  voiceId?: string;
  /** #6283: marks the link as real while it equals `voiceId`. */
  sharedVoiceId?: string;
  /** #6283: the row was given a voice of its own while it shared one. While this equals
      `voiceId`, that id only says where its file is: no write to the id reaches the row. */
  ownVoiceId?: string;
  voiceUuid?: string;
  voiceState?: string;
  matchedFrom?: { bookId?: string } | null;
  matchFactors?: unknown;
  /** Plan 317: which values came through `matchedFrom`. It goes with the link. */
  linkedVoice?: unknown;
  overrideTtsVoices?: { qwen?: { name?: string; libraryUuid?: string } } | null;
  overrideTtsVoice?: { engine: string; name?: string } | null;
}

/* The singular overrideTtsVoice is the old format; the render still counts it (voice-mapping.ts). */
export const hasSlot = (r: BorrowableRow): boolean =>
  !!(
    r.overrideTtsVoices?.qwen?.name ||
    r.overrideTtsVoices?.qwen?.libraryUuid ||
    (r.overrideTtsVoice?.engine === 'qwen' && r.overrideTtsVoice.name)
  );

/** Does this row carry a link that is not its voice? True while its own-voice mark names its link
    id. Otherwise: does it carry a link it only borrowed? Never true for a link that names a book,
    for a row whose link id is its own, or for a row whose shared-voice mark names its link id.
    The browser has the same rule (src/lib/voice-status.ts). */
export function borrowsVoiceLink(row: BorrowableRow, rows: BorrowableRow[]): boolean {
  if ((row.voiceId ?? row.id) === row.id) return false;
  if (row.ownVoiceId === row.voiceId) return true;
  if (row.sharedVoiceId === row.voiceId || row.matchedFrom?.bookId) return false;
  if (row.matchedFrom) return true;
  return rows.some(
    (o) =>
      o.id !== row.id &&
      (o.id === row.voiceId ||
        (o.voiceId === row.voiceId &&
          (!!o.matchedFrom?.bookId ||
            (hasSlot(o) && (!hasSlot(row) || (!!o.voiceUuid && slotOnLinkFile(row))))))),
  );
}

/** The row without its link. The caller has checked `borrowsVoiceLink`. */
export function withoutVoiceLink<T extends BorrowableRow>(row: T): T {
  const next = { ...row };
  delete next.voiceId;
  delete next.sharedVoiceId;
  delete next.ownVoiceId;
  delete next.matchedFrom;
  delete next.linkedVoice;
  delete next.matchFactors;
  if (next.voiceState === 'reused') next.voiceState = 'generated';
  return next;
}

/** #6283: the row as a series rebaseline reads it. The rebaseline puts a row with a voice of its
    own back on the shared voice, so its own-voice mark does not count there. */
export function asRejoining<T extends BorrowableRow>(row: T): T {
  return row.ownVoiceId ? { ...row, ownVoiceId: undefined } : row;
}

/** #6283: the user gave this row a voice of its own. A row on a shared voice (its mark counts)
    leaves the share; `voiceId` stays, as a row with no `voiceUuid` renders from the file under it.
    Any other row is returned as it is. The browser has the same function. */
export function withOwnVoice<T extends BorrowableRow>(row: T): T {
  if (!row.sharedVoiceId || row.sharedVoiceId !== row.voiceId) return row;
  const next = { ...row, ownVoiceId: row.voiceId };
  delete next.sharedVoiceId;
  return next;
}

/** The own-voice mark goes with the last voice: on a row with no link whose mark names her own id,
    once no slot is left. Otherwise the next pick for the series puts a voice on her, which then
    counts as chosen by her. Her uuid goes with it, or the next design's Save would pass her over as
    a row on another voice. A mark on another id stays (a row that left a share, #6283). */
export function withoutSpentOwnMark<T extends BorrowableRow>(row: T): T {
  if (row.matchedFrom || row.ownVoiceId !== row.id || (row.voiceId ?? row.id) !== row.id) return row;
  const slots: Array<{ name?: string; libraryUuid?: string } | undefined> = Object.values(
    row.overrideTtsVoices ?? {},
  );
  if (slots.some((s) => s?.name || s?.libraryUuid) || row.overrideTtsVoice?.name) return row;
  const next = { ...row };
  delete next.ownVoiceId;
  delete next.voiceUuid;
  return next;
}

/** The id this row's voice is written under: its own when its link is only borrowed. */
export function voiceLinkId(row: BorrowableRow, rows: BorrowableRow[]): string {
  return borrowsVoiceLink(row, rows) ? row.id : (row.voiceId ?? row.id);
}

/** A designed slot with no uuid: the row renders from the file under `voiceId`, whatever the slot
    is called. A cloned slot is never one, even with its library id missing. */
export function slotOnLinkFile(row: BorrowableRow): boolean {
  return (
    hasSlot(row) && !row.voiceUuid && !row.overrideTtsVoices?.qwen?.libraryUuid && !hasClonedProvenance(row, 'qwen')
  );
}

/** The row as a later book may link to it: a link takes its voice id and uuid from the row, and a
    borrowed one would tie the later book to the other character. A row that renders from the file
    under the borrowed id keeps it, as only that id names its voice. */
export function asLinkTarget<T extends BorrowableRow>(row: T, rows: BorrowableRow[]): T {
  if (!borrowsVoiceLink(row, rows) || slotOnLinkFile(row)) return row;
  return { ...row, voiceId: row.id, voiceUuid: hasSlot(row) ? row.voiceUuid : undefined };
}

/** The row with no Qwen slot, in the old format or the new one. */
export function withoutQwenSlot<T extends BorrowableRow>(row: T): T {
  const next = { ...row };
  if (next.overrideTtsVoices) {
    next.overrideTtsVoices = { ...next.overrideTtsVoices };
    delete next.overrideTtsVoices.qwen;
  }
  if (next.overrideTtsVoice?.engine === 'qwen') delete next.overrideTtsVoice;
  return next;
}

/** Is there no voice file for this key? Only "not found" in a folder that opens says so: with the
    folder itself away (a drive not mounted yet, a broken junction) every voice is "not found". */
export async function voiceFileGone(key: string): Promise<boolean> {
  const file = qwenVoicePtPath(key);
  if (await existsOnRecheck(file)) return false; // #6665
  try {
    await (await opendir(dirname(file))).close();
    return true;
  } catch {
    return false;
  }
}

/** The rows as the render sees them. A design of the source used to write its slot onto every row
    that borrowed its link, so such a slot can name a voice the row has no file for: it is left
    out, and the row reads as one that needs a voice. */
export async function withoutDeadSlots<T extends BorrowableRow>(rows: T[]): Promise<T[]> {
  return Promise.all(
    rows.map(async (row) =>
      borrowsVoiceLink(row, rows) && slotOnLinkFile(row) && (await voiceFileGone(qwenStorageKey(row, row.id)))
        ? withoutQwenSlot(row)
        : row,
    ),
  );
}
