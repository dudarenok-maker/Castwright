/* #4321 steps 12 and 13 (spec 2026-11-13-chapter-take-lifecycle-design.md §5.A "Scoring",
   R7-8) — generation's scoring writes: a finalized chapter's attempted marker is written
   only while its committed take is still live, neither it nor the score pass's spans run
   the audio model-key backfill, and a mid-pass take change re-runs the pass at most once
   per trigger. Runs against a real temp workspace. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Aggregate from '../audio/render-integrity/aggregate.js';
import type * as Scan from '../workspace/scan.js';

/* `scoreBook` is the real one unless a test stubs it. `midPass` runs inside a real pass,
   after its reads and before its verdict spans; `passes` records what each pass was asked. */
const scoring = vi.hoisted(() => ({
  stub: false,
  calls: 0,
  midPass: null as null | ((pass: number) => void | Promise<void>),
  passes: [] as { justFinalized: string[]; runModelKey: string | undefined }[],
}));
vi.mock('../audio/render-integrity/aggregate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Aggregate>();
  return {
    ...actual,
    scoreBook: async (...args: Parameters<typeof Aggregate.scoreBook>) => {
      scoring.calls += 1;
      const pass = scoring.calls;
      const [bookDir, chapters, justFinalized, opts] = args;
      const slugs = [...(justFinalized ?? [])];
      scoring.passes.push({ justFinalized: slugs, runModelKey: opts?.runModelKey });
      if (!scoring.stub) {
        let hooked: void | Promise<void>;
        return actual.scoreBook(bookDir, chapters, slugs, {
          ...opts,
          onRosterKnown: (total) => {
            opts?.onRosterKnown?.(total);
            hooked = scoring.midPass?.(pass);
          },
          commit: async (fn) => {
            await hooked;
            return opts!.commit!(fn);
          },
        });
      }
      return { usedQwenTiers: { keep06: false, keep17: false }, mismatchCount: 0 };
    },
  };
});
const backfills = vi.hoisted(() => ({ count: 0 }));
vi.mock('../workspace/scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof Scan>();
  return {
    ...actual,
    backfillAudioModelKeysFromSegments: (...args: Parameters<typeof actual.backfillAudioModelKeysFromSegments>) => {
      backfills.count += 1;
      return actual.backfillAudioModelKeysFromSegments(...args);
    },
  };
});

const TAKE_A = 'aaaaaaaaaaaaaaaa';
const TAKE_B = 'bbbbbbbbbbbbbbbb';
const NO_QWEN = { keep06: false, keep17: false };
const SLUG = '01-one';

let workspaceRoot: string;
let generation: typeof import('./generation.js');
let paths: typeof import('../workspace/paths.js');
let config: typeof import('../config/resolver.js');
let embeddings: typeof import('../audio/render-integrity/embeddings-io.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'generation-scoring-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  /* #2083 — sequential awaits beside async vi.mock factories. */
  generation = await import('./generation.js');
  paths = await import('../workspace/paths.js');
  config = await import('../config/resolver.js');
  embeddings = await import('../audio/render-integrity/embeddings-io.js');
}, 120_000);

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 3 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  scoring.stub = false;
  scoring.calls = 0;
  scoring.midPass = null;
  scoring.passes = [];
  backfills.count = 0;
  const real = config.configValue;
  vi.spyOn(config, 'configValue').mockImplementation(((key: string) =>
    key === 'qa.speaker.enabled' ? true : real(key as never)) as typeof real);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  generation.__setPostAuditionReconcileForTests(null);
  vi.restoreAllMocks();
});

let bookCount = 0;

/* A one-chapter book whose live take is `TAKE_A`: 12 clustered lines of one qwen character,
   so a real score pass builds an in-book centroid with no sidecar call. */
async function newBook() {
  bookCount += 1;
  const title = `Marker Book ${bookCount}`;
  const id = paths.makeBookId('Scoring Author', 'Standalones', title);
  const dir = join(workspaceRoot, 'books', 'Scoring Author', 'Standalones', title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  mkdirSync(join(dir, 'audio'), { recursive: true });
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  const chapters = [{ id: 1, slug: SLUG, title: 'Chapter 1' }];
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: id,
      manuscriptId: `m_${bookCount}`,
      title,
      author: 'Scoring Author',
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      language: 'en',
      chapters,
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
    }),
  );
  const rows = Array.from({ length: 12 }, (_, i) => ({
    characterId: 'hero',
    sentenceIds: [i],
    vec: Float32Array.from([Math.cos(0.02 * i), Math.sin(0.02 * i), 0, 0]),
  }));
  const embPath = join(dir, 'audio', `${SLUG}.embeddings.json`);
  await embeddings.writeEmbeddings(embPath, rows, embeddings.EMBEDDINGS_VERSION);
  writeFileSync(embPath, JSON.stringify({ ...JSON.parse(readFileSync(embPath, 'utf8')), takeId: TAKE_A }));
  writeFileSync(
    join(dir, 'audio', `${SLUG}.segments.json`),
    JSON.stringify({
      chapterId: 1,
      takeId: TAKE_A,
      segments: rows.map((r) => ({ characterId: 'hero', sentenceIds: r.sentenceIds, renderedFallbackEngine: null })),
      characterSnapshots: { hero: { voiceEngine: 'qwen' } },
    }),
  );
  return { id, dir, chapters };
}

type Book = Awaited<ReturnType<typeof newBook>>;

const marker = (book: Book) => existsSync(join(book.dir, 'audio', `${SLUG}.render-integrity-attempted.json`));
const verdicts = (book: Book) => existsSync(join(book.dir, 'audio', `${SLUG}.render-integrity.json`));

async function finalize(book: Book, newTakeId: string): Promise<void> {
  await generation.afterChapterFinalized({
    bookId: book.id,
    bookDir: book.dir,
    chapters: book.chapters,
    justFinalized: { id: 1, slug: SLUG },
    newTakeId,
    keep: NO_QWEN,
  });
  await generation.__awaitScoringSettled(book.id);
}

const scorePartial = async (book: Book) => {
  await generation.triggerScoring({
    source: 'partial',
    bookId: book.id,
    bookDir: book.dir,
    chapters: book.chapters,
    justFinalizedSlugs: [SLUG],
  });
  await generation.__awaitScoringSettled(book.id);
};

describe("a finalized chapter's attempted marker (#4321)", () => {
  /* The score pass is stubbed: the marker seen is `afterChapterFinalized`'s own. */
  beforeEach(() => {
    scoring.stub = true;
  });

  it('is written while the committed take is still live', async () => {
    const book = await newBook();
    await finalize(book, TAKE_A);
    expect(marker(book)).toBe(true);
  });

  it('is not written when a later commit replaced the take, and the pass still runs', async () => {
    const book = await newBook();
    await finalize(book, TAKE_B);
    expect(marker(book)).toBe(false);
    expect(scoring.calls).toBe(1);
  });

  it('that cannot be written does not cost the chapter its score pass', async () => {
    const book = await newBook();
    const segments = join(book.dir, 'audio', `${SLUG}.segments.json`);
    rmSync(segments);
    mkdirSync(segments); // reading it fails with EISDIR
    await finalize(book, TAKE_A);
    expect(marker(book)).toBe(false);
    expect(scoring.calls).toBe(1);
  });
});

describe("scoring's spans are backfill-free (R7-8)", () => {
  it('adds no audio model-key backfill beyond the job registration, across the marker, pre-read and verdict spans', async () => {
    /* The baseline: a pass that opens no span of its own. */
    scoring.stub = true;
    await scorePartial(await newBook());
    const registration = backfills.count;
    expect(registration).toBeGreaterThan(0);

    scoring.stub = false;
    const scored = await newBook();
    backfills.count = 0;
    await scorePartial(scored);
    expect(verdicts(scored)).toBe(true); // the pre-read, marker and verdict spans all ran
    expect(backfills.count).toBe(registration);

    const finalized = await newBook();
    backfills.count = 0;
    await finalize(finalized, TAKE_A);
    expect(marker(finalized)).toBe(true);
    expect(backfills.count).toBe(registration);
  });
});

/* A later commit lands: the chapter's files now belong to another take. */
function replaceTake(book: Book, takeId: string, parts = ['segments', 'embeddings']): void {
  for (const part of parts) {
    const path = join(book.dir, 'audio', `${SLUG}.${part}.json`);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), takeId }));
  }
}

/* The takes keep changing under the first `MOVING_PASSES` passes only, so a pass that
   re-arms without bound still settles, and shows as too many passes rather than a hang. */
const MOVING_PASSES = 4;
const takeOfPass = (pass: number) => String(pass).repeat(16);

describe('the score re-run bound (#4321)', () => {
  const trigger = (book: Book) => ({
    source: 'partial' as const,
    bookId: book.id,
    bookDir: book.dir,
    chapters: book.chapters,
    justFinalizedSlugs: [] as string[],
  });

  it('re-runs a pass once for a mid-pass mismatch, naming the mismatched chapters at its run key', async () => {
    const book = await newBook();
    scoring.midPass = (pass) => {
      if (pass === 1) replaceTake(book, takeOfPass(pass));
    };
    await generation.triggerScoring({ ...trigger(book), runModelKey: 'qwen3-tts-0.6b' });
    await generation.__awaitScoringSettled(book.id);
    expect(scoring.passes).toEqual([
      { justFinalized: [], runModelKey: 'qwen3-tts-0.6b' },
      { justFinalized: [SLUG], runModelKey: 'qwen3-tts-0.6b' },
    ]);
    expect(verdicts(book)).toBe(true);
  });

  it('does not re-arm when the mismatch-requested re-run mismatches again', async () => {
    const book = await newBook();
    scoring.midPass = (pass) => {
      if (pass <= MOVING_PASSES) replaceTake(book, takeOfPass(pass));
    };
    await generation.triggerScoring(trigger(book));
    await generation.__awaitScoringSettled(book.id);
    expect(scoring.calls).toBe(2);
  });

  it('does not re-arm for embeddings and segments that stay of different takes', async () => {
    const book = await newBook();
    replaceTake(book, TAKE_B, ['embeddings']);
    await generation.triggerScoring(trigger(book));
    await generation.__awaitScoringSettled(book.id);
    expect(scoring.calls).toBe(1);
    expect(verdicts(book)).toBe(false);
  });

  it('does not re-arm for a chapter skipped because a journal names it', async () => {
    const book = await newBook();
    scoring.midPass = () => {
      writeFileSync(join(book.dir, 'audio', `${SLUG}.take-journal.cccccccccccccccc.json`), '{}');
    };
    await generation.triggerScoring(trigger(book));
    await generation.__awaitScoringSettled(book.id);
    expect(scoring.calls).toBe(1);
    expect(verdicts(book)).toBe(false);
  });

  it('re-arms again once a real trigger merges into the queued mismatch re-run', async () => {
    const book = await newBook();
    scoring.midPass = (pass) => {
      if (pass <= MOVING_PASSES) replaceTake(book, takeOfPass(pass));
    };
    /* The first pass's own reconcile runs after it has queued its re-run. */
    let merged = 0;
    generation.__setPostAuditionReconcileForTests(async () => {
      merged += 1;
      await generation.triggerScoring(trigger(book));
      return true;
    });
    await generation.triggerScoring({ ...trigger(book), source: 'render', keep: { keep06: true, keep17: false } });
    await generation.__awaitScoringSettled(book.id);
    expect(merged).toBe(1);
    expect(scoring.calls).toBe(3);
  });

  it('leaves a real trigger that was queued first able to re-arm', async () => {
    const book = await newBook();
    scoring.midPass = async (pass) => {
      if (pass === 1) await generation.triggerScoring(trigger(book));
      if (pass <= MOVING_PASSES) replaceTake(book, takeOfPass(pass));
    };
    await generation.triggerScoring(trigger(book));
    await generation.__awaitScoringSettled(book.id);
    expect(scoring.calls).toBe(3);
  });
});
