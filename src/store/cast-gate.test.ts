/* Plan 291 (#4031), invariant 7 — the per-book cast gate: a book's cast is
   read-only while its analysis runs or while an analysis era is latched for
   it, and the era clears only through a disk re-read issued once busy has no
   `analysis` and the snapshot is not running. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { configureStore } from '@reduxjs/toolkit';

const api = vi.hoisted(() => ({
  getBookBusy: vi.fn(),
  getBookState: vi.fn(),
  putBookState: vi.fn(),
}));
vi.mock('../lib/api', () => ({ api }));

import {
  castGateMiddleware,
  selectCastReadOnly,
  selectCastIdentityPaused,
  rehydrateCastAfterAnalysis,
  handleCastIdentityBusy,
} from './cast-gate';
import {
  persistenceMiddleware,
  beginFullRead,
  learnSliceRevisions,
  noteFailedChapterChange,
} from './persistence-middleware';
import { castSlice, castActions } from './cast-slice';
import { bookBusySlice } from './book-busy-slice';
import { analysisSlice, analysisActions, type AnalysisStreamSnapshot } from './analysis-slice';
import { manuscriptSlice, manuscriptActions } from './manuscript-slice';
import { uiSlice, uiActions } from './ui-slice';
import { notificationsSlice } from './notifications-slice';
import { changeLogSlice } from './change-log-slice';
import { bookMetaSlice } from './book-meta-slice';
import { chaptersSlice } from './chapters-slice';
import { resetBookSlices } from './reset-book-slices';
import { loadedBookSlice } from './loaded-book-slice';
import { loadedPair } from './loaded-book-slice.test-helpers';
import { createBookStateDisk, type BookStateDisk } from '../test/book-state-disk';
import { ANALYSIS_STREAM_FAILED, ANALYSIS_STREAM_NO_RESULT } from '../lib/analysis-stream-codes';
import type { Character, PutStateRequest } from '../lib/types';

const char = (id: string): Character => ({ id, name: id, role: 'role', color: id, voiceState: 'generated' });

const snap = (bookId: string, over: Partial<AnalysisStreamSnapshot> = {}): AnalysisStreamSnapshot => ({
  bookId,
  manuscriptId: `m-${bookId}`,
  phaseId: 0,
  phaseLabel: 'Detecting characters',
  phaseProgress: 0,
  remainingMs: null,
  lastTickAt: 0,
  state: 'running',
  ...over,
});

function makeStore(preloaded?: object) {
  return configureStore({
    ...(preloaded ? { preloadedState: preloaded as never } : {}),
    reducer: {
      loadedBook: loadedBookSlice.reducer,
      ui: uiSlice.reducer,
      cast: castSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      chapters: chaptersSlice.reducer,
      analysis: analysisSlice.reducer,
      bookBusy: bookBusySlice.reducer,
      notifications: notificationsSlice.reducer,
      changeLog: changeLogSlice.reducer,
      bookMeta: bookMetaSlice.reducer,
    },
    middleware: (gd) =>
      gd({ serializableCheck: false, immutableCheck: false }).concat(persistenceMiddleware, castGateMiddleware),
  });
}
type Store = ReturnType<typeof makeStore>;

/* What Layout does on opening a book: name it on the stage, reset the
   slices to it, then hydrate its disk cast. */
function open(store: Store, bookId: string, cast: Character[] = []) {
  store.dispatch(uiActions.openBook({ id: bookId, status: 'voices_pending' }));
  resetBookSlices(store.dispatch, bookId);
  store.dispatch(castActions.hydrateCharacters(cast));
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const era = (store: Store, bookId: string) => store.getState().cast.analysisEra?.[bookId];

/* `GET /busy` answers per book from a mutable table. */
let busy: Record<string, string[]>;
let disk: BookStateDisk;

beforeEach(() => {
  vi.useFakeTimers();
  busy = {};
  disk = createBookStateDisk();
  api.getBookBusy.mockReset().mockImplementation(async (bookId: string) => busy[bookId] ?? []);
  api.putBookState.mockReset().mockImplementation((bookId: string, req: PutStateRequest) => disk.serve(bookId, req));
  api.getBookState.mockReset().mockImplementation(async (bookId: string) => {
    const b = disk.books.get(bookId);
    return b ? { state: b.state, cast: b.cast } : null;
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('selectCastReadOnly (invariant 7)', () => {
  it("the snapshot leg requires state==='running'", () => {
    const base = { cast: { analysisEra: {} }, bookBusy: { busyByBook: {} } };
    expect(selectCastReadOnly({ ...base, analysis: { activeStream: snap('A') } }, 'A')).toBe(true);
    expect(selectCastReadOnly({ ...base, analysis: { activeStream: snap('A') } }, 'B')).toBe(false);
    for (const state of ['paused', 'halted'] as const) {
      expect(selectCastReadOnly({ ...base, analysis: { activeStream: snap('A', { state }) } }, 'A')).toBe(false);
    }
    expect(selectCastReadOnly({ ...base, bookBusy: { busyByBook: { A: ['analysis'] } } }, 'A')).toBe(true);
    expect(selectCastReadOnly({ ...base, bookBusy: { busyByBook: { A: ['render'] } } }, 'A')).toBe(false);
    expect(selectCastReadOnly({ ...base, cast: { analysisEra: { A: { epoch: 1 } } } }, 'A')).toBe(true);
    expect(selectCastReadOnly({ ...base, cast: { analysisEra: { A: { epoch: 1 } } } }, 'B')).toBe(false);
    /* A hand-built store with none of the three slices is never read-only. */
    expect(selectCastReadOnly({}, 'A')).toBe(false);
  });
});

describe('P6-1 — a book the stage does not name (PR #4103 pass 6)', () => {
  /* Nothing releases such a book's era (the gate polls and re-reads only the stage's
     book) and its busy cache goes stale, so its cast-identity controls key only on a
     running snapshot, and a 409 for it latches nothing. */
  const runEnds = async (store: Store) => {
    busy = {};
    for (let i = 0; i < 20; i++) {
      store.dispatch(notificationsSlice.actions.pushToast({ kind: 'info', message: `tick ${i}` }));
      await vi.advanceTimersByTimeAsync(30_000);
    }
  };

  it('selectCastIdentityPaused: live state only off the stage, the full gate on it', () => {
    const base = { ui: { stage: { kind: 'voices' } }, cast: { analysisEra: {} }, bookBusy: { busyByBook: {} } };
    expect(selectCastIdentityPaused({ ...base, cast: { analysisEra: { A: { epoch: 1 } } } }, 'A')).toBe(false);
    expect(selectCastIdentityPaused({ ...base, analysis: { activeStream: snap('A') } }, 'A')).toBe(true);
    expect(selectCastIdentityPaused({ ...base, analysis: { activeStream: snap('A', { state: 'paused' }) } }, 'A')).toBe(
      false,
    );
    /* Off-stage the busy cache is never polled, so it goes stale: it does not count. */
    expect(selectCastIdentityPaused({ ...base, bookBusy: { busyByBook: { A: ['analysis'] } } }, 'A')).toBe(false);
    const onA = { ...base, ui: { stage: { kind: 'ready', bookId: 'A' } } };
    expect(selectCastIdentityPaused({ ...onA, cast: { analysisEra: { A: { epoch: 1 } } } }, 'A')).toBe(true);
    expect(selectCastIdentityPaused({ ...onA, bookBusy: { busyByBook: { A: ['analysis'] } } }, 'A')).toBe(true);
  });

  it('re-analyse A while it is open, go to #/voices, A ends: not paused for A', async () => {
    const store = makeStore();
    open(store, 'A');
    busy = { A: ['analysis'] };
    store.dispatch(analysisActions.setActiveStream(snap('A')));
    expect(selectCastIdentityPaused(store.getState(), 'A')).toBe(true);
    store.dispatch(uiActions.openVoices());
    store.dispatch(analysisActions.clearActiveStream());
    await runEnds(store);
    expect(selectCastIdentityPaused(store.getState(), 'A')).toBe(false);
  });

  it.each([
    ['#/voices', (s: Store) => s.dispatch(uiActions.openVoices())],
    ["another book's stage", (s: Store) => open(s, 'B')],
  ])('a 409 for A on %s toasts and latches nothing', async (_n, stage) => {
    const store = makeStore();
    stage(store);
    busy = { A: ['analysis'] };
    expect(store.dispatch(handleCastIdentityBusy('A', { code: 'book_busy' }))).toBe(true);
    await settle();
    expect(store.getState().notifications.toasts.map((t: { dedupeKey?: string }) => t.dedupeKey)).toEqual([
      'cast-read-only',
    ]);
    expect(era(store, 'A')).toBeUndefined();
    expect(api.getBookBusy).not.toHaveBeenCalledWith('A');
    await runEnds(store);
    expect(selectCastReadOnly(store.getState(), 'A')).toBe(false);
    expect(selectCastIdentityPaused(store.getState(), 'A')).toBe(false);
  });

  it('control: on A the same 409 latches the era and releases it after the busy-checked re-read', async () => {
    const store = makeStore();
    open(store, 'A');
    busy = { A: ['analysis'] };
    store.dispatch(handleCastIdentityBusy('A', { code: 'book_busy' }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(era(store, 'A')).toBeDefined();
    expect(selectCastIdentityPaused(store.getState(), 'A')).toBe(true);
    await runEnds(store);
    expect(era(store, 'A')).toBeUndefined();
    expect(selectCastIdentityPaused(store.getState(), 'A')).toBe(false);
  });
});

describe('the per-book era (B1)', () => {
  it("the era is per book; analysis applies latch only their payload's book", async () => {
    /* R5 — the book is the one the apply names (meta), else the one the
       analysis stream names, else the open book. Payloads carry no bookId. */
    busy = { A: ['analysis'], B: ['analysis'] };
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    store.dispatch(castActions.replaceLiveRoster([char('wren'), char('kestrel')]));
    expect(era(store, 'A')).toEqual({ epoch: 1 });
    expect(era(store, 'B')).toBeUndefined();
    /* A plain mergeCharacters is not an analysis apply. */
    store.dispatch(castActions.mergeCharacters([char('wren')]));
    expect(era(store, 'A')).toEqual({ epoch: 1 });
    store.dispatch(castActions.mergeCharacters([char('wren')], { fromAnalysis: true }));
    expect(era(store, 'A')).toEqual({ epoch: 2 });
    store.dispatch(castActions.hydrateFromAnalysis({ characters: [char('wren')] } as never));
    expect(era(store, 'A')).toEqual({ epoch: 3 });
    /* The stream's book wins over the open one. */
    store.dispatch(analysisActions.applyExternalAnalysisSnapshot(snap('B', { state: 'paused' })));
    store.dispatch(castActions.replaceLiveRoster([char('owl')]));
    expect(era(store, 'B')).toEqual({ epoch: 1 });
    expect(era(store, 'A')).toEqual({ epoch: 3 });
    /* An apply for another book latches that book and never lands in the
       open book's slice. */
    store.dispatch(castActions.mergeCharacters([char('heron')], { fromAnalysis: true, bookId: 'C' }));
    expect(era(store, 'C')).toEqual({ epoch: 1 });
    expect(store.getState().cast.characters.map((c) => c.id)).not.toContain('heron');
    expect(store.getState().cast.characters.map((c) => c.id)).not.toContain('owl');
    await settle();
  });

  it('B1: re-analyse A, open B, then A ends — B is editable, B\'s slice never holds A\'s cast, and no PUT reaches B carrying A\'s roster', async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren')] } });
    disk.seed('B', { state: {}, cast: { characters: [char('bee')] } });
    busy = { A: ['analysis'] };
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    store.dispatch(analysisActions.setActiveStream(snap('A')));
    store.dispatch(castActions.replaceLiveRoster([char('wren'), char('kestrel')]));
    expect(selectCastReadOnly(store.getState(), 'A')).toBe(true);

    open(store, 'B', [char('bee')]);
    /* B's resets (hydrateCharacters) neither clear nor move A's era. */
    expect(era(store, 'A')).toEqual({ epoch: 2 });
    expect(era(store, 'B')).toBeUndefined();
    /* From B's hydrate on, B's slice is B's. */
    const bRosters: string[][] = [store.getState().cast.characters.map((c) => c.id)];
    store.subscribe(() => bRosters.push(store.getState().cast.characters.map((c) => c.id)));
    /* A late apply of A's run while B is open. */
    store.dispatch(castActions.mergeCharacters([char('kestrel')], { fromAnalysis: true, bookId: 'A' }));
    expect(selectCastReadOnly(store.getState(), 'B')).toBe(false);
    expect(era(store, 'A')).toBeDefined();

    store.dispatch(castActions.setCharacters([char('bee'), char('wasp')]));
    await vi.advanceTimersByTimeAsync(600);

    /* A ends. */
    busy = {};
    store.dispatch(analysisActions.clearActiveStream());
    await vi.advanceTimersByTimeAsync(60_000);

    expect(selectCastReadOnly(store.getState(), 'B')).toBe(false);
    expect(store.getState().notifications.toasts).toHaveLength(0);
    expect(disk.books.get('B')!.cast).toEqual({ characters: [char('bee'), char('wasp')] });
    for (const put of disk.log.filter((p) => p.bookId === 'B')) {
      const ids = ((put.patch.characters as Character[]) ?? []).map((c) => c.id);
      expect(ids).not.toContain('wren');
      expect(ids).not.toContain('kestrel');
    }
    for (const ids of bRosters) {
      expect(ids).not.toContain('wren');
      expect(ids).not.toContain('kestrel');
    }
    /* A is not open: nothing re-read it, and its era waits for its next open. */
    expect(api.getBookState).not.toHaveBeenCalled();
    expect(era(store, 'A')).toBeDefined();
    expect(era(store, 'B')).toBeUndefined();
  });
});

describe('the release is state-driven (B2)', () => {
  type Exit = { name: string; start?: AnalysisStreamSnapshot; exit: (s: Store) => void; reload?: boolean };
  const exits: Exit[] = [
    { name: 'pause', exit: (s) => s.dispatch(analysisActions.setPaused({ manuscriptId: 'm-A' })) },
    {
      name: 'subset cancel',
      start: snap('A', { kind: 'subset', subsetChapterIds: [3] }),
      exit: (s) => s.dispatch(analysisActions.clearActiveStream()),
    },
    {
      name: 'stream_no_result',
      exit: (s) =>
        s.dispatch(analysisActions.setHalted({ manuscriptId: 'm-A', code: ANALYSIS_STREAM_NO_RESULT, message: 'x' })),
    },
    /* The stream middleware turns an `aborted` stream into setPaused. */
    { name: 'aborted', exit: (s) => s.dispatch(analysisActions.setPaused({ manuscriptId: 'm-A' })) },
    { name: 'reload mid-run', reload: true, exit: (s) => s.dispatch(analysisActions.clearActiveStream()) },
    {
      name: 'a stale paused snapshot',
      exit: (s) => s.dispatch(analysisActions.setActiveStream(snap('A', { state: 'paused' }))),
    },
  ];

  it.each(exits)(
    "pause, subset cancel, stream_no_result, aborted, reload mid-run and a stale paused snapshot each release only once busy has no 'analysis' — $name",
    async ({ start, exit, reload }) => {
      disk.seed('A', { state: {}, cast: { characters: [char('wren'), char('kestrel')] } });
      busy = { A: ['analysis'] };
      const store = makeStore();
      open(store, 'A', [char('wren')]);
      /* A reload sets the server's running snapshot (layout.tsx); a live run
         also streams a roster. */
      store.dispatch(analysisActions.setActiveStream(start ?? snap('A')));
      if (!reload) store.dispatch(castActions.replaceLiveRoster([char('wren'), char('kestrel')]));
      expect(era(store, 'A')).toBeDefined();

      exit(store);
      /* The server still lists the job (it drains after a Pause). */
      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.getBookBusy).toHaveBeenCalled();
      expect(api.getBookState).not.toHaveBeenCalled();
      expect(selectCastReadOnly(store.getState(), 'A')).toBe(true);

      busy = {};
      await vi.advanceTimersByTimeAsync(30_000);
      expect(api.getBookState).toHaveBeenCalledTimes(1);
      expect(era(store, 'A')).toBeUndefined();
      expect(selectCastReadOnly(store.getState(), 'A')).toBe(false);
      expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['wren', 'kestrel']);
    },
  );

  it('stream_no_result plus busy [] — the stale running snapshot is halted locally, the gate releases, exactly one read (R30)', async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren'), char('kestrel')] } });
    busy = { A: ['analysis'] };
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    /* A confirmed run whose stream closed on stream_no_result: the snapshot
       stays `running`, and no live connection feeds it. */
    store.dispatch(analysisActions.setActiveStream(snap('A', { serverConfirmed: true })));
    store.dispatch(castActions.replaceLiveRoster([char('wren'), char('kestrel')]));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(selectCastReadOnly(store.getState(), 'A')).toBe(true);
    expect(store.getState().analysis.activeStream?.state).toBe('running');
    busy = {};
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.getState().analysis.activeStream).toMatchObject({ state: 'halted', haltCode: ANALYSIS_STREAM_FAILED });
    expect(api.getBookState).toHaveBeenCalledTimes(1);
    expect(era(store, 'A')).toBeUndefined();
    expect(selectCastReadOnly(store.getState(), 'A')).toBe(false);
    expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['wren', 'kestrel']);
  });

  it('an unconfirmed running snapshot (the click-to-registration window) is never halted by busy []', async () => {
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    store.dispatch(analysisActions.setActiveStream(snap('A')));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.getBookBusy).toHaveBeenCalled();
    expect(store.getState().analysis.activeStream?.state).toBe('running');
    expect(selectCastReadOnly(store.getState(), 'A')).toBe(true);
    expect(api.getBookState).not.toHaveBeenCalled();
  });

  it('an analysis apply after the re-hydrate was issued moves the epoch; the re-hydrate re-runs', async () => {
    /* Round 1 Minor 4 — the held read answers with the disk as it was when
       it was issued, and that stale roster must never reach the slice. */
    disk.seed('A', { state: {}, cast: { characters: [char('wren')] } });
    const store = makeStore();
    open(store, 'A', []);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const read = api.getBookState.getMockImplementation()!;
    api.getBookState.mockImplementationOnce((id: string) => {
      const pre = read(id);
      return held.then(() => pre);
    });
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    await settle();
    expect(api.getBookState).toHaveBeenCalledTimes(1);

    /* A late apply lands while the read is out, and disk moves on. */
    store.dispatch(castActions.replaceLiveRoster([char('wren'), char('kestrel')]));
    const rosters: string[][] = [];
    store.subscribe(() => rosters.push(store.getState().cast.characters.map((c) => c.id)));
    disk.write('A', 'cast', { characters: [char('wren'), char('kestrel'), char('owl')] });
    release();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(api.getBookState).toHaveBeenCalledTimes(2);
    for (const ids of rosters) expect(ids).not.toEqual(['wren']);
    expect(era(store, 'A')).toBeUndefined();
    expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['wren', 'kestrel', 'owl']);
  });

  it('an apply during the busy check moves the epoch; the re-hydrate checks again before it reads (one read)', async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren'), char('kestrel')] } });
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    let answer!: (k: string[]) => void;
    api.getBookBusy.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    /* An explicit re-read (a failed merge, a 409) joins the held busy check. */
    const done = store.dispatch(rehydrateCastAfterAnalysis('A'));
    await settle();
    store.dispatch(castActions.replaceLiveRoster([char('wren'), char('kestrel')]));
    answer([]);
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(api.getBookState).toHaveBeenCalledTimes(1);
    expect(era(store, 'A')).toBeUndefined();
  });

  it('the re-hydrate is single-flight per book, and for a book that is not open only clears its era (R26)', async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren')] } });
    const store = makeStore();
    open(store, 'B');
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    const p1 = store.dispatch(rehydrateCastAfterAnalysis('A'));
    const p2 = store.dispatch(rehydrateCastAfterAnalysis('A'));
    expect(p2).toBe(p1);
    await vi.advanceTimersByTimeAsync(1_000);
    await p1;
    expect(era(store, 'A')).toBeUndefined();
    expect(api.getBookState).not.toHaveBeenCalled();
    expect(api.getBookBusy).toHaveBeenCalledTimes(1);
  });

  /* #4098 — the re-read also restores the manuscript slice. */
  const sent = (text: string) => ({ chapterId: 1, id: 1, text }) as never;
  const bookState = (bookId: string) => ({ bookId, manuscriptId: `m-${bookId}`, title: bookId }) as never;
  const holdEdit = (store: Store, bookId: string, text: string) =>
    store.dispatch(
      manuscriptActions.hydrateFromBookState({ state: bookState(bookId), sentences: [sent(text)] }),
    );
  const manuscriptRead = (bookId: string, text: string) => ({
    state: bookState(bookId),
    cast: { characters: [char('wren'), char('kestrel')] },
    manuscriptEdits: { sentences: [sent(text)], mergedAwayKeys: ['1:9'] },
  });

  it('G1/G3 — the re-read restores the manuscript and the cast from ONE response, sending no manuscript PUT', async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren')] } });
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    holdEdit(store, 'A', 'edited mid-run');
    api.getBookState.mockImplementationOnce(async () => manuscriptRead('A', 'persisted by the run') as never);
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    busy = { A: [] };
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.getBookState).toHaveBeenCalledTimes(1);
    const m = store.getState().manuscript;
    expect(m.sentences.map((x) => x.text)).toEqual(['persisted by the run']);
    expect(m.mergedAwayKeys).toEqual(['1:9']);
    expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['wren', 'kestrel']);
    expect(era(store, 'A')).toBeUndefined();
    expect(api.putBookState.mock.calls.filter(([, req]) => req.slice === 'manuscript')).toEqual([]);
  });

  it('G2 — slices that moved to another book while the read was out never receive the old book’s sentences', async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren')] } });
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    let answer!: (v: unknown) => void;
    api.getBookState.mockImplementationOnce(() => new Promise((r) => (answer = r)) as never);
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    busy = { A: [] };
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.getBookState).toHaveBeenCalledTimes(1);
    store.dispatch(manuscriptActions.resetForBook('B'));
    answer(manuscriptRead('A', 'A disk text'));
    await vi.advanceTimersByTimeAsync(5_000);
    const m = store.getState().manuscript;
    expect(m.bookId).toBe('B');
    expect(m.sentences).toEqual([]);
  });

  /* #7044 — this re-read replaces the sentences on screen, so it ends the mark a
     failed chapter change left; kept, the next save would be refused as out of date. */
  it('#7044 — after the re-read a sentence save carries no base from a failed chapter change', async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren')] } });
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    const readSeq = store.dispatch(beginFullRead('A') as never) as unknown as number;
    store.dispatch(learnSliceRevisions('A', { manuscript: { sentences: 'rev1' } }, readSeq));
    store.dispatch(noteFailedChapterChange('A'));
    api.getBookState.mockImplementationOnce(async () => manuscriptRead('A', 'persisted by the run') as never);
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    busy = { A: [] };
    await vi.advanceTimersByTimeAsync(5_000);
    api.putBookState.mockReset().mockResolvedValue(undefined);
    store.dispatch(manuscriptActions.setSentenceText({ chapterId: 1, sentenceId: 1, text: 'after' }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(api.putBookState).toHaveBeenCalledTimes(1);
    expect(api.putBookState.mock.calls[0][1].baseRevision).toBeUndefined();
  });

  /* A page that knows the sentences' revision, and an analysis that then rewrites them. */
  function analysed(read?: () => Promise<unknown>) {
    disk.seed('A', {
      state: {},
      cast: { characters: [char('wren')] },
      manuscript: { sentences: [sent('before the run')] },
    });
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    holdEdit(store, 'A', 'before the run');
    const readSeq = store.dispatch(beginFullRead('A') as never) as unknown as number;
    store.dispatch(learnSliceRevisions('A', disk.revisions('A'), readSeq, ['manuscript']));
    disk.write('A', 'manuscript', { sentences: [sent('persisted by the run')] });
    const answer = () => ({
      ...manuscriptRead('A', 'persisted by the run'),
      manuscriptEdits: disk.content('A', 'manuscript'),
      sliceRevisions: disk.revisions('A'),
    });
    api.getBookState.mockImplementationOnce((read ?? (async () => answer())) as never);
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    busy = { A: [] };
    return { store, answer };
  }
  const editAfter = async (store: Store) => {
    store.dispatch(manuscriptActions.setSentenceText({ chapterId: 1, sentenceId: 1, text: 'after' }));
    await vi.advanceTimersByTimeAsync(1_000);
  };
  const onDisk = () => (disk.content('A', 'manuscript')?.sentences as { text: string }[]).map((x) => x.text);

  it('#7044 — after an analysis, a failed chapter change and an edit, the edit is saved', async () => {
    const { store } = analysed();
    await vi.advanceTimersByTimeAsync(5_000);
    store.dispatch(noteFailedChapterChange('A'));
    await editAfter(store);
    expect(onDisk()).toEqual(['after']);
  });

  it('#7044 — an edit made while that read is in flight is not sent, and the next one is saved', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { store, answer } = analysed(async () => {
      await held;
      return answer();
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await editAfter(store);
    expect(api.putBookState).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(1_000);
    store.dispatch(noteFailedChapterChange('A'));
    await editAfter(store);
    expect(onDisk()).toEqual(['after']);
  });

  it('#7044 — a change that failed while that read was out keeps the page on its old revision', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { store, answer } = analysed(async () => {
      await held;
      return answer();
    });
    await vi.advanceTimersByTimeAsync(5_000);
    store.dispatch(noteFailedChapterChange('A'));
    release();
    await vi.advanceTimersByTimeAsync(1_000);
    await editAfter(store);
    expect(onDisk()).toEqual(['persisted by the run']);
  });

  it('#7044 — a read that brings no sentences replaces none, so the page keeps its mark', async () => {
    const { store } = analysed(async () => ({
      ...manuscriptRead('A', ''),
      manuscriptEdits: null,
      sliceRevisions: { manuscript: { sentences: 'no file' } },
    }));
    store.dispatch(noteFailedChapterChange('A'));
    await vi.advanceTimersByTimeAsync(5_000);
    api.putBookState.mockReset().mockResolvedValue(undefined);
    await editAfter(store);
    expect(api.putBookState.mock.calls[0][1].baseRevision?.sentences).toContain('before the run');
  });

  it('G4 — while busy still lists analysis the manuscript is not re-read and the era stands', async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren')] } });
    busy = { A: ['analysis'] };
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    holdEdit(store, 'A', 'edited mid-run');
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(api.getBookState).not.toHaveBeenCalled();
    expect(store.getState().manuscript.sentences.map((x) => x.text)).toEqual(['edited mid-run']);
    expect(era(store, 'A')).toBeDefined();
  });
});

describe('the era waits for the open book read (round 1, Important 1)', () => {
  it('while the stage names the book but its full read is still out, the era is not cleared; then exactly one gate read', async () => {
    disk.seed('X', { state: {}, cast: { characters: [char('wren'), char('kestrel')] } });
    const store = makeStore();
    open(store, 'W', [char('owl')]);
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'X' }));
    /* openBook(X): the stage names X; Layout's read of X is still out, so
       the slices hold W. The busy reply is [] meanwhile. */
    store.dispatch(uiActions.openBook({ id: 'X', status: 'voices_pending' }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.getBookBusy).toHaveBeenCalledWith('X');
    expect(era(store, 'X')).toBeDefined();
    expect(api.getBookState).not.toHaveBeenCalled();
    expect(selectCastReadOnly(store.getState(), 'X')).toBe(true);
    /* Layout's read lands, carrying a cast from before the job's persist. */
    resetBookSlices(store.dispatch, 'X');
    store.dispatch(castActions.hydrateCharacters([char('wren')]));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(api.getBookState).toHaveBeenCalledTimes(1);
    expect(era(store, 'X')).toBeUndefined();
    expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['wren', 'kestrel']);
  });
});

describe('one flight, and nothing left running (round 1, Minor 5)', () => {
  it('a 409 and the gate listener land on one re-hydrate flight: exactly one read', async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren')] } });
    busy = { A: ['analysis'] };
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    store.dispatch(castActions.setCharacters([char('wren'), char('lark')]));
    disk.refuseNext('book_busy', (_id, req) => req.slice === 'cast');
    /* The gate rises on an era alone (another route saw the run). */
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(disk.log.filter((p) => p.slice === 'cast').map((p) => p.outcome)).toEqual(['refused']);
    busy = {};
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.getBookState).toHaveBeenCalledTimes(1);
    expect(era(store, 'A')).toBeUndefined();
  });

  it('no timers survive a book switch, and the switched-away book is not asked again', async () => {
    busy = { A: ['analysis'] };
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    store.dispatch(castActions.latchAnalysisEra({ bookId: 'A' }));
    await vi.advanceTimersByTimeAsync(5_000);
    const asked = api.getBookBusy.mock.calls.filter(([id]) => id === 'A').length;
    expect(asked).toBeGreaterThan(1);
    open(store, 'B');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.getBookBusy.mock.calls.filter(([id]) => id === 'A').length).toBe(asked);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('R5 — an apply names its own book (round 1, Minor 2)', () => {
  it("another tab's run of A never retargets this tab's own roster for B", () => {
    const store = makeStore();
    open(store, 'B', [char('bee')]);
    /* Tab 2 runs A: its snapshot is mirrored here. */
    store.dispatch(analysisActions.applyExternalAnalysisSnapshot(snap('A')));
    /* Tab 1's own run of B streams its roster. */
    store.dispatch(castActions.replaceLiveRoster([char('bee'), char('wasp')], { bookId: 'B' }));
    store.dispatch(castActions.hydrateFromAnalysis({ characters: [char('bee'), char('wasp')] } as never, { bookId: 'B' }));
    expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['bee', 'wasp']);
    expect(era(store, 'B')).toEqual({ epoch: 2 });
    expect(era(store, 'A')).toBeUndefined();
  });
});

describe('gate-up flushes, never withholds (B3)', () => {
  it('B3 lands: a unit queued just before the gate flushes and lands before the job registers', async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren')] } });
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    store.dispatch(castActions.setCharacters([char('wren'), char('lark')]));
    /* The analysis starts: the gate goes up and the queued unit goes now. */
    store.dispatch(analysisActions.setActiveStream(snap('A')));
    await settle();
    /* The job registers: every later cast PUT is refused. */
    disk.refuseNext('book_busy', (_id, req) => req.slice === 'cast');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(disk.books.get('A')!.cast).toEqual({ characters: [char('wren'), char('lark')] });
    expect(disk.log.filter((p) => p.slice === 'cast').map((p) => p.outcome)).toEqual(['ok']);
  });

  /* PR #4103 pass 1 C1 — a save kept after its transport retries ran out (#3421) is sent by
     the gate-rise flush too, not dropped: it lands before the job registers, or meets it. */
  const keepUnit = async (store: Store) => {
    disk.failNext(4, (_id, req) => req.slice === 'cast');
    store.dispatch(castActions.setCharacters([char('wren'), char('lark')]));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(disk.log.filter((p) => p.slice === 'cast').map((p) => p.outcome)).toEqual(['503', '503', '503', '503']);
  };
  const readOnlyToasts = (store: Store) =>
    store.getState().notifications.toasts.filter((t: { dedupeKey?: string }) => t.dedupeKey === 'cast-read-only');

  it('B3 kept (C1): a kept unit is sent by the gate-rise flush and lands; no "wasn\'t saved" toast', async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren')] } });
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    await keepUnit(store);
    store.dispatch(analysisActions.setActiveStream(snap('A')));
    await settle();
    disk.refuseNext('book_busy', (_id, req) => req.slice === 'cast');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(disk.log.filter((p) => p.slice === 'cast').map((p) => p.outcome)).toEqual(['503', '503', '503', '503', 'ok']);
    expect(disk.books.get('A')!.cast).toEqual({ characters: [char('wren'), char('lark')] });
    expect(readOnlyToasts(store)).toHaveLength(0);
  });

  it('B3 kept 409 (C1): a kept unit that meets the job takes the busy path — sent once, refused, toasted, era latched', async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren')] } });
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    await keepUnit(store);
    disk.refuseNext('book_busy', (_id, req) => req.slice === 'cast');
    busy = { A: ['analysis'] };
    store.dispatch(analysisActions.setActiveStream(snap('A')));
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(disk.log.filter((p) => p.slice === 'cast').map((p) => p.outcome)).toEqual(['503', '503', '503', '503', 'refused']);
    expect(disk.books.get('A')!.cast).toEqual({ characters: [char('wren')] });
    /* The existing busy toast (the server's sentence until the busy cache lists the analysis). */
    const busyToasts = store
      .getState()
      .notifications.toasts.filter((t: { dedupeKey?: string }) => t.dedupeKey === 'cast-read-only' || t.dedupeKey === 'cast-persist-busy:A');
    expect(busyToasts).toHaveLength(1);
    expect(era(store, 'A')).toBeDefined();
  });

  it("B3 409: a unit that meets the job gets the 409 — toast, era latched, and the run's added rows survive the re-hydrate", async () => {
    disk.seed('A', { state: {}, cast: { characters: [char('wren')] } });
    const store = makeStore();
    open(store, 'A', [char('wren')]);
    store.dispatch(castActions.setCharacters([char('wren'), char('lark')]));
    /* The job registered before the flush reached the server. */
    disk.refuseNext('book_busy', (_id, req) => req.slice === 'cast');
    busy = { A: ['analysis'] };
    store.dispatch(analysisActions.setActiveStream(snap('A')));
    await settle();
    expect(disk.log.filter((p) => p.slice === 'cast').map((p) => p.outcome)).toEqual(['refused']);
    expect(store.getState().notifications.toasts).toHaveLength(1);
    expect(era(store, 'A')).toBeDefined();

    /* The run adds a row, then ends. */
    disk.write('A', 'cast', { characters: [char('wren'), char('kestrel')] });
    busy = {};
    store.dispatch(analysisActions.clearActiveStream());
    await vi.advanceTimersByTimeAsync(5_000);

    expect(store.getState().cast.characters.map((c) => c.id)).toEqual(['wren', 'kestrel']);
    expect(era(store, 'A')).toBeUndefined();
    expect(disk.books.get('A')!.cast).toEqual({ characters: [char('wren'), char('kestrel')] });
    expect(disk.log.filter((p) => p.slice === 'cast')).toHaveLength(1);
  });
});

describe('an analysis apply is judged against the book the slices hold (#3519)', () => {
  it.each([
    { name: 'the pair names B and the manuscript slice A', pair: 'B', slice: 'A', lands: false },
    { name: 'the pair names A and the manuscript slice B', pair: 'A', slice: 'B', lands: true },
    { name: 'a reload left the pair empty and restored B', pair: null, slice: 'B', lands: false },
  ])("A's roster, when $name", async ({ pair, slice, lands }) => {
    const store = makeStore({
      loadedBook: loadedPair({ bookId: pair }),
      manuscript: { ...manuscriptSlice.getInitialState(), bookId: slice },
    });
    store.dispatch(castActions.mergeCharacters([char('heron')], { fromAnalysis: true, bookId: 'A' }));
    expect(store.getState().cast.characters.some((c) => c.id === 'heron')).toBe(lands);
    expect(era(store, 'A')).toBeDefined();
    await settle();
  });
});
