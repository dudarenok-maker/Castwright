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

/* #7053 -- the whole approve: what the window says, what the save changes, and the window after it.
   The window's half is in src/modals/rebaseline-modal.test.tsx, the server's in
   voice-override-linked.voiceless-source.test.ts. */
export interface ApproveState {
  name: string;
  /** Book One, Two and Three, in order. */
  books: Array<{ language?: string; row: Row }>;
  /** The book the window is opened from, by index. */
  opened: number;
  /** The voice the window proposes; none when it designs a new one. */
  carried?: string;
  /** The books an approve writes, by index. */
  writes: number[];
  /** The "Approve replaces" sentence. */
  replaces: string;
  /** The end of the fill-in sentence, when there is one. */
  fillIn?: string;
  /** What the message says after "Rebaselined 1 character". */
  said: string;
}

const readyMade = (name: string): Row =>
  none({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name } } });
const ITS_LANGUAGE = 'Approve to use it in every book of its language.';
const KEPT = ' in 2 books; books in another language kept their own voices';
const LEFT = ' in 2 books; books in another language were left as they were';

export function approveStates(): ApproveState[] {
  const ru = (row: Row) => ({ language: 'ru', row });
  const en = (row: Row) => ({ language: 'en', row });
  const unset = (row: Row) => ({ row });
  return [
    {
      name: 'a design in Russian and in English, a ready-made voice with no language, opened in Russian',
      books: [ru(design('one-uuid')), en(design('two-uuid')), unset(readyMade('bm_george'))],
      opened: 0,
      carried: 'qwen-one-uuid',
      writes: [0, 2],
      replaces: 'Approve replaces bm_george in "Book Three".',
      fillIn: ITS_LANGUAGE,
      said: KEPT,
    },
    {
      name: 'a Russian design, ready-made voices elsewhere, opened in English',
      books: [ru(design('one-uuid')), en(readyMade('bf_alice')), unset(readyMade('bm_george'))],
      opened: 1,
      writes: [1, 2],
      replaces: 'Approve replaces bf_alice in this book and bm_george in "Book Three".',
      said: KEPT,
    },
    {
      name: 'opened with no language, the design carried from Russian',
      books: [ru(design('one-uuid')), en(readyMade('bf_alice')), unset(readyMade('bm_george'))],
      opened: 2,
      carried: 'qwen-one-uuid',
      writes: [0, 2],
      replaces: 'Approve replaces bm_george in this book.',
      fillIn: ITS_LANGUAGE,
      said: KEPT,
    },
    {
      name: 'opened with no language, the English book without a voice',
      books: [ru(design('one-uuid')), en(none()), unset(readyMade('bm_george'))],
      opened: 2,
      carried: 'qwen-one-uuid',
      writes: [0, 2],
      replaces: 'Approve replaces bm_george in this book.',
      fillIn: ITS_LANGUAGE,
      said: LEFT,
    },
    {
      name: 'opened in Russian, the English book without a voice',
      books: [ru(design('one-uuid')), en(none()), unset(readyMade('bm_george'))],
      opened: 0,
      carried: 'qwen-one-uuid',
      writes: [0, 2],
      replaces: 'Approve replaces bm_george in "Book Three".',
      fillIn: ITS_LANGUAGE,
      said: LEFT,
    },
    {
      name: 'a design with no language set, opened in Russian, an English book without a voice',
      books: [ru(none()), unset(design('one-uuid')), en(none())],
      opened: 0,
      carried: 'qwen-one-uuid',
      writes: [0, 1],
      replaces: '',
      fillIn: ITS_LANGUAGE,
      said: LEFT,
    },
  ];
}

/** The books of a state as an approve of the carried voice leaves them. */
export const approved = (s: ApproveState): ApproveState['books'] =>
  s.books.map((b, i) => (s.writes.includes(i) ? { ...b, row: design('one-uuid') } : b));

/** A design with no language set that an English book plays too: it is not for a Russian book. */
export const sharedWithEnglish = (): ApproveState['books'] => [
  { language: 'ru', row: none() },
  { row: design('one-uuid') },
  { language: 'en', row: design('one-uuid') },
];
