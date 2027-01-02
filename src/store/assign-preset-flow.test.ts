/* #6259 — assignPresetFlow pins exactly the voice named on the card: one
   book-scoped override write for the target row; the cast takes the answer. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { combineReducers, configureStore } from '@reduxjs/toolkit';

const { setVoiceOverride, getVoices, putBookState } = vi.hoisted(() => ({
  setVoiceOverride: vi.fn(),
  getVoices: vi.fn(),
  putBookState: vi.fn(),
}));
vi.mock('../lib/api', () => ({ api: { setVoiceOverride, getVoices, putBookState } }));

import { assignPresetFlow } from './assign-preset-flow';
import { saveVoiceOverride } from './assign-voice-shared';
import { flushBookPersistence, persistenceMiddleware } from './persistence-middleware';
import { castSlice } from './cast-slice';
import { chaptersSlice } from './chapters-slice';
import { uiSlice } from './ui-slice';
import { voicesSlice } from './voices-slice';
import { notificationsSlice } from './notifications-slice';
import { manuscriptSlice, manuscriptActions } from './manuscript-slice';
import { loadedBookSlice } from './loaded-book-slice';
import { changeLogSlice } from './change-log-slice';
import { bookMetaSlice } from './book-meta-slice';
import { findVoiceForCharacter } from '../lib/voice-character-link';
import { resolveDisplayTtsVoice } from '../lib/tts-voice-mapping';
import { resolveVoiceStatus } from '../lib/voice-status';
import type { BaseVoice, Character, Chapter, TtsEngine, Voice } from '../lib/types';
import type { AppDispatch, RootState } from '.';

const bob: Character = {
  id: 'bob',
  name: 'Bob',
  role: 'role',
  color: 'bob',
  voiceState: 'generated',
  voiceId: 'v_bob',
  attributes: ['gruff'],
};

const card = (extra: Partial<Voice> = {}) =>
  ({
    id: 'v_eliza',
    character: 'Eliza',
    bookId: 'b0',
    bookTitle: 'Prior',
    attributes: ['warm'],
    gradient: ['#000', '#fff'],
    source: 'library',
    ttsVoice: { provider: 'kokoro', name: 'af_heart', description: 'Warm' },
    ...extra,
  }) as Voice;

const chapter = (id: number, state: string, speaker: string) =>
  ({ id, state, excluded: false, characters: { [speaker]: {} } }) as unknown as Chapter;

function makeStore(row: Character) {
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
      cast: { ...initial.cast, characters: [row] },
      chapters: {
        ...initial.chapters,
        chapters: [chapter(1, 'done', 'bob'), chapter(2, 'queued', 'bob')],
      },
      ui: { ...initial.ui, stage: { kind: 'ready', bookId: 'b1', view: 'cast' } as never },
      loadedBook: { loadedBookId: 'b1', loadedManuscriptId: 'm1' },
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(persistenceMiddleware),
  });
}

type Store = ReturnType<typeof makeStore>;

const run = (store: Store, voice: Voice = card(), projectEngine: TtsEngine = 'kokoro') =>
  assignPresetFlow({ bookId: 'b1', characterId: 'bob', card: voice, projectEngine })(
    store.dispatch as unknown as AppDispatch,
    store.getState as unknown as () => RootState,
  );

const row = (store: Store) => store.getState().cast.characters[0];
const toasts = (store: Store) => store.getState().notifications.toasts.map((t) => t.message);
const stale = (store: Store) => store.getState().ui.staleAudio;

beforeEach(() => {
  setVoiceOverride.mockReset().mockImplementation(async (id: string, pick: BaseVoice) => ({
    castVoices: [
      { id, ttsEngine: pick.engine, overrideTtsVoices: { [pick.engine]: { name: pick.name } } },
    ],
  }));
  getVoices.mockReset().mockResolvedValue({ voices: [] });
  putBookState.mockReset().mockResolvedValue(undefined);
});

describe('assignPresetFlow (#6259)', () => {
  it('writes the card voice to the target row by character id, book scope', async () => {
    const store = makeStore(bob);
    await run(store);
    expect(setVoiceOverride).toHaveBeenCalledTimes(1);
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'bob',
      { engine: 'kokoro', name: 'af_heart' },
      { scope: 'book', bookId: 'b1' },
    );
    expect(row(store)).toEqual({
      ...bob,
      ttsEngine: 'kokoro',
      overrideTtsVoices: { kokoro: { name: 'af_heart' } },
    });
    expect(putBookState).not.toHaveBeenCalled();
    expect(getVoices).toHaveBeenCalledWith({ currentBookId: 'b1', engine: 'kokoro' });
  });

  it('takes the row from the answer, for a target pinned to another engine', async () => {
    const store = makeStore({
      ...bob,
      ttsEngine: 'coqui',
      overrideTtsVoices: { coqui: { name: 'Asya Anara' } },
    });
    const overrideTtsVoices = { coqui: { name: 'Asya Anara' }, kokoro: { name: 'af_heart' } };
    setVoiceOverride.mockResolvedValueOnce({
      castVoices: [{ id: 'bob', ttsEngine: 'kokoro', overrideTtsVoices }],
    });
    await run(store);
    expect(setVoiceOverride.mock.calls[0][1]).toEqual({ engine: 'kokoro', name: 'af_heart' });
    expect(row(store)).toMatchObject({ ttsEngine: 'kokoro', overrideTtsVoices });
  });

  /* The link is not saved yet, so the row still reads as one on the project's engine. */
  it('writes a row whose waiting save links it to a Qwen voice', async () => {
    const target: Character = { ...bob, overrideTtsVoices: { kokoro: { name: 'af_heart' } } };
    const store = makeStore(target);
    putBookState.mockResolvedValue({
      revision: {},
      castVoices: [
        {
          id: 'bob',
          ttsEngine: 'qwen',
          overrideTtsVoices: { ...target.overrideTtsVoices, qwen: { name: 'qwen-u1' } },
        },
      ],
    });
    store.dispatch(
      castSlice.actions.updateCharacter({
        ...target,
        matchedFrom: { bookId: 'b0', characterId: 'eliza', bookTitle: 'Prior', confidence: 1 },
      }),
    );
    await run(store);
    expect(putBookState).toHaveBeenCalledTimes(1);
    expect(setVoiceOverride).toHaveBeenCalledTimes(1);
  });

  const qwenCard = (overrides?: Voice['overrideTtsVoices']) =>
    card({
      ttsVoice: { provider: 'qwen', name: 'qwen-eliza', description: 'Designed voice' },
      overrideTtsVoices: overrides,
    });

  it('on a Qwen project pins the card slot for the target engine', async () => {
    const store = makeStore({ ...bob, ttsEngine: 'kokoro' });
    await run(store, qwenCard({ kokoro: { name: 'bm_george' } }), 'qwen');
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'bob',
      { engine: 'kokoro', name: 'bm_george' },
      { scope: 'book', bookId: 'b1' },
    );
  });

  it('on a Qwen project with no slot on the card, toasts and writes nothing', async () => {
    const store = makeStore({ ...bob, ttsEngine: 'kokoro' });
    const beforeRow = row(store);
    await run(store, qwenCard(), 'qwen');
    expect(toasts(store)).toEqual([
      'Eliza has no designed voice yet. Design one first, then assign it.',
    ]);
    expect(setVoiceOverride).not.toHaveBeenCalled();
    expect(row(store)).toBe(beforeRow);
  });

  it.each([
    [
      'a cloned card slot',
      bob,
      card({ overrideTtsVoices: { qwen: { name: 'x', provenance: 'cloned' } } }),
      'This is a cloned voice, or a copy of one. Assign it from My voices instead.',
    ],
    [
      'a My voices card slot',
      bob,
      card({ overrideTtsVoices: { coqui: { name: 'x', libraryUuid: 'l1' } } }),
      'This voice comes from My voices. Assign it from there instead.',
    ],
    [
      'a target with a clone on another engine',
      { ...bob, overrideTtsVoices: { coqui: { name: 'c', provenance: 'cloned' as const } } },
      card(),
      "Bob uses a cloned voice. Remove it in the character's profile first, then assign this one.",
    ],
  ])('refuses %s', async (_name, target, voice, message) => {
    const store = makeStore(target);
    const beforeRow = row(store);
    await run(store, voice);
    expect(toasts(store)).toEqual([message]);
    expect(setVoiceOverride).not.toHaveBeenCalled();
    expect(row(store)).toEqual(beforeRow);
  });

  const CLONED = 'This is a cloned voice, or a copy of one. Assign it from My voices instead.';
  const MY_VOICES = 'This voice comes from My voices. Assign it from there instead.';

  it.each<[string, Voice['overrideTtsVoices'], string]>([
    ['cloned on qwen', { qwen: { name: 'x', provenance: 'cloned' } }, CLONED],
    ['designed on qwen', { qwen: { name: 'x', libraryUuid: 'l1' } }, MY_VOICES],
    ['cloned on coqui', { coqui: { name: 'x', provenance: 'cloned' } }, CLONED],
    [
      'designed on qwen and cloned on coqui',
      { qwen: { name: 'x', libraryUuid: 'l1' }, coqui: { name: 'y', provenance: 'cloned' } },
      CLONED,
    ],
  ])(
    'on a Kokoro project refuses a Kokoro-named card whose library slot is %s',
    async (_name, overrideTtsVoices, message) => {
      const store = makeStore(bob);
      const beforeRow = row(store);
      await run(store, card({ overrideTtsVoices }));
      expect(setVoiceOverride).not.toHaveBeenCalled();
      expect(toasts(store)).toEqual([message]);
      expect(row(store)).toBe(beforeRow);
    },
  );

  it('after an old borrowing Assign, the label and status name the pinned voice', async () => {
    const borrowed = card();
    borrowed.ttsVoice = { provider: 'kokoro', name: 'am_adam', description: 'Borrowed' };
    const store = makeStore({
      ...bob,
      voiceId: 'v_eliza',
      voiceState: 'reused',
    });
    await run(store);
    const after = row(store);
    expect(after.voiceId).toBe('v_eliza');
    const voice = findVoiceForCharacter(after, [borrowed], true);
    expect(resolveDisplayTtsVoice(after, voice, 'kokoro')).toMatchObject({
      provider: 'kokoro',
      name: 'af_heart',
    });
    expect(resolveVoiceStatus(after, voice, 'kokoro').lifecycle?.label).toBe('Matched');
  });

  it('a failed route call leaves the row unchanged and shows the message', async () => {
    setVoiceOverride.mockRejectedValueOnce(new Error('Voice override update failed (500): boom'));
    const store = makeStore(bob);
    const beforeRow = row(store);
    await run(store);
    expect(toasts(store)).toEqual(['Voice override update failed (500): boom']);
    expect(row(store)).toBe(beforeRow);
    expect(stale(store)).toBeNull();
  });

  it('raises the stale notice for rendered chapters, and not when nothing changes', async () => {
    const store = makeStore(bob);
    await run(store);
    expect(stale(store)).toEqual({ characterId: 'bob', characterName: 'Bob', chapterIds: [1], bookId: 'b1' });

    store.dispatch(uiSlice.actions.clearStaleAudio());
    await run(store);
    expect(setVoiceOverride).toHaveBeenCalledTimes(1);
    expect(stale(store)).toBeNull();
  });

  it('makes no call when a linked row already speaks the voice', async () => {
    const store = makeStore({
      ...bob,
      ttsEngine: 'kokoro',
      overrideTtsVoices: { kokoro: { name: 'af_heart' } },
      matchedFrom: { bookId: 'b0', characterId: 'eliza', bookTitle: 'Prior', confidence: 1 },
    });
    await run(store);
    expect(setVoiceOverride).not.toHaveBeenCalled();
    expect(stale(store)).toBeNull();
  });

  it('writes over a designed library slot that only shares the card name', async () => {
    const store = makeStore({
      ...bob,
      ttsEngine: 'coqui',
      overrideTtsVoices: {
        coqui: { name: 'Asya Anara', libraryUuid: 'l1', provenance: 'designed' },
      },
    });
    const asya = card({ ttsVoice: { provider: 'coqui', name: 'Asya Anara', description: 'Cool' } });
    await run(store, asya, 'coqui');
    expect(setVoiceOverride).toHaveBeenCalledTimes(1);
  });

  /* The lock queues a cast save that still holds the voice from before the write. */
  it('a cast save queued while the write ran takes the new voice with it', async () => {
    const store = makeStore({ ...bob, ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'am_adam' } } });
    setVoiceOverride.mockImplementationOnce(async () => {
      store.dispatch(castSlice.actions.lockVoice('bob'));
      return {
        castVoices: [
          { id: 'bob', ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'af_heart' } } },
        ],
      };
    });
    await run(store);
    await store.dispatch(flushBookPersistence('b1') as never);
    const saved = putBookState.mock.lastCall![1].patch.characters[0];
    expect(saved).toMatchObject({
      voiceState: 'locked',
      overrideTtsVoices: { kokoro: { name: 'af_heart' } },
    });
  });

  it('takes nothing from the answer once another book is held', async () => {
    const store = makeStore(bob);
    setVoiceOverride.mockImplementationOnce(async () => {
      store.dispatch(manuscriptActions.resetForBook('b2'));
      return { castVoices: [{ id: 'bob', ttsEngine: 'kokoro' }] };
    });
    await run(store);
    expect(row(store)).toEqual(bob);
    expect(stale(store)).toBeNull();
    expect(getVoices).not.toHaveBeenCalled();
  });
});

describe('a preset write and the shared-voice mark (#6283)', () => {
  const marked: Character = { ...bob, sharedVoiceId: 'v_bob' };

  it('Assign, a write to this row by its own id, removes the mark', async () => {
    const store = makeStore(marked);
    await run(store);
    expect(setVoiceOverride).toHaveBeenCalledTimes(1);
    expect(row(store).sharedVoiceId).toBeUndefined();
  });

  it('a refused write keeps it', async () => {
    setVoiceOverride.mockRejectedValueOnce(new Error('no'));
    const store = makeStore(marked);
    await run(store);
    expect(row(store).sharedVoiceId).toBe('v_bob');
  });

  it('a write by voice id, which reaches both rows, keeps it', async () => {
    const store = makeStore(marked);
    await (store.dispatch as unknown as AppDispatch)(
      saveVoiceOverride('v_bob', { engine: 'kokoro', name: 'af_heart' }, { bookId: 'b1' }),
    );
    expect(row(store).sharedVoiceId).toBe('v_bob');
  });
});

/* #6391 — a linked character: the route asks first. */
describe('assignPresetFlow — the question for a pick', () => {
  const question = { message: 'Choose.', seriesBooks: [], seriesDigest: 'd1' };
  const answered = (series: 'all' | 'book') =>
    assignPresetFlow({
      bookId: 'b1',
      characterId: 'bob',
      card: card(),
      projectEngine: 'kokoro',
      answer: { series, seriesDigest: 'd1' },
    });

  it('returns the question and changes no row', async () => {
    setVoiceOverride.mockResolvedValue({ question });
    const store = makeStore(bob);
    await expect(run(store)).resolves.toEqual({
      pick: { engine: 'kokoro', name: 'af_heart' },
      question,
    });
    expect(row(store)).toEqual(bob);
    expect(stale(store)).toBeNull();
    expect(getVoices).not.toHaveBeenCalled();
  });

  /* "Only this book" is her own voice. "Whole series" writes the linked group, so nothing is
     marked beside what the answer carries. */
  it.each([
    ['all', false],
    ['book', true],
  ] as const)('answered "%s", marks her voice as her own: %s', async (series, own) => {
    setVoiceOverride.mockResolvedValue({});
    /* Only a row on a shared voice takes the mark. */
    const store = makeStore({ ...bob, sharedVoiceId: 'v_bob' });
    await (store.dispatch as unknown as AppDispatch)(answered(series));
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'bob',
      { engine: 'kokoro', name: 'af_heart' },
      { scope: 'book', bookId: 'b1', series, seriesDigest: 'd1' },
    );
    expect(!!row(store).ownVoiceId).toBe(own);
  });
});

describe('assignPresetFlow -- linked characters', () => {
  const followers = { moved: [{ bookId: 'b3', title: 'Book Three', characterId: 'wren', name: 'Wren' }], kept: [], failed: [] };
  const kept = { moved: [], kept: followers.moved, failed: [] };

  it('says which linked characters changed too after a pick', async () => {
    setVoiceOverride.mockResolvedValue({ castVoices: [], followers });
    const store = makeStore(bob);
    await run(store);
    expect(toasts(store)).toEqual(["Wren's voice also changed in Book Three."]);
  });

  it('does not say who was kept after "Only this book"', async () => {
    setVoiceOverride.mockResolvedValue({ castVoices: [], followers: kept });
    const store = makeStore(bob);
    await assignPresetFlow({
      bookId: 'b1',
      characterId: 'bob',
      card: card(),
      projectEngine: 'kokoro',
      answer: { series: 'book' },
    })(store.dispatch as unknown as AppDispatch, store.getState as unknown as () => RootState);
    expect(toasts(store)).toEqual([]);
  });
});
