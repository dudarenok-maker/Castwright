/* #6604 -- the states of two books of a series that the re-voice window and the server's series
   write are both tested in, so that what the window offers is what the server writes. Read by
   src/modals/rebaseline-modal.test.tsx and routes/voice-override-linked.voiceless-source.test.ts.
   No imports: it runs in both test suites. */

type Row = Record<string, unknown> & { id: string; name: string };

/** What the window shows for a row, opened on Book One. `offered`: a voice already on disk;
    `designed`: a new design; `kept`: nothing to change; `cloned`: a clone of the other book. */
export type Shown = 'offered' | 'designed' | 'kept' | 'cloned';

export interface RevoiceRow {
  book: 'one' | 'two';
  shown: Shown;
  ticked: boolean;
  /** The voice Approve sends for an offered row. */
  voice?: string;
  /** The books whose row the server writes for that request, the row's own first. */
  writes?: Array<'one' | 'two'>;
}

export interface RevoiceState {
  name: string;
  one: Row;
  two: Row;
  /** One row for both, or a row each. */
  same: boolean;
  rows: RevoiceRow[];
}

const PLACES = ['opened book', 'other book', 'both, different', 'nowhere'] as const;
const ENGINES = ['Qwen', 'Qwen without a uuid', 'Kokoro', 'Kokoro without a uuid', 'a clone'] as const;

const designed = (book: string) => ({
  voiceUuid: `${book}-uuid`,
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: `qwen-${book}-uuid` } },
});
/* An old voice: with no uuid, it is the file under the row's link id. */
const onLinkId = (row: Row) => ({
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: `qwen-${row.voiceId ?? row.id}` } },
});
const clone = {
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: 'qwen-lib-1', libraryUuid: 'lib-1', provenance: 'cloned' } },
};
const kokoro = { ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'bf_emma' } } };

export function revoiceStates(ids: { one: string; two: string }): RevoiceState[] {
  const mark = (bookId: string) => ({ notLinkedTo: [{ bookId, characterId: 'wren' }] });
  const wren = { id: 'wren', name: 'Wren' };
  const kinds: Array<{ kind: string; one: Row; two: Row; same: boolean }> = [
    { kind: 'marked different by Book One', one: { ...wren, ...mark(ids.two) }, two: wren, same: false },
    { kind: 'marked different by Book Two', one: wren, two: { ...wren, ...mark(ids.one) }, same: false },
    { kind: '"Don\'t reuse"', one: wren, two: { ...wren, declinedVoiceFrom: [ids.one] }, same: false },
    {
      kind: 'another name on the same link id',
      one: { ...wren, voiceId: 'bob' },
      two: { id: 'bob', name: 'Bob' },
      same: false,
    },
    { kind: 'one name contains the other', one: wren, two: { id: 'wren-sparrow', name: 'Wren Sparrow' }, same: false },
    { kind: 'different Cyrillic names', one: { id: 'анна', name: 'Анна' }, two: { id: 'инна', name: 'Инна' }, same: false },
    { kind: 'the same id', one: wren, two: { id: 'wren', name: 'The Bird' }, same: true },
    { kind: 'an alias', one: wren, two: { id: 'bird', name: 'The Bird', aliases: ['wren'] }, same: true },
    {
      kind: 'a voice shared on purpose',
      one: { ...wren, voiceId: 'bob', sharedVoiceId: 'bob' },
      two: { id: 'bob', name: 'Bob' },
      same: true,
    },
    {
      kind: 'a row that left the share',
      one: wren,
      two: { id: 'sparrow', name: 'Sparrow', voiceId: 'wren', ownVoiceId: 'wren' },
      same: true,
    },
    { kind: 'a Cyrillic name', one: { id: 'анна', name: 'Анна' }, two: { id: 'анна-2', name: '«АННА»' }, same: true },
    { kind: 'two narrators', one: { id: 'narrator', name: 'Narrator' }, two: { id: 'narrator', name: 'Narrator' }, same: true },
    {
      kind: 'a narrator under another id',
      one: { id: 'char-narrator', name: 'Narrator' },
      two: { id: 'narrator', name: 'Narrator' },
      same: false,
    },
    { kind: 'a narrator named like a character here', one: wren, two: { id: 'narrator', name: 'Wren' }, same: false },
    { kind: 'a narrator here named like a character', one: { id: 'narrator', name: 'Wren' }, two: wren, same: false },
  ];

  const out: RevoiceState[] = [];
  for (const { kind, one, two, same } of kinds) {
    for (const place of PLACES) {
      for (const engine of ENGINES) {
        /* A clone is a voice, so the other book has one in any case. */
        if (engine === 'a clone' && (place === 'nowhere' || place === 'both, different')) continue;
        if (engine.endsWith('without a uuid') && place === 'nowhere') continue;
        const oneHas = place === 'opened book' || place === 'both, different';
        const twoHas = place === 'other book' || place === 'both, different';
        const old = engine.endsWith('without a uuid');
        const playsKokoro = engine.startsWith('Kokoro');
        const ownOne = old ? onLinkId(one) : designed('one');
        const ownTwo = old ? onLinkId(two) : designed('two');
        const nameOf = (v: typeof ownOne) => v.overrideTtsVoices.qwen.name;
        const voiceTwo =
          engine === 'a clone'
            ? clone
            : !playsKokoro
              ? twoHas
                ? ownTwo
                : {}
              : twoHas
                ? {
                    ...ownTwo,
                    ttsEngine: 'kokoro',
                    overrideTtsVoices: { ...ownTwo.overrideTtsVoices, ...kokoro.overrideTtsVoices },
                  }
                : kokoro;
        const offer = (book: 'one' | 'two', voice: string): RevoiceRow => ({
          book,
          shown: 'offered',
          ticked: true,
          voice,
          writes: same ? (book === 'one' ? ['one', 'two'] : ['two', 'one']) : [book],
        });
        const design = (book: 'one' | 'two'): RevoiceRow => ({
          book,
          shown: 'designed',
          ticked: true,
        });
        const stays = (book: 'one' | 'two', shown: 'kept' | 'cloned'): RevoiceRow => ({
          book,
          shown,
          ticked: false,
        });
        const keep = (book: 'one' | 'two') => stays(book, 'kept');

        let rows: RevoiceRow[];
        if (same) {
          if (engine === 'a clone') rows = [oneHas ? keep('one') : stays('one', 'cloned')];
          else if (oneHas) rows = [twoHas ? keep('one') : offer('one', nameOf(ownOne))];
          else rows = [twoHas ? offer('one', nameOf(ownTwo)) : design('one')];
        } else {
          rows = [
            oneHas ? keep('one') : design('one'),
            engine === 'a clone'
              ? stays('two', 'cloned')
              : !twoHas
                ? design('two')
                : !playsKokoro
                  ? keep('two')
                  : offer('two', nameOf(ownTwo)),
          ];
        }
        out.push({
          name: `${kind}; voice: ${place}; the other row: ${engine}`,
          one: { ...one, ...(oneHas ? ownOne : {}) },
          two: { ...two, ...voiceTwo },
          same,
          rows,
        });
      }
    }
  }
  return out;
}

export interface LinkedSeries {
  name: string;
  /** The cast of each book, none with a voice. */
  casts: Row[][];
  /** The window's rows, by the book it is opened on: the characters of a row, its own first, and
      those of other rows that the row also changes. A character is `<book number>:<id>`. */
  opened: Array<Array<{ members: string[]; also?: string[] }>>;
}

/** PR #6738 review pass 3 -- characters who are only linked to one and the same other character.
    `ids`: the book ids of the four books. */
export function linkedSeries(ids: string[]): LinkedSeries[] {
  const to = (book: number, characterId: string, voiceId = characterId) => ({
    voiceId,
    matchedFrom: { bookId: ids[book - 1], characterId, bookTitle: `Book ${book}`, confidence: 1 },
  });
  const not = (book: number, characterId: string) => ({ notLinkedTo: [{ bookId: ids[book - 1], characterId }] });
  const wren = { id: 'wren', name: 'Wren Sparrow' };
  const sparrow = { id: 'wren-sparrow', name: 'Wren Sparrow', ...to(1, 'wren') };
  const short = { id: 'wren', name: 'Wren', ...to(1, 'wren') };
  return [
    {
      name: 'Wren and Wren Sparrow, linked to Book One',
      casts: [[wren], [sparrow], [short], [sparrow]],
      opened: [
        [{ members: ['1:wren', '2:wren-sparrow', '3:wren', '4:wren-sparrow'] }],
        [{ members: ['2:wren-sparrow', '1:wren', '3:wren', '4:wren-sparrow'] }],
        [{ members: ['3:wren', '1:wren', '2:wren-sparrow', '4:wren-sparrow'] }],
        [{ members: ['4:wren-sparrow', '1:wren', '2:wren-sparrow', '3:wren'] }],
      ],
    },
    {
      /* The marked one still speaks through her link to Book One, which the others change. */
      name: 'the same, those of Books Two and Three marked different',
      casts: [[wren], [{ ...sparrow, ...not(3, 'wren') }], [{ ...short, ...not(2, 'wren-sparrow') }], [sparrow]],
      opened: [
        [
          { members: ['1:wren', '2:wren-sparrow', '4:wren-sparrow'], also: ['3:wren'] },
          { members: ['3:wren'], also: ['1:wren', '2:wren-sparrow', '4:wren-sparrow'] },
        ],
        [
          { members: ['2:wren-sparrow', '1:wren', '4:wren-sparrow'], also: ['3:wren'] },
          { members: ['3:wren'], also: ['2:wren-sparrow', '1:wren', '4:wren-sparrow'] },
        ],
        [
          { members: ['3:wren', '1:wren', '4:wren-sparrow'], also: ['2:wren-sparrow'] },
          { members: ['2:wren-sparrow'], also: ['3:wren', '1:wren', '4:wren-sparrow'] },
        ],
        [
          { members: ['4:wren-sparrow', '1:wren', '2:wren-sparrow'], also: ['3:wren'] },
          { members: ['3:wren'], also: ['4:wren-sparrow', '1:wren', '2:wren-sparrow'] },
        ],
      ],
    },
    {
      name: 'two characters of one book',
      casts: [
        [{ id: 'olga', name: 'Olga' }],
        [
          { id: 'olga-petrovna', name: 'Olga Petrovna', ...to(1, 'olga') },
          { id: 'olya', name: 'Olya', ...to(1, 'olga') },
        ],
      ],
      opened: [
        [{ members: ['1:olga', '2:olga-petrovna', '2:olya'] }],
        [{ members: ['2:olga-petrovna', '2:olya', '1:olga'] }],
      ],
    },
    {
      name: 'two characters who have only their links to Book One in common',
      casts: [
        [wren],
        [{ id: 'bird', name: 'Bird', ...to(1, 'wren', 'bird') }],
        [{ id: 'sparrow', name: 'Sparrow', ...to(1, 'wren', 'sparrow') }],
      ],
      opened: [
        [{ members: ['1:wren', '2:bird', '3:sparrow'] }],
        [{ members: ['2:bird', '1:wren', '3:sparrow'] }],
        [{ members: ['3:sparrow', '1:wren', '2:bird'] }],
      ],
    },
    {
      name: 'links that meet further back',
      casts: [
        [wren],
        [{ id: 'bird', name: 'Bird', ...to(1, 'wren') }],
        [{ id: 'finder', name: 'The Finder', ...to(2, 'bird', 'wren') }],
        [{ id: 'sparrow', name: 'Sparrow', ...to(1, 'wren') }],
      ],
      opened: [
        [{ members: ['1:wren', '2:bird', '3:finder', '4:sparrow'] }],
        [{ members: ['2:bird', '1:wren', '3:finder', '4:sparrow'] }],
        [{ members: ['3:finder', '1:wren', '2:bird', '4:sparrow'] }],
        [{ members: ['4:sparrow', '1:wren', '2:bird', '3:finder'] }],
      ],
    },
  ];
}

export interface SharedFileState {
  name: string;
  casts: Row[][];
  /** The other characters whose voice a new design of `2:wren` replaces, as `<book number>:<id>`. */
  changes: string[];
}

/** #6597 -- Wren of Book Two still has the `voiceUuid` of a file that she does not play herself,
    and others play that file. `ids`: the book ids of the three books. */
export function sharedFileStates(ids: string[]): SharedFileState[] {
  const linked = { matchedFrom: { bookId: ids[0], characterId: 'wren', bookTitle: 'Book 1', confidence: 1 } };
  const notWren = { notLinkedTo: ids.slice(0, 2).map((bookId) => ({ bookId, characterId: 'wren' })) };
  const wren = { id: 'wren', name: 'Wren', voiceId: 'wren' };
  const on = (uuid: string) => ({
    voiceUuid: uuid,
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
  });
  const myVoice = {
    voiceUuid: 'k',
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-lib-2', libraryUuid: 'lib-2', provenance: 'designed' } },
  };
  const wrens = [
    { kind: 'both Wrens on a My voice', one: { ...wren, ...myVoice }, two: { ...wren, ...linked, ...myVoice } },
    {
      kind: 'Wren with no voice, linked to one on another file',
      one: { ...wren, ...on('a') },
      two: { ...wren, ...linked, voiceUuid: 'k' },
    },
  ];
  const zed = { id: 'zed', name: 'Zed', ...on('k') };
  const others: Array<{ kind: string; row: Row; changes: boolean }> = [
    { kind: 'Zed on the file', row: { ...zed, voiceId: 'zed' }, changes: true },
    { kind: 'Zed on the file and on her link id', row: { ...zed, voiceId: 'wren' }, changes: true },
    { kind: 'Zed on the file, marked different', row: { ...zed, voiceId: 'zed', ...notWren }, changes: true },
    {
      kind: 'Zed on the file and on her link id, marked different',
      row: { ...zed, voiceId: 'wren', ...notWren },
      changes: true,
    },
    {
      kind: 'Gwen on the file, left behind by the first Wren',
      row: { id: 'gwen', name: 'Gwen', voiceId: 'gwen', ...linked, ...on('k'), ...notWren },
      changes: false,
    },
  ];
  return wrens.flatMap(({ kind, one, two }) =>
    others.map((o) => ({
      name: `${kind}; ${o.kind}`,
      casts: [[one], [two], [o.row]],
      changes: o.changes ? [`3:${o.row.id}`] : [],
    })),
  );
}
