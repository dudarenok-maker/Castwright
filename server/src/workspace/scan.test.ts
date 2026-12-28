/* Integration tests for scanLibrary's derived book stats: characterCount,
   voiceCount, and runtime. Set WORKSPACE_DIR to a tempdir before importing
   the modules (paths.ts reads it at load time), then scaffold synthetic
   book layouts with varying completeness so each branch in scanBook gets
   exercised. */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let workspaceRoot: string;
let scanLibrary: typeof import('./scan.js').scanLibrary;
let makeBookId: typeof import('./paths.js').makeBookId;
let saveAnalysisCache: typeof import('../store/analysis-cache.js').saveAnalysisCache;
let clearAnalysisCache: typeof import('../store/analysis-cache.js').clearAnalysisCache;
/* Track every manuscriptId we seed a cache for so afterAll can sweep them.
   Cache files live at server/handoff/cache/<id>.json — outside the workspace
   tempdir, so the tempdir rmSync won't catch them. */
const seededManuscriptIds: string[] = [];

/* A finished analysis of `chapterIds`: Phase 0's stage1 plus a worded take per
   chapter (plan 287: a book is analysed only once its roster is final). The takes
   are not `[]`, which with no failure record means "no narratable text" and counts
   the chapter complete (#3507). `extra` overrides or adds cache fields. */
async function seedAnalysisCache(
  manuscriptId: string,
  chapterIds: number[],
  extra: Partial<import('../store/analysis-cache.js').AnalysisCache> = {},
): Promise<void> {
  const chapters: import('../store/analysis-cache.js').AnalysisCache['chapters'] = {};
  for (const id of chapterIds) {
    chapters[id] = [{ id: id * 100 + 1, chapterId: id, characterId: 'narrator', text: 'A line.' }] as never;
  }
  await saveAnalysisCache(manuscriptId, {
    stage1: { characters: [], chapters: [] },
    chapters,
    ...extra,
  });
  seededManuscriptIds.push(manuscriptId);
}

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';

function bookSkeleton(
  title: string,
  opts: {
    castConfirmed?: boolean;
    chapters?: Array<{ id: number; slug: string; generationState?: 'failed'; excluded?: boolean }>;
    language?: string | null;
    sentencesPredateChapters?: boolean;
  } = {},
) {
  const bookId = makeBookId(AUTHOR, SERIES, title);
  const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, title);
  const audioRoot = join(bookDir, 'audio');
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(audioRoot, { recursive: true });
  const chapters = opts.chapters ?? [{ id: 1, slug: 'chapter-one' }];
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `m_${bookId}`,
      title,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: !!opts.castConfirmed,
      ...(opts.sentencesPredateChapters ? { sentencesPredateChapters: true } : {}),
      chapters: chapters.map((c) => ({
        id: c.id,
        title: `Chapter ${c.id}`,
        slug: c.slug,
        ...(c.generationState ? { generationState: c.generationState } : {}),
        ...(c.excluded ? { excluded: true } : {}),
      })),
      coverGradient: ['#000', '#fff'],
      language: opts.language,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  return { bookId, bookDir, audioRoot };
}

function writeCast(bookDir: string, characters: Array<{ id: string; voiceId?: string }>) {
  writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters }));
}

function writeSegments(audioRoot: string, slug: string, durationSec: number) {
  writeFileSync(
    join(audioRoot, `${slug}.segments.json`),
    JSON.stringify({
      bookId: 'unused',
      chapterId: 1,
      chapterTitle: 'unused',
      durationSec,
      sampleRate: 24_000,
      modelKey: 'xtts_v2',
      synthesizedAt: new Date().toISOString(),
      segments: [],
    }),
  );
}

function flatten() {
  /* Convenience: scanLibrary returns the 3-level hierarchy; tests assert
     on a flat list since each test fixture only writes one book per case. */
  return scanLibrary().then((r) => r.authors.flatMap((a) => a.series.flatMap((s) => s.books)));
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-scan-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  /* Defer module load so paths.ts picks up WORKSPACE_DIR. */
  const scan = await import('./scan.js');
  const paths = await import('./paths.js');
  const cache = await import('../store/analysis-cache.js');
  scanLibrary = scan.scanLibrary;
  makeBookId = paths.makeBookId;
  saveAnalysisCache = cache.saveAnalysisCache;
  clearAnalysisCache = cache.clearAnalysisCache;
});

afterAll(async () => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  /* Clean up any cache fixtures we seeded — they live outside the tempdir
     in server/handoff/cache/ and would otherwise leak across runs. */
  for (const id of seededManuscriptIds) {
    await clearAnalysisCache(id).catch(() => {});
  }
  seededManuscriptIds.length = 0;
});

describe('scanLibrary derived stats', () => {
  it('analysing book (state-only, no cast) reports zero voices/characters and no runtime', async () => {
    bookSkeleton('Analysing Book');
    const books = await flatten();
    const b = books.find((x) => x.title === 'Analysing Book')!;
    expect(b.status).toBe('analysing');
    expect(b.characterCount).toBe(0);
    expect(b.voiceCount).toBe(0);
    expect(b.voiceIds).toEqual([]);
    expect(b.runtime).toBeUndefined();
  });

  it('cast_pending book reports cast counts but no runtime (no audio yet)', async () => {
    const { bookDir, bookId } = bookSkeleton('Cast Pending Book');
    /* Cast file alone isn't enough — the per-chapter analysis cache must
       also be complete or scanBook treats the book as still analysing. */
    await seedAnalysisCache(`m_${bookId}`, [1]);
    writeCast(bookDir, [
      { id: 'narrator' },
      { id: 'marlow', voiceId: 'voice-warm-male' },
      { id: 'wren', voiceId: 'voice-bright-young' },
    ]);
    const books = await flatten();
    const b = books.find((x) => x.title === 'Cast Pending Book')!;
    expect(b.status).toBe('cast_pending');
    expect(b.characterCount).toBe(3);
    expect(b.voiceCount).toBe(3);
    expect(b.runtime).toBeUndefined();
  });

  /* #6243 — an old Assign left Corvin holding Hespa's voice id: Corvin has no part in that voice. */
  it('a row that only borrowed a voiceId counts as a voice of its own', async () => {
    const { bookDir, bookId } = bookSkeleton('Borrowed Voice Book');
    await seedAnalysisCache(`m_${bookId}`, [1]);
    writeCast(bookDir, [{ id: 'hespa' }, { id: 'corvin', voiceId: 'hespa' }]);
    const b = (await flatten()).find((x) => x.title === 'Borrowed Voice Book')!;
    expect(b.voiceCount).toBe(2);
  });

  it('characters sharing a voiceId collapse into one voice slot', async () => {
    const { bookDir, bookId } = bookSkeleton('Shared Voice Book');
    await seedAnalysisCache(`m_${bookId}`, [1]);
    /* Both Hespa and Corvin use the library voice 'voice-elder-female' →
       voiceCount must be 2 (narrator + the shared voice), not 3. */
    writeCast(bookDir, [
      { id: 'narrator' },
      { id: 'hespa', voiceId: 'voice-elder-female' },
      { id: 'corvin', voiceId: 'voice-elder-female' },
    ]);
    const books = await flatten();
    const b = books.find((x) => x.title === 'Shared Voice Book')!;
    expect(b.characterCount).toBe(3);
    expect(b.voiceCount).toBe(2);
    /* voiceIds exposes the same deduped set (voiceId ?? id) so the library
       view can union across books for a distinct-voices total. The narrator
       has no voiceId, so it contributes its id. */
    expect([...b.voiceIds].sort()).toEqual(['narrator', 'voice-elder-female']);
  });

  it('complete book sums per-chapter segments.json into a formatted runtime', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Complete Book', {
      castConfirmed: true,
      chapters: [
        { id: 1, slug: 'ch-01' },
        { id: 2, slug: 'ch-02' },
        { id: 3, slug: 'ch-03' },
      ],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2, 3]);
    writeCast(bookDir, [{ id: 'narrator' }, { id: 'marlow', voiceId: 'voice-warm-male' }]);
    /* 1500 + 1500 + 600 = 3600 sec = 60 min = '1h 0m' */
    writeSegments(audioRoot, 'ch-01', 1500);
    writeSegments(audioRoot, 'ch-02', 1500);
    writeSegments(audioRoot, 'ch-03', 600);
    /* Audio files must exist for status → complete (matches audioDir filter
       in scan.ts:175). Content can be empty — the scanner only counts. */
    writeFileSync(join(audioRoot, 'ch-01.mp3'), '');
    writeFileSync(join(audioRoot, 'ch-02.mp3'), '');
    writeFileSync(join(audioRoot, 'ch-03.mp3'), '');

    const books = await flatten();
    const b = books.find((x) => x.title === 'Complete Book')!;
    expect(b.status).toBe('complete');
    expect(b.characterCount).toBe(2);
    expect(b.voiceCount).toBe(2);
    expect(b.runtime).toBe('1h 0m');
  });

  it('runtime under one hour formats as Xm only', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Short Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'only-ch' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeSegments(audioRoot, 'only-ch', 47 * 60); // 47 min
    writeFileSync(join(audioRoot, 'only-ch.mp3'), '');
    const books = await flatten();
    const b = books.find((x) => x.title === 'Short Book')!;
    expect(b.runtime).toBe('47m');
  });

  it('partially-generated book sums only the chapters with segments on disk', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Partial Book', {
      castConfirmed: true,
      chapters: [
        { id: 1, slug: 'p-01' },
        { id: 2, slug: 'p-02' },
        { id: 3, slug: 'p-03' },
      ],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2, 3]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    /* Only chapter 1 has been generated. Runtime reports just that chapter's
       duration instead of waiting for the whole book. */
    writeSegments(audioRoot, 'p-01', 30 * 60); // 30 min
    writeFileSync(join(audioRoot, 'p-01.mp3'), '');
    const books = await flatten();
    const b = books.find((x) => x.title === 'Partial Book')!;
    expect(b.status).toBe('generating');
    expect(b.runtime).toBe('30m');
  });

  it('malformed cast.json leaves counts at 0 without breaking the scan', async () => {
    const { bookDir, bookId } = bookSkeleton('Broken Cast Book');
    /* Seed a complete analysis cache so the partial-cache branch doesn't
       mask the cast.json branch we're actually testing. */
    await seedAnalysisCache(`m_${bookId}`, [1]);
    writeFileSync(join(bookDir, '.audiobook', 'cast.json'), '{not valid json');
    const books = await flatten();
    const b = books.find((x) => x.title === 'Broken Cast Book')!;
    /* Book row still renders; counts stay at 0 (the badge will show '—').
       Status falls back to 'analysing' — there's nothing to confirm on an
       unparseable cast file. */
    expect(b.status).toBe('analysing');
    expect(b.characterCount).toBe(0);
    expect(b.voiceCount).toBe(0);
  });

  it('empty cast.json (characters: []) reports analysing, not cast_pending', async () => {
    /* Regression: an aborted/reset analysis can leave behind a cast.json
       whose characters array is empty. Previously the scanner saw the file
       and flipped the badge to "Cast confirmation" — but there's nothing
       to confirm. Surface it as 'analysing' so re-opening the book routes
       back to the analysing view to finish the run. */
    const { bookDir, bookId } = bookSkeleton('Empty Cast Book');
    await seedAnalysisCache(`m_${bookId}`, [1]);
    writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: [] }));
    const books = await flatten();
    const b = books.find((x) => x.title === 'Empty Cast Book')!;
    expect(b.status).toBe('analysing');
    expect(b.characterCount).toBe(0);
    expect(b.voiceCount).toBe(0);
  });

  it('partial analysis cache (cast.json present, some chapters un-analysed) reports analysing with resume progress', async () => {
    /* Regression: a run that crashes / is killed midway can leave cast.json
       behind from a prior attempt while only some chapters made it into the
       analysis cache. Without cross-checking the cache the scanner would
       call this cast_pending and route the user to a confirm screen that
       silently drops the un-analysed chapters. Status must stay 'analysing'
       and surface a progress fraction matching the cache so the analysing
       view's progress bar resumes where it left off. */
    const { bookDir, bookId } = bookSkeleton('Half-Done Book', {
      chapters: [
        { id: 1, slug: 'h-01' },
        { id: 2, slug: 'h-02' },
        { id: 3, slug: 'h-03' },
        { id: 4, slug: 'h-04' },
      ],
    });
    /* 2 of 4 chapters analysed. */
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }, { id: 'marlow', voiceId: 'voice-warm-male' }]);
    const books = await flatten();
    const b = books.find((x) => x.title === 'Half-Done Book')!;
    expect(b.status).toBe('analysing');
    expect(b.progress).toBeCloseTo(0.5, 5);
  });

  it('excluded chapters do not count against analysis completion', async () => {
    /* If the user excluded chapters 1 + 2 (front-matter) and the analyser
       only ran on 3 + 4, that IS complete — excluded chapters never enter
       the cache. The scanner must use the active chapter list, not the
       raw chapter list, when judging whether analysis is done. */
    const { bookDir, bookId } = bookSkeleton('Excluded-Heavy Book', {
      chapters: [
        { id: 1, slug: 'x-01' },
        { id: 2, slug: 'x-02' },
        { id: 3, slug: 'x-03' },
        { id: 4, slug: 'x-04' },
      ],
    });
    /* Mark chapters 1 + 2 as excluded by rewriting state.json — the helper
       didn't take an excluded option, and adding one for one test isn't
       worth widening its surface. */
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId,
        manuscriptId: `m_${bookId}`,
        title: 'Excluded-Heavy Book',
        author: AUTHOR,
        series: SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: false,
        chapters: [
          { id: 1, title: 'Chapter 1', slug: 'x-01', excluded: true },
          { id: 2, title: 'Chapter 2', slug: 'x-02', excluded: true },
          { id: 3, title: 'Chapter 3', slug: 'x-03' },
          { id: 4, title: 'Chapter 4', slug: 'x-04' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    /* Cache covers only the active chapters (3 + 4). */
    await seedAnalysisCache(`m_${bookId}`, [3, 4]);
    writeCast(bookDir, [{ id: 'narrator' }, { id: 'marlow', voiceId: 'voice-warm-male' }]);
    const books = await flatten();
    const b = books.find((x) => x.title === 'Excluded-Heavy Book')!;
    expect(b.status).toBe('cast_pending');
    expect(b.chapterCount).toBe(2);
  });

  it('includes eligibleTtsEngines on the built book, scoped by language (fs-60)', async () => {
    bookSkeleton('Russian Eligibility Test', { language: 'ru' });
    const books = await flatten();
    const book = books.find((b) => b.title === 'Russian Eligibility Test');
    expect(book?.eligibleTtsEngines?.slice().sort()).toEqual(['coqui', 'qwen']);
  });

  it('zh resolves to coqui + qwen via the scan pipeline now that fs-59 W4b opened Coqui for zh/ja (fs-60)', async () => {
    bookSkeleton('Chinese Eligibility Test', { language: 'zh' });
    const books = await flatten();
    const book = books.find((b) => b.title === 'Chinese Eligibility Test');
    expect(book?.eligibleTtsEngines?.slice().sort()).toEqual(['coqui', 'qwen']);
  });

  it('a genuinely still-unsupported language resolves to qwen-only eligibility (fs-60)', async () => {
    bookSkeleton('Korean Eligibility Test', { language: 'ko' });
    const books = await flatten();
    const book = books.find((b) => b.title === 'Korean Eligibility Test');
    expect(book?.eligibleTtsEngines).toEqual(['qwen']);
  });
  it('an unset language emits eligibleTtsEngines: [] — never the permissive English set (Task 6)', async () => {
    /* The control that matters: a book WITH a language keeps its eligible set
       (covered by the three tests above). An UNSET book must fail closed,
       because `eligibleTtsEngines` gates "Proceed anyway", lockedToQwen, and
       the engine picker — defaulting it to English would be the most
       permissive set exactly where the language is unknown. */
    bookSkeleton('Unset-Language Book', { language: undefined });
    const books = await flatten();
    const book = books.find((b) => b.title === 'Unset-Language Book');
    expect(book?.eligibleTtsEngines).toEqual([]);
    /* The display `language` keeps defaulting for the card badge — only the
       authoritative engine set fails closed. */
    expect(book?.language).toBe('en');
  });

  it('an unset book carries languageSet: false — the honest signal (Task 8)', async () => {
    /* The mutation target for Task 8's receipt: force languageSet to a
       constant `true` and this must go red — an unset book really is `false`,
       and the whole point of the field is that `language` (still 'en' here for
       the badge) does NOT tell you that. */
    bookSkeleton('Unset-Language Signal Book', { language: undefined });
    const books = await flatten();
    const book = books.find((b) => b.title === 'Unset-Language Signal Book');
    expect(book?.languageSet).toBe(false);
    /* The display value keeps defaulting — only the honest signal flips. */
    expect(book?.language).toBe('en');
    expect(book?.eligibleTtsEngines).toEqual([]);
  });

  it('a book with a language carries languageSet: true (Task 8 additive control)', async () => {
    /* The control that proves the change is additive: a book WITH a language
       reports `true`, and its `language` / `eligibleTtsEngines` are exactly
       what they were before this task landed. */
    bookSkeleton('Set-Language Control Book', { language: 'ru' });
    const books = await flatten();
    const book = books.find((b) => b.title === 'Set-Language Control Book');
    expect(book?.languageSet).toBe(true);
    expect(book?.language).toBe('ru');
    expect(book?.eligibleTtsEngines?.slice().sort()).toEqual(['coqui', 'qwen']);
  });

  it('a stored null language behaves as unset, not as en — languageSet false (Task 8)', async () => {
    /* A surrendered detection persists `null` on disk; that is stated absence,
       exactly like a missing key — `languageSet` must be false and the engine
       set must fail closed, never resolve to the permissive English set. */
    bookSkeleton('Stored-Null-Language Book', { language: null });
    const books = await flatten();
    const book = books.find((b) => b.title === 'Stored-Null-Language Book');
    expect(book?.languageSet).toBe(false);
    expect(book?.eligibleTtsEngines).toEqual([]);
  });

  it('the library scan does not throw on an unset book — it still returns it (Task 6)', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Unset-Language No-Throw Book', {
      castConfirmed: true,
    });
    await seedAnalysisCache(`m_${bookId}`, [1]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeSegments(audioRoot, 'chapter-one', 60);
    writeFileSync(join(audioRoot, 'chapter-one.mp3'), '');
    /* scanLibrary must complete and still include the unset book — one unset
       book breaking the whole library scan is the failure mode Task 6 rules
       out. */
    const books = await flatten();
    const b = books.find((x) => x.title === 'Unset-Language No-Throw Book');
    expect(b).toBeDefined();
    expect(b?.eligibleTtsEngines).toEqual([]);
  });


  it('malformed segments.json is skipped without breaking the runtime total', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Mixed Segments Book', {
      castConfirmed: true,
      chapters: [
        { id: 1, slug: 'ms-01' },
        { id: 2, slug: 'ms-02' },
      ],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeSegments(audioRoot, 'ms-01', 600);
    writeFileSync(join(audioRoot, 'ms-02.segments.json'), '{not valid');
    writeFileSync(join(audioRoot, 'ms-01.mp3'), '');
    writeFileSync(join(audioRoot, 'ms-02.mp3'), '');
    const books = await flatten();
    const b = books.find((x) => x.title === 'Mixed Segments Book')!;
    /* Only ms-01's 10 minutes is counted; ms-02's bad JSON doesn't poison
       the whole row. */
    expect(b.runtime).toBe('10m');
  });
});

describe('scanLibrary backfills audioModelKey from segments.json', () => {
  /* Regression for the engine-drift feature (plan 35). A book rendered
     before the audioModelKey/audioRenderedAt fields landed in state.json
     should have those fields lazy-migrated from each chapter's segments
     file on the next scan. The disk write is idempotent so subsequent
     scans on a fully-backfilled book are free. */
  it('upgrades state.json with audioModelKey + audioRenderedAt when missing', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Pre-Drift Book', {
      castConfirmed: true,
      chapters: [
        { id: 1, slug: 'pd-01' },
        { id: 2, slug: 'pd-02' },
      ],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    /* writeSegments writes modelKey 'xtts_v2' + a fresh synthesizedAt
       — both audio files present so the chapter counts as rendered. */
    writeSegments(audioRoot, 'pd-01', 120);
    writeSegments(audioRoot, 'pd-02', 240);
    writeFileSync(join(audioRoot, 'pd-01.mp3'), '');
    writeFileSync(join(audioRoot, 'pd-02.mp3'), '');

    await flatten(); // triggers scanBook → backfill writes back

    /* Re-read state.json — both chapters now carry audioModelKey + audioRenderedAt. */
    const fs = await import('node:fs/promises');
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const persisted = JSON.parse(await fs.readFile(statePath, 'utf-8'));
    expect(persisted.chapters).toHaveLength(2);
    for (const ch of persisted.chapters) {
      expect(ch.audioModelKey).toBe('xtts_v2');
      expect(typeof ch.audioRenderedAt).toBe('string');
      expect(ch.audioRenderedAt.length).toBeGreaterThan(0);
    }
  });

  it('leaves an already-stamped chapter untouched and does not bump updatedAt', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Already-Stamped Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'as-01' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeSegments(audioRoot, 'as-01', 60);
    writeFileSync(join(audioRoot, 'as-01.mp3'), '');

    /* Pre-stamp the chapter with a DIFFERENT engine than the segments
       file claims. The backfill should NOT overwrite an existing stamp
       — once written it's authoritative until the chapter regenerates. */
    const fs = await import('node:fs/promises');
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const before = JSON.parse(await fs.readFile(statePath, 'utf-8'));
    before.chapters[0].audioModelKey = 'kokoro-v1';
    before.chapters[0].audioRenderedAt = '2026-01-01T00:00:00.000Z';
    const beforeUpdatedAt = before.updatedAt;
    await fs.writeFile(statePath, JSON.stringify(before));

    await flatten();

    const after = JSON.parse(await fs.readFile(statePath, 'utf-8'));
    /* Existing stamp wins. */
    expect(after.chapters[0].audioModelKey).toBe('kokoro-v1');
    expect(after.chapters[0].audioRenderedAt).toBe('2026-01-01T00:00:00.000Z');
    /* updatedAt wasn't bumped because no backfill was needed. The whole
       file is byte-identical to `before`, but at minimum updatedAt must
       not change. */
    expect(after.updatedAt).toBe(beforeUpdatedAt);
  });

  it('does not touch state.json when no chapters need backfilling and all are already stamped', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('All-Stamped Book', {
      castConfirmed: true,
      chapters: [
        { id: 1, slug: 'ast-01' },
        { id: 2, slug: 'ast-02' },
      ],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeSegments(audioRoot, 'ast-01', 60);
    writeSegments(audioRoot, 'ast-02', 60);
    writeFileSync(join(audioRoot, 'ast-01.mp3'), '');
    writeFileSync(join(audioRoot, 'ast-02.mp3'), '');

    const fs = await import('node:fs/promises');
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const before = JSON.parse(await fs.readFile(statePath, 'utf-8'));
    for (const ch of before.chapters) {
      ch.audioModelKey = 'xtts_v2';
      ch.audioRenderedAt = '2026-04-01T00:00:00.000Z';
      /* Stamp duration too so the new duration-backfill leg doesn't
         trigger a rewrite — same "everything already migrated" shape. */
      ch.duration = '01:00';
      /* srv-35 — stamp a uuid so the lazy uuid backfill has nothing to
         migrate either; keeps the "everything already migrated" shape. */
      ch.uuid = `u-${ch.id}`;
    }
    await fs.writeFile(statePath, JSON.stringify(before));
    const beforeContent = await fs.readFile(statePath, 'utf-8');

    await flatten();

    /* Steady-state read: no chapter needs backfilling, so state.json
       is byte-identical to before. This pins the "free idempotent
       repeat" property of the migration helper. */
    const afterContent = await fs.readFile(statePath, 'utf-8');
    expect(afterContent).toBe(beforeContent);
  });

  /* Regression for the duration-backfill bug: chapters whose audio rendered
     before the per-chapter `duration` state.json write block landed (or
     under a code path that updates audioModelKey/audioRenderedAt without
     duration — see scan.ts lazy migration) sit at the analysis-seeded
     '00:00' string even though the segments file beside the MP3 carries
     the real PCM duration. The Listen view chapter rows pick that up
     from state.json on hydrate and display 00:00 next to a fully-rendered
     chapter. Backfill closes the loop on the next scan. */
  it('backfills chapter.duration from segments.json when 00:00 / missing', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Zero-Duration Book', {
      castConfirmed: true,
      chapters: [
        { id: 1, slug: 'zd-01' },
        { id: 2, slug: 'zd-02' },
      ],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeSegments(audioRoot, 'zd-01', 490.048); // → '08:10'
    writeSegments(audioRoot, 'zd-02', 768); // → '12:48'
    writeFileSync(join(audioRoot, 'zd-01.mp3'), '');
    writeFileSync(join(audioRoot, 'zd-02.mp3'), '');

    /* Pre-stamp duration='00:00' on ch1, leave ch2 with duration undefined.
       Both should be backfilled — the bug case from the field had a mix of
       these two unset shapes. */
    const fs = await import('node:fs/promises');
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const before = JSON.parse(await fs.readFile(statePath, 'utf-8'));
    before.chapters[0].duration = '00:00';
    /* ch2 has no `duration` field at all — bookSkeleton omits it by default */
    await fs.writeFile(statePath, JSON.stringify(before));

    await flatten();

    const after = JSON.parse(await fs.readFile(statePath, 'utf-8'));
    expect(after.chapters[0].duration).toBe('08:10');
    expect(after.chapters[1].duration).toBe('12:48');
  });

  it('leaves a chapter with a real duration alone — segments.json must not overwrite a user-visible value', async () => {
    /* Regression: if a chapter's state.json `duration` is a non-placeholder
       string ('11:14') and its segments.json carries a slightly different
       durationSec (e.g. encode-vs-PCM rounding could make these differ by
       a few seconds in either direction), backfill must NOT clobber the
       state.json value. The duration field is sticky once written —
       regeneration is the only path allowed to change it. */
    const { bookDir, audioRoot, bookId } = bookSkeleton('Sticky-Duration Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'sd-01' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeSegments(audioRoot, 'sd-01', 670); // segments would format as '11:10'
    writeFileSync(join(audioRoot, 'sd-01.mp3'), '');

    const fs = await import('node:fs/promises');
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const before = JSON.parse(await fs.readFile(statePath, 'utf-8'));
    before.chapters[0].duration = '11:14'; // user-visible value, different from segments
    before.chapters[0].audioModelKey = 'kokoro-v1';
    before.chapters[0].audioRenderedAt = '2026-05-22T00:00:00.000Z';
    await fs.writeFile(statePath, JSON.stringify(before));

    await flatten();

    const after = JSON.parse(await fs.readFile(statePath, 'utf-8'));
    expect(after.chapters[0].duration).toBe('11:14');
  });
});

describe('voices_pending status', () => {
  it('castConfirmed + 0 rendered + 0 failed → voices_pending', async () => {
    const { bookDir, bookId } = bookSkeleton('Cast Ready Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'cr-1' }, { id: 2, slug: 'cr-2' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    // no audio, no failure → generation not started
    const b = (await flatten()).find((x) => x.title === 'Cast Ready Book')!;
    expect(b.status).toBe('voices_pending');
    expect(b.progress).toBeUndefined();
  });

  it('castConfirmed + 1 rendered → generating (not voices_pending)', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Started Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'sb-1' }, { id: 2, slug: 'sb-2' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeSegments(audioRoot, 'sb-1', 30 * 60);
    writeFileSync(join(audioRoot, 'sb-1.mp3'), '');
    const b = (await flatten()).find((x) => x.title === 'Started Book')!;
    expect(b.status).toBe('generating');
  });

  it('castConfirmed + 0 rendered but a chapter failed → generating (not voices_pending)', async () => {
    const { bookDir, bookId } = bookSkeleton('Failed First Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'ff-1', generationState: 'failed' }, { id: 2, slug: 'ff-2' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    const b = (await flatten()).find((x) => x.title === 'Failed First Book')!;
    expect(b.status).toBe('generating');
  });

  it('castConfirmed + all rendered → complete (not voices_pending)', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Done Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'db-1' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeSegments(audioRoot, 'db-1', 20 * 60);
    writeFileSync(join(audioRoot, 'db-1.mp3'), '');
    const b = (await flatten()).find((x) => x.title === 'Done Book')!;
    expect(b.status).toBe('complete');
  });

  /* #4166: the card's completedChapters counts chapters with a LIVE take (the
     book-state finder), not files matching an extension list. */
  it('an Opus book with both chapters as .ogg → complete, 2/2', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Opus Done Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'od-1' }, { id: 2, slug: 'od-2' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeFileSync(join(audioRoot, 'od-1.ogg'), '');
    writeFileSync(join(audioRoot, 'od-2.ogg'), '');
    const b = (await flatten()).find((x) => x.title === 'Opus Done Book')!;
    expect(b.status).toBe('complete');
    expect(b.completedChapters).toBe(2);
    expect(b.chapterCount).toBe(2);
  });

  it('a preserved .previous.mp3 beside a live take does not count as a second chapter → generating, 1/2', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Previous Overcount Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'po-1' }, { id: 2, slug: 'po-2' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeFileSync(join(audioRoot, 'po-1.mp3'), '');
    writeFileSync(join(audioRoot, 'po-1.previous.mp3'), '');
    const b = (await flatten()).find((x) => x.title === 'Previous Overcount Book')!;
    expect(b.status).toBe('generating');
    expect(b.completedChapters).toBe(1);
  });

  it('a chapter with only a .previous.mp3 is not complete', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Previous Only Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'pv-1' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeFileSync(join(audioRoot, 'pv-1.previous.mp3'), '');
    const b = (await flatten()).find((x) => x.title === 'Previous Only Book')!;
    expect(b.status).toBe('voices_pending');
    expect(b.completedChapters).toBe(0);
  });

  it('counts chapters, not files: an excluded chapter whose take is still on disk is not counted → generating, 1/2', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Excluded Take Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'xt-1', excluded: true }, { id: 2, slug: 'xt-2' }, { id: 3, slug: 'xt-3' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2, 3]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeFileSync(join(audioRoot, 'xt-1.mp3'), '');
    writeFileSync(join(audioRoot, 'xt-2.mp3'), '');
    const b = (await flatten()).find((x) => x.title === 'Excluded Take Book')!;
    expect(b.status).toBe('generating');
    expect(b.completedChapters).toBe(1);
  });

  it('counts chapters, not files: a chapter with both .mp3 and .ogg counts once → generating, 1/2', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Two Formats Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'tf-1' }, { id: 2, slug: 'tf-2' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeFileSync(join(audioRoot, 'tf-1.mp3'), '');
    writeFileSync(join(audioRoot, 'tf-1.ogg'), '');
    const b = (await flatten()).find((x) => x.title === 'Two Formats Book')!;
    expect(b.status).toBe('generating');
    expect(b.completedChapters).toBe(1);
  });

  /* #4329 H5: completedChapters reads through the take leaf and is unchanged
     for every live format; a lone .previous / .next-x file is never a live take. */
  it.each(['mp3', 'm4a', 'ogg'])('H5: a book with every chapter as .%s → complete, 2/2', async (ext) => {
    const { bookDir, audioRoot, bookId } = bookSkeleton(`H5 ${ext} Book`, {
      castConfirmed: true,
      chapters: [{ id: 1, slug: `h5${ext}-1` }, { id: 2, slug: `h5${ext}-2` }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeFileSync(join(audioRoot, `h5${ext}-1.${ext}`), '');
    writeFileSync(join(audioRoot, `h5${ext}-2.${ext}`), '');
    const b = (await flatten()).find((x) => x.title === `H5 ${ext} Book`)!;
    expect(b.status).toBe('complete');
    expect(b.completedChapters).toBe(2);
  });

  it('H5: a lone <slug>.previous.mp3 and a lone <slug>.next-x.mp3 are not live takes → 0/2', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('H5 Lone Book', {
      castConfirmed: true,
      chapters: [{ id: 1, slug: 'h5l-1' }, { id: 2, slug: 'h5l-2' }],
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeFileSync(join(audioRoot, 'h5l-1.previous.mp3'), '');
    writeFileSync(join(audioRoot, 'h5l-2.next-x.mp3'), '');
    const b = (await flatten()).find((x) => x.title === 'H5 Lone Book')!;
    expect(b.completedChapters).toBe(0);
  });
});

/* #3507 — a no-text chapter (a `[]` take with no failure record) is never
   rendered, so the card counts it complete. It is not evidence that generation
   has started. */
describe('scan status — no-text chapters (#3507)', () => {
  async function scanConfirmed(
    title: string,
    slugs: string[],
    cache: Partial<import('../store/analysis-cache.js').AnalysisCache>,
    audio: string[] = [],
  ) {
    const chapters = slugs.map((slug, i) => ({ id: i + 1, slug }));
    const { bookDir, bookId, audioRoot } = bookSkeleton(title, { castConfirmed: true, chapters });
    const ids = chapters.map((c) => c.id);
    await seedAnalysisCache(`m_${bookId}`, ids, cache);
    writeCast(bookDir, [{ id: 'narrator' }]);
    for (const slug of audio) writeFileSync(join(audioRoot, `${slug}.mp3`), '');
    return (await flatten()).find((x) => x.title === title)!;
  }
  const take = (id: number) =>
    [{ id: id * 100 + 1, chapterId: id, characterId: 'narrator', text: 'A line.' }] as never;

  it('one chapter rendered and the other without text → complete, 2/2', async () => {
    const b = await scanConfirmed('NT Complete', ['nta-1', 'nta-2'], { chapters: { 1: take(1), 2: [] } }, [
      'nta-1',
    ]);
    expect(b.completedChapters).toBe(2);
    expect(b.status).toBe('complete');
  });

  it('a [] take with a failure record is not complete → generating, 1/2', async () => {
    const b = await scanConfirmed(
      'NT Failed Empty',
      ['ntb-1', 'ntb-2'],
      { chapters: { 1: take(1), 2: [] }, failedChapterIds: [2] },
      ['ntb-1'],
    );
    expect(b.completedChapters).toBe(1);
    expect(b.status).toBe('generating');
  });

  it('nothing rendered and one chapter without text stays voices_pending, 1/2', async () => {
    const b = await scanConfirmed('NT Not Started', ['ntc-1', 'ntc-2'], {
      chapters: { 1: take(1), 2: [] },
    });
    expect(b.status).toBe('voices_pending');
    expect(b.completedChapters).toBe(1);
  });

  it('the generating progress includes the chapter without text → 2/3', async () => {
    const b = await scanConfirmed(
      'NT Progress',
      ['ntd-1', 'ntd-2', 'ntd-3'],
      { chapters: { 1: take(1), 2: [], 3: take(3) } },
      ['ntd-1'],
    );
    expect(b.status).toBe('generating');
    expect(b.completedChapters).toBe(2);
    expect(b.progress).toBeCloseTo(2 / 3, 5);
  });

  it('a chapter without text that also has a live take is counted once', async () => {
    const b = await scanConfirmed(
      'NT Counted Once',
      ['nte-1', 'nte-2'],
      { chapters: { 1: [], 2: take(2) } },
      ['nte-1'],
    );
    expect(b.completedChapters).toBe(1);
    expect(b.status).toBe('generating');
  });
});

/* #5319 — a chapter the user emptied has no cache key; once the book has reached
   Confirm it counts complete with no audio, like a no-text chapter. */
describe('scan status — emptied chapters (#5319)', () => {
  it('a confirmed book whose second chapter was emptied is complete, 2/2', async () => {
    const chapters = [
      { id: 1, slug: 'emp-1' },
      { id: 2, slug: 'emp-2' },
    ];
    const { bookDir, bookId, audioRoot } = bookSkeleton('Emptied Complete', { castConfirmed: true, chapters });
    await seedAnalysisCache(`m_${bookId}`, [1]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeFileSync(join(audioRoot, 'emp-1.mp3'), '');
    writeFileSync(
      join(bookDir, '.audiobook', 'manuscript-edits.json'),
      JSON.stringify({
        sentences: [{ id: 101, chapterId: 1, characterId: 'narrator', text: 'A line.' }],
        emptiedChapterIds: [2],
      }),
    );
    const b = (await flatten()).find((x) => x.title === 'Emptied Complete')!;
    expect(b.completedChapters).toBe(2);
    expect(b.status).toBe('complete');
  });

  it('does not count a marked chapter done while the saved edits predate the chapter list', async () => {
    const chapters = [
      { id: 1, slug: 'pre-1' },
      { id: 2, slug: 'pre-2' },
    ];
    const { bookDir, bookId, audioRoot } = bookSkeleton('Emptied Predate', {
      castConfirmed: true,
      sentencesPredateChapters: true,
      chapters,
    });
    await seedAnalysisCache(`m_${bookId}`, [1]);
    writeCast(bookDir, [{ id: 'narrator' }]);
    writeFileSync(join(audioRoot, 'pre-1.mp3'), '');
    writeFileSync(
      join(bookDir, '.audiobook', 'manuscript-edits.json'),
      JSON.stringify({
        sentences: [{ id: 101, chapterId: 1, characterId: 'narrator', text: 'A line.' }],
        emptiedChapterIds: [2],
      }),
    );
    const b = (await flatten()).find((x) => x.title === 'Emptied Predate')!;
    expect(b.completedChapters).toBe(1);
  });
});

/* plan 287 spec 2.2 — the library's analysis rule is `analysisCompleteFor`
   (one current take per non-excluded chapter, a final roster, takes persisted),
   and it gates only a book that has never reached Confirm (decision F). */
describe('scan status — current takes (plan 287)', () => {
  const take = [{ id: 1, chapterId: 1, characterId: 'narrator', text: 'A line.' }] as never;
  const twoChapters = [
    { id: 1, slug: 'c-01' },
    { id: 2, slug: 'c-02' },
  ];

  async function statusOf(
    title: string,
    cache: Partial<import('../store/analysis-cache.js').AnalysisCache>,
    opts: { castConfirmed?: boolean; audio?: string[]; failed?: boolean } = {},
  ): Promise<string> {
    const { bookDir, bookId, audioRoot } = bookSkeleton(title, {
      castConfirmed: opts.castConfirmed,
      chapters: twoChapters.map((c) => (opts.failed && c.id === 2 ? { ...c, generationState: 'failed' as const } : c)),
    });
    await seedAnalysisCache(`m_${bookId}`, [1, 2], cache);
    writeCast(bookDir, [{ id: 'narrator' }]);
    for (const slug of opts.audio ?? []) writeFileSync(join(audioRoot, `${slug}.mp3`), '');
    const books = await flatten();
    return books.find((x) => x.title === title)!.status;
  }

  it('scan: a pending chapter reads analysing', async () => {
    expect(await statusOf('P286 Pending', { pendingAttributionChapterIds: [2] })).toBe('analysing');
  });

  it('scan: a flagged chapter with a take reads analysed', async () => {
    expect(
      await statusOf('P286 Flagged', {
        chapters: { 1: take, 2: take },
        failedChapterIds: [2],
        failedChapterErrors: { '2': { code: 'attribution-collapse', message: 'm', remediation: 'r', phase: 'attribution' } },
      }),
    ).toBe('cast_pending');
  });

  it('scan: a worded [] reads analysed', async () => {
    expect(
      await statusOf('P286 Worded Empty', {
        chapters: { 1: take, 2: [] },
        failedChapterIds: [2],
        failedChapterErrors: { '2': { code: 'attribution-incomplete', message: 'm', remediation: 'r', phase: 'attribution' } },
      }),
    ).toBe('cast_pending');
  });

  it('scan: takesPersisted:false reads analysing', async () => {
    expect(await statusOf('P286 Unpersisted', { takesPersisted: false })).toBe('analysing');
  });

  it('scan: no stage1 reads analysing', async () => {
    expect(await statusOf('P286 No Stage1', { stage1: undefined })).toBe('analysing');
  });

  it('scan: the analysing progress counts current takes only', async () => {
    const { bookDir, bookId } = bookSkeleton('P286 Progress', { chapters: twoChapters });
    await seedAnalysisCache(`m_${bookId}`, [1, 2], { pendingAttributionChapterIds: [2] });
    writeCast(bookDir, [{ id: 'narrator' }]);
    const b = (await flatten()).find((x) => x.title === 'P286 Progress')!;
    expect(b.progress).toBeCloseTo(0.5, 5);
  });

  describe('decision F', () => {
    /* Chapter 2 has no take and the takes are unpersisted: the analysis rule
       would read analysing, but a confirmed book is never demoted. */
    const unfinished = { chapters: { 1: take }, takesPersisted: false };

    it('a castConfirmed book with takesPersisted:false and a chapter without a take keeps voices_pending / generating / complete', async () => {
      expect(await statusOf('P286 F Voices', unfinished, { castConfirmed: true })).toBe('voices_pending');
      expect(await statusOf('P286 F Generating', unfinished, { castConfirmed: true, audio: ['c-01'] })).toBe(
        'generating',
      );
      expect(
        await statusOf('P286 F Complete', unfinished, { castConfirmed: true, audio: ['c-01', 'c-02'] }),
      ).toBe('complete');
    });

    it('a book with confirmReached and castConfirmed false keeps cast_pending', async () => {
      expect(await statusOf('P286 F Reached', { ...unfinished, confirmReached: true })).toBe('cast_pending');
    });

    it('a legacy book with neither field reads as before', async () => {
      /* Legacy: no takesPersisted (counts as persisted), no confirmReached. */
      expect(await statusOf('P286 F Legacy Done', {})).toBe('cast_pending');
      expect(await statusOf('P286 F Legacy Partial', { chapters: { 1: take } })).toBe('analysing');
    });
  });

  it('O1: after Start fresh (castConfirmed false, cache re-filled but not yet persisted) the book reads analysing; once the run persists it reads cast_pending', async () => {
    expect(await statusOf('P286 O1 Running', { takesPersisted: false }, { castConfirmed: false })).toBe('analysing');
    expect(
      await statusOf('P286 O1 Persisted', { takesPersisted: true, confirmReached: true }, { castConfirmed: false }),
    ).toBe('cast_pending');
  });
});

describe('scan lazy state.json migrations take the state lock (#3625)', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const readState = async (bookDir: string) => {
    const fs = await import('node:fs/promises');
    return JSON.parse(await fs.readFile(join(bookDir, '.audiobook', 'state.json'), 'utf-8'));
  };
  /* Hold the book's real state lock until `release()` is called. Resolves once held. */
  async function holdStateLock(bookDir: string) {
    const { withStateJsonLock } = await import('./file-lock.js');
    const { stateJsonPath: stateJsonPathForLock } = await import('./paths.js');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const acquired = new Promise<void>((r) => (held = r));
    const done = withStateJsonLock(stateJsonPathForLock(bookDir), async () => {
      held();
      await gate;
    });
    await acquired;
    return { release, done };
  }

  it('site 1: the uuid migration waits on the lock, then lands', async () => {
    const { bookDir } = bookSkeleton('Lock Site 1');
    const lock = await holdStateLock(bookDir);
    const scan = flatten();
    try {
      await sleep(200);
      expect((await readState(bookDir)).chapters[0].uuid).toBeUndefined();
    } finally {
      lock.release();
      await lock.done;
    }
    await scan;
    expect((await readState(bookDir)).chapters[0].uuid).toBeTruthy();
  });

  it('site 2: the segments backfill waits on the lock, then lands', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Lock Site 2', {
      chapters: [{ id: 1, slug: 'ls2-01' }],
    });
    writeSegments(audioRoot, 'ls2-01', 90);
    const { findBookByBookId } = await import('./scan.js');
    const lock = await holdStateLock(bookDir);
    const found = findBookByBookId(bookId);
    try {
      await sleep(200);
      expect((await readState(bookDir)).chapters[0].audioModelKey).toBeUndefined();
    } finally {
      lock.release();
      await lock.done;
    }
    const result = await found;
    expect(result?.state.chapters[0].audioModelKey).toBe('xtts_v2');
    expect((await readState(bookDir)).chapters[0].audioModelKey).toBe('xtts_v2');
  });

  it('site 2 stale snapshot: a chapter changed on disk while waiting is not reverted', async () => {
    const { bookDir, audioRoot, bookId } = bookSkeleton('Lock Site 2 Stale', {
      chapters: [
        { id: 1, slug: 'ls2s-01' },
        { id: 2, slug: 'ls2s-02' },
      ],
    });
    writeSegments(audioRoot, 'ls2s-01', 90);
    const fs = await import('node:fs/promises');
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const seeded = await readState(bookDir);
    seeded.chapters[1].duration = '00:01';
    await fs.writeFile(statePath, JSON.stringify(seeded));

    const { findBookByBookId } = await import('./scan.js');
    const lock = await holdStateLock(bookDir);
    const found = findBookByBookId(bookId);
    try {
      await sleep(200);
      /* A sibling finalize lands while the migration is queued. */
      const mid = await readState(bookDir);
      mid.chapters[1].duration = '09:09';
      mid.chapters[1].audioRenderedAt = '2026-10-16T00:00:00.000Z';
      await fs.writeFile(statePath, JSON.stringify(mid));
    } finally {
      lock.release();
      await lock.done;
    }
    await found;

    const after = await readState(bookDir);
    expect(after.chapters[1].duration).toBe('09:09');
    expect(after.chapters[1].audioRenderedAt).toBe('2026-10-16T00:00:00.000Z');
    expect(after.chapters[0].audioModelKey).toBe('xtts_v2');
  });
});

describe('scanLibrary cover URL and source (#4013)', () => {
  async function scanWithCover(title: string, coverImage: Record<string, unknown> | null) {
    const { bookDir, bookId } = bookSkeleton(title);
    const statePath = join(bookDir, '.audiobook', 'state.json');
    if (coverImage) {
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      writeFileSync(statePath, JSON.stringify({ ...state, coverImage }));
      writeFileSync(join(bookDir, '.audiobook', 'cover.jpg'), 'bytes');
    }
    return { bookId, book: (await flatten()).find((b) => b.bookId === bookId)! };
  }

  it('mints a versioned coverImageUrl and reports coverSource', async () => {
    const { bookId, book } = await scanWithCover('Versioned Cover', {
      source: 'designed',
      version: 1700000000123,
    });
    expect(book.coverImageUrl).toBe(
      `/api/books/${encodeURIComponent(bookId)}/cover?v=1700000000123`,
    );
    expect(book.coverSource).toBe('designed');
  });

  it('reads a legacy record as openlibrary with a numeric v', async () => {
    const iso = '2026-01-02T03:04:05.000Z';
    const { book } = await scanWithCover('Legacy Cover', { openLibraryId: '1', fetchedAt: iso });
    expect(book.coverImageUrl).toMatch(new RegExp(`/cover\\?v=${Date.parse(iso)}$`));
    expect(book.coverSource).toBe('openlibrary');
  });

  it('reports a null coverSource for a book with no cover', async () => {
    const { book } = await scanWithCover('No Cover', null);
    expect(book.coverImageUrl).toBeUndefined();
    expect(book.coverSource).toBeNull();
  });
});
