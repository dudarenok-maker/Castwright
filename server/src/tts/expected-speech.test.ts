/* #5578 — the per-script expected-duration heuristic shared by the per-segment
   QA (segment-qa.ts) and the chapter-level duration check (routes/generation.ts
   feeding audio-qa.ts). CJK text reads at ~5 chars/s, Latin at ~14. */

import { describe, it, expect } from 'vitest';
import {
  expectedSpeechSec,
  QA_CJK_CHARS_PER_SEC,
  QA_LATIN_CHARS_PER_SEC,
} from './expected-speech.js';
import { evaluateChapterQa } from './audio-qa.js';

describe('expectedSpeechSec', () => {
  it('uses 14 chars/s for Latin text (unchanged behaviour)', () => {
    expect(QA_LATIN_CHARS_PER_SEC).toBe(14);
    expect(expectedSpeechSec('x'.repeat(140))).toBeCloseTo(10, 6);
  });

  it('uses the CJK rate for Han, kana, Hangul and full-width punctuation', () => {
    expect(expectedSpeechSec('你'.repeat(50))).toBeCloseTo(50 / QA_CJK_CHARS_PER_SEC, 6);
    expect(expectedSpeechSec('ひらがなカタカナ')).toBeCloseTo(8 / QA_CJK_CHARS_PER_SEC, 6);
    expect(expectedSpeechSec('안녕하세요')).toBeCloseTo(5 / QA_CJK_CHARS_PER_SEC, 6);
    expect(expectedSpeechSec('你好，世界。')).toBeCloseTo(6 / QA_CJK_CHARS_PER_SEC, 6);
  });

  it('splits a mixed line per character', () => {
    expect(expectedSpeechSec('你好 hello')).toBeCloseTo(2 / QA_CJK_CHARS_PER_SEC + 6 / 14, 6);
  });

  it('is zero for empty text', () => {
    expect(expectedSpeechSec('')).toBe(0);
  });
});

describe('chapter-level duration check on a per-script expectation', () => {
  const chapter = (text: string, durationSec: number) =>
    evaluateChapterQa({
      durationSec,
      expectedSec: expectedSpeechSec(text),
      lufs: -16,
      truePeakDb: -1.5,
    });

  it('passes a normal-rate zh chapter (4.5 chars/s)', () => {
    const text = '你'.repeat(900);
    expect(chapter(text, 900 / 4.5).status).toBe('ok');
  });

  it('passes a fast zh chapter (5.5 chars/s) and a slow one (3.5 chars/s)', () => {
    const text = '你'.repeat(900);
    expect(chapter(text, 900 / 5.5).status).toBe('ok');
    expect(chapter(text, 900 / 3.5).status).toBe('ok');
  });

  it('still flags a runaway zh chapter', () => {
    expect(chapter('你'.repeat(900), 900).status).toBe('suspect');
  });

  it('keeps a Latin chapter at 14 chars/s', () => {
    const text = 'x'.repeat(1400);
    expect(chapter(text, 100).status).toBe('ok');
    expect(chapter(text, 300).status).toBe('suspect');
  });
});
