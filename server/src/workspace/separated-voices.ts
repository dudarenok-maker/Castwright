/* PR #4007 pass 13 (owner decision: a voice "Don't reuse" created is never shared
   with anyone outside the chain that moved with it) — the provenance of a voice
   uuid. A separation records the uuid it mints before any row moves onto it (and a
   decline that needed none records the decliner's own uuid), so a first design of
   that uuid is never shared, whichever row on it designs: the decliner, a follower
   that moved with it, or a same-book row on its key. Only the declining row carries
   the decline marker; this record is what covers the rest.

   One file per uuid (paths.ts separatedVoicePath): a uuid is minted once, so a separation, an
   isolation or an unconfirmed mint writes the file only as it mints the uuid (a "Don't reuse"
   separation then completes it with its copy, below, before any row moves). Later writers:
   markDeclineSeparatedVoice, which flags an existing record, or creates the empty one for a
   uuid that has none (any uuid a series mint made), and a design before Confirm by the uuid's
   only holder (clearSplitFrom). A decline of a row already on the uuid and that design each hold
   the row's book-op and cast locks; every holder of the uuid is in the decliner's chain, so those
   writes are serialised. The series rebaseline (voice-override-linked) also calls the first, on
   the new uuid it gives a "Don't reuse" voice. Nothing in a cast.json changes, so re-analysis and the analyzer grammar
   never see it. It survives a restart.

   Review pass 4 (🟠1) -- WHO a record vouches for. The record of a
   "Don't reuse" separation names no book (the uuid is shared with the followers that moved with it,
   so it proves nothing about any one row). A book-scoped mint or an isolation in an
   UNCONFIRMED book (a design before Confirm) writes an `OwnStamp` instead: the book that
   minted or isolated onto the uuid, and that book's `editEpoch` at the time. A series
   mint (a confirmed book) records nothing. Only that book, at that same epoch, may treat the uuid as its
   own (isOwnSeparatedVoice): Confirm leaves the epoch alone, but Re-parse and Start
   fresh rotate it, and another book that was later linked onto the uuid is not the
   book named. Every other reader but the rebaseline (below) asks only whether the file
   exists (isSeparatedVoice).

   PR #4109 review pass 3 (owner decision 2026-11-13) -- WHICH records are "Don't reuse"
   voices. The rebaseline (voice-override-linked) keeps apart only a "Don't reuse" voice,
   never one first designed before Confirm, so it reads isDeclineSeparatedVoiceSync: an
   empty record, or a record carrying `declined: true` (an OwnStamp, or the copy record of a
   "Don't reuse" separation). What sets the flag: a decline of a row already on an OwnStamp
   uuid (markDeclineSeparatedVoice; that decline mints nothing, so it writes no
   record of its own); an unconfirmed mint of a row that carries the decline marker, and an
   isolation of one that does or that leaves a "Don't reuse" voice (PR #4109 review pass 4,
   #6712); and the app's own copies and splits of a "Don't reuse" voice (#6601, #6712). So an
   OwnStamp without the flag held by a decline-marked row is one written before the flag
   existed, or one whose row got its marker without a decline (a legacy marker): it cannot say whether a decline followed it, so the caller answers that from
   the cast (a row on the uuid carrying the decline marker), and without one it is not a
   "Don't reuse" voice, which is main's behaviour (the rebaseline unifies it).

   Plan 317 decision 19 -- WHAT a "Don't reuse" separation copied:
   `{ declined: true, copy: { pt?, slots } }`: the SHA-256 of the copied `.pt` (none when no `.pt`
   was copied) and, by engine, the name of each ready-made or My voice the declining row then had
   only through the link. A hand link reads it (readUntouchedCopy). An empty record is a separation
   made before this, or one whose decline needed no copy. */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { qwenVoicePtPath, separatedVoicePath } from './paths.js';
import { onRecheck } from './rename-optional.js';

/** The book and generation that minted or isolated onto a uuid in an unconfirmed design. */
export interface OwnStamp {
  bookId: string;
  editEpoch: string;
}

/* #4104 -- the record an unconfirmed mint or isolation writes in a book with no bookId (nothing to
   name). It must not be the empty file, which reads as a Don't reuse voice: it names nobody, so
   isOwnSeparatedVoice is never true for it (the caller isolates, as before), and it is an OwnStamp
   without declined for isDeclineSeparatedVoiceSync. A defence: no route reaches such a book today
   (a design resolves its book through /api/books/:bookId). */
export const UNNAMED_OWN_STAMP = { ownStamp: true } as const;

export async function recordSeparatedVoice(
  voiceUuid: string,
  own?: ((OwnStamp | typeof UNNAMED_OWN_STAMP) & { declined?: true }) | { declined: true; splitFrom: string[] },
): Promise<void> {
  const p = separatedVoicePath(voiceUuid);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, own ? JSON.stringify(own) : '');
}

const ptHash = async (voiceUuid: string): Promise<string> =>
  createHash('sha256')
    .update(await readFile(qwenVoicePtPath(`qwen-${voiceUuid}`)))
    .digest('hex');

/* Plan 317 decision 19 -- completes the record of the uuid a "Don't reuse" separation just copied
   to. `copied`: its `.pt` was copied. Throws, so the caller takes the record and the copy back. */
export async function recordDeclineCopy(
  voiceUuid: string,
  copied: boolean,
  slots: Partial<Record<string, string>>,
): Promise<void> {
  const copy = { ...(copied ? { pt: await ptHash(voiceUuid) } : {}), slots };
  await writeFile(separatedVoicePath(voiceUuid), JSON.stringify({ declined: true, copy }));
}

/* Plan 317 decision 19 -- the copy record of `voiceUuid` while its file is still as copied:
   `designed` when a `.pt` was copied and has that hash; without one, only while there is still no
   `.pt`. Undefined for a changed file, no record, no `copy` in it, and for a record or file that
   cannot be read: the voice is then the row's own. */
export async function readUntouchedCopy(
  voiceUuid: string,
): Promise<{ designed: boolean; slots: Partial<Record<string, string>> } | undefined> {
  try {
    const record = parseRecord(await readFile(separatedVoicePath(voiceUuid), 'utf8'));
    const { pt, slots } = (record?.copy ?? {}) as { pt?: unknown; slots?: unknown };
    if (!slots || typeof slots !== 'object') return undefined;
    const held = slots as Partial<Record<string, string>>;
    if (typeof pt === 'string') {
      return (await ptHash(voiceUuid)) === pt ? { designed: true, slots: held } : undefined;
    }
    const absent = await stat(qwenVoicePtPath(`qwen-${voiceUuid}`)).then(
      () => false,
      (e: NodeJS.ErrnoException) => e.code === 'ENOENT',
    );
    return absent ? { designed: false, slots: held } : undefined;
  } catch {
    return undefined;
  }
}

/* Is `voiceUuid` recorded as THIS book's own, at this generation? Anything else (no
   record, an empty "Don't reuse" record, another book's or epoch's stamp, a record
   that cannot be read or parsed) is no: the caller isolates, which is the safe side. */
export async function isOwnSeparatedVoice(voiceUuid: string, own: OwnStamp): Promise<boolean> {
  try {
    const stamp = JSON.parse(await readFile(separatedVoicePath(voiceUuid), 'utf8')) as Partial<OwnStamp>;
    return stamp.bookId === own.bookId && stamp.editEpoch === own.editEpoch;
  } catch {
    return false;
  }
}

/* A rollback: the separation that recorded `voiceUuid` moved no row onto it. */
export async function forgetSeparatedVoice(voiceUuid: string): Promise<void> {
  await rm(separatedVoicePath(voiceUuid), { force: true }).catch(() => {});
}

/* Fails closed: a record that cannot be read counts as present (a share lost,
   never a separated voice shared). */
export async function isSeparatedVoice(voiceUuid: string): Promise<boolean> {
  try {
    await stat(separatedVoicePath(voiceUuid));
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/* The synchronous twin, for a step inside a cast lock's sync transform. Same
   fail-closed answer. */
export function isSeparatedVoiceSync(voiceUuid: string): boolean {
  try {
    statSync(separatedVoicePath(voiceUuid));
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/* A decline of a row whose uuid needed no new one: record that uuid as a "Don't reuse"
   voice. No record: an empty one. An OwnStamp: the same stamp plus `declined: true`, so
   isOwnSeparatedVoice still reads it. Anything else (already a "Don't reuse" record, or
   one that cannot be read, which already reads as one) is left alone. Returns the undo
   for a failed write after it, or undefined when nothing changed.
   `splitFrom` (#6712), for a copy just made: the keys the other rows of the character are left
   on, as a book of the series could not be read (read back by splitChainTest,
   series-voice-group.ts). Only a split the app makes in a book whose cast is confirmed writes it,
   never a voice the user gives. */
export async function markDeclineSeparatedVoice(
  voiceUuid: string,
  splitFrom?: string[],
): Promise<(() => Promise<void>) | undefined> {
  const p = separatedVoicePath(voiceUuid);
  let found: { body: string } | null;
  try {
    /* #6677 -- a stamp hidden for a moment must not be overwritten */
    found = await onRecheck(() =>
      readFile(p, 'utf8').then(
        (body) => ({ body }),
        (e: NodeJS.ErrnoException) => {
          if (e.code === 'ENOENT') return null;
          throw e;
        },
      ),
    );
  } catch {
    return undefined;
  }
  if (!found) {
    await recordSeparatedVoice(voiceUuid);
    return () => forgetSeparatedVoice(voiceUuid);
  }
  const { body } = found;
  const stamp = parseRecord(body);
  if (!stamp || stamp.declined === true) return undefined;
  await writeFile(p, JSON.stringify({ ...stamp, declined: true, ...(splitFrom?.length ? { splitFrom } : {}) }));
  return () => writeFile(p, body).catch(() => {});
}

/* A record's body; null when there is none. One that cannot be read reads as the empty
   "Don't reuse" record (fail closed). */
function readRecordSync(voiceUuid: string): string | null {
  try {
    return readFileSync(separatedVoicePath(voiceUuid), 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : '';
  }
}

function isDeclineRecord(body: string | null, heldByDecliner: boolean): boolean {
  if (body === null) return false;
  if (body.trim() === '') return true;
  const stamp = parseRecord(body);
  if (!stamp) return true;
  return stamp.declined === true || heldByDecliner;
}

/* Is `voiceUuid` a "Don't reuse" voice? No record: no. An empty record, or a stamp with
   `declined: true`: yes. An OwnStamp without the flag: `heldByDecliner`, the caller's
   answer for a record written before the flag or without a decline (see the header). Fails closed: a record
   that cannot be read or parsed counts as a "Don't reuse" one. Synchronous, like
   isSeparatedVoiceSync. */
export function isDeclineSeparatedVoiceSync(voiceUuid: string, heldByDecliner: boolean): boolean {
  return isDeclineRecord(readRecordSync(voiceUuid), heldByDecliner);
}

export type DeclineCheck = typeof isDeclineSeparatedVoiceSync;

/* #6715 -- a record hidden for a moment would join a "Don't reuse" voice to others. Looks at all
   of `voiceUuids` together, once more at the missing ones, and answers synchronously: from the
   record as it is now, else as this look found it. */
export async function lookAtDeclineRecords(voiceUuids: Iterable<string | undefined>): Promise<DeclineCheck> {
  const ids = [...new Set(voiceUuids)].filter((u): u is string => !!u);
  const seen = new Map<string, string>();
  await onRecheck(async () => {
    await Promise.all(
      ids
        .filter((u) => !seen.has(u))
        .map(async (u) => {
          const body = await readFile(separatedVoicePath(u), 'utf8').catch((e: NodeJS.ErrnoException) =>
            e.code === 'ENOENT' ? null : '',
          );
          if (body !== null) seen.set(u, body);
        }),
    );
    return seen.size === ids.length;
  });
  return (u, heldByDecliner) => isDeclineRecord(readRecordSync(u) ?? seen.get(u) ?? null, heldByDecliner);
}

/* #6712 -- the keys `voiceUuid` was split from, nearest first; none for any other voice. A record
   that cannot be read names none, or throws with `strict`. */
export function readSplitFromSync(voiceUuid: string | null | undefined, strict = false): string[] {
  if (!voiceUuid) return [];
  try {
    const { splitFrom } = (parseRecord(readFileSync(separatedVoicePath(voiceUuid), 'utf8')) ?? {}) as { splitFrom?: unknown };
    return Array.isArray(splitFrom) ? splitFrom.filter((k): k is string => typeof k === 'string') : [];
  } catch (e) {
    if (strict && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return [];
  }
}

/* #6712 -- takes `splitFrom` off the record, so no re-voice joins `voiceUuid` to what it left. The
   rest stays: a "Don't reuse" voice is one still. */
export async function clearSplitFrom(voiceUuid: string): Promise<void> {
  const p = separatedVoicePath(voiceUuid);
  const record = parseRecord(await readFile(p, 'utf8'));
  if (record) await writeFile(p, JSON.stringify({ ...record, splitFrom: undefined }));
}

/* A non-empty record's stamp, or null when it is not a JSON object. */
function parseRecord(
  body: string,
): (Partial<OwnStamp> & { declined?: unknown; copy?: unknown }) | null {
  try {
    const v: unknown = JSON.parse(body);
    return v && typeof v === 'object' && !Array.isArray(v)
      ? (v as Partial<OwnStamp> & { declined?: unknown; copy?: unknown })
      : null;
  } catch {
    return null;
  }
}
