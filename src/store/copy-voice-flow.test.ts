/* #6243 — copyVoiceFlow: save first, copy on the server, mirror only into the
   book still held, and refresh the cards only for the book still on the page. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { combineReducers, configureStore } from '@reduxjs/toolkit';

const { copyVoice, getVoices, putBookState } = vi.hoisted(() => ({
  copyVoice: vi.fn(),
  getVoices: vi.fn(),
  putBookState: vi.fn(),
}));
vi.mock('../lib/api', () => ({ api: { copyVoice, getVoices, putBookState } }));

import { copyVoiceFlow } from './copy-voice-flow';
import { persistenceMiddleware } from './persistence-middleware';
import { castSlice, castActions } from './cast-slice';
import { chaptersSlice } from './chapters-slice';
import { uiSlice } from './ui-slice';
import { voicesSlice } from './voices-slice';
import { notificationsSlice } from './notifications-slice';
import { manuscriptSlice, manuscriptActions } from './manuscript-slice';
import { loadedBookSlice } from './loaded-book-slice';
import { changeLogSlice } from './change-log-slice';
import { bookMetaSlice } from './book-meta-slice';
import type { Character, Chapter } from '../lib/types';
import type { AppDispatch, RootState } from '.';

const before: Character = {
  id: 'bob',
  name: 'Bob',
  role: 'role',
  color: 'bob',
  voiceState: 'generated',
  voiceId: 'v_narrator',
};
const after: Character = {
  id: 'bob',
  name: 'Bob',
  role: 'role',
  color: 'bob',
  voiceState: 'tuned',
  voiceUuid: 'u1',
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: 'qwen-u1' } },
};
const owner = { bookId: 'b0', characterId: 'eliza', character: 'Eliza' };
const card = { id: 'v_new', character: 'Bob', gradient: ['#000', '#fff'] };

const chapter = (id: number, state: string, speaker: string) =>
  ({ id, state, excluded: false, characters: { [speaker]: {} } }) as unknown as Chapter;

function makeStore() {
  const reducer = combineReducers({
    cast: castSlice.reducer,
    chapters: chaptersSlice.reducer,
    ui: uiSlice.reducer,
    voices: voicesSlice.reducer,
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
      cast: { ...initial.cast, characters: [before] },
      chapters: {
        ...initial.chapters,
        chapters: [chapter(1, 'done', 'bob'), chapter(2, 'queued', 'bob'), chapter(3, 'done', 'x')],
      },
      ui: { ...initial.ui, stage: { kind: 'ready', bookId: 'b1', view: 'cast' } as never },
      loadedBook: { loadedBookId: 'b1', loadedManuscriptId: 'm1' },
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(persistenceMiddleware),
  });
}

type Store = ReturnType<typeof makeStore>;

const run = (store: Store, replace?: boolean) =>
  copyVoiceFlow({ bookId: 'b1', characterId: 'bob', owner, engine: 'qwen', replace })(
    store.dispatch as unknown as AppDispatch,
    store.getState as unknown as () => RootState,
  );

const row = (store: Store) => store.getState().cast.characters[0];
const toasts = (store: Store) => store.getState().notifications.toasts.map((t) => t.message);
const leavePage = (store: Store) =>
  store.dispatch(uiSlice.actions.openBook({ id: 'b2', status: 'complete' }));

beforeEach(() => {
  copyVoice.mockReset().mockResolvedValue({ copied: true, character: after });
  getVoices.mockReset().mockResolvedValue({ voices: [card] });
  putBookState.mockReset().mockResolvedValue(undefined);
});

describe('copyVoiceFlow', () => {
  it('copies, mirrors the row, marks rendered chapters stale and refreshes the cards', async () => {
    const store = makeStore();
    await expect(run(store, true)).resolves.toBe('done');
    expect(copyVoice).toHaveBeenCalledWith({
      bookId: 'b1',
      characterId: 'bob',
      sourceBookId: 'b0',
      sourceCharacterId: 'eliza',
      replace: true,
    });
    expect(row(store)).toEqual(after);
    expect(store.getState().ui.staleAudio).toEqual({
      characterId: 'bob',
      characterName: 'Bob',
      chapterIds: [1],
      bookId: 'b1',
    });
    expect(getVoices).toHaveBeenCalledWith({ currentBookId: 'b1', engine: 'qwen' });
    expect(store.getState().voices.voices).toEqual([card]);
    expect(toasts(store)).toEqual([]);
  });

  it('marks nothing stale when the server says nothing was copied', async () => {
    copyVoice.mockResolvedValue({ copied: false, character: after });
    const store = makeStore();
    await expect(run(store)).resolves.toBe('done');
    expect(store.getState().ui.staleAudio).toBeNull();
  });

  it('saves the queued cast change before it calls the route', async () => {
    const store = makeStore();
    store.dispatch(castActions.setCharacters([before]));
    await run(store);
    expect(putBookState).toHaveBeenCalledOnce();
    expect(putBookState.mock.invocationCallOrder[0]).toBeLessThan(
      copyVoice.mock.invocationCallOrder[0],
    );
  });

  it('never calls the route when the cast save fails', async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (409): refused'));
    const store = makeStore();
    store.dispatch(castActions.setCharacters([before]));
    await expect(run(store)).resolves.toBe('failed');
    expect(copyVoice).not.toHaveBeenCalled();
    expect(toasts(store)).toContain(
      "Couldn't save your latest cast changes, so the voice wasn't assigned. Try again.",
    );
  });

  it('answers voice_exists with no toast and writes nothing', async () => {
    copyVoice.mockRejectedValue(Object.assign(new Error('has one'), { code: 'voice_exists' }));
    const store = makeStore();
    await expect(run(store)).resolves.toBe('voice_exists');
    expect(toasts(store)).toEqual([]);
    expect(row(store)).toEqual(before);
  });

  it('takes the read-only path on book_busy', async () => {
    copyVoice.mockRejectedValue(Object.assign(new Error('server busy text'), { code: 'book_busy' }));
    const store = makeStore();
    await expect(run(store)).resolves.toBe('failed');
    expect(store.getState().cast.analysisEra?.b1).toBeDefined();
    expect(toasts(store)).toHaveLength(1);
    expect(toasts(store)).not.toContain('server busy text');
  });

  it("shows the server's sentence on any other refusal", async () => {
    copyVoice.mockRejectedValue(Object.assign(new Error('Cloned.'), { code: 'cloned_voice' }));
    const store = makeStore();
    await expect(run(store)).resolves.toBe('failed');
    expect(toasts(store)).toEqual(['Cloned.']);
    expect(row(store)).toEqual(before);
  });

  it('writes nothing when another book is loaded during the request', async () => {
    const store = makeStore();
    copyVoice.mockImplementation(async () => {
      store.dispatch(manuscriptActions.resetForBook('b2'));
      return { copied: true, character: after };
    });
    await expect(run(store)).resolves.toBe('done');
    expect(row(store)).toEqual(before);
    expect(store.getState().ui.staleAudio).toBeNull();
    expect(getVoices).not.toHaveBeenCalled();
  });

  it('drops the card refresh when the page was left, though the cast slice is unchanged', async () => {
    const store = makeStore();
    getVoices.mockImplementation(async () => {
      leavePage(store);
      return { voices: [card] };
    });
    await expect(run(store)).resolves.toBe('done');
    expect(store.getState().loadedBook.loadedBookId).toBe('b1');
    expect(store.getState().ui.stage).toMatchObject({ bookId: 'b2' });
    expect(store.getState().voices.voices).toEqual([]);
  });

  it('only logs a failed card refresh', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    getVoices.mockRejectedValue(new Error('nope'));
    const store = makeStore();
    await expect(run(store)).resolves.toBe('done');
    expect(row(store)).toEqual(after);
    expect(toasts(store)).toEqual([]);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe('copyVoiceFlow -- linked characters', () => {
  const followers = { moved: [{ bookId: 'b3', title: 'Book Three', characterId: 'wren', name: 'Wren' }], kept: [], failed: [] };

  it('says which linked characters changed too', async () => {
    copyVoice.mockResolvedValue({ copied: true, character: after, followers });
    const store = makeStore();
    await run(store, true);
    expect(toasts(store)).toEqual(["Wren's voice also changed in Book Three."]);
  });
});
