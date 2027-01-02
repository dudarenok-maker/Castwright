/* Plan 317, "Auto is the way back". `PUT /api/voices/:voiceId/override` with `override: null` lives
   in voices.ts; the steps that need the follow step are here and are handed to it on `res.locals`,
   because voice-follow.ts imports qwen-voice.ts, which imports voices.ts. Mounted before
   `voicesRouter`. */
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Router } from 'express';
import { normaliseCastCharacter } from '../tts/normalise-cast-character.js';
import { withBookOp } from '../workspace/book-op-lock.js';
import { withCastLock } from '../workspace/cast-lock.js';
import { lentOf, markedForItsLink, ownValue, takeFromLink, withLinkId } from '../workspace/linked-voice.js';
import { castJsonPath, stateJsonPath } from '../workspace/paths.js';
import { bookStateLanguage, findBookByBookId } from '../workspace/scan.js';
import { readStateJsonWithRecovery } from '../workspace/state-migrate.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { CharacterGoneError, readBookCastConfirmed } from '../workspace/voice-uuid-fork.js';
import { prepareLink, type Row } from './prepare-link.js';
import {
  dropPreviews,
  findFollowers,
  followChange,
  linkedCast,
  type FollowAnswer,
  type Followers,
} from './voice-follow.js';
import type { AutoSteps } from './voices.js';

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

/* The caller may hold her book-op; only the cast lock is taken here. */
function relink({ bookDir, characterId }: RowRef): Promise<boolean> {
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
      rows: cast.characters.map((c, i) => (i === at ? givenUp(row) : c)),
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

async function before(rows: RowRef[]) {
  const planned: Planned[] = [];
  for (const ref of rows) {
    const bookId = (await readStateJsonWithRecovery(stateJsonPath(ref.bookDir)))?.bookId;
    const row = (await rowsIn(ref.bookDir)).find((c) => c.id === ref.characterId);
    if (!bookId || !row) continue;
    try {
      const followers = await findFollowers({ bookId, characterId: ref.characterId });
      planned.push({ ref, bookId, before: row, followers });
    } catch (e) {
      if (!(e instanceof CharacterGoneError)) throw e;
    }
  }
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
          answer = await move(plan);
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

const steps: AutoSteps = { lenders, rowKey, relink, before };

export const voicesAutoRouter = Router();
voicesAutoRouter.put('/:voiceId/override', (_req, res, next) => {
  res.locals.autoSteps = steps;
  next();
});
