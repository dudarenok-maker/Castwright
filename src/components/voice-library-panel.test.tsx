/* Cast-view interaction regression: clicking a voice card in the Voice
   Library panel must open the profile drawer for the character that uses
   that voice, and clicking the swatch bubble must trigger a voice sample
   for that character. Pre-fix the panel was drag-only. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render as rtlRender, renderHook, fireEvent, screen, within, waitFor, act } from '@testing-library/react';
import type { RenderOptions } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { voiceLibrarySlice, type VoiceLibraryEntry, type VoiceLibraryState } from '../store/voice-library-slice';
import { castSlice, castActions } from '../store/cast-slice';
import { useKeyBinding } from '../lib/keybindings';
import { VoiceCard, VoiceLibraryPanel } from './voice-library-panel';
import type { CastVoice, Character, Voice } from '../lib/types';
import { heldBook } from '../store/loaded-book-slice.test-helpers';

const assignLibraryVoiceMock =
  vi.fn<
    (
      voiceUuid: string,
      args: { bookId: string; characterId: string; modelKey?: string },
    ) => Promise<{
      updated: number;
      written: ('qwen' | 'coqui')[];
      warning?: string;
      castVoices?: CastVoice[];
    }>
  >();
/* assignVoice's thunk re-fetches the library on success — default matches
   every existing test's expectation of an empty catalog; overridden per-test
   (mockResolvedValueOnce) when a test needs the "My voices" group to survive
   past that re-fetch to assert on state settled after the assign. */
const listVoiceLibraryMock = vi.fn(() => Promise.resolve({ voices: [] as VoiceLibraryEntry[] }));

vi.mock('../lib/api', () => ({
  api: {
    assignLibraryVoice: (
      voiceUuid: string,
      args: { bookId: string; characterId: string; modelKey?: string },
    ) => assignLibraryVoiceMock(voiceUuid, args),
    listVoiceLibrary: () => listVoiceLibraryMock(),
  },
}));

/* fs-38 Wave 1, Task 16 — VoiceLibraryPanel now reads `selectMyVoices` off
   redux (the "My voices" group), so every render in this file needs a
   Provider ancestor even when a test isn't exercising that group at all —
   react-redux's hooks throw without one. A local `render` override wraps
   every call site uniformly instead of touching each of this file's ~30
   render()/rerender() call sites individually. Defaults to an EMPTY
   `voiceLibrary` slice so every pre-existing test's DOM (no "My voices"
   group, since `myVoices.length > 0` gates it) is byte-for-byte unchanged;
   pass `myVoices` to seed entries for the new tests further down. */
function makeVoiceLibraryStore(myVoices: VoiceLibraryState['entries'] = []) {
  return configureStore({
    reducer: {
      loadedBook: heldBook('b1'),
      cast: castSlice.reducer,
      voiceLibrary: voiceLibrarySlice.reducer,
    },
    preloadedState: { voiceLibrary: { ...voiceLibrarySlice.getInitialState(), entries: myVoices } },
  });
}

function render(ui: React.ReactElement, options?: RenderOptions & { myVoices?: VoiceLibraryState['entries'] }) {
  const store = makeVoiceLibraryStore(options?.myVoices);
  /* `wrapper` (not manually nesting `ui` inside `<Provider>` here) so RTL
     applies the SAME wrapper on every `rerender()` call too — several tests
     below capture a DOM node before calling `rerender(<VoiceCard .../>)`
     raw (no Provider) and expect updates on that same node; nesting
     manually would change the root element type between renders and force
     a full remount, orphaning that captured reference. */
  return rtlRender(ui, {
    wrapper: ({ children }) => <Provider store={store}>{children}</Provider>,
    ...options,
  });
}

const makeVoice = (id: string, character: string, overrides: Partial<Voice> = {}): Voice => ({
  id,
  character,
  bookTitle: 'the Coalfall Commission',
  bookId: 'bks',
  attributes: ['Warm'],
  gradient: ['#A43C6C', '#3C194F'],
  usedIn: 1,
  source: 'current',
  ttsVoice: { provider: 'coqui', name: 'Claribel Dervla', description: '' },
  ...overrides,
});

const makeCharacter = (
  id: string,
  voiceId: string,
  overrides: Partial<Character> = {},
): Character => ({
  id,
  name: id,
  role: 'role',
  color: id,
  voiceState: 'generated',
  voiceId,
  ...overrides,
});

describe('VoiceLibraryPanel — Cast-view interactions', () => {
  it('opens the profile drawer for the character that uses the clicked voice', () => {
    const onOpenProfile = vi.fn();
    render(
      <VoiceLibraryPanel
        library={[makeVoice('v_marlow', 'Marlow'), makeVoice('v_nim', 'Nim')]}
        characters={[makeCharacter('marlow', 'v_marlow'), makeCharacter('nim', 'v_nim')]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        onOpenProfile={onOpenProfile}
        onPlaySample={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText('Marlow').closest('div.group')!);
    expect(onOpenProfile).toHaveBeenCalledWith('marlow');
  });

  it('plays a voice sample (not opens the drawer) when the swatch bubble is clicked', () => {
    const onOpenProfile = vi.fn();
    const onPlaySample = vi.fn();
    render(
      <VoiceLibraryPanel
        library={[makeVoice('v_marlow', 'Marlow')]}
        characters={[makeCharacter('marlow', 'v_marlow')]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        onOpenProfile={onOpenProfile}
        onPlaySample={onPlaySample}
      />,
    );
    const card = screen.getByText('Marlow').closest('div.group')!;
    fireEvent.click(within(card as HTMLElement).getAllByRole('button')[0]);
    expect(onPlaySample).toHaveBeenCalledTimes(1);
    expect(onPlaySample.mock.calls[0][0].id).toBe('marlow');
    expect(onPlaySample.mock.calls[0][1].id).toBe('v_marlow');
    /* The swatch click must NOT bubble to the card root and double-fire
       onOpenProfile — the panel's user expectation is "bubble plays,
       card opens" as two distinct actions. */
    expect(onOpenProfile).not.toHaveBeenCalled();
  });

  it('stays drag-only for series voices with no character in the current book', () => {
    const onOpenProfile = vi.fn();
    const onPlaySample = vi.fn();
    /* A voice from another book in the series — no character in the
       current book uses it, so the panel should not synthesise a drawer
       or sample target. It's `inCurrentSeries` so the panel defaults to the
       "Series" tab and the card is visible without switching tabs. */
    render(
      <VoiceLibraryPanel
        library={[
          makeVoice('v_series', 'Other-book speaker', {
            source: 'library',
            inCurrentSeries: true,
            bookTitle: 'Earlier Book',
            bookId: 'eb',
          }),
        ]}
        characters={[]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        onOpenProfile={onOpenProfile}
        onPlaySample={onPlaySample}
      />,
    );
    const card = screen.getByText('Other-book speaker').closest('div.group')!;
    expect(card.getAttribute('role')).toBeNull();
    fireEvent.click(card);
    expect(onOpenProfile).not.toHaveBeenCalled();
  });

  it('matches voices to characters by character.id when voiceId is unset (fresh-analysis regression)', () => {
    /* Real bug: the analyzer never emits voiceId on a character, and the
       server derives Voice.id from `character.voiceId ?? character.id`. So
       for a freshly-analysed book Voice.id === character.id, and a
       voiceId-only match always misses — leaving every panel card inert.
       Pin the fallback so the regression can't reappear silently. */
    const onOpenProfile = vi.fn();
    const onPlaySample = vi.fn();
    render(
      <VoiceLibraryPanel
        library={[makeVoice('marlow', 'Marlow')]} /* Voice.id mirrors character.id */
        characters={[makeCharacter('marlow', '')]} /* character has no voiceId */
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        onOpenProfile={onOpenProfile}
        onPlaySample={onPlaySample}
      />,
    );
    const card = screen.getByText('Marlow').closest('div.group')!;
    fireEvent.click(card);
    expect(onOpenProfile).toHaveBeenCalledWith('marlow');
    fireEvent.click(within(card as HTMLElement).getAllByRole('button')[0]);
    expect(onPlaySample.mock.calls[0][0].id).toBe('marlow');
  });

  it('prefers an explicit voiceId match over the character.id fallback', () => {
    /* Two characters: one whose id collides with another character's
       voiceId. The explicit voiceId mapping must win — otherwise reused
       library voices would open the wrong drawer. */
    const onOpenProfile = vi.fn();
    render(
      <VoiceLibraryPanel
        library={[makeVoice('v_shared', 'Shared voice')]}
        characters={[
          /* explicit voiceId match, with the link of a reuse: without one the row only borrowed the id (#6243) */
          {
            ...makeCharacter('different-char', 'v_shared'),
            matchedFrom: { bookId: 'book-0', characterId: 'x', bookTitle: 'Book 0', confidence: 1 },
          },
          makeCharacter('v_shared', '') /* id collides with the voice id */,
        ]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        onOpenProfile={onOpenProfile}
        onPlaySample={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText('Shared voice').closest('div.group')!);
    expect(onOpenProfile).toHaveBeenCalledWith('different-char');
  });

  it('falls back to drag-only behaviour when no callbacks are supplied (Library view path)', () => {
    /* The Voices/Library view reuses VoiceCard without the Cast-view
       handlers. Without callbacks, the name must not be a button —
       otherwise screen readers announce a non-interactive affordance. */
    render(
      <VoiceLibraryPanel
        library={[makeVoice('v_marlow', 'Marlow')]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
      />,
    );
    expect(screen.getByText('Marlow')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Marlow' })).toBeNull();
  });

  it('fires onSelect(voice) when the card is clicked even without a matching character (Voices view path)', async () => {
    /* The global Voices page renders VoiceCards without the
       character/onOpenProfile pair — the click handler instead navigates
       to the voice's source book. The `onSelect` prop unlocks that path:
       any voice card becomes interactive (its name is a button)
       and fires the callback with the clicked voice. */
    const onSelect = vi.fn();
    const voice = makeVoice('v_marlow', 'Marlow');
    render(
      <VoiceCard
        voice={voice}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        onSelect={onSelect}
      />,
    );
    const card = screen.getByText('Marlow').closest('div.group')!;
    expect(card).not.toBeNull();
    fireEvent.click(card);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][0].id).toBe('v_marlow');
    /* Keyboard activation must also work — Enter/Space on the name button
       fire the same action. */
    screen.getByRole('button', { name: 'Marlow' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledTimes(2);
    await userEvent.keyboard(' ');
    expect(onSelect).toHaveBeenCalledTimes(3);
  });

  it('labels the prebuilt-voice sub-line "Voice ·" (fe-44 TTS→Voice rename)', () => {
    /* The sub-line that names the underlying prebuilt speaker reads
       "Voice · <name>" — the old "TTS ·" jargon is gone everywhere a user
       can see it. */
    const voice = makeVoice('v_marlow', 'Marlow'); // fixture ttsVoice.name = 'Claribel Dervla'
    render(<VoiceCard voice={voice} draggingVoiceId={null} setDraggingVoiceId={vi.fn()} />);
    expect(screen.getByText(/Voice · Claribel Dervla/)).toBeInTheDocument();
    expect(screen.queryByText(/TTS · Claribel Dervla/)).toBeNull();
  });

  it('renders the multi-select checkbox only when both `selected` and `onToggleSelect` are passed (plan 22a)', () => {
    /* With only the legacy props the card MUST stay drag-only with no
       checkbox surface — otherwise the Cast-view drawer would show a stray
       selection control. The "selectable" mode requires both `selected` AND
       `onToggleSelect`; either alone keeps the legacy DOM. */
    const voice = makeVoice('v_marlow', 'Marlow');
    const { rerender } = render(
      <VoiceCard voice={voice} draggingVoiceId={null} setDraggingVoiceId={vi.fn()} />,
    );
    expect(screen.queryByLabelText(/Select voice for compare|Deselect voice/)).toBeNull();

    /* Only `selected` set — still no checkbox. */
    rerender(
      <VoiceCard
        voice={voice}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        selected={false}
      />,
    );
    expect(screen.queryByLabelText(/Select voice for compare|Deselect voice/)).toBeNull();

    /* Both set — checkbox appears. */
    rerender(
      <VoiceCard
        voice={voice}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        selected={false}
        onToggleSelect={vi.fn()}
      />,
    );
    expect(screen.getByLabelText('Select voice for compare')).toBeInTheDocument();
  });

  it('fires onToggleSelect — not onSelect — when the checkbox is clicked (plan 22a)', () => {
    /* The checkbox sits on a parallel hit zone to the card body. Clicking
       it must toggle selection AND `e.stopPropagation()` so the card-body
       `onSelect` (the profile/navigation handler) never fires. */
    const onToggleSelect = vi.fn();
    const onSelect = vi.fn();
    const voice = makeVoice('v_marlow', 'Marlow');
    render(
      <VoiceCard
        voice={voice}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        selected={false}
        onToggleSelect={onToggleSelect}
        onSelect={onSelect}
      />,
    );
    fireEvent.click(screen.getByLabelText('Select voice for compare'));
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
    expect(onToggleSelect.mock.calls[0][0].id).toBe('v_marlow');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('paints the card with bg-peach tint when selected (plan 22a — mirrors cast.tsx:~199)', () => {
    const voice = makeVoice('v_marlow', 'Marlow');
    const { rerender } = render(
      <VoiceCard
        voice={voice}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        selected={false}
        onToggleSelect={vi.fn()}
      />,
    );
    const card = screen.getByText('Marlow').closest('div.group')!;
    expect(card.className).not.toMatch(/bg-peach/);
    rerender(
      <VoiceCard
        voice={voice}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        selected={true}
        onToggleSelect={vi.fn()}
      />,
    );
    /* The peach tint variant is `bg-peach/4` — same DOM rule as
       cast.tsx for the selected-row highlight. */
    expect(card.className).toMatch(/bg-peach/);
  });

  it('wraps the voice list in the inset-scrollbar utility so the thumb clears the card corners', () => {
    /* The panel's outer is `rounded-3xl overflow-hidden`. The scrollable
       inner sits flush with the card's bottom rounded corner, so without
       `scrollbar-thin` the system scrollbar bleeds past the curve. */
    render(
      <VoiceLibraryPanel
        library={[makeVoice('v_marlow', 'Marlow')]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
      />,
    );
    const scroller = screen.getByTestId('voice-library-scroll');
    expect(scroller.className).toMatch(/overflow-y-auto/);
    expect(scroller.className).toMatch(/scrollbar-thin/);
  });

  it('renders no drag icon when onTapAssign is omitted (Voices page path)', () => {
    render(
      <VoiceLibraryPanel
        library={[makeVoice('v_marlow', 'Marlow')]}
        characters={[makeCharacter('marlow', 'v_marlow')]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        onOpenProfile={vi.fn()}
        onPlaySample={vi.fn()}
      />,
    );
    expect(document.querySelector('span.group-hover\\:text-ink\\/60')).toBeNull();
    expect(document.querySelector('span.hidden.md\\:inline')).toBeNull();
    expect(screen.queryByRole('button', { name: /assign marlow/i })).toBeNull();
  });

  it('keeps the card draggable with grab cursors by default (Cast drop-target path)', () => {
    render(
      <VoiceCard voice={makeVoice('v_marlow', 'Marlow')} draggingVoiceId={null} setDraggingVoiceId={vi.fn()} />,
    );
    const card = screen.getByText('Marlow').closest('div[draggable]')!;
    expect(card.getAttribute('draggable')).toBe('true');
    expect(card.className).toMatch(/cursor-grab/);
  });

  it('is not draggable and shows no grab cursor when draggable={false}', () => {
    const setDraggingVoiceId = vi.fn();
    render(
      <VoiceCard
        voice={makeVoice('v_marlow', 'Marlow')}
        draggingVoiceId={null}
        setDraggingVoiceId={setDraggingVoiceId}
        draggable={false}
      />,
    );
    const card = screen.getByText('Marlow').closest('div[draggable]')!;
    expect(card.getAttribute('draggable')).toBe('false');
    expect(card.className).not.toMatch(/cursor-grab/);
    fireEvent.dragStart(card, { dataTransfer: { effectAllowed: 'copy', setData: () => {} } });
    expect(setDraggingVoiceId).not.toHaveBeenCalled();
  });

  it('shows the Assign button and still no drag icon when onTapAssign is set', () => {
    render(
      <VoiceLibraryPanel
        library={[makeVoice('v_marlow', 'Marlow')]}
        characters={[makeCharacter('marlow', 'v_marlow')]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        onOpenProfile={vi.fn()}
        onPlaySample={vi.fn()}
        onTapAssign={vi.fn()}
      />,
    );
    expect(screen.getAllByRole('button', { name: /assign/i }).length).toBeGreaterThan(0);
    expect(document.querySelector('span.group-hover\\:text-ink\\/60')).toBeNull();
    expect(document.querySelector('span.hidden.md\\:inline')).toBeNull();
  });
});

describe('VoiceCard — familyKey identity (cross-book id collision)', () => {
  /* Regression: two unrelated books' voiceId-less characters (narrator,
     unknown-male, unknown-female) can share a bare Voice.id in the "All"
     tab's flat, all-books array. Drag/assign identity must key on
     familyKey (falling back to id) so highlighting one card can never
     cross-highlight an unrelated book's same-id card. */

  it('reports familyKey (not the bare id) to setDraggingVoiceId on drag start', () => {
    const setDraggingVoiceId = vi.fn();
    const voice = makeVoice('narrator', 'Narrator', { familyKey: 'book-a::narrator' });
    render(
      <VoiceCard voice={voice} draggingVoiceId={null} setDraggingVoiceId={setDraggingVoiceId} />,
    );
    const card = screen.getByText('Narrator').closest('div[draggable]')!;
    fireEvent.dragStart(card, { dataTransfer: { effectAllowed: 'copy', setData: () => {} } });
    expect(setDraggingVoiceId).toHaveBeenCalledWith('book-a::narrator');
  });

  it('only highlights the card whose familyKey matches draggingVoiceId, not a same-bare-id sibling', () => {
    const ownVoice = makeVoice('narrator', 'Narrator', {
      familyKey: 'book-a::narrator',
      bookId: 'book-a',
    });
    const foreignVoice = makeVoice('narrator', 'Narrator', {
      familyKey: 'book-b::narrator',
      bookId: 'book-b',
      source: 'library',
    });
    render(
      <VoiceLibraryPanel
        library={[foreignVoice, ownVoice]}
        draggingVoiceId="book-a::narrator"
        setDraggingVoiceId={vi.fn()}
      />,
    );
    /* The default tab is "This book" (current-only) — switch to "All" so
       both the own AND the foreign same-bare-id card render together. */
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    const cards = screen.getAllByText('Narrator').map((el) => el.closest('div[draggable]')!);
    expect(cards).toHaveLength(2);
    const draggingCards = cards.filter((c) => c.className.includes('opacity-40'));
    expect(draggingCards).toHaveLength(1);
  });

  it('only highlights the card whose familyKey matches assigningVoiceId, not a same-bare-id sibling', () => {
    const ownVoice = makeVoice('narrator', 'Narrator', {
      familyKey: 'book-a::narrator',
      bookId: 'book-a',
    });
    const foreignVoice = makeVoice('narrator', 'Narrator', {
      familyKey: 'book-b::narrator',
      bookId: 'book-b',
      source: 'library',
    });
    render(
      <VoiceLibraryPanel
        library={[foreignVoice, ownVoice]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        onTapAssign={vi.fn()}
        assigningVoiceId="book-a::narrator"
      />,
    );
    /* The default tab is "This book" (current-only) — switch to "All" so
       both the own AND the foreign same-bare-id card render together. */
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    /* Only the matching card's Assign pill reads "Cancel" (the active
       assigning-target state); the foreign same-id card must still read
       "Assign". */
    expect(screen.getAllByRole('button', { name: /^Cancel /i })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /^Assign /i })).toHaveLength(1);
  });
});

describe('VoiceLibraryPanel — search', () => {
  const lib: Voice[] = [
    makeVoice('v_marlow', 'Marlow Halden', { bookTitle: 'The Hollow Tide' }),
    makeVoice('v_oduvan', 'Oduvan', { bookTitle: 'The Hollow Tide' }),
    makeVoice('v_nim', 'Nim', { bookTitle: 'Flashback' }),
  ];

  it('filters cards by character name as the user types', () => {
    render(
      <VoiceLibraryPanel library={lib} draggingVoiceId={null} setDraggingVoiceId={vi.fn()} />,
    );
    expect(screen.getByText('Marlow Halden')).toBeInTheDocument();
    expect(screen.getByText('Oduvan')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('Search voices'), {
      target: { value: 'marlow' },
    });
    expect(screen.getByText('Marlow Halden')).toBeInTheDocument();
    expect(screen.queryByText('Oduvan')).toBeNull();
    expect(screen.queryByText('Nim')).toBeNull();
  });

  it('also matches on book title', () => {
    render(
      <VoiceLibraryPanel library={lib} draggingVoiceId={null} setDraggingVoiceId={vi.fn()} />,
    );
    fireEvent.change(screen.getByPlaceholderText('Search voices'), {
      target: { value: 'flashback' },
    });
    expect(screen.getByText('Nim')).toBeInTheDocument();
    expect(screen.queryByText('Marlow Halden')).toBeNull();
  });

  it('applies the tab filter before the query (tab wins first)', () => {
    /* Marlow is "current", Ro is a "library"/series voice. On the Series tab
       only Ro is eligible, so searching "marlow" finds nothing even though
       the name matches — the tab filter runs before the query. */
    const mixed: Voice[] = [
      makeVoice('v_marlow', 'Marlow Halden', { source: 'current' }),
      makeVoice('v_nim', 'Nim', {
        source: 'library',
        inCurrentSeries: true,
        bookTitle: 'Flashback',
        bookId: 'fb',
      }),
    ];
    render(
      <VoiceLibraryPanel library={mixed} draggingVoiceId={null} setDraggingVoiceId={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Series' }));
    expect(screen.getByText('Nim')).toBeInTheDocument();
    expect(screen.queryByText('Marlow Halden')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('Search voices'), {
      target: { value: 'marlow' },
    });
    expect(screen.getByText(/No voices match/)).toBeInTheDocument();
    expect(screen.queryByText('Marlow Halden')).toBeNull();
  });

  it('restores the full tab-filtered list when the query is cleared', () => {
    render(
      <VoiceLibraryPanel library={lib} draggingVoiceId={null} setDraggingVoiceId={vi.fn()} />,
    );
    const input = screen.getByPlaceholderText('Search voices');
    fireEvent.change(input, { target: { value: 'marlow' } });
    expect(screen.queryByText('Oduvan')).toBeNull();
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByText('Marlow Halden')).toBeInTheDocument();
    expect(screen.getByText('Oduvan')).toBeInTheDocument();
    expect(screen.getByText('Nim')).toBeInTheDocument();
  });

  it('shows an empty-state line when no voice matches the query', () => {
    render(
      <VoiceLibraryPanel library={lib} draggingVoiceId={null} setDraggingVoiceId={vi.fn()} />,
    );
    fireEvent.change(screen.getByPlaceholderText('Search voices'), {
      target: { value: 'zzzznope' },
    });
    expect(screen.getByText(/No voices match/)).toBeInTheDocument();
    expect(screen.queryByText('Marlow Halden')).toBeNull();
  });
});

describe('VoiceLibraryPanel — Series tab scoping & default tab', () => {
  /* The cast view's "Series" tab must scope to the open book's series
     (`source === 'library' && inCurrentSeries`), not every other book in the
     workspace. The default tab is context-aware: a series book opens on
     "Series", a standalone opens on "This book". */
  const thisBook = makeVoice('v_self', 'Captain Halloran', { source: 'current' });
  const sibling = makeVoice('v_sib', 'Series Sibling', {
    source: 'library',
    inCurrentSeries: true,
    bookTitle: 'Solway Bay',
    bookId: 'sb',
  });
  const otherSeries = makeVoice('v_other', 'Unrelated Voice', {
    source: 'library',
    bookTitle: 'Some Other Book',
    bookId: 'xx',
  });

  it('hides the Series tab and defaults to "This book" for a standalone (no series voices)', () => {
    render(
      <VoiceLibraryPanel
        library={[thisBook, otherSeries]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
      />,
    );
    /* No series voices → no Series tab. */
    expect(screen.queryByRole('button', { name: 'Series' })).toBeNull();
    /* Defaults to "This book": shows the current-book voice, hides the
       unrelated workspace voice (which only lives under "All"). */
    expect(screen.getByText('Captain Halloran')).toBeInTheDocument();
    expect(screen.queryByText('Unrelated Voice')).toBeNull();
    /* The "All" tab still surfaces every workspace voice. */
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(screen.getByText('Unrelated Voice')).toBeInTheDocument();
  });

  it('shows the Series tab and defaults to it for a series book', () => {
    render(
      <VoiceLibraryPanel
        library={[thisBook, sibling, otherSeries]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Series' })).toBeInTheDocument();
    /* Defaults to "Series": shows only the in-series sibling, not the
       current-book voice nor the unrelated-series voice. */
    expect(screen.getByText('Series Sibling')).toBeInTheDocument();
    expect(screen.queryByText('Captain Halloran')).toBeNull();
    expect(screen.queryByText('Unrelated Voice')).toBeNull();
  });

  it('keeps an out-of-series library voice off the Series tab', () => {
    render(
      <VoiceLibraryPanel
        library={[thisBook, sibling, otherSeries]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
      />,
    );
    /* Already on Series by default — the unrelated workspace voice must not
       appear even though it's a `source: 'library'` voice. */
    expect(screen.queryByText('Unrelated Voice')).toBeNull();
    /* It IS reachable from the "All" tab. */
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(screen.getByText('Unrelated Voice')).toBeInTheDocument();
  });

  it('respects a manual tab pick even after the auto-default would change', () => {
    /* User clicks "This book" on a series book; the panel must not yank them
       back to "Series". */
    render(
      <VoiceLibraryPanel
        library={[thisBook, sibling]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'This book' }));
    expect(screen.getByText('Captain Halloran')).toBeInTheDocument();
    expect(screen.queryByText('Series Sibling')).toBeNull();
  });
});

describe('VoiceLibraryPanel — language filter (fs-41/fs-50 seam 4a)', () => {
  /* Shared noop props: the minimal set required by VoiceLibraryPanel beyond
     library + bookLanguage. */
  const noopProps = {
    draggingVoiceId: null as string | null,
    setDraggingVoiceId: vi.fn(),
  };

  it('hides language-ineligible voices in a non-English book, with a show-all toggle', async () => {
    const library: Voice[] = [
      makeVoice('v_ivan', 'Ivan', { languageCode: 'ru' }),        // eligible
      makeVoice('v_john', 'John', { languageCode: 'en' }),        // ineligible (English-designed)
      makeVoice('v_preset', 'Preset', { languageCode: undefined }),// ineligible (preset → English)
    ];
    render(<VoiceLibraryPanel library={library} bookLanguage="ru" {...noopProps} />);
    expect(screen.getByText('Ivan')).toBeInTheDocument();
    expect(screen.queryByText('John')).not.toBeInTheDocument();
    expect(screen.getByText(/2 hidden/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /show all/i }));
    expect(screen.getByText('John')).toBeInTheDocument();
    expect(screen.queryByText(/hidden/i)).not.toBeInTheDocument();
  });

  it('does not filter in an English book', () => {
    const library: Voice[] = [
      makeVoice('v_john', 'John', { languageCode: 'en' }),
      makeVoice('v_preset', 'Preset', { languageCode: undefined }),
    ];
    render(<VoiceLibraryPanel library={library} bookLanguage="en" {...noopProps} />);
    expect(screen.getByText('John')).toBeInTheDocument();
    expect(screen.queryByText(/hidden/i)).not.toBeInTheDocument();
  });
});

describe('VoiceLibraryPanel — "My voices" group (fs-38 Wave 1, Task 16)', () => {
  const noopProps = {
    library: [] as Voice[],
    draggingVoiceId: null as string | null,
    setDraggingVoiceId: vi.fn(),
  };
  const marlow: Character = {
    id: 'marlow',
    name: 'Marlow',
    role: 'role',
    color: 'marlow',
    voiceState: 'generated',
  };
  const entry: VoiceLibraryEntry = {
    voiceUuid: 'lib1',
    name: 'Captain Halloran',
    provenance: 'designed',
    tags: [],
    pinned: false,
    engines: { qwen: { status: 'ready' } },
    createdAt: '2026-06-01T09:00:00.000Z',
    updatedAt: '2026-06-01T09:00:00.000Z',
  };

  beforeEach(() => {
    assignLibraryVoiceMock.mockReset();
    listVoiceLibraryMock.mockReset();
    listVoiceLibraryMock.mockResolvedValue({ voices: [] });
  });

  it('renders nothing when the library is empty', () => {
    render(<VoiceLibraryPanel {...noopProps} bookId="b1" characters={[marlow]} />);
    expect(screen.queryByTestId('voice-library-my-voices-group')).toBeNull();
  });

  it('renders nothing without both bookId and characters, even with entries', () => {
    render(<VoiceLibraryPanel {...noopProps} />, { myVoices: [entry] });
    expect(screen.queryByTestId('voice-library-my-voices-group')).toBeNull();
  });

  it('renders a "My voices" group card when entries + bookId + characters are all present', () => {
    render(<VoiceLibraryPanel {...noopProps} bookId="b1" characters={[marlow]} />, {
      myVoices: [entry],
    });
    const group = screen.getByTestId('voice-library-my-voices-group');
    expect(within(group).getByText('Captain Halloran')).toBeInTheDocument();
  });

  it('tapping Assign then a character dispatches assignVoice(uuid, {bookId, characterId, modelKey}) — modelKey falls back to the session default for an unengined character', async () => {
    assignLibraryVoiceMock.mockResolvedValue({ updated: 1, written: ['qwen'] });
    render(
      <VoiceLibraryPanel
        {...noopProps}
        bookId="b1"
        characters={[marlow]}
        ttsModelKey="kokoro-v1"
      />,
      { myVoices: [entry] },
    );
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-marlow'));
    /* marlow has no persisted `ttsEngine` — engineChoice resolves to
       'default', so modelKeyForEngineChoice falls back to the session key. */
    await waitFor(() =>
      expect(assignLibraryVoiceMock).toHaveBeenCalledWith('lib1', {
        bookId: 'b1',
        characterId: 'marlow',
        modelKey: 'kokoro-v1',
      }),
    );
    /* The inline picker closes after a completed assign. */
    expect(screen.queryByTestId('my-voices-panel-assign-target-lib1-marlow')).toBeNull();
  });

  it('omits modelKey when the caller has no session ttsModelKey context (pre-fix behaviour preserved)', async () => {
    assignLibraryVoiceMock.mockResolvedValue({ updated: 1, written: ['qwen'] });
    render(<VoiceLibraryPanel {...noopProps} bookId="b1" characters={[marlow]} />, {
      myVoices: [entry],
    });
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-marlow'));
    await waitFor(() =>
      expect(assignLibraryVoiceMock).toHaveBeenCalledWith('lib1', {
        bookId: 'b1',
        characterId: 'marlow',
      }),
    );
  });

  /* Fix wave 3 (T6b re-review) — the previously-false-409/false-200 case:
     a character with NO persisted `ttsEngine` override resolves to the
     SESSION default engine at render time (mirrors `c.ttsEngine ?? ttsEngine`
     elsewhere in cast.tsx/profile-drawer.tsx). Before this fix wave, this
     call site sent no `modelKey` at all, so the server's cloned-voice guard
     fell back to checking the PERSISTED account default instead — wrong
     whenever the session default (here, Qwen) and the account default
     disagree. Now the session's actual Qwen key is threaded through. */
  it('sends the session Qwen model key for an unengined character on a Qwen session default — the false-409/false-200 fix', async () => {
    assignLibraryVoiceMock.mockResolvedValue({ updated: 1, written: ['qwen'] });
    render(
      <VoiceLibraryPanel
        {...noopProps}
        bookId="b1"
        characters={[marlow]}
        ttsModelKey="qwen3-tts-0.6b"
      />,
      { myVoices: [entry] },
    );
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-marlow'));
    await waitFor(() =>
      expect(assignLibraryVoiceMock).toHaveBeenCalledWith('lib1', {
        bookId: 'b1',
        characterId: 'marlow',
        modelKey: 'qwen3-tts-0.6b',
      }),
    );
  });

  it('sends the character\'s own pinned 1.7B tier for a character already persisted onto Qwen, even when the session default is a different engine', async () => {
    assignLibraryVoiceMock.mockResolvedValue({ updated: 1, written: ['qwen'] });
    const qwenChar: Character = {
      ...marlow,
      id: 'halloran',
      ttsEngine: 'qwen',
      ttsModelKey: 'qwen3-tts-1.7b',
    };
    render(
      <VoiceLibraryPanel
        {...noopProps}
        bookId="b1"
        characters={[qwenChar]}
        ttsModelKey="kokoro-v1"
      />,
      { myVoices: [entry] },
    );
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-halloran'));
    await waitFor(() =>
      expect(assignLibraryVoiceMock).toHaveBeenCalledWith('lib1', {
        bookId: 'b1',
        characterId: 'halloran',
        modelKey: 'qwen3-tts-1.7b',
      }),
    );
  });

  it('judges a row by its own engine, not a linked book\'s, and takes the rows from the answer (#6259)', async () => {
    const lent = { ttsEngine: 'qwen' as const, overrideTtsVoices: { qwen: { name: 'qwen-src' } } };
    const linked: Character = { ...marlow, ...lent, borrowedVoice: lent };
    const own = {
      id: 'marlow',
      overrideTtsVoices: { qwen: { name: 'qwen-lib1', libraryUuid: 'lib1', provenance: 'designed' as const } },
    };
    assignLibraryVoiceMock.mockResolvedValue({ updated: 1, written: ['qwen'], castVoices: [own] });
    const store = makeVoiceLibraryStore([entry]);
    store.dispatch(castActions.setCharacters([linked]));
    rtlRender(
      <Provider store={store}>
        <VoiceLibraryPanel {...noopProps} bookId="b1" characters={[linked]} ttsModelKey="kokoro-v1" />
      </Provider>,
    );
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-marlow'));
    await waitFor(() =>
      expect(assignLibraryVoiceMock).toHaveBeenCalledWith('lib1', {
        bookId: 'b1',
        characterId: 'marlow',
        modelKey: 'kokoro-v1',
      }),
    );
    await waitFor(() => expect(store.getState().cast.characters[0]).toEqual({ ...marlow, ...own }));
  });

  it.each([
    ['with the rows in the answer', [{ id: 'marlow', voiceUuid: 'u-new' }]],
    ['with none', undefined],
  ])('an assign removes the shared-voice mark, %s (#6283)', async (_what, castVoices) => {
    assignLibraryVoiceMock.mockResolvedValue({ updated: 1, written: ['qwen'], castVoices });
    const marked: Character = { ...marlow, voiceId: 'v', sharedVoiceId: 'v' };
    const store = makeVoiceLibraryStore([entry]);
    store.dispatch(castActions.setCharacters([marked]));
    rtlRender(
      <Provider store={store}>
        <VoiceLibraryPanel {...noopProps} bookId="b1" characters={[marked]} />
      </Provider>,
    );
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-marlow'));
    await waitFor(() =>
      expect(store.getState().cast.characters[0].overrideTtsVoices?.qwen?.name ?? store.getState().cast.characters[0].voiceUuid).toBeTruthy(),
    );
    expect(store.getState().cast.characters[0].sharedVoiceId).toBeUndefined();
  });

  /* #1896 — the panel's assign dispatch was fire-and-forget: a server
     rejection (revoked / not-ready / wrong-engine 409) vanished silently,
     with nothing telling the user their assign didn't happen. Mirrors
     profile-drawer.test.tsx's equivalent rejection test — asserts the
     rejecting path actually SETS the user-visible message (not merely
     that no exception escapes, the classic placebo shape on this branch). */
  it.each([
    ['yes', 'Change voice', 2],
    ['cancel', 'Cancel', 1],
  ])('asks before an assign takes a last voice (%s)', async (_label, button, sent) => {
    assignLibraryVoiceMock.mockResolvedValue({ updated: 1, written: ['qwen'] });
    assignLibraryVoiceMock.mockRejectedValueOnce(
      Object.assign(new Error('last voice'), { code: 'last_voice', books: 1 }),
    );
    render(<VoiceLibraryPanel {...noopProps} bookId="b1" characters={[marlow]} />, {
      myVoices: [entry],
    });
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-marlow'));
    const dialog = await screen.findByRole('dialog', { name: 'Use Captain Halloran?' });
    expect(dialog).toHaveTextContent(
      'No other character uses this voice. This changes 1 book. Change it anyway?',
    );
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: button }));
    });
    expect(screen.queryByRole('dialog', { name: /^Use / })).toBeNull();
    expect(assignLibraryVoiceMock).toHaveBeenCalledTimes(sent);
    if (sent === 2)
      expect(assignLibraryVoiceMock.mock.calls[1][1]).toMatchObject({ confirmLastVoice: true });
  });

  it('surfaces the server error inline when assignLibraryVoice rejects', async () => {
    /* #1933 retired the old Qwen-only "Cloned voice is not ready to assign
       yet." string outright — this test only exercises the panel's generic
       rejection-surfacing plumbing (any `Error.message` the API layer
       throws must render inline), so the exact wording is not load-bearing,
       but it should still be one the current rule can actually produce,
       not a retired one. This is `_mockBlockMessage`'s real 'no-clip' shape
       for this fixture's name. */
    assignLibraryVoiceMock.mockRejectedValueOnce(
      new Error(
        '"Captain Halloran" has no retained reference clip and its Qwen voice is not ready, so there is nothing to derive it from. Re-clone the voice before assigning it to this character.',
      ),
    );
    render(<VoiceLibraryPanel {...noopProps} bookId="b1" characters={[marlow]} />, {
      myVoices: [entry],
    });
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-marlow'));

    expect(
      await screen.findByTestId('voice-library-my-voices-error'),
    ).toHaveTextContent(
      '"Captain Halloran" has no retained reference clip and its Qwen voice is not ready, so there is nothing to derive it from. Re-clone the voice before assigning it to this character.',
    );
  });

  /* GATE 2 C-2 — the drawer's [F1] fix (profile-drawer.test.tsx "does NOT
     write the coqui slot when the assign response says only qwen was
     written") solves exactly this for the drawer; the panel's own
     "My voices" assign path had no equivalent. A designed entry with no
     retained reference clip, assigned to a coqui-routed character, returns
     200 with `written: ['qwen']` — a partial success indistinguishable from
     a full one unless the caller reconciles against `written` rather than
     the engine it asked for. */
  it('[C-2] reconciles against `written` and surfaces a notice — does not silently succeed — when a coqui-routed character declines the entry', async () => {
    assignLibraryVoiceMock.mockResolvedValue({ updated: 1, written: ['qwen'] });
    /* The assign thunk re-fetches the library on success — keep the entry in
       that response so the "My voices" group (and the amber note inside
       it) is still mounted once the assign settles; the red error slot must
       stay absent. */
    listVoiceLibraryMock.mockResolvedValue({ voices: [entry] });
    const coquiChar: Character = { ...marlow, id: 'coqui-char', ttsEngine: 'coqui' };
    const store = configureStore({
      reducer: { loadedBook: heldBook('b1'), voiceLibrary: voiceLibrarySlice.reducer, cast: castSlice.reducer },
      preloadedState: {
        voiceLibrary: { ...voiceLibrarySlice.getInitialState(), entries: [entry] },
      },
    });
    store.dispatch(castActions.setCharacters([coquiChar]));
    rtlRender(
      <VoiceLibraryPanel
        {...noopProps}
        bookId="b1"
        characters={[coquiChar]}
        ttsModelKey="coqui-xtts-v2"
      />,
      { wrapper: ({ children }) => <Provider store={store}>{children}</Provider> },
    );

    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-coqui-char'));

    expect(
      await screen.findByTestId('voice-library-my-voices-notice'),
    ).toHaveTextContent('can’t be used on Coqui XTTS v2');
    expect(screen.queryByTestId('voice-library-my-voices-error')).toBeNull();

    const coquiCharAfter = store
      .getState()
      .cast.characters.find((c) => c.id === 'coqui-char');
    /* THE discriminator: pre-fix nothing dispatched into the cast slice at
       all, so BOTH assertions below would fail pre-fix — the qwen slot that
       DID land never showed up, and (were the panel to have mirrored the
       routed engine unconditionally, the placebo-shaped alternative fix)
       the undefined coqui slot would catch that too. */
    expect(coquiCharAfter?.overrideTtsVoices?.coqui).toBeUndefined();
    expect(coquiCharAfter?.overrideTtsVoices?.qwen?.libraryUuid).toBe('lib1');
  });

  it('#6508 shows the Coqui-decline message and the server warning in one note, Coqui first', async () => {
    assignLibraryVoiceMock.mockResolvedValue({
      updated: 1,
      written: ['qwen'],
      warning: 'Assigned. Note: designed in another language.',
    });
    listVoiceLibraryMock.mockResolvedValue({ voices: [entry] });
    const coquiChar: Character = { ...marlow, id: 'coqui-char', ttsEngine: 'coqui' };
    const store = configureStore({
      reducer: { loadedBook: heldBook('b1'), voiceLibrary: voiceLibrarySlice.reducer, cast: castSlice.reducer },
      preloadedState: {
        voiceLibrary: { ...voiceLibrarySlice.getInitialState(), entries: [entry] },
      },
    });
    store.dispatch(castActions.setCharacters([coquiChar]));
    rtlRender(
      <VoiceLibraryPanel
        {...noopProps}
        bookId="b1"
        characters={[coquiChar]}
        ttsModelKey="coqui-xtts-v2"
      />,
      { wrapper: ({ children }) => <Provider store={store}>{children}</Provider> },
    );

    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-coqui-char'));

    const notice = await screen.findByTestId('voice-library-my-voices-notice');
    const text = notice.textContent ?? '';
    expect(text).toContain('can’t be used on Coqui XTTS v2');
    expect(text).toContain('designed in another language');
    expect(text.indexOf('can’t be used on Coqui XTTS v2')).toBeLessThan(
      text.indexOf('designed in another language'),
    );
    expect(text).toContain('on Coqui.\nAssigned.');
    expect(notice).toHaveClass('whitespace-pre-line');
    expect(screen.queryByTestId('voice-library-my-voices-error')).toBeNull();
  });

  it('#6508 shows no note and no error after an assign with no decline and no warning', async () => {
    assignLibraryVoiceMock.mockResolvedValue({ updated: 1, written: ['qwen', 'coqui'] });
    /* Keeps the "My voices" group, and so the note's slot, mounted after the refetch. */
    listVoiceLibraryMock.mockResolvedValue({ voices: [entry] });
    const coquiChar: Character = { ...marlow, id: 'coqui-char', ttsEngine: 'coqui' };
    const store = configureStore({
      reducer: { loadedBook: heldBook('b1'), voiceLibrary: voiceLibrarySlice.reducer, cast: castSlice.reducer },
      preloadedState: {
        voiceLibrary: { ...voiceLibrarySlice.getInitialState(), entries: [entry] },
      },
    });
    store.dispatch(castActions.setCharacters([coquiChar]));
    rtlRender(
      <VoiceLibraryPanel
        {...noopProps}
        bookId="b1"
        characters={[coquiChar]}
        ttsModelKey="coqui-xtts-v2"
      />,
      { wrapper: ({ children }) => <Provider store={store}>{children}</Provider> },
    );

    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-coqui-char'));

    /* The assign has to have finished, or the absence checks prove nothing. */
    await waitFor(() =>
      expect(store.getState().cast.characters[0].overrideTtsVoices?.coqui?.libraryUuid).toBe('lib1'),
    );
    expect(screen.queryByTestId('voice-library-my-voices-notice')).toBeNull();
    expect(screen.queryByTestId('voice-library-my-voices-error')).toBeNull();
    expect(screen.getByTestId('my-voices-panel-assign-lib1')).toBeInTheDocument();
  });

  /* #1953 — the server assigns successfully (200) but flags a designed
     voice's baked language mismatch as a non-fatal `warning`. Mirrors
     profile-drawer.test.tsx's equivalent test for this panel's own assign
     path. */
  it('#1953 surfaces the server\'s language-mismatch warning after a successful assign', async () => {
    assignLibraryVoiceMock.mockResolvedValue({
      updated: 1,
      written: ['qwen'],
      warning:
        '"Marlow"\'s voice was designed in Russian but this book is English — the audio will be unintelligible. Re-design the voice in English to fix it.',
    });
    listVoiceLibraryMock.mockResolvedValue({ voices: [entry] });
    render(<VoiceLibraryPanel {...noopProps} bookId="b1" characters={[marlow]} />, {
      myVoices: [entry],
    });

    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-marlow'));

    /* #6434 — a note, not an error: the assign succeeded. */
    expect(
      await screen.findByTestId('voice-library-my-voices-notice'),
    ).toHaveTextContent('designed in Russian but this book is English');
    expect(screen.queryByTestId('voice-library-my-voices-error')).toBeNull();
    const notice = screen.getByTestId('voice-library-my-voices-notice');
    expect(notice).toHaveClass('text-amber-900');
    expect(notice).not.toHaveClass('text-red-600/90');
  });

  it('#6434 the next assign clears the previous assign’s warning note', async () => {
    assignLibraryVoiceMock.mockResolvedValueOnce({
      updated: 1,
      written: ['qwen'],
      warning: 'Assigned. Note: first warning.',
    });
    listVoiceLibraryMock.mockResolvedValue({ voices: [entry] });
    render(<VoiceLibraryPanel {...noopProps} bookId="b1" characters={[marlow]} />, {
      myVoices: [entry],
    });

    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-marlow'));
    await screen.findByTestId('voice-library-my-voices-notice');

    assignLibraryVoiceMock.mockRejectedValueOnce(new Error('Refused.'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-lib1'));
    fireEvent.click(screen.getByTestId('my-voices-panel-assign-target-lib1-marlow'));

    expect(await screen.findByTestId('voice-library-my-voices-error')).toHaveTextContent(
      'Refused.',
    );
    expect(screen.queryByTestId('voice-library-my-voices-notice')).toBeNull();
  });
});

/* #6840 — a key pressed on one of the card's buttons is that button's alone. */
describe.each([
  ['Enter', '{Enter}'],
  ['Space', ' '],
])('VoiceLibraryPanel — %s on a voice card (#6840)', (_, key) => {
  function setup() {
    const spies = { open: vi.fn(), play: vi.fn(), assign: vi.fn() };
    render(
      <VoiceLibraryPanel
        library={[makeVoice('v_marlow', 'Marlow')]}
        characters={[makeCharacter('marlow', 'v_marlow')]}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        onOpenProfile={spies.open}
        onPlaySample={spies.play}
        onTapAssign={spies.assign}
      />,
    );
    return spies;
  }

  it.each([
    ['Assign', /^Assign Marlow to a character$/, 'assign'],
    ['Play sample', /^Play sample for Marlow$/, 'play'],
  ] as const)('works the %s button, not the card', async (_, name, spy) => {
    const spies = setup();
    screen.getByRole('button', { name }).focus();
    await userEvent.keyboard(key);
    expect(spies[spy]).toHaveBeenCalledTimes(1);
    expect(spies.open).not.toHaveBeenCalled();
  });

  it('opens the profile from the name button', async () => {
    const spies = setup();
    screen.getByRole('button', { name: 'Marlow' }).focus();
    await userEvent.keyboard(key);
    expect(spies.open).toHaveBeenCalledWith('marlow');
  });
});

/* #6840 — the compare box was a span with no tab stop. */
describe('VoiceCard — the compare box from the keyboard (#6840)', () => {
  it.each([
    ['Enter', '{Enter}'],
    ['Space', ' '],
  ])('is reached with Tab and toggled with %s', async (_, key) => {
    const onToggleSelect = vi.fn();
    const onSelect = vi.fn();
    render(
      <VoiceCard
        voice={makeVoice('v_marlow', 'Marlow')}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        selected={false}
        onToggleSelect={onToggleSelect}
        onSelect={onSelect}
      />,
    );
    const box = screen.getByLabelText('Select voice for compare');
    await userEvent.tab();
    expect(box).toHaveFocus();
    expect(box).toHaveAttribute('aria-pressed', 'false');
    await userEvent.keyboard(key);
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });
});

/* #6840 — a finger needs 44px; the visible box stays 20px. */
describe('VoiceCard — the compare box on touch (#6840)', () => {
  it('has a 44px target on touch devices only', () => {
    render(
      <VoiceCard
        voice={makeVoice('v_marlow', 'Marlow')}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        selected={false}
        onToggleSelect={vi.fn()}
      />,
    );
    const box = screen.getByLabelText('Select voice for compare');
    expect(box.className).toContain('coarse-pointer:w-11');
    expect(box.className).toContain('coarse-pointer:h-11');
  });
});

/* #6860 — the card is not a button; the voice's name is. */
describe('VoiceCard — the name is the button (#6860)', () => {
  function setup(props: Partial<React.ComponentProps<typeof VoiceCard>> = {}) {
    const onSelect = vi.fn();
    const view = render(
      <VoiceCard
        voice={makeVoice('v_marlow', 'Marlow')}
        draggingVoiceId={null}
        setDraggingVoiceId={vi.fn()}
        onSelect={onSelect}
        {...props}
      />,
    );
    return { onSelect, ...view };
  }

  it('after a mouse click on the name, Space is the player\'s again', async () => {
    const playPause = vi.fn();
    renderHook(() => useKeyBinding('Space', playPause));
    const { onSelect } = setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Marlow' }));
    await user.keyboard(' ');
    expect(playPause).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('keeps Space from the global play/pause shortcut', async () => {
    const playPause = vi.fn();
    renderHook(() => useKeyBinding('Space', playPause));
    const { onSelect } = setup();
    screen.getByRole('button', { name: 'Marlow' }).focus();
    await userEvent.keyboard(' ');
    expect(playPause).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Enter', '{Enter}'],
    ['Space', ' '],
  ])('is reached with Tab and opens the voice once with %s', async (_, key) => {
    const { onSelect } = setup();
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Marlow' })).toHaveFocus();
    await userEvent.keyboard(key);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('opens the voice once when the name is clicked', () => {
    const { onSelect } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Marlow' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('holds no button inside a button', () => {
    const { container } = setup({ onTogglePin: vi.fn(), onTapAssign: vi.fn() });
    const card = screen.getByText('Marlow').closest('div.group')!;
    expect(card).not.toHaveAttribute('role');
    expect(card).not.toHaveAttribute('tabindex');
    expect(container.querySelector('button button, [role="button"] button')).toBeNull();
  });

  it.each([
    ['Enter', '{Enter}'],
    ['Space', ' '],
  ])('%s on the pin only pins', async (_, key) => {
    const onTogglePin = vi.fn();
    const { onSelect } = setup({ onTogglePin });
    screen.getByRole('button', { name: 'Pin voice' }).focus();
    await userEvent.keyboard(key);
    expect(onTogglePin).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('has no name button when the card cannot be opened', () => {
    setup({ onSelect: undefined });
    expect(screen.getByText('Marlow')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Marlow' })).toBeNull();
  });
});
