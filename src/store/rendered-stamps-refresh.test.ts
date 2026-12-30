/* #6724 — the "edited since render" maps follow the chapter's audio without a
   reload: a re-record, a repair, a finished generation, Reject and restore all
   re-read them from the book state. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { combineReducers, configureStore } from '@reduxjs/toolkit';

const { getBookState, rejectRevision, restorePreviousUnrecorded } = vi.hoisted(() => ({
  getBookState: vi.fn(),
  rejectRevision: vi.fn(),
  restorePreviousUnrecorded: vi.fn(),
}));
vi.mock('../lib/api', () => ({
  api: { getBookState, rejectRevision, restorePreviousUnrecorded },
}));

import { chaptersActions, chaptersSlice } from './chapters-slice';
import { loadedBookSlice } from './loaded-book-slice';
import { manuscriptActions, manuscriptSlice } from './manuscript-slice';
import { uiSlice } from './ui-slice';
import { renderedStampsRefreshMiddleware } from './rendered-stamps-refresh';
import { rejectRevisionOp } from './revisions-thunks';
import { isChapterReassignedSinceRender } from '../lib/stale-chapters';
import { restoreUnrecordedPreview } from './preview-thunks';

const maps = (hash: string, speaker = 'amy') => ({
  renderedSpeakersByChapter: { 1: { 1: speaker }, 2: { 1: speaker } },
  renderedTextByChapter: { 1: { 1: hash }, 2: { 1: `${hash}-2` } },
  renderedInstructByChapter: { 1: { 1: `${hash}-i` } },
});

function makeStore() {
  const store = configureStore({
    reducer: combineReducers({
      chapters: chaptersSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      ui: uiSlice.reducer,
    }),
    middleware: (get) => get().concat(renderedStampsRefreshMiddleware),
  });
  hold(store, 'book-a', 'old');
  return store;
}

function hold(
  store: { dispatch: (a: never) => unknown },
  bookId: string,
  hash: string,
  speaker?: string,
) {
  const dispatch = store.dispatch as (a: unknown) => unknown;
  dispatch(manuscriptActions.resetForBook(bookId));
  dispatch(
    chaptersActions.hydrateFromBookState({
      bookId,
      chapters: [],
      completedSlugs: [],
      characters: [],
      ...maps(hash, speaker),
    }),
  );
}

const audioUpdated = (chapterId: number) =>
  chaptersActions.markChapterAudioUpdated({ chapterId, renderedAt: '2026-01-01T00:00:00.000Z' });
const chapterOne = (store: ReturnType<typeof makeStore>) => [
  store.getState().chapters.renderedTextByChapter[1],
  store.getState().chapters.renderedInstructByChapter?.[1],
];
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  getBookState.mockReset().mockResolvedValue(maps('new'));
  rejectRevision.mockReset().mockResolvedValue({ pending: [], drift: [] });
  restorePreviousUnrecorded.mockReset().mockResolvedValue(undefined);
});

describe('rendered stamps refresh (#6724)', () => {
  it('re-reads the maps of the one chapter whose audio changed', async () => {
    const store = makeStore();
    store.dispatch(audioUpdated(1));
    await flush();

    expect(getBookState.mock.calls[0][0]).toBe('book-a');
    expect(chapterOne(store)).toEqual([{ 1: 'new' }, { 1: 'new-i' }]);
    expect(store.getState().chapters.renderedTextByChapter[2]).toEqual({ 1: 'old-2' });
  });

  it('drops a map the new audio does not have', async () => {
    getBookState.mockResolvedValue({ renderedTextByChapter: {} });
    const store = makeStore();
    store.dispatch(audioUpdated(1));
    await flush();

    expect(chapterOne(store)).toEqual([undefined, undefined]);
  });

  it('re-reads when a chapter finishes generating, and not on a progress tick', async () => {
    const store = makeStore();
    store.dispatch(chaptersActions.applyGenerationTick({ type: 'progress', chapterId: 1 } as never));
    await flush();
    expect(getBookState).not.toHaveBeenCalled();

    store.dispatch(
      chaptersActions.applyGenerationTick({ type: 'chapter_complete', chapterId: 1 } as never),
    );
    await flush();
    expect(chapterOne(store)).toEqual([{ 1: 'new' }, { 1: 'new-i' }]);
  });

  it('answers a burst of finished chapters with two reads', async () => {
    const store = makeStore();
    for (const id of [1, 2, 1, 2, 1]) store.dispatch(audioUpdated(id));
    await flush();

    expect(getBookState).toHaveBeenCalledTimes(2);
    expect(store.getState().chapters.renderedTextByChapter).toEqual(maps('new').renderedTextByChapter);
  });

  it('reads again for audio that changes while a read is in flight', async () => {
    let answer!: (v: unknown) => void;
    getBookState.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const store = makeStore();
    store.dispatch(audioUpdated(1));
    store.dispatch(audioUpdated(1));
    answer(maps('stale'));
    await flush();

    expect(chapterOne(store)).toEqual([{ 1: 'new' }, { 1: 'new-i' }]);
  });

  it('leaves another book alone when the book is switched while the read is in flight', async () => {
    let answer!: (v: unknown) => void;
    getBookState.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const store = makeStore();
    store.dispatch(audioUpdated(1));
    hold(store, 'book-b', 'other');
    answer(maps('new'));
    await flush();

    expect(chapterOne(store)).toEqual([{ 1: 'other' }, { 1: 'other-i' }]);
  });

  it('keeps the maps when the read fails', async () => {
    getBookState.mockRejectedValue(new Error('offline'));
    const store = makeStore();
    store.dispatch(audioUpdated(1));
    await flush();

    expect(chapterOne(store)).toEqual([{ 1: 'old' }, { 1: 'old-i' }]);
  });

  it('re-reads after Reject restores the old audio', async () => {
    const store = makeStore();
    await store.dispatch(
      rejectRevisionOp({ bookId: 'book-a', revisionId: 'r1', chapterId: 1 }) as never,
    );
    await flush();

    expect(chapterOne(store)).toEqual([{ 1: 'new' }, { 1: 'new-i' }]);
  });

  it('re-reads after an unrecorded take is restored', async () => {
    const store = makeStore();
    await store.dispatch(
      restoreUnrecordedPreview({
        bookId: 'book-a',
        previewChapterId: 1,
        characterId: 'amy',
        stub: { hasPreviousAudio: true },
      } as never) as never,
    );
    await flush();

    expect(chapterOne(store)).toEqual([{ 1: 'new' }, { 1: 'new-i' }]);
  });

  /* The manuscript now gives sentence 1 to castor; the audio was rendered as amy. */
  const reassigned = (store: ReturnType<typeof makeStore>) =>
    isChapterReassignedSinceRender(store.getState().chapters.renderedSpeakersByChapter[1], [
      { id: 1, characterId: 'castor' },
    ]);

  it('clears the reassigned mark once a generation renders the new speaker', async () => {
    getBookState.mockResolvedValue(maps('new', 'castor'));
    const store = makeStore();
    expect(reassigned(store)).toBe(true);
    store.dispatch(
      chaptersActions.applyGenerationTick({ type: 'chapter_complete', chapterId: 1 } as never),
    );
    await flush();

    expect(reassigned(store)).toBe(false);
    expect(store.getState().chapters.renderedSpeakersByChapter[1]).toEqual({ 1: 'castor' });
    expect(store.getState().chapters.renderedSpeakersByChapter[2]).toEqual({ 1: 'amy' });
  });

  /* A re-record refuses or skips a reassigned line, so its segment keeps the
     old speaker and the read answers the same map. */
  it('keeps the reassigned mark after a re-record or repair', async () => {
    const store = makeStore();
    store.dispatch(audioUpdated(1));
    await flush();

    expect(reassigned(store)).toBe(true);
  });

  it('brings the reassigned mark back when Reject restores the old speaker', async () => {
    const store = makeStore();
    hold(store, 'book-a', 'old', 'castor');
    expect(reassigned(store)).toBe(false);
    await store.dispatch(
      rejectRevisionOp({ bookId: 'book-a', revisionId: 'r1', chapterId: 1 }) as never,
    );
    await flush();

    expect(reassigned(store)).toBe(true);
  });

  it('applies the chapters owed by a failed read with the next one that lands', async () => {
    getBookState.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(null);
    const store = makeStore();
    store.dispatch(audioUpdated(1));
    await flush();
    store.dispatch(audioUpdated(3));
    await flush();
    expect(chapterOne(store)).toEqual([{ 1: 'old' }, { 1: 'old-i' }]);

    store.dispatch(audioUpdated(2));
    await flush();

    expect(getBookState).toHaveBeenCalledTimes(3);
    expect(chapterOne(store)).toEqual([{ 1: 'new' }, { 1: 'new-i' }]);
  });

  it('does not read for a replayed finished chapter', async () => {
    const store = makeStore();
    store.dispatch(
      chaptersActions.applyGenerationTick({
        type: 'chapter_complete',
        chapterId: 1,
        replayed: true,
      } as never),
    );
    await flush();

    expect(getBookState).not.toHaveBeenCalled();
  });

  it('does not read for a book whose rows are not held', async () => {
    const store = makeStore();
    await store.dispatch(
      rejectRevisionOp({ bookId: 'book-b', revisionId: 'r1', chapterId: 1 }) as never,
    );
    await flush();

    expect(getBookState).not.toHaveBeenCalled();
  });
});

/* #6724 — only Reject, Accept and restore move a chapter's render time back.
   Elsewhere the row may already hold the client's later stamp: the server's is
   behind it by the delivery delay, or still the old one ("take details
   pending"). */
describe('rendered stamps refresh — the render time (#6724)', () => {
  const OLD = '2026-01-01T00:00:00.000Z';
  const SERVER = '2026-03-01T00:00:00.000Z';
  const CLIENT = '2026-03-01T00:00:00.250Z';

  const serverAt = (at: string) => ({
    ...maps('new'),
    state: {
      chapters: [
        { id: 1, audioRenderedAt: at },
        { id: 2, audioRenderedAt: at },
      ],
    },
  });

  function renderedStore() {
    const store = makeStore();
    store.dispatch(
      chaptersActions.setChapters([1, 2].map((id) => ({ id, characters: {}, audioRenderedAt: OLD }) as never)),
    );
    return store;
  }
  const renderedAt = (store: ReturnType<typeof makeStore>, id = 1) =>
    store.getState().chapters.chapters.find((c) => c.id === id)?.audioRenderedAt;
  const stamped = (chapterId: number) =>
    chaptersActions.markChapterAudioUpdated({ chapterId, renderedAt: CLIENT });
  const reject = (store: ReturnType<typeof makeStore>) =>
    store.dispatch(
      rejectRevisionOp({ bookId: 'book-a', revisionId: 'r1', chapterId: 1 }) as never,
    ) as unknown as Promise<unknown>;

  it('keeps the new time when the server still answers the old one (take details pending)', async () => {
    getBookState.mockResolvedValue(serverAt(OLD));
    const store = renderedStore();
    store.dispatch(stamped(1));
    await flush();

    expect(chapterOne(store)).toEqual([{ 1: 'new' }, { 1: 'new-i' }]);
    expect(renderedAt(store)).toBe(CLIENT);
  });

  it('changes the time only once for a re-record or repair', async () => {
    getBookState.mockResolvedValue(serverAt(SERVER));
    const store = renderedStore();
    const seen = [renderedAt(store)];
    store.subscribe(() => {
      if (renderedAt(store) !== seen[seen.length - 1]) seen.push(renderedAt(store));
    });
    store.dispatch(stamped(1));
    await flush();

    expect(seen).toEqual([OLD, CLIENT]);
  });

  it('takes a newer server time after a generation', async () => {
    getBookState.mockResolvedValue(serverAt(SERVER));
    const store = renderedStore();
    store.dispatch(
      chaptersActions.applyGenerationTick({ type: 'chapter_complete', chapterId: 1 } as never),
    );
    await flush();

    expect(renderedAt(store)).toBe(SERVER);
  });

  it('goes back to the older time after Reject', async () => {
    getBookState.mockResolvedValue(serverAt(OLD));
    const store = renderedStore();
    store.dispatch(stamped(1));
    await flush();
    await reject(store);
    await flush();

    expect(renderedAt(store)).toBe(OLD);
  });

  it('remembers which owed chapter may go back when a failed read is made up', async () => {
    const store = renderedStore();
    getBookState.mockResolvedValue(serverAt(OLD));
    store.dispatch(stamped(1));
    store.dispatch(stamped(2));
    await flush();

    getBookState.mockRejectedValueOnce(new Error('offline'));
    await reject(store);
    await flush();
    expect(renderedAt(store)).toBe(CLIENT);

    store.dispatch(stamped(2));
    await flush();

    expect(renderedAt(store, 1)).toBe(OLD);
    expect(renderedAt(store, 2)).toBe(CLIENT);
  });
});

/* #5609 — a row's names say who Fix audio and Regenerate offer the chapter to. */
describe('rendered stamps refresh: who speaks in a finished chapter (#5609)', () => {
  const rows = () => {
    const store = makeStore();
    store.dispatch(
      chaptersActions.hydrateFromBookState({
        bookId: 'book-a',
        chapters: [
          { id: 1, slug: 'one', title: 'One', duration: '1:00' },
          { id: 2, slug: 'two', title: 'Two', duration: '1:00' },
        ] as never,
        completedSlugs: [],
        characters: [],
        chapterCharacters: { 1: ['amy'], 2: ['amy'] },
      }),
    );
    return store;
  };
  const names = (store: ReturnType<typeof makeStore>, id: number) =>
    store.getState().chapters.chapters.find((c) => c.id === id)!.characters;
  const finished = chaptersActions.applyGenerationTick({
    type: 'chapter_complete',
    chapterId: 1,
  } as never);

  it('adds a speaker the render holds that the row did not name', async () => {
    getBookState.mockResolvedValue({ chapterCharacters: { 1: ['amy', 'wren'], 2: ['wren'] } });
    const store = rows();
    store.dispatch(finished);
    await flush();

    expect(names(store, 1)).toEqual({ amy: 'done', wren: 'done' });
    /* Only the chapter whose audio changed. */
    expect(names(store, 2)).toEqual({ amy: 'queued' });
  });

  it('drops a name that no longer speaks in the chapter', async () => {
    getBookState.mockResolvedValue({ chapterCharacters: { 1: ['wren'] } });
    const store = rows();
    store.dispatch(finished);
    await flush();

    expect(names(store, 1)).toEqual({ wren: 'done' });
  });

  it('keeps the names when the read has none for the chapter', async () => {
    getBookState.mockResolvedValue({ chapterCharacters: {} });
    const store = rows();
    store.dispatch(finished);
    await flush();

    expect(names(store, 1)).toEqual({ amy: 'done' });
  });

  /* The answer lands after the chapter was asked for again. */
  it.each(['in_progress', 'queued'] as const)('leaves a row that is %s as it is', async (state) => {
    let answer!: (v: unknown) => void;
    getBookState.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const store = rows();
    store.dispatch(finished);
    store.dispatch(
      chaptersActions.setChapters(
        store.getState().chapters.chapters.map((c) => ({ ...c, state })),
      ),
    );
    answer({ chapterCharacters: { 1: ['wren'] } });
    await flush();

    expect(names(store, 1)).toEqual({ amy: 'done' });
  });
});

/* #5609 — the server takes a chapter's speakers from the current sentences on every read,
   so a line moved without a render changes the names a reload shows. */
describe('speaker names follow the lines a user moves (#5609)', () => {
  const rows = (aliases?: Record<string, string>) => {
    const store = makeStore();
    store.dispatch(
      manuscriptActions.hydrateFromBookState({
        state: { bookId: 'book-a', manuscriptId: 'm1', title: 'A' } as never,
        sentences: [
          { chapterId: 1, id: 1, text: 'a', characterId: 'amy' },
          { chapterId: 1, id: 2, text: 'b', characterId: 'amy' },
          { chapterId: 2, id: 1, text: 'cd', characterId: 'amy' },
          { chapterId: 3, id: 1, text: 'd', characterId: 'amy' },
        ] as never,
      }),
    );
    store.dispatch(
      chaptersActions.hydrateFromBookState({
        bookId: 'book-a',
        chapters: [
          { id: 1, slug: 'one', title: 'One', duration: '1:00' },
          { id: 2, slug: 'two', title: 'Two', duration: '1:00' },
          { id: 3, slug: 'three', title: 'Three', duration: '1:00' },
        ] as never,
        completedSlugs: ['one', 'two'],
        characters: [],
        chapterCharacters: { 1: ['amy'], 2: ['amy'], 3: ['amy'] },
        characterIdAliases: aliases,
      }),
    );
    return store;
  };
  const names = (store: ReturnType<typeof makeStore>) =>
    store.getState().chapters.chapters.map((c) => Object.keys(c.characters));
  const move = (chapterId: number, characterId: string) =>
    manuscriptActions.setSentenceCharacter({ chapterId, sentenceId: 1, characterId });

  it('renames a rendered chapter, and only the one whose speakers changed', () => {
    const store = rows();
    store.dispatch(move(1, 'wren'));
    expect(names(store)).toEqual([['wren', 'amy'], ['amy'], ['amy']]);
    store.dispatch(move(2, 'wren'));
    expect(names(store)).toEqual([['wren', 'amy'], ['wren'], ['amy']]);
  });

  it('leaves a chapter that is queued as it is', () => {
    const store = rows();
    store.dispatch(move(3, 'wren'));
    expect(names(store)).toEqual([['amy'], ['amy'], ['amy']]);
  });

  it('follows a bulk reassignment and its undo', () => {
    const store = rows();
    store.dispatch(
      manuscriptActions.setSentencesCharacterBulk({
        keys: [{ chapterId: 2, sentenceId: 1 }],
        characterId: 'wren',
        targetLabel: 'Wren',
      }),
    );
    expect(names(store)[1]).toEqual(['wren']);
    store.dispatch(manuscriptActions.undoBulkReassign());
    expect(names(store)[1]).toEqual(['amy']);
  });

  it('names the cast row a drifted id belongs to', () => {
    const store = rows({ 'wren-old': 'wren' });
    store.dispatch(move(2, 'wren-old'));
    expect(names(store)[1]).toEqual(['wren']);
  });

  it('leaves the rows alone when they are another book', () => {
    const store = rows();
    store.dispatch(
      chaptersActions.hydrateFromBookState({
        bookId: 'book-b',
        chapters: [{ id: 2, slug: 'two', title: 'Two', duration: '1:00' }] as never,
        completedSlugs: ['two'],
        characters: [],
        chapterCharacters: { 2: ['zed'] },
      }),
    );
    store.dispatch(move(2, 'wren'));
    expect(names(store)).toEqual([['zed']]);
  });

  it.each(['after the read went out', 'before the chapter completes'])(
    'keeps a moved line\'s speaker when the read is older than an edit made %s',
    async (when) => {
      let answer!: (v: unknown) => void;
      getBookState.mockReturnValueOnce(new Promise((r) => (answer = r)));
      const store = rows();
      const finished = chaptersActions.applyGenerationTick({
        type: 'chapter_complete',
        chapterId: 1,
      } as never);
      if (when === 'before the chapter completes') store.dispatch(move(1, 'wren'));
      store.dispatch(finished);
      if (when === 'after the read went out') store.dispatch(move(1, 'wren'));
      answer({ chapterCharacters: { 1: ['amy'] } });
      await flush();

      expect(names(store)[0]).toEqual(['wren', 'amy']);
    },
  );

  const toWren = (sentenceId: number) =>
    manuscriptActions.setSentenceCharacter({ chapterId: 1, sentenceId, characterId: 'wren' });
  it.each([
    {
      edit: 'a reassignment of several lines',
      before: [],
      action: manuscriptActions.setSentencesCharacter({
        chapterId: 2,
        sentenceIds: [1],
        characterId: 'wren',
      }),
      chapter: 1,
      expected: ['wren'],
    },
    {
      edit: 'a split line',
      before: [],
      action: manuscriptActions.splitSentence({
        chapterId: 2,
        sentenceId: 1,
        offsets: [1],
        characterIds: ['amy', 'wren'],
      }),
      chapter: 1,
      expected: ['amy', 'wren'],
    },
    {
      edit: 'merged sentences',
      before: [toWren(2)],
      action: manuscriptActions.mergeSentences({ chapterId: 1, sentenceIds: [1, 2] }),
      chapter: 0,
      expected: ['amy'],
    },
    {
      edit: 'a line made the title',
      before: [toWren(1)],
      action: manuscriptActions.promoteSentenceToTitle({ chapterId: 1, sentenceId: 1 }),
      chapter: 0,
      expected: ['amy'],
    },
  ])('follows $edit', ({ before, action, chapter, expected }) => {
    const store = rows();
    for (const earlier of before) store.dispatch(earlier);
    store.dispatch(action);
    expect(names(store)[chapter]).toEqual(expected);
  });
});
