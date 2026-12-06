/* #4324 step 8 (#5379) - the relabel journal's `stage`, `drop` and
   `clear-stale-previous` groups (spec 2026-11-13-chapter-take-lifecycle-design.md
   §5.A "Restructure": the per-part tables, the `takeId` check, `drop[].onlyCopy`;
   R5-1, R6-2, R9-2, R11-2). Nothing writes a relabel journal yet, so each test
   builds one and plants the files by hand. WORKSPACE_DIR is pointed at a tempdir
   BEFORE the modules load (paths.ts caches it at import). Real files, real
   handles. */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { RelabelJournal, RelabelStage, TakeSuffix } from './chapter-take.js';

/* `rename`: a returned error is thrown in the call's place; pass-through unless a
   test arms it. */
const faults = vi.hoisted(() => ({ rename: null as null | ((from: string) => Error | undefined) }));
vi.mock('./atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./atomic-rename.js')>();
  return {
    ...actual,
    renameWithRetry: async (from: string, to: string) => {
      const error = faults.rename?.(from);
      if (error) throw error;
      await actual.renameWithRetry(from, to);
    },
  };
});

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let workspaceRoot: string;
let take: typeof import('./chapter-take.js');
let lock: typeof import('./book-op-lock.js');
let paths: typeof import('./paths.js');

const JID = 'jjjjjjjjjjjjjjjj';
const A = 'aaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbb';
const X = 'xxxxxxxxxxxxxxxx';
const WRITTEN_ON = '2026-03-03';
const NEXT_DAY = new Date('2026-03-04T10:00:00.000Z');
const EVENT = `${WRITTEN_ON}-${JID}`;
let seq = 0;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'take-relabel-groups-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  take = await import('./chapter-take.js');
  lock = await import('./book-op-lock.js');
  paths = await import('./paths.js');
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  faults.rename = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/* ---- fixtures -------------------------------------------------------------- */

interface Seeded {
  bookId: string;
  audio: string;
}

function seedBook(): Seeded {
  seq += 1;
  const title = `Relabel Book ${seq}`;
  const bookId = paths.makeBookId('Relabeller', 'Ser', title);
  const bookDir = join(paths.BOOKS_ROOT, 'Relabeller', 'Ser', title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const audio = join(bookDir, 'audio');
  mkdirSync(audio, { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `ms-relabel-${seq}`,
      title,
      author: 'Relabeller',
      series: 'Ser',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [{ id: 1, title: 'Chapter 1', slug: 'ch-01' }],
      coverGradient: ['#000', '#fff'],
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  return { bookId, audio };
}

/** A file's bytes: a segments file carries `takeId`, any other names itself. */
const bytes = (name: string, takeId?: string): string =>
  takeId ? JSON.stringify({ of: name, takeId }) : `bytes of ${name}`;

function write(book: Seeded, name: string, content = bytes(name)): void {
  const path = join(book.audio, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** Every file under `audio/`, `.orphaned/` included: relative name -> text. */
function files(book: Seeded): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name), `${rel}${e.name}/`);
      else out[`${rel}${e.name}`] = readFileSync(join(dir, e.name), 'utf8');
    }
  };
  walk(book.audio, '');
  return out;
}

const FOREIGN = `.orphaned/${EVENT}/foreign`;
const temp = (from: string, k: number): string => `${from}.relabel-${JID}-${k}`;
const discard = (slug: string, role: 'drop' | 'stale', suffix: string): string =>
  `${slug}.discard-${JID}.${role}.${suffix}`;

const PARTS: TakeSuffix[] = ['mp3', 'segments.json', 'peaks.json', 'previous.mp3', 'previous.segments.json'];
const takeIdFor = (suffix: string): string | undefined =>
  suffix === 'segments.json' ? A : suffix === 'previous.segments.json' ? B : undefined;
/** The bytes `plant` writes for `slug`'s `suffix`. */
const original = (slug: string, suffix: string): string => bytes(`${slug}.${suffix}`, takeIdFor(suffix));
function plant(book: Seeded, slug: string, suffixes: readonly TakeSuffix[] = PARTS): void {
  for (const s of suffixes) write(book, `${slug}.${s}`, original(slug, s));
}

function stageEntry(from: string, to: string, k: number, over: Partial<RelabelStage> = {}): RelabelStage {
  return {
    from,
    to,
    temp: temp(from, k),
    takeId: A,
    prevTakeId: B,
    parts: [...PARTS],
    newChapterId: k + 1,
    newChapterTitle: `Chapter ${k + 1}`,
    ...over,
  };
}

function journal(over: Partial<RelabelJournal> = {}): RelabelJournal {
  return {
    op: 'relabel',
    jid: JID,
    cursor: 'state-landed',
    hintsPrior: null,
    stage: [],
    drop: [],
    clearStalePrevious: [],
    landing: [],
    lost: [],
    unreadable: [],
    eventFolder: EVENT,
    ...over,
  };
}

async function run(
  book: Seeded,
  j: RelabelJournal,
  group: Parameters<typeof take.runRelabelGroup>[2],
): Promise<RelabelJournal> {
  const out = await lock.withBookOp(book.bookId, (h) =>
    take.runRelabelGroup(h, j, group, { sleep: async () => {} }),
  );
  if (out === lock.BOOK_GONE) throw new Error('book gone');
  return out as RelabelJournal;
}

/** Refuse the rename of the file called `name`. */
const refuse = (name: string): void => {
  faults.rename = (from) =>
    basename(from) === name ? Object.assign(new Error('injected EXDEV'), { code: 'EXDEV' }) : undefined;
};

/* ---- stage ----------------------------------------------------------------- */

describe('the stage group', () => {
  const plan = () => journal({ stage: [stageEntry('ch-01', 'ch-02', 0), stageEntry('ch-02', 'ch-03', 1)] });
  const seeded = (): Seeded => {
    const book = seedBook();
    plant(book, 'ch-01');
    plant(book, 'ch-02');
    return book;
  };
  const staged = Object.fromEntries(
    ['ch-01', 'ch-02'].flatMap((slug, k) => PARTS.map((s) => [`${temp(slug, k)}.${s}`, original(slug, s)])),
  );

  it('moves every part of every source to its temp name, and writes no cursor', async () => {
    const book = seeded();

    const out = await run(book, plan(), 'stage');

    expect(files(book)).toEqual(staged);
    expect(out).toEqual(plan());
  });

  it('a re-run after a stop between two parts of one source finishes with the same files', async () => {
    const book = seeded();
    refuse('ch-02.peaks.json');
    await expect(run(book, plan(), 'stage')).rejects.toBeInstanceOf(take.TakeMoveStepError);
    expect(files(book)[`${temp('ch-02', 1)}.segments.json`]).toBeDefined();
    expect(files(book)['ch-02.peaks.json']).toBeDefined();
    faults.rename = null;

    const out = await run(book, plan(), 'stage');

    expect(files(book)).toEqual(staged);
    expect(out.lost).toEqual([]);
  });

  const one = () => journal({ stage: [stageEntry('ch-01', 'ch-02', 0, { parts: ['mp3'] })] });
  const source = 'ch-01.mp3';
  const target = `${temp('ch-01', 0)}.mp3`;

  it('present at the source, absent at the temp name: renames', async () => {
    const book = seedBook();
    write(book, source);

    const out = await run(book, one(), 'stage');

    expect(files(book)).toEqual({ [target]: bytes(source) });
    expect(out.lost).toEqual([]);
  });

  it('absent at the source, present at the temp name: done', async () => {
    const book = seedBook();
    write(book, target);

    const out = await run(book, one(), 'stage');

    expect(files(book)).toEqual({ [target]: bytes(target) });
    expect(out.lost).toEqual([]);
  });

  it('present at both: quarantines the copy at the source name', async () => {
    const book = seedBook();
    write(book, source, 'foreign');
    write(book, target);

    const out = await run(book, one(), 'stage');

    expect(files(book)).toEqual({ [target]: bytes(target), [`${FOREIGN}/${source}`]: 'foreign' });
    expect(out.lost).toEqual([]);
  });

  it('absent at both: appends the part to lost, keeping what was there', async () => {
    const book = seedBook();
    const before = { slug: 'ch-09', part: 'mp3' as const };

    const out = await run(book, { ...one(), lost: [before] }, 'stage');

    expect(files(book)).toEqual({});
    expect(out.lost).toEqual([before, { slug: 'ch-01', part: 'mp3' }]);
  });

  describe('the takeId check', () => {
    const entry = (over: Partial<RelabelStage> = {}) => journal({ stage: [stageEntry('ch-01', 'ch-02', 0, over)] });
    const other = bytes('ch-01.segments.json', X);

    it('another takeId at the source: every part still there is quarantined and lost; parts at temp stay', async () => {
      const book = seedBook();
      plant(book, 'ch-01', ['segments.json', 'peaks.json', 'previous.mp3', 'previous.segments.json']);
      write(book, 'ch-01.segments.json', other);
      write(book, `${temp('ch-01', 0)}.mp3`);

      const out = await run(book, entry(), 'stage');

      expect(files(book)).toEqual({
        [`${temp('ch-01', 0)}.mp3`]: bytes(`${temp('ch-01', 0)}.mp3`),
        [`${FOREIGN}/ch-01.segments.json`]: other,
        [`${FOREIGN}/ch-01.peaks.json`]: original('ch-01', 'peaks.json'),
        [`${FOREIGN}/ch-01.previous.mp3`]: original('ch-01', 'previous.mp3'),
        [`${FOREIGN}/ch-01.previous.segments.json`]: original('ch-01', 'previous.segments.json'),
      });
      expect(out.lost.map((l) => l.part).sort()).toEqual(
        ['peaks.json', 'previous.mp3', 'previous.segments.json', 'segments.json'],
      );
    });

    it('a quarantine stopped between two parts is finished by a re-run, nothing mismatched reaching temp', async () => {
      const book = seedBook();
      plant(book, 'ch-01');
      write(book, 'ch-01.segments.json', other);
      refuse('ch-01.peaks.json');
      await expect(run(book, entry(), 'stage')).rejects.toBeInstanceOf(take.TakeMoveStepError);
      faults.rename = null;

      const out = await run(book, entry(), 'stage');

      expect(Object.keys(files(book)).filter((n) => !n.startsWith('.orphaned/'))).toEqual([]);
      expect(out.lost.map((l) => l.part).sort()).toEqual([...PARTS].sort());
    });

    it('another previous takeId at the source: only the previous take is quarantined', async () => {
      const book = seedBook();
      plant(book, 'ch-01');
      write(book, 'ch-01.previous.segments.json', bytes('p', X));

      const out = await run(book, entry(), 'stage');

      expect(Object.keys(files(book)).sort()).toEqual(
        [
          `${FOREIGN}/ch-01.previous.mp3`,
          `${FOREIGN}/ch-01.previous.segments.json`,
          `${temp('ch-01', 0)}.mp3`,
          `${temp('ch-01', 0)}.peaks.json`,
          `${temp('ch-01', 0)}.segments.json`,
        ].sort(),
      );
      expect(out.lost.map((l) => l.part).sort()).toEqual(['previous.mp3', 'previous.segments.json']);
    });

    it('segments already at temp: a refilled source name is only a foreign copy', async () => {
      const book = seedBook();
      write(book, `${temp('ch-01', 0)}.segments.json`, original('ch-01', 'segments.json'));
      write(book, 'ch-01.segments.json', other);
      write(book, 'ch-01.peaks.json');

      const out = await run(book, entry({ parts: ['segments.json', 'peaks.json'] }), 'stage');

      expect(Object.keys(files(book)).sort()).toEqual(
        [`${FOREIGN}/ch-01.segments.json`, `${temp('ch-01', 0)}.peaks.json`, `${temp('ch-01', 0)}.segments.json`].sort(),
      );
      expect(out.lost).toEqual([]);
    });

    it('a null takeId and prevTakeId skip the check', async () => {
      const book = seedBook();
      plant(book, 'ch-01');
      write(book, 'ch-01.segments.json', other);

      const out = await run(book, entry({ takeId: null, prevTakeId: null }), 'stage');

      expect(Object.keys(files(book)).sort()).toEqual(PARTS.map((s) => `${temp('ch-01', 0)}.${s}`).sort());
      expect(out.lost).toEqual([]);
    });
  });
});

/* ---- drop ------------------------------------------------------------------ */

describe('the drop group', () => {
  const ONLY: TakeSuffix[] = ['peaks.json', 'previous.mp3', 'previous.segments.json'];
  const plan = () =>
    journal({
      drop: [
        { slug: 'ch-03', parts: [...PARTS], onlyCopy: false },
        { slug: 'ch-04', parts: [...ONLY], onlyCopy: true },
      ],
    });
  const seeded = (): Seeded => {
    const book = seedBook();
    plant(book, 'ch-03');
    plant(book, 'ch-04', ONLY);
    return book;
  };
  const dropped = Object.fromEntries([
    ...PARTS.map((s) => [discard('ch-03', 'drop', s), original('ch-03', s)]),
    [discard('ch-04', 'drop', 'peaks.json'), original('ch-04', 'peaks.json')],
    [`.orphaned/${EVENT}/ch-04.previous.mp3`, original('ch-04', 'previous.mp3')],
    [`.orphaned/${EVENT}/ch-04.previous.segments.json`, original('ch-04', 'previous.segments.json')],
  ]);

  it('discards each part, and keeps an only copy in the recorded event folder', async () => {
    const book = seeded();

    const out = await run(book, plan(), 'drop');

    expect(files(book)).toEqual(dropped);
    expect(out).toEqual(plan());
  });

  it('a re-run on a later day after a stop between two parts uses the recorded folder', async () => {
    const book = seeded();
    refuse('ch-04.previous.segments.json');
    await expect(run(book, plan(), 'drop')).rejects.toBeInstanceOf(take.TakeMoveStepError);
    expect(files(book)[`.orphaned/${EVENT}/ch-04.previous.mp3`]).toBeDefined();
    faults.rename = null;
    vi.useFakeTimers({ toFake: ['Date'], now: NEXT_DAY });

    const out = await run(book, plan(), 'drop');

    expect(files(book)).toEqual(dropped);
    expect(readdirSync(join(book.audio, '.orphaned'))).toEqual([EVENT]);
    expect(out.lost).toEqual([]);
  });

  const SOURCE = 'ch-04.previous.mp3';
  const rows = [
    ['a discarded previous take', false, discard('ch-04', 'drop', 'previous.mp3')],
    ['an only copy', true, `.orphaned/${EVENT}/${SOURCE}`],
  ] as const;

  describe.each(rows)('for %s', (_label, onlyCopy, target) => {
    const one = () => journal({ drop: [{ slug: 'ch-04', parts: ['previous.mp3'], onlyCopy }] });

    it('present at the source, absent at the target: renames', async () => {
      const book = seedBook();
      write(book, SOURCE);

      const out = await run(book, one(), 'drop');

      expect(files(book)).toEqual({ [target]: bytes(SOURCE) });
      expect(out.lost).toEqual([]);
    });

    it('absent at the source, present at the target: done', async () => {
      const book = seedBook();
      write(book, target, 'moved');

      const out = await run(book, one(), 'drop');

      expect(files(book)).toEqual({ [target]: 'moved' });
      expect(out.lost).toEqual([]);
    });

    it('present at both: quarantines the copy at the source name', async () => {
      const book = seedBook();
      write(book, SOURCE, 'foreign');
      write(book, target, 'moved');

      const out = await run(book, one(), 'drop');

      expect(files(book)).toEqual({ [target]: 'moved', [`${FOREIGN}/${SOURCE}`]: 'foreign' });
      expect(out.lost).toEqual([]);
    });

    it('absent at both: lost', async () => {
      const book = seedBook();

      const out = await run(book, one(), 'drop');

      expect(files(book)).toEqual({});
      expect(out.lost).toEqual([{ slug: 'ch-04', part: 'previous.mp3' }]);
    });
  });

  it('a journal with an only copy must record its event folder, named for its own jid', async () => {
    const book = seedBook();
    const { eventFolder: _eventFolder, ...without } = plan();

    for (const bad of [without, { ...plan(), eventFolder: `${WRITTEN_ON}-${X}` }]) {
      await expect(take.writeRelabelJournal(book.audio, bad as RelabelJournal)).rejects.toThrow('"eventFolder"');
    }
    expect(existsSync(join(book.audio, `.take-journal.relabel.${JID}.json`))).toBe(false);
  });
});

/* ---- clear-stale-previous -------------------------------------------------- */

describe('the clear-stale-previous group', () => {
  const plan = () => journal({ clearStalePrevious: ['ch-05', 'ch-06', 'ch-07'] });
  const FOUND: TakeSuffix[] = ['previous.mp3', 'previous.segments.json', 'previous.peaks.json'];
  const LIVE: TakeSuffix[] = ['mp3', 'segments.json'];
  const seeded = (): Seeded => {
    const book = seedBook();
    plant(book, 'ch-05', [...LIVE, ...FOUND]);
    plant(book, 'ch-06', ['previous.ogg']);
    return book;
  };
  const cleared = Object.fromEntries([
    ...LIVE.map((s) => [`ch-05.${s}`, original('ch-05', s)]),
    ...FOUND.map((s) => [discard('ch-05', 'stale', s), original('ch-05', s)]),
    [discard('ch-06', 'stale', 'previous.ogg'), original('ch-06', 'previous.ogg')],
  ]);

  it('moves only the previous parts present at run time, and records nothing as lost', async () => {
    const book = seeded();

    const out = await run(book, plan(), 'clear-stale-previous');

    expect(files(book)).toEqual(cleared);
    expect(out).toEqual(plan());
  });

  it('a re-run after a stop between two parts of one slug finishes with the same files', async () => {
    const book = seeded();
    refuse('ch-05.previous.peaks.json');
    await expect(run(book, plan(), 'clear-stale-previous')).rejects.toBeInstanceOf(take.TakeMoveStepError);
    expect(files(book)[discard('ch-05', 'stale', 'previous.mp3')]).toBeDefined();
    faults.rename = null;

    const out = await run(book, plan(), 'clear-stale-previous');

    expect(files(book)).toEqual(cleared);
    expect(out.lost).toEqual([]);
  });

  it('present at both: quarantines the copy at the slug name', async () => {
    const book = seedBook();
    write(book, 'ch-05.previous.mp3', 'foreign');
    write(book, discard('ch-05', 'stale', 'previous.mp3'), 'moved');

    await run(book, plan(), 'clear-stale-previous');

    expect(files(book)).toEqual({
      [discard('ch-05', 'stale', 'previous.mp3')]: 'moved',
      [`${FOREIGN}/ch-05.previous.mp3`]: 'foreign',
    });
  });
});

describe('runRelabelGroup', () => {
  it('refuses a handle that is not held', async () => {
    await expect(
      take.runRelabelGroup({ bookDir: workspaceRoot } as never, journal(), 'stage'),
    ).rejects.toThrow(/not held/);
  });
});
