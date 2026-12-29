/* #6604 -- the states of two books of a series that the re-voice window and the server's series
   write are both tested in, so that what the window offers is what the server writes. Read by
   src/modals/rebaseline-modal.test.tsx and routes/voice-override-linked.voiceless-source.test.ts.
   No imports: it runs in both test suites. */

type Row = Record<string, unknown> & { id: string; name: string };

/** What the window shows for a row, opened on Book One. `offered`: a voice already on disk;
    `designed`: a new design; `held`: it would need a design, which waits for the tick; `kept`:
    nothing to change; `cloned`: a clone of the other book. */
export type Shown = 'offered' | 'designed' | 'held' | 'kept' | 'cloned';

export interface RevoiceRow {
  book: 'one' | 'two';
  shown: Shown;
  ticked: boolean;
  /** Designing or approving the row can change the other person, so nothing is sent for it
      until the user ticks it. */
  gated: boolean;
  /** The voice Approve sends for an offered row. */
  voice?: string;
  /** The books whose row the server writes for that request, the row's own first. */
  writes?: Array<'one' | 'two'>;
  /** The server refuses the approve and writes nothing: the voice is the row's own and has no uuid. */
  refused?: boolean;
}

export interface RevoiceState {
  name: string;
  one: Row;
  two: Row;
  /** One row for both, or a row each. */
  same: boolean;
  /** The server still writes the other row, though it is another person: an equal link id is
      enough for it until #6597. The window says so, leaves the row unticked and designs nothing
      for it. */
  reachesOther: boolean;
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
  const kinds: Array<{ kind: string; one: Row; two: Row; same: boolean; reachesOther?: true }> = [
    { kind: 'marked different by Book One', one: { ...wren, ...mark(ids.two) }, two: wren, same: false },
    { kind: 'marked different by Book Two', one: wren, two: { ...wren, ...mark(ids.one) }, same: false },
    { kind: '"Don\'t reuse"', one: wren, two: { ...wren, declinedVoiceFrom: [ids.one] }, same: false },
    {
      kind: 'another name on the same link id',
      one: { ...wren, voiceId: 'bob' },
      two: { id: 'bob', name: 'Bob' },
      same: false,
      reachesOther: true,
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
  for (const { kind, one, two, same, reachesOther = false } of kinds) {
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
        /* The other row's clone is never written, so there is nothing to say. */
        const gated = (book: 'one' | 'two') => reachesOther && !(book === 'one' && engine === 'a clone');
        const offer = (book: 'one' | 'two', voice: string): RevoiceRow => ({
          book,
          shown: 'offered',
          ticked: !reachesOther,
          gated: gated(book),
          voice,
          refused: old && (book === 'one' ? oneHas : twoHas),
          writes: same || reachesOther ? (book === 'one' ? ['one', 'two'] : ['two', 'one']) : [book],
        });
        const design = (book: 'one' | 'two'): RevoiceRow => ({
          book,
          shown: gated(book) ? 'held' : 'designed',
          ticked: !gated(book),
          gated: gated(book),
        });
        const stays = (book: 'one' | 'two', shown: 'kept' | 'cloned'): RevoiceRow => ({
          book,
          shown,
          ticked: false,
          gated: gated(book),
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
          reachesOther,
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
