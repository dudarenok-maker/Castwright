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
  const read = async () => ({
    cast: structuredClone(disk.books.get('b')!.cast),
    manuscriptEdits: structuredClone(disk.books.get('b')!.manuscript),
    sliceRevisions: disk.revisions('b'),
  });
  getBookState.mockImplementation(read);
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
    read,
    send,
    merge,
    move,
    toasts: () => store.getState().notifications.toasts.map((n) => n.message),
    pageRow: (id: string) =>
      store.getState().cast.characters.find((c) => c.id === id) as unknown as Record<
        string,
        unknown
      >,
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

  it("leaves the cast revision alone, so a re-sent cast save keeps another tab's change", async () => {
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
  ])(
    'refuses, with the notice, a line edit whose save failed and %s',
    async (_, failures, wait) => {
      const t = merging();
      await advance(0);
      t.disk.failNext(failures);
      emote(t);
      await advance(wait);
      await t.answer();

      /* The re-send carries the revision from before the merge. */
      expect(t.speakers()).toEqual(MERGED_LINES);
      expect(diskEmotion(t)).toBeUndefined();
      expect(t.toasts().some((m) => m.includes('saved'))).toBe(true);
      expect(t.marks()).toBeGreaterThan(0);
    },
  );

  it('sends nothing more when nothing was saved while the request ran', async () => {
    const t = setup();
    t.move(3);
    await advance(10_000);
    await t.merge();
    await advance(10_000);

    expect(t.disk.log).toHaveLength(1);
    expect(getBookState).toHaveBeenCalledTimes(1);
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

  type Row = Record<string, unknown> & { id: string };
  const rows = (t: ReturnType<typeof setup>) => t.disk.books.get('b')!.cast!.characters as Row[];
  const row = (t: ReturnType<typeof setup>, id: string) => rows(t).find((c) => c.id === id);
  /* A server route writing the cast, which no save of the page's carries. */
  const serverCast = (t: ReturnType<typeof setup>, change: (cast: Row[]) => Row[]) =>
    t.disk.write('b', 'cast', { characters: change(structuredClone(rows(t))) });
  const createZed = (t: ReturnType<typeof setup>) => {
    serverCast(t, (cast) => [...cast, { id: 'zed', name: 'Zed', role: '', color: 'peach' }]);
    t.disk.write('b', 'manuscript', { sentences: [...t.onDisk(), line(4, 'zed')] });
  };
  const patchRow = (t: ReturnType<typeof setup>, id: string, patch: Record<string, unknown>) =>
    serverCast(t, (cast) => cast.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  const edit = (t: ReturnType<typeof setup>) => {
    emote(t);
    recolour(t);
  };
  const corrected = (t: ReturnType<typeof setup>) => {
    expect(t.speakers().slice(0, 3)).toEqual(MERGED_LINES);
    expect(diskEmotion(t)).toBe('angry');
    expect(row(t, 'marcus')!.color).toBe('peach');
    expect(row(t, 'wren')).toBeUndefined();
  };

  it('keeps a character the server created after the edit was saved, with its line', async () => {
    const t = merging();
    await advance(0);
    edit(t);
    await advance(600);
    createZed(t);
    await t.answer();

    corrected(t);
    expect(row(t, 'zed')).toBeDefined();
    expect(t.speakers()[3]).toBe('zed');
    expect(t.toasts()).toEqual([]);
  });

  it.each([
    ['a persona the server wrote', { voiceStyle: 'gravelly' }],
    ["another tab's rename", { name: 'Amy from another tab' }],
    ['a voice link the user removed', { matchedFrom: null }],
  ])('keeps %s after the edit was saved', async (_, patch) => {
    const t = merging();
    await advance(0);
    patchRow(t, 'amy', { matchedFrom: { bookId: 'a', characterId: 'amy' } });
    edit(t);
    await advance(600);
    patchRow(t, 'amy', patch);
    await t.answer();

    corrected(t);
    expect(row(t, 'amy')).toMatchObject(patch);
  });

  it('keeps a server write when the book was left before the answer', async () => {
    const t = merging();
    await advance(0);
    edit(t);
    t.dispatch(uiSlice.actions.openBook({ id: 'c', status: 'cast_pending' }));
    t.dispatch(manuscriptActions.resetForBook('c'));
    t.dispatch(castActions.hydrateCharacters([roster[0]] as never));
    await advance(600);
    createZed(t);
    await t.answer();

    corrected(t);
    expect(row(t, 'zed')).toBeDefined();
  });

  it.each([
    [
      'a line',
      (t: ReturnType<typeof setup>) =>
        t.disk.write('b', 'manuscript', { sentences: [...t.onDisk(), line(4, 'zed')] }),
      (t: ReturnType<typeof setup>) => expect(t.speakers()[3]).toBe('zed'),
    ],
    [
      'the cast',
      (t: ReturnType<typeof setup>) =>
        serverCast(t, (cast) => [...cast, { id: 'zed', name: 'Zed', role: '', color: 'peach' }]),
      (t: ReturnType<typeof setup>) => expect(row(t, 'zed')).toBeDefined(),
    ],
  ])(
    'reads again, without a notice, when %s changes under the correction',
    async (_, change, kept) => {
      const t = merging();
      await advance(0);
      edit(t);
      await advance(600);
      getBookState.mockImplementationOnce(async () => {
        const res = await t.read();
        change(t);
        return res;
      });
      await t.answer();

      corrected(t);
      kept(t);
      expect(t.toasts()).toEqual([]);
    },
  );

  it('shows no notice when a merge with nothing saved during it cannot be read back', async () => {
    const t = setup();
    getBookState.mockRejectedValue(new Error('offline'));
    await t.merge();
    await advance(10_000);

    expect(getBookState).toHaveBeenCalledTimes(1);
    expect(t.toasts()).toEqual([]);
    expect(t.marks()).toBeUndefined();
  });

  it('says so when the correction is refused every time', async () => {
    const t = merging();
    await advance(0);
    edit(t);
    await advance(600);
    let n = 0;
    getBookState.mockImplementation(async () => {
      const res = await t.read();
      patchRow(t, 'amy', { name: `Amy ${++n}` });
      t.disk.write('b', 'manuscript', {
        sentences: t.onDisk().map((s) => (s.id === 1 ? { ...s, text: `t${n}` } : s)),
      });
      return res;
    });
    await t.answer();

    expect(row(t, 'amy')!.name).toBe(`Amy ${n}`);
    expect(t.toasts()).toEqual([expect.stringContaining("couldn't be saved")]);
    expect(t.marks()).toBeGreaterThan(0);
  });

  /* The server merges when `answer` is called, so the edit's save lands first and the merge
     writes over it. */
  it('applies a description edit of the target again when the merge replaced it', async () => {
    const t = setup();
    const cast = roster.map((c) => ({
      ...c,
      description: c.id === 'wren' ? 'a much longer description of Wren' : 'short',
    }));
    t.disk.write('b', 'cast', { characters: structuredClone(cast) });
    t.dispatch(castActions.hydrateCharacters(structuredClone(cast) as never));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const done = t.merge(async () => {
      await gate;
      t.mergeOnDisk();
      serverCast(t, (on) =>
        on
          .filter((c) => c.id !== 'wren')
          .map((c) =>
            c.id === 'marcus'
              ? { ...c, description: 'a much longer description of Wren', aliases: ['Wren'] }
              : c,
          ),
      );
      return { characters: structuredClone(rows(t)) as never[] };
    });
    await advance(0);
    t.dispatch(castActions.updateCharacter({ ...cast[2], description: 'mine' } as never));
    await advance(600);
    release();
    await advance(10_000);
    await done;

    expect(row(t, 'marcus')).toMatchObject({ description: 'mine', aliases: ['Wren'] });
    expect(t.pageRow('marcus').description).toBe('mine');
  });

  it('restores what the merge added to the target when a later save dropped it', async () => {
    const t = setup();
    t.disk.write('b', 'cast', { characters: structuredClone(roster) });
    t.dispatch(castActions.hydrateCharacters(structuredClone(roster) as never));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const done = t.merge(async () => {
      t.mergeOnDisk();
      serverCast(t, (on) =>
        on
          .filter((c) => c.id !== 'wren')
          .map((c) => (c.id === 'marcus' ? { ...c, aliases: ['Wren'], gender: 'female' } : c)),
      );
      const characters = structuredClone(rows(t)) as never[];
      await gate;
      return { characters };
    });
    await advance(0);
    recolour(t);
    await advance(600);
    release();
    await advance(10_000);
    await done;

    expect(row(t, 'marcus')).toMatchObject({ color: 'peach', aliases: ['Wren'], gender: 'female' });
  });

  it('keeps the edits of a book opened while its merge ran', async () => {
    const t = setup();
    t.disk.write('b', 'cast', { characters: structuredClone(roster) });
    const open = () => {
      t.dispatch(uiSlice.actions.openBook({ id: 'b', status: 'cast_pending' }));
      t.dispatch(manuscriptActions.resetForBook('b'));
      t.dispatch(
        manuscriptActions.hydrateFromBookState({
          state: { bookId: 'b', manuscriptId: 'm', title: 'The Northern Star' } as never,
          sentences: structuredClone(t.onDisk()) as never,
        }),
      );
      t.dispatch(castActions.hydrateCharacters(structuredClone(rows(t)) as never));
    };
    t.dispatch(uiSlice.actions.openBook({ id: 'c', status: 'cast_pending' }));
    t.dispatch(manuscriptActions.resetForBook('c'));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const done = t.merge(async () => {
      t.mergeOnDisk();
      serverCast(t, (on) => on.filter((c) => c.id !== 'wren'));
      const characters = structuredClone(rows(t)) as never[];
      await gate;
      return { characters };
    });
    await advance(0);
    open();
    recolour(t, 'amy');
    await advance(600);
    release();
    await advance(10_000);
    await done;

    expect(row(t, 'amy')!.color).toBe('peach');
    expect(row(t, 'wren')).toBeUndefined();
    expect(t.marks()).toBeGreaterThan(0);
  });

  it('keeps an edit to a character the answer already holds', async () => {
    const t = setup();
    const zed = { id: 'zed', name: 'Zed', role: '', color: 'narrator' };
    t.disk.write('b', 'cast', { characters: structuredClone(roster) });
    t.dispatch(castActions.hydrateCharacters(structuredClone(roster) as never));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const done = t.merge(async () => {
      await gate;
      t.mergeOnDisk();
      return {
        characters: structuredClone([roster[0], roster[2], zed]) as never[],
      };
    });
    await advance(0);
    t.dispatch(castActions.addCharacter(zed as never));
    t.dispatch(castActions.updateCharacter({ ...zed, color: 'peach' } as never));
    release();
    await advance(10_000);
    await done;

    expect(t.pageRow('zed').color).toBe('peach');
    expect(row(t, 'zed')!.color).toBe('peach');
  });

  it('does not bring back a character the page removed while the request ran', () => {
    const t = setup();
    const bob = { id: 'bob', name: 'Bob', role: '', color: 'narrator' };
    t.dispatch(
      castActions.applyMerge({
        sourceId: 'wren',
        targetId: 'amy',
        characters: [amy, bob] as never,
        sentRows: [amy, bob] as never,
      }),
    );

    expect(t.pageCast()).toEqual([['amy', 'narrator']]);
  });
});
