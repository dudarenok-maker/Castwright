/* #4227 — the restructure edits journal and its replay, driven through every
   outcome on a temp book folder. The journal is built from a REAL applyMerge. */

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const writeFlag = vi.hoisted(() => ({ fail: false }));
/* #6714 -- the next `times` reads of a path ending in `name` miss it (OneDrive). */
const { fsFault } = vi.hoisted(() => ({ fsFault: { name: '', times: 0, code: 'ENOENT' } }));
/* The next `times` existence looks at a path ending in `name` find nothing, by either call. */
const { lookFault } = vi.hoisted(() => ({ lookFault: { name: '', times: 0 } }));
const missesLook = (path: unknown): boolean => {
  if (!lookFault.times || !String(path).endsWith(lookFault.name)) return false;
  lookFault.times--;
  return true;
};
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const existsSync = (path: Parameters<typeof real.existsSync>[0]) =>
    !missesLook(path) && real.existsSync(path);
  return { ...real, existsSync };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = (async (...args: Parameters<typeof real.readFile>) => {
    if (fsFault.times && String(args[0]).endsWith(fsFault.name)) {
      fsFault.times--;
      throw Object.assign(new Error(`mock ${fsFault.code}`), { code: fsFault.code });
    }
    return real.readFile(...args);
  }) as typeof real.readFile;
  const stat = (async (...args: Parameters<typeof real.stat>) => {
    if (missesLook(args[0])) throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
    return real.stat(...args);
  }) as typeof real.stat;
  return { ...real, readFile, stat };
});
vi.mock('../store/analysis-cache-rebuild.js', () => ({
  refreshCacheFromEdits: vi.fn(async () => 'rebuilt'),
}));
vi.mock('./state-io.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./state-io.js')>();
  return {
    ...real,
    writeJsonAtomic: vi.fn(async (...args: Parameters<typeof real.writeJsonAtomic>) => {
      if (writeFlag.fail && String(args[0]).endsWith('manuscript-edits.json')) {
        throw new Error('edits write boom');
      }
      return real.writeJsonAtomic(...args);
    }),
  };
});

import { applyMerge, carryMergedAwayKeys, type RestructureSentence } from './restructure.js';
import { carryEmptiedChapterIds } from './emptied-chapters.js';
import type { BookStateJson } from './scan.js';
import type { ChapterHint } from '../store/manuscripts.js';

let root: string;
let mod: typeof import('./restructure-edits-journal.js');
let refresh: ReturnType<typeof vi.fn>;
let n = 0;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'restructure-edits-journal-test-'));
  process.env.WORKSPACE_DIR = root;
  mod = await import('./restructure-edits-journal.js');
  refresh = (await import('../store/analysis-cache-rebuild.js')).refreshCacheFromEdits as never;
});

beforeEach(() => {
  writeFlag.fail = false;
  refresh.mockClear();
});

const sha = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');

function makeState(): BookStateJson {
  const titles = ['One', 'Two', 'Three'];
  return {
    bookId: 'test-book',
    manuscriptId: 'mid-1',
    title: 'Test',
    author: 'Tester',
    series: 'Standalones',
    seriesPosition: null,
    isStandalone: true,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: false,
    chapters: titles.map((t, i) => ({
      id: i + 1,
      title: t,
      slug: `0${i + 1}-${t.toLowerCase()}`,
      uuid: `uuid-${i + 1}`,
    })),
    coverGradient: ['#000', '#fff'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as BookStateJson;
}

function makeSentences(): RestructureSentence[] {
  const out: RestructureSentence[] = [];
  for (const c of [1, 2, 3]) {
    for (const id of [1, 2]) out.push({ id, chapterId: c, characterId: 'narr', text: `c${c}s${id}` });
  }
  return out;
}

const hints = (): ChapterHint[] => [
  { id: 1, title: 'One', body: 'a' },
  { id: 2, title: 'Two', body: 'b' },
  { id: 3, title: 'Three', body: 'c' },
];

interface Fixture {
  dir: string;
  editsPath: string;
  journalPath: string;
  statePath: string;
  oldState: BookStateJson;
  result: ReturnType<typeof applyMerge>;
  editsBytes: string;
  entry: Parameters<typeof import('./restructure-edits-journal.js').writeRestructureEditsJournal>[1];
}

/** Builds a book folder holding the OLD state, the old edits and a journal. */
async function fixture(
  opts: { mergedAwayKeys?: string[]; emptiedChapterIds?: number[]; noCarryNoText?: boolean } = {},
): Promise<Fixture> {
  const dir = join(root, `book-${++n}`);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  const oldState = makeState();
  /* An emptied chapter has no sentences. */
  const oldSentences = makeSentences().filter((s) => !opts.emptiedChapterIds?.includes(s.chapterId));
  const result = applyMerge(oldState, hints(), oldSentences, { chapterIds: [1, 2] });
  const editsBytes = JSON.stringify({
    sentences: oldSentences,
    ...(opts.mergedAwayKeys ? { mergedAwayKeys: opts.mergedAwayKeys } : {}),
    ...(opts.emptiedChapterIds ? { emptiedChapterIds: opts.emptiedChapterIds } : {}),
  });
  const f: Fixture = {
    dir,
    editsPath: join(dir, '.audiobook', 'manuscript-edits.json'),
    journalPath: join(dir, '.audiobook', 'restructure-edits-journal.json'),
    statePath: join(dir, '.audiobook', 'state.json'),
    oldState,
    result,
    editsBytes,
    entry: {
      editsSha256: sha(editsBytes),
      chapters: result.state.chapters.map((c) => ({ id: c.id, uuid: c.uuid! })),
      remap: result.remap,
      ...(opts.noCarryNoText ? {} : { carryNoText: { 1: 1, 2: 1, 3: 2 } }),
    },
  };
  writeFileSync(f.editsPath, editsBytes);
  writeFileSync(f.statePath, JSON.stringify(oldState));
  await mod.writeRestructureEditsJournal(dir, f.entry);
  return f;
}

const landState = (f: Fixture): void => writeFileSync(f.statePath, JSON.stringify(f.result.state));
const readEdits = (f: Fixture) =>
  JSON.parse(readFileSync(f.editsPath, 'utf8')) as {
    sentences: RestructureSentence[];
    mergedAwayKeys?: string[];
    emptiedChapterIds?: number[];
  };

describe('restructure edits journal replay (#4227)', () => {
  it('J1 replays the edits rewrite when the state landed. Red if: the rewrite, the unlink or the cache refresh is dropped', async () => {
    const f = await fixture();
    landState(f);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('replayed');
    expect(readEdits(f)).toEqual({ sentences: f.result.sentences });
    expect(readEdits(f).sentences.some((s) => s.chapterId === 3)).toBe(false);
    expect(existsSync(f.journalPath)).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls[0]![2]).toEqual({
      mode: 'replace',
      carryNoText: f.entry.carryNoText,
      edits: { sentences: f.result.sentences }, // #6912 -- what was written, not a second read
    });
  });

  it.each([
    ['manuscript-edits.json', 1],
    /* One miss: the state is read from the main file only, looked at twice. */
    ['state.json', 1],
  ])('J11 keeps the journal when %s is briefly missed (#6714). Red if: the second look is dropped', async (name, times) => {
    const f = await fixture();
    landState(f);
    writeFileSync(`${f.statePath}.bak.1`, JSON.stringify(f.oldState));
    Object.assign(fsFault, { name, times });
    await expect(mod.replayRestructureEditsJournal(f.dir, 'test-book')).resolves.toBe('replayed');
    expect(fsFault.times).toBe(0);
  });

  it('J2 carries the merged-away tombstones. Red if: the mergedAwayKeys carry is dropped from the rewrite', async () => {
    const f = await fixture({ mergedAwayKeys: ['3:1'] });
    landState(f);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('replayed');
    expect(readEdits(f).mergedAwayKeys).toEqual(carryMergedAwayKeys(['3:1'], f.result.remap));
    expect(readEdits(f).mergedAwayKeys).toEqual(['2:1']);
  });

  it('JE1 re-keys the emptied-chapter mark through carryNoText (#5319). Red if: the mark carry is dropped from the rewrite', async () => {
    const f = await fixture({ emptiedChapterIds: [3] });
    landState(f);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('replayed');
    expect(readEdits(f).emptiedChapterIds).toEqual(
      carryEmptiedChapterIds([3], readEdits(f).sentences, f.entry.carryNoText ?? {}),
    );
    expect(readEdits(f).emptiedChapterIds).toEqual([2]);
  });

  it('JE2 a journal without carryNoText writes no mark (#5319). Red if: an absent map keeps the old ids', async () => {
    const f = await fixture({ emptiedChapterIds: [3], noCarryNoText: true });
    landState(f);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('replayed');
    expect('emptiedChapterIds' in readEdits(f)).toBe(false);
  });

  it('J3 discards when the state did not land. Red if: the chapter-list comparison (guard c) is deleted', async () => {
    const f = await fixture();
    const before = readFileSync(f.editsPath);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('discarded');
    expect(readFileSync(f.editsPath).equals(before)).toBe(true);
    expect(existsSync(f.journalPath)).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('J4 discards when the edits were replaced since. Red if: the sha comparison (guard d) is deleted', async () => {
    const f = await fixture();
    landState(f);
    writeFileSync(f.editsPath, JSON.stringify({ sentences: makeSentences().slice(0, 3) }));
    const before = readFileSync(f.editsPath);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('discarded');
    expect(readFileSync(f.editsPath).equals(before)).toBe(true);
    expect(existsSync(f.journalPath)).toBe(false);
  });

  it('J5 returns none with no journal. Red if: the missing-journal early return is removed', async () => {
    const f = await fixture();
    landState(f);
    await mod.clearRestructureEditsJournal(f.dir);
    const edits = readFileSync(f.editsPath);
    const state = readFileSync(f.statePath);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('none');
    expect(readFileSync(f.editsPath).equals(edits)).toBe(true);
    expect(readFileSync(f.statePath).equals(state)).toBe(true);
  });

  it('J6 discards an unreadable journal. Red if: parse failure is not handled as a discard', async () => {
    const f = await fixture();
    landState(f);
    writeFileSync(f.journalPath, '{not json');
    const before = readFileSync(f.editsPath);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('discarded');
    expect(existsSync(f.journalPath)).toBe(false);
    expect(readFileSync(f.editsPath).equals(before)).toBe(true);
  });

  it('J7 discards a legacy state without uuids. Red if: guard c compares chapter ids only', async () => {
    const f = await fixture();
    const legacy = {
      ...f.result.state,
      chapters: f.result.state.chapters.map(({ uuid: _uuid, ...rest }) => rest),
    };
    writeFileSync(f.statePath, JSON.stringify(legacy));
    const before = readFileSync(f.editsPath);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('discarded');
    expect(readFileSync(f.editsPath).equals(before)).toBe(true);
  });

  it('J8 propagates a failing rewrite and keeps the journal. Red if: step 2e is wrapped in a catch that discards', async () => {
    const f = await fixture();
    landState(f);
    const before = readFileSync(f.editsPath);
    writeFlag.fail = true;
    await expect(mod.replayRestructureEditsJournal(f.dir, 'test-book')).rejects.toThrow('edits write boom');
    expect(existsSync(f.journalPath)).toBe(true);
    expect(readFileSync(f.editsPath).equals(before)).toBe(true);
  });

  it('J9 returns none and keeps the journal when state.json is absent. Red if: absent state discards', async () => {
    const f = await fixture();
    rmSync(f.statePath);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('none');
    expect(existsSync(f.journalPath)).toBe(true);
  });

  it('J12 keeps the journal when the edits are missing (#6856). Red if: missing edits discard it', async () => {
    const f = await fixture();
    landState(f);
    rmSync(f.editsPath);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('kept');
    expect(existsSync(f.journalPath)).toBe(true);
    expect(existsSync(f.editsPath)).toBe(false);
    writeFileSync(f.editsPath, f.editsBytes);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('replayed');
  });

  it('J13 keeps the journal when the edits cannot be read at both looks (#6856). Red if: an unreadable file discards it', async () => {
    const f = await fixture();
    landState(f);
    Object.assign(fsFault, { name: 'manuscript-edits.json', times: 2, code: 'EBUSY' });
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('kept');
    expect(fsFault.times).toBe(0);
    fsFault.code = 'ENOENT';
    expect(existsSync(f.journalPath)).toBe(true);
  });

  it('J14 keeps the journal when only the older state copy is there (#6856). Red if: the .bak list decides the discard', async () => {
    const f = await fixture();
    rmSync(f.statePath);
    writeFileSync(`${f.statePath}.bak.1`, JSON.stringify(f.oldState));
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('kept');
    expect(existsSync(f.journalPath)).toBe(true);
  });

  /* A write of state.json cut off between its two renames: no main file, the
     bytes of before in .bak.1, and the write's marker (old, so nothing waits on it). */
  function cutOff(f: Fixture, older: BookStateJson): void {
    rmSync(f.statePath, { force: true });
    writeFileSync(`${f.statePath}.bak.1`, JSON.stringify(older));
    const marker = `${f.statePath}.writing-1-1`;
    writeFileSync(marker, '');
    utimesSync(marker, new Date(0), new Date(0));
  }

  it('J16 discards when the state write of the change was cut off (#6856). Red if: the journal is kept for good', async () => {
    const f = await fixture();
    cutOff(f, f.oldState);
    const before = readFileSync(f.editsPath);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('discarded');
    expect(existsSync(f.journalPath)).toBe(false);
    expect(readFileSync(f.editsPath).equals(before)).toBe(true);
  });

  it('J17 replays when a LATER state write was cut off (#6856). Red if: the marker alone discards', async () => {
    const f = await fixture();
    cutOff(f, f.result.state);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('replayed');
    expect(readEdits(f)).toEqual({ sentences: f.result.sentences });
    expect(refresh.mock.calls[0]![0]).toEqual(f.result.state);
  });

  it('J18 judges the main file over an older copy left with a marker (#6856). Red if: the marker picks the older copy', async () => {
    const f = await fixture();
    cutOff(f, f.oldState);
    landState(f);
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('replayed');
    expect(refresh.mock.calls[0]![0]).toEqual(f.result.state);
  });

  it('J19 keeps the journal when the main file is hidden and the older copy matches (#6856). Red if: the .bak list is replayed on', async () => {
    const f = await fixture();
    landState(f);
    writeFileSync(`${f.statePath}.bak.1`, JSON.stringify(f.result.state));
    const before = readFileSync(f.editsPath);
    Object.assign(fsFault, { name: 'state.json', times: 3 });
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('kept');
    expect(fsFault.times).toBe(0);
    expect(existsSync(f.journalPath)).toBe(true);
    expect(readFileSync(f.editsPath).equals(before)).toBe(true);
  });

  it('J20 replays over a corrupt main file whose backup holds the new list (#6856). Red if: corrupt reads as hidden', async () => {
    const f = await fixture();
    writeFileSync(f.statePath, '{ torn');
    writeFileSync(`${f.statePath}.bak.1`, JSON.stringify(f.result.state));
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('replayed');
    expect(readEdits(f)).toEqual({ sentences: f.result.sentences });
  });

  it('J21 keeps the journal when a main file that is there cannot be read beside a left marker (#6856). Red if: the marker alone picks the older copy', async () => {
    const f = await fixture();
    cutOff(f, f.oldState);
    landState(f);
    const before = readFileSync(f.journalPath);
    Object.assign(fsFault, { name: 'state.json', times: Infinity });
    expect(await mod.replayRestructureEditsJournal(f.dir, 'test-book')).toBe('kept');
    fsFault.times = 0;
    expect(readFileSync(f.journalPath).equals(before)).toBe(true);
  });

  it.each(['manuscript-edits.json', 'state.json'])(
    'J15 an analysis registration still discards over a missing %s (#6856). Red if: it keeps the journal and locks the book',
    async (name) => {
      const f = await fixture();
      landState(f);
      if (name === 'state.json') {
        writeFileSync(`${f.statePath}.bak.1`, JSON.stringify(f.oldState));
        rmSync(f.statePath);
      } else rmSync(f.editsPath);
      expect(
        await mod.replayRestructureEditsJournal(f.dir, 'test-book', { discardMissing: true }),
      ).toBe('discarded');
      expect(existsSync(f.journalPath)).toBe(false);
    },
  );

  it.each(['restructure-edits-journal.json', 'state.json', 'manuscript-edits.json'])(
    'J22 an analysis registration keeps the journal when %s is there but locked (#6856). Red if: a lock discards it',
    async (name) => {
      const f = await fixture();
      landState(f);
      Object.assign(fsFault, { name, times: Infinity, code: 'EBUSY' });
      const outcome = await mod.replayRestructureEditsJournal(f.dir, 'test-book', { discardMissing: true });
      Object.assign(fsFault, { times: 0, code: 'ENOENT' });
      expect(outcome).toBe('kept');
      expect(existsSync(f.journalPath)).toBe(true);
    },
  );

  it.each(['state.json', 'manuscript-edits.json'])(
    'J23 an analysis registration keeps the journal when %s was hidden and is back (#6856). Red if: the missed reads alone discard it',
    async (name) => {
      const f = await fixture();
      landState(f);
      /* state.json is read once more than the edits. */
      Object.assign(fsFault, { name, times: name === 'state.json' ? 3 : 2 });
      expect(
        await mod.replayRestructureEditsJournal(f.dir, 'test-book', { discardMissing: true }),
      ).toBe('kept');
      expect(fsFault.times).toBe(0);
      expect(existsSync(f.journalPath)).toBe(true);
    },
  );

  it('J24 an analysis registration keeps the journal when the edits come back between its two existence looks (#6856). Red if: it looks once', async () => {
    const f = await fixture();
    landState(f);
    Object.assign(fsFault, { name: 'manuscript-edits.json', times: 2 });
    Object.assign(lookFault, { name: 'manuscript-edits.json', times: 1 });
    expect(
      await mod.replayRestructureEditsJournal(f.dir, 'test-book', { discardMissing: true }),
    ).toBe('kept');
    expect(fsFault.times).toBe(0);
    expect(lookFault.times).toBe(0);
    expect(existsSync(f.journalPath)).toBe(true);
  });

  it('J10 write and clear helpers. Red if: the schema stamp is dropped or clear throws on ENOENT', async () => {
    const f = await fixture();
    expect(JSON.parse(readFileSync(f.journalPath, 'utf8'))).toEqual({ schema: 1, ...f.entry });
    await mod.clearRestructureEditsJournal(f.dir);
    await expect(mod.clearRestructureEditsJournal(f.dir)).resolves.toBeUndefined();
  });
});
