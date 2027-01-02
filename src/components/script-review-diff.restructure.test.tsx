/* #7120 / #7122 -- Apply on the saved list as the page reads it back: after a chapter change
   (the fixture is what the real route writes, see chapters-restructure.script-review.test.ts),
   and after a reload that follows an Apply. */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { uiSlice } from '../store/ui-slice';
import { manuscriptSlice } from '../store/manuscript-slice';
import { castSlice } from '../store/cast-slice';
import { changeLogSlice } from '../store/change-log-slice';
import { notificationsSlice } from '../store/notifications-slice';
import { scriptReviewSlice } from '../store/script-review-slice';
import { hydrateScriptReview } from '../store/script-review-thunk';
import { loadedPair } from '../store/loaded-book-slice.test-helpers';
import { api, type LedgerEntryDTO } from '../lib/api';
import { ScriptReviewDiff } from './script-review-diff';
import fixture from '../../server/src/routes/__fixtures__/script-review-restructure.json';

type Line = { id: number; chapterId: number; text: string; characterId: string };
type Op = { id: number; op: string; newText?: string; mergeIds?: number[]; anchor?: string };
type Entry = { version: number; ops: Op[]; selected: Record<string, boolean> };

/* The saved list, answering /state and /resolve as the server does. */
let saved: Record<string, Entry>;

beforeEach(() => {
  vi.spyOn(api, 'getScriptReviewState').mockImplementation(
    async () =>
      ({
        kind: 'ledger',
        entries: structuredClone(saved) as unknown as Record<string, LedgerEntryDTO>,
      }) as never,
  );
  vi.spyOn(api, 'resolveScriptReviewOps').mockImplementation(async (_book, w) => {
    const entry = saved[String(w.chapterId)]!;
    entry.ops = entry.ops.filter((o) => !w.appliedOpKeys.includes(`${w.chapterId}:${o.id}:${o.op}`));
    if (entry.ops.length === 0) delete saved[String(w.chapterId)];
    return { ok: true };
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** A page freshly loaded on `sentences`: the saved list read back, the window open. */
async function load(sentences: Line[]) {
  const store = configureStore({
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
      manuscript: { ...manuscriptSlice.getInitialState(), sentences: sentences as never },
      cast: { ...castSlice.getInitialState(), characters: [{ id: 'narr', name: 'Narrator' }] as never },
    },
  });
  await hydrateScriptReview('bk', {
    dispatch: store.dispatch as never,
    getState: store.getState as never,
    subscribe: store.subscribe,
  });
  render(
    <Provider store={store}>
      <ScriptReviewDiff bookId="bk" />
    </Provider>,
  );
  return store;
}
type Store = Awaited<ReturnType<typeof load>>;
const linesOf = (store: Store) => store.getState().manuscript.sentences as Line[];
const texts = (store: Store) => linesOf(store).map((l) => l.text);
const toasts = (store: Store) => store.getState().notifications.toasts.map((t) => t.message);

async function apply() {
  fireEvent.click(screen.getByTestId('apply-button'));
  await waitFor(() => expect(api.resolveScriptReviewOps).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 0));
}

describe('#7120 -- Apply after a chapter change changes the lines the suggestions were made for', () => {
  const ops = fixture.ops as unknown as Record<string, Op>;

  it.each(fixture.cases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const entries = c.entries as unknown as Record<
      string,
      { ops: Array<[string, number, number[]?]>; selected: Record<string, boolean> }
    >;
    saved = Object.fromEntries(
      Object.entries(entries).map(([chapter, e], i) => [
        chapter,
        {
          manuscriptId: 'm',
          version: i + 4,
          completedAt: '2027-01-01T00:00:00.000Z',
          ops: e.ops.map(([label, id, mergeIds]) => ({
            ...ops[label],
            id,
            ...(mergeIds ? { mergeIds } : {}),
          })),
          selected: e.selected,
        },
      ]),
    );
    const store = await load(
      (c.after as Array<[number, number, string]>).map(([chapterId, id, text]) => ({
        chapterId,
        id,
        text,
        characterId: 'narr',
      })),
    );
    await apply();

    /* By text, whatever numbers the lines have now. "um C3L3." was left unticked; the join is
       gone from the case where its lines parted. */
    const stripped = ['um C1L1.', 'um C1L2.', 'um C2L1.', 'um C3L1.'];
    let expected = (c.after as Array<[number, number, string]>).map(([, , text]) =>
      stripped.includes(text) ? text.slice(3) : text,
    );
    if (c.dropped === 0) {
      expected = expected.flatMap((t) =>
        t === 'um C2L2.' ? ['um C2L2. um C2L3.'] : t === 'um C2L3.' ? [] : [t],
      );
    }
    expect(texts(store)).toEqual(expected);
  });
});

describe('#7122 -- a suggestion refused because the same Apply split or joined its line is gone', () => {
  const entry = (ops: Op[], selected: Record<string, boolean> = {}) =>
    ({
      manuscriptId: 'm',
      version: 1,
      completedAt: '2027-01-01T00:00:00.000Z',
      ops: ops.map((o) => ({ rationale: 'r', ...o })),
      selected,
    }) as Entry;
  const line = (id: number, text: string): Line => ({ chapterId: 1, id, text, characterId: 'narr' });

  /* Two of the three are set aside when the list is read; the offered one is left unticked. */
  it.each([
    [
      'three splits of one line',
      [line(1, 'One. Two. Three. Four.'), line(2, 'um Done.')],
      [
        { id: 1, op: 'split', anchor: 'One.' },
        { id: 1, op: 'split', anchor: 'Two.' },
        { id: 1, op: 'split', anchor: 'Three.' },
        { id: 2, op: 'strip_tag', newText: 'Done.' },
      ],
      { '1:1:split': false },
    ],
    [
      'a join, a split and a strip of one line',
      [line(1, 'One. Two.'), line(2, 'Three.'), line(3, 'um Done.')],
      [
        { id: 1, op: 'merge', mergeIds: [1, 2] },
        { id: 1, op: 'split', anchor: 'One.' },
        { id: 1, op: 'strip_tag', newText: 'One. Two.' },
        { id: 3, op: 'strip_tag', newText: 'Done.' },
      ],
      { '1:1:merge': false },
    ],
  ] as const)('%s, none applied: all stay', async (_name, lines, ops, selected) => {
    saved = { '1': entry(ops as unknown as Op[], { ...selected }) };
    const store = await load([...lines]);
    await apply();
    expect(saved['1']!.ops).toHaveLength(ops.length - 1);
    expect(toasts(store)).toEqual([]);
  });

  it('a set-aside join does not count the applied suggestions as refused', async () => {
    saved = {
      '1': entry(
        [
          { id: 1, op: 'split', anchor: 'One.' },
          { id: 1, op: 'merge', mergeIds: [1, 2] },
          { id: 2, op: 'strip_tag', newText: 'Three.' },
          { id: 2, op: 'fix_emotion', emotion: 'angry' } as Op,
        ],
        { '1:1:split': false },
      ),
    };
    const store = await load([line(1, 'One. Two.'), line(2, 'um Three.')]);
    await apply();
    expect(texts(store)).toEqual(['One. Two.', 'Three.']);
    expect(toasts(store)).toEqual([]);
  });

  it.each([
    [
      'join',
      [line(1, '[soft] Rain fell'), line(2, 'on the roof.'), line(3, 'um Done.')],
      { id: 1, op: 'merge', mergeIds: [1, 2] },
      { id: 1, op: 'strip_tag', newText: 'Rain fell' },
    ],
    [
      'split',
      [line(1, 'He waited. Then left.'), line(2, 'Second.'), line(3, 'um Done.')],
      { id: 1, op: 'split', anchor: 'He waited.' },
      { id: 1, op: 'strip_tag', newText: 'He waited. Then left.' },
    ],
  ] as const)('%s and "strip tag": apply, reload, apply again', async (_name, lines, structural, strip) => {
    saved = {
      '1': entry([structural as unknown as Op, strip, { id: 3, op: 'strip_tag', newText: 'Done.' }], {
        '1:3:strip_tag': false,
      }),
    };
    const first = await load([...lines]);
    await apply();
    const after = texts(first);
    expect(toasts(first)).toContain("1 suggestion couldn't be applied (stale or invalid)");
    expect(saved['1']!.ops.map((o) => o.id)).toEqual([3]);
    expect(first.getState().scriptReview.byBook.bk!.unappliable).toEqual([]);

    cleanup();
    const reloaded = await load(linesOf(first));
    /* The suggestion for another line is still offered, and is the only one. */
    expect(reloaded.getState().scriptReview.byBook.bk!.ops.map((o) => o.id)).toEqual([3]);
    fireEvent.click(screen.getByTestId('apply-button'));
    expect(texts(reloaded)).toEqual(after);
  });
});
