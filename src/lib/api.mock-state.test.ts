/* Pairs with docs/features/archive/27-book-state-persistence.md.

   Covers the in-memory mock backing store for book state — the round-trip
   contract that lets jsdom tests and design fixtures exercise the persist
   path without a Node backend. Imports the mock pair directly because the
   api module locks USE_MOCKS at import time; flipping the env in a test
   file is too late to swap api.* over to the mock branch. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  mockGetBookState,
  mockPutBookState,
  mockAnalyseManuscript,
  mockReparseBook,
  mockReplaceManuscript,
  mockLinkPriorCharacter,
  type LinkPriorCharacterResponse,
  mockSetVoiceOverride,
  mockStreamGeneration,
  _resetMockBookStates,
} from './api';
import type { Character } from './types';

beforeEach(() => {
  _resetMockBookStates();
});

describe('mock book-state round-trip', () => {
  it('returns null for a never-touched book', async () => {
    const res = await mockGetBookState('never-seen');
    expect(res).toBeNull();
  });

  it('round-trips a cast PUT into a subsequent GET', async () => {
    const characters: Character[] = [
      { id: 'narrator', displayName: 'Narrator' } as unknown as Character,
      { id: 'halloran', displayName: 'Halloran' } as unknown as Character,
    ];
    await mockPutBookState('book-x', { slice: 'cast', patch: { characters } });

    const res = await mockGetBookState('book-x');
    expect(res).not.toBeNull();
    expect(res!.cast).toEqual({ characters });
    /* Sibling slices that were never written stay null. */
    expect(res!.manuscriptEdits).toBeNull();
    expect(res!.revisions).toBeNull();
    expect(res!.changeLog).toBeNull();
  });

  it('patch-merges sequential state-slice PUTs (matches real route)', async () => {
    await mockPutBookState('book-y', { slice: 'state', patch: { title: 'My Book' } });
    await mockPutBookState('book-y', { slice: 'state', patch: { castConfirmed: true } });

    const res = await mockGetBookState('book-y');
    expect(res).not.toBeNull();
    expect(res!.state.title).toBe('My Book');
    expect(res!.state.castConfirmed).toBe(true);
    expect(res!.state.bookId).toBe('book-y');
  });

  it('full-replaces sequential cast PUTs (matches real route writeJsonAtomic)', async () => {
    const first: Character[] = [{ id: 'a' } as unknown as Character];
    const second: Character[] = [
      { id: 'b' } as unknown as Character,
      { id: 'c' } as unknown as Character,
    ];

    await mockPutBookState('book-z', { slice: 'cast', patch: { characters: first } });
    await mockPutBookState('book-z', { slice: 'cast', patch: { characters: second } });

    const res = await mockGetBookState('book-z');
    expect(res!.cast).toEqual({ characters: second });
  });

  it('isolates state per bookId', async () => {
    await mockPutBookState('book-a', { slice: 'state', patch: { title: 'A' } });
    await mockPutBookState('book-b', { slice: 'state', patch: { title: 'B' } });

    const a = await mockGetBookState('book-a');
    const b = await mockGetBookState('book-b');
    expect(a!.state.title).toBe('A');
    expect(b!.state.title).toBe('B');
  });

  it('preserves a previously-null nullable field when the patch omits it', async () => {
    await mockPutBookState('book-n', { slice: 'state', patch: { title: 'Init' } });
    /* genre stays null after a write that doesn't touch it. */
    const res = await mockGetBookState('book-n');
    expect(res!.state.genre).toBeNull();
  });
});

describe('mock e2e seam: __SEED_PROSODY_ANNOTATED__', () => {
  const seed = globalThis as unknown as { __SEED_PROSODY_ANNOTATED__?: Record<string, boolean> };
  afterEach(() => {
    delete seed.__SEED_PROSODY_ANNOTATED__;
  });

  it('overlays the seeded watermark on a book that has state, and only that book', async () => {
    seed.__SEED_PROSODY_ANNOTATED__ = { sb: false };
    expect((await mockGetBookState('sb'))!.state.prosodyAnnotated).toBe(false);
    expect((await mockGetBookState('ns'))!.state.prosodyAnnotated).toBeUndefined();
  });

  it('leaves the watermark unset when nothing is seeded', async () => {
    expect((await mockGetBookState('sb'))!.state.prosodyAnnotated).toBeUndefined();
  });
});

describe('mock e2e seam: __SEED_PARAGRAPHS_MERGED__ (#2254)', () => {
  const seed = globalThis as unknown as { __SEED_PARAGRAPHS_MERGED__?: Record<string, number[]> };
  afterEach(() => {
    delete seed.__SEED_PARAGRAPHS_MERGED__;
  });

  it('carries the seeded chapter ids on the book that has an entry, and only that book', async () => {
    seed.__SEED_PARAGRAPHS_MERGED__ = { sb: [2] };
    expect((await mockGetBookState('sb'))!.paragraphsMergedChapters).toEqual([2]);
    expect(await mockGetBookState('ns')).not.toHaveProperty('paragraphsMergedChapters');
  });

  it('omits the key when nothing is seeded', async () => {
    expect(await mockGetBookState('sb')).not.toHaveProperty('paragraphsMergedChapters');
  });
});

describe('mock analyse keeps book state in step with the manuscript id', () => {
  it('reports the analysed manuscript id from getBookState, like the real server', async () => {
    vi.useFakeTimers();
    try {
      const pending = mockAnalyseManuscript('mns_confirmed1');
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      const analysed = await pending;
      const res = mockGetBookState(analysed.bookId);
      await vi.advanceTimersByTimeAsync(1000);
      expect((await res)?.state.manuscriptId).toBe('mns_confirmed1');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('mock book-state revision tokens (plan 289)', () => {
  it('GET returns sliceRevisions for all four slices, and null for an unknown book', async () => {
    expect(await mockGetBookState('never-seen')).toBeNull();
    await mockPutBookState('rev-a', { slice: 'state', patch: { title: 'T' } });
    const res = await mockGetBookState('rev-a');
    expect(Object.keys(res!.sliceRevisions!).sort()).toEqual(['cast', 'changeLog', 'manuscript', 'state']);
    expect(res!.sliceRevisions!.state.title).toEqual(expect.any(String));
  });

  it('PUT returns the slice revision, equal to the next GET value', async () => {
    const { revision } = await mockPutBookState('rev-b', { slice: 'state', patch: { title: 'T1' } });
    const res = await mockGetBookState('rev-b');
    expect(revision).toEqual(res!.sliceRevisions!.state);
  });

  it('refuses a stale base with code stale_revision and writes nothing', async () => {
    await mockPutBookState('rev-c', { slice: 'state', patch: { title: 'T0' } });
    const base = (await mockGetBookState('rev-c'))!.sliceRevisions!.state;
    await mockPutBookState('rev-c', { slice: 'state', patch: { title: 'T2' } });
    const err = await mockPutBookState('rev-c', {
      slice: 'state',
      patch: { title: 'T1' },
      baseRevision: base,
    }).catch((e: Error & { code?: string }) => e);
    expect((err as Error).message).toContain('409');
    expect((err as Error & { code?: string }).code).toBe('stale_revision');
    expect((await mockGetBookState('rev-c'))!.state.title).toBe('T2');
  });

  it('names the stale fields on the refusal, and only those', async () => {
    await mockPutBookState('rev-c2', { slice: 'state', patch: { title: 'T0', notes: 'N0' } });
    const base = (await mockGetBookState('rev-c2'))!.sliceRevisions!.state;
    await mockPutBookState('rev-c2', { slice: 'state', patch: { title: 'T2' } });
    const err = await mockPutBookState('rev-c2', {
      slice: 'state',
      patch: { title: 'T1', notes: 'N1' },
      baseRevision: base,
    }).catch((e: Error & { fields?: string[] }) => e);
    expect((err as Error & { fields?: string[] }).fields).toEqual(['title']);
  });

  it('accepts a base for a field another writer did not change (disjoint fields)', async () => {
    await mockPutBookState('rev-d', { slice: 'state', patch: { title: 'T0' } });
    const base = (await mockGetBookState('rev-d'))!.sliceRevisions!.state;
    await mockPutBookState('rev-d', { slice: 'state', patch: { title: 'T2' } });
    await mockPutBookState('rev-d', {
      slice: 'state',
      patch: { castConfirmed: true },
      baseRevision: base,
    });
    const res = await mockGetBookState('rev-d');
    expect(res!.state.castConfirmed).toBe(true);
    expect(res!.state.title).toBe('T2');
  });

  it('accepts a no-op retry of an already-landed write at its old base', async () => {
    await mockPutBookState('rev-e', { slice: 'state', patch: { title: 'T0' } });
    const base = (await mockGetBookState('rev-e'))!.sliceRevisions!.state;
    await mockPutBookState('rev-e', { slice: 'state', patch: { title: 'T1' } });
    const { revision } = await mockPutBookState('rev-e', {
      slice: 'state',
      patch: { title: 'T1' },
      baseRevision: base,
    });
    expect(revision).toEqual((await mockGetBookState('rev-e'))!.sliceRevisions!.state);
  });

  it('treats a missing base as unconditional', async () => {
    await mockPutBookState('rev-f', { slice: 'state', patch: { title: 'T0' } });
    await mockPutBookState('rev-f', { slice: 'state', patch: { title: 'T1' } });
    expect((await mockGetBookState('rev-f'))!.state.title).toBe('T1');
  });

  it.each([
    ['reparse', mockReparseBook],
    ['replace', (id: string) => mockReplaceManuscript(id, new File([''], 'x.txt'))],
  ])('a mock %s rotates the epoch, so every token moves and an old base is refused', async (_n, wipe) => {
    await mockPutBookState('rev-g', { slice: 'state', patch: { castConfirmed: false } });
    const base = (await mockGetBookState('rev-g'))!.sliceRevisions!.state;
    await wipe('rev-g');
    const after = (await mockGetBookState('rev-g'))!.sliceRevisions!.state;
    expect(after.castConfirmed).not.toEqual(base.castConfirmed);
    const err = await mockPutBookState('rev-g', {
      slice: 'state',
      patch: { castConfirmed: true },
      baseRevision: base,
    }).catch((e: Error & { code?: string }) => e);
    expect((err as Error & { code?: string }).code).toBe('stale_revision');
  });
});

describe('mockLinkPriorCharacter voiceId echo (#3842)', () => {
  /* None of these rows holds a designed voice, so no `last_voice` question (#6391). */
  const linked = async (args: Parameters<typeof mockLinkPriorCharacter>[0]) =>
    (await mockLinkPriorCharacter(args)) as LinkPriorCharacterResponse;
  const link = (sourceCharacterId: string) =>
    linked({
      bookId: 'book-x',
      sourceCharacterId,
      targetBookId: 'sb',
      targetCharacterId: 'old-halloran',
    });

  it("echoes a locked source's own voiceId and links a tuned one, like the real route", async () => {
    const characters = [
      { id: 'a', voiceId: 'v_own_a', voiceState: 'locked' },
      { id: 'b', voiceId: 'v_own_b', voiceState: 'tuned' },
    ] as unknown as Character[];
    await mockPutBookState('book-x', { slice: 'cast', patch: { characters } });
    const locked = await link('a');
    expect(locked.voiceId).toBe('v_own_a');
    expect(locked.matchedFrom.byHand).toBeUndefined();
    const tuned = await link('b');
    expect(tuned.voiceId).toBe('v_halloran_solway');
    expect(tuned.matchedFrom.byHand).toBe(true);
  });

  it("gives the linked row the target's voice and keeps it for the next read", async () => {
    const put = (bookId: string, rows: unknown[]) =>
      mockPutBookState(bookId, { slice: 'cast', patch: { characters: rows as Character[] } });
    await put('book-x', [{ id: 'd', voiceId: 'v_own_d', voiceState: 'generated' }]);
    await put('book-y', [
      { id: 'hart', voiceId: 'v_hart', ttsEngine: 'qwen', voiceUuid: 'u', overrideTtsVoices: { qwen: { name: 'qwen-u' } } },
    ]);
    const args = { bookId: 'book-x', sourceCharacterId: 'd', targetBookId: 'book-y', targetCharacterId: 'hart' };
    const res = await linked(args);
    const voice = { voiceId: 'v_hart', voiceUuid: 'u', overrideTtsVoices: { qwen: { name: 'qwen-u' } } };
    expect(res.castVoices?.[0]).toMatchObject(voice);
    expect((await linked(args)).castVoices?.[0]).toMatchObject({ ...voice, matchedFrom: res.matchedFrom });
  });

  it("echoes the target's voiceId for an unlocked source", async () => {
    const characters = [
      { id: 'c', voiceId: 'v_own_c', voiceState: 'generated' },
    ] as unknown as Character[];
    await mockPutBookState('book-x', { slice: 'cast', patch: { characters } });
    expect((await link('c')).voiceId).toBe('v_halloran_solway');
  });
});

/* #5609 — the mock behaves like the server's read and generation route. */
describe('mock generation and the book read (#5609)', () => {
  afterEach(() => vi.useRealTimers());

  type Args = Parameters<typeof mockStreamGeneration>[0];
  /* Applies the ticks to the page's rows, as the store does while it holds the book. */
  const renderedBy = (args: Partial<Args>): number[] => {
    const done: number[] = [];
    const cancel = mockStreamGeneration({
      bookId: 'cc',
      modelKey: 'kokoro-v1',
      onTick: (ev) => {
        if (ev.type === 'idle') return;
        if (ev.type === 'chapter_complete') done.push(ev.chapterId as number);
        if (args.holdsBook?.() === false) return;
        const r = args.getChapters!().find((c) => c.id === ev.chapterId);
        if (r) Object.assign(r, { progress: ev.progress, state: ev.type === 'chapter_complete' ? 'done' : 'in_progress' });
      },
      ...args,
    } as Args);
    vi.advanceTimersByTime(300_000);
    cancel();
    return done;
  };
  const row = (id: number) =>
    ({
      id,
      title: `Chapter ${id}`,
      duration: '01:00',
      state: 'queued',
      progress: 0,
      characters: {},
    }) as never;

  it('renders only the chapters it was asked for', () => {
    vi.useFakeTimers();
    const rows = [row(1), row(2), row(3)];
    expect(renderedBy({ chapterIds: [2], getChapters: () => rows })).toEqual([2]);
  });

  it('renders a requested chapter of a book the page never showed', () => {
    vi.useFakeTimers();
    const elsewhere = [row(7)];
    expect(
      renderedBy({ chapterIds: [2], getChapters: () => elsewhere, holdsBook: () => false }),
    ).toEqual([2]);
  });

  it('answers who speaks in each chapter from the saved manuscript', async () => {
    await mockPutBookState('cc', {
      slice: 'manuscript',
      patch: {
        sentences: [
          { id: 1, chapterId: 1, characterId: 'greene', text: 'a' },
          { id: 2, chapterId: 1, characterId: 'eliza_cc', text: 'b' },
          { id: 3, chapterId: 1, characterId: 'greene', text: 'c' },
        ],
      },
    } as never);
    expect((await mockGetBookState('cc'))!.chapterCharacters).toEqual({ 1: ['greene', 'eliza_cc'] });
  });
});

/* Plan 317 -- the mock answers an Auto as the server does. */
describe('mock Auto on a linked character (#6391)', () => {
  const kokoro = (name: string) => ({ kokoro: { name } });
  const link = { bookId: 'auto-one', characterId: 'bob', bookTitle: 'One', confidence: 1 };
  const bob = { id: 'bob', voiceId: 'bob', ttsEngine: 'kokoro', overrideTtsVoices: kokoro('bm_george') };
  const wren = {
    id: 'wren',
    voiceId: 'bob',
    matchedFrom: link,
    voiceStyle: 'hers',
    ttsEngine: 'kokoro',
    overrideTtsVoices: kokoro('af_sky'),
  };
  const put = (bookId: string, characters: object[]) =>
    mockPutBookState(bookId, { slice: 'cast', patch: { characters: characters as Character[] } });

  it('gives her the linked voice back', async () => {
    await put('auto-one', [bob]);
    await put('auto-two', [wren]);
    const { castVoices } = await mockSetVoiceOverride('wren', null, { bookId: 'auto-two', scope: 'book' });
    expect(castVoices).toEqual([{ ...wren, overrideTtsVoices: kokoro('bm_george') }]);
  });

  it('leaves her with no voice when the linked character has none', async () => {
    await put('auto-one', [{ id: 'bob', voiceId: 'bob' }]);
    await put('auto-two', [wren]);
    const { castVoices } = await mockSetVoiceOverride('wren', null, { bookId: 'auto-two', scope: 'book' });
    const row = castVoices![0] as Character;
    expect(row.overrideTtsVoices).toBeUndefined();
    expect(row.ttsEngine).toBeUndefined();
    expect(row.voiceStyle).toBe('hers');
  });

  it('by voice id, leaves a linked row the Auto does not start at', async () => {
    await put('auto-one', [bob]);
    await put('auto-two', [{ id: 'other', voiceId: 'bob', overrideTtsVoices: kokoro('am_adam') }, wren]);
    const { castVoices } = await mockSetVoiceOverride('bob', null, {
      bookId: 'auto-two',
      characterId: 'other',
    });
    expect((castVoices![0] as Character).overrideTtsVoices).toBeUndefined();
    expect(castVoices![1]).toEqual(wren);
  });
});

/* #6391 — the mock asks about a pick on a linked character, for the browser test. */
describe('mock pick question', () => {
  const pick = { engine: 'kokoro' as const, name: 'af_heart' };
  const book = { scope: 'book' as const, bookId: 'book-b' };
  const seed = async () => {
    const wren = { id: 'wren', name: 'Wren', ttsEngine: 'kokoro' };
    const put = (bookId: string, row: object) =>
      mockPutBookState(bookId, { slice: 'cast', patch: { characters: [row as Character] } });
    await mockPutBookState('book-a', { slice: 'state', patch: { castConfirmed: true } });
    await put('book-a', wren);
    await put('book-b', { ...wren, matchedFrom: { bookId: 'book-a', characterId: 'wren' } });
  };
  const voiceIn = async (bookId: string) =>
    (await mockGetBookState(bookId))!.cast!.characters[0].overrideTtsVoices?.kokoro?.name;

  it('asks, and writes nothing', async () => {
    await seed();
    const { question } = await mockSetVoiceOverride('wren', pick, book);
    expect(question?.seriesBooks.map((b) => b.state)).toEqual(['differs']);
    expect([await voiceIn('book-a'), await voiceIn('book-b')]).toEqual([undefined, undefined]);
  });

  it.each([
    ['all', 'af_heart'],
    ['book', undefined],
  ] as const)('"%s" writes what it says', async (series, above) => {
    await seed();
    const { question } = await mockSetVoiceOverride('wren', pick, book);
    const done = await mockSetVoiceOverride('wren', pick, {
      ...book,
      series,
      seriesDigest: question!.seriesDigest,
    });
    expect(done.question).toBeUndefined();
    expect([await voiceIn('book-a'), await voiceIn('book-b')]).toEqual([above, 'af_heart']);
  });

  it('asks again when the digest is out of date', async () => {
    await seed();
    const { question } = await mockSetVoiceOverride('wren', pick, {
      ...book,
      series: 'all',
      seriesDigest: 'old',
    });
    expect(question?.listChanged).toBe(true);
  });
});
