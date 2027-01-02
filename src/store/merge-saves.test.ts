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
import {
  MERGE_TIMED_OUT,
  MERGE_TIMEOUT_MS,
  mergeKeepingSaves,
  SAVE_FAILED_BEFORE_MERGE,
} from './cast-gate';
import { loadedBookSlice } from './loaded-book-slice';
import { manuscriptActions, manuscriptSlice } from './manuscript-slice';
import { notificationsSlice } from './notifications-slice';
import {
  beginFullRead,
  castWrittenSince,
  flushBookPersistence,
  learnSliceRevisions,
  noteFailedChapterChange,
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
    store,
    dispatch,
    /* A line edit no user made: work already running when the merge started. */
    emote: (sentenceId: number) =>
      dispatch(
        manuscriptActions.setSentenceEmotion({ chapterId: 1, sentenceId, emotion: 'angry' }),
      ),
    onDiskLines: () => onDisk().map((s) => [s.characterId, (s as { emotion?: string }).emotion]),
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

/* A merge request that waits for the test. */
function held(t: ReturnType<typeof setup>) {
  let answer!: () => void;
  let fail!: (e: unknown) => void;
  const request = vi.fn(
    () =>
      new Promise<{ characters: never[] }>((resolve, reject) => {
        answer = () => {
          t.mergeOnDisk();
          resolve({ characters: [] });
        };
        fail = reject;
      }),
  );
  return { request, answer: () => answer(), fail: (e: unknown) => fail(e) };
}

/* What the page lock does to the page, seen from outside it. */
function probe() {
  const outside = document.createElement('div');
  document.body.append(outside);
  const shortcut = vi.fn();
  window.addEventListener('keydown', shortcut);
  return {
    blocked() {
      shortcut.mockClear();
      outside.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true }));
      const keys = shortcut.mock.calls.length === 0;
      expect(outside.hasAttribute('inert')).toBe(keys);
      return keys;
    },
    remove() {
      window.removeEventListener('keydown', shortcut);
      outside.remove();
    },
  };
}

describe('mergeKeepingSaves blocks the page (#6866)', () => {
  let page: ReturnType<typeof probe>;
  beforeEach(() => {
    page = probe();
  });
  afterEach(() => page.remove());
  const merging = (t: ReturnType<typeof setup>) => t.store.getState().ui.mergingBookId;

  it('blocks, saves a half-typed field, then sends the merge, and unblocks after the answer', async () => {
    const t = setup();
    const field = document.createElement('input');
    document.body.append(field);
    field.focus();
    const seen: string[] = [];
    field.addEventListener('blur', () => {
      seen.push('blur');
      t.move(3);
    });
    putBookState.mockImplementationOnce(async (id: string, req: never) => {
      seen.push('save');
      return t.disk.serve(id, req);
    });
    const request = held(t);
    const done = t.merge(() => {
      seen.push(page.blocked() ? 'merge, blocked' : 'merge, open');
      return request.request();
    });
    await advance(0);

    expect(seen).toEqual(['blur', 'save', 'merge, blocked']);
    expect(merging(t)).toBe('b');
    request.answer();
    await done;
    await advance(0);
    expect(page.blocked()).toBe(false);
    expect(merging(t)).toBeNull();
    expect(t.speakers()).toEqual(['amy', 'marcus', 'marcus']);
    expect(document.activeElement).toBe(field);
    field.remove();
  });

  it('is blocked while the queued save is still being sent', async () => {
    const t = setup();
    const release = t.disk.hold(() => true);
    t.move(3);
    const done = t.merge();

    expect(page.blocked()).toBe(true);
    await advance(0);
    release();
    await advance(0);
    await done;
    expect(page.blocked()).toBe(false);
  });

  it.each([
    ['the request fails', new Error('retirement failed')],
    ['the server is busy', Object.assign(new Error('busy'), { code: 'book_busy' })],
  ])('unblocks when %s', async (_, error) => {
    const t = setup();
    const request = held(t);
    const done = expect(t.merge(request.request)).rejects.toBe(error);
    await advance(0);
    expect(page.blocked()).toBe(true);
    request.fail(error);
    await done;

    expect(page.blocked()).toBe(false);
    expect(merging(t)).toBeNull();
  });

  it('unblocks when the queued save cannot be sent', async () => {
    const t = setup();
    t.disk.failNext(4);
    t.move(3);
    const done = expect(t.merge()).rejects.toThrow(SAVE_FAILED_BEFORE_MERGE);
    await advance(20_000);
    await done;

    expect(page.blocked()).toBe(false);
    expect(merging(t)).toBeNull();
  });

  it('unblocks when the book was closed meanwhile', async () => {
    const t = setup();
    const request = held(t);
    const done = t.merge(request.request);
    await advance(0);
    t.dispatch(manuscriptActions.resetForBook('other'));
    request.answer();
    await done;

    expect(page.blocked()).toBe(false);
    expect(merging(t)).toBeNull();
  });

  it('unblocks when applying the answer throws', async () => {
    const t = setup();
    const done = expect(
      t.dispatch(
        mergeKeepingSaves('b', t.send, () => {
          throw new Error('apply');
        }),
      ) as Promise<void>,
    ).rejects.toThrow('apply');
    await advance(0);
    await done;

    expect(page.blocked()).toBe(false);
    expect(merging(t)).toBeNull();
  });

  it('gives up on a request that never answers, and ignores a late answer', async () => {
    const t = setup();
    const request = held(t);
    const done = expect(t.merge(request.request)).rejects.toThrow(MERGE_TIMED_OUT);
    await advance(MERGE_TIMEOUT_MS - 1);
    expect(page.blocked()).toBe(true);
    await advance(1);
    await done;

    expect(MERGE_TIMEOUT_MS).toBe(60_000);
    expect(page.blocked()).toBe(false);
    expect(merging(t)).toBeNull();
    expect(t.marks()).toBe(1);
    request.answer();
    await advance(0);
    expect(t.speakers().at(1)).toBe('marcus');
    expect(t.store.getState().manuscript.sentences[1].characterId).toBe('wren');
  });

  it('gives up on a queued save that never answers, without sending the merge', async () => {
    const t = setup();
    t.disk.hold(() => true);
    t.move(3);
    const done = expect(t.merge()).rejects.toThrow(SAVE_FAILED_BEFORE_MERGE);
    await advance(MERGE_TIMEOUT_MS);
    await done;

    expect(t.send).not.toHaveBeenCalled();
    expect(page.blocked()).toBe(false);
    expect(t.marks()).toBeUndefined();
  });

  it('does not start a second merge while one runs', async () => {
    const t = setup();
    const request = held(t);
    const first = t.merge(request.request);
    await advance(0);
    const second = vi.fn(async () => ({ characters: [] as never[] }));
    await t.merge(second);

    expect(second).not.toHaveBeenCalled();
    expect(page.blocked()).toBe(true);
    request.answer();
    await first;
    await t.merge(second);
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe('a save made while a merge runs (#6866)', () => {
  const during = async (t: ReturnType<typeof setup>) => {
    const request = held(t);
    const done = t.merge(request.request);
    await advance(0);
    return { ...request, done };
  };

  it('is built after the answer, without the merged-away character', async () => {
    const t = setup();
    const merge = await during(t);
    t.emote(1);
    await advance(10_000);
    expect(t.disk.log).toEqual([]);
    merge.answer();
    await merge.done;
    await advance(10_000);

    expect(t.onDiskLines()).toEqual([
      ['amy', 'angry'],
      ['marcus', undefined],
      ['amy', undefined],
    ]);
  });

  it('counts as a write a read cannot have seen', async () => {
    const t = setup();
    const merge = await during(t);
    const seq = t.dispatch(beginFullRead('b')) as number;
    t.recolour();

    expect(t.dispatch(castWrittenSince('b', seq))).toBe(true);
    merge.answer();
    await merge.done;
  });

  it('is still sent when the merge fails without having landed', async () => {
    const t = setup();
    const merge = await during(t);
    t.emote(1);
    const failed = expect(merge.done).rejects.toThrow('no');
    merge.fail(new Error('no'));
    await failed;
    await advance(10_000);

    expect(t.onDiskLines()[0]).toEqual(['amy', 'angry']);
    expect(t.speakers()).toEqual(['amy', 'wren', 'amy']);
  });

  it('is refused, with a notice, when the failed merge did land', async () => {
    const t = setup();
    const merge = await during(t);
    t.emote(1);
    const failed = expect(merge.done).rejects.toThrow('lost');
    t.mergeOnDisk();
    merge.fail(new Error('lost'));
    await failed;
    await advance(10_000);

    expect(t.speakers()).toEqual(['amy', 'marcus', 'amy']);
    expect(t.disk.log.map((p) => [p.base, p.outcome])).toEqual([[true, '409']]);
    expect(t.store.getState().notifications.toasts).toHaveLength(1);
  });

  it('is sent with no condition after a refused merge', async () => {
    const t = setup();
    const merge = await during(t);
    t.emote(1);
    const busy = Object.assign(new Error('busy'), { code: 'book_busy' });
    const failed = expect(merge.done).rejects.toBe(busy);
    merge.fail(busy);
    await failed;
    await advance(10_000);

    expect(t.disk.log.map((p) => [p.base, p.outcome])).toEqual([[false, 'ok']]);
  });

  it('is sent as it was made when the book was closed meanwhile', async () => {
    const t = setup();
    const merge = await during(t);
    t.emote(1);
    t.dispatch(manuscriptActions.resetForBook('other'));
    merge.answer();
    await merge.done;
    await advance(10_000);

    expect(t.onDiskLines()).toEqual([
      ['amy', 'angry'],
      ['wren', undefined],
      ['amy', undefined],
    ]);
  });

  it('goes out at once when the book is flushed meanwhile', async () => {
    const t = setup();
    const merge = await during(t);
    t.emote(1);
    await (t.dispatch(flushBookPersistence('b')) as Promise<unknown>);

    expect(t.disk.log.map((p) => p.outcome)).toEqual(['ok']);
    merge.answer();
    await merge.done;
  });
});

/* The merge is given up on after 60 s, the book is read again, and only then does the
   server merge and answer. */
describe('a merge that answers after it was given up on (#6866)', () => {
  const wren = { id: 'wren', name: 'Wren', role: '', color: 'narrator' };
  const castOnDisk = (t: ReturnType<typeof setup>) =>
    (t.disk.books.get('b')!.cast!.characters as { id: string; color: string }[]).map((c) => [
      c.id,
      c.color,
    ]);
  /* What Layout's full read does: stamp, read, learn the revisions, hydrate. */
  const fullRead = (t: ReturnType<typeof setup>) => {
    const seq = t.dispatch(beginFullRead('b')) as number;
    const book = structuredClone(t.disk.books.get('b')!);
    t.dispatch(learnSliceRevisions('b', t.disk.revisions('b'), seq));
    t.dispatch(
      manuscriptActions.hydrateFromBookState({
        state: { bookId: 'b', manuscriptId: 'm', title: 'The Northern Star' } as never,
        sentences: book.manuscript!.sentences as never,
      }),
    );
    t.dispatch(castActions.hydrateCharacters(book.cast!.characters as never));
  };
  async function givenUp() {
    const t = setup();
    t.disk.write('b', 'cast', { characters: [amy, wren] });
    fullRead(t);
    let answer!: () => void;
    let fail!: (e: unknown) => void;
    const request = () =>
      new Promise<{ characters: never[] }>((resolve, reject) => {
        answer = () => resolve({ characters: [amy] as never[] });
        fail = reject;
      });
    const done = expect(t.merge(request)).rejects.toThrow(MERGE_TIMED_OUT);
    await advance(MERGE_TIMEOUT_MS);
    await done;
    return {
      t,
      answer: () => answer(),
      fail: (e: unknown) => fail(e),
      /* The server merges. */
      land: () => {
        t.mergeOnDisk();
        t.disk.write('b', 'cast', { characters: [amy] });
      },
    };
  }
  const toasts = (t: ReturnType<typeof setup>) => t.store.getState().notifications.toasts.length;

  it.each(['the answer is in', 'the answer is still out'])(
    'keeps the old character gone when the colour is changed after it landed and %s',
    async (when) => {
      const merge = await givenUp();
      const { t } = merge;
      fullRead(t);
      merge.land();
      if (when === 'the answer is in') merge.answer();
      await advance(0);
      t.recolour();
      await advance(10_000);

      expect(castOnDisk(t)).toEqual([['amy', 'narrator']]);
      expect(t.disk.log.map((p) => [p.base, p.outcome])).toEqual([[true, '409']]);
      expect(toasts(t)).toBe(1);
    },
  );

  it.each([
    ['success', (m: { answer: () => void }) => m.answer()],
    ['an unclear error', (m: { fail: (e: unknown) => void }) => m.fail(new Error('reset'))],
  ])('asks for another full read after a late %s, then saves as usual', async (_, settle) => {
    const merge = await givenUp();
    const { t } = merge;
    fullRead(t);
    expect(t.marks()).toBe(1);
    merge.land();
    settle(merge);
    await advance(0);
    expect(t.marks()).toBe(2);

    fullRead(t);
    t.recolour();
    await advance(10_000);
    expect(t.disk.log.map((p) => [p.base, p.outcome])).toEqual([[false, 'ok']]);
    expect(castOnDisk(t)).toEqual([['amy', 'peach']]);
  });

  it('reads nothing again after a late refusal, and saves as usual', async () => {
    const merge = await givenUp();
    const { t } = merge;
    merge.fail(Object.assign(new Error('busy'), { code: 'book_busy' }));
    await advance(0);
    t.recolour();
    await advance(10_000);

    expect(t.marks()).toBe(1);
    expect(t.disk.log.map((p) => [p.base, p.outcome])).toEqual([[false, 'ok']]);
  });

  it('keeps a change made before the merge lands', async () => {
    const merge = await givenUp();
    const { t } = merge;
    fullRead(t);
    t.recolour();
    await advance(10_000);

    expect(t.disk.log.map((p) => p.outcome)).toEqual(['ok']);
    expect(castOnDisk(t)).toContainEqual(['amy', 'peach']);
    merge.answer();
  });

  it('does not let a line edit still waiting when the book is read write the old id', async () => {
    const merge = await givenUp();
    const { t } = merge;
    merge.land();
    merge.answer();
    await advance(0);
    t.emote(1);
    fullRead(t);
    await advance(10_000);

    expect(t.speakers()).toEqual(['amy', 'marcus', 'amy']);
    expect(toasts(t)).toBe(1);
  });

  it('asks for the book to be read when it was closed by the time of the answer', async () => {
    const merge = await givenUp();
    const { t } = merge;
    fullRead(t);
    t.dispatch(manuscriptActions.resetForBook('other'));
    merge.land();
    merge.answer();
    await advance(0);

    expect(t.marks()).toBe(2);
  });

  it('keeps the old character gone when another merge ran in between', async () => {
    const merge = await givenUp();
    const { t } = merge;
    fullRead(t);
    await t.merge(async () => ({ characters: [amy, wren] as never[] }));
    await advance(0);
    /* The page holds the second merge's answer; it is read again. */
    expect(t.marks()).toBe(2);
    merge.land();
    t.recolour();
    await advance(10_000);

    expect(castOnDisk(t)).toEqual([['amy', 'narrator']]);
    expect(toasts(t)).toBe(1);
    merge.answer();
  });
});

/* #6933 rule 4 — a held line edit, over every way a merge can end. */
describe('mergeKeepingSaves after a refused or renumbering merge (#6933)', () => {
  type Test = ReturnType<typeof setup>;
  const refusal = (code: string, sentencesRenumbered?: boolean) =>
    Object.assign(new Error(`the server's ${code} sentence`), { code, sentencesRenumbered });
  /* What finishing a stopped chapter change does: the lines get new numbers. */
  const renumber = (t: Test) =>
    t.disk.write('b', 'manuscript', { sentences: t.onDisk().map((s) => ({ ...s, id: s.id + 10 })) });
  const toasts = (t: Test) =>
    (t.store.getState() as unknown as { notifications: { toasts: { message: string }[] } })
      .notifications.toasts.map((n) => n.message);

  /* A line edit made while the request is out, so it is held until the merge is over. */
  async function mergeWithHeldEdit(t: Test, answer: () => unknown) {
    const merging = t
      .merge(async () => {
        t.emote(3);
        return answer() as { characters: never[] };
      })
      .catch((e: unknown) => e);
    await advance(0);
    await merging;
    await advance(10_000);
  }

  const saved = (t: Test, base: boolean) => {
    expect(sent(t)).toEqual([[base, 'ok']]);
    expect(t.onDisk().map((s) => (s as { emotion?: string }).emotion)).toContain('angry');
  };
  const refusedWithMessage = (t: Test) => {
    expect(sent(t)).toEqual([[true, '409']]);
    expect(toasts(t)).toEqual([expect.stringContaining('weren\'t saved')]);
    expect(t.onDisk().map((s) => s.id)).toEqual([11, 12, 13]);
  };

  it('success: the held edit is saved and the book is not marked', async () => {
    const t = setup();
    await mergeWithHeldEdit(t, () => {
      t.mergeOnDisk();
      return { characters: [] };
    });

    saved(t, false);
    expect(t.marks()).toBeUndefined();
  });

  it('success with sentencesRenumbered: the held edit keeps the old revision and the book is read again', async () => {
    const t = setup();
    await mergeWithHeldEdit(t, () => {
      /* The server finishes a stopped change first, then takes the merge's `before`. */
      renumber(t);
      const before = t.disk.revisions('b');
      t.mergeOnDisk();
      return {
        characters: [],
        sentencesRenumbered: true,
        mergeRevisions: { before, after: t.disk.revisions('b') },
      };
    });

    refusedWithMessage(t);
    expect(t.marks()).toBeGreaterThan(0);
  });

  /* Red when: a marked book does not take the merge's revision, so its next save is refused. */
  it('success after a failed chapter change that wrote nothing: the next edit is accepted', async () => {
    const t = setup();
    t.dispatch(noteFailedChapterChange('b'));
    await t.merge(async () => {
      const before = t.disk.revisions('b');
      t.mergeOnDisk();
      return { characters: [] as never[], mergeRevisions: { before, after: t.disk.revisions('b') } };
    });
    await advance(0);

    t.move(1);
    await advance(10_000);

    expect(sent(t)).toEqual([[true, 'ok']]);
    expect(t.speakers()).toEqual(['marcus', 'marcus', 'amy']);
    expect(toasts(t)).toEqual([]);
  });

  it('restructure_pending: the held edit and later ones carry their base and the book is marked', async () => {
    const t = setup();
    await mergeWithHeldEdit(t, () => {
      throw refusal('restructure_pending');
    });

    saved(t, true);
    expect(t.marks()).toBeGreaterThan(0);

    /* The server may still finish the change at any time, so the next save says what it read. */
    t.move(1);
    await advance(10_000);
    expect(sent(t)).toEqual([
      [true, 'ok'],
      [true, 'ok'],
    ]);
  });

  it('sentences_unreadable: the held edit is saved as usual and the book is not marked', async () => {
    const t = setup();
    await mergeWithHeldEdit(t, () => {
      throw refusal('sentences_unreadable');
    });

    saved(t, false);
    expect(t.marks()).toBeUndefined();
  });

  it('sentences_unreadable with sentencesRenumbered: the held edit keeps the old revision and the book is marked', async () => {
    const t = setup();
    await mergeWithHeldEdit(t, () => {
      renumber(t);
      throw refusal('sentences_unreadable', true);
    });

    refusedWithMessage(t);
    expect(t.marks()).toBeGreaterThan(0);
  });
});
