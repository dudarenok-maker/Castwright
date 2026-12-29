import type { NameIndex } from './name-matcher.js';

/* The verb test the parser and paragraph recovery share. */

/* #6681 — where a verb stem counts only at the start of a word: `ask` is not in
   "basket". ru builds speech verbs with a prefix (`проговорил`) and ja has no word
   spaces, so both keep the substring test; zh drops `nonSpeechWords` first. */
const WORD_START_STEM_LANGUAGES = new Set(['en', 'de', 'es', 'fr']);

/** Whether a cast name runs into the word at `at` and ends inside it: in `林小小说` the
    小说 is the end of the name and the verb. */
function nameEndsInside(text: string, at: number, length: number, index: NameIndex): boolean {
  for (const name of index.stems.keys()) {
    for (let end = at + 1; end < at + length; end++) {
      const start = end - name.length;
      if (start >= 0 && start < at && text.startsWith(name, start)) return true;
    }
  }
  return false;
}

export function hasStem(text: string, stems: string[], index: NameIndex): boolean {
  const conv = index.conventions;
  let lower = text.toLowerCase();
  for (const word of conv.nonSpeechWords ?? []) {
    /* A space, not nothing: joining the neighbours could make a new word. */
    lower = lower.replaceAll(word, (found: string, at: number, whole: string) =>
      nameEndsInside(whole, at, found.length, index) ? found : ' ',
    );
  }
  const wordStart = WORD_START_STEM_LANGUAGES.has(conv.language);
  return stems.some((s) => {
    if (!wordStart) return lower.includes(s);
    const stem = s.endsWith('$') ? `${s.slice(0, -1)}(?!\\p{L})` : s;
    return new RegExp(`(?<!\\p{L})${stem}`, 'u').test(lower);
  });
}
