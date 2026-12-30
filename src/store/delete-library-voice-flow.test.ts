/* #6857 — deleteLibraryVoiceFlow: save first, send the delete, and after it read the open
   book's cast back so that page cannot write the deleted voice into the file again. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { combineReducers, configureStore } from '@reduxjs/toolkit';

const { deleteVoiceLibrary, getVoices, getBookState, putBookState, listVoiceLibrary } = vi.hoisted(
  () => ({
    deleteVoiceLibrary: vi.fn(),
    getVoices: vi.fn(),
    getBookState: vi.fn(),
    putBookState: vi.fn(),
    listVoiceLibrary: vi.fn(),
  }),
);
vi.mock('../lib/api', () => ({
  api: { deleteVoiceLibrary, getVoices, getBookState, putBookState, listVoiceLibrary },
}));

import { deleteLibraryVoiceFlow } from './delete-library-voice-flow';
import { flushBookPersistence, persistenceMiddleware } from './persistence-middleware';
import { castSlice, castActions } from './cast-slice';
import { chaptersSlice } from './chapters-slice';
import { uiSlice } from './ui-slice';
import { voicesSlice } from './voices-slice';
import { fetchVoiceLibrary, voiceLibrarySlice } from './voice-library-slice';
import { notificationsSlice } from './notifications-slice';
import { manuscriptSlice, manuscriptActions } from './manuscript-slice';
import { loadedBookActions, loadedBookSlice, selectEditsGated } from './loaded-book-slice';
import { changeLogSlice } from './change-log-slice';
import { bookMetaSlice } from './book-meta-slice';
import type { Character, Chapter } from '../lib/types';
import type { AppDispatch, RootState } from '.';

const coquiSlot = { name: 'coqui-own' };
const wren: Character = {
  id: 'wren',
  name: 'Wren',
  role: 'role',
  color: 'bob',
  voiceState: 'tuned',
  voiceUuid: 'lib-1',
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1' }, coqui: coquiSlot },
};
const other: Character = {
  id: 'oak',
  name: 'Oak',
  role: 'role',
  color: 'bob',
  voiceState: 'tuned',
  voiceUuid: 'u-oak',
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: 'qwen-oak' } },
};
/* Wren's row as the server leaves it on disk. */
const cleared: Character = {
  id: 'wren',
  name: 'Wren',
  role: 'role',
  color: 'bob',
  voiceState: 'generated',
  ttsEngine: 'qwen',
  overrideTtsVoices: { coqui: coquiSlot },
};
const disk = { cast: { characters: [cleared, other] } };

const usage = [{ bookId: 'b1', bookTitle: 'One', characterId: 'wren', characterName: 'Wren' }];

const chapter = (id: number, state: string, speaker: string) =>
  ({ id, state, excluded: false, characters: { [speaker]: {} } }) as unknown as Chapter;

function makeStore(held: string | null = 'b1') {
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
      cast: { ...initial.cast, characters: [wren, other] },
      chapters: {
        ...initial.chapters,
        chapters: [chapter(1, 'done', 'wren'), chapter(2, 'queued', 'wren')],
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

const run = (store: Store, usageDigest?: string) =>
  deleteLibraryVoiceFlow({ voiceUuid: 'lib-1', ...(usageDigest ? { usageDigest } : {}) })(
    store.dispatch as unknown as AppDispatch,
    store.getState as unknown as () => RootState,
  );

const rows = (store: Store) => store.getState().cast.characters;

/* The real api call over a stubbed fetch, so the status and body handling is in the test. */
async function answerFromServer(status: number, body: unknown) {
  const actual = await vi.importActual<typeof import('../lib/api')>('../lib/api');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status })));
  deleteVoiceLibrary.mockImplementation(actual.api.deleteVoiceLibrary);
}

beforeEach(() => {
  deleteVoiceLibrary.mockReset().mockResolvedValue({ deleted: true });
  getVoices.mockReset().mockResolvedValue({ voices: [] });
  getBookState.mockReset().mockResolvedValue(disk);
  putBookState.mockReset().mockResolvedValue(undefined);
  listVoiceLibrary.mockReset().mockResolvedValue({ voices: [] });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('deleteLibraryVoiceFlow', () => {
  it('deletes a voice nobody uses with one request and fetches the library again', async () => {
    const store = makeStore(null);
    await expect(run(store)).resolves.toEqual({ kind: 'deleted' });
    expect(deleteVoiceLibrary).toHaveBeenCalledOnce();
    expect(deleteVoiceLibrary).toHaveBeenCalledWith('lib-1', {});
    expect(listVoiceLibrary).toHaveBeenCalledOnce();
    expect(getBookState).not.toHaveBeenCalled();
  });

  it('asks with the list, changes nothing, and the yes sends exactly that digest', async () => {
    deleteVoiceLibrary.mockResolvedValueOnce({ usage, usageDigest: 'd-1' });
    const store = makeStore();
    await expect(run(store)).resolves.toEqual({ kind: 'confirm', usage, usageDigest: 'd-1' });
    expect(rows(store)).toEqual([wren, other]);
    expect(getBookState).not.toHaveBeenCalled();
    expect(store.getState().ui.staleAudio).toBeNull();

    await expect(run(store, 'd-1')).resolves.toEqual({ kind: 'deleted' });
    expect(deleteVoiceLibrary).toHaveBeenLastCalledWith('lib-1', {
      confirm: true,
      usageDigest: 'd-1',
    });
  });

  it('asks again with the new digest when the list changed', async () => {
    deleteVoiceLibrary.mockResolvedValue({ usage, usageDigest: 'd-2', listChanged: true });
    const store = makeStore();
    await expect(run(store, 'd-1')).resolves.toEqual({
      kind: 'confirm',
      usage,
      usageDigest: 'd-2',
      listChanged: true,
    });
    expect(rows(store)).toEqual([wren, other]);
  });

  it('fails with the exact sentence when a book cannot be read', async () => {
    const sentence = 'Could not read the cast of “Two”, so nothing was deleted. Try again.';
    await answerFromServer(409, { error: sentence, code: 'scan_blind' });
    await expect(run(makeStore(null))).resolves.toEqual({
      kind: 'failed',
      message: sentence,
      sent: true,
    });
  });

  it('shows only the sentence of a 500 with a JSON body', async () => {
    await answerFromServer(500, { error: 'The disk is full.' });
    await expect(run(makeStore(null))).resolves.toEqual({
      kind: 'failed',
      message: 'The disk is full.',
      sent: true,
    });
  });

  it('falls back to its own sentence when the server sends none', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await answerFromServer(500, {});
    await expect(run(makeStore(null))).resolves.toEqual({
      kind: 'failed',
      message: 'The voice could not be deleted. Try again.',
      sent: true,
    });
  });

  it('reports an incomplete erase', async () => {
    deleteVoiceLibrary.mockResolvedValue({ deleted: false, artifactPurgeIncomplete: true });
    const store = makeStore();
    await expect(run(store, 'd-1')).resolves.toEqual({ kind: 'deleted', incomplete: true });
    expect(rows(store)[0].voiceUuid).toBeUndefined();
  });

  it('counts a 404 as deleted and fetches the library again', async () => {
    await answerFromServer(404, { error: 'No voice-library entry "lib-1".' });
    const store = makeStore();
    await expect(run(store)).resolves.toEqual({ kind: 'deleted' });
    expect(listVoiceLibrary).toHaveBeenCalledOnce();
    expect(rows(store)[0].voiceUuid).toBeUndefined();
  });

  it('takes the voice off the open book after the yes, and the next save does not send it', async () => {
    const store = makeStore();
    await run(store, 'd-1');

    expect(getBookState).toHaveBeenCalledWith('b1');
    expect(rows(store)[0]).not.toHaveProperty('voiceUuid');
    expect(rows(store)[0].overrideTtsVoices).toEqual({ coqui: coquiSlot });
    expect(rows(store)[1]).toEqual(other);
    expect(store.getState().ui.staleAudio).toEqual({
      characterId: 'wren',
      characterName: 'Wren',
      chapterIds: [1],
      lostVoice: true,
      bookId: 'b1',
    });
    expect(getVoices).toHaveBeenCalledWith({ currentBookId: 'b1', engine: 'qwen' });
    expect(putBookState).not.toHaveBeenCalled();

    store.dispatch(castActions.setCharacters(rows(store)));
    await store.dispatch(flushBookPersistence('b1') as never);
    expect(putBookState).toHaveBeenCalledOnce();
    expect(JSON.stringify(putBookState.mock.calls)).not.toContain('lib-1');
  });

  it('reads the open book after a yes that failed, because a book may already be cleared', async () => {
    deleteVoiceLibrary.mockRejectedValue(new Error('The next book is busy.'));
    const store = makeStore();
    await expect(run(store, 'd-1')).resolves.toEqual({
      kind: 'failed',
      message: 'The next book is busy.',
      sent: true,
    });
    expect(rows(store)[0]).not.toHaveProperty('voiceUuid');
    expect(rows(store)[0].overrideTtsVoices).toEqual({ coqui: coquiSlot });
    expect(store.getState().ui.staleAudio?.chapterIds).toEqual([1]);
  });

  it('takes a row that changed for another reason, but names only the one who lost the voice', async () => {
    const elsewhere = { ...other, overrideTtsVoices: { qwen: { name: 'qwen-new' } } };
    getBookState.mockResolvedValue({ cast: { characters: [cleared, elsewhere] } });
    const store = makeStore();
    store.dispatch(
      chaptersSlice.actions.setChapters([chapter(1, 'done', 'wren'), chapter(2, 'done', 'oak')]),
    );
    await run(store, 'd-1');
    expect(rows(store)[1].overrideTtsVoices).toEqual(elsewhere.overrideTtsVoices);
    expect(store.getState().ui.staleAudio?.characterId).toBe('wren');
  });

  it('counts a character on a copy of the deleted clone', async () => {
    const store = makeStore();
    store.dispatch(
      castActions.hydrateCharacters([
        {
          ...wren,
          voiceUuid: undefined,
          overrideTtsVoices: { qwen: { name: 'x', libraryUuid: 'copy' } },
        },
        other,
      ]),
    );
    listVoiceLibrary.mockResolvedValue({ voices: [{ voiceUuid: 'copy', clonedFrom: 'lib-1' }] });
    await store.dispatch(fetchVoiceLibrary());
    listVoiceLibrary.mockResolvedValue({ voices: [] });
    await run(store, 'd-1');
    expect(store.getState().ui.staleAudio?.characterId).toBe('wren');
  });

  it('keeps the outcome when the cast cannot be read back', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    getBookState.mockRejectedValue(new Error('offline'));
    const store = makeStore();
    await expect(run(store, 'd-1')).resolves.toEqual({ kind: 'deleted' });
    expect(logged).toHaveBeenCalled();
    expect(rows(store)).toEqual([wren, other]);
  });

  it('calls no audio stale when the lost slot is not the one she is rendered with', async () => {
    const onKokoro = { ...wren, ttsEngine: undefined };
    getBookState.mockResolvedValue({
      cast: { characters: [{ ...cleared, ttsEngine: undefined }, other] },
    });
    const store = makeStore();
    store.dispatch(uiSlice.actions.setTtsModelKey('kokoro-v1'));
    store.dispatch(castActions.hydrateCharacters([onKokoro, other]));
    await run(store, 'd-1');
    expect(rows(store)[0]).not.toHaveProperty('voiceUuid');
    expect(store.getState().ui.staleAudio).toBeNull();
  });

  describe('until the rows of the held book were read', () => {
    const edit = (store: Store) =>
      store.dispatch(castActions.updateCharacter({ ...rows(store)[1], color: 'peach' } as never));
    const flush = (store: Store) => store.dispatch(flushBookPersistence('b1') as never);
    const marks = (store: Store) => store.getState().bookMeta.needsFullRead?.b1 ?? 0;
    const goBack = (store: Store) =>
      store.dispatch(uiSlice.actions.openBook({ id: 'b1', status: 'complete' }));

    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    it('never saves the deleted voice back when the yes and the read both lost their answer', async () => {
      deleteVoiceLibrary.mockRejectedValue(new TypeError('Failed to fetch'));
      getBookState.mockRejectedValue(new TypeError('Failed to fetch'));
      const store = makeStore();
      await expect(run(store, 'd-1')).resolves.toMatchObject({ kind: 'failed', sent: true });
      expect(marks(store)).toBe(1);

      goBack(store);
      expect(selectEditsGated(store.getState())).toBe(true);
      edit(store);
      await flush(store);
      expect(putBookState).not.toHaveBeenCalled();

      /* The full read that Layout makes for the mark. */
      store.dispatch(
        manuscriptActions.hydrateFromBookState({
          state: { bookId: 'b1', manuscriptId: 'm1', title: 'One' } as never,
          sentences: null,
        }),
      );
      store.dispatch(castActions.hydrateCharacters([cleared, other]));
      expect(selectEditsGated(store.getState())).toBe(false);
      edit(store);
      await flush(store);
      expect(putBookState).toHaveBeenCalledOnce();
      expect(JSON.stringify(putBookState.mock.calls)).not.toContain('lib-1');
    });

    it('holds the cast while the yes is out, and lets go when the rows are read', async () => {
      let answer!: (v: unknown) => void;
      deleteVoiceLibrary.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const store = makeStore();
      const running = run(store, 'd-1');
      await vi.waitFor(() => expect(deleteVoiceLibrary).toHaveBeenCalled());
      edit(store);
      await flush(store);
      expect(putBookState).not.toHaveBeenCalled();

      answer({ deleted: true });
      await running;
      expect(selectEditsGated(store.getState())).toBe(false);
      expect(marks(store)).toBe(0);
    });

    it('stays held after a failed yes even when the read came back: the delete may still land', async () => {
      deleteVoiceLibrary.mockRejectedValue(new TypeError('Failed to fetch'));
      const store = makeStore();
      await run(store, 'd-1');
      expect(selectEditsGated(store.getState())).toBe(true);
      expect(marks(store)).toBe(1);
    });

    it('is held when a voice turns out to be gone and the read fails', async () => {
      deleteVoiceLibrary.mockRejectedValue(Object.assign(new Error('gone'), { code: 'not_found' }));
      getBookState.mockRejectedValue(new Error('offline'));
      const store = makeStore();
      await expect(run(store)).resolves.toEqual({ kind: 'deleted' });
      expect(selectEditsGated(store.getState())).toBe(true);
      expect(marks(store)).toBe(1);
    });

    it('lets go when the list has changed, but not of an earlier hold', async () => {
      deleteVoiceLibrary.mockResolvedValue({ usage, usageDigest: 'd-2', listChanged: true });
      const store = makeStore();
      await run(store, 'd-1');
      expect(selectEditsGated(store.getState())).toBe(false);

      deleteVoiceLibrary.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await run(store, 'd-2');
      await run(store, 'd-2');
      expect(selectEditsGated(store.getState())).toBe(true);
    });

    it('drops a cast save that was still waiting to be sent again', async () => {
      const store = makeStore();
      store.dispatch(castActions.setCharacters([wren, other]));
      store.dispatch(loadedBookActions.holdCast('b1'));
      await flush(store);
      expect(putBookState).not.toHaveBeenCalled();
      expect(store.getState().notifications.toasts).toHaveLength(1);
      store.dispatch(loadedBookActions.releaseCast('b1'));
      await flush(store);
      expect(putBookState).not.toHaveBeenCalled();
    });
  });

  it('saves the unsaved cast changes before the request', async () => {
    const store = makeStore();
    store.dispatch(castActions.setCharacters([wren, other]));
    await run(store);
    expect(putBookState).toHaveBeenCalledOnce();
    expect(putBookState.mock.invocationCallOrder[0]).toBeLessThan(
      deleteVoiceLibrary.mock.invocationCallOrder[0],
    );
  });

  it('sends no request when that save fails', async () => {
    putBookState.mockRejectedValue(new Error('Book state PUT failed (409): refused'));
    const store = makeStore();
    store.dispatch(castActions.setCharacters([wren, other]));
    await expect(run(store)).resolves.toEqual({
      kind: 'failed',
      message:
        'Your last changes to the cast could not be saved, so the voice was not deleted. Try again.',
      sent: false,
    });
    expect(deleteVoiceLibrary).not.toHaveBeenCalled();
  });

  const moveToSecondBook = (store: Store) => {
    store.dispatch(manuscriptActions.resetForBook('b2'));
    store.dispatch(castActions.setCharacters([wren, other]));
  };

  it('does not touch another book the page moved to while the delete ran', async () => {
    const store = makeStore();
    deleteVoiceLibrary.mockImplementation(async () => {
      moveToSecondBook(store);
      return { deleted: true };
    });
    await run(store, 'd-1');
    expect(getBookState).not.toHaveBeenCalled();
    expect(rows(store)[0].voiceUuid).toBe('lib-1');
  });

  it('does not touch another book the page moved to while the cast was read', async () => {
    const store = makeStore();
    getBookState.mockImplementation(async () => {
      moveToSecondBook(store);
      return disk;
    });
    await run(store, 'd-1');
    expect(rows(store)[0].voiceUuid).toBe('lib-1');
    expect(store.getState().ui.staleAudio).toBeNull();
    expect(getVoices).not.toHaveBeenCalled();
  });
});
