/* Plan 317: what a cast save with an unchanged link records about the voice that came through it.
   Such a save changes no voice: it fills empty values from the linked row and marks what it
   filled. A save that changes the link is left alone here; `keepHandLinks` has already undone the
   change for a link made by hand. */
import { hydrateCharacterVoice, resolveReusedVoiceFields } from '../tts/hydrate-reused-voice.js';
import type { CastLoader } from '../tts/hydrate-reused-voice.js';
import { normaliseCastCharacter } from '../tts/cast-as-rendered.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import type { TtsEngine } from '../tts/model-keys.js';
import {
  markFilled,
  oldLent,
  ownValue,
  playingEngine,
  type LinkedVoice,
  type RenderContext,
} from '../workspace/linked-voice.js';

type Link = { bookId?: string; characterId?: string; byHand?: boolean };
type Row = CastCharacter & {
  matchedFrom?: Link | null;
  linkedVoice?: LinkedVoice;
  voiceState?: string;
};
type Context = Pick<RenderContext, 'engine' | 'language'>;

const rowsOf = (cast: unknown): Row[] | undefined => {
  const rows = (cast as { characters?: unknown } | null | undefined)?.characters;
  return Array.isArray(rows) ? (rows as Row[]) : undefined;
};

const sameAs = (link: Link | null | undefined, other: Link | null | undefined): boolean =>
  !!link?.bookId &&
  !!link.characterId &&
  link.bookId === other?.bookId &&
  link.characterId === other.characterId;

/* The link and the voice, which stay together. */
const LINK_AND_VOICE = [
  'matchedFrom',
  'matchFactors',
  'voiceId',
  'voiceUuid',
  'voiceState',
  'ttsEngine',
  'overrideTtsVoice',
  'overrideTtsVoices',
  'voiceStyle',
] as const;

/* Made by hand, or from before values were marked: an old hand link has no flag. */
const madeByHand = (row: Row): boolean =>
  !!row.matchedFrom?.byHand ||
  (!!row.matchedFrom?.bookId && !!row.matchedFrom.characterId && !row.linkedVoice);

/** Before anything else reads the patch: a save that names another character for a link made by
    hand (the automatic match, or a page from before the link) keeps the link and the voice on disk.
    A row sent with no link is an unlink, and stays one. */
export function keepHandLinks(patch: unknown, existing: unknown): unknown {
  const rows = rowsOf(patch);
  if (!rows) return patch;
  const disk = new Map((rowsOf(existing) ?? []).map((r) => [r.id, r]));
  const characters = rows.map((row) => {
    const old = disk.get(row.id);
    if (!old || !madeByHand(old) || !row.matchedFrom || sameAs(row.matchedFrom, old.matchedFrom)) {
      return row;
    }
    const next: Record<string, unknown> = { ...row };
    delete next.borrowedVoice;
    for (const key of LINK_AND_VOICE) {
      const stored = (old as unknown as Record<string, unknown>)[key];
      if (stored === undefined) delete next[key];
      else next[key] = stored;
    }
    return next as unknown as Row;
  });
  return { ...(patch as object), characters };
}

/* The patch with each row whose full link is the one on disk passed through `change`. */
async function onUnchangedLinks(
  patch: unknown,
  existing: unknown,
  change: (row: Row, old: Row, at: number) => Row | Promise<Row>,
): Promise<unknown> {
  const rows = rowsOf(patch);
  if (!rows) return patch;
  const disk = new Map((rowsOf(existing) ?? []).map((r) => [r.id, r]));
  const characters = await Promise.all(
    rows.map((row, at) => {
      const old = disk.get(row.id);
      return old && sameAs(row.matchedFrom, old.matchedFrom) ? change(row, old, at) : row;
    }),
  );
  return { ...(patch as object), characters };
}

const linkedRow = async (row: Row, load: CastLoader): Promise<Row | undefined> =>
  (await load(row.matchedFrom!.bookId!))?.find((r) => r.id === row.matchedFrom!.characterId) as
    | Row
    | undefined;

/* #6591 — the page sends the lent My voice back by its name alone: it goes back whole, from disk or
   from the linked row. */
async function withLentSlot(row: Row, old: Row, load: CastLoader): Promise<Row> {
  const slot = row.overrideTtsVoices?.qwen;
  const mark = row.linkedVoice;
  const marked = mark?.slots?.qwen;
  if (!slot || slot.libraryUuid || !marked?.libraryUuid || slot.name !== marked.name) return row;
  if (!sameAs(mark!.from, row.matchedFrom)) return row;
  const held = [old, await linkedRow(row, load)]
    .map((r) => r?.overrideTtsVoices?.qwen)
    .find((s) => s?.libraryUuid === marked.libraryUuid);
  const qwen = held ?? { name: slot.name, libraryUuid: marked.libraryUuid };
  return { ...row, overrideTtsVoices: { ...row.overrideTtsVoices, qwen } };
}

/* What a locked row's save changes is her own from now on. */
function ownChanges(row: Row, old: Row): Row {
  if (!row.linkedVoice || (row.voiceState !== 'locked' && old.voiceState !== 'locked')) return row;
  const now = normaliseCastCharacter(row).overrideTtsVoices ?? {};
  const was = normaliseCastCharacter(old).overrideTtsVoices ?? {};
  let next = row;
  for (const engine of Object.keys({ ...was, ...now }) as TtsEngine[]) {
    if (now[engine]?.name !== was[engine]?.name || now[engine]?.libraryUuid !== was[engine]?.libraryUuid) {
      next = ownValue(next, engine);
    }
  }
  const mark = structuredClone(next.linkedVoice!);
  if (row.ttsEngine !== old.ttsEngine) delete mark.ttsEngine;
  if (row.voiceStyle !== old.voiceStyle) delete mark.voiceStyle;
  return { ...next, linkedVoice: mark };
}

/** Before the fill: the lent My voice whole again, and a locked row's changes out of its mark. */
export const keepOwnAndLent = (
  patch: unknown,
  existing: unknown,
  load: CastLoader,
): Promise<unknown> =>
  onUnchangedLinks(patch, existing, async (row, old) =>
    ownChanges(await withLentSlot(row, old, load), old),
  );

/* Does she play a ready-made voice or a My voice that he has too? */
function sharesPreset(row: Row, his: Row, context: Context): boolean {
  const engine = playingEngine(row, context);
  if (!engine) return false;
  const hers = normaliseCastCharacter(row).overrideTtsVoices?.[engine];
  const theirs = normaliseCastCharacter(his).overrideTtsVoices?.[engine];
  return (
    !!hers &&
    !!theirs &&
    hers.name === theirs.name &&
    hers.libraryUuid === theirs.libraryUuid &&
    (!!hers.libraryUuid || engine !== 'qwen')
  );
}

async function marked(row: Row, filled: Row, load: CastLoader, context: Context): Promise<Row> {
  const source = await linkedRow(row, load);
  const resolved = await resolveReusedVoiceFields(row, load);
  const lenderUuid = resolved?.voiceUuid ?? source?.voiceUuid;
  if (sameAs(row.linkedVoice?.from, row.matchedFrom)) return markFilled(row, filled, lenderUuid);

  /* No mark for this link yet. A stale one must not stop `oldLent`. */
  const before: Row = { ...row };
  delete before.linkedVoice;
  const after: Row = { ...filled };
  delete after.linkedVoice;
  let next: Row;
  const old = source && oldLent(before, source);
  if (old) {
    next = markFilled({ ...before, linkedVoice: old }, { ...after, linkedVoice: old }, lenderUuid);
  } else if (source && sharesPreset(after, await hydrateCharacterVoice(source, load), context)) {
    /* An equal preset proves no copy, and a mark that does not name it would make it her own. */
    const proven = oldLent(after, source);
    if (!proven) return filled;
    next = { ...after, linkedVoice: proven };
  } else {
    next = markFilled(before, after, lenderUuid);
  }
  if (!next.linkedVoice) return filled;
  return { ...next, matchedFrom: { ...next.matchedFrom, byHand: true } };
}

/** After the fill: the marks. `before` and `filled` hold the same rows, before and after it. A link
    that was there already and gets its first mark is set as made by hand, so that the automatic
    match leaves it alone. */
export function markSaveFills(
  before: unknown,
  filled: unknown,
  existing: unknown,
  load: CastLoader,
  context: Context,
): Promise<unknown> {
  const rows = rowsOf(before);
  return onUnchangedLinks(filled, existing, (row, _old, at) =>
    marked(rows![at], row, load, context),
  );
}
