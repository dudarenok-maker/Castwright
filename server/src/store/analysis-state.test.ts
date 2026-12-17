/* Unit tests for the analysis-state.json read/write/delete helpers.

   Mirrors the dropped-quotes.test.ts pattern: tempdir per-test, real
   atomic writes against the real filesystem (so we exercise the
   renameWithRetry path). Frontend / endpoint tests live in
   book-state.test.ts. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  readAnalysisState,
  writeAnalysisState,
  deleteAnalysisState,
  readAnalysisLastOutcome,
  writeAnalysisLastOutcome,
  type AnalysisStateFile,
} from './analysis-state.js';
import { analysisStateJsonPath, analysisLastOutcomeJsonPath } from '../workspace/paths.js';

let bookDir: string;

beforeEach(() => {
  bookDir = mkdtempSync(join(tmpdir(), 'audiobook-analysis-state-'));
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
});

afterEach(() => {
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('analysis-state store', () => {
  it('readAnalysisState returns null when no file exists', async () => {
    const got = await readAnalysisState(bookDir);
    expect(got).toBeNull();
  });

  it('writeAnalysisState then readAnalysisState round-trips the snapshot', async () => {
    await writeAnalysisState(bookDir, {
      manuscriptId: 'm_test',
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.42,
      state: 'running',
      lastTickAt: 1_700_000_000_000,
    });

    const got = await readAnalysisState(bookDir);
    expect(got).not.toBeNull();
    expect(got).toMatchObject({
      manuscriptId: 'm_test',
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.42,
      state: 'running',
      lastTickAt: 1_700_000_000_000,
    });
    /* writtenAt is stamped by the writer at write time. Must be a
       number, must be ≤ now. */
    expect(typeof got!.writtenAt).toBe('number');
    expect(got!.writtenAt).toBeLessThanOrEqual(Date.now());
  });

  it('writeAnalysisState lands on disk under .audiobook/analysis-state.json', async () => {
    await writeAnalysisState(bookDir, {
      manuscriptId: 'm_test',
      phaseId: 0,
      phaseLabel: 'Detecting characters',
      phaseProgress: 0.1,
      state: 'paused',
      lastTickAt: Date.now(),
    });
    /* Read raw to assert the file path the discovery endpoint will
       look up — guards against a future rename that breaks the
       endpoint without touching this test. */
    const raw = readFileSync(analysisStateJsonPath(bookDir), 'utf8');
    const parsed = JSON.parse(raw) as AnalysisStateFile;
    expect(parsed.state).toBe('paused');
    expect(parsed.manuscriptId).toBe('m_test');
  });

  it('writeAnalysisState trims haltReason to 256 chars so the file does not bloat on a stack trace', async () => {
    const long = 'X'.repeat(1024);
    await writeAnalysisState(bookDir, {
      manuscriptId: 'm_test',
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.5,
      state: 'halted',
      haltCode: 'attribution_drift',
      haltReason: long,
      lastTickAt: Date.now(),
    });
    const got = await readAnalysisState(bookDir);
    expect(got!.haltReason).toHaveLength(256);
    expect(got!.haltReason).toBe('X'.repeat(256));
  });

  it('writeAnalysisState preserves haltCode without trimming', async () => {
    await writeAnalysisState(bookDir, {
      manuscriptId: 'm_test',
      phaseId: 0,
      phaseLabel: 'Detecting characters',
      phaseProgress: 0.2,
      state: 'halted',
      haltCode: 'cast_incomplete',
      haltReason: 'short',
      lastTickAt: Date.now(),
    });
    const got = await readAnalysisState(bookDir);
    expect(got!.haltCode).toBe('cast_incomplete');
    expect(got!.haltReason).toBe('short');
  });

  it('deleteAnalysisState removes the file when present', async () => {
    await writeAnalysisState(bookDir, {
      manuscriptId: 'm_test',
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.7,
      state: 'running',
      lastTickAt: Date.now(),
    });
    expect(existsSync(analysisStateJsonPath(bookDir))).toBe(true);

    await deleteAnalysisState(bookDir);
    expect(existsSync(analysisStateJsonPath(bookDir))).toBe(false);
  });

  it('writeAnalysisState then deleteAnalysisState called back to back land in call order', async () => {
    /* #3435 (C19) — a running snapshot written just before endJob's terminal
       delete must not land after it and leave a stale `running` file behind. */
    const write = writeAnalysisState(bookDir, {
      manuscriptId: 'm_test',
      phaseId: 1,
      phaseLabel: 'Parsing and attribution',
      phaseProgress: 0.5,
      state: 'running',
      lastTickAt: Date.now(),
    });
    const del = deleteAnalysisState(bookDir);
    await Promise.all([write, del]);
    expect(existsSync(analysisStateJsonPath(bookDir))).toBe(false);
  });

  it('deleteAnalysisState is a no-op when the file is already missing', async () => {
    /* Idempotent — never throws. Mirrors the endJob path where we
       fire deleteAnalysisState whether or not a snapshot was ever
       written (Phase 2 only runs once Phase 0/1 both complete, but
       a fresh manuscript with zero prior writes still hits this). */
    await expect(deleteAnalysisState(bookDir)).resolves.toBeUndefined();
  });

  it('engine field round-trips so the reverse-direction guard sees the right engine on cold-boot', async () => {
    /* Without engine in the persisted file, the cold-boot rehydrated
       AnalysisPill would carry engine: undefined and the reverse-
       direction local-analyzer guard
       (`src/hooks/use-reverse-local-analyzer-guard.tsx`) would not
       prompt before a TTS-start — even when the paused analysis was
       on the local Qwen engine that competes for GPU. */
    await writeAnalysisState(bookDir, {
      manuscriptId: 'm_test',
      phaseId: 0,
      phaseLabel: 'Detecting characters',
      phaseProgress: 0.3,
      state: 'running',
      engine: 'local',
      lastTickAt: Date.now(),
    });
    const got = await readAnalysisState(bookDir);
    expect(got!.engine).toBe('local');
  });

  it('round-trips the model and the phase it was reported for (#5156)', async () => {
    await writeAnalysisState(bookDir, {
      manuscriptId: 'm_test',
      phaseId: 2,
      phaseLabel: 'Finalising',
      phaseProgress: 0.1,
      state: 'paused',
      model: 'm1',
      modelPhaseId: 1,
      lastTickAt: Date.now(),
    });
    const got = await readAnalysisState(bookDir);
    expect(got).toMatchObject({ model: 'm1', modelPhaseId: 1 });
  });

  it('readAnalysisState returns null when the file is malformed JSON', async () => {
    /* OneDrive interrupted us mid-write, or a tester edited the file
       by hand. Caller should treat as "no state" rather than 500. */
    const fsMod = await import('node:fs/promises');
    await fsMod.writeFile(analysisStateJsonPath(bookDir), '{ not valid', 'utf8');
    const got = await readAnalysisState(bookDir);
    expect(got).toBeNull();
  });
});

/* #3004 — the last-outcome file feeding the analysis rejoin-miss signal.
   Deliberately separate from analysis-state.json above: this file is never
   deleted on success (the whole point is to answer "what did the job that
   used to be here end with"), so its round-trip + malformed-JSON contract
   is worth its own describe block rather than folding into the state tests. */
describe('analysis-last-outcome store (#3004)', () => {
  it('readAnalysisLastOutcome returns null when no file exists', async () => {
    const got = await readAnalysisLastOutcome(bookDir);
    expect(got).toBeNull();
  });

  it('writeAnalysisLastOutcome then readAnalysisLastOutcome round-trips an error outcome', async () => {
    await writeAnalysisLastOutcome(bookDir, {
      manuscriptId: 'm_test',
      kind: 'error',
      code: 'attribution_drift',
      message: 'drift exceeded threshold',
    });
    const got = await readAnalysisLastOutcome(bookDir);
    expect(got).not.toBeNull();
    expect(got).toMatchObject({
      manuscriptId: 'm_test',
      kind: 'error',
      code: 'attribution_drift',
      message: 'drift exceeded threshold',
    });
    expect(typeof got!.endedAt).toBe('number');
    expect(got!.endedAt).toBeLessThanOrEqual(Date.now());
  });

  it('round-trips a clean success outcome distinctly from an error', async () => {
    /* The whole point of this file: a caller must be able to tell "it
       already finished successfully" apart from "it crashed" — not just
       "it's gone." */
    await writeAnalysisLastOutcome(bookDir, {
      manuscriptId: 'm_test',
      kind: 'result',
    });
    const got = await readAnalysisLastOutcome(bookDir);
    expect(got!.kind).toBe('result');
    expect(got!.code).toBeUndefined();
  });

  it('lands on disk under .audiobook/analysis-last-outcome.json', async () => {
    await writeAnalysisLastOutcome(bookDir, { manuscriptId: 'm_test', kind: 'result' });
    const raw = readFileSync(analysisLastOutcomeJsonPath(bookDir), 'utf8');
    const parsed = JSON.parse(raw) as { manuscriptId: string; kind: string };
    expect(parsed.manuscriptId).toBe('m_test');
    expect(parsed.kind).toBe('result');
  });

  it('a later write overwrites the earlier outcome (only the LAST one matters)', async () => {
    await writeAnalysisLastOutcome(bookDir, {
      manuscriptId: 'm_test',
      kind: 'error',
      code: 'aborted',
    });
    await writeAnalysisLastOutcome(bookDir, { manuscriptId: 'm_test', kind: 'result' });
    const got = await readAnalysisLastOutcome(bookDir);
    expect(got!.kind).toBe('result');
  });

  it('trims message to 256 chars so the file does not bloat on a stack trace', async () => {
    const long = 'Y'.repeat(1024);
    await writeAnalysisLastOutcome(bookDir, {
      manuscriptId: 'm_test',
      kind: 'error',
      code: 'unknown_manuscript',
      message: long,
    });
    const got = await readAnalysisLastOutcome(bookDir);
    expect(got!.message).toHaveLength(256);
    expect(got!.message).toBe('Y'.repeat(256));
  });

  it('readAnalysisLastOutcome returns null when the file is malformed JSON', async () => {
    const fsMod = await import('node:fs/promises');
    await fsMod.writeFile(analysisLastOutcomeJsonPath(bookDir), '{ not valid', 'utf8');
    const got = await readAnalysisLastOutcome(bookDir);
    expect(got).toBeNull();
  });
});
