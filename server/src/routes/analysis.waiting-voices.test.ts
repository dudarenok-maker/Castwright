/* #6862 -- after a Re-parse a book's voices wait in cast-reuse-carryover.json. A run that
   could not read that file once took the voices for "none", wrote a cast without them and
   finished normally. Driven through the real main and subset jobs with one failed file read.
   The mock blocks are the ones `__test-helpers__/analysis-job-harness.ts` requires. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

/* Before any import binds BOOKS_ROOT: the harness books live in this workspace. */
const WORKSPACE = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  process.env.WORKSPACE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'audiobook-6862-ws-'));
  return process.env.WORKSPACE_DIR;
});
afterAll(() => rmSync(WORKSPACE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

/* Read number `nth` of the file called `name`, and the `span - 1` after it, fail with `code`;
   every other read is real. */
const fault = vi.hoisted(() => ({ name: '', nth: 0, span: 1, code: '', reads: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = async (...a: Parameters<typeof actual.readFile>) => {
    if (fault.name && String(a[0]).endsWith(fault.name)) {
      fault.reads += 1;
      if (fault.reads >= fault.nth && fault.reads < fault.nth + fault.span) {
        throw Object.assign(new Error(`${fault.code}: injected, open '${String(a[0])}'`), { code: fault.code });
      }
    }
    return actual.readFile(...a);
  };
  return { ...actual, readFile, default: { ...actual, readFile } };
});

import {
  FRESH_ID,
  NARR,
  cleanupBook,
  mkApp,
  mkBook,
  mkJob,
  phase0,
  phase1,
  readCast,
  readEdits,
  resetHarness,
  roster,
  runJob,
  sel,
  setPhase0Hook,
  type HarnessBook,
  type Row,
  type Sent,
} from './__test-helpers__/analysis-job-harness.js';
import { runMainAnalyzerJob } from './analysis.js';
import * as history from '../store/cast-id-history.js';
import { getManuscript } from '../store/manuscripts.js';
import { beginRunEpoch } from '../store/analysis-run-epoch.js';
import {
  PRIOR_CAST_UNREADABLE_MESSAGE,
  PRIOR_VOICES_UNREADABLE_MESSAGE,
  PRIOR_VOICES_UNREADABLE_REMEDIATION,
} from '../workspace/prior-cast-error.js';

/* Passthroughs; the harness installs one-shot failures on top. */
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return { ...actual, readJson: vi.fn(actual.readJson) };
});
vi.mock('../store/cast-id-history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/cast-id-history.js')>();
  return { ...actual, retireCharacterId: vi.fn(actual.retireCharacterId),
    dropSupersededIdsReclaimedByLiveCast: vi.fn(actual.dropSupersededIdsReclaimedByLiveCast),
    dropSupersededTargetsNoLongerLive: vi.fn(actual.dropSupersededTargetsNoLongerLive),
  };
});
vi.mock('./ollama-health.js', () => ({
  detectOllamaDevice: vi.fn(async () => 'cuda'),
  unloadResidentOllama: vi.fn(async () => {}),
}));
vi.mock('../gpu/analyzer-device-state.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gpu/analyzer-device-state.js')>()),
  setLastKnownAnalyzerDevice: vi.fn(),
}));
vi.mock('../analyzer/select-analyzer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analyzer/select-analyzer.js')>();
  return {
    ...actual,
    selectAnalyzerForPhase: (opts: Parameters<typeof actual.selectAnalyzerForPhase>[0]) =>
      (opts.phase === 'phase1' && (globalThis as Record<string, unknown>).__single_matcher_phase1) ||
      actual.selectAnalyzerForPhase(opts),
    isPerPhaseModelSelectionActive: () => false,
  };
});

const CAST = 'cast.json';
const WAITING = 'cast-reuse-carryover.json';
const HISTORY = 'cast-id-history.json';

const voiced = (id: string, name: string): Row => ({
  id,
  name,
  voiceId: `v_${id}`,
  voiceUuid: `uuid-${id}`,
  voiceState: 'locked',
  voiceStyle: `${name}'s persona`,
  overrideTtsVoices: { qwen: { name: `qwen-uuid-${id}` } },
});
/* Wren is in the re-analysed roster ("Wren Ashby"), Olga is not. */
const VOICES = [voiced('w2', 'Wren'), voiced('olga', 'Olga')];

describe.each(['main', 'subset'] as const)('#6862 - the voices a Re-parse left waiting (%s job)', { timeout: 90_000 }, (kind) => {
  const books: HarnessBook[] = [];
  const origRetries = process.env.STAGE2_COVERAGE_RETRIES;
  const path = (b: HarnessBook, file: string): string => join(b.bookDir, '.audiobook', file);
  /** A book as a Re-parse leaves it: no cast.json, the voices in the waiting file. */
  const reparsed = (): HarnessBook => {
    const b = mkBook([]);
    books.push(b);
    rmSync(path(b, CAST));
    writeFileSync(path(b, WAITING), JSON.stringify({ characters: VOICES }));
    return b;
  };
  /** The job with a run epoch, which both routes set when they register one. */
  const runFenced = (b: HarnessBook): Promise<Sent[]> =>
    runJob(kind)(b, undefined, { onJob: (job) => void (job.runEpoch = beginRunEpoch(b.manuscriptId)) });
  const failRead = (name: string, nth: number, code: string, span = 1): void => {
    Object.assign(fault, { name, nth, span, code, reads: 0 });
  };
  /** A finished run kept every voice and gave Wren's lines to her row; any other stopped as
      `cast-unreadable`, and the next run is whole. */
  const expectNothingLost = async (b: HarnessBook, events: Sent[]): Promise<void> => {
    setPhase0Hook(undefined);
    failRead('', 0, '');
    const error = events.find((e) => e.kind === 'error');
    if (error) {
      expect(error.code).toBe('cast-unreadable');
      expect(events.some((e) => e.kind === 'result')).toBe(false);
      expect((await runFenced(b)).some((e) => e.kind === 'result')).toBe(true);
    }
    expectEveryVoice(b);
    expect(readEdits(b.bookDir).filter((s) => s.characterId === 'w2').length).toBeGreaterThan(0);
  };
  const expectEveryVoice = (b: HarnessBook): void => {
    const cast = readCast(b.bookDir);
    for (const v of VOICES) expect(cast.find((c) => c.id === v.id)).toMatchObject(v);
  };

  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
    failRead('', 0, '');
  });
  afterEach(async () => {
    failRead('', 0, '');
    vi.restoreAllMocks();
    resetHarness();
    if (origRetries === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = origRetries;
    for (const b of books.splice(0)) await cleanupBook(b);
  });

  /* The run start reads the file twice: for the prior, and again under the lock that writes
     cast.json (`materialisePriorAtRunStart`). */
  it.each([1, 2])('busy at read %i: the run stops, writes no cast, leaves the file, and the next run has every voice', async (nth) => {
    const b = reparsed();
    const before = readFileSync(path(b, WAITING));
    const analysed = vi.fn();
    setPhase0Hook(analysed);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failRead(WAITING, nth, 'EBUSY');

    const events = await runFenced(b);

    expect(events.some((e) => e.kind === 'result')).toBe(false);
    expect(fault.reads).toBe(nth); // the fault fired, and nothing read the file after it
    const errors = events.filter((e) => e.kind === 'error');
    expect(errors).toMatchObject([
      {
        code: 'cast-unreadable',
        message: PRIOR_VOICES_UNREADABLE_MESSAGE,
        remediation: PRIOR_VOICES_UNREADABLE_REMEDIATION,
      },
    ]);
    expect(JSON.stringify(errors)).not.toMatch(/EBUSY|\.audiobook|audiobook-6862/);
    expect(analysed).not.toHaveBeenCalled();
    expect(existsSync(path(b, CAST))).toBe(false);
    expect(readFileSync(path(b, WAITING)).equals(before)).toBe(true);

    const next = await runFenced(b);
    expect(next.some((e) => e.kind === 'result')).toBe(true);
    expectEveryVoice(b);
  });

  it.each([1, 2])('hidden for one look (read %i): the run goes on with every voice', async (nth) => {
    const b = reparsed();
    failRead(WAITING, nth, 'ENOENT');
    const events = await runFenced(b);
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    expectEveryVoice(b);
    expect(fault.reads).toBeGreaterThan(nth);
  });

  /* The waiting file stays after its voices are back in cast.json, so it can hold older ones. */
  it.each([1, 2])('a cast.json hidden for one look (read %i) is not replaced by the older waiting voices', async (nth) => {
    const b = reparsed();
    writeFileSync(path(b, WAITING), JSON.stringify({ characters: [{ id: 'w2', name: 'Wren', voiceId: 'v_old' }] }));
    writeFileSync(path(b, CAST), JSON.stringify({ characters: [NARR, ...VOICES] }));
    failRead(CAST, nth, 'ENOENT');
    const events = await runFenced(b);
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    expectEveryVoice(b);
    expect(fault.reads).toBeGreaterThan(nth);
  });

  /* Absent at both looks (`span` 2) in a run that already read the rows: nothing deletes these
     files while a job is registered, so that is a hidden file, never "no voices". */
  it('waiting voices the run has read, then hidden: the run stops before it writes a cast', async () => {
    const b = reparsed();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failRead(WAITING, 2, 'ENOENT', 2);
    const events = await runFenced(b);
    expect(events.filter((e) => e.kind === 'error')).toMatchObject([
      { code: 'cast-unreadable', message: PRIOR_VOICES_UNREADABLE_MESSAGE },
    ]);
    expect(existsSync(path(b, CAST))).toBe(false);
    await expectNothingLost(b, events);
  });

  it.each([
    ['no waiting file', undefined],
    ['older voices waiting', [{ id: 'w2', name: 'Wren', voiceId: 'v_old' }]],
  ])('a cast.json the run has read, then hidden at the second run-start read (%s): the run stops', async (_name, waiting) => {
    const b = mkBook([NARR, ...VOICES]);
    books.push(b);
    if (waiting) writeFileSync(path(b, WAITING), JSON.stringify({ characters: waiting }));
    const before = readFileSync(path(b, CAST));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failRead(CAST, 2, 'ENOENT', 2);
    const events = await runFenced(b);
    expect(events.filter((e) => e.kind === 'error')).toMatchObject([
      { code: 'cast-unreadable', message: PRIOR_CAST_UNREADABLE_MESSAGE },
    ]);
    expect(readFileSync(path(b, CAST)).equals(before)).toBe(true);
    await expectNothingLost(b, events);
  });

  /* Hidden from Phase 0 on, so at the plan snapshot. The final persist's read is covered in
     analysis-cast-io.test.ts. */
  it('the cast.json this run wrote, then hidden at the plan snapshot: the run stops', async () => {
    const b = reparsed();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setPhase0Hook(() => failRead(CAST, 1, 'ENOENT', 1000));
    const events = await runFenced(b);
    expect(events.filter((e) => e.kind === 'error')).toMatchObject([{ code: 'cast-unreadable' }]);
    await expectNothingLost(b, events);
  });

  it('a first analysis, with neither file, still finishes', async () => {
    const b = reparsed();
    rmSync(path(b, WAITING));
    const events = await runFenced(b);
    expect(events.filter((e) => e.kind === 'error')).toEqual([]);
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    expect(readCast(b.bookDir).length).toBeGreaterThan(0);
  });

  it('merge suggestions hidden for one look: two same-named characters stay two', async () => {
    const twins = [voiced('w2', 'Wren'), voiced('w3', 'Wren')];
    const b = mkBook([NARR, ...twins]);
    books.push(b);
    const open = { a: 'w2', b: 'w3', sourceId: 'w3', targetId: 'w2', reason: 'same name', origin: 'plan' };
    writeFileSync(path(b, 'cast-merge-suggestions.json'), JSON.stringify({ suggestions: [open] }));
    failRead('cast-merge-suggestions.json', 1, 'ENOENT');
    const events = await runFenced(b);
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    const cast = readCast(b.bookDir);
    for (const v of twins) expect(cast.find((c) => c.id === v.id)).toMatchObject(v);
  });

  /* No links between the two rows, so only the history says that they are not the same person. */
  it('a merge history that stays busy: two same-named characters the user kept apart stay two', async () => {
    const twins = [voiced('w2', 'Wren'), voiced('w3', 'Wren')];
    const b = mkBook([NARR, ...twins]);
    books.push(b);
    const kept = { a: 'w2', b: 'w3', at: '2026-11-01T00:00:00.000Z' };
    writeFileSync(path(b, HISTORY), JSON.stringify({ schema: 1, supersededBy: {}, notSamePerson: [kept] }));
    const expectTwins = (): void => {
      const cast = readCast(b.bookDir);
      for (const v of twins) expect(cast.find((c) => c.id === v.id)).toMatchObject(v);
    };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failRead(HISTORY, 1, 'EBUSY', Infinity);
    const events = await runFenced(b);
    expect(events.filter((e) => e.kind === 'error')).toMatchObject([{ code: 'cast-unreadable' }]);
    expectTwins();
    failRead('', 0, '');
    expect((await runFenced(b)).some((e) => e.kind === 'result')).toBe(true);
    expectTwins();
  });

  /* The Phase-0 hook arms the fault: the next read of the history is the planner's.
     "Wren Ashby" was merged into Olga. The history is the only record of it, so a run that takes
     it for "none" gives her lines to a new row without a voice. */
  const merged = (): HarnessBook => {
    const b = mkBook([NARR, voiced('olga', 'Olga')], { [FRESH_ID]: 'olga' });
    books.push(b);
    return b;
  };
  const expectLinesOnOlga = (b: HarnessBook): void => {
    expect(readCast(b.bookDir).some((c) => c.id === FRESH_ID)).toBe(false);
    expect(readEdits(b.bookDir).filter((s) => s.characterId === 'olga').length).toBeGreaterThan(0);
  };
  it.each(['EBUSY', 'ENOENT'])('the merge history fails one look at planning (%s): the lines stay with the kept character', async (code) => {
    const b = merged();
    setPhase0Hook(() => failRead(HISTORY, 1, code));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events = await runFenced(b);
    expect(fault.reads).toBeGreaterThan(1);
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    expectLinesOnOlga(b);
  });

  it('the merge history is busy at both looks at planning: the run stops, and the next one is whole', async () => {
    const b = merged();
    const before = readFileSync(path(b, CAST));
    setPhase0Hook(() => failRead(HISTORY, 1, 'EBUSY', 2));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const events = await runFenced(b);
    const errors = events.filter((e) => e.kind === 'error');
    expect(errors).toMatchObject([{ code: 'cast-unreadable', message: PRIOR_CAST_UNREADABLE_MESSAGE }]);
    expect(errors[0].message).not.toMatch(/\bcast\b/); // the cast was read; the merge history was not
    expect(readFileSync(path(b, CAST)).equals(before)).toBe(true);
    setPhase0Hook(undefined);
    failRead('', 0, '');
    expect((await runFenced(b)).some((e) => e.kind === 'result')).toBe(true);
    expectLinesOnOlga(b);
  });

  /* The two clean-ups at the end of every analysis read the history and wrote it back, so one
     hidden look replaced every recorded merge with an empty history. */
  it.each(['dropSupersededIdsReclaimedByLiveCast', 'dropSupersededTargetsNoLongerLive'] as const)(
    'a merge survives a history hidden for one look at %s',
    async (step) => {
      const b = mkBook([NARR, voiced('olga', 'Olga'), voiced(FRESH_ID, 'Wren Ashby')]);
      books.push(b);
      await runFenced(b);
      const merge = await request(mkApp())
        .post(`/api/books/${b.bookId}/cast/merge`)
        .send({ sourceId: FRESH_ID, targetId: 'olga', confirmLastVoice: true });
      expect(merge.status).toBe(200);
      const actual = await vi.importActual<typeof history>('../store/cast-id-history.js');
      vi.mocked(history[step]).mockImplementationOnce((...a) => {
        failRead(HISTORY, 1, 'ENOENT');
        return actual[step](...a);
      });

      const events = await runFenced(b);

      expect(fault.reads).toBeGreaterThan(0);
      failRead('', 0, '');
      expect(events.some((e) => e.kind === 'result')).toBe(true);
      expect(JSON.parse(readFileSync(path(b, HISTORY), 'utf8')).supersededBy).toEqual({ [FRESH_ID]: 'olga' });
      // Start fresh forgets the last plan, so only the history can say whose lines these are.
      const { job } = mkJob(b.manuscriptId, b.bookDir, 'main');
      job.runEpoch = beginRunEpoch(b.manuscriptId);
      (globalThis as Record<string, unknown>).__single_matcher_phase1 = sel(phase1(FRESH_ID), 'phase1-model');
      await runMainAnalyzerJob(job, getManuscript(b.manuscriptId) as never, sel(phase0(roster), 'phase0-model'), {
        requestedFresh: true,
        allowStage1Shrink: true,
        requestedModel: undefined,
      } as never);
      expectLinesOnOlga(b);
    },
  );

  it('a history hidden for one look after the clean-ups keeps a "not the same character" link', async () => {
    const link = { bookId: '', characterId: 'ghost' };
    const b = mkBook([NARR, { ...voiced('olga', 'Olga'), notLinkedTo: [link] }]);
    books.push(b);
    link.bookId = b.bookId;
    writeFileSync(path(b, CAST), JSON.stringify({ characters: [NARR, { ...voiced('olga', 'Olga'), notLinkedTo: [link] }] }));
    writeFileSync(path(b, HISTORY), JSON.stringify({ schema: 1, supersededBy: {}, rejectedPairs: [{ from: 'ghost', to: 'olga' }] }));
    const actual = await vi.importActual<typeof history>('../store/cast-id-history.js');
    vi.mocked(history.dropSupersededTargetsNoLongerLive).mockImplementationOnce(async (...a) => {
      const dropped = await actual.dropSupersededTargetsNoLongerLive(...a);
      failRead(HISTORY, 1, 'ENOENT');
      return dropped;
    });
    const events = await runFenced(b);
    expect(fault.reads).toBeGreaterThan(0);
    expect(events.some((e) => e.kind === 'result')).toBe(true);
    expect(readCast(b.bookDir).find((c) => c.id === 'olga')?.notLinkedTo).toEqual([link]);
  });
});
