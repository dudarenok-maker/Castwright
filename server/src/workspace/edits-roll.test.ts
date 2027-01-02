/* Regression test (#3427, review pass 2): the interim manuscript-edits.json
   roll must take its snapshot and its queue position in ONE synchronous step.
   `withVerifiedBookDir` awaits a state.json read first (which sleeps and retries
   on a transient failure), so a roll that joins the write queue from inside the
   callback while its snapshot was built before the await lands in verify-
   completion order, not snapshot order: chapter A's {A} snapshot could land
   after chapter B's {A,B}.

   Drives the production `rollManuscriptEdits` with the reviewer's probe:
   chapter A's verification is slow (the transient read), chapter B's is
   immediate. The write itself is stubbed so the FIRST write to land is slower
   than the later ones — an un-ordered (plain writeJsonAtomic) roll lands its
   earlier call last. */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const landed: string[][] = [];
const landedData: unknown[] = [];
let writeNo = 0;
let verifyDelays: number[] = [];
let verifyNo = 0;
let verifiedDir = '/book';
const tmpDirs: string[] = [];
const tmpBook = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'edits-roll-'));
  tmpDirs.push(dir);
  return dir;
};

vi.mock('./book-dir-guard.js', () => ({
  withVerifiedBookDir: async (
    _opts: unknown,
    fn: (bookDir: string) => Promise<void>,
  ): Promise<void> => {
    const delay = verifyDelays[verifyNo++] ?? 0;
    await new Promise((r) => setTimeout(r, delay));
    await fn(verifiedDir);
  },
}));

vi.mock('./state-io.js', async () => {
  const actual = await vi.importActual<typeof import('./state-io.js')>('./state-io.js');
  return {
    ...actual,
    writeJsonAtomic: async (_path: string, data: { sentences: string[] }): Promise<void> => {
      const n = writeNo++;
      await new Promise((r) => setTimeout(r, n === 0 ? 30 : 1));
      landed.push(data.sentences);
      landedData.push(data);
    },
  };
});

const { rollManuscriptEdits } = await import('./edits-roll.js');

afterEach(() => {
  landed.length = 0;
  landedData.length = 0;
  writeNo = 0;
  verifyNo = 0;
  verifyDelays = [];
  verifiedDir = '/book';
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const opts = { manuscriptId: 'm', candidateBookDir: '/book', mode: 'drop' as const };

describe('rollManuscriptEdits ordering (#3427)', () => {
  it('a slow verification on the first roll does not let its older snapshot land last', async () => {
    const done: string[] = [];
    verifyDelays = [40, 0]; // chapter A: transient state.json read; chapter B: immediate
    const rolls: Array<Promise<number>> = [];
    done.push('A');
    rolls.push(rollManuscriptEdits(opts, () => [...done]));
    await new Promise((r) => setTimeout(r, 5));
    done.push('B');
    rolls.push(rollManuscriptEdits(opts, () => [...done]));
    await Promise.all(rolls);
    expect(landed[landed.length - 1]).toEqual(['A', 'B']);
  });

  it('with no transient read every roll writes the latest snapshot (identical snapshots; order is pinned by the next test)', async () => {
    const done: string[] = [];
    const rolls: Array<Promise<number>> = [];
    for (const ch of ['A', 'B', 'C']) {
      done.push(ch);
      rolls.push(rollManuscriptEdits(opts, () => [...done]));
    }
    await Promise.all(rolls);
    expect(landed.map((l) => l.join(''))).toEqual(['ABC', 'ABC', 'ABC']);
  });

  it('overlapping rolls with distinct snapshots land in call order (a plain write would land the first last)', async () => {
    let k = 0;
    const rolls = [1, 2, 3].map(() => rollManuscriptEdits(opts, () => [String(++k)]));
    await Promise.all(rolls);
    expect(landed).toEqual([['1'], ['2'], ['3']]);
  });
});

describe('rollManuscriptEdits book lock (#3784)', () => {
  it('waits for the held book lock, so a slice PUT cannot land between its check and its write', async () => {
    const { withBookLock } = await import('./book-lock.js');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const holder = withBookLock('book-3784', async () => {
      held();
      await gate;
    });
    await holding;

    const roll = rollManuscriptEdits(opts, () => ['A'], 'book-3784');
    try {
      for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
      expect(landed).toEqual([]);
    } finally {
      release();
      await holder;
      await roll;
    }
    expect(landed).toEqual([['A']]);
  });
});

describe('rollManuscriptEdits re-reads under the book lock (#4031)', () => {
  type S = { chapterId: number; characterId: string };
  const seedEdits = (sentences: S[]): string => {
    const dir = tmpBook();
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(join(dir, '.audiobook', 'manuscript-edits.json'), JSON.stringify({ sentences }));
    return dir;
  };
  const s = (chapterId: number, characterId: string): S => ({ chapterId, characterId });
  const toOlga = (ss: S[]): S[] => ss.map((x) => (x.characterId === 'the-jogger' ? { ...x, characterId: 'olga' } : x));

  it('a roll keeps chapters it did not produce', async () => {
    /* A merge remapped chapter 1 on disk after the job last produced it. */
    verifiedDir = seedEdits([s(1, 'olga'), s(2, 'olga')]);
    await rollManuscriptEdits(opts, () => [s(3, 'the-jogger')], 'book-4031-a', toOlga);
    expect(landed).toEqual([[s(1, 'olga'), s(2, 'olga'), s(3, 'olga')]]);
  });

  it('a roll replaces a chapter it produced, in place', async () => {
    verifiedDir = seedEdits([s(1, 'olga'), s(2, 'old'), s(3, 'olga')]);
    await rollManuscriptEdits(opts, () => [s(2, 'the-jogger')], 'book-4031-b', toOlga);
    expect(landed).toEqual([[s(1, 'olga'), s(2, 'olga'), s(3, 'olga')]]);
  });

  it('with no file yet a roll writes just its own chapters', async () => {
    verifiedDir = tmpBook();
    await rollManuscriptEdits(opts, () => [s(1, 'the-jogger')], 'book-4031-c', toOlga);
    expect(landed).toEqual([[s(1, 'olga')]]);
  });

  it('an unreadable file fails the roll instead of being written over as empty', async () => {
    verifiedDir = tmpBook();
    mkdirSync(join(verifiedDir, '.audiobook'), { recursive: true });
    writeFileSync(join(verifiedDir, '.audiobook', 'manuscript-edits.json'), '{ not json');
    await expect(
      rollManuscriptEdits(opts, () => [s(1, 'the-jogger')], 'book-4031-d', toOlga),
    ).rejects.toThrow();
    expect(landed).toEqual([]);
  });

  it('a fallback chapter is written only where the file has none', async () => {
    verifiedDir = seedEdits([s(1, 'olga')]);
    await rollManuscriptEdits(opts, () => [s(3, 'x')], 'book-4031-f', toOlga, () => [s(1, 'the-jogger'), s(2, 'the-jogger')]);
    expect(landed).toEqual([[s(1, 'olga'), s(2, 'olga'), s(3, 'x')]]);
  });

  it('an own chapter whose new take is empty clears the sentences the file has for it', async () => {
    verifiedDir = seedEdits([s(1, 'olga'), s(2, 'olga'), s(3, 'olga')]);
    await rollManuscriptEdits(opts, () => ({ sentences: [], chapterIds: [2] }), 'book-4031-g', toOlga);
    expect(landed).toEqual([[s(1, 'olga'), s(3, 'olga')]]);
  });

  it('a dropped (excluded) chapter leaves the file, and is not seeded back from the fallback', async () => {
    verifiedDir = seedEdits([s(1, 'olga'), s(2, 'olga'), s(3, 'olga')]);
    await rollManuscriptEdits(
      opts,
      () => ({ sentences: [s(1, 'x')], chapterIds: [1], dropChapterIds: [3] }),
      'book-4031-h',
      toOlga,
      () => [s(3, 'x'), s(4, 'x')],
    );
    expect(landed).toEqual([[s(1, 'x'), s(2, 'olga'), s(4, 'x')]]);
  });

  it('without resolveIds a roll still writes its snapshot wholesale', async () => {
    verifiedDir = seedEdits([s(1, 'olga'), s(9, 'olga')]);
    await rollManuscriptEdits(opts, () => [s(1, 'x'), s(2, 'x')], 'book-4031-e');
    expect(landed).toEqual([[s(1, 'x'), s(2, 'x')]]);
  });
});

describe('rollManuscriptEdits keeps merge tombstones (#4155)', () => {
  type T = { chapterId: number; id: number; characterId: string; text: string };
  const t = (chapterId: number, id: number, text: string): T => ({ chapterId, id, characterId: 'olga', text });
  const identity = (ss: any[]): any[] => ss;
  const seed = (data: unknown): string => {
    const dir = tmpBook();
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(join(dir, '.audiobook', 'manuscript-edits.json'), JSON.stringify(data));
    return dir;
  };

  it('R1: the chapter it rolls folds the tombstoned sentence and the keys ride along', async () => {
    verifiedDir = seed({ sentences: [t(1, 1, 'A. B.')], mergedAwayKeys: ['1:2'] });
    await rollManuscriptEdits(opts, () => [t(1, 1, 'A.'), t(1, 2, 'B.')], 'book-4155-a', identity);
    expect(landedData).toEqual([{ sentences: [t(1, 1, 'A. B.')], mergedAwayKeys: ['1:2'] }]);
  });

  it("R2: another chapter's tombstones ride along and its sentences are untouched", async () => {
    verifiedDir = seed({ sentences: [t(1, 1, 'A.'), t(2, 1, 'X.')], mergedAwayKeys: ['2:2'] });
    await rollManuscriptEdits(opts, () => [t(1, 1, 'A2.')], 'book-4155-b', identity);
    expect(landedData).toEqual([{ sentences: [t(1, 1, 'A2.'), t(2, 1, 'X.')], mergedAwayKeys: ['2:2'] }]);
  });

  it('R3: the fallback seed folds too', async () => {
    verifiedDir = seed({ sentences: [t(1, 1, 'A.')], mergedAwayKeys: ['2:2'] });
    await rollManuscriptEdits(opts, () => [t(3, 1, 'Z.')], 'book-4155-c', identity, () => [
      t(2, 1, 'B.'),
      t(2, 2, 'C.'),
    ]);
    expect(landedData).toEqual([
      { sentences: [t(1, 1, 'A.'), t(2, 1, 'B. C.'), t(3, 1, 'Z.')], mergedAwayKeys: ['2:2'] },
    ]);
  });

  it('R5: without resolveIds the keys ride along and fold the wholesale snapshot too', async () => {
    verifiedDir = seed({ sentences: [t(1, 1, 'A. B.')], mergedAwayKeys: ['1:2'] });
    await rollManuscriptEdits(opts, () => [t(1, 1, 'A.'), t(1, 2, 'B.')], 'book-4155-e');
    expect(landedData).toEqual([{ sentences: [t(1, 1, 'A. B.')], mergedAwayKeys: ['1:2'] }]);
  });

  it.each([
    ['a non-array', 'nope'],
    ['a non-string entry', ['1:2', 7]],
  ])('R6: %s mergedAwayKeys refuses the roll and writes nothing (both branches)', async (_n, bad) => {
    verifiedDir = seed({ sentences: [t(1, 1, 'A.')], mergedAwayKeys: bad });
    await expect(
      rollManuscriptEdits(opts, () => [t(1, 1, 'A2.')], 'book-4155-f', identity),
    ).rejects.toThrow(/malformed mergedAwayKeys/);
    await expect(rollManuscriptEdits(opts, () => [t(1, 1, 'A2.')], 'book-4155-g')).rejects.toThrow(
      /malformed mergedAwayKeys/,
    );
    expect(landedData).toEqual([]);
  });

  it('R7: an unreadable file refuses the plain (no resolveIds) roll and writes nothing', async () => {
    verifiedDir = tmpBook();
    mkdirSync(join(verifiedDir, '.audiobook'), { recursive: true });
    writeFileSync(join(verifiedDir, '.audiobook', 'manuscript-edits.json'), '{ not json');
    await expect(rollManuscriptEdits(opts, () => [t(1, 1, 'A.')], 'book-4155-h')).rejects.toThrow();
    expect(landedData).toEqual([]);
  });

  it('R4: a file with no mergedAwayKeys gets none written', async () => {
    verifiedDir = seed({ sentences: [t(1, 1, 'A.')] });
    await rollManuscriptEdits(opts, () => [t(1, 1, 'A2.')], 'book-4155-d', identity);
    expect(landedData).toHaveLength(1);
    expect(landedData[0]).not.toHaveProperty('mergedAwayKeys');
  });
});

describe('rollManuscriptEdits keeps the emptied-chapter mark (#5319)', () => {
  type T = { chapterId: number; id: number; characterId: string; text: string };
  const t = (chapterId: number, id: number, text: string): T => ({ chapterId, id, characterId: 'olga', text });
  const identity = (ss: any[]): any[] => ss;
  const seed = (data: unknown): string => {
    const dir = tmpBook();
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(join(dir, '.audiobook', 'manuscript-edits.json'), JSON.stringify(data));
    return dir;
  };

  it('R1: a resolving roll of another chapter keeps the mark', async () => {
    verifiedDir = seed({ sentences: [t(1, 1, 'A.')], emptiedChapterIds: [3] });
    await rollManuscriptEdits(opts, () => [t(1, 1, 'A2.')], 'book-5319-a', identity);
    expect(landedData).toEqual([{ sentences: [t(1, 1, 'A2.')], emptiedChapterIds: [3] }]);
  });

  it('R2: a resolving roll that gives the marked chapter sentences drops its mark', async () => {
    verifiedDir = seed({ sentences: [t(1, 1, 'A.')], emptiedChapterIds: [3] });
    await rollManuscriptEdits(opts, () => [t(3, 1, 'C.')], 'book-5319-b', identity);
    expect(landedData).toEqual([{ sentences: [t(1, 1, 'A.'), t(3, 1, 'C.')] }]);
  });

  it('R3: without resolveIds the mark rides along', async () => {
    verifiedDir = seed({ sentences: [t(1, 1, 'A.')], emptiedChapterIds: [3] });
    await rollManuscriptEdits(opts, () => [t(1, 1, 'A2.')], 'book-5319-c');
    expect(landedData).toEqual([{ sentences: [t(1, 1, 'A2.')], emptiedChapterIds: [3] }]);
  });

  it('R4: a file with no emptiedChapterIds gets none written', async () => {
    verifiedDir = seed({ sentences: [t(1, 1, 'A.')] });
    await rollManuscriptEdits(opts, () => [t(1, 1, 'A2.')], 'book-5319-d', identity);
    expect(landedData).toHaveLength(1);
    expect(landedData[0]).not.toHaveProperty('emptiedChapterIds');
  });
});

describe('rollManuscriptEdits and the saved script-review suggestions (#7130)', () => {
  type T = { chapterId: number; id: number; characterId: string; text: string };
  const t = (chapterId: number, characterId: string): T => ({ chapterId, id: 1, characterId, text: 'A.' });

  it('a rolled chapter whose only change is a speaker loses its suggestions; one it did not roll keeps them', async () => {
    const dir = tmpBook();
    verifiedDir = dir;
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    const entry = { manuscriptId: 'm', version: 1, ops: [{ id: 1, op: 'strip_tag' }], selected: {} };
    writeFileSync(join(dir, '.audiobook', 'manuscript-edits.json'), JSON.stringify({ sentences: [t(1, 'olga'), t(2, 'olga')] }));
    writeFileSync(join(dir, '.audiobook', 'script-review-pending.json'), JSON.stringify({ nextVersion: 2, entries: { 1: entry, 2: entry } }));
    await rollManuscriptEdits(opts, () => [t(1, 'anton')], 'book-7130', (ss: any[]) => ss);
    const ledger = landedData.find((d) => (d as { entries?: unknown }).entries) as { entries: object } | undefined;
    expect(Object.keys(ledger?.entries ?? {})).toEqual(['2']);
  });
});

describe('rollManuscriptEdits run-epoch fence (#3437)', () => {
  it('a roll from a superseded run writes nothing and logs; the current run and no fence write', async () => {
    const { beginRunEpoch, runWithRunEpoch, __resetRunEpochsForTests } = await import(
      '../store/analysis-run-epoch.js'
    );
    __resetRunEpochsForTests();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const f1 = beginRunEpoch('m');
      const f2 = beginRunEpoch('m');
      await runWithRunEpoch(f1, () => rollManuscriptEdits(opts, () => ['stale'], 'book-3437-a'));
      expect(landed).toEqual([]);
      expect(log.mock.calls.map((c) => String(c[0]))).toContain(
        '[analysis] dropped stale-run write: manuscript-edits roll manuscript="m" runEpoch=1 current=2',
      );
      await runWithRunEpoch(f2, () => rollManuscriptEdits(opts, () => ['current'], 'book-3437-b'));
      await rollManuscriptEdits(opts, () => ['nofence'], 'book-3437-c');
      expect(landed).toEqual([['current'], ['nofence']]);
    } finally {
      log.mockRestore();
      __resetRunEpochsForTests();
    }
  });
});
