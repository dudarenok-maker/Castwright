import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { extractInlineEmotion, EMOTION_FROM_TAG } from './emotion-from-tags.js';

describe('fs-25 — extractInlineEmotion (legacy audio-tag retirement)', () => {
  it('maps the emotion-equivalent tags onto the enum', () => {
    expect(EMOTION_FROM_TAG.shouting).toBe('angry');
    expect(EMOTION_FROM_TAG.excited).toBe('excited');
    expect(EMOTION_FROM_TAG.whispers).toBe('whisper');
  });

  it('non-emotion tags map to null', () => {
    expect(EMOTION_FROM_TAG.emphatic).toBeNull();
    expect(EMOTION_FROM_TAG.laughs).toBeNull();
    expect(EMOTION_FROM_TAG.sighs).toBeNull();
    expect(EMOTION_FROM_TAG.hesitant).toBeNull();
  });

  it('seeds emotion from a mappable tag and strips the bracket', () => {
    expect(extractInlineEmotion('[shouting] Help!')).toEqual({ text: 'Help!', emotion: 'angry' });
    expect(extractInlineEmotion('[excited] Yes, please!')).toEqual({
      text: 'Yes, please!',
      emotion: 'excited',
    });
    expect(extractInlineEmotion('[whispers] hush now')).toEqual({
      text: 'hush now',
      emotion: 'whisper',
    });
  });

  it('strips a non-emotion tag without setting an emotion', () => {
    expect(extractInlineEmotion('[emphatic] really')).toEqual({ text: 'really', emotion: undefined });
  });

  it('never overrides an already-set emotion (manual/analyzer wins)', () => {
    expect(extractInlineEmotion('[shouting] Help!', 'sad')).toEqual({ text: 'Help!', emotion: 'sad' });
  });

  it('is idempotent on already-clean text', () => {
    expect(extractInlineEmotion('Help!')).toEqual({ text: 'Help!', emotion: undefined });
    expect(extractInlineEmotion('Help!', 'angry')).toEqual({ text: 'Help!', emotion: 'angry' });
  });

  it('takes the first MAPPABLE tag when several are present', () => {
    // [emphatic] is non-emotion (null), so the [shouting] wins.
    expect(extractInlineEmotion('[emphatic] [shouting] STOP').emotion).toBe('angry');
  });
});

describe('#6708 — a tag is cut with its own space, not the text’s', () => {
  const CASES: Array<[string, string]> = [
    ['“[excited] Run!”', '“Run!”'],
    ['He was[emphatic]  very tired of it.', 'He was very tired of it.'],
    ['“I know [sighs]” said Tom.', '“I know” said Tom.'],
    ['so [sighs] [laughs] it goes', 'so it goes'],
  ];

  it.each(CASES)('saves %j as %j', (stored, saved) => {
    expect(extractInlineEmotion(stored).text).toBe(saved);
  });

  it('is what the one-time cache migration does too', () => {
    const dir = mkdtempSync(join(tmpdir(), 'emotion-migrate-'));
    try {
      const file = join(dir, 'm.json');
      writeFileSync(
        file,
        JSON.stringify({ chapters: { 1: CASES.map(([text], i) => ({ id: i + 1, text })) } }),
      );
      const script = fileURLToPath(
        new URL('../../../scripts/migrate-emotion-from-tags.mjs', import.meta.url),
      );
      const ran = spawnSync(process.execPath, [script, '--apply'], {
        env: { ...process.env, CACHE_DIR: dir },
      });
      expect(ran.status).toBe(0);
      const cache = JSON.parse(readFileSync(file, 'utf8')) as {
        chapters: Record<string, Array<{ text: string }>>;
      };
      expect(cache.chapters['1'].map((s) => s.text)).toEqual(CASES.map(([, saved]) => saved));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
