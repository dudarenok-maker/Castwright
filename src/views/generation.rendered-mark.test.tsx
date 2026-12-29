/* #6724 — what the Generate row shows. The "Sentences reassigned" caption is an
   OR of three render-map diffs and a time check (the latest logged
   boundary_move against the chapter's audioRenderedAt), so each way the audio
   changes is checked on the caption itself, with a boundary_move logged. */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider, useSelector } from 'react-redux';
import { MemoryRouter, Outlet, Routes, Route } from 'react-router';
import { chaptersSlice, chaptersActions } from '../store/chapters-slice';
import { manuscriptSlice } from '../store/manuscript-slice';
import { loadedBookSlice } from '../store/loaded-book-slice';
import { uiSlice } from '../store/ui-slice';
import { changeLogSlice } from '../store/change-log-slice';
import { castSlice } from '../store/cast-slice';
import { librarySlice } from '../store/library-slice';
import { accountSlice } from '../store/account-slice';
import { queueSlice } from '../store/queue-slice';
import { bookMetaSlice } from '../store/book-meta-slice';
import { analysisSlice } from '../store/analysis-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { renderedStampsRefreshMiddleware } from '../store/rendered-stamps-refresh';
import { rejectRevisionOp } from '../store/revisions-thunks';
import { textHashForStale } from '../lib/stale-chapters';
import { GenerationView } from './generation';
import { useTtsLifecycle } from '../lib/use-tts-lifecycle';
import type { LayoutContext } from '../components/layout';
import type { Chapter, Character, Sentence } from '../lib/types';

const { getBookState, rejectRevision } = vi.hoisted(() => ({
  getBookState: vi.fn(),
  rejectRevision: vi.fn(),
}));
vi.mock('../lib/api', () => ({
  api: {
    getBookState,
    rejectRevision,
    getChapterAudio: () => new Promise(() => {}),
    getSidecarHealth: () => new Promise(() => {}),
    getGpuQueueState: () => new Promise(() => {}),
    getGpuTripStatus: () => new Promise(() => {}),
    getOllamaHealth: () => new Promise(() => {}),
    getQaReport: () => new Promise(() => {}),
    getBookBusy: () => new Promise(() => {}),
  },
  AnalysisError: class extends Error {},
}));

const BEFORE = '2026-01-01T00:00:00.000Z';
const MOVE = '2026-02-01T00:00:00.000Z';
const AFTER = '2026-03-01T00:00:00.000Z';
const LINE = 'Hello there friend!';

const characters: Character[] = [
  { id: 'narrator', name: 'Narrator', role: 'Narrator', color: 'narrator' },
  { id: 'marlow', name: 'Marlow', role: 'Empath', color: 'peach' },
];
/* The manuscript as it reads now: the line is Marlow's. */
const sentences: Sentence[] = [{ id: 1, chapterId: 1, characterId: 'marlow', text: LINE }];
const chapter: Chapter = {
  id: 1,
  title: 'Chapter 1',
  duration: '00:49',
  state: 'done',
  progress: 1,
  characters: { marlow: 'done' },
};

/* A book-state read of chapter 1: when it was rendered, and by whom saying what. */
type Maps = Record<number, Record<number, string>>;
const read = (renderedAt: string, speaker: string | null, text = LINE) => ({
  state: { chapters: [{ id: 1, audioRenderedAt: renderedAt }] },
  renderedSpeakersByChapter: (speaker ? { 1: { 1: speaker } } : {}) as Maps,
  renderedTextByChapter: (speaker ? { 1: { 1: textHashForStale(text) } } : {}) as Maps,
});

function mount(opened: ReturnType<typeof read>) {
  const store = configureStore({
    reducer: {
      analysis: analysisSlice.reducer,
      ui: uiSlice.reducer,
      chapters: chaptersSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      loadedBook: loadedBookSlice.reducer,
      changeLog: changeLogSlice.reducer,
      cast: castSlice.reducer,
      library: librarySlice.reducer,
      queue: queueSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
      account: accountSlice.reducer,
      notifications: notificationsSlice.reducer,
    },
    middleware: (get) => get().concat(renderedStampsRefreshMiddleware),
  });
  store.dispatch(
    manuscriptSlice.actions.hydrateFromAnalysis({
      bookId: 'b1',
      characters,
      chapters: [chapter],
      sentences,
    } as never),
  );
  store.dispatch(chaptersActions.setCurrentBookId('b1'));
  store.dispatch(
    chaptersActions.setChapters([
      { ...chapter, audioRenderedAt: opened.state.chapters[0].audioRenderedAt },
    ]),
  );
  store.dispatch(
    chaptersActions.setChapterRenderedStamps({
      chapterIds: [1],
      renderedSpeakersByChapter: opened.renderedSpeakersByChapter,
      renderedTextByChapter: opened.renderedTextByChapter,
    }),
  );
  store.dispatch(
    changeLogSlice.actions.appendLogEvent({
      id: 'move',
      type: 'boundary_move',
      chapterId: 1,
      at: MOVE,
    } as never),
  );

  function View() {
    const ctx: LayoutContext = {
      showInfo: vi.fn(),
      showError: vi.fn(),
      pushToast: vi.fn(),
      ttsLifecycle: useTtsLifecycle(),
      priorRoster: [],
      openFixCharacterAudio: vi.fn(),
    };
    return <Outlet context={ctx} />;
  }
  function Live() {
    const chapters = useSelector((s: { chapters: { chapters: Chapter[] } }) => s.chapters.chapters);
    return (
      <GenerationView
        chapters={chapters}
        characters={characters}
        paused
        title="the Coalfall Commission"
        bookId="b1"
        modelKey="coqui-xtts-v2"
        onRegenerate={() => {}}
        onRegenerateBook={() => {}}
        onRegenerateCharacterInChapter={() => {}}
        onPreview={() => {}}
      />
    );
  }
  render(
    <Provider store={store}>
      <MemoryRouter>
        <Routes>
          <Route element={<View />}>
            <Route path="*" element={<Live />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </Provider>,
  );
  return store;
}

const mark = () => screen.queryByText(/regenerate to refresh/i);
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const complete = chaptersActions.applyGenerationTick({
  type: 'chapter_complete',
  chapterId: 1,
} as never);

beforeEach(() => {
  getBookState.mockReset();
  rejectRevision.mockReset().mockResolvedValue({ pending: [], drift: [] });
});

describe('Generate row "regenerate to refresh" follows the audio (#6724)', () => {
  it('goes once the reassigned chapter is generated again', async () => {
    getBookState.mockResolvedValue(read(AFTER, 'marlow'));
    const store = mount(read(BEFORE, 'narrator'));
    expect(mark()).not.toBeNull();

    act(() => void store.dispatch(complete));

    await waitFor(() => expect(mark()).toBeNull());
  });

  it('stays when the finished-chapter frame reports audio rendered before the move', async () => {
    getBookState.mockResolvedValue(read(BEFORE, 'narrator'));
    const store = mount(read(BEFORE, 'narrator'));

    act(() => void store.dispatch(complete));
    await settle();

    expect(mark()).not.toBeNull();
  });

  /* Both runners report a finished job the same way. */
  it.each(['re-record', 'QA repair'])('goes after a %s of an edited line', async () => {
    getBookState.mockResolvedValue(read(AFTER, 'marlow'));
    const store = mount(read(BEFORE, 'marlow', 'The old words.'));
    expect(mark()).not.toBeNull();

    act(
      () =>
        void store.dispatch(
          chaptersActions.markChapterAudioUpdated({ chapterId: 1, renderedAt: AFTER }),
        ),
    );

    await waitFor(() => expect(mark()).toBeNull());
  });

  it('stays after a re-record while another line still has its old speaker', async () => {
    getBookState.mockResolvedValue(read(AFTER, 'narrator'));
    const store = mount(read(BEFORE, 'narrator'));

    act(
      () =>
        void store.dispatch(
          chaptersActions.markChapterAudioUpdated({ chapterId: 1, renderedAt: AFTER }),
        ),
    );
    await settle();

    expect(mark()).not.toBeNull();
  });

  it.each([
    ['with render maps', 'narrator', 'marlow'],
    ['with the time check only', null, null],
  ])('comes back after Reject restores the older take, %s', async (_name, older, newer) => {
    getBookState.mockResolvedValue(read(BEFORE, older));
    const store = mount(read(AFTER, newer));
    expect(mark()).toBeNull();

    await act(async () => {
      await store.dispatch(
        rejectRevisionOp({ bookId: 'b1', revisionId: 'r1', chapterId: 1 }) as never,
      );
    });

    await waitFor(() => expect(mark()).not.toBeNull());
  });
});
