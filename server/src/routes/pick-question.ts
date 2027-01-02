/* Plan 317, "The question for a pick" (decision 9): a ready-made voice picked for a character who
   follows others is asked about first, "whole series or only this book", when a confirmed book above
   her in the chain would change. Called by voices-auto.ts before `PUT /:voiceId/override`; whatever
   it does not answer itself goes on to that route. Only a request with `scope: 'book'` is asked: a
   pick without a scope writes the series as before. */
import { resolve } from 'node:path';
import type { NextFunction } from 'express';
import type { Request, Response } from '../http.js';
import { invalidateBaseVoiceCache } from '../tts/base-voices.js';
import { castVoicesAfterWrite, normaliseCastCharacter } from '../tts/cast-as-rendered.js';
import { CLONE_ENGINE_LIST, hasClonedProvenance } from '../tts/clone-engines.js';
import { engineForModelKey, isTtsModelKey, type TtsEngine } from '../tts/model-keys.js';
import { resolveCharacterEngine } from '../tts/per-character-engine.js';
import type { CastCharacter } from '../tts/synthesise-chapter.js';
import { BOOK_GONE, peekBook, withBookOps } from '../workspace/book-op-lock.js';
import { withCastLocks } from '../workspace/cast-lock.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';
import { castJsonPath } from '../workspace/paths.js';
import { refuseUnreadRepairedBooks } from '../workspace/repaired-book-gate.js';
import { refuseIfScanBlind } from '../workspace/scan-blind.js';
import { readJson, writeJsonAtomic } from '../workspace/state-io.js';
import { getResolvedTtsModelKey } from '../workspace/user-settings.js';
import { readBookCastConfirmed } from '../workspace/voice-uuid-fork.js';
import { hashOf, pickedRowChanged, writeAllOrNone, writtenBooks } from './assign-series-all.js';
import { findSeriesBooks, playsPick, type SeriesBooks } from './assign-series-books.js';
import type { Row } from './prepare-link.js';
import { FollowerNotKeptError, keepFollowers, type Named } from './voice-follow.js';
import type { PickSteps } from './voices.js';

type RowRef = { bookDir: string; characterId: string };
type Pick = { engine: TtsEngine; name: string };

export interface PickQuestionSteps {
  /** The rows above her in her link chain, as `rowKey`. */
  lenders(row: RowRef): Promise<Set<string>>;
  rowKey(row: RowRef): string;
  pickSteps: PickSteps;
}

const READY_MADE: readonly string[] = ['coqui', 'gemini', 'piper', 'kokoro'];

const rowsIn = async (bookDir: string): Promise<Row[]> =>
  (await readJson<{ characters?: Row[] }>(castJsonPath(bookDir)))?.characters ?? [];

function readyMade(override: unknown): Pick | undefined {
  const v = override as { engine?: unknown; name?: unknown } | null | undefined;
  if (!v || typeof v.engine !== 'string' || !READY_MADE.includes(v.engine)) return undefined;
  const name = typeof v.name === 'string' ? v.name.trim() : '';
  return name ? { engine: v.engine as TtsEngine, name } : undefined;
}

const text = (body: unknown, query: unknown): string | undefined =>
  typeof body === 'string' ? body : typeof query === 'string' ? query : undefined;

/* A pick never writes a locked linked row unless it starts at her. */
const lockedLinked = (stored: unknown): boolean => {
  const row = stored as { voiceState?: string; matchedFrom?: { bookId?: string } };
  return row.voiceState === 'locked' && !!row.matchedFrom?.bookId;
};

/* Is there a confirmed book above her that can be read and does not play the pick yet? A book that
   cannot be read does not count: the pick is then her own. */
async function aboveDiffers(keys: Set<string>, pick: Pick, defaultEngine: TtsEngine): Promise<boolean> {
  for (const key of keys) {
    const at = key.lastIndexOf('|');
    const bookDir = key.slice(0, at);
    try {
      if (!(await readBookCastConfirmed(bookDir))) continue;
      const row = (await rowsIn(bookDir)).find((c) => c.id === key.slice(at + 1));
      if (row && !playsPick(normaliseCastCharacter(row), pick, defaultEngine)) return true;
    } catch (e) {
      console.warn('[pick-question] a linked book could not be read', e);
    }
  }
  return false;
}

/* What "whole series" writes: the group of "All books". The picked row comes first. */
const targets = (bookId: string, characterId: string, series: SeriesBooks) => [
  { bookId, ids: [characterId] },
  ...writtenBooks(series).map((b) => ({
    bookId: b.entry.bookId,
    ids: b.rows
      .filter((r) => (r.state === 'same' || r.state === 'differs') && !lockedLinked(r.stored))
      .map((r) => r.id),
  })),
];

const digestOf = (picked: CastCharacter, series: SeriesBooks): string => {
  const row = normaliseCastCharacter(picked);
  const held = [row.ttsEngine ?? null, row.voiceUuid ?? null, row.overrideTtsVoices ?? null];
  const list = series.books.map((b) => [b.entry, b.rows.map((r) => [r.id, r.state, r.held])]);
  return `${hashOf(held)}.${hashOf(list)}`;
};

function ask(
  res: Response,
  picked: Row,
  defaultEngine: TtsEngine,
  series: SeriesBooks,
  digest: string,
  sent: unknown,
): void {
  const listChanged = sent !== undefined && sent !== digest;
  const who = picked.name ?? picked.id;
  res.status(409).json({
    error: !listChanged
      ? `Choose "whole series" or "only this book" before the voice of "${who}" is changed.`
      : pickedRowChanged(String(sent), digest)
        ? `"${who}" changed voice while you were choosing, so nothing was changed yet. Check it again.`
        : `The books changed while you were choosing, so the voice of "${who}" was not changed yet. Check the list again.`,
    code: 'confirm_needed',
    needs: ['series'],
    engine: resolveCharacterEngine(picked, defaultEngine),
    seriesBooks: series.seriesBooks,
    seriesDigest: digest,
    ...(listChanged ? { listChanged: true } : {}),
  });
}

/* The row with the ready-made voice on it, as PUT /override writes it. */
function withPick(original: CastCharacter, pick: Pick): CastCharacter {
  const row = normaliseCastCharacter(original);
  const slot = { ...row.overrideTtsVoices?.[pick.engine], name: pick.name };
  if (!hasClonedProvenance(row, pick.engine)) {
    delete slot.libraryUuid;
    delete slot.provenance;
  }
  const next: CastCharacter = {
    ...row,
    overrideTtsVoices: { ...row.overrideTtsVoices, [pick.engine]: slot },
    ttsEngine: pick.engine,
  };
  delete next.overrideTtsVoice;
  return next;
}

export async function askAboutPick(
  req: Request,
  res: Response,
  next: NextFunction,
  steps: PickQuestionSteps,
): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const { series: choice, seriesDigest: sent } = body;
  if (choice !== undefined && choice !== 'all' && choice !== 'book') {
    res.status(400).json({ error: '`series` must be "all" or "book".' });
    return;
  }
  const pick = readyMade(body.override);
  const bookId = text(body.bookId, req.query.bookId);
  if (!pick || !bookId || text(body.scope, req.query.scope) !== 'book') return next();
  const characterId = req.params.voiceId;

  try {
    if (await refuseUnreadRepairedBooks([bookId], req, res)) return;
    const home = await peekBook(bookId);
    if (!home) return next();
    const homeRows = await rowsIn(home.bookDir);
    const picked = homeRows.find((c) => c.id === characterId);
    if (!picked) return next();
    const defaultEngine = engineForModelKey(
      isTtsModelKey(body.modelKey) ? body.modelKey : getResolvedTtsModelKey(),
    );

    if (choice === 'book') return await onlyThisBook(res, next, steps, bookId, picked, pick);

    let above = new Set<string>();
    try {
      above = await steps.lenders({ bookDir: home.bookDir, characterId });
    } catch (e) {
      console.warn('[pick-question] the link chain could not be read', e);
    }
    if (choice === undefined && !(await aboveDiffers(above, pick, defaultEngine))) return next();

    const seriesOf = (bookDir: string, state: typeof home.state, rows: Row[]) =>
      findSeriesBooks({ bookDir, bookId, state, rows, characterId, pick, defaultEngine });
    const found = await seriesOf(home.bookDir, home.state, homeRows);
    const digest = digestOf(picked, found);
    if (choice === undefined) {
      const changes = found.books.some((b) =>
        b.rows.some(
          (r) =>
            r.state === 'differs' &&
            !lockedLinked(r.stored) &&
            above.has(steps.rowKey({ bookDir: b.bookDir, characterId: r.id })),
        ),
      );
      if (!changes) return next();
      return ask(res, picked, defaultEngine, found, digest, undefined);
    }
    if (sent !== digest) return ask(res, picked, defaultEngine, found, digest, sent);

    /* "Whole series". The marks and the follower lookups come first, with no lock held. */
    const planned = targets(bookId, characterId, found);
    const unnamed = found.seriesBooks.find((b) => !b.bookId);
    if (unnamed) {
      res.status(409).json({
        error: `"${unnamed.title}" has no book id, so the voice was not changed in any book. Re-import that book, then try again.`,
      });
      return;
    }
    const ids = planned.map((t) => t.bookId);
    if (await refuseUnreadRepairedBooks(ids, req, res)) return;
    const refs: RowRef[] = [
      ...planned[0].ids.map((id) => ({ bookDir: home.bookDir, characterId: id })),
      ...writtenBooks(found).flatMap((b) =>
        planned
          .find((t) => t.bookId === b.entry.bookId)!
          .ids.map((id) => ({ bookDir: b.bookDir, characterId: id })),
      ),
    ];
    const mark = await steps.pickSteps.marker(refs, pick.engine);
    const follow = await steps.pickSteps.before(refs);
    if (follow.bookIds.length && (await refuseUnreadRepairedBooks(follow.bookIds, req, res))) return;

    const done = await withBookOps(ids, (locked) =>
      withCastLocks(
        locked.map((b) => b.bookDir),
        async (): Promise<boolean> => {
          const here = locked.find((b) => b.bookId === bookId)!;
          const rows = await rowsIn(here.bookDir);
          const now = rows.find((c) => c.id === characterId);
          const again = await seriesOf(here.bookDir, here.state, rows);
          const current = now ? digestOf(now, again) : '';
          if (!now || current !== sent) {
            ask(res, now ?? picked, defaultEngine, again, current, sent);
            return false;
          }
          const writes = [];
          for (const target of targets(bookId, characterId, again)) {
            const book = locked.find((b) => b.bookId === target.bookId)!;
            const cast = (await readJson<{ characters: Row[] }>(castJsonPath(book.bookDir)))!;
            const written = cast.characters.filter((c) => target.ids.includes(c.id));
            const cloned = written.find((c) =>
              CLONE_ENGINE_LIST.some((e) => e !== pick.engine && hasClonedProvenance(c, e)),
            );
            if (cloned) {
              res.status(409).json({
                error: `"${cloned.name ?? cloned.id}" in "${book.state.title}" has a consented cloned voice on another engine, so the voice was not changed in any book. Change that character directly instead.`,
              });
              return false;
            }
            writes.push({
              title: book.state.title,
              bookDir: book.bookDir,
              cast: {
                ...cast,
                characters: cast.characters.map((c) =>
                  written.includes(c) ? mark(c, withPick(c, pick), book.bookDir) : c,
                ),
              },
            });
          }
          await writeAllOrNone(writes, (bookDir, value) => writeJsonAtomic(castJsonPath(bookDir), value));
          return true;
        },
      ),
    );
    if (done === BOOK_GONE) {
      res.status(409).json({
        error: 'A book of this series is no longer in your library, so the voice was not changed. Try again.',
      });
      return;
    }
    if (!done) return;
    invalidateBaseVoiceCache();
    const followers = await follow.after();
    const castVoices = await castVoicesAfterWrite(resolve(home.bookDir));
    res.status(200).json({ ...(castVoices ? { castVoices } : {}), followers });
  } catch (e) {
    if (refuseIfScanBlind(e, res)) return;
    console.error('[pick-question] the pick failed', e);
    res.status(500).json({ error: requestFailureMessageFs(e, 'The voice could not be changed.') });
  }
}

/* "Only this book": her direct followers keep what they play, then the route writes her row alone.
   Nobody gets a follow step, which would hand a kept follower the slot she has none of. */
async function onlyThisBook(
  res: Response,
  next: NextFunction,
  steps: PickQuestionSteps,
  bookId: string,
  picked: Row,
  pick: Pick,
): Promise<void> {
  /* The route refuses this pick, so nothing is prepared for it. */
  if (CLONE_ENGINE_LIST.some((e) => e !== pick.engine && hasClonedProvenance(picked, e))) return next();
  let kept: Named[];
  try {
    kept = await keepFollowers({ bookId, characterId: picked.id, row: picked });
  } catch (e) {
    if (!(e instanceof FollowerNotKeptError)) throw e;
    console.error('[pick-question] a linked character could not keep her voice', e.cause);
    res.status(409).json({
      error: `"${e.follower.name}" in "${e.follower.title}" could not be saved, so the voice was not changed. Try again.`,
    });
    return;
  }
  res.locals.pickSteps = {
    marker: steps.pickSteps.marker,
    before: async () => ({
      bookIds: [],
      after: async () => ({ moved: [], kept, failed: [] }),
    }),
  } satisfies PickSteps;
  next();
}
