/* #6259 — a cast save that links a row gives it the earlier book's voice on disk; the PUT's answer
   brings it to the rows on screen, without a second save. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';

const { putBookState, setVoiceOverride } = vi.hoisted(() => ({
  putBookState: vi.fn(),
  setVoiceOverride: vi.fn(),
}));
vi.mock('../lib/api', () => ({ api: { putBookState, setVoiceOverride } }));

import { persistenceMiddleware, flushBookPersistence } from './persistence-middleware';
import { saveVoiceOverride } from './assign-voice-shared';
import { castSlice, castActions } from './cast-slice';
import { uiSlice } from './ui-slice';
import { changeLogSlice } from './change-log-slice';
import { manuscriptSlice, manuscriptActions } from './manuscript-slice';
import { loadedBookSlice } from './loaded-book-slice';
import { notificationsSlice } from './notifications-slice';
import type { Character } from '../lib/types';

const eliza = { id: 'eliza', name: 'Eliza', role: 'r', color: 'eliza' } as Character;
const linked = {
  ...eliza,
  matchedFrom: { bookId: 'b0', characterId: 'eliza', bookTitle: 'One', confidence: 1 },
} as Character;
const voice = {
  ttsEngine: 'qwen' as const,
  voiceUuid: 'u1',
  overrideTtsVoices: { qwen: { name: 'qwen-u1' } },
};

function makeStore() {
  const store = configureStore({
    reducer: {
      ui: uiSlice.reducer,
      cast: castSlice.reducer,
      changeLog: changeLogSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      notifications: notificationsSlice.reducer,
    },
    preloadedState: {
      ui: {
        ...uiSlice.getInitialState(),
        stage: { kind: 'ready', bookId: 'b1', view: 'cast' } as never,
      },
      loadedBook: { loadedBookId: 'b1', loadedManuscriptId: 'm1' },
    },
    middleware: (g) => g({ serializableCheck: false }).concat(persistenceMiddleware),
  });
  store.dispatch(castActions.hydrateCharacters([eliza]));
  return store;
}

/** Link the row and save it; `during` runs while the save is in flight. */
async function save(during?: (store: ReturnType<typeof makeStore>) => void) {
  const store = makeStore();
  putBookState.mockImplementationOnce(async () => {
    during?.(store);
    return { revision: {}, castVoices: [{ id: 'eliza', ...voice }] };
  });
  store.dispatch(castActions.updateCharacter(linked));
  await store.dispatch(flushBookPersistence('b1') as never);
  return store;
}

describe('persistenceMiddleware — the voices a cast save answers with (#6259)', () => {
  beforeEach(() => {
    putBookState.mockReset();
    putBookState.mockResolvedValue({ revision: {} });
  });

  it('puts them on the rows, and saves nothing for it', async () => {
    const store = await save();
    expect(store.getState().cast.characters).toEqual([{ ...linked, ...voice }]);
    await store.dispatch(flushBookPersistence('b1') as never);
    expect(putBookState).toHaveBeenCalledTimes(1);
  });

  it('keeps a voice chosen while the save ran', async () => {
    const pick = { ttsEngine: 'kokoro' as const, overrideTtsVoices: { kokoro: { name: 'bf_emma' } } };
    const store = await save((s) =>
      s.dispatch(castActions.updateCharacter({ ...linked, ...pick })),
    );
    expect(store.getState().cast.characters).toEqual([{ ...linked, ...pick }]);
  });

  it('leaves the rows of a book loaded meanwhile alone', async () => {
    const store = await save((s) => {
      s.dispatch(manuscriptActions.resetForBook('b2'));
      s.dispatch(castActions.hydrateCharacters([linked]));
    });
    expect(store.getState().cast.characters).toEqual([linked]);
  });

  /* The route reads the rows on disk: a link still waiting to be saved must be there first. */
  it('a pick is written after a waiting cast save', async () => {
    const store = makeStore();
    setVoiceOverride.mockResolvedValue({});
    store.dispatch(castActions.updateCharacter(linked));
    await store.dispatch(saveVoiceOverride('eliza', null, { bookId: 'b1' }) as never);
    expect(putBookState).toHaveBeenCalledTimes(1);
    expect(putBookState.mock.invocationCallOrder[0]).toBeLessThan(
      setVoiceOverride.mock.invocationCallOrder[0],
    );
  });
});
