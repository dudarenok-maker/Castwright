import { describe, it, expect } from 'vitest';
import { mergeSeriesCast, voiceAllowedInBook } from './merge-series-cast';
import type { Character } from './types';
import { languageStates } from '../../server/src/test-utils/language-states';
import { linkedSeries, sharedFileStates } from '../../server/src/test-utils/revoice-states';

const char = (over: Partial<Character> & { id: string }): Character =>
  ({ name: over.id, role: 'role', color: 'narrator', lines: 0, ...over }) as Character;

describe('mergeSeriesCast', () => {
  it('returns the anchor unchanged when there are no siblings', () => {
    const anchor = [char({ id: 'a', voiceId: 'v_a', lines: 10 })];
    const out = mergeSeriesCast(anchor, []);
    expect(out).toHaveLength(1);
    expect(out[0].lines).toBe(10);
    /* fresh copy, not the same reference */
    expect(out[0]).not.toBe(anchor[0]);
  });

  it('dedupes across books and sums line counts series-wide', () => {
    const anchor = [char({ id: 'wren-b1', name: 'Wren', voiceId: 'v_wren', lines: 120 })];
    const siblings = [
      char({ id: 'wren-b2', name: 'Wren', voiceId: 'v_wren', lines: 80 }),
      char({ id: 'wren-b3', name: 'Wren', voiceId: 'v_wren', lines: 30 }),
    ];
    const out = mergeSeriesCast(anchor, siblings);
    expect(out).toHaveLength(1);
    /* anchor identity (its id) is kept */
    expect(out[0].id).toBe('wren-b1');
    /* 120 + 80 + 30 */
    expect(out[0].lines).toBe(230);
  });

  it('adds a sibling-only character (introduced in a later volume)', () => {
    const anchor = [char({ id: 'a', voiceId: 'v_a', lines: 50 })];
    const siblings = [char({ id: 'newcomer', voiceId: 'v_new', lines: 200 })];
    const out = mergeSeriesCast(anchor, siblings);
    expect(out.map((c) => c.id).sort()).toEqual(['a', 'newcomer']);
    expect(out.find((c) => c.id === 'newcomer')?.lines).toBe(200);
  });

  it('keeps two characters apart that share neither a name nor an id', () => {
    const anchor = [char({ id: 'ghost-b1', lines: 5 })];
    const siblings = [char({ id: 'ghost-b2', lines: 7 })];
    const out = mergeSeriesCast(anchor, siblings);
    expect(out).toHaveLength(2);
  });

  it('aggregates sibling-only duplicates among themselves', () => {
    const siblings = [
      char({ id: 'k-b2', name: 'Marlow', voiceId: 'v_marlow', lines: 90 }),
      char({ id: 'k-b3', name: 'Marlow', voiceId: 'v_marlow', lines: 60 }),
    ];
    const out = mergeSeriesCast([], siblings);
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe('k-b2'); // first sibling wins identity
    expect(out[0].lines).toBe(150);
  });

  it("carries a sibling's approved Qwen voice + persona onto the representative", () => {
    const anchor = [char({ id: 'marlow-b1', name: 'Marlow', voiceId: 'v_marlow', lines: 40 })];
    const siblings = [
      char({
        id: 'marlow-b2',
        name: 'Marlow',
        voiceId: 'v_marlow',
        lines: 90,
        ttsEngine: 'qwen',
        voiceStyle: 'sardonic charmer',
        overrideTtsVoices: { qwen: { name: 'marlow-designed' } },
      }),
    ];
    const out = mergeSeriesCast(anchor, siblings);
    expect(out).toHaveLength(1);
    const rep = out[0];
    expect(rep.id).toBe('marlow-b1'); // anchor identity kept
    expect(rep.lines).toBe(130);
    expect(rep.overrideTtsVoices?.qwen?.name).toBe('marlow-designed');
    expect(rep.ttsEngine).toBe('qwen');
    expect(rep.voiceStyle).toBe('sardonic charmer');
  });

  it("does not overwrite the anchor's own Qwen voice with a sibling's", () => {
    const anchor = [
      char({
        id: 'a',
        voiceId: 'v_a',
        lines: 10,
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'anchor-voice' } },
      }),
    ];
    const siblings = [
      char({ id: 'a-b2', name: 'a', voiceId: 'v_a', lines: 5, overrideTtsVoices: { qwen: { name: 'sib-voice' } } }),
    ];
    const out = mergeSeriesCast(anchor, siblings);
    expect(out).toHaveLength(1);
    expect(out[0].overrideTtsVoices?.qwen?.name).toBe('anchor-voice');
  });

  it('does not mutate the input characters', () => {
    const anchor = [char({ id: 'a', voiceId: 'v_a', lines: 10 })];
    const siblings = [char({ id: 'a-b2', name: 'a', voiceId: 'v_a', lines: 5 })];
    expect(mergeSeriesCast(anchor, siblings)).toHaveLength(1);
    expect(anchor[0].lines).toBe(10); // unchanged
  });

  /* ── plan 122: collapse by name/alias when voiceId ?? id diverges ── */

  it('collapses divergent ids that share a name/alias (no shared voiceId)', () => {
    /* "Wren" (b1) ↔ "Wren Sparrow" (b2): different ids, no voiceId, bridged
       by the alias "Wren Sparrow" on the anchor. */
    const anchor = [
      char({ id: 'wren', name: 'Wren', aliases: ['Wren Sparrow'], lines: 1625 }),
    ];
    const siblings = [
      char({ id: 'wren-sparrow', name: 'Wren Sparrow', sourceBookId: 'b2', lines: 1678 }),
    ];
    const out = mergeSeriesCast(anchor, siblings, 'b1');
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe('wren'); // anchor identity wins
    expect(out[0].lines).toBe(3303);
  });

  it('keeps a pair apart when one name only contains the other (#6604)', () => {
    /* The server compares whole names, so one approve would not reach both. */
    const anchor = [char({ id: 'wren', name: 'Wren', lines: 10 })];
    const siblings = [char({ id: 'wren-sparrow', name: 'Wren Sparrow', sourceBookId: 'b2', lines: 5 })];
    const out = mergeSeriesCast(anchor, siblings, 'b1');
    expect(out.map((c) => [c.id, c.lines])).toEqual([
      ['wren', 10],
      ['wren-sparrow', 5],
    ]);
  });

  it('collapses punctuation/case id variants (Castor ≡ cas-tor)', () => {
    const anchor = [char({ id: 'castor', name: 'Castor', lines: 29 })];
    const siblings = [char({ id: 'cas-tor', name: 'Cas-tor', sourceBookId: 'b2', lines: 33 })];
    const out = mergeSeriesCast(anchor, siblings, 'b1');
    expect(out).toHaveLength(1);
    expect(out[0].lines).toBe(62);
  });

  it('does NOT collapse a notLinkedTo pair (divergent keys, name would otherwise match)', () => {
    /* Different ids + no shared voiceId, so only the name/alias pass could
       merge them — and notLinkedTo blocks it. */
    const anchor = [
      char({
        id: 'wren',
        name: 'Wren',
        aliases: ['Wren Sparrow'],
        lines: 10,
        notLinkedTo: [{ bookId: 'b2', characterId: 'wren-sparrow' }],
      }),
    ];
    const siblings = [char({ id: 'wren-sparrow', name: 'Wren Sparrow', sourceBookId: 'b2', lines: 5 })];
    const out = mergeSeriesCast(anchor, siblings, 'b1');
    expect(out).toHaveLength(2);
  });

  it('does NOT collapse unrelated names with no shared token (aldan vs maelor)', () => {
    const anchor = [char({ id: 'aldan', name: 'Aldan', lines: 10 })];
    const siblings = [char({ id: 'maelor', name: 'Maelor', sourceBookId: 'b2', lines: 5 })];
    const out = mergeSeriesCast(anchor, siblings, 'b1');
    expect(out).toHaveLength(2);
  });

  it('carries a sibling Qwen voice across a name/alias collapse (no shared voiceId)', () => {
    const anchor = [char({ id: 'wren', name: 'Wren', lines: 10 })];
    const siblings = [
      char({
        id: 'wren-sparrow',
        name: 'Wren Sparrow',
        aliases: ['Wren'],
        sourceBookId: 'b2',
        lines: 5,
        ttsEngine: 'qwen',
        voiceStyle: 'curious teleporter',
        overrideTtsVoices: { qwen: { name: 'wren-designed' } },
      }),
    ];
    const out = mergeSeriesCast(anchor, siblings, 'b1');
    expect(out).toHaveLength(1);
    expect(out[0].overrideTtsVoices?.qwen?.name).toBe('wren-designed');
    expect(out[0].ttsEngine).toBe('qwen');
    expect(out[0].voiceStyle).toBe('curious teleporter');
  });

  it('never collapses a fold bucket into a real character', () => {
    /* unknown-male named after a folded char must not merge with the real one. */
    const anchor = [char({ id: 'unknown-male', name: 'Lord Vane', lines: 35 })];
    const siblings = [char({ id: 'lord-vane', name: 'Lord Vane', sourceBookId: 'b2', lines: 262 })];
    const out = mergeSeriesCast(anchor, siblings, 'b1');
    expect(out).toHaveLength(2);
  });

  /* PR #4109 review pass 3 -- the modal's group follows the server's (voice-override-linked):
     never across a "Don't reuse", and never carries the decliner's voice onto the declined book. */
  describe('across a "Don\'t reuse" decline', () => {
    const one = () => char({ id: 'wren', name: 'Wren', voiceId: 'v_wren', voiceUuid: 'u_one', ttsEngine: 'kokoro', lines: 10 });
    const declinedTwo = (extra: Partial<Character> = {}) =>
      char({
        id: 'wren',
        name: 'Wren',
        voiceId: 'v_wren',
        voiceUuid: 'r0',
        sourceBookId: 'b2',
        declinedVoiceFrom: ['b1'],
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-r0' } },
        lines: 7,
        ...extra,
      });

    it('keeps the declined book and the decliner on separate rows, and carries no voice across', () => {
      const out = mergeSeriesCast([one()], [declinedTwo()], 'b1');
      expect(out).toHaveLength(2);
      const anchorRow = out.find((c) => !c.sourceBookId)!;
      expect(anchorRow.ttsEngine).toBe('kokoro');
      expect(anchorRow.overrideTtsVoices?.qwen).toBeUndefined();
      expect(anchorRow.lines).toBe(10);
    });

    it('also when only the declined uuid is on the marker (the reverse direction)', () => {
      const two = declinedTwo({ declinedVoiceFrom: undefined, declinedVoiceUuids: ['u_one'] });
      expect(mergeSeriesCast([one()], [two], 'b1')).toHaveLength(2);
    });

    it("keeps the decliner's follower (no marker of its own) apart from the declined book", () => {
      const follower = char({
        id: 'wren',
        name: 'Wren',
        voiceId: 'v_wren',
        voiceUuid: 'r0',
        sourceBookId: 'b3',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-r0' } },
        lines: 3,
      });
      const out = mergeSeriesCast([one()], [declinedTwo(), follower], 'b1');
      expect(out).toHaveLength(2);
      /* the decliner and its follower still form one row */
      expect(out.find((c) => c.sourceBookId === 'b2')!.lines).toBe(10);
    });

    it('a component never gains a member through a third row that bridges the decline', () => {
      /* An alias row in Book Three with no uuid name-matches both sides; it may join one, not both.
         The decliner has no uuid either, so only the book marker keeps it from Book One and
         nothing keeps either of them from the bridge directly. */
      const bridge = char({ id: 'wren-sparrow', name: 'Wren Sparrow', aliases: ['Wren'], sourceBookId: 'b3', lines: 1 });
      const out = mergeSeriesCast([one()], [bridge, declinedTwo({ voiceUuid: undefined })], 'b1');
      expect(out).toHaveLength(2);
    });

    it('a follower that only its link ties to the decliner still joins it, not the declined book', () => {
      const follower = char({
        id: 'girl',
        name: 'The Girl',
        voiceId: 'v_wren',
        voiceUuid: 'r0',
        matchedFrom: { bookId: 'b2', characterId: 'wren', bookTitle: 'Two', confidence: 1 },
        sourceBookId: 'b3',
        lines: 3,
      });
      const out = mergeSeriesCast([one()], [declinedTwo(), follower], 'b1');
      expect(out).toHaveLength(2);
      expect(out.find((c) => c.sourceBookId === 'b2')!.lines).toBe(10);
    });

    it('rows on different uuids with no decline anywhere still collapse (as on main)', () => {
      const two = char({ id: 'wren', name: 'Wren', voiceId: 'v_wren', voiceUuid: 'u_two', sourceBookId: 'b2', lines: 7 });
      expect(mergeSeriesCast([one()], [two], 'b1')).toHaveLength(1);
    });
  });
});

describe('mergeSeriesCast - borrowed voice links (#6243)', () => {
  const assigned = { voiceId: 'wren', matchedFrom: { bookTitle: 'One' } };

  it('keeps a row that only borrowed the id apart from its lender, both ways round', () => {
    const wren = char({ id: 'wren', name: 'Wren', lines: 10 });
    const bob = char({ id: 'bob', name: 'Bob', lines: 4, ...assigned });
    const cal = char({ id: 'cal', name: 'Cal', lines: 3, voiceId: 'wren' });
    const dee = char({ id: 'dee', name: 'Dee', lines: 2, sourceBookId: 'b2', ...assigned });
    for (const anchor of [[wren, bob, cal], [bob, cal, wren]]) {
      const out = mergeSeriesCast(anchor, [dee], 'b1');
      expect(out.map((c) => [c.id, c.lines]).sort()).toEqual([
        ['bob', 4],
        ['cal', 3],
        ['dee', 2],
        ['wren', 10],
      ]);
    }
  });

  it('judges a sibling row among its own book, not the anchor', () => {
    const wren = char({ id: 'wren', name: 'Wren', lines: 10 });
    const owner = char({ id: 'wren', name: 'Wren', lines: 1, sourceBookId: 'b2' });
    /* Borrows in b2, where the id's owner is; shares the key in b3, where it is not. */
    const inB2 = char({ id: 'cal', name: 'Cal', lines: 3, voiceId: 'wren', sourceBookId: 'b2' });
    const inB3 = char({ id: 'bird', name: 'Bird', lines: 2, voiceId: 'wren', ownVoiceId: 'wren', sourceBookId: 'b3' });
    const out = mergeSeriesCast([wren], [owner, inB2, inB3], 'b1');
    expect(out.map((c) => [c.id, c.lines])).toEqual([
      ['wren', 13],
      ['cal', 3],
    ]);
  });

  it('still merges the books of a character linked in full, and a borrower with its namesake', () => {
    const wren = char({ id: 'wren', name: 'Wren', lines: 10 });
    const bird = char({
      id: 'the-bird',
      name: 'The Bird',
      lines: 5,
      sourceBookId: 'b2',
      voiceId: 'wren',
      matchedFrom: { bookId: 'b1', characterId: 'wren' } as Character['matchedFrom'],
    });
    const bob = char({ id: 'bob', name: 'Bob', lines: 4, ...assigned });
    const bob2 = char({ id: 'bob', name: 'Bob', lines: 1, sourceBookId: 'b2' });
    const out = mergeSeriesCast([wren, bob], [bird, bob2], 'b1');
    expect(out.map((c) => [c.id, c.lines])).toEqual([
      ['wren', 15],
      ['bob', 5],
    ]);
  });
});

describe('mergeSeriesCast - a row with a voice of its own (#6283)', () => {
  /* The server's rebaseline groups it by the shared id, as main does. */
  it.each(['ownVoiceId', 'sharedVoiceId'] as const)('proposes one voice for a row with %s', (mark) => {
    const holder = char({ id: 'wren', name: 'Wren', voiceId: 'wren' });
    const row = char({
      id: 'sparrow',
      name: 'Sparrow',
      voiceId: 'wren',
      [mark]: 'wren',
      matchedFrom: { bookId: 'b0', characterId: 'old', bookTitle: 'Book Zero', confidence: 1 },
      sourceBookId: 'b2',
    });
    expect(mergeSeriesCast([holder], [row], 'b1')).toHaveLength(1);
  });
});

/* #6604 — the marks the rebaseline window reads to fill in a missing voice. */
describe('mergeSeriesCast — a book of the series has no voice for the person', () => {
  const wren = (over: Partial<Character> = {}) => char({ id: 'wren', voiceId: 'v_wren', ...over });
  const inBook = (bookId: string, over: Partial<Character> = {}) =>
    wren({ sourceBookId: bookId, ...over });
  const designed = (name = 'qwen-wren'): Partial<Character> => ({
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name } },
  });
  const merge = (anchor: Character[], siblings: Character[]) =>
    mergeSeriesCast(anchor, siblings, 'book-1')[0];

  it('marks a row whose opened book has no voice', () => {
    const anchor = [wren()];
    const siblings = [inBook('book-2', designed())];
    const rep = merge(anchor, siblings);
    expect(rep.someWithoutVoice).toBe(true);
    expect(rep.overrideTtsVoices?.qwen?.name).toBe('qwen-wren');
    expect(rep.voicesDifferNoneHere).toBeUndefined();
    expect(anchor[0]).toEqual(wren());
    expect(siblings[0]).toEqual(inBook('book-2', designed()));
  });

  it('marks a row when another book has no voice', () => {
    expect(merge([wren(designed())], [inBook('book-2')]).someWithoutVoice).toBe(true);
  });

  it('does not mark a row when every book has the voice', () => {
    expect(
      merge([wren(designed())], [inBook('book-2', designed())]).someWithoutVoice,
    ).toBeUndefined();
  });

  it('does not mark a row when two books have different voices', () => {
    const rep = merge(
      [wren()],
      [inBook('book-2', designed('qwen-two')), inBook('book-3', designed('qwen-three'))],
    );
    expect(rep.someWithoutVoice).toBeUndefined();
    expect(rep.voicesDifferNoneHere).toBe(true);
    expect(rep.overrideTtsVoices?.qwen?.name).toBe('qwen-two');
  });

  it('does not say the opened book has none when it has a voice of its own', () => {
    const rep = merge([wren(designed('qwen-one'))], [inBook('book-2', designed('qwen-two'))]);
    expect(rep.someWithoutVoice).toBeUndefined();
    expect(rep.voicesDifferNoneHere).toBeUndefined();
  });

  it('does not mark a row whose voice is a clone', () => {
    const cloned: Partial<Character> = {
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-clone', provenance: 'cloned' } },
    };
    expect(merge([wren()], [inBook('book-2', cloned)]).someWithoutVoice).toBeUndefined();
  });

  const cloned = (name = 'qwen-clone'): Partial<Character> => ({
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name, provenance: 'cloned' } },
  });

  it('offers the next designed voice, never the clone it would have carried', () => {
    const anchor = [wren()];
    const siblings = [inBook('book-2', cloned()), inBook('book-3', designed('qwen-three'))];
    const rep = merge(anchor, siblings);
    expect(rep.overrideTtsVoices?.qwen).toEqual({ name: 'qwen-three' });
    expect(rep.overrideTtsVoices?.qwen).not.toBe(siblings[1].overrideTtsVoices?.qwen);
    expect(rep.ttsEngine).toBe('qwen');
    expect(rep.voicesDifferNoneHere).toBe(true);
    expect(anchor).toEqual([wren()]);
    expect(siblings).toEqual([
      inBook('book-2', cloned()),
      inBook('book-3', designed('qwen-three')),
    ]);
  });

  it('sets no mark when every one of the different voices is a clone', () => {
    const rep = merge(
      [wren()],
      [inBook('book-2', cloned('qwen-a')), inBook('book-3', cloned('qwen-b'))],
    );
    expect(rep.voicesDifferNoneHere).toBeUndefined();
    expect(rep.someWithoutVoice).toBeUndefined();
    expect(rep.clonedNoneHere).toBe(true);
  });

  it('counts a name as cloned when any row says so, though the carried one says designed', () => {
    const saysDesigned: Partial<Character> = {
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-clone', provenance: 'designed' } },
    };
    const rep = merge(
      [wren()],
      [
        inBook('book-2', saysDesigned),
        inBook('book-3', cloned()),
        inBook('book-4', designed('qwen-four')),
      ],
    );
    expect(rep.overrideTtsVoices?.qwen?.name).toBe('qwen-four');
    expect(rep.voicesDifferNoneHere).toBe(true);
  });

  it('marks a clone carried for a character the opened book does not have', () => {
    const rep = mergeSeriesCast([], [inBook('book-2', cloned())], 'book-1')[0];
    expect(rep.clonedNoneHere).toBe(true);
  });

  it('does not count a row that speaks through its link to an earlier book as voiceless', () => {
    const linked: Partial<Character> = {
      matchedFrom: { bookId: 'book-1', characterId: 'wren', bookTitle: 'One', confidence: 1 },
    };
    expect(
      merge([wren(designed())], [inBook('book-2', linked)]).someWithoutVoice,
    ).toBeUndefined();
  });

  it('does not count a borrowed slot shown on the row as differing from itself or missing', () => {
    const borrowed: Partial<Character> = {
      ...designed(),
      borrowedVoice: { ...designed() },
      matchedFrom: { bookId: 'book-1', characterId: 'wren', bookTitle: 'One', confidence: 1 },
    } as Partial<Character>;
    expect(
      merge([wren(designed())], [inBook('book-2', borrowed)]).someWithoutVoice,
    ).toBeUndefined();
  });

  it('does not mark a row when nobody has a voice', () => {
    const rep = merge([wren()], [inBook('book-2')]);
    expect(rep.someWithoutVoice).toBeUndefined();
    expect(rep.voicesDifferNoneHere).toBeUndefined();
  });
});

describe('mergeSeriesCast — row keys (#6604)', () => {
  const wren = (over: Partial<Character> = {}) =>
    char({ id: 'wren', name: 'Wren', voiceId: 'v_wren', ...over });
  const apart = (sourceBookId: string, declinedVoiceFrom: string[]) =>
    wren({ sourceBookId, declinedVoiceFrom });

  it('uses the plain id when no two rows share one', () => {
    const out = mergeSeriesCast(
      [char({ id: 'a' })],
      [char({ id: 'b', sourceBookId: 'b2' })],
      'b1',
    );
    expect(out.map((c) => c.rowKey)).toEqual(['a', 'b']);
  });

  it('keys a "Don\'t reuse" pair apart, the opened book keeping the plain id', () => {
    const out = mergeSeriesCast([wren()], [apart('b2', ['b1'])], 'b1');
    expect(out.map((c) => c.rowKey)).toEqual(['wren', 'b2::wren']);
    expect(out.map((c) => c.id)).toEqual(['wren', 'wren']);
  });

  it('keys two clashing rows that are both from other books apart', () => {
    const out = mergeSeriesCast([], [wren({ sourceBookId: 'b2' }), apart('b3', ['b2'])], 'b1');
    expect(out.map((c) => c.rowKey)).toEqual(['b2::wren', 'b3::wren']);
  });
});

describe('mergeSeriesCast — one row is what one approve writes (#6604)', () => {
  const qwen = (name: string, over: Partial<Character> = {}): Partial<Character> => ({
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name } },
    ...over,
  });
  const link = (bookId: string, characterId: string): Partial<Character> => ({
    matchedFrom: { bookId, characterId, bookTitle: bookId, confidence: 1 },
  });
  const marks = (c: Character) => ({
    fill: c.someWithoutVoice,
    differs: c.voicesDifferNoneHere,
    clone: c.clonedNoneHere,
    keeps: c.keepsClone,
    linked: c.linkedVoiceOnly,
  });
  const none = { fill: undefined, differs: undefined, clone: undefined, keeps: undefined, linked: undefined };
  const ids = (rows: Character[] | undefined) => rows?.map((c) => `${c.sourceBookId ?? 'b1'}:${c.id}`);

  it('keeps two rows on one link id apart, neither of which an approve of the other writes', () => {
    const out = mergeSeriesCast(
      [char({ id: 'wren', voiceId: 'bob', ...qwen('qwen-wren') })],
      [char({ id: 'bob', sourceBookId: 'b2' })],
      'b1',
    );
    expect(out.map((c) => ids(c.members))).toEqual([['b1:wren'], ['b2:bob']]);
    expect(out.map((c) => ids(c.alsoReaches))).toEqual([undefined, undefined]);
    expect(out.map((c) => ids(c.designReaches))).toEqual([undefined, undefined]);
    expect(out[1].overrideTtsVoices).toBeUndefined();
    expect(out.map(marks)).toEqual([none, none]);
  });

  it('does not name a row with a clone, which the approve never writes', () => {
    /* The same person as Wren, on a row of its own because of the mark on the third one. */
    const reach = (over: Partial<Character>) =>
      ids(
        mergeSeriesCast(
          [char({ id: 'wren', name: 'Wren' })],
          [
            char({ id: 'w2', name: 'Wren', sourceBookId: 'b2' }),
            char({ id: 'w3', name: 'Wren', sourceBookId: 'b3', notLinkedTo: [{ bookId: 'b2', characterId: 'w2' }], ...over }),
          ],
          'b1',
        )[0].alsoReaches,
      );
    expect(reach({})).toEqual(['b3:w3']);
    expect(reach({ overrideTtsVoices: { coqui: { name: 'c', provenance: 'cloned' } } })).toBeUndefined();
  });

  it("keeps a third row's namesakes apart, and names the one both approves would write", () => {
    const out = mergeSeriesCast(
      [char({ id: 'wren', name: 'Wren' })],
      [
        char({ id: 'w2', name: 'Wren', aliases: ['Wren Sparrow'], sourceBookId: 'b2' }),
        char({ id: 'w3', name: 'Wren Sparrow', sourceBookId: 'b3' }),
      ],
      'b1',
    );
    expect(out.map((c) => ids(c.members))).toEqual([['b1:wren', 'b2:w2'], ['b3:w3']]);
    expect(out.map((c) => ids(c.alsoReaches))).toEqual([undefined, ['b2:w2']]);
  });

  it('never puts two members marked "Not the same character" on one row', () => {
    const out = mergeSeriesCast(
      [char({ id: 'wren', name: 'Wren' })],
      [
        char({ id: 'w2', name: 'Wren', sourceBookId: 'b2' }),
        char({
          id: 'w3',
          name: 'Wren',
          sourceBookId: 'b3',
          notLinkedTo: [{ bookId: 'b2', characterId: 'w2' }],
        }),
      ],
      'b1',
    );
    expect(out.map((c) => ids(c.members))).toEqual([['b1:wren', 'b2:w2'], ['b3:w3']]);
    expect(ids(out[0].alsoReaches)).toEqual(['b3:w3']);
  });

  /* PR #6738 review pass 2: a design changes somebody else before anything is approved. */
  const uuid = (id: string, over: Partial<Character> = {}) =>
    qwen(`qwen-${id}`, { voiceUuid: id, ...over });
  const designReach = (one: Partial<Character>, two: Partial<Character>, ...rest: Character[]) =>
    ids(
      mergeSeriesCast(
        [char({ id: 'wren', name: 'Wren', ...one })],
        [char({ id: 'bob', name: 'Bob', sourceBookId: 'b2', ...two }), ...rest],
        'b1',
      )[0].designReaches,
    );
  const onBob = { voiceId: 'bob' };
  /* Shares Bob's voice on purpose, and is one person with him. */
  const shares = { ...onBob, sharedVoiceId: 'bob' };
  it.each<[string, Partial<Character>, Partial<Character>, boolean]>([
    ['on one old voice, with nothing but the link id in common', { ...onBob, ...qwen('qwen-bob') }, qwen('qwen-bob'), false],
    ['without a voice here, on the link id of an old one', onBob, qwen('qwen-bob'), false],
    ['when the other has no voice', onBob, {}, false],
    ['when the other has a uuid of its own', onBob, uuid('u2'), false],
    ['on one uuid', uuid('u1'), uuid('u1'), true],
    ['on one uuid, whatever the marks say', uuid('u1', { notLinkedTo: [{ bookId: 'b2', characterId: 'bob' }] }), uuid('u1'), true],
    ['on one uuid the other left, which moves off first', uuid('u1'), uuid('u1', { voiceId: 'wren', ownVoiceId: 'wren' }), false],
    ['on one uuid the other left, also when linked to this one', uuid('u1'), uuid('u1', { voiceId: 'wren', ownVoiceId: 'wren', ...link('b1', 'wren'), notLinkedTo: [{ bookId: 'b1', characterId: 'wren' }] }), false],
    ['on one uuid it only borrowed, which it leaves', uuid('u1', { voiceId: 'x', ownVoiceId: 'x' }), uuid('u1'), false],
    ['on two uuids', uuid('u1'), uuid('u2'), false],
    ['beside a My voice', uuid('u1'), { voiceUuid: 'u1', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'x', libraryUuid: 'l' } } }, false],
    ['beside a clone', uuid('u1'), uuid('u1', { overrideTtsVoices: { qwen: { name: 'x', provenance: 'cloned' } } }), false],
    ['marked different on one old voice', { ...shares, ...qwen('qwen-bob'), notLinkedTo: [{ bookId: 'b2', characterId: 'bob' }] }, qwen('qwen-bob'), false],
    ['kept apart by "Don\'t reuse" on one old voice', { ...shares, ...qwen('qwen-bob') }, qwen('qwen-bob', { declinedVoiceFrom: ['b1'] }), false],
    ['on one voice the other left but this one follows', uuid('u1', link('b2', 'bob')), uuid('u1', { voiceId: 'x', ownVoiceId: 'x', declinedVoiceFrom: ['b1'] }), true],
    ['on one old voice the other left but this one follows', qwen('qwen-wren', link('b2', 'bob')), qwen('qwen-wren', { voiceId: 'wren', ownVoiceId: 'wren', declinedVoiceFrom: ['b1'] }), true],
    ['on one uuid the other has left over, with no voice of its own', uuid('u1'), { voiceUuid: 'u1', borrowedVoice: {}, voiceId: 'x', ownVoiceId: 'x', overrideTtsVoices: undefined }, false],
    ['on one old voice the other left', { voiceId: 'x', ...qwen('qwen-x') }, qwen('qwen-x', { voiceId: 'x', ownVoiceId: 'x' }), false],
  ])('says whether a design changes the other character: %s', (_name, one, two, changes) => {
    expect(designReach(one, two)).toEqual(changes ? ['b2:bob'] : undefined);
  });

  /* #6597 -- the server moves a row whose source is on another file to a copy of its own first. */
  const lib = { overrideTtsVoices: { qwen: { name: 'x', libraryUuid: 'l' } }, ttsEngine: 'qwen' as const };
  it.each<[string, Partial<Character>, Partial<Character>, Partial<Character>, boolean]>([
    ['the other was left behind', {}, link('b3', 'cid'), uuid('u2'), false],
    ['this one was left behind', link('b3', 'cid'), {}, uuid('u2'), false],
    ['the other was left behind by a character on a My voice', {}, link('b3', 'cid'), { ...lib, voiceUuid: 'u1' }, false],
    ['the source of the other is on a My voice, and the window designed this file for her', {}, link('b3', 'cid'), { voiceUuid: 'u1', ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'x', libraryUuid: 'l', designUuid: 'u1' } as never } }, true],
    ['both were left behind by one character', link('b3', 'cid'), link('b3', 'cid'), uuid('u2'), true],
    ['the source of the other is on the file', {}, link('b3', 'cid'), uuid('u1'), true],
    ['the source of the other has no voice', {}, link('b3', 'cid'), {}, true],
    ['the source of the other is not in the window', {}, link('b9', 'cid'), {}, true],
    ['the other is linked to one with a voice of her own', {}, link('b3', 'cid'), uuid('u1', { voiceId: 'x', ownVoiceId: 'x', ...link('b1', 'dora') }), true],
    ['the other shares with this one on purpose', {}, { ...link('b3', 'cid'), voiceId: 'wren', sharedVoiceId: 'wren' }, uuid('u2'), true],
    ['the other shares with one who was left behind', {}, { voiceId: 'cid', sharedVoiceId: 'cid' }, uuid('u1', link('b1', 'dora')), false],
    ['this one shares with the other, who was left behind', { voiceId: 'bob', sharedVoiceId: 'bob' }, link('b3', 'cid'), uuid('u2'), true],
  ])('on one uuid: %s', (_name, one, two, source, changes) => {
    const out = mergeSeriesCast(
      [char({ id: 'wren', name: 'Wren', ...uuid('u1'), ...one }), char({ id: 'dora', name: 'Dora', ...uuid('u3') })],
      [
        char({ id: 'bob', name: 'Bob', sourceBookId: 'b2', ...uuid('u1'), ...two }),
        char({ id: 'cid', name: 'Cid', sourceBookId: 'b3', ...source }),
      ],
      'b1',
    );
    const named = [...(ids(out[0].designReaches) ?? []), ...(ids(out[0].members) ?? [])];
    expect(named.includes('b2:bob')).toBe(changes);
  });

  it('counts the same person on one old voice, on a row of its own because of a mark', () => {
    const old = qwen('qwen-wren');
    const out = mergeSeriesCast(
      [char({ id: 'wren', name: 'Wren', ...old })],
      [
        char({ id: 'wren', name: 'Wren', sourceBookId: 'b2', ...old }),
        char({ id: 'wren', name: 'Wren', sourceBookId: 'b3', ...old, notLinkedTo: [{ bookId: 'b2', characterId: 'wren' }] }),
      ],
      'b1',
    );
    expect(out.map((c) => ids(c.members))).toEqual([['b1:wren', 'b2:wren'], ['b3:wren']]);
    expect(ids(out[0].designReaches)).toEqual(['b3:wren']);
  });

  it('counts the same person on one uuid, also when that row was left behind', () => {
    const out = mergeSeriesCast(
      [char({ id: 'wren', name: 'Wren', ...uuid('u1') })],
      [
        char({ id: 'wren', name: 'Wren', sourceBookId: 'b2', ...uuid('u1') }),
        char({ id: 'wren', name: 'Wren', sourceBookId: 'b3', ...uuid('u1', link('b4', 'cid')), notLinkedTo: [{ bookId: 'b2', characterId: 'wren' }] }),
        char({ id: 'cid', name: 'Cid', sourceBookId: 'b4', ...uuid('u2') }),
      ],
      'b1',
    );
    expect(out.map((c) => ids(c.members))).toEqual([['b1:wren', 'b2:wren'], ['b3:wren', 'b4:cid']]);
    expect(ids(out[0].designReaches)).toEqual(['b3:wren']);
  });

  it('counts a row that shows a voice from its link, and plays the file of the uuid it still has', () => {
    const shown = { ...uuid('u1', { voiceId: 'x', ownVoiceId: 'x' }), borrowedVoice: { ...qwen('qwen-u1') } };
    expect(designReach(uuid('u1'), shown as Partial<Character>)).toEqual(['b2:bob']);
    expect(
      designReach(uuid('u1'), { ...qwen('q'), voiceUuid: 'u1', borrowedVoice: { ...uuid('u1') } } as Partial<Character>),
    ).toEqual(['b2:bob']);
  });

  /* The first design of a row with an old "Don't reuse" mark separates it, and takes these along. */
  it('names who a "Don\'t reuse" row takes along when its first design separates it', () => {
    const reach = (...rest: Character[]) =>
      ids(mergeSeriesCast([char({ id: 'wren', name: 'Wren', declinedVoiceFrom: ['b9'] }), ...rest], [], 'b1')[0].designReaches);
    const borrower = { voiceId: 'wren', ownVoiceId: 'wren', ...qwen('qwen-wren') };
    const notWren = { notLinkedTo: [{ bookId: 'b1', characterId: 'wren' }] };
    expect(reach(char({ id: 'bob', name: 'Bob', ...borrower }))).toEqual(['b1:bob']);
    expect(reach(char({ id: 'bob', name: 'Bob', ...borrower, voiceId: 'x' }))).toBeUndefined();
    expect(reach(char({ id: 'bob', name: 'Bob', ...borrower, voiceUuid: 'u2' }))).toBeUndefined();
    expect(reach(char({ id: 'bob', name: 'Bob', ...borrower, ...notWren }))).toBeUndefined();

    const across = (one: Partial<Character>, two: Partial<Character>, ...rest: Character[]) =>
      ids(
        mergeSeriesCast(
          [char({ id: 'wren', name: 'Wren', ...one })],
          [char({ id: 'bob', name: 'Bob', sourceBookId: 'b2', ...borrower, ...two }), ...rest],
          'b1',
        )[0].designReaches,
      );
    const marked = { declinedVoiceFrom: ['b9'] };
    /* A linked row goes along, also one marked "Not the same character", with the rows on its voice. */
    expect(across(marked, { ...link('b1', 'wren'), ...notWren })).toEqual(['b2:bob']);
    expect(across({}, { ...link('b1', 'wren'), ...notWren })).toBeUndefined();
    const left = { voiceId: 'x', ownVoiceId: 'x' };
    expect(across({ ...marked, ...left }, { ...link('b1', 'wren'), ...notWren })).toEqual(['b2:bob']);
    expect(across(marked, notWren)).toBeUndefined();
    const linked = char({ id: 'cid', name: 'Cid', sourceBookId: 'b2', voiceId: 'wren', ...link('b1', 'wren') });
    expect(across(marked, notWren, linked)).toEqual(['b2:bob']);
    expect(across(marked, notWren, { ...linked, voiceId: 'cid' })).toBeUndefined();
    expect(across(marked, notWren, { ...linked, sourceBookId: 'b3' })).toBeUndefined();
  });

  /* A row that left a share is moved to its own id by its design, and only then separated. */
  it('names who a "Don\'t reuse" row that left a share takes along from its own id', () => {
    const reach = (one: Partial<Character>) =>
      ids(
        mergeSeriesCast(
          [
            char({ id: 'wren', name: 'Wren', voiceId: 'x', ownVoiceId: 'x', ...one }),
            char({ id: 'bob', name: 'Bob', voiceId: 'wren', ...qwen('qwen-wren') }),
          ],
          [],
          'b1',
        )[0].designReaches,
      );
    expect(reach({ declinedVoiceFrom: ['b9'] })).toEqual(['b1:bob']);
    /* Nor does a uuid it has left over, which goes with the link. */
    expect(reach({ declinedVoiceFrom: ['b9'], voiceUuid: 'u1' })).toEqual(['b1:bob']);
    expect(reach({})).toBeUndefined();
  });

  /* A row that left a share keeps the uuid of its own voice, and who is linked to it plays that. */
  it('names a character on another row that is linked to one with a voice of its own', () => {
    const left = { voiceId: 'x', ownVoiceId: 'x' };
    const reach = (one: Partial<Character>, two: Partial<Character>) => {
      const out = mergeSeriesCast(
        [char({ id: 'bob', name: 'Bob' }), char({ id: 'wren', name: 'Wren', ...left, ...one })],
        [char({ id: 'b2', name: 'Bob', sourceBookId: 'b2', ...two })],
        'b1',
      );
      expect(out.map((c) => ids(c.members))).toEqual([['b1:bob', 'b2:b2'], ['b1:wren']]);
      return ids(out[1].designReaches);
    };
    expect(reach(uuid('u1'), uuid('u1', link('b1', 'wren')))).toEqual(['b2:b2']);
    expect(reach(uuid('u1'), uuid('u1'))).toBeUndefined();
    expect(reach(uuid('u1'), uuid('u2', link('b1', 'wren')))).toBeUndefined();
    /* With no voice of its own it leaves the uuid. */
    expect(reach({ voiceUuid: 'u1' }, uuid('u1', link('b1', 'wren')))).toBeUndefined();
  });

  /* A design of a row that only borrows its link puts it on its own id, with a voice of its own. */
  it('names who an approve reaches from the link id a design leaves the row on', () => {
    const left = { voiceId: 'x', ownVoiceId: 'x' };
    const reach = (one: Partial<Character>, two: Partial<Character>, ...rest: Character[]) =>
      ids(
        mergeSeriesCast(
          [char({ id: 'wren', name: 'Wren', ...one })],
          [char({ id: 'bob', name: 'Bob', sourceBookId: 'b2', ...two }), ...rest],
          'b1',
        )[0].alsoReaches,
      );
    const shares = { voiceId: 'wren', sharedVoiceId: 'wren' };
    expect(reach(uuid('u1', left), shares)).toEqual(['b2:bob']);
    expect(reach(uuid('u1', left), { voiceId: 'wren' })).toBeUndefined();
    /* It leaves the voice of a "Don't reuse" row with it. */
    const cid = char({ id: 'cid', name: 'Cid', sourceBookId: 'b3', voiceUuid: 'u1', declinedVoiceFrom: ['b9'] });
    expect(reach(uuid('u1', left), shares, cid)).toEqual(['b2:bob']);
    /* The other row leaves its link when the design moves it off the shared voice. */
    expect(reach(uuid('u1'), { id: 'wren', ...uuid('u1', left) })).toEqual(['b2:wren']);
    expect(reach(uuid('u1'), { id: 'wren', ...uuid('u2', left) })).toBeUndefined();
  });

  it('reads who keeps a voice apart from the rows as they are, not from a voice shown through a link', () => {
    const shown = {
      ...char({ id: 'cid', name: 'Cid', sourceBookId: 'b3', declinedVoiceFrom: ['b9'], ...link('b1', 'wren') }),
      ...uuid('u1'),
      borrowedVoice: { ...uuid('u1') },
    } as Character;
    const out = mergeSeriesCast(
      [char({ id: 'wren', name: 'Wren', ...uuid('u1') })],
      [char({ id: 'bob', name: 'Bob', voiceId: 'wren', sharedVoiceId: 'wren', sourceBookId: 'b2' }), shown],
      'b1',
    );
    expect(ids(out[0].alsoReaches)).toEqual(['b2:bob']);
  });

  it('counts a character that speaks through a link to one a design or an approve changes', () => {
    const cid = char({ id: 'cid', name: 'Cid', sourceBookId: 'b3', ...link('b2', 'bob') });
    expect(designReach(uuid('u1'), uuid('u1'), cid)).toEqual(['b2:bob', 'b3:cid']);
    /* Not once it has a voice of its own, nor one that follows somebody else. */
    expect(designReach(uuid('u1'), uuid('u1'), { ...cid, ...uuid('u3') })).toEqual(['b2:bob']);
    expect(designReach(uuid('u1'), uuid('u2'), cid)).toBeUndefined();
    const dee = char({ id: 'dee', name: 'Dee', sourceBookId: 'b4', ...uuid('u4'), ...link('b2', 'bob') });
    expect(designReach(uuid('u1'), uuid('u1'), { ...cid, ...link('b4', 'dee') }, dee)).toEqual(['b2:bob']);
    /* Nor one that speaks with a clone. */
    const clone = { overrideTtsVoices: { coqui: { name: 'c', provenance: 'cloned' } } } as Partial<Character>;
    expect(designReach(uuid('u1'), uuid('u1'), { ...cid, ...clone })).toEqual(['b2:bob']);
    /* One marked as somebody else than the designed row, which it is linked to. */
    const own = uuid('u1', { voiceId: 'x', ownVoiceId: 'x' });
    const eve = { ...cid, ...link('b1', 'wren'), notLinkedTo: [{ bookId: 'b1', characterId: 'wren' }] };
    expect(designReach(own, {}, eve)).toEqual(['b3:cid']);

    const out = mergeSeriesCast(
      [char({ id: 'wren', name: 'Wren' })],
      [char({ id: 'w2', name: 'Wren', sourceBookId: 'b2', ...uuid('u2') }), { ...cid, ...link('b2', 'w2') }],
      'b1',
    );
    expect(out.map((c) => ids(c.members))).toEqual([['b1:wren', 'b2:w2'], ['b3:cid']]);
    expect(ids(out[0].alsoReaches)).toEqual(['b3:cid']);
  });

  it('follows a link through a book in between, and stops at a loop', () => {
    const out = mergeSeriesCast(
      [char({ id: 'a' })],
      [
        char({ id: 'b', sourceBookId: 'b2', ...link('b1', 'a') }),
        char({ id: 'c', sourceBookId: 'b3', ...link('b2', 'b') }),
        char({ id: 'd', sourceBookId: 'b4', ...link('b5', 'e') }),
        char({ id: 'e', sourceBookId: 'b5', ...link('b4', 'd') }),
      ],
      'b1',
    );
    expect(out.map((c) => ids(c.members))).toEqual([
      ['b1:a', 'b2:b', 'b3:c'],
      ['b4:d', 'b5:e'],
    ]);
  });

  it.each([
    ['a book that is not here', link('b9', 'old')],
    ['a row without a voice', link('b3', 'wren')],
  ])('does not count a link to %s as a voice', (_what, over) => {
    const out = mergeSeriesCast(
      [char({ id: 'wren', ...qwen('qwen-wren') })],
      [char({ id: 'wren', sourceBookId: 'b2', ...over }), char({ id: 'wren', sourceBookId: 'b3' })],
      'b1',
    );
    expect(out).toHaveLength(1);
    expect(marks(out[0])).toEqual({ ...none, fill: true });
  });

  it('counts a link that leads to a voice through a row without one', () => {
    const out = mergeSeriesCast(
      [char({ id: 'wren', ...qwen('qwen-wren') })],
      [
        char({ id: 'wren', sourceBookId: 'b2', ...link('b3', 'wren') }),
        char({ id: 'wren', sourceBookId: 'b3', ...link('b1', 'wren') }),
      ],
      'b1',
    );
    expect(marks(out[0])).toEqual(none);
  });

  /* The server takes a voice only from a row that holds it itself. */
  const lent = (name: string): Partial<Character> => ({
    ...qwen(name),
    ...link('b9', 'old'),
    borrowedVoice: qwen(name) as Character['borrowedVoice'],
  });

  it('does not offer a voice that reaches a row only through its link', () => {
    const out = mergeSeriesCast(
      [char({ id: 'wren' })],
      [char({ id: 'wren', sourceBookId: 'b2', ...lent('qwen-old') })],
      'b1',
    );
    expect(marks(out[0])).toEqual({ ...none, linked: true });
  });

  it('offers the voice a row holds itself, not the one a link lends to the row before it', () => {
    const out = mergeSeriesCast(
      [char({ id: 'wren' })],
      [
        char({ id: 'wren', sourceBookId: 'b2', ...lent('qwen-old') }),
        char({ id: 'wren', sourceBookId: 'b3', ...qwen('qwen-three') }),
      ],
      'b1',
    );
    expect(out[0].overrideTtsVoices?.qwen?.name).toBe('qwen-three');
    expect(marks(out[0])).toEqual({ ...none, differs: true });
  });

  it.each(['qwen', 'coqui'] as const)('marks a clone on %s as one no approve replaces', (engine) => {
    const clone = { overrideTtsVoices: { [engine]: { name: 'c', provenance: 'cloned' } } } as Partial<Character>;
    const designed = char({ id: 'wren', sourceBookId: 'b2', ...qwen('qwen-two') });
    const here = mergeSeriesCast([char({ id: 'wren', ...clone })], [designed], 'b1');
    expect(marks(here[0])).toEqual({ ...none, keeps: true });
    const elsewhere = mergeSeriesCast([], [char({ id: 'wren', sourceBookId: 'b3', ...clone })], 'b1');
    expect(marks(elsewhere[0])).toEqual({ ...none, clone: true });
  });

  it('does not offer the designed voice of a row that also holds a clone', () => {
    const out = mergeSeriesCast(
      [char({ id: 'wren' })],
      [
        char({
          id: 'wren',
          sourceBookId: 'b2',
          ttsEngine: 'qwen',
          overrideTtsVoices: { qwen: { name: 'qwen-two' }, coqui: { name: 'c', provenance: 'cloned' } },
        }),
      ],
      'b1',
    );
    expect(marks(out[0])).toEqual({ ...none, clone: true });
  });
});

/* PR #6738 review pass 3 (owner decision). The server's half, over the same series, is in
   server/src/routes/voice-override-linked.voiceless-source.test.ts. */
describe('mergeSeriesCast — characters linked to one and the same other character (#6604)', () => {
  const BOOKS = ['b1', 'b2', 'b3', 'b4'];
  const cases = linkedSeries(BOOKS).flatMap((s) => s.opened.map((rows, i) => [s.name, i + 1, s.casts, rows] as const));

  it.each(cases)('%s, opened on Book %i', (_name, opened, casts, rows) => {
    const cast = (i: number) => casts[i].map((c) => char(c as Partial<Character> & { id: string }));
    const siblings = casts.flatMap((_c, i) =>
      i === opened - 1 ? [] : cast(i).map((c) => ({ ...c, sourceBookId: BOOKS[i] })),
    );
    const out = mergeSeriesCast(cast(opened - 1), siblings, BOOKS[opened - 1]);
    const keys = (list: Character[] | undefined) =>
      list?.map((c) => `${BOOKS.indexOf(c.sourceBookId ?? BOOKS[opened - 1]) + 1}:${c.id}`);
    expect(out.map((c) => ({ members: keys(c.members), also: keys(c.alsoReaches) }))).toEqual(
      rows.map(({ members, also }) => ({ members, also })),
    );
  });
});

/* The server's half: voice-override-linked.voiceless-source.test.ts runs the same table. */
describe('mergeSeriesCast: others on the file of a row that does not play it (#6597)', () => {
  const BOOKS = ['b1', 'b2', 'b3'];

  it.each(sharedFileStates(BOOKS).map((s) => [s.name, s] as const))('%s', (_name, { casts, changes }) => {
    const [one, two, three] = casts.map(([c], i) =>
      char({ ...c, ...(i === 1 ? {} : { sourceBookId: BOOKS[i] }) } as Partial<Character> & { id: string }),
    );
    const wren = mergeSeriesCast([two], [one, three], 'b2').find((r) => r.members!.some((m) => m.id === 'wren' && !m.sourceBookId))!;
    const named = (wren.designReaches ?? []).filter((c) => c.sourceBookId === 'b3').map((c) => `3:${c.id}`);
    expect(named).toEqual(changes);
  });
});

/* #7053 - the server's rule: a designed voice is for one language, and no language differs from none. */
describe('voiceAllowedInBook', () => {
  const designed = char({ id: 'd', overrideTtsVoices: { qwen: { name: 'qwen-d' } } });
  const readyMade = char({ id: 'r', overrideTtsVoices: { kokoro: { name: 'am_onyx' } } });
  const cloned = char({
    id: 'c',
    overrideTtsVoices: { qwen: { name: 'qwen-c', provenance: 'cloned' } },
  });
  const myVoice = char({
    id: 'm',
    overrideTtsVoices: { qwen: { name: 'qwen-m', libraryUuid: 'lib-1' } },
  });
  /* [the voice's book, the book it is offered in, may a design cross] */
  const pairs: Array<[string | undefined, string | undefined, boolean]> = [
    ['en', 'en', true],
    ['en', 'ru', false],
    ['ru', 'en', false],
    ['en', undefined, true],
    [undefined, 'ru', true],
    [undefined, undefined, true],
    ['', 'ru', true],
    ['en', '  ', true],
    ['en-US', 'en', true],
    ['en', 'en-GB', true],
    [' RU-ru ', 'ru', true],
    ['en-US', 'ru-RU', false],
  ];

  it.each(pairs)('a designed voice of a %j book in a %j book: %s', (from, to, allowed) => {
    expect(voiceAllowedInBook(designed, from, to)).toBe(allowed);
  });

  it.each(pairs)('any other voice of a %j book is allowed in a %j book', (from, to) => {
    for (const c of [readyMade, cloned, myVoice]) expect(voiceAllowedInBook(c, from, to)).toBe(true);
  });

  it('reads the old singular Qwen pick as a design', () => {
    const old = { ...char({ id: 'o' }), overrideTtsVoice: { engine: 'qwen', name: 'qwen-o' } };
    expect(voiceAllowedInBook(old, 'en', 'ru')).toBe(false);
  });
});

/* #7053 -- the server's half is in voice-override-linked.voiceless-source.test.ts. */
describe('mergeSeriesCast over books of two languages (#7053)', () => {
  const ids = ['b1', 'b2', 'b3'];
  const merged = (name: string) => {
    const state = languageStates(ids).find((s) => s.name === name)!;
    const [first, ...rest] = state.books;
    const siblings = rest.map((b, i) => ({
      ...(b.row as unknown as Character),
      sourceBookId: ids[i + 1],
      sourceBookLanguage: b.language,
    }));
    const rows = mergeSeriesCast([first.row as unknown as Character], siblings, ids[0], first.language);
    return { state, rows };
  };

  it.each(languageStates(ids).map((s) => s.name))('carries and marks what the save changes: %s', (name) => {
    const { state, rows } = merged(name);
    const [row] = rows;
    expect(row.overrideTtsVoices?.qwen?.name).toBe(state.carried);
    const marks = {
      someWithoutVoice: row.someWithoutVoice,
      voicesDifferNoneHere: row.voicesDifferNoneHere,
      clonedNoneHere: row.clonedNoneHere,
    };
    expect(Object.fromEntries(Object.entries(marks).filter(([, v]) => v))).toEqual(state.marks);
  });

  it('is one row over both languages', () => {
    expect(merged('opened in English, Russian has none').rows).toHaveLength(1);
  });

  it('does not count an English row as one an approve also reaches', () => {
    const { rows } = merged('an English row an approve would reach');
    expect(rows).toHaveLength(2);
    expect(rows[0].alsoReaches).toBeUndefined();
  });

  it('nor from a book with no language set, whose design is told as Russian', () => {
    const state = languageStates(ids).find((s) => s.name === 'an English row an approve would reach')!;
    const [, russian, english] = state.books;
    const [row] = mergeSeriesCast(
      [{ ...russian.row, notLinkedTo: [] } as unknown as Character],
      [
        { ...russian.row, sourceBookId: ids[1], sourceBookLanguage: 'ru' },
        { ...english.row, sourceBookId: ids[2], sourceBookLanguage: 'en' },
      ] as unknown as Character[],
      ids[0],
    );
    expect(row.designLanguages).toEqual(['ru']);
    expect(row.alsoReaches).toBeUndefined();
  });

  it('does not count an English row as one a new design reaches', () => {
    const { rows } = merged('an English row on the file a design would write');
    expect(rows).toHaveLength(2);
    expect(rows[0].designReaches).toBeUndefined();
  });
});

/* #7100 - only a design whose language can be told is another language's. */
describe('mergeSeriesCast - a design no book tells the language of (#7100)', () => {
  it('keeps the row of its holder, who an English book is linked to on a ready-made voice', () => {
    const lent = { voiceUuid: 'one-uuid', overrideTtsVoices: { qwen: { name: 'qwen-one-uuid' } } };
    const holder = char({ id: 'ptitsa', voiceId: 'ptitsa', ttsEngine: 'qwen', ...lent });
    const linked = char({
      id: 'wren',
      voiceId: 'ptitsa',
      ttsEngine: 'kokoro',
      matchedFrom: { bookId: 'b1', characterId: 'ptitsa', bookTitle: 'Book One', confidence: 1 },
      ...lent,
      borrowedVoice: lent,
      sourceBookId: 'b2',
      sourceBookLanguage: 'en',
    } as Partial<Character> & { id: string });
    const rows = mergeSeriesCast([holder], [linked], 'b1');
    expect(rows).toHaveLength(1);
    expect(rows[0].overrideTtsVoices?.qwen?.name).toBe('qwen-one-uuid');
    expect(rows[0].someWithoutVoice).toBeUndefined();
  });
});
