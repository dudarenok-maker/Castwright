/* #5586 — the attribution measurement is read-only. `loadMeasurementInputs`
   must build the manuscript record from the state it already read: a book
   lookup applies the scan's lazy heal, which rewrites state.json and rotates
   its backups. The fixture is a real book in a temp workspace whose segments
   file gives that heal something to fill. */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const AUTHOR = 'Read Only';
const SERIES = 'Standalones';
const TITLE = 'Read Only Book';
const MANUSCRIPT_ID = 'm_attribution_readonly';
const RU_DIALOGUE_BODY = '— Ничего нет, — сказал Егор.\n— Значит, ищем дальше.\n';

let workspaceRoot: string;
let bookDir: string;
let statePath: string;
let state: import('../workspace/scan.js').BookStateJson;

beforeAll(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'attribution-readonly-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  statePath = join(bookDir, '.audiobook', 'state.json');
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(async () => {
  const { makeBookId, audioDir } = await import('../workspace/paths.js');
  const { removeManuscript } = await import('./manuscripts.js');
  removeManuscript(MANUSCRIPT_ID);

  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.md'), `# Alpha\n\n${RU_DIALOGUE_BODY}`);
  state = {
    bookId: makeBookId(AUTHOR, SERIES, TITLE),
    manuscriptId: MANUSCRIPT_ID,
    title: TITLE,
    author: AUTHOR,
    series: SERIES,
    seriesPosition: null,
    isStandalone: true,
    manuscriptFile: 'manuscript.md',
    castConfirmed: true,
    language: 'ru',
    chapters: [{ id: 1, title: 'Alpha', slug: '01-alpha', uuid: 'u-alpha-1' }],
    coverGradient: ['#000', '#fff'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as import('../workspace/scan.js').BookStateJson;
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({
      characters: [{ id: 'narrator', name: 'Narrator', role: 'narrator', color: '#000' }],
    }),
  );
  mkdirSync(audioDir(bookDir), { recursive: true });
  writeFileSync(
    join(audioDir(bookDir), '01-alpha.segments.json'),
    JSON.stringify({
      bookId: state.bookId,
      chapterId: 1,
      chapterTitle: 'Alpha',
      durationSec: 61,
      sampleRate: 24_000,
      modelKey: 'xtts_v2',
      synthesizedAt: '2026-10-16T00:00:00.000Z',
      qa: {
        status: 'ok',
        reasons: [],
        measuredLufs: -18,
        truePeakDb: -1,
        durationSec: 61,
        expectedSec: 60,
        checkedAt: '2026-10-16T00:00:00.000Z',
      },
      segments: [],
    }),
  );
});

/** Every file under `root`: size, mtime and content hash, keyed by relative path. */
function manifest(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()) {
    const path = join(root, rel);
    const stat = statSync(path);
    if (!stat.isFile()) continue;
    const sha = createHash('sha256').update(readFileSync(path)).digest('hex');
    out[rel] = `${stat.size} ${stat.mtimeMs} ${sha}`;
  }
  return out;
}

describe('attribution measurement is read-only (#5586)', () => {
  it('positive control: the lazy heal does rewrite this fixture', async () => {
    const { backfillAudioModelKeysFromSegments } = await import('../workspace/scan.js');
    const copyRoot = mkdtempSync(join(tmpdir(), 'attribution-readonly-copy-'));
    try {
      cpSync(bookDir, copyRoot, { recursive: true });
      const copyState = join(copyRoot, '.audiobook', 'state.json');
      const before = readFileSync(copyState);

      await backfillAudioModelKeysFromSegments(copyRoot, state);

      expect(readFileSync(copyState).equals(before)).toBe(false);
      expect(existsSync(`${copyState}.bak.1`)).toBe(true);
    } finally {
      rmSync(copyRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('changes no file under the workspace', async () => {
    const { loadMeasurementInputs, resolveAttributionState } = await import(
      './attribution-health-io.js'
    );
    const { removeManuscript } = await import('./manuscripts.js');
    const before = manifest(workspaceRoot);

    const result = await resolveAttributionState(bookDir);
    removeManuscript(MANUSCRIPT_ID);
    const inputs = await loadMeasurementInputs(bookDir);

    expect(manifest(workspaceRoot)).toEqual(before);
    expect(['ok', 'missing']).toContain(result.state);
    expect(result.measurement).not.toBeNull();
    expect(inputs.hasManuscript).toBe(true);
  });

  it('measures the same bodies as the record built from this state', async () => {
    const { loadMeasurementInputs } = await import('./attribution-health-io.js');
    const { buildManuscriptRecord } = await import('./manuscripts.js');
    const record = await buildManuscriptRecord(bookDir, state);
    expect(record).toBeDefined();

    const inputs = await loadMeasurementInputs(bookDir);

    expect(inputs.hasManuscript).toBe(true);
    expect(inputs.bodies).toEqual(
      Object.fromEntries(record!.chapterHints.map((c) => [c.id, c.body])),
    );
  });

  it('an in-memory record still wins over the one on disk', async () => {
    const { loadMeasurementInputs } = await import('./attribution-health-io.js');
    const { buildManuscriptRecord, putManuscript } = await import('./manuscripts.js');
    const record = await buildManuscriptRecord(bookDir, state);
    putManuscript({ ...record!, chapterHints: [{ id: 1, title: 'X', body: 'in-memory body' }] });

    const inputs = await loadMeasurementInputs(bookDir);

    expect(inputs.bodies).toEqual({ 1: 'in-memory body' });
  });
});
