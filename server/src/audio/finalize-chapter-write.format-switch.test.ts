/* #4319 review pass 2 — a format switch must leave exactly ONE live file, the new
   take, or (when the commit cannot deal with a stale previous) the old take
   untouched. Otherwise mp3 (probed first) serves one take against another's
   segments. Real ffmpeg, the real `finalizeChapterAudioWrite`. */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const AUTHOR = 'Switch Author';
const SERIES = 'Standalones';
const TITLE = 'Switch Story';
const SLUG = 'chapter-one';
const SR = 8_000;

let workspaceRoot: string;

function tone(sec: number): Buffer {
  const n = Math.round(sec * SR);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) buf.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 180 * i) / SR)), i * 2);
  return buf;
}

beforeAll(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-finalize-switch-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('finalize across a container switch', () => {
  it('exactly one live file exists, and a stale previous it cannot move fails the render untouched', async () => {
    const { finalizeChapterAudioWrite } = await import('../test-utils/finalize-chapter-audio-write.js');
    const { makeBookId } = await import('../workspace/paths.js');
    const { liveAudioFiles, findChapterAudio } = await import('../workspace/chapter-take.js');
    const bookId = makeBookId(AUTHOR, SERIES, TITLE);
    const bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
    const audioRoot = join(bookDir, 'audio');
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
    const render = (sec: number, audioFormat: 'mp3' | 'aac-m4a' | 'opus') =>
      finalizeChapterAudioWrite({
        bookId,
        bookDir,
        chapter: { id: 1, slug: SLUG, title: 'Chapter 1' },
        pcm: tone(sec),
        sampleRate: SR,
        durationSec: sec,
        segments: [{ groupIndex: 0, characterId: 'amy', sentenceIds: [1], startSec: 0, endSec: sec }],
        cast: [{ id: 'amy', name: 'Amy', gender: 'female' as const, attributes: [] }],
        castIdHistory: { schema: 1 as const, supersededBy: {} },
        defaultEngine: 'kokoro' as const,
        modelKey: 'kokoro-v1' as const,
        audioFormat,
        resynthesizedIndices: 'all' as const,
      });

    await render(1.0, 'mp3');
    await render(2.0, 'aac-m4a');

    expect(liveAudioFiles(audioRoot, SLUG).map((f) => f.ext)).toEqual(['m4a']);
    expect(findChapterAudio(audioRoot, SLUG)?.ext).toBe('m4a');
    expect(existsSync(join(audioRoot, `${SLUG}.previous.mp3`))).toBe(true);
    expect(JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8')).durationSec).toBe(2);

    /* A directory where a previous take's audio would be: the commit cannot deal
       with it, so it fails closed. Exactly one live file, still the last
       committed take, and nothing staged is left. */
    mkdirSync(join(audioRoot, `${SLUG}.previous.ogg`));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(render(3.0, 'opus')).rejects.toThrow();
    } finally {
      warn.mockRestore();
    }

    expect(liveAudioFiles(audioRoot, SLUG).map((f) => f.ext)).toEqual(['m4a']);
    expect(JSON.parse(readFileSync(join(audioRoot, `${SLUG}.segments.json`), 'utf8')).durationSec).toBe(2);
    expect(readdirSync(audioRoot).filter((f) => /\.(next|discard)-|take-journal/.test(f))).toEqual([]);
  }, 30_000);
});
