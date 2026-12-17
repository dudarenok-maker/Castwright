/* #4167, as the commit protocol subsumes it (#4320) — a finalize that does not
   commit leaves no staged `<slug>.next-<takeId>.*` part (and no scratch file),
   best-effort, never masking the original error. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EmbeddingRow } from './render-integrity/embeddings-io.js';

/* A staged part whose write fails: the part name's tail, or null. */
const failStaged = { tail: null as string | null, message: '' };
const failUnlink = { on: false };
/* A rename whose SOURCE matches fails, with this code. */
const failRename = { source: null as RegExp | null, code: 'EXDEV', hits: 0 };
const failStateWrite = { on: false };
const scratchDirs: string[] = [];

vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../workspace/state-io.js')>();
  return {
    ...real,
    writeJsonAtomic: vi.fn(async (...args: Parameters<typeof real.writeJsonAtomic>) => {
      if (failStateWrite.on && String(args[0]).endsWith('state.json')) {
        throw new Error('EPERM: injected state write failure');
      }
      return real.writeJsonAtomic(...args);
    }),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    mkdtemp: vi.fn(async (prefix: string) => {
      const dir = await real.mkdtemp(prefix);
      scratchDirs.push(dir);
      return dir;
    }),
    open: vi.fn(async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      const path = String(args[0]);
      if (failStaged.tail !== null && path.includes('.next-') && path.endsWith(failStaged.tail)) {
        // A part-way write: a few bytes reach the staged name, then the write fails.
        handle.writeFile = (async () => {
          await handle.write(Buffer.from('partial'));
          throw new Error(failStaged.message);
        }) as typeof handle.writeFile;
      }
      return handle;
    }),
    unlink: vi.fn(async (...args: Parameters<typeof real.unlink>) => {
      if (failUnlink.on && String(args[0]).includes('.next-')) {
        throw new Error('injected unlink failure');
      }
      return real.unlink(...args);
    }),
    rename: vi.fn(async (...args: Parameters<typeof real.rename>) => {
      if (failRename.source?.test(String(args[0]))) {
        failRename.hits += 1;
        throw Object.assign(new Error(`${failRename.code}: injected rename failure`), {
          code: failRename.code,
        });
      }
      return real.rename(...args);
    }),
  };
});

const AUTHOR = 'Tmp Author';
const SERIES = 'Standalones';
const TITLE = 'Tmp Story';
const SLUG = 'chapter-one';
const SR = 8_000;

function tone(durationSec: number, amp: number): Buffer {
  const n = Math.round(durationSec * SR);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) {
    buf.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 180 * i) / SR)), i * 2);
  }
  return buf;
}
const vec = (theta: number) => Float32Array.from([Math.cos(theta), Math.sin(theta), 0, 0, 0, 0, 0, 0]);

let workspaceRoot: string;
let bookDir: string;
let audioRoot: string;
let bookId: string;

beforeEach(async () => {
  failStaged.tail = null;
  failUnlink.on = false;
  failRename.source = null;
  failRename.code = 'EXDEV';
  failRename.hits = 0;
  failStateWrite.on = false;
  scratchDirs.length = 0;
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-tmp-cleanup-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { makeBookId, castJsonPath } = await import('../workspace/paths.js');
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  audioRoot = join(bookDir, 'audio');
  mkdirSync(audioRoot, { recursive: true });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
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
      chapters: [{ id: 1, title: 'Chapter 1', slug: SLUG, duration: '0:00' }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(
    castJsonPath(bookDir),
    JSON.stringify({ characters: [{ id: 'mairin', name: 'Mairin', gender: 'female', attributes: [] }] }),
  );
});

afterEach(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const leftovers = () => readdirSync(audioRoot).filter((f) => /\.(tmp|next|discard)-/.test(f));

function baseInput() {
  const segs = Array.from({ length: 3 }, (_, i) => ({
    groupIndex: i,
    characterId: 'mairin',
    sentenceIds: [i],
    startSec: i,
    endSec: i + 1,
    voiceName: 'v-old',
  }));
  const rows: EmbeddingRow[] = segs.map((s, i) => ({ characterId: 'mairin', sentenceIds: s.sentenceIds, vec: vec(0.1 * i) }));
  return {
    bookId,
    bookDir,
    chapter: { id: 1, slug: SLUG, title: 'Chapter 1' },
    pcm: tone(3.0, 12000),
    sampleRate: SR,
    durationSec: 3.0,
    segments: segs,
    cast: [{ id: 'mairin', name: 'Mairin', gender: 'female' as const, attributes: [] }],
    castIdHistory: { schema: 1, supersededBy: {} } as const,
    defaultEngine: 'kokoro' as const,
    modelKey: 'kokoro-v1' as const,
    audioFormat: 'mp3' as const,
    resynthesizedIndices: 'all' as const,
    embeddings: rows,
  };
}

const finalize = async (input = baseInput()) => {
  const { finalizeChapterAudioWrite } = await import('../test-utils/finalize-chapter-audio-write.js');
  return finalizeChapterAudioWrite(input);
};

describe('finalizeChapterAudioWrite staged-file cleanup (#4167, #4320)', () => {
  it('T1: a throw while staging a later part leaves no staged file and no live audio', async () => {
    Object.assign(failStaged, { tail: '.embeddings.json', message: 'EPERM: injected embeddings write failure' });
    await expect(finalize()).rejects.toThrow(/injected embeddings write failure/);
    expect(leftovers()).toEqual([]);
    expect(existsSync(join(audioRoot, `${SLUG}.mp3`))).toBe(false);
  });

  it('T2: a failing cleanup never masks the original error and is warned about', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    Object.assign(failStaged, { tail: '.embeddings.json', message: 'EPERM: injected embeddings write failure' });
    failUnlink.on = true;
    try {
      let caught: Error | undefined;
      try {
        await finalize();
      } catch (e) {
        caught = e as Error;
      }
      expect(caught).toBeDefined();
      expect(caught!.message).toMatch(/injected embeddings write failure/);
      expect(caught!.message).not.toContain('injected unlink failure');
      expect(
        warn.mock.calls.some((c) => String(c[0]).includes(SLUG) && String(c[0]).includes('injected unlink failure')),
      ).toBe(true);
      expect(leftovers().length).toBeGreaterThan(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('T3: success path: live audio exists, no leftovers, result shape intact', async () => {
    const result = await finalize();
    expect(existsSync(join(audioRoot, `${SLUG}.mp3`))).toBe(true);
    expect(leftovers()).toEqual([]);
    expect(result.segmentCount).toBe(3);
    expect(result.durationSec).toBeGreaterThan(0);
    expect(result).toHaveProperty('audioQa');
    expect(result).toHaveProperty('audioModelKey');
    expect(result).toHaveProperty('audioEngines');
    // The loudness scratch copy lives outside the book and is removed.
    expect(scratchDirs.length).toBeGreaterThan(0);
    expect(scratchDirs.filter((d) => existsSync(d))).toEqual([]);
    expect(scratchDirs.filter((d) => d.startsWith(bookDir))).toEqual([]);
  });

  it('T4: a failing audio install rolls back and removes the staged set', async () => {
    failRename.source = /\.next-[a-z2-7]+\.mp3$/;
    await expect(finalize()).rejects.toThrow(/injected rename failure/);
    expect(failRename.hits).toBe(1);
    expect(existsSync(join(audioRoot, `${SLUG}.mp3`))).toBe(false);
    expect(readdirSync(audioRoot)).toEqual([]);
  });

  it('T5: a throw AFTER the install leaves the live audio in place and no staged files', async () => {
    failStateWrite.on = true;
    await expect(finalize()).rejects.toThrow(/injected state write failure/);
    expect(existsSync(join(audioRoot, `${SLUG}.mp3`))).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it('T6: a staged audio write that fails part-way (ENOSPC) removes the partial file and rethrows', async () => {
    Object.assign(failStaged, { tail: '.mp3', message: 'ENOSPC: injected audio write failure' });
    await expect(finalize()).rejects.toThrow(/ENOSPC: injected audio write failure/);
    expect(readdirSync(audioRoot)).toEqual([]);
  });

  it('T7: a held live file rolls back, removes the staged set and fails with the curated sentence', async () => {
    await finalize();
    const before = readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8');
    const { TAKE_REPAIR_PENDING_ERROR } = await import('../workspace/chapter-take.js');
    Object.assign(failRename, { source: /chapter-one\.mp3$/, code: 'EBUSY' });
    await expect(finalize()).rejects.toThrow(TAKE_REPAIR_PENDING_ERROR);
    expect(failRename.hits).toBeGreaterThan(0);
    expect(leftovers()).toEqual([]);
    expect(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8')).toBe(before);
  }, 30_000);
});
