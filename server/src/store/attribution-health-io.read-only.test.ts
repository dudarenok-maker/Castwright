/* #5586 — `resolveAttributionState` is the read path behind
   scripts/measure-attribution.mjs, which promises to only read the workspace.
   The book must sit inside a real workspace tree: a manuscript lookup there
   runs the scan's lazy heal, which rewrites state.json and rotates its
   backups. */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SentenceOutput } from '../handoff/schemas.js';

const AUTHOR = 'Read Only';
const SERIES = 'Standalones';
const TITLE = 'Read Only Book';
const MANUSCRIPT_ID = `m_attribution_read_only_${process.pid}_${Date.now()}`;
const MANUSCRIPT = '# Глава первая\n\n— Ничего нет, — сказал Егор.\n\n— Значит, ищем дальше.\n';

let workspaceRoot: string;
let bookDir: string;

beforeAll(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'attribution-read-only-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
});

afterAll(async () => {
  const { clearAnalysisCache } = await import('./analysis-cache.js');
  await clearAnalysisCache(MANUSCRIPT_ID);
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true });
  delete process.env.WORKSPACE_DIR;
});

/* A rendered chapter whose state.json row predates the take fields, so the
   scan's heal has something to fill from the segments file. */
beforeEach(async () => {
  const { removeManuscript } = await import('./manuscripts.js');
  const { saveAnalysisCache } = await import('./analysis-cache.js');
  const { makeBookId } = await import('../workspace/paths.js');
  removeManuscript(MANUSCRIPT_ID);
  rmSync(bookDir, { recursive: true, force: true });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.md'), MANUSCRIPT);
  const state = JSON.stringify({
    bookId: makeBookId(AUTHOR, SERIES, TITLE),
    manuscriptId: MANUSCRIPT_ID,
    title: TITLE,
    author: AUTHOR,
    series: SERIES,
    seriesPosition: null,
    isStandalone: true,
    manuscriptFile: 'manuscript.md',
    language: 'ru',
    castConfirmed: true,
    chapters: [{ id: 1, title: 'Глава первая', slug: '01-glava', uuid: 'u-glava-1' }],
    coverGradient: ['#000', '#fff'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  writeFileSync(join(bookDir, '.audiobook', 'state.json'), state);
  writeFileSync(join(bookDir, '.audiobook', 'state.json.bak.1'), state);
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({ characters: [{ id: 'egor', name: 'Егор', role: 'Boy', color: '#111' }] }),
  );
  writeFileSync(
    join(bookDir, 'audio', '01-glava.segments.json'),
    JSON.stringify({ durationSec: 12, modelKey: 'kokoro-v1', segments: [] }),
  );
  await saveAnalysisCache(MANUSCRIPT_ID, {
    chapters: {
      1: [
        { id: 1, chapterId: 1, characterId: 'egor', text: '— Ничего нет,' },
        { id: 2, chapterId: 1, characterId: 'narrator', text: '— сказал Егор.' },
        { id: 3, chapterId: 1, characterId: 'egor', text: '— Значит, ищем дальше.' },
      ] as SentenceOutput[],
    },
  });
});

/** Every file under `dir`, with its bytes and mtime. */
function snapshot(dir: string): Record<string, { bytes: string; mtimeMs: number }> {
  const out: Record<string, { bytes: string; mtimeMs: number }> = {};
  for (const entry of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (!stat.isFile()) continue;
    out[entry.replaceAll('\\', '/')] = { bytes: readFileSync(path, 'utf8'), mtimeMs: stat.mtimeMs };
  }
  return out;
}

describe('resolveAttributionState — writes nothing under the book folder (#5586)', () => {
  it('leaves every file byte- and mtime-identical on a book the scan would heal', async () => {
    const { resolveAttributionState } = await import('./attribution-health-io.js');
    const before = snapshot(bookDir);

    const result = await resolveAttributionState(bookDir);

    expect(snapshot(bookDir)).toEqual(before);
    // The manuscript was really read — otherwise "no write" would be vacuous.
    expect(result.state).toBe('ok');
    expect(result.measurement?.spokenTotal).toBeGreaterThan(0);
  });

  it('measures a healed book the same as through the hydrating lookup', async () => {
    const { resolveAttributionState } = await import('./attribution-health-io.js');
    const { getOrHydrateManuscript, removeManuscript } = await import('./manuscripts.js');
    // Heals state.json and leaves the hydrated record in the in-memory store.
    expect(await getOrHydrateManuscript(MANUSCRIPT_ID)).toBeDefined();
    const viaLookup = await resolveAttributionState(bookDir);
    removeManuscript(MANUSCRIPT_ID);

    const fromBookDir = await resolveAttributionState(bookDir);

    expect(fromBookDir).toEqual(viaLookup);
    expect(fromBookDir.measurement?.spokenTotal).toBeGreaterThan(0);
  });
});
