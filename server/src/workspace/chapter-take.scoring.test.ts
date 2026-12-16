/* #4321 step 12 (spec 2026-11-13-chapter-take-lifecycle-design.md §5.A "Scoring") —
   `commitScoring`, the one writer of scoring's verdict rows and attempted markers,
   and the pre-read identity mint. Every case runs against a temp book folder. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attemptedPath, readAttempted, readVerdicts, type VerdictRow } from '../audio/render-integrity/verdicts-io.js';
import { withBookOpAtDir, type AnyBookHandle } from './book-op-lock.js';
import { commitScoring, ensureScoringIdentity, type ScoringWrite } from './chapter-take.js';

const TAKE_A = 'aaaaaaaaaaaaaaaa';
const TAKE_B = 'bbbbbbbbbbbbbbbb';
const JOURNAL = 'cccccccccccccccc';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function newBook(): string {
  const dir = mkdtempSync(join(tmpdir(), 'take-scoring-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'audio'), { recursive: true });
  return dir;
}

const file = (dir: string, name: string) => join(dir, 'audio', name);

function writeSegments(dir: string, slug: string, takeId?: string): void {
  writeFileSync(
    file(dir, `${slug}.segments.json`),
    JSON.stringify({ chapterId: 1, segments: [], ...(takeId ? { takeId } : {}) }),
  );
}

const row = (characterId: string, sentence: number): VerdictRow => ({
  characterId,
  sentenceIds: [sentence],
  verdict: 'voice-match',
  cosine: 1,
  severity: null,
  fixable: false,
  expectedEngine: 'qwen',
  renderedEngine: 'qwen',
  referenceKind: 'in-book',
  windowed: false,
});

const verdictsOf = (dir: string, slug: string) => readVerdicts(file(dir, `${slug}.render-integrity.json`));
const attemptedOf = (dir: string, slug: string) => readAttempted(attemptedPath(join(dir, 'audio'), slug));

async function inSpan<T>(dir: string, fn: (handle: AnyBookHandle) => Promise<T>): Promise<T> {
  return (await withBookOpAtDir(dir, fn)) as T;
}

const commit = (dir: string, writes: ScoringWrite[]) => inSpan(dir, (h) => commitScoring(h, writes));

describe('commitScoring', () => {
  it("writes a character's rows and the marker when the live take is the scored one, keeping other characters' rows", async () => {
    const dir = newBook();
    writeSegments(dir, 'ch1', TAKE_A);
    writeFileSync(file(dir, 'ch1.render-integrity.json'), JSON.stringify([row('other', 7), row('hero', 8)]));

    const result = await commit(dir, [
      { slug: 'ch1', scoredTakeId: TAKE_A, verdicts: { characterId: 'hero', rows: [row('hero', 1)] }, attempted: true },
    ]);

    expect(result).toEqual({ written: ['ch1'], mismatched: [], skippedJournal: [] });
    expect((await verdictsOf(dir, 'ch1'))?.map((r) => r.sentenceIds[0])).toEqual([7, 1]);
    expect(Array.isArray(JSON.parse(readFileSync(file(dir, 'ch1.render-integrity.json'), 'utf8')))).toBe(true);
    expect(await attemptedOf(dir, 'ch1')).toBe(true);
  });

  it('writes nothing for a chapter whose live take changed, and still writes the others', async () => {
    const dir = newBook();
    writeSegments(dir, 'ch1', TAKE_B);
    writeSegments(dir, 'ch2', TAKE_A);
    const write = (slug: string): ScoringWrite => ({
      slug,
      scoredTakeId: TAKE_A,
      verdicts: { characterId: 'hero', rows: [row('hero', 1)] },
      attempted: true,
    });

    const result = await commit(dir, [write('ch1'), write('ch2')]);

    expect(result).toEqual({ written: ['ch2'], mismatched: ['ch1'], skippedJournal: [] });
    expect(await verdictsOf(dir, 'ch1')).toBeNull();
    expect(await attemptedOf(dir, 'ch1')).toBe(false);
    expect(await verdictsOf(dir, 'ch2')).toHaveLength(1);
  });

  it('skips a slug that a journal in the listing names, and says so', async () => {
    const dir = newBook();
    writeSegments(dir, 'ch1', TAKE_A);
    writeSegments(dir, 'ch2', TAKE_A);
    writeFileSync(file(dir, `ch1.take-journal.${JOURNAL}.json`), '{}');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await commit(dir, [
      { slug: 'ch1', scoredTakeId: TAKE_A, attempted: true },
      { slug: 'ch2', scoredTakeId: TAKE_A, attempted: true },
    ]);

    expect(result).toEqual({ written: ['ch2'], mismatched: [], skippedJournal: ['ch1'] });
    expect(await attemptedOf(dir, 'ch1')).toBe(false);
  });

  it('matches an id-less scored take only against id-less live segments', async () => {
    const dir = newBook();
    writeSegments(dir, 'ch2', TAKE_A);

    const result = await commit(dir, [
      { slug: 'ch1', scoredTakeId: null, attempted: true }, // no segments file at all
      { slug: 'ch2', scoredTakeId: null, attempted: true }, // a take appeared since
    ]);

    expect(result).toEqual({ written: ['ch1'], mismatched: ['ch2'], skippedJournal: [] });
  });

  it('refuses a handle whose span has ended', async () => {
    const dir = newBook();
    const stale = await inSpan(dir, async (h) => h);
    await expect(commitScoring(stale, [])).rejects.toThrow(/not held/);
  });
});

describe('ensureScoringIdentity', () => {
  it('mints ids for every live chapter, leaving a slug a journal names alone', async () => {
    const dir = newBook();
    for (const slug of ['ch1', 'ch2']) {
      writeFileSync(file(dir, `${slug}.mp3`), 'audio');
      writeSegments(dir, slug);
    }
    writeFileSync(file(dir, `ch2.take-journal.${JOURNAL}.json`), '{}');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await inSpan(dir, (h) => ensureScoringIdentity(h, ['ch1', 'ch2']));

    const idOf = (slug: string) => JSON.parse(readFileSync(file(dir, `${slug}.segments.json`), 'utf8')).takeId;
    expect(idOf('ch1')).toEqual(expect.any(String));
    expect(idOf('ch2')).toBeUndefined();
    expect(existsSync(file(dir, `ch2.take-journal.${JOURNAL}.json`))).toBe(true);
  });

  /* PR #5220: one chapter whose mint fails (here: its segments cannot be read) must not
     fail the whole book's score pass, as commit step 0 already tolerates (R8-2). */
  it('tolerates a chapter whose mint fails: it is logged, and the other chapters are still minted', async () => {
    const dir = newBook();
    for (const slug of ['ch1', 'ch2']) writeFileSync(file(dir, `${slug}.mp3`), 'audio');
    mkdirSync(file(dir, 'ch1.segments.json'));
    writeSegments(dir, 'ch2');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(inSpan(dir, (h) => ensureScoringIdentity(h, ['ch1', 'ch2']))).resolves.toBeUndefined();

    expect(JSON.parse(readFileSync(file(dir, 'ch2.segments.json'), 'utf8')).takeId).toEqual(expect.any(String));
    expect(warn.mock.calls.some((c) => String(c[0]).includes('ch1'))).toBe(true);
  });
});
