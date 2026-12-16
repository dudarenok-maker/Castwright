/* Unit tests for the shared voice-sample cache primitives. The voice-sample
   player and the Qwen design route both depend on voiceSampleFileName +
   buildSampleText producing identical output for identical inputs — that's
   the contract that makes "design preview" and "Play 12s" one synthesis. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSampleText,
  djb2,
  purgeVoiceSamples,
  sampleScopeForCharacter,
  voiceSampleFileName,
  voiceSamplePublicUrl,
} from './voice-sample-cache.js';
import type { VoiceLike } from './voice-mapping.js';

const VOICE: VoiceLike = { id: 'v_x', character: 'Halloran', attributes: ['Male', 'Gruff'] };

describe('sampleScopeForCharacter', () => {
  it('keys on the persisted voiceId', () => {
    expect(sampleScopeForCharacter({ id: 'corvin', voiceId: 'corvin' }, 'book-1')).toBe('corvin');
  });

  it('bug #1411: book-scopes the char-namespaced fallback for a voiceId-less character', () => {
    expect(sampleScopeForCharacter({ id: 'narrator' }, 'book-alpha')).toBe(
      'char-book-alpha__narrator',
    );
    expect(sampleScopeForCharacter({ id: 'narrator' }, 'book-beta')).toBe(
      'char-book-beta__narrator',
    );
    expect(sampleScopeForCharacter({ id: 'narrator' }, 'book-alpha')).not.toBe(
      sampleScopeForCharacter({ id: 'narrator' }, 'book-beta'),
    );
  });
});

describe('djb2', () => {
  it('is stable for realistic ids (the clamp never affects short inputs)', () => {
    expect(djb2('qwen-wren__angry')).toBe(djb2('qwen-wren__angry'));
    expect(typeof djb2('x')).toBe('number');
    expect(djb2('a')).not.toBe(djb2('b'));
  });
});

describe('buildSampleText', () => {
  it('returns the longest evidence quote, smart-quotes stripped', () => {
    const short = 'Aye.';
    const long = '“Hard to starboard, and not a word from any of you until it is done.”';
    expect(buildSampleText(VOICE, { evidence: [short, long] })).toBe(
      'Hard to starboard, and not a word from any of you until it is done.',
    );
  });

  it('uses a short real quote verbatim — never pads or fabricates', () => {
    expect(buildSampleText(VOICE, { evidence: ['Aye.', 'No, sir.'] })).toBe('No, sir.');
  });

  it('caps an over-long quote at 320 chars', () => {
    const huge = 'x'.repeat(500);
    expect(buildSampleText(VOICE, { evidence: [huge] })).toHaveLength(320);
  });

  it('treats whitespace / quote-mark-only entries as empty', () => {
    const text = buildSampleText(VOICE, { evidence: ['  ', '“”', '\n'] });
    expect(text.startsWith("Hello. I'm Halloran.")).toBe(true);
  });

  it('falls back to the canned script only when evidence is genuinely empty', () => {
    const text = buildSampleText(VOICE, { evidence: [] });
    expect(text.startsWith("Hello. I'm Halloran. Male, Gruff.")).toBe(true);
  });
});

describe('voiceSampleFileName', () => {
  const base = {
    cacheScope: 'char-marlow',
    modelKey: 'qwen3-tts-0.6b' as const,
    text: 'Hard to starboard.',
    voiceName: 'qwen-v_marlow',
  };

  it('is deterministic for identical inputs', () => {
    expect(voiceSampleFileName(base)).toBe(voiceSampleFileName({ ...base }));
  });

  it('matches the documented <scope>-<modelKey>-<hash>.mp3 shape', () => {
    expect(voiceSampleFileName(base)).toMatch(/^char-marlow-qwen3-tts-0\.6b-[a-z0-9]+\.mp3$/);
  });

  it('changes when any of scope / modelKey / text / voiceName change', () => {
    const f0 = voiceSampleFileName(base);
    expect(voiceSampleFileName({ ...base, cacheScope: 'char-other' })).not.toBe(f0);
    expect(voiceSampleFileName({ ...base, modelKey: 'kokoro-v1' })).not.toBe(f0);
    expect(voiceSampleFileName({ ...base, text: 'A different line.' })).not.toBe(f0);
    expect(voiceSampleFileName({ ...base, voiceName: 'qwen-v_oduvan' })).not.toBe(f0);
  });

  it('keeps an ASCII filename for a non-Latin (Cyrillic) scope, no collision (plan 219)', () => {
    const anna = voiceSampleFileName({ ...base, cacheScope: 'v_анна' });
    const maria = voiceSampleFileName({ ...base, cacheScope: 'v_мария' });
    // Filename is ASCII-safe (no raw Cyrillic) …
    expect(anna).toMatch(/^[A-Za-z0-9_.-]+\.mp3$/);
    // … and two distinct Cyrillic scopes don't collapse to the same file.
    expect(anna).not.toBe(maria);
    // Deterministic.
    expect(voiceSampleFileName({ ...base, cacheScope: 'v_анна' })).toBe(anna);
  });

  it('leaves an already-ASCII scope filename byte-identical (back-compat)', () => {
    expect(voiceSampleFileName(base)).toMatch(/^char-marlow-/);
  });

  it('fs-38 Wave 1: an omitted contentToken matches the EXACT legacy filename (backward-compat snapshot, captured before contentToken existed)', () => {
    expect(voiceSampleFileName(base)).toBe('char-marlow-qwen3-tts-0.6b-klrjwe.mp3');
  });

  it('fs-38 Wave 1: a different contentToken yields a different filename than the omitted-token (legacy) call', () => {
    const legacy = voiceSampleFileName(base);
    const withToken = voiceSampleFileName(base, 'library-uuid-1');
    expect(withToken).not.toBe(legacy);
    expect(withToken).toMatch(/^char-marlow-qwen3-tts-0\.6b-[a-z0-9]+\.mp3$/);
  });

  it('fs-38 Wave 1: contentToken is deterministic and distinguishes two distinct tokens', () => {
    expect(voiceSampleFileName(base, 'tok-a')).toBe(voiceSampleFileName(base, 'tok-a'));
    expect(voiceSampleFileName(base, 'tok-a')).not.toBe(voiceSampleFileName(base, 'tok-b'));
  });

  it('the design route and the player land on the SAME filename for the same inputs', () => {
    /* The design route passes voiceName = deriveQwenVoiceId; the player passes
       voiceName = pickVoiceForEngine('qwen', …) = the same override id. text is
       buildSampleText(...) on both sides. This is the one-pass invariant. */
    const evidence = ['“Hard to starboard,” he said.', 'Aye.'];
    const text = buildSampleText(VOICE, { evidence });
    const fromDesign = voiceSampleFileName({
      cacheScope: 'char-halloran',
      modelKey: 'qwen3-tts-0.6b',
      text,
      voiceName: 'qwen-v_halloran',
    });
    const fromPlayer = voiceSampleFileName({
      cacheScope: 'char-halloran',
      modelKey: 'qwen3-tts-0.6b',
      text: buildSampleText(VOICE, { evidence }),
      voiceName: 'qwen-v_halloran',
    });
    expect(fromDesign).toBe(fromPlayer);
  });
});

describe('purgeVoiceSamples', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cw-voice-samples-'));
    process.env.VOICE_SAMPLE_AUDIO_DIR = dir;
  });

  afterEach(() => {
    delete process.env.VOICE_SAMPLE_AUDIO_DIR;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("fs-38 Wave 1: removes only the target scope's cached sample files, leaving other scopes untouched", () => {
    writeFileSync(join(dir, 'lib-uuid-1-qwen3-tts-0.6b-abcd1234.mp3'), '');
    writeFileSync(join(dir, 'lib-uuid-1-kokoro-v1-ffff0000.mp3'), '');
    writeFileSync(join(dir, 'lib-uuid-2-qwen3-tts-0.6b-9999zzzz.mp3'), '');
    writeFileSync(join(dir, 'not-a-sample.txt'), '');

    purgeVoiceSamples('lib-uuid-1');

    const remaining = readdirSync(dir);
    expect(remaining).toContain('lib-uuid-2-qwen3-tts-0.6b-9999zzzz.mp3');
    expect(remaining).toContain('not-a-sample.txt');
    expect(remaining).not.toContain('lib-uuid-1-qwen3-tts-0.6b-abcd1234.mp3');
    expect(remaining).not.toContain('lib-uuid-1-kokoro-v1-ffff0000.mp3');
  });

  it('fs-38 Wave 1: is a no-op when the audio dir does not exist', () => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    expect(() => purgeVoiceSamples('lib-uuid-1')).not.toThrow();
  });
});

describe('djb2 + voiceSamplePublicUrl', () => {
  it('djb2 is deterministic and non-negative', () => {
    expect(djb2('abc')).toBe(djb2('abc'));
    expect(djb2('abc')).toBeGreaterThanOrEqual(0);
  });

  it('voiceSamplePublicUrl mounts under /audio/voices', () => {
    expect(voiceSamplePublicUrl('char-x-kokoro-v1-abcd.mp3')).toBe(
      '/audio/voices/char-x-kokoro-v1-abcd.mp3',
    );
  });
});
