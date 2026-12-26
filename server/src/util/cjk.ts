/* Shared "is this a CJK character?" primitive (fs-59 W2 review follow-up,
   issue #1576). Two call sites (`analyzer/gemini.ts` token estimation and
   `analyzer/strip-front-matter.ts` narrative-line detection) each hand-rolled
   an equivalent codepoint-range regex (`[぀-ヿ㐀-䶿一-鿿]`) that had quietly
   drifted into a strict SUBSET of "CJK": it omits supplementary-plane Han,
   CJK Compatibility Ideographs, and halfwidth Katakana that the
   property-escape form below covers. Four other seams in the codebase
   (`tts/detect-language.ts`, `routes/import.ts`,
   `analyzer/dialogue-structure/name-matcher.ts`, `analyzer/stage2-chunk.ts`,
   `analyzer/stage2-coverage.ts`) already used the property-escape form —
   this module is the single source of truth so the two range-form sites
   can't diverge from it (or each other) again. */

/** Matches a single Han (CJK ideograph), Hiragana, or Katakana codepoint. */
export const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** True if `s` contains at least one CJK character. */
export function hasCjkChar(s: string): boolean {
  return CJK_CHAR_RE.test(s);
}

/** Count of CJK characters in `s`. */
export function countCjkChars(s: string): number {
  const m = s.match(new RegExp(CJK_CHAR_RE.source, 'gu'));
  return m ? m.length : 0;
}

/* Chinese has practically no kana, and puts titles (kana ones too) in `《》`. */
const MIN_KANA_SHARE = 0.1;

/** True when `text` is Japanese: at least `minShare` of its kana and kanji outside `《》`
    are kana. Not "more kana than kanji": kanji-heavy Japanese whose furigana has been
    dropped has far fewer (#6245). */
export function isJapaneseText(text: string, minShare = MIN_KANA_SHARE): boolean {
  const outside = text.replace(/《[^《》]*》/gu, '');
  const kana = outside.match(/[\p{sc=Hiragana}\p{sc=Katakana}]/gu)?.length ?? 0;
  const han = outside.match(/\p{sc=Han}/gu)?.length ?? 0;
  return kana > 0 && kana / (kana + han) >= minShare;
}

/* #6245 — when a Japanese reading may take the place of a base that cannot be read.
   One rule for plain text (text.ts) and `<ruby>` (html-utils.ts). */

/** The kana a reading is made of, for use inside a character class with the `u` flag. */
export const KANA_CHARS = '\\p{sc=Hiragana}\\p{sc=Katakana}ーｰﾞﾟ゛゜〱-〵';
/** Stand in a base for the repeat mark `二の字点` and for a table's cell bar. Both are
    noncharacters, which no text holds. */
export const REPEAT_MARK = '\uFDD0';
export const CELL_BAR = '\uFDD1';
/** A character that stands for one the file cannot encode or a font supplies. */
export const UNREADABLE_RE = /[※〓\p{Co}\uFDD0]/u;

const KANA_CHAR_RE = new RegExp(`[${KANA_CHARS}]`, 'gu');
/* Never inside one word: a base that holds these is a sentence or a table row. */
const NOT_A_WORD_RE = /[、。，．！？!?「」『』|\uFDD1]/u;
const REPEAT_THEN_MORE_RE = /\uFDD0[^\uFDD0]/u;

/** At least one kana for each character of the base, and no repeat mark with more of
    the base after it: no word may go that the reading does not say. */
export const readingCovers = (base: string, reading: string): boolean =>
  !NOT_A_WORD_RE.test(base) &&
  !REPEAT_THEN_MORE_RE.test(base) &&
  (reading.match(KANA_CHAR_RE)?.length ?? 0) >= [...base].length;
