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
/** `row` is what the book holds; `shown`, what the screens read of a row that takes its voice
    through its link. */
export interface ApproveBook {
  language?: string;
  row: Row;
  shown?: Row;
}

export interface ApproveState {
  name: string;
  /** Book One, Two and Three, in order. */
  books: ApproveBook[];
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
  /** The row starts unticked: the user ticks it. */
  tick?: true;
  /** What a written book holds of the voice afterwards, when it is not `one-uuid`'s design. */
  after?: Row;
  /** #7100 - the unwritten books whose linked character plays another voice afterwards, by index,
      and the window's sentence that says so. */
  follows?: number[];
  followsText?: string;
  /** The book whose Wren row the approve starts at, when it is not the opened one. */
  from?: number;
  /** The row of her link target is not this one, so the window still says an approve changes it. */
  alsoAfter?: true;
  /** The unwritten books the new design gives the voice they had as their own, by index. */
  kept?: number[];
}

const readyMade = (name: string): Row =>
  none({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name } } });
const ITS_LANGUAGE = 'Approve to use it in every book of its language.';
const KEPT = ' in 2 books; books in another language kept their own voices';
const LEFT = ' in 2 books; books in another language were left as they were';
const FOLLOW = ' in 1 book; linked characters in another language follow the new voice';

/* A row linked to Wren of `bookId`, which holds no voice itself and reads `lent` through it. */
const linkedRow = (language: string, bookId: string, lent: Row): ApproveBook => {
  const row = none({
    voiceId: 'wren',
    matchedFrom: { bookId, characterId: 'wren', bookTitle: 'the linked book', confidence: 1 },
  });
  return { language, row, shown: { ...row, ...lent, borrowedVoice: lent } };
};
const lentDesign = (engine = 'qwen', slots: Row = {}): Row => ({
  ttsEngine: engine,
  voiceUuid: 'one-uuid',
  overrideTtsVoices: { qwen: { name: 'qwen-one-uuid' }, ...slots },
});

/* #7100 - a row on a ready-made voice of its own, linked to Wren of `bookId` and reading its design. */
const linkedOnReadyMade = (language: string, bookId: string): ApproveBook => {
  const own = { kokoro: { name: 'bf_alice' } };
  const lent = {
    voiceUuid: 'one-uuid',
    overrideTtsVoices: { qwen: { name: 'qwen-one-uuid' } },
    ownMap: true,
  };
  const row = none({
    ...linkedRow(language, bookId, {}).row,
    ttsEngine: 'kokoro',
    overrideTtsVoices: own,
  });
  const shown = {
    ...row,
    voiceUuid: 'one-uuid',
    overrideTtsVoices: { ...own, ...lent.overrideTtsVoices },
    borrowedVoice: lent,
  };
  return { language, row, shown };
};
/* A row that keeps the Qwen engine for itself and reads the voice through its link. */
const linkedOnQwen = (language: string, bookId: string, slots: Row): ApproveBook => {
  const row = none({ ...linkedRow(language, bookId, {}).row, ttsEngine: 'qwen' });
  const lent = {
    voiceUuid: 'one-uuid',
    overrideTtsVoices: { qwen: { name: 'qwen-one-uuid' }, ...slots },
  };
  return { language, row, shown: { ...row, ...lent, borrowedVoice: lent } };
};
/* #7100 - a character under another name, linked to Wren of `bookId`: she has a row of her own. */
const ptitsa = (bookId: string): ApproveBook => {
  const { row, shown } = linkedRow('ru', bookId, lentDesign());
  const named = { id: 'ptitsa', name: 'Ptitsa' };
  return { language: 'ru', row: { ...row, ...named }, shown: { ...shown, ...named } };
};
const wrote = (uuid: string, slot: Row = {}): Row => ({
  voiceUuid: uuid,
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: `qwen-${uuid}`, ...slot } },
});

export function approveStates(ids = ['book-1', 'book-2', 'book-3']): ApproveState[] {
  const onKokoro = { kokoro: { name: 'bm_george' } };
  const ru = (row: Row) => ({ language: 'ru', row });
  const en = (row: Row) => ({ language: 'en', row });
  const unset = (row: Row) => ({ row });
  const onKokoroWithDesign = (uuid: string) =>
    design(uuid, {
      ttsEngine: 'kokoro',
      overrideTtsVoices: { qwen: { name: `qwen-${uuid}` }, ...onKokoro },
    });
  const follower = (language: string) => linkedRow(language, ids[0], lentDesign('kokoro', onKokoro));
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
    /* A row that only reads the voice through its link tells nothing of its language. */
    {
      name: 'opened with no language on a ready-made voice, an English book linked to it',
      books: [
        unset(
          design('one-uuid', {
            ttsEngine: 'kokoro',
            overrideTtsVoices: { qwen: { name: 'qwen-one-uuid' }, ...onKokoro },
          }),
        ),
        linkedRow('en', ids[0], lentDesign('kokoro', onKokoro)),
        ru(readyMade('bf_emma')),
      ],
      opened: 0,
      carried: 'qwen-one-uuid',
      writes: [0, 1, 2],
      replaces: 'Approve replaces bm_george in this book, bm_george in "Book Two" and bf_emma in "Book Three".',
      fillIn: 'Approve to use it in all of them.',
      said: ' across the series',
    },
    {
      name: 'opened in English, a design with no language set that a Russian book is linked to',
      books: [en(none()), unset(design('one-uuid')), linkedRow('ru', ids[1], lentDesign())],
      opened: 0,
      carried: 'qwen-one-uuid',
      writes: [0, 1],
      replaces: '',
      fillIn: ITS_LANGUAGE,
      /* The Russian book keeps what it reads through its link. */
      said: KEPT,
    },
    /* #7100 - the design she reads through her link is not for her language. */
    {
      name: 'opened in English on a ready-made voice, linked to a Russian design',
      books: [ru(design('one-uuid')), linkedOnReadyMade('en', ids[0]), ru(readyMade('bf_emma'))],
      opened: 1,
      writes: [1],
      replaces: 'Approve replaces bf_alice in this book.',
      said: KEPT.replace('2 books', '1 book'),
      after: wrote('new-uuid'),
    },
    /* #7100 - the linked character is not the first of her row. */
    {
      name: 'opened in English on a ready-made voice, a second English book linked to a Russian design',
      books: [en(readyMade('bm_george')), linkedOnReadyMade('en', ids[2]), ru(design('one-uuid'))],
      opened: 0,
      writes: [0, 1],
      replaces: 'Approve replaces bm_george in this book and bf_alice in "Book Two".',
      said: KEPT,
      after: wrote('new-uuid'),
    },
    {
      name: 'opened in English with no voice, a second English book linked to a Russian design',
      books: [en(none()), linkedOnReadyMade('en', ids[2]), ru(design('one-uuid'))],
      opened: 0,
      writes: [0, 1],
      replaces: 'Approve replaces bf_alice in "Book Two".',
      said: KEPT,
      after: wrote('new-uuid'),
    },
    {
      name: 'opened in the second English book, the first linked to a Russian design',
      books: [linkedOnReadyMade('en', ids[2]), en(readyMade('bm_george')), ru(design('one-uuid'))],
      opened: 1,
      writes: [0, 1],
      replaces: 'Approve replaces bm_george in this book and bf_alice in "Book One".',
      said: KEPT,
      after: wrote('new-uuid'),
    },
    {
      name: 'linked to a Russian design, a second English book with a design',
      books: [ru(design('one-uuid')), linkedOnReadyMade('en', ids[0]), en(design('two-uuid'))],
      opened: 1,
      carried: 'qwen-two-uuid',
      writes: [1, 2],
      replaces: 'Approve replaces bf_alice in this book.',
      fillIn: ITS_LANGUAGE,
      said: KEPT,
      after: wrote('two-uuid'),
    },
    {
      name: 'linked to a Russian design, a My voices voice in a third book',
      books: [ru(design('one-uuid')), linkedOnReadyMade('en', ids[0]), ru(library('designed'))],
      opened: 1,
      carried: 'qwen-lib-1',
      writes: [0, 1, 2],
      replaces: 'Approve replaces bf_alice in this book and qwen-one-uuid in "Book One".',
      said: ' across the series',
      tick: true,
      after: wrote('lib-1', { libraryUuid: 'lib-1', provenance: 'designed' }),
    },
    /* #7100 - a linked character of another language follows the book that is written. */
    {
      name: 'opened in English on a ready-made voice with a design, a Russian book linked to it',
      books: [en(onKokoroWithDesign('one-uuid')), follower('ru'), ru(readyMade('bf_emma'))],
      opened: 0,
      carried: 'qwen-one-uuid',
      writes: [0],
      replaces: 'Approve replaces bm_george in this book.',
      said: FOLLOW,
      follows: [1],
      followsText: 'Through its link, "Book Two" will play the new voice too.',
    },
    {
      name: 'opened in English with no design, a Russian book linked to it',
      books: [
        en(readyMade('bf_alice')),
        {
          language: 'ru',
          row: none({
            ...linkedRow('ru', ids[0], {}).row,
            overrideTtsVoices: { kokoro: { name: 'bf_alice' } },
          }),
        },
        ru(readyMade('bf_emma')),
      ],
      opened: 0,
      writes: [0],
      replaces: 'Approve replaces bf_alice in this book.',
      said: FOLLOW,
      follows: [1],
      followsText: 'Through its link, "Book Two" will play the new voice too.',
      after: wrote('new-uuid'),
    },
    {
      name: 'linked books in two other languages',
      books: [en(onKokoroWithDesign('one-uuid')), follower('ru'), { ...follower('de') }],
      opened: 0,
      carried: 'qwen-one-uuid',
      writes: [0],
      replaces: 'Approve replaces bm_george in this book.',
      said: FOLLOW,
      follows: [1, 2],
      followsText: 'Through their links, "Book Two" and "Book Three" will play the new voice too.',
    },
    {
      name: 'a linked character who follows a book that is not written',
      books: [
        en(onKokoroWithDesign('one-uuid')),
        ru(onKokoroWithDesign('two-uuid')),
        linkedRow('ru', ids[1], {
          ttsEngine: 'kokoro',
          voiceUuid: 'two-uuid',
          overrideTtsVoices: { qwen: { name: 'qwen-two-uuid' }, ...onKokoro },
        }),
      ],
      opened: 0,
      carried: 'qwen-one-uuid',
      writes: [0],
      replaces: 'Approve replaces bm_george in this book.',
      said: KEPT.replace('2 books', '1 book'),
    },
    {
      name: 'a linked character on a ready-made voice of her own',
      books: [
        en(onKokoroWithDesign('one-uuid')),
        linkedOnReadyMade('ru', ids[0]),
        ru(readyMade('bf_emma')),
      ],
      opened: 0,
      carried: 'qwen-one-uuid',
      writes: [0],
      replaces: 'Approve replaces bm_george in this book.',
      said: KEPT.replace('2 books', '1 book'),
    },
    {
      name: 'a linked character who plays the design already',
      books: [
        en(onKokoroWithDesign('one-uuid')),
        linkedOnQwen('ru', ids[0], onKokoro),
        ru(readyMade('bf_emma')),
      ],
      opened: 0,
      carried: 'qwen-one-uuid',
      writes: [0],
      replaces: 'Approve replaces bm_george in this book.',
      said: KEPT.replace('2 books', '1 book'),
    },
    /* #7100 - the follower is on another row, under another name. */
    {
      name: 'a differently named linked character, opened in the second English book',
      books: [en(design('one-uuid')), en(onKokoroWithDesign('two-uuid')), ptitsa(ids[0])],
      opened: 1,
      carried: 'qwen-two-uuid',
      writes: [0, 1],
      replaces: 'Approve replaces bm_george in this book and qwen-one-uuid in "Book One".',
      said: FOLLOW.replace('1 book', '2 books'),
      follows: [2],
      followsText: 'Through its link, Ptitsa in "Book Three" will play the new voice too.',
      after: wrote('two-uuid'),
    },
    {
      name: 'a differently named linked character, opened in her own book',
      books: [en(design('one-uuid')), en(onKokoroWithDesign('two-uuid')), ptitsa(ids[0])],
      opened: 2,
      from: 1,
      carried: 'qwen-two-uuid',
      writes: [0, 1],
      replaces: 'Approve replaces bm_george in "Book Two".',
      said: FOLLOW.replace('1 book', '2 books'),
      follows: [2],
      tick: true,
      alsoAfter: true,
      followsText: 'Through its link, Ptitsa in this book will play the new voice too.',
      after: wrote('two-uuid'),
    },
    /* #7100 - linked through the Russian book only, to an English design. */
    {
      name: 'an English book linked through the opened Russian book to an English design',
      books: [en(design('one-uuid')), linkedRow('en', ids[2], lentDesign()), linkedOnReadyMade('ru', ids[0])],
      opened: 2,
      writes: [2],
      kept: [1],
      replaces: 'Approve replaces bf_alice in this book.',
      said: KEPT.replace('2 books', '1 book'),
      after: wrote('new-uuid'),
    },
    {
      name: 'the first English book linked through the opened Russian book to an English design',
      books: [linkedRow('en', ids[2], lentDesign()), en(design('one-uuid')), linkedOnReadyMade('ru', ids[1])],
      opened: 2,
      writes: [2],
      kept: [0],
      replaces: 'Approve replaces bf_alice in this book.',
      said: KEPT.replace('2 books', '1 book'),
      after: wrote('new-uuid'),
    },
  ];
}

/** The books of a state as an approve of the carried voice leaves them. */
export const approved = (s: ApproveState): ApproveState['books'] =>
  s.books.map((b, i) =>
    s.writes.includes(i)
      ? { language: b.language, row: s.after ? { ...b.row, ...s.after } : design('one-uuid') }
      : b,
  );

/** A design with no language set that an English book plays too: it is not for a Russian book. */
export const sharedWithEnglish = (): ApproveState['books'] => [
  { language: 'ru', row: none() },
  { row: design('one-uuid') },
  { language: 'en', row: design('one-uuid') },
];

/** The same, the Russian book on a ready-made voice and linked to the design. */
export const linkedToSharedWithEnglish = (ids = ['book-1', 'book-2']): ApproveState['books'] => {
  const [, design, english] = sharedWithEnglish();
  const own = { kokoro: { name: 'bf_emma' } };
  const lent = {
    voiceUuid: 'one-uuid',
    overrideTtsVoices: { qwen: { name: 'qwen-one-uuid' } },
    ownMap: true,
  };
  const row = none({
    ...linkedRow('ru', ids[1], {}).row,
    ttsEngine: 'kokoro',
    overrideTtsVoices: own,
  });
  const shown = {
    ...row,
    voiceUuid: 'one-uuid',
    overrideTtsVoices: { ...own, ...lent.overrideTtsVoices },
    borrowedVoice: lent,
  };
  return [{ language: 'ru', row, shown }, design, english];
};
