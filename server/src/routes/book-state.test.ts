/* Integration test for the book-state router's change-log slice.

   Asserts that:
     1. PUT /:bookId/state with slice='changeLog' writes
        .audiobook/change-log.json atomically.
     2. GET /:bookId/state surfaces those events at `body.changeLog`.
     3. The same PUT validates required fields and 400s when slice / patch
        are missing.

   Mirrors the chapter-audio.test.ts setup: tempdir workspace, deferred
   module imports so paths.ts picks up WORKSPACE_DIR, supertest against
   the real router. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import type { BookStateJson } from '../workspace/scan.js';
import {
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  copyFileSync,
  readdirSync,
} from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import request from 'supertest';
import { expectMatchesAnalysisStateSchema } from '../test-utils/openapi-analysis-state.js';

/* #4324 - exclude fault injection, pass-through unless a test arms it.
   `holdBookJournal`: a rename of a book journal is refused, as a held file
   refuses it. `excludeWrite`: thrown once by the `state.json` write that would
   set `excluded`. `revisionsWrite`: thrown by a `revisions.json` write. */
const takeFaults = vi.hoisted(() => ({
  holdBookJournal: false,
  excludeWrite: null as null | Error,
  revisionsWrite: null as null | Error,
}));
vi.mock('../workspace/atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/atomic-rename.js')>();
  return {
    ...actual,
    renameWithRetry: async (from: string, to: string) => {
      if (takeFaults.holdBookJournal && from.includes('.take-journal.relabel.')) {
        throw Object.assign(new Error(`EBUSY: injected, rename '${from}'`), {
          code: 'EBUSY',
          syscall: 'rename',
          path: from,
        });
      }
      return actual.renameWithRetry(from, to);
    },
  };
});
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...actual,
    writeJsonAtomic: async (...args: Parameters<typeof actual.writeJsonAtomic>) => {
      if (takeFaults.revisionsWrite && String(args[0]).includes('revisions.json')) {
        throw takeFaults.revisionsWrite;
      }
      return actual.writeJsonAtomic(...args);
    },
  };
});
vi.mock('../workspace/book-state-update.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/book-state-update.js')>();
  return {
    ...actual,
    updateStateAtDir: (...[dir, mutate, opts]: Parameters<typeof actual.updateStateAtDir>) =>
      actual.updateStateAtDir(
        dir,
        async (state) => {
          const next = await mutate(state);
          const error = takeFaults.excludeWrite;
          if (error && next?.chapters.some((c) => c.excluded)) {
            takeFaults.excludeWrite = null;
            throw error;
          }
          return next;
        },
        opts,
      ),
  };
});

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Change Log Book';

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
/* #1105 — imported DYNAMICALLY in beforeAll (after WORKSPACE_DIR is set), not at
   the top, because segments-io.js pulls in the workspace-path module graph; a
   static import here would initialise it before beforeAll sets WORKSPACE_DIR and
   poison the cached workspace root (every GET /state then 404s "Book not found").
   Same reason book-state.js itself is dynamically imported below. */
let textHashForStale: (s: string) => string;

beforeAll(async () => {
  /* Plan 45 (vitest pool tuning) — async mkdtemp yields the event loop during
     Windows AV/OneDrive tmpdir contention so other workers can interleave
     instead of blocking on a sync syscall. */
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-changelog-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const [{ bookStateRouter }, { makeBookId }, segmentsIo] = await Promise.all([
    import('./book-state.js'),
    import('../workspace/paths.js'),
    import('../audio/segments-io.js'),
  ]);
  textHashForStale = segmentsIo.textHashForStale;
  bookId = makeBookId(AUTHOR, SERIES, TITLE);

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: 'm_test',
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [{ id: 1, title: 'Chapter 1', slug: 'chapter-one' }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');

  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('book-state router — changeLog slice', () => {
  it('GET returns changeLog: null when no log has been written yet', async () => {
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.changeLog).toBeNull();
  });

  it('PUT slice=changeLog writes .audiobook/change-log.json', async () => {
    const events = [
      {
        id: 1,
        at: '2026-05-13T15:00:00.000Z',
        ts: 'Just now',
        date: 'today',
        type: 'regenerate',
        title: 'Regenerated Chapter 1',
        note: 'Reason: voice tuning updated.',
        actor: 'you',
        chapterId: 1,
        revertible: true,
      },
    ];
    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'changeLog', patch: { events } });
    expect(res.status).toBe(200);

    const onDisk = join(bookDir, '.audiobook', 'change-log.json');
    expect(existsSync(onDisk)).toBe(true);
    const parsed = JSON.parse(readFileSync(onDisk, 'utf8'));
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0].title).toBe('Regenerated Chapter 1');
  });

  it('GET surfaces the persisted events at body.changeLog', async () => {
    /* Depends on the PUT in the previous case — the disk file is shared
       across the test cases inside this describe block, mirroring how the
       frontend persistence middleware writes then reloads. */
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.changeLog)).toBe(true);
    expect(res.body.changeLog).toHaveLength(1);
    expect(res.body.changeLog[0].chapterId).toBe(1);
  });

  it('PUT 400s when slice or patch is missing', async () => {
    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'changeLog' });
    expect(res.status).toBe(400);
  });

  it('PUT slice=changeLog waits for the book lock (#3784) — an analysis append in flight is not overwritten', async () => {
    /* The analysis carried-forward append takes `withBookLock` around its
       read -> write; the PUT must queue behind it. Hold the lock here as the
       appender would, fire the PUT, and prove it has not touched the file
       while the lock is held. */
    const { withBookLock } = await import('../workspace/book-lock.js');
    const logPath = join(bookDir, '.audiobook', 'change-log.json');
    writeFileSync(logPath, JSON.stringify({ events: [{ id: 1, title: 'analysis append' }] }));
    const before = readFileSync(logPath, 'utf8');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const holder = withBookLock(bookId, async () => {
      held();
      await gate;
    });
    await holding;

    let settled = false;
    const put = request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'changeLog', patch: { events: [{ id: 99, title: 'queued PUT' }] } })
      .then((r) => {
        settled = true;
        return r;
      });
    // Let the request run to its lock wait (several macrotask turns).
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
    expect(settled).toBe(false);
    expect(readFileSync(logPath, 'utf8')).toBe(before);

    release();
    await holder;
    const res = await put;
    expect(res.status).toBeLessThan(300);
    expect(JSON.parse(readFileSync(logPath, 'utf8')).events[0].title).toBe('queued PUT');
  });
});

describe('book-state router — manuscript slice validation (#1356 mock-fixture-leak fix)', () => {
  const validSentence = {
    id: 1,
    chapterId: 1,
    characterId: 'narrator',
    text: 'A real sentence.',
  };

  it('PUT slice=manuscript 400s on a malformed patch (sentences missing)', async () => {
    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'manuscript', patch: { mergedAwayKeys: [] } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Malformed manuscript patch/);
  });

  it('PUT slice=manuscript writes a valid non-empty patch to manuscript-edits.json', async () => {
    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'manuscript', patch: { sentences: [validSentence] } });
    expect(res.status).toBe(200);

    const onDisk = join(bookDir, '.audiobook', 'manuscript-edits.json');
    expect(existsSync(onDisk)).toBe(true);
    const parsed = JSON.parse(readFileSync(onDisk, 'utf8'));
    expect(parsed.sentences).toHaveLength(1);
    expect(parsed.sentences[0].text).toBe('A real sentence.');
  });

  it('PUT slice=manuscript 409s on a patch that would wipe an already-analysed manuscript to zero sentences', async () => {
    /* Depends on the previous case having seeded manuscript-edits.json with a
       non-empty sentence list — mirrors the live-book scenario from #1356: a
       stale/momentarily-null client state must never be allowed to overwrite
       real content with []. */
    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'manuscript', patch: { sentences: [] } });
    expect(res.status).toBe(409);

    const onDisk = join(bookDir, '.audiobook', 'manuscript-edits.json');
    const parsed = JSON.parse(readFileSync(onDisk, 'utf8'));
    expect(parsed.sentences).toHaveLength(1);
  });

  it('PUT slice=manuscript accepts additive sentence fields (startMs/endMs) instead of 400ing the whole patch', async () => {
    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({
        slice: 'manuscript',
        patch: { sentences: [{ ...validSentence, startMs: 1000, endMs: 2500 }] },
      });
    expect(res.status).toBe(200);

    const onDisk = join(bookDir, '.audiobook', 'manuscript-edits.json');
    const parsed = JSON.parse(readFileSync(onDisk, 'utf8'));
    expect(parsed.sentences[0].startMs).toBe(1000);
    expect(parsed.sentences[0].endMs).toBe(2500);
  });

  it('PUT slice=manuscript 500s (does not silently wipe) when manuscript-edits.json on disk is corrupt', async () => {
    const onDisk = join(bookDir, '.audiobook', 'manuscript-edits.json');
    const validContent = readFileSync(onDisk, 'utf8');
    writeFileSync(onDisk, '{not valid json');

    try {
      const res = await request(app)
        .put(`/api/books/${bookId}/state`)
        .set('Content-Type', 'application/json')
        .send({ slice: 'manuscript', patch: { sentences: [] } });
      expect(res.status).toBe(500);

      /* The corrupt file must be left untouched, not silently overwritten
         with an empty sentence list — a corrupt file must never be treated
         the same as "no existing content" by the wipe-guard. */
      expect(readFileSync(onDisk, 'utf8')).toBe('{not valid json');
    } finally {
      /* This file is shared across every test in this suite (same bookDir),
         so leaving it corrupt would break every later GET /state test. */
      writeFileSync(onDisk, validContent);
    }
  });
});

describe('book-state router — chapterLufs hydration (plan 77)', () => {
  /* Plan 77 surfaces per-chapter EBU R128 sidecar payloads (plan 71's
     `<slug>.lufs.json`) in the book-state response so the listen-view
     report card can render without N-fan-out chapter-audio meta
     fetches. */
  it('returns chapterLufs: {} when no audio dir / sidecars exist', async () => {
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.chapterLufs).toEqual({});
  });

  it('surfaces per-chapter sidecar payloads keyed by chapter id when present', async () => {
    const audioRoot = join(bookDir, 'audio');
    mkdirSync(audioRoot, { recursive: true });
    /* The test chapter is id=1, slug='chapter-one' (from beforeAll). */
    const payload = {
      i: -15.7,
      lra: 8.2,
      tp: -1.9,
      target: -16,
      twoPass: true,
      measuredAt: '2026-05-20T12:34:56.000Z',
    };
    writeFileSync(join(audioRoot, 'chapter-one.lufs.json'), JSON.stringify(payload));
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.chapterLufs).toEqual({ 1: payload });
  });

  it('returns chapterLufs[id]: null for chapters whose sidecar is missing', async () => {
    /* Audio dir exists from the previous test; remove the sidecar to
       verify the read path emits a null entry (NOT a missing key) so
       the frontend's empty-state detection works. */
    const audioRoot = join(bookDir, 'audio');
    rmSync(join(audioRoot, 'chapter-one.lufs.json'), { force: true });
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.chapterLufs).toEqual({ 1: null });
  });

  it('absorbs malformed sidecar JSON and degrades to null for that chapter', async () => {
    const audioRoot = join(bookDir, 'audio');
    writeFileSync(join(audioRoot, 'chapter-one.lufs.json'), '{ this is not json');
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.chapterLufs).toEqual({ 1: null });
    /* Clean up so the rest of the suite stays predictable. */
    rmSync(join(audioRoot, 'chapter-one.lufs.json'), { force: true });
  });
});

describe('book-state router — renderedFallbackByCharacter (fe-16)', () => {
  /* The aggregator walks the book's rendered chapters' segments files and
     surfaces a characterId → engine map for characters that fell back to
     Kokoro at render time. Threaded into the cast Status "Fallback (Kokoro)"
     pill. */
  it('returns {} when no segments files exist', async () => {
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.renderedFallbackByCharacter).toEqual({});
  });

  it('maps a character to kokoro when its rendered snapshot stamped the fallback', async () => {
    const audioRoot = join(bookDir, 'audio');
    mkdirSync(audioRoot, { recursive: true });
    /* Chapter 1 slug = 'chapter-one' (beforeAll). */
    writeFileSync(
      join(audioRoot, 'chapter-one.segments.json'),
      JSON.stringify({
        chapterId: 1,
        characterSnapshots: {
          wren: { voiceEngine: 'kokoro', renderedFallbackEngine: 'kokoro' },
          marlow: { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-marlow' },
        },
      }),
    );
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.renderedFallbackByCharacter).toEqual({ wren: 'kokoro' });
    rmSync(join(audioRoot, 'chapter-one.segments.json'), { force: true });
  });
});

describe('book-state router — orphanedCharacterFallbacks (#2023 Piece 1)', () => {
  /* Sibling aggregator to renderedFallbackByCharacter above, but keyed by an
     ORPHANED characterId (no cast entry at all — a cast/analysis id drift)
     that was substituted with the narrator, rather than a real cast id whose
     configured ENGINE changed. Before this fix nothing on the wire ever
     named the substitution; the GET response stayed `{}` even after a
     render that substituted dozens of segments. */
  it('returns {} when no segments files exist', async () => {
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.orphanedCharacterFallbacks).toEqual({});
  });

  it('maps an orphaned characterId to who actually rendered it + the voice used', async () => {
    const audioRoot = join(bookDir, 'audio');
    mkdirSync(audioRoot, { recursive: true });
    writeFileSync(
      join(audioRoot, 'chapter-one.segments.json'),
      JSON.stringify({
        chapterId: 1,
        segments: [
          {
            characterId: 'mayrin',
            sentenceIds: [1],
            renderedFallbackCharacterId: 'narrator',
            voiceName: 'qwen-oduvan',
            baseVoiceName: 'qwen-oduvan',
          },
          { characterId: 'narrator', sentenceIds: [2], voiceName: 'qwen-oduvan' },
        ],
      }),
    );
    // #2040 Wave 3 — 'narrator' must be a live cast id so it does NOT itself
    // read as orphaned (it's the character the substitution rendered AS,
    // not the orphaned id); 'mayrin' has no cast entry and no history entry,
    // so it resolves as a genuine miss.
    const castJsonFile = join(bookDir, '.audiobook', 'cast.json');
    writeFileSync(
      castJsonFile,
      JSON.stringify({ characters: [{ id: 'narrator', name: 'Narrator' }] }),
    );
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.orphanedCharacterFallbacks).toEqual({
      mayrin: {
        characterId: 'narrator',
        voiceName: 'qwen-oduvan',
        resolution: 'unresolved',
        segments: 1,
        // #2129 — a genuine miss (`!resolution`) is always `false` at the
        // predicate's very first branch, converted to the wire string here.
        audioCurrent: 'false',
      },
    });
    rmSync(join(audioRoot, 'chapter-one.segments.json'), { force: true });
    rmSync(castJsonFile, { force: true });
  });

  it('reports a rejected reconciliation as unresolved (#2040 Task 17)', async () => {
    // 'mayrin' has a history entry pointing at the live 'mairin' — would tag
    // 'alias' — but the user has rejected this exact reconciliation via
    // cast-id-history.json's `rejected` list, so the GET must report it
    // unresolved on this very hydrate.
    const audioRoot = join(bookDir, 'audio');
    mkdirSync(audioRoot, { recursive: true });
    writeFileSync(
      join(audioRoot, 'chapter-one.segments.json'),
      JSON.stringify({
        chapterId: 1,
        segments: [{ characterId: 'mayrin', sentenceIds: [1] }],
      }),
    );
    const castJsonFile = join(bookDir, '.audiobook', 'cast.json');
    writeFileSync(
      castJsonFile,
      JSON.stringify({ characters: [{ id: 'mairin', name: 'Mairin' }] }),
    );
    const historyFile = join(bookDir, '.audiobook', 'cast-id-history.json');
    writeFileSync(
      historyFile,
      JSON.stringify({ schema: 1, supersededBy: { mayrin: 'mairin' }, rejected: ['mayrin'] }),
    );
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.orphanedCharacterFallbacks).toEqual({
      mayrin: {
        resolution: 'unresolved',
        segments: 1,
        // #2129 — blocked by the legacy `rejected` list, so `resolve()`
        // returns undefined and the predicate's `!resolution` branch fires.
        audioCurrent: 'false',
      },
    });
    rmSync(join(audioRoot, 'chapter-one.segments.json'), { force: true });
    rmSync(castJsonFile, { force: true });
    rmSync(historyFile, { force: true });
  });

  it('reports a pair-rejected reconciliation as unresolved and surfaces rejectedAgainst (#2092/#2089 task 3)', async () => {
    // Same shape as the legacy-`rejected` test above, but through the
    // pair-scoped `rejectedPairs` field — proves book-state.ts's GET threads
    // the WHOLE loaded CastIdHistory object (task 3), not a bare
    // supersededBy map that would silently default rejectedPairs away.
    const audioRoot = join(bookDir, 'audio');
    mkdirSync(audioRoot, { recursive: true });
    writeFileSync(
      join(audioRoot, 'chapter-one.segments.json'),
      JSON.stringify({
        chapterId: 1,
        segments: [{ characterId: 'mayrin', sentenceIds: [1] }],
      }),
    );
    const castJsonFile = join(bookDir, '.audiobook', 'cast.json');
    writeFileSync(
      castJsonFile,
      JSON.stringify({ characters: [{ id: 'mairin', name: 'Mairin' }] }),
    );
    const historyFile = join(bookDir, '.audiobook', 'cast-id-history.json');
    writeFileSync(
      historyFile,
      JSON.stringify({
        schema: 1,
        supersededBy: { mayrin: 'mairin' },
        rejectedPairs: [{ from: 'mayrin', to: 'mairin' }],
      }),
    );
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.orphanedCharacterFallbacks).toEqual({
      mayrin: {
        resolution: 'unresolved',
        segments: 1,
        // #2129 — blocked by the pair-scoped `rejectedPairs`, same
        // `!resolution` branch as the legacy-`rejected` case above.
        audioCurrent: 'false',
        rejectedAgainst: ['mairin'],
      },
    });
    rmSync(join(audioRoot, 'chapter-one.segments.json'), { force: true });
    rmSync(castJsonFile, { force: true });
    rmSync(historyFile, { force: true });
  });
});

describe('book-state router — renderedTextByChapter (#1105)', () => {
  /* The GET ships a per-chapter sentence→textHash map recovered from each rendered
     chapter's segments file, so the Generate view can flag a chapter whose text was
     edited after it rendered. */
  it('returns {} when no segments files exist', async () => {
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.renderedTextByChapter).toEqual({});
  });

  it('maps rendered sentenceIds to their stamped textHash per chapter', async () => {
    const audioRoot = join(bookDir, 'audio');
    mkdirSync(audioRoot, { recursive: true });
    /* Chapter 1 slug = 'chapter-one' (beforeAll). */
    writeFileSync(
      join(audioRoot, 'chapter-one.segments.json'),
      JSON.stringify({
        chapterId: 1,
        segments: [
          { characterId: 'narrator', sentenceIds: [1], textHash: textHashForStale('The fire caught.') },
          { characterId: 'marlow', sentenceIds: [2], textHash: textHashForStale('"Run," she said.') },
        ],
      }),
    );
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.renderedTextByChapter).toEqual({
      1: { 1: textHashForStale('The fire caught.'), 2: textHashForStale('"Run," she said.') },
    });
    rmSync(join(audioRoot, 'chapter-one.segments.json'), { force: true });
  });
});

describe('book-state router — renderedInstructByChapter (#1041)', () => {
  /* The GET ships a per-chapter sentence→instructHash map recovered from each
     rendered chapter's segments file (stamped only on the 1.7b liveInstruct path),
     so the Generate view can flag a chapter whose instruct was edited after render. */
  it('returns {} when no chapter stamped an instructHash', async () => {
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.renderedInstructByChapter).toEqual({});
  });

  it('maps rendered sentenceIds to their stamped instructHash per chapter', async () => {
    const audioRoot = join(bookDir, 'audio');
    mkdirSync(audioRoot, { recursive: true });
    /* Chapter 1 slug = 'chapter-one' (beforeAll). */
    writeFileSync(
      join(audioRoot, 'chapter-one.segments.json'),
      JSON.stringify({
        chapterId: 1,
        segments: [
          { characterId: 'mira', sentenceIds: [5], instructHash: textHashForStale('a tired sigh') },
        ],
      }),
    );
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.renderedInstructByChapter).toEqual({
      1: { 5: textHashForStale('a tired sigh') },
    });
    rmSync(join(audioRoot, 'chapter-one.segments.json'), { force: true });
  });
});

describe('book-state router — dropped-quotes endpoint', () => {
  it('GET dropped-quotes returns an empty envelope when the file does not exist', async () => {
    /* The book was created in beforeAll with no dropped-quotes.json on
       disk — the loader should fall through to the empty envelope. */
    const res = await request(app).get(`/api/books/${bookId}/dropped-quotes`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ manuscriptId: 'm_test', batches: [] });
  });

  it('GET dropped-quotes returns persisted batches verbatim', async () => {
    /* Write a fixture directly to disk so the test exercises the read
       path (loadDroppedQuotes through the route). */
    const fixture = {
      manuscriptId: 'm_test',
      batches: [
        {
          recordedAt: '2026-05-15T10:00:00.000Z',
          route: 'analysis-stream',
          totalDropped: 2,
          affectedCharacters: 1,
          entries: [
            {
              characterId: 'wren',
              characterName: 'Wren',
              quote: 'fabricated dialogue',
              truncated: false,
              reason: 'not_in_source',
            },
            {
              characterId: 'wren',
              characterName: 'Wren',
              quote: '   ',
              truncated: false,
              reason: 'empty_after_normalisation',
              note: 'punct-only',
            },
          ],
        },
      ],
    };
    writeFileSync(join(bookDir, '.audiobook', 'dropped-quotes.json'), JSON.stringify(fixture));
    const res = await request(app).get(`/api/books/${bookId}/dropped-quotes`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(fixture);
  });

  it('GET dropped-quotes 404s when the book does not exist', async () => {
    const res = await request(app).get('/api/books/this-id-does-not-exist/dropped-quotes');
    expect(res.status).toBe(404);
  });
});

describe('book-state router — state slice editable metadata', () => {
  it('PUT slice=state round-trips title/author/series/narratorCredit/genre/publicationDate', async () => {
    const patch = {
      title: 'Renamed Title',
      author: 'Different Author',
      series: 'Renamed Series',
      narratorCredit: 'New Narrator',
      genre: 'Sci-fi',
      publicationDate: '2026-12-25',
    };
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch });
    expect(put.status).toBe(200);

    /* Title/author/series changes move the on-disk folder. The seed book
       in beforeAll set isStandalone: true, so the on-disk series folder
       is forced to 'Standalones' regardless of the patch's `series`
       value — state.series stays 'Renamed Series' inside state.json but
       the folder is `Standalones/`. Update the shared bookDir variable
       so subsequent cases read from the new location. */
    bookDir = join(workspaceRoot, 'books', 'Different Author', 'Standalones', 'Renamed Title');
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.title).toBe('Renamed Title');
    expect(onDisk.author).toBe('Different Author');
    expect(onDisk.series).toBe('Renamed Series');
    expect(onDisk.narratorCredit).toBe('New Narrator');
    expect(onDisk.genre).toBe('Sci-fi');
    expect(onDisk.publicationDate).toBe('2026-12-25');
    /* Should NOT have mutated identity / paths. */
    expect(onDisk.bookId).toBe(bookId);
    expect(onDisk.manuscriptId).toBe('m_test');
    expect(onDisk.manuscriptFile).toBe('manuscript.txt');
  });

  it('PUT slice=state preserves prior values when patch fields are absent', async () => {
    /* Touch only narratorCredit; the title from the previous test should stick. */
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { narratorCredit: 'Yet Another' } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.title).toBe('Renamed Title');
    expect(onDisk.narratorCredit).toBe('Yet Another');
  });

  it('PUT slice=state stores explicit null for cleared optional fields', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { genre: null, publicationDate: null } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.genre).toBeNull();
    expect(onDisk.publicationDate).toBeNull();
  });

  it('PUT slice=state ignores attempts to overwrite bookId/manuscriptId', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { bookId: 'hacked', manuscriptId: 'hacked' } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.bookId).toBe(bookId);
    expect(onDisk.manuscriptId).toBe('m_test');
  });

  /* Plan 67 — per-book editorial notes round-trip via the state slice.
     Free-form text with markdown line breaks preserved verbatim. Empty /
     whitespace-only strings collapse to null on the server side so the
     editor's "clear" gesture has a clean cleared-value signal. */
  it('PUT slice=state round-trips notes with markdown line breaks preserved verbatim (plan 67)', async () => {
    const notesText = 'Source: public-domain edition.\nLicense: CC-BY-SA.\n\nNarration intent: warm.';
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { notes: notesText } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.notes).toBe(notesText);
  });

  it('PUT slice=state preserves notes when patch omits it', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { genre: 'Mystery' } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    /* Carried forward from the previous test in the file. */
    expect(onDisk.notes).toContain('Source: public-domain edition.');
  });

  it('PUT slice=state stores explicit null for cleared notes', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { notes: null } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.notes).toBeNull();
  });

  it('PUT slice=state coerces whitespace-only notes to null', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { notes: '   \n   ' } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.notes).toBeNull();
  });

  /* Plan 73 — tags round-trip via the state slice. Full-replacement
     semantics: a tags array on the patch replaces the prior value,
     with non-string entries dropped, whitespace trimmed, duplicates
     collapsed, and empty / whitespace-only strings dropped. */
  it('PUT slice=state round-trips tags as a full-replacement array (plan 73)', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { tags: ['favourite', 'priority'] } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.tags).toEqual(['favourite', 'priority']);
  });

  it('PUT slice=state preserves tags when patch omits the field (plan 73)', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { narratorCredit: 'Some Narrator' } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    /* Carried forward from the previous test. */
    expect(onDisk.tags).toEqual(['favourite', 'priority']);
  });

  it('PUT slice=state sanitises tags: trims, drops empties, collapses duplicates (plan 73)', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({
        slice: 'state',
        patch: { tags: ['  draft  ', 'draft', '', '   ', 'wip', 123, null] },
      });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.tags).toEqual(['draft', 'wip']);
  });

  it('PUT slice=state with tags=[] clears the prior tag list (plan 73)', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { tags: [] } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.tags).toEqual([]);
  });

  it('PUT slice=state stamps schema=1 on the on-disk file (plan 27 versioning seam)', async () => {
    /* End-to-end check that the migration seam wires through every
       writer hot path. The seed file in beforeAll has no schema field
       (legacy); after any PUT through the state slice, the file must
       carry the current CURRENT_STATE_SCHEMA stamp. Round-trip
       complement to the unit specs in workspace/state-migrate.test.ts. */
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { narratorCredit: 'Schema Witness' } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.schema).toBe(1);
  });

  /* #2246 Task 9 — the state slice may now set/change a book's language.
     The following cases share one on-disk file, so they run in order and
     each starts from a known value. */

  it('PUT slice=state round-trips a supported language normalised to its primary subtag', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { language: ' ru ' } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    /* normaliseBookLanguage lowercases the primary subtag, so the stored
       value lines up with the registry keys isSupportedLanguage uses. */
    expect(onDisk.language).toBe('ru');
  });

  it('PUT slice=state rejects an unsupported language and leaves the stored value unchanged', async () => {
    /* Precondition from the previous case: language === 'ru'. */
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { language: 'xx' } });
    expect(put.status).toBe(400);
    expect(put.body.error).toBe('unsupported_language');
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.language).toBe('ru');
  });

  it('PUT slice=state preserves the stored language when the patch omits it (string shown)', async () => {
    /* Carried forward from the round-trip case: language === 'ru'. */
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { narratorCredit: 'Omit-Language Witness' } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.narratorCredit).toBe('Omit-Language Witness');
    expect(onDisk.language).toBe('ru');
  });

  it('PUT slice=state stores explicit null for cleared language', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { language: null } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    /* Literal null is "stated absence" and must survive as null, NOT be
       defaulted back to 'en'. */
    expect(onDisk.language).toBeNull();
    expect('language' in onDisk).toBe(true);
  });

  it('PUT slice=state keeps a stored null untouched when the patch omits language', async () => {
    /* Precondition from the previous case: language === null. */
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { genre: 'Omitting-Null Witness' } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    /* A literal null stays null, key present — never collapsed to 'en'. */
    expect(onDisk.language).toBeNull();
    expect('language' in onDisk).toBe(true);
    expect(onDisk.genre).toBe('Omitting-Null Witness');
  });
});

describe('book-state router — POST /chapters/:chapterId/exclude', () => {
  /* The shared state.json was rewritten by earlier tests in this file
     (renamed title, narratorCredit changes). The exclude endpoint
     operates on whatever's currently on disk, so each case here resets
     state.chapters to a known shape before flipping the toggle. */
  function seedTwoChapters(): void {
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const cur = JSON.parse(readFileSync(statePath, 'utf8'));
    cur.chapters = [
      { id: 1, title: 'Dedication', slug: '01-dedication' },
      { id: 2, title: 'Chapter One', slug: '02-chapter-one' },
    ];
    writeFileSync(statePath, JSON.stringify(cur));
  }

  it('flips excluded=true and persists it to state.json', async () => {
    seedTwoChapters();
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/1/exclude`)
      .send({ excluded: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 1, title: 'Dedication', slug: '01-dedication', excluded: true });

    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.chapters.find((c: { id: number }) => c.id === 1).excluded).toBe(true);
    expect(onDisk.chapters.find((c: { id: number }) => c.id === 2).excluded).toBeFalsy();
  });

  it('flips excluded=false (clears the flag) and persists it', async () => {
    seedTwoChapters();
    /* Pre-set excluded on ch1 directly. */
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const cur = JSON.parse(readFileSync(statePath, 'utf8'));
    cur.chapters[0].excluded = true;
    writeFileSync(statePath, JSON.stringify(cur));

    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/1/exclude`)
      .send({ excluded: false });
    expect(res.status).toBe(200);
    expect(res.body.excluded).toBe(false);

    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.chapters[0].excluded).toBeFalsy();
  });

  it('deletes any stale chapter audio + segments when newly excluded', async () => {
    seedTwoChapters();
    const audioRoot = join(bookDir, 'audio');
    mkdirSync(audioRoot, { recursive: true });
    /* Drop sentinel files matching the chapter's slug. */
    writeFileSync(join(audioRoot, '01-dedication.mp3'), Buffer.from([0, 0]));
    writeFileSync(join(audioRoot, '01-dedication.segments.json'), '{"durationSec":1}');
    expect(existsSync(join(audioRoot, '01-dedication.mp3'))).toBe(true);

    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/1/exclude`)
      .send({ excluded: true });
    expect(res.status).toBe(200);
    expect(existsSync(join(audioRoot, '01-dedication.mp3'))).toBe(false);
    expect(existsSync(join(audioRoot, '01-dedication.segments.json'))).toBe(false);
  });

  it.each(['mp3', 'm4a', 'ogg'])('deletes the live .%s audio when newly excluded (#3400)', async (ext) => {
    seedTwoChapters();
    const audioRoot = join(bookDir, 'audio');
    mkdirSync(audioRoot, { recursive: true });
    writeFileSync(join(audioRoot, `01-dedication.${ext}`), Buffer.from([0, 0]));

    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/1/exclude`)
      .send({ excluded: true });
    expect(res.status).toBe(200);
    expect(existsSync(join(audioRoot, `01-dedication.${ext}`))).toBe(false);
  });

  /* #4324 - exclude drops both takes through `dropAllTakes` (OD6, F16). */
  describe('excluding a chapter that holds takes (#4324)', () => {
    const SLUG = '01-dedication';
    const TAKE_ID = 'bbbbbbbbbbbbbbbb';
    const RENDERED_AT = '2026-02-02T00:00:00.000Z';
    const TAKE_FIELDS = {
      duration: '00:20',
      audioModelKey: 'kokoro-v1',
      audioEngines: { kokoro: 1 },
      audioRenderedAt: RENDERED_AT,
      audioQa: { status: 'ok', reasons: [] },
      audioTakeId: TAKE_ID,
    };
    const M4A = '0000ftypM4A -live';
    const MP3 = 'ID3-previous';
    const segments = (takeId: string) =>
      JSON.stringify({
        chapterId: 1,
        durationSec: 20,
        modelKey: 'kokoro-v1',
        segments: [],
        takeId,
        synthesizedAt: RENDERED_AT,
      });
    const liveTake = (): Record<string, string> => ({
      [`${SLUG}.m4a`]: M4A,
      [`${SLUG}.segments.json`]: segments(TAKE_ID),
      [`${SLUG}.peaks.json`]: '{}',
      [`${SLUG}.lufs.json`]: '{}',
    });
    const previousTake = (): Record<string, string> => ({
      [`${SLUG}.previous.mp3`]: MP3,
      [`${SLUG}.previous.segments.json`]: segments('aaaaaaaaaaaaaaaa'),
    });

    const audioRoot = () => join(bookDir, 'audio');
    const statePath = () => join(bookDir, '.audiobook', 'state.json');
    const revisionsPath = () => join(bookDir, '.audiobook', 'revisions.json');
    const readChapter = () => JSON.parse(readFileSync(statePath(), 'utf8')).chapters[0];
    const pending = () => JSON.parse(readFileSync(revisionsPath(), 'utf8')).pending;
    const exclude = () =>
      request(app).post(`/api/books/${bookId}/chapters/1/exclude`).send({ excluded: true });

    function seedTake(onDisk: Record<string, string>): void {
      seedTwoChapters();
      const cur = JSON.parse(readFileSync(statePath(), 'utf8'));
      cur.chapters[0] = { ...cur.chapters[0], uuid: 'uuid-1', ...TAKE_FIELDS };
      writeFileSync(statePath(), JSON.stringify(cur));
      rmSync(audioRoot(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      mkdirSync(audioRoot(), { recursive: true });
      for (const [name, data] of Object.entries(onDisk)) writeFileSync(join(audioRoot(), name), data);
      writeFileSync(
        revisionsPath(),
        JSON.stringify({
          schema: 1,
          fileId: '000000000000001-aaaaaaaa',
          rev: 1,
          pending: [
            {
              id: `revision:1:${TAKE_ID}`,
              chapterId: 1,
              chapterUuid: 'uuid-1',
              characterId: 'narrator',
              playable: true,
              hasPreviousAudio: true,
              segments: [],
              origin: 'server',
              renderedAt: RENDERED_AT,
              takeId: TAKE_ID,
              previousTakeId: 'aaaaaaaaaaaaaaaa',
              previousRenderedAt: RENDERED_AT,
            },
          ],
          dismissed: [],
          acceptedSelections: {},
          timeline: {},
        }),
      );
    }

    const filesInAudio = () =>
      readdirSync(audioRoot(), { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name)
        .sort();

    afterEach(() => {
      takeFaults.holdBookJournal = false;
      takeFaults.excludeWrite = null;
      takeFaults.revisionsWrite = null;
      vi.restoreAllMocks();
      rmSync(audioRoot(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(revisionsPath(), { force: true });
    });

    it('R1: an m4a chapter: both takes, every sidecar, the take fields and the pending entry go (H22) (#4331)', async () => {
      seedTake({ ...liveTake(), ...previousTake() });

      const res = await exclude();

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: 1, title: 'Dedication', slug: SLUG, excluded: true });
      expect(filesInAudio()).toEqual([]);
      const chapter = readChapter();
      expect(chapter.excluded).toBe(true);
      for (const field of Object.keys(TAKE_FIELDS)) expect(chapter).not.toHaveProperty(field);
      expect(pending()).toEqual([]);
    });

    it('quarantines a previous take that is the only copy (F16)', async () => {
      seedTake(previousTake());

      const res = await exclude();

      expect(res.status).toBe(200);
      expect(filesInAudio()).toEqual([]);
      const orphaned = join(audioRoot(), '.orphaned');
      const folders = readdirSync(orphaned);
      expect(folders).toHaveLength(1);
      expect(folders[0]).toMatch(/^\d{4}-\d{2}-\d{2}-[a-z2-7]{16}$/);
      expect(readFileSync(join(orphaned, folders[0], `${SLUG}.previous.mp3`), 'utf8')).toBe(MP3);
    });

    it('answers 409 take_repair_pending for a book journal stuck on a move step, and writes nothing', async () => {
      seedTake(liveTake());
      /* Unparseable, so it is quarantined: a move step. */
      writeFileSync(join(audioRoot(), '.take-journal.relabel.aaaaaaaaaaaaaaaa.json'), `{ ${SLUG}`);
      takeFaults.holdBookJournal = true;
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const before = readFileSync(statePath(), 'utf8');

      const res = await exclude();

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        code: 'take_repair_pending',
        error:
          "Some of this chapter's audio files could not be moved into place. Close any other program using the book's folder, and check free disk space and the folder's permissions, then try again.",
      });
      expect(readFileSync(statePath(), 'utf8')).toBe(before);
      expect(existsSync(join(audioRoot(), `${SLUG}.m4a`))).toBe(true);
    });

    it('an include answers 409 take_repair_pending, not a generic 500, for a journal stuck on a move step', async () => {
      seedTake(liveTake());
      writeFileSync(join(audioRoot(), '.take-journal.relabel.aaaaaaaaaaaaaaaa.json'), `{ ${SLUG}`);
      takeFaults.holdBookJournal = true;
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const before = readFileSync(statePath(), 'utf8');

      const res = await request(app)
        .post(`/api/books/${bookId}/chapters/1/exclude`)
        .send({ excluded: false });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        code: 'take_repair_pending',
        error:
          "Some of this chapter's audio files could not be moved into place. Close any other program using the book's folder, and check free disk space and the folder's permissions, then try again.",
      });
      expect(readFileSync(statePath(), 'utf8')).toBe(before);
    });

    it('an include settles a drop journal left at installed, so a later replay cannot re-exclude the chapter', async () => {
      seedTake({});
      const JID = 'jjjjjjjjjjjjjjjj';
      const journalName = `${SLUG}.take-journal.${JID}.json`;
      /* An exclude whose journal advance failed: the chapter is excluded and the
         drop journal is still at `installed`. */
      writeFileSync(
        join(audioRoot(), journalName),
        JSON.stringify({
          op: 'drop',
          jid: JID,
          phase: 'installed',
          chapter: { id: 1, slug: SLUG, uuid: 'uuid-1' },
          eventFolder: `2026-03-03-${JID}`,
          onlyCopy: false,
          parts: { live: [], previous: [] },
          lost: [],
        }),
      );
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const res = await request(app)
        .post(`/api/books/${bookId}/chapters/1/exclude`)
        .send({ excluded: false });

      expect(res.status).toBe(200);
      expect(res.body.excluded).toBe(false);
      expect(existsSync(join(audioRoot(), journalName))).toBe(false);
      /* The render's chapter-start replay finds nothing left to roll forward. */
      const bookOp = await import('../workspace/book-op-lock.js');
      const { reconcileSlug } = await import('../workspace/chapter-take.js');
      const out = await bookOp.withBookOp(bookId, (handle) => reconcileSlug(handle, SLUG));
      expect(out).not.toBe(bookOp.BOOK_GONE);
      expect(readChapter().excluded).toBeUndefined();
    });

    it('answers a failed state.json write with the curated 500 sentence and no path', async () => {
      seedTake(liveTake());
      takeFaults.excludeWrite = Object.assign(
        new Error(`EACCES: permission denied, open '${statePath()}'`),
        { code: 'EACCES', syscall: 'open' },
      );
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { FS_PERMANENT_FAILURE_REQUEST_ERROR } = await import('../workspace/file-lock.js');

      const res = await exclude();

      expect(res.status).toBe(500);
      expect(res.body.error).not.toContain(workspaceRoot);
      expect(res.body).toEqual({ error: FS_PERMANENT_FAILURE_REQUEST_ERROR });
    });

    it('keeps the live ManuscriptRecord in step when a step after the state write fails', async () => {
      seedTake(liveTake());
      const { putManuscript, getManuscript } = await import('../store/manuscripts.js');
      putManuscript({
        manuscriptId: 'm_test',
        chapterHints: [{ id: 1, title: 'Dedication' }],
      } as unknown as Parameters<typeof putManuscript>[0]);
      takeFaults.revisionsWrite = Object.assign(new Error('EACCES: injected'), {
        code: 'EACCES',
        syscall: 'open',
      });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const res = await exclude();

      expect(res.status).toBe(500);
      expect(readChapter().excluded).toBe(true);
      expect(getManuscript('m_test')?.chapterHints[0].excluded).toBe(true);
    });
  });

  it('400s on a non-boolean excluded payload', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/1/exclude`)
      .send({ excluded: 'yes' });
    expect(res.status).toBe(400);
  });

  it('400s on a non-integer chapterId', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/abc/exclude`)
      .send({ excluded: true });
    expect(res.status).toBe(400);
  });

  it('404s when the chapter id does not exist on this book', async () => {
    seedTwoChapters();
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/999/exclude`)
      .send({ excluded: true });
    expect(res.status).toBe(404);
  });

  it('404s on an unknown bookId', async () => {
    const res = await request(app)
      .post(`/api/books/unknown_book/chapters/1/exclude`)
      .send({ excluded: true });
    expect(res.status).toBe(404);
  });
});

describe('book-state router — POST /chapters/:chapterId/held (Bug 1: "Not queued")', () => {
  function seedTwoChapters(): void {
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const cur = JSON.parse(readFileSync(statePath, 'utf8'));
    cur.chapters = [
      { id: 1, title: 'Dedication', slug: '01-dedication' },
      { id: 2, title: 'Chapter One', slug: '02-chapter-one' },
    ];
    writeFileSync(statePath, JSON.stringify(cur));
  }

  it('flips held=true and persists it to state.json', async () => {
    seedTwoChapters();
    const res = await request(app).post(`/api/books/${bookId}/chapters/1/held`).send({ held: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: 1, title: 'Dedication', slug: '01-dedication', held: true });

    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.chapters.find((c: { id: number }) => c.id === 1).held).toBe(true);
    expect(onDisk.chapters.find((c: { id: number }) => c.id === 2).held).toBeFalsy();
  });

  it('flips held=false (re-add) and persists it', async () => {
    seedTwoChapters();
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const cur = JSON.parse(readFileSync(statePath, 'utf8'));
    cur.chapters[0].held = true;
    writeFileSync(statePath, JSON.stringify(cur));

    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/1/held`)
      .send({ held: false });
    expect(res.status).toBe(200);
    expect(res.body.held).toBe(false);

    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.chapters[0].held).toBeFalsy();
  });

  it('does NOT delete chapter audio (the key difference from exclude — held keeps content)', async () => {
    seedTwoChapters();
    const audioRoot = join(bookDir, 'audio');
    mkdirSync(audioRoot, { recursive: true });
    writeFileSync(join(audioRoot, '01-dedication.mp3'), Buffer.from([0, 0]));
    writeFileSync(join(audioRoot, '01-dedication.segments.json'), '{"durationSec":1}');

    const res = await request(app).post(`/api/books/${bookId}/chapters/1/held`).send({ held: true });
    expect(res.status).toBe(200);
    expect(existsSync(join(audioRoot, '01-dedication.mp3'))).toBe(true);
    expect(existsSync(join(audioRoot, '01-dedication.segments.json'))).toBe(true);
  });

  it('GET /state round-trips the held flag to the frontend', async () => {
    seedTwoChapters();
    await request(app).post(`/api/books/${bookId}/chapters/2/held`).send({ held: true });
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    const ch2 = res.body.state.chapters.find((c: { id: number }) => c.id === 2);
    expect(ch2.held).toBe(true);
  });

  it('400s on a non-boolean held payload', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/1/held`)
      .send({ held: 'yes' });
    expect(res.status).toBe(400);
  });

  it('404s when the chapter id does not exist on this book', async () => {
    seedTwoChapters();
    const res = await request(app)
      .post(`/api/books/${bookId}/chapters/999/held`)
      .send({ held: true });
    expect(res.status).toBe(404);
  });
});

describe('book-state router — rehydrate on GET populates real chapter bodies', () => {
  /* Regression: an earlier "lightweight" rehydrate path inserted a
     ManuscriptRecord with chapterHints[].body='' and sourceText=raw
     utf-8 bytes of the file. For EPUBs that meant the ZIP archive's
     binary bytes ended up as sourceText, producing wordCount values
     orders of magnitude too low, and the analyzer ran against empty
     chapters so cast detection produced "0 chars" per chapter. The
     analysis route's getOrHydrateManuscript short-circuited on the
     poisoned record, so the bug persisted through the whole run.

     This test uses a multi-chapter .txt manuscript (the text parser
     gives deterministic chapter splits without binary handling), and
     verifies the post-GET in-memory record carries real chapter
     bodies and a real wordCount instead of the placeholder shape. */
  let manuscriptId: string;
  let rehydrateBookId: string;
  let rehydrateBookDir: string;

  beforeAll(async () => {
    manuscriptId = 'm_rehydrate_test';
    const TITLE_HERE = 'Rehydrate Test Book';
    const { makeBookId } = await import('../workspace/paths.js');
    rehydrateBookId = makeBookId(AUTHOR, SERIES, TITLE_HERE);
    rehydrateBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE_HERE);
    mkdirSync(join(rehydrateBookDir, '.audiobook'), { recursive: true });

    /* Plain text with explicit "Chapter N" headings — parseText
       recognises these and emits a multi-chapter ParsedManuscript. */
    const manuscriptText = [
      'Chapter 1',
      '',
      'Once upon a time the keeper climbed the lighthouse stairs.',
      'The cold light slipped across Solway Bay.',
      '',
      'Chapter 2',
      '',
      'The next morning she discovered the lamp had failed.',
      'Wren ran down the cliff path to find help.',
    ].join('\n');
    writeFileSync(join(rehydrateBookDir, 'manuscript.txt'), manuscriptText);

    writeFileSync(
      join(rehydrateBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: rehydrateBookId,
        manuscriptId,
        title: TITLE_HERE,
        author: AUTHOR,
        series: SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: false,
        chapters: [
          { id: 1, title: 'Chapter 1', slug: '01-chapter-1' },
          { id: 2, title: 'Chapter 2', slug: '02-chapter-2' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  });

  it('populates the in-memory store with parsed chapter bodies (not empty strings)', async () => {
    /* Cold path: ensure nothing left over from another suite is
       pre-populating the store under this manuscriptId. */
    const { getManuscript } = await import('../store/manuscripts.js');
    expect(getManuscript(manuscriptId)).toBeUndefined();

    const res = await request(app).get(`/api/books/${rehydrateBookId}/state`);
    expect(res.status).toBe(200);

    const rec = getManuscript(manuscriptId);
    expect(rec).toBeDefined();
    expect(rec!.chapterHints).toHaveLength(2);
    /* Each chapter body must carry the real parsed text — not the
       empty placeholder the broken rehydrate used to write. */
    for (const ch of rec!.chapterHints) {
      expect(ch.body.length).toBeGreaterThan(0);
    }
    expect(rec!.chapterHints[0].body).toMatch(/keeper climbed/);
    expect(rec!.chapterHints[1].body).toMatch(/Wren ran/);
  });

  it('reports a wordCount matching the parsed source (not the raw file byte count)', async () => {
    const res = await request(app).get(`/api/books/${rehydrateBookId}/state`);
    expect(res.status).toBe(200);
    /* The manuscript above has ~24 real prose words across the two
       chapters. The broken path counted whitespace tokens of the raw
       file (which for a .txt happens to coincide), but for EPUB it
       produced binary-byte gibberish. Pin both halves: wordCount is
       a small positive integer aligned with the prose, not zero
       and not in the hundreds-of-thousands. */
    expect(res.body.manuscript).toEqual({
      wordCount: expect.any(Number),
      format: 'plaintext',
    });
    expect(res.body.manuscript.wordCount).toBeGreaterThan(15);
    expect(res.body.manuscript.wordCount).toBeLessThan(40);
  });

  it('reports the parsed wordCount for EPUB (not the ZIP archive byte count)', async () => {
    /* Direct reproduction of the user-reported regression: a real
       on-disk EPUB rehydrated via GET must report the parsed prose
       wordCount, never the raw byte length of the ZIP archive.

       Pre-fix, this case returned wordCount derived from
       readFile(.epub, 'utf8') splitting binary bytes on whitespace,
       which yielded a number wildly out of proportion to byteSize
       (897k chars ÷ 20k words ≈ 43 chars/word in the original bug). */
    const epubBookTitle = 'EPUB Rehydrate Test';
    const epubManuscriptId = 'm_epub_rehydrate';
    const { makeBookId } = await import('../workspace/paths.js');
    const epubBookId = makeBookId(AUTHOR, SERIES, epubBookTitle);
    const epubBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, epubBookTitle);
    mkdirSync(join(epubBookDir, '.audiobook'), { recursive: true });

    const here = dirname(fileURLToPath(import.meta.url));
    const fixturePath = resolve(here, '../parsers/__fixtures__/sample.epub');
    copyFileSync(fixturePath, join(epubBookDir, 'manuscript.epub'));

    writeFileSync(
      join(epubBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: epubBookId,
        manuscriptId: epubManuscriptId,
        title: epubBookTitle,
        author: AUTHOR,
        series: SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.epub',
        castConfirmed: false,
        chapters: [
          { id: 1, title: 'Chapter 1', slug: '01-chapter-1' },
          { id: 2, title: 'Chapter 2', slug: '02-chapter-2' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );

    const { getManuscript } = await import('../store/manuscripts.js');
    expect(getManuscript(epubManuscriptId)).toBeUndefined();

    const res = await request(app).get(`/api/books/${epubBookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.manuscript.format).toBe('epub');

    /* sample.epub's combined prose is short — a few sentences across
       two chapters. The raw .epub on disk is a ZIP archive of a few
       KB. A correct parse yields a wordCount in the dozens, well
       under any plausible byte count of the file. */
    const rec = getManuscript(epubManuscriptId);
    expect(rec).toBeDefined();
    expect(rec!.chapterHints.every((c) => c.body.length > 0)).toBe(true);
    expect(res.body.manuscript.wordCount).toBeGreaterThan(0);
    expect(res.body.manuscript.wordCount).toBeLessThan(rec!.byteSize / 4);
  });
});

describe('book-state router — chapterCharacters reflects the post-fold roster', () => {
  /* Regression: the GET handler previously sourced chapterCharacters
     from the raw analysis cache, which intentionally keeps pre-fold
     descriptor ids ("the-jogger", "drooly-boy"). The synth pipeline
     reads from manuscript-edits.json (post-fold), so on hydrate the
     Generate-view chapter rows showed phantom Queued pills for
     descriptor characters the synth job would never advance.
     manuscript-edits.json is the source of truth for which ids will
     actually be processed — derive chapterCharacters from it. */
  const FOLD_TITLE = 'Fold Bug Test';
  const FOLD_MANUSCRIPT_ID = 'm_fold_bug_test';
  let foldBookId: string;
  let foldBookDir: string;

  beforeAll(async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    foldBookId = makeBookId(AUTHOR, SERIES, FOLD_TITLE);
    foldBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, FOLD_TITLE);
    mkdirSync(join(foldBookDir, '.audiobook'), { recursive: true });

    writeFileSync(join(foldBookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(foldBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: foldBookId,
        manuscriptId: FOLD_MANUSCRIPT_ID,
        title: FOLD_TITLE,
        author: AUTHOR,
        series: SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [{ id: 8, title: 'Chapter Eight', slug: '08-chapter-eight' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  });

  afterAll(async () => {
    const { clearAnalysisCache } = await import('../store/analysis-cache.js');
    await clearAnalysisCache(FOLD_MANUSCRIPT_ID);
  });

  it('uses post-fold ids from manuscript-edits.json even when the cache still holds the pre-fold descriptor', async () => {
    /* Cache: simulate the analyzer's pre-fold output. Chapter 8 has
       one descriptor speaker ("the-jogger") alongside named cast.
       Sentence ids 1..3 will get rewritten by the fold; 4 stays. */
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    await saveAnalysisCache(FOLD_MANUSCRIPT_ID, {
      chapters: {
        8: [
          { id: 1, chapterId: 8, characterId: 'the-jogger', text: 'Watch out!' },
          { id: 2, chapterId: 8, characterId: 'the-jogger', text: 'Coming through!' },
          { id: 3, chapterId: 8, characterId: 'the-jogger', text: 'Move!' },
          { id: 4, chapterId: 8, characterId: 'wren', text: 'Sorry!' },
        ],
      },
    });

    /* manuscript-edits.json: the actual on-disk post-fold list the
       synth pipeline reads. the-jogger has been collapsed into
       unknown-male; the sentence ids remain stable so the cache-vs-
       edits reconciliation in the GET handler treats them as live. */
    writeFileSync(
      join(foldBookDir, '.audiobook', 'manuscript-edits.json'),
      JSON.stringify({
        sentences: [
          { id: 1, chapterId: 8, characterId: 'unknown-male', text: 'Watch out!' },
          { id: 2, chapterId: 8, characterId: 'unknown-male', text: 'Coming through!' },
          { id: 3, chapterId: 8, characterId: 'unknown-male', text: 'Move!' },
          { id: 4, chapterId: 8, characterId: 'wren', text: 'Sorry!' },
        ],
      }),
    );

    const res = await request(app).get(`/api/books/${foldBookId}/state`);
    expect(res.status).toBe(200);
    const speakers = (res.body.chapterCharacters?.[8] ?? []) as string[];
    expect(speakers).toContain('unknown-male');
    expect(speakers).toContain('wren');
    /* The pre-fold descriptor id must NOT leak through to the
       Generate view — that's the phantom-Queued-row bug. */
    expect(speakers).not.toContain('the-jogger');
  });

  it('falls back to the cache when manuscript-edits.json is absent (analysis in flight)', async () => {
    /* Tear down the edits file from the previous case so we can
       exercise the cache-only path. */
    rmSync(join(foldBookDir, '.audiobook', 'manuscript-edits.json'), { force: true });

    const res = await request(app).get(`/api/books/${foldBookId}/state`);
    expect(res.status).toBe(200);
    const speakers = (res.body.chapterCharacters?.[8] ?? []) as string[];
    /* No edits on disk → cache is the only source. The Generate view
       isn't reachable in this state (it requires manuscript-edits.json
       to synthesise from), so showing the pre-fold roster on the
       analysing view is the existing intended behaviour — pin it. */
    expect(speakers).toContain('the-jogger');
    expect(speakers).toContain('wren');
  });
});

describe('book-state router — backfills missing cast.lines from attribution', () => {
  /* Regression: a roster-added / cross-book-linked cast row (cast-add-from-
     roster.ts mints `<id>_from_<book>` without a `lines` field, and nothing
     rewrites it after analysis attributes sentences to it) rendered a blank
     line count in the cast view even though the manuscript attributes lines to
     it (The Floodmark "Councilor Linnet" case). The GET handler now derives the
     count from manuscript-edits.json and fills it in when the row lacks one,
     without clobbering counts the analyzer already stamped. */
  const LINES_TITLE = 'Lines Backfill Test';
  const LINES_MANUSCRIPT_ID = 'm_lines_backfill_test';
  let linesBookId: string;
  let linesBookDir: string;

  beforeAll(async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    linesBookId = makeBookId(AUTHOR, SERIES, LINES_TITLE);
    linesBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, LINES_TITLE);
    mkdirSync(join(linesBookDir, '.audiobook'), { recursive: true });

    writeFileSync(join(linesBookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(linesBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: linesBookId,
        manuscriptId: LINES_MANUSCRIPT_ID,
        title: LINES_TITLE,
        author: AUTHOR,
        series: SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [{ id: 63, title: 'Chapter 63', slug: '63-chapter' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );

    /* Cast: a linked row with NO `lines` field (the roster-add shape), a
       linked row with no attributed lines, and a normal row whose analyzer-
       stamped `lines` must survive untouched. */
    writeFileSync(
      join(linesBookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'narrator', name: 'Narrator' },
          { id: 'wren', name: 'Wren', lines: 99 },
          { id: 'linnet_from_shannon-', name: 'Councilor Linnet' },
          { id: 'ghost_from_shannon-', name: 'Ghost Link' },
        ],
      }),
    );

    writeFileSync(
      join(linesBookDir, '.audiobook', 'manuscript-edits.json'),
      JSON.stringify({
        sentences: [
          { id: 1, chapterId: 63, characterId: 'narrator', text: 'She spun toward the sound.' },
          { id: 2, chapterId: 63, characterId: 'linnet_from_shannon-', text: 'Of course she told us.' },
          { id: 3, chapterId: 63, characterId: 'linnet_from_shannon-', text: 'Oh, really?' },
          { id: 4, chapterId: 63, characterId: 'linnet_from_shannon-', text: 'Then why?' },
          { id: 5, chapterId: 63, characterId: 'wren', text: 'I never said that.' },
        ],
      }),
    );
  });

  afterAll(async () => {
    const { clearAnalysisCache } = await import('../store/analysis-cache.js');
    await clearAnalysisCache(LINES_MANUSCRIPT_ID);
  });

  it('fills cast.lines for a linked row that lacks one, from manuscript-edits attribution', async () => {
    const res = await request(app).get(`/api/books/${linesBookId}/state`);
    expect(res.status).toBe(200);
    const chars = res.body.cast.characters as Array<{ id: string; lines?: number }>;
    const byId = Object.fromEntries(chars.map((c) => [c.id, c.lines]));
    /* The linked row had 3 sentences attributed in chapter 63 → count is
       now surfaced instead of blank. */
    expect(byId['linnet_from_shannon-']).toBe(3);
    /* A linked row with zero attributed lines becomes a truthful 0, not
       undefined/blank. */
    expect(byId['ghost_from_shannon-']).toBe(0);
  });

  it('overrides a stale stored lines count with the current attribution (derive-always)', async () => {
    const res = await request(app).get(`/api/books/${linesBookId}/state`);
    expect(res.status).toBe(200);
    const chars = res.body.cast.characters as Array<{ id: string; lines?: number }>;
    const wren = chars.find((c) => c.id === 'wren');
    /* Wren's stored count (99) is replaced by her CURRENT attribution count
       (1 sentence in manuscript-edits) — the cast view always reflects the
       live attribution, not a value that may have drifted since analysis. */
    expect(wren?.lines).toBe(1);
  });

  it('preserves stored counts when no attribution source is loaded (analysis in flight)', async () => {
    /* No manuscript-edits AND no analysis cache → nothing to derive from.
       Deriving-always must NOT wipe every row to 0 in this state; the stored
       counts are the only signal the cast view has. */
    const { clearAnalysisCache } = await import('../store/analysis-cache.js');
    await clearAnalysisCache(LINES_MANUSCRIPT_ID);
    rmSync(join(linesBookDir, '.audiobook', 'manuscript-edits.json'), { force: true });

    const res = await request(app).get(`/api/books/${linesBookId}/state`);
    expect(res.status).toBe(200);
    const chars = res.body.cast.characters as Array<{ id: string; lines?: number }>;
    const wren = chars.find((c) => c.id === 'wren');
    /* Stored count survives; the linked row that never had one stays
       absent rather than being forced to a misleading 0. */
    expect(wren?.lines).toBe(99);
    const linnet = chars.find((c) => c.id === 'linnet_from_shannon-');
    expect(linnet?.lines).toBeUndefined();
  });
});

describe('book-state router — #3440 canonicalises drift-spelled attribution ids', () => {
  /* Regression (#3440 step 1 — The Floodmark "the_torment" case): a
     manuscript attribution spelled as a DRIFT VARIANT of a live cast id
     (`the-torment` vs the cast row `the_torment` — the two mintings
     normaliseIdKey exists for, #2040 RC2) previously bucketed under its
     own raw spelling: the cast row read 0 lines and the Fix-audio modal
     could not find the character's chapters. The GET handler now joins
     every manuscript characterId through buildCastResolver — the same
     resolver the drift detector and the orphan collector use (CLAUDE.md:
     cast.json is the identity of record) — before bucketing. An id that
     resolves to NOTHING keeps its raw spelling: canonicalisation must
     never drop an attribution. */
  const DRIFT_TITLE = 'Drift Canon Test';
  const DRIFT_MANUSCRIPT_ID = 'm_drift_canon_test';
  let driftBookId: string;
  let driftBookDir: string;

  const DRIFT_SENTENCES = [
    { id: 1, chapterId: 71, characterId: 'the-torment', text: 'Let it out.' },
    { id: 2, chapterId: 71, characterId: 'the_torment', text: 'It is out.' },
    { id: 3, chapterId: 72, characterId: 'the-torment', text: 'Again.' },
    { id: 4, chapterId: 72, characterId: 'spectre-9x', text: 'Nobody mints me.' },
  ];

  beforeAll(async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    driftBookId = makeBookId(AUTHOR, SERIES, DRIFT_TITLE);
    driftBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, DRIFT_TITLE);
    mkdirSync(join(driftBookDir, '.audiobook'), { recursive: true });

    writeFileSync(join(driftBookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(driftBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: driftBookId,
        manuscriptId: DRIFT_MANUSCRIPT_ID,
        title: DRIFT_TITLE,
        author: AUTHOR,
        series: SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [
          { id: 71, title: 'Chapter 71', slug: '71-chapter' },
          { id: 72, title: 'Chapter 72', slug: '72-chapter' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );

    /* The cast row is the UNDERSCORE minting (cast-create.ts shape); the
       manuscript attributes the HYPHEN spelling (analyzer shape) plus the
       underscore spelling once. No cast-id-history.json on disk — the
       normalised-id tier is exactly what maps one onto the other. */
    writeFileSync(
      join(driftBookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'narrator', name: 'Narrator', lines: 40 },
          { id: 'the_torment', name: 'The Torment' },
        ],
      }),
    );
  });

  afterAll(async () => {
    const { clearAnalysisCache } = await import('../store/analysis-cache.js');
    await clearAnalysisCache(DRIFT_MANUSCRIPT_ID);
  });

  const expectCanonicalised = (body: {
    cast?: { characters?: Array<{ id: string; lines?: number }> };
    chapterCharacters?: Record<string, string[]>;
    characterIdAliases?: Record<string, string>;
  }) => {
    const chars = body.cast!.characters!;
    const byId = Object.fromEntries(chars.map((c) => [c.id, c.lines]));
    /* All three `the-torment`/`the_torment` attributions count onto the
       SINGLE cast row — before the fix the row read 0 (blank lines →
       derive-always clobbered it to 0) and the raw spelling owned 3. */
    expect(byId['the_torment']).toBe(3);
    const ch71 = body.chapterCharacters?.[71] ?? [];
    const ch72 = body.chapterCharacters?.[72] ?? [];
    /* Chapter buckets key on the CANONICAL id; the drift spelling is gone
       (it would render a phantom second speaker pill in Generate). */
    expect(ch71).toContain('the_torment');
    expect(ch71).not.toContain('the-torment');
    expect(ch72).toContain('the_torment');
    expect(ch72).not.toContain('the-torment');
    /* An id no cast row resolves keeps its raw spelling and stays
       visible. */
    expect(ch72).toContain('spectre-9x');
    /* #3440 step 2 — the response ships the raw→canonical alias map so the
       client can join raw ids against the canonical chapter rows without
       re-implementing the resolver. Only the drifted id appears: `the-torment`
       (raw) → `the_torment` (canonical). The non-drifted id (`the_torment`,
       spelled the same in both manuscript and cast) and the unresolvable id
       (`spectre-9x`, no cast row) are both ABSENT. */
    expect(body.characterIdAliases).toEqual({ 'the-torment': 'the_torment' });
  };

  it('manuscript-edits.json branch: drift spellings count onto the cast row', async () => {
    const { clearAnalysisCache } = await import('../store/analysis-cache.js');
    await clearAnalysisCache(DRIFT_MANUSCRIPT_ID);
    writeFileSync(
      join(driftBookDir, '.audiobook', 'manuscript-edits.json'),
      JSON.stringify({ sentences: DRIFT_SENTENCES }),
    );

    const res = await request(app).get(`/api/books/${driftBookId}/state`);
    expect(res.status).toBe(200);
    expectCanonicalised(res.body);
  });

  it('analysis-cache fallback branch: same canonicalisation when edits are absent', async () => {
    /* Analysis in flight: no manuscript-edits.json on disk — the
       cache-derived sentence list feeds the same bucketing path. */
    rmSync(join(driftBookDir, '.audiobook', 'manuscript-edits.json'), { force: true });
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    await saveAnalysisCache(DRIFT_MANUSCRIPT_ID, {
      chapters: {
        71: DRIFT_SENTENCES.filter((s) => s.chapterId === 71),
        72: DRIFT_SENTENCES.filter((s) => s.chapterId === 72),
      },
    });

    const res = await request(app).get(`/api/books/${driftBookId}/state`);
    expect(res.status).toBe(200);
    expectCanonicalised(res.body);
  });
});

describe('book-state router — state slice series-membership + on-disk rename', () => {
  /* Each case in this block creates its own book on disk so the test
     observing the post-rename layout doesn't tread on the shared bookId
     used by the earlier suites. The book is removed in afterEach so a
     case can't leak its renamed folder into a sibling. */
  const RENAME_AUTHOR = 'Rename Author';
  const RENAME_INITIAL_SERIES = 'Initial Series';
  const RENAME_INITIAL_TITLE = 'Initial Title';
  let renameBookId: string;
  let renameBookDir: string;
  const RENAME_MANUSCRIPT_ID = 'm_rename_test';

  async function seedBook(
    opts: {
      author?: string;
      series?: string;
      title?: string;
      seriesPosition?: number | null;
      isStandalone?: boolean;
    } = {},
  ): Promise<void> {
    const { makeBookId } = await import('../workspace/paths.js');
    const author = opts.author ?? RENAME_AUTHOR;
    const series = opts.series ?? RENAME_INITIAL_SERIES;
    const title = opts.title ?? RENAME_INITIAL_TITLE;
    renameBookId = makeBookId(author, series, title);
    renameBookDir = join(workspaceRoot, 'books', author, series, title);
    mkdirSync(join(renameBookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(renameBookDir, 'manuscript.txt'), 'placeholder body for rename tests');
    writeFileSync(
      join(renameBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: renameBookId,
        manuscriptId: RENAME_MANUSCRIPT_ID,
        title,
        author,
        series,
        seriesPosition: opts.seriesPosition ?? 1,
        isStandalone: opts.isStandalone ?? false,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [{ id: 1, title: 'Chapter 1', slug: '01-chapter-1' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  afterEach(async () => {
    /* Walk the books root and wipe anything left behind so the next
       case starts clean — rename tests scatter folders across new
       author/series trees and we don't want stragglers to influence
       findBookByBookId or scanLibrary. */
    const booksRoot = join(workspaceRoot, 'books');
    if (existsSync(booksRoot)) {
      const { readdirSync } = await import('node:fs');
      for (const author of readdirSync(booksRoot)) {
        const dir = join(booksRoot, author);
        if (author === AUTHOR) continue; // keep the shared test author tree
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });

  it('persists seriesPosition + isStandalone updates', async () => {
    await seedBook({ seriesPosition: 1, isStandalone: false });
    const res = await request(app)
      .put(`/api/books/${renameBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { seriesPosition: 4 } });
    expect(res.status).toBe(200);
    const onDisk = JSON.parse(
      readFileSync(join(renameBookDir, '.audiobook', 'state.json'), 'utf8'),
    );
    expect(onDisk.seriesPosition).toBe(4);
    expect(onDisk.isStandalone).toBe(false);
  });

  it('toggling isStandalone=true forces Standalones folder + clears seriesPosition', async () => {
    await seedBook({ seriesPosition: 3, isStandalone: false });
    const res = await request(app)
      .put(`/api/books/${renameBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { isStandalone: true } });
    expect(res.status).toBe(200);
    const newDir = join(workspaceRoot, 'books', RENAME_AUTHOR, 'Standalones', RENAME_INITIAL_TITLE);
    expect(existsSync(newDir)).toBe(true);
    expect(existsSync(renameBookDir)).toBe(false);
    const onDisk = JSON.parse(readFileSync(join(newDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.isStandalone).toBe(true);
    expect(onDisk.seriesPosition).toBeNull();
    /* Original series label kept in state.json so flipping back doesn't lose it. */
    expect(onDisk.series).toBe(RENAME_INITIAL_SERIES);
  });

  it('renaming the title moves the on-disk folder and findBookByBookId resolves the new path', async () => {
    await seedBook();
    const res = await request(app)
      .put(`/api/books/${renameBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { title: 'Renamed Properly' } });
    expect(res.status).toBe(200);

    const newDir = join(
      workspaceRoot,
      'books',
      RENAME_AUTHOR,
      RENAME_INITIAL_SERIES,
      'Renamed Properly',
    );
    expect(existsSync(newDir)).toBe(true);
    expect(existsSync(renameBookDir)).toBe(false);

    /* bookId is unchanged — the rename preserves identity. */
    const { findBookByBookId } = await import('../workspace/scan.js');
    const located = await findBookByBookId(renameBookId);
    expect(located?.bookDir).toBe(newDir);
    expect(located?.state.bookId).toBe(renameBookId);
    expect(located?.state.title).toBe('Renamed Properly');
  });

  it('renaming author + series creates the new tree and prunes the now-empty old parents', async () => {
    await seedBook();
    const res = await request(app)
      .put(`/api/books/${renameBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { author: 'Different Author', series: 'Different Series' } });
    expect(res.status).toBe(200);

    const newDir = join(
      workspaceRoot,
      'books',
      'Different Author',
      'Different Series',
      RENAME_INITIAL_TITLE,
    );
    expect(existsSync(newDir)).toBe(true);
    /* Original author tree was emptied by the rename — cleanup should
       have removed both the empty series dir and the empty author dir. */
    expect(existsSync(join(workspaceRoot, 'books', RENAME_AUTHOR))).toBe(false);
  });

  it('rename to an existing folder returns 409 and leaves state.json at the old path', async () => {
    await seedBook();
    /* Pre-create a colliding target so the rename refuses. */
    const collidingDir = join(
      workspaceRoot,
      'books',
      RENAME_AUTHOR,
      RENAME_INITIAL_SERIES,
      'Existing Other',
    );
    mkdirSync(collidingDir, { recursive: true });

    const res = await request(app)
      .put(`/api/books/${renameBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { title: 'Existing Other' } });
    expect(res.status).toBe(409);

    /* The original folder still holds the unchanged state.json. */
    const stillThere = JSON.parse(
      readFileSync(join(renameBookDir, '.audiobook', 'state.json'), 'utf8'),
    );
    expect(stillThere.title).toBe(RENAME_INITIAL_TITLE);
  });

  it('rename refreshes the in-memory ManuscriptRecord.bookDir', async () => {
    await seedBook();
    /* Seed an in-memory record so the rename path takes the refresh
       branch. Mirrors what the analysis route would have populated. */
    const { putManuscript, getManuscript } = await import('../store/manuscripts.js');
    putManuscript({
      manuscriptId: RENAME_MANUSCRIPT_ID,
      format: 'plaintext',
      title: RENAME_INITIAL_TITLE,
      wordCount: 5,
      byteSize: 32,
      uploadedAt: new Date().toISOString(),
      sourceText: 'placeholder body for rename tests',
      chapterHints: [{ id: 1, title: 'Chapter 1', body: 'placeholder body for rename tests' }],
      bookId: renameBookId,
      bookDir: renameBookDir,
    });

    const res = await request(app)
      .put(`/api/books/${renameBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { title: 'Refreshed Record Title' } });
    expect(res.status).toBe(200);

    const newDir = join(
      workspaceRoot,
      'books',
      RENAME_AUTHOR,
      RENAME_INITIAL_SERIES,
      'Refreshed Record Title',
    );
    const rec = getManuscript(RENAME_MANUSCRIPT_ID);
    expect(rec?.bookDir).toBe(newDir);
  });
});

/* Cold-boot rehydration for the AnalysisPill across browser reload +
   server restart. The endpoint reads from .audiobook/analysis-state.json
   (written by analysis.ts at phase boundaries and on terminal events).
   See docs/features/archive/32-sticky-analysis.md "Cold-boot rehydration". */
describe('book-state router — GET /:bookId/analysis/state', () => {
  const COLD_BOOT_AUTHOR = 'ColdBoot Author';
  const COLD_BOOT_SERIES = 'Standalones';
  const COLD_BOOT_TITLE = 'Cold Boot Book';
  const COLD_BOOT_MANUSCRIPT_ID = 'm_cold_boot';
  let coldBootBookId: string;
  let coldBootBookDir: string;

  async function seedColdBootBook(): Promise<void> {
    const { makeBookId } = await import('../workspace/paths.js');
    coldBootBookId = makeBookId(COLD_BOOT_AUTHOR, COLD_BOOT_SERIES, COLD_BOOT_TITLE);
    coldBootBookDir = join(
      workspaceRoot,
      'books',
      COLD_BOOT_AUTHOR,
      COLD_BOOT_SERIES,
      COLD_BOOT_TITLE,
    );
    mkdirSync(join(coldBootBookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(coldBootBookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(coldBootBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: coldBootBookId,
        manuscriptId: COLD_BOOT_MANUSCRIPT_ID,
        title: COLD_BOOT_TITLE,
        author: COLD_BOOT_AUTHOR,
        series: COLD_BOOT_SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: false,
        chapters: [{ id: 1, title: 'Chapter 1', slug: '01-chapter-1' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  afterEach(() => {
    /* Wipe any cold-boot book the case created. The shared workspace
       root has the original test book under AUTHOR, untouched. */
    if (coldBootBookDir && existsSync(coldBootBookDir)) {
      const authorDir = join(workspaceRoot, 'books', COLD_BOOT_AUTHOR);
      rmSync(authorDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('404s when the book does not exist', async () => {
    const res = await request(app).get('/api/books/does-not-exist/analysis/state');
    expect(res.status).toBe(404);
  });

  it('404s when the book exists but no analysis-state.json is on disk', async () => {
    await seedColdBootBook();
    const res = await request(app).get(`/api/books/${coldBootBookId}/analysis/state`);
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/no analysis state/i);
  });

  it('returns the paused snapshot verbatim when written to disk', async () => {
    await seedColdBootBook();
    const { writeAnalysisState } = await import('../store/analysis-state.js');
    await writeAnalysisState(coldBootBookDir, {
      manuscriptId: COLD_BOOT_MANUSCRIPT_ID,
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.42,
      state: 'paused',
      lastTickAt: 1_700_000_000_000,
    });

    const res = await request(app).get(`/api/books/${coldBootBookId}/analysis/state`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      manuscriptId: COLD_BOOT_MANUSCRIPT_ID,
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.42,
      state: 'paused',
      lastTickAt: 1_700_000_000_000,
    });
  });

  it('returns the halted snapshot with haltCode + haltReason when written to disk', async () => {
    await seedColdBootBook();
    const { writeAnalysisState } = await import('../store/analysis-state.js');
    await writeAnalysisState(coldBootBookDir, {
      manuscriptId: COLD_BOOT_MANUSCRIPT_ID,
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.7,
      state: 'halted',
      haltCode: 'attribution_drift',
      haltReason: 'Phase 1 demoted 412 of 5234 sentences (8%) to narrator.',
      lastTickAt: 1_700_000_000_000,
    });

    const res = await request(app).get(`/api/books/${coldBootBookId}/analysis/state`);
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('halted');
    expect(res.body.haltCode).toBe('attribution_drift');
    expect(res.body.haltReason).toContain('Phase 1 demoted 412');
  });

  it('a persisted answer honours the openapi AnalysisState schema (#3787)', async () => {
    await seedColdBootBook();
    const { writeAnalysisState } = await import('../store/analysis-state.js');
    await writeAnalysisState(coldBootBookDir, {
      manuscriptId: COLD_BOOT_MANUSCRIPT_ID,
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.7,
      state: 'halted',
      engine: 'local',
      kind: 'subset',
      subsetChapterIds: [1],
      haltCode: 'attribution_drift',
      haltReason: 'demoted to narrator',
      lastTickAt: 1_700_000_000_000,
    });
    const res = await request(app).get(`/api/books/${coldBootBookId}/analysis/state`);
    expect(res.status).toBe(200);
    expectMatchesAnalysisStateSchema(res.body);
  });

  it('coerces running on disk → paused in the response when there is no live job', async () => {
    /* This is THE invariant of the cold-boot path: a server restart
       leaves the disk file at state:'running' (the last phase-boundary
       write before the crash), but the in-flight map is empty. The
       endpoint promotes it to 'paused' so the pill shows Resume
       affordance instead of pretending the analyzer is still ticking. */
    await seedColdBootBook();
    const { writeAnalysisState } = await import('../store/analysis-state.js');
    await writeAnalysisState(coldBootBookDir, {
      manuscriptId: COLD_BOOT_MANUSCRIPT_ID,
      phaseId: 0,
      phaseLabel: 'Detecting characters',
      phaseProgress: 0.6,
      state: 'running',
      lastTickAt: 1_700_000_000_000,
    });

    const res = await request(app).get(`/api/books/${coldBootBookId}/analysis/state`);
    expect(res.status).toBe(200);
    expect(res.body.state).toBe('paused');
    /* Phase + progress + manuscriptId pass through unchanged so the
       pill renders the right phase label even after the coercion. */
    expect(res.body.phaseId).toBe(0);
    expect(res.body.phaseProgress).toBe(0.6);
    expect(res.body.phaseLabel).toBe('Detecting characters');
  });

  it('404s when state.json exists but has no manuscriptId (book created via a path that never analysed)', async () => {
    /* Defence-in-depth: a partial book on disk without a manuscriptId
       can't have an analyzer job (the in-flight map is keyed on
       manuscriptId), and we shouldn't even read the disk file because
       it shouldn't exist for such a book. Endpoint returns 404. */
    await seedColdBootBook();
    /* Rewrite state.json to drop manuscriptId. */
    const statePath = join(coldBootBookDir, '.audiobook', 'state.json');
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    delete parsed.manuscriptId;
    writeFileSync(statePath, JSON.stringify(parsed));

    const res = await request(app).get(`/api/books/${coldBootBookId}/analysis/state`);
    expect(res.status).toBe(404);
  });
});

describe('book-state router — listen-progress slice (plan 47)', () => {
  /* Earlier state-slice tests rename the shared bookId's on-disk
     folder via PUT slice=state, after which the rename block's
     afterEach wipes anything outside `Test Author`. Seed a fresh
     book here so we don't depend on the shared-bookId disk state. */
  const LP_AUTHOR = 'Listen Progress Author';
  const LP_SERIES = 'Standalones';
  const LP_TITLE = 'Listen Progress Book';
  let lpBookId: string;
  let lpBookDir: string;

  beforeAll(async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    lpBookId = makeBookId(LP_AUTHOR, LP_SERIES, LP_TITLE);
    lpBookDir = join(workspaceRoot, 'books', LP_AUTHOR, LP_SERIES, LP_TITLE);
    mkdirSync(join(lpBookDir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(lpBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: lpBookId,
        manuscriptId: 'm_listen_progress',
        title: LP_TITLE,
        author: LP_AUTHOR,
        series: LP_SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [
          { id: 1, title: 'Chapter 1', slug: 'chapter-one' },
          { id: 2, title: 'Chapter 2', slug: 'chapter-two' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(join(lpBookDir, 'manuscript.txt'), 'placeholder');
  });

  it('GET returns null when no listen-progress.json has been written yet', async () => {
    const res = await request(app).get(`/api/books/${lpBookId}/listen-progress`);
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });

  it('PUT then GET round-trips chapterId + currentSec with a server-stamped updatedAt', async () => {
    const before = Date.now();
    const put = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 3, currentSec: 83.5 });
    const after = Date.now();
    expect(put.status).toBe(200);
    expect(put.body.chapterId).toBe(3);
    expect(put.body.currentSec).toBe(83.5);
    expect(typeof put.body.updatedAt).toBe('string');
    const stamped = Date.parse(put.body.updatedAt);
    expect(stamped).toBeGreaterThanOrEqual(before);
    expect(stamped).toBeLessThanOrEqual(after);

    const onDisk = join(lpBookDir, '.audiobook', 'listen-progress.json');
    expect(existsSync(onDisk)).toBe(true);
    const parsed = JSON.parse(readFileSync(onDisk, 'utf8'));
    expect(parsed).toEqual(put.body);

    const get = await request(app).get(`/api/books/${lpBookId}/listen-progress`);
    expect(get.status).toBe(200);
    expect(get.body).toEqual(put.body);
  });

  it('PUT overwrites the previous record on a fresh save', async () => {
    const put = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 4, currentSec: 12 });
    expect(put.status).toBe(200);
    expect(put.body.chapterId).toBe(4);
    expect(put.body.currentSec).toBe(12);

    const get = await request(app).get(`/api/books/${lpBookId}/listen-progress`);
    expect(get.body.chapterId).toBe(4);
    expect(get.body.currentSec).toBe(12);
  });

  it('PUT 400s when chapterId is missing', async () => {
    const res = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ currentSec: 5 });
    expect(res.status).toBe(400);
  });

  it('PUT 400s when chapterId is not a number', async () => {
    const res = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 'not-a-number', currentSec: 5 });
    expect(res.status).toBe(400);
  });

  it('PUT 400s when currentSec is negative', async () => {
    const res = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 1, currentSec: -1 });
    expect(res.status).toBe(400);
  });

  it('PUT 400s when currentSec is not a finite number', async () => {
    const res = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 1, currentSec: 'fifteen' });
    expect(res.status).toBe(400);
  });

  it('GET 404s when the book does not exist', async () => {
    const res = await request(app).get('/api/books/missing__book__id/listen-progress');
    expect(res.status).toBe(404);
  });

  it('PUT 404s when the book does not exist', async () => {
    const res = await request(app)
      .put('/api/books/missing__book__id/listen-progress')
      .set('Content-Type', 'application/json')
      .send({ chapterId: 1, currentSec: 5 });
    expect(res.status).toBe(404);
  });

  /* Plan 53 — validator accepts + persists the optional playbackRate
     and markers fields. */
  it('PUT round-trips an optional playbackRate field', async () => {
    const put = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 1, currentSec: 10, playbackRate: 1.5 });
    expect(put.status).toBe(200);
    expect(put.body.playbackRate).toBe(1.5);

    const get = await request(app).get(`/api/books/${lpBookId}/listen-progress`);
    expect(get.body.playbackRate).toBe(1.5);
  });

  it('PUT 400s when playbackRate is below 0.25 or above 4.0', async () => {
    const low = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 1, currentSec: 10, playbackRate: 0.1 });
    expect(low.status).toBe(400);

    const high = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 1, currentSec: 10, playbackRate: 10 });
    expect(high.status).toBe(400);

    const nonNumeric = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 1, currentSec: 10, playbackRate: 'fast' });
    expect(nonNumeric.status).toBe(400);
  });

  it('PUT round-trips an optional markers array', async () => {
    const markers = [
      {
        id: 'mk_1',
        chapterId: 2,
        sec: 83.5,
        label: 're-record this',
        kind: 'rerecord',
        createdAt: '2026-05-19T10:00:00.000Z',
      },
      {
        id: 'mk_2',
        chapterId: 1,
        sec: 10,
        label: '',
        kind: 'note',
        createdAt: '2026-05-19T10:01:00.000Z',
      },
    ];
    const put = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 1, currentSec: 5, markers });
    expect(put.status).toBe(200);
    expect(put.body.markers).toEqual(markers);

    const get = await request(app).get(`/api/books/${lpBookId}/listen-progress`);
    expect(get.body.markers).toEqual(markers);
  });

  it('PUT 400s when a marker carries an unknown kind', async () => {
    const res = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({
        chapterId: 1,
        currentSec: 5,
        markers: [
          {
            id: 'mk_bad',
            chapterId: 1,
            sec: 5,
            label: 'huh',
            kind: 'mystery',
            createdAt: '2026-05-19T10:00:00.000Z',
          },
        ],
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/kind/i);
  });

  it('PUT 400s when markers is not an array', async () => {
    const res = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 1, currentSec: 5, markers: { not: 'an array' } });
    expect(res.status).toBe(400);
  });

  it('PUT 400s when a marker is missing required fields', async () => {
    const res = await request(app)
      .put(`/api/books/${lpBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({
        chapterId: 1,
        currentSec: 5,
        markers: [{ id: 'mk_partial', chapterId: 1, sec: 5, label: 'x', kind: 'note' }],
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/createdAt/);
  });

  /* srv-34 (plan 188) — optional client `listenedAt` (offline-correct
     ordering) + guarded compare-and-set so a late offline push can't
     clobber a newer position made elsewhere. Each test starts clean. */
  describe('srv-34 — client listenedAt + guarded compare-and-set', () => {
    const lpFile = () => join(lpBookDir, '.audiobook', 'listen-progress.json');
    const T1 = '2026-01-01T10:00:00.000Z';
    const T2 = '2026-01-01T11:00:00.000Z';
    const T3 = '2026-01-01T12:00:00.000Z';

    beforeEach(() => {
      rmSync(lpFile(), { force: true });
    });

    it('accepts a client listenedAt and stamps it as updatedAt', async () => {
      const put = await request(app)
        .put(`/api/books/${lpBookId}/listen-progress`)
        .set('Content-Type', 'application/json')
        .send({ chapterId: 1, currentSec: 50, listenedAt: T2 });
      expect(put.status).toBe(200);
      expect(put.body.updatedAt).toBe(T2);
    });

    it('400s on a non-date listenedAt', async () => {
      const res = await request(app)
        .put(`/api/books/${lpBookId}/listen-progress`)
        .set('Content-Type', 'application/json')
        .send({ chapterId: 1, currentSec: 5, listenedAt: 'not-a-date' });
      expect(res.status).toBe(400);
    });

    it('400s on a listenedAt far in the future (clock-skew guard)', async () => {
      const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const res = await request(app)
        .put(`/api/books/${lpBookId}/listen-progress`)
        .set('Content-Type', 'application/json')
        .send({ chapterId: 1, currentSec: 5, listenedAt: future });
      expect(res.status).toBe(400);
    });

    it('rejects a stale listenedAt: keeps + returns the newer stored record', async () => {
      await request(app)
        .put(`/api/books/${lpBookId}/listen-progress`)
        .set('Content-Type', 'application/json')
        .send({ chapterId: 1, currentSec: 100, listenedAt: T2 });
      const stale = await request(app)
        .put(`/api/books/${lpBookId}/listen-progress`)
        .set('Content-Type', 'application/json')
        .send({ chapterId: 2, currentSec: 5, listenedAt: T1 });
      expect(stale.status).toBe(200);
      expect(stale.body.chapterId).toBe(1);
      expect(stale.body.currentSec).toBe(100);
      expect(stale.body.updatedAt).toBe(T2);

      const get = await request(app).get(`/api/books/${lpBookId}/listen-progress`);
      expect(get.body.chapterId).toBe(1);
      expect(get.body.updatedAt).toBe(T2);
    });

    it('accepts a newer listenedAt and overwrites', async () => {
      await request(app)
        .put(`/api/books/${lpBookId}/listen-progress`)
        .set('Content-Type', 'application/json')
        .send({ chapterId: 1, currentSec: 100, listenedAt: T2 });
      const newer = await request(app)
        .put(`/api/books/${lpBookId}/listen-progress`)
        .set('Content-Type', 'application/json')
        .send({ chapterId: 2, currentSec: 5, listenedAt: T3 });
      expect(newer.status).toBe(200);
      expect(newer.body.chapterId).toBe(2);
      expect(newer.body.updatedAt).toBe(T3);
    });

    it('without listenedAt keeps legacy behaviour: server-stamps + always writes', async () => {
      await request(app)
        .put(`/api/books/${lpBookId}/listen-progress`)
        .set('Content-Type', 'application/json')
        .send({ chapterId: 1, currentSec: 100, listenedAt: T2 });
      const before = Date.now();
      const legacy = await request(app)
        .put(`/api/books/${lpBookId}/listen-progress`)
        .set('Content-Type', 'application/json')
        .send({ chapterId: 2, currentSec: 5 });
      expect(legacy.status).toBe(200);
      expect(legacy.body.chapterId).toBe(2);
      expect(legacy.body.currentSec).toBe(5);
      expect(Date.parse(legacy.body.updatedAt)).toBeGreaterThanOrEqual(before);
    });
  });

  /* #4320 (R4-10, R5-6) — the two listening autosaves retry a PRE-ENTRY book-op
     timeout up to twice more, and a retried progress write without `listenedAt`
     is ordered by when the server received it. Only the lock's own timers are
     faked, so each 10 s acquisition budget is stepped through by hand; `Date`
     and the file I/O stay real. */
  describe('autosaves behind a long book-op span (#4320)', () => {
    const lpFile = () => join(lpBookDir, '.audiobook', 'listen-progress.json');
    const statsFile = () => join(lpBookDir, '.audiobook', 'listen-stats.json');
    const readDisk = () => JSON.parse(readFileSync(lpFile(), 'utf8'));
    const BUDGET_MS = 10_000;
    const realSetTimeout = globalThis.setTimeout;
    const pause = (ms: number) => new Promise<void>((r) => realSetTimeout(r, ms));
    let fileLock: typeof import('../workspace/file-lock.js');
    let lock: typeof import('../workspace/book-op-lock.js');
    /* Opened in afterEach, so a failed case never leaves book-op held. */
    let openGates: Array<() => void> = [];

    beforeAll(async () => {
      fileLock = await import('../workspace/file-lock.js');
      lock = await import('../workspace/book-op-lock.js');
    });

    beforeEach(() => {
      rmSync(lpFile(), { force: true });
      rmSync(statsFile(), { force: true });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      for (const open of openGates) open();
      openGates = [];
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    async function waitForWaiters(n: number): Promise<void> {
      const key = `book-op:${lpBookId}`;
      const deadline = Date.now() + 5_000;
      while (fileLock.__keyWaitersForTest(key) !== n) {
        if (Date.now() > deadline) {
          throw new Error(`expected ${n} book-op waiter(s), saw ${fileLock.__keyWaitersForTest(key)}`);
        }
        await pause(2);
      }
    }

    /** Take book-op (queueing if it is held) until `release()`. */
    function holdBookOp(): { held: () => boolean; release: () => Promise<void> } {
      let open!: () => void;
      const gate = new Promise<void>((r) => {
        open = r;
      });
      openGates.push(open);
      let held = false;
      const span = lock.withBookOp(lpBookId, async () => {
        held = true;
        await gate;
      });
      return {
        held: () => held,
        release: async () => {
          open();
          await span;
        },
      };
    }

    async function heldSpan(): Promise<ReturnType<typeof holdBookOp>> {
      const span = holdBookOp();
      while (!span.held()) await pause(2);
      return span;
    }

    /** Send a request now and report whether it has been answered. */
    function send(req: request.Test) {
      const state = { answered: false };
      const response = req.then((res) => {
        state.answered = true;
        return res;
      });
      return { state, response };
    }

    const putProgress = (body: object) =>
      send(request(app).put(`/api/books/${lpBookId}/listen-progress`).send(body));
    const putStats = () =>
      send(
        request(app)
          .put(`/api/books/${lpBookId}/listen-stats`)
          .send({ sessionId: 's1', days: [{ date: '2026-08-12', seconds: 60 }] }),
      );

    const marker = (id: string) => ({
      id,
      chapterId: 1,
      sec: 5,
      label: id,
      kind: 'note',
      createdAt: '2026-05-19T10:00:00.000Z',
    });

    it('a progress write behind a span longer than one budget retries and lands, stamped at receipt', async () => {
      const span = await heldSpan();
      const put = putProgress({ chapterId: 1, currentSec: 42 });
      await waitForWaiters(1);
      const receivedBy = Date.now();
      await pause(25);
      await vi.advanceTimersByTimeAsync(BUDGET_MS + 1);
      await waitForWaiters(1);
      expect(put.state.answered).toBe(false);
      await span.release();
      const res = await put.response;
      expect(res.status).toBe(200);
      expect(res.body.currentSec).toBe(42);
      expect(Date.parse(res.body.updatedAt)).toBeLessThanOrEqual(receivedBy);
      expect(readDisk()).toEqual(res.body);
    });

    it('a first attempt that waited is stamped at receipt too', async () => {
      const span = await heldSpan();
      const put = putProgress({ chapterId: 1, currentSec: 7 });
      await waitForWaiters(1);
      const receivedBy = Date.now();
      await pause(25);
      await span.release();
      const res = await put.response;
      expect(res.status).toBe(200);
      expect(Date.parse(res.body.updatedAt)).toBeLessThanOrEqual(receivedBy);
    });

    it('a first attempt without listenedAt still overwrites a record stamped ahead of the server clock', async () => {
      const ahead = new Date(Date.now() + 4 * 60 * 1000).toISOString();
      writeFileSync(lpFile(), JSON.stringify({ chapterId: 2, currentSec: 900, updatedAt: ahead }));
      const res = await putProgress({ chapterId: 1, currentSec: 3 }).response;
      expect(res.status).toBe(200);
      expect(res.body.currentSec).toBe(3);
      expect(readDisk().currentSec).toBe(3);
    });

    it("an older write's retry lands after a newer one and leaves the newer record, markers included", async () => {
      const first = await heldSpan();
      const older = putProgress({ chapterId: 1, currentSec: 10, markers: [marker('older')] });
      await waitForWaiters(1);
      await pause(25);
      await vi.advanceTimersByTimeAsync(BUDGET_MS / 2);
      const newer = putProgress({ chapterId: 2, currentSec: 20, markers: [marker('newer')] });
      await waitForWaiters(2);
      /* Queued behind the newer write: it keeps book-op busy after that write
         lands, so the older write's retry runs measurably later. */
      const second = holdBookOp();
      await waitForWaiters(3);
      /* The older write's first budget expires; it re-queues at the tail. The
         newer one still has half of its own. */
      await vi.advanceTimersByTimeAsync(BUDGET_MS / 2 + 1);
      await waitForWaiters(3);
      await first.release();
      const newerRes = await newer.response;
      expect(newerRes.body.currentSec).toBe(20);
      expect(older.state.answered).toBe(false);
      await pause(25);
      await second.release();
      const olderRes = await older.response;
      expect(olderRes.status).toBe(200);
      expect(olderRes.body).toEqual(newerRes.body);
      expect(readDisk()).toEqual(newerRes.body);
      expect(readDisk().markers).toEqual([marker('newer')]);
    });

    it.each([
      ['listen-progress', () => putProgress({ chapterId: 1, currentSec: 1 })],
      ['listen-stats', putStats],
    ])('%s answers lock_contention only after its third timeout', async (_name, start) => {
      await heldSpan();
      const put = start();
      for (let attempt = 1; attempt <= 3; attempt++) {
        await waitForWaiters(1);
        expect(put.state.answered).toBe(false);
        await vi.advanceTimersByTimeAsync(BUDGET_MS + 1);
      }
      const res = await put.response;
      expect(res.status).toBe(500);
      expect(res.body.error).toBe(fileLock.LOCK_CONTENTION_REQUEST_ERROR);
      expect(existsSync(lpFile())).toBe(false);
      expect(existsSync(statsFile())).toBe(false);
    });

    it('a stats write behind a span longer than one budget retries and lands', async () => {
      const span = await heldSpan();
      const put = putStats();
      await waitForWaiters(1);
      await vi.advanceTimersByTimeAsync(BUDGET_MS + 1);
      await waitForWaiters(1);
      expect(put.state.answered).toBe(false);
      await span.release();
      const res = await put.response;
      expect(res.status).toBe(200);
      expect(existsSync(statsFile())).toBe(true);
    });
  });
});

describe('book-state router — srv-35 stable chapter uuid (plan 190)', () => {
  const S_AUTHOR = 'Srv35 Author';
  const S_SERIES = 'Standalones';
  const S_TITLE = 'Srv35 Book';
  let sBookId: string;
  let sBookDir: string;

  const stateFile = () => join(sBookDir, '.audiobook', 'state.json');
  const lpFile = () => join(sBookDir, '.audiobook', 'listen-progress.json');
  const readStateDisk = (): {
    chapters: Array<{ id: number; title: string; slug: string; uuid?: string }>;
  } => JSON.parse(readFileSync(stateFile(), 'utf8'));

  function seedState(
    chapters: Array<{ id: number; title: string; slug: string; uuid?: string }>,
  ): void {
    writeFileSync(
      stateFile(),
      JSON.stringify({
        bookId: sBookId,
        manuscriptId: 'm_srv35',
        title: S_TITLE,
        author: S_AUTHOR,
        series: S_SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters,
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
  }

  beforeAll(async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    sBookId = makeBookId(S_AUTHOR, S_SERIES, S_TITLE);
    sBookDir = join(workspaceRoot, 'books', S_AUTHOR, S_SERIES, S_TITLE);
    mkdirSync(join(sBookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(sBookDir, 'manuscript.txt'), 'placeholder');
  });

  beforeEach(() => {
    seedState([
      { id: 1, title: 'Chapter 1', slug: '01-chapter-1', uuid: 'uuid-aaa' },
      { id: 2, title: 'Chapter 2', slug: '02-chapter-2', uuid: 'uuid-bbb' },
    ]);
    rmSync(lpFile(), { force: true });
  });

  it('PUT slice=state with chapters lacking uuid does NOT strip existing uuids', async () => {
    const res = await request(app)
      .put(`/api/books/${sBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({
        slice: 'state',
        patch: {
          chapters: [
            { id: 1, title: 'Renamed One', slug: '01-chapter-1' },
            { id: 2, title: 'Chapter 2', slug: '02-chapter-2' },
          ],
        },
      });
    expect(res.status).toBe(200);

    const disk = readStateDisk();
    expect(disk.chapters[0].uuid).toBe('uuid-aaa'); // preserved by id
    expect(disk.chapters[1].uuid).toBe('uuid-bbb');
    expect(disk.chapters[0].title).toBe('Renamed One'); // edit still applied
  });

  it('keeps relabelJid through a PUT that sends chapters, and through updateStateAtDir (#4324)', async () => {
    const seeded = JSON.parse(readFileSync(stateFile(), 'utf8'));
    writeFileSync(stateFile(), JSON.stringify({ ...seeded, relabelJid: 'qrstuvwxyz234567' }));
    const relabelJid = () => (JSON.parse(readFileSync(stateFile(), 'utf8')) as BookStateJson).relabelJid;

    const res = await request(app)
      .put(`/api/books/${sBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({
        slice: 'state',
        patch: {
          chapters: [
            { id: 1, title: 'Renamed One', slug: '01-chapter-1' },
            { id: 2, title: 'Chapter 2', slug: '02-chapter-2' },
          ],
        },
      });
    expect(res.status).toBe(200);
    expect(readStateDisk().chapters[0].title).toBe('Renamed One');
    expect(relabelJid()).toBe('qrstuvwxyz234567');

    const { updateStateAtDir } = await import('../workspace/book-state-update.js');
    await expect(updateStateAtDir(sBookDir, (state) => ({ ...state, notes: 'touched' }))).resolves.toBe(true);
    expect(relabelJid()).toBe('qrstuvwxyz234567');
  });

  it('PUT slice=state mints a uuid for a genuinely-new chapter', async () => {
    await request(app)
      .put(`/api/books/${sBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({
        slice: 'state',
        patch: {
          chapters: [
            { id: 1, title: 'Chapter 1', slug: '01-chapter-1' },
            { id: 2, title: 'Chapter 2', slug: '02-chapter-2' },
            { id: 3, title: 'New Chapter', slug: '03-new-chapter' },
          ],
        },
      });
    const disk = readStateDisk();
    expect(disk.chapters[0].uuid).toBe('uuid-aaa');
    expect(disk.chapters[2].uuid).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it('listen-progress PUT derives chapterUuid from the current chapterId', async () => {
    const put = await request(app)
      .put(`/api/books/${sBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 1, currentSec: 10 });
    expect(put.status).toBe(200);
    expect(put.body.chapterUuid).toBe('uuid-aaa');
    const onDisk = JSON.parse(readFileSync(lpFile(), 'utf8'));
    expect(onDisk.chapterUuid).toBe('uuid-aaa');
  });

  it('listen-progress GET resolves chapterUuid to the CURRENT chapterId after a restructure', async () => {
    // Listened to chapter 1 (uuid-aaa).
    await request(app)
      .put(`/api/books/${sBookId}/listen-progress`)
      .set('Content-Type', 'application/json')
      .send({ chapterId: 1, currentSec: 10 });

    // A restructure reorders the book: the chapter with uuid-aaa is now id 2.
    seedState([
      { id: 1, title: 'Chapter 2', slug: '01-chapter-2', uuid: 'uuid-bbb' },
      { id: 2, title: 'Chapter 1', slug: '02-chapter-1', uuid: 'uuid-aaa' },
    ]);

    const get = await request(app).get(`/api/books/${sBookId}/listen-progress`);
    expect(get.status).toBe(200);
    expect(get.body.chapterId).toBe(2); // resolved from uuid-aaa → now id 2
    expect(get.body.chapterUuid).toBe('uuid-aaa');
    expect(get.body.currentSec).toBe(10);
  });

  it('listen-progress GET falls back to the stored chapterId for a legacy record (no chapterUuid)', async () => {
    writeFileSync(
      lpFile(),
      JSON.stringify({ chapterId: 1, currentSec: 7, updatedAt: '2026-01-01T00:00:00.000Z' }),
    );
    const get = await request(app).get(`/api/books/${sBookId}/listen-progress`);
    expect(get.status).toBe(200);
    expect(get.body.chapterId).toBe(1);
    expect(get.body.chapterUuid).toBeUndefined();
  });
});

describe('book-state router — GET defaults narratorCredit to Castwright', () => {
  /* TDD for Task 2: the GET handler must return DEFAULT_NARRATOR_CREDIT
     ('Castwright') when the stored narratorCredit is null/empty/absent,
     and must return the explicit value unchanged when set.

     Uses the shared `bookId` + `app` from `beforeAll` at the top of this
     file. The state-slice PUT tests above may have renamed the bookDir;
     we re-seed it here so each case starts from a known state. */

  function resetState(extra: Record<string, unknown> = {}) {
    /* Ensure the directory exists (may have been renamed by prior tests). */
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId,
        manuscriptId: 'm_test',
        title: 'Renamed Title',
        author: 'Different Author',
        series: 'Renamed Series',
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [{ id: 1, title: 'Chapter 1', slug: 'chapter-one' }],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...extra,
      }),
    );
  }

  beforeEach(() => {
    /* Reset state.json to a baseline without narratorCredit for each case. */
    resetState(/* narratorCredit absent */);
  });

  it('returns narratorCredit: "Castwright" when stored value is absent', async () => {
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.state.narratorCredit).toBe('Castwright');
  });

  it('returns narratorCredit: "Castwright" when stored value is null', async () => {
    resetState({ narratorCredit: null });
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.state.narratorCredit).toBe('Castwright');
  });

  it('returns narratorCredit: "Castwright" when stored value is empty string', async () => {
    resetState({ narratorCredit: '' });
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.state.narratorCredit).toBe('Castwright');
  });

  it('returns narratorCredit: "Castwright" when stored value is whitespace-only', async () => {
    resetState({ narratorCredit: '   ' });
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.state.narratorCredit).toBe('Castwright');
  });

  it('returns the explicit credit unchanged when stored value is a real name', async () => {
    resetState({ narratorCredit: 'Jane Narrator' });
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.state.narratorCredit).toBe('Jane Narrator');
  });
});

describe('PUT /:bookId/listen-stats', () => {
  it('writes a session slot, idempotent + monotonic (max)', async () => {
    let res = await request(app).put(`/api/books/${bookId}/listen-stats`)
      .send({ sessionId: 's1', days: [{ date: '2026-06-13', seconds: 120 }] });
    expect(res.status).toBe(200);
    res = await request(app).put(`/api/books/${bookId}/listen-stats`)
      .send({ sessionId: 's1', days: [{ date: '2026-06-13', seconds: 30 }] }); // stale, lower
    expect(res.status).toBe(200);
    const day = res.body.perDay.find((d: any) => d.date === '2026-06-13');
    expect(day.sessions.find((s: any) => s.sessionId === 's1').seconds).toBe(120);
  });
  it('sums distinct sessions on the same day', async () => {
    await request(app).put(`/api/books/${bookId}/listen-stats`).send({ sessionId: 'a', days: [{ date: '2026-06-12', seconds: 100 }] });
    const res = await request(app).put(`/api/books/${bookId}/listen-stats`).send({ sessionId: 'b', days: [{ date: '2026-06-12', seconds: 50 }] });
    const day = res.body.perDay.find((d: any) => d.date === '2026-06-12');
    expect(day.sessions).toHaveLength(2);
  });
  it('400s on a bad body', async () => {
    const res = await request(app).put(`/api/books/${bookId}/listen-stats`).send({ sessionId: '', days: [] });
    expect(res.status).toBe(400);
  });
  it('404s on an unknown book', async () => {
    const res = await request(app).put(`/api/books/does-not-exist/listen-stats`).send({ sessionId: 's', days: [] });
    expect(res.status).toBe(404);
  });
});

describe('book-state router — shelf-status (fs-15 shelf controls)', () => {
  const SS_AUTHOR = 'Shelf Status Author';
  const SS_SERIES = 'Standalones';
  const SS_TITLE = 'Shelf Status Book';
  let ssBookId: string;
  let ssBookDir: string;
  const lpFile = () => join(ssBookDir, '.audiobook', 'listen-progress.json');
  const readLp = () => JSON.parse(readFileSync(lpFile(), 'utf8'));

  beforeAll(async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    ssBookId = makeBookId(SS_AUTHOR, SS_SERIES, SS_TITLE);
    ssBookDir = join(workspaceRoot, 'books', SS_AUTHOR, SS_SERIES, SS_TITLE);
    mkdirSync(join(ssBookDir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(ssBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: ssBookId,
        manuscriptId: 'm_shelf_status',
        title: SS_TITLE,
        author: SS_AUTHOR,
        series: SS_SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [
          { id: 1, title: 'Chapter 1', slug: 'chapter-one' },
          { id: 2, title: 'Chapter 2', slug: 'chapter-two' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(join(ssBookDir, 'manuscript.txt'), 'placeholder');
  });

  beforeEach(() => {
    // Reset to a known mid-listen bookmark before each case.
    writeFileSync(
      lpFile(),
      JSON.stringify({ chapterId: 1, currentSec: 120, updatedAt: '2026-06-14T00:00:00.000Z' }),
    );
  });

  it('POST finished:true stamps finished + finishedAt on disk', async () => {
    const res = await request(app)
      .post(`/api/books/${ssBookId}/shelf-status`)
      .set('Content-Type', 'application/json')
      .send({ finished: true });
    expect(res.status).toBe(200);
    expect(res.body.finished).toBe(true);
    expect(typeof res.body.finishedAt).toBe('string');
    const onDisk = readLp();
    expect(onDisk.finished).toBe(true);
    expect(onDisk.chapterId).toBe(1); // position preserved
  });

  it('POST hidden:true stamps hidden + dismissedAt on disk', async () => {
    const res = await request(app)
      .post(`/api/books/${ssBookId}/shelf-status`)
      .send({ hidden: true });
    expect(res.status).toBe(200);
    expect(res.body.hidden).toBe(true);
    expect(typeof res.body.dismissedAt).toBe('string');
    expect(readLp().hidden).toBe(true);
  });

  it('POST finished:false clears the flag', async () => {
    await request(app).post(`/api/books/${ssBookId}/shelf-status`).send({ finished: true });
    const res = await request(app).post(`/api/books/${ssBookId}/shelf-status`).send({ finished: false });
    expect(res.status).toBe(200);
    expect(res.body.finished).toBeFalsy();
    expect(readLp().finished).toBeFalsy();
  });

  it('is idempotent (POST finished:true twice stays finished)', async () => {
    await request(app).post(`/api/books/${ssBookId}/shelf-status`).send({ finished: true });
    const res = await request(app).post(`/api/books/${ssBookId}/shelf-status`).send({ finished: true });
    expect(res.status).toBe(200);
    expect(res.body.finished).toBe(true);
  });

  it('400s when neither finished nor hidden is a boolean', async () => {
    const res = await request(app).post(`/api/books/${ssBookId}/shelf-status`).send({ foo: 'bar' });
    expect(res.status).toBe(400);
  });

  it('404s on an unknown book', async () => {
    const res = await request(app).post(`/api/books/does-not-exist/shelf-status`).send({ finished: true });
    expect(res.status).toBe(404);
  });

  it('works when no listen-progress.json exists yet (marks finished from cold)', async () => {
    rmSync(lpFile(), { force: true });
    const res = await request(app).post(`/api/books/${ssBookId}/shelf-status`).send({ finished: true });
    expect(res.status).toBe(200);
    expect(res.body.finished).toBe(true);
    expect(readLp().finished).toBe(true);
  });

  describe('PUT /listen-progress merge', () => {
    it('preserves finished across a subsequent progress save', async () => {
      await request(app).post(`/api/books/${ssBookId}/shelf-status`).send({ finished: true });
      const put = await request(app)
        .put(`/api/books/${ssBookId}/listen-progress`)
        .send({ chapterId: 2, currentSec: 45 });
      expect(put.status).toBe(200);
      expect(put.body.chapterId).toBe(2);
      expect(put.body.finished).toBe(true); // sticky
      expect(readLp().finished).toBe(true);
    });

    it('clears hidden on a subsequent progress save (resuming un-hides)', async () => {
      await request(app).post(`/api/books/${ssBookId}/shelf-status`).send({ hidden: true });
      const put = await request(app)
        .put(`/api/books/${ssBookId}/listen-progress`)
        .send({ chapterId: 1, currentSec: 200 });
      expect(put.status).toBe(200);
      expect(put.body.hidden).toBeFalsy();
      expect(readLp().hidden).toBeFalsy();
    });
  });
});

// Task 7 (fs-65 Phase 3) — per-book prosodyAnnotated watermark
describe('book-state router — prosodyAnnotated watermark (fs-65)', () => {
  it('GET returns state.prosodyAnnotated as undefined for a legacy book without the field', async () => {
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    expect(res.body.state.prosodyAnnotated).toBeUndefined();
  });

  it('PUT slice=state round-trips prosodyAnnotated=true and persists it to disk', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { prosodyAnnotated: true } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.prosodyAnnotated).toBe(true);
  });

  it('PUT slice=state round-trips prosodyAnnotated=false (explicit reset)', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { prosodyAnnotated: false } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.prosodyAnnotated).toBe(false);
  });

  it('PUT slice=state preserves prosodyAnnotated when patch omits the field', async () => {
    /* Seed to true, then omit from patch — should remain true. */
    await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { prosodyAnnotated: true } });
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { narratorCredit: 'Annotator' } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.prosodyAnnotated).toBe(true);
  });
});

// fs-65 Phase 3 — per-book prosodyEnabled flag persistence (renamed from fs-57 liveInstruct)
describe('book-state router — prosodyEnabled flag (fs-65 Phase-3)', () => {
  it('GET returns state.prosodyEnabled as undefined (absent) for a legacy book without the field', async () => {
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    // Absent ⇒ undefined; eager-default means the gate treats it as ON
    expect(res.body.state.prosodyEnabled).toBeUndefined();
  });

  it('PUT slice=state round-trips prosodyEnabled=true and persists it to disk', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { prosodyEnabled: true } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.prosodyEnabled).toBe(true);
  });

  it('PUT slice=state round-trips prosodyEnabled=false (explicit opt-out)', async () => {
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { prosodyEnabled: false } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.prosodyEnabled).toBe(false);
  });

  it('PUT slice=state preserves prosodyEnabled when patch omits the field', async () => {
    /* Seed to true, then omit from patch — should remain true. */
    await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { prosodyEnabled: true } });
    const put = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { narratorCredit: 'Witness' } });
    expect(put.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(bookDir, '.audiobook', 'state.json'), 'utf8'));
    expect(onDisk.prosodyEnabled).toBe(true);
  });
});

/* #2006 Task 9 — clonedElsewhereInSeries: computed fresh on GET (batched
   series scan, excluding the caller's own book), stripped explicitly on the
   PUT write path so a client echoing back a just-fetched character (the
   autosave path does this) can never freeze it into cast.json. Own dedicated
   fixture (writeSeriesBookOnDisk below), same reasoning as the plan's other
   two-book-series describes (Tasks 2/4/8 in voices.test.ts): this file's
   shared AUTHOR/SERIES/TITLE book (top-level beforeAll) is a single
   standalone book and can't exercise a series-sibling clone. */
describe('book-state router — clonedElsewhereInSeries (#2006 Task 9)', () => {
  const CES_AUTHOR = 'Imre Balthazar';
  const CES_SERIES = 'The Glass Armada';

  function writeSeriesBookOnDisk(
    title: string,
    id: string,
    characters: Array<Record<string, unknown>>,
  ): string {
    const dir = join(workspaceRoot, 'books', CES_AUTHOR, CES_SERIES, title);
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(dir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: id,
        manuscriptId: `m_${id}`,
        title,
        author: CES_AUTHOR,
        series: CES_SERIES,
        seriesPosition: null,
        isStandalone: false,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
    writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters }));
    return dir;
  }

  it('GET marks a character true when a linked character on a DIFFERENT confirmed-cast series book is cloned, false when not', async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    const bookOneId = makeBookId(CES_AUTHOR, CES_SERIES, 'Departure');
    const bookTwoId = makeBookId(CES_AUTHOR, CES_SERIES, 'Arrival');
    writeSeriesBookOnDisk('Departure', bookOneId, [
      { id: 'shared', name: 'Shared', voiceId: 'ces-shared-voice-id' },
      { id: 'lone', name: 'Lone', voiceId: 'ces-lone-voice-id' },
    ]);
    writeSeriesBookOnDisk('Arrival', bookTwoId, [
      {
        id: 'shared', name: 'Shared', voiceId: 'ces-shared-voice-id',
        overrideTtsVoices: { coqui: { name: 'clone-x', provenance: 'cloned' } },
      },
    ]);

    const resOne = await request(app).get(`/api/books/${bookOneId}/state`);
    expect(resOne.status).toBe(200);
    const sharedOnBookOne = resOne.body.cast.characters.find((c: { id: string }) => c.id === 'shared');
    const loneOnBookOne = resOne.body.cast.characters.find((c: { id: string }) => c.id === 'lone');
    expect(sharedOnBookOne.clonedElsewhereInSeries).toBe(true);
    expect(loneOnBookOne.clonedElsewhereInSeries).toBe(false);

    // The clone's own book excludes itself — cloned only on its own copy reads false.
    const resTwo = await request(app).get(`/api/books/${bookTwoId}/state`);
    expect(resTwo.status).toBe(200);
    const sharedOnBookTwo = resTwo.body.cast.characters.find((c: { id: string }) => c.id === 'shared');
    expect(sharedOnBookTwo.clonedElsewhereInSeries).toBe(false);
  });

  it('#2718 review round 1 — a corrupt SIBLING cast.json does not 500 this book\'s own GET', async () => {
    /* findClonedVoiceIdsAmongMatches walks every OTHER linked book's own
       cast.json too. Before the fix, a JSON.parse failure on a sibling
       propagated straight through this advisory-only scan and 500'd the
       whole request for an otherwise perfectly healthy book. */
    const { makeBookId } = await import('../workspace/paths.js');
    const healthyId = makeBookId(CES_AUTHOR, CES_SERIES, 'Healthy Book');
    const corruptId = makeBookId(CES_AUTHOR, CES_SERIES, 'Corrupt Sibling');
    writeSeriesBookOnDisk('Healthy Book', healthyId, [
      { id: 'shared', name: 'Shared', voiceId: 'ces-corrupt-shared-voice-id' },
    ]);
    const corruptDir = writeSeriesBookOnDisk('Corrupt Sibling', corruptId, [
      { id: 'shared', name: 'Shared', voiceId: 'ces-corrupt-shared-voice-id' },
    ]);
    writeFileSync(join(corruptDir, '.audiobook', 'cast.json'), '{not valid json');

    const res = await request(app).get(`/api/books/${healthyId}/state`);
    expect(res.status).toBe(200);
    const shared = res.body.cast.characters.find((c: { id: string }) => c.id === 'shared');
    // Fails open: the corrupt sibling can't be scanned, so this reads false
    // rather than blocking the response.
    expect(shared.clonedElsewhereInSeries).toBe(false);
  });

  it('PUT slice=cast strips clonedElsewhereInSeries so it never freezes into cast.json', async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    const stripBookId = makeBookId(CES_AUTHOR, CES_SERIES, 'Strip Test Book');
    const stripBookDir = writeSeriesBookOnDisk('Strip Test Book', stripBookId, [
      { id: 'echoed', name: 'Echoed', voiceId: 'ces-echoed-voice-id' },
    ]);

    const put = await request(app)
      .put(`/api/books/${stripBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({
        slice: 'cast',
        patch: {
          characters: [
            { id: 'echoed', name: 'Echoed', voiceId: 'ces-echoed-voice-id', clonedElsewhereInSeries: true },
          ],
        },
      });
    expect(put.status).toBe(200);

    const onDisk = JSON.parse(readFileSync(join(stripBookDir, '.audiobook', 'cast.json'), 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    expect(onDisk.characters[0].clonedElsewhereInSeries).toBeUndefined();
    expect('clonedElsewhereInSeries' in onDisk.characters[0]).toBe(false);
  });
});

describe('book-state router — analysis.failedChapterErrors phase (plan 287 T1)', () => {
  it('GET book-state returns phase on failedChapterErrors', async () => {
    const { saveAnalysisCache, clearAnalysisCache } = await import('../store/analysis-cache.js');
    /* Seeded UNTAGGED (a pre-287 cache): the load-time normaliser must tag it. */
    await saveAnalysisCache('m_test', {
      chapters: {},
      chapterCast: { 1: [] },
      failedChapterIds: [1],
      failedChapterErrors: { '1': { code: 'analyzer-timeout', message: 'm', remediation: 'r' } },
    });
    try {
      const res = await request(app).get(`/api/books/${bookId}/state`);
      expect(res.status).toBe(200);
      expect(res.body.analysis.failedChapterErrors['1'].phase).toBe('cast');
    } finally {
      await clearAnalysisCache('m_test');
    }
  });
});

describe('book-state router — analysis completeness fields (plan 287 T6)', () => {
  const statePath = () => join(bookDir, '.audiobook', 'state.json');
  let originalState: string;
  beforeEach(() => {
    originalState = readFileSync(statePath(), 'utf8');
  });
  afterEach(async () => {
    writeFileSync(statePath(), originalState);
    const { clearAnalysisCache } = await import('../store/analysis-cache.js');
    await clearAnalysisCache('m_test');
  });

  /** Two chapters; `castConfirmed` as given. */
  function seedState(castConfirmed: boolean): void {
    const s = JSON.parse(originalState);
    writeFileSync(
      statePath(),
      JSON.stringify({
        ...s,
        castConfirmed,
        chapters: [
          { id: 1, title: 'Chapter 1', slug: 'chapter-one' },
          { id: 2, title: 'Chapter 2', slug: 'chapter-two' },
        ],
      }),
    );
  }
  const take = (id: number) => [{ id: id * 100 + 1, chapterId: id, characterId: 'narrator', confidence: 0.9, text: 'x' }];
  const stage1 = {
    characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' }],
    chapters: [
      { id: 1, title: 'Chapter 1' },
      { id: 2, title: 'Chapter 2' },
    ],
  };
  async function get(cache: Record<string, unknown>) {
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    await saveAnalysisCache('m_test', cache as never);
    const res = await request(app).get(`/api/books/${bookId}/state`);
    expect(res.status).toBe(200);
    return res.body.analysis as {
      stage1Ready: boolean;
      resumeRequired: boolean;
      unattributedChapterIds: number[];
      noTextChapterIds: number[];
      failedChapterErrors: Record<string, unknown>;
    };
  }

  it('GET book-state: noTextChapterIds lists a no-text chapter only (#3507)', async () => {
    const s = JSON.parse(originalState);
    writeFileSync(
      statePath(),
      JSON.stringify({
        ...s,
        castConfirmed: true,
        chapters: [
          { id: 1, title: 'Chapter 1', slug: 'chapter-one' },
          { id: 2, title: 'Chapter 2', slug: 'chapter-two' },
          { id: 3, title: 'Chapter 3', slug: 'chapter-three', excluded: true },
          { id: 4, title: 'Chapter 4', slug: 'chapter-four' },
        ],
      }),
    );
    /* 1 has a worded take, 2 has no text, 3 has no text but is excluded, 4 is a
       `[]` take with a failure record. */
    const a = await get({
      stage1,
      chapters: { 1: take(1), 2: [], 3: [], 4: [] },
      failedChapterIds: [4],
      failedChapterErrors: { '4': { code: 'attribution-incomplete', message: 'm', remediation: 'r', phase: 'attribution' } },
    });
    expect(a.noTextChapterIds).toEqual([2]);
  });

  it('GET book-state: a chapter the user emptied is no-text, not an analysis gap (#5319)', async () => {
    seedState(true);
    const editsFile = join(bookDir, '.audiobook', 'manuscript-edits.json');
    writeFileSync(editsFile, JSON.stringify({ sentences: take(1), emptiedChapterIds: [2] }));
    try {
      /* Chapter 2 has no cache key (the emptying drops it) and no edit sentence. */
      const a = await get({ stage1, chapters: { 1: take(1) }, takesPersisted: true });
      expect(a.unattributedChapterIds).toEqual([]);
      expect(a.noTextChapterIds).toEqual([2]);
    } finally {
      rmSync(editsFile, { force: true });
    }
  });

  it('GET book-state: before Confirm a chapter the user emptied is still an analysis gap (#5319)', async () => {
    seedState(false);
    const editsFile = join(bookDir, '.audiobook', 'manuscript-edits.json');
    writeFileSync(editsFile, JSON.stringify({ sentences: take(1), emptiedChapterIds: [2] }));
    try {
      const a = await get({ stage1, chapters: { 1: take(1) }, takesPersisted: true });
      expect(a.unattributedChapterIds).toEqual([2]);
      expect(a.noTextChapterIds).toEqual([]);
      expect(a.resumeRequired).toBe(true);
    } finally {
      rmSync(editsFile, { force: true });
    }
  });

  it('GET book-state: stage1Ready, resumeRequired, unattributedChapterIds — no stage1', async () => {
    seedState(false);
    const a = await get({ chapters: { 1: take(1) }, chapterCast: { 1: stage1.characters } });
    expect(a).toMatchObject({ stage1Ready: false, resumeRequired: false, unattributedChapterIds: [2] });
  });

  it('GET book-state: stage1Ready, resumeRequired, unattributedChapterIds — a pending chapter', async () => {
    seedState(false);
    const a = await get({ stage1, chapters: { 1: take(1), 2: take(2) }, pendingAttributionChapterIds: [2] });
    expect(a).toMatchObject({ stage1Ready: true, resumeRequired: true, unattributedChapterIds: [2] });
  });

  it('GET book-state: stage1Ready, resumeRequired, unattributedChapterIds — complete', async () => {
    seedState(false);
    const a = await get({ stage1, chapters: { 1: take(1), 2: take(2) }, takesPersisted: true });
    expect(a).toMatchObject({ stage1Ready: true, resumeRequired: false, unattributedChapterIds: [] });
  });

  it('GET book-state: stage1Ready, resumeRequired, unattributedChapterIds — reached Confirm → resumeRequired false', async () => {
    seedState(false);
    const a = await get({ stage1, chapters: { 1: take(1) }, takesPersisted: false, confirmReached: true });
    expect(a).toMatchObject({ stage1Ready: true, resumeRequired: false, unattributedChapterIds: [2] });
    seedState(true);
    const b = await get({ stage1, chapters: { 1: take(1) }, takesPersisted: false });
    expect(b).toMatchObject({ stage1Ready: true, resumeRequired: false, unattributedChapterIds: [2] });
  });

  it('decision F: an interrupted Re-analyse on a castConfirmed book (S11) leaves the library status unchanged and lists the chapter in unattributedChapterIds or failedChapterErrors', async () => {
    seedState(true);
    const a = await get({
      stage1,
      chapters: { 1: take(1), 2: take(2) },
      takesPersisted: false,
      confirmReached: true,
      failedChapterIds: [2],
      failedChapterErrors: { '2': { code: 'analyzer-timeout', message: 'm', remediation: 'r', phase: 'attribution' } },
    });
    expect(a.resumeRequired).toBe(false);
    expect(a.unattributedChapterIds.includes(2) || Object.hasOwn(a.failedChapterErrors, '2')).toBe(true);
    /* The library side of decision F (never demoted) is pinned in scan.test.ts's
       'decision F' block. */
  });

  describe('edits count as attributed on a confirmed book (spec §3.4, PR #3505 gate pass 1)', () => {
    const editsPath = () => join(bookDir, '.audiobook', 'manuscript-edits.json');
    let originalEdits: string | null;
    beforeEach(() => {
      originalEdits = existsSync(editsPath()) ? readFileSync(editsPath(), 'utf8') : null;
    });
    afterEach(() => {
      if (originalEdits === null) rmSync(editsPath(), { force: true });
      else writeFileSync(editsPath(), originalEdits);
    });
    const writeEdits = (chapterIds: number[]) =>
      writeFileSync(editsPath(), JSON.stringify({ sentences: chapterIds.flatMap((id) => take(id)) }));
    /** No cache file on disk (a sample / handoff-less book): loads as `{ chapters: {} }`. */
    async function getNoCache() {
      const res = await request(app).get(`/api/books/${bookId}/state`);
      expect(res.status).toBe(200);
      return res.body.analysis as { resumeRequired: boolean; unattributedChapterIds: number[] };
    }

    it('a confirmed book with no cache and edits for every active chapter lists no gaps', async () => {
      seedState(true);
      writeEdits([1, 2]);
      const a = await getNoCache();
      expect(a.unattributedChapterIds).toEqual([]);
      expect(a.resumeRequired).toBe(false);
    });

    it('a confirmed book with no cache still lists an active chapter absent from edits', async () => {
      seedState(true);
      writeEdits([1]);
      const a = await getNoCache();
      expect(a.unattributedChapterIds).toEqual([2]);
    });

    it('a confirmed book keeps the gap for a chapter in failedChapterErrors even with edits', async () => {
      seedState(true);
      writeEdits([1, 2]);
      const a = await get({
        stage1,
        chapters: { 1: take(1) },
        confirmReached: true,
        failedChapterIds: [2],
        failedChapterErrors: { '2': { code: 'analyzer-timeout', message: 'm', remediation: 'r', phase: 'attribution' } },
      });
      expect(a.unattributedChapterIds).toEqual([2]);
    });

    it('an unconfirmed book with no cache is unchanged: every active chapter is listed', async () => {
      seedState(false);
      writeEdits([1, 2]);
      const a = await getNoCache();
      expect(a.unattributedChapterIds).toEqual([1, 2]);
    });
  });
});

describe('book-state router — PUT /state cast is read-only while an analysis runs (#4031 Task 10)', () => {
  const castPath = () => join(bookDir, '.audiobook', 'cast.json');
  const statePath = () => join(bookDir, '.audiobook', 'state.json');
  let originalCast: string | null;
  let originalState: string;
  beforeEach(() => {
    originalCast = existsSync(castPath()) ? readFileSync(castPath(), 'utf8') : null;
    originalState = readFileSync(statePath(), 'utf8');
    writeFileSync(castPath(), JSON.stringify({ characters: [{ id: 'wren', name: 'Wren' }] }));
  });
  afterEach(() => {
    if (originalCast === null) rmSync(castPath(), { force: true });
    else writeFileSync(castPath(), originalCast);
    writeFileSync(statePath(), originalState);
  });

  const patch = { characters: [{ id: 'wren', name: 'Wren (edited)' }] };

  /** Register an analysis job the real way (`runBookJob`), never `__addBookJobToken`. */
  async function holdAnalysis(): Promise<{ finish: () => Promise<void> }> {
    const { runBookJob } = await import('../workspace/book-jobs.js');
    const bookOp = await import('../workspace/book-op-lock.js');
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const reg = await runBookJob(bookId, 'analysis', () => gate);
    if (reg === bookOp.BOOK_GONE) throw new Error('test setup: book not found');
    return {
      finish: async () => {
        open();
        await reg.done;
      },
    };
  }

  it('PUT /state cast answers 409 book_busy while an analysis job is registered, writing nothing', async () => {
    const { bookJobKinds } = await import('../workspace/book-op-lock.js');
    const castBefore = readFileSync(castPath(), 'utf8');
    const stateBefore = readFileSync(statePath(), 'utf8');
    const job = await holdAnalysis();
    try {
      const res = await request(app).put(`/api/books/${bookId}/state`).send({ slice: 'cast', patch });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('book_busy');
      expect(res.body.error).toMatch(/analysing/);
      expect(res.text).not.toContain(workspaceRoot);
      expect(readFileSync(castPath(), 'utf8')).toBe(castBefore);
      expect(readFileSync(statePath(), 'utf8')).toBe(stateBefore);
      expect(bookJobKinds(bookId)).toEqual(['analysis']);
    } finally {
      await job.finish();
    }
  });

  it("PUT /state cast behaves as today once the job's token is released", async () => {
    const job = await holdAnalysis();
    await job.finish();
    const res = await request(app).put(`/api/books/${bookId}/state`).send({ slice: 'cast', patch });
    expect(res.status).toBe(200);
    const onDisk = JSON.parse(readFileSync(castPath(), 'utf8')) as { characters: Array<{ name: string }> };
    expect(onDisk.characters[0].name).toBe('Wren (edited)');
  });
});
