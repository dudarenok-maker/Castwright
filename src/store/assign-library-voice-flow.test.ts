/* #4948 — assignLibraryVoiceFlow: save first, ask the server, and mirror only
   into a book this tab still holds. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { combineReducers, configureStore } from '@reduxjs/toolkit';

const { assignLibraryVoice, getVoices, getBookState, putBookState, listVoiceLibrary } = vi.hoisted(
  () => ({
    assignLibraryVoice: vi.fn(),
    getVoices: vi.fn(),
    getBookState: vi.fn(),
    putBookState: vi.fn(),
    listVoiceLibrary: vi.fn(),
  }),
);
vi.mock('../lib/api', () => ({
  api: { assignLibraryVoice, getVoices, getBookState, putBookState, listVoiceLibrary },
}));

import { assignLibraryVoiceFlow } from './assign-library-voice-flow';
import { persistenceMiddleware } from './persistence-middleware';
import { castSlice, castActions } from './cast-slice';
import { chaptersSlice } from './chapters-slice';
import { uiSlice } from './ui-slice';
import { voicesSlice } from './voices-slice';
import { voiceLibrarySlice, type VoiceLibraryEntry } from './voice-library-slice';
import { notificationsSlice } from './notifications-slice';
import { manuscriptSlice, manuscriptActions } from './manuscript-slice';
import { loadedBookSlice } from './loaded-book-slice';
import { changeLogSlice } from './change-log-slice';
import { bookMetaSlice } from './book-meta-slice';
import type { Character, Chapter } from '../lib/types';
import type { AppDispatch, RootState } from '.';

const entry = { voiceUuid: 'lib-1', name: 'Marlow' } as VoiceLibraryEntry;
const before: Character = {
  id: 'bob',
  name: 'Bob',
  role: 'role',
  color: 'bob',
  voiceState: 'generated',
};
const after: Character = {
  ...before,
  voiceState: 'tuned',
  voiceUuid: 'u1',
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1' } },
};
const card = { id: 'v_new', character: 'Bob', gradient: ['#000', '#fff'] };
const answer = { updated: 1, written: ['qwen'], character: after };

const chapter = (id: number, state: string, speaker: string) =>
  ({ id, state, excluded: false, characters: { [speaker]: {} } }) as unknown as Chapter;

function makeStore(held: string | null = 'b1', who = 'bob') {
  const reducer = combineReducers({
    cast: castSlice.reducer,
    chapters: chaptersSlice.reducer,
    ui: uiSlice.reducer,
    voices: voicesSlice.reducer,
    voiceLibrary: voiceLibrarySlice.reducer,
    notifications: notificationsSlice.reducer,
    manuscript: manuscriptSlice.reducer,
    loadedBook: loadedBookSlice.reducer,
    changeLog: changeLogSlice.reducer,
    bookMeta: bookMetaSlice.reducer,
  });
  const initial = reducer(undefined, { type: '@@init' });
  return configureStore({
    reducer,
    preloadedState: {
      ...initial,
      cast: { ...initial.cast, characters: [{ ...before, id: who }] },
      chapters: {
        ...initial.chapters,
        chapters: [chapter(1, 'done', who), chapter(2, 'queued', who), chapter(3, 'done', 'x')],
      },
      ui: {
        ...initial.ui,
        ttsModelKey: 'qwen3-tts-0.6b' as const,
        stage: (held ? { kind: 'ready', bookId: held, view: 'cast' } : initial.ui.stage) as never,
      },
      loadedBook: { loadedBookId: held, loadedManuscriptId: held ? 'm1' : null },
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(persistenceMiddleware),
  });
}

type Store = ReturnType<typeof makeStore>;

const run = (
  store: Store,
  confirm?: Parameters<typeof assignLibraryVoiceFlow>[0]['confirm'],
  bookId = 'b1',
) =>
  assignLibraryVoiceFlow({ entry, bookId, characterId: 'bob', confirm })(
    store.dispatch as unknown as AppDispatch,
    store.getState as unknown as () => RootState,
  );

const row = (store: Store) => store.getState().cast.characters[0];
const allAnswer = {
  ...answer,
  books: [
    { bookId: 'b1', title: 'One', outcome: 'assigned' },
    { bookId: 'b2', title: 'Two', outcome: 'assigned' },
  ],
};

beforeEach(() => {
  assignLibraryVoice.mockReset().mockResolvedValue(answer);
  getVoices.mockReset().mockResolvedValue({ voices: [card] });
  getBookState.mockReset();
  putBookState.mockReset().mockResolvedValue(undefined);
  listVoiceLibrary.mockReset().mockResolvedValue({ voices: [entry] });
});

describe('assignLibraryVoiceFlow', () => {
  it('asks in the confirming mode with the model key, and returns done', async () => {
    const store = makeStore();
    await expect(run(store)).resolves.toEqual({ kind: 'done' });
    expect(assignLibraryVoice).toHaveBeenCalledWith('lib-1', {
      bookId: 'b1',
      characterId: 'bob',
      modelKey: 'qwen3-tts-0.6b',
      confirm: {},
    });
    expect(listVoiceLibrary).toHaveBeenCalledOnce();
  });

  it("passes the answers on, and hands back the server's warning", async () => {
    assignLibraryVoice.mockResolvedValue({ ...answer, warning: 'Other language.' });
    const store = makeStore();
    await expect(run(store, { replace: true, series: 'book' })).resolves.toEqual({
      kind: 'done',
      warning: 'Other language.',
    });
    expect(assignLibraryVoice.mock.calls[0][1].confirm).toEqual({ replace: true, series: 'book' });
  });

  it("returns confirm with the server's fields and changes nothing", async () => {
    const seriesBooks = [{ bookId: 'b2', title: 'Two', state: 'differs' }];
    assignLibraryVoice.mockRejectedValue(
      Object.assign(new Error('Confirm first.'), {
        code: 'confirm_needed',
        needs: ['replace', 'series'],
        engine: 'kokoro',
        seriesBooks,
        picked: { hasVoice: true, switchEngine: false },
      }),
    );
    const store = makeStore();
    await expect(run(store)).resolves.toEqual({
      kind: 'confirm',
      message: 'Confirm first.',
      needs: ['replace', 'series'],
      engine: 'kokoro',
      seriesBooks,
      picked: { hasVoice: true, switchEngine: false },
    });
    expect(row(store)).toEqual(before);
    expect(listVoiceLibrary).not.toHaveBeenCalled();
  });

  it('returns failed with the message of any other refusal', async () => {
    assignLibraryVoice.mockRejectedValue(
      Object.assign(new Error('Analysis is running.'), { code: 'book_busy' }),
    );
    const store = makeStore();
    await expect(run(store)).resolves.toEqual({ kind: 'failed', message: 'Analysis is running.' });
    expect(row(store)).toEqual(before);
  });

  it('reads the model key when Assign is pressed, not after the save', async () => {
    const store = makeStore();
    store.dispatch(castActions.setCharacters([before]));
    putBookState.mockImplementation(async () => {
      store.dispatch(uiSlice.actions.setTtsModelKey('coqui-xtts-v2'));
    });
    await run(store);
    expect(putBookState).toHaveBeenCalledOnce();
    expect(assignLibraryVoice.mock.calls[0][1].modelKey).toBe('qwen3-tts-0.6b');
  });

  it('saves the queued cast change before it calls the route', async () => {
    const store = makeStore();
    store.dispatch(castActions.setCharacters([before]));
    await run(store);
    expect(putBookState).toHaveBeenCalledOnce();
    expect(putBookState.mock.invocationCallOrder[0]).toBeLessThan(
      assignLibraryVoice.mock.invocationCallOrder[0],
    );
  });

  it('assigns nothing when the cast save fails', async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (409): refused'));
    const store = makeStore();
    store.dispatch(castActions.setCharacters([before]));
    await expect(run(store)).resolves.toEqual({
      kind: 'failed',
      message: "Couldn't save your latest cast changes, so the voice wasn't assigned. Try again.",
    });
    expect(assignLibraryVoice).not.toHaveBeenCalled();
  });

  it('mirrors the row, marks chapters stale and refreshes cards without saving the cast', async () => {
    const store = makeStore();
    await run(store);
    expect(row(store)).toEqual(after);
    expect(store.getState().ui.staleAudio).toEqual({
      characterId: 'bob',
      characterName: 'Bob',
      chapterIds: [1],
      bookId: 'b1',
    });
    expect(getVoices).toHaveBeenCalledWith({ currentBookId: 'b1', engine: 'qwen' });
    expect(store.getState().voices.voices).toEqual([card]);
    await new Promise((r) => setTimeout(r, 900));
    expect(putBookState).not.toHaveBeenCalled();
  });

  it.each([null, 'b9'])('changes no cast on screen when the tab holds %s', async (held) => {
    const store = makeStore(held);
    await expect(run(store)).resolves.toEqual({ kind: 'done' });
    expect(row(store)).toEqual(before);
    expect(store.getState().ui.staleAudio).toBeNull();
    expect(getVoices).not.toHaveBeenCalled();
    expect(getBookState).not.toHaveBeenCalled();
  });

  it('changes nothing when the tab moves to another book while the call runs', async () => {
    const store = makeStore();
    assignLibraryVoice.mockImplementation(async () => {
      store.dispatch(manuscriptActions.resetForBook('b9'));
      return allAnswer;
    });
    await run(store, { series: 'all' });
    expect(row(store)).toEqual(before);
    expect(store.getState().ui.staleAudio).toBeNull();
    expect(getVoices).not.toHaveBeenCalled();
    expect(getBookState).not.toHaveBeenCalled();
  });

  describe('all books, with a held book that is not the picked one', () => {
    const theirs = { ...after, id: 'robert', name: 'Robert' };

    it('reads the held row again and mirrors it', async () => {
      assignLibraryVoice.mockResolvedValue(allAnswer);
      const store = makeStore('b2', 'robert');
      getBookState.mockResolvedValue({ cast: { characters: [theirs] } });
      await run(store, { series: 'all' });
      expect(getBookState).toHaveBeenCalledWith('b2');
      expect(row(store).overrideTtsVoices).toEqual(after.overrideTtsVoices);
      expect(store.getState().ui.staleAudio?.chapterIds).toEqual([1]);
      expect(getVoices).toHaveBeenCalledWith({ currentBookId: 'b2', engine: 'qwen' });
    });

    it('reads nothing when the held book was left alone', async () => {
      assignLibraryVoice.mockResolvedValue({
        ...allAnswer,
        books: [allAnswer.books[0], { bookId: 'b2', title: 'Two', outcome: 'left_alone' }],
      });
      const store = makeStore('b2');
      await run(store, { series: 'all' });
      expect(getBookState).not.toHaveBeenCalled();
      expect(row(store)).toEqual(before);
    });

    it('changes nothing when the tab moves on while the row is read', async () => {
      assignLibraryVoice.mockResolvedValue(allAnswer);
      const store = makeStore('b2');
      getBookState.mockImplementation(async () => {
        store.dispatch(manuscriptActions.resetForBook('b9'));
        return { cast: { characters: [{ ...after }] } };
      });
      await run(store, { series: 'all' });
      expect(row(store)).toEqual(before);
      expect(getVoices).not.toHaveBeenCalled();
    });

    it('still reports done when the row cannot be read', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      assignLibraryVoice.mockResolvedValue(allAnswer);
      getBookState.mockRejectedValue(new Error('nope'));
      const store = makeStore('b2');
      await expect(run(store, { series: 'all' })).resolves.toEqual({
        kind: 'done',
        books: allAnswer.books,
      });
      expect(row(store)).toEqual(before);
      expect(log).toHaveBeenCalled();
      log.mockRestore();
    });

    it('calls only the row whose voice changed stale, not one that already had it', async () => {
      assignLibraryVoice.mockResolvedValue(allAnswer);
      const store = makeStore('b2', 'robert');
      /* 'x' already played this voice: the write gave it the shared ids only. */
      const same = { ...after, id: 'x', name: 'Bobby', voiceUuid: 'u_old' };
      store.dispatch(castActions.setCharacters([{ ...before, id: 'robert' }, same]));
      getBookState.mockResolvedValue({
        cast: { characters: [theirs, { ...same, voiceUuid: after.voiceUuid }] },
      });
      await run(store, { series: 'all' });
      expect(store.getState().cast.characters[1].voiceUuid).toBe(after.voiceUuid);
      expect(store.getState().ui.staleAudio).toEqual({
        characterId: 'robert',
        characterName: 'Robert',
        chapterIds: [1],
        bookId: 'b2',
      });
    });

    it('mirrors a book that already had the voice without calling its audio stale', async () => {
      assignLibraryVoice.mockResolvedValue({
        ...allAnswer,
        books: [allAnswer.books[0], { bookId: 'b2', title: 'Two', outcome: 'unchanged' }],
      });
      const store = makeStore('b2', 'robert');
      getBookState.mockResolvedValue({ cast: { characters: [theirs] } });
      await run(store, { series: 'all' });
      expect(row(store).voiceUuid).toBe('u1');
      expect(store.getState().ui.staleAudio).toBeNull();
    });
  });

  it('refreshes a held book whose linked row follows the picked one', async () => {
    assignLibraryVoice.mockResolvedValue({
      ...answer,
      books: [
        { bookId: 'b1', title: 'One', outcome: 'assigned' },
        { bookId: 'b2', title: 'Two', outcome: 'follows' },
      ],
    });
    const link = { bookId: 'b1', characterId: 'bob' };
    getBookState.mockResolvedValue({
      cast: {
        characters: [{ ...before, id: 'robert', matchedFrom: link, overrideTtsVoices: after.overrideTtsVoices }],
      },
    });
    const store = makeStore('b2', 'robert');
    await run(store, { series: 'all' });
    expect(row(store).overrideTtsVoices).toEqual(after.overrideTtsVoices);
    expect(store.getState().ui.staleAudio?.chapterIds).toEqual([1]);
  });

  it('leaves a held row that follows nothing alone', async () => {
    assignLibraryVoice.mockResolvedValue({
      ...answer,
      books: [{ bookId: 'b2', title: 'Two', outcome: 'follows' }],
    });
    getBookState.mockResolvedValue({
      cast: { characters: [{ ...before, id: 'robert', overrideTtsVoices: after.overrideTtsVoices }] },
    });
    const store = makeStore('b2', 'robert');
    await run(store, { series: 'all' });
    expect(row(store).overrideTtsVoices).toBeUndefined();
    expect(store.getState().ui.staleAudio).toBeNull();
  });

  it('does not read or announce a held follower under "Only this book"', async () => {
    assignLibraryVoice.mockResolvedValue({
      ...answer,
      followers: {
        moved: [],
        kept: [{ bookId: 'b2', title: 'Two', characterId: 'robert', name: 'Robert' }],
        failed: [],
      },
    });
    const store = makeStore('b2', 'robert');
    await run(store, { series: 'book' });
    expect(getBookState).not.toHaveBeenCalled();
    expect(row(store).overrideTtsVoices).toBeUndefined();
    expect(store.getState().ui.staleAudio).toBeNull();
  });

  it('hands back the list digest of a question, and that the list changed', async () => {
    assignLibraryVoice.mockRejectedValue(
      Object.assign(new Error('Changed.'), {
        code: 'confirm_needed',
        needs: ['series'],
        seriesDigest: 'd2',
        listChanged: true,
      }),
    );
    await expect(run(makeStore())).resolves.toMatchObject({
      kind: 'confirm',
      seriesDigest: 'd2',
      listChanged: true,
    });
  });
});

describe('assignLibraryVoiceFlow -- linked characters', () => {
  const followers = { moved: [{ bookId: 'b3', title: 'Book Three', characterId: 'wren', name: 'Wren' }], kept: [], failed: [] };
  const kept = { moved: [], kept: followers.moved, failed: [] };
  const said = (store: Store) => store.getState().notifications.toasts.map((t) => t.message);

  it('says which linked characters changed too', async () => {
    assignLibraryVoice.mockResolvedValue({ ...answer, followers });
    const store = makeStore();
    await run(store);
    expect(said(store)).toEqual(["Wren's voice also changed in Book Three."]);
  });

  it('does not say who was kept after "Only this book"', async () => {
    assignLibraryVoice.mockResolvedValue({ ...answer, followers: kept });
    const store = makeStore();
    await run(store, { series: 'book' });
    expect(said(store)).toEqual([]);
  });
});
