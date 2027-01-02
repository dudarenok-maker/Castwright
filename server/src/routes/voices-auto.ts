/* Plan 317, "Auto is the way back", and the pick of a ready-made voice. `PUT
   /api/voices/:voiceId/override` lives in voices.ts; the steps of an Auto (`override: null`) and of
   a pick that need the follow step are here and are handed to it on `res.locals`, because voice-follow.ts imports qwen-voice.ts, which imports voices.ts. Mounted before
   `voicesRouter`. */
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Router } from 'express';
import { normaliseCastCharacter } from '../tts/normalise-cast-character.js';
import { withBookOp } from '../workspace/book-op-lock.js';
import { withCastLock } from '../workspace/cast-lock.js';
import type { TtsEngine } from '../tts/model-keys.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import {
  lentOf,
  markedForItsLink,
  markWritten,
  ownValue,
  takeFromLink,
  withLinkId,
} from '../workspace/linked-voice.js';
import { castJsonPath, stateJsonPath } from '../workspace/paths.js';
import { bookStateLanguage, collectBooks, findBookByBookId } from '../workspace/scan.js';
import { readStateJsonWithRecovery } from '../workspace/state-migrate.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { CharacterGoneError, readBookCastConfirmed } from '../workspace/voice-uuid-fork.js';
import { askAboutPick } from './pick-question.js';
import { prepareLink, type Row } from './prepare-link.js';
import type { LastVoice } from '../workspace/last-voice.js';
import {
  askLastVoice,
  dropPreviews,
  findFollowers,
  followChange,
  lookUpFollowers,
  type LastVoiceChange,
  followedRows,
  lentBefore,
  linkedCast,
  type FollowAnswer,
  type Followers,
} from './voice-follow.js';
import { rowsWrittenBySave, type AutoSteps, type PickSteps } from './voices.js';

type RowRef = { bookDir: string; characterId: string };

const rowsIn = async (bookDir: string): Promise<Row[]> =>
  (await readJson<{ characters?: Row[] }>(castJsonPath(bookDir)))?.characters ?? [];

const rowKey = ({ bookDir, characterId }: RowRef): string => `${resolve(bookDir)}|${characterId}`;

/* The row she is linked to, unless she declined its book or it is gone. */
async function source(row: Row) {
  const from = row.matchedFrom?.bookId;
  if (!from || row.declinedVoiceFrom?.includes(from)) return undefined;
  return linkedCast(row);
}

async function lenders(start: RowRef): Promise<Set<string>> {
  const out = new Set<string>();
  const self = rowKey(start);
  let row = (await rowsIn(start.bookDir)).find((c) => c.id === start.characterId);
  while (row) {
    const src = await source(row);
    const book = src && (await findBookByBookId(row.matchedFrom!.bookId!));
    if (!src || !book) break;
    const key = rowKey({ bookDir: book.bookDir, characterId: src.linked.id });
    if (key === self || out.has(key)) break; // a link can come back round
    out.add(key);
    row = src.linked;
  }
  return out;
}

/* Her own voice values are given up: every slot, the uuid and the engine choice. Her persona stays,
   because an Auto deletes none. */
function givenUp(row: Row): Row {
  const next: Row = { ...row };
  delete next.overrideTtsVoices;
  delete next.overrideTtsVoice;
  delete next.voiceUuid;
  delete next.ttsEngine;
  return next;
}

/* Auto's write on a linked row. `giveUp`: what of her own voice goes first; a removed My voice has
   taken it off already. The caller may hold her book-op; only the cast lock is taken here. */
export function relink(
  { bookDir, characterId }: RowRef,
  giveUp: (row: Row) => Row = givenUp,
): Promise<boolean> {
  return withCastLock(bookDir, async () => {
    const cast = await readJson<{ characters: Row[] }>(castJsonPath(bookDir));
    const at = cast?.characters.findIndex((c) => c.id === characterId) ?? -1;
    if (!cast || at < 0) return false;
    const stored = cast.characters[at];
    const row: Row = normaliseCastCharacter(stored);
    const src = await source(row);
    const state = await readStateJsonWithRecovery(stateJsonPath(bookDir));
    if (!src || !state) return false;
    const bookId = row.matchedFrom!.bookId!;
    const prepared = await prepareLink({
      rows: cast.characters.map((c, i) => (i === at ? giveUp(row) : c)),
      characterId,
      language: bookStateLanguage(state),
      linked: src.linked,
      target: { bookId, characterId: src.linked.id, rows: src.rows },
      byHand: false,
      follow: true,
    });
    try {
      const taken = takeFromLink(
        prepared.row,
        prepared.voice,
        /* The link keeps the id it names, which can be one that was renamed since. */
        { bookId, characterId: row.matchedFrom!.characterId ?? src.linked.id },
        prepared.context,
      );
      let next: Row = withLinkId(prepared.row, taken, prepared.voiceId);
      if (!markedForItsLink(stored)) {
        next = { ...next, matchedFrom: { ...next.matchedFrom!, byHand: true } as Row['matchedFrom'] };
      }
      cast.characters[at] = next;
      await writeJsonAtomic(castJsonPath(bookDir), cast);
      return true;
    } catch (e) {
      await prepared.undo();
      throw e;
    }
  });
}

/* A follower who keeps her voice for good: nothing on it is lent any more, so that no later confirm
   hands her what X has through this Auto. Her mark stays. */
async function makeOwn(bookId: string, characterId: string): Promise<void> {
  await withBookOp(bookId, ({ bookDir }) =>
    withCastLock(bookDir, async () => {
      const cast = await readJson<{ characters: Row[] }>(castJsonPath(bookDir));
      const at = cast?.characters.findIndex((c) => c.id === characterId) ?? -1;
      if (!cast || at < 0) return;
      const row: Row = normaliseCastCharacter(cast.characters[at]);
      const lent = lentOf(row).slots;
      if (!lent.length) return;
      cast.characters[at] = lent.reduce((next, engine) => ownValue(next, engine), row);
      await writeJsonAtomic(castJsonPath(bookDir), cast);
    }),
  );
}

interface Planned {
  ref: RowRef;
  bookId: string;
  before: Row;
  followers: Followers;
}

async function move({ ref, bookId, before, followers }: Planned): Promise<FollowAnswer> {
  const now = (await rowsIn(ref.bookDir)).find((c) => c.id === ref.characterId);
  if (now && !isDeepStrictEqual(now, before)) {
    await dropPreviews([before], [{ bookId, characterId: ref.characterId }]);
  }
  /* A voice on X now is the one she falls back to, which a confirm would hand on. */
  const fellBack = Object.keys(now?.overrideTtsVoices ?? {}).length > 0;
  const unwritten: FollowAnswer['failed'] = [];
  if (fellBack) {
    const xConfirmed = await readBookCastConfirmed(ref.bookDir);
    for (const { shown: _shown, ...named } of followers.followers) {
      try {
        const book = await findBookByBookId(named.bookId);
        if (book && (!xConfirmed || !(await readBookCastConfirmed(book.bookDir)))) {
          await makeOwn(named.bookId, named.characterId);
        }
      } catch (e) {
        console.warn(`[voices-auto] ${named.characterId} in book ${named.bookId} not kept`, e);
        unwritten.push({ ...named, canRetry: false });
      }
    }
  }
  const answer = await followChange({ bookId, characterId: ref.characterId, followers, cleared: true });
  return { ...answer, failed: [...answer.failed, ...unwritten] };
}

/* The follower lookups of a write, and what is done with them after it. */
function afterWrite(planned: Planned[], run: (plan: Planned) => Promise<FollowAnswer>) {
  const own = new Set(planned.map((p) => p.bookId));
  const bookIds = [...new Set(planned.flatMap((p) => p.followers.followers.map((f) => f.bookId)))];
  return {
    bookIds: bookIds.filter((id) => !own.has(id)),
    /* The write has landed, so nothing from here on makes the request an error. */
    async after() {
      const all = { moved: new Map(), kept: new Map(), failed: new Map() };
      for (const plan of planned) {
        let answer: FollowAnswer;
        try {
          answer = await run(plan);
        } catch (e) {
          console.error('[voices-auto] the followers could not be moved', e);
          answer = {
            moved: [],
            kept: [],
            failed: plan.followers.followers.map(({ shown: _shown, ...named }) => ({ ...named, canRetry: false })),
          };
        }
        for (const list of ['moved', 'kept', 'failed'] as const) {
          for (const who of answer[list]) all[list].set(`${who.bookId}|${who.characterId}`, who);
        }
      }
      return {
        moved: [...all.moved.values()],
        kept: [...all.kept.values()],
        failed: [...all.failed.values()],
      };
    },
  };
}

const bookIdOf = async (bookDir: string): Promise<string | undefined> =>
  (await readStateJsonWithRecovery(stateJsonPath(bookDir)))?.bookId;

/** Before an Auto (a removed My voice is one): the followers of `rows`, to move after the write. */
export async function before(rows: RowRef[]) {
  const planned: Planned[] = [];
  for (const ref of rows) {
    const bookId = await bookIdOf(ref.bookDir);
    const row = (await rowsIn(ref.bookDir)).find((c) => c.id === ref.characterId);
    if (!bookId || !row) continue;
    try {
      const followers = await findFollowers({ bookId, characterId: ref.characterId });
      planned.push({ ref, bookId, before: row, followers });
    } catch (e) {
      if (!(e instanceof CharacterGoneError)) throw e;
    }
  }
  return afterWrite(planned, move);
}

/* Plan 317 part 5: every row of `rows` gives its voice up. */
async function lastVoice(rows: RowRef[]): Promise<LastVoice | undefined> {
  const changes: LastVoiceChange[] = [];
  for (const ref of rows) {
    const bookId = await bookIdOf(ref.bookDir);
    if (!bookId) continue;
    try {
      const look = await lookUpFollowers({ bookId, characterId: ref.characterId });
      changes.push({ look, leaves: true, followers: 'clear' });
    } catch (e) {
      if (!(e instanceof CharacterGoneError)) throw e;
    }
  }
  return askLastVoice(changes);
}

/* A pick: only the followers of a written row that the write does not reach itself get the follow
   step. `saved`, the Save of a design: all of them do. One the Save wrote can still be on another
   engine than the character she follows, and one it wrote already changes no further. */
async function lookUp(
  rows: RowRef[],
  saved?: boolean,
  leave?: Parameters<typeof findFollowers>[0]['leave'],
): Promise<Planned[]> {
  const ids = new Map<string, string>();
  for (const ref of rows) {
    const bookId = await bookIdOf(ref.bookDir);
    if (bookId) ids.set(rowKey(ref), bookId);
  }
  const written = new Set(rows.map((ref) => `${ids.get(rowKey(ref))}|${ref.characterId}`));
  const isWritten = (who: { bookId: string; characterId: string }): boolean =>
    !saved && written.has(`${who.bookId}|${who.characterId}`);
  const planned: Planned[] = [];
  for (const ref of rows) {
    const bookId = ids.get(rowKey(ref));
    if (!bookId) continue;
    const cast = await rowsIn(ref.bookDir);
    const row = cast.find((c) => c.id === ref.characterId);
    const theirs = (await followedRows(bookId, cast, ref.bookDir)).get(ref.characterId);
    if (!row || !theirs || theirs.every(isWritten)) continue;
    try {
      const found = await findFollowers({ bookId, characterId: ref.characterId, leave });
      const followers = {
        ...found,
        followers: found.followers.filter((f) => !isWritten(f)),
        failed: found.failed.filter((f) => !isWritten(f)),
      };
      planned.push({ ref, bookId, before: row, followers });
    } catch (e) {
      if (!(e instanceof CharacterGoneError)) throw e;
    }
  }
  return planned;
}

const follow =
  (design?: boolean) =>
  ({ bookId, ref, followers }: Planned): Promise<FollowAnswer> =>
    followChange({ bookId, characterId: ref.characterId, followers, design });

const beforePick = async (rows: RowRef[], saved?: boolean) =>
  afterWrite(await lookUp(rows, saved), follow(saved));

/** The follow step of the save after a design (single-design.ts, cast-design.ts). Call it before
    the design writes anything, with no book-op and no cast lock held. `mark` goes to the series
    write, `after` runs once that write has landed. A failed look-up never stops the design: a
    follower who is not moved keeps her voice. */
export async function followDesignSave(p: {
  bookDir: string;
  characterId: string;
  seriesFilter: { author: string; series: string } | undefined;
}) {
  let planned: Planned[] = [];
  let voiceId = p.characterId;
  try {
    const start = (await rowsIn(p.bookDir)).find((c) => c.id === p.characterId);
    voiceId = start?.voiceId ?? p.characterId;
    const filter = p.seriesFilter;
    const dirs = filter
      ? (await collectBooks())
          .filter(
            ({ state }) =>
              state.castConfirmed &&
              !state.isStandalone &&
              state.author === filter.author &&
              state.series === filter.series,
          )
          .map((b) => b.bookDir)
      : [p.bookDir];
    const rows: RowRef[] = [];
    for (const bookDir of dirs) {
      for (const c of await rowsIn(bookDir)) {
        if ((c.voiceId ?? c.id) === voiceId) rows.push({ bookDir, characterId: c.id });
      }
    }
    /* A design in a book that is not confirmed is not shared, and nobody follows it before the
       confirm: nothing is prepared for it. */
    if (await readBookCastConfirmed(p.bookDir)) planned = await lookUp(rows, true);
  } catch (e) {
    console.warn('[voices-auto] the followers of a design could not be looked up', e);
  }
  let written = new Set<string>();
  return {
    async mark(name: string, qwenBefore: string | null, shared: boolean) {
      const origin = { bookDir: p.bookDir, characterId: p.characterId, qwenBefore };
      const rows = await rowsWrittenBySave(voiceId, name, shared ? p.seriesFilter : undefined, origin);
      written = new Set(rows.map(rowKey));
      return marker(rows, 'qwen');
    },
    after() {
      return afterWrite(
        planned.filter((plan) => written.has(rowKey(plan.ref))),
        follow(true),
      ).after();
    },
  };
}

/** "All books" and the rebaseline: the user chose these voices for the series. `clone`: nothing of
    a clone is ever lent. */
export interface SeriesChoice {
  engines: TtsEngine[];
  clone?: boolean;
}

/* Rule 2 of the series writes, judged before the write: once the lender has her new voice, an old
   row no longer shows what was lent. With `chosen`, what is written on a row whose lender is not
   written is her own. */
export async function marker(rows: RowRef[], engine: TtsEngine, chosen?: SeriesChoice) {
  const written = new Set(rows.map(rowKey));
  const judged = new Map<string, { lenderWritten: boolean; lent?: Row['linkedVoice'] }>();
  for (const ref of rows) {
    const stored = (await rowsIn(ref.bookDir)).find((c) => c.id === ref.characterId);
    if (!stored?.matchedFrom?.bookId) continue;
    const row: Row = normaliseCastCharacter(stored);
    /* A book above her that cannot be read does not stop the write: the voice is then her own. */
    const src = await source(row).catch((e: unknown) => {
      console.warn('[voices-auto] the linked character could not be read', e);
      return undefined;
    });
    const book = src && (await findBookByBookId(row.matchedFrom!.bookId!));
    /* With nothing to compare with, a row with no mark is left without one. */
    if (!src || !book) {
      if (markedForItsLink(row)) judged.set(rowKey(ref), { lenderWritten: false });
      continue;
    }
    let lent: Row['linkedVoice'];
    try {
      if (!markedForItsLink(row)) {
        lent = await lentBefore(
          row,
          src.linked,
          await readStateJsonWithRecovery(stateJsonPath(ref.bookDir)),
          row.voiceState === 'locked',
        );
      }
    } catch (e) {
      if (!chosen) throw e;
      /* Judged as "nothing was lent": she keeps what the write does not replace. */
      console.warn('[voices-auto] what was lent could not be judged', e);
    }
    judged.set(rowKey(ref), {
      lenderWritten: written.has(rowKey({ bookDir: book.bookDir, characterId: src.linked.id })),
      lent,
    });
  }
  return (was: CastCharacter, next: CastCharacter, bookDir: string): CastCharacter => {
    const found = judged.get(rowKey({ bookDir, characterId: was.id }));
    if (found && chosen) {
      const lend = found.lenderWritten && !chosen.clone;
      return chosen.engines.reduce<Row>(
        (done, each, i) => {
          const marked = markWritten(i ? done : (was as Row), done, each, lend, found.lent);
          return lend ? marked : ownValue(marked, each);
        },
        next as Row,
      );
    }
    /* The save of a designed voice changes a mark only where it writes her with the character she is
       linked to: what she got is then lent. */
    if (!found || (engine === 'qwen' && !found.lenderWritten)) return next;
    return markWritten(was as Row, next as Row, engine, found.lenderWritten, found.lent);
  };
}

/** Is a row of some book linked to one of `rows`? Reads casts only, so the caller may hold a
    book-op: the rebaseline asks before it lets go of one to look the followers up. */
export async function anyFollowers(rows: RowRef[]): Promise<boolean> {
  for (const bookDir of new Set(rows.map((r) => r.bookDir))) {
    try {
      const bookId = await bookIdOf(bookDir);
      if (!bookId) continue;
      const theirs = await followedRows(bookId, await rowsIn(bookDir), bookDir);
      if (rows.some((r) => r.bookDir === bookDir && theirs.has(r.characterId))) return true;
    } catch (e) {
      console.warn('[voices-auto] the followers of a series write could not be looked up', e);
    }
  }
  return false;
}

/** "All books" and the rebaseline: before the first write, the followers of every row they write.
    A written row is not visited again. `cleared`: the write takes the voice away. `after` runs once
    the writes have landed, for the rows `wrote` names. The caller holds no book-op and no cast
    lock. */
export async function beforeSeriesWrite(
  rows: RowRef[],
  cleared?: boolean,
  leave?: Parameters<typeof findFollowers>[0]['leave'],
) {
  const planned = await lookUp(rows, false, leave);
  const run = cleared ? move : follow();
  return {
    bookIds: afterWrite(planned, run).bookIds,
    after: (wrote?: (bookId: string, characterId: string) => boolean) =>
      afterWrite(
        planned.filter((p) => !wrote || wrote(p.bookId, p.ref.characterId)),
        run,
      ).after(),
  };
}

const steps: AutoSteps = { lenders, rowKey, relink, before, lastVoice };
const pickSteps: PickSteps = { marker, before: beforePick };

export const voicesAutoRouter = Router();
voicesAutoRouter.put('/:voiceId/override', async (req, res, next) => {
  res.locals.autoSteps = steps;
  res.locals.pickSteps = pickSteps;
  await askAboutPick(req, res, next, { lenders, rowKey, pickSteps });
});
