/* Rebaseline modal (plan 108, Wave 5) — RTL tests.
 *   - default selection = the principal cast (≥80% of non-narrator lines;
 *     narrator excluded)
 *   - Propose renders one current-vs-proposed row per included character
 *   - Approve dispatches the series-scoped Qwen override for included rows
 *     (asserted via the mocked api.setVoiceOverride call shape)
 *   - per-character design failure is tolerated (row marked failed, others
 *     still proposed + approvable) */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { persistenceMiddleware } from '../store/persistence-middleware';
import { RebaselineModalContainer } from './rebaseline-modal';
import { uiSlice } from '../store/ui-slice';
import { castSlice } from '../store/cast-slice';
import { voicesSlice } from '../store/voices-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { rebaselineSlice } from '../store/rebaseline-slice';
import { manuscriptSlice } from '../store/manuscript-slice';
import { librarySlice } from '../store/library-slice';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { loadedPair } from '../store/loaded-book-slice.test-helpers';
import { playSampleWithAutoLoad } from '../lib/play-sample-with-auto-load';
import { refreshEmotionVariants } from '../store/emotion-variants-refresh';
import { chaptersSlice } from '../store/chapters-slice';
import { accountSlice } from '../store/account-slice';
import { configSlice } from '../store/config-slice';
import { haltActiveGeneration } from '../store/queue-thunks';
import { seedSameCardPersona } from '../test/seed-same-card-persona';
import type { Character, Voice } from '../lib/types';
import { linkedSeries, revoiceStates, type RevoiceRow } from '../../server/src/test-utils/revoice-states';
import { approved, approveStates, linkedToSharedWithEnglish, sharedWithEnglish, type ApproveState } from '../../server/src/test-utils/language-states';

/* The guard's Confirm dispatches haltActiveGeneration; stub it to a plain action so the test asserts the call. */
vi.mock('../store/queue-thunks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/queue-thunks')>()),
  haltActiveGeneration: vi.fn(() => ({ type: 'test/haltActiveGeneration' })),
}));

/* The real thunk, watched: a design must refresh the variants of the row's own book (#6604). */
vi.mock('../store/emotion-variants-refresh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/emotion-variants-refresh')>();
  return { ...actual, refreshEmotionVariants: vi.fn(actual.refreshEmotionVariants) };
});

/* Mock the api surface the modal calls. designQwenVoice returns a derived
   voiceId per character; generateVoiceStyle is the per-character persona
   generator (the modal generates a persona only for a character missing one);
   generateAllVoiceStyles is kept as a spy purely to assert the modal no longer
   batch-regenerates personas; setVoiceOverride is the spy the approve test
   asserts on. */
const designQwenVoice = vi.fn(async (_bookId: string, characterId: string) => ({
  voiceId: `qwen-${characterId}`,
  previewUrl: `blob:${characterId}`,
}));
const generateVoiceStyle = vi.fn(async (_bookId: string, characterId: string) => ({
  voiceStyle: `persona for ${characterId}`,
}));
const generateAllVoiceStyles = vi.fn(async () => ({ voiceStyles: {}, failures: {} }));
const setVoiceOverrideLinked = vi.fn(
  async (
    _bookId: string,
    characterId: string,
  ): Promise<{
    canonicalVoiceId: string;
    updated: Array<{ bookId: string; bookTitle: string; characterId: string }>;
    failed: Array<{ bookId: string; bookTitle: string; error: string }>;
    unreadableBooks?: string[];
  }> => ({
    canonicalVoiceId: `v_${characterId}`,
    updated: [],
    failed: [],
  }),
);
const getBookState = vi.fn(async (_bookId: string, _signal?: AbortSignal) => null as unknown);
/* The whole-series aggregation fetch. Default: no series-mates (single-book
   workspace), so the modal works from the anchor cast alone — the pre-
   aggregation baseline. Individual tests override it to inject siblings. */
const getSeriesCast = vi.fn(
  async (_bookId: string): Promise<{ characters: Character[]; unreadableBooks?: string[] }> => ({
    characters: [],
  }),
);

vi.mock('../lib/api', () => ({
  api: {
    designQwenVoice: (...args: unknown[]) => designQwenVoice(...(args as [string, string])),
    generateVoiceStyle: (...args: unknown[]) => generateVoiceStyle(...(args as [string, string])),
    generateAllVoiceStyles: () => generateAllVoiceStyles(),
    setVoiceOverrideLinked: (...args: unknown[]) =>
      setVoiceOverrideLinked(...(args as [string, string])),
    getBookState: (...args: unknown[]) => getBookState(...(args as [string, AbortSignal?])),
    getSeriesCast: (...args: unknown[]) => getSeriesCast(...(args as [string])),
  },
}));

/* Audition uses the auto-load orchestrator + sample playback — stub both so
   no real audio / network is hit in jsdom. */
vi.mock('../lib/play-sample-with-auto-load', () => ({
  playSampleWithAutoLoad: vi.fn(async () => ({ analyzerEvicted: false })),
}));
vi.mock('../lib/use-sample-playback', () => ({
  useSamplePlayback: () => ({
    currentUrl: null,
    isPlaying: false,
    play: vi.fn(async () => undefined),
    stop: vi.fn(),
    playUntilEnded: vi.fn(async () => ({ cancelled: false })),
  }),
}));

const char = (id: string, name: string, lines: number, role = 'role'): Character =>
  ({
    id,
    name,
    role,
    color: 'narrator',
    lines,
    attributes: [],
    voiceId: `voice-${id}`,
  }) as Character;

const voice = (id: string, characterId: string): Voice =>
  ({
    id,
    character: characterId,
    bookId: 'book-1',
    bookTitle: 'Book One',
    attributes: [],
    usedIn: 1,
    source: 'current',
    gradient: ['#000', '#fff'],
    ttsVoice: { provider: 'kokoro', name: 'af_heart', description: '' },
  }) as unknown as Voice;

/* `openBookId` sets the ui.stage to ready/<book> so the modal sees that book
   as the OPEN book. Pass 'book-1' (the default) for the open-book path (cast
   from redux, no fetch); pass a different id (or null) to exercise the
   foreign-book fetch path. */
function makeStore(
  characters: Character[],
  voices: Voice[],
  {
    openBookId = 'book-1' as string | null,
    loadedBookId = openBookId,
    readOnly = false,
    libraryBooks = [],
  }: {
    openBookId?: string | null;
    loadedBookId?: string | null;
    readOnly?: boolean;
    libraryBooks?: Array<{ bookId: string; language: string; languageSet: boolean }>;
  } = {},
) {
  const baseUi = { ...uiSlice.getInitialState(), rebaselineModalOpen: true };
  const ui =
    openBookId === null
      ? baseUi
      : {
          ...baseUi,
          stage: {
            kind: 'ready' as const,
            bookId: openBookId,
            view: 'cast' as const,
            currentChapterId: 1,
            openProfileId: null,
          },
        };
  const store = configureStore({
    middleware: (gDM) => (readOnly ? gDM().concat(persistenceMiddleware) : gDM()),
    reducer: {
      ui: uiSlice.reducer,
      cast: castSlice.reducer,
      voices: voicesSlice.reducer,
      notifications: notificationsSlice.reducer,
      rebaseline: rebaselineSlice.reducer,
      chapters: chaptersSlice.reducer,
      account: accountSlice.reducer,
      config: configSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      library: librarySlice.reducer,
    },
    preloadedState: {
      ui,
      cast: { characters },
      voices: { ...voicesSlice.getInitialState(), voices },
      /* The book the cast/manuscript slices HOLD — independent of the stage (the
         global #/voices page loads a book in memory with none on screen). */
      manuscript: { ...manuscriptSlice.getInitialState(), bookId: loadedBookId },
      loadedBook: loadedPair({ bookId: loadedBookId }),
      library: {
        ...librarySlice.getInitialState(),
        books: libraryBooks as ReturnType<typeof librarySlice.getInitialState>['books'],
      },
    },
  });
  /* Plan 291 (#4031) - a latched analysis era makes the book's cast read-only. */
  if (readOnly && openBookId) store.dispatch(castSlice.actions.latchAnalysisEra({ bookId: openBookId }));
  return store;
}

/* Canonical cast: narrator dominates lines (excluded), Maerin + Marlow carry
   the bulk of dialogue, Bystander is a one-liner under the 80% threshold. */
const CHARACTERS = [
  char('narrator', 'Narrator', 500),
  char('maerin', 'Maerin', 80),
  char('marlow', 'Marlow', 60),
  char('bystander', 'Bystander', 1),
];
const VOICES = [voice('voice-maerin', 'maerin'), voice('voice-marlow', 'marlow')];

beforeEach(() => {
  designQwenVoice.mockClear();
  /* Restore the default resolve so a prior test's bespoke implementation
     (e.g. the held-open or throwing variants) can't leak across the file. */
  designQwenVoice.mockImplementation(async (_bookId: string, characterId: string) => ({
    voiceId: `qwen-${characterId}`,
    previewUrl: `blob:${characterId}`,
  }));
  generateVoiceStyle.mockClear();
  generateAllVoiceStyles.mockClear();
  setVoiceOverrideLinked.mockClear();
  setVoiceOverrideLinked.mockImplementation(async (_bookId: string, characterId: string) => ({
    canonicalVoiceId: `v_${characterId}`,
    updated: [],
    failed: [],
  }));
  getBookState.mockClear();
  getBookState.mockResolvedValue(null);
  getSeriesCast.mockClear();
  /* Restore the default (no series-mates) so a prior test's injected
     siblings can't leak across the file. */
  getSeriesCast.mockResolvedValue({ characters: [] });
});

/* Seeding the default selection now waits on the async series-cast
   aggregation, so the Propose button stays disabled until the principal
   cast resolves. Await this before clicking Propose. */
async function waitForReady(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId('rebaseline-propose')).not.toBeDisabled());
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('RebaselineModal — default selection', () => {
  it('pre-selects the principal cast and excludes the narrator', async () => {
    const store = makeStore(CHARACTERS, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitFor(() => {
      const sel = store.getState().rebaseline.selectedCharacterIds;
      expect(sel).toContain('maerin');
      expect(sel).toContain('marlow');
      expect(sel).not.toContain('narrator');
    });
    // The narrator row renders (toggleable on) but is unchecked by default.
    const narratorRow = screen.getByLabelText('Rebaseline Narrator') as HTMLInputElement;
    expect(narratorRow.checked).toBe(false);
    const maerinRow = screen.getByLabelText('Rebaseline Maerin') as HTMLInputElement;
    expect(maerinRow.checked).toBe(true);
  });

  it('excludes a char-narrator id — the promoted-cast-row twin of "narrator" (#1895)', async () => {
    // Name deliberately does NOT literal-match "Narrator" — isolates the
    // id-based branch of isNarrator from its by-name fallback.
    const charNarratorCast = [
      char('char-narrator', 'The Storyteller', 500),
      char('maerin', 'Maerin', 80),
      char('marlow', 'Marlow', 60),
    ];
    const store = makeStore(charNarratorCast, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitFor(() => {
      const sel = store.getState().rebaseline.selectedCharacterIds;
      expect(sel).toContain('maerin');
      expect(sel).not.toContain('char-narrator');
    });
    // The char-narrator row renders with the "Narrator" badge — proof this
    // modal's OWN isNarrator (used for row grouping, not the selection
    // above) also recognises the id via the shared constant, not just
    // principal-cast.ts's copy.
    const narratorRow = screen.getByTestId('rebaseline-row-char-narrator');
    expect(within(narratorRow).getByText('Narrator')).toBeInTheDocument();
  });

  it('renders nothing without a bookId (global voices tab)', () => {
    const store = makeStore(CHARACTERS, VOICES);
    const { container } = render(
      <Provider store={store}>
        <RebaselineModalContainer bookId={null} />
      </Provider>,
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe('RebaselineModal — cast sourcing', () => {
  it('uses redux characters for the anchor (no getBookState) when the target IS the open book', async () => {
    const store = makeStore(CHARACTERS, VOICES, { openBookId: 'book-1' });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    /* Open-book path: the anchor cast comes from redux (getBookState is never
       called). The series aggregation still fetches its series-mates. */
    await waitFor(() => {
      expect(store.getState().rebaseline.selectedCharacterIds).toContain('maerin');
    });
    expect(getBookState).not.toHaveBeenCalled();
    expect(getSeriesCast).toHaveBeenCalledWith('book-1');
  });

  it('fetches the target series cast via api.getBookState when it is NOT the open book', async () => {
    /* A DIFFERENT series cast lives in book-2 — the modal must fetch it and
       seed the principal cast from it, not from the open book's redux cast
       (which would be book-1's). */
    getBookState.mockResolvedValue({
      cast: {
        characters: [
          char('narrator', 'Narrator', 400),
          char('brann', 'Brann', 90),
          char('hart', 'Hart', 70),
        ],
      },
    });
    /* Open book is book-1, but the modal targets book-2. */
    const store = makeStore(CHARACTERS, VOICES, { openBookId: 'book-1' });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-2" />
      </Provider>,
    );
    await waitFor(() => expect(getBookState).toHaveBeenCalledWith('book-2', expect.any(AbortSignal)));
    /* The principal cast is seeded from book-2's fetched cast (Brann + Hart),
       NOT the open book's redux cast (Maerin + Marlow). */
    await waitFor(() => {
      const sel = store.getState().rebaseline.selectedCharacterIds;
      expect(sel).toContain('brann');
      expect(sel).toContain('hart');
      expect(sel).not.toContain('maerin');
      expect(sel).not.toContain('narrator');
    });
    /* The fetched cast's rows render in the setup step. */
    expect(screen.getByLabelText('Rebaseline Brann')).toBeInTheDocument();
  });

  it("fetches the stage book's cast while the slices still hold another book (#3519)", async () => {
    /* The stage names book-1, the slices hold book-2: redux is book-2's cast. */
    getBookState.mockResolvedValue({
      cast: { characters: [char('narrator', 'Narrator', 400), char('brann', 'Brann', 90)] },
    });
    const store = makeStore(CHARACTERS, VOICES, { openBookId: 'book-1', loadedBookId: 'book-2' });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitFor(() => expect(getBookState).toHaveBeenCalledWith('book-1', expect.any(AbortSignal)));
    await waitFor(() => {
      const sel = store.getState().rebaseline.selectedCharacterIds;
      expect(sel).toContain('brann');
      expect(sel).not.toContain('maerin');
    });
  });
});

describe('RebaselineModal — whole-series aggregation', () => {
  it('lists characters from other series books and pre-selects by SERIES-total lines', async () => {
    /* Open book (book-1) has Maerin(80) + Marlow(60). The series-cast fetch adds
       a recurring Maerin entry from a later volume (same voiceId → merges +
       sums lines to 380) and Pell(250), who never appears in book-1. With the
       aggregation, the principal cast is Maerin + Pell (covering ≥80% of the
       691 non-narrator series lines), and Marlow drops below the threshold —
       proving the default selection is series-wide, not one book's. */
    getSeriesCast.mockResolvedValue({
      characters: [
        { ...char('maerin-b2', 'Maerin', 300), voiceId: 'voice-maerin' } as Character,
        { ...char('pell', 'Pell', 250), voiceId: 'voice-pell' } as Character,
      ],
    });
    const store = makeStore(CHARACTERS, VOICES, { openBookId: 'book-1' });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitFor(() => expect(getSeriesCast).toHaveBeenCalledWith('book-1'));
    /* Pell — who is in no book-1 cast — is now a selectable row. */
    await waitFor(() => expect(screen.getByLabelText('Rebaseline Pell')).toBeInTheDocument());
    await waitFor(() => {
      const sel = store.getState().rebaseline.selectedCharacterIds;
      expect(sel).toContain('maerin'); // anchor identity kept (not maerin-b2)
      expect(sel).toContain('pell');
      expect(sel).not.toContain('marlow'); // dropped below 80% once Pell's lines count
      expect(sel).not.toContain('narrator');
    });
  });

  it('collapses a divergent-id same-name sibling into ONE row (plan 122 name/alias)', async () => {
    /* Anchor book-1 has "Maerin" (id 'maerin'). A later volume detected her as
       "Maerin Vell", also known as Maerin (different id, NO shared voiceId).
       Name/alias collapse must fold her into the single anchor row, NOT render
       a second "Maerin Vell" row. */
    getSeriesCast.mockResolvedValue({
      characters: [
        { ...char('maerin-vell', 'Maerin Vell', 200), aliases: ['Maerin'], sourceBookId: 'book-2' } as Character,
      ],
    });
    const store = makeStore(CHARACTERS, VOICES, { openBookId: 'book-1' });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitFor(() => expect(getSeriesCast).toHaveBeenCalledWith('book-1'));
    /* getByLabelText throws if there were two "Maerin" rows — single row proves
       the collapse; the divergent-id name never spawns its own row. */
    await waitFor(() => expect(screen.getByLabelText('Rebaseline Maerin')).toBeInTheDocument());
    expect(screen.queryByLabelText('Rebaseline Maerin Vell')).toBeNull();
  });

  it('lists a sibling whose name only contains the other as a row of its own (#6604)', async () => {
    getSeriesCast.mockResolvedValue({
      characters: [{ ...char('maerin-vell', 'Maerin Vell', 200), sourceBookId: 'book-2' } as Character],
    });
    render(
      <Provider store={makeStore(CHARACTERS, VOICES)}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitFor(() => expect(screen.getByLabelText('Rebaseline Maerin Vell')).toBeInTheDocument());
    expect(screen.getByLabelText('Rebaseline Maerin')).toBeInTheDocument();
  });

  it('keeps a notLinkedTo sibling as a SEPARATE row (auto-collapse escape hatch)', async () => {
    getSeriesCast.mockResolvedValue({
      characters: [
        {
          ...char('maerin-vell', 'Maerin Vell', 200),
          aliases: ['Maerin'],
          sourceBookId: 'book-2',
          notLinkedTo: [{ bookId: 'book-1', characterId: 'maerin' }],
        } as Character,
      ],
    });
    const store = makeStore(CHARACTERS, VOICES, { openBookId: 'book-1' });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitFor(() => expect(getSeriesCast).toHaveBeenCalledWith('book-1'));
    /* The user marked them intentionally different → both rows remain. */
    await waitFor(() => expect(screen.getByLabelText('Rebaseline Maerin Vell')).toBeInTheDocument());
    expect(screen.getByLabelText('Rebaseline Maerin')).toBeInTheDocument();
  });

  it('falls back to the anchor cast when the series-cast fetch fails', async () => {
    getSeriesCast.mockRejectedValue(new Error('scan blew up'));
    const store = makeStore(CHARACTERS, VOICES, { openBookId: 'book-1' });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    /* Degrades gracefully: the modal still seeds from the open book's cast. */
    await waitFor(() => {
      const sel = store.getState().rebaseline.selectedCharacterIds;
      expect(sel).toContain('maerin');
      expect(sel).toContain('marlow');
    });
    expect(screen.getByTestId('rebaseline-propose')).not.toBeDisabled();
  });
});

describe('RebaselineModal — stale emotion variants (#4040)', () => {
  it('prunes the variants the server dropped after a base design, on rows sharing the voice key', async () => {
    /* maerin + marlow have no Qwen voice, so Propose designs them (a non-preview
       design that lands a fresh base rev). bystander + twin are NOT designed here,
       but share the redesigned voice key and carry variants minted from the old base. */
    const withAngry = (c: Character): Character =>
      ({
        ...c,
        ttsEngine: 'qwen',
        voiceUuid: 'shared',
        overrideTtsVoices: { qwen: { name: 'qwen-shared', variants: { angry: { name: 'qwen-shared__angry' } } } },
      }) as Character;
    /* maerin + marlow (designed here) share the voice key with bystander + twin. */
    const store = makeStore(
      [
        CHARACTERS[0],
        { ...CHARACTERS[1], voiceUuid: 'shared' } as Character,
        { ...CHARACTERS[2], voiceUuid: 'shared' } as Character,
        withAngry(CHARACTERS[3]),
        withAngry(char('twin', 'Twin', 1)),
      ],
      VOICES,
    );
    /* The slices hold book-1 with this manuscript, as a read of it leaves them. */
    store.dispatch(
      manuscriptSlice.actions.hydrateFromBookState({
        state: { bookId: 'book-1', manuscriptId: 'mns_b1', title: 't' } as never,
        sentences: [],
      }),
    );
    /* The server's /state dropped the now-stale variants from both rows. */
    getBookState.mockResolvedValue({
      state: { manuscriptId: 'mns_b1' },
      cast: {
        characters: ['bystander', 'twin'].map((id) => ({
          id,
          overrideTtsVoices: { qwen: { name: 'qwen-shared' } },
        })),
      },
    });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    /* #6604: the design changes bystander and twin, so it waits for the tick. */
    expect(designQwenVoice).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByLabelText(/^Include Maerin/i));
    });
    await waitFor(() => {
      for (const id of ['bystander', 'twin']) {
        const c = store.getState().cast.characters.find((x) => x.id === id);
        expect(c?.overrideTtsVoices?.qwen?.variants).toBeUndefined();
      }
    });
    expect(designQwenVoice).toHaveBeenCalled();
    expect(store.getState().cast.characters.find((x) => x.id === 'twin')?.overrideTtsVoices?.qwen?.name).toBe(
      'qwen-shared',
    );
  });
});

describe('RebaselineModal — rows a design moved (#6429)', () => {
  it('takes their voices from the design answer', async () => {
    const moved = { id: 'bystander', voiceUuid: 'copy', overrideTtsVoices: { qwen: { name: 'qwen-copy' } } };
    designQwenVoice.mockImplementation(async (_bookId: string, characterId: string) => ({
      voiceId: `qwen-${characterId}`,
      previewUrl: `blob:${characterId}`,
      castVoices: [moved],
    }));
    const store = makeStore(CHARACTERS, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() =>
      expect(store.getState().cast.characters.find((c) => c.id === 'bystander')).toMatchObject(moved),
    );
  });
});

describe('RebaselineModal — a series rebaseline of a non-loaded book leaves the loaded cast alone', () => {
  const run = async (targetBookId: string, openBookId: string) => {
    /* The target book's cast shares character ids with the loaded book (series
       books share ids) but carries no persona, so Propose generates one. */
    getBookState.mockResolvedValue({
      cast: { characters: [char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 90)] },
    });
    const store = makeStore(
      [char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 60)],
      VOICES,
      { openBookId },
    );
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId={targetBookId} />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(screen.getByTestId('rebaseline-approve')).not.toBeDisabled());
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(setVoiceOverrideLinked).toHaveBeenCalled());
    await waitFor(() => expect(store.getState().rebaseline.status).not.toBe('approving'));
    return store.getState().cast.characters.find((c) => c.id === 'marlow')!;
  };

  it('does not write the persona or the override into the loaded book (design + approve)', async () => {
    const marlow = await run('book-2', 'book-1');
    expect(generateVoiceStyle).toHaveBeenCalledWith('book-2', 'marlow');
    expect(marlow.voiceStyle).toBeUndefined();
    expect(marlow.ttsEngine).toBeUndefined();
    expect(marlow.overrideTtsVoices?.qwen).toBeUndefined();
  });

  it('still updates the local cast when the rebaselined book IS the loaded one', async () => {
    const marlow = await run('book-1', 'book-1');
    expect(marlow.voiceStyle).toBeTruthy();
    expect(marlow.ttsEngine).toBe('qwen');
    expect(marlow.overrideTtsVoices?.qwen?.name).toBe('qwen-marlow');
  });
});

describe('RebaselineModal — the local mirror follows the LOADED book, not the stage', () => {
  const approve = async (store: ReturnType<typeof makeStore>, targetBookId: string) => {
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId={targetBookId} />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(screen.getByTestId('rebaseline-approve')).not.toBeDisabled());
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(setVoiceOverrideLinked).toHaveBeenCalled());
    await waitFor(() => expect(store.getState().rebaseline.status).not.toBe('approving'));
    return store.getState().cast.characters.find((c) => c.id === 'marlow')!;
  };
  const targetCast = () =>
    getBookState.mockResolvedValue({
      cast: { characters: [char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 90)] },
    });

  it('mirrors into the loaded book when no book is on screen (global #/voices)', async () => {
    targetCast();
    const store = makeStore(
      [char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 60)],
      VOICES,
      { openBookId: null, loadedBookId: 'book-2' },
    );
    const marlow = await approve(store, 'book-2');
    expect(marlow.ttsEngine).toBe('qwen');
    expect(marlow.overrideTtsVoices?.qwen?.name).toBe('qwen-marlow');
    expect(marlow.voiceStyle).toBeTruthy();
  });

  it('mirrors a linked update that lands in the loaded book when rebaselining another', async () => {
    targetCast();
    setVoiceOverrideLinked.mockImplementation(async (_b: string, characterId: string) => ({
      canonicalVoiceId: 'v_unified',
      updated: [
        { bookId: 'book-2', bookTitle: 'Book Two', characterId },
        { bookId: 'book-1', bookTitle: 'Book One', characterId },
      ],
      failed: [],
    }));
    const store = makeStore(
      [char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 60)],
      VOICES,
      { openBookId: null, loadedBookId: 'book-1' },
    );
    const marlow = await approve(store, 'book-2');
    expect(marlow.voiceId).toBe('v_unified');
    expect(marlow.ttsEngine).toBe('qwen');
    expect(marlow.overrideTtsVoices?.qwen?.name).toBe('qwen-marlow');
    /* The persona is the rebaselined book's own; a linked-in row only gets the voice. */
    expect(marlow.voiceStyle).toBeUndefined();
  });

  it('marks the row it puts on another row\'s id, and no row on its own id (#6283)', async () => {
    targetCast();
    setVoiceOverrideLinked.mockImplementation(async (_b: string, characterId: string) => ({
      canonicalVoiceId: characterId,
      updated:
        characterId === 'marlow'
          ? ['marlow', 'marlow-two'].map((id) => ({
              bookId: 'book-1',
              bookTitle: 'Book One',
              characterId: id,
            }))
          : [],
      failed: [],
    }));
    const store = makeStore(
      [
        char('narrator', 'Narrator', 400),
        { ...char('marlow', 'Marlow', 60), sharedVoiceId: 'old-mark' },
        { ...char('marlow-two', 'Marlow Two', 5), voiceId: 'marlow', ownVoiceId: 'marlow' },
      ],
      VOICES,
      { openBookId: null, loadedBookId: 'book-1' },
    );
    const first = await approve(store, 'book-2');
    const second = store.getState().cast.characters.find((c) => c.id === 'marlow-two')!;
    expect(second.voiceId).toBe('marlow');
    expect(second.sharedVoiceId).toBe('marlow');
    expect(second.ownVoiceId).toBeUndefined();
    expect(first.voiceId).toBe('marlow');
    expect(first.sharedVoiceId).toBeUndefined();
  });

  /* The server writes `{ ...slot, name }` (voice-override-linked.ts), so the slot's
     variants/libraryUuid/provenance survive; the mirror must not rebuild it as
     `{ name }` or the next whole-roster PUT deletes the takes on disk. */
  const SLOT_EXTRAS = {
    libraryUuid: 'lib-1',
    provenance: 'designed',
    variants: { angry: { name: 'qwen-old__angry' } },
  };

  it('keeps the slot extras on the home row of the loaded book', async () => {
    targetCast();
    const store = makeStore(
      [
        char('narrator', 'Narrator', 400),
        {
          ...char('marlow', 'Marlow', 60),
          overrideTtsVoices: { qwen: { name: 'qwen-old', ...SLOT_EXTRAS } },
        } as unknown as Character,
      ],
      VOICES,
      { openBookId: null, loadedBookId: 'book-2' },
    );
    const marlow = await approve(store, 'book-2');
    expect(marlow.overrideTtsVoices?.qwen?.name).toBe('qwen-marlow');
    expect(marlow.overrideTtsVoices?.qwen).toMatchObject(SLOT_EXTRAS);
  });

  /* The server wrote a new slot on a row that had none: the linked book's My voices markers on
     the mirrored one would make every later cast save a refused one. */
  it('takes nothing a linked row only borrows into the mirrored slot (#6259)', async () => {
    targetCast();
    const lent = {
      ttsEngine: 'qwen',
      voiceUuid: 'u-src',
      overrideTtsVoices: {
        qwen: { name: 'qwen-old', ...SLOT_EXTRAS },
        coqui: { name: 'xtts-lib-1', libraryUuid: 'lib-1', provenance: 'designed' },
      },
    };
    const store = makeStore(
      [
        char('narrator', 'Narrator', 400),
        { ...char('marlow', 'Marlow', 60), ...lent, borrowedVoice: lent } as unknown as Character,
      ],
      VOICES,
      { openBookId: null, loadedBookId: 'book-2' },
    );
    const marlow = await approve(store, 'book-2');
    expect(marlow.overrideTtsVoices).toEqual({ qwen: { name: 'qwen-marlow' } });
    expect(marlow.voiceUuid).toBeUndefined();
    expect(marlow.borrowedVoice).toBeUndefined();
  });

  it('says which linked characters changed, and does not repeat a book already listed as failed', async () => {
    targetCast();
    setVoiceOverrideLinked.mockImplementation(async () => ({
      canonicalVoiceId: 'v_unified',
      updated: [],
      failed: [{ bookId: 'book-3', bookTitle: 'Book Three', error: 'disk full' }],
      followers: {
        moved: [{ bookId: 'book-4', title: 'Book Four', characterId: 'wren', name: 'Wren' }],
        kept: [],
        failed: [{ bookId: 'book-3', title: 'Book Three', characterId: 'wren', name: 'Wren', canRetry: true }],
      },
    }));
    const store = makeStore(
      [char('narrator', 'Narrator', 400), char('det-marlow', 'Marlow', 60)],
      VOICES,
      { openBookId: null, loadedBookId: 'book-1' },
    );
    await approve(store, 'book-2');
    const said = store.getState().notifications.toasts.map((t) => t.message);
    expect(said).toContain("Wren's voice also changed in Book Four.");
    expect(said.join(' ')).not.toContain('could not be changed');
  });

  it('keeps the slot extras (and other engines) on a linked row of the loaded book', async () => {
    targetCast();
    setVoiceOverrideLinked.mockImplementation(async () => ({
      canonicalVoiceId: 'v_unified',
      updated: [{ bookId: 'book-1', bookTitle: 'Book One', characterId: 'det-marlow' }],
      failed: [],
    }));
    const store = makeStore(
      [
        char('narrator', 'Narrator', 400),
        {
          ...char('det-marlow', 'Marlow', 60),
          overrideTtsVoices: {
            qwen: { name: 'qwen-old', ...SLOT_EXTRAS },
            kokoro: { name: 'af_heart' },
          },
        } as unknown as Character,
      ],
      VOICES,
      { openBookId: null, loadedBookId: 'book-1' },
    );
    await approve(store, 'book-2');
    const row = store.getState().cast.characters.find((c) => c.id === 'det-marlow')!;
    expect(row.overrideTtsVoices?.qwen?.name).toBe('qwen-marlow');
    expect(row.overrideTtsVoices?.qwen).toMatchObject(SLOT_EXTRAS);
    expect(row.overrideTtsVoices?.kokoro?.name).toBe('af_heart');
  });

  /* #6243: the server drops a borrowed link from a row it writes; a mirror that kept it
     would send it back with the next whole-roster cast save. */
  it('drops a borrowed link, and the uuid it came with, from a mirrored row', async () => {
    targetCast();
    setVoiceOverrideLinked.mockImplementation(async () => ({
      canonicalVoiceId: 'det-marlow',
      updated: [{ bookId: 'book-1', bookTitle: 'Book One', characterId: 'det-marlow' }],
      failed: [],
    }));
    const store = makeStore(
      [
        char('narrator', 'Narrator', 400),
        {
          ...char('det-marlow', 'Marlow', 60),
          voiceId: 'narrator',
          voiceUuid: 'u-narrator',
          matchedFrom: { bookTitle: 'Book One' },
        } as unknown as Character,
      ],
      VOICES,
      { openBookId: null, loadedBookId: 'book-1' },
    );
    await approve(store, 'book-2');
    const row = store.getState().cast.characters.find((c) => c.id === 'det-marlow')!;
    expect(row.voiceId).toBe('det-marlow');
    expect(row.matchedFrom).toBeUndefined();
    expect(row.voiceUuid).toBeUndefined();
  });

  it('keeps the uuid of a borrowing row whose own slot is in the old format', async () => {
    targetCast();
    setVoiceOverrideLinked.mockImplementation(async () => ({
      canonicalVoiceId: 'det-marlow',
      updated: [{ bookId: 'book-1', bookTitle: 'Book One', characterId: 'det-marlow' }],
      failed: [],
    }));
    const store = makeStore(
      [
        char('narrator', 'Narrator', 400),
        {
          ...char('det-marlow', 'Marlow', 60),
          voiceId: 'narrator',
          voiceUuid: 'u-own',
          matchedFrom: { bookTitle: 'Book One' },
          overrideTtsVoice: { engine: 'qwen', name: 'qwen-u-own' },
        } as unknown as Character,
      ],
      VOICES,
      { openBookId: null, loadedBookId: 'book-1' },
    );
    await approve(store, 'book-2');
    const row = store.getState().cast.characters.find((c) => c.id === 'det-marlow')!;
    expect(row.matchedFrom).toBeUndefined();
    expect(row.voiceUuid).toBe('u-own');
  });

  /* #6585: the server may copy the voice a row renders, or drop its uuid, so the mirror takes
     what the answer says was saved. A later whole-roster save must not send the old ones back. */
  it.each([
    [
      'a copy',
      { voiceUuid: 'u-copy', qwen: { name: 'qwen-u-copy', variants: { angry: { name: 'qwen-u-copy__angry' } } } },
    ],
    ['no uuid', { qwen: { name: 'qwen-u-lent' } }],
  ])('mirrors what the server saved on the row: %s', async (_label, saved: Record<string, unknown>) => {
    targetCast();
    setVoiceOverrideLinked.mockImplementation(async () => ({
      canonicalVoiceId: 'det-marlow',
      updated: [{ bookId: 'book-1', bookTitle: 'Book One', characterId: 'det-marlow', saved }],
      failed: [],
    }));
    const store = makeStore(
      [
        char('narrator', 'Narrator', 400),
        {
          ...char('det-marlow', 'Marlow', 60),
          voiceId: 'narrator',
          voiceUuid: 'u-lent',
          overrideTtsVoices: { qwen: { name: 'qwen-u-lent', variants: { angry: { name: 'qwen-u-lent__angry' } } } },
        } as unknown as Character,
      ],
      VOICES,
      { openBookId: null, loadedBookId: 'book-1' },
    );
    await approve(store, 'book-2');
    const row = store.getState().cast.characters.find((c) => c.id === 'det-marlow')!;
    expect(row.voiceUuid).toBe(saved.voiceUuid);
    expect(row.overrideTtsVoices?.qwen).toEqual(saved.qwen);
  });

  /* The loaded book is re-read at each write: a book switch while a server call is
     in flight must not land the old book's rebaseline on the new book's same-id row
     (series books share character ids). */
  const switchToBook3 = (store: ReturnType<typeof makeStore>) => {
    store.dispatch(manuscriptSlice.actions.resetForBook('book-3'));
    store.dispatch(castSlice.actions.setCharacters([char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 60)]));
  };

  it('mirrors the generated persona into the loaded book at design time when no book is on screen', async () => {
    targetCast();
    const store = makeStore(
      [char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 60)],
      VOICES,
      { openBookId: null, loadedBookId: 'book-2' },
    );
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-2" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(screen.getByTestId('rebaseline-approve')).not.toBeDisabled());
    /* Before Approve: only designOne's own mirror can have set it. */
    expect(store.getState().cast.characters.find((c) => c.id === 'marlow')?.voiceStyle).toBe('persona for marlow');
  });

  it('mirrors onto the live row, so an edit landing during the series write survives', async () => {
    targetCast();
    const store = makeStore(
      [char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 60)],
      VOICES,
      { openBookId: null, loadedBookId: 'book-2' },
    );
    setVoiceOverrideLinked.mockImplementation(async (_b: string, characterId: string) => {
      const live = store.getState().cast.characters.find((c) => c.id === characterId)!;
      store.dispatch(castSlice.actions.updateCharacter({ ...live, attributes: ['edited-mid-approve'] }));
      return { canonicalVoiceId: `v_${characterId}`, updated: [], failed: [] };
    });
    const marlow = await approve(store, 'book-2');
    expect(marlow.attributes).toEqual(['edited-mid-approve']);
    expect(marlow.overrideTtsVoices?.qwen?.name).toBe('qwen-marlow');
  });

  it('does not write the approve mirror into a different book loaded mid-approve', async () => {
    targetCast();
    const store = makeStore(
      [char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 60)],
      VOICES,
      { openBookId: null, loadedBookId: 'book-1' },
    );
    setVoiceOverrideLinked.mockImplementation(async (_b: string, characterId: string) => {
      switchToBook3(store);
      return {
        canonicalVoiceId: 'v_unified',
        updated: [{ bookId: 'book-1', bookTitle: 'Book One', characterId }],
        failed: [],
      };
    });
    const marlow = await approve(store, 'book-1');
    expect(store.getState().manuscript.bookId).toBe('book-3');
    expect(marlow.voiceId).toBe('voice-marlow');
    expect(marlow.ttsEngine).toBeUndefined();
    expect(marlow.overrideTtsVoices?.qwen).toBeUndefined();
    expect(marlow.voiceStyle).toBeUndefined();
  });

  it('does not write a generated persona into a different book loaded mid-design', async () => {
    getBookState.mockResolvedValue({
      cast: { characters: [char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 90)] },
    });
    const store = makeStore(
      [char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 60)],
      VOICES,
      { openBookId: null, loadedBookId: 'book-1' },
    );
    generateVoiceStyle.mockImplementation(async (_b: string, characterId: string) => {
      switchToBook3(store);
      return { voiceStyle: `persona for ${characterId}` };
    });
    const marlow = await approve(store, 'book-1');
    expect(generateVoiceStyle).toHaveBeenCalledWith('book-1', 'marlow');
    expect(store.getState().manuscript.bookId).toBe('book-3');
    expect(marlow.voiceStyle).toBeUndefined();
  });

  it('leaves the loaded book alone when no linked update reaches it', async () => {
    targetCast();
    setVoiceOverrideLinked.mockImplementation(async (_b: string, characterId: string) => ({
      canonicalVoiceId: 'v_unified',
      updated: [{ bookId: 'book-2', bookTitle: 'Book Two', characterId }],
      failed: [],
    }));
    const store = makeStore(
      [char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 60)],
      VOICES,
      { openBookId: null, loadedBookId: 'book-1' },
    );
    const marlow = await approve(store, 'book-2');
    expect(marlow.voiceId).toBe('voice-marlow');
    expect(marlow.ttsEngine).toBeUndefined();
    expect(marlow.overrideTtsVoices?.qwen).toBeUndefined();
    expect(marlow.voiceStyle).toBeUndefined();
  });
});

describe('RebaselineModal — propose', () => {
  it('renders a current-vs-proposed row per selected character', async () => {
    const store = makeStore(CHARACTERS, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => {
      expect(screen.getByTestId('rebaseline-proposal-maerin')).toBeInTheDocument();
      expect(screen.getByTestId('rebaseline-proposal-marlow')).toBeInTheDocument();
    });
    // Both a current + proposed audition button per row.
    expect(screen.getByTestId('rebaseline-play-current-maerin')).toBeInTheDocument();
    expect(screen.getByTestId('rebaseline-play-proposed-maerin')).toBeInTheDocument();
    // The design call fired once per selected character.
    expect(designQwenVoice).toHaveBeenCalledTimes(2);
    expect(store.getState().rebaseline.proposals.maerin.proposedVoiceId).toBe('qwen-maerin');
    // Personas are generated per-character (these two lack one) — never via
    // the batch endpoint, which would rebuild every persona on the server.
    expect(generateAllVoiceStyles).not.toHaveBeenCalled();
  });

  it('reuses an existing persona and only generates the missing one', async () => {
    /* maerin already carries a persona (e.g. from a prior session); marlow does
       not. Re-proposing must NOT regenerate maerin's — it reuses the string and
       only fills marlow's gap. */
    const withPersona = [
      char('narrator', 'Narrator', 500),
      { ...char('maerin', 'Maerin', 80), voiceStyle: 'an existing, hand-tuned persona' } as Character,
      char('marlow', 'Marlow', 60),
      char('bystander', 'Bystander', 1),
    ];
    const store = makeStore(withPersona, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.proposals.marlow.status).toBe('ready'));
    // No batch regenerate; the per-character generator ran ONLY for marlow.
    expect(generateAllVoiceStyles).not.toHaveBeenCalled();
    expect(generateVoiceStyle).toHaveBeenCalledTimes(1);
    expect(generateVoiceStyle).toHaveBeenCalledWith('book-1', 'marlow');
    // maerin's reused persona is carried through verbatim onto the proposal.
    expect(store.getState().rebaseline.proposals.maerin.persona).toBe(
      'an existing, hand-tuned persona',
    );
  });
});

describe('RebaselineModal — design progress indicators', () => {
  it('shows queued + designing badges and a live progress count while voices design', async () => {
    /* Hold maerin's design open so we can observe the mid-flight state: the
       sequential loop has maerin 'designing' while marlow waits as 'pending'.
       Without these indicators the queued rows render blank and the modal
       looks frozen (the bug this guards). */
    let releaseMaerin: () => void = () => {};
    designQwenVoice.mockImplementation((_bookId: string, characterId: string) =>
      characterId === 'maerin'
        ? new Promise<{ voiceId: string; previewUrl: string }>((resolve) => {
            releaseMaerin = () => resolve({ voiceId: 'qwen-maerin', previewUrl: 'blob:maerin' });
          })
        : Promise.resolve({ voiceId: `qwen-${characterId}`, previewUrl: `blob:${characterId}` }),
    );
    const store = makeStore(CHARACTERS, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    // maerin is mid-design; marlow is queued behind it.
    await waitFor(() => {
      expect(store.getState().rebaseline.proposals.maerin.status).toBe('designing');
    });
    expect(store.getState().rebaseline.proposals.marlow.status).toBe('pending');

    // The active row reads "Designing voice…"; the queued row reads "Queued…".
    const maerinRow = screen.getByTestId('rebaseline-proposal-maerin');
    const marlowRow = screen.getByTestId('rebaseline-proposal-marlow');
    expect(within(maerinRow).getByText(/Designing voice…/)).toBeInTheDocument();
    expect(within(marlowRow).getAllByText(/Queued…/).length).toBeGreaterThan(0);

    // Footer progress count is live and reads 0 settled of 2 selected.
    expect(screen.getByTestId('rebaseline-progress')).toHaveTextContent(
      'Designing voices… (0 of 2)',
    );

    // Releasing maerin drains the run; the modal leaves the busy state.
    await act(async () => {
      releaseMaerin();
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));
  });
});

describe('RebaselineModal — design order', () => {
  it('renders + designs top-to-bottom by line count, not alphabetically', async () => {
    /* aria sorts FIRST alphabetically but has FEWER lines than zane; both clear
       the 80% principal threshold, so both are selected. Top-to-bottom must be
       zane (most lines) → aria, NOT the alphabetical aria → zane. */
    const cast = [
      char('narrator', 'Narrator', 500),
      char('aria', 'Aria', 100),
      char('zane', 'Zane', 120),
    ];
    const voices = [voice('voice-aria', 'aria'), voice('voice-zane', 'zane')];
    const store = makeStore(cast, voices);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));
    // Rendered row order: line-count desc (zane above aria). The modal portals
    // into document.body, so query there rather than the render container.
    const ids = Array.from(
      document.body.querySelectorAll('[data-testid^="rebaseline-proposal-"]'),
    ).map((el) => el.getAttribute('data-testid'));
    expect(ids).toEqual(['rebaseline-proposal-zane', 'rebaseline-proposal-aria']);
    // Designed in the same top-to-bottom order.
    const designOrder = designQwenVoice.mock.calls.map((c) => c[1]);
    expect(designOrder).toEqual(['zane', 'aria']);
  });
});

describe('RebaselineModal — serial design queue', () => {
  it('Re-design joins the queue behind an in-flight design instead of firing concurrently', async () => {
    const store = makeStore(CHARACTERS, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    // Let the initial propose settle so both rows are ready (2 design calls).
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));
    expect(designQwenVoice).toHaveBeenCalledTimes(2);

    // Hold the NEXT design (maerin's re-design) open, then fire two re-designs
    // back-to-back. The second must QUEUE, not fire concurrently.
    let release: () => void = () => {};
    designQwenVoice.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ voiceId: 'qwen-maerin-v2', previewUrl: 'blob:maerin2' });
        }),
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-redesign-maerin'));
      fireEvent.click(screen.getByTestId('rebaseline-redesign-marlow'));
    });
    // maerin is designing (held); marlow is queued behind it — only maerin's
    // re-design call has fired (2 from propose + 1).
    await waitFor(() =>
      expect(store.getState().rebaseline.proposals.maerin.status).toBe('designing'),
    );
    expect(store.getState().rebaseline.proposals.marlow.status).toBe('pending');
    expect(designQwenVoice).toHaveBeenCalledTimes(3);

    // Releasing maerin lets marlow's re-design run next (serial drain).
    await act(async () => {
      release();
    });
    await waitFor(() => expect(designQwenVoice).toHaveBeenCalledTimes(4));
    expect(store.getState().rebaseline.proposals.marlow.status).toBe('ready');
    expect(store.getState().rebaseline.proposals.maerin.proposedVoiceId).toBe('qwen-maerin-v2');
  });
});

describe('RebaselineModal — reuse already-approved voices', () => {
  it('keeps a character already on Qwen, reuses one on the wrong engine, designs the rest', async () => {
    const cast = [
      char('narrator', 'Narrator', 500),
      // Already on its bespoke Qwen voice HERE → unchanged: no design, no write.
      {
        ...char('maerin', 'Maerin', 90),
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-maerin-approved' } },
      } as Character,
      // Has an approved Qwen voice (from another book) but the WRONG engine in
      // this book → reuse it, no re-design, but written on approve to fix it.
      {
        ...char('hart', 'Hart', 80),
        overrideTtsVoices: { qwen: { name: 'qwen-hart-approved' } },
      } as Character,
      // No Qwen voice → designed fresh.
      char('marlow', 'Marlow', 70),
    ];
    const voices = [
      voice('voice-maerin', 'maerin'),
      voice('voice-hart', 'hart'),
      voice('voice-marlow', 'marlow'),
    ];
    const store = makeStore(cast, voices);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));

    const props = store.getState().rebaseline.proposals;
    expect(props.maerin.status).toBe('unchanged');
    expect(props.maerin.proposedVoiceId).toBe('qwen-maerin-approved');
    expect(props.hart).toMatchObject({ status: 'ready', proposedVoiceId: 'qwen-hart-approved' });
    expect(props.marlow).toMatchObject({ status: 'ready', proposedVoiceId: 'qwen-marlow' });
    // ONLY the character without a Qwen voice was designed — the approved
    // voices are reused, never rebuilt.
    expect(designQwenVoice).toHaveBeenCalledTimes(1);
    expect(designQwenVoice).toHaveBeenCalledWith(
      'book-1',
      'marlow',
      expect.objectContaining({
        persona: expect.any(String),
        sampleVoiceId: expect.any(String),
        modelKey: 'qwen3-tts-0.6b',
      }),
    );
    // The unchanged row offers no include checkbox (nothing to do).
    expect(screen.queryByTestId('rebaseline-include-maerin')).toBeNull();

    // Approve writes Hart (reused) + Marlow (designed), NOT Maerin (unchanged).
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(setVoiceOverrideLinked).toHaveBeenCalledTimes(2));
    const names = (
      setVoiceOverrideLinked.mock.calls as unknown as Array<[string, string, { name: string }]>
    ).map((c) => c[2].name);
    expect(names).toContain('qwen-hart-approved');
    expect(names).toContain('qwen-marlow');
    expect(names).not.toContain('qwen-maerin-approved');
  });
});

describe('RebaselineModal — approve while the cast is read-only (plan 291, I1)', () => {
  it('mirrors the route result into the slice without a read-only toast', async () => {
    const store = makeStore(CHARACTERS, VOICES, { readOnly: true });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(screen.getByTestId('rebaseline-approve')).not.toBeDisabled());
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(setVoiceOverrideLinked).toHaveBeenCalledTimes(2));
    const maerin = store.getState().cast.characters.find((c) => c.id === 'maerin')!;
    expect(maerin.overrideTtsVoices?.qwen?.name).toBe('qwen-maerin');
    expect(
      store.getState().notifications.toasts.filter((t) => /Re-analysis running/.test(t.message)),
    ).toEqual([]);
  });
});

describe('RebaselineModal — approve', () => {
  it('writes a series-scoped Qwen override for each included character', async () => {
    const store = makeStore(CHARACTERS, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(screen.getByTestId('rebaseline-approve')).not.toBeDisabled());
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(setVoiceOverrideLinked).toHaveBeenCalledTimes(2));
    // Assert the call shape: the name/alias-aware write is keyed by the rep's
    // HOME book + character id (plan 122 — the server rediscovers the group
    // and unifies voiceId), with the qwen engine + designed voiceId.
    const calls = setVoiceOverrideLinked.mock.calls as unknown as Array<
      [string, string, { engine: string; name: string }]
    >;
    const maerinCall = calls.find((c) => c[2].name === 'qwen-maerin');
    expect(maerinCall).toBeTruthy();
    expect(maerinCall![0]).toBe('book-1'); // home book (anchor = open book)
    expect(maerinCall![1]).toBe('maerin'); // character id
    expect(maerinCall![2]).toEqual({ engine: 'qwen', name: 'qwen-maerin' });
    // The cast slice mirrors the engine + override.
    const maerin = store.getState().cast.characters.find((c) => c.id === 'maerin')!;
    expect(maerin.ttsEngine).toBe('qwen');
    expect(maerin.overrideTtsVoices?.qwen?.name).toBe('qwen-maerin');
    // Success toast fired with the count.
    const toast = store
      .getState()
      .notifications.toasts.find((t) => t.message.includes('Rebaselined 2 characters'));
    expect(toast).toBeTruthy();
  });

  it('untickling a row excludes it from the approve write', async () => {
    const store = makeStore(CHARACTERS, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(screen.getByTestId('rebaseline-include-marlow')).toBeInTheDocument());
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-include-marlow'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(setVoiceOverrideLinked).toHaveBeenCalledTimes(1));
    const calls = setVoiceOverrideLinked.mock.calls as unknown as Array<
      [string, string, { name: string }]
    >;
    expect(calls[0][2].name).toBe('qwen-maerin');
  });
});

describe('RebaselineModal — a design beside an unreadable book (#6601)', () => {
  it('asks the server to move off that book, and keeps the earlier proposal when a Regenerate fails', async () => {
    const store = makeStore(CHARACTERS, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));
    expect(designQwenVoice.mock.calls[0]).toEqual([
      'book-1',
      'maerin',
      expect.objectContaining({ moveOffUnreadable: true }),
    ]);

    designQwenVoice.mockRejectedValueOnce(new Error('The voice engine is busy.'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-regenerate-maerin'));
    });
    const row = screen.getByTestId('rebaseline-proposal-maerin');
    await waitFor(() => expect(within(row).getByRole('alert')).toHaveTextContent('The voice engine is busy.'));
    expect(within(row).getByText('Ready')).toBeInTheDocument();
    expect(screen.getByTestId('rebaseline-include-maerin')).toBeChecked();
    expect(store.getState().rebaseline.proposals.maerin.proposedVoiceId).toBe('qwen-maerin');
  });
});

describe('RebaselineModal — per-character failure', () => {
  it('marks a failed row and still proposes + approves the others', async () => {
    designQwenVoice.mockImplementation(async (_bookId: string, characterId: string) => {
      if (characterId === 'marlow') throw new Error('sidecar down');
      return { voiceId: `qwen-${characterId}`, previewUrl: `blob:${characterId}` };
    });
    const store = makeStore(CHARACTERS, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => {
      expect(store.getState().rebaseline.proposals.marlow.status).toBe('failed');
      expect(store.getState().rebaseline.proposals.maerin.status).toBe('ready');
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    // Only the surviving row is written.
    await waitFor(() => expect(setVoiceOverrideLinked).toHaveBeenCalledTimes(1));
    const calls = setVoiceOverrideLinked.mock.calls as unknown as Array<
      [string, string, { name: string }]
    >;
    expect(calls[0][2].name).toBe('qwen-maerin');
  });
});

describe('RebaselineModal — approve honours a server refusal (fs-38 wave3c task4 CRITICAL-1)', () => {
  it('does not launder a cloned slot into redux when the linked write is refused (207)', async () => {
    /* Clara's slot says designed, but its voice is a CONSENTED CLONE of My
       voices, which only the server can tell. Her active engine in this book is
       coqui — the "approved Qwen voice exists but wrong engine" reuse branch
       (runPropose) proposes reusing that exact voiceId with NO re-design. A slot
       that says cloned is never proposed (the next test). The server refuses the linked write per-book
       (207, `failed` non-empty, no throw — `res.ok` is true for 207) because
       writing it would replace a cloned slot. Pre-fix, runApprove ignored
       `failed` and applied the optimistic update anyway, stripping
       libraryUuid/provenance and flipping ttsEngine to qwen — laundering a
       real person's voice into an anonymous stock one, in redux (which the
       persistence middleware then debounce-writes to cast.json). */
    const cloned = {
      ...char('clara', 'Clara', 90),
      ttsEngine: 'coqui',
      overrideTtsVoices: {
        qwen: { name: 'clone-voice-original', libraryUuid: 'lib-uuid-1', provenance: 'designed' },
      },
    } as Character;
    const cast = [char('narrator', 'Narrator', 500), cloned];
    const voices = [voice('voice-clara', 'clara')];
    setVoiceOverrideLinked.mockImplementation(async (bookId: string, characterId: string) => {
      if (characterId === 'clara') {
        return {
          canonicalVoiceId: 'clara',
          updated: [],
          failed: [
            {
              bookId,
              bookTitle: 'Book One',
              error:
                'Character "Clara" has a consented cloned voice — series rebaseline refuses to remove or replace it. Reassign the character directly instead.',
            },
          ],
        };
      }
      return { canonicalVoiceId: `v_${characterId}`, updated: [], failed: [] };
    });
    const store = makeStore(cast, voices);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    // Ensure Clara is selected regardless of the principal-cast threshold math.
    if (!store.getState().rebaseline.selectedCharacterIds.includes('clara')) {
      fireEvent.click(screen.getByLabelText('Rebaseline Clara'));
    }
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    // Reuse branch: no fresh design for the already-approved cloned voice.
    await waitFor(() => expect(store.getState().rebaseline.proposals.clara.status).toBe('ready'));
    expect(store.getState().rebaseline.proposals.clara.proposedVoiceId).toBe('clone-voice-original');
    expect(designQwenVoice).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(setVoiceOverrideLinked).toHaveBeenCalledWith('book-1', 'clara', {
      engine: 'qwen',
      name: 'clone-voice-original',
    }));

    // THE FIX: the refusal must be honoured — the row reads failed, not applied.
    await waitFor(() => expect(store.getState().rebaseline.proposals.clara.status).toBe('failed'));

    // THE BUG THIS GUARDS: the cloned slot must reach redux UNCHANGED — no
    // laundered {name} replacement, no engine flip.
    const clara = store.getState().cast.characters.find((c) => c.id === 'clara')!;
    expect(clara.overrideTtsVoices?.qwen).toEqual({
      name: 'clone-voice-original',
      libraryUuid: 'lib-uuid-1',
      provenance: 'designed',
    });
    expect(clara.ttsEngine).toBe('coqui');
    expect(store.getState().notifications.toasts.map((t) => t.message)).toContain(
      'Kept consented cloned voices unchanged in: Book One.',
    );
  });

  it('a failed entry typed reason clone_protected gets the clone toast whatever its error text says', async () => {
    const cast = [char('narrator', 'Narrator', 500), char('clara', 'Clara', 90)];
    setVoiceOverrideLinked.mockImplementation(async (bookId: string, characterId: string) => ({
      canonicalVoiceId: `v_${characterId}`,
      updated: [],
      failed:
        characterId === 'clara'
          ? [{ bookId, bookTitle: 'Book One', error: 'Refused: protected voice.', reason: 'clone_protected' as const }]
          : [],
    }));
    const store = makeStore(cast, [voice('voice-clara', 'clara')]);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    if (!store.getState().rebaseline.selectedCharacterIds.includes('clara')) {
      fireEvent.click(screen.getByLabelText('Rebaseline Clara'));
    }
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.proposals.clara.status).toBe('ready'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(store.getState().rebaseline.proposals.clara.status).toBe('failed'));
    expect(store.getState().notifications.toasts.map((t) => t.message)).toContain(
      'Kept consented cloned voices unchanged in: Book One.',
    );
  });
  /* PR #4109 review pass 3: a 207 `failed` entry is not always a clone refusal (the name guard,
     lock contention, a missing cast), and the toast must not claim one that never happened. */
  it('a refusal that is not a clone refusal is not reported as a kept clone', async () => {
    const cast = [char('narrator', 'Narrator', 500), char('clara', 'Clara', 90)];
    setVoiceOverrideLinked.mockImplementation(async (bookId: string, characterId: string) => ({
      canonicalVoiceId: `v_${characterId}`,
      updated: [],
      failed:
        characterId === 'clara'
          ? [
              {
                bookId,
                bookTitle: 'Book One',
                error: `"Clara" was not changed: the chosen voice cannot be used for this character here. Design a voice for the character and try once more.`,
              },
            ]
          : [],
    }));
    const store = makeStore(cast, [voice('voice-clara', 'clara')]);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    if (!store.getState().rebaseline.selectedCharacterIds.includes('clara')) {
      fireEvent.click(screen.getByLabelText('Rebaseline Clara'));
    }
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.proposals.clara.status).toBe('ready'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(store.getState().rebaseline.proposals.clara.status).toBe('failed'));
    const messages = store.getState().notifications.toasts.map((t) => t.message);
    expect(messages.some((m) => /cloned/.test(m))).toBe(false);
    expect(messages).toContain("Couldn't update the voice in: Book One.");
  });
});

describe('RebaselineModal — sample-cache scope across books (bug #1411 follow-up)', () => {
  it("designs and auditions a sibling's voiceId-less character under ITS OWN book, not the anchor's", async () => {
    /* Wren is introduced in book-2 (sourceBookId), has NO voiceId, and doesn't
       collapse into any book-1 row (distinct id, no name/alias match) — this
       modal explicitly supports designing/auditioning such a sibling from the
       anchor's own Rebaseline pass. The design call goes to Wren's OWN book
       ('book-2'): book-1 has no such character and would answer 404 (#6604). The
       sample-cache scope is namespaced by the same book, or an unrelated book-1
       character sharing Wren's bare id would collide with her cached audition. */
    getSeriesCast.mockResolvedValue({
      characters: [
        { ...char('wren', 'Wren', 10), voiceId: undefined, sourceBookId: 'book-2' } as Character,
      ],
    });
    const store = makeStore(CHARACTERS, VOICES, { openBookId: 'book-1' });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    // Ten lines is below the principal-cast threshold — select her explicitly.
    fireEvent.click(screen.getByLabelText('Rebaseline Wren'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(screen.getByTestId('rebaseline-proposal-wren')).toBeInTheDocument());

    expect(designQwenVoice).toHaveBeenCalledWith(
      'book-2',
      'wren',
      expect.objectContaining({ sampleVoiceId: 'char-book-2__wren' }),
    );

    fireEvent.click(screen.getByTestId('rebaseline-play-current-wren'));
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalled());
    const lastCall = vi.mocked(playSampleWithAutoLoad).mock.calls.at(-1)![0];
    expect(lastCall.args.voiceId).toBe('char-book-2__wren');
  });
});

describe('RebaselineModal — audition resolves the character\'s own engine (#1839 review fix)', () => {
  it("auditions the CURRENT voice in the character's own overridden engine, not the session default", async () => {
    /* The ui slice's default session key (DEFAULT_TTS_MODEL) is kokoro-v1.
       Faye is overridden to coqui in THIS book, so playCurrent must resolve
       her audition to coqui-xtts-v2 — mirroring cast.tsx / profile-drawer.tsx
       — not the raw session key. Pre-fix, playCurrent passed ttsModelKey
       straight through and this would resolve to 'kokoro-v1'. */
    const overriddenChar = { ...char('faye', 'Faye', 5), ttsEngine: 'coqui' } as Character;
    const store = makeStore([...CHARACTERS, overriddenChar], VOICES, { openBookId: 'book-1' });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    // Five lines is below the principal-cast threshold — select her explicitly.
    fireEvent.click(screen.getByLabelText('Rebaseline Faye'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(screen.getByTestId('rebaseline-proposal-faye')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('rebaseline-play-current-faye'));
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalled());
    const lastCall = vi.mocked(playSampleWithAutoLoad).mock.calls.at(-1)![0];
    expect(lastCall.args.modelKey).toBe('coqui-xtts-v2');
  });
});

describe('RebaselineModal — design guard (#3084 W4)', () => {
  const TITLE = 'Pause audio generation to design voices?';

  it('Propose on a same-card endpoint persona engine with a render streaming asks once, before any design starts; Confirm halts then runs the batch', async () => {
    const store = makeStore(CHARACTERS, VOICES);
    seedSameCardPersona(store);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    fireEvent.click(screen.getByTestId('rebaseline-propose'));

    expect(screen.getByText(TITLE)).toBeInTheDocument();
    expect(store.getState().rebaseline.status).toBe('setup');
    expect(designQwenVoice).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Pause and design' }));
    expect(haltActiveGeneration).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(designQwenVoice).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
  });

  it('Propose where every selected character already has a persona generates none, so it designs at once with no prompt', async () => {
    const withPersonas = [
      char('narrator', 'Narrator', 500),
      { ...char('maerin', 'Maerin', 80), voiceStyle: 'a hand-tuned persona' } as Character,
      { ...char('marlow', 'Marlow', 60), voiceStyle: 'another persona' } as Character,
      char('bystander', 'Bystander', 1),
    ];
    const store = makeStore(withPersonas, VOICES);
    seedSameCardPersona(store);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    expect(haltActiveGeneration).not.toHaveBeenCalled();
    await waitFor(() => expect(designQwenVoice).toHaveBeenCalledTimes(2));
    expect(generateVoiceStyle).not.toHaveBeenCalled();
  });

  it('Propose with one selected character missing a persona still asks', async () => {
    const onePersonaMissing = [
      char('narrator', 'Narrator', 500),
      { ...char('maerin', 'Maerin', 80), voiceStyle: 'a hand-tuned persona' } as Character,
      char('marlow', 'Marlow', 60),
      char('bystander', 'Bystander', 1),
    ];
    const store = makeStore(onePersonaMissing, VOICES);
    seedSameCardPersona(store);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    fireEvent.click(screen.getByTestId('rebaseline-propose'));
    expect(screen.getByText(TITLE)).toBeInTheDocument();
    expect(designQwenVoice).not.toHaveBeenCalled();
  });

  it('Wait leaves the modal in setup and designs nothing', async () => {
    const store = makeStore(CHARACTERS, VOICES);
    seedSameCardPersona(store);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    fireEvent.click(screen.getByTestId('rebaseline-propose'));
    /* The DESIGN dialog must be the one asking: with design mode off the guard falls back to the analysis
       dialog (also has a Wait button), and a Wait that only checks "nothing started" passes either way. */
    expect(screen.getByText(TITLE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Wait' }));
    expect(screen.queryByText(TITLE)).not.toBeInTheDocument();
    expect(store.getState().rebaseline.status).toBe('setup');
    expect(designQwenVoice).not.toHaveBeenCalled();
    expect(haltActiveGeneration).not.toHaveBeenCalled();
  });
});

describe('RebaselineModal — the target-cast read is bounded and aborted (#3967)', () => {
  /* never settles on its own; rejects like fetch does when its signal aborts */
  const hung = (signal?: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('(a) timeout: a read that never answers is aborted after 15 s and the error shows', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    getBookState.mockImplementation(async (_id: string, signal?: AbortSignal) => hung(signal));
    const store = makeStore(CHARACTERS, VOICES, { openBookId: 'book-1' });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-2" />
      </Provider>,
    );
    await waitFor(() => expect(getBookState).toHaveBeenCalled());
    const signal = getBookState.mock.calls[0][1] as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
    await advance(15_500);
    expect(signal.aborted).toBe(true);
    expect(screen.getByText(/Could not load that series/)).toBeInTheDocument();
    err.mockRestore();
  });

  it('(b) unmount before 15 s aborts the read and logs nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    getBookState.mockImplementation(async (_id: string, signal?: AbortSignal) => hung(signal));
    const store = makeStore(CHARACTERS, VOICES, { openBookId: 'book-1' });
    const view = render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-2" />
      </Provider>,
    );
    await waitFor(() => expect(getBookState).toHaveBeenCalled());
    const signal = getBookState.mock.calls[0][1] as AbortSignal;
    await advance(5_000);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
    view.unmount();
    await advance(20_000);
    expect(signal.aborted).toBe(true);
    expect(err).not.toHaveBeenCalled();
    err.mockRestore();
  });
});

describe('RebaselineModal — current voice of a preset row (#6259)', () => {
  it("names the row's voice, not the card's", async () => {
    const pinned = CHARACTERS.map((c) =>
      c.id === 'maerin'
        ? { ...c, overrideTtsVoices: { kokoro: { name: 'bf_emma' } } }
        : c,
    );
    const store = makeStore(pinned, VOICES);
    store.dispatch(uiSlice.actions.setTtsModelKey('kokoro-v1'));
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    const row = await screen.findByTestId('rebaseline-proposal-maerin');
    expect(row).toHaveTextContent('bf_emma');
    expect(row).not.toHaveTextContent('af_heart');

    vi.mocked(playSampleWithAutoLoad).mockClear();
    fireEvent.click(screen.getByTestId('rebaseline-play-current-maerin'));
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalled());
    const { voice } = vi.mocked(playSampleWithAutoLoad).mock.calls.at(-1)![0].args;
    expect(voice.overrideTtsVoices).toEqual({ kokoro: { name: 'bf_emma' } });
  });

  it('reads and plays the Qwen design of a row on a Kokoro project', async () => {
    const design = {
      ttsEngine: 'qwen' as const,
      voiceUuid: 'u-row',
      overrideTtsVoices: { qwen: { name: 'qwen-u-row' } },
    };
    const designed = CHARACTERS.map((c) => (c.id === 'maerin' ? { ...c, ...design } : c));
    const store = makeStore(designed, VOICES);
    store.dispatch(uiSlice.actions.setTtsModelKey('kokoro-v1'));
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    const row = await screen.findByTestId('rebaseline-proposal-maerin');
    expect(row).toHaveTextContent('qwen-u-row');

    vi.mocked(playSampleWithAutoLoad).mockClear();
    fireEvent.click(screen.getByTestId('rebaseline-play-current-maerin'));
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalled());
    const { modelKey, voice } = vi.mocked(playSampleWithAutoLoad).mock.calls.at(-1)![0].args;
    expect(modelKey).toMatch(/^qwen/);
    expect(voice).toMatchObject({
      voiceUuid: 'u-row',
      overrideTtsVoices: design.overrideTtsVoices,
    });
  });
});

describe('RebaselineModal - a row linked to an earlier book, with a voice of its own (#6283)', () => {
  const link = {
    matchedFrom: { bookId: 'book-0', characterId: 'old', bookTitle: 'Book Zero', confidence: 1 },
    matchFactors: [],
    voiceState: 'reused',
  };

  const approve = async (store: ReturnType<typeof makeStore>) => {
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-2" />
      </Provider>,
    );
    await waitFor(() => expect(screen.getByTestId('rebaseline-propose')).not.toBeDisabled());
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(screen.getByTestId('rebaseline-approve')).not.toBeDisabled());
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).not.toBe('approving'));
    await waitFor(() => expect(setVoiceOverrideLinked).toHaveBeenCalled());
  };

  /* The server keeps the link of such a row (voice-override-linked.ts), as main does. */
  it.each([
    ['its own-voice mark', { ownVoiceId: 'marlow' }],
    ['the shared-voice mark', { sharedVoiceId: 'marlow' }],
  ])('keeps the link of a mirrored row with %s', async (_what, mark) => {
    setVoiceOverrideLinked.mockImplementation(async (_b: string, characterId: string) => ({
      canonicalVoiceId: characterId,
      updated:
        characterId === 'marlow'
          ? ['marlow', 'marlow-two'].map((id) => ({
              bookId: 'book-1',
              bookTitle: 'Book One',
              characterId: id,
            }))
          : [],
      failed: [],
    }));
    const store = makeStore(
      [
        char('narrator', 'Narrator', 400),
        char('marlow', 'Marlow', 60),
        { ...char('marlow-two', 'Marlow Two', 5), voiceId: 'marlow', ...mark, ...link } as Character,
      ],
      VOICES,
      { openBookId: null, loadedBookId: 'book-1' },
    );
    getBookState.mockResolvedValue({
      cast: { characters: [char('narrator', 'Narrator', 400), char('marlow', 'Marlow', 90)] },
    });
    await approve(store);
    const second = store.getState().cast.characters.find((c) => c.id === 'marlow-two')!;
    expect(second).toMatchObject({ ...link, voiceId: 'marlow', sharedVoiceId: 'marlow' });
    expect(second.ownVoiceId).toBeUndefined();
  });
});

describe('RebaselineModal — a book of the series cannot be read (#6601)', () => {
  const ONE =
    'Castwright can\'t read "Book Three", so its characters aren\'t listed and its voices won\'t change. Close other programs that may be using its files, then open this window again. If it still can\'t be read and the library shows it as damaged, restore a snapshot of it there; otherwise re-parse that book. If that doesn\'t work, import a full backup (.zip) of it, or its manuscript, and delete the damaged book. Then re-voice the series once more.';
  const MORE =
    "Castwright can't read these books, so their characters aren't listed and their voices won't change: Book Three, Book Four. Close other programs that may be using their files, then open this window again. If they still can't be read, restore a snapshot of each one the library shows as damaged, and re-parse the others. If that doesn't work, import a full backup (.zip) of each, or its manuscript, and delete the damaged books. Then re-voice the series once more.";
  const FAILED =
    "The other books of this series could not be loaded, so only this book's characters are listed. A voice you approve is still used in the other books, but a designed voice does not reach a book of another language. Close this window and open it again to try once more.";

  /* clearAllMocks keeps queued one-time answers, so a failing test would hand its own to the next. */
  beforeEach(() => {
    getSeriesCast.mockReset();
    getSeriesCast.mockResolvedValue({ characters: [] });
  });

  const modal = (store: ReturnType<typeof makeStore>, bookId: string) => (
    <Provider store={store}>
      <RebaselineModalContainer bookId={bookId} />
    </Provider>
  );

  it.each([
    ['one book', ['Book Three'], ONE],
    ['two books', ['Book Three', 'Book Four'], MORE],
  ])('names %s above the list in the first step, and Propose still works', async (_n, titles, text) => {
    getSeriesCast.mockResolvedValue({ characters: [], unreadableBooks: titles });
    render(modal(makeStore(CHARACTERS, VOICES), 'book-1'));
    await waitForReady();
    const notice = screen.getByTestId('rebaseline-notice');
    expect(notice.textContent).toBe(text);
    expect(notice).toHaveAttribute('role', 'status');
    const list = screen.getByTestId('rebaseline-row-maerin').closest('ul')!;
    expect(notice.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByTestId('rebaseline-propose'));
    expect(await screen.findByTestId('rebaseline-proposal-maerin')).toBeInTheDocument();
    expect(screen.queryByTestId('rebaseline-notice')).not.toBeInTheDocument();
  });

  it.each([
    ['no unreadableBooks in the answer', { characters: [] as Character[] }],
    ['an empty list', { characters: [] as Character[], unreadableBooks: [] as string[] }],
  ])('shows no notice with %s', async (_n, answer) => {
    getSeriesCast.mockResolvedValue(answer);
    render(modal(makeStore(CHARACTERS, VOICES), 'book-1'));
    await waitForReady();
    expect(screen.queryByTestId('rebaseline-notice')).not.toBeInTheDocument();
  });

  it("says the other books could not be loaded, and still lists the open book's characters", async () => {
    getSeriesCast.mockRejectedValue(new Error('scan blew up'));
    render(modal(makeStore(CHARACTERS, VOICES), 'book-1'));
    await waitForReady();
    expect(screen.getByTestId('rebaseline-notice').textContent).toBe(FAILED);
    expect(screen.getByLabelText('Rebaseline Maerin')).toBeInTheDocument();
    expect(screen.getByLabelText('Rebaseline Marlow')).toBeInTheDocument();
  });

  it.each([
    [
      'the first named a book and the second fails',
      () => getSeriesCast.mockResolvedValueOnce({ characters: [], unreadableBooks: ['Book Three'] }),
      () => getSeriesCast.mockRejectedValueOnce(new Error('scan blew up')),
      FAILED,
    ],
    [
      'the first failed and the second succeeds',
      () => getSeriesCast.mockRejectedValueOnce(new Error('scan blew up')),
      () => getSeriesCast.mockResolvedValueOnce({ characters: [] }),
      null,
    ],
  ])('drops the earlier notice for another book: %s', async (_n, first, second, expected) => {
    first();
    second();
    const store = makeStore(CHARACTERS, VOICES);
    const view = render(modal(store, 'book-1'));
    expect(await screen.findByTestId('rebaseline-notice')).toBeInTheDocument();
    view.rerender(modal(store, 'book-2'));
    await waitFor(() => expect(getSeriesCast).toHaveBeenCalledWith('book-2'));
    await waitFor(() => expect(screen.queryByTestId('rebaseline-loading')).not.toBeInTheDocument());
    if (expected === null) expect(screen.queryByTestId('rebaseline-notice')).not.toBeInTheDocument();
    else expect(screen.getByTestId('rebaseline-notice').textContent).toBe(expected);
  });

  it.each(['answers', 'fails'])(
    'ignores the first book when its request %s late',
    async (how) => {
      let settle!: () => void;
      getSeriesCast.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            settle = () =>
              how === 'answers'
                ? resolve({ characters: [], unreadableBooks: ['Book Three'] })
                : reject(new Error('scan blew up'));
          }),
      );
      const store = makeStore(CHARACTERS, VOICES);
      const view = render(modal(store, 'book-1'));
      view.rerender(modal(store, 'book-2'));
      await waitFor(() => expect(screen.queryByTestId('rebaseline-loading')).not.toBeInTheDocument());
      await act(async () => settle());
      expect(screen.queryByTestId('rebaseline-notice')).not.toBeInTheDocument();
    },
  );
});

describe('RebaselineModal — a failed request and an unreadable book at Approve (#6601)', () => {
  type Answer = Awaited<ReturnType<typeof setVoiceOverrideLinked>>;
  const answer = (characterId: string, unreadableBooks?: string[]): Answer => ({
    canonicalVoiceId: `v_${characterId}`,
    updated: [],
    failed: [],
    ...(unreadableBooks ? { unreadableBooks } : {}),
  });
  const messages = (store: ReturnType<typeof makeStore>) =>
    store.getState().notifications.toasts.map((t) => t.message);

  async function proposeAll(store: ReturnType<typeof makeStore>) {
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => {
      expect(store.getState().rebaseline.proposals.maerin.status).toBe('ready');
      expect(store.getState().rebaseline.proposals.marlow.status).toBe('ready');
    });
  }

  async function approve() {
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
  }

  async function renderAndApprove() {
    const store = makeStore(CHARACTERS, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await proposeAll(store);
    await approve();
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('done'));
    return store;
  }

  it('marks the row of a rejected request with its sentence, changes the other and names only the first', async () => {
    setVoiceOverrideLinked.mockImplementation(async (_b: string, characterId: string) => {
      if (characterId === 'maerin') throw new Error('The cast file is damaged.');
      return answer(characterId);
    });
    const store = await renderAndApprove();
    const { proposals, appliedCount } = store.getState().rebaseline;
    expect(proposals.maerin.status).toBe('failed');
    expect(screen.getByTestId('rebaseline-proposal-maerin')).toHaveTextContent('The cast file is damaged.');
    expect(proposals.marlow.status).toBe('applied');
    expect(appliedCount).toBe(1);
    expect(messages(store)).toContain("Couldn't change the voice of: Maerin.");
  });

  it('names every character when all requests reject', async () => {
    setVoiceOverrideLinked.mockImplementation(async () => {
      throw new Error('The voice could not be saved (500).');
    });
    const store = await renderAndApprove();
    expect(messages(store)).toContain('No characters were rebaselined.');
    expect(messages(store)).toContain("Couldn't change the voice of: Maerin, Marlow.");
  });

  it('gives a rejection without a message a sentence of its own', async () => {
    setVoiceOverrideLinked.mockImplementation(async () => {
      throw new Error('');
    });
    const store = await renderAndApprove();
    expect(store.getState().rebaseline.proposals.maerin.error).toBe('The voice could not be saved.');
  });

  it.each([
    [['Book Three'], "Couldn't read: Book Three. Its voices were not changed."],
    [['Book Three', 'Book Four'], "Couldn't read: Book Three, Book Four. Their voices were not changed."],
  ])('names the unreadable books %j once across the answers', async (titles, sentence) => {
    setVoiceOverrideLinked.mockImplementation(async (_b: string, characterId: string) =>
      answer(characterId, titles),
    );
    const store = await renderAndApprove();
    expect(messages(store).filter((m) => m.startsWith("Couldn't read"))).toEqual([sentence]);
  });

  it('says nothing about unreadable books when the answers have no such field', async () => {
    const store = await renderAndApprove();
    expect(messages(store).some((m) => m.startsWith("Couldn't read"))).toBe(false);
  });

  it('does not mark a row of the next run when a request of a closed window rejects', async () => {
    let reject: (e: Error) => void = () => undefined;
    setVoiceOverrideLinked.mockImplementationOnce(
      () => new Promise<Answer>((_resolve, rej) => (reject = rej)),
    );
    const store = makeStore(CHARACTERS, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await proposeAll(store);
    await approve();
    act(() => {
      store.dispatch(uiSlice.actions.closeRebaselineModal());
      store.dispatch(rebaselineSlice.actions.reset());
    });
    act(() => {
      store.dispatch(uiSlice.actions.openRebaselineModal({ bookId: 'book-1' }));
    });
    await proposeAll(store);
    await act(async () => {
      reject(new Error('Too late.'));
    });
    await waitFor(() =>
      expect(messages(store)).toContain("Couldn't change the voice of: Maerin."),
    );
    expect(store.getState().rebaseline.proposals.maerin.status).toBe('ready');
  });

  /* Closes the window and opens it again on the same book: the next run. */
  function reopen(store: ReturnType<typeof makeStore>) {
    act(() => {
      store.dispatch(uiSlice.actions.closeRebaselineModal());
      store.dispatch(rebaselineSlice.actions.reset());
    });
    act(() => {
      store.dispatch(uiSlice.actions.openRebaselineModal({ bookId: 'book-1' }));
    });
  }

  const window1 = (store: ReturnType<typeof makeStore>) => (
    <Provider store={store}>
      <RebaselineModalContainer bookId="book-1" />
    </Provider>
  );

  it.each<[string, Answer]>([
    ['saves the voice', answer('maerin')],
    [
      'refuses the home book',
      { ...answer('maerin'), failed: [{ bookId: 'book-1', bookTitle: 'Book One', error: 'Kept.' }] },
    ],
  ])('leaves the next run alone when a late answer of a closed window %s', async (_n, late) => {
    let resolve: (a: Answer) => void = () => undefined;
    setVoiceOverrideLinked.mockImplementationOnce(
      () => new Promise<Answer>((res) => (resolve = res)),
    );
    const store = makeStore(CHARACTERS, VOICES);
    render(window1(store));
    await proposeAll(store);
    await approve();
    reopen(store);
    await proposeAll(store);
    await act(async () => resolve(late));
    /* The old run still reports what the server did. */
    await waitFor(() =>
      expect(messages(store).some((m) => m.includes('rebaselined') || m.startsWith('Rebaselined'))).toBe(true),
    );
    const { proposals, status, appliedCount } = store.getState().rebaseline;
    expect(proposals.maerin.status).toBe('ready');
    expect(proposals.marlow.status).toBe('ready');
    expect(status).toBe('proposed');
    expect(appliedCount).toBe(0);
    expect(screen.getByTestId('rebaseline-approve')).toBeEnabled();
  });

  it('leaves the next run alone when a late design of a closed window lands', async () => {
    type Design = Awaited<ReturnType<typeof designQwenVoice>>;
    const held: Array<(d: Design) => void> = [];
    designQwenVoice.mockImplementation(() => new Promise<Design>((res) => held.push(res)));
    const stale: Design = { voiceId: 'qwen-stale', previewUrl: 'blob:stale' };
    const store = makeStore(CHARACTERS, VOICES);
    render(window1(store));
    const propose = async () => {
      await waitForReady();
      await act(async () => {
        fireEvent.click(screen.getByTestId('rebaseline-propose'));
      });
    };
    await propose();
    reopen(store);
    await propose();
    expect(held).toHaveLength(2);

    await act(async () => held[0](stale)); // the old run's first design lands
    expect(store.getState().rebaseline.proposals.maerin.status).toBe('designing');
    expect(store.getState().rebaseline.proposals.marlow.status).toBe('pending');
    await act(async () => held[2](stale)); // and its second, which ends the old run
    expect(store.getState().rebaseline.proposals.marlow.status).toBe('pending');
    expect(store.getState().rebaseline.status).toBe('proposing');
  });
});

/* #6604 — re-voicing works from a book where the character has no voice. */
describe('RebaselineModal — a book of the series has no voice for the character', () => {
  const wren = (over: Partial<Character> = {}): Character => ({
    ...char('wren', 'Wren', 90),
    ...over,
  });
  const designed = (name: string): Partial<Character> => ({
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name } },
  });
  const inBook = (bookId: string, over: Partial<Character> = {}): Character =>
    wren({ id: 'wren-sparrow', sourceBookId: bookId, ...over });
  const NARRATOR = char('narrator', 'Narrator', 500);

  const propose = async (opened: Character, siblings: Character[]) => {
    getSeriesCast.mockResolvedValue({ characters: siblings });
    const store = makeStore([NARRATOR, opened], VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));
    return within(screen.getByTestId('rebaseline-proposal-wren'));
  };
  const approve = async () => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
  };
  const FILL_IN = 'Not every book has this voice yet. Approve to use it in all of them.';

  it('1: offers another book\'s voice to the opened book that has none', async () => {
    const row = await propose(wren(), [inBook('book-2', designed('qwen-wren-two'))]);
    expect(row.getByText('Ready')).toBeInTheDocument();
    expect(row.getByTestId('rebaseline-fill-in-wren')).toHaveTextContent(FILL_IN);
    expect(row.getByTestId('rebaseline-include-wren')).toBeChecked();
    expect(designQwenVoice).not.toHaveBeenCalled();
    await approve();
    expect(setVoiceOverrideLinked).toHaveBeenCalledTimes(1);
    expect(setVoiceOverrideLinked).toHaveBeenCalledWith('book-1', 'wren', {
      engine: 'qwen',
      name: 'qwen-wren-two',
    });
  });

  it('2: offers the opened book\'s voice to another book that has none', async () => {
    const row = await propose(wren(designed('qwen-wren-one')), [inBook('book-2')]);
    expect(row.getByText('Ready')).toBeInTheDocument();
    expect(row.getByTestId('rebaseline-fill-in-wren')).toHaveTextContent(FILL_IN);
    expect(designQwenVoice).not.toHaveBeenCalled();
    await approve();
    expect(setVoiceOverrideLinked).toHaveBeenCalledTimes(1);
    expect(setVoiceOverrideLinked).toHaveBeenCalledWith('book-1', 'wren', {
      engine: 'qwen',
      name: 'qwen-wren-one',
    });
  });

  it('3: keeps the voice every book already has', async () => {
    const row = await propose(wren(designed('qwen-wren')), [
      inBook('book-2', designed('qwen-wren')),
    ]);
    expect(row.getByText('Already on Qwen — kept')).toBeInTheDocument();
    expect(row.queryByTestId('rebaseline-fill-in-wren')).not.toBeInTheDocument();
    expect(screen.getByTestId('rebaseline-approve')).toBeDisabled();
    expect(setVoiceOverrideLinked).not.toHaveBeenCalled();
  });

  it('4: offers the first of two different voices unticked', async () => {
    const row = await propose(wren(), [
      inBook('book-2', designed('qwen-wren-two')),
      inBook('book-3', designed('qwen-wren-three')),
    ]);
    expect(row.getByText('Ready')).toBeInTheDocument();
    expect(row.getByTestId('rebaseline-differs-wren')).toHaveTextContent(
      'The books have different voices for this character, and this book has none. Approve to use this one in all of them.',
    );
    expect(row.queryByTestId('rebaseline-fill-in-wren')).not.toBeInTheDocument();
    expect(row.getByTestId('rebaseline-include-wren')).not.toBeChecked();
    expect(screen.getByTestId('rebaseline-approve')).toBeDisabled();
    expect(setVoiceOverrideLinked).not.toHaveBeenCalled();
    fireEvent.click(row.getByTestId('rebaseline-include-wren'));
    await approve();
    expect(setVoiceOverrideLinked).toHaveBeenCalledTimes(1);
    expect(setVoiceOverrideLinked).toHaveBeenCalledWith('book-1', 'wren', {
      engine: 'qwen',
      name: 'qwen-wren-two',
    });
  });

  it('5: does not offer a cloned voice', async () => {
    const row = await propose(wren(), [
      inBook('book-2', {
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-clone', provenance: 'cloned' } },
      }),
    ]);
    expect(row.queryByTestId('rebaseline-fill-in-wren')).not.toBeInTheDocument();
    expect(screen.getByTestId('rebaseline-approve')).toBeDisabled();
    expect(setVoiceOverrideLinked).not.toHaveBeenCalled();
  });

  const clone = (name: string, engine: Character['ttsEngine'] = 'qwen'): Partial<Character> => ({
    ttsEngine: engine,
    overrideTtsVoices: { qwen: { name, provenance: 'cloned' } },
  });

  it('offers the designed voice unticked, never the clone ahead of it', async () => {
    const row = await propose(wren(), [
      inBook('book-2', clone('qwen-clone')),
      inBook('book-3', designed('qwen-wren-three')),
    ]);
    expect(row.getByTestId('rebaseline-differs-wren')).toBeInTheDocument();
    expect(row.getByTestId('rebaseline-include-wren')).not.toBeChecked();
    expect(row.queryByText('qwen-clone')).not.toBeInTheDocument();
    fireEvent.click(row.getByTestId('rebaseline-include-wren'));
    await approve();
    expect(setVoiceOverrideLinked).toHaveBeenCalledTimes(1);
    expect(setVoiceOverrideLinked).toHaveBeenCalledWith('book-1', 'wren', {
      engine: 'qwen',
      name: 'qwen-wren-three',
    });
  });

  it.each(['qwen', 'kokoro'] as const)(
    'offers neither of two cloned voices when the other books are on %s',
    async (engine) => {
      const row = await propose(wren(), [
        inBook('book-2', clone('qwen-clone-two', engine)),
        inBook('book-3', clone('qwen-clone-three', engine)),
      ]);
      expect(row.queryByText('Ready')).not.toBeInTheDocument();
      expect(row.queryByTestId('rebaseline-differs-wren')).not.toBeInTheDocument();
      expect(screen.getByTestId('rebaseline-approve')).toBeDisabled();
      await approve();
      expect(setVoiceOverrideLinked).not.toHaveBeenCalled();
    },
  );

  /* A character who is only in Book Two, designed from a window opened on Book One. */
  const designSibling = async (loadedBookId: string, answersCastVoices = false) => {
    getBookState.mockResolvedValue({ cast: { characters: [NARRATOR] } });
    getSeriesCast.mockResolvedValue({
      characters: [wren({ sourceBookId: 'book-2' })],
    });
    designQwenVoice.mockImplementation(async (_bookId: string, characterId: string) => ({
      voiceId: `qwen-${characterId}`,
      previewUrl: `blob:${characterId}`,
      castVoices: answersCastVoices
        ? [{ id: 'wren', voiceUuid: 'new-uuid', voiceStyle: 'persona for wren' }]
        : undefined,
    }));
    const store = makeStore([NARRATOR, wren()], VOICES, { openBookId: loadedBookId });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));
    return store.getState().cast.characters.find((c) => c.id === 'wren')!;
  };

  it('6: designs a character who is only in Book Two in Book Two', async () => {
    await designSibling('book-3');
    expect(generateVoiceStyle).toHaveBeenCalledWith('book-2', 'wren');
    expect(designQwenVoice).toHaveBeenCalledWith('book-2', 'wren', expect.anything());
    expect(refreshEmotionVariants).toHaveBeenCalledWith('book-2', 'wren');
  });

  it('7: mirrors the generated persona into the loaded cast when Book Two is loaded', async () => {
    const row = await designSibling('book-2');
    expect(row.voiceStyle).toBe('persona for wren');
  });

  it('7: takes the voices of the design answer when Book Two is loaded', async () => {
    const row = await designSibling('book-2', true);
    expect(row.voiceUuid).toBe('new-uuid');
  });

  it('7: leaves the loaded cast alone when another book is loaded', async () => {
    const row = await designSibling('book-3', true);
    expect(row.voiceStyle).toBeUndefined();
    expect(row.voiceUuid).toBeUndefined();
  });
});

/* #6604 — two characters with one id, kept apart by "Don't reuse", are two rows. */
describe('RebaselineModal — same-id characters kept apart', () => {
  const NARRATOR = char('narrator', 'Narrator', 500);
  const wrenOne: Character = { ...char('wren', 'Wren', 90), voiceStyle: 'persona one' };
  const wrenTwo: Character = {
    ...char('wren', 'Wren', 30),
    voiceStyle: 'persona two',
    sourceBookId: 'book-2',
    sourceBookTitle: 'Book Two',
    declinedVoiceFrom: ['book-1'],
  };
  const KEY_TWO = 'book-2::wren';

  beforeEach(() => {
    getSeriesCast.mockResolvedValue({ characters: [wrenTwo] });
    designQwenVoice.mockImplementation(async (bookId: string, characterId: string) => ({
      voiceId: `qwen-${bookId}-${characterId}`,
      previewUrl: `blob:${bookId}-${characterId}`,
    }));
  });

  const open = async (store = makeStore([NARRATOR, wrenOne], VOICES)) => {
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    return store;
  };
  const propose = async (store: ReturnType<typeof makeStore>) => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));
  };
  const approve = async (store: ReturnType<typeof makeStore>) => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('done'));
  };
  const row = (key: string) => within(screen.getByTestId(`rebaseline-row-${key}`));
  const proposal = (key: string) => within(screen.getByTestId(`rebaseline-proposal-${key}`));

  it('1: lists two rows with their own lines and book, and ticks one at a time', async () => {
    await open();
    expect(row('wren').getByText('90 lines')).toBeInTheDocument();
    expect(row('wren').getByText('role · This book')).toBeInTheDocument();
    expect(row(KEY_TWO).getByText('30 lines')).toBeInTheDocument();
    expect(row(KEY_TWO).getByText('role · Book Two')).toBeInTheDocument();
    /* A name nobody else has shows the role alone. */
    expect(row('narrator').getByText('role')).toBeInTheDocument();
    expect(row('wren').getByRole('checkbox')).toBeChecked();
    expect(row(KEY_TWO).getByRole('checkbox')).toBeChecked();
    fireEvent.click(row('wren').getByRole('checkbox'));
    expect(row('wren').getByRole('checkbox')).not.toBeChecked();
    expect(row(KEY_TWO).getByRole('checkbox')).toBeChecked();
  });

  it('2: designs each in her own book under her id, and shows her own result', async () => {
    await propose(await open());
    expect(designQwenVoice).toHaveBeenCalledTimes(2);
    expect(designQwenVoice).toHaveBeenCalledWith(
      'book-1',
      'wren',
      expect.objectContaining({ persona: 'persona one' }),
    );
    expect(designQwenVoice).toHaveBeenCalledWith(
      'book-2',
      'wren',
      expect.objectContaining({ persona: 'persona two' }),
    );
    expect(refreshEmotionVariants).toHaveBeenCalledWith('book-2', 'wren');
    expect(proposal('wren').getByRole('textbox')).toHaveValue('persona one');
    expect(proposal('wren').getByText('qwen-book-1-wren')).toBeInTheDocument();
    expect(proposal(KEY_TWO).getByRole('textbox')).toHaveValue('persona two');
    expect(proposal(KEY_TWO).getByText('qwen-book-2-wren')).toBeInTheDocument();
  });

  it("3: approves each in her own book and mirrors only the loaded book's row", async () => {
    /* Book Two is loaded, so the loaded row is the one with the longer key. */
    getBookState.mockResolvedValue({ cast: { characters: [NARRATOR, wrenOne] } });
    const loaded: Character = { ...wrenTwo, sourceBookId: undefined, sourceBookTitle: undefined };
    const store = await open(makeStore([loaded], VOICES, { openBookId: 'book-2' }));
    await propose(store);
    await approve(store);
    expect(setVoiceOverrideLinked).toHaveBeenCalledTimes(2);
    expect(setVoiceOverrideLinked).toHaveBeenCalledWith('book-1', 'wren', {
      engine: 'qwen',
      name: 'qwen-book-1-wren',
    });
    expect(setVoiceOverrideLinked).toHaveBeenCalledWith('book-2', 'wren', {
      engine: 'qwen',
      name: 'qwen-book-2-wren',
    });
    const cast = store.getState().cast.characters;
    expect(cast).toHaveLength(1);
    expect(cast[0].overrideTtsVoices?.qwen?.name).toBe('qwen-book-2-wren');
    expect(cast[0].voiceStyle).toBe('persona two');
  });

  it('4: marks only the row whose request fails', async () => {
    setVoiceOverrideLinked.mockImplementation(async (bookId: string) => {
      if (bookId === 'book-2') throw new Error('disk full');
      return { canonicalVoiceId: 'v_wren', updated: [], failed: [] };
    });
    const store = await open();
    await propose(store);
    await approve(store);
    expect(proposal('wren').getByText('Applied')).toBeInTheDocument();
    expect(proposal(KEY_TWO).getByText('Failed')).toBeInTheDocument();
    expect(proposal(KEY_TWO).getByRole('alert')).toHaveTextContent('disk full');
    expect(proposal('wren').queryByRole('alert')).not.toBeInTheDocument();
  });

  it('5: ticks neither of two narrators at the start', async () => {
    const teller = char('narrator', 'Storyteller', 500);
    getSeriesCast.mockResolvedValue({
      characters: [{ ...teller, sourceBookId: 'book-2', declinedVoiceFrom: ['book-1'] }],
    });
    const store = await open(makeStore([teller, wrenOne], VOICES));
    const boxes = screen.getAllByLabelText('Rebaseline Storyteller');
    expect(boxes).toHaveLength(2);
    for (const box of boxes) expect(box).not.toBeChecked();
    expect(store.getState().rebaseline.selectedCharacterIds).toEqual(['wren']);
  });
});

/* #6712 — a row is its book AND its character id: "Don't reuse" leaves two rows with one id. */
describe('RebaselineModal — two books with the same character id (#6712)', () => {
  const NARRATOR = char('narrator', 'Narrator', 500);
  /* No voiceId, as a freshly analysed book has. */
  const wren = (book: string, lines: number, over: Partial<Character> = {}): Character => ({
    ...char('wren', `Wren of ${book}`, lines),
    voiceId: undefined,
    voiceStyle: `persona of ${book}`,
    ...over,
  });
  const as = (c: Character, book: string): Character => ({ ...c, sourceBookId: book });

  /* `opened` and `lines` move the two rows to either side of each other in the merged list and
     on screen. Book One declined Book Zero, as in the review's repro. */
  const CASES = [
    ['window on Book One, Book One first', 'book-1', 90, 80],
    ['window on Book One, Book Zero first', 'book-1', 80, 90],
    ['window on Book Zero, Book Zero first', 'book-0', 80, 90],
    ['window on Book Zero, Book One first', 'book-0', 90, 80],
    ['window on Book Two, Book One first', 'book-2', 90, 80],
    ['window on Book Two, Book Zero first', 'book-2', 80, 90],
  ] as const;

  const open = async (opened: string, linesOne: number, linesZero: number) => {
    const rows: Record<string, Character> = {
      'book-1': wren('book-1', linesOne, { declinedVoiceFrom: ['book-0'] }),
      'book-0': wren('book-0', linesZero),
    };
    const siblings = Object.keys(rows)
      .filter((b) => b !== opened)
      .map((b) => as(rows[b], b));
    if (linesZero > linesOne) siblings.reverse();
    getSeriesCast.mockResolvedValue({ characters: siblings });
    designQwenVoice.mockImplementation(async (book: string, id: string) => ({
      voiceId: `qwen-${book}-${id}`,
      previewUrl: `blob:${book}-${id}`,
    }));
    const store = makeStore([NARRATOR, ...(rows[opened] ? [rows[opened]] : [])], [], {
      openBookId: opened,
    });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId={opened} />
      </Provider>,
    );
    await waitForReady();
    return store;
  };
  const box = (book: string) =>
    screen.getByLabelText(`Rebaseline Wren of ${book}`) as HTMLInputElement;
  const run = async (store: Awaited<ReturnType<typeof open>>) => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));
  };
  const approve = async (store: Awaited<ReturnType<typeof open>>) => {
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('done'));
  };

  describe.each(CASES)('%s', (_name, opened, linesOne, linesZero) => {
    it.each(['book-0', 'book-1'])('designs and approves only the ticked row, %s', async (ticked) => {
      const other = ticked === 'book-0' ? 'book-1' : 'book-0';
      const store = await open(opened, linesOne, linesZero);
      expect(box(ticked).checked).toBe(true);
      expect(box(other).checked).toBe(true);
      fireEvent.click(box(other));
      expect(box(ticked).checked).toBe(true);
      expect(box(other).checked).toBe(false);
      await run(store);
      expect(designQwenVoice.mock.calls).toEqual([
        [ticked, 'wren', expect.objectContaining({ persona: `persona of ${ticked}` })],
      ]);
      await approve(store);
      expect(setVoiceOverrideLinked.mock.calls).toEqual([
        [ticked, 'wren', { engine: 'qwen', name: `qwen-${ticked}-wren` }],
      ]);
    });

    it('shows each row its own name and lines', async () => {
      await open(opened, linesOne, linesZero);
      expect(box('book-1').closest('li')).toHaveTextContent(`${linesOne} lines`);
      expect(box('book-0').closest('li')).toHaveTextContent(`${linesZero} lines`);
    });

    it('marks only the row whose Approve fails', async () => {
      const store = await open(opened, linesOne, linesZero);
      setVoiceOverrideLinked.mockImplementation(async (book: string) => {
        if (book === 'book-0') throw new Error('disk full');
        return { canonicalVoiceId: 'wren', updated: [], failed: [] };
      });
      await run(store);
      await approve(store);
      const row = (book: string) =>
        within(screen.getByRole('heading', { name: `Wren of ${book}` }).closest('article')!);
      expect(row('book-0').getByRole('alert')).toHaveTextContent('disk full');
      expect(row('book-0').getByText('Failed')).toBeInTheDocument();
      expect(row('book-1').getByText('Applied')).toBeInTheDocument();
      expect(row('book-1').queryByRole('alert')).not.toBeInTheDocument();
    });
  });
});

/* #6604 — what the window shows and sends, over the states the server's own table runs
   (voice-override-linked.voiceless-source.test.ts), so an "Applied" row is one it really wrote. */
describe('RebaselineModal — the window offers what the server writes (#6604)', () => {
  const BOOKS = { one: 'book-1', two: 'book-2' };
  const states = revoiceStates(BOOKS);
  const LABEL = {
    offered: 'Ready',
    designed: 'Ready',
    kept: 'Already on Qwen — kept',
    cloned: 'No voice to offer',
  };

  it.each(states.map((s) => [s.name, s] as const))('%s', async (_name, state) => {
    const base = { role: 'role', color: 'narrator', lines: 50, attributes: [], voiceStyle: 'p' };
    const one = { ...base, lines: 60, ...state.one } as Character;
    const two = { ...base, ...state.two, sourceBookId: 'book-2', sourceBookTitle: 'Book Two' } as Character;
    getSeriesCast.mockResolvedValue({ characters: [two] });
    const keyOf = (r: RevoiceRow) =>
      r.book === 'one' ? one.id : two.id === one.id ? `book-2::${two.id}` : two.id;
    const sent = (r: RevoiceRow) => [
      BOOKS[r.book],
      state[r.book].id,
      { engine: 'qwen', name: r.voice ?? `qwen-${state[r.book].id}` },
    ];
    setVoiceOverrideLinked.mockImplementation(async (bookId: string, characterId: string) => {
      const row = state.rows.find((r) => BOOKS[r.book] === bookId)!;
      return {
        canonicalVoiceId: characterId,
        updated: (row.writes ?? [row.book]).map((b) => ({
          bookId: BOOKS[b],
          bookTitle: b,
          characterId: state[b].id,
        })),
        failed: [],
      };
    });
    const store = makeStore([one], []);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitFor(() => expect(store.getState().rebaseline.bookId).toBe('book-1'));
    /* The narrators come last, and are not selected at first. */
    const listed = screen.getAllByTestId(/^rebaseline-row-/).map((el) => el.dataset.testid);
    expect(listed.sort()).toEqual(state.rows.map((r) => `rebaseline-row-${keyOf(r)}`).sort());
    for (const box of screen.getAllByRole<HTMLInputElement>('checkbox')) {
      if (!box.checked) fireEvent.click(box);
    }
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));

    const card = (r: RevoiceRow) => within(screen.getByTestId(`rebaseline-proposal-${keyOf(r)}`));
    for (const r of state.rows) {
      expect(card(r).getByText(LABEL[r.shown])).toBeInTheDocument();
      const box = card(r).queryByRole('checkbox');
      if (r.ticked) expect(box).toBeChecked();
      else expect(box).toBeNull();
      /* No approve or design changes the voice of somebody on another row. */
      expect(card(r).queryByTestId(/^rebaseline-(also|design-changes|tick-first)-/)).toBeNull();
      expect(card(r).getByRole<HTMLButtonElement>('button', { name: /Re-design/ }).disabled).toBe(false);
      expect(card(r).getByRole<HTMLButtonElement>('button', { name: /Regenerate/ }).disabled).toBe(false);
    }
    expect(designQwenVoice.mock.calls.map((c) => c.slice(0, 2))).toEqual(
      state.rows.filter((r) => r.shown === 'designed').map((r) => [BOOKS[r.book], state[r.book].id]),
    );

    const ticked = state.rows.filter((r) => r.ticked);
    if (ticked.length === 0) {
      expect(screen.getByTestId('rebaseline-approve')).toBeDisabled();
      return;
    }
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('done'));
    /* In the order of selection, a narrator last. */
    expect(setVoiceOverrideLinked.mock.calls).toHaveLength(ticked.length);
    expect(setVoiceOverrideLinked.mock.calls).toEqual(expect.arrayContaining(ticked.map(sent)));
    for (const r of state.rows) {
      const applied = card(r).queryByText('Applied');
      if (r.ticked) expect(applied).toBeInTheDocument();
      else expect(applied).toBeNull();
    }
    const now = store.getState().cast.characters[0];
    if (!ticked.some((r) => (r.writes ?? [r.book]).includes('one'))) expect(now).toEqual(one);
  });
});

/* PR #6738 review pass 3 (owner decision): linked to one character, they are one person. */
describe('RebaselineModal — a character whose books are linked to one another (#6604)', () => {
  const BOOKS = ['book-1', 'book-2', 'book-3', 'book-4'];
  const { casts } = linkedSeries(BOOKS)[0];

  it.each([0, 1, 2, 3])('is one row with one design and one approve, opened on the book at %i', async (opened) => {
    const cast = casts.map(([c]) => ({ role: 'role', color: 'narrator', lines: 50, voiceStyle: 'p', ...c }) as Character);
    getSeriesCast.mockResolvedValue({
      characters: cast.flatMap((c, i) => (i === opened ? [] : [{ ...c, sourceBookId: BOOKS[i], sourceBookTitle: BOOKS[i] }])),
    });
    const { id } = cast[opened];
    const store = makeStore([cast[opened]], [], { openBookId: BOOKS[opened] });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId={BOOKS[opened]} />
      </Provider>,
    );
    await waitForReady();
    expect(screen.getAllByTestId(/^rebaseline-row-/)).toHaveLength(1);
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));
    expect(designQwenVoice.mock.calls.map((c) => c.slice(0, 2))).toEqual([[BOOKS[opened], id]]);
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('done'));
    expect(setVoiceOverrideLinked.mock.calls).toEqual([[BOOKS[opened], id, { engine: 'qwen', name: `qwen-${id}` }]]);
  });
});

/* #6604 — whose voice a row offers, and what the approve replaces. */
describe('RebaselineModal — the texts of a proposal (#6604)', () => {
  const wren = (over: Partial<Character> = {}): Character =>
    ({
      ...char('wren', 'Wren', 90),
      voiceId: undefined,
      voiceStyle: 'p',
      ...over,
    }) as Character;
  const inBook = (n: 'two' | 'three', over: Partial<Character> = {}): Character =>
    wren({
      sourceBookId: n === 'two' ? 'book-2' : 'book-3',
      sourceBookTitle: n === 'two' ? 'Book Two' : 'Book Three',
      ...over,
    });
  const designed = (name: string): Partial<Character> => ({
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name } },
  });
  const kokoro = (name: string): Partial<Character> => ({
    ttsEngine: 'kokoro',
    overrideTtsVoices: { kokoro: { name } },
  });
  const clone: Partial<Character> = {
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-clone', provenance: 'cloned' } },
  };

  const propose = async (opened: Character[], siblings: Character[], voices: Voice[] = []) => {
    getSeriesCast.mockResolvedValue({ characters: siblings });
    const store = makeStore(opened, voices);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));
    return store;
  };
  const row = (key = 'wren') => within(screen.getByTestId(`rebaseline-proposal-${key}`));
  const text = (id: string, key = 'wren') => row(key).queryByTestId(`rebaseline-${id}-${key}`);

  it('names the book of the voice, the voice it replaces, and the own current one', async () => {
    await propose([wren(kokoro('af_heart'))], [inBook('two', designed('qwen-two'))]);
    expect(row().getByTitle('af_heart')).toBeInTheDocument();
    expect(row().getByTitle('qwen-two')).toBeInTheDocument();
    expect(text('voice-from')).toHaveTextContent('This is the voice from "Book Two".');
    expect(text('replaces')).toHaveTextContent('Approve replaces af_heart in this book.');
    expect(text('fill-in')).toHaveTextContent('Not every book has this voice yet.');
    fireEvent.click(row().getByTestId('rebaseline-play-current-wren'));
    const { args } = vi.mocked(playSampleWithAutoLoad).mock.calls.at(-1)![0];
    expect(args.modelKey).toBe('kokoro-v1');
  });

  it('names the other book whose chosen voice the approve replaces', async () => {
    await propose(
      [wren(designed('qwen-one'))],
      [inBook('two', kokoro('bf_emma')), inBook('three', kokoro('af_sky'))],
    );
    expect(text('voice-from')).toBeNull();
    expect(text('replaces')).toHaveTextContent(
      'Approve replaces bf_emma in "Book Two" and af_sky in "Book Three".',
    );
  });

  /* #6792 — a row can hold two characters of one book, linked to one and the same other. */
  describe('a voice of a character with another name than the row', () => {
    const link = { bookId: 'book-2', characterId: 'olga', bookTitle: 'Book Two', confidence: 1 };
    const linked = (id: string, name: string, over: Partial<Character>) =>
      wren({ id, name, voiceId: 'olga', matchedFrom: link, ...over });
    const olga = (over: Partial<Character> = {}) => inBook('two', { id: 'olga', name: 'Olga Petrovna', ...over });
    const KEY = 'olga-petrovna';

    it('names whose voice the approve replaces', async () => {
      await propose(
        [linked(KEY, 'Olga Petrovna', designed('qwen-op')), linked('olya', 'Olya', kokoro('af_sky'))],
        [olga(kokoro('bf_emma'))],
      );
      expect(screen.getAllByTestId(/^rebaseline-proposal-/)).toHaveLength(1);
      expect(text('replaces', KEY)).toHaveTextContent(
        'Approve replaces af_sky of Olya in this book and bf_emma in "Book Two".',
      );
    });

    it('names whose voice is offered', async () => {
      await propose(
        [linked(KEY, 'Olga Petrovna', kokoro('af_sky')), linked('olya', 'Olya', designed('qwen-o'))],
        [olga()],
      );
      expect(text('voice-from', KEY)).toHaveTextContent('This is the voice of Olya from this book.');
      expect(text('replaces', KEY)).toHaveTextContent('Approve replaces af_sky in this book.');
    });
  });

  it('says nothing is replaced, and that this book has no voice, when it has none', async () => {
    await propose([wren({ ttsEngine: 'qwen' })], [inBook('two', designed('qwen-two'))]);
    expect(text('replaces')).toBeNull();
    expect(row().getByTitle('None in this book')).toBeInTheDocument();
  });

  it('says a voice another book has is replaced when the books differ', async () => {
    await propose(
      [wren(kokoro('af_heart'))],
      [inBook('two', designed('qwen-two')), inBook('three', designed('qwen-three'))],
    );
    expect(text('differs')).toHaveTextContent(
      'The books have different voices for this character. Approve to use this one in all of them.',
    );
    expect(text('replaces')).toHaveTextContent(
      'Approve replaces af_heart in this book and qwen-three in "Book Three".',
    );
  });

  it('says a cloned voice of another book stays when a designed one is offered', async () => {
    await propose([wren()], [inBook('two', clone), inBook('three', designed('qwen-three'))]);
    expect(row().getByText('The cloned voice in "Book Two" stays as it is.')).toBeInTheDocument();
    expect(text('replaces')).toBeNull();
    expect(text('voice-from')).toHaveTextContent('"Book Three"');
  });

  it('has a sentence for a character whose only voice is a clone of another book', async () => {
    await propose([wren()], [inBook('two', clone)]);
    expect(row().getByText('No voice to offer')).toBeInTheDocument();
    expect(text('no-offer')).toHaveTextContent(
      'This character has a cloned voice in "Book Two". Re-voicing does not copy a cloned voice to other books.',
    );
    expect(row().queryByText('Already on Qwen — kept')).toBeNull();
    expect(row().queryByTitle('qwen-clone')).toBeNull();
  });

  it.each(['qwen', 'kokoro'] as const)('does not offer a voice that only a link brings to a row on %s', async (engine) => {
    const lent = { ...designed('qwen-old'), ttsEngine: engine };
    await propose(
      [wren()],
      [
        inBook('two', {
          ...lent,
          borrowedVoice: lent as Character['borrowedVoice'],
          matchedFrom: { bookId: 'book-0', characterId: 'wren', bookTitle: 'Zero', confidence: 1 },
        }),
      ],
    );
    expect(text('no-offer')).toHaveTextContent('through a link to a book that is not listed here');
    expect(row().queryByRole('checkbox')).toBeNull();
  });

  it.each(['kokoro', 'coqui'] as const)(
    'keeps a cloned voice of a row that plays %s, and sends nothing',
    async (engine) => {
      await propose([wren({ ...clone, ttsEngine: engine })], [inBook('two')]);
      expect(row().getByText('Cloned voice — kept')).toBeInTheDocument();
      expect(row().queryByRole('checkbox')).toBeNull();
      expect(screen.getByTestId('rebaseline-approve')).toBeDisabled();
      expect(designQwenVoice).not.toHaveBeenCalled();
    },
  );

  it('fills in a book whose link leads to no voice', async () => {
    const dead = { bookId: 'book-9', characterId: 'wren', bookTitle: 'Nine', confidence: 1 };
    await propose([wren(designed('qwen-one'))], [inBook('two', { matchedFrom: dead })]);
    expect(text('fill-in')).toBeInTheDocument();
    expect(row().getByRole('checkbox')).toBeChecked();
  });

  it('shows the book of two rows with one name, and names it to a screen reader', async () => {
    await propose([wren()], [inBook('two', { declinedVoiceFrom: ['book-1'] })]);
    expect(row().getByText('This book')).toBeInTheDocument();
    expect(row('book-2::wren').getByText('Book Two')).toBeInTheDocument();
    for (const name of ['Wren, This book', 'Wren, Book Two']) {
      expect(screen.getByLabelText(`Include ${name}`)).toBeInTheDocument();
      expect(screen.getByLabelText(`Voice persona for ${name}`)).toBeInTheDocument();
    }
  });

  it('shows no book on a row whose name nobody else has', async () => {
    await propose([wren()], []);
    expect(row().queryByText('This book')).toBeNull();
    expect(screen.getByLabelText('Include Wren')).toBeInTheDocument();
  });

  it('ticks an unticked row when its Re-design lands', async () => {
    const store = await propose(
      [wren()],
      [inBook('two', designed('qwen-two')), inBook('three', designed('qwen-three'))],
    );
    expect(row().getByRole('checkbox')).not.toBeChecked();
    await act(async () => {
      fireEvent.click(row().getByRole('button', { name: /Re-design/ }));
    });
    await waitFor(() =>
      expect(store.getState().rebaseline.proposals.wren.proposedVoiceId).toBe('qwen-wren'),
    );
    expect(row().getByRole('checkbox')).toBeChecked();
    expect(text('replaces')).toHaveTextContent(
      'Approve replaces qwen-two in "Book Two" and qwen-three in "Book Three".',
    );
  });

  /* PR #6738 review pass 2 (B): Wren uses Bob's voice on purpose, and the Wren of Book Three is
     marked as somebody else than Bob, so he has a row of his own. The design itself can change
     him, so nothing is sent for her row before the user ticks it. */
  describe('a row whose design changes somebody else', () => {
    const onBob = (over: Partial<Character> = {}) => wren({ voiceId: 'bob', sharedVoiceId: 'bob', ...over });
    const bob = (over: Partial<Character> = {}, wrenInThree: Partial<Character> = {}) => [
      inBook('three', {
        voiceStyle: undefined,
        notLinkedTo: [{ bookId: 'book-2', characterId: 'bob' }],
        ...wrenInThree,
      }),
      inBook('two', { id: 'bob', name: 'Bob', ...over }),
    ];
    const both = [[onBob(designed('qwen-bob'))], bob(designed('qwen-bob'), designed('qwen-bob'))] as const;
    const open = (one: Partial<Character> = {}, two: Partial<Character> = {}) =>
      propose([onBob(one)], bob(two));
    const box = () => row().getByRole<HTMLInputElement>('checkbox');
    const button = (name: RegExp) => row().getByRole<HTMLButtonElement>('button', { name });
    const click = (el: HTMLElement) =>
      act(async () => {
        fireEvent.click(el);
      });
    const status = (store: Awaited<ReturnType<typeof propose>>) =>
      store.getState().rebaseline.proposals.wren.status;
    /** A design that lands when the test says so. */
    const slowDesign = () => {
      let land = () => {};
      designQwenVoice.mockImplementationOnce(
        (_book: string, id: string) =>
          new Promise((resolve) => {
            land = () => resolve({ voiceId: `qwen-${id}`, previewUrl: 'blob:x' });
          }),
      );
      return () => act(async () => land());
    };

    it('designs nothing for it at Propose, nor by Re-design, nor after an edit of the persona', async () => {
      const store = await open();
      expect(designQwenVoice).not.toHaveBeenCalled();
      expect(row().getByText('Not designed yet')).toBeInTheDocument();
      expect(box()).not.toBeChecked();
      expect(text('also')).toHaveTextContent('Approve also changes the voice of Bob in "Book Two".');
      expect(text('tick-first')).toHaveTextContent('Tick the row to design a new voice.');
      fireEvent.change(row().getByLabelText('Voice persona for Wren'), { target: { value: 'gruff' } });
      expect(button(/Re-design/)).toBeDisabled();
      expect(button(/Regenerate/)).toBeDisabled();
      expect(screen.getByTestId('rebaseline-approve')).toBeDisabled();
      expect(status(store)).toBe('held');
      expect(designQwenVoice).not.toHaveBeenCalled();
    });

    it('designs it once the user ticks it, from the persona as it is then', async () => {
      const store = await open();
      fireEvent.change(row().getByLabelText('Voice persona for Wren'), { target: { value: 'gruff' } });
      await click(box());
      await waitFor(() => expect(status(store)).toBe('ready'));
      expect(designQwenVoice.mock.calls).toEqual([['book-1', 'wren', expect.objectContaining({ persona: 'gruff' })]]);
      expect(box()).toBeChecked();
      expect(text('tick-first')).toBeNull();
      expect(button(/Re-design/)).toBeEnabled();
      /* Unticked again, it is not approved and not designed again; ticked again, neither designed. */
      await click(box());
      expect(button(/Re-design/)).toBeDisabled();
      expect(screen.getByTestId('rebaseline-approve')).toBeDisabled();
      await click(box());
      expect(designQwenVoice).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('rebaseline-approve')).toBeEnabled();
    });

    it('asks before it pauses a render to write a missing persona, at the tick and not at Propose', async () => {
      const store = makeStore([onBob({ voiceStyle: undefined })], []);
      seedSameCardPersona(store);
      getSeriesCast.mockResolvedValue({ characters: bob() });
      render(
        <Provider store={store}>
          <RebaselineModalContainer bookId="book-1" />
        </Provider>,
      );
      await waitForReady();
      for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) if (!b.checked) fireEvent.click(b);
      const title = 'Pause audio generation to design voices?';
      await click(screen.getByTestId('rebaseline-propose'));
      expect(screen.queryByText(title)).toBeNull();
      expect(status(store)).toBe('held');
      await click(box());
      expect(screen.getByText(title)).toBeInTheDocument();
      expect(status(store)).toBe('held');
      expect(designQwenVoice).not.toHaveBeenCalled();
      await click(screen.getByRole('button', { name: 'Pause and design' }));
      await waitFor(() => expect(status(store)).toBe('ready'));
      expect(box()).toBeChecked();
    });

    it('says that the design already changes the other one, when they play one file', async () => {
      await propose([...both[0]], [...both[1]]);
      expect(text('design-changes')).toHaveTextContent(
        'A new design already changes the voice of Bob in "Book Two", before you approve.',
      );
      expect(designQwenVoice).not.toHaveBeenCalled();
    });

    it('does not say so when only the approve changes it', async () => {
      await open({}, { voiceUuid: 'u-bob', ...designed('qwen-u-bob') });
      expect(text('also')).toBeInTheDocument();
      expect(text('design-changes')).toBeNull();
    });

    it('goes on saying so after the design, which is on the open book only', async () => {
      designQwenVoice.mockResolvedValueOnce({
        voiceId: 'qwen-new',
        previewUrl: 'blob:x',
        castVoices: [{ id: 'wren', voiceId: 'bob', sharedVoiceId: 'bob', voiceUuid: 'new', ...designed('qwen-new') }],
      } as never);
      const store = await propose([...both[0]], [...both[1]]);
      await click(box());
      await click(button(/Re-design/));
      await waitFor(() => expect(store.getState().cast.characters[0].voiceUuid).toBe('new'));
      expect(text('design-changes')).toBeInTheDocument();
    });

    it('lets a kept row be ticked, and only then re-designed', async () => {
      const store = await propose([...both[0]], [...both[1]]);
      expect(row().getByText('Already on Qwen — kept')).toBeInTheDocument();
      expect(button(/Re-design/)).toBeDisabled();
      expect(text('tick-first')).toHaveTextContent('Tick the row to design a new voice.');
      await click(box());
      expect(designQwenVoice).not.toHaveBeenCalled();
      expect(screen.getByTestId('rebaseline-approve')).toBeDisabled();
      await click(button(/Re-design/));
      await waitFor(() => expect(status(store)).toBe('ready'));
      expect(designQwenVoice).toHaveBeenCalledTimes(1);
    });

    it('designs nothing for a row unticked again, or a window closed, while it waits', async () => {
      const zed = wren({ id: 'zed', name: 'Zed', lines: 999 });
      for (const end of ['untick', 'close'] as const) {
        designQwenVoice.mockClear();
        const land = slowDesign();
        getSeriesCast.mockResolvedValue({ characters: bob() });
        const store = makeStore([zed, onBob()], []);
        const { unmount } = render(
          <Provider store={store}>
            <RebaselineModalContainer bookId="book-1" />
          </Provider>,
        );
        await waitForReady();
        for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) if (!b.checked) fireEvent.click(b);
        await click(screen.getByTestId('rebaseline-propose'));
        await click(box());
        expect(status(store)).toBe('pending');
        await click(end === 'untick' ? box() : screen.getByLabelText('Close'));
        await land();
        expect(designQwenVoice.mock.calls.map((c) => c[1])).toEqual(['zed']);
        if (end === 'untick') {
          await waitFor(() => expect(store.getState().rebaseline.status).toBe('proposed'));
          expect(status(store)).toBe('held');
          expect(box()).not.toBeChecked();
        }
        unmount();
      }
    });

    /* PR #6738 review pass 3: the wait can also be for the persona, after the design began. */
    describe('while its persona is being written', () => {
      /** The window up to that wait; `write` lets the persona arrive. */
      const openWaiting = async () => {
        let write = () => {};
        generateVoiceStyle.mockImplementationOnce(
          () => new Promise((resolve) => (write = () => resolve({ voiceStyle: 'a wary voice' }))),
        );
        const store = await open({ voiceStyle: undefined });
        await click(box());
        expect(status(store)).toBe('designing');
        expect(generateVoiceStyle).toHaveBeenCalledTimes(1);
        return { store, write: () => act(async () => write()) };
      };

      it('designs nothing once it is unticked, and designs it once when it is ticked again', async () => {
        const { store, write } = await openWaiting();
        await click(box());
        await write();
        expect(designQwenVoice).not.toHaveBeenCalled();
        expect(status(store)).toBe('held');
        expect(box()).not.toBeChecked();
        expect(text('tick-first')).toHaveTextContent('Tick the row to design a new voice.');

        await click(box());
        await waitFor(() => expect(status(store)).toBe('ready'));
        expect(designQwenVoice.mock.calls).toEqual([
          ['book-1', 'wren', expect.objectContaining({ persona: 'a wary voice' })],
        ]);
        /* The persona was kept, so it is not written twice. */
        expect(generateVoiceStyle).toHaveBeenCalledTimes(1);
      });

      it('designs it once when it is unticked and ticked again before the persona arrives', async () => {
        const { store, write } = await openWaiting();
        await click(box());
        await click(box());
        await write();
        await waitFor(() => expect(status(store)).toBe('ready'));
        expect(designQwenVoice).toHaveBeenCalledTimes(1);
      });

      it('designs nothing once the window is closed', async () => {
        const { write } = await openWaiting();
        await click(screen.getByLabelText('Close'));
        await write();
        expect(designQwenVoice).not.toHaveBeenCalled();
      });
    });

    it('does not take a tick in the next window for one in the window it was closed in', async () => {
      const store = makeStore([wren({ id: 'zed', name: 'Zed', lines: 999 }), onBob()], []);
      getSeriesCast.mockResolvedValue({ characters: bob() });
      const land = [slowDesign(), slowDesign()];
      render(
        <Provider store={store}>
          <RebaselineModalContainer bookId="book-1" />
        </Provider>,
      );
      const proposeAndTick = async () => {
        await waitForReady();
        for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) if (!b.checked) fireEvent.click(b);
        await click(screen.getByTestId('rebaseline-propose'));
        await click(box());
      };
      await proposeAndTick();
      act(() => {
        store.dispatch(uiSlice.actions.closeRebaselineModal());
        store.dispatch(rebaselineSlice.actions.reset());
      });
      act(() => {
        store.dispatch(uiSlice.actions.openRebaselineModal({ bookId: 'book-1' }));
      });
      await proposeAndTick();
      await land[0]();
      expect(designQwenVoice.mock.calls.map((c) => c[1])).toEqual(['zed', 'zed']);
    });

    it('stops asking for the tick once the others are approved', async () => {
      const store = makeStore([wren({ id: 'zed', name: 'Zed', lines: 999 }), onBob()], []);
      getSeriesCast.mockResolvedValue({ characters: bob() });
      render(
        <Provider store={store}>
          <RebaselineModalContainer bookId="book-1" />
        </Provider>,
      );
      await waitForReady();
      for (const b of screen.getAllByRole<HTMLInputElement>('checkbox')) if (!b.checked) fireEvent.click(b);
      await click(screen.getByTestId('rebaseline-propose'));
      await waitFor(() => expect(screen.getByTestId('rebaseline-approve')).toBeEnabled());
      expect(text('tick-first')).toBeInTheDocument();
      await click(screen.getByTestId('rebaseline-approve'));
      await waitFor(() => expect(store.getState().rebaseline.status).toBe('done'));
      expect(status(store)).toBe('held');
      expect(text('tick-first')).toBeNull();
    });

    it('goes back to waiting when the design fails, and can be ticked again', async () => {
      const store = await open();
      designQwenVoice.mockRejectedValueOnce(new Error('sidecar down'));
      await click(box());
      await waitFor(() => expect(status(store)).toBe('held'));
      expect(row().getByRole('alert')).toHaveTextContent('sidecar down');
      expect(box()).not.toBeChecked();
      await click(box());
      await waitFor(() => expect(status(store)).toBe('ready'));
      expect(row().queryByRole('alert')).toBeNull();
    });
  });

  it('plays the current voice of each of two rows with one id from its own book', async () => {
    const card = (book: string) =>
      ({
        ...voice('wren', 'wren'),
        bookId: book,
        source: 'library',
        ttsVoice: { provider: 'qwen', name: `qwen-of-${book}`, description: '' },
      }) as unknown as Voice;
    await propose(
      [wren({ ttsEngine: 'qwen', declinedVoiceFrom: ['book-2'] })],
      [inBook('two', { ttsEngine: 'qwen' })],
      [card('book-1'), card('book-2')],
    );
    for (const [key, book] of [
      ['wren', 'book-1'],
      ['book-2::wren', 'book-2'],
    ]) {
      vi.mocked(playSampleWithAutoLoad).mockClear();
      fireEvent.click(row(key).getByTestId(`rebaseline-play-current-${key}`));
      const { args } = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0];
      expect((args.voice as Voice).ttsVoice?.name).toBe(`qwen-of-${book}`);
    }
  });
});

describe('RebaselineModal — books of two languages (#7053)', () => {
  const cast = [char('narrator', 'Narrator', 500), char('maerin', 'Maerin', 80)];
  const otherBook = (language: string): Character =>
    ({
      ...char('maerin', 'Maerin', 40),
      voiceUuid: 'other-uuid',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-other-uuid' } },
      sourceBookId: 'book-2',
      sourceBookTitle: 'Book Two',
      sourceBookLanguage: language,
    }) as Character;

  async function propose(store: ReturnType<typeof makeStore>) {
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(screen.getByTestId('rebaseline-approve')).not.toBeDisabled());
  }

  async function approve(store: ReturnType<typeof makeStore>): Promise<string> {
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(store.getState().notifications.toasts).not.toHaveLength(0));
    return store.getState().notifications.toasts[0].message;
  }

  const wrote = (...bookIds: string[]) =>
    setVoiceOverrideLinked.mockImplementation(async (_bookId: string, characterId: string) => ({
      canonicalVoiceId: characterId,
      updated: bookIds.map((bookId) => ({ bookId, bookTitle: bookId, characterId })),
      failed: [],
    }));

  /* The opened book read from the server, as a book that is not open is. */
  const readAs = (language: string) =>
    getBookState.mockResolvedValue({ state: { language }, cast: { characters: cast } });

  it('says what was changed when a book of another language kept its voice', async () => {
    readAs('ru');
    getSeriesCast.mockResolvedValue({ characters: [otherBook('en')] });
    wrote('book-1');
    const store = makeStore(cast, [], { openBookId: null });

    await propose(store);

    expect(designQwenVoice).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/a designed voice stays in books of its own language/)).toBeInTheDocument();
    expect(await approve(store)).toBe(
      'Rebaselined 1 character in 1 book; books in another language kept their own voices — drift will flag affected chapters to regenerate.',
    );
  });

  it('says "across the series" when every book is of one language', async () => {
    readAs('en-US');
    getSeriesCast.mockResolvedValue({ characters: [otherBook('en')] });
    wrote('book-1', 'book-2');
    const store = makeStore(cast, [], { openBookId: null });

    await propose(store);

    expect(screen.queryByText(/a designed voice stays/)).not.toBeInTheDocument();
    expect(await approve(store)).toBe(
      'Rebaselined 1 character across the series — drift will flag affected chapters to regenerate.',
    );
  });

  it("takes the open book's language from its library entry", async () => {
    getSeriesCast.mockResolvedValue({ characters: [otherBook('en')] });
    const store = makeStore(cast, [], {
      libraryBooks: [{ bookId: 'book-1', language: 'ru', languageSet: true }],
    });

    await propose(store);

    expect(designQwenVoice).toHaveBeenCalledTimes(1);
  });

  it('treats an open book with no language set as any other', async () => {
    getSeriesCast.mockResolvedValue({ characters: [otherBook('ru')] });
    const store = makeStore(cast, [], {
      libraryBooks: [{ bookId: 'book-1', language: 'en', languageSet: false }],
    });

    await propose(store);

    expect(designQwenVoice).not.toHaveBeenCalled();
  });
});

/* The server's half, over the same states, is in voice-override-linked.voiceless-source.test.ts. */
describe('RebaselineModal — what an approve over two languages says (#7053)', () => {
  const titles = ['Book One', 'Book Two', 'Book Three'];
  const ids = ['book-1', 'book-2', 'book-3'];

  async function open(s: ApproveState, books = s.books) {
    const rowOf = (i: number) =>
      ({ ...(books[i].shown ?? books[i].row), lines: 80 }) as unknown as Character;
    const anchor = [rowOf(s.opened)];
    getBookState.mockResolvedValue({
      state: { language: books[s.opened].language },
      cast: { characters: anchor },
    });
    getSeriesCast.mockResolvedValue({
      characters: [0, 1, 2]
        .filter((i) => i !== s.opened)
        .map((i) => ({
          ...rowOf(i),
          sourceBookId: ids[i],
          sourceBookTitle: titles[i],
          sourceBookLanguage: books[i].language,
        })),
    });
    setVoiceOverrideLinked.mockImplementation(async (_bookId: string, characterId: string) => ({
      canonicalVoiceId: characterId,
      updated: s.writes.map((i) => ({ bookId: ids[i], bookTitle: titles[i], characterId })),
      failed: [],
    }));
    const store = makeStore(anchor, [], { openBookId: null });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId={ids[s.opened]} />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await screen.findByTestId('rebaseline-proposal-wren');
    return store;
  }

  it.each(approveStates().map((s) => [s.name, s] as const))('%s', async (_name, s) => {
    const store = await open(s);
    if (s.tick) fireEvent.click(screen.getByTestId('rebaseline-include-wren'));
    await waitFor(() => expect(screen.getByTestId('rebaseline-approve')).not.toBeDisabled());

    expect(designQwenVoice).toHaveBeenCalledTimes(s.carried ? 0 : 1);
    expect(screen.queryByTestId('rebaseline-replaces-wren')?.textContent ?? '').toBe(s.replaces);
    const fillIn = screen.queryByTestId('rebaseline-fill-in-wren')?.textContent;
    if (s.fillIn) expect(fillIn).toContain(s.fillIn);
    else expect(fillIn).toBeUndefined();
    expect(screen.queryByTestId('rebaseline-follows-wren')?.textContent).toBe(s.followsText);

    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(store.getState().notifications.toasts).not.toHaveLength(0));
    expect(store.getState().notifications.toasts[0].message).toBe(
      `Rebaselined 1 character${s.said} — drift will flag affected chapters to regenerate.`,
    );
  });

  it.each(approveStates().filter((s) => s.carried || s.after).map((s) => [s.name, s] as const))(
    'shows the character as done when reopened: %s',
    async (_name, s) => {
      await open(s, approved(s));

      const wren = within(screen.getByTestId('rebaseline-proposal-wren'));
      expect(wren.getByText('Already on Qwen — kept')).toBeInTheDocument();
      expect(screen.queryByTestId('rebaseline-replaces-wren')).not.toBeInTheDocument();
      /* A row that holds her link target is another's: the window says so of it again. */
      if (!s.alsoAfter) expect(screen.queryByTestId('rebaseline-also-wren')).not.toBeInTheDocument();
    },
  );

  /* #7100 - a row that is ticked writes her a voice of her own. */
  it('does not name a linked character whom another ticked row writes', async () => {
    const s = approveStates().find((x) => x.name.endsWith('opened in her own book'))!;
    const [one, two, three] = s.books;
    /* She reads the design through a ready-made engine, so her own row designs one for her. */
    const shown = {
      ...three.shown,
      ttsEngine: 'kokoro',
      borrowedVoice: { ...(three.shown!.borrowedVoice as object), ttsEngine: 'kokoro' },
    };
    await open(s, [one, two, { ...three, shown }]);

    const other = await screen.findByTestId('rebaseline-include-ptitsa');
    await waitFor(() => expect(other).toBeChecked());
    await waitFor(() => expect(designQwenVoice).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByTestId('rebaseline-follows-wren')).not.toBeInTheDocument(),
    );

    fireEvent.click(other);
    expect(screen.getByTestId('rebaseline-follows-wren').textContent).toBe(s.followsText);
  });

  it('does not offer a Russian book a design with no language set that an English book plays', async () => {
    await open({ ...approveStates()[0], opened: 0, carried: undefined }, sharedWithEnglish());

    await waitFor(() => expect(designQwenVoice).toHaveBeenCalledTimes(1));
  });

  it('nor one it only reads through its link to that design', async () => {
    await open({ ...approveStates()[0], opened: 0, carried: undefined }, linkedToSharedWithEnglish());

    /* #7100 - the design is not for her language, so she has no voice: a new one is designed. */
    await waitFor(() => expect(designQwenVoice).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('rebaseline-no-offer-wren')).not.toBeInTheDocument();
  });

  /* #7100 - a linked voice she may have stays as it was. Book Two's row is linked to Book One's. */
  const linkedTo = (language: string, engine: string, bookId = 'book-1'): ApproveState['books'][number] => {
    const base = approveStates().find((s) => s.name.startsWith('opened in English on a ready-made'))!.books[1];
    const matchedFrom = { bookId, characterId: 'wren', bookTitle: 'the linked book', confidence: 1 };
    return {
      language,
      row: { ...base.row, matchedFrom },
      shown: { ...base.shown!, matchedFrom, ttsEngine: engine },
    };
  };
  const heldIn = (language: string) => {
    const [ruDesign, , ruReadyMade] = approveStates().find((s) =>
      s.name.startsWith('opened in English on a ready-made'),
    )!.books;
    return [{ ...ruDesign, language }, ruReadyMade];
  };
  const openLinked = (holderLanguage: string, linked: ApproveState['books'][number]) => {
    const [holder, third] = heldIn(holderLanguage);
    return open({ ...approveStates()[0], opened: 1, carried: 'qwen-one-uuid' }, [holder, linked, third]);
  };

  it('offers a linked design of her own language, as before', async () => {
    await openLinked('en', linkedTo('en', 'kokoro'));

    expect(designQwenVoice).not.toHaveBeenCalled();
    expect(screen.getByTestId('rebaseline-proposal-wren')).toHaveTextContent('qwen-one-uuid');
    expect(screen.queryByTestId('rebaseline-fill-in-wren')).not.toBeInTheDocument();
  });

  it('keeps a linked design of another language that the row plays it on qwen', async () => {
    await openLinked('ru', linkedTo('en', 'qwen'));

    expect(designQwenVoice).not.toHaveBeenCalled();
    expect(screen.getByText('Already on Qwen — kept')).toBeInTheDocument();
  });

  it('says the link goes to another language when only a later row plays that design', async () => {
    const [holder, third] = heldIn('ru');
    await open({ ...approveStates()[0], opened: 0, carried: undefined }, [
      { ...third, language: 'en' },
      linkedTo('en', 'qwen', 'book-3'),
      holder,
    ]);

    expect(designQwenVoice).not.toHaveBeenCalled();
    const said = screen.getByTestId('rebaseline-no-offer-wren');
    expect(said).toHaveTextContent(
      "This character's voice comes through a link to a book in another language, so it can't be used for this one.",
    );
    expect(said).not.toHaveTextContent('not listed here');
  });

  it('still says so when the book of the linked voice is not listed', async () => {
    const [, third] = heldIn('ru');
    await open({ ...approveStates()[0], opened: 1, carried: undefined }, [
      third,
      linkedTo('en', 'kokoro', 'book-9'),
      third,
    ]);

    expect(designQwenVoice).not.toHaveBeenCalled();
    expect(screen.getByTestId('rebaseline-no-offer-wren')).toHaveTextContent(
      'through a link to a book that is not listed here',
    );
  });

  /* #7100 - the books that tell the language of a design held with none are all counted. The two
     that tell are kept apart from the opened row, so only the book with no language is on it. */
  it.each([
    ['en', 'ru'],
    ['ru', 'en'],
  ])('offers a design with no language set that books of both languages play, opened in %s', async (opened, other) => {
    const [held] = heldIn('ru');
    const rowOf = (extra: object = {}) => ({ ...held.row, ...extra, lines: 80 }) as unknown as Character;
    const anchor = [
      {
        ...rowOf(),
        voiceUuid: undefined,
        ttsEngine: undefined,
        overrideTtsVoices: undefined,
        notLinkedTo: ['book-3', 'book-4'].map((bookId) => ({ bookId, characterId: 'wren' })),
      },
    ];
    getBookState.mockResolvedValue({ state: { language: opened }, cast: { characters: anchor } });
    getSeriesCast.mockResolvedValue({
      characters: [undefined, other, opened].map((language, i) => ({
        ...rowOf(),
        sourceBookId: `book-${i + 2}`,
        sourceBookTitle: `Book ${i + 2}`,
        sourceBookLanguage: language,
      })),
    });
    render(
      <Provider store={makeStore(anchor, [], { openBookId: null })}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });

    const [first] = await screen.findAllByTestId('rebaseline-proposal-wren');
    expect(first).toHaveTextContent('qwen-one-uuid');
    expect(designQwenVoice).not.toHaveBeenCalled();
  });

  it('does not promise a designed voice to the books of another language when they are not loaded', async () => {
    getSeriesCast.mockRejectedValue(new Error('no'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <Provider store={makeStore([char('maerin', 'Maerin', 80)], [])}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );

    expect(await screen.findByTestId('rebaseline-notice')).toHaveTextContent(
      'a designed voice does not reach a book of another language',
    );
  });
});

/* #7100 - the server gives a linked character of another language the voice she speaks with as her
   own before a new design lands (`keepLinkedVoices`), so a Re-design does not move her. */
describe('RebaselineModal — who follows after a Re-design (#7100)', () => {
  const linkTo = (bookId: string) => ({
    matchedFrom: { bookId, characterId: 'wren', bookTitle: 'the linked book', confidence: 1 },
  });
  const wren = (extra: object): Character =>
    ({ ...char('wren', 'Wren', 80), voiceId: 'wren', ...extra }) as Character;
  const design = (name: string) => ({ overrideTtsVoices: { qwen: { name } } });
  const lent = { voiceUuid: 'one-uuid', ...design('qwen-one-uuid') };
  const follower = (bookId: string) =>
    wren({
      ...linkTo(bookId),
      ...lent,
      ttsEngine: 'qwen',
      borrowedVoice: { ...lent, ttsEngine: 'qwen' },
    });
  const sibling = (n: number, title: string, language: string, row: Character): Character => ({
    ...row,
    sourceBookId: `book-${n}`,
    sourceBookTitle: title,
    sourceBookLanguage: language,
  });

  async function proposeAndRedesign(
    anchor: Character[],
    siblings: Character[],
    opened: string,
    answers: object[],
  ) {
    getSeriesCast.mockResolvedValue({ characters: siblings });
    const store = makeStore(anchor, [], {
      openBookId: opened,
      libraryBooks: [{ bookId: opened, language: 'en', languageSet: true }],
    });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId={opened} />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await screen.findByTestId('rebaseline-proposal-wren');
    for (const answer of answers) {
      designQwenVoice.mockResolvedValueOnce(answer as never);
      fireEvent.change(screen.getByTestId('rebaseline-persona-wren'), { target: { value: 'p' } });
      await act(async () => {
        fireEvent.click(screen.getByTestId('rebaseline-redesign-wren'));
      });
      await waitFor(() => expect(store.getState().rebaseline.proposals.wren.status).toBe('ready'));
    }
    return store;
  }

  async function approve(store: ReturnType<typeof makeStore>, ...written: string[]): Promise<string> {
    setVoiceOverrideLinked.mockImplementation(async (_bookId: string, characterId: string) => ({
      canonicalVoiceId: characterId,
      updated: written.map((bookId) => ({ bookId, bookTitle: bookId, characterId })),
      failed: [],
    }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(store.getState().notifications.toasts).not.toHaveLength(0));
    return store.getState().notifications.toasts[0].message;
  }

  /* A design of a row with a voice of its own gives it a new key, on the loaded book's row only. */
  const rekeyed = (uuid: string) => ({
    voiceId: `qwen-${uuid}`,
    previewUrl: `blob:${uuid}`,
    castVoices: [
      { id: 'wren', voiceId: 'wren', voiceUuid: uuid, ttsEngine: 'qwen', ...design(`qwen-${uuid}`) },
    ],
  });

  it.each([
    ['once', ['new-1']],
    ['twice', ['new-1', 'new-2']],
  ])('does not name her when the loaded book designs a new key, %s', async (_name, uuids) => {
    const one = wren({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'bf_alice' } } });
    const two = wren({ ...linkTo('book-1'), ...lent, ttsEngine: 'qwen' });
    const store = await proposeAndRedesign(
      [two],
      [sibling(1, 'Book One', 'en', one), sibling(3, 'Book Three', 'ru', follower('book-2'))],
      'book-2',
      uuids.map(rekeyed),
    );
    expect(store.getState().cast.characters[0].voiceUuid).toBe(uuids.at(-1));

    expect(screen.queryByTestId('rebaseline-follows-wren')).not.toBeInTheDocument();
    expect(await approve(store, 'book-1', 'book-2')).toContain(
      'in 2 books; books in another language kept their own voices',
    );
  });

  it('does not name her when the design keeps its key and the row plays a ready-made voice', async () => {
    const slots = { qwen: { name: 'qwen-one-uuid' }, kokoro: { name: 'bm_george' } };
    const row = { voiceUuid: 'one-uuid', ttsEngine: 'kokoro' as const, overrideTtsVoices: slots };
    const store = await proposeAndRedesign(
      [wren(row)],
      [sibling(2, 'Book Two', 'ru', wren({ ...linkTo('book-1'), ...row, borrowedVoice: row }))],
      'book-1',
      [{ voiceId: 'qwen-one-uuid', previewUrl: 'blob:again' }],
    );

    expect(screen.queryByTestId('rebaseline-follows-wren')).not.toBeInTheDocument();
    expect(await approve(store, 'book-1')).toContain(
      'in 1 book; books in another language kept their own voices',
    );
  });

  /* A design gives a row with no voice of its own no slot, so there is none to keep at the next one. */
  it('still names one linked to a row that had no voice, after two designs', async () => {
    const readyMade = wren({
      ttsEngine: 'kokoro',
      overrideTtsVoices: { kokoro: { name: 'bf_alice' } },
    });
    const store = await proposeAndRedesign(
      [readyMade],
      [
        sibling(
          2,
          'Book Two',
          'ru',
          wren({ ...linkTo('book-1'), overrideTtsVoices: { kokoro: { name: 'bf_alice' } } }),
        ),
      ],
      'book-1',
      ['a', 'b'].map((n) => ({ voiceId: `qwen-${n}`, previewUrl: `blob:${n}` })),
    );

    expect(screen.getByTestId('rebaseline-follows-wren')).toHaveTextContent(
      'Through its link, "Book Two" will play the new voice too.',
    );
    expect(await approve(store, 'book-1')).toContain(
      'linked characters in another language follow the new voice',
    );
  });
});

/* #7100 - with two rows ticked, who the other row writes gets that row's voice and follows nobody. */
describe('RebaselineModal — a linked character beside another ticked row (#7100)', () => {
  const row = (id: string, name: string, extra: object = {}): Character =>
    ({ ...char(id, name, 80), voiceId: id, ...extra }) as Character;
  const linkedToPtitsa = {
    matchedFrom: { bookId: 'book-3', characterId: 'ptitsa', bookTitle: 'Book Three', confidence: 1 },
  };
  const sibling = (n: number, title: string, language: string, c: Character): Character => ({
    ...c,
    sourceBookId: `book-${n}`,
    sourceBookTitle: title,
    sourceBookLanguage: language,
  });

  async function propose(
    anchor: Character[],
    siblings: Character[],
    opened: string,
    language: string,
  ) {
    getSeriesCast.mockResolvedValue({ characters: siblings });
    const store = makeStore(anchor, [], {
      openBookId: opened,
      libraryBooks: [{ bookId: opened, language, languageSet: true }],
    });
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId={opened} />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await screen.findByTestId('rebaseline-proposal-ptitsa');
    return store;
  }

  async function approve(
    store: ReturnType<typeof makeStore>,
    written: Record<string, Array<[string, string]>>,
  ): Promise<string> {
    setVoiceOverrideLinked.mockImplementation(async (_bookId: string, characterId: string) => ({
      canonicalVoiceId: characterId,
      updated: written[characterId].map(([bookId, id]) => ({
        bookId,
        bookTitle: bookId,
        characterId: id,
      })),
      failed: [],
    }));
    await waitFor(() => expect(screen.getByTestId('rebaseline-approve')).not.toBeDisabled());
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(store.getState().notifications.toasts).not.toHaveLength(0));
    return store.getState().notifications.toasts[0].message;
  }

  /* Open from Book Three: Ptitsa, Wren in Book One linked to her, Wren in Book Two with no link. */
  const fromBookThree = (bookTwo: object = {}) =>
    propose(
      [row('ptitsa', 'Ptitsa')],
      [
        sibling(1, 'Book One', 'ru', row('wren', 'Wren', linkedToPtitsa)),
        sibling(2, 'Book Two', 'ru', row('wren', 'Wren', bookTwo)),
      ],
      'book-3',
      'en',
    );

  it('does not name her when the other ticked row changes her from outside its members', async () => {
    const store = await fromBookThree();
    await waitFor(() => expect(designQwenVoice).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('rebaseline-follows-ptitsa')).toHaveTextContent('Wren in "Book One"');

    const other = screen.getByTestId('rebaseline-include-wren');
    expect(other).not.toBeChecked();
    await act(async () => {
      fireEvent.click(other);
    });
    await waitFor(() => expect(store.getState().rebaseline.proposals.wren.status).toBe('ready'));

    expect(screen.queryByTestId('rebaseline-follows-ptitsa')).not.toBeInTheDocument();
    expect(
      await approve(store, {
        ptitsa: [['book-3', 'ptitsa']],
        wren: [
          ['book-2', 'wren'],
          ['book-1', 'wren'],
        ],
      }),
    ).not.toContain('follow');
  });

  it('still names her when the other ticked row writes that id in another book only', async () => {
    const store = await fromBookThree({
      notLinkedTo: [{ bookId: 'book-1', characterId: 'wren' }],
    });
    await waitFor(() => expect(designQwenVoice).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('rebaseline-include-wren')).toBeChecked();

    await waitFor(() =>
      expect(screen.getByTestId('rebaseline-follows-ptitsa')).toHaveTextContent(
        'Through its link, Wren in "Book One" will play the new voice too.',
      ),
    );
    expect(
      await approve(store, { ptitsa: [['book-3', 'ptitsa']], wren: [['book-2', 'wren']] }),
    ).toContain('linked characters in another language follow the new voice');
  });

  /* The loaded book has two rows of Wren, the second linked to Ptitsa. The design of their row
     replaces them in the cast, so she is no longer the object she was at Propose. */
  it('does not name her when a design in the loaded book has replaced her row', async () => {
    const saved = { voiceUuid: 'new', overrideTtsVoices: { qwen: { name: 'qwen-new' } } };
    designQwenVoice.mockImplementation(async (_bookId: string, characterId: string) => ({
      voiceId: `qwen-${characterId}`,
      previewUrl: `blob:${characterId}`,
      ...(characterId === 'wren'
        ? {
            castVoices: ['wren', 'wren-2'].map((id) => ({
              id,
              voiceId: 'wren',
              ttsEngine: 'qwen',
              ...saved,
            })),
          }
        : {}),
    }));
    const store = await propose(
      [
        row('wren', 'Wren'),
        row('wren-2', 'Wren', { voiceId: 'wren', ...linkedToPtitsa }),
      ],
      [sibling(3, 'Book Three', 'en', row('ptitsa', 'Ptitsa'))],
      'book-2',
      'ru',
    );
    await waitFor(() => expect(designQwenVoice).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(store.getState().rebaseline.proposals.ptitsa.status).toBe('ready'));
    expect(store.getState().cast.characters[1].voiceUuid).toBe('new');

    expect(screen.queryByTestId('rebaseline-follows-ptitsa')).not.toBeInTheDocument();
    expect(
      await approve(store, {
        ptitsa: [['book-3', 'ptitsa']],
        wren: [
          ['book-2', 'wren'],
          ['book-2', 'wren-2'],
        ],
      }),
    ).not.toContain('follow');
  });
});

describe('RebaselineModal — a last voice is asked about in the dialog (plan 317 part 5)', () => {
  /* Plan 317 part 5 — the three forms of the sentence. */
  const LAST_VOICE = [
    ['1 book', { books: 1 }, 'No other character uses this voice. This changes 1 book. Change it anyway?'],
    ['3 books', { books: 3 }, 'No other character uses this voice. This changes 3 books. Change it anyway?'],
    [
      'an unreadable book',
      { books: 3, unreadable: true },
      'Castwright could not read every book, so another character may use this voice. This changes 3 books. Change it anyway?',
    ],
  ] as const;

  /* The server's answer for Marlow until the request carries the yes. */
  const askForMarlow = (lastVoice: { books: number; unreadable?: boolean }) =>
    setVoiceOverrideLinked.mockImplementation((async (...args: unknown[]) => {
      const [, characterId, , opts] = args as [string, string, unknown, unknown];
      if (characterId === 'marlow' && !opts)
        throw Object.assign(new Error('last voice'), { code: 'last_voice', ...lastVoice });
      return { canonicalVoiceId: `v_${characterId}`, updated: [], failed: [] };
    }) as never);

  async function approveOnce() {
    const store = makeStore(CHARACTERS, VOICES);
    render(
      <Provider store={store}>
        <RebaselineModalContainer bookId="book-1" />
      </Provider>,
    );
    await waitForReady();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-propose'));
    });
    await waitFor(() => expect(screen.getByTestId('rebaseline-approve')).not.toBeDisabled());
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await screen.findByTestId('rebaseline-last-voice');
    return store;
  }

  it.each(LAST_VOICE)('names it (%s), and the second press confirms', async (_label, lastVoice, sentence) => {
    askForMarlow(lastVoice);
    const store = await approveOnce();
    expect(screen.getByTestId('rebaseline-last-voice').textContent).toBe(sentence);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(store.getState().rebaseline.status).toBe('proposed');
    setVoiceOverrideLinked.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByTestId('rebaseline-approve'));
    });
    await waitFor(() => expect(store.getState().rebaseline.status).not.toBe('approving'));
    /* Only the asked row goes again, and with the yes. */
    expect(setVoiceOverrideLinked.mock.calls).toEqual([
      ['book-1', 'marlow', { engine: 'qwen', name: 'qwen-marlow' }, { confirmLastVoice: true }],
    ]);
    expect(screen.queryByTestId('rebaseline-last-voice')).not.toBeInTheDocument();
    expect(store.getState().rebaseline.appliedCount).toBe(2);
  });

  it('cancel after the question sends nothing more', async () => {
    askForMarlow({ books: 1 });
    await approveOnce();
    setVoiceOverrideLinked.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });
    expect(setVoiceOverrideLinked).not.toHaveBeenCalled();
  });
});
