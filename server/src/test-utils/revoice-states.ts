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
  /** The server still writes the other row, though it is another person: an equal link id is
      enough for it until #6597. The window says so and leaves the row unticked. */
  reachesOther: boolean;
  rows: RevoiceRow[];
}

const PLACES = ['opened book', 'other book', 'both, different', 'nowhere'] as const;
const ENGINES = ['Qwen', 'Kokoro', 'a clone'] as const;

const designed = (book: string) => ({
  voiceUuid: `${book}-uuid`,
  ttsEngine: 'qwen',
  overrideTtsVoices: { qwen: { name: `qwen-${book}-uuid` } },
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
  ];

  const out: RevoiceState[] = [];
  for (const { kind, one, two, same, reachesOther = false } of kinds) {
    for (const place of PLACES) {
      for (const engine of ENGINES) {
        /* A clone is a voice, so the other book then has one. */
        if (engine === 'a clone' && place === 'nowhere') continue;
        const oneHas = place === 'opened book' || place === 'both, different';
        const twoHas = place === 'other book' || place === 'both, different';
        const voiceTwo =
          engine === 'a clone'
            ? clone
            : engine === 'Qwen'
              ? twoHas
                ? designed('two')
                : {}
              : twoHas
                ? {
                    ...designed('two'),
                    ttsEngine: 'kokoro',
                    overrideTtsVoices: { ...designed('two').overrideTtsVoices, ...kokoro.overrideTtsVoices },
                  }
                : kokoro;
        const offer = (book: 'one' | 'two', voice: string): RevoiceRow => ({
          book,
          shown: 'offered',
          ticked: !reachesOther,
          voice,
          writes: same || reachesOther ? (book === 'one' ? ['one', 'two'] : ['two', 'one']) : [book],
        });
        /* The other row's clone is never written, so there is nothing to say. */
        const design = (book: 'one' | 'two'): RevoiceRow => ({
          book,
          shown: 'designed',
          ticked: !reachesOther || engine === 'a clone',
        });
        const keep = (book: 'one' | 'two'): RevoiceRow => ({ book, shown: 'kept', ticked: false });

        let rows: RevoiceRow[];
        if (same) {
          if (engine === 'a clone') rows = [oneHas ? keep('one') : { book: 'one', shown: 'cloned', ticked: false }];
          else if (oneHas) rows = [twoHas ? keep('one') : offer('one', 'qwen-one-uuid')];
          else rows = [twoHas ? offer('one', 'qwen-two-uuid') : design('one')];
        } else {
          rows = [
            oneHas ? keep('one') : design('one'),
            engine === 'a clone'
              ? { book: 'two', shown: 'cloned', ticked: false }
              : !twoHas
                ? design('two')
                : engine === 'Qwen'
                  ? keep('two')
                  : offer('two', 'qwen-two-uuid'),
          ];
        }
        out.push({
          name: `${kind}; voice: ${place}; the other row: ${engine}`,
          one: { ...one, ...(oneHas ? designed('one') : {}) },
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
