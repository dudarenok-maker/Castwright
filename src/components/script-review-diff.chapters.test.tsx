/* #7120 — line numbers restart in every chapter, so a suggestion must change the
   line of its own chapter. Driven through the real window and the real store. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { uiSlice } from '../store/ui-slice';
import { manuscriptSlice } from '../store/manuscript-slice';
import { castSlice } from '../store/cast-slice';
import { changeLogSlice } from '../store/change-log-slice';
import { notificationsSlice } from '../store/notifications-slice';
import {
  scriptReviewSlice,
  scriptReviewActions,
  opKey,
  type ReviewOpWithChapter,
} from '../store/script-review-slice';
import { runReviewScript, hydrateScriptReview } from '../store/script-review-thunk';
import { loadedPair } from '../store/loaded-book-slice.test-helpers';
import { api, type ReviewScriptOpts } from '../lib/api';
import { ScriptReviewDiff } from './script-review-diff';

type Line = {
  id: number;
  chapterId: number;
  text: string;
  characterId: string;
  emotion?: string;
  instruct?: string;
  vocalization?: boolean;
  excludeFromSynthesis?: boolean;
};

/* The same twelve lines, numbers and all, in each of three chapters. */
const CHAPTER: Omit<Line, 'chapterId'>[] = [
  { id: 1, text: '[soft] Hello.', characterId: 'narr' },
  { id: 2, text: 'He waited. Then left.', characterId: 'narr' },
  { id: 3, text: 'He said "Go now" and left.', characterId: 'narr' },
  { id: 4, text: 'Rain fell', characterId: 'narr' },
  { id: 5, text: 'on the roof.', characterId: 'narr' },
  { id: 6, text: 'Fine.', characterId: 'ann', instruct: 'flat' },
  { id: 7, text: 'No.', characterId: 'ann' },
  { id: 8, text: 'Yes.', characterId: 'ann' },
  { id: 9, text: 'Who, me?', characterId: 'ann' },
  { id: 10, text: 'p. 42', characterId: 'narr' },
  { id: 11, text: 'Hahaha.', characterId: 'ann', vocalization: true },
  { id: 12, text: 'The end.', characterId: 'narr' },
];
const BOOK: Line[] = [1, 2, 3].flatMap((chapterId) => CHAPTER.map((l) => ({ ...l, chapterId })));

const CAST = [
  { id: 'narr', name: 'Narrator' },
  { id: 'ann', name: 'Ann' },
  { id: 'bob', name: 'Bob' },
];

type Change = (line: Line) => Partial<Line>[];
interface Kind {
  name: string;
  op: ReviewOpWithChapter['op'];
  id: number;
  extra?: Partial<ReviewOpWithChapter>;
  /** What the named lines become; [] removes a line. */
  changes: Record<number, Change>;
  newSpeaker?: boolean;
  /** An instruction alone changes no text, so it marks no chapter as changed. */
  keepsAudio?: boolean;
}

const KINDS: Kind[] = [
  {
    name: 'strip tag',
    op: 'strip_tag',
    id: 1,
    extra: { newText: 'Hello.' },
    changes: { 1: () => [{ text: 'Hello.' }] },
  },
  {
    name: 'split',
    op: 'split',
    id: 2,
    extra: { anchor: 'He waited.', pieceCharacterIds: ['narr', 'bob'] },
    changes: {
      2: () => [{ text: 'He waited.' }, { text: ' Then left.', characterId: 'bob' }],
    },
  },
  {
    name: 'extract dialogue',
    op: 'extract_dialogue',
    id: 3,
    extra: { anchor: 'He said', anchorEnd: '"Go now"', pieceCharacterIds: ['narr', 'bob', 'narr'] },
    changes: {
      3: () => [
        { text: 'He said' },
        { text: ' "Go now"', characterId: 'bob' },
        { text: ' and left.' },
      ],
    },
  },
  {
    name: 'join',
    op: 'merge',
    id: 4,
    extra: { mergeIds: [4, 5] },
    changes: { 4: () => [{ text: 'Rain fell on the roof.' }], 5: () => [] },
  },
  {
    name: 'instruction',
    op: 'validate_instruct',
    id: 6,
    extra: { newInstruct: 'warm' },
    changes: { 6: () => [{ instruct: 'warm' }] },
    keepsAudio: true,
  },
  {
    name: 'emotion',
    op: 'fix_emotion',
    id: 7,
    extra: { emotion: 'angry' },
    changes: { 7: () => [{ emotion: 'angry' }] },
  },
  {
    name: 'speaker',
    op: 'reattribute',
    id: 8,
    extra: { characterId: 'bob' },
    changes: { 8: () => [{ characterId: 'bob' }] },
  },
  {
    name: 'new speaker',
    op: 'reattribute',
    id: 9,
    extra: { proposed: { name: 'Ferra' } },
    changes: { 9: () => [{ characterId: 'ferra' }] },
    newSpeaker: true,
  },
  {
    name: 'not part of the story',
    op: 'flag_nonstory',
    id: 10,
    changes: { 10: () => [{ excludeFromSynthesis: true }] },
  },
  {
    name: 'vocalisation text',
    op: 'validate_instruct',
    id: 11,
    extra: { newVocalizationText: 'Ha ha ha.', vocalization: true },
    changes: { 11: () => [{ text: 'Ha ha ha.' }] },
  },
];

const suggestion = (k: Kind, chapterId: number): ReviewOpWithChapter => ({
  chapterId,
  id: k.id,
  op: k.op,
  rationale: 'r',
  ...k.extra,
});

/* Compare what a line says and how it is read, not ids or bookkeeping a split or join adds. */
const view = (l: Partial<Line>) => ({
  chapterId: l.chapterId,
  text: l.text,
  characterId: l.characterId,
  emotion: l.emotion,
  instruct: l.instruct,
  excludeFromSynthesis: !!l.excludeFromSynthesis,
});

function expectedBook(kinds: Kind[], chapterId: number, book: Line[] = BOOK) {
  return book.flatMap((line) => {
    const change =
      line.chapterId === chapterId
        ? kinds.map((k) => k.changes[line.id]).find(Boolean)
        : undefined;
    return change ? change(line).map((c) => view({ ...line, ...c })) : [view(line)];
  });
}

function makeStore(book: Line[] = BOOK) {
  return configureStore({
    reducer: {
      loadedBook: () => loadedPair({ bookId: 'bk', manuscriptId: 'm' }),
      ui: uiSlice.reducer,
      manuscript: manuscriptSlice.reducer,
      cast: castSlice.reducer,
      scriptReview: scriptReviewSlice.reducer,
      changeLog: changeLogSlice.reducer,
      notifications: notificationsSlice.reducer,
    },
    preloadedState: {
      ui: {
        ...uiSlice.getInitialState(),
        stage: {
          kind: 'ready',
          bookId: 'bk',
          view: 'manuscript',
          currentChapterId: 1,
          openProfileId: null,
        } as never,
      },
      manuscript: { ...manuscriptSlice.getInitialState(), sentences: book as never },
      cast: { ...castSlice.getInitialState(), characters: CAST as never },
    },
  });
}
type Store = ReturnType<typeof makeStore>;

const seed = (store: Store, ops: ReviewOpWithChapter[]) =>
  store.dispatch(
    scriptReviewActions.setReview({
      bookId: 'bk',
      ops,
      unappliable: [],
      manuscriptId: 'm',
      versionByChapter: { 1: 1, 2: 1, 3: 1 },
    }),
  );

const linesOf = (store: Store) => (store.getState().manuscript.sentences as Line[]).map(view);
const staleChapters = (store: Store) => [
  ...new Set(
    store
      .getState()
      .changeLog.events.filter((e) => e.type === 'boundary_move')
      .map((e) => e.chapterId),
  ),
];

/** Tick every suggestion, press Apply, and answer the new-speaker form if it opens. */
async function applyAll(store: Store, newSpeaker = false) {
  render(
    <Provider store={store}>
      <ScriptReviewDiff bookId="bk" />
    </Provider>,
  );
  const bucket = store.getState().scriptReview.byBook.bk!;
  act(() => {
    store.dispatch(
      scriptReviewActions.toggleKeys({
        bookId: 'bk',
        keys: bucket.ops.map((o) => opKey(o.chapterId, o.id, o.op)),
        value: true,
      }),
    );
  });
  fireEvent.click(screen.getByTestId('apply-button'));
  if (newSpeaker) {
    fireEvent.click(screen.getByTestId('create-character-submit'));
    await waitFor(() => expect(screen.queryByTestId('confirm-reattribute')).not.toBeInTheDocument());
  }
}

beforeEach(() => {
  vi.spyOn(api, 'resolveScriptReviewOps').mockResolvedValue({ ok: true });
  vi.spyOn(api, 'patchScriptReviewSelection').mockResolvedValue({ ok: true } as never);
  vi.spyOn(api, 'createCharacter').mockResolvedValue({
    character: { id: 'ferra', name: 'Ferra' },
  } as never);
});
afterEach(() => vi.restoreAllMocks());

describe('#7120 — a suggestion changes the line of its own chapter', () => {
  it('reproduction: a suggestion for chapter 1 leaves chapter 3 alone', async () => {
    const store = makeStore();
    seed(store, [suggestion(KINDS[0], 1)]);
    await applyAll(store);
    const text = (chapterId: number) =>
      (store.getState().manuscript.sentences as Line[]).find(
        (s) => s.chapterId === chapterId && s.id === 1,
      )!.text;
    expect(text(3)).toBe('[soft] Hello.');
    expect(text(1)).toBe('Hello.');
  });

  it.each(KINDS.map((k) => [k.name, k] as const))('%s, alone', async (_name, kind) => {
    const store = makeStore();
    seed(store, [suggestion(kind, 1)]);
    await applyAll(store, kind.newSpeaker);
    expect(linesOf(store)).toEqual(expectedBook([kind], 1));
    expect(staleChapters(store)).toEqual(kind.keepsAudio ? [] : [1]);
  });

  it('all kinds together', async () => {
    const store = makeStore();
    seed(
      store,
      KINDS.map((k) => suggestion(k, 2)),
    );
    await applyAll(store, true);
    expect(linesOf(store)).toEqual(expectedBook(KINDS, 2));
    expect(staleChapters(store)).toEqual([2]);
  });

  it('the same numbers in two chapters do not block each other', async () => {
    const byName = (name: string) => KINDS.find((k) => k.name === name)!;
    // A split and an emotion on line 2, a join on 4+5, and two rewrites of line 11's text.
    const emotionOn2: Kind = {
      ...byName('emotion'),
      id: 2,
      changes: { 2: () => [{ emotion: 'angry' }] },
    };
    const stripOn11: Kind = {
      ...byName('strip tag'),
      id: 11,
      extra: { newText: 'Heh.' },
      changes: { 11: () => [{ text: 'Heh.' }] },
    };
    const first = [byName('split'), byName('join'), stripOn11];
    const second = [emotionOn2, byName('join'), byName('vocalisation text')];
    const store = makeStore();
    seed(store, [
      ...first.map((k) => suggestion(k, 1)),
      ...second.map((k) => suggestion(k, 2)),
    ]);
    await applyAll(store);
    const afterFirst = expectedBook(first, 1);
    const expected = expectedBook(second, 2).map((line, i, all) =>
      line.chapterId === 1 ? undefined : all[i],
    );
    expect(linesOf(store)).toEqual([
      ...afterFirst.filter((l) => l.chapterId === 1),
      ...expected.filter((l) => l !== undefined),
    ]);
    expect(staleChapters(store).sort()).toEqual([1, 2]);
  });

  it('two suggestions for the same line still block each other', async () => {
    const split = KINDS.find((k) => k.name === 'split')!;
    const store = makeStore();
    seed(store, [suggestion(split, 2), { ...suggestion(split, 2), op: 'fix_emotion', emotion: 'sad' }]);
    await applyAll(store);
    expect(linesOf(store)).toEqual(expectedBook([split], 2));
  });

  it('a chapter without that line changes nothing, whatever other chapters hold', async () => {
    const book = [...BOOK, { id: 99, chapterId: 3, text: '[x] Only here.', characterId: 'narr' }];
    const store = makeStore(book);
    seed(store, [{ chapterId: 2, id: 99, op: 'strip_tag', newText: 'gone', rationale: 'r' }]);
    await applyAll(store);
    expect(linesOf(store)).toEqual(book.map(view));
    expect(staleChapters(store)).toEqual([]);
  });

  it.each([
    ['saved suggestions after a reload', 'reload'],
    ['a review of one chapter', 'one chapter'],
  ])('%s', async (_name, route) => {
    const store = makeStore();
    const kinds = KINDS.filter((k) => !k.newSpeaker);
    const ops = kinds.map((k) => suggestion(k, 1));
    if (route === 'reload') {
      vi.spyOn(api, 'getScriptReviewState').mockResolvedValue({
        kind: 'ledger',
        entries: {
          1: {
            manuscriptId: 'm',
            version: 1,
            ops: ops.map(({ chapterId: _c, ...op }) => op),
            selected: {},
            completedAt: '',
          },
        },
      } as never);
      await hydrateScriptReview('bk', {
        dispatch: store.dispatch,
        getState: store.getState as never,
        subscribe: store.subscribe,
      });
    } else {
      vi.spyOn(api, 'reviewScript').mockImplementation(
        async (_bookId: string, opts: ReviewScriptOpts = {}) => {
          opts.onOps?.({ chapterId: 1, ops: ops.map(({ chapterId: _c, ...op }) => op) });
          opts.onCheckpoint?.({ chapterId: 1, version: 1 });
          return { reviewedChapters: 1, totalOps: ops.length };
        },
      );
      await runReviewScript('bk', {
        dispatch: store.dispatch,
        wholeBook: false,
        chapterId: 1,
        sentences: BOOK,
        characterIds: new Set(CAST.map((c) => c.id)),
        manuscriptId: 'm',
      });
    }
    expect(store.getState().scriptReview.byBook.bk!.unappliable).toEqual([]);
    await applyAll(store);
    expect(linesOf(store)).toEqual(expectedBook(kinds, 1));
    expect(staleChapters(store)).toEqual([1]);
  });
});
