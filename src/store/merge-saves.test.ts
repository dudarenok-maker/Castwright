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
      mergeKeepingSaves(
        'b',
        { sourceId: 'wren', targetId: 'marcus' },
        request,
        (res) => res.characters,
      ),
    ) as Promise<void>;
  const move = (sentenceId: number) =>
    dispatch(
      manuscriptActions.setSentenceCharacter({ chapterId: 1, sentenceId, characterId: 'marcus' }),
    );
  return {
    disk,
    dispatch,
    pageCast: () => store.getState().cast.characters.map((c) => [c.id, c.color]),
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

/* #6866 — an edit made while the merge request runs: its save was built from the rows before the
   merge, so whether it is queued, in transit or already answered, it names the merged-away id. */
describe('an edit made while a merge request runs (#6866)', () => {
  const roster = [
    { id: 'amy', name: 'Amy', role: '', color: 'narrator' },
    { id: 'wren', name: 'Wren', role: '', color: 'narrator' },
    { id: 'marcus', name: 'Marcus', role: '', color: 'narrator' },
  ];

  /* The server merges while handling the request and answers when `answer` is called. */
  function merging() {
    const t = setup();
    t.disk.write('b', 'cast', { characters: structuredClone(roster) });
    t.dispatch(castActions.hydrateCharacters(structuredClone(roster) as never));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const done = t.merge(async () => {
      t.mergeOnDisk();
      const characters = (t.disk.books.get('b')!.cast!.characters as typeof roster).filter(
        (c) => c.id !== 'wren',
      );
      t.disk.write('b', 'cast', { characters });
      const answered = structuredClone(characters) as never[];
      await gate;
      return { characters: answered };
    });
    const answer = async () => {
      release();
      await advance(10_000);
      await done;
    };
    return { ...t, answer, done, release };
  }

  const emote = (t: ReturnType<typeof setup>, sentenceId = 2) =>
    t.dispatch(
      manuscriptActions.setSentenceEmotion({ chapterId: 1, sentenceId, emotion: 'angry' }),
    );
  const recolour = (t: ReturnType<typeof setup>, id = 'marcus') =>
    t.dispatch(
      castActions.updateCharacter({
        ...roster.find((c) => c.id === id)!,
        color: 'peach',
      } as never),
    );
  const diskCast = (t: ReturnType<typeof setup>) =>
    (t.disk.books.get('b')!.cast!.characters as typeof roster).map((c) => [c.id, c.color]);
  const diskEmotion = (t: ReturnType<typeof setup>) =>
    (t.onDisk() as unknown as { emotion?: string }[])[1].emotion;

  const MERGED_LINES = ['amy', 'marcus', 'amy'];
  const EDITED_CAST = [
    ['amy', 'narrator'],
    ['marcus', 'peach'],
  ];

  /* How far the edit's save has got when the merge answer lands. */
  const STAGES = ['queued', 'in transit', 'answered'] as const;
  async function reach(
    t: ReturnType<typeof merging>,
    stage: (typeof STAGES)[number],
    edit: () => void,
  ) {
    await advance(0);
    const letGo = stage === 'in transit' ? t.disk.hold() : undefined;
    edit();
    if (stage !== 'queued') await advance(600);
    if (!letGo) return t.answer();
    t.release();
    await advance(0);
    letGo();
    await advance(10_000);
    await t.done;
  }

  it.each(STAGES)('keeps a line edit whose save is %s, without the old id', async (stage) => {
    const t = merging();
    await reach(t, stage, () => emote(t));

    expect(t.speakers()).toEqual(MERGED_LINES);
    expect(diskEmotion(t)).toBe('angry');
  });

  it.each(STAGES)('keeps a cast edit whose save is %s, without the old row', async (stage) => {
    const t = merging();
    await reach(t, stage, () => recolour(t));

    expect(diskCast(t)).toEqual(EDITED_CAST);
    expect(t.pageCast()).toEqual(EDITED_CAST);
  });

  it('keeps a character added while the request runs', async () => {
    const t = merging();
    await reach(t, 'queued', () => {
      t.dispatch(castActions.addCharacter({ ...roster[0], id: 'zed', name: 'Zed' } as never));
      recolour(t);
    });

    expect(diskCast(t).map(([id]) => id)).toEqual(['amy', 'marcus', 'zed']);
  });

  it.each([
    ['is being retried', 1, 600],
    ['was given up on', 4, 20_000],
  ])('keeps a line edit whose save failed and %s', async (_, failures, wait) => {
    const t = merging();
    await advance(0);
    t.disk.failNext(failures);
    emote(t);
    await advance(wait);
    await t.answer();

    expect(t.speakers()).toEqual(MERGED_LINES);
    expect(diskEmotion(t)).toBe('angry');
  });

  it('sends nothing more when nothing was saved while the request ran', async () => {
    const t = setup();
    t.move(3);
    await advance(10_000);
    await t.merge();
    await advance(10_000);

    expect(t.disk.log).toHaveLength(1);
  });

  it('corrects the book that was left, and leaves the one opened instead alone', async () => {
    const t = merging();
    await advance(0);
    emote(t);
    recolour(t);
    t.dispatch(uiSlice.actions.openBook({ id: 'c', status: 'cast_pending' }));
    t.dispatch(manuscriptActions.resetForBook('c'));
    t.dispatch(castActions.hydrateCharacters([roster[0]] as never));
    await t.answer();

    expect(t.speakers()).toEqual(MERGED_LINES);
    expect(diskEmotion(t)).toBe('angry');
    expect(diskCast(t).map(([id]) => id)).toEqual(['amy', 'marcus']);
    expect(putBookState.mock.calls.every(([id]) => id === 'b')).toBe(true);
    expect(t.pageCast()).toEqual([['amy', 'narrator']]);
  });

  it('leaves the queued edits as they were when the request fails', async () => {
    const t = setup();
    let fail!: (e: Error) => void;
    const failed = expect(
      t.merge(() => new Promise((_, reject) => (fail = reject))),
    ).rejects.toThrow('nope');
    await advance(0);
    emote(t);
    fail(new Error('nope'));
    await advance(10_000);
    await failed;

    expect(t.speakers()).toEqual(['amy', 'wren', 'amy']);
    expect(diskEmotion(t)).toBe('angry');
  });
});
