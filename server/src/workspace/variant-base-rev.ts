/* #4040 (owner decision 2026-11-08) — an emotion variant is designed against one
   base embedding, and a base redesign replaces that embedding for every book on
   the key. Instead of rewriting the other books' cast.json (the eager reset, which
   a client's next whole-roster PUT or a reparse carryover undid), each variant
   records which base it was made from and is ignored once the base moves on:

   - a base REDESIGN (a design or a promote that replaces an existing base `.pt`)
     writes a fresh `rev` into the base's sidecar json (`qwen-<key>.json`), or, when that
     json cannot be written, a `baseRev` no base has into each variant's own (#6867);
   - a variant design records the base's `rev`, read when its render began, as
     `baseRev` in its own json (`qwen-<key>__<emotion>.json`);
   - a variant is CURRENT iff `baseRev === rev`, absent counting as `undefined` on
     both sides: a legacy variant stays valid until its base is first redesigned.

   A stale variant is treated as not designed: the render falls back to the base
   voice, the cast GET omits it, a cast write drops it (so a client cannot restore
   it), the reparse carryover drops it, and the startup variant sweep no longer
   counts a row's stale slot as naming the file (sweepOrphanVariantFiles deletes
   it). Copies of a voice family (the #3992 / #4037 mints) copy the json, so both
   fields travel with the files. Nothing here writes a cast.json.

   The two sides treat a json that cannot be read for a reason other than absence
   (EBUSY, a torn write) differently, each in the safe direction. The CHECK
   (dropStaleVariants) decides nothing: the variant is kept, so a transient error
   never drops a take. The RECORD (readBaseRev, at a variant design's start)
   retries briefly and then fails the design, so a variant is never recorded
   against a base rev that was merely unreadable. */

import { readFile } from 'node:fs/promises';
import { nanoid } from 'nanoid';
import { qwenVoicePtPath, qwenVoiceSidecarPath } from './paths.js';
import { EMOTIONS } from '../handoff/schemas.js';
import { readJson, writeJsonAtomic } from './state-io.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import { onRecheck } from './rename-optional.js';

/* #6665 -- a voice's json, taken as absent only after a recheck: a write built on
   "no json" would replace the real one, and a mood read as unrecorded is dropped. */
const readVoiceJson = (key: string): Promise<Record<string, unknown> | null> =>
  onRecheck(() => readJson<Record<string, unknown>>(qwenVoiceSidecarPath(key)));

const UNKNOWN = Symbol('unknown');
type Rev = string | undefined | typeof UNKNOWN;

async function readRevField(key: string, field: 'rev' | 'baseRev'): Promise<Rev> {
  try {
    const json = await readVoiceJson(key);
    const v = json?.[field];
    return typeof v === 'string' && v ? v : undefined;
  } catch {
    return UNKNOWN;
  }
}

const BASE_READ_RETRY_DELAYS_MS = [25, 75, 200];

/** The base's current `rev` (undefined only when the json is absent or has none),
    for a variant design to record when its render begins. A json that cannot be
    read (EBUSY, a torn write) is retried briefly, then REJECTS: recording
    `undefined` against a base that has a rev would make the new variant stale
    from birth. */
export async function readBaseRev(baseKey: string): Promise<string | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      const json = await readVoiceJson(baseKey);
      const v = json?.rev;
      return typeof v === 'string' && v ? v : undefined;
    } catch (err) {
      if (attempt >= BASE_READ_RETRY_DELAYS_MS.length) throw err;
      await new Promise<void>((resolve) => setTimeout(resolve, BASE_READ_RETRY_DELAYS_MS[attempt]));
    }
  }
}

async function patchJson(key: string, patch: (json: Record<string, unknown>) => void): Promise<void> {
  const path = qwenVoiceSidecarPath(key);
  const json = (await readVoiceJson(key)) ?? {};
  patch(json);
  await writeJsonAtomic(path, json);
}

/** A base redesign landed at `baseKey`: give it a fresh `rev`, so every variant
    recorded against an earlier one (or none) is stale. */
export async function stampBaseRedesign(baseKey: string): Promise<void> {
  await patchJson(baseKey, (json) => {
    json.rev = nanoid();
  });
}

/** A variant design landed at `variantKey`: record the base `rev` it was rendered
    against (absent when the base had none). */
export async function stampVariantBaseRev(variantKey: string, baseRev: string | undefined): Promise<void> {
  await patchJson(variantKey, (json) => {
    if (baseRev === undefined) delete json.baseRev;
    else json.baseRev = baseRev;
  });
}

/** A voice family file was renamed or copied onto `key` (a promote, a library
    save, a separation copy): point the `voiceId` the sidecar wrote into its json at
    the key it now lives at. Leaves a json with no `voiceId` field, or an absent one,
    untouched. Best-effort for the caller: nothing reads the field. */
export async function stampKeyVoiceId(key: string): Promise<void> {
  const path = qwenVoiceSidecarPath(key);
  const json = await readJson<Record<string, unknown>>(path);
  if (!json || typeof json.voiceId !== 'string' || json.voiceId === key) return;
  await writeJsonAtomic(path, { ...json, voiceId: key });
}

/* #6429 -- the keys a voice was copied from when its row moved, nearest first. While the
   record stands the voice at `key` is byte for byte the one a chapter rendered under any of
   them used; a design landing on `key` clears it. */
const copiedFromIn = (json: Record<string, unknown> | null): string[] => {
  const from = json?.copiedFrom;
  return Array.isArray(from) ? from.filter((k): k is string => typeof k === 'string') : [];
};

export async function readCopiedFrom(key: string): Promise<string[]> {
  return copiedFromIn(await readJson<Record<string, unknown>>(qwenVoiceSidecarPath(key)).catch(() => null));
}

/* #6715 -- `readCopiedFrom` for a caller that writes on the answer: a missing record is looked
   for twice. */
export async function readCopiedFromOnRecheck(key: string): Promise<string[]> {
  /* A record that cannot be read is not a missing one: no second look, and no names. */
  const read = () => readJson<Record<string, unknown>>(qwenVoiceSidecarPath(key)).catch(() => ({}));
  return copiedFromIn(await onRecheck(read));
}

/* When the copy from each of those keys was made. A record written without times has none. */
export async function readCopiedAt(key: string): Promise<Record<string, string>> {
  const json = await readJson<Record<string, unknown>>(qwenVoiceSidecarPath(key)).catch(() => null);
  return (json?.copiedAt as Record<string, string> | undefined) ?? {};
}

/* #6396, #6707 -- the earlier names a line spoken in `voice` may carry and still be in that
   voice: the keys it was copied from, for a render made before that copy was. The time is the
   character's full render's (`renderedAt`), not the chapter's `synthesizedAt`, which a partial
   write moves while the other lines stay as they were. A character with no `renderedAt` was never
   fully rendered since v1.15.0, so before any copy was made. */
export async function readEarlierNames(voice: string): Promise<(renderedAt: string | undefined) => string[]> {
  const [names, at] = await Promise.all([readCopiedFrom(voice), readCopiedAt(voice)]);
  return (renderedAt) =>
    names.filter((n) => !(at[n] && renderedAt && Date.parse(renderedAt) > Date.parse(at[n])));
}

/* The record with the marked row a group's move made this copy for, if one did. A copy made
   for any other reason names none: the row is bound to the key it was written for, so a json
   copied onto another key names nobody there, even when its record could not be cleared. */
export async function readCopyRecord(key: string): Promise<{ from: string[]; groupRoot?: string }> {
  const json = await readJson<Record<string, unknown>>(qwenVoiceSidecarPath(key)).catch(() => null);
  const made = json?.copiedFor as { key?: unknown; row?: unknown } | undefined;
  const root = made?.key === key ? made.row : undefined;
  const from = await readCopiedFrom(key);
  /* Half a move only while the voice it was copied from is still that voice. */
  const open = typeof root === 'string' && (await stillSameVoice(from[0], key, json?.rev));
  return { from, ...(open ? { groupRoot: root as string } : {}) };
}

/* Does `source` still hold everything on `key`, the copy made from it? Its `rev` must be the
   copy's, and its base file and every mood file the same bytes, so finishing a move onto the
   copy can never destroy the last one of a voice. Equal `rev`s are not enough: a base can land
   without its json, and a mood changes no `rev`. A file that cannot be read, a source with no
   base file, or a mood only one side has answers no: the row on the copy keeps a voice of its
   own. */
async function stillSameVoice(source: string | undefined, key: string, rev: unknown): Promise<boolean> {
  if (!source) return false;
  try {
    const json = await readJson<Record<string, unknown>>(qwenVoiceSidecarPath(source));
    if (json?.rev !== rev) return false;
    const mood = (k: string, e: string) =>
      readFile(qwenVoicePtPath(`${k}__${e}`)).catch((x) => (x?.code === 'ENOENT' ? Buffer.alloc(0) : Promise.reject(x)));
    for (const e of EMOTIONS) if (!(await mood(source, e)).equals(await mood(key, e))) return false;
    const [was, copy] = await Promise.all([readFile(qwenVoicePtPath(source)), readFile(qwenVoicePtPath(key))]);
    return was.equals(copy);
  } catch {
    return false;
  }
}

export async function recordCopiedFrom(key: string, sourceKey: string, groupRoot?: string): Promise<void> {
  const source = await readVoiceJson(sourceKey).catch(() => null);
  const from = Array.isArray(source?.copiedFrom) ? source.copiedFrom.filter((k) => typeof k === 'string') : [];
  const copiedFrom = [sourceKey, ...from];
  const copiedAt = { ...(source?.copiedAt as Record<string, string> | undefined), [sourceKey]: new Date().toISOString() };
  const path = qwenVoiceSidecarPath(key);
  const json = await readVoiceJson(key);
  const copiedFor = groupRoot ? { key, row: groupRoot } : undefined;
  await writeJsonAtomic(path, { ...(json ?? {}), copiedFrom, copiedAt, copiedFor });
}

/* A group's move finished: the copy is no longer half of anything. Where it came from stays. */
export async function clearCopiedFor(key: string): Promise<void> {
  const path = qwenVoiceSidecarPath(key);
  const json = await readJson<Record<string, unknown>>(path);
  if (json?.copiedFor === undefined) return;
  delete json.copiedFor;
  await writeJsonAtomic(path, json);
}

export async function clearCopiedFrom(key: string): Promise<void> {
  const path = qwenVoiceSidecarPath(key);
  const json = await readJson<Record<string, unknown>>(path);
  if (json?.copiedFrom === undefined) return;
  delete json.copiedFrom;
  delete json.copiedAt;
  delete json.copiedFor;
  await writeJsonAtomic(path, json);
}

interface VariantRow {
  id?: string;
  voiceId?: string | null;
  voiceUuid?: string | null;
  overrideTtsVoices?: unknown;
}

/** The key the render derives a row's variants from (pickVoiceForEngine's qwen
    branch: a library slot's `qwen-<libraryUuid>`, else the row's storage key). */
export function qwenVariantBaseKey(row: VariantRow): string {
  const qwen = (row.overrideTtsVoices as { qwen?: { libraryUuid?: string } } | undefined)?.qwen;
  return qwen?.libraryUuid ? `qwen-${qwen.libraryUuid}` : qwenStorageKey(row, row.id ?? '');
}

/** Does any row carry a qwen variant slot at all? Synchronous, so a caller with
    none skips dropStaleVariants without yielding. */
export function anyQwenVariants(rows: readonly unknown[]): boolean {
  return rows.some((row) => {
    const variants = ((row as VariantRow)?.overrideTtsVoices as { qwen?: { variants?: object } } | undefined)?.qwen
      ?.variants;
    return !!variants && typeof variants === 'object' && Object.keys(variants).length > 0;
  });
}

/** `rows` with every stale variant slot removed (an emptied `variants` map is
    dropped, as the variant DELETE does). Rows with nothing stale are returned as
    the same objects; a changed row is a copy. Never throws. */
export async function dropStaleVariants<T>(rows: T[]): Promise<T[]> {
  const baseRevs = new Map<string, Promise<Rev>>();
  const baseRevOf = (key: string): Promise<Rev> => {
    let rev = baseRevs.get(key);
    if (!rev) baseRevs.set(key, (rev = readRevField(key, 'rev')));
    return rev;
  };
  return Promise.all(
    rows.map(async (row) => {
      const r = row as VariantRow;
      const slots = r?.overrideTtsVoices as Record<string, unknown> | undefined;
      const qwen = slots?.qwen as { variants?: Record<string, unknown> } | undefined;
      const variants = qwen?.variants;
      if (!variants || typeof variants !== 'object' || Object.keys(variants).length === 0) return row;
      let baseKey: string;
      try {
        baseKey = qwenVariantBaseKey(r);
      } catch {
        return row;
      }
      const baseRev = await baseRevOf(baseKey);
      if (baseRev === UNKNOWN) return row;
      const kept: Record<string, unknown> = {};
      let dropped = false;
      /* #6665 -- read together: the absent ones then share one recheck wait. */
      const entries = Object.entries(variants);
      const revs = await Promise.all(
        entries.map(([emotion, v]) => (v ? readRevField(`${baseKey}__${emotion}`, 'baseRev') : UNKNOWN)),
      );
      entries.forEach(([emotion, v], i) => {
        if (revs[i] !== UNKNOWN && revs[i] !== baseRev) dropped = true;
        else kept[emotion] = v;
      });
      if (!dropped) return row;
      const nextQwen: Record<string, unknown> = { ...qwen };
      if (Object.keys(kept).length > 0) nextQwen.variants = kept;
      else delete nextQwen.variants;
      return { ...(row as object), overrideTtsVoices: { ...slots, qwen: nextQwen } } as T;
    }),
  );
}
