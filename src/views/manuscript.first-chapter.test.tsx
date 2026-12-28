/* #6398 — the Manuscript follows the chapter it shows, which the address may
   not have (a chapter the book lacks) or may not name at all (#6488, null). */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { render, screen, within, fireEvent, waitFor, act } from '@testing-library/react';
import { manuscriptSlice } from '../store/manuscript-slice';
import { changeLogSlice } from '../store/change-log-slice';
import { uiSlice } from '../store/ui-slice';
import { chaptersSlice } from '../store/chapters-slice';
import { prosodySlice } from '../store/prosody-slice';
import { scriptReviewSlice } from '../store/script-review-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { loadedPair } from '../store/loaded-book-slice.test-helpers';
import { ManuscriptView } from './manuscript';
import type { Chapter, Character, Sentence } from '../lib/types';

const { detectEmotions, detectInstruct, reviewScript } = vi.hoisted(() => ({
  reviewScript: vi.fn().mockResolvedValue(undefined),
  detectEmotions: vi.fn().mockResolvedValue({ annotatedChapters: 0, totalAnnotations: 0 }),
  detectInstruct: vi.fn().mockResolvedValue({ annotatedChapters: 0, totalAnnotations: 0 }),
}));
vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return {
    ...actual,
    api: {
      ...(actual as { api: object }).api,
      detectEmotions,
      detectInstruct,
      reviewScript,
      putBookState: vi.fn(async () => ({})),
      getScriptReviewState: vi.fn(async () => ({ kind: 'ledger', entries: {} })),
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

const characters: Character[] = [
  { id: 'narrator', name: 'Narrator', role: 'Narrator', color: 'narrator' },
  { id: 'halloran', name: 'Halloran', role: 'Captain', color: 'narrator' },
];

const chapter = (id: number, extra: Partial<Chapter> = {}): Chapter => ({
  id,
  title: `Title ${id}`,
  duration: '10:00',
  state: 'queued',
  progress: 0,
  characters: {},
  ...extra,
});

const sentencesFor = (chapters: Chapter[]): Sentence[] =>
  chapters.map((c) => ({
    id: 1,
    chapterId: c.id,
    characterId: 'narrator',
    text: `Body of chapter ${c.id}.`,
  }));

/* Chapter 1 gets a second speaker on a low-confidence line. */
const withSecondSpeaker = (chapters: Chapter[]): Sentence[] => {
  const [first, ...rest] = sentencesFor(chapters);
  return [
    first,
    { id: 2, chapterId: 1, characterId: 'halloran', text: 'Second line.', confidence: 0.4 },
    ...rest,
  ];
};

/* jsdom has no scrollIntoView; this records which elements were asked. */
function stubScrollIntoView() {
  const scrolled: Element[] = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this);
  };
  return scrolled;
}

/* Selects the first `length` characters (default: all) of sentence `id` and
   assigns them to Halloran through the popover. */
function selectAndAssignToHalloran(id: number, length?: number) {
  const textNode = document.querySelector(`[data-sentence-id="${id}"] [data-text-offset]`)
    ?.firstChild as Text;
  expect(textNode).toBeTruthy();
  vi.spyOn(window, 'getSelection').mockReturnValue({
    isCollapsed: false,
    rangeCount: 1,
    removeAllRanges: () => {},
    getRangeAt: () => ({
      startContainer: textNode,
      endContainer: textNode,
      startOffset: 0,
      endOffset: length ?? textNode.length,
      getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }),
    }),
  } as unknown as Selection);
  fireEvent(document, new Event('selectionchange'));
  const popover = screen.getByText(/assign selection to/i).parentElement as HTMLElement;
  fireEvent.mouseDown(within(popover).getByRole('button', { name: /Halloran/ }));
}

function renderView(
  chapters: Chapter[],
  requested: number | null,
  fixture = sentencesFor,
) {
  const sentences = fixture(chapters);
  const store = configureStore({
    reducer: {
      manuscript: manuscriptSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      changeLog: changeLogSlice.reducer,
      ui: uiSlice.reducer,
      chapters: chaptersSlice.reducer,
      prosody: prosodySlice.reducer,
      scriptReview: scriptReviewSlice.reducer,
      notifications: notificationsSlice.reducer,
    },
    preloadedState: {
      loadedBook: loadedPair({ bookId: 'b1' }),
      manuscript: { ...manuscriptSlice.getInitialState(), bookId: 'b1', sentences },
      ui: {
        ...uiSlice.getInitialState(),
        stage: { kind: 'ready', bookId: 'b1', view: 'manuscript', currentChapterId: requested } as never,
      },
    },
  });
  const setCurrentChapterId = vi.fn();
  render(
    <Provider store={store}>
      <ManuscriptView
        characters={characters}
        chapters={chapters}
        currentChapterId={requested}
        setCurrentChapterId={setCurrentChapterId}
        sentencesFromStore={sentences}
      />
    </Provider>,
  );
  return { store, setCurrentChapterId };
}

/* The chapter list row; the marked one carries the peach bar. */
const row = (id: number) =>
  screen.getByRole('button', { name: new RegExp(`CH 0${id}`) });
const isMarked = (id: number) => row(id).querySelector('.bg-peach') != null;

describe('ManuscriptView — a requested chapter the book lacks (#6398)', () => {
  const twoChapters = () => [chapter(1), chapter(2)];

  it('shows the first chapter’s sentences', () => {
    renderView(twoChapters(), 3);
    expect(screen.getByText('Body of chapter 1.')).toBeInTheDocument();
    expect(screen.queryByText('Body of chapter 2.')).toBeNull();
    expect(screen.getByText(/1 segments/)).toBeInTheDocument();
  });

  it('marks the first chapter in the list', () => {
    renderView(twoChapters(), 3);
    expect(isMarked(1)).toBe(true);
    expect(isMarked(2)).toBe(false);
  });

  it('has Next open chapter 2, and no Previous', () => {
    const { setCurrentChapterId } = renderView(twoChapters(), 3);
    expect(screen.getByRole('button', { name: 'Previous chapter' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next chapter' }));
    expect(setCurrentChapterId).toHaveBeenCalledWith(2);
  });

  it('stores an edit of a sentence under chapter 1', () => {
    const { store } = renderView(twoChapters(), 3);
    selectAndAssignToHalloran(1);
    expect(
      store.getState().manuscript.sentences.map((s) => [s.chapterId, s.characterId]),
    ).toEqual([
      [1, 'halloran'],
      [2, 'narrator'],
    ]);
  });

  it('has Detect emotions on, and sends chapter 1', async () => {
    renderView(twoChapters(), 3);
    const button = screen.getByTestId('detect-emotions-button');
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    await waitFor(() =>
      expect(detectEmotions).toHaveBeenCalledWith('b1', expect.objectContaining({ chapterId: 1 })),
    );
  });

  it('shows chapter 5 of a book whose chapters are 5 and 6', () => {
    renderView([chapter(5), chapter(6)], 3);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Chapter 5');
    expect(screen.getByText('Body of chapter 5.')).toBeInTheDocument();
    expect(screen.queryByText('Body of chapter 6.')).toBeNull();
  });

  it('opens on the second chapter when the first is excluded', () => {
    renderView([chapter(1, { excluded: true }), chapter(2)], 3);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Chapter 2');
    expect(screen.getByText('Body of chapter 2.')).toBeInTheDocument();
  });

  it('shows the same first chapter for any chapter number that does not exist', () => {
    renderView(twoChapters(), 99);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Chapter 1');
    expect(screen.getByText('Body of chapter 1.')).toBeInTheDocument();
  });

  it('opens on the first chapter when none is named', () => {
    renderView([chapter(1), chapter(2), chapter(3)], null);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Chapter 1');
    expect(screen.getByText('Body of chapter 1.')).toBeInTheDocument();
    expect(screen.queryByText('Body of chapter 3.')).toBeNull();
  });

  it('opens on the next chapter when none is named and the first is excluded', () => {
    renderView([chapter(1, { excluded: true }), chapter(2), chapter(3)], null);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Chapter 2');
    expect(screen.getByText('Body of chapter 2.')).toBeInTheDocument();
  });

  it('opens on a named chapter 3', () => {
    renderView([chapter(1), chapter(2), chapter(3)], 3);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Chapter 3');
    expect(screen.getByText('Body of chapter 3.')).toBeInTheDocument();
    expect(screen.queryByText('Body of chapter 1.')).toBeNull();
  });

  it('does not crash on an empty chapter list', () => {
    expect(() => renderView([], 3)).not.toThrow();
  });

  it('counts chapter 1’s speakers and low-confidence lines', () => {
    renderView(twoChapters(), 3, withSecondSpeaker);
    expect(screen.getByText('2 speakers')).toBeInTheDocument();
    expect(screen.getByText('1 low-confidence')).toBeInTheDocument();
    for (const id of ['narrator', 'halloran']) {
      const speaker = document.querySelector(`[data-character-id="${id}"]`) as HTMLElement;
      expect(within(speaker).getByText('1')).toBeInTheDocument();
    }
  });

  it.each(['j', 'k'])('reaches chapter 1’s low-confidence line with %s', (key) => {
    const scrolled = stubScrollIntoView();
    renderView(twoChapters(), 3, withSecondSpeaker);
    scrolled.length = 0;
    fireEvent.keyDown(window, { key });
    expect(scrolled).toEqual([document.querySelector('[data-sentence-id="2"]')]);
  });

  it('offers chapter 1’s first line as its title', () => {
    renderView(twoChapters(), 3, withSecondSpeaker);
    const button = screen.getByTestId('promote-first-sentence-button');
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    expect(screen.getByRole('dialog', { name: 'Use first line as title' })).toHaveTextContent(
      'Body of chapter 1',
    );
  });

  it('sends chapter 1 to Review Script', async () => {
    renderView(twoChapters(), 3, withSecondSpeaker);
    const button = screen.getByTestId('review-script-chapter');
    await waitFor(() => expect(button).not.toBeDisabled());
    fireEvent.click(button);
    await waitFor(() =>
      expect(reviewScript).toHaveBeenCalledWith('b1', expect.objectContaining({ chapterId: 1 })),
    );
  });

  it('asks about chapter 1’s unresolved suggestions before Review Script', async () => {
    const { store } = renderView(twoChapters(), 3, withSecondSpeaker);
    const button = screen.getByTestId('review-script-chapter');
    await waitFor(() => expect(button).not.toBeDisabled());
    act(() => {
      store.dispatch(
        scriptReviewSlice.actions.setReview({
          bookId: 'b1',
          ops: [{ id: 1, op: 'strip_tag', chapterId: 1, newText: 'Body.', rationale: 'r' }],
          unappliable: [],
          manuscriptId: 'm1',
          versionByChapter: { 1: 1 },
        }),
      );
    });
    fireEvent.click(button);
    expect(screen.getByTestId('review-script-confirm-gate')).toHaveTextContent(
      '1 unresolved suggestion in chapter 1',
    );
    expect(reviewScript).not.toHaveBeenCalled();
  });

  it('stores a boundary move under chapter 1', () => {
    const { store } = renderView(twoChapters(), 3, withSecondSpeaker);
    const handle = document.querySelector('[data-tour-id="chapter-boundary"]') as HTMLElement;
    const target = document.querySelector('[data-sentence-id="2"]') as HTMLElement;
    /* jsdom does no layout, so say which sentence is under the pointer. */
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => target,
    });
    fireEvent(handle, new MouseEvent('pointerdown', { bubbles: true }));
    fireEvent(window, new MouseEvent('pointermove'));
    fireEvent(window, new MouseEvent('pointerup'));
    delete (document as { elementFromPoint?: unknown }).elementFromPoint;
    expect(
      store.getState().manuscript.sentences.map((s) => [s.chapterId, s.id, s.characterId]),
    ).toEqual([
      [1, 1, 'narrator'],
      [1, 2, 'narrator'],
      [2, 1, 'narrator'],
    ]);
  });

  it('stores a split of part of a sentence under chapter 1', () => {
    const { store } = renderView(twoChapters(), 3, withSecondSpeaker);
    selectAndAssignToHalloran(1, 4);
    expect(
      store
        .getState()
        .manuscript.sentences.filter((s) => s.chapterId === 1)
        .map((s) => [s.text, s.characterId]),
    ).toEqual([
      ['Body', 'halloran'],
      [' of chapter 1.', 'narrator'],
      ['Second line.', 'halloran'],
    ]);
  });

  it('scrolls the marked row into view', () => {
    const scrolled = stubScrollIntoView();
    renderView(twoChapters(), 3);
    expect(scrolled).toEqual([row(1)]);
  });

  it('shows chapter 1 as excluded when every chapter is', () => {
    renderView([chapter(1, { excluded: true }), chapter(2, { excluded: true })], 3);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Chapter 1');
    expect(screen.getByText('This chapter was excluded at import.')).toBeInTheDocument();
  });
});
