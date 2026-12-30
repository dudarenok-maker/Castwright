import type { NameIndex } from './name-matcher.js';
import { wordStartRe } from './stem-match.js';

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
  /* A text that ends in a colon introduces speech, whatever its verb (`曰`, `來報`, which no
     stem list holds): leave it alone. */
  const openers = /[：:]\s*$/u.test(lower) ? [] : (conv.storyOpeners ?? []);
  /* What a storyteller opens on: a cast name, or the day or the reader. Anything else is
     taken for the words themselves (`话说出口`, `话说重了`), which no list can close. */
  const oneOf = (words: Iterable<string>): string =>
    `(?:${[...words]
      .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) // `王明 (父亲)` is split
      .join('|')})`;
  let told = '';
  if (openers.length) {
    const surnames = conv.storySurnames?.length ? `${oneOf(conv.storySurnames)}?` : '';
    /* No cast, no name: an empty list would match anything. */
    const names = index.stems.size ? `${surnames}${oneOf(index.stems.keys())}|` : '';
    /* Behind a day, these make another word: `这日子`, `当晚饭`, `当夜宵`, `当日记`. */
    const days = conv.storyTimeWords?.length
      ? `${oneOf(conv.storyTimeWords)}(?![子饭飯宵记記])|`
      : '';
    told = `(?:[那这這]?(?:${names}${days}看官))`;
  }
  for (const opener of openers) {
    lower = lower.replace(
      new RegExp(`(^\\s*|[。！？!?…\\n]\\s*)${opener}(?=${told})`, 'gu'),
      '$1 ',
    );
  }
  const wordStart = WORD_START_STEM_LANGUAGES.has(conv.language);
  return stems.some((s) => (wordStart ? wordStartRe(s).test(lower) : lower.includes(s)));
}
