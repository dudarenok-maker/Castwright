/* Expected spoken duration of a text, per script. Shared by the per-segment QA
   (`segment-qa.ts`) and the chapter-level duration check (`routes/generation.ts`
   feeding `audio-qa.ts`) so the two can never disagree on the rate (#5578).

   Latin text: ~150 wpm at ~5.5 chars/word incl. spaces = ~14 chars/s.

   CJK text (Han, kana, Hangul, CJK symbols/punctuation, full-width forms — the
   same ranges as the sidecar's `_QWEN_CJK_RE`): one character is about one
   syllable, and a normal Mandarin read runs ~3.5-5.5 chars/s (Japanese kana run
   faster, ~6-8, but kanji-mixed text lands near the same band). 14 chars/s
   would expect a 40-char line in 2.9 s, so every normal take read ~3x "too
   long" and was re-recorded. 5 sits above the observed band's centre: a slow
   3.5 chars/s read is ratio 1.43 and a fast 5.5 is 0.91 — both inside the QA's
   0.4/0.5 min and 2.5 max ratios, and even a 12 chars/s read stays above the
   0.4 floor. Coarse on purpose, like the Latin figure. */
export const QA_LATIN_CHARS_PER_SEC = 14;
export const QA_CJK_CHARS_PER_SEC = 5;

const CJK_RE = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

/** Expected seconds to speak `text`: CJK characters at `QA_CJK_CHARS_PER_SEC`,
    everything else at `QA_LATIN_CHARS_PER_SEC`. 0 for empty text. */
export function expectedSpeechSec(text: string): number {
  const nCjk = text.match(CJK_RE)?.length ?? 0;
  const nOther = text.length - nCjk;
  return nCjk / QA_CJK_CHARS_PER_SEC + nOther / QA_LATIN_CHARS_PER_SEC;
}
