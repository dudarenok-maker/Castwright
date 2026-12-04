/* Unit coverage for the rollback-preservation fsck (plan 20).
 *
 * Every case runs the boot fsck (`fsckAllBooks`) over a real book in a temp
 * workspace and pins what is on disk afterwards:
 *   (1) `<slug>.previous.<ext>` with no live audio: promoted by the take
 *       module's journalled `restoreTake` (R3-5, #4321) with its real
 *       extension and its sidecars, `state.json` stamped from it, no journal
 *       left.
 *   (2) `<slug>.previous.segments.json` alone (no audio sibling): quarantined
 *       by the take module's sweep, never deleted.
 *   (3) Live + previous both present: a valid pending revision, left alone.
 *
 * WORKSPACE_DIR is pointed at a tempdir BEFORE the modules load (paths.ts
 * caches it at import). */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

let workRoot: string;
let bookDir: string;
let audioRoot: string;
let fsck: typeof import('./fsck-orphan-audio.js');
let paths: typeof import('./paths.js');

beforeAll(async () => {
  workRoot = mkdtempSync(join(tmpdir(), 'fsck-orphan-audio-'));
  process.env.WORKSPACE_DIR = workRoot;
  paths = await import('./paths.js');
  fsck = await import('./fsck-orphan-audio.js');
});

afterAll(() => {
  rmSync(workRoot, { recursive: true, force: true });
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  rmSync(paths.BOOKS_ROOT, { recursive: true, force: true });
  bookDir = join(paths.BOOKS_ROOT, 'Fsck', 'Ser', 'Orphans');
  audioRoot = join(bookDir, 'audio');
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(audioRoot, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const statePath = (): string => join(bookDir, '.audiobook', 'state.json');

function seedState(slugs: string[]): void {
  writeFileSync(
    statePath(),
    JSON.stringify({
      bookId: paths.makeBookId('Fsck', 'Ser', 'Orphans'),
      manuscriptId: 'ms-orphans',
      title: 'Orphans',
      author: 'Fsck',
      series: 'Ser',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: false,
      chapters: slugs.map((slug, i) => ({ id: i + 1, title: slug, slug, uuid: `uuid-${i + 1}` })),
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
    }),
  );
}

function seedFile(name: string, contents = 'x'): void {
  writeFileSync(join(audioRoot, name), contents);
}

const has = (name: string): boolean => existsSync(join(audioRoot, name));
const text = (name: string): string => readFileSync(join(audioRoot, name), 'utf8');
const json = (name: string): Record<string, unknown> => JSON.parse(text(name)) as Record<string, unknown>;
const journals = (): string[] => readdirSync(audioRoot).filter((n) => n.includes('.take-journal.'));
const orphaned = (): string[] =>
  has('.orphaned')
    ? (readdirSync(join(audioRoot, '.orphaned'), { recursive: true }) as string[]).map((n) => basename(n))
    : [];
const chapterState = (slug: string): Record<string, unknown> =>
  (JSON.parse(readFileSync(statePath(), 'utf8')) as { chapters: Record<string, unknown>[] }).chapters.find(
    (c) => c.slug === slug,
  )!;

const AT = '2026-01-01T00:00:00.000Z';
const SEGMENTS = JSON.stringify({ synthesizedAt: AT, durationSec: 30, modelKey: 'kokoro-v1', segments: [] });

async function run(slugs: string[]): Promise<void> {
  seedState(slugs);
  const result = await fsck.fsckAllBooks();
  expect(result.errors).toEqual([]);
}

/** The journalled promotion's whole outcome for one chapter. */
function expectPromoted(slug: string, ext: 'mp3' | 'm4a' | 'ogg', bytes: string): void {
  expect(text(`${slug}.${ext}`)).toBe(bytes);
  expect(json(`${slug}.segments.json`)).toMatchObject({ synthesizedAt: AT });
  expect(has(`${slug}.previous.${ext}`)).toBe(false);
  expect(has(`${slug}.previous.segments.json`)).toBe(false);
  expect(journals()).toEqual([]);
  expect(chapterState(slug)).toMatchObject({ audioRenderedAt: AT, duration: '00:30' });
}

describe('boot fsck on half-preserved takes', () => {
  it('promotes <slug>.previous.mp3 back to live when <slug>.mp3 is missing (regen crash recovery)', async () => {
    seedFile('01-chapter-1.previous.mp3', 'preserved audio bytes');

    await run(['01-chapter-1']);

    expect(text('01-chapter-1.mp3')).toBe('preserved audio bytes');
    expect(has('01-chapter-1.previous.mp3')).toBe(false);
    expect(journals()).toEqual([]);
  });

  /* #3457/H13: the previous take keeps its REAL extension. */
  for (const [ext, bytes] of [
    ['mp3', 'ID3 mp3 bytes'],
    ['m4a', '\0\0\0\u0018ftyp m4a bytes'],
    ['ogg', 'OggS ogg bytes'],
  ] as const) {
    it(`promotes a lone .previous.${ext} with its segments to <slug>.${ext}, stamped, with no journal`, async () => {
      seedFile(`11-chapter-11.previous.${ext}`, bytes);
      seedFile('11-chapter-11.previous.segments.json', SEGMENTS);

      await run(['11-chapter-11']);

      expectPromoted('11-chapter-11', ext, bytes);
      if (ext !== 'mp3') expect(has('11-chapter-11.mp3')).toBe(false);
    });
  }

  it("never deletes an orphan <slug>.previous.segments.json: the sweep quarantines it (#4320)", async () => {
    seedFile('03-chapter-3.previous.segments.json', SEGMENTS);

    await run(['03-chapter-3']);

    expect(has('03-chapter-3.segments.json')).toBe(false);
    expect(orphaned()).toContain('03-chapter-3.previous.segments.json');
  });

  it('leaves a valid pending-revision pair (.mp3 + .previous.mp3 + .previous.segments.json) untouched', async () => {
    seedFile('04-chapter-4.mp3', 'live bytes');
    seedFile('04-chapter-4.previous.mp3', 'preserved bytes');
    seedFile('04-chapter-4.previous.segments.json', SEGMENTS);

    await run(['04-chapter-4']);

    expect(text('04-chapter-4.mp3')).toBe('live bytes');
    expect(text('04-chapter-4.previous.mp3')).toBe('preserved bytes');
    expect(has('04-chapter-4.previous.segments.json')).toBe(true);
  });

  /* #3457: the live take on an m4a/ogg book is `<slug>.m4a`/`.ogg`, never
     `<slug>.mp3`. A `.previous.mp3` beside it is a valid pending revision,
     not an orphan: promoting it would revert the chapter on every boot. */
  for (const ext of ['m4a', 'ogg'] as const) {
    it(`leaves a pending revision alone when the live take is .${ext} (#3457)`, async () => {
      seedFile(`10-chapter-10.${ext}`, 'live bytes');
      seedFile('10-chapter-10.segments.json', '{"live":true}');
      seedFile('10-chapter-10.previous.mp3', 'preserved bytes');
      seedFile('10-chapter-10.previous.segments.json', '{"live":false}');

      await run(['10-chapter-10']);

      expect(text(`10-chapter-10.${ext}`)).toBe('live bytes');
      expect(json('10-chapter-10.segments.json')).toMatchObject({ live: true });
      expect(has('10-chapter-10.mp3')).toBe(false);
      expect(text('10-chapter-10.previous.mp3')).toBe('preserved bytes');
      expect(json('10-chapter-10.previous.segments.json')).toMatchObject({ live: false });
    });
  }

  it('is a no-op on a fresh book with only live files', async () => {
    seedFile('05-chapter-5.mp3', 'live bytes');
    seedFile('05-chapter-5.segments.json', '{"segments":[]}');

    await run(['05-chapter-5']);

    expect(text('05-chapter-5.mp3')).toBe('live bytes');
    expect(orphaned()).toEqual([]);
    expect(journals()).toEqual([]);
  });

  it('returns an empty result on a non-existent audio root (fire-and-forget safe)', async () => {
    const result = await fsck.fsckOrphanAudio(join(workRoot, 'does-not-exist'));
    expect(result.recovered).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it('handles multiple orphans in a single boot without crosstalk', async () => {
    seedFile('06-chapter-6.previous.mp3', 'prev six'); // case 1
    seedFile('07-chapter-7.previous.segments.json', SEGMENTS); // case 2
    seedFile('08-chapter-8.mp3'); // valid live, no previous
    seedFile('09-chapter-9.mp3'); // valid live
    seedFile('09-chapter-9.previous.mp3', 'prev nine'); // pending revision: leave alone

    await run(['06-chapter-6', '07-chapter-7', '08-chapter-8', '09-chapter-9']);

    expect(text('06-chapter-6.mp3')).toBe('prev six');
    expect(has('07-chapter-7.mp3')).toBe(false);
    expect(orphaned()).toContain('07-chapter-7.previous.segments.json');
    expect(has('08-chapter-8.mp3')).toBe(true);
    expect(has('09-chapter-9.mp3')).toBe(true);
    expect(text('09-chapter-9.previous.mp3')).toBe('prev nine');
    expect(journals()).toEqual([]);
  });

  it('leaves a live take of one extension beside a previous of another alone, both directions (#3457)', async () => {
    seedFile('14-chapter-14.ogg', 'live ogg');
    seedFile('14-chapter-14.previous.mp3', 'prev mp3');
    seedFile('15-chapter-15.mp3', 'live mp3');
    seedFile('15-chapter-15.previous.m4a', 'prev m4a');

    await run(['14-chapter-14', '15-chapter-15']);

    expect(has('14-chapter-14.ogg')).toBe(true);
    expect(has('14-chapter-14.previous.mp3')).toBe(true);
    expect(has('14-chapter-14.mp3')).toBe(false);
    expect(has('15-chapter-15.mp3')).toBe(true);
    expect(has('15-chapter-15.previous.m4a')).toBe(true);
    expect(has('15-chapter-15.m4a')).toBe(false);
  });
});
