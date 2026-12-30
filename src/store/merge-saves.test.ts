/* #5609 — a manual merge rewrites the lines on disk: what is queued goes first, and the
   page learns the revision the merge left when it holds the same lines. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { combineReducers, configureStore } from '@reduxjs/toolkit';

const { getBookState, putBookState } = vi.hoisted(() => ({
  getBookState: vi.fn(),
  putBookState: vi.fn(),
}));
vi.mock('../lib/api', () => ({ api: { getBookState, putBookState } }));

import { bookMetaSlice } from './book-meta-slice';
import { castActions, castSlice } from './cast-slice';
import { changeLogSlice } from './change-log-slice';
import { chaptersSlice } from './chapters-slice';
import { mergeKeepingSaves, SAVE_FAILED_BEFORE_MERGE } from './cast-gate';
import { loadedBookSlice } from './loaded-book-slice';
import { manuscriptActions, manuscriptSlice } from './manuscript-slice';
import { notificationsSlice } from './notifications-slice';
import {
  beginFullRead,
  learnSliceRevisions,
  persistenceMiddleware,
} from './persistence-middleware';
import { uiSlice } from './ui-slice';
import { createBookStateDisk } from '../test/book-state-disk';

type Line = { chapterId: number; id: number; text: string; characterId: string };
const line = (id: number, characterId: string): Line => ({
  chapterId: 1,
  id,
  text: `t${id}`,
  characterId,
});

const amy = { id: 'amy', name: 'Amy', role: '', color: 'narrator' };

function setup() {
  const sentences = [line(1, 'amy'), line(2, 'wren'), line(3, 'amy')];
  const disk = createBookStateDisk();
  disk.seed('b', {
    state: { title: 'The Northern Star' },
    cast: { characters: [amy] },
    manuscript: { sentences: structuredClone(sentences) },
  });
  const onDisk = () => disk.books.get('b')!.manuscript!.sentences as Line[];
  putBookState.mockImplementation((id: string, req: never) => disk.serve(id, req));
  getBookState.mockImplementation(async () => ({
    manuscriptEdits: structuredClone(disk.books.get('b')!.manuscript),
    sliceRevisions: disk.revisions('b'),
  }));
  const store = configureStore({
    reducer: combineReducers({
      ui: uiSlice.reducer,
      cast: castSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      chapters: chaptersSlice.reducer,
      changeLog: changeLogSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      notifications: notificationsSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
    }),
    middleware: (get) => get({ serializableCheck: false }).concat(persistenceMiddleware),
  });
  const dispatch = store.dispatch as (a: unknown) => unknown;
  dispatch(uiSlice.actions.openBook({ id: 'b', status: 'cast_pending' }));
  const seq = dispatch(beginFullRead('b')) as number;
  dispatch(learnSliceRevisions('b', disk.revisions('b'), seq));
  dispatch(manuscriptActions.resetForBook('b'));
  dispatch(
    manuscriptActions.hydrateFromBookState({
      state: { bookId: 'b', manuscriptId: 'm', title: 'The Northern Star' } as never,
      sentences: structuredClone(sentences) as never,
    }),
  );
  dispatch(castActions.hydrateCharacters([amy] as never));
  /* The server's merge route moves the source's lines to the target. */
  const mergeOnDisk = () =>
    disk.write('b', 'manuscript', {
      sentences: onDisk().map((s) =>
        s.characterId === 'wren' ? { ...s, characterId: 'marcus' } : s,
      ),
    });
  const send = vi.fn(async () => {
    mergeOnDisk();
    return { characters: [] };
  });
  const merge = (request: () => Promise<{ characters: never[] }> = send) =>
    dispatch(
      mergeKeepingSaves('b', request, (res) =>
        dispatch(
          castActions.applyMerge({
            characters: res.characters,
            sourceId: 'wren',
            targetId: 'marcus',
          }),
        ),
      ),
    ) as Promise<void>;
  const move = (sentenceId: number) =>
    dispatch(
      manuscriptActions.setSentenceCharacter({ chapterId: 1, sentenceId, characterId: 'marcus' }),
    );
  return {
    disk,
    send,
    merge,
    move,
    recolour: () => dispatch(castActions.updateCharacter({ ...amy, color: 'peach' } as never)),
    onDisk,
    mergeOnDisk,
    speakers: () => onDisk().map((s) => s.characterId),
    marks: () => store.getState().bookMeta.needsFullRead?.b,
  };
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const sent = (t: ReturnType<typeof setup>) => t.disk.log.map((p) => [p.base, p.outcome]);

beforeEach(() => {
  vi.useFakeTimers();
  putBookState.mockReset();
  getBookState.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('mergeKeepingSaves (#5609)', () => {
  it('sends a queued line edit before the merge request', async () => {
    const t = setup();
    t.move(3);
    const merging = t.merge();
    await advance(10_000);
    await merging;

    expect(t.speakers()).toEqual(['amy', 'marcus', 'marcus']);
  });

  it('sends no request when the queued save cannot be sent', async () => {
    const t = setup();
    t.disk.failNext(4);
    t.move(3);
    const merging = expect(t.merge()).rejects.toThrow(SAVE_FAILED_BEFORE_MERGE);
    await advance(20_000);
    await merging;

    expect(t.send).not.toHaveBeenCalled();
    expect(t.marks()).toBeUndefined();
  });

  it.each([
    ['an error', new Error('retirement failed'), 1],
    ['a busy refusal', Object.assign(new Error('busy'), { code: 'book_busy' }), undefined],
  ])('after %s the full-read mark is as expected', async (_, error, marks) => {
    const t = setup();
    const merging = expect(t.merge(() => Promise.reject(error))).rejects.toBe(error);
    await advance(0);
    await merging;

    expect(t.marks()).toBe(marks);
  });

  it('lets a re-sent line edit land after a merge', async () => {
    const t = setup();
    await t.merge();
    await advance(0);
    t.disk.failNext(1);
    t.move(3);
    await advance(10_000);

    expect(sent(t)).toEqual([
      [false, '503'],
      [true, 'ok'],
    ]);
    expect(t.speakers()).toEqual(['amy', 'marcus', 'marcus']);
  });

  it('learns nothing when the book holds lines the page does not', async () => {
    const t = setup();
    await t.merge(async () => {
      t.mergeOnDisk();
      t.disk.write('b', 'manuscript', {
        sentences: t.onDisk().map((s) => (s.id === 1 ? { ...s, characterId: 'zed' } : s)),
      });
      return { characters: [] };
    });
    await advance(0);
    t.disk.failNext(1);
    t.move(3);
    await advance(10_000);

    expect(t.disk.log.map((p) => p.outcome)).not.toContain('ok');
    expect(t.speakers()[0]).toBe('zed');
  });

  it('leaves the cast revision alone, so a re-sent cast save keeps another tab\'s change', async () => {
    const t = setup();
    await t.merge(async () => {
      t.mergeOnDisk();
      t.disk.write('b', 'cast', { characters: [{ ...amy, name: 'Amy from another tab' }] });
      return { characters: [amy] as never[] };
    });
    await advance(0);
    t.disk.failNext(1);
    t.recolour();
    await advance(10_000);

    expect(t.disk.log.map((p) => p.outcome)).not.toContain('ok');
    expect(t.disk.books.get('b')!.cast!.characters).toEqual([
      expect.objectContaining({ name: 'Amy from another tab' }),
    ]);
  });

  it('learns the revision when the book answers with its keys in another order', async () => {
    const t = setup();
    getBookState.mockImplementation(async () => ({
      manuscriptEdits: {
        sentences: t.onDisk().map(({ characterId, text, id, chapterId }) => ({
          characterId,
          text,
          id,
          chapterId,
        })),
      },
      sliceRevisions: t.disk.revisions('b'),
    }));
    await t.merge();
    await advance(0);
    t.disk.failNext(1);
    t.move(3);
    await advance(10_000);

    expect(sent(t)).toEqual([
      [false, '503'],
      [true, 'ok'],
    ]);
  });
});
