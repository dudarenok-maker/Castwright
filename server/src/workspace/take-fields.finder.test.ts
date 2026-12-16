/* findChapterAudio / chapterAudioExists (now in take-fields.ts, #4335) — multi-format locator (plan 72
   widened from MP3-only to MP3/M4A/Ogg). The plan-39 contract still
   holds: legacy `.wav` files on disk are invisible. A future contributor
   re-introducing a wav branch must trip this regression. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findChapterAudio, chapterAudioExists } from './take-fields.js';

let workdir: string;

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), 'take-fields-finder-test-'));
});

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('findChapterAudio', () => {
  it('returns the mp3 descriptor when <slug>.mp3 exists on disk', async () => {
    await writeFile(join(workdir, 'ch01.mp3'), 'fake-mp3');
    const result = findChapterAudio(workdir, 'ch01');
    expect(result).not.toBeNull();
    expect(result?.ext).toBe('mp3');
    expect(result?.mime).toBe('audio/mpeg');
    expect(result?.urlSuffix).toBe('audio.mp3');
    expect(result?.path).toBe(join(workdir, 'ch01.mp3'));
  });

  it('returns null when only a legacy .wav exists (post-plan-39, .wav is invisible)', async () => {
    await writeFile(join(workdir, 'ch01.wav'), 'fake-wav');
    expect(findChapterAudio(workdir, 'ch01')).toBeNull();
  });

  it('returns null when no audio exists for the slug', () => {
    expect(findChapterAudio(workdir, 'ch01')).toBeNull();
  });

  it('returns the m4a descriptor when <slug>.m4a exists (plan 72)', async () => {
    await writeFile(join(workdir, 'ch01.m4a'), 'fake-m4a');
    const result = findChapterAudio(workdir, 'ch01');
    expect(result).not.toBeNull();
    expect(result?.ext).toBe('m4a');
    expect(result?.mime).toBe('audio/mp4');
    expect(result?.urlSuffix).toBe('audio.m4a');
    expect(result?.path).toBe(join(workdir, 'ch01.m4a'));
  });

  it('returns the ogg descriptor when <slug>.ogg exists (plan 72)', async () => {
    await writeFile(join(workdir, 'ch01.ogg'), 'fake-ogg');
    const result = findChapterAudio(workdir, 'ch01');
    expect(result).not.toBeNull();
    expect(result?.ext).toBe('ogg');
    expect(result?.mime).toBe('audio/ogg');
    expect(result?.urlSuffix).toBe('audio.ogg');
  });

  it('mp3 wins when both .mp3 and .m4a exist (legacy-first probe order)', async () => {
    await writeFile(join(workdir, 'ch01.mp3'), 'fake-mp3');
    await writeFile(join(workdir, 'ch01.m4a'), 'fake-m4a');
    const result = findChapterAudio(workdir, 'ch01');
    expect(result?.ext).toBe('mp3');
  });

  it('does NOT escape audioRoot via a path-traversal slug (CodeQL path-injection)', async () => {
    /* Plant a file one level ABOVE the audio root that a `../` slug would
       otherwise resolve to. Pre-fix, `join(root, '../evil.mp3')` reaches it
       and leaks a file outside the book's audio dir; post-fix the slug is
       sanitised to a plain in-root name that doesn't exist → null. */
    const audioRoot = join(workdir, 'audio');
    await mkdir(audioRoot, { recursive: true });
    await writeFile(join(workdir, 'evil.mp3'), 'outside-the-audio-root');

    const result = findChapterAudio(audioRoot, '../evil');
    expect(result).toBeNull();
  });

  it('sanitises a backslash-traversal slug the same way (Windows separator)', async () => {
    const audioRoot = join(workdir, 'audio');
    await mkdir(audioRoot, { recursive: true });
    await writeFile(join(workdir, 'evil.mp3'), 'outside-the-audio-root');

    expect(findChapterAudio(audioRoot, '..\\evil')).toBeNull();
  });
});

describe('chapterAudioExists', () => {
  it('returns true when <slug>.mp3 exists on disk', async () => {
    await writeFile(join(workdir, 'ch01.mp3'), '');
    expect(chapterAudioExists(workdir, 'ch01')).toBe(true);
  });

  it('returns false when only a legacy .wav exists', async () => {
    await writeFile(join(workdir, 'ch01.wav'), '');
    expect(chapterAudioExists(workdir, 'ch01')).toBe(false);
  });

  it('returns false when nothing exists for the slug', () => {
    expect(chapterAudioExists(workdir, 'ch01')).toBe(false);
  });
});
