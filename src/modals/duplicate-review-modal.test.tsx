/* DuplicateReviewModal — plan 101.

   Coverage:
   - Renders side-by-side cards for the two voices + characters.
   - Default survivor picked via pickMergeSurvivor (longer-named wins).
   - Link path calls api.linkPriorCharacter, dispatches applyManualMatch,
     pushes a toast, and closes.
   - Variant path calls api.notLinkedTo, dispatches applyNotLinked,
     pushes a toast, and closes.
   - Server error leaves modal open and surfaces the error inline. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { castSlice } from '../store/cast-slice';
import { uiSlice } from '../store/ui-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { manuscriptSlice } from '../store/manuscript-slice';
import {
  DuplicateReviewModal,
  type DuplicateReviewPair,
  type DuplicateResolution,
} from './duplicate-review-modal';
import { api } from '../lib/api';
import type { Character, Voice } from '../lib/types';
import { heldBook } from '../store/loaded-book-slice.test-helpers';

vi.mock('../lib/api', () => ({
  api: {
    linkPriorCharacter: vi.fn(),
    notLinkedTo: vi.fn(),
  },
}));

const linkSpy = vi.mocked(api.linkPriorCharacter);
const notLinkedSpy = vi.mocked(api.notLinkedTo);

function makeVoice(opts: { id: string; character: string; bookId: string; bookTitle: string }): Voice {
  return {
    id: opts.id,
    character: opts.character,
    bookTitle: opts.bookTitle,
    bookId: opts.bookId,
    attributes: [],
    usedIn: 1,
    source: 'current',
    gradient: ['#000', '#fff'],
    ttsVoice: { provider: 'gemini', name: 'Kore', description: '' },
  } as Voice;
}

function makeCharacter(id: string, name: string, extra: Partial<Character> = {}): Character {
  return { id, name, role: 'character', color: 'unset', ...extra } as Character;
}

function buildPair(): DuplicateReviewPair {
  return {
    a: {
      voice: makeVoice({
        id: 'v_eliza',
        character: 'Eliza Gray',
        bookId: 'ns',
        bookTitle: 'The Northern Star',
      }),
      character: makeCharacter('v_eliza', 'Eliza Gray'),
    },
    b: {
      voice: makeVoice({
        id: 'v_eliza_sb',
        character: 'Eliza',
        bookId: 'sb',
        bookTitle: 'Solway Bay',
      }),
      character: makeCharacter('v_eliza_sb', 'Eliza'),
    },
  };
}

/* Same pair, but with both Characters unresolved — the shape the modal
   sees while a foreign book's cast is still hydrating. */
function buildUnresolvedPair(): DuplicateReviewPair {
  const p = buildPair();
  return {
    a: { voice: p.a.voice, character: null },
    b: { voice: p.b.voice, character: null },
  };
}

function renderModal(
  pair: DuplicateReviewPair | null = buildPair(),
  onClose = vi.fn(),
  extra: {
    loading?: boolean;
    hydrationError?: string | null;
    onResolved?: (resolution: DuplicateResolution) => void;
    openBookId?: string;
    castCharacters?: Character[];
  } = {},
) {
  const store = configureStore({
    reducer: {
      loadedBook: heldBook(extra.openBookId ?? 'ns'),
      cast: castSlice.reducer,
      notifications: notificationsSlice.reducer,
      manuscript: manuscriptSlice.reducer,
    },
    preloadedState: {
      cast: { characters: extra.castCharacters ?? (pair?.a.character ? [pair.a.character] : []) },
      manuscript: { ...manuscriptSlice.getInitialState(), bookId: extra.openBookId ?? null },
    },
  });
  return {
    store,
    onClose,
    ...render(
      <Provider store={store}>
        <DuplicateReviewModal open pair={pair} onClose={onClose} {...extra} />
      </Provider>,
    ),
  };
}

beforeEach(() => {
  linkSpy.mockReset();
  notLinkedSpy.mockReset();
});

describe('DuplicateReviewModal — mount', () => {
  it('is a labelled modal dialog named by its title (#5997)', () => {
    renderModal();
    const dialog = screen.getByRole('dialog', { name: 'Same person across books?' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
  });

  it('renders side-by-side cards for each voice', () => {
    renderModal();
    expect(screen.getAllByText('Eliza Gray').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Eliza').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('The Northern Star')).toBeInTheDocument();
    expect(screen.getByText('Solway Bay')).toBeInTheDocument();
  });

  it('null-renders when open is false', () => {
    const store = configureStore({
      reducer: { loadedBook: heldBook('ns'), cast: castSlice.reducer, notifications: notificationsSlice.reducer },
    });
    const { container } = render(
      <Provider store={store}>
        <DuplicateReviewModal open={false} pair={buildPair()} onClose={vi.fn()} />
      </Provider>,
    );
    expect(container.firstChild).toBeNull();
  });

  it('null-renders when pair is null', () => {
    const { container } = renderModal(null);
    expect(container.firstChild).toBeNull();
  });

  it('picks the longer-named side as default survivor', () => {
    renderModal();
    expect(screen.getByText(/Survivor:/)).toHaveTextContent('Eliza Gray');
  });
});

describe('DuplicateReviewModal — hydration states', () => {
  it('disables both actions and shows a loading hint while casts hydrate', () => {
    renderModal(buildUnresolvedPair(), vi.fn(), { loading: true });
    expect(screen.getByText(/Loading both books/i)).toBeInTheDocument();
    /* The misleading "open both books" copy is gone. */
    expect(screen.queryByText(/Open both books/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Loading casts/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Different on purpose/i })).toBeDisabled();
  });

  it('surfaces a hydration failure and keeps actions disabled', () => {
    renderModal(buildUnresolvedPair(), vi.fn(), {
      hydrationError: 'Couldn’t load one book’s cast — try again later, or use Cancel.',
    });
    expect(screen.getByText(/load one book/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Same character — link them/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Different on purpose/i })).toBeDisabled();
  });

  it('enables both actions once both characters resolve', () => {
    renderModal(buildPair());
    expect(screen.getByRole('button', { name: /Same character — link them/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Different on purpose/i })).toBeEnabled();
  });

  it('flips from loading to enabled and recomputes the survivor when casts land', () => {
    const store = configureStore({
      reducer: { loadedBook: heldBook('ns'), cast: castSlice.reducer, notifications: notificationsSlice.reducer },
    });
    const { rerender } = render(
      <Provider store={store}>
        <DuplicateReviewModal open pair={buildUnresolvedPair()} onClose={vi.fn()} loading />
      </Provider>,
    );
    expect(screen.getByRole('button', { name: /Loading casts/i })).toBeDisabled();
    rerender(
      <Provider store={store}>
        <DuplicateReviewModal open pair={buildPair()} onClose={vi.fn()} loading={false} />
      </Provider>,
    );
    expect(screen.getByRole('button', { name: /Same character — link them/i })).toBeEnabled();
    expect(screen.getByText(/Survivor:/)).toHaveTextContent('Eliza Gray');
  });
});

describe('DuplicateReviewModal — link path', () => {
  it('calls api.linkPriorCharacter with the loser→survivor pair and closes', async () => {
    linkSpy.mockResolvedValue({
      matchedFrom: {
        bookId: 'ns',
        characterId: 'v_eliza',
        bookTitle: 'The Northern Star',
        confidence: 1,
      },
      voiceId: 'v_eliza',
    });
    const onClose = vi.fn();
    const { store } = renderModal(buildPair(), onClose);
    fireEvent.click(screen.getByRole('button', { name: /Same character — link them/i }));
    await waitFor(() => {
      expect(linkSpy).toHaveBeenCalledWith({
        bookId: 'sb',
        sourceCharacterId: 'v_eliza_sb',
        targetBookId: 'ns',
        targetCharacterId: 'v_eliza',
      });
    });
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(store.getState().notifications.toasts).toHaveLength(1);
  });

  it('says which linked characters changed too', async () => {
    const followers = { moved: [{ bookId: 'b3', title: 'Book Three', characterId: 'wren', name: 'Wren' }], kept: [], failed: [] };
    linkSpy.mockResolvedValue({
      matchedFrom: { bookId: 'ns', characterId: 'v_eliza', bookTitle: 'The Northern Star', confidence: 1 },
      voiceId: 'v_eliza',
      followers,
    });
    const onClose = vi.fn();
    const { store } = renderModal(buildPair(), onClose);
    fireEvent.click(screen.getByRole('button', { name: /Same character — link them/i }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(store.getState().notifications.toasts.map((t) => t.message)).toContain("Wren's voice also changed in Book Three.");
  });

  it('reports a link resolution: loser name → winner aliases (default survivor)', async () => {
    linkSpy.mockResolvedValue({
      matchedFrom: { bookId: 'ns', characterId: 'v_eliza', bookTitle: 'The Northern Star', confidence: 1 },
      voiceId: 'v_eliza',
    });
    const onResolved = vi.fn<(r: DuplicateResolution) => void>();
    renderModal(buildPair(), vi.fn(), { onResolved });
    fireEvent.click(screen.getByRole('button', { name: /Same character — link them/i }));
    await waitFor(() => {
      expect(onResolved).toHaveBeenCalledWith({
        kind: 'link',
        winnerBookId: 'ns',
        winnerCharacterId: 'v_eliza',
        addedAlias: 'Eliza',
      });
    });
  });

  it('reports a flipped link resolution when the survivor radio is changed', async () => {
    linkSpy.mockResolvedValue({
      matchedFrom: { bookId: 'sb', characterId: 'v_eliza_sb', bookTitle: 'Solway Bay', confidence: 1 },
      voiceId: 'v_eliza_sb',
    });
    const onResolved = vi.fn<(r: DuplicateResolution) => void>();
    renderModal(buildPair(), vi.fn(), { onResolved });
    /* Pick the 'b' side (Eliza / Solway Bay) as survivor — target its card
       by the unique book title so we don't match the 'a' card too. */
    fireEvent.click(screen.getByRole('button', { name: /Solway Bay/ }));
    fireEvent.click(screen.getByRole('button', { name: /Same character — link them/i }));
    await waitFor(() => {
      expect(onResolved).toHaveBeenCalledWith({
        kind: 'link',
        winnerBookId: 'sb',
        winnerCharacterId: 'v_eliza_sb',
        addedAlias: 'Eliza Gray',
      });
    });
  });

  it('leaves the modal open and surfaces inline error on API failure', async () => {
    linkSpy.mockRejectedValue(new Error('Series guard failed'));
    const onClose = vi.fn();
    renderModal(buildPair(), onClose);
    fireEvent.click(screen.getByRole('button', { name: /Same character — link them/i }));
    await waitFor(() => {
      expect(screen.getByText('Series guard failed')).toBeInTheDocument();
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('DuplicateReviewModal — link mirror only into the book it was made in (review pass 1)', () => {
  const linked = {
    matchedFrom: { bookId: 'ns', characterId: 'v_eliza', bookTitle: 'The Northern Star', confidence: 1, byHand: true },
    voiceId: 'v_eliza',
    castVoices: [{ id: 'v_eliza_sb', voiceId: 'v_eliza', voiceUuid: 'u_ns', ttsEngine: 'qwen' as const, overrideTtsVoices: { qwen: { name: 'qwen-u_ns' } } }],
  };
  it.each(['generated', 'tuned', 'locked'] as const)('takes the answer over for a %s row', async (voiceState) => {
    const saved = voiceState !== 'locked';
    linkSpy.mockResolvedValue(
      saved
        ? linked
        : {
            matchedFrom: { ...linked.matchedFrom, byHand: undefined },
            voiceId: 'v_own',
            castVoices: [{ id: 'v_eliza_sb', voiceId: 'v_own' }],
          },
    );
    const pair = buildPair();
    const onClose = vi.fn();
    const row0 = { ...(pair.b.character as Character), voiceId: 'v_own', voiceState, ttsEngine: null };
    const { store } = renderModal(pair, onClose, { openBookId: 'sb', castCharacters: [row0] });
    fireEvent.click(screen.getByRole('button', { name: /Same character — link them/i }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const row = store.getState().cast.characters.find((c) => c.id === 'v_eliza_sb');
    expect(row?.voiceId).toBe(saved ? 'v_eliza' : 'v_own');
    expect(row?.ttsEngine ?? null).toBe(saved ? 'qwen' : null);
    expect(row?.matchedFrom?.bookId).toBe(saved ? 'ns' : undefined);
  });

  it('the loser\'s book is open: its row takes the link and the voice', async () => {
    linkSpy.mockResolvedValue(linked);
    const pair = buildPair();
    const onClose = vi.fn();
    const { store } = renderModal(pair, onClose, { openBookId: 'sb', castCharacters: [pair.b.character as Character] });
    fireEvent.click(screen.getByRole('button', { name: /Same character — link them/i }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const row = store.getState().cast.characters.find((c) => c.id === 'v_eliza_sb');
    expect(row?.voiceUuid).toBe('u_ns');
    expect(row?.matchedFrom?.bookId).toBe('ns');
  });

  it('the merged profile reaches the open row without a reload (#6391)', async () => {
    const profile = { description: 'A lighthouse keeper.', evidence: [{ quote: 'Keep it lit.' }] };
    linkSpy.mockResolvedValue({ ...linked, profile });
    const pair = buildPair();
    const onClose = vi.fn();
    const { store } = renderModal(pair, onClose, { openBookId: 'sb', castCharacters: [pair.b.character as Character] });
    fireEvent.click(screen.getByRole('button', { name: /Same character — link them/i }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const row = store.getState().cast.characters.find((c) => c.id === 'v_eliza_sb');
    expect(row?.description).toBe(profile.description);
    expect(row?.evidence).toEqual(profile.evidence);
  });

  it('another book is open with a same-id row: nothing is mirrored into it', async () => {
    linkSpy.mockResolvedValue(linked);
    const pair = buildPair();
    const onClose = vi.fn();
    const { store } = renderModal(pair, onClose, { openBookId: 'other-book', castCharacters: [pair.b.character as Character] });
    fireEvent.click(screen.getByRole('button', { name: /Same character — link them/i }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const row = store.getState().cast.characters.find((c) => c.id === 'v_eliza_sb');
    expect(row?.voiceUuid).toBeUndefined();
    expect(row?.matchedFrom).toBeUndefined();
  });
});

describe('DuplicateReviewModal — variant path', () => {
  it('calls api.notLinkedTo with the pair, dispatches applyNotLinked, reports a variant resolution', async () => {
    notLinkedSpy.mockResolvedValue({
      pair: {
        a: { bookId: 'ns', characterId: 'v_eliza' },
        b: { bookId: 'sb', characterId: 'v_eliza_sb' },
      },
    });
    const onClose = vi.fn();
    const onResolved = vi.fn<(r: DuplicateResolution) => void>();
    const { store } = renderModal(buildPair(), onClose, { onResolved });
    fireEvent.click(screen.getByRole('button', { name: /Different on purpose/i }));
    await waitFor(() => {
      expect(notLinkedSpy).toHaveBeenCalledWith({
        bookId: 'ns',
        characterId: 'v_eliza',
        otherBookId: 'sb',
        otherCharacterId: 'v_eliza_sb',
      });
    });
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    const eliza = store.getState().cast.characters.find((c) => c.id === 'v_eliza');
    expect(eliza?.notLinkedTo).toEqual([{ bookId: 'sb', characterId: 'v_eliza_sb' }]);
    expect(onResolved).toHaveBeenCalledWith({
      kind: 'variant',
      a: { bookId: 'ns', characterId: 'v_eliza' },
      b: { bookId: 'sb', characterId: 'v_eliza_sb' },
    });
  });

  it('leaves the modal open and surfaces inline error on API failure', async () => {
    notLinkedSpy.mockRejectedValue(new Error('Cross-series rejected'));
    const onClose = vi.fn();
    renderModal(buildPair(), onClose);
    fireEvent.click(screen.getByRole('button', { name: /Different on purpose/i }));
    await waitFor(() => {
      expect(screen.getByText('Cross-series rejected')).toBeInTheDocument();
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('DuplicateReviewModal — cancel', () => {
  it('does not call api when Cancel is clicked', () => {
    const onClose = vi.fn();
    renderModal(buildPair(), onClose);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(linkSpy).not.toHaveBeenCalled();
    expect(notLinkedSpy).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

/* Plan 291 (#4031), Task 12 — read-only cast: the link path ends in
   applyManualMatch on the open book (link-prior writes only the source book's
   cast; the current book's matchedFrom arrives through the mirror's PUT), so it
   is disabled; "Different on purpose" saves through its own route. */
describe('DuplicateReviewModal — read-only cast (plan 291)', () => {
  it('disables the link while read-only and keeps "Different on purpose" live', () => {
    const store = configureStore({
      reducer: { loadedBook: heldBook('ns'), ui: uiSlice.reducer, cast: castSlice.reducer, notifications: notificationsSlice.reducer },
    });
    store.dispatch(uiSlice.actions.openBook({ id: 'ns', status: 'cast_pending' }));
    store.dispatch(castSlice.actions.latchAnalysisEra({ bookId: 'ns' }));
    const pair = buildPair();
    render(
      <Provider store={store}>
        <DuplicateReviewModal open pair={pair} onClose={vi.fn()} />
      </Provider>,
    );
    const link = screen.getByRole('button', { name: /Same character — link them/i });
    expect(link).toHaveAttribute('aria-disabled', 'true');
    expect(link.closest('[title]')).toHaveAttribute('title', expect.stringMatching(/paused/i));
    fireEvent.click(link);
    expect(linkSpy).not.toHaveBeenCalled();
    const variant = screen.getByRole('button', { name: /Different on purpose/i });
    expect(variant).not.toHaveAttribute('aria-disabled');
    expect(variant).toBeEnabled();
  });
});

describe('DuplicateReviewModal -- a link that takes a last voice is asked about (#6391)', () => {
  const linked = {
    matchedFrom: { bookId: 'ns', characterId: 'v_eliza', bookTitle: 'The Northern Star', confidence: 1 },
    voiceId: 'v_eliza',
  };
  const request = {
    bookId: 'sb',
    sourceCharacterId: 'v_eliza_sb',
    targetBookId: 'ns',
    targetCharacterId: 'v_eliza',
  };

  it.each([
    [{ books: 1 }, 'No other character uses this voice. This changes 1 book. Change it anyway?'],
    [{ books: 3 }, 'No other character uses this voice. This changes 3 books. Change it anyway?'],
    [
      { books: 2, unreadable: true },
      'Castwright could not read every book, so another character may use this voice. This changes 2 books. Change it anyway?',
    ],
  ])('says %o in the same dialog, and "Link" repeats the request', async (lastVoice, text) => {
    linkSpy.mockResolvedValueOnce({ lastVoice }).mockResolvedValueOnce(linked);
    const onClose = vi.fn();
    const { store } = renderModal(buildPair(), onClose);
    fireEvent.click(screen.getByRole('button', { name: /Same character — link them/i }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(store.getState().notifications.toasts).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(linkSpy.mock.calls).toEqual([[request], [{ ...request, confirmLastVoice: true }]]);
  });

  it('cancel sends nothing more and leaves the store as it was', async () => {
    linkSpy.mockResolvedValueOnce({ lastVoice: { books: 1 } });
    const onClose = vi.fn();
    const pair = buildPair();
    const { store } = renderModal(pair, onClose, { openBookId: 'sb', castCharacters: [pair.b.character as Character] });
    const before = store.getState().cast;
    fireEvent.click(screen.getByRole('button', { name: /Same character — link them/i }));
    await screen.findByText(/No other character uses this voice/);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(linkSpy).toHaveBeenCalledTimes(1);
    expect(store.getState().cast).toBe(before);
  });

  it('drops the question when the other side is picked as survivor', async () => {
    linkSpy.mockResolvedValueOnce({ lastVoice: { books: 1 } });
    renderModal();
    fireEvent.click(screen.getByRole('button', { name: /Same character — link them/i }));
    await screen.findByText(/No other character uses this voice/);
    fireEvent.click(screen.getByRole('button', { name: /Solway Bay/ }));
    expect(screen.queryByText(/No other character uses this voice/)).toBeNull();
    expect(screen.getByRole('button', { name: /Same character — link them/i })).toBeEnabled();
  });
});
