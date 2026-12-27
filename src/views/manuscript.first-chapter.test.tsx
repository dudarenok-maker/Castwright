/* #6398 — the Manuscript follows the chapter it shows. The route names chapter
   3 when the address names none, so a book without a chapter 3 used to open
   with a heading and no text under it. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react';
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

const { detectEmotions, detectInstruct } = vi.hoisted(() => ({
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
      putBookState: vi.fn(async () => ({})),
      getScriptReviewState: vi.fn(async () => ({ kind: 'ledger', entries: {} })),
    },
  };
});

afterEach(() => vi.restoreAllMocks());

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

function renderView(chapters: Chapter[], requested: number) {
  const sentences = sentencesFor(chapters);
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
    const textNode = document.querySelector('[data-sentence-id="1"] [data-text-offset]')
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
        endOffset: textNode.length,
        getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }),
      }),
    } as unknown as Selection);
    fireEvent(document, new Event('selectionchange'));
    const popover = screen.getByText(/assign selection to/i).parentElement as HTMLElement;
    fireEvent.mouseDown(within(popover).getByRole('button', { name: /Halloran/ }));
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

  it('still opens on chapter 3 when the book has one', () => {
    renderView([chapter(1), chapter(2), chapter(3)], 3);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Chapter 3');
    expect(screen.getByText('Body of chapter 3.')).toBeInTheDocument();
    expect(screen.queryByText('Body of chapter 1.')).toBeNull();
  });

  it('does not crash on an empty chapter list', () => {
    expect(() => renderView([], 3)).not.toThrow();
  });
});
