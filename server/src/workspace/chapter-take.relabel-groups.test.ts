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
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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

/* ---- step 9 (#5380): land, metadata, cleanup and the forward driver ---------- */

const journalFile = (book: Seeded): string => join(book.audio, `.take-journal.relabel.${JID}.json`);
const readDisk = async (book: Seeded): Promise<RelabelJournal> => {
  const read = await take.readRelabelJournal(journalFile(book));
  if (read.kind !== 'ok') throw new Error(`journal read: ${read.kind}`);
  return read.journal;
};
async function forward(book: Seeded, j: RelabelJournal): Promise<{ lost: unknown[]; unreadable: unknown[] }> {
  const out = await lock.withBookOp(book.bookId, (h) => take.runRelabelForward(h, j, { sleep: async () => {} }));
  if (out === lock.BOOK_GONE) throw new Error('book gone');
  return out as { lost: unknown[]; unreadable: unknown[] };
}
const listing = (book: Seeded): string[] => Object.keys(files(book)).sort();
const seg = (takeId: string | undefined, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ takeId, chapterId: 90, chapterTitle: 'old', ...extra });

describe('the land group', () => {
  const one = (over: Partial<RelabelJournal> = {}) =>
    journal({ stage: [stageEntry('ch-01', 'ch-02', 0, { parts: ['mp3'] })], ...over });
  const tempMp3 = `${temp('ch-01', 0)}.mp3`;
  const targetMp3 = 'ch-02.mp3';

  it('a source not in landing: clears its target slug, appends to landing on disk, then renames', async () => {
    const book = seedBook();
    write(book, tempMp3);
    write(book, targetMp3, 'foreign');
    write(book, 'ch-02.previous.ogg', 'foreign previous');

    const out = await run(book, one(), 'land');

    expect(files(book)).toEqual({
      [targetMp3]: bytes(tempMp3),
      [`${FOREIGN}/${targetMp3}`]: 'foreign',
      [`${FOREIGN}/ch-02.previous.ogg`]: 'foreign previous',
      [`.take-journal.relabel.${JID}.json`]: expect.any(String),
    });
    expect(out.landing).toEqual([0]);
    expect((await readDisk(book)).landing).toEqual([0]);
    expect(out.lost).toEqual([]);
  });

  it('in landing, temp present, target absent: renames', async () => {
    const book = seedBook();
    write(book, tempMp3);

    await run(book, one({ landing: [0] }), 'land');

    expect(files(book)).toMatchObject({ [targetMp3]: bytes(tempMp3) });
    expect(listing(book).filter((n) => n.includes('relabel-'))).toEqual([]);
  });

  it('in landing, temp present, target present: the occupant is quarantined, never overwritten', async () => {
    const book = seedBook();
    write(book, tempMp3);
    write(book, targetMp3, 'occupant');

    await run(book, one({ landing: [0] }), 'land');

    expect(files(book)).toMatchObject({ [targetMp3]: bytes(tempMp3), [`${FOREIGN}/${targetMp3}`]: 'occupant' });
  });

  it('in landing, temp absent, target present: done', async () => {
    const book = seedBook();
    write(book, targetMp3, 'landed');

    const out = await run(book, one({ landing: [0] }), 'land');

    expect(files(book)).toEqual({ [targetMp3]: 'landed' });
    expect(out.lost).toEqual([]);
  });

  it('in landing, temp absent, target absent: lost', async () => {
    const book = seedBook();

    const out = await run(book, one({ landing: [0] }), 'land');

    expect(files(book)).toEqual({});
    expect(out.lost).toEqual([{ slug: 'ch-02', part: 'mp3' }]);
  });

  it('a source with no segments lands and is never quarantined as foreign', async () => {
    const book = seedBook();
    const entry = stageEntry('ch-01', 'ch-02', 0, { parts: ['mp3', 'peaks.json'], takeId: null, prevTakeId: null });
    write(book, `${temp('ch-01', 0)}.mp3`);
    write(book, `${temp('ch-01', 0)}.peaks.json`);
    const j = journal({ stage: [entry] });

    const landed = await run(book, j, 'land');
    const after = listing(book);

    expect(after.filter((n) => n.startsWith('ch-02.'))).toEqual(['ch-02.mp3', 'ch-02.peaks.json']);
    expect(after.some((n) => n.startsWith('.orphaned'))).toBe(false);
    /* The re-run reads `landing`, not the target: nothing is cleared again. */
    await run(book, landed, 'land');
    expect(listing(book)).toEqual(after);
  });

  it('a crash after the last rename and before the cursor write re-runs as a no-op', async () => {
    const book = seedBook();
    const j = journal({ stage: [stageEntry('ch-01', 'ch-02', 0), stageEntry('ch-02', 'ch-03', 1)] });
    for (const [slug, k] of [['ch-01', 0], ['ch-02', 1]] as const) {
      for (const s of PARTS) write(book, `${temp(slug, k)}.${s}`, original(slug, s));
    }
    await run(book, j, 'land');
    const before = files(book);

    const again = await run(book, await readDisk(book), 'land');

    expect(files(book)).toEqual(before);
    expect(again.lost).toEqual([]);
    expect(again.landing).toEqual([0, 1]);
  });
});

describe('the metadata group', () => {
  const entry = (over: Partial<RelabelStage> = {}) => stageEntry('ch-01', 'ch-02', 0, { newChapterId: 7, newChapterTitle: 'Seven', ...over });
  const landed = (over: Partial<RelabelStage> = {}) => journal({ stage: [entry(over)], landing: [0] });
  const readJson = (book: Seeded, name: string): Record<string, unknown> =>
    JSON.parse(readFileSync(join(book.audio, name), 'utf8')) as Record<string, unknown>;

  it('rewrites the target live and previous segments and the verdict rows that carry a chapterId', async () => {
    const book = seedBook();
    write(book, 'ch-02.segments.json', seg(A));
    write(book, 'ch-02.previous.segments.json', seg(B));
    write(book, 'ch-02.render-integrity.json', JSON.stringify([{ chapterId: 90, v: 1 }, { v: 2 }]));

    const out = await run(book, landed(), 'metadata');

    expect(readJson(book, 'ch-02.segments.json')).toEqual({ takeId: A, chapterId: 7, chapterTitle: 'Seven' });
    expect(readJson(book, 'ch-02.previous.segments.json')).toEqual({ takeId: B, chapterId: 7, chapterTitle: 'Seven' });
    expect(JSON.parse(readFileSync(join(book.audio, 'ch-02.render-integrity.json'), 'utf8'))).toEqual([
      { chapterId: 7, v: 1 },
      { v: 2 },
    ]);
    expect(out.unreadable).toEqual([]);
  });

  it('skips a target whose segments carry another takeId (and its verdict)', async () => {
    const book = seedBook();
    write(book, 'ch-02.segments.json', seg(X));
    write(book, 'ch-02.previous.segments.json', seg(B));
    write(book, 'ch-02.render-integrity.json', JSON.stringify([{ chapterId: 90 }]));

    await run(book, landed(), 'metadata');

    expect(readJson(book, 'ch-02.segments.json')).toEqual({ takeId: X, chapterId: 90, chapterTitle: 'old' });
    expect(readJson(book, 'ch-02.previous.segments.json')).toMatchObject({ chapterId: 7 });
    expect(JSON.parse(readFileSync(join(book.audio, 'ch-02.render-integrity.json'), 'utf8'))).toEqual([{ chapterId: 90 }]);
  });

  it('a source with no recorded takeId is rewritten whatever the file carries', async () => {
    const book = seedBook();
    write(book, 'ch-02.segments.json', seg(X));

    await run(book, landed({ takeId: null, prevTakeId: null }), 'metadata');

    expect(readJson(book, 'ch-02.segments.json')).toMatchObject({ chapterId: 7 });
  });

  it('a source not in landing is left alone', async () => {
    const book = seedBook();
    write(book, 'ch-02.segments.json', seg(A));

    await run(book, { ...landed(), landing: [] }, 'metadata');

    expect(readJson(book, 'ch-02.segments.json')).toMatchObject({ chapterId: 90 });
  });

  it('records an unparseable segments or verdict file under unreadable and does not throw', async () => {
    const book = seedBook();
    write(book, 'ch-02.segments.json', '{ not json');
    write(book, 'ch-02.previous.segments.json', seg(B));
    write(book, 'ch-02.render-integrity.json', '[');
    const j = landed({ takeId: null });

    const out = await run(book, j, 'metadata');

    expect(out.unreadable).toEqual([
      { slug: 'ch-02', part: 'segments.json' },
      { slug: 'ch-02', part: 'render-integrity.json' },
    ]);
    expect(readFileSync(join(book.audio, 'ch-02.segments.json'), 'utf8')).toBe('{ not json');
    expect(readJson(book, 'ch-02.previous.segments.json')).toMatchObject({ chapterId: 7 });
    /* A re-run does not record it twice. */
    expect((await run(book, out, 'metadata')).unreadable).toEqual(out.unreadable);
  });
});

describe('the cleanup group', () => {
  it('leaves no discard and no journal, and takes book for the unlink', async () => {
    const book = seedBook();
    write(book, discard('ch-03', 'drop', 'mp3'));
    write(book, discard('ch-05', 'stale', 'previous.mp3'));
    write(book, 'ch-02.mp3');
    write(book, `.take-journal.relabel.${X}.json`, 'another journal');
    const j = journal({ cursor: 'metadata' });
    await take.writeRelabelJournal(book.audio, j);
    const bookLock = await import('./book-lock.js');
    let open!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const held = new Promise<void>((r) => (entered = r));
    const holder = bookLock.withBookLock(book.bookId, async () => {
      entered();
      await gate;
    });
    await held;

    const cleaning = run(book, j, 'cleanup');
    await new Promise((r) => setTimeout(r, 150));
    expect(existsSync(journalFile(book))).toBe(true);
    open();
    await holder;
    await cleaning;

    expect(files(book)).toEqual({ 'ch-02.mp3': bytes('ch-02.mp3'), [`.take-journal.relabel.${X}.json`]: 'another journal' });
  });

  it('keeps the journal while a discard will not unlink', async () => {
    const book = seedBook();
    mkdirSync(join(book.audio, discard('ch-03', 'drop', 'mp3')));
    const j = journal({ cursor: 'metadata' });
    await take.writeRelabelJournal(book.audio, j);

    await expect(run(book, j, 'cleanup')).rejects.toThrow();

    expect(existsSync(journalFile(book))).toBe(true);
  });

  it('logs what was lost', async () => {
    const book = seedBook();
    const warn = vi.spyOn(console, 'warn');

    await run(book, journal({ lost: [{ slug: 'ch-02', part: 'mp3' }] }), 'cleanup');

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ch-02.mp3 was lost'));
  });
});

describe('runRelabelForward', () => {
  const plan = (cursor: RelabelJournal['cursor'] = 'state-landed') =>
    journal({
      cursor,
      hintsPrior: { existed: false, content: null },
      stage: [stageEntry('ch-01', 'ch-02', 0), stageEntry('ch-02', 'ch-03', 1)],
      drop: [{ slug: 'ch-04', parts: ['mp3', 'segments.json'], onlyCopy: false }],
      clearStalePrevious: ['ch-05'],
    });
  const seeded = (): Seeded => {
    const book = seedBook();
    plant(book, 'ch-01');
    plant(book, 'ch-02');
    plant(book, 'ch-04', ['mp3', 'segments.json']);
    plant(book, 'ch-05', ['mp3', 'previous.mp3']);
    return book;
  };
  const GROUPS = ['stage', 'drop', 'clear-stale-previous', 'land', 'metadata'] as const;

  it('runs every group, ends with no journal and no discard, and returns lost and unreadable', async () => {
    const book = seeded();
    await take.writeRelabelJournal(book.audio, plan());

    const out = await forward(book, plan());

    expect(out).toEqual({ lost: [], unreadable: [] });
    expect(listing(book)).toEqual(
      ['ch-02.mp3', 'ch-02.peaks.json', 'ch-02.previous.mp3', 'ch-02.previous.segments.json', 'ch-02.segments.json',
       'ch-03.mp3', 'ch-03.peaks.json', 'ch-03.previous.mp3', 'ch-03.previous.segments.json', 'ch-03.segments.json',
       'ch-05.mp3'].sort(),
    );
    expect(JSON.parse(readFileSync(join(book.audio, 'ch-03.segments.json'), 'utf8'))).toMatchObject({
      takeId: A,
      chapterId: 2,
      chapterTitle: 'Chapter 2',
    });
  });

  it.each(['state-landed', ...GROUPS.slice(0, -1)] as const)('from cursor %s ends in the same listing', async (cursor) => {
    const straight = seeded();
    await take.writeRelabelJournal(straight.audio, plan());
    await forward(straight, plan());

    const book = seeded();
    let j = plan();
    for (const group of GROUPS.slice(0, GROUPS.indexOf(cursor as never) + 1)) j = { ...(await run(book, j, group)), cursor: group };
    await take.writeRelabelJournal(book.audio, j);
    await forward(book, await readDisk(book));

    expect(Object.fromEntries(Object.entries(files(book)).sort())).toEqual(
      Object.fromEntries(Object.entries(files(straight)).sort()),
    );
  });

  it('drops hintsPrior at the first cursor rewrite after state-landed', async () => {
    const book = seeded();
    await take.writeRelabelJournal(book.audio, plan());
    refuse('ch-04.mp3');

    await expect(forward(book, plan())).rejects.toBeInstanceOf(take.TakeMoveStepError);

    const disk = await readDisk(book);
    expect(disk.cursor).toBe('stage');
    expect(disk.hintsPrior).toBeNull();
  });

  it('a refused rename mid-land leaves the cursor at clear-stale-previous and a re-run finishes', async () => {
    const book = seeded();
    await take.writeRelabelJournal(book.audio, plan());
    refuse(`${temp('ch-02', 1)}.peaks.json`);

    await expect(forward(book, plan())).rejects.toBeInstanceOf(take.TakeMoveStepError);

    expect((await readDisk(book)).cursor).toBe('clear-stale-previous');
    expect((await readDisk(book)).landing).toEqual([0, 1]);
    faults.rename = null;
    await forward(book, await readDisk(book));
    expect(existsSync(journalFile(book))).toBe(false);
    expect(files(book)['ch-03.peaks.json']).toBe(original('ch-02', 'peaks.json'));
    expect(listing(book).some((n) => n.startsWith('.orphaned'))).toBe(false);
  });

  it('refuses a journal whose state has not landed', async () => {
    const book = seeded();
    await expect(forward(book, plan('planned'))).rejects.toThrow(/before its state landed/);
  });

  it('refuses a handle that is not held', async () => {
    await expect(take.runRelabelForward({ bookDir: workspaceRoot } as never, journal())).rejects.toThrow(/not held/);
  });
});

describe('runRelabelForward never re-runs a finished group', () => {
  it('the group the cursor names is skipped: a name refilled after it is left where it is', async () => {
    const book = seedBook();
    write(book, 'ch-04.mp3', 'refilled after drop');
    write(book, discard('ch-04', 'drop', 'mp3'), 'dropped');
    const j = journal({
      cursor: 'drop',
      drop: [{ slug: 'ch-04', parts: ['mp3'], onlyCopy: false }],
    });
    await take.writeRelabelJournal(book.audio, j);

    await forward(book, j);

    expect(files(book)).toEqual({ 'ch-04.mp3': 'refilled after drop' });
  });
});
