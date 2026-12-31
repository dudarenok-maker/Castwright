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

/* #6891 — the server keeps a voice given since a delete over what an older page holds; a choice
   made in that page must not vanish without a word. */
describe('persistenceMiddleware — a cast save that lost a deleted voice (#6891)', () => {
  const lib = { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance: 'designed' as const };
  const kokoro = { name: 'af_heart' };
  const NOTICE =
    'This page was out of date, so some voice settings for Eliza were not saved. ' +
    'Check the voice Eliza has now.';

  async function notices(sent: Partial<Character>, answered: Record<string, unknown>) {
    const store = makeStore();
    putBookState.mockResolvedValueOnce({
      revision: {},
      castVoices: [{ id: 'eliza', ...answered }],
    });
    store.dispatch(castActions.updateCharacter({ ...eliza, ...sent } as Character));
    await store.dispatch(flushBookPersistence('b1') as never);
    return store.getState().notifications.toasts.map((t) => t.message);
  }

  it.each([
    [
      'the engine chosen here gave way',
      { ttsEngine: 'coqui', overrideTtsVoices: { qwen: lib } },
      { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro } },
    ],
    [
      '"Default" chosen here gave way',
      { ttsEngine: null, overrideTtsVoices: { qwen: lib } },
      { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro } },
    ],
    [
      'an engine picked since, with the voice on Auto, stood',
      { ttsEngine: null, overrideTtsVoices: { qwen: lib } },
      { ttsEngine: 'coqui', overrideTtsVoices: {} },
    ],
    [
      '"Default" and a new voice given since stood over Kokoro',
      { ttsEngine: 'kokoro', overrideTtsVoices: { qwen: lib, kokoro } },
      { overrideTtsVoices: { qwen: { ...lib, name: 'qwen-lib-2', libraryUuid: 'lib-2' }, kokoro } },
    ],
    [
      'the slot held here gave way',
      { ttsEngine: 'kokoro', overrideTtsVoices: { qwen: lib, kokoro } },
      { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'am_adam' } } },
    ],
  ])('says so when %s', async (_name, sent, answered) => {
    expect(await notices(sent as Partial<Character>, answered)).toEqual([NOTICE]);
  });

  it('says so though another book was loaded meanwhile', async () => {
    const store = makeStore();
    putBookState.mockImplementationOnce(async () => {
      store.dispatch(manuscriptActions.resetForBook('b2'));
      return { revision: {}, castVoices: [{ id: 'eliza', overrideTtsVoices: { kokoro } }] };
    });
    store.dispatch(
      castActions.updateCharacter({
        ...eliza,
        ttsEngine: 'coqui',
        overrideTtsVoices: { qwen: lib },
      } as Character),
    );
    await store.dispatch(flushBookPersistence('b1') as never);
    expect(store.getState().notifications.toasts.map((t) => t.message)).toEqual([NOTICE]);
  });

  it.each([
    [
      'only the deleted voice went',
      { ttsEngine: 'kokoro', overrideTtsVoices: { qwen: lib, kokoro } },
      { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro } },
    ],
    [
      'the engine was that of the deleted voice',
      { ttsEngine: 'qwen', overrideTtsVoices: { qwen: lib } },
      { overrideTtsVoices: {} },
    ],
    [
      'no voice was lost',
      { ttsEngine: 'coqui' },
      { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro } },
    ],
    [
      'the lost slot was lent by an earlier book',
      {
        ttsEngine: 'coqui',
        overrideTtsVoices: { qwen: lib },
        borrowedVoice: { overrideTtsVoices: { qwen: lib } },
      },
      { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro } },
    ],
  ])('says nothing when %s', async (_name, sent, answered) => {
    expect(await notices(sent as Partial<Character>, answered)).toEqual([]);
  });
});
