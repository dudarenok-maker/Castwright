/* #7053 -- series of books in more than one language, as the re-voice window sees them and as the
   server saves them. The window's half is in src/lib/merge-series-cast.test.ts, the server's in
   voice-override-linked.voiceless-source.test.ts. */

type Row = Record<string, unknown>;

export interface LanguageState {
  name: string;
  /** Book One, Two and Three, in order. */
  books: Array<{ language?: string; row: Row }>;
  /** The Qwen voice the window carries onto the first row, and the marks it puts there. */
  carried?: string;
  marks: Partial<Record<'someWithoutVoice' | 'voicesDifferNoneHere' | 'clonedNoneHere', true>>;
  /** The books a save from Book One writes, by index. */
  writes: number[];
}

const none = (extra: Row = {}): Row => ({
  id: 'wren',
  name: 'Wren',
  role: 'supporting',
  color: 'sky',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  ...extra,
});
const design = (uuid: string, extra: Row = {}): Row =>
  none({
    voiceUuid: uuid,
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
    ...extra,
  });
const library = (provenance: 'designed' | 'cloned'): Row =>
  none({
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance } },
  });

export function languageStates(ids: string[]): LanguageState[] {
  const apartFrom = (book: number): Row => ({
    notLinkedTo: [{ bookId: ids[book], characterId: 'wren' }],
  });
  return [
    {
      name: 'opened in Russian with no voice, designed in English',
      books: [{ language: 'ru', row: none() }, { language: 'en', row: design('en-uuid') }],
      marks: {},
      writes: [0],
    },
    {
      name: 'opened in English, Russian has a voice of its own',
      books: [{ language: 'en', row: design('en-uuid') }, { language: 'ru', row: design('ru-uuid') }],
      carried: 'qwen-en-uuid',
      marks: {},
      writes: [0],
    },
    {
      name: 'opened in English, Russian has none',
      books: [{ language: 'en', row: design('en-uuid') }, { language: 'ru', row: none() }],
      carried: 'qwen-en-uuid',
      marks: {},
      writes: [0],
    },
    {
      name: 'a My voices voice',
      books: [{ language: 'ru', row: none() }, { language: 'en', row: library('designed') }],
      carried: 'qwen-lib-1',
      marks: { someWithoutVoice: true },
      writes: [0, 1],
    },
    {
      name: 'a cloned voice',
      books: [{ language: 'ru', row: none() }, { language: 'en', row: library('cloned') }],
      carried: 'qwen-lib-1',
      marks: { clonedNoneHere: true },
      writes: [],
    },
    {
      name: 'a design from a book with no language set',
      books: [{ language: 'ru', row: none() }, { row: design('en-uuid') }],
      carried: 'qwen-en-uuid',
      marks: { someWithoutVoice: true },
      writes: [0, 1],
    },
    {
      name: 'two Russian books and an English one',
      books: [
        { language: 'ru', row: none() },
        { language: 'ru', row: design('ru-uuid') },
        { language: 'en', row: design('en-uuid') },
      ],
      carried: 'qwen-ru-uuid',
      marks: { someWithoutVoice: true },
      writes: [0, 1],
    },
    /* Book Three is on a row of its own, as Book Two keeps it apart. */
    {
      name: 'an English row an approve would reach',
      books: [
        { language: 'ru', row: none() },
        { language: 'ru', row: design('ru-uuid', apartFrom(2)) },
        { language: 'en', row: design('en-uuid', apartFrom(1)) },
      ],
      carried: 'qwen-ru-uuid',
      marks: { someWithoutVoice: true },
      writes: [0, 1],
    },
    {
      name: 'an English row on the file a design would write',
      books: [
        { language: 'ru', row: design('shared') },
        { language: 'ru', row: none(apartFrom(2)) },
        { language: 'en', row: design('shared', apartFrom(1)) },
      ],
      carried: 'qwen-shared',
      marks: { someWithoutVoice: true },
      writes: [0, 1],
    },
  ];
}
