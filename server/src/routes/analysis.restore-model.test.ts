/* #5156 — the analysis restore answer (GET /api/books/:bookId/analysis/state)
   carries the last model id a phase event of the run reported, together with the
   phase it was reported for. Both of its sources are covered: the live job's
   synthesised snapshot and the persisted analysis-state.json.

   Jobs are hand-built and driven through trackForReplay / endJob, as in
   analysis.snapshot-detach.test.ts. Each has a temp book dir whose state.json
   names its manuscript, so the snapshot writes land on the verified fast path. */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AnalysisJob } from './analysis.js';
import { readAnalysisState, type AnalysisStateFile } from '../store/analysis-state.js';

let workspaceRoot: string;
let analysis: typeof import('./analysis.js');
const originalWorkspace = process.env.WORKSPACE_DIR;
const jobs: AnalysisJob[] = [];

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-restore-model-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  analysis = await import('./analysis.js');
}, 120_000);

afterEach(async () => {
  for (const job of jobs.splice(0)) {
    analysis.endJob(job);
    await job.terminalWrites;
  }
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (originalWorkspace === undefined) delete process.env.WORKSPACE_DIR;
  else process.env.WORKSPACE_DIR = originalWorkspace;
});

function seedJob(label: string): { job: AnalysisJob; bookDir: string } {
  const manuscriptId = `test-restore-model-${label}-${Date.now()}`;
  const bookDir = join(workspaceRoot, label);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, '.audiobook', 'state.json'), JSON.stringify({ manuscriptId }));
  const job = {
    controller: new AbortController(),
    subscribers: new Set(),
    manuscriptId,
    kind: 'main',
    bookDir,
    engine: 'gemini',
    replay: {
      logs: [],
      lastPhase: null,
      lastModel: null,
      lastEta: null,
      lastCastUpdate: null,
      failedByChapterId: new Map(),
      lastSeriesPrior: null,
      warnings: new Map(),
    },
    lastDiskWriteAt: 0,
  } as unknown as AnalysisJob;
  analysis.__testRegisterJobForTest(job);
  jobs.push(job);
  return { job, bookDir };
}

function phase(job: AnalysisJob, phaseId: number, extra: Record<string, unknown> = {}): void {
  analysis.trackForReplay(job, {
    kind: 'phase',
    phaseId,
    progress: 0.5,
    label: `Phase ${phaseId}`,
    ...extra,
  });
}

/* The running snapshot write is detached: wait until the file reaches the
   wanted phase. The pair is asserted by the caller, so a missing field fails
   on the assertion rather than on this wait. */
async function readWhenAtPhase(bookDir: string, phaseId: number): Promise<AnalysisStateFile> {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; ) {
    const got = await readAnalysisState(bookDir);
    if (got?.phaseId === phaseId) return got;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`analysis-state.json never reached phase ${phaseId}`);
}

describe('#5156 — the analysis restore answer carries the last reported model and its phase', () => {
  it('the live snapshot reports the model of the latest phase event that carried one', () => {
    const { job } = seedJob('live');
    phase(job, 0, { model: 'm0' });
    phase(job, 1, { model: 'm1' });

    expect(analysis.snapshotInFlightAnalysis(job.manuscriptId)).toMatchObject({
      model: 'm1',
      modelPhaseId: 1,
    });
  });

  it('a later phase event with no model leaves the pair unchanged', () => {
    const { job } = seedJob('no-clear');
    phase(job, 1, { model: 'm1' });
    phase(job, 2);
    phase(job, 2, { model: '' });

    expect(analysis.snapshotInFlightAnalysis(job.manuscriptId)).toMatchObject({
      phaseId: 2,
      model: 'm1',
      modelPhaseId: 1,
    });
  });

  it('a run whose phase events never carried a model reports neither field', () => {
    const { job } = seedJob('none');
    phase(job, 0);
    phase(job, 2);

    const got = analysis.snapshotInFlightAnalysis(job.manuscriptId);
    expect(got?.model).toBeUndefined();
    expect(got?.modelPhaseId).toBeUndefined();
  });

  it('the persisted terminal snapshot carries the pair', async () => {
    const { job, bookDir } = seedJob('terminal');
    phase(job, 1, { model: 'm1' });
    phase(job, 2);
    analysis.endJob(job, { kind: 'error', code: 'aborted', message: 'Analysis paused.' });
    await job.terminalWrites;

    expect(await readAnalysisState(bookDir)).toMatchObject({
      state: 'paused',
      phaseId: 2,
      model: 'm1',
      modelPhaseId: 1,
    });
  });

  it('the persisted running snapshot carries the pair', async () => {
    const { job, bookDir } = seedJob('running');
    phase(job, 1, { model: 'm1' });
    await readWhenAtPhase(bookDir, 1);
    job.lastDiskWriteAt = 0; // lift the 5 s throttle
    phase(job, 2);

    expect(await readWhenAtPhase(bookDir, 2)).toMatchObject({
      state: 'running',
      model: 'm1',
      modelPhaseId: 1,
    });
  });
});

describe('#5156 — the catch-up replay carries each phase\'s last reported model', () => {
  function replayed(job: AnalysisJob): Array<Record<string, unknown>> {
    const sent: unknown[] = [];
    analysis.replayCatchUp(job, (ev) => sent.push(ev));
    return sent as Array<Record<string, unknown>>;
  }

  it('the replayed phase event carries a phaseModels map naming every phase that reported one', () => {
    const { job } = seedJob('replay-map');
    phase(job, 0, { model: 'm0' });
    phase(job, 0, { model: 'm0b' });
    phase(job, 1, { model: 'm1' });
    phase(job, 2);

    const ev = replayed(job).find((e) => e.kind === 'phase');
    expect(ev).toMatchObject({ phaseId: 2, phaseModels: { 0: 'm0b', 1: 'm1' } });
  });

  it('omits the map while no phase has reported a model, and ignores an empty model', () => {
    const { job } = seedJob('replay-no-map');
    phase(job, 0, { model: '' });

    const ev = replayed(job).find((e) => e.kind === 'phase');
    expect(ev).toBeDefined();
    expect(ev).not.toHaveProperty('phaseModels');
  });

  it('does not write the map onto the stored phase event', () => {
    const { job } = seedJob('replay-no-mutate');
    phase(job, 0, { model: 'm0' });
    replayed(job);

    expect(job.replay.lastPhase).not.toHaveProperty('phaseModels');
  });
});
