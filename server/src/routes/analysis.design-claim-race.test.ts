/* #5154 (owner decision 2026-12-04: claim before awaiting) -- an analysis START takes the book's
   analysing claim in the same synchronous block as the design_in_progress check, so a "Design full
   cast" start landing while the route is still awaiting is refused, and every exit that starts no job
   releases the claim. Harness copied from analysis.design-busy.test.ts; the bulk design route and its
   sidecar fetch seam follow book-op.design-jobs.test.ts.

   Deterministic: `resolvePreflightDigests`, awaited between the early check and the job's own mark in
   both start routes, is held on a one-shot gate. No sleeps. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import type { Analyzer, AnalyzerSelection } from '../analyzer/index.js';
import type { Stage1ChapterOutput, Stage2ChapterOutput } from '../handoff/schemas.js';

interface HeldGate {
  reached: () => void;
  release: Promise<void>;
}

vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'cuda'),
  unloadResidentOllama: vi.fn(async () => {}),
}));
vi.mock('../gpu/analyzer-device-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gpu/analyzer-device-state.js')>()),
  setLastKnownAnalyzerDevice: vi.fn(),
}));
vi.mock('../analyzer/preflight.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/preflight.js')>();
  return {
    ...actual,
    resolvePreflightDigests: async (...args: Parameters<typeof actual.resolvePreflightDigests>) => {
      const g = globalThis as Record<string, unknown>;
      const held = g.__design_claim_race_gate as HeldGate | undefined;
      if (held) {
        delete g.__design_claim_race_gate; // one-shot
        held.reached();
        await held.release;
      }
      return actual.resolvePreflightDigests(...args);
    },
  };
});
/* One-shot park inside a join's own `getOrHydrateManuscript` (the join branch skips the start's
   early hydrate, so this is its first await past the early block). */
vi.mock('../store/manuscripts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/manuscripts.js')>();
  return {
    ...actual,
    getOrHydrateManuscript: async (...args: Parameters<typeof actual.getOrHydrateManuscript>) => {
      const g = globalThis as Record<string, unknown>;
      const held = g.__design_claim_race_join_gate as HeldGate | undefined;
      if (held) {
        delete g.__design_claim_race_join_gate; // one-shot
        held.reached();
        await held.release;
      }
      return actual.getOrHydrateManuscript(...args);
    },
  };
});
vi.mock('../analyzer/select-analyzer.js', async () => {
  const actual = await vi.importActual<typeof import('../analyzer/select-analyzer.js')>(
    '../analyzer/select-analyzer.js',
  );
  return {
    ...actual,
    selectAnalyzerForPhase: () => {
      const g = globalThis as Record<string, unknown>;
      if (g.__design_claim_race_selection_error) throw new Error('selection exploded');
      return g.__design_claim_race_selection;
    },
    isPerPhaseModelSelectionActive: () => false,
  };
});
/* The bulk design route's sidecar seam: were the design wrongly allowed to start, it must still end. */
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  const { writesStagedPt } = await import('../test-utils/staged-sidecar-fetch.js');
  return {
    ...actual,
    fetch: writesStagedPt((...args: unknown[]) => (globalThis.fetch as unknown as (...a: unknown[]) => unknown)(...args)),
  };
});
vi.mock('../analyzer/voice-style.js', () => ({
  generateVoiceStylePersona: vi.fn(async () => 'a bright, quick-witted voice'),
  personaSharesGpu: vi.fn().mockReturnValue(false),
  resolvePersonaSelection: () => ({ engine: 'gemini', model: 'test-model' }),
}));
vi.mock('../tts/persona-gpu-plan.js', () => ({
  preparePersonaBatch: vi.fn().mockResolvedValue({ onCpu: false, keepAlive: 0 }),
  resolvePersonaGpuPlan: vi.fn().mockReturnValue({ onCpu: false, evict: false, keepAlive: 0 }),
}));

const AUTHOR = 'Design Claim Race Author';
const SERIES = 'Standalones';
const LINE = '"The plan is set." Silence followed by rain.';
const MANUSCRIPT = `# Alpha\n\nIt began.\n\n${LINE}\n`;
const NOVA = { id: 'nova', name: 'Nova', role: 'character', color: '#abc', evidence: [{ quote: 'The plan is set.' }] };
const ANALYSIS_RUNNING =
  'Analysis is running for this book. Wait for it to finish before designing the full cast (re-analysis rewrites the cast).';
const KINDS = ['main', 'subset'] as const;
type Kind = (typeof KINDS)[number];

let workspaceRoot: string;
let audioDir: string;
const settingsTmpDir = mkdtempSync(join(tmpdir(), 'audiobook-analysis-claim-race-settings-'));
process.env.USER_SETTINGS_FILE = join(settingsTmpDir, 'user-settings.json');
writeFileSync(process.env.USER_SETTINGS_FILE, JSON.stringify({ minorCastMinLines: 1 }));

let designLock: typeof import('../tts/design-lock.js');
let analysis: typeof import('./analysis.js');
let opLock: typeof import('../workspace/book-op-lock.js');
let app: express.Express;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-analysis-claim-race-'));
  audioDir = mkdtempSync(join(tmpdir(), 'audiobook-analysis-claim-race-audio-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.VOICE_SAMPLE_AUDIO_DIR = audioDir;
  process.env.STRUCTURE_ENGINE = '0';
  process.env.CASTWRIGHT_VRAM_SAMPLE = '0';
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: new Headers({ 'Content-Type': 'audio/L16', 'X-Sample-Rate': '24000' }),
      arrayBuffer: async () => new ArrayBuffer(14_400),
      json: async () => ({}),
    })),
  );
  analysis = await import('./analysis.js');
  designLock = await import('../tts/design-lock.js');
  opLock = await import('../workspace/book-op-lock.js');
  const { castDesignRouter } = await import('./cast-design.js');
  const { bookStateRouter } = await import('./book-state.js');
  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  app.use('/api/manuscripts', analysis.analysisRouter);
  app.use('/api/books', castDesignRouter);
}, 120_000);

afterAll(() => {
  vi.unstubAllGlobals();
  for (const dir of [workspaceRoot, audioDir, settingsTmpDir]) {
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  delete process.env.WORKSPACE_DIR;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  delete process.env.STRUCTURE_ENGINE;
  delete process.env.CASTWRIGHT_VRAM_SAMPLE;
});

afterEach(() => {
  const g = globalThis as Record<string, unknown>;
  delete g.__design_claim_race_gate;
  delete g.__design_claim_race_join_gate;
  delete g.__design_claim_race_selection;
  delete g.__design_claim_race_selection_error;
  delete g.__claim_race_engine;
  /* Cases above hold unrelated run marks as setup; drain them so a leftover run mark cannot read as a
     running analyzer in the global-predicate cases. */
  for (const dir of seededDirs.splice(0)) for (let i = 0; i < 4; i++) designLock.clearAnalysisBusy(dir);
});

function stubSelection(): AnalyzerSelection {
  const analyzer: Analyzer = {
    runStage1: () => Promise.reject(new Error('not used')),
    async runStage1Chapter(): Promise<Stage1ChapterOutput> {
      return { characters: [NOVA] } as Stage1ChapterOutput;
    },
    async runStage2Chapter(_m: string, chapterId: number): Promise<Stage2ChapterOutput> {
      return { sentences: [{ id: chapterId * 100 + 1, chapterId, characterId: 'nova', confidence: 0.9, text: LINE }] };
    },
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.resolve(null),
  };
  return { analyzer, engine: ((globalThis as Record<string, unknown>).__claim_race_engine as 'local' | undefined) ?? 'gemini', model: 'phase1-model', fallbackModel: null, fallbackEngine: null };
}

const seededDirs: string[] = [];

/* An analysed one-chapter book with a cast (cached stage1, so a subset start takes its
   already-analysed branch). */
async function seedBook(tag: string) {
  const title = `Design Claim Race ${tag}`;
  const manuscriptId = `m_design_claim_race_${tag}_${Date.now()}`;
  const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  const { makeBookId } = await import('../workspace/paths.js');
  const bookId = makeBookId(AUTHOR, SERIES, title);
  writeFileSync(join(bookDir, 'manuscript.md'), MANUSCRIPT);
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId,
      title,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      language: 'en',
      chapters: [{ id: 1, slug: '01-x', title: 'Alpha' }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters: [NOVA] }));
  writeFileSync(
    join(bookDir, '.audiobook', 'manuscript-edits.json'),
    JSON.stringify({ sentences: [{ id: 1, chapterId: 1, characterId: 'nova', text: LINE }] }),
  );
  const { saveAnalysisCache } = await import('../store/analysis-cache.js');
  await saveAnalysisCache(manuscriptId, {
    version: 2,
    stage1: { characters: [NOVA], chapters: [{ id: 1, title: 'Alpha' }] },
    chapters: {},
  } as never);
  seededDirs.push(bookDir);
  return { manuscriptId, bookId, bookDir };
}

/** Send an analysis start and resolve once it is parked on the gate, between the early check and the
    job's own busy mark. */
async function startHeld(manuscriptId: string, kind: Kind) {
  const g = globalThis as Record<string, unknown>;
  g.__design_claim_race_selection = stubSelection();
  let reached!: () => void;
  const isReached = new Promise<void>((r) => (reached = r));
  let open!: () => void;
  let fail!: (e: Error) => void;
  const release = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  g.__design_claim_race_gate = { reached, release } satisfies HeldGate;
  const pending =
    kind === 'main'
      ? request(app).post(`/api/manuscripts/${manuscriptId}/analysis`).send({ fresh: false })
      : request(app).post(`/api/manuscripts/${manuscriptId}/analysis/chapters`).send({ chapterIds: [1] });
  const response = pending.then((r) => r); // supertest sends on `then`
  response.catch(() => undefined);
  await isReached;
  return { response, open, fail };
}

const count = (bookDir: string) => designLock._analysisBusyCountForTests(bookDir);

/** The job's own release can follow the response's end (a main run drains after endJob). */
const settlesAt = (bookDir: string, n: number) => vi.waitFor(() => expect(count(bookDir)).toBe(n), { timeout: 10_000 });

describe('#5154 -- the analysing claim is held from the early design check', () => {
  it.each(KINDS)('refuses a bulk design that lands inside a %s start, and releases once the run ends', async (kind) => {
    const { manuscriptId, bookId, bookDir } = await seedBook(`held-${kind}`);
    const held = await startHeld(manuscriptId, kind);
    try {
      const design = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['nova'], modelKey: 'qwen3-tts-0.6b' });
      expect(design.status).toBe(409);
      expect(design.body.error).toBe(ANALYSIS_RUNNING);
      expect(designLock.isAnalysisBusy(bookDir)).toBe(true);
    } finally {
      held.open();
    }
    const res = await held.response;
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    expect(res.text).not.toContain('design_in_progress');
    await settlesAt(bookDir, 0);
    expect(designLock.isAnalysisBusy(bookDir)).toBe(false);
  });
});

describe('#5154 -- a start that begins no job releases its claim', () => {
  /* Each case holds one unrelated analysing ref, so a leaked claim (2) and a double release (0) both
     show. */
  async function seedWithOtherRef(tag: string) {
    const book = await seedBook(tag);
    designLock.markAnalysisBusy(book.bookDir);
    return book;
  }

  it.each(KINDS)('a %s start that joins a job registered during its awaits', async (kind) => {
    const { manuscriptId, bookDir } = await seedWithOtherRef(`join-${kind}`);
    const held = await startHeld(manuscriptId, kind);
    expect(count(bookDir)).toBe(2);
    let joined!: (s: { res: express.Response }) => void;
    const subscriber = new Promise<{ res: express.Response }>((r) => (joined = r));
    const subscribers = new Set<{ res: express.Response }>();
    subscribers.add = function (s) {
      joined(s);
      return Set.prototype.add.call(this, s) as typeof subscribers;
    };
    analysis.__testRegisterJobForTest({
      controller: new AbortController(),
      subscribers,
      manuscriptId,
      kind,
      subsetChapterIds: kind === 'subset' ? [1] : undefined,
      bookDir: null,
      replay: {
        logs: [],
        lastPhase: null,
        lastEta: null,
        lastCastUpdate: null,
        failedByChapterId: new Map(),
        lastSeriesPrior: null,
        warnings: new Map(),
      },
    } as unknown as Parameters<typeof analysis.__testRegisterJobForTest>[0]);
    held.open();
    (await subscriber).res.end();
    expect((await held.response).status).toBe(200);
    await settlesAt(bookDir, 1);
  });

  it.each(KINDS)('a %s start whose analyzer selection fails (SSE error exit)', async (kind) => {
    const { manuscriptId, bookDir } = await seedWithOtherRef(`selection-${kind}`);
    const held = await startHeld(manuscriptId, kind);
    expect(count(bookDir)).toBe(2);
    (globalThis as Record<string, unknown>).__design_claim_race_selection_error = true;
    held.open();
    const res = await held.response;
    expect(res.text).toContain('"kind":"error"');
    expect(res.text).toContain('selection exploded');
    await settlesAt(bookDir, 1);
  });

  it.each(KINDS)('a %s start refused at registration by a render (book_busy)', async (kind) => {
    const { manuscriptId, bookId, bookDir } = await seedWithOtherRef(`render-${kind}`);
    const held = await startHeld(manuscriptId, kind);
    expect(count(bookDir)).toBe(2);
    const releaseRender = opLock.__addBookJobToken(bookId, 'render');
    try {
      held.open();
      const res = await held.response;
      expect(res.text).toContain('"code":"book_busy"');
      await settlesAt(bookDir, 1);
    } finally {
      releaseRender();
    }
  });

  it.each(KINDS)('a %s start that throws between the claim and the job', async (kind) => {
    const { manuscriptId, bookDir } = await seedWithOtherRef(`throw-${kind}`);
    const held = await startHeld(manuscriptId, kind);
    expect(count(bookDir)).toBe(2);
    held.fail(new Error('digest read exploded'));
    await held.response.catch(() => undefined); // the headers are flushed: express drops the socket
    await settlesAt(bookDir, 1);
  });
});

describe('#5154 -- a POST that joined a live run holds the claim until the run it joined can no longer end under it', () => {
  /* The stream middleware's subscribe POST (every reload or rejoin) is a non-fresh POST: it sees a live
     job, skips the start's design check, then awaits. If that run ends meanwhile, the POST must not fall
     through to a start (owner decision 2026-12-05, option b; it changes #3004's fall-through for this
     case only): a start here would register beside a design that was live before the join, and the
     headers are flushed, so it could not be refused with the plain 409 #5111 settled on. It ends the
     stream with the rejoin-miss event and starts nothing; the client's next POST is a plain start and
     meets the plain 409 if a design is live. */
  async function joinThenEnd(kind: Kind, tag: string, opts: { singleDesignBeforeJoin?: boolean } = {}) {
    const { manuscriptId, bookId, bookDir } = await seedBook(`${tag}-${kind}`);
    const g = globalThis as Record<string, unknown>;
    g.__design_claim_race_selection = stubSelection();
    const job = {
      controller: new AbortController(),
      subscribers: new Set(),
      manuscriptId,
      kind,
      subsetChapterIds: kind === 'subset' ? [1] : undefined,
      bookDir,
      replay: { logs: [], lastPhase: null, lastEta: null, lastCastUpdate: null, failedByChapterId: new Map(), lastSeriesPrior: null, warnings: new Map() },
    } as unknown as Parameters<typeof analysis.__testRegisterJobForTest>[0];
    analysis.__testRegisterJobForTest(job);
    designLock.markAnalysisBusy(bookDir); // the live run's own mark
    /* A drawer design started during the run: the drawer route allows it, so it is live before the join. */
    if (opts.singleDesignBeforeJoin) designLock.markDesignBusy(bookDir, 'single');
    let reached!: () => void;
    const isReached = new Promise<void>((r) => (reached = r));
    let open!: () => void;
    const release = new Promise<void>((r) => (open = r));
    g.__design_claim_race_join_gate = { reached, release } satisfies HeldGate;
    const post = () =>
      kind === 'main'
        ? request(app).post(`/api/manuscripts/${manuscriptId}/analysis`).send({ fresh: false })
        : request(app).post(`/api/manuscripts/${manuscriptId}/analysis/chapters`).send({ chapterIds: [1] });
    const response = post().then((r) => r);
    response.catch(() => undefined);
    await isReached; // parked on the join branch, past the early block
    expect(count(bookDir)).toBe(2); // the run's mark and the POST's own claim
    // the run ends: out of the job map and the writer set, flag released
    analysis.endJob(job);
    if (kind === 'main') analysis.releaseWork(job); // a subset's endJob releases its own mark
    expect(count(bookDir)).toBe(1); // only the POST's claim holds the book
    return { manuscriptId, bookId, bookDir, open, response, post };
  }

  it.each(KINDS)('refuses a bulk design landing after the %s run it joined ended, then starts nothing', async (kind) => {
    const { manuscriptId, bookId, bookDir, open, response } = await joinThenEnd(kind, 'joinmiss');
    try {
      const design = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['nova'], modelKey: 'qwen3-tts-0.6b' });
      expect(design.status).toBe(409);
      expect(design.body.error).toBe(ANALYSIS_RUNNING);
    } finally {
      open();
    }
    const res = await response;
    expect(res.status).toBe(200);
    expect(res.text).toContain('"kind":"rejoin-miss"');
    expect(res.text).not.toMatch(/"kind":"(log|phase|result)"/); // the stream ends there: no run began
    expect(res.text).not.toContain('design_in_progress');
    expect(analysis.__inFlightJobForTest(manuscriptId, kind)).toBeUndefined();
    await settlesAt(bookDir, 0);
  });

  it.each(KINDS)('a %s join whose run ended beside a single design live before the join registers no job; the next start gets the plain 409', async (kind) => {
    const { manuscriptId, bookDir, open, response, post } = await joinThenEnd(kind, 'joinmiss-design', {
      singleDesignBeforeJoin: true,
    });
    try {
      open();
      const res = await response;
      expect(res.status).toBe(200);
      expect(res.text).toContain('"kind":"rejoin-miss"');
      expect(res.text).not.toMatch(/"kind":"(log|phase|result)"/); // the stream ends there: no run began
      expect(res.text).not.toContain('design_in_progress');
      expect(analysis.__inFlightJobForTest(manuscriptId, kind)).toBeUndefined();
      expect(designLock.isDesignBusy(bookDir)).toBe(true);
      await settlesAt(bookDir, 0); // nothing was registered, so nothing is left marked
      // the client's next start meets the plain #5001 refusal
      const next = await post();
      expect(next.status).toBe(409);
      expect(next.body.code).toBe('design_in_progress');
      expect(analysis.__inFlightJobForTest(manuscriptId, kind)).toBeUndefined();
    } finally {
      designLock.clearDesignBusy(bookDir, 'single');
    }
  });
});

describe('#5154 -- a start whose book folder was renamed during its awaits', () => {
  /* The claim is keyed on the directory resolved before the awaits. A rename lands meanwhile (a claim
     is not a registered job, so `assertNotBusy` passes), so the lease names the NEW folder, on which
     a design may already be live. Owner decision 2026-12-05, option (1): the start ends its stream
     with an `error` frame coded `book_busy` and starts no run, so the client's next start gets the
     plain 409 `design_in_progress`; and the claim is re-keyed to the lease folder, so a bulk design
     cannot land beside the run. */
  async function renameWhileHeld(kind: Kind, tag: string) {
    const { manuscriptId, bookId, bookDir } = await seedBook(`${tag}-${kind}`);
    const newTitle = `Design Claim Race Renamed ${tag} ${kind}`;
    const newDir = join(workspaceRoot, 'books', AUTHOR, SERIES, newTitle);
    seededDirs.push(newDir);
    const held = await startHeld(manuscriptId, kind);
    expect(count(bookDir)).toBe(1); // the claim, on the pre-rename folder
    const renamed = await request(app)
      .put(`/api/books/${bookId}/state`)
      .send({ slice: 'state', patch: { title: newTitle } });
    expect(renamed.status).toBe(200);
    return { manuscriptId, bookId, bookDir, newDir, held };
  }
  const post = (manuscriptId: string, kind: Kind) =>
    kind === 'main'
      ? request(app).post(`/api/manuscripts/${manuscriptId}/analysis`).send({ fresh: false })
      : request(app).post(`/api/manuscripts/${manuscriptId}/analysis/chapters`).send({ chapterIds: [1] });

  it.each(KINDS)('a %s start beside a single design live on the renamed folder ends with book_busy and starts nothing', async (kind) => {
    const { manuscriptId, bookDir, newDir, held } = await renameWhileHeld(kind, 'rename-design');
    designLock.markDesignBusy(newDir, 'single');
    try {
      held.open();
      const res = await held.response;
      expect(res.status).toBe(200);
      expect(res.text).toContain('"code":"book_busy"');
      expect(res.text).not.toContain('rejoin-miss');
      expect(res.text).not.toMatch(/"kind":"(log|phase|result)"/); // the stream ends there: no run began
      expect(analysis.__inFlightJobForTest(manuscriptId, kind)).toBeUndefined();
      expect(designLock.isDesignBusy(newDir)).toBe(true);
      await settlesAt(bookDir, 0);
      await settlesAt(newDir, 0); // nothing was registered, nothing is left marked
      // the client's next start meets the plain #5001 refusal
      const next = await post(manuscriptId, kind);
      expect(next.status).toBe(409);
      expect(next.body.code).toBe('design_in_progress');
    } finally {
      designLock.clearDesignBusy(newDir, 'single');
    }
  });

  it.each(KINDS)('a %s start holds its claim on the renamed folder, so a bulk design cannot land beside the run', async (kind) => {
    const { manuscriptId, bookId, bookDir, newDir, held } = await renameWhileHeld(kind, 'rename-claim');
    /* Park again inside the start's own `recordForLease` hydrate: past the registration, on the lease. */
    let reached!: () => void;
    const isReached = new Promise<void>((r) => (reached = r));
    let open!: () => void;
    const release = new Promise<void>((r) => (open = r));
    (globalThis as Record<string, unknown>).__design_claim_race_join_gate = { reached, release } satisfies HeldGate;
    held.open();
    await isReached;
    try {
      expect(designLock.isAnalysisBusy(newDir)).toBe(true);
      const design = await request(app)
        .post(`/api/books/${bookId}/cast/design`)
        .send({ characterIds: ['nova'], modelKey: 'qwen3-tts-0.6b' });
      expect(design.status).toBe(409);
      expect(design.body.error).toBe(ANALYSIS_RUNNING);
    } finally {
      open();
    }
    expect((await held.response).status).toBe(200);
    await settlesAt(bookDir, 0);
    await settlesAt(newDir, 0);
    expect(analysis.__inFlightJobForTest(manuscriptId, kind)).toBeUndefined();
  });
});

/* A pending start claim is not a running analyzer: the global run predicates (keep-alive pin, GPU
   busy) must not read it, and a run that ends beside a claim must still evict its pinned model. */
describe('#5154 -- a pending start claim is not a running analyzer', () => {
  async function unloadSpy() {
    const { unloadResidentOllama } = await import('./ollama-health.js');
    const spy = unloadResidentOllama as unknown as ReturnType<typeof vi.fn>;
    spy.mockClear();
    return spy;
  }

  it('a held start counts for its own book but not for the global run predicates', async () => {
    const { manuscriptId, bookDir } = await seedBook('pred');
    const held = await startHeld(manuscriptId, 'main');
    expect(designLock.isAnalysisBusy(bookDir)).toBe(true);
    expect(designLock.isAnyAnalyzerRunBusy()).toBe(false);
    expect(designLock.isAnyAnalysisBusy()).toBe(false);
    held.open();
    await held.response;
    await settlesAt(bookDir, 0);
  });

  it.each([false, true])('evicts the pinned model when a local run ends (other book holds a claim: %s)', async (hold) => {
    (globalThis as Record<string, unknown>).__claim_race_engine = 'local';
    const unload = await unloadSpy();
    const x = await seedBook(`evict-x-${hold}`);
    const y = await seedBook(`evict-y-${hold}`);
    const held = hold ? await startHeld(y.manuscriptId, 'main') : null;
    (globalThis as Record<string, unknown>).__design_claim_race_selection = stubSelection();
    const a = await request(app).post(`/api/manuscripts/${x.manuscriptId}/analysis`).send({ fresh: false });
    expect(a.status).toBe(200);
    await settlesAt(x.bookDir, 0);
    if (held) {
      /* P's claim is still pending when A ends; P then begins no job, so nothing else could evict. */
      const releaseRender = opLock.__addBookJobToken(y.bookId, 'render');
      try {
        held.open();
        expect((await held.response).text).toContain('"code":"book_busy"');
      } finally {
        releaseRender();
      }
      await settlesAt(y.bookDir, 0);
    }
    expect(designLock.isAnyAnalyzerRunBusy()).toBe(false);
    await vi.waitFor(() => expect(unload).toHaveBeenCalled(), { timeout: 10_000 });
  });

  it('a start that takes and releases its claim while a local run is live leaves the evict to the run', async () => {
    (globalThis as Record<string, unknown>).__claim_race_engine = 'local';
    const unload = await unloadSpy();
    const x = await seedBook('order-x');
    const y = await seedBook('order-y');
    designLock.markAnalysisBusy(x.bookDir); // a live run elsewhere
    try {
      const held = await startHeld(y.manuscriptId, 'main');
      expect(designLock.isAnyAnalyzerRunBusy()).toBe(true);
      const releaseRender = opLock.__addBookJobToken(y.bookId, 'render');
      try {
        held.open();
        expect((await held.response).text).toContain('"code":"book_busy"');
      } finally {
        releaseRender();
      }
      await settlesAt(y.bookDir, 0);
      expect(designLock.isAnyAnalyzerRunBusy()).toBe(true); // the run, not the claim
      expect(unload).not.toHaveBeenCalled();
    } finally {
      designLock.clearAnalysisBusy(x.bookDir);
    }
  });
});
