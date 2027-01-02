// Pairs with docs/features/archive/10-profile-drawer.md

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { configureStore, type Middleware } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { uiSlice } from '../store/ui-slice';
import { voicesSlice, voicesActions } from '../store/voices-slice';
import { notificationsActions, notificationsSlice, selectToasts } from '../store/notifications-slice';
import { localWriter, noWriter } from '../test/persona-writers';
import { castSlice, castActions } from '../store/cast-slice';
import { analysisSlice, analysisActions } from '../store/analysis-slice';
import { castDesignSlice, castDesignActions } from '../store/cast-design-slice';
import { librarySlice } from '../store/library-slice';
import { manuscriptSlice, manuscriptActions } from '../store/manuscript-slice';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { voiceLibrarySlice, type VoiceLibraryEntry } from '../store/voice-library-slice';
import { chaptersSlice } from '../store/chapters-slice';
import { accountSlice } from '../store/account-slice';
import { configSlice } from '../store/config-slice';
import { haltActiveGeneration } from '../store/queue-thunks';
import { seedSameCardPersona } from '../test/seed-same-card-persona';
import { useAppSelector } from '../store';
import { _resetVoiceBeforeForTests } from './voice-before';
import { ProfileDrawer, type PriorMergeCandidate } from './profile-drawer';
import { persistenceMiddleware, flushBookPersistence } from '../store/persistence-middleware';
import {
  playSampleWithAutoLoad,
  playBaseVoiceSampleWithAutoLoad,
} from '../lib/play-sample-with-auto-load';
import type { BaseVoice, Character, LibraryBook, Voice } from '../lib/types';
import type { PromoteQwenVoiceResponse, SetVoiceOverrideResponse } from '../lib/api';
import { loadedPair } from '../store/loaded-book-slice.test-helpers';
import { resolveTtsVoiceForCharacter } from '../lib/tts-voice-mapping';
import { nextVoicesStamp } from '../store/voices-stamp';

vi.mock('../lib/play-sample-with-auto-load', () => ({
  playSampleWithAutoLoad: vi.fn().mockResolvedValue({ analyzerEvicted: false }),
  playBaseVoiceSampleWithAutoLoad: vi.fn().mockResolvedValue({ analyzerEvicted: false }),
}));

/* The design guard's Confirm dispatches haltActiveGeneration; stub it to a plain action so the tests assert the call. */
vi.mock('../store/queue-thunks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/queue-thunks')>()),
  haltActiveGeneration: vi.fn(() => ({ type: 'test/haltActiveGeneration' })),
}));

vi.mock('../lib/use-sample-playback', () => ({
  useSamplePlayback: () => ({
    isPlaying: false,
    currentUrl: null,
    play: vi.fn(),
    stop: vi.fn(),
    pause: vi.fn(),
  }),
}));

const setVoiceOverride = vi.fn(
  (
    _voiceId: string,
    _override: BaseVoice | null,
    _opts?: { scope?: string; bookId?: string },
  ): Promise<SetVoiceOverrideResponse> => Promise.resolve({}),
);
const getVoices = vi.fn((_args?: unknown) => Promise.resolve({ voices: [] as Voice[] }));
const generateVoiceStyle = vi.fn((_bookId: string, _characterId: string) =>
  Promise.resolve({ voiceStyle: 'a bright, confident teenage voice' }),
);
const designQwenVoice = vi.fn((_bookId: string, _characterId: string, _args?: unknown) =>
  Promise.resolve({
    voiceId: 'qwen-halloran',
    previewUrl: '/audio/voices/char-halloran-qwen3-tts-0.6b-mock.mp3',
  }),
);
const fetchDesignedPersona = vi.fn((_bookId: string, _characterId: string) =>
  Promise.resolve({ instruct: '' }),
);
/* Plan 161 — the A/B compare modal promotes the preview on approve. */
const promoteQwenVoice = vi.fn(
  (_bookId: string, _characterId: string, args?: unknown): Promise<PromoteQwenVoiceResponse> =>
    Promise.resolve({
      voiceId: String(
        (args as { previewVoiceId?: string })?.previewVoiceId ?? 'qwen-halloran',
      ).replace(/-preview$/, ''),
      url: '/audio/voices/char-halloran-qwen3-tts-0.6b-mock.mp3',
    }),
);
/* #6391 — the cast save's answer. */
const putBookState = vi.fn((_bookId: string, _body: unknown) =>
  Promise.resolve<unknown>({ revision: {} }),
);
/* #4040 — the post-redesign variant refresh re-reads the book. */
const getBookState = vi.fn((_bookId: string) => Promise.resolve(null as unknown));
const discardQwenPreview = vi.fn((_bookId: string, _characterId: string, _args?: unknown) =>
  Promise.resolve(),
);
/* fs-38 Wave 1, Task 16 — "My voices" picker + "Save to my voices". */
const assignLibraryVoice = vi.fn(
  (_voiceUuid: string, _args: { bookId: string; characterId: string }) =>
    Promise.resolve<{ updated: number; written: ('qwen' | 'coqui')[]; warning?: string }>({
      updated: 1,
      written: ['qwen'],
    }),
);
/* GATE 1, owner-decided [DELTA-I5] — the "Remove voice" wire call. */
const unassignLibraryVoice = vi.fn(
  (_voiceUuid: string, _args: { bookId: string; characterId: string }) =>
    Promise.resolve<{ cleared: ('qwen' | 'coqui')[] }>({ cleared: ['qwen', 'coqui'] }),
);
let listVoiceLibraryResult: unknown[] = [];
const listVoiceLibrary = vi.fn(() => Promise.resolve({ voices: listVoiceLibraryResult }));
const promoteToLibrary = vi.fn((_args: { bookId: string; characterId: string; name: string }) =>
  Promise.resolve({ voiceUuid: 'lib-new', name: 'New' }),
);
vi.mock('../lib/api', () => ({
  api: {
    assignLibraryVoice: (voiceUuid: string, args: { bookId: string; characterId: string }) =>
      assignLibraryVoice(voiceUuid, args),
    unassignLibraryVoice: (voiceUuid: string, args: { bookId: string; characterId: string }) =>
      unassignLibraryVoice(voiceUuid, args),
    promoteToLibrary: (args: { bookId: string; characterId: string; name: string }) =>
      promoteToLibrary(args),
    listVoiceLibrary: () => listVoiceLibrary(),
    /* Forward exactly the args received — a 2-arg call stays 2-arg so the
       existing override-write assertions (toHaveBeenCalledWith(id, null))
       keep matching after the optional scope arg landed. */
    setVoiceOverride: (...args: unknown[]) =>
      (setVoiceOverride as unknown as (...a: unknown[]) => Promise<void>)(...args),
    getVoices: (args?: unknown) => getVoices(args),
    generateVoiceStyle: (bookId: string, characterId: string) =>
      generateVoiceStyle(bookId, characterId),
    designQwenVoice: (bookId: string, characterId: string, args?: unknown) =>
      designQwenVoice(bookId, characterId, args),
    fetchDesignedPersona: (bookId: string, characterId: string) =>
      fetchDesignedPersona(bookId, characterId),
    promoteQwenVoice: (bookId: string, characterId: string, args?: unknown) =>
      promoteQwenVoice(bookId, characterId, args),
    getBookState: (bookId: string) => getBookState(bookId),
    putBookState: (bookId: string, body: unknown) => putBookState(bookId, body),
    discardQwenPreview: (bookId: string, characterId: string, args?: unknown) =>
      discardQwenPreview(bookId, characterId, args),
  },
}));

interface StoreSetup {
  baseVoices?: BaseVoice[];
  voices?: Voice[];
  libraryBook?: LibraryBook;
  myVoices?: VoiceLibraryEntry[];
  /* A failed earlier load: `error` with no entries (#5053). */
  libraryStatus?: 'error';
}

/* The whole-cast actions of a test that the autosave sends to the server. */
const savedCastActions: string[] = [];
const recordCastSaves: Middleware = () => (next) => (action) => {
  const { type, meta } = action as { type: string; meta?: { routeBacked?: boolean } };
  if (/^cast\/(updateCharacter|setCharacters)$/.test(type) && !meta?.routeBacked) savedCastActions.push(type);
  /* The autosave's answer, when a test gives it one. */
  if (type === 'persistence/flushBook' && bookSave.failed) {
    next(notificationsActions.pushToast({ kind: 'error', message: 'autosave failed', dedupeKey: 'book-persist-failed:book-1' }));
    return Promise.resolve({ failedSlices: ['cast'] });
  }
  return next(action);
};
const bookSave = { failed: false };

function makeStore({ baseVoices, voices, libraryBook, myVoices, libraryStatus }: StoreSetup = {}) {
  const store = configureStore({
    middleware: (defaults) => defaults().concat(recordCastSaves),
    reducer: {
      ui: uiSlice.reducer,
      voices: voicesSlice.reducer,
      cast: castSlice.reducer,
      castDesign: castDesignSlice.reducer,
      library: librarySlice.reducer,
      voiceLibrary: voiceLibrarySlice.reducer,
      analysis: analysisSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      notifications: notificationsSlice.reducer,
      account: accountSlice.reducer,
    },
    preloadedState: {
      /* #3519 — the slices hold the book the drawer is opened on. */
      loadedBook: loadedPair({ bookId: 'book-1' }),
      voiceLibrary: {
        ...voiceLibrarySlice.getInitialState(),
        /* Preloaded entries mean the library has loaded: entries with an
           `idle` status is a state production never has. */
        ...(myVoices
          ? { entries: myVoices, status: 'ready' as const, lastFetchedAt: Date.now() }
          : {}),
        ...(libraryStatus ? { status: libraryStatus } : {}),
      },
    },
  });
  if (baseVoices) store.dispatch(voicesActions.hydrateBaseVoices(baseVoices));
  if (voices) store.dispatch(voicesActions.hydrate({ voices }, nextVoicesStamp()));
  if (libraryBook) store.dispatch(librarySlice.actions.addBook(libraryBook));
  return store;
}

/* What the drawer remembers per tab must not reach the next test. */
beforeEach(() => _resetVoiceBeforeForTests());

function renderDrawer(
  character: Character,
  extra: {
    mergeCandidates?: Character[];
    mergeCandidatesPrior?: PriorMergeCandidate[];
    onMerge?: (sourceId: string, targetId: string) => Promise<void>;
    onLinkPrior?: (
      sourceId: string,
      targetBookId: string,
      targetCharacterId: string,
    ) => Promise<void>;
    onUnlinkAlias?: (
      sourceCharacterId: string,
      aliasName: string,
      destination: { mode: 'split' } | { mode: 'move'; targetCharacterId: string },
    ) => Promise<void>;
    onAddAlias?: (characterId: string, aliasName: string) => Promise<void>;
    onRename?: (characterId: string, name: string) => void;
    voice?: Voice;
    baseVoices?: BaseVoice[];
    voices?: Voice[];
    duplicateOther?: { name: string; bookTitle: string } | null;
    onReviewDuplicate?: () => void;
    renderedFallbackEngine?: string | null;
    bookId?: string;
    libraryBook?: LibraryBook;
    onReassignLines?: (characterId: string) => void;
    myVoices?: VoiceLibraryEntry[];
    libraryStatus?: 'error';
    onSave?: (next: Character, meta: { hadConflict: boolean }) => void;
    onLock?: (character: Character) => void;
    /* Render the drawer from the store's live cast row (as layout.tsx does)
       rather than a static prop, so slot mirrors reach it. */
    live?: boolean;
    /* Other rows of the book's cast, already in the store when the drawer opens. */
    castRows?: Character[];
  } = {},
) {
  const store = makeStore({
    baseVoices: extra.baseVoices,
    voices: extra.voices,
    libraryBook: extra.libraryBook,
    myVoices: extra.myVoices,
    libraryStatus: extra.libraryStatus,
  });
  if (extra.live || extra.castRows) {
    store.dispatch(castActions.setCharacters([...(extra.castRows ?? []), character]));
  }
  function LiveCharacter({ children }: { children: (c: Character) => React.ReactElement }) {
    const row = useAppSelector((s) => s.cast.characters.find((c) => c.id === character.id));
    return children(row ?? character);
  }
  return {
    store,
    ...render(
      <Provider store={store}>
        <LiveCharacter>
          {(liveCharacter) => (
            <ProfileDrawer
              character={extra.live ? liveCharacter : character}
              bookId={extra.bookId}
              voice={extra.voice}
              onClose={() => {}}
              onSave={extra.onSave ?? (() => {})}
              onLock={extra.onLock ?? (() => {})}
              mergeCandidates={extra.mergeCandidates}
              mergeCandidatesPrior={extra.mergeCandidatesPrior}
              onMerge={extra.onMerge}
              onLinkPrior={extra.onLinkPrior}
              onUnlinkAlias={extra.onUnlinkAlias}
              onAddAlias={extra.onAddAlias}
              onRename={extra.onRename}
              duplicateOther={extra.duplicateOther}
              onReviewDuplicate={extra.onReviewDuplicate}
              renderedFallbackEngine={extra.renderedFallbackEngine}
              onReassignLines={extra.onReassignLines}
            />
          )}
        </LiveCharacter>
      </Provider>,
    ),
  };
}

const evidenceLongFirst = [
  {
    quote: 'A long-form excerpt that the analyzer marks as the voice-cloning sample.',
    note: 'long',
  },
  { quote: 'A medium-length quote for tonal context.', note: 'medium' },
  { quote: 'Short quip.', note: 'short' },
];

const baseChar: Character = {
  id: 'halloran',
  name: 'Captain Halloran',
  role: 'Captain',
  color: 'halloran',
  lines: 100,
  scenes: 5,
};

/* The drawer is itself a role="dialog" (#5997), so a picker opened inside it is
   the OTHER dialog on the page. */
const pickerDialog = () =>
  screen
    .getAllByRole('dialog')
    .find((d) => d.getAttribute('data-tour-id') !== 'profile-drawer') as HTMLElement;

describe('ProfileDrawer dialog semantics (#5997)', () => {
  it('is a dialog named for the character, and not aria-modal (the top bar stays interactive)', () => {
    renderDrawer({ ...baseChar });
    const dialog = screen.getByRole('dialog', { name: 'Captain Halloran profile' });
    expect(dialog).not.toHaveAttribute('aria-modal');
  });

  it('is not an <aside> (ARIA in HTML does not allow role="dialog" on aside; axe aria-allowed-role)', () => {
    renderDrawer({ ...baseChar });
    const dialog = screen.getByRole('dialog', { name: 'Captain Halloran profile' });
    expect(dialog.tagName).not.toBe('ASIDE');
  });
});

describe('ProfileDrawer sticky header', () => {
  it('blurs content scrolling under the header (dark-mode bg-white/95 is ~8% opaque)', () => {
    renderDrawer({ ...baseChar });
    const header = screen.getByLabelText('Close').closest('.sticky');
    expect(header?.className).toContain('backdrop-blur-md');
  });
});

describe('ProfileDrawer evidence rendering', () => {
  it('renders the first 3 evidence quotes by default, in array order', () => {
    renderDrawer({ ...baseChar, evidence: evidenceLongFirst });

    /* All three quotes visible — no "Show more" needed. */
    expect(screen.getByText(evidenceLongFirst[0].quote)).toBeTruthy();
    expect(screen.getByText(evidenceLongFirst[1].quote)).toBeTruthy();
    expect(screen.getByText(evidenceLongFirst[2].quote)).toBeTruthy();

    /* The drawer trusts the server-provided order (longest-first); the
       UI does NOT re-sort. Verify by reading the rendered blockquote
       elements in DOM order. */
    const blockquotes = document.querySelectorAll('blockquote');
    const texts = Array.from(blockquotes).map((b) => b.textContent);
    expect(texts).toEqual(evidenceLongFirst.map((e) => e.quote));
  });

  it('hides quotes beyond the first 3 behind a "Show more" affordance', () => {
    const extras = [
      ...evidenceLongFirst,
      { quote: 'Fourth quote, only revealed after expand.', note: 'extra' },
    ];
    renderDrawer({ ...baseChar, evidence: extras });

    /* Fourth quote not in the DOM yet. */
    expect(screen.queryByText(extras[3].quote)).toBeNull();

    /* The toggle button shows the residual count. */
    const toggle = screen.getByRole('button', { name: /\+ Show 1 more/i });
    fireEvent.click(toggle);

    expect(screen.getByText(extras[3].quote)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Show fewer/i })).toBeTruthy();
  });

  it('does not render the toggle when the character has exactly 3 quotes', () => {
    renderDrawer({ ...baseChar, evidence: evidenceLongFirst });
    expect(screen.queryByRole('button', { name: /Show \d+ more/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Show fewer/i })).toBeNull();
  });
});

describe('ProfileDrawer Qwen emotion-variant persistence (regression)', () => {
  /* Designing a whisper variant persists `overrideTtsVoices.qwen.variants` to
     cast.json server-side. The drawer's Save handler then rebuilt the qwen slot
     as a bare `{ name }` — dropping `variants` — and onSave → setCharacters →
     persist wrote the whole cast back WITHOUT the variant, erasing the
     server-written whisper variant from disk on the next Save. This guards the
     fix: Save must preserve the existing qwen slot (variants included). */
  it('preserves designed emotion variants in the qwen slot on Save', () => {
    const onSave = vi.fn();
    const character: Character = {
      ...baseChar,
      id: 'marlow',
      name: 'Marlow Halden',
      voiceId: 'marlow',
      ttsEngine: 'qwen',
      voiceStyle: 'a charming, smooth-talking teenage boy',
      overrideTtsVoices: {
        qwen: { name: 'qwen-marlow', variants: { whisper: { name: 'qwen-marlow__whisper' } } },
      },
    };
    const store = makeStore();
    render(
      <Provider store={store}>
        <ProfileDrawer
          character={character}
          voice={undefined}
          onClose={() => {}}
          onSave={onSave}
          onLock={() => {}}
        />
      </Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));

    expect(onSave).toHaveBeenCalledTimes(1);
    const next = onSave.mock.calls[0][0] as Character;
    expect(next.overrideTtsVoices?.qwen).toEqual({
      name: 'qwen-marlow',
      variants: { whisper: { name: 'qwen-marlow__whisper' } },
    });
  });
});

describe('ProfileDrawer cast roster (merge + aliases)', () => {
  const wren: Character = {
    id: 'wren',
    name: 'Wren',
    role: 'protagonist',
    color: 'eliza',
    lines: 5,
    scenes: 2,
  };
  const wrenFoster: Character = {
    id: 'wren-sparrow',
    name: 'Wren Sparrow',
    role: 'protagonist',
    color: 'eliza',
    lines: 12,
    scenes: 4,
  };
  const marlow: Character = {
    id: 'marlow',
    name: 'Marlow Halden',
    role: 'sidekick',
    color: 'halloran',
    lines: 7,
    scenes: 3,
  };

  it('renders aliases as chips when the character already has merge history', () => {
    renderDrawer({ ...wrenFoster, aliases: ['Wren', 'Foster'] });
    /* "Also known as" header is shown plus a pill per alias. */
    expect(screen.getByText(/Also known as/i)).toBeTruthy();
    expect(screen.getByText('Wren')).toBeTruthy();
    expect(screen.getByText('Foster')).toBeTruthy();
  });

  it('hides the merge button when no candidates or onMerge handler are provided', () => {
    renderDrawer(wren);
    /* No expandable picker, no merge button. */
    expect(screen.queryByRole('button', { name: /Merge .* into another character/i })).toBeNull();
  });

  it('opens the picker, calls onMerge with (source, target), and surfaces errors', async () => {
    const onMerge = vi.fn().mockResolvedValueOnce(undefined);
    renderDrawer(wren, { mergeCandidates: [wrenFoster, marlow], onMerge });

    /* Toggle the merge card open. */
    fireEvent.click(screen.getByRole('button', { name: /Merge Wren into another character/i }));

    /* Open the SearchablePicker popover off the merge-target trigger. */
    fireEvent.click(screen.getByRole('button', { name: /Merge target/i }));
    /* Pick the survivor by clicking its row inside the portalled dialog. */
    fireEvent.click(screen.getByRole('option', { name: /Wren Sparrow/i }));
    /* Confirmation sentence appears once a target is picked. */
    expect(screen.getByText(/folded into/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Merge$/i }));
    /* Microtask flush so the async onMerge call resolves. */
    await Promise.resolve();
    expect(onMerge).toHaveBeenCalledWith('wren', 'wren-sparrow');
  });

  it('surfaces an error message when onMerge rejects', async () => {
    const onMerge = vi.fn().mockRejectedValueOnce(new Error('Server said no.'));
    renderDrawer(wren, { mergeCandidates: [wrenFoster], onMerge });
    fireEvent.click(screen.getByRole('button', { name: /Merge Wren into another character/i }));
    fireEvent.click(screen.getByRole('button', { name: /Merge target/i }));
    fireEvent.click(screen.getByRole('option', { name: /Wren Sparrow/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Merge$/i }));
    /* Let the rejected promise settle before assertions. */
    await Promise.resolve();
    await Promise.resolve();
    expect(await screen.findByText(/Server said no\./)).toBeTruthy();
  });

  it('typeahead narrows the picker list to the searched character', async () => {
    const onMerge = vi.fn().mockResolvedValueOnce(undefined);
    renderDrawer(wren, { mergeCandidates: [wrenFoster, marlow], onMerge });
    fireEvent.click(screen.getByRole('button', { name: /Merge Wren into another character/i }));
    fireEvent.click(screen.getByRole('button', { name: /Merge target/i }));
    const searchInput = screen.getByPlaceholderText('Search character…');
    fireEvent.change(searchInput, { target: { value: 'sparrow' } });
    /* Scope to the picker dialog — the drawer also renders native
       <select>s (gender, age) whose <option>s share the option role. */
    const dialog = pickerDialog();
    const options = within(dialog).getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent(/Wren Sparrow/i);
    fireEvent.click(options[0]);
    fireEvent.click(screen.getByRole('button', { name: /^Merge$/i }));
    await Promise.resolve();
    expect(onMerge).toHaveBeenCalledWith('wren', 'wren-sparrow');
  });
});

describe('ProfileDrawer manual continuity link (prior-series optgroup)', () => {
  const hartwell: Character = {
    id: 'hartwell-brennan-vale',
    name: 'Hartwell Brennan Vale',
    role: 'character',
    color: 'eliza',
    lines: 271,
    scenes: 9,
  };
  const inBookSibling: Character = {
    id: 'wren-sparrow',
    name: 'Wren Sparrow',
    role: 'protagonist',
    color: 'eliza',
    lines: 12,
    scenes: 4,
  };
  const priorHart: PriorMergeCandidate = {
    id: 'hart',
    name: 'Hart',
    bookId: 'the Hollow Tide_1',
    bookTitle: 'The Hollow Tide',
  };
  const priorMarlow: PriorMergeCandidate = {
    id: 'marlow',
    name: 'Marlow',
    bookId: 'the Hollow Tide_1',
    bookTitle: 'The Hollow Tide',
  };

  it('renders the merge button when only prior candidates are available (no in-book siblings)', () => {
    /* The user might be on a tiny scene with just one new character —
       no in-book candidates, but prior series characters exist. The
       manual-link affordance must still surface. */
    renderDrawer(hartwell, { mergeCandidatesPrior: [priorHart], onLinkPrior: vi.fn() });
    expect(
      screen.getByRole('button', { name: /Merge Hartwell into another character/i }),
    ).toBeTruthy();
  });

  it('renders both groups under the prior-books separator when both sets are non-empty', () => {
    renderDrawer(hartwell, {
      mergeCandidates: [inBookSibling],
      mergeCandidatesPrior: [priorHart],
      onMerge: vi.fn(),
      onLinkPrior: vi.fn(),
    });
    fireEvent.click(screen.getByRole('button', { name: /Merge Hartwell into another character/i }));
    fireEvent.click(screen.getByRole('button', { name: /Merge target/i }));
    const dialog = pickerDialog();
    /* The prior-books separator labels the second group. */
    expect(within(dialog).getByText('From prior books in this series')).toBeInTheDocument();
    /* Both options reachable inside the portalled popover. */
    expect(within(dialog).getByRole('option', { name: /Wren Sparrow/ })).toBeTruthy();
    expect(within(dialog).getByRole('option', { name: /Hart.*The Hollow Tide/i })).toBeTruthy();
  });

  it('routes a prior-option pick to onLinkPrior with (sourceId, targetBookId, targetCharacterId) and a "Link" button label', async () => {
    const onLinkPrior = vi.fn().mockResolvedValueOnce(undefined);
    renderDrawer(hartwell, {
      mergeCandidates: [inBookSibling],
      mergeCandidatesPrior: [priorHart, priorMarlow],
      onMerge: vi.fn(),
      onLinkPrior,
    });
    fireEvent.click(screen.getByRole('button', { name: /Merge Hartwell into another character/i }));
    fireEvent.click(screen.getByRole('button', { name: /Merge target/i }));
    /* Click the second prior row (Marlow) — picker fires onPickRosterEntry
       which writes `prior:1` to mergeTargetId. */
    fireEvent.click(screen.getByRole('option', { name: /Marlow.*The Hollow Tide/i }));
    /* Confirmation copy shifts to the link wording when a prior is picked. */
    expect(screen.getByText(/linked as the same person as/i)).toBeTruthy();
    /* Button label flips from "Merge" to "Link" when a prior is selected. */
    fireEvent.click(screen.getByRole('button', { name: /^Link$/i }));
    await Promise.resolve();
    expect(onLinkPrior).toHaveBeenCalledWith(
      'hartwell-brennan-vale',
      'the Hollow Tide_1',
      'marlow',
    );
  });

  it('still routes an in-book pick to onMerge when both groups are present', async () => {
    const onMerge = vi.fn().mockResolvedValueOnce(undefined);
    const onLinkPrior = vi.fn();
    renderDrawer(hartwell, {
      mergeCandidates: [inBookSibling],
      mergeCandidatesPrior: [priorHart],
      onMerge,
      onLinkPrior,
    });
    fireEvent.click(screen.getByRole('button', { name: /Merge Hartwell into another character/i }));
    fireEvent.click(screen.getByRole('button', { name: /Merge target/i }));
    fireEvent.click(screen.getByRole('option', { name: /Wren Sparrow/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Merge$/i }));
    await Promise.resolve();
    expect(onMerge).toHaveBeenCalledWith('hartwell-brennan-vale', 'wren-sparrow');
    expect(onLinkPrior).not.toHaveBeenCalled();
  });

  it('hides the merge button entirely when both groups are empty', () => {
    renderDrawer(hartwell, {
      mergeCandidates: [],
      mergeCandidatesPrior: [],
      onMerge: vi.fn(),
      onLinkPrior: vi.fn(),
    });
    expect(screen.queryByRole('button', { name: /Merge .* into another character/i })).toBeNull();
  });

  it('surfaces an error when onLinkPrior rejects', async () => {
    const onLinkPrior = vi.fn().mockRejectedValueOnce(new Error('Cross-series link refused.'));
    renderDrawer(hartwell, {
      mergeCandidatesPrior: [priorHart],
      onLinkPrior,
    });
    fireEvent.click(screen.getByRole('button', { name: /Merge Hartwell into another character/i }));
    fireEvent.click(screen.getByRole('button', { name: /Merge target/i }));
    fireEvent.click(screen.getByRole('option', { name: /Hart.*The Hollow Tide/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Link$/i }));
    await Promise.resolve();
    await Promise.resolve();
    await waitFor(() => {
      expect(screen.getByText(/Cross-series link refused\./)).toBeTruthy();
    });
  });
});

describe('ProfileDrawer rename + promote alias', () => {
  it('reveals the name input on Rename and fires onRename on Enter', () => {
    const onRename = vi.fn();
    renderDrawer({ ...baseChar }, { onRename });
    fireEvent.click(screen.getByRole('button', { name: /Rename character/i }));
    const input = screen.getByLabelText('Character name') as HTMLInputElement;
    expect(input.value).toBe('Captain Halloran');
    fireEvent.change(input, { target: { value: 'Admiral Halloran' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRename).toHaveBeenCalledWith('halloran', 'Admiral Halloran');
  });

  it('rejects an empty name without calling onRename', () => {
    const onRename = vi.fn();
    renderDrawer({ ...baseChar }, { onRename });
    fireEvent.click(screen.getByRole('button', { name: /Rename character/i }));
    const input = screen.getByLabelText('Character name');
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRename).not.toHaveBeenCalled();
    expect(screen.getByText(/Name cannot be empty/i)).toBeTruthy();
  });

  it('promotes an alias to the primary name via the chip star', () => {
    const onRename = vi.fn();
    renderDrawer({ ...baseChar, aliases: ['Cap'] }, { onRename });
    fireEvent.click(screen.getByRole('button', { name: /Make Cap the primary name/i }));
    expect(onRename).toHaveBeenCalledWith('halloran', 'Cap');
  });

  it('hides both affordances when onRename is not provided', () => {
    renderDrawer({ ...baseChar, aliases: ['Cap'] });
    expect(screen.queryByRole('button', { name: /Rename character/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Make Cap the primary name/i })).toBeNull();
  });

  it('hides rename for a background bucket character', () => {
    renderDrawer(
      { ...baseChar, id: 'unknown-male', name: 'Unknown male', aliases: ['Cap'] },
      { onRename: vi.fn() },
    );
    expect(screen.queryByRole('button', { name: /Rename character/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Make Cap the primary name/i })).toBeNull();
  });
});

describe('ProfileDrawer Play sample (auto-load path)', () => {
  const brann: Character = {
    id: 'brann',
    name: 'Brann',
    role: 'Telepath',
    color: 'halloran',
    lines: 426,
    scenes: 12,
    evidence: [{ quote: 'Brann provides the necessary pressure and support.', note: 'long' }],
  };

  it('routes Play through the auto-load helper, not raw api.getVoiceSample', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    vi.mocked(playSampleWithAutoLoad).mockResolvedValueOnce({ analyzerEvicted: false });
    render(
      <Provider store={makeStore()}>
        <ProfileDrawer
          character={brann}
          voice={undefined}
          onClose={() => {}}
          onSave={() => {}}
          onLock={() => {}}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Play 12s sample/i }));
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    /* The voiceId for an unmatched character is namespaced char-<id> so
       cached sample files for the library voice can't collide with the
       in-progress character voice. */
    expect(vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args.voiceId).toBe('char-brann');
  });

  it('surfaces the inline eviction banner when the helper reports the analyzer was unloaded', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    vi.mocked(playSampleWithAutoLoad).mockImplementationOnce(async ({ onStatus }) => {
      /* Drive the same status sequence prepareSidecar would emit on a
         cold-start path: evict → load-tts → synth. */
      onStatus?.('evicting', { analyzerEvicted: false });
      onStatus?.('loading-tts', { analyzerEvicted: true });
      onStatus?.('synthesizing', { analyzerEvicted: true });
      return { analyzerEvicted: true };
    });
    render(
      <Provider store={makeStore()}>
        <ProfileDrawer
          character={brann}
          voice={undefined}
          onClose={() => {}}
          onSave={() => {}}
          onLock={() => {}}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Play 12s sample/i }));
    expect(
      await screen.findByText(/Analyzer unloaded to free VRAM for the voice engine\./),
    ).toBeTruthy();
  });

  it('renders the helper error in the drawer when prep or synth fails', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    vi.mocked(playSampleWithAutoLoad).mockRejectedValueOnce(
      new Error('TTS sidecar process is not running. Launch the app via start-app.ps1.'),
    );
    render(
      <Provider store={makeStore()}>
        <ProfileDrawer
          character={brann}
          voice={undefined}
          onClose={() => {}}
          onSave={() => {}}
          onLock={() => {}}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Play 12s sample/i }));
    expect(await screen.findByText(/TTS sidecar process is not running\./)).toBeTruthy();
  });

  it('routes a gradient-swatch click through the same auto-load helper', async () => {
    /* Regression for the bug where the drawer's big circle had no
       onSelect wired — the hover overlay promised playback but clicking
       did nothing. After the fix, clicking the swatch is an alternate
       trigger for the same sample synth as the "Play 12s sample" pill. */
    vi.mocked(playSampleWithAutoLoad).mockClear();
    vi.mocked(playSampleWithAutoLoad).mockResolvedValueOnce({ analyzerEvicted: false });
    render(
      <Provider store={makeStore()}>
        <ProfileDrawer
          character={brann}
          voice={undefined}
          onClose={() => {}}
          onSave={() => {}}
          onLock={() => {}}
        />
      </Provider>,
    );
    /* The unmatched character has no library Voice, so the swatch falls
       back to its default voice-named accessible label. We match by
       prefix because the label suffix depends on whether a voice is
       present. */
    fireEvent.click(screen.getByRole('button', { name: /^Play sample for/i }));
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    expect(vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args.voiceId).toBe('char-brann');
  });

  it("prefers the character's own voiceUuid over a stale/foreign one on the matched library voice (Qwen)", async () => {
    /* Regression: `stagedVoiceUuid` (the top of the fallback chain) is
       seeded ONCE at mount from `character.voiceUuid ?? voice?.voiceUuid`
       and nothing re-syncs it afterward. So the only way `character.voiceUuid`
       vs `voice?.voiceUuid` ordering actually matters is when BOTH are
       absent at mount (stagedVoiceUuid stays undefined) and the `character`
       prop is later updated in place — e.g. the parent's cast refetches
       while the drawer stays open — to carry a real voiceUuid, while
       `voice` (a derived, cross-book lookup — the same collision class
       cast.tsx's playSampleFor was fixed for) still carries an unrelated,
       stale/foreign one. The character's fresh, unambiguous voiceUuid must
       win. Mirrors the equivalent fix in src/views/cast.tsx's playSampleFor. */
    const qwenCharNoUuidYet: Character = {
      ...brann,
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-brann' } },
    };
    const foreignVoiceNoUuidYet: Voice = {
      id: 'brann',
      character: 'Brann',
      bookTitle: 'Some Other Book',
      bookId: 'other-book',
      attributes: [],
      gradient: ['#000', '#fff'],
      usedIn: 1,
      source: 'library',
      ttsVoice: { provider: 'qwen', name: 'qwen-brann', description: 'Designed voice' },
    };
    vi.mocked(playSampleWithAutoLoad).mockClear();
    vi.mocked(playSampleWithAutoLoad).mockResolvedValueOnce({ analyzerEvicted: false });
    const { rerender } = render(
      <Provider store={makeStore()}>
        <ProfileDrawer
          character={qwenCharNoUuidYet}
          voice={foreignVoiceNoUuidYet}
          onClose={() => {}}
          onSave={() => {}}
          onLock={() => {}}
        />
      </Provider>,
    );
    /* Same component instance, updated props: the character's own cast.json
       now carries its real voiceUuid; the matched library voice (an
       unrelated book's same-id entry) carries a different, foreign one. */
    rerender(
      <Provider store={makeStore()}>
        <ProfileDrawer
          character={{ ...qwenCharNoUuidYet, voiceUuid: 'own-uuid-correct' }}
          voice={{ ...foreignVoiceNoUuidYet, voiceUuid: 'foreign-uuid-from-other-book' }}
          onClose={() => {}}
          onSave={() => {}}
          onLock={() => {}}
        />
      </Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Play 12s sample/i }));
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    const args = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
    expect(args.voice.voiceUuid).toBe('own-uuid-correct');
  });
});

describe('ProfileDrawer downgrade to background bucket', () => {
  /* Rescuer-shaped fixture mirroring the screenshot the user filed: a
     descriptor-named speaker the auto-fold missed (≥3 lines) that the user
     wants to manually downgrade. */
  const rescuer: Character = {
    id: 'rescuer',
    name: 'Rescuer',
    role: 'background',
    color: 'halloran',
    lines: 26,
    scenes: 2,
  };
  const unknownMale: Character = {
    id: 'unknown-male',
    name: 'Unknown male',
    role: 'background',
    color: 'narrator',
    lines: 129,
    scenes: 6,
  };

  it('fires onMerge with the bucket id when "Unknown male" is clicked', async () => {
    const onMerge = vi.fn().mockResolvedValueOnce(undefined);
    renderDrawer(rescuer, { onMerge });
    fireEvent.click(screen.getByRole('button', { name: /Downgrade to Unknown male/i }));
    /* Flush the awaited onMerge call. */
    await Promise.resolve();
    expect(onMerge).toHaveBeenCalledWith('rescuer', 'unknown-male');
  });

  it('fires onMerge with the female bucket id when "Unknown female" is clicked', async () => {
    const onMerge = vi.fn().mockResolvedValueOnce(undefined);
    renderDrawer(rescuer, { onMerge });
    fireEvent.click(screen.getByRole('button', { name: /Downgrade to Unknown female/i }));
    await Promise.resolve();
    expect(onMerge).toHaveBeenCalledWith('rescuer', 'unknown-female');
  });

  it('shows the downgrade buttons even when the cast has no other merge candidates', () => {
    const onMerge = vi.fn();
    /* No mergeCandidates → the regular merge picker is hidden. Downgrade
       buttons must still be reachable, because the server creates the
       bucket on the fly. */
    renderDrawer(rescuer, { onMerge });
    expect(
      screen.queryByRole('button', { name: /Merge Rescuer into another character/i }),
    ).toBeNull();
    expect(screen.getByRole('button', { name: /Downgrade to Unknown male/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Downgrade to Unknown female/i })).toBeTruthy();
  });

  it('hides the downgrade buttons for the bucket character itself', () => {
    const onMerge = vi.fn();
    renderDrawer(unknownMale, { onMerge });
    expect(screen.queryByRole('button', { name: /Downgrade to Unknown male/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Downgrade to Unknown female/i })).toBeNull();
  });

  it('hides the downgrade buttons when no onMerge handler is wired', () => {
    renderDrawer(rescuer);
    expect(screen.queryByRole('button', { name: /Downgrade to Unknown male/i })).toBeNull();
  });

  it('surfaces the server error when the downgrade merge rejects', async () => {
    const onMerge = vi.fn().mockRejectedValueOnce(new Error('Disk full.'));
    renderDrawer(rescuer, { onMerge });
    fireEvent.click(screen.getByRole('button', { name: /Downgrade to Unknown male/i }));
    await Promise.resolve();
    await Promise.resolve();
    expect(await screen.findByText(/Disk full\./)).toBeTruthy();
  });
});

describe('ProfileDrawer model-voice override picker', () => {
  const brann: Character = {
    id: 'brann',
    name: 'Brann',
    role: 'protagonist',
    color: 'eliza',
    lines: 50,
    scenes: 5,
    gender: 'male',
    ageRange: 'teen',
    ttsEngine: 'coqui',
  };
  /* The row holds its own picks; the drawer reads them there, not on the card (#6259). */
  const withPicks = (voice: Voice): Character => ({
    ...brann,
    overrideTtsVoices: voice.overrideTtsVoices ?? undefined,
  });

  const brannVoice: Voice = {
    id: 'v_brann',
    character: 'Brann',
    bookTitle: 'Book One',
    bookId: 'b1',
    attributes: ['Male', 'Teen'],
    gradient: ['#3C194F', '#0F0E0D'],
    usedIn: 1,
    source: 'current',
    ttsVoice: { provider: 'coqui', name: 'Aaron Dreschner', description: 'Mid · Male' },
  };

  const baseCatalog: BaseVoice[] = [
    { engine: 'coqui', name: 'Asya Anara' },
    { engine: 'coqui', name: 'Damien Black' },
    { engine: 'gemini', name: 'Charon' },
  ];

  it('renders engine tabs (one per available engine) and labels the Auto trigger with the resolved voice', async () => {
    renderDrawer(brann, { voice: brannVoice, voices: [brannVoice], baseVoices: baseCatalog });
    const trigger = await screen.findByRole('button', { name: /Model voice override/i });
    /* The trigger button shows the Auto label until the user picks an
       explicit override — same content the legacy <select>'s auto
       <option> carried. */
    expect(trigger).toHaveTextContent(
      `Auto — currently Coqui · ${resolveTtsVoiceForCharacter(brann, 'coqui').name}`,
    );
    expect(screen.getByRole('tab', { name: /Coqui/i })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Gemini/i })).toBeTruthy();
  });

  it('persists an override via api.setVoiceOverride when the user picks a base voice', async () => {
    setVoiceOverride.mockClear();
    renderDrawer(brann, { voice: brannVoice, voices: [brannVoice], baseVoices: baseCatalog });
    const trigger = await screen.findByRole('button', { name: /Model voice override/i });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('option', { name: /Asya Anara/ }));
    await waitFor(() => {
      expect(setVoiceOverride).toHaveBeenCalledWith('v_brann', {
        engine: 'coqui',
        name: 'Asya Anara',
      });
    });
  });

  it('saves no old engine after an Auto put the linked voice on the row', async () => {
    setVoiceOverride.mockClear();
    setVoiceOverride.mockResolvedValueOnce({
      castVoices: [
        { id: 'brann', ttsEngine: 'qwen', voiceUuid: 'u1', overrideTtsVoices: { qwen: { name: 'qwen-u1' } } },
      ],
    } as never);
    const linked: Character = {
      ...brann,
      ttsEngine: 'kokoro',
      overrideTtsVoices: { kokoro: { name: 'af_heart' } },
      matchedFrom: { bookId: 'b0', characterId: 'brann', bookTitle: 'Book Zero', confidence: 1 },
    };
    const onSave = vi.fn();
    renderDrawer(linked, { bookId: 'book-1', live: true, baseVoices: baseCatalog, onSave });
    fireEvent.click(await screen.findByRole('button', { name: /Model voice override/i }));
    fireEvent.click(screen.getByRole('option', { name: /^Auto/i }));
    await waitFor(() => expect(setVoiceOverride).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    setVoiceOverride.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /^Save changes$/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect((onSave.mock.calls[0][0] as Character).ttsEngine).toBe('qwen');
    for (const call of setVoiceOverride.mock.calls as unknown as Array<[string, { engine?: string } | null]>)
      expect(call[1]?.engine).not.toBe('kokoro');
  });

  it('says which linked characters an Auto changed too', async () => {
    const followers = { moved: [{ bookId: 'b3', title: 'Book Three', characterId: 'wren', name: 'Wren' }], kept: [], failed: [] };
    setVoiceOverride.mockResolvedValueOnce({ followers } as never);
    const overridden: Voice = { ...brannVoice, overrideTtsVoices: { coqui: { name: 'Asya Anara' } } };
    const { store } = renderDrawer(withPicks(overridden), { voice: overridden, voices: [overridden], baseVoices: baseCatalog });
    fireEvent.click(await screen.findByRole('button', { name: /Model voice override/i }));
    fireEvent.click(screen.getByRole('option', { name: /Auto — currently Coqui/i }));
    await waitFor(() =>
      expect(store.getState().notifications.toasts.map((t) => t.message)).toContain("Wren's voice also changed in Book Three."),
    );
  });

  it('clears the override when the user picks "Auto"', async () => {
    setVoiceOverride.mockClear();
    const overridden: Voice = {
      ...brannVoice,
      overrideTtsVoices: { coqui: { name: 'Asya Anara' } },
    };
    renderDrawer(withPicks(overridden), { voice: overridden, voices: [overridden], baseVoices: baseCatalog });
    const trigger = await screen.findByRole('button', { name: /Model voice override/i });
    expect(trigger).toHaveTextContent(/Asya Anara/);
    fireEvent.click(trigger);
    /* Auto row is always first in the popover; clicking it clears the
       override (passes null to setVoiceOverride). */
    fireEvent.click(screen.getByRole('option', { name: /Auto — currently Coqui/i }));
    await waitFor(() => {
      expect(setVoiceOverride).toHaveBeenCalledWith('v_brann', null);
    });
  });

  it('surfaces a 409 refusal and does not leave the optimistic clear as the settled state (fs-38 Wave 3c Task 4)', async () => {
    /* A character whose Coqui slot is a CONSENTED CLONE. Clicking "Auto" to
       clear it applies optimistically (voicesActions.setOverride(null))
       before the server round-trips — the server (voices.ts's clear branch)
       refuses this with a 409 since it would silently revert a real
       person's voice to a catalog voice. The refusal must (a) surface as an
       error and (b) not leave the clear as the final redux state. */
    setVoiceOverride.mockClear();
    setVoiceOverride.mockRejectedValueOnce(
      new Error(
        'Voice override update failed (409): refused — a linked character carries a consented cloned voice.',
      ),
    );
    const cloned: Voice = {
      ...brannVoice,
      overrideTtsVoices: {
        coqui: { name: 'Asya Anara', libraryUuid: 'lib-clone-1', provenance: 'cloned' },
      },
    };
    const { store } = renderDrawer(brann, {
      voice: cloned,
      voices: [cloned],
      baseVoices: baseCatalog,
    });
    const trigger = await screen.findByRole('button', { name: /Model voice override/i });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('option', { name: /Auto — currently Coqui/i }));

    /* The refusal is surfaced to the user. */
    await waitFor(() => {
      expect(screen.getByText(/409/)).toBeTruthy();
    });

    /* The optimistic clear (overrideTtsVoices: null) must not survive as
       the settled redux state — the slot is restored, not left cleared.
       Assert the FULL restored slot, not just the name: a fixture that only
       checks `.name` can't tell a verbatim restore from a revert that
       rebuilds `{name}` from scratch — which is exactly what silently drops
       `libraryUuid`/`provenance` and de-marks a consented clone. */
    const brannState = store.getState().voices.voices.find((v: Voice) => v.id === 'v_brann');
    expect(brannState?.overrideTtsVoices?.coqui).toEqual({
      name: 'Asya Anara',
      libraryUuid: 'lib-clone-1',
      provenance: 'cloned',
    });
  });

  it("locks the coqui tab and refuses further picks when this character's coqui slot is a consented clone (fs-38 Wave 3c Task 26 fix round 1 [F1])", async () => {
    /* This picker writes the VOICES slice via PUT /api/voices/:id/override;
       the "My voices" panel writes the CAST slice via setOverrideVoiceName.
       Neither invalidates the other — an unguarded pick here would clobber
       a cloned coqui slot server-side. The lock reads off the CAST-slice
       `character` prop (what "My voices" actually writes), not the `voice`
       prop this picker otherwise reads from. */
    setVoiceOverride.mockClear();
    const clonedCharacter: Character = {
      ...brann,
      ttsEngine: 'coqui',
      overrideTtsVoices: {
        coqui: { name: 'Asya Anara', libraryUuid: 'lib-clone-1', provenance: 'cloned' },
      },
    };
    const clonedVoice: Voice = {
      ...brannVoice,
      overrideTtsVoices: {
        coqui: { name: 'Asya Anara', libraryUuid: 'lib-clone-1', provenance: 'cloned' },
      },
    };
    renderDrawer(clonedCharacter, {
      voice: clonedVoice,
      voices: [clonedVoice],
      baseVoices: baseCatalog,
    });

    const trigger = await screen.findByRole('button', { name: /Model voice override/i });
    expect(trigger).toBeDisabled();
    expect(screen.getByTestId('coqui-clone-locked-note')).toBeInTheDocument();

    /* Drive the click anyway (not just assert the attribute) — a disabled
       native <button> doesn't fire its click handler even via fireEvent,
       so this proves the popover never opens and the write path is
       genuinely unreachable, not just visually greyed out. */
    fireEvent.click(trigger);
    expect(screen.queryByRole('option', { name: /Damien Black/i })).toBeNull();
    await Promise.resolve();
    expect(setVoiceOverride).not.toHaveBeenCalled();
  });

  it('does not lock the coqui tab when the coqui slot is a plain catalog pick (no provenance)', async () => {
    /* Guards against the lock being over-broad: a character with an
       ordinary (non-cloned) coqui override must keep the picker usable. */
    renderDrawer(brann, {
      voice: { ...brannVoice, overrideTtsVoices: { coqui: { name: 'Asya Anara' } } },
      voices: [brannVoice],
      baseVoices: baseCatalog,
    });
    const trigger = await screen.findByRole('button', { name: /Model voice override/i });
    expect(trigger).not.toBeDisabled();
    expect(screen.queryByTestId('coqui-clone-locked-note')).toBeNull();
  });

  it('force-closes an already-open popover when the lock flips on mid-session, so Auto cannot null the clone slot (fs-38 Wave 3c Task 26 fix round 2 [F1 residual])', async () => {
    /* The gap the first F1 fix missed: picking "Auto" calls onChange(null),
       which carries no engine info at all, so a guard keyed on
       `next?.engine === 'coqui'` never fires for it — and `disabled` alone
       doesn't close an ALREADY-open popover. Reproduces the exact sequence
       the reviewer described: starts unlocked (popover openable), the
       character's coqui slot flips to a consented clone WHILE the popover is
       open (mirrors a cross-tab BroadcastChannel sync updating the cast
       slice mid-session — layout.tsx re-selects `character` from
       `s.cast.characters` and passes a fresh prop down), then Auto must be
       unreachable. */
    setVoiceOverride.mockClear();
    const unlockedCharacter: Character = {
      ...brann,
      ttsEngine: 'coqui',
      overrideTtsVoices: { coqui: { name: 'Asya Anara' } }, // no provenance yet — unlocked
    };
    const unlockedVoice: Voice = {
      ...brannVoice,
      overrideTtsVoices: { coqui: { name: 'Asya Anara' } },
    };
    const { store, rerender } = renderDrawer(unlockedCharacter, {
      voice: unlockedVoice,
      voices: [unlockedVoice],
      baseVoices: baseCatalog,
    });

    const trigger = await screen.findByRole('button', { name: /Model voice override/i });
    expect(trigger).not.toBeDisabled();
    fireEvent.click(trigger);
    /* Popover genuinely open — Auto is a reachable option right now. */
    expect(screen.getByRole('option', { name: /Auto — currently Coqui/i })).toBeTruthy();

    /* Flip the lock ON while the popover stays open — simulates the clone
       landing via a source other than this drawer's own click handler. */
    const lockedCharacter: Character = {
      ...unlockedCharacter,
      overrideTtsVoices: {
        coqui: { name: 'Asya Anara', libraryUuid: 'lib-clone-1', provenance: 'cloned' },
      },
    };
    rerender(
      <Provider store={store}>
        <ProfileDrawer
          character={lockedCharacter}
          voice={unlockedVoice}
          onClose={() => {}}
          onSave={() => {}}
          onLock={() => {}}
        />
      </Provider>,
    );

    /* The popover force-closes — Auto is no longer in the DOM at all, not
       merely unclickable. */
    expect(screen.queryByRole('option', { name: /Auto — currently Coqui/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Model voice override/i })).toBeDisabled();

    await Promise.resolve();
    expect(setVoiceOverride).not.toHaveBeenCalled();
  });

  it('shows a filled-slot indicator on the engine tab when that engine has an override', async () => {
    /* The "dot" badge on a tab tells the user at a glance which engines
       have a manual assignment without having to click each tab. */
    const overridden: Voice = {
      ...brannVoice,
      overrideTtsVoices: { gemini: { name: 'Charon' } },
    };
    renderDrawer(withPicks(overridden), { voice: overridden, voices: [overridden], baseVoices: baseCatalog });
    const geminiTab = await screen.findByRole('tab', { name: /Gemini/i });
    /* Filled-slot dot is added inside the tab button when that engine
       has a non-empty slot. */
    expect(geminiTab.querySelector('.bg-magenta')).toBeTruthy();
  });

  it("switching tabs swaps which engine's catalog the picker shows", async () => {
    renderDrawer(brann, { voice: brannVoice, voices: [brannVoice], baseVoices: baseCatalog });
    /* Default tab (Coqui) — open the picker, only Coqui voices listed
       (besides Auto). */
    const coquiTrigger = await screen.findByRole('button', {
      name: /Model voice override.*coqui/i,
    });
    fireEvent.click(coquiTrigger);
    expect(screen.queryByRole('option', { name: 'Charon' })).toBeNull();
    expect(screen.getByRole('option', { name: /Asya Anara/ })).toBeTruthy();
    /* Close the popover, switch to Gemini tab, re-open. */
    fireEvent.click(coquiTrigger);
    fireEvent.click(screen.getByRole('tab', { name: /Gemini/i }));
    const geminiTrigger = await screen.findByRole('button', {
      name: /Model voice override.*gemini/i,
    });
    fireEvent.click(geminiTrigger);
    expect(screen.getByRole('option', { name: /Charon/ })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Asya Anara' })).toBeNull();
  });
});

describe('ProfileDrawer voice-preview while editing', () => {
  const brann: Character = {
    id: 'brann',
    name: 'Brann',
    role: 'protagonist',
    color: 'eliza',
    lines: 50,
    scenes: 5,
    gender: 'male',
    ageRange: 'teen',
  };
  const brannVoice: Voice = {
    id: 'v_brann',
    character: 'Brann',
    bookTitle: 'Book One',
    bookId: 'b1',
    attributes: ['Male', 'Teen'],
    gradient: ['#3C194F', '#0F0E0D'],
    usedIn: 1,
    source: 'current',
    ttsVoice: { provider: 'coqui', name: 'Aaron Dreschner', description: 'Mid · Male' },
  };
  const baseCatalog: BaseVoice[] = [
    { engine: 'coqui', name: 'Asya Anara' },
    { engine: 'coqui', name: 'Damien Black' },
    { engine: 'gemini', name: 'Charon' },
  ];

  it('keeps the candidate-preview list collapsed by default; toggle expands it', async () => {
    renderDrawer(brann, { voice: brannVoice, voices: [brannVoice], baseVoices: baseCatalog });
    /* List + textarea are hidden until the user opens the section — keeps
       the drawer tidy on first open. */
    expect(screen.queryByTestId('voice-preview-candidates')).toBeNull();
    expect(screen.queryByTestId('voice-preview-sample-text')).toBeNull();

    fireEvent.click(screen.getByTestId('voice-preview-toggle'));
    expect(screen.getByTestId('voice-preview-candidates')).toBeTruthy();
    /* Default sample text is the pangram + follow-on. */
    expect((screen.getByTestId('voice-preview-sample-text') as HTMLTextAreaElement).value).toMatch(
      /quick brown fox/i,
    );
  });

  it('clicking Play on a candidate row routes through playBaseVoiceSampleWithAutoLoad with the user-edited text', async () => {
    vi.mocked(playBaseVoiceSampleWithAutoLoad).mockClear();
    renderDrawer(brann, { voice: brannVoice, voices: [brannVoice], baseVoices: baseCatalog });
    fireEvent.click(screen.getByTestId('voice-preview-toggle'));
    /* User edits the sample line before auditioning. */
    fireEvent.change(screen.getByTestId('voice-preview-sample-text'), {
      target: { value: 'Halloran takes the bridge.' },
    });
    fireEvent.click(screen.getByTestId('voice-preview-play-Asya Anara'));
    await waitFor(() => expect(playBaseVoiceSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    expect(vi.mocked(playBaseVoiceSampleWithAutoLoad).mock.calls[0][0].args).toMatchObject({
      engine: 'coqui',
      speakerName: 'Asya Anara',
      text: 'Halloran takes the bridge.',
    });
  });

  it('clicking Play on a SECOND candidate forwards the new voice (read-only audition, no commit)', async () => {
    vi.mocked(playBaseVoiceSampleWithAutoLoad).mockClear();
    const onSave = vi.fn();
    renderDrawer(brann, { voice: brannVoice, voices: [brannVoice], baseVoices: baseCatalog });
    fireEvent.click(screen.getByTestId('voice-preview-toggle'));

    fireEvent.click(screen.getByTestId('voice-preview-play-Asya Anara'));
    await waitFor(() => expect(playBaseVoiceSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    expect(vi.mocked(playBaseVoiceSampleWithAutoLoad).mock.calls[0][0].args.speakerName).toBe(
      'Asya Anara',
    );

    /* Audition a second candidate — both calls fire, both with their own
       speakerName. The override-picker select is untouched, so onSave is
       never called: preview is strictly read-only. */
    fireEvent.click(screen.getByTestId('voice-preview-play-Damien Black'));
    await waitFor(() => expect(playBaseVoiceSampleWithAutoLoad).toHaveBeenCalledTimes(2));
    expect(vi.mocked(playBaseVoiceSampleWithAutoLoad).mock.calls[1][0].args.speakerName).toBe(
      'Damien Black',
    );
    expect(onSave).not.toHaveBeenCalled();
  });

  it('switching the engine tab swaps which catalog the preview list shows', async () => {
    renderDrawer(brann, { voice: brannVoice, voices: [brannVoice], baseVoices: baseCatalog });
    fireEvent.click(screen.getByTestId('voice-preview-toggle'));
    /* Default tab (Coqui) lists Asya + Damien but not Charon. */
    expect(screen.getByTestId('voice-preview-row-Asya Anara')).toBeTruthy();
    expect(screen.getByTestId('voice-preview-row-Damien Black')).toBeTruthy();
    expect(screen.queryByTestId('voice-preview-row-Charon')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: /Gemini/i }));
    expect(screen.getByTestId('voice-preview-row-Charon')).toBeTruthy();
    expect(screen.queryByTestId('voice-preview-row-Asya Anara')).toBeNull();
  });

  it('persists the sample text to localStorage so it survives drawer re-opens', async () => {
    /* The drawer is the only consumer; jsdom backs localStorage with an
       in-memory map so the assertion is deterministic. */
    window.localStorage.removeItem('voice-preview-sample-text');
    renderDrawer(brann, { voice: brannVoice, voices: [brannVoice], baseVoices: baseCatalog });
    fireEvent.click(screen.getByTestId('voice-preview-toggle'));
    fireEvent.change(screen.getByTestId('voice-preview-sample-text'), {
      target: { value: 'Bespoke preview line.' },
    });
    expect(window.localStorage.getItem('voice-preview-sample-text')).toBe('Bespoke preview line.');
  });
});

describe('ProfileDrawer alias chip editing', () => {
  const charWithAliases: Character = {
    ...baseChar,
    aliases: ['Sior', 'Jurek', 'Garrow', 'Shopkeeper'],
  };

  it('renders each alias as a chip with an Unlink X button when onUnlinkAlias is provided', () => {
    renderDrawer(charWithAliases, { onUnlinkAlias: vi.fn().mockResolvedValue(undefined) });
    /* Aliases section visible. */
    expect(screen.getByText('Also known as')).toBeTruthy();
    /* Each alias chip carries its own labelled close button. */
    expect(screen.getByRole('button', { name: 'Unlink Sior' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unlink Jurek' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unlink Garrow' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unlink Shopkeeper' })).toBeTruthy();
  });

  it('gives the Unlink X button a 44px touch target that collapses on fine pointers', () => {
    renderDrawer(charWithAliases, { onUnlinkAlias: vi.fn().mockResolvedValue(undefined) });
    const cls = screen.getByRole('button', { name: 'Unlink Sior' }).className.split(/\s+/);
    for (const c of [
      'min-h-[44px]',
      'min-w-[44px]',
      'fine-pointer:min-h-0',
      'fine-pointer:min-w-0',
    ]) {
      expect(cls).toContain(c);
    }
  });

  it('omits the X button when onUnlinkAlias is not provided (read-only fallback)', () => {
    /* No onUnlinkAlias → chips render with the names but no buttons,
       preserving the pre-feature behaviour for surfaces that don't wire
       the callback. */
    renderDrawer(charWithAliases);
    expect(screen.getByText('Sior')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Unlink Sior' })).toBeNull();
  });

  it('clicking the X opens the dialog; confirming split dispatches onUnlinkAlias', async () => {
    const onUnlinkAlias = vi.fn().mockResolvedValue(undefined);
    renderDrawer(charWithAliases, {
      onUnlinkAlias,
      mergeCandidates: [{ id: 'wren', name: 'Wren' }] as never,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Garrow' }));
    // Dialog opens; default = split.
    fireEvent.click(await screen.findByRole('button', { name: /continue/i }));
    await waitFor(() => {
      expect(onUnlinkAlias).toHaveBeenCalledWith('halloran', 'Garrow', { mode: 'split' });
    });
  });

  it('choosing "move to X" dispatches onUnlinkAlias with the move destination', async () => {
    const onUnlinkAlias = vi.fn().mockResolvedValue(undefined);
    renderDrawer(charWithAliases, {
      onUnlinkAlias,
      mergeCandidates: [{ id: 'wren', name: 'Wren' }] as never,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Garrow' }));
    fireEvent.click(await screen.findByRole('radio', { name: /move/i }));
    fireEvent.change(screen.getByRole('combobox', { name: /move .* to/i }), {
      target: { value: 'wren' },
    });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    await waitFor(() => {
      expect(onUnlinkAlias).toHaveBeenCalledWith('halloran', 'Garrow', {
        mode: 'move',
        targetCharacterId: 'wren',
      });
    });
  });

  it('disables the dialog buttons while the unlink is in flight (no double-fire)', async () => {
    let resolveIt!: () => void;
    const onUnlinkAlias = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveIt = r;
        }),
    );
    renderDrawer(charWithAliases, {
      onUnlinkAlias,
      mergeCandidates: [{ id: 'wren', name: 'Wren' }] as never,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Garrow' }));
    fireEvent.click(await screen.findByRole('button', { name: /continue/i }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /continue/i })).toHaveProperty('disabled', true);
    });
    resolveIt();
  });

  it('surfaces a server error inside the dialog without closing it', async () => {
    const onUnlinkAlias = vi.fn().mockRejectedValue(new Error('Backend exploded'));
    renderDrawer(charWithAliases, {
      onUnlinkAlias,
      mergeCandidates: [{ id: 'wren', name: 'Wren' }] as never,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Garrow' }));
    fireEvent.click(await screen.findByRole('button', { name: /continue/i }));
    await screen.findByText(/Backend exploded/);
    // Dialog still open (Continue button still present).
    expect(screen.getByRole('button', { name: /continue/i })).toBeTruthy();
  });

  it('does not leak a stale add-alias error into a freshly-opened unlink dialog', async () => {
    /* Regression for a task-5 review finding: aliasError is shared between
       the add-alias and unlink-alias failure paths. A failed "+ Add alias"
       attempt used to leave its error message visible when the unlink
       dialog was opened right after, via the dialog's error={aliasError}
       prop. Opening the dialog must clear it, same as the "+ Add alias"
       open-handler already does. */
    const onAddAlias = vi.fn().mockRejectedValue(new Error('Add boom'));
    const onUnlinkAlias = vi.fn().mockResolvedValue(undefined);
    renderDrawer(charWithAliases, {
      onAddAlias,
      onUnlinkAlias,
      mergeCandidates: [{ id: 'wren', name: 'Wren' }] as never,
    });

    // Fail an add-alias attempt so `aliasError` gets set.
    fireEvent.click(screen.getByRole('button', { name: 'Add alias' }));
    const input = screen.getByRole('textbox', { name: 'New alias name' });
    fireEvent.change(input, { target: { value: 'Captain' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByText(/Add boom/);

    // Now open the unlink dialog for a chip.
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Garrow' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unlink alias' });

    // The stale add-alias error must not have leaked into the dialog.
    expect(within(dialog).queryByText(/Add boom/)).toBeNull();
  });

  it('reopens the unlink dialog after Cancel (chip ✕ is not disabled post-cancel)', async () => {
    const onUnlinkAlias = vi.fn().mockResolvedValue(undefined);
    renderDrawer(charWithAliases, {
      onUnlinkAlias,
      mergeCandidates: [{ id: 'wren', name: 'Wren' }] as never,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Unlink Garrow' }));
    await screen.findByRole('dialog', { name: 'Unlink alias' });

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Unlink alias' })).toBeNull();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Unlink Garrow' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unlink alias' });
    // No stale error banner in the reopened dialog.
    expect(within(dialog).queryByText(/⚠/)).toBeNull();
  });

  it('shows the "+ Add alias" button when onAddAlias is provided', () => {
    renderDrawer(charWithAliases, { onAddAlias: vi.fn().mockResolvedValue(undefined) });
    expect(screen.getByRole('button', { name: 'Add alias' })).toBeTruthy();
  });

  it('clicking + Add alias reveals an input that submits via Enter', async () => {
    const onAddAlias = vi.fn().mockResolvedValue(undefined);
    renderDrawer(baseChar, { onAddAlias });
    fireEvent.click(screen.getByRole('button', { name: 'Add alias' }));
    const input = screen.getByRole('textbox', { name: 'New alias name' });
    fireEvent.change(input, { target: { value: 'Captain' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(onAddAlias).toHaveBeenCalledWith('halloran', 'Captain');
    });
  });

  it('Escape cancels the inline add input without dispatching', async () => {
    const onAddAlias = vi.fn().mockResolvedValue(undefined);
    renderDrawer(baseChar, { onAddAlias });
    fireEvent.click(screen.getByRole('button', { name: 'Add alias' }));
    const input = screen.getByRole('textbox', { name: 'New alias name' });
    fireEvent.change(input, { target: { value: 'Captain' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    /* Input collapses back to the +Add button; nothing dispatched. */
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Add alias' })).toBeTruthy();
    });
    expect(onAddAlias).not.toHaveBeenCalled();
  });

  it('renders the "Also known as" header + add affordance even when the character has no aliases', () => {
    /* The Add button needs to be reachable on aliasless characters so the
       user can stitch in a name the analyzer missed. */
    renderDrawer(baseChar, { onAddAlias: vi.fn().mockResolvedValue(undefined) });
    expect(screen.getByText('Also known as')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add alias' })).toBeTruthy();
  });
});

describe('ProfileDrawer per-character engine + Qwen bespoke voice (plan 108)', () => {
  /* Renders the drawer WITH a bookId + an onSave spy so the Qwen
     design + series-scoped override path can be exercised. */
  function renderWithBook(character: Character, onSave = vi.fn()) {
    const store = makeStore({});
    /* Spy on dispatch BEFORE render so the component's useAppDispatch captures
       the spied reference — lets the background-design tests assert the
       designSingleRequested dispatch fired on click. */
    const dispatchSpy = vi.spyOn(store, 'dispatch');
    const utils = render(
      <Provider store={store}>
        <ProfileDrawer
          character={character}
          voice={undefined}
          bookId="book-1"
          onClose={() => {}}
          onSave={onSave}
          onLock={() => {}}
        />
      </Provider>,
    );
    return { store, onSave, dispatchSpy, ...utils };
  }

  function selectQwen() {
    const select = screen.getByLabelText('Voice engine for this character');
    fireEvent.change(select, { target: { value: 'qwen' } });
  }

  it.each([
    ['a writer', localWriter, 'Voice descriptions: Ollama, qwen3.5:4b'],
    ['no writer', noWriter, noWriter.problem!],
  ])('passes the reported writer to the voice picker: %s (#6222)', (_name, personaWriter, text) => {
    const { store } = renderWithBook({ ...baseChar, voiceStyle: 'a steady adult voice' });
    act(() => {
      store.dispatch({ type: 'account/fetch/fulfilled', payload: { personaWriter } });
    });
    selectQwen();
    expect(screen.getByTestId('persona-writer-line')).toHaveTextContent(text);
  });

  it('shows the persona textarea + Regenerate + Design buttons when Qwen is selected', async () => {
    renderWithBook({ ...baseChar, voiceStyle: 'a steady adult voice' });
    selectQwen();
    expect(screen.getByTestId('qwen-design-panel')).toBeTruthy();
    expect((screen.getByTestId('qwen-persona-text') as HTMLTextAreaElement).value).toBe(
      'a steady adult voice',
    );
    expect(screen.getByTestId('qwen-regenerate-persona')).toBeTruthy();
    expect(screen.getByTestId('qwen-design-voice')).toBeTruthy();
  });

  it('auto-generates a persona on first switch to Qwen when none exists', async () => {
    generateVoiceStyle.mockClear();
    renderWithBook(baseChar); // no voiceStyle
    selectQwen();
    await waitFor(() => {
      expect(generateVoiceStyle).toHaveBeenCalledWith('book-1', 'halloran');
    });
    await waitFor(() => {
      expect((screen.getByTestId('qwen-persona-text') as HTMLTextAreaElement).value).toBe(
        'a bright, confident teenage voice',
      );
    });
  });

  it('seeds the persona textarea from the designed voice sidecar when voiceStyle is empty (plan 149)', async () => {
    /* A reused/origin Qwen character whose persona lives only on the voice
       sidecar (no `voiceStyle`): the drawer lazily reads `instruct` and seeds
       the textarea so it isn't wrongly blank and a re-design isn't blocked. */
    fetchDesignedPersona.mockClear();
    fetchDesignedPersona.mockResolvedValueOnce({
      instruct: 'A relatable teen girl, clear and earnest',
    });
    renderWithBook({
      ...baseChar,
      ttsEngine: 'qwen',
      voiceId: 'halloran',
      overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
      // deliberately no voiceStyle
    });
    await waitFor(() => {
      expect(fetchDesignedPersona).toHaveBeenCalledWith('book-1', 'halloran');
    });
    await waitFor(() => {
      expect((screen.getByTestId('qwen-persona-text') as HTMLTextAreaElement).value).toBe(
        'A relatable teen girl, clear and earnest',
      );
    });
  });

  it('seeds neither the textarea nor redux while the slices hold another book, then both once they hold it (#3519)', async () => {
    /* The textarea and the cast row must agree: a seed shown only in the
       textarea would never reach the cast, so a Save / re-design from it
       would disagree with what redux holds. */
    fetchDesignedPersona.mockClear();
    fetchDesignedPersona.mockResolvedValue({
      instruct: 'A relatable teen girl, clear and earnest',
    });
    const seededChar: Character = {
      ...baseChar,
      ttsEngine: 'qwen',
      voiceId: 'halloran',
      overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
    };
    const { store } = renderDrawer(seededChar, { live: true, bookId: 'book-1' });
    act(() => {
      store.dispatch(manuscriptActions.resetForBook('book-2'));
    });
    await waitFor(() => expect(fetchDesignedPersona).toHaveBeenCalledWith('book-1', 'halloran'));
    await act(async () => {
      await Promise.resolve();
    });
    expect((screen.getByTestId('qwen-persona-text') as HTMLTextAreaElement).value).toBe('');
    expect(store.getState().cast.characters[0].voiceStyle).toBeUndefined();

    act(() => {
      store.dispatch(manuscriptActions.resetForBook('book-1'));
    });
    await waitFor(() => {
      expect((screen.getByTestId('qwen-persona-text') as HTMLTextAreaElement).value).toBe(
        'A relatable teen girl, clear and earnest',
      );
    });
    expect(store.getState().cast.characters[0].voiceStyle).toBe(
      'A relatable teen girl, clear and earnest',
    );
    fetchDesignedPersona.mockResolvedValue({ instruct: '' });
  });

  it('does NOT look up the sidecar persona when the character already has a voiceStyle (plan 149)', async () => {
    /* An existing persona must not be clobbered — the effect guards on an
       empty voiceStyle, so the sidecar GET is never fired. */
    fetchDesignedPersona.mockClear();
    renderWithBook({
      ...baseChar,
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
      voiceStyle: 'an existing user persona',
    });
    expect((screen.getByTestId('qwen-persona-text') as HTMLTextAreaElement).value).toBe(
      'an existing user persona',
    );
    await Promise.resolve();
    expect(fetchDesignedPersona).not.toHaveBeenCalled();
  });

  it('regenerates the persona via the api on Regenerate click', async () => {
    generateVoiceStyle.mockClear();
    generateVoiceStyle.mockResolvedValueOnce({ voiceStyle: 'a regenerated gravelly voice' });
    renderWithBook({ ...baseChar, voiceStyle: 'old persona' });
    selectQwen();
    fireEvent.click(screen.getByTestId('qwen-regenerate-persona'));
    await waitFor(() => {
      expect((screen.getByTestId('qwen-persona-text') as HTMLTextAreaElement).value).toBe(
        'a regenerated gravelly voice',
      );
    });
  });

  it('RE-design (existing voice) dispatches a redesign request; the slice opens the A/B compare; approve promotes it (plan 161 + single-design slice)', async () => {
    /* A character that ALREADY has a designed bespoke voice has something to
       put on Side A, so re-designing opens the A/B compare against it. The
       drawer now DISPATCHES a background redesign instead of awaiting the API;
       the middleware drives the slice to `ready-to-compare`, which the drawer
       reflects by opening the compare modal. Here we seed that slice state
       directly (no middleware in this store). */
    promoteQwenVoice.mockClear();
    const { store, dispatchSpy } = renderWithBook({
      ...baseChar,
      ttsEngine: 'qwen',
      voiceId: 'v_hal',
      overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
      voiceStyle: 'a steady adult voice',
    });
    selectQwen();
    /* The button reads "Design & compare" when there's an existing voice. */
    expect(screen.getByTestId('qwen-design-voice').textContent).toMatch(/Design & compare/i);
    fireEvent.click(screen.getByTestId('qwen-design-voice'));
    /* The click dispatched a background redesign request (mode:'redesign'). */
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: castDesignActions.designSingleRequested.type,
        payload: expect.objectContaining({
          bookId: 'book-1',
          characterId: 'halloran',
          persona: 'a steady adult voice',
          mode: 'redesign',
          modelKey: 'qwen3-tts-0.6b',
        }),
      }),
    );

    /* Simulate the middleware completing the redesign: the preview is staged
       and the slice flips to ready-to-compare. */
    act(() => {
      store.dispatch(
        castDesignActions.beginSingle({
          bookId: 'book-1',
          characterId: 'halloran',
          name: 'Captain Halloran',
          mode: 'redesign',
          lastTickAt: 1,
        }),
      );
      store.dispatch(
        castDesignActions.previewReady({
          bookId: 'book-1',
          characterId: 'halloran',
          previewVoiceId: 'qwen-halloran-preview',
          previewUrl: '/audio/voices/char-halloran-preview.mp3',
          persona: 'a steady adult voice',
          lastTickAt: 2,
        }),
      );
    });

    /* The compare modal opens; staging the promoted voice is deferred to approve
       (promote not called until the user keeps the proposed voice). */
    await waitFor(() => expect(screen.getByTestId('voice-compare-overlay')).toBeTruthy());
    expect(promoteQwenVoice).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('voice-compare-approve'));
    await waitFor(() => expect(promoteQwenVoice).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('voice-compare-overlay')).toBeNull());
    /* Resolving the compare cleared the slice. */
    expect(store.getState().castDesign.active).toBeNull();
  });

  it('approving a redesign clears the character’s stale emotion variants from redux (regression: Save would re-persist them, clobbering the server teardown)', async () => {
    /* promote-voice tears the variants off cast.json + disk on approve. If the
       drawer kept them in redux, onSave → cast/setCharacters → persistence
       middleware would re-write the deleted slots back into cast.json (pointing
       at .pt files that no longer exist). Approve must mirror the server
       teardown by clearing them locally. */
    promoteQwenVoice.mockClear();
    const withVariant: Character = {
      ...baseChar,
      ttsEngine: 'qwen',
      voiceId: 'v_hal',
      voiceUuid: 'v_hal',
      overrideTtsVoices: {
        qwen: { name: 'qwen-v_hal', variants: { angry: { name: 'qwen-v_hal__angry' } } },
      },
      voiceStyle: 'a steady adult voice',
    };
    const { store, dispatchSpy } = renderWithBook(withVariant);
    /* Seed the slice — the drawer's character prop alone never reaches redux. */
    act(() => {
      store.dispatch(castActions.hydrateCharacters([withVariant]));
    });
    expect(
      store.getState().cast.characters.find((c) => c.id === 'halloran')?.overrideTtsVoices?.qwen
        ?.variants?.angry,
    ).toBeTruthy();
    selectQwen();
    fireEvent.click(screen.getByTestId('qwen-design-voice'));
    act(() => {
      store.dispatch(
        castDesignActions.beginSingle({
          bookId: 'book-1',
          characterId: 'halloran',
          name: 'Captain Halloran',
          mode: 'redesign',
          lastTickAt: 1,
        }),
      );
      store.dispatch(
        castDesignActions.previewReady({
          bookId: 'book-1',
          characterId: 'halloran',
          previewVoiceId: 'qwen-halloran-preview',
          previewUrl: '/audio/voices/char-halloran-preview.mp3',
          persona: 'a steady adult voice',
          lastTickAt: 2,
        }),
      );
    });
    await waitFor(() => expect(screen.getByTestId('voice-compare-overlay')).toBeTruthy());

    fireEvent.click(screen.getByTestId('voice-compare-approve'));
    await waitFor(() => expect(promoteQwenVoice).toHaveBeenCalledTimes(1));

    /* Approve dispatched the redux mirror of the server teardown… */
    expect(dispatchSpy).toHaveBeenCalledWith(
      castActions.clearCharacterEmotionVariants({ characterId: 'halloran' }),
    );
    /* …and the variants are actually gone from the slice. */
    const hal = store.getState().cast.characters.find((c) => c.id === 'halloran');
    expect(hal).toBeTruthy();
    expect(hal?.overrideTtsVoices?.qwen?.variants).toBeUndefined();
  });

  it('approving a redesign prunes the stale variants of EVERY row on the same voice key, keeping unsaved edits (#4040)', async () => {
    /* The server marks variants stale on every row sharing the voice key. The
       open tab must follow from the book read, not just clear the promoted row. */
    const angry = { angry: { name: 'qwen-v_hal__angry' } };
    const row = (id: string, name: string): Character => ({
      ...baseChar,
      id,
      name,
      ttsEngine: 'qwen',
      voiceId: 'v_hal',
      voiceUuid: 'v_hal',
      overrideTtsVoices: { qwen: { name: 'qwen-v_hal', variants: { ...angry } } },
      voiceStyle: 'a steady adult voice',
    });
    getBookState.mockResolvedValueOnce({
      state: { manuscriptId: 'mns_book1' },
      cast: {
        characters: [
          { id: 'halloran', overrideTtsVoices: { qwen: { name: 'qwen-v_hal' } } },
          { id: 'halloran-twin', overrideTtsVoices: { qwen: { name: 'qwen-v_hal' } } },
        ],
      },
    });
    const { store } = renderWithBook(row('halloran', 'Captain Halloran'));
    act(() => {
      store.dispatch(
        manuscriptSlice.actions.uploadComplete({
          manuscriptId: 'mns_book1',
          title: 't',
          format: 'md',
          wordCount: 1,
          sourceText: '',
        } as never),
      );
      store.dispatch(
        castActions.hydrateCharacters([
          row('halloran', 'Captain Halloran'),
          { ...row('halloran-twin', 'Twin'), notes: 'unsaved local edit' } as Character,
        ]),
      );
    });
    selectQwen();
    fireEvent.click(screen.getByTestId('qwen-design-voice'));
    act(() => {
      store.dispatch(
        castDesignActions.beginSingle({
          bookId: 'book-1',
          characterId: 'halloran',
          name: 'Captain Halloran',
          mode: 'redesign',
          lastTickAt: 1,
        }),
      );
      store.dispatch(
        castDesignActions.previewReady({
          bookId: 'book-1',
          characterId: 'halloran',
          previewVoiceId: 'qwen-halloran-preview',
          previewUrl: '/audio/voices/char-halloran-preview.mp3',
          persona: 'a steady adult voice',
          lastTickAt: 2,
        }),
      );
    });
    await waitFor(() => expect(screen.getByTestId('voice-compare-overlay')).toBeTruthy());
    fireEvent.click(screen.getByTestId('voice-compare-approve'));

    await waitFor(() => {
      const twin = store.getState().cast.characters.find((c) => c.id === 'halloran-twin');
      expect(twin?.overrideTtsVoices?.qwen?.variants).toBeUndefined();
    });
    const hal = store.getState().cast.characters.find((c) => c.id === 'halloran');
    expect(hal?.overrideTtsVoices?.qwen?.variants).toBeUndefined();
    const twin = store.getState().cast.characters.find((c) => c.id === 'halloran-twin');
    expect((twin as unknown as { notes?: string }).notes).toBe('unsaved local edit');
    expect(twin?.overrideTtsVoices?.qwen?.name).toBe('qwen-v_hal');
    expect(getBookState).toHaveBeenCalledWith('book-1');
  });

  it('persists the freshly-approved voiceUuid on Save (regression: srv-43 uuid was staged in-drawer only, dropped on Save)', async () => {
    /* A character whose row has NO voiceUuid yet (e.g. designed before srv-43,
       or never stamped) redesigns via the A/B compare and approves — approve
       seeds `stagedVoiceUuid` from the server's response, which was
       previously read ONLY by the in-drawer "Play 12s" button and never
       carried into the Character object handed to onSave. Without it, the
       saved cast row keeps overrideTtsVoices.qwen.name (correct) but a null
       voiceUuid, so pickVoiceForEngine (server/src/tts/voice-mapping.ts)
       falls back to `qwen-<character.id>` instead of the real uuid-keyed
       file at synth time — a 409 voice_not_designed even though the row
       shows "Designed". */
    promoteQwenVoice.mockClear();
    promoteQwenVoice.mockResolvedValueOnce({
      voiceId: 'qwen-fresh-uuid-abc123',
      url: '/audio/voices/char-halloran-qwen3-tts-0.6b-mock.mp3',
      voiceUuid: 'fresh-uuid-abc123',
    });
    const { store, onSave } = renderWithBook({
      ...baseChar,
      ttsEngine: 'qwen',
      voiceId: 'v_hal',
      overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
      voiceStyle: 'a steady adult voice',
      // deliberately no voiceUuid — mirrors a row that never had one stamped.
    });
    selectQwen();
    /* This test's store has no middleware, so — unlike the "RE-design
       (existing voice)..." test above, which asserts the click dispatches
       designSingleRequested — a click on qwen-design-voice here would have
       no observable effect. The compare overlay is driven directly by the
       beginSingle/previewReady dispatches below, mirroring what the
       middleware would do once the (unmocked) redesign request resolves. */
    act(() => {
      store.dispatch(
        castDesignActions.beginSingle({
          bookId: 'book-1',
          characterId: 'halloran',
          name: 'Captain Halloran',
          mode: 'redesign',
          lastTickAt: 1,
        }),
      );
      store.dispatch(
        castDesignActions.previewReady({
          bookId: 'book-1',
          characterId: 'halloran',
          previewVoiceId: 'qwen-fresh-uuid-abc123-preview',
          previewUrl: '/audio/voices/char-halloran-preview.mp3',
          persona: 'a steady adult voice',
          lastTickAt: 2,
        }),
      );
    });
    await waitFor(() => expect(screen.getByTestId('voice-compare-overlay')).toBeTruthy());

    fireEvent.click(screen.getByTestId('voice-compare-approve'));
    await waitFor(() => expect(promoteQwenVoice).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId('voice-compare-overlay')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));

    expect(onSave).toHaveBeenCalledTimes(1);
    const next = onSave.mock.calls[0][0] as Character;
    expect(next.voiceUuid).toBe('fresh-uuid-abc123');
  });

  it('FIRST design (no existing voice) dispatches a first-design request; never opens the compare modal', async () => {
    /* A/B compare is only useful when there is something to compare to. A
       first-time design has no current bespoke voice, so it dispatches a
       background first design (mode:'first'). The middleware persists + mirrors
       the qwen override into the cast slice; the drawer reflects that into its
       local designedVoiceId. No compare modal is ever opened. */
    promoteQwenVoice.mockClear();
    const { store, dispatchSpy } = renderWithBook({
      ...baseChar,
      voiceStyle: 'a steady adult voice',
    });
    selectQwen();
    /* No existing voice → the button reads "Design & preview". */
    expect(screen.getByTestId('qwen-design-voice').textContent).toMatch(/Design & preview/i);
    fireEvent.click(screen.getByTestId('qwen-design-voice'));
    /* The click dispatched a first-design request (mode:'first'). */
    expect(dispatchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: castDesignActions.designSingleRequested.type,
        payload: expect.objectContaining({ characterId: 'halloran', mode: 'first' }),
      }),
    );

    /* Simulate the middleware completing the first design + persisting the
       override into the cast slice. */
    store.dispatch(castActions.setCharacters([{ ...baseChar }]));
    store.dispatch(
      castActions.setQwenOverrideName({ characterId: 'halloran', voiceId: 'qwen-halloran' }),
    );

    /* The drawer mirrors the new qwen override into its local designedVoiceId
       (designed-confirm) and never opens the compare modal or promotes. */
    await waitFor(() => expect(screen.getByTestId('qwen-designed-confirm')).toBeTruthy());
    expect(screen.queryByTestId('voice-compare-overlay')).toBeNull();
    expect(promoteQwenVoice).not.toHaveBeenCalled();
  });

  /* GATE 2 C-6 — mirrors server/src/routes/single-design.ts's 409
     `clone_protected` guard: a FIRST design on a character already carrying
     a cloned voice (on EITHER clone-capable engine) would silently retarget
     it off that clone. api.ts's mock layer is deliberately stateless for
     cast, so nothing in mock mode would ever refuse this without the
     client-side mirror added alongside the server fix — this pins that the
     drawer refuses BEFORE ever dispatching, with the specific "cloned
     voice" message, not a generic failure. */
  it('[C-6] refuses a FIRST design when the character already has a cloned Coqui voice, with the specific message — never dispatches', async () => {
    const { dispatchSpy } = renderWithBook({
      ...baseChar,
      ttsEngine: 'coqui',
      voiceStyle: 'a steady adult voice',
      overrideTtsVoices: {
        coqui: { name: 'xtts-lib-1', libraryUuid: 'lib-1', provenance: 'cloned' },
      },
    });
    dispatchSpy.mockClear();
    selectQwen();
    fireEvent.click(screen.getByTestId('qwen-design-voice'));

    expect(screen.getByTestId('qwen-design-error')).toHaveTextContent('cloned voice');
    /* THE discriminator: pre-fix nothing stops the dispatch — the mock
       cast-design layer has no cast state to refuse it against, so the
       character would be silently "designed" onto Qwen, off its clone. */
    expect(dispatchSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: castDesignActions.designSingleRequested.type }),
    );
  });

  it('[C-6b] refuses a FIRST design when clonedElsewhereInSeries is true, even with no book-local clone', async () => {
    const { dispatchSpy } = renderWithBook({
      ...baseChar,
      voiceStyle: 'a steady adult voice',
      clonedElsewhereInSeries: true,
    });
    dispatchSpy.mockClear();
    selectQwen();
    fireEvent.click(screen.getByTestId('qwen-design-voice'));

    expect(screen.getByTestId('qwen-design-error')).toHaveTextContent('cloned voice');
    expect(dispatchSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: castDesignActions.designSingleRequested.type }),
    );
  });

  it('renders DesignProgress when a single design is in flight for this character', async () => {
    const { store } = renderWithBook({ ...baseChar, voiceStyle: 'a steady adult voice' });
    selectQwen();
    act(() => {
      store.dispatch(
        castDesignActions.beginSingle({
          bookId: 'book-1',
          characterId: 'halloran',
          name: 'Captain Halloran',
          mode: 'first',
          lastTickAt: 1,
        }),
      );
    });
    expect(await screen.findByTestId('design-waveform')).toBeInTheDocument();
    // beginSingle seeds phase:'loading-model' (#1092 — avoids the freeing-vram
    // flash); the real phase still flows through via the SSE relay.
    expect(screen.getByText(/loading the design model/i)).toBeInTheDocument();
  });

  it('opens the compare modal when the slice is ready-to-compare for this character', async () => {
    const { store } = renderWithBook({
      ...baseChar,
      ttsEngine: 'qwen',
      voiceId: 'v_hal',
      overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
      voiceStyle: 'a steady adult voice',
    });
    act(() => {
      store.dispatch(
        castDesignActions.beginSingle({
          bookId: 'book-1',
          characterId: 'halloran',
          name: 'Captain Halloran',
          mode: 'redesign',
          lastTickAt: 1,
        }),
      );
      store.dispatch(
        castDesignActions.previewReady({
          bookId: 'book-1',
          characterId: 'halloran',
          previewVoiceId: 'qwen-halloran-preview',
          previewUrl: '/audio/voices/char-halloran-preview.mp3',
          persona: 'a steady adult voice',
          lastTickAt: 2,
        }),
      );
    });
    expect(await screen.findByRole('dialog', { name: /compare/i })).toBeInTheDocument();
  });

  it('portals the compare modal OUTSIDE the clip-path drawer panel (regression: compare rendered clipped underneath the drawer)', async () => {
    /* The drawer panel carries `scrollbar-thin`, whose `clip-path: inset(...)`
       clips ALL descendants — including `position: fixed` ones. If the
       full-screen A/B compare overlay renders as a DOM child of the panel it is
       clipped to the ~520px drawer column ("rendered underneath the drawer"),
       so it MUST be portaled out to document.body. jsdom can't see clip-path,
       but it CAN assert the overlay is not nested in the clipped panel. */
    const { store } = renderWithBook({
      ...baseChar,
      ttsEngine: 'qwen',
      voiceId: 'v_hal',
      overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
      voiceStyle: 'a steady adult voice',
    });
    act(() => {
      store.dispatch(
        castDesignActions.beginSingle({
          bookId: 'book-1',
          characterId: 'halloran',
          name: 'Captain Halloran',
          mode: 'redesign',
          lastTickAt: 1,
        }),
      );
      store.dispatch(
        castDesignActions.previewReady({
          bookId: 'book-1',
          characterId: 'halloran',
          previewVoiceId: 'qwen-halloran-preview',
          previewUrl: '/audio/voices/char-halloran-preview.mp3',
          persona: 'a steady adult voice',
          lastTickAt: 2,
        }),
      );
    });
    const overlay = await screen.findByTestId('voice-compare-overlay');
    const drawerAside = document.querySelector('[data-tour-id="profile-drawer"]');
    expect(drawerAside).toBeTruthy();
    expect(drawerAside!.contains(overlay)).toBe(false);
  });

  it('on Save writes ttsEngine=qwen + the qwen override series-scoped', async () => {
    setVoiceOverride.mockClear();
    const onSave = vi.fn();
    const char = {
      ...baseChar,
      voiceId: 'v_hal',
      /* A full link: a bare `voiceId` reads as borrowed (#6243). */
      matchedFrom: { bookId: 'book-0', characterId: 'hal-prev', confidence: 1 },
      voiceStyle: 'a steady adult voice',
    };
    const { store } = renderWithBook(char, onSave);
    selectQwen();
    /* First design dispatches a background request; the middleware persists +
       mirrors the qwen override into the cast slice, which the drawer reflects
       into designedVoiceId. Seed that mirror here (no middleware in this store). */
    fireEvent.click(screen.getByTestId('qwen-design-voice'));
    store.dispatch(castActions.setCharacters([char]));
    store.dispatch(
      castActions.setQwenOverrideName({ characterId: 'halloran', voiceId: 'qwen-halloran' }),
    );
    await waitFor(() => expect(screen.getByTestId('qwen-designed-confirm')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));

    /* onSave carries the per-character engine + the qwen override slot. */
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const saved = onSave.mock.calls[0][0] as Character;
    expect(saved.ttsEngine).toBe('qwen');
    expect(saved.overrideTtsVoices?.qwen?.name).toBe('qwen-halloran');

    /* Series-scoped override write fired with scope:'series' + bookId. */
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'v_hal',
      { engine: 'qwen', name: 'qwen-halloran' },
      { scope: 'series', bookId: 'book-1', characterId: 'halloran', voiceBefore: null },
    );
  });

  /* #4104 — the series write is fire-and-forget: a refusal must still tell the
     user, while the open book's own save (onSave) is kept. */
  async function saveWithSeriesWriteRejecting(err: Error) {
    setVoiceOverride.mockClear();
    setVoiceOverride.mockRejectedValueOnce(err);
    const onSave = vi.fn();
    const char = { ...baseChar, voiceId: 'v_hal', voiceStyle: 'a steady adult voice' };
    const { store } = renderWithBook(char, onSave);
    selectQwen();
    fireEvent.click(screen.getByTestId('qwen-design-voice'));
    store.dispatch(castActions.setCharacters([char]));
    store.dispatch(
      castActions.setQwenOverrideName({ characterId: 'halloran', voiceId: 'qwen-halloran' }),
    );
    await waitFor(() => expect(screen.getByTestId('qwen-designed-confirm')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    return { store, onSave };
  }

  it('on Save, a clone-refused series write tells the user and keeps the local save', async () => {
    const refusal = Object.assign(new Error('Voice has a consented cloned voice'), { status: 409 });
    const { store, onSave } = await saveWithSeriesWriteRejecting(refusal);
    await waitFor(() =>
      expect(selectToasts(store.getState()).map((t) => t.message)).toEqual([
        'Saved for this book only. Another book in the series uses a cloned voice for this character, so the rest of the series was left as it was.',
      ]),
    );
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('on Save, a scan_blind series refusal is an error toast with the retry sentence, not the clone message (#5426)', async () => {
    const sentence = 'A library folder could not be read, so the series was not updated. Try again.';
    const refusal = Object.assign(new Error(sentence), {
      status: 409,
      body: { error: sentence, code: 'scan_blind' },
    });
    const { store, onSave } = await saveWithSeriesWriteRejecting(refusal);
    await waitFor(() => expect(selectToasts(store.getState())).toHaveLength(1));
    const [toast] = selectToasts(store.getState());
    expect(toast.kind).toBe('error');
    expect(toast.message).toContain(sentence);
    expect(toast.message).not.toContain('cloned voice');
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('on Save, a voice the server says was deleted is told as such, and the save is kept (#6891)', async () => {
    const gone = Object.assign(new Error('That voice was deleted, so it was not saved.'), {
      code: 'voice_deleted',
    });
    const { store, onSave } = await saveWithSeriesWriteRejecting(gone);
    await waitFor(() =>
      expect(selectToasts(store.getState()).map((t) => t.message)).toEqual([
        'The voice of Captain Halloran was deleted, so it was not saved.',
      ]),
    );
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('on Save, a deleted voice with a failed cast save says it is not saved yet (#6891)', async () => {
    bookSave.failed = true;
    try {
      const gone = Object.assign(new Error('That voice was deleted, so it was not saved.'), {
        code: 'voice_deleted',
      });
      const { store } = await saveWithSeriesWriteRejecting(gone);
      await waitFor(() =>
        expect(selectToasts(store.getState()).map((t) => t.message)).toEqual([
          "The voice of Captain Halloran isn't saved yet. Open the character again and click Save changes.",
        ]),
      );
    } finally {
      bookSave.failed = false;
    }
  });

  it('on Save, any other series-write failure shows a generic failure message', async () => {
    const { store, onSave } = await saveWithSeriesWriteRejecting(new Error('network down'));
    await waitFor(() =>
      expect(selectToasts(store.getState()).map((t) => t.message)).toEqual([
        'Saved for this book, but the voice could not be applied to the rest of the series.',
      ]),
    );
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('hides the preset Model voice picker while Qwen is selected', async () => {
    renderWithBook({ ...baseChar, voiceStyle: 'a steady adult voice' }, vi.fn());
    /* Preset picker label present before switching. */
    expect(screen.getByText('Model voice')).toBeTruthy();
    selectQwen();
    expect(screen.queryByText('Model voice')).toBeNull();
  });

  it('shows a bespoke Qwen card line (not the preset descriptor) when the character is Qwen', async () => {
    /* The Voice profile card must resolve against the CHARACTER's engine,
       not the project engine. A Qwen character with no designed voice shows
       "Qwen · No voice designed yet"; a designed one shows the voiceId +
       "Designed voice". Either way the preset descriptor (e.g. a Kokoro
       "Light · Male · US" line) must NOT appear. */
    renderWithBook({
      ...baseChar,
      ttsEngine: 'qwen',
      voiceStyle: 'a steady adult voice',
      overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
    });
    /* Card shows the bespoke Qwen line. */
    expect(screen.getByText(/Designed voice/)).toBeTruthy();
    expect(screen.getByText('qwen-halloran')).toBeTruthy();
    /* No preset register/gender descriptor leaks through. */
    expect(screen.queryByText(/· Male · US/)).toBeNull();
  });

  it('updates the card to a Qwen bespoke line live when switching engine to Qwen', async () => {
    /* The in-drawer engineChoice must drive the card immediately — before
       Save — so the user sees the engine switch reflected. A character
       whose project engine is the Kokoro default starts with a preset
       line; switching to Qwen flips the card to the bespoke line. */
    renderWithBook({ ...baseChar, voiceStyle: 'a steady adult voice' });
    selectQwen();
    /* With no designed voice yet, the card reads the "not designed" copy. */
    expect(screen.getByText(/No voice designed yet/)).toBeTruthy();
  });

  /* Regression: "Play 12s sample" used to send the project modelKey + a
     subject with no qwen override, so the server resolved engine=qwen with an
     empty voice name and the sidecar 400'd ("`voice` is required."). The
     sample must route to the Qwen model key and carry the designed voiceId. */
  it('Play sample for a Qwen character routes to the Qwen model key + injects the designed voiceId', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    vi.mocked(playSampleWithAutoLoad).mockResolvedValueOnce({ analyzerEvicted: false });
    renderWithBook({
      ...baseChar,
      ttsEngine: 'qwen',
      voiceStyle: 'a steady adult voice',
      overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
    });
    const playBtn = screen.getByRole('button', { name: /Play 12s sample/i }) as HTMLButtonElement;
    expect(playBtn.disabled).toBe(false);
    fireEvent.click(playBtn);
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    const args = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
    expect(args.modelKey).toBe('qwen3-tts-0.6b');
    expect(args.voice.overrideTtsVoices?.qwen?.name).toBe('qwen-halloran');
  });

  it('disables Play sample for a Qwen character with no designed voice (no API call)', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    renderWithBook({ ...baseChar, ttsEngine: 'qwen', voiceStyle: 'a steady adult voice' });
    const playBtn = screen.getByRole('button', { name: /Play 12s sample/i }) as HTMLButtonElement;
    expect(playBtn.disabled).toBe(true);
    expect(screen.getByText(/Design a Qwen voice below before sampling\./)).toBeTruthy();
    fireEvent.click(playBtn);
    expect(playSampleWithAutoLoad).not.toHaveBeenCalled();
  });

  it('enables Play sample after designing a voice this session, with the staged voiceId', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    vi.mocked(playSampleWithAutoLoad).mockResolvedValueOnce({ analyzerEvicted: false });
    /* No persisted override yet → Play starts disabled. */
    const char = { ...baseChar, ttsEngine: 'qwen' as const, voiceStyle: 'a steady adult voice' };
    const { store } = renderWithBook(char);
    expect(
      (screen.getByRole('button', { name: /Play 12s sample/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
    /* First design dispatches a background request; once the middleware mirrors
       the qwen override into the cast slice (seeded here), the drawer reflects
       it into designedVoiceId and the sample unblocks. */
    fireEvent.click(screen.getByTestId('qwen-design-voice'));
    store.dispatch(castActions.setCharacters([char]));
    store.dispatch(
      castActions.setQwenOverrideName({ characterId: 'halloran', voiceId: 'qwen-halloran' }),
    );
    await waitFor(() => expect(screen.getByTestId('qwen-designed-confirm')).toBeTruthy());
    const playBtn = screen.getByRole('button', { name: /Play 12s sample/i }) as HTMLButtonElement;
    expect(playBtn.disabled).toBe(false);
    fireEvent.click(playBtn);
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    const args = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
    expect(args.modelKey).toBe('qwen3-tts-0.6b');
    expect(args.voice.overrideTtsVoices?.qwen?.name).toBe('qwen-halloran');
  });

  it('Play sample for a non-Qwen character keeps the project model key + injects no qwen override', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    vi.mocked(playSampleWithAutoLoad).mockResolvedValueOnce({ analyzerEvicted: false });
    const { store } = renderDrawer({ ...baseChar, evidence: evidenceLongFirst });
    fireEvent.click(screen.getByRole('button', { name: /Play 12s sample/i }));
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    const args = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
    expect(args.modelKey).toBe(store.getState().ui.ttsModelKey);
    expect(args.voice.overrideTtsVoices?.qwen).toBeUndefined();
  });

  it('auditions a Kokoro-overridden character in Kokoro, not the book default engine (#1839)', async () => {
    /* Book default is Coqui XTTS; this character is overridden to Kokoro via the
       engine picker (which offers coqui — profile-drawer.tsx:1163). Before the
       fix the request carried the PROJECT key (coqui-xtts-v2) and
       voice-sample.ts:121 derives the engine FROM that key on the
       character-audition branch, so the preview played in Coqui. */
    vi.mocked(playSampleWithAutoLoad).mockClear();
    vi.mocked(playSampleWithAutoLoad).mockResolvedValueOnce({ analyzerEvicted: false });
    const { store } = renderWithBook({ ...baseChar, ttsEngine: 'kokoro' });
    act(() => {
      store.dispatch(uiSlice.actions.setTtsModelKey('coqui-xtts-v2'));
    });

    fireEvent.click(screen.getByRole('button', { name: /Play 12s sample/i }));

    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    expect(vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args.modelKey).toBe('kokoro-v1');
  });

  it('auditions a Qwen character at the book tier, not the 0.6B floor (#1839)', async () => {
    /* The Start-generation modal writes ui.ttsModelKey and the cast pins
       together (layout.tsx:1731-1760), so a 1.7B session key means "this book
       renders at 1.7B" — the preview must match. */
    vi.mocked(playSampleWithAutoLoad).mockClear();
    vi.mocked(playSampleWithAutoLoad).mockResolvedValueOnce({ analyzerEvicted: false });
    const { store } = renderWithBook({
      ...baseChar,
      ttsEngine: 'qwen',
      voiceStyle: 'a steady adult voice',
      overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
    });
    act(() => {
      store.dispatch(uiSlice.actions.setTtsModelKey('qwen3-tts-1.7b'));
    });

    fireEvent.click(screen.getByRole('button', { name: /Play 12s sample/i }));

    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    expect(vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args.modelKey).toBe('qwen3-tts-1.7b');
  });
});

describe('ProfileDrawer "My voices" picker + "Save to my voices" (fs-38 Wave 1, Task 16)', () => {
  const myVoicesFixture: VoiceLibraryEntry[] = [
    {
      voiceUuid: 'lib1',
      name: 'Captain Halloran (library)',
      provenance: 'designed',
      tags: [],
      pinned: false,
      engines: { qwen: { status: 'ready' } },
      createdAt: '2026-06-01T09:00:00.000Z',
      updatedAt: '2026-06-01T09:00:00.000Z',
    },
  ];

  beforeEach(() => {
    assignLibraryVoice.mockClear();
    unassignLibraryVoice.mockClear();
    promoteToLibrary.mockClear();
    listVoiceLibrary.mockClear();
  });

  it('lists "My voices" entries when Qwen is the effective engine', () => {
    renderDrawer(
      { ...baseChar, ttsEngine: 'qwen' },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );
    expect(screen.getByTestId('profile-drawer-my-voice-lib1')).toHaveTextContent(
      'Captain Halloran (library)',
    );
  });

  it('hides the "My voices" group + Save button on a non-Qwen character', () => {
    renderDrawer(
      { ...baseChar, ttsEngine: 'kokoro', overrideTtsVoices: { qwen: { name: 'qwen-halloran' } } },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );
    expect(screen.queryByTestId('profile-drawer-my-voice-lib1')).toBeNull();
    expect(screen.queryByTestId('profile-drawer-save-to-my-voices')).toBeNull();
  });

  it('clicking a "My voices" entry dispatches assignVoice(uuid, {bookId, characterId, modelKey}) — modelKey reflects the qwen engine choice', async () => {
    assignLibraryVoice.mockResolvedValue({ updated: 1, written: ['qwen'] });
    renderDrawer(
      { ...baseChar, ttsEngine: 'qwen' },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );
    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));
    await waitFor(() =>
      expect(assignLibraryVoice).toHaveBeenCalledWith('lib1', {
        bookId: 'book-1',
        characterId: 'halloran',
        modelKey: 'qwen3-tts-0.6b',
      }),
    );
  });

  it.each([
    ['yes', 'Change voice', 2],
    ['cancel', 'Cancel', 1],
  ])('asks before a "My voices" pick takes a last voice (%s)', async (_label, button, sent) => {
    assignLibraryVoice.mockRejectedValueOnce(
      Object.assign(new Error('last voice'), { code: 'last_voice', books: 3 }),
    );
    renderDrawer(
      { ...baseChar, ttsEngine: 'qwen' },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );
    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));
    const dialog = await screen.findByRole('dialog', { name: /^Use Captain Halloran \(library\) for/ });
    expect(dialog).toHaveTextContent(
      'No other character uses this voice. This changes 3 books. Change it anyway?',
    );
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: button }));
    });
    expect(screen.queryByRole('dialog', { name: /^Use / })).toBeNull();
    expect(assignLibraryVoice).toHaveBeenCalledTimes(sent);
    if (sent === 2)
      expect(assignLibraryVoice.mock.calls[1][1]).toMatchObject({ confirmLastVoice: true });
  });

  /* Fix wave 2 (review) — the "ordering trap". The engine picker's choice is
     held in LOCAL drawer state (`engineChoice`) and only written onto
     `character.ttsEngine` on Save; assignMyVoice fires the assign IMMEDIATELY,
     ahead of Save. A character with NO saved ttsEngine (so the "My voices"
     group is hidden until Qwen is picked) proves the assign call reads the
     drawer's PENDING engine choice, not the character's still-empty saved
     one — the bug this fix wave closes. */
  it('sends the PENDING (not-yet-Saved) engine choice as modelKey — the ordering-trap fix', async () => {
    assignLibraryVoice.mockResolvedValue({ updated: 1, written: ['qwen'] });
    renderDrawer(
      { ...baseChar, ttsEngine: undefined },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );
    // The character has no saved ttsEngine yet, so "My voices" isn't shown
    // until the (unsaved) engine picker is switched to Qwen.
    expect(screen.queryByTestId('profile-drawer-my-voice-lib1')).toBeNull();
    fireEvent.change(screen.getByLabelText('Voice engine for this character'), {
      target: { value: 'qwen' },
    });
    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));
    await waitFor(() =>
      expect(assignLibraryVoice).toHaveBeenCalledWith('lib1', {
        bookId: 'book-1',
        characterId: 'halloran',
        modelKey: 'qwen3-tts-0.6b',
      }),
    );
  });

  const sharedMark = (store: ReturnType<typeof renderDrawer>['store']) =>
    store.getState().cast.characters.find((c) => c.id === 'halloran')?.sharedVoiceId;
  const markedRow: Character = {
    ...baseChar,
    ttsEngine: 'qwen',
    voiceId: 'v_hal',
    sharedVoiceId: 'v_hal',
  };

  it('a "My voices" assign removes the shared-voice mark from the row (#6283)', async () => {
    assignLibraryVoice.mockResolvedValue({ updated: 1, written: ['qwen'] });
    const { store } = renderDrawer(markedRow, {
      bookId: 'book-1',
      myVoices: myVoicesFixture,
      live: true,
    });
    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));
    await waitFor(() => expect(assignLibraryVoice).toHaveBeenCalled());
    await waitFor(() => expect(sharedMark(store)).toBeUndefined());
  });

  it.each([
    ['removes the mark when it took a voice away', ['qwen' as const], undefined],
    ['keeps the mark when it took nothing', [], 'v_hal'],
  ])('a "My voices" removal %s (#6283)', async (_what, cleared, mark) => {
    unassignLibraryVoice.mockResolvedValue({ cleared });
    const { store } = renderDrawer(
      {
        ...markedRow,
        overrideTtsVoices: {
          qwen: { name: 'qwen-lib1', libraryUuid: 'lib1', provenance: 'designed' },
        },
      },
      { bookId: 'book-1', myVoices: myVoicesFixture, live: true },
    );
    fireEvent.click(screen.getByTestId('profile-drawer-remove-my-voice'));
    await waitFor(() => expect(unassignLibraryVoice).toHaveBeenCalled());
    /* The button is busy until the handler has applied the answer. */
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(sharedMark(store)).toBe(mark);
  });

  it('shows "Save to my voices" once the character has a designed Qwen voice', () => {
    renderDrawer(
      {
        ...baseChar,
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
      },
      { bookId: 'book-1' },
    );
    expect(screen.getByTestId('profile-drawer-save-to-my-voices')).toBeInTheDocument();
  });

  it('hides "Save to my voices" + the "Voice designed" line when the cast slot is a CLONE (consent bypass)', () => {
    renderDrawer(
      {
        ...baseChar,
        ttsEngine: 'qwen',
        overrideTtsVoices: {
          qwen: { name: 'qwen-cloneA', libraryUuid: 'cloneA', provenance: 'cloned' },
        },
      },
      { bookId: 'book-1' },
    );
    expect(screen.queryByTestId('profile-drawer-save-to-my-voices')).toBeNull();
    expect(screen.queryByTestId('qwen-designed-confirm')).toBeNull();
  });

  it('hides "Save to my voices" right after a CLONED My-voices entry is picked', async () => {
    assignLibraryVoice.mockResolvedValue({ updated: 1, written: ['qwen'] });
    const cloned: VoiceLibraryEntry = {
      ...myVoicesFixture[0],
      voiceUuid: 'clone1',
      name: 'My clone',
      provenance: 'cloned',
    };
    renderDrawer(
      { ...baseChar, ttsEngine: 'qwen' },
      { bookId: 'book-1', myVoices: [...myVoicesFixture, cloned], live: true },
    );
    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-clone1'));
    await waitFor(() =>
      expect(assignLibraryVoice).toHaveBeenCalledWith('clone1', expect.anything()),
    );
    await waitFor(() => expect(screen.queryByTestId('profile-drawer-my-voice-clone1')).toBeNull());
    expect(screen.queryByTestId('profile-drawer-save-to-my-voices')).toBeNull();
    expect(screen.queryByTestId('qwen-designed-confirm')).toBeNull();
  });

  it('after picking a clone then Removing it, a fresh design shows Save + the designed line again', async () => {
    assignLibraryVoice.mockResolvedValue({ updated: 1, written: ['qwen'] });
    unassignLibraryVoice.mockResolvedValue({ cleared: ['qwen'] });
    const cloned: VoiceLibraryEntry = {
      ...myVoicesFixture[0],
      voiceUuid: 'clone1',
      name: 'My clone',
      provenance: 'cloned',
    };
    const { store } = renderDrawer(
      { ...baseChar, ttsEngine: 'qwen' },
      { bookId: 'book-1', myVoices: [...myVoicesFixture, cloned], live: true },
    );
    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-clone1'));
    await waitFor(() =>
      expect(screen.getByTestId('profile-drawer-remove-my-voice')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('profile-drawer-remove-my-voice'));
    await waitFor(() => expect(unassignLibraryVoice).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('profile-drawer-remove-my-voice')).toBeNull());
    act(() => {
      store.dispatch(
        castActions.setOverrideVoiceName({
          characterId: 'halloran',
          engine: 'qwen',
          name: 'qwen-halloran-fresh',
          provenance: 'designed',
        }),
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId('profile-drawer-save-to-my-voices')).toBeInTheDocument(),
    );
    expect(screen.getByTestId('qwen-designed-confirm')).toBeInTheDocument();
  });

  it('hides "Save to my voices" when the slot says designed but its My-voices ENTRY is cloned', () => {
    const relabelled: VoiceLibraryEntry = {
      ...myVoicesFixture[0],
      voiceUuid: 'relab1',
      provenance: 'cloned',
    };
    renderDrawer(
      {
        ...baseChar,
        ttsEngine: 'qwen',
        overrideTtsVoices: {
          qwen: { name: 'qwen-relab1', libraryUuid: 'relab1', provenance: 'designed' },
        },
      },
      { bookId: 'book-1', myVoices: [relabelled] },
    );
    expect(screen.queryByTestId('profile-drawer-save-to-my-voices')).toBeNull();
    expect(screen.queryByTestId('qwen-designed-confirm')).toBeNull();
  });

  it.each([
    [
      'consent',
      {
        consent: {
          personName: 'Dad',
          relationship: 'family-with-permission',
          permittedUse: 'personal',
          attestedAt: '2026-01-01T00:00:00.000Z',
          attestedBy: 'me',
        },
      },
    ],
    ['a clonedFrom link', { clonedFrom: 'orig-clone' }],
  ])(
    'hides "Save to my voices" when the slot says designed but its entry carries %s',
    (_l, over) => {
      const relabelled = {
        ...myVoicesFixture[0],
        voiceUuid: 'relab2',
        ...over,
      } as VoiceLibraryEntry;
      renderDrawer(
        {
          ...baseChar,
          ttsEngine: 'qwen',
          overrideTtsVoices: {
            qwen: { name: 'qwen-relab2', libraryUuid: 'relab2', provenance: 'designed' },
          },
        },
        { bookId: 'book-1', myVoices: [relabelled] },
      );
      expect(screen.queryByTestId('profile-drawer-save-to-my-voices')).toBeNull();
      expect(screen.queryByTestId('qwen-designed-confirm')).toBeNull();
    },
  );

  it('fetches the library when the slot names an entry the store lacks, hiding Save until it loads', async () => {
    listVoiceLibraryResult = [{ ...myVoicesFixture[0], voiceUuid: 'des9' }];
    renderDrawer(
      {
        ...baseChar,
        ttsEngine: 'qwen',
        overrideTtsVoices: {
          qwen: { name: 'qwen-des9', libraryUuid: 'des9', provenance: 'designed' },
        },
      },
      { bookId: 'book-1' },
    );
    expect(screen.queryByTestId('profile-drawer-save-to-my-voices')).toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId('profile-drawer-save-to-my-voices')).toBeInTheDocument(),
    );
    listVoiceLibraryResult = [];
  });

  it('keeps Save hidden after the fetch when the loaded entry is cloned', async () => {
    listVoiceLibraryResult = [{ ...myVoicesFixture[0], voiceUuid: 'des8', provenance: 'cloned' }];
    renderDrawer(
      {
        ...baseChar,
        ttsEngine: 'qwen',
        overrideTtsVoices: {
          qwen: { name: 'qwen-des8', libraryUuid: 'des8', provenance: 'designed' },
        },
      },
      { bookId: 'book-1' },
    );
    await waitFor(() => expect(listVoiceLibraryResult.length).toBe(1));
    await act(async () => {});
    expect(screen.queryByTestId('profile-drawer-save-to-my-voices')).toBeNull();
    listVoiceLibraryResult = [];
  });

  it('loads My voices on mount from an idle store, offering the picker with no slot assignment (#5053)', async () => {
    listVoiceLibraryResult = [{ ...myVoicesFixture[0], voiceUuid: 'fresh1' }];
    renderDrawer({ ...baseChar, ttsEngine: 'qwen' }, { bookId: 'book-1' });
    await waitFor(() =>
      expect(screen.getByTestId('profile-drawer-my-voice-fresh1')).toBeInTheDocument(),
    );
    expect(listVoiceLibrary).toHaveBeenCalledTimes(1);
    listVoiceLibraryResult = [];
  });

  it('retries the My voices load once on mount after an earlier failed load (#5053)', async () => {
    listVoiceLibraryResult = [{ ...myVoicesFixture[0], voiceUuid: 'retry1' }];
    renderDrawer({ ...baseChar, ttsEngine: 'qwen' }, { bookId: 'book-1', libraryStatus: 'error' });
    await waitFor(() =>
      expect(screen.getByTestId('profile-drawer-my-voice-retry1')).toBeInTheDocument(),
    );
    expect(listVoiceLibrary).toHaveBeenCalledTimes(1);
    listVoiceLibraryResult = [];
  });

  it('does not loop when the retry on mount fails again (#5053)', async () => {
    listVoiceLibrary.mockRejectedValueOnce(new Error('503'));
    const { store } = renderDrawer(
      { ...baseChar, ttsEngine: 'qwen' },
      { bookId: 'book-1', libraryStatus: 'error' },
    );
    await waitFor(() => expect(listVoiceLibrary).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(store.getState().voiceLibrary.status).toBe('error'));
    await act(async () => {});
    expect(listVoiceLibrary).toHaveBeenCalledTimes(1);
  });

  it('does not refetch My voices on mount when the library is already ready (#5053)', async () => {
    renderDrawer(
      { ...baseChar, ttsEngine: 'qwen' },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );
    await act(async () => {});
    expect(listVoiceLibrary).not.toHaveBeenCalled();
  });

  it('offers a fetched designed entry but not an imported one to a Coqui character (#5053)', async () => {
    listVoiceLibraryResult = [
      { ...myVoicesFixture[0], voiceUuid: 'freshC' },
      { ...myVoicesFixture[0], voiceUuid: 'freshImp', provenance: 'imported' },
    ];
    renderDrawer({ ...baseChar, ttsEngine: 'coqui' }, { bookId: 'book-1' });
    await waitFor(() =>
      expect(screen.getByTestId('profile-drawer-my-voice-freshC')).toBeInTheDocument(),
    );
    expect(screen.queryByTestId('profile-drawer-my-voice-freshImp')).toBeNull();
    listVoiceLibraryResult = [];
  });

  it('still shows "Save to my voices" for a DESIGNED qwen slot when the coqui slot is a clone', () => {
    renderDrawer(
      {
        ...baseChar,
        ttsEngine: 'qwen',
        overrideTtsVoices: {
          qwen: { name: 'qwen-desP', libraryUuid: 'desP', provenance: 'designed' },
          coqui: { name: 'xtts-cloneP', libraryUuid: 'cloneP', provenance: 'cloned' },
        },
      },
      { bookId: 'book-1', myVoices: [{ ...myVoicesFixture[0], voiceUuid: 'desP' }] },
    );
    expect(screen.getByTestId('profile-drawer-save-to-my-voices')).toBeInTheDocument();
    expect(screen.getByTestId('qwen-designed-confirm')).toBeInTheDocument();
  });

  it('does not show "Save to my voices" before any Qwen voice is designed', () => {
    renderDrawer({ ...baseChar, ttsEngine: 'qwen' }, { bookId: 'book-1' });
    expect(screen.queryByTestId('profile-drawer-save-to-my-voices')).toBeNull();
  });

  it('clicking "Save to my voices" dispatches promoteCharacterVoice({bookId, characterId, name})', async () => {
    promoteToLibrary.mockResolvedValue({ voiceUuid: 'lib-new', name: 'Captain Halloran' });
    renderDrawer(
      {
        ...baseChar,
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
      },
      { bookId: 'book-1' },
    );
    fireEvent.click(screen.getByTestId('profile-drawer-save-to-my-voices'));
    await waitFor(() =>
      expect(promoteToLibrary).toHaveBeenCalledWith({
        bookId: 'book-1',
        characterId: 'halloran',
        name: 'Captain Halloran',
      }),
    );
  });

  /* fs-38 Wave 3c Task 26 — coqui is the OTHER clone-capable engine
     (tts-voice-mapping.ts resolveTtsVoiceForCharacter's coqui branch).
     "My voices" now surfaces there too, and assignMyVoice must route the
     optimistic write to the coqui slot instead of hardcoding qwen. */
  it('lists "My voices" entries when Coqui is the effective engine', () => {
    renderDrawer(
      { ...baseChar, ttsEngine: 'coqui' },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );
    expect(screen.getByTestId('profile-drawer-my-voice-lib1')).toHaveTextContent(
      'Captain Halloran (library)',
    );
  });

  it('filters out "imported" entries from the coqui My-voices list (fs-38 Wave 3c Task 26 fix round 1 [F2])', () => {
    /* resolveTtsVoiceForCharacter's coqui branch only recognises provenance
       'cloned' | 'designed' (tts-voice-mapping.ts); an 'imported' entry
       assigned here would write a slot the resolver can't read, so the card
       line + Play sample would silently show a stock catalog voice until
       the next cast refetch. */
    const importedEntry: VoiceLibraryEntry = {
      voiceUuid: 'lib-imported-1',
      name: 'Imported voice',
      provenance: 'imported',
      tags: [],
      pinned: false,
      engines: { xtts: { status: 'ready' } },
      createdAt: '2026-07-01T09:00:00.000Z',
      updatedAt: '2026-07-01T09:00:00.000Z',
    };
    renderDrawer(
      { ...baseChar, ttsEngine: 'coqui' },
      { bookId: 'book-1', myVoices: [...myVoicesFixture, importedEntry] },
    );
    /* The 'designed' fixture entry (lib1) is still offered — only the
       provenance the resolver can't read is filtered. */
    expect(screen.getByTestId('profile-drawer-my-voice-lib1')).toBeInTheDocument();
    expect(screen.queryByTestId('profile-drawer-my-voice-lib-imported-1')).toBeNull();
  });

  it('does NOT filter "imported" entries for a qwen-routed character (the resolver never gates on provenance for qwen)', () => {
    const importedEntry: VoiceLibraryEntry = {
      voiceUuid: 'lib-imported-1',
      name: 'Imported voice',
      provenance: 'imported',
      tags: [],
      pinned: false,
      engines: { qwen: { status: 'ready' } },
      createdAt: '2026-07-01T09:00:00.000Z',
      updatedAt: '2026-07-01T09:00:00.000Z',
    };
    renderDrawer(
      { ...baseChar, ttsEngine: 'qwen' },
      { bookId: 'book-1', myVoices: [importedEntry] },
    );
    expect(screen.getByTestId('profile-drawer-my-voice-lib-imported-1')).toBeInTheDocument();
  });

  it('clicking a "My voices" entry on a coqui-routed character writes overrideTtsVoices.coqui, not qwen', async () => {
    /* The load-bearing case per the task: a QWEN-routed character can't
       distinguish "always writes qwen" from "writes the routed engine" — the
       assertion would pass either way. Only a coqui-routed fixture proves the
       write actually follows the routed engine. */
    /* GATE 1 [F1] — a CLONED entry is clone-capable on both engines, so the
       real route writes both slots and says so. The coqui slot is still the
       discriminator: a client that ignored `written` and hardwired qwen would
       leave it undefined. */
    assignLibraryVoice.mockResolvedValue({ updated: 1, written: ['qwen', 'coqui'] });
    fetchDesignedPersona.mockClear();
    const clonedEntry: VoiceLibraryEntry = {
      voiceUuid: 'lib-clone-1',
      name: 'Halloran (cloned)',
      provenance: 'cloned',
      tags: [],
      pinned: false,
      engines: { xtts: { status: 'ready' } },
      createdAt: '2026-07-01T09:00:00.000Z',
      updatedAt: '2026-07-01T09:00:00.000Z',
    };
    const coquiChar: Character = { ...baseChar, ttsEngine: 'coqui' };
    const { store } = renderDrawer(coquiChar, { bookId: 'book-1', myVoices: [clonedEntry] });
    /* Mirror what a real cast hydrate provides — the optimistic write needs
       a character in the cast slice to land on (renderDrawer's store starts
       with an empty cast slice; the drawer itself reads `character` from
       its own prop, not the store). */
    store.dispatch(castActions.setCharacters([coquiChar]));

    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib-clone-1'));

    await waitFor(() =>
      expect(assignLibraryVoice).toHaveBeenCalledWith('lib-clone-1', {
        bookId: 'book-1',
        characterId: 'halloran',
        modelKey: 'coqui-xtts-v2',
      }),
    );

    const halloran = store.getState().cast.characters.find((c) => c.id === 'halloran');
    expect(halloran?.overrideTtsVoices?.coqui).toEqual({
      name: 'xtts-lib-clone-1',
      libraryUuid: 'lib-clone-1',
      provenance: 'cloned',
    });
    /* The route writes qwen unconditionally alongside coqui, and `written`
       reports both — so the mirror carries the qwen storage key too, NOT the
       xtts one (which would mean the loop ignored the per-slot prefix). */
    expect(halloran?.overrideTtsVoices?.qwen).toEqual({
      name: 'qwen-lib-clone-1',
      libraryUuid: 'lib-clone-1',
      provenance: 'cloned',
    });

    /* [F3] Pins the routedEngine === 'qwen' guard on setDesignedVoiceId: an
       xtts-prefixed designedVoiceId would leak into the plan-149 persona-fetch
       effect (guarded only on `!designedVoiceId`, not on engine) and fire
       fetchDesignedPersona for a coqui character. The guard is otherwise
       unpinned — every other assertion in this describe block never observes
       designedVoiceId at all. */
    await Promise.resolve();
    expect(fetchDesignedPersona).not.toHaveBeenCalled();
  });

  /* GATE 1 [F1] — the review finding this closes. `POST /assign` always
     writes qwen but writes coqui only when `shouldWriteCoquiSlot` holds (a
     designed entry needs its retained reference clip still on disk). Before
     the fix the drawer mirrored a coqui assignment on ANY 200, so this exact
     server response produced a "My voice" coqui slot cast.json never carried
     — and the assign thunk refetches the LIBRARY, not the cast, so nothing
     ever reconciled it. */
  it('[F1] does NOT write the coqui slot when the assign response says only qwen was written', async () => {
    assignLibraryVoice.mockResolvedValue({ updated: 1, written: ['qwen'] });
    const designedNoClipEntry: VoiceLibraryEntry = {
      voiceUuid: 'lib-designed-noclip',
      name: 'Halloran (designed)',
      provenance: 'designed',
      tags: [],
      pinned: false,
      engines: { qwen: { status: 'ready' } },
      createdAt: '2026-07-01T09:00:00.000Z',
      updatedAt: '2026-07-01T09:00:00.000Z',
    };
    const coquiChar: Character = { ...baseChar, ttsEngine: 'coqui' };
    const { store } = renderDrawer(coquiChar, {
      bookId: 'book-1',
      myVoices: [designedNoClipEntry],
    });
    store.dispatch(castActions.setCharacters([coquiChar]));

    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib-designed-noclip'));

    await waitFor(() =>
      expect(assignLibraryVoice).toHaveBeenCalledWith('lib-designed-noclip', {
        bookId: 'book-1',
        characterId: 'halloran',
        modelKey: 'coqui-xtts-v2',
      }),
    );

    const halloran = store.getState().cast.characters.find((c) => c.id === 'halloran');
    /* THE discriminator: pre-fix this mirrored the ROUTED engine on any 200,
       so coqui was written here — an assignment cast.json never carried. */
    expect(halloran?.overrideTtsVoices?.coqui).toBeUndefined();
    /* And the qwen slot IS written, proving the reconciliation ran rather
       than the whole mirror being skipped — the opposite failure a lazier
       fix could produce. */
    expect(halloran?.overrideTtsVoices?.qwen?.libraryUuid).toBe('lib-designed-noclip');
    // The partial result is surfaced, not swallowed, and as a note, not an error.
    expect(screen.getByTestId('profile-drawer-my-voices-notice')).toHaveTextContent(
      'can’t be used on Coqui XTTS v2',
    );
    expect(screen.queryByTestId('profile-drawer-my-voices-error')).toBeNull();
  });

  it('#6508 shows the Coqui-decline message and the server warning in one note, Coqui first', async () => {
    assignLibraryVoice.mockResolvedValue({
      updated: 1,
      written: ['qwen'],
      warning: 'Assigned. Note: designed in another language.',
    });
    renderDrawer(
      { ...baseChar, ttsEngine: 'coqui' },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );

    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));

    const notice = await screen.findByTestId('profile-drawer-my-voices-notice');
    const text = notice.textContent ?? '';
    expect(text).toContain('can’t be used on Coqui XTTS v2');
    expect(text).toContain('designed in another language');
    expect(text.indexOf('can’t be used on Coqui XTTS v2')).toBeLessThan(
      text.indexOf('designed in another language'),
    );
    expect(text).toContain('on Coqui.\nAssigned.');
    expect(notice).toHaveClass('whitespace-pre-line');
    expect(screen.queryByTestId('profile-drawer-my-voices-error')).toBeNull();
  });

  it('#6508 shows no note and no error after an assign with no decline and no warning', async () => {
    assignLibraryVoice.mockResolvedValue({ updated: 1, written: ['qwen', 'coqui'] });
    const coquiChar: Character = { ...baseChar, ttsEngine: 'coqui' };
    const { store } = renderDrawer(coquiChar, { bookId: 'book-1', myVoices: myVoicesFixture });
    store.dispatch(castActions.setCharacters([coquiChar]));

    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));

    /* The assign has to have finished, or the absence checks prove nothing. */
    await waitFor(() =>
      expect(store.getState().cast.characters[0].overrideTtsVoices?.coqui?.libraryUuid).toBe('lib1'),
    );
    expect(screen.queryByTestId('profile-drawer-my-voices-notice')).toBeNull();
    expect(screen.queryByTestId('profile-drawer-my-voices-error')).toBeNull();
  });

  it('#6434 removing the assigned voice clears its warning note', async () => {
    assignLibraryVoice.mockResolvedValue({
      updated: 1,
      written: ['qwen'],
      warning: 'Assigned. Note: first warning.',
    });
    unassignLibraryVoice.mockResolvedValue({ cleared: ['qwen'] });
    renderDrawer(
      { ...baseChar, ttsEngine: 'qwen' },
      { bookId: 'book-1', myVoices: myVoicesFixture, live: true },
    );
    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));
    await screen.findByTestId('profile-drawer-my-voices-notice');

    fireEvent.click(await screen.findByTestId('profile-drawer-remove-my-voice'));

    await waitFor(() =>
      expect(screen.queryByTestId('profile-drawer-my-voices-notice')).toBeNull(),
    );
  });

  it('#6434 "Save to my voices" clears the previous warning note', async () => {
    assignLibraryVoice.mockResolvedValue({
      updated: 1,
      written: ['qwen'],
      warning: 'Assigned. Note: first warning.',
    });
    renderDrawer(
      { ...baseChar, ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-halloran' } } },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );
    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));
    await screen.findByTestId('profile-drawer-my-voices-notice');

    fireEvent.click(screen.getByTestId('profile-drawer-save-to-my-voices'));

    await waitFor(() =>
      expect(screen.queryByTestId('profile-drawer-my-voices-notice')).toBeNull(),
    );
  });

  /* #1953 — the server assigns successfully (200) but flags a designed
     voice's baked language mismatch as a non-fatal `warning`. The drawer
     must surface it at the point of assignment, not swallow a 200 as
     silent success. */
  it("#1953 surfaces the server's language-mismatch warning after a successful assign", async () => {
    assignLibraryVoice.mockResolvedValue({
      updated: 1,
      written: ['qwen'],
      warning:
        '"Ada"\'s voice was designed in Russian but this book is English — the audio will be unintelligible. Re-design the voice in English to fix it.',
    });
    renderDrawer(
      { ...baseChar, ttsEngine: 'qwen' },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );

    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));

    /* #6434 — a note, not an error: the assign succeeded. */
    expect(await screen.findByTestId('profile-drawer-my-voices-notice')).toHaveTextContent(
      'designed in Russian but this book is English',
    );
    expect(screen.queryByTestId('profile-drawer-my-voices-error')).toBeNull();
    const notice = screen.getByTestId('profile-drawer-my-voices-notice');
    expect(notice).toHaveClass('text-amber-900');
    expect(notice).not.toHaveClass('text-red-600/90');
  });

  /* #1998 — sibling of the #1953 case above: a CLONED voice's source clip
     was recorded in a language different from the book's. The server flags
     this as the SAME non-fatal `warning` field (identity loss, not
     intelligibility loss, is the framing difference), and the drawer must
     surface it through the SAME affordance — no separate cloned-only warning
     UI. */
  it("#1998 surfaces the server's cloned-voice language-mismatch warning after a successful assign", async () => {
    assignLibraryVoice.mockResolvedValue({
      updated: 1,
      written: ['qwen'],
      warning:
        '"Ada"\'s voice was cloned in Russian, but this book is English — the clone will sound less like the person it was cloned from. Re-clone the voice in English to fix it.',
    });
    const clonedEntry: VoiceLibraryEntry = {
      voiceUuid: 'lib-clone-lang',
      name: 'Ada (cloned)',
      provenance: 'cloned',
      tags: [],
      pinned: false,
      engines: { qwen: { status: 'ready' } },
      createdAt: '2026-07-01T09:00:00.000Z',
      updatedAt: '2026-07-01T09:00:00.000Z',
    };
    renderDrawer({ ...baseChar, ttsEngine: 'qwen' }, { bookId: 'book-1', myVoices: [clonedEntry] });

    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib-clone-lang'));

    expect(await screen.findByTestId('profile-drawer-my-voices-notice')).toHaveTextContent(
      'cloned in Russian, but this book is English',
    );
    expect(screen.queryByTestId('profile-drawer-my-voices-error')).toBeNull();
  });

  it('#6434 the next assign clears the previous assign’s warning note', async () => {
    assignLibraryVoice.mockResolvedValueOnce({
      updated: 1,
      written: ['qwen'],
      warning: 'Assigned. Note: first warning.',
    });
    /* The assign refetches the library; keep the entry so the picker stays. */
    listVoiceLibrary.mockResolvedValueOnce({ voices: myVoicesFixture });
    renderDrawer(
      { ...baseChar, ttsEngine: 'qwen' },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );

    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));
    await screen.findByTestId('profile-drawer-my-voices-notice');

    assignLibraryVoice.mockRejectedValueOnce(new Error('Refused.'));
    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));

    expect(await screen.findByTestId('profile-drawer-my-voices-error')).toHaveTextContent(
      'Refused.',
    );
    expect(screen.queryByTestId('profile-drawer-my-voices-notice')).toBeNull();
  });

  /* GATE 1, owner-decided [DELTA-I5] — the explicit "Remove voice" control.
     Nothing else in the app can take a library voice back off a character:
     `PUT /api/voices/:id/override` refuses a clear when a cloned slot is
     present and preserves cloned provenance on a set. */
  it('[DELTA-I5] the Remove control is absent until a library voice is assigned', () => {
    renderDrawer(
      { ...baseChar, ttsEngine: 'coqui' },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );
    expect(screen.queryByTestId('profile-drawer-remove-my-voice')).toBeNull();
  });

  it('[DELTA-I5] Remove clears the routed engine’s library slot and leaves other library voices alone', async () => {
    unassignLibraryVoice.mockResolvedValue({ cleared: ['qwen', 'coqui'] });
    /* The character carries THIS library voice on coqui and a DIFFERENT one
       on qwen. A remove scoped only by engine (or one that trusted `cleared`
       blindly) would take the qwen voice out too — the "erased a marker for
       an unrelated voice" shape this wave keeps hitting. */
    const assignedChar: Character = {
      ...baseChar,
      ttsEngine: 'coqui',
      overrideTtsVoices: {
        coqui: { name: 'xtts-lib-clone-1', libraryUuid: 'lib-clone-1', provenance: 'cloned' },
        qwen: { name: 'qwen-lib-other', libraryUuid: 'lib-other', provenance: 'designed' },
      },
    };
    const { store } = renderDrawer(assignedChar, { bookId: 'book-1', myVoices: myVoicesFixture });
    store.dispatch(castActions.setCharacters([assignedChar]));

    fireEvent.click(screen.getByTestId('profile-drawer-remove-my-voice'));

    await waitFor(() =>
      expect(unassignLibraryVoice).toHaveBeenCalledWith('lib-clone-1', {
        bookId: 'book-1',
        characterId: 'halloran',
      }),
    );
    await waitFor(() => {
      const c = store.getState().cast.characters.find((x) => x.id === 'halloran');
      expect(c?.overrideTtsVoices?.coqui).toBeUndefined();
    });
    const halloran = store.getState().cast.characters.find((c) => c.id === 'halloran');
    expect(halloran?.overrideTtsVoices?.qwen).toEqual({
      name: 'qwen-lib-other',
      libraryUuid: 'lib-other',
      provenance: 'designed',
    });
  });

  it('[DELTA-I5] Remove still works for a library voice that is no longer in My voices', async () => {
    /* A revoked-or-deleted entry is exactly when a character is stuck: the
       assignment survives on cast.json with nothing in the library to match
       it. The control must render off the CHARACTER, not the library list. */
    unassignLibraryVoice.mockResolvedValue({ cleared: ['coqui'] });
    const orphanedChar: Character = {
      ...baseChar,
      ttsEngine: 'coqui',
      overrideTtsVoices: {
        coqui: { name: 'xtts-lib-gone', libraryUuid: 'lib-gone', provenance: 'cloned' },
      },
    };
    const { store } = renderDrawer(orphanedChar, { bookId: 'book-1', myVoices: [] });
    store.dispatch(castActions.setCharacters([orphanedChar]));

    fireEvent.click(screen.getByTestId('profile-drawer-remove-my-voice'));

    await waitFor(() =>
      expect(unassignLibraryVoice).toHaveBeenCalledWith('lib-gone', {
        bookId: 'book-1',
        characterId: 'halloran',
      }),
    );
    await waitFor(() => {
      const c = store.getState().cast.characters.find((x) => x.id === 'halloran');
      expect(c?.overrideTtsVoices?.coqui).toBeUndefined();
    });
  });

  it('[DELTA-I5] surfaces a failed Remove instead of clearing the slot anyway', async () => {
    unassignLibraryVoice.mockRejectedValueOnce(new Error('Voice library unassign failed (500).'));
    const assignedChar: Character = {
      ...baseChar,
      ttsEngine: 'coqui',
      overrideTtsVoices: {
        coqui: { name: 'xtts-lib-clone-1', libraryUuid: 'lib-clone-1', provenance: 'cloned' },
      },
    };
    const { store } = renderDrawer(assignedChar, { bookId: 'book-1', myVoices: myVoicesFixture });
    store.dispatch(castActions.setCharacters([assignedChar]));

    fireEvent.click(screen.getByTestId('profile-drawer-remove-my-voice'));

    expect(await screen.findByTestId('profile-drawer-my-voices-error')).toHaveTextContent(
      'Voice library unassign failed (500).',
    );
    const halloran = store.getState().cast.characters.find((c) => c.id === 'halloran');
    expect(halloran?.overrideTtsVoices?.coqui?.libraryUuid).toBe('lib-clone-1');
  });

  /* fs-38 Wave 3c, Task 29 [EX-15] — the mock layer now genuinely rejects an
     assign (revoked/not-ready/wrong-engine 409s — see api.ts's
     `_mockAssignGuardError`), so this is the first test able to observe
     what assignMyVoice does on a REAL rejection rather than the old
     unconditional `{ updated: 1 }`. It surfaces the rejection instead of
     optimistically showing success: no cast-slice write, and the inline
     error renders. */
  it('does not write the override and surfaces the error when assignLibraryVoice rejects', async () => {
    /* #1933 retired the old Qwen-only "Cloned voice is not ready to assign
       yet." string outright — this test only exercises the drawer's
       generic rejection-surfacing plumbing (any `Error.message` the API
       layer throws must render inline), so the exact wording is not
       load-bearing, but it should still be one the current rule can
       actually produce, not a retired one. This is `_mockBlockMessage`'s
       real 'no-clip' shape for this fixture's name. */
    assignLibraryVoice.mockRejectedValueOnce(
      new Error(
        '"Captain Halloran (library)" has no retained reference clip and its Qwen voice is not ready, so there is nothing to derive it from. Re-clone the voice before assigning it to this character.',
      ),
    );
    const { store } = renderDrawer(
      { ...baseChar, ttsEngine: 'qwen' },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );
    store.dispatch(castActions.setCharacters([{ ...baseChar, ttsEngine: 'qwen' }]));

    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));

    expect(await screen.findByTestId('profile-drawer-my-voices-error')).toHaveTextContent(
      '"Captain Halloran (library)" has no retained reference clip and its Qwen voice is not ready, so there is nothing to derive it from. Re-clone the voice before assigning it to this character.',
    );

    // No optimistic write — the character's override slot stays untouched.
    const halloran = store.getState().cast.characters.find((c) => c.id === 'halloran');
    expect(halloran?.overrideTtsVoices?.qwen).toBeUndefined();
  });

  it('does not show "Save to my voices" for a coqui-routed character, even with a stale designed-Qwen voiceId', () => {
    /* Companion regression for widening the "My voices" panel to coqui:
       "Save to my voices" promotes the character's currently-DESIGNED QWEN
       voice specifically (promoteCharacterVoice), never whatever's in the
       routed engine's slot. A character that was previously designed on
       Qwen and then switched to coqui must not resurrect that button. */
    renderDrawer(
      {
        ...baseChar,
        ttsEngine: 'coqui',
        overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
      },
      { bookId: 'book-1', myVoices: myVoicesFixture },
    );
    expect(screen.queryByTestId('profile-drawer-save-to-my-voices')).toBeNull();
  });
});

describe('ProfileDrawer reused Qwen voice (drawer/table parity)', () => {
  /* Regression: on a Qwen project a REUSED character carries its bespoke Qwen
     voice on the matched library `voice` (the reuse path leaves the
     character's own ttsEngine/override empty). The cast row resolved this
     correctly, but the drawer re-derived from the project engine + the
     character's empty override → "Qwen · No voice designed yet", a blocked
     Play button, and a misleading "Default (Kokoro)" engine label. The drawer
     must now mirror the row: surface the reused Qwen voice, enable the sample,
     and show the lifecycle pill + Reused badge together. */
  const reusedChar: Character = {
    id: 'narrator',
    name: 'Narrator',
    role: 'Third-person observer',
    color: 'narrator',
    lines: 5396,
    scenes: 30,
    voiceId: 'v_qwen_narr',
    voiceState: 'reused',
    matchedFrom: {
      bookTitle: 'The Tidewatcher’s Oath',
      bookId: 'b_prev',
      characterId: 'narrator_prev',
      confidence: 0.95,
    },
  };
  const reusedQwenVoice: Voice = {
    id: 'v_qwen_narr',
    character: 'Narrator',
    bookTitle: 'The Tidewatcher’s Oath',
    bookId: 'b_prev',
    attributes: ['descriptive'],
    gradient: ['#E5B69C', '#C77B5C'],
    usedIn: 2,
    source: 'library',
    generated: true,
    ttsVoice: { provider: 'qwen', name: 'qwen-narrator-abc', description: 'Designed voice' },
    overrideTtsVoices: { qwen: { name: 'qwen-narrator-abc' } },
  };

  function renderReused() {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        voices: voicesSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    /* Put the project on Qwen — the scenario where effectiveEngine falls back
       to the project engine. */
    store.dispatch(uiSlice.actions.setTtsModelKey('qwen3-tts-0.6b'));
    return render(
      <Provider store={store}>
        <ProfileDrawer
          character={reusedChar}
          voice={reusedQwenVoice}
          bookId="book-1"
          onClose={() => {}}
          onSave={() => {}}
          onLock={() => {}}
        />
      </Provider>,
    );
  }

  it('surfaces the reused Qwen voice on the card instead of "No voice designed yet"', () => {
    renderReused();
    expect(screen.getByText('qwen-narrator-abc')).toBeTruthy();
    expect(screen.queryByText(/No voice designed yet/)).toBeNull();
    expect(screen.queryByText(/Design a Qwen voice below before sampling/)).toBeNull();
  });

  it('enables the Play sample button (the reused voice is synthesisable)', () => {
    renderReused();
    const playBtn = screen.getByRole('button', { name: /Play 12s sample/i }) as HTMLButtonElement;
    expect(playBtn.disabled).toBe(false);
  });

  it('shows the lifecycle pill and the Carried badge together', () => {
    renderReused();
    /* voice.generated === true ⇒ "Generated" lifecycle; matchedFrom ⇒ badge. */
    expect(screen.getByText('Generated')).toBeTruthy();
    expect(screen.getByTestId('reused-badge')).toBeTruthy();
  });

  it('labels the engine default option after the project engine, not a hardcoded Kokoro', () => {
    renderReused();
    expect(screen.getByRole('option', { name: 'Default (Qwen)' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Default (Kokoro)' })).toBeNull();
  });

  it('hides the preset Model-voice picker (the character effectively synthesises via Qwen)', () => {
    /* The picker is gated on the EFFECTIVE engine, not the live engineChoice:
       a default-engine character on a Qwen project resolves to Qwen, so the
       preset (Coqui/Kokoro/Gemini) slots are inert and must not show. */
    renderReused();
    expect(screen.queryByText('Model voice')).toBeNull();
  });

  it('still shows the preset Model-voice picker for a default-engine character on a preset project', () => {
    /* Guards against over-hiding: a default character whose project engine is
       a preset (Kokoro) must keep the picker. */
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        voices: voicesSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
      },
    });
    store.dispatch(uiSlice.actions.setTtsModelKey('kokoro-v1'));
    render(
      <Provider store={store}>
        <ProfileDrawer
          character={{ ...reusedChar, voiceId: undefined, voiceState: 'generated' }}
          voice={undefined}
          bookId="book-1"
          onClose={() => {}}
          onSave={() => {}}
          onLock={() => {}}
        />
      </Provider>,
    );
    expect(screen.getByText('Model voice')).toBeTruthy();
  });
});

describe('ProfileDrawer cross-book duplicate chip (fe-8)', () => {
  it('renders the "Possible duplicate of …" chip and fires onReviewDuplicate on click', () => {
    const onReviewDuplicate = vi.fn();
    renderDrawer(
      { ...baseChar, name: 'Eliza Gray' },
      {
        duplicateOther: { name: 'Eliza', bookTitle: 'Book Two' },
        onReviewDuplicate,
      },
    );
    const chip = screen.getByRole('button', { name: /Possible duplicate of/i });
    expect(chip).toBeTruthy();
    expect(chip).toHaveTextContent('Eliza');
    expect(chip).toHaveTextContent('Book Two');
    fireEvent.click(chip);
    expect(onReviewDuplicate).toHaveBeenCalledTimes(1);
  });

  it('does NOT render the chip once the candidate is resolved (duplicateOther null on re-open)', () => {
    /* Resolving the duplicate (link / variant) suppresses the candidate, so
       layout passes duplicateOther=null on the next drawer open — the chip
       disappears. */
    const { rerender, store } = renderDrawer(
      { ...baseChar, name: 'Eliza Gray' },
      { duplicateOther: { name: 'Eliza', bookTitle: 'Book Two' }, onReviewDuplicate: () => {} },
    );
    expect(screen.getByRole('button', { name: /Possible duplicate of/i })).toBeTruthy();
    rerender(
      <Provider store={store}>
        <ProfileDrawer
          character={{ ...baseChar, name: 'Eliza Gray' }}
          voice={undefined}
          onClose={() => {}}
          onSave={() => {}}
          onLock={() => {}}
          duplicateOther={null}
          onReviewDuplicate={() => {}}
        />
      </Provider>,
    );
    expect(screen.queryByRole('button', { name: /Possible duplicate of/i })).toBeNull();
  });
});

describe('ProfileDrawer — fs-60 eligibility-based engine lock', () => {
  const ruBook: LibraryBook = {
    bookId: 'ru-book-1',
    title: 'Russian Test Book',
    author: 'Test Author',
    series: 'Standalones',
    seriesPosition: null,
    isStandalone: true,
    status: 'cast_pending',
    chapterCount: 1,
    completedChapters: 0,
    characterCount: 1,
    voiceCount: 0,
    lastWorkedOn: 'today',
    coverGradient: ['#000', '#fff'],
    tags: [],
    language: 'ru',
    eligibleTtsEngines: ['qwen', 'coqui'],
  };

  it('unlocks the engine picker to Qwen + Coqui for a Coqui-eligible non-English book (ru)', () => {
    renderDrawer(baseChar, { bookId: 'ru-book-1', libraryBook: ruBook });
    expect(screen.queryByTestId('qwen-locked-note')).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Qwen (bespoke)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Coqui XTTS' })).toBeInTheDocument();
  });

  it('still hard-locks to Qwen when Qwen is the only eligible engine (zh, no Coqui installed)', () => {
    renderDrawer(baseChar, {
      bookId: 'zh-book-1',
      libraryBook: { ...ruBook, bookId: 'zh-book-1', language: 'zh', eligibleTtsEngines: ['qwen'] },
    });
    expect(screen.getByTestId('qwen-locked-note')).toBeInTheDocument();
  });

  /* #1534 — a character linked to a prior one (`cast-link-prior.ts`, which
     copies `ttsEngine` across with no language check) can carry an on-disk
     engine the current book's language no longer allows. Pre-fs-60 every
     non-English book hard-locked to Qwen so the seed was overwritten; now it
     isn't, so `engineChoice` seeds to an engine the picker has no option for.

     Asserting on `select.value` ALONE would not catch this: with no matching
     option React DOM's `updateOptions` selects the first option, so the DOM
     reads 'default' either way — in a real browser too, not just jsdom. The
     observable defect is the state/DOM desync behind it: the picker SHOWS
     "Default (…)" while Save writes the stale engine the user never chose.
     So each case asserts BOTH halves — the displayed value and what Save
     emits — since the invariant is that they agree. */
  const saveWithoutTouchingPicker = (
    character: Character,
    extra: Parameters<typeof renderDrawer>[1],
  ) => {
    const onSave = vi.fn();
    renderDrawer(character, { ...extra, onSave });
    const shown = (screen.getByLabelText('Voice engine for this character') as HTMLSelectElement)
      .value;
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    return { saved: onSave.mock.calls[0][0] as Character, shown };
  };

  it('does not save a stale ineligible engine the picker never offered (kokoro on ru)', () => {
    const { saved, shown } = saveWithoutTouchingPicker(
      { ...baseChar, ttsEngine: 'kokoro' },
      { bookId: 'ru-book-1', libraryBook: ruBook },
    );
    expect(shown).toBe('default');
    expect(saved.ttsEngine).toBeNull();
  });

  /* The clamp is against the options the picker RENDERS (kokoro/qwen/coqui),
     not against raw `eligibleTtsEngines` — 'gemini' is language-eligible for
     a Russian book yet has no option row, so an eligibility-only clamp would
     leave the same desync in place. */
  it('does not save a stale engine that is language-eligible but has no picker option (gemini)', () => {
    const { saved, shown } = saveWithoutTouchingPicker(
      { ...baseChar, ttsEngine: 'gemini' },
      {
        bookId: 'ru-book-2',
        libraryBook: {
          ...ruBook,
          bookId: 'ru-book-2',
          eligibleTtsEngines: ['qwen', 'coqui', 'gemini'],
        },
      },
    );
    expect(shown).toBe('default');
    /* Normalising to null is deliberate: the drawer renders no control for
       gemini/piper, so it must not silently re-persist one either. */
    expect(saved.ttsEngine).toBeNull();
  });

  /* #1534 review — the seed clamp alone is not enough. `useState`'s initializer
     runs once at MOUNT, but `eligibleTtsEngines` arrives on a separate fetch
     from the cast: on the `?profile=<id>` deep-link cold boot the drawer can
     mount while `state.library.books` is still empty, where eligibility falls
     back to ALL_TTS_ENGINES and a stale 'kokoro' passes the clamp. When the
     library lands the Kokoro option row disappears and nothing re-derives the
     choice — reopening the exact desync this fixes. A reconcile effect closes
     the window. */
  it("re-clamps when the book's eligibility arrives AFTER the drawer mounts", () => {
    const onSave = vi.fn();
    /* No libraryBook → eligibility is the ALL_TTS_ENGINES default at mount. */
    const { store } = renderDrawer(
      { ...baseChar, ttsEngine: 'kokoro' },
      { bookId: 'ru-book-1', onSave },
    );
    act(() => {
      store.dispatch(librarySlice.actions.addBook(ruBook));
    });
    expect(screen.queryByRole('option', { name: 'Kokoro' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect((onSave.mock.calls[0][0] as Character).ttsEngine).toBeNull();
  });

  it('leaves a still-eligible choice alone when the library lands', () => {
    const onSave = vi.fn();
    const { store } = renderDrawer(
      { ...baseChar, ttsEngine: 'coqui' },
      { bookId: 'ru-book-1', onSave },
    );
    act(() => {
      store.dispatch(librarySlice.actions.addBook(ruBook));
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect((onSave.mock.calls[0][0] as Character).ttsEngine).toBe('coqui');
  });

  it('still seeds — and saves — an eligible per-character engine unchanged (coqui on ru)', () => {
    const { saved, shown } = saveWithoutTouchingPicker(
      { ...baseChar, ttsEngine: 'coqui' },
      { bookId: 'ru-book-1', libraryBook: ruBook },
    );
    expect(shown).toBe('coqui');
    expect(saved.ttsEngine).toBe('coqui');
  });
});

describe('ProfileDrawer roster entry point (bulk reassign)', () => {
  it('invokes onReassignLines with the character id when the action is clicked', () => {
    const onReassignLines = vi.fn();
    renderDrawer(baseChar, { onReassignLines });
    fireEvent.click(screen.getByRole('button', { name: /reassign lines/i }));
    expect(onReassignLines).toHaveBeenCalledWith(baseChar.id);
  });
});

describe('ProfileDrawer design guard (#3084 W4)', () => {
  const DESIGN_TITLE = 'Pause audio generation to design voices?';

  /* The guard reads chapters/account/config, which the shared makeStore omits. */
  function renderGuarded(
    character: Character,
    seed: { streaming?: boolean; personaWriter?: string } = {},
  ) {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        voices: voicesSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        library: librarySlice.reducer,
        voiceLibrary: voiceLibrarySlice.reducer,
        chapters: chaptersSlice.reducer,
        account: accountSlice.reducer,
        config: configSlice.reducer,
      },
    });
    seedSameCardPersona(store, seed);
    render(
      <Provider store={store}>
        <ProfileDrawer
          character={character}
          voice={undefined}
          bookId="book-1"
          onClose={() => {}}
          onSave={() => {}}
          onLock={() => {}}
        />
      </Provider>,
    );
    return store;
  }

  function selectQwen() {
    fireEvent.change(screen.getByLabelText('Voice engine for this character'), {
      target: { value: 'qwen' },
    });
  }

  beforeEach(() => {
    generateVoiceStyle.mockClear();
    vi.mocked(haltActiveGeneration).mockClear();
  });

  it('the voice-style button on a same-card endpoint persona engine asks first; Pause and design halts then generates', async () => {
    renderGuarded({ ...baseChar, voiceStyle: 'old persona' });
    selectQwen();
    fireEvent.click(screen.getByTestId('qwen-regenerate-persona'));

    expect(screen.getByText(DESIGN_TITLE)).toBeInTheDocument();
    expect(generateVoiceStyle).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Pause and design' }));
    expect(haltActiveGeneration).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(generateVoiceStyle).toHaveBeenCalledWith('book-1', 'halloran'));
    expect(screen.queryByText(DESIGN_TITLE)).not.toBeInTheDocument();
  });

  it('Wait on the voice-style prompt makes no API call and closes the dialog', async () => {
    renderGuarded({ ...baseChar, voiceStyle: 'old persona' });
    selectQwen();
    fireEvent.click(screen.getByTestId('qwen-regenerate-persona'));

    expect(screen.getByText(DESIGN_TITLE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Wait' }));
    expect(screen.queryByText(DESIGN_TITLE)).not.toBeInTheDocument();
    await Promise.resolve();
    expect(generateVoiceStyle).not.toHaveBeenCalled();
    expect(haltActiveGeneration).not.toHaveBeenCalled();
  });

  it('the auto-generate on first switch to Qwen is guarded too: Pause and design halts then generates', async () => {
    renderGuarded(baseChar); // no persona -> switching to Qwen auto-generates
    selectQwen();

    expect(screen.getByText(DESIGN_TITLE)).toBeInTheDocument();
    expect(generateVoiceStyle).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Pause and design' }));
    expect(haltActiveGeneration).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(generateVoiceStyle).toHaveBeenCalledWith('book-1', 'halloran'));
  });

  it('the auto-generate on first switch to Qwen: Wait makes no API call', async () => {
    renderGuarded(baseChar);
    selectQwen();

    expect(screen.getByText(DESIGN_TITLE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Wait' }));
    expect(screen.queryByText(DESIGN_TITLE)).not.toBeInTheDocument();
    await Promise.resolve();
    expect(generateVoiceStyle).not.toHaveBeenCalled();
  });

  it('a Gemini persona engine generates directly with no dialog', async () => {
    renderGuarded({ ...baseChar, voiceStyle: 'old persona' }, { personaWriter: 'gemini' });
    selectQwen();
    fireEvent.click(screen.getByTestId('qwen-regenerate-persona'));

    await waitFor(() => expect(generateVoiceStyle).toHaveBeenCalledWith('book-1', 'halloran'));
    expect(screen.queryByText(DESIGN_TITLE)).not.toBeInTheDocument();
    expect(haltActiveGeneration).not.toHaveBeenCalled();
  });

  describe('Regenerate inside the compare modal opened from the drawer', () => {
    function stagePreview(store: ReturnType<typeof renderGuarded>) {
      act(() => {
        store.dispatch(
          castDesignActions.beginSingle({
            bookId: 'book-1',
            characterId: 'halloran',
            name: 'Captain Halloran',
            mode: 'redesign',
            lastTickAt: 1,
          }),
        );
        store.dispatch(
          castDesignActions.previewReady({
            bookId: 'book-1',
            characterId: 'halloran',
            previewVoiceId: 'qwen-halloran-preview',
            previewUrl: '/audio/voices/char-halloran-preview.mp3',
            persona: 'a steady adult voice',
            lastTickAt: 2,
          }),
        );
      });
    }

    async function openCompare() {
      const store = renderGuarded({
        ...baseChar,
        ttsEngine: 'qwen',
        voiceId: 'v_hal',
        overrideTtsVoices: { qwen: { name: 'qwen-halloran' } },
        voiceStyle: 'a steady adult voice',
      });
      stagePreview(store);
      await waitFor(() => expect(screen.getByTestId('voice-compare-overlay')).toBeTruthy());
      return store;
    }

    it('shows the design dialog stacked above the compare modal; Pause and design halts then generates', async () => {
      await openCompare();
      fireEvent.click(screen.getByTestId('voice-compare-regenerate'));

      const title = screen.getByText(DESIGN_TITLE);
      expect(document.body).toContainElement(title);
      expect(screen.getByRole('button', { name: 'Pause and design' })).toBeInTheDocument();
      /* Same z-50 layer as the compare panel, so it only stacks above by following it in the DOM. */
      expect(
        screen.getByTestId('voice-compare-approve').compareDocumentPosition(title) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(generateVoiceStyle).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'Pause and design' }));
      expect(haltActiveGeneration).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(generateVoiceStyle).toHaveBeenCalledWith('book-1', 'halloran'));
    });

    it('Wait leaves the compare modal open and makes no API call', async () => {
      await openCompare();
      fireEvent.click(screen.getByTestId('voice-compare-regenerate'));

      expect(screen.getByText(DESIGN_TITLE)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Wait' }));
      expect(screen.queryByText(DESIGN_TITLE)).not.toBeInTheDocument();
      expect(screen.getByTestId('voice-compare-overlay')).toBeTruthy();
      await Promise.resolve();
      expect(generateVoiceStyle).not.toHaveBeenCalled();
    });

    it('Escape on the open design dialog is Wait: the dialog closes, the compare stays open, nothing is called', async () => {
      await openCompare();
      fireEvent.click(screen.getByTestId('voice-compare-regenerate'));
      expect(screen.getByText(DESIGN_TITLE)).toBeInTheDocument();

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByText(DESIGN_TITLE)).not.toBeInTheDocument();
      expect(screen.getByTestId('voice-compare-overlay')).toBeTruthy();
      await Promise.resolve();
      expect(generateVoiceStyle).not.toHaveBeenCalled();
      expect(haltActiveGeneration).not.toHaveBeenCalled();
    });

    it('closing the compare with a design prompt pending leaves no stale prompt when it re-opens', async () => {
      const store = await openCompare();
      fireEvent.click(screen.getByTestId('voice-compare-regenerate'));
      expect(screen.getByText(DESIGN_TITLE)).toBeInTheDocument();
      /* The shell's own Cancel closes the compare while the prompt is still pending. */
      fireEvent.click(screen.getByTestId('voice-compare-cancel'));
      await waitFor(() => expect(screen.queryByTestId('voice-compare-overlay')).toBeNull());

      stagePreview(store);
      await waitFor(() => expect(screen.getByTestId('voice-compare-overlay')).toBeTruthy());
      expect(screen.queryByText(DESIGN_TITLE)).not.toBeInTheDocument();
      await Promise.resolve();
      expect(generateVoiceStyle).not.toHaveBeenCalled();
      expect(haltActiveGeneration).not.toHaveBeenCalled();
    });
  });
});

/* Plan 291 (#4031), Task 12 — read-only cast: the drawer shows the paused-edits
   banner and disables what writes the cast slice (Save, rename, tone, lock,
   link-prior) and, since R57, the cast-identity routes the server refuses
   mid-run (merge, downgrade, an alias split); add alias, repoint and the
   library assign save through their own routes and stay live. UX only: the
   persistence middleware's catch-all is the guard. */
describe('the banner shows on the four surfaces while read-only and not otherwise', () => {
  const hart: Character = {
    id: 'hart',
    name: 'Hartwell Vale',
    role: 'character',
    color: 'eliza',
    lines: 271,
    scenes: 9,
    aliases: ['Hart'],
  };
  const sibling: Character = { ...baseChar, id: 'wren-sparrow', name: 'Wren Sparrow' };
  const prior: PriorMergeCandidate = {
    id: 'marlow',
    name: 'Marlow',
    bookId: 'the Hollow Tide_1',
    bookTitle: 'The Hollow Tide',
  };

  function pause(store: ReturnType<typeof makeStore>) {
    act(() => {
      store.dispatch(uiSlice.actions.openBook({ id: 'bPaused', status: 'cast_pending' }));
      store.dispatch(castActions.latchAnalysisEra({ bookId: 'bPaused' }));
      /* a run is live: the banner shows */
      store.dispatch(
        analysisActions.applyExternalAnalysisSnapshot({
          bookId: 'bPaused',
          manuscriptId: 'm',
          phaseId: 0,
          phaseLabel: 'x',
          phaseProgress: 0,
          remainingMs: null,
          lastTickAt: 0,
          state: 'running',
        } as never),
      );
    });
  }

  it('Drawer: the banner is a status region while read-only and absent otherwise', () => {
    const { store } = renderDrawer(hart);
    expect(screen.queryByTestId('cast-edits-paused-banner')).toBeNull();
    pause(store);
    const banner = screen.getByTestId('cast-edits-paused-banner');
    /* announced by the one app-level region in Layout, not by a surface */
    expect(screen.queryByRole('status')).toBeNull();
    expect(banner).toHaveTextContent('Re-analysis running — cast edits are paused');
  });

  it('every listed client-slice control is disabled; every listed route control stays enabled', async () => {
    const onSave = vi.fn();
    const onRename = vi.fn();
    const onLock = vi.fn();
    const onLinkPrior = vi.fn();
    const onMerge = vi.fn().mockResolvedValue(undefined);
    const onAddAlias = vi.fn().mockResolvedValue(undefined);
    const onUnlinkAlias = vi.fn().mockResolvedValue(undefined);
    const onReassignLines = vi.fn();
    const { store } = renderDrawer(hart, {
      onSave,
      onRename,
      onLock,
      onLinkPrior,
      onMerge,
      onAddAlias,
      onUnlinkAlias,
      onReassignLines,
      mergeCandidates: [sibling],
      mergeCandidatesPrior: [prior],
    });
    pause(store);
    /* aria-disabled on the control; the tooltip on it, or on the wrapper of a
       natively disabled one (a disabled button takes no pointer events). */
    const disabled = (el: HTMLElement) => {
      expect(el).toHaveAttribute('aria-disabled', 'true');
      expect(el.closest('[title]')).toHaveAttribute('title', expect.stringMatching(/paused/i));
    };
    const live = (el: HTMLElement) => {
      expect(el).not.toHaveAttribute('aria-disabled', 'true');
      expect(el).not.toBeDisabled();
    };

    /* Save */
    const save = screen.getByRole('button', { name: /^Save changes$/ });
    disabled(save);
    fireEvent.click(save);
    expect(onSave).not.toHaveBeenCalled();
    /* rename (header) and the alias "make primary" star */
    const rename = screen.getByRole('button', { name: 'Rename character' });
    disabled(rename);
    fireEvent.click(rename);
    expect(screen.queryByRole('textbox', { name: 'Character name' })).toBeNull();
    const makePrimary = screen.getByRole('button', { name: 'Make Hart the primary name' });
    disabled(makePrimary);
    /* M6: touch targets on the gated controls */
    for (const el of [rename, makePrimary]) expect(el.className).toContain('min-h-[44px]');
    fireEvent.click(makePrimary);
    expect(onRename).not.toHaveBeenCalled();
    /* tone */
    const sliders = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="range"]'));
    expect(sliders).toHaveLength(4);
    for (const s of sliders) {
      /* focusable, so the tooltip is reachable; the explanation is also described */
      expect(s).not.toBeDisabled();
      disabled(s);
      expect(s).toHaveAttribute('aria-describedby');
      expect(document.getElementById(s.getAttribute('aria-describedby')!)).toHaveTextContent(
        /paused/i,
      );
    }
    /* Save is focusable too (aria-disabled, tooltip on the button itself) */
    expect(save).not.toBeDisabled();
    expect(save).toHaveAttribute('title', expect.stringMatching(/paused/i));
    /* lock voice */
    const lock = screen.getByRole('button', { name: /^Lock$/ });
    disabled(lock);
    fireEvent.click(lock);
    expect(onLock).not.toHaveBeenCalled();

    /* link-prior: the merge picker's "Link" is disabled, an in-book "Merge" stays live */
    fireEvent.click(screen.getByRole('button', { name: /Merge Hartwell into another character/i }));
    fireEvent.click(screen.getByRole('button', { name: /Merge target/i }));
    fireEvent.click(screen.getByRole('option', { name: /Marlow.*The Hollow Tide/i }));
    const link = screen.getByRole('button', { name: /^Link$/ });
    disabled(link);
    fireEvent.click(link);
    expect(onLinkPrior).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Merge target/i }));
    fireEvent.click(screen.getByRole('option', { name: /Wren Sparrow/ }));
    /* R57 (PR #4103 pass 5b) — the server refuses a merge mid-run (R55): an in-book
       "Merge" and both downgrades (a merge into a bucket) are disabled too. */
    const merge = screen.getByRole('button', { name: /^Merge$/ });
    disabled(merge);
    fireEvent.click(merge);
    for (const name of ['Downgrade to Unknown male', 'Downgrade to Unknown female']) {
      const downgrade = screen.getByRole('button', { name });
      disabled(downgrade);
      fireEvent.click(downgrade);
    }
    await Promise.resolve();
    expect(onMerge).not.toHaveBeenCalled();

    /* route-backed and live: add alias, reassign lines, and the chip's dialog, whose
       "move to" (repoint) stays live while "its own character" (unlink-alias) is refused */
    live(screen.getByRole('button', { name: 'Add alias' }));
    live(screen.getByRole('button', { name: /Reassign lines/ }));
    const unlink = screen.getByRole('button', { name: 'Unlink Hart' });
    live(unlink);
    fireEvent.click(unlink);
    const split = screen.getByRole('radio', { name: /its own character/ });
    disabled(split);
    expect(split).not.toBeChecked();
    const move = screen.getByRole('radio', { name: /Move «Hart» to/ });
    live(move);
    expect(move).toBeChecked();
    fireEvent.click(split);
    expect(split).not.toBeChecked();
    fireEvent.change(screen.getByRole('combobox', { name: 'Move Hart to' }), {
      target: { value: 'wren-sparrow' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(onUnlinkAlias).toHaveBeenCalledWith('hart', 'Hart', {
        mode: 'move',
        targetCharacterId: 'wren-sparrow',
      }),
    );
  });

  it('R57: merge, downgrade and the split-alias choice are live when the cast is editable', async () => {
    const onMerge = vi.fn().mockResolvedValue(undefined);
    const onUnlinkAlias = vi.fn().mockResolvedValue(undefined);
    renderDrawer(hart, { onMerge, onUnlinkAlias, mergeCandidates: [sibling] });
    const downgrade = screen.getByRole('button', { name: 'Downgrade to Unknown male' });
    expect(downgrade).not.toHaveAttribute('aria-disabled');
    fireEvent.click(downgrade);
    await waitFor(() => expect(onMerge).toHaveBeenCalledWith('hart', 'unknown-male'));
    fireEvent.click(screen.getByRole('button', { name: /Merge Hartwell into another character/i }));
    fireEvent.click(screen.getByRole('button', { name: /Merge target/i }));
    fireEvent.click(screen.getByRole('option', { name: /Wren Sparrow/ }));
    const merge = screen.getByRole('button', { name: /^Merge$/ });
    expect(merge).not.toHaveAttribute('aria-disabled');
    fireEvent.click(merge);
    await waitFor(() => expect(onMerge).toHaveBeenCalledWith('hart', 'wren-sparrow'));
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Hart' }));
    const split = screen.getByRole('radio', { name: /its own character/ });
    expect(split).not.toHaveAttribute('aria-disabled');
    expect(split).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(onUnlinkAlias).toHaveBeenCalledWith('hart', 'Hart', { mode: 'split' }),
    );
  });

  it('the same drawer controls are live when the cast is editable', () => {
    const onSave = vi.fn();
    const onLock = vi.fn();
    renderDrawer(hart, { onSave, onLock, onRename: vi.fn() });
    const save = screen.getByRole('button', { name: /^Save changes$/ });
    expect(save).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /^Lock$/ }));
    expect(onLock).toHaveBeenCalledTimes(1);
    for (const s of Array.from(
      document.querySelectorAll<HTMLInputElement>('input[type="range"]'),
    )) {
      expect(s).not.toBeDisabled();
    }
  });
});

describe('ProfileDrawer — conflict reset drops the whole link (A120 review F)', () => {
  it('clears matchFactors along with matchedFrom and voiceId when the edit conflicts with the voice', () => {
    const onSave = vi.fn();
    const character: Character = {
      ...baseChar,
      id: 'maerin',
      name: 'Maerin',
      gender: 'female',
      voiceId: 'v_male',
      matchedFrom: { bookId: 'b0', characterId: 'x', confidence: 0.9 },
      matchFactors: [{ id: 'name_exact', label: 'Name match', score: 1, detail: 'same' }],
    };
    const voice = {
      id: 'v_male',
      character: 'X',
      bookTitle: 'B',
      bookId: 'b0',
      attributes: ['Male'],
      gradient: ['#3C194F', '#0F0E0D'],
      usedIn: 1,
      source: 'current',
      ttsVoice: { provider: 'kokoro', name: 'af', description: 'x' },
    } as unknown as Voice;
    renderDrawer(character, { voice, onSave });
    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    const next = onSave.mock.calls[0][0] as Character;
    expect(next.matchedFrom).toBeUndefined();
    expect(next.voiceId).toBeUndefined();
    expect(next.matchFactors).toBeUndefined();
  });
});

describe('ProfileDrawer — a borrowed voice never reaches the row through Save (#6243)', () => {
  /* The matched card belongs to the character the old Assign copied the id from. */
  const sourceCard: Voice = {
    id: 'v_src',
    character: 'Narrator',
    bookTitle: 'Book',
    bookId: 'book-1',
    attributes: [],
    gradient: ['#3C194F', '#0F0E0D'],
    usedIn: 2,
    source: 'library',
    voiceUuid: 'uuid-src',
    voiceOwner: { bookId: 'book-1', characterId: 'narrator', character: 'Narrator' },
    ttsVoice: { provider: 'qwen', name: 'qwen-uuid-src', description: 'Designed voice' },
    overrideTtsVoices: { qwen: { name: 'qwen-uuid-src' } },
  };
  const row: Character = {
    ...baseChar,
    ttsEngine: 'qwen',
    voiceId: 'v_src',
    voiceStyle: 'a steady adult voice',
  };
  /* The row whose voice id it is: without it, a bare `voiceId` is the row's own. */
  const sourceRow: Character = { ...baseChar, id: 'v_src', name: 'Narrator' };
  const borrowedRows: [string, Character][] = [
    ['a title-only matchedFrom', { ...row, matchedFrom: { bookTitle: 'Book' } as never }],
    ['only a borrowed voiceId', row],
  ];

  function open(character: Character, castRows?: Character[], voice = sourceCard) {
    setVoiceOverride.mockClear();
    const onSave = vi.fn();
    const utils = renderDrawer(character, {
      voice,
      bookId: 'book-1',
      onSave,
      live: true,
      castRows,
    });
    const save = () => {
      fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));
      expect(onSave).toHaveBeenCalledTimes(1);
      return onSave.mock.calls[0][0] as Character;
    };
    return { ...utils, save };
  }

  /* What the design middleware does: it mirrors the new slot into the cast row. */
  async function design(store: ReturnType<typeof open>['store']) {
    act(() => {
      store.dispatch(
        castActions.setQwenOverrideName({ characterId: 'halloran', voiceId: 'qwen-halloran' }),
      );
    });
    await waitFor(() => expect(screen.getByTestId('qwen-designed-confirm')).toBeTruthy());
  }

  it.each(borrowedRows)('saved without a design, a row with %s takes nothing', (_, character) => {
    const { save } = open(character, [sourceRow]);
    expect(screen.getByText(/No voice designed yet/)).toBeTruthy();

    const next = save();
    expect(next.overrideTtsVoices?.qwen).toBeUndefined();
    expect(next.voiceUuid).toBeUndefined();
    expect(setVoiceOverride).not.toHaveBeenCalled();
  });

  it.each(borrowedRows)(
    'designed then saved, a row with %s saves under its own id',
    async (_, character) => {
      const { store, save } = open(character, [sourceRow]);
      await design(store);

      const next = save();
      expect(setVoiceOverride).toHaveBeenCalledWith(
        'halloran',
        { engine: 'qwen', name: 'qwen-halloran' },
        { scope: 'book', bookId: 'book-1' },
      );
      expect(next.overrideTtsVoices?.qwen?.name).toBe('qwen-halloran');
      expect(next.voiceUuid).toBeUndefined();
      expect(next.voiceId).toBeUndefined();
      expect(next.matchedFrom).toBeUndefined();
      expect(next.matchFactors).toBeUndefined();
    },
  );

  it('a row borrowed on open still saves under its own id after a design makes it read otherwise', async () => {
    /* No row has `v_src` as its id, and the holder has no uuid: once the design gives this
       row a slot too, the rows alone no longer say its link is borrowed. */
    const holder: Character = {
      ...baseChar,
      id: 'other',
      name: 'Other',
      voiceId: 'v_src',
      overrideTtsVoices: { qwen: { name: 'qwen-v_src' } },
    };
    const { store, save } = open(row, [holder]);
    await design(store);

    save();
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'halloran',
      { engine: 'qwen', name: 'qwen-halloran' },
      { scope: 'book', bookId: 'book-1' },
    );
  });

  it('that save, to the row by its own id, takes its shared-voice mark off (#6283)', async () => {
    const { store, save } = open({ ...row, sharedVoiceId: 'v_old' }, [sourceRow]);
    await design(store);

    expect(save().sharedVoiceId).toBeUndefined();
    expect(setVoiceOverride.mock.calls[0][0]).toBe('halloran');
  });

  /* A title-only row with its own slot and no uuid renders from the file under `voiceId`. */
  const ownSlotRow: Character = {
    ...row,
    matchedFrom: { bookTitle: 'Book' } as never,
    overrideTtsVoices: { qwen: { name: 'qwen-v_src' } },
  };

  it('saved without a design, a row with its own slot and no uuid keeps its link', () => {
    const { save } = open(ownSlotRow);

    const next = save();
    expect(next.voiceId).toBe('v_src');
    expect(next.matchedFrom).toEqual({ bookTitle: 'Book' });
    expect(next.overrideTtsVoices?.qwen?.name).toBe('qwen-v_src');
    expect(next.voiceUuid).toBeUndefined();
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'halloran',
      { engine: 'qwen', name: 'qwen-v_src' },
      { scope: 'book', bookId: 'book-1' },
    );
  });

  it('designed with a uuid of its own, that row drops the link', async () => {
    const { store, save } = open(ownSlotRow);
    await design(store);
    act(() => {
      store.dispatch(
        castActions.setCharacterVoiceUuid({ characterId: 'halloran', voiceUuid: 'uuid-halloran' }),
      );
    });

    const next = save();
    expect(next.voiceUuid).toBe('uuid-halloran');
    expect(next.voiceId).toBeUndefined();
    expect(next.matchedFrom).toBeUndefined();
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'halloran',
      { engine: 'qwen', name: 'qwen-halloran' },
      { scope: 'book', bookId: 'book-1' },
    );
  });

  it('designed but with no uuid known, that row keeps its link', async () => {
    const { store, save } = open(ownSlotRow);
    await design(store);

    const next = save();
    expect(next.voiceId).toBe('v_src');
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'halloran',
      { engine: 'qwen', name: 'qwen-halloran' },
      { scope: 'book', bookId: 'book-1' },
    );
  });

  /* The row the borrowed id came from, in the same cast. */
  const narratorRow: Character = {
    ...baseChar,
    id: 'narrator',
    name: 'Narrator',
    voiceId: 'v_src',
    voiceUuid: 'uuid-src',
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-uuid-src' } },
  };
  const bareSlotRow: Character = { ...row, overrideTtsVoices: { qwen: { name: 'qwen-v_src' } } };

  it("a row with its own slot and only a borrowed voiceId never takes the card's uuid", () => {
    const { save } = open(bareSlotRow, [{ ...narratorRow, id: 'v_src' }], {
      ...sourceCard,
      voiceOwner: { bookId: 'book-1', characterId: 'v_src', character: 'Narrator' },
    });

    const next = save();
    expect(next.voiceUuid).toBeUndefined();
    expect(next.voiceId).toBe('v_src');
    expect(next.overrideTtsVoices?.qwen?.name).toBe('qwen-v_src');
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'halloran',
      { engine: 'qwen', name: 'qwen-v_src' },
      { scope: 'book', bookId: 'book-1' },
    );
  });

  it('nor when both rows have a slot and only the other one has a uuid', () => {
    const { save } = open(bareSlotRow, [narratorRow]);
    expect(save().voiceUuid).toBeUndefined();
    expect(setVoiceOverride.mock.calls[0][0]).toBe('halloran');
  });

  it("nor when only the card says whose voice it is", () => {
    const { save } = open(bareSlotRow);
    expect(save().voiceUuid).toBeUndefined();
  });

  it("a row whose card is its own voice still takes the card's uuid", () => {
    const { save } = open(bareSlotRow, [], {
      ...sourceCard,
      voiceOwner: { bookId: 'book-0', characterId: 'halloran', character: 'Captain Halloran' },
    });
    expect(save().voiceUuid).toBe('uuid-src');
  });

  it.each([
    ['Auto', { kokoro: { name: 'af_heart' } }, /^Auto/, null, undefined],
    [
      'a Kokoro voice',
      {},
      /bm_george/i,
      { engine: 'kokoro', name: 'bm_george' },
      { kokoro: { name: 'bm_george' } },
    ],
  ])(
    'the preset picker writes %s to the row itself, not to the source',
    async (_label, own, option, override, saved) => {
      setVoiceOverride.mockClear();
      setVoiceOverride.mockResolvedValueOnce({
        castVoices: [{ id: 'halloran', ttsEngine: 'kokoro', overrideTtsVoices: saved }],
      });
      const card: Voice = { ...sourceCard, overrideTtsVoices: { kokoro: { name: 'am_adam' } } };
      const { store } = renderDrawer(
        {
          ...row,
          ttsEngine: 'kokoro',
          matchedFrom: { bookTitle: 'Book' } as never,
          overrideTtsVoices: own,
        },
        {
          voice: card,
          voices: [card],
          bookId: 'book-1',
          live: true,
          castRows: [narratorRow],
          baseVoices: ['af_heart', 'am_adam', 'bm_george'].map((name) => ({
            engine: 'kokoro' as const,
            name,
          })),
        },
      );
      const trigger = await screen.findByRole('button', { name: /Model voice override/i });
      expect(trigger).not.toHaveTextContent(/am_adam/i);
      fireEvent.click(trigger);
      fireEvent.click(screen.getByRole('option', { name: option }));

      await waitFor(() =>
        expect(setVoiceOverride).toHaveBeenCalledWith('halloran', override, {
          scope: 'book',
          bookId: 'book-1',
        }),
      );
      await waitFor(() =>
        expect(
          store.getState().cast.characters.find((c) => c.id === 'halloran')?.overrideTtsVoices,
        ).toEqual(saved),
      );
      expect(store.getState().voices.voices).toEqual([card]);
      expect(store.getState().cast.characters.find((c) => c.id === 'narrator')).toEqual(
        narratorRow,
      );
    },
  );

  it('a failed write of such a row says nothing about the rest of the series', async () => {
    const { store, save } = open(bareSlotRow, [narratorRow]);
    setVoiceOverride.mockRejectedValueOnce(new Error('offline'));
    save();
    await waitFor(() => expect(store.getState().notifications.toasts).toHaveLength(1));
    const { message } = store.getState().notifications.toasts[0];
    expect(message).toMatch(/Captain Halloran/);
    expect(message).not.toMatch(/series/);
  });

  it('a row with a full link keeps the card voice, uuid and override write', () => {
    const { save } = open({
      ...row,
      matchedFrom: { bookId: 'book-0', characterId: 'narrator', confidence: 1 },
    });

    const next = save();
    expect(next.overrideTtsVoices?.qwen?.name).toBe('qwen-uuid-src');
    expect(next.voiceUuid).toBe('uuid-src');
    expect(next.voiceId).toBe('v_src');
    expect(next.matchedFrom?.bookId).toBe('book-0');
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'v_src',
      { engine: 'qwen', name: 'qwen-uuid-src' },
      {
        scope: 'series',
        bookId: 'book-1',
        characterId: 'halloran',
        voiceBefore: { voiceUuid: 'uuid-src' },
      },
    );
  });
});

/* #6259 — the matched card is built from one of the rows that share a voiceId. A preset row's
   pick, automatic voice and Play come from the row. */
describe('ProfileDrawer preset row behind a shared card (#6259)', () => {
  const eliza: Character = {
    id: 'eliza',
    name: 'Eliza',
    role: 'Lead',
    color: 'eliza',
    lines: 3,
    scenes: 1,
    voiceId: 'v_shared',
    gender: 'female',
    attributes: ['dry'],
  };
  const card: Voice = {
    id: 'v_shared',
    character: 'Marcus',
    bookTitle: 'Another book',
    bookId: 'b_other',
    attributes: ['Male'],
    gradient: ['#000', '#fff'],
    usedIn: 2,
    source: 'current',
    ttsVoice: { provider: 'kokoro', name: 'am_onyx', description: 'Deep' },
    overrideTtsVoices: { kokoro: { name: 'am_onyx' } },
  };
  const catalog: BaseVoice[] = [
    { engine: 'kokoro', name: 'am_onyx' },
    { engine: 'kokoro', name: 'bf_emma' },
  ];
  const own = () => resolveTtsVoiceForCharacter(eliza, 'kokoro').name;
  const open = () =>
    renderDrawer(eliza, {
      voice: card,
      voices: [card],
      baseVoices: catalog,
      bookId: 'book-1',
      live: true,
    });

  it('shows Auto with the row voice, not the card pick', async () => {
    open();
    const trigger = await screen.findByRole('button', { name: /Model voice override/i });
    expect(trigger).toHaveTextContent(`Auto — currently Kokoro · ${own()}`);
  });

  it('Play sends the row, not the card', async () => {
    vi.mocked(playSampleWithAutoLoad).mockClear();
    open();
    fireEvent.click(await screen.findByRole('button', { name: /Play 12s sample/i }));
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    const { voice } = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
    expect(voice).toMatchObject({
      character: 'Eliza',
      attributes: ['dry'],
      ttsVoice: { provider: 'kokoro', name: own() },
    });
    expect(voice.overrideTtsVoices).toBeNull();
  });

  /* The write goes by voice id, and the route decides row by row: a row that only borrowed the id
     keeps its own pick, a second holder of it takes the new one. */
  const george = { ttsEngine: 'kokoro' as const, overrideTtsVoices: { kokoro: { name: 'bm_george' } } };
  const marcus: Character = { ...eliza, id: 'marcus', name: 'Marcus', ...george };
  const twin: Character = { ...eliza, id: 'twin', name: 'Twin' };
  const emma = { ttsEngine: 'kokoro' as const, overrideTtsVoices: { kokoro: { name: 'bf_emma' } } };
  const answer = {
    castVoices: [
      { id: 'marcus', ...george },
      { id: 'twin', ...emma },
      { id: 'eliza', ...emma },
    ],
  };
  const pickEmma = async (answered: Promise<SetVoiceOverrideResponse>) => {
    setVoiceOverride.mockClear();
    setVoiceOverride.mockReturnValueOnce(answered);
    const { store } = renderDrawer(eliza, {
      voice: card,
      voices: [card],
      baseVoices: catalog,
      bookId: 'book-1',
      live: true,
      castRows: [marcus, twin],
    });
    fireEvent.click(await screen.findByRole('button', { name: /Model voice override/i }));
    fireEvent.click(screen.getByRole('option', { name: /bf_emma/ }));
    await waitFor(() => expect(setVoiceOverride).toHaveBeenCalledTimes(1));
    return store;
  };

  it('a pick changes the rows the route changed, and the picker follows', async () => {
    const store = await pickEmma(Promise.resolve(answer));
    await waitFor(() =>
      expect(store.getState().cast.characters).toEqual([
        marcus,
        { ...twin, ...emma },
        { ...eliza, ...emma },
      ]),
    );
    expect(setVoiceOverride.mock.calls[0]).toEqual([
      'v_shared',
      { engine: 'kokoro', name: 'bf_emma' },
      /* Three rows are on that voice id: the write starts at the open one (#6604). */
      { bookId: 'book-1', characterId: 'eliza' },
    ]);
    expect(screen.getByRole('button', { name: /Model voice override/i })).toHaveTextContent(
      'bf_emma',
    );
  });

  it('a pick answered after another book was loaded changes no row', async () => {
    let settle!: (r: SetVoiceOverrideResponse) => void;
    const store = await pickEmma(new Promise((r) => (settle = r)));
    act(() => {
      store.dispatch(manuscriptActions.resetForBook('book-2'));
    });
    const rows = store.getState().cast.characters;
    await act(async () => settle(answer));
    expect(store.getState().cast.characters).toEqual(rows);
  });

  /* F8: the automatic voice of a mid-pitch man moves with Tone. */
  it('an unsaved Tone edit changes the label and Play alike', async () => {
    const man: Character = { ...eliza, gender: 'male', attributes: [], tone: undefined };
    vi.mocked(playSampleWithAutoLoad).mockClear();
    renderDrawer(man, { voice: card, voices: [card], baseVoices: catalog, bookId: 'book-1' });
    const before = resolveTtsVoiceForCharacter(man, 'kokoro').name;
    const tone = { warmth: 50, pace: 60, authority: 0, emotion: 80 };
    const after = resolveTtsVoiceForCharacter({ ...man, tone }, 'kokoro').name;
    expect(after).not.toBe(before);
    for (const [label, value] of [
      ['Pace', 60],
      ['Authority', 0],
      ['Emotion', 80],
    ] as const) {
      fireEvent.change(screen.getByRole('slider', { name: new RegExp(label, 'i') }), {
        target: { value: String(value) },
      });
    }
    expect(await screen.findByTitle(/^Kokoro voice —/)).toHaveTextContent(after);
    fireEvent.click(screen.getByRole('button', { name: /Play 12s sample/i }));
    await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
    const { voice, characterHint } = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args;
    expect(voice.ttsVoice?.name).toBe(after);
    expect(characterHint?.tone).toEqual(tone);
  });

  it('names the row voice on the card line, not the card pick', async () => {
    open();
    expect(await screen.findByTitle(/^Kokoro voice —/)).toHaveTextContent(own());
  });

  it('gives the A/B compare the row voice as the current one', async () => {
    const { store } = open();
    act(() => {
      store.dispatch(
        castDesignActions.beginSingle({
          bookId: 'book-1',
          characterId: 'eliza',
          name: 'Eliza',
          mode: 'redesign',
          lastTickAt: 1,
        }),
      );
      store.dispatch(
        castDesignActions.previewReady({
          bookId: 'book-1',
          characterId: 'eliza',
          previewVoiceId: 'qwen-eliza-preview',
          previewUrl: '/audio/voices/eliza-preview.mp3',
          persona: 'dry',
          lastTickAt: 2,
        }),
      );
    });
    expect(await screen.findByTestId('voice-compare-current-name')).toHaveTextContent(own());
  });
});

/* #6259 — the row shows the linked book's voice, and holds none itself. */
describe('ProfileDrawer over a voice borrowed from a linked book (#6259)', () => {
  const lent = {
    ttsEngine: 'qwen' as const,
    voiceUuid: 'u-src',
    voiceStyle: 'a calm alto',
    overrideTtsVoices: {
      qwen: { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' as const },
      coqui: { name: 'xtts-lib', libraryUuid: 'lib', provenance: 'designed' as const },
    },
  };
  const linked: Character = {
    ...baseChar,
    voiceId: 'v_hal',
    matchedFrom: { bookId: 'book-0', characterId: 'halloran', confidence: 1 },
    ...lent,
    borrowedVoice: lent,
  };
  const open = (character: Character) => {
    setVoiceOverride.mockClear();
    const onSave = vi.fn();
    const utils = renderDrawer(character, { bookId: 'book-1', onSave, live: true });
    const save = () => {
      fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));
      return onSave.mock.calls[0][0] as Character;
    };
    return { ...utils, save };
  };

  it('a save that picks no voice writes none, here or in the series', () => {
    const next = open(linked).save();
    expect(next).toMatchObject({ ...lent, borrowedVoice: lent, voiceState: 'tuned' });
    expect(setVoiceOverride).not.toHaveBeenCalled();
  });

  it('picking Qwen over a borrowed Kokoro engine makes that voice the row own', () => {
    const onKokoro = { ...lent, ttsEngine: 'kokoro' as const };
    const { save } = open({ ...linked, ...onKokoro, borrowedVoice: onKokoro });
    fireEvent.change(screen.getByLabelText('Voice engine for this character'), {
      target: { value: 'qwen' },
    });
    const next = save();
    expect(next).toMatchObject({
      ttsEngine: 'qwen',
      voiceUuid: 'u-src',
      overrideTtsVoices: { qwen: { name: 'qwen-lib' } },
    });
    /* No My voices marker of the linked book: this row was never assigned that entry. */
    expect(next.overrideTtsVoices).toEqual({ qwen: { name: 'qwen-lib' } });
    expect(next.borrowedVoice).toBeUndefined();
    expect(setVoiceOverride).toHaveBeenCalledTimes(1);
  });

  it('an approved redesign is saved, even under the name of the borrowed voice', async () => {
    promoteQwenVoice.mockClear();
    promoteQwenVoice.mockResolvedValueOnce({ voiceId: 'qwen-lib', url: '/p.mp3', voiceUuid: 'u-new' });
    const { store, save } = open(linked);
    const job = { bookId: 'book-1', characterId: 'halloran' };
    act(() => {
      store.dispatch(
        castDesignActions.beginSingle({ ...job, name: 'Captain Halloran', mode: 'redesign', lastTickAt: 1 }),
      );
      store.dispatch(
        castDesignActions.previewReady({
          ...job,
          previewVoiceId: 'qwen-halloran-preview',
          previewUrl: '/preview.mp3',
          persona: 'a calm alto',
          lastTickAt: 2,
        }),
      );
    });
    fireEvent.click(await screen.findByTestId('voice-compare-approve'));
    await waitFor(() => expect(screen.queryByTestId('voice-compare-overlay')).toBeNull());
    const next = save();
    expect(next).toMatchObject({ voiceUuid: 'u-new', overrideTtsVoices: { qwen: { name: 'qwen-lib' } } });
    expect(next.borrowedVoice).toBeUndefined();
    expect(setVoiceOverride).toHaveBeenCalledTimes(1);
  });

  it('an assign from My voices is judged without the borrowed engine and takes the rows from the answer', async () => {
    const own = {
      id: 'halloran',
      overrideTtsVoices: { qwen: { name: 'qwen-mine', libraryUuid: 'mine', provenance: 'designed' as const } },
    };
    assignLibraryVoice.mockClear();
    assignLibraryVoice.mockResolvedValueOnce({ updated: 1, written: ['qwen'], castVoices: [own] } as never);
    const mine: VoiceLibraryEntry = {
      voiceUuid: 'mine',
      name: 'Mine',
      provenance: 'designed',
      tags: [],
      pinned: false,
      engines: { qwen: { status: 'ready' } },
      createdAt: '2026-06-01T09:00:00.000Z',
      updatedAt: '2026-06-01T09:00:00.000Z',
    };
    const { store } = renderDrawer(linked, { bookId: 'book-1', live: true, myVoices: [mine] });
    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-mine'));
    await waitFor(() => expect(store.getState().cast.characters[0].borrowedVoice).toBeUndefined());
    expect(assignLibraryVoice).toHaveBeenCalledWith('mine', {
      bookId: 'book-1',
      characterId: 'halloran',
      modelKey: store.getState().ui.ttsModelKey,
    });
    expect(store.getState().ui.ttsModelKey).not.toMatch(/^qwen/);
    expect(store.getState().cast.characters[0]).toMatchObject(own);
    expect(store.getState().cast.characters[0].ttsEngine).toBeUndefined();
  });

  it('offers Remove for a My voices voice of its own, not for a borrowed one', () => {
    const { unmount } = open(linked);
    expect(screen.queryByTestId('profile-drawer-remove-my-voice')).toBeNull();
    unmount();
    open({ ...linked, borrowedVoice: undefined });
    expect(screen.getByTestId('profile-drawer-remove-my-voice')).toBeTruthy();
  });
});

describe('ProfileDrawer — a row on a shared voice (#6283)', () => {
  const slot = { qwen: { name: 'qwen-u-src' } };
  const sharedRow: Character = {
    ...baseChar,
    ttsEngine: 'qwen',
    voiceId: 'v_src',
    sharedVoiceId: 'v_src',
    voiceUuid: 'u-src',
    overrideTtsVoices: slot,
  };
  const sourceRow: Character = {
    ...baseChar,
    id: 'v_src',
    name: 'Narrator',
    voiceUuid: 'u-src',
    overrideTtsVoices: slot,
  };
  const mine: VoiceLibraryEntry = {
    voiceUuid: 'mine',
    name: 'Mine',
    provenance: 'designed',
    tags: [],
    pinned: false,
    engines: { qwen: { status: 'ready' } },
    createdAt: '2026-06-01T09:00:00.000Z',
    updatedAt: '2026-06-01T09:00:00.000Z',
  };
  const removable: Character = {
    ...sharedRow,
    overrideTtsVoices: {
      qwen: { name: 'qwen-mine', libraryUuid: 'mine', provenance: 'designed' },
    },
  };

  const open = (character: Character) => {
    setVoiceOverride.mockClear();
    assignLibraryVoice.mockClear();
    unassignLibraryVoice.mockClear();
    const onSave = vi.fn();
    const utils = renderDrawer(character, {
      bookId: 'book-1',
      onSave,
      live: true,
      castRows: [sourceRow],
      myVoices: [mine],
      baseVoices: [{ engine: 'kokoro', name: 'bm_george' }],
    });
    const save = () => {
      fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));
      return onSave.mock.calls[0][0] as Character;
    };
    const row = () => utils.store.getState().cast.characters.find((c) => c.id === 'halloran')!;
    return { ...utils, save, row };
  };

  async function pickKokoroGeorge() {
    setVoiceOverride.mockClear();
    fireEvent.change(screen.getByLabelText('Voice engine for this character'), {
      target: { value: 'kokoro' },
    });
    fireEvent.click(await screen.findByRole('button', { name: /Model voice override/i }));
    fireEvent.click(screen.getByRole('option', { name: /bm_george/i }));
    await waitFor(() => expect(setVoiceOverride).toHaveBeenCalled());
  }

  it('once a My voices voice is assigned, a preset pick writes that row alone', async () => {
    assignLibraryVoice.mockResolvedValueOnce({ updated: 1, written: ['qwen'] });
    const { row } = open(sharedRow);
    fireEvent.click(screen.getByTestId('profile-drawer-my-voice-mine'));
    await waitFor(() => expect(row().ownVoiceId).toBe('v_src'));
    await pickKokoroGeorge();
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'halloran',
      { engine: 'kokoro', name: 'bm_george' },
      { scope: 'book', bookId: 'book-1' },
    );
  });

  it('once its My voices voice is removed, a preset pick writes that row alone', async () => {
    unassignLibraryVoice.mockResolvedValueOnce({ cleared: ['qwen'] });
    const { row } = open(removable);
    fireEvent.click(screen.getByTestId('profile-drawer-remove-my-voice'));
    await waitFor(() => expect(row().ownVoiceId).toBe('v_src'));
    await pickKokoroGeorge();
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'halloran',
      { engine: 'kokoro', name: 'bm_george' },
      { scope: 'book', bookId: 'book-1' },
    );
  });

  it('saved with its voice unchanged, it writes nothing to the series', () => {
    const next = open(sharedRow).save();
    expect(next).toMatchObject({ voiceId: 'v_src', sharedVoiceId: 'v_src', voiceUuid: 'u-src' });
    expect(setVoiceOverride).not.toHaveBeenCalled();
  });

  it('control: a linked row with no mark still writes the series on an unchanged Save', () => {
    open({
      ...sharedRow,
      sharedVoiceId: undefined,
      matchedFrom: { bookId: 'book-0', characterId: 'v_src', confidence: 1 },
    }).save();
    expect(setVoiceOverride.mock.calls[0]?.[2]).toEqual({
      scope: 'series',
      bookId: 'book-1',
      characterId: 'halloran',
      voiceBefore: { voiceUuid: 'u-src' },
    });
  });

  it('saved after its voice name changed, it writes the shared id', async () => {
    const { store, save } = open(sharedRow);
    act(() => {
      store.dispatch(
        castActions.setQwenOverrideName({ characterId: 'halloran', voiceId: 'qwen-new' }),
      );
    });
    await waitFor(() => expect(screen.getByTestId('qwen-designed-confirm')).toBeTruthy());
    save();
    expect(setVoiceOverride).toHaveBeenCalledWith(
      'v_src',
      { engine: 'qwen', name: 'qwen-new' },
      {
        scope: 'series',
        bookId: 'book-1',
        characterId: 'halloran',
        voiceBefore: { voiceUuid: 'u-src' },
      },
    );
  });

  it('saved after switching to Qwen from another engine, it writes the shared id', () => {
    const { save } = open({ ...sharedRow, ttsEngine: 'kokoro' });
    fireEvent.change(screen.getByLabelText('Voice engine for this character'), {
      target: { value: 'qwen' },
    });
    save();
    expect(setVoiceOverride.mock.calls[0]?.[0]).toBe('v_src');
  });

  it('saved after an approved redesign under the same name, it writes the shared id', async () => {
    promoteQwenVoice.mockClear();
    promoteQwenVoice.mockResolvedValueOnce({
      voiceId: 'qwen-u-src',
      url: '/p.mp3',
      voiceUuid: 'u-src',
    });
    const { store, save } = open(sharedRow);
    const job = { bookId: 'book-1', characterId: 'halloran' };
    act(() => {
      store.dispatch(
        castDesignActions.beginSingle({
          ...job,
          name: 'Captain Halloran',
          mode: 'redesign',
          lastTickAt: 1,
        }),
      );
      store.dispatch(
        castDesignActions.previewReady({
          ...job,
          previewVoiceId: 'qwen-halloran-preview',
          previewUrl: '/preview.mp3',
          persona: 'a calm alto',
          lastTickAt: 2,
        }),
      );
    });
    fireEvent.click(await screen.findByTestId('voice-compare-approve'));
    await waitFor(() => expect(screen.queryByTestId('voice-compare-overlay')).toBeNull());
    save();
    expect(setVoiceOverride.mock.calls[0]?.[0]).toBe('v_src');
  });
});

/* #6283 -- Save with nothing changed, over each row shape. The link to an earlier book stays, as on
   main; a row that counts its shared id as borrowed saves without it. */
describe('ProfileDrawer - an unchanged Save on a row with a shared-voice mark (#6283)', () => {
  const link = {
    matchedFrom: { bookId: 'book-0', characterId: 'old', bookTitle: 'Book Zero', confidence: 1 },
    matchFactors: [],
    voiceState: 'reused' as const,
  };
  const shapes = [true, false].flatMap((linked) =>
    (['ownVoiceId', 'sharedVoiceId'] as const).flatMap((mark) =>
      [true, false].map((slot) => ({ linked, mark, slot })),
    ),
  );

  it.each(shapes)('linked $linked, $mark, own slot $slot', ({ linked, mark, slot }) => {
    setVoiceOverride.mockClear();
    const onSave = vi.fn();
    const character: Character = {
      ...baseChar,
      voiceId: 'v_hal',
      [mark]: 'v_hal',
      ...(linked ? link : { voiceState: 'tuned' as const }),
      ...(slot
        ? {
            ttsEngine: 'qwen' as const,
            voiceUuid: 'uuid-hal',
            overrideTtsVoices: { qwen: { name: 'qwen-uuid-hal' } },
          }
        : {}),
    };
    renderDrawer(character, {
      bookId: 'book-1',
      onSave,
      live: true,
      castRows: [{ ...baseChar, id: 'v_hal', name: 'Hal' }],
    });
    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    const next = onSave.mock.calls[0][0] as Character;

    expect(next.matchedFrom).toEqual(linked ? link.matchedFrom : undefined);
    expect(next.matchFactors).toEqual(linked ? [] : undefined);
    expect(next.voiceState).toBe('tuned'); // every Save writes it, as on main
    expect(next.voiceId).toBe(mark === 'ownVoiceId' && slot ? undefined : 'v_hal');
  });
});

/* #6609 -- Save names the character it is made on and the voice she had when the drawer opened. The
   server decides from them which other rows it writes: voice-save-reach.test.ts sends these same
   requests through the route. */
describe('ProfileDrawer - Save names the character and her earlier voice (#6609)', () => {
  const slot = (uuid: string) => ({ voiceUuid: uuid, overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } } });
  const wren: Character = { ...baseChar, ttsEngine: 'qwen', voiceId: 'bob' };
  const linked: Character = {
    ...wren,
    matchedFrom: { bookId: 'book-0', characterId: 'bob', confidence: 1 },
  };
  const card = (uuid: string, owner: { bookId: string; characterId: string }): Voice => ({
    id: 'bob',
    character: 'Bob',
    bookTitle: 'Book',
    bookId: owner.bookId,
    attributes: [],
    gradient: ['#3C194F', '#0F0E0D'],
    usedIn: 2,
    source: 'library',
    voiceOwner: { ...owner, character: 'Bob' },
    ttsVoice: { provider: 'qwen', name: `qwen-${uuid}`, description: 'Designed voice' },
    ...slot(uuid),
  });
  const bobsCard = (uuid: string) => card(uuid, { bookId: 'book-0', characterId: 'bob' });

  function open(character: Character, voice?: Voice, myVoices?: VoiceLibraryEntry[], bookId = 'book-1') {
    setVoiceOverride.mockClear();
    const onSave = vi.fn();
    const utils = renderDrawer(character, { voice, myVoices, bookId, onSave, live: true });
    const save = () => {
      fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));
      return onSave.mock.calls[0][0] as Character;
    };
    return { ...utils, save };
  }
  type Opened = ReturnType<typeof open>;

  async function designWhileOpen({ store }: Opened, name = 'qwen-halloran', voiceUuid?: string) {
    act(() => {
      store.dispatch(castActions.setQwenOverrideName({ characterId: 'halloran', voiceId: name }));
      if (voiceUuid) store.dispatch(castActions.setCharacterVoiceUuid({ characterId: 'halloran', voiceUuid }));
    });
    await waitFor(() => expect(screen.getByTestId('qwen-designed-confirm')).toBeTruthy());
  }

  function preview({ store }: Pick<Opened, 'store'>) {
    const job = { bookId: 'book-1', characterId: 'halloran' };
    act(() => {
      store.dispatch(
        castDesignActions.beginSingle({
          ...job,
          name: 'Captain Halloran',
          mode: 'redesign',
          lastTickAt: 1,
        }),
      );
      store.dispatch(
        castDesignActions.previewReady({
          ...job,
          previewVoiceId: 'qwen-halloran-preview',
          previewUrl: '/preview.mp3',
          persona: 'a calm alto',
          lastTickAt: 2,
        }),
      );
    });
  }

  async function keep(drawer: Opened, voiceId: string, voiceUuid: string, castVoices?: object[]) {
    promoteQwenVoice.mockClear();
    promoteQwenVoice.mockResolvedValueOnce({ voiceId, url: '/p.mp3', voiceUuid, castVoices } as never);
    savedCastActions.length = 0;
    preview(drawer);
    fireEvent.click(await screen.findByTestId('voice-compare-approve'));
    await waitFor(() => expect(screen.queryByTestId('voice-compare-overlay')).toBeNull());
  }

  const series = (id: string, name: string, voiceBefore: object | null) => [
    id,
    { engine: 'qwen', name },
    { scope: 'series', bookId: 'book-1', characterId: 'halloran', voiceBefore },
  ];
  const expectLinkKept = (next: Character, before: Character) => {
    expect(next.matchedFrom).toEqual(before.matchedFrom);
    expect(next.voiceId).toBe(before.voiceId);
  };

  it('linked, a voice of her own beside Bob\'s card, after an approved redesign', async () => {
    const row = { ...linked, ...slot('u-wren') };
    const drawer = open(row, bobsCard('u-bob'));
    await keep(drawer, 'qwen-u-wren', 'u-wren');
    expectLinkKept(drawer.save(), row);
    expect(setVoiceOverride.mock.calls).toEqual([
      series('bob', 'qwen-u-wren', { voiceUuid: 'u-wren' }),
    ]);
  });

  /* Her own voice and one lent by a card that lists her row look the same here. */
  it('linked, and the card is hers', () => {
    const row = { ...linked, ...slot('u-wren') };
    const drawer = open(row, card('u-wren', { bookId: 'book-1', characterId: 'halloran' }));
    expectLinkKept(drawer.save(), row);
    expect(setVoiceOverride.mock.calls).toEqual([
      series('bob', 'qwen-u-wren', { voiceUuid: 'u-wren' }),
    ]);
  });

  it('linked, the voice lent by the mark, after a Keep', async () => {
    const lent = { ttsEngine: 'qwen' as const, ...slot('u-bob') };
    const row = { ...linked, ...lent, borrowedVoice: lent };
    const drawer = open(row);
    await keep(drawer, 'qwen-u-bob', 'u-bob');
    expectLinkKept(drawer.save(), row);
    expect(setVoiceOverride.mock.calls).toEqual([
      series('bob', 'qwen-u-bob', { voiceUuid: 'u-bob' }),
    ]);
  });

  it('linked, the voice shown by Bob\'s card alone', () => {
    const drawer = open(linked, bobsCard('u-bob'));
    drawer.save();
    expect(setVoiceOverride.mock.calls).toEqual([
      series('bob', 'qwen-u-bob', { voiceUuid: 'u-bob' }),
    ]);
  });

  it('a My voice on opening', () => {
    const onLibrary = { overrideTtsVoices: { qwen: { name: 'qwen-lib1', libraryUuid: 'lib1' } } };
    open({ ...linked, ...onLibrary }).save();
    expect(setVoiceOverride.mock.calls).toEqual([
      series('bob', 'qwen-lib1', { libraryUuid: 'lib1' }),
    ]);
  });

  it('a My voice shown by Bob\'s card alone', () => {
    const onLibrary = { overrideTtsVoices: { qwen: { name: 'qwen-lib1', libraryUuid: 'lib1' } } };
    open(linked, { ...bobsCard('lib1'), voiceUuid: undefined, ...onLibrary }).save();
    expect(setVoiceOverride.mock.calls).toEqual([
      series('bob', 'qwen-lib1', { libraryUuid: 'lib1' }),
    ]);
  });

  const libraryVoice: VoiceLibraryEntry = {
    voiceUuid: 'lib1',
    name: 'Library voice',
    provenance: 'designed',
    tags: [],
    pinned: false,
    engines: { qwen: { status: 'ready' } },
    createdAt: '2026-06-01T09:00:00.000Z',
    updatedAt: '2026-06-01T09:00:00.000Z',
  };
  const ordinary = { ...wren, voiceId: 'halloran' };
  it.each([
    ['linked, designed while open', linked, 'bob', 'design'],
    ['on her own id, designed while open', ordinary, 'halloran', 'design'],
    ['linked, a voice that came through Keep', linked, 'bob', 'keep'],
    ['linked, a My voice picked while open', linked, 'bob', 'My voice'],
    ['on her own id, a My voice picked while open', ordinary, 'halloran', 'My voice'],
  ])('no voice on opening: %s', async (_label, row, id, way) => {
    const drawer = open(row, undefined, [libraryVoice]);
    let name = 'qwen-halloran';
    if (way === 'design') await designWhileOpen(drawer);
    else if (way === 'keep') await keep(drawer, (name = 'qwen-u-new'), 'u-new');
    else {
      name = 'qwen-lib1';
      assignLibraryVoice.mockResolvedValueOnce({ updated: 1, written: ['qwen'] });
      fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1'));
      await waitFor(() => expect(screen.getByTestId('qwen-designed-confirm')).toBeTruthy());
    }
    expectLinkKept(drawer.save(), row);
    expect(setVoiceOverride.mock.calls).toEqual([series(id, name, null)]);
  });

  /* A series write that failed, and a change that was not saved, leave the other rows on the voice
     she had: the next Save still names that one (voice-before.ts). */
  describe('the voice the series is still on', () => {
    const row = { ...linked, ...slot('u-bob') };
    const before = { voiceUuid: 'u-bob' };
    const scanBlind = Object.assign(new Error('A folder could not be read. Try again in a moment.'), {
      status: 409,
      body: { code: 'scan_blind' },
    });
    const sent = () => setVoiceOverride.mock.calls.map((c) => (c[2] as { voiceBefore: unknown }).voiceBefore);
    async function pick(voiceUuid: string) {
      assignLibraryVoice.mockResolvedValueOnce({ updated: 1, written: ['qwen'] });
      await act(async () => fireEvent.click(screen.getByTestId(`profile-drawer-my-voice-${voiceUuid}`)));
    }
    const second = { ...libraryVoice, voiceUuid: 'lib2', name: 'Second voice' };
    const reopen = (drawer: Opened, now?: Character, bookId?: string) => {
      const inStore = drawer.store.getState().cast.characters[0];
      drawer.unmount();
      return open(now ?? inStore, undefined, [libraryVoice, second], bookId);
    };

    it.each([
      ['a folder that could not be read', scanBlind],
      ['a 500', Object.assign(new Error('Override update failed.'), { status: 500 })],
      ['no answer', new Error('network down')],
    ])('is sent again after a Keep and a Save that failed: %s', async (_label, err) => {
      const first = open(row);
      await keep(first, 'qwen-u-new', 'u-new');
      setVoiceOverride.mockRejectedValueOnce(err);
      const saved = first.save();
      await waitFor(() => expect(selectToasts(first.store.getState())).toHaveLength(1));

      const again = reopen(first, saved);
      setVoiceOverride.mockRejectedValueOnce(err);
      again.save();
      await waitFor(() => expect(selectToasts(again.store.getState())).toHaveLength(1));
      expect(sent()).toEqual([before]);

      const third = reopen(again, saved);
      third.save();
      expect(sent()).toEqual([before]);
      await act(async () => {});

      /* That one worked: the series is on the new voice. */
      reopen(third, saved).save();
      expect(sent()).toEqual([{ voiceUuid: 'u-new' }]);
    });

    it('is sent when a My voice was assigned and the drawer closed', async () => {
      const first = open(row, undefined, [libraryVoice, second]);
      await pick('lib1');
      const again = reopen(first);
      await pick('lib2');
      reopen(again).save();
      expect(setVoiceOverride.mock.calls).toEqual([series('bob', 'qwen-lib2', before)]);
    });

    it('is null when she had no voice', async () => {
      const first = open(linked, undefined, [libraryVoice, second]);
      await pick('lib1');
      reopen(first).save();
      expect(sent()).toEqual([null]);
    });

    /* A Keep changes the uuid of the row and leaves its slot: so it comes back from the server. */
    it.each([
      ['the row as the page has it', undefined],
      ['the row read again from the server', { ...row, voiceUuid: 'u-new' }],
    ])('is sent when a Keep was not saved: %s', async (_label, now) => {
      const first = open(row);
      await keep(first, 'qwen-u-new', 'u-new');
      reopen(first, now).save();
      expect(sent()).toEqual([before]);
    });

    it('is null after a first design whose Save failed', async () => {
      const first = open(linked);
      await designWhileOpen(first);
      setVoiceOverride.mockRejectedValueOnce(scanBlind);
      const saved = first.save();
      await waitFor(() => expect(selectToasts(first.store.getState())).toHaveLength(1));
      reopen(first, saved).save();
      expect(sent()).toEqual([null]);
    });

    it('is sent when her My voice was removed and the drawer closed', async () => {
      const onLibrary = { overrideTtsVoices: { qwen: { name: 'qwen-lib1', libraryUuid: 'lib1' } } };
      const first = open({ ...linked, ...onLibrary }, undefined, [libraryVoice, second]);
      unassignLibraryVoice.mockResolvedValueOnce({ cleared: ['qwen'] });
      fireEvent.click(screen.getByTestId('profile-drawer-remove-my-voice'));
      await waitFor(() =>
        expect(first.store.getState().cast.characters[0].overrideTtsVoices?.qwen).toBeUndefined(),
      );
      const again = reopen(first);
      await pick('lib2');
      again.save();
      expect(sent()).toEqual([{ libraryUuid: 'lib1' }]);
    });

    it.each([
      ['her voice was changed elsewhere', { ...linked, ...slot('u-third') }, undefined, 'u-third'],
      [
        'she has another link',
        { ...row, matchedFrom: { bookId: 'book-9', characterId: 'bob', confidence: 1 }, ...slot('u-new') },
        undefined,
        'u-new',
      ],
      ['the same id in another book', { ...linked, ...slot('u-new') }, 'book-2', 'u-new'],
    ])('is not used when %s', async (_label, now, bookId, uuid) => {
      const first = open(row);
      await keep(first, 'qwen-u-new', 'u-new');
      reopen(first, now, bookId).save();
      expect(sent()).toEqual([{ voiceUuid: uuid }]);
    });

    it('a voice picked while the Save before it was still running starts from the saved one', async () => {
      const first = open(row);
      await keep(first, 'qwen-u-new', 'u-new');
      let answer = () => {};
      setVoiceOverride.mockImplementationOnce(() => new Promise((ok) => (answer = () => ok({}))));
      const saved = first.save();
      const again = reopen(first, saved);
      await pick('lib1');
      const third = reopen(again);
      await act(async () => answer());
      third.save();
      expect(sent()).toEqual([{ voiceUuid: 'u-new' }]);
    });
  });

  /* #6886 -- what Keep chose is what the drawer shows, plays and saves. */
  describe('a voice chosen with Keep', () => {
    const kept = { name: 'qwen-u-new' };
    const library = (provenance: 'designed' | 'cloned') => ({
      ttsEngine: 'qwen' as const,
      overrideTtsVoices: {
        qwen: { name: 'qwen-lib1', libraryUuid: 'lib1', provenance },
        coqui: { name: 'xtts-lib1', libraryUuid: 'lib1', provenance },
      },
    });
    const lends = (provenance: 'designed' | 'cloned') => {
      const lent = {
        ttsEngine: 'qwen' as const,
        overrideTtsVoices: { qwen: library(provenance).overrideTtsVoices.qwen },
      };
      return { ...linked, ...lent, borrowedVoice: lent };
    };
    const onLib = { libraryUuid: 'lib1' };
    const onOld = { voiceUuid: 'u-old' };
    const designedLent = { ttsEngine: 'qwen' as const, ...slot('u-old') };
    const rows: Array<[string, Character, object | null]> = [
      ['a My voice', { ...ordinary, ...library('designed') }, onLib],
      ['a My voice, linked', { ...linked, ...library('designed') }, onLib],
      ['a My voice lent by the link', lends('designed'), onLib],
      ['a clone lent by the link', lends('cloned'), onLib],
      ['a designed voice', { ...ordinary, ...slot('u-old') }, onOld],
      ['a designed voice, linked', { ...linked, ...slot('u-old') }, onOld],
      ['a designed voice lent by the link', { ...linked, ...designedLent, borrowedVoice: designedLent }, onOld],
      ['no voice', ordinary, null],
      ['no voice, linked', linked, null],
    ];
    const withVoice = rows.filter(([, , before]) => before);
    const inStore = (d: Pick<Opened, 'store'>) => d.store.getState().cast.characters[0];
    const playedNow = async () => {
      vi.mocked(playSampleWithAutoLoad).mockClear();
      fireEvent.click(screen.getByRole('button', { name: /Play 12s sample/i }));
      await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
      const voice = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args.voice as Voice;
      return { voiceUuid: voice.voiceUuid, qwen: voice.overrideTtsVoices?.qwen };
    };
    const cancelCompare = async () => {
      fireEvent.click(await screen.findByRole('button', { name: /^Cancel$/i }));
      await waitFor(() => expect(screen.queryByTestId('voice-compare-overlay')).toBeNull());
    };
    beforeEach(() => {
      unassignLibraryVoice.mockClear();
    });

    it.each(rows)('is saved, over %s', async (_label, row, before) => {
      const drawer = open(row, undefined, [libraryVoice]);
      await keep(drawer, 'qwen-u-new', 'u-new');
      expect(await playedNow()).toEqual({ voiceUuid: 'u-new', qwen: kept });
      const next = drawer.save();
      expect(next.overrideTtsVoices?.qwen).toEqual(kept);
      expect(next.voiceUuid).toBe('u-new');
      expect(setVoiceOverride.mock.calls).toEqual([series(row.voiceId!, 'qwen-u-new', before)]);
      expect(unassignLibraryVoice).not.toHaveBeenCalled();
    });

    /* Over a designed voice Keep replaces the file she plays, so it counts without a Save. */
    it.each(withVoice)('counts without a Save, over %s', async (_label, row, before) => {
      const first = open(row, undefined, [libraryVoice]);
      await keep(first, 'qwen-u-new', 'u-new');
      expect(inStore(first)).toMatchObject({ voiceUuid: 'u-new', ttsEngine: 'qwen' });
      expect(inStore(first).overrideTtsVoices?.qwen).toEqual(kept);
      expect(savedCastActions).toEqual(['cast/updateCharacter']);
      expect(screen.queryByTestId('profile-drawer-assigned-my-voice')).toBeNull();

      const now = inStore(first);
      first.unmount();
      const again = open(now, undefined, [libraryVoice]);
      expect(await playedNow()).toEqual({ voiceUuid: 'u-new', qwen: kept });
      expect(again.save().overrideTtsVoices?.qwen).toEqual(kept);
      expect(setVoiceOverride.mock.calls).toEqual([series(row.voiceId!, 'qwen-u-new', before)]);
    });

    it('in place of the voice under the same name saves nothing by itself', async () => {
      const drawer = open({ ...ordinary, ...slot('u-new') });
      await keep(drawer, 'qwen-u-new', 'u-new');
      expect(savedCastActions).toEqual([]);
      expect(drawer.save().overrideTtsVoices?.qwen).toEqual(kept);
    });

    it('over a designed voice leaves the engine list on the Kokoro the user set it to', async () => {
      const drawer = open({ ...ordinary, ttsEngine: 'qwen', ...slot('u-old') });
      const list = screen.getByLabelText('Voice engine for this character');
      fireEvent.change(list, { target: { value: 'kokoro' } });

      await keep(drawer, 'qwen-u-new', 'u-new');

      expect(list).toHaveValue('kokoro');
      expect(drawer.save().ttsEngine).toBe('kokoro');
    });

    it('takes the marks of a My voice off a slot that already has the name', async () => {
      const { qwen } = library('designed').overrideTtsVoices;
      const drawer = open({ ...ordinary, ...slot('u-new'), overrideTtsVoices: { qwen: { ...qwen, ...kept } } });
      await keep(drawer, 'qwen-u-new', 'u-new');
      expect(drawer.save().overrideTtsVoices?.qwen).toEqual(kept);
    });

    it('is not replaced by the name of a preview in the store', async () => {
      const drawer = open({ ...ordinary, ...slot('u-old') });
      act(() => {
        drawer.store.dispatch(
          castActions.setQwenOverrideName({ characterId: 'halloran', voiceId: 'qwen-u-old-preview' }),
        );
      });
      expect(drawer.save().overrideTtsVoices?.qwen).toEqual({ name: 'qwen-u-old' });
    });

    it('leaves a character with no voice alone until Save', async () => {
      const drawer = open(ordinary);
      await keep(drawer, 'qwen-u-new', 'u-new');
      expect(savedCastActions).toEqual([]);
      expect(inStore(drawer).overrideTtsVoices).toBeUndefined();
    });

    it('leaves the My voice on Coqui', async () => {
      const drawer = open({ ...ordinary, ...library('designed') }, undefined, [libraryVoice]);
      await keep(drawer, 'qwen-u-new', 'u-new');
      expect(drawer.save().overrideTtsVoices?.coqui).toEqual(library('designed').overrideTtsVoices.coqui);
    });

    it('is not taken when the compare is closed instead', async () => {
      const row = { ...ordinary, ...library('designed') };
      const drawer = open(row, undefined, [libraryVoice]);
      preview(drawer);
      await cancelCompare();
      expect(inStore(drawer)).toEqual(row);
      expect(drawer.save().overrideTtsVoices).toEqual(row.overrideTtsVoices);
      expect(setVoiceOverride.mock.calls).toEqual([series('halloran', 'qwen-lib1', onLib)]);
    });

    it('is the current voice of the next compare, and a second Keep replaces it', async () => {
      const drawer = open({ ...ordinary, ...library('designed') }, undefined, [libraryVoice]);
      await keep(drawer, 'qwen-u-new', 'u-new');
      preview(drawer);
      vi.mocked(playSampleWithAutoLoad).mockClear();
      fireEvent.click(await screen.findByTestId('voice-compare-current-play'));
      await waitFor(() => expect(playSampleWithAutoLoad).toHaveBeenCalledTimes(1));
      const current = vi.mocked(playSampleWithAutoLoad).mock.calls[0][0].args.voice as Voice;
      expect(current).toMatchObject({ voiceUuid: 'u-new', overrideTtsVoices: { qwen: kept } });
      await cancelCompare();

      await keep(drawer, 'qwen-u-two', 'u-two');
      const next = drawer.save();
      expect(next.voiceUuid).toBe('u-two');
      expect(next.overrideTtsVoices?.qwen).toEqual({ name: 'qwen-u-two' });
      expect(setVoiceOverride.mock.calls).toEqual([series('halloran', 'qwen-u-two', onLib)]);
    });

    it.each(rows)('gives way to a full-cast design that lands later, over %s', async (_label, row, before) => {
      const drawer = open(row, undefined, [libraryVoice]);
      await keep(drawer, 'qwen-u-new', 'u-new');
      await designWhileOpen(drawer, 'qwen-u-cast', 'u-cast');
      expect(await playedNow()).toEqual({ voiceUuid: 'u-cast', qwen: { name: 'qwen-u-cast' } });
      const next = drawer.save();
      expect(next.voiceUuid).toBe('u-cast');
      expect(next.overrideTtsVoices?.qwen).toEqual({ name: 'qwen-u-cast' });
      expect(setVoiceOverride.mock.calls).toEqual([series(row.voiceId!, 'qwen-u-cast', before)]);
    });

    it('claims no save of this book when that failed as well', async () => {
      const drawer = open({ ...ordinary, ...slot('u-old') });
      bookSave.failed = true;
      setVoiceOverride.mockRejectedValueOnce(new Error('down'));
      await act(async () => void drawer.save());
      bookSave.failed = false;
      expect(drawer.store.getState().notifications.toasts.map((t) => t.message)).toEqual([
        "The voice of Captain Halloran isn't saved yet. Open the character again and click Save changes.",
      ]);
    });

    it('gives way to a My voice picked after it', async () => {
      const drawer = open({ ...ordinary, ...library('designed') }, undefined, [libraryVoice]);
      await keep(drawer, 'qwen-u-new', 'u-new');
      assignLibraryVoice.mockResolvedValueOnce({ updated: 1, written: ['qwen'] });
      await act(async () => fireEvent.click(screen.getByTestId('profile-drawer-my-voice-lib1')));
      expect(await playedNow()).toMatchObject({ voiceUuid: 'lib1' });
      expect(drawer.save().overrideTtsVoices?.qwen).toMatchObject({ name: 'qwen-lib1', libraryUuid: 'lib1' });
    });

    it.each(rows)('is not lost when the engine goes back to Default on a Qwen project, over %s', async (_label, row, before) => {
      const drawer = open(row, undefined, [libraryVoice]);
      act(() => void drawer.store.dispatch(uiSlice.actions.setTtsModelKey('qwen3-tts-0.6b')));
      await keep(drawer, 'qwen-u-new', 'u-new');
      fireEvent.change(screen.getByLabelText('Voice engine for this character'), { target: { value: 'default' } });
      const next = drawer.save();
      expect(next).toMatchObject({ ttsEngine: null, voiceUuid: 'u-new' });
      expect(next.overrideTtsVoices?.qwen).toEqual(kept);
      expect(setVoiceOverride.mock.calls).toEqual([series(row.voiceId!, 'qwen-u-new', before)]);
    });

    it.each(['assign', 'promote'])('Save waits visibly while an %s runs', async (what) => {
      const drawer = open({ ...ordinary, ...slot('u-old') }, undefined, [libraryVoice]);
      let done!: () => void;
      const pending = new Promise<never>((_, no) => (done = () => no(new Error('refused'))));
      (what === 'assign' ? assignLibraryVoice : promoteToLibrary).mockImplementationOnce(() => pending);
      fireEvent.click(
        screen.getByTestId(what === 'assign' ? 'profile-drawer-my-voice-lib1' : 'profile-drawer-save-to-my-voices'),
      );
      const button = screen.getByRole('button', { name: 'Save changes' });
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByRole('status')).toHaveTextContent(/then save/);
      fireEvent.click(button);
      expect(setVoiceOverride).not.toHaveBeenCalled();
      await act(async () => done());
      expect(drawer.save()).toBeDefined();
      expect(setVoiceOverride).toHaveBeenCalledTimes(1);
    });

    /* The server puts the voice in place of the clone in the Keep itself, so Save is an ordinary one. */
    describe('over a clone of her own', () => {
      const cloned: Character = { ...ordinary, ...library('cloned'), voiceStyle: 'old persona' };
      const clone = { ...libraryVoice, provenance: 'cloned' as const };
      const answered = { id: 'halloran', ttsEngine: 'qwen', voiceUuid: 'u-new', voiceStyle: 'old persona', overrideTtsVoices: { qwen: kept } };

      it.each([
        ['with the rows in the answer', [answered], 'qwen', 'qwen'],
        ['without them', undefined, 'qwen', 'qwen'],
        ['without them, on Coqui', undefined, 'coqui', 'qwen'],
        ['without them, on Kokoro', undefined, 'kokoro', 'kokoro'],
      ])('counts at once, and Save writes no more than usual: %s', async (_label, castVoices, engine, after) => {
        const drawer = open({ ...cloned, ttsEngine: engine as Character['ttsEngine'] }, undefined, [clone]);
        if (engine !== 'qwen')
          fireEvent.change(screen.getByLabelText('Voice engine for this character'), { target: { value: 'qwen' } });
        await keep(drawer, 'qwen-u-new', 'u-new', castVoices);
        expect(promoteQwenVoice.mock.calls[0]).toMatchObject(['book-1', 'halloran', { replacesClone: 'lib1' }]);
        expect(inStore(drawer)).toMatchObject({ voiceUuid: 'u-new', ttsEngine: after });
        expect(inStore(drawer).overrideTtsVoices).toEqual({ qwen: kept });
        /* The autosave also brings the new persona. */
        expect(inStore(drawer).voiceStyle).toBe('a calm alto');
        expect(savedCastActions.at(-1)).toBe('cast/updateCharacter');
        expect(screen.queryByTestId('profile-drawer-remove-my-voice')).toBeNull();
        expect(await playedNow()).toEqual({ voiceUuid: 'u-new', qwen: kept });

        const next = drawer.save();
        expect(next).toMatchObject({ voiceUuid: 'u-new', ttsEngine: 'qwen', voiceStyle: 'a calm alto' });
        expect(next.overrideTtsVoices).toEqual({ qwen: kept });
        expect(unassignLibraryVoice).not.toHaveBeenCalled();
        expect(setVoiceOverride.mock.calls).toEqual([series('halloran', 'qwen-u-new', onLib)]);
      });

      /* She was closed while the design ran: the drawer opens on her saved engine. */
      it.each(
        (['coqui', undefined, 'kokoro', 'qwen'] as const).flatMap((engine) =>
          (['coqui', 'kokoro', 'qwen'] as const).flatMap((project) =>
            [undefined, [answered]].map((castVoices) => [engine ?? 'Default', project, castVoices ? 'with' : 'without', engine, castVoices] as const),
          ),
        ),
      )('Save after it keeps her on the engine that Keep left her on: %s in a %s project, %s the rows', async (_e, project, _w, engine, rows) => {
        const drawer = open({ ...cloned, ttsEngine: engine }, undefined, [clone]);
        const key = { coqui: 'coqui-xtts-v2', kokoro: 'kokoro-v1', qwen: 'qwen3-tts-0.6b' } as const;
        act(() => void drawer.store.dispatch(uiSlice.actions.setTtsModelKey(key[project])));
        /* As the server leaves her. */
        const after = engine === 'kokoro' ? 'kokoro' : 'qwen';
        await keep(drawer, 'qwen-u-new', 'u-new', rows?.map((r) => ({ ...r, ttsEngine: after })));
        expect(inStore(drawer)).toMatchObject({ ttsEngine: after, overrideTtsVoices: { qwen: kept } });
        expect(screen.getByLabelText('Voice engine for this character')).toHaveValue(after);
        const next = drawer.save();
        expect(next).toMatchObject({ ttsEngine: after, voiceUuid: 'u-new' });
        expect(next.overrideTtsVoices).toEqual({ qwen: kept });
        expect(setVoiceOverride.mock.calls).toEqual(after === 'qwen' ? [series('halloran', 'qwen-u-new', onLib)] : []);
      });

      it('a slot without a library id is left as it is', async () => {
        const coqui = { name: 'Gracie Wise' };
        const overrideTtsVoices = { qwen: { name: 'qwen-lib1', provenance: 'cloned' as const }, coqui };
        const drawer = open({ ...cloned, overrideTtsVoices }, undefined, [clone]);
        await keep(drawer, 'qwen-u-new', 'u-new');
        expect(inStore(drawer).overrideTtsVoices).toEqual(overrideTtsVoices);
      });

      it('the clone stays when the Keep is refused', async () => {
        const drawer = open(cloned, undefined, [clone]);
        promoteQwenVoice.mockClear();
        promoteQwenVoice.mockRejectedValueOnce(new Error('changed elsewhere'));
        preview(drawer);
        fireEvent.click(await screen.findByTestId('voice-compare-approve'));
        expect(await screen.findByTestId('voice-compare-error')).toHaveTextContent('changed elsewhere');
        await cancelCompare();
        expect(inStore(drawer).overrideTtsVoices).toEqual(cloned.overrideTtsVoices);
        expect(drawer.save().overrideTtsVoices).toEqual(cloned.overrideTtsVoices);
      });

      it('and a failed cast save before it stops the Keep', async () => {
        const drawer = open(cloned, undefined, [clone]);
        promoteQwenVoice.mockClear();
        preview(drawer);
        bookSave.failed = true;
        fireEvent.click(await screen.findByTestId('voice-compare-approve'));
        expect(await screen.findByTestId('voice-compare-error')).toHaveTextContent("wasn't kept");
        bookSave.failed = false;
        expect(promoteQwenVoice).not.toHaveBeenCalled();
      });

      it('another clone given to the row meanwhile stays', async () => {
        const drawer = open(cloned, undefined, [clone]);
        const qwen = { name: 'qwen-lib2', libraryUuid: 'lib2', provenance: 'cloned' as const };
        promoteQwenVoice.mockImplementationOnce(async () => {
          drawer.store.dispatch(castActions.updateCharacter({ ...cloned, overrideTtsVoices: { qwen } }));
          return { voiceId: 'qwen-u-new', url: '/p.mp3', voiceUuid: 'u-new' };
        });
        preview(drawer);
        fireEvent.click(await screen.findByTestId('voice-compare-approve'));
        await waitFor(() => expect(screen.queryByTestId('voice-compare-overlay')).toBeNull());
        expect(inStore(drawer).overrideTtsVoices).toEqual({ qwen });
      });
    });
  });

  it('not linked, the voice id of somebody else, no shared mark', () => {
    const row = { ...wren, ...slot('u-wren') };
    const drawer = open(row);
    expectLinkKept(drawer.save(), row);
    expect(setVoiceOverride.mock.calls).toEqual([
      series('bob', 'qwen-u-wren', { voiceUuid: 'u-wren' }),
    ]);
  });

  it('a voice shared on purpose keeps its mark after a first design', async () => {
    const drawer = open({ ...wren, sharedVoiceId: 'bob' });
    await designWhileOpen(drawer);
    expect(drawer.save().sharedVoiceId).toBe('bob');
    expect(setVoiceOverride.mock.calls).toEqual([series('bob', 'qwen-halloran', null)]);
  });

  it('a voice shared on purpose with a link, saved unchanged, writes nothing', () => {
    const drawer = open({ ...linked, sharedVoiceId: 'bob', ...slot('u-bob') });
    expect(drawer.save().sharedVoiceId).toBe('bob');
    expect(setVoiceOverride).not.toHaveBeenCalled();
  });
});

describe('ProfileDrawer — an edit that does not fit a linked voice keeps the voice (#6391)', () => {
  const maleCard = {
    id: 'v_male',
    character: 'Bob',
    bookTitle: 'One',
    bookId: 'b0',
    attributes: ['Male'],
    gradient: ['#3C194F', '#0F0E0D'],
    usedIn: 1,
    source: 'current',
    ttsVoice: { provider: 'kokoro', name: 'am_adam', description: 'x' },
  } as unknown as Voice;
  const unlinked: Character = {
    ...baseChar,
    id: 'wren',
    name: 'Wren',
    gender: 'female',
    ttsEngine: 'kokoro',
    voiceId: 'v_male',
  };
  const linked: Character = {
    ...unlinked,
    matchedFrom: { bookId: 'b0', characterId: 'bob', bookTitle: 'One', confidence: 1 },
  };
  const kokoro = { kokoro: { name: 'am_adam' } };
  const lentVoice: Character = {
    ...linked,
    overrideTtsVoices: kokoro,
    borrowedVoice: { overrideTtsVoices: kokoro },
  };
  const clone = {
    qwen: { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'cloned' as const },
  };
  const lentClone: Character = {
    ...linked,
    ttsEngine: 'qwen',
    overrideTtsVoices: clone,
    borrowedVoice: { overrideTtsVoices: clone },
  };
  const keeps = 'Saving removes the link. Wren keeps this voice until you choose another.';
  const cloned =
    'Saving removes the link. A cloned voice is not passed on, so Wren will need a new voice.';
  const automatic =
    'Saving removes the link. The automatic voice then follows the new gender and age.';

  const open = (character: Character, onSave = vi.fn(), castRows?: Character[]) => ({
    onSave,
    ...renderDrawer(character, { voice: maleCard, onSave, castRows }),
  });
  const box = () => screen.queryByTestId('voice-identity-mismatch');
  const save = () => fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));

  it.each([
    ['a lent voice', lentVoice, keeps],
    ['a voice of her own', { ...linked, overrideTtsVoices: kokoro }, keeps],
    ['a cloned voice through the link', lentClone, cloned],
    ['a clone of her own', { ...lentClone, borrowedVoice: undefined }, keeps],
    ['no stored voice', linked, automatic],
  ])('says what a save does with %s', (_, character, sentence) => {
    open(character);
    expect(box()).toHaveTextContent(sentence);
  });

  it('counts a borrowed voice id as a link', () => {
    const bob: Character = { ...baseChar, id: 'v_male', name: 'Bob' };
    open({ ...unlinked, overrideTtsVoices: kokoro }, vi.fn(), [bob]);
    expect(box()).toHaveTextContent(keeps);
  });

  it.each([
    ['no link', unlinked],
    ['a marked id of her own and no link', { ...unlinked, ownVoiceId: 'v_male' }],
  ])('shows no box for a character with %s, and keeps her voiceId', (_, character) => {
    const { onSave } = open(character);
    expect(box()).toBeNull();
    save();
    expect((onSave.mock.calls[0][0] as Character).voiceId).toBe('v_male');
    expect(onSave.mock.calls[0][1]).toEqual({ hadConflict: false, voiceStays: false });
  });

  it.each([
    ['a lent voice', lentVoice, true],
    ['a cloned voice', lentClone, false],
    ['no stored voice', linked, false],
  ])('saves a linked character with %s without matchedFrom or voiceId', (_, character, stays) => {
    const { onSave } = open(character);
    save();
    const next = onSave.mock.calls[0][0] as Character;
    expect(next.matchedFrom).toBeUndefined();
    expect(next.voiceId).toBeUndefined();
    expect(onSave.mock.calls[0][1]).toEqual({ hadConflict: true, voiceStays: stays });
  });

  it('after the save the store has the voice of the answer, and the drawer shows it', async () => {
    const store = configureStore({
      reducer: {
        ui: uiSlice.reducer,
        voices: voicesSlice.reducer,
        cast: castSlice.reducer,
        castDesign: castDesignSlice.reducer,
        library: librarySlice.reducer,
        voiceLibrary: voiceLibrarySlice.reducer,
        analysis: analysisSlice.reducer,
        manuscript: manuscriptSlice.reducer,
        loadedBook: loadedBookSlice.reducer,
        notifications: notificationsSlice.reducer,
        account: accountSlice.reducer,
      },
      preloadedState: {
        ui: {
          ...uiSlice.getInitialState(),
          stage: { kind: 'ready', bookId: 'book-1', view: 'cast' } as never,
        },
        loadedBook: loadedPair({ bookId: 'book-1' }),
      },
      middleware: (g) => g({ serializableCheck: false }).concat(persistenceMiddleware),
    });
    store.dispatch(castActions.hydrateCharacters([lentVoice]));
    putBookState.mockResolvedValueOnce({
      revision: {},
      castVoices: [
        {
          id: 'wren',
          voiceId: 'wren',
          ttsEngine: 'kokoro',
          overrideTtsVoices: { kokoro: { name: 'bm_george' } },
        },
      ],
    });
    function Drawer({ onSave }: { onSave: (next: Character) => void }) {
      const row = useAppSelector((s) => s.cast.characters[0]);
      return <ProfileDrawer character={row} voice={undefined} onClose={() => {}} onSave={onSave} onLock={() => {}} />;
    }
    const view = (key: string) => (
      <Provider store={store}>
        <Drawer
          key={key}
          onSave={(next) => store.dispatch(castActions.setCharacters([next]))}
        />
      </Provider>
    );
    const { rerender } = render(view('first'));
    save();
    await act(async () => {
      await store.dispatch(flushBookPersistence('book-1') as never);
    });
    expect(store.getState().cast.characters[0]).toMatchObject({
      voiceId: 'wren',
      overrideTtsVoices: { kokoro: { name: 'bm_george' } },
    });
    /* The drawer opened again, as after a Save. */
    rerender(view('second'));
    expect(screen.getAllByText(/george/i).length).toBeGreaterThan(0);
  });
});

/* Plan 317 -- an Auto in the drawer changes only the character that is open. */
describe('ProfileDrawer — Auto names her own row when her voice id can be somebody else (#6391)', () => {
  const pick: BaseVoice = { engine: 'coqui', name: 'Asya Anara' };
  const catalog: BaseVoice[] = [pick, { engine: 'coqui', name: 'Damien Black' }];
  const slot = (name: string) => ({ coqui: { name } });
  const wren: Character = {
    ...baseChar,
    id: 'wren',
    name: 'Wren',
    ttsEngine: 'coqui',
    voiceId: 'bob',
    overrideTtsVoices: slot('Damien Black'),
  };
  const card = (partial: Partial<Voice>): Voice => ({
    id: 'bob',
    familyKey: 'bob',
    character: 'Bob',
    bookTitle: 'Book One',
    bookId: 'book-0',
    attributes: [],
    gradient: ['#3C194F', '#0F0E0D'],
    usedIn: 2,
    source: 'library',
    ttsVoice: { provider: 'coqui', name: 'Damien Black', description: 'Mid' },
    overrideTtsVoices: slot('Damien Black'),
    ...partial,
  });
  /* Bob holds a voice in an earlier book, and Wren carries his id. */
  const bobCard = card({ voiceOwner: { bookId: 'book-0', characterId: 'bob', character: 'Bob' } });
  /* Old casts: `v_wren` in every book of the series, and no character of that id. */
  const sharedIdCard = card({
    id: 'v_wren',
    familyKey: 'v_wren',
    character: 'Wren',
    voiceOwner: { bookId: 'book-0', characterId: 'wren', character: 'Wren' },
  });
  const linked = { bookId: 'book-0', characterId: 'bob', bookTitle: 'Book One', confidence: 1 };
  const lent = { ttsEngine: 'coqui', overrideTtsVoices: slot('Damien Black'), ownMap: false };

  const byRow: unknown[] = ['wren', null, { scope: 'book', bookId: 'book-1' }];
  const byVoice = (voiceId: string): unknown[] => [
    voiceId,
    null,
    { bookId: 'book-1', characterId: 'wren' },
  ];
  interface State {
    name: string;
    row: Character;
    card?: Voice;
    noBook?: boolean;
    auto: unknown[];
  }
  const onBobsId: State = {
    name: "not linked, on somebody else's voice id",
    row: wren,
    card: bobCard,
    auto: byRow,
  };
  const linkedOwn: State = {
    name: 'linked, with a voice of her own',
    row: { ...wren, matchedFrom: linked, overrideTtsVoices: slot('Asya Anara') },
    card: bobCard,
    auto: byRow,
  };
  const states: State[] = [
    {
      name: 'linked, with a lent voice',
      row: { ...wren, matchedFrom: linked, borrowedVoice: lent as Character['borrowedVoice'] },
      card: bobCard,
      auto: byRow,
    },
    linkedOwn,
    onBobsId,
    {
      name: 'on an id that a sharedVoiceId names',
      row: { ...wren, sharedVoiceId: 'bob' },
      card: bobCard,
      auto: byVoice('bob'),
    },
    {
      name: 'on v_wren, with no character of that id',
      row: { ...wren, voiceId: 'v_wren' },
      card: sharedIdCard,
      auto: byVoice('v_wren'),
    },
    { name: 'with no voiceId', row: { ...wren, voiceId: undefined }, auto: byVoice('wren') },
    {
      name: 'with an own-voice mark that names her own id',
      row: { ...wren, voiceId: 'wren', ownVoiceId: 'wren' },
      auto: byRow,
    },
    {
      name: 'linked, in a drawer with no bookId',
      row: { ...wren, matchedFrom: linked },
      card: bobCard,
      noBook: true,
      auto: ['bob', null],
    },
  ];

  /* A pick names the same row as an Auto does (#6391). */
  const pickArgs = ({ auto: [voiceId, , ...opts] }: State): unknown[] => [voiceId, pick, ...opts];

  const open = (state: State, extra: Parameters<typeof renderDrawer>[1] = {}) => {
    setVoiceOverride.mockClear();
    getVoices.mockClear();
    return renderDrawer(state.row, {
      baseVoices: catalog,
      voices: state.card ? [state.card] : [],
      voice: state.card,
      bookId: state.noBook ? undefined : 'book-1',
      live: true,
      ...extra,
    });
  };
  const trigger = () => screen.findByRole('button', { name: /Model voice override/i });
  const clickAuto = async () => {
    fireEvent.click(await trigger());
    fireEvent.click(screen.getByRole('option', { name: /Auto — currently Coqui/i }));
  };
  const chooseAuto = async () => {
    await clickAuto();
    await waitFor(() => expect(setVoiceOverride).toHaveBeenCalledTimes(1));
    return setVoiceOverride.mock.calls[0] as unknown[];
  };

  it.each(states)('Auto on a character $name', async (state) => {
    open(state);
    expect(await chooseAuto()).toStrictEqual(state.auto);
  });

  it.each(states)('the first request of a pick for a character $name', async (state) => {
    open(state);
    fireEvent.click(await trigger());
    /* Anchored: the Auto row can name the same voice. */
    fireEvent.click(screen.getByRole('option', { name: /^Asya Anara/ }));
    await waitFor(() => expect(setVoiceOverride).toHaveBeenCalledTimes(1));
    expect(setVoiceOverride.mock.calls[0]).toStrictEqual(pickArgs(state));
  });

  /* #6391 — "whole series or only this book". */
  describe('the question for a pick', () => {
    const question = {
      message: 'Choose "whole series" or "only this book".',
      seriesDigest: 'd1',
      seriesBooks: [
        {
          bookId: 'book-0',
          title: 'Book One',
          state: 'differs' as const,
          replaces: null,
          switchEngine: false,
          borrows: false,
        },
      ],
    };
    const answered = {
      castVoices: [
        { id: 'wren', voiceId: 'bob', ttsEngine: 'coqui', overrideTtsVoices: slot('Asya Anara') },
      ],
    } as unknown as SetVoiceOverrideResponse;
    const first = ['wren', pick, { scope: 'book', bookId: 'book-1' }];
    const lentRow = states[0];

    const ask = async (state: State = lentRow) => {
      const utils = open(state);
      setVoiceOverride.mockResolvedValueOnce({ question });
      const before = {
        cast: utils.store.getState().cast.characters,
        voices: utils.store.getState().voices.voices,
        label: (await trigger()).textContent,
      };
      fireEvent.click(await trigger());
      fireEvent.click(screen.getByRole('option', { name: /^Asya Anara/ }));
      const dialog = await screen.findByRole('dialog', { name: 'Use Asya Anara for Wren' });
      return { ...utils, before, dialog };
    };
    const confirm = () => fireEvent.click(screen.getByTestId('pick-question-confirm'));
    const gone = () =>
      waitFor(() => expect(screen.queryByTestId('pick-question-dialog')).toBeNull());

    it('asks with the books, takes the focus and changes nothing', async () => {
      const { store, before, dialog } = await ask();
      expect(dialog).toHaveTextContent('Wren is also in Book One');
      expect(screen.getByTestId('pick-question-dialog')).toHaveFocus();
      expect(store.getState().cast.characters).toEqual(before.cast);
      expect(store.getState().voices.voices).toEqual(before.voices);
      /* No choice yet: the button does nothing. */
      confirm();
      expect(setVoiceOverride.mock.calls).toStrictEqual([first]);
    });

    it.each(['all', 'book'])('"%s" sends the choice and takes the answer', async (series) => {
      const { store } = await ask();
      setVoiceOverride.mockResolvedValueOnce(answered);
      fireEvent.click(screen.getByTestId(`assign-series-${series}`));
      confirm();
      await gone();
      expect(setVoiceOverride.mock.calls).toStrictEqual([
        first,
        ['wren', pick, { scope: 'book', bookId: 'book-1', series, seriesDigest: 'd1' }],
      ]);
      const row = store.getState().cast.characters.find((c) => c.id === 'wren')!;
      expect(row.overrideTtsVoices).toEqual(slot('Asya Anara'));
    });

    it.each([
      ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
      ['Escape', () => fireEvent.keyDown(window, { key: 'Escape' })],
    ])('%s sends nothing more and leaves the store and the picker', async (_, cancel) => {
      const { store, before } = await ask();
      fireEvent.click(screen.getByTestId('assign-series-all'));
      cancel();
      await gone();
      expect(setVoiceOverride.mock.calls).toStrictEqual([first]);
      expect(store.getState().cast.characters).toEqual(before.cast);
      expect(store.getState().voices.voices).toEqual(before.voices);
      expect((await trigger()).textContent).toBe(before.label);
      expect(await trigger()).toHaveFocus();
    });

    it('asks again, with no choice made, when the list changed', async () => {
      await ask();
      setVoiceOverride.mockResolvedValueOnce({
        question: {
          ...question,
          message: 'The books changed.',
          seriesDigest: 'd2',
          listChanged: true,
        },
      });
      fireEvent.click(screen.getByTestId('assign-series-all'));
      confirm();
      expect(await screen.findByText('The books changed.')).toBeTruthy();
      expect(screen.getByTestId('assign-series-all')).not.toBeChecked();
      setVoiceOverride.mockResolvedValueOnce(answered);
      fireEvent.click(screen.getByTestId('assign-series-book'));
      confirm();
      await gone();
      expect(setVoiceOverride.mock.calls[2]).toStrictEqual([
        'wren',
        pick,
        { scope: 'book', bookId: 'book-1', series: 'book', seriesDigest: 'd2' },
      ]);
    });

    it('a refused answer closes the question, says why and changes nothing', async () => {
      const { store, before } = await ask();
      setVoiceOverride.mockRejectedValueOnce(new Error('That book could not be saved.'));
      fireEvent.click(screen.getByTestId('assign-series-all'));
      confirm();
      await gone();
      expect(await screen.findByText(/That book could not be saved\./)).toBeTruthy();
      expect(store.getState().cast.characters).toEqual(before.cast);
      expect(store.getState().voices.voices).toEqual(before.voices);
    });

    it.each([
      ['a pick', () => fireEvent.click(screen.getByRole('option', { name: /^Asya Anara/ }))],
      ['an Auto', () => fireEvent.click(screen.getByRole('option', { name: /Auto — currently/i }))],
    ])('%s for a character with no link is one request and no question', async (_, choose) => {
      open(onBobsId);
      fireEvent.click(await trigger());
      choose();
      await waitFor(() => expect(getVoices).toHaveBeenCalled());
      expect(setVoiceOverride).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('pick-question-dialog')).toBeNull();
    });
  });

  it('loads the voice cards before it decides, when they are not loaded yet', async () => {
    getVoices.mockClear();
    open({ ...onBobsId, card: undefined }, { voices: undefined });
    getVoices.mockResolvedValueOnce({ voices: [bobCard] });
    expect(await chooseAuto()).toStrictEqual(byRow);
    expect(getVoices.mock.calls[0][0]).toMatchObject({ currentBookId: 'book-1' });
  });

  it('sends nothing when the voice cards cannot be loaded', async () => {
    open({ ...onBobsId, card: undefined }, { voices: undefined });
    getVoices.mockRejectedValueOnce(new Error('The voice list could not be read.'));
    await clickAuto();
    expect(await screen.findByText(/The voice list could not be read\./)).toBeTruthy();
    expect(setVoiceOverride).not.toHaveBeenCalled();
  });

  it('after an Auto on a linked character the picker shows the linked voice, from the answer', async () => {
    let answer!: (res: SetVoiceOverrideResponse) => void;
    const { store } = open({ ...linkedOwn, card: { ...bobCard, overrideTtsVoices: slot('Asya Anara') } });
    setVoiceOverride.mockImplementationOnce(
      () => new Promise<SetVoiceOverrideResponse>((resolve) => (answer = resolve)),
    );
    expect(await trigger()).toHaveTextContent(/Asya Anara/);
    await chooseAuto();
    /* The card is shared: it is not changed ahead of the answer. */
    expect(store.getState().voices.voices[0].overrideTtsVoices).toEqual(slot('Asya Anara'));
    getVoices.mockClear();
    await act(async () =>
      answer({
        castVoices: [
          { id: 'wren', voiceId: 'bob', ttsEngine: 'coqui', overrideTtsVoices: slot('Damien Black') },
        ],
        followers: { moved: [{ bookId: 'book-2', characterId: 'wren' }], kept: [], failed: [] },
      } as unknown as SetVoiceOverrideResponse),
    );
    await waitFor(async () => expect(await trigger()).toHaveTextContent(/Damien Black/));
    expect(getVoices).toHaveBeenCalled();
  });
});

describe('ProfileDrawer -- Auto, link and merge ask before a last voice goes (#6391)', () => {
  const QUESTIONS = [
    [{ books: 1 }, 'No other character uses this voice. This changes 1 book. Change it anyway?'],
    [{ books: 3 }, 'No other character uses this voice. This changes 3 books. Change it anyway?'],
    [
      { books: 2, unreadable: true },
      'Castwright could not read every book, so another character may use this voice. This changes 2 books. Change it anyway?',
    ],
  ] as const;
  const card: Voice = {
    id: 'v_brann',
    character: 'Brann',
    bookTitle: 'Book One',
    bookId: 'b1',
    attributes: [],
    gradient: ['#3C194F', '#0F0E0D'],
    usedIn: 1,
    source: 'current',
    ttsVoice: { provider: 'coqui', name: 'Aaron Dreschner', description: 'Mid' },
    overrideTtsVoices: { coqui: { name: 'Asya Anara' } },
  };
  const row: Character = {
    ...baseChar,
    ttsEngine: 'coqui',
    overrideTtsVoices: card.overrideTtsVoices ?? undefined,
  };
  const catalog: BaseVoice[] = [{ engine: 'coqui', name: 'Asya Anara' }];

  async function pickAuto() {
    fireEvent.click(await screen.findByRole('button', { name: /Model voice override/i }));
    fireEvent.click(screen.getByRole('option', { name: /Auto — currently/i }));
  }
  function openDrawer(extra: { bookId?: string; character?: Character } = {}) {
    return renderDrawer(extra.character ?? row, {
      voice: card,
      voices: [card],
      baseVoices: catalog,
      bookId: extra.bookId,
    });
  }
  const slot = (store: ReturnType<typeof openDrawer>['store']) =>
    store.getState().voices.voices.find((v) => v.id === 'v_brann')?.overrideTtsVoices;
  const questions = () => screen.queryAllByRole('dialog', { name: /automatic voice/i });

  beforeEach(() => {
    setVoiceOverride.mockReset();
    setVoiceOverride.mockResolvedValue({});
  });

  it.each(QUESTIONS)('Auto asks with %o, and the yes repeats the request', async (lastVoice, text) => {
    setVoiceOverride.mockResolvedValueOnce({ lastVoice });
    openDrawer();
    await pickAuto();
    const dialog = await screen.findByRole('dialog', { name: /automatic voice/i });
    expect(within(dialog).getByText(text)).toBeInTheDocument();
    expect(questions()).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change voice' }));
    await waitFor(() =>
      expect(setVoiceOverride).toHaveBeenLastCalledWith('v_brann', null, { confirmLastVoice: true }),
    );
    expect(setVoiceOverride).toHaveBeenCalledTimes(2);
    expect(questions()).toHaveLength(0);
  });

  it('cancel sends nothing more and keeps the voice', async () => {
    setVoiceOverride.mockResolvedValueOnce({ lastVoice: { books: 1 } });
    const { store } = openDrawer();
    await pickAuto();
    const dialog = await screen.findByRole('dialog', { name: /automatic voice/i });
    expect(slot(store)).toEqual({ coqui: { name: 'Asya Anara' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(questions()).toHaveLength(0));
    expect(setVoiceOverride).toHaveBeenCalledTimes(1);
    expect(slot(store)).toEqual({ coqui: { name: 'Asya Anara' } });
  });

  it('asks for a linked row of the open book too, and repeats that request', async () => {
    setVoiceOverride.mockResolvedValueOnce({ lastVoice: { books: 3 } });
    openDrawer({
      bookId: 'book-1',
      character: { ...row, matchedFrom: { bookId: 'book-0', characterId: 'brann', confidence: 1 } },
    });
    await pickAuto();
    const dialog = await screen.findByRole('dialog', { name: /automatic voice/i });
    expect(questions()).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change voice' }));
    await waitFor(() => expect(setVoiceOverride).toHaveBeenCalledTimes(2));
    expect(setVoiceOverride).toHaveBeenLastCalledWith(row.id, null, {
      scope: 'book',
      bookId: 'book-1',
      confirmLastVoice: true,
    });
  });
});
