/* #6608, plan 317 part 2 and its state table. Expected values are written by hand from the plan.
   Which voice a render plays after a link is tested in linked-voice.plays.test.ts. */
import { describe, expect, it } from 'vitest';
import type { TtsEngine } from '../tts/model-keys.js';
import { qwenStorageKey } from '../tts/voice-mapping.js';
import {
  lendDeclined,
  carryLent,
  dropLink,
  hasOwnVoiceMark,
  holdsOwnVoice,
  playingEngine,
  lentOf,
  markFilled,
  lentByPlay,
  oldLent,
  ownValue,
  takeFromLink,
  withLinkId,
  type LinkedVoice,
} from './linked-voice.js';

const WREN = { bookId: 'one', characterId: 'wren' };
const BOB = { bookId: 'two', characterId: 'bob' };

type Row = Parameters<typeof lentOf>[0];

const A = { name: 'qwen-a' };
const B = { name: 'qwen-b' };
const T = { name: 'qwen-t' };

/** A row linked to the old Wren whose every value came through that link. */
const lentA = (over: Partial<Row> = {}): Row => ({
  id: 'x',
  voiceId: 'wren',
  matchedFrom: WREN,
  voiceUuid: 'a',
  ttsEngine: 'qwen',
  voiceStyle: 'old persona',
  overrideTtsVoices: { qwen: A, kokoro: { name: 'af_old' } },
  linkedVoice: {
    from: WREN,
    voiceUuid: 'a',
    ttsEngine: 'qwen',
    voiceStyle: 'old persona',
    slots: { qwen: A, kokoro: { name: 'af_old' } },
  },
  ...over,
});

const bob = (over: Partial<Row> = {}): Row => ({
  id: 'bob',
  voiceUuid: 'b',
  ttsEngine: 'qwen',
  voiceStyle: 'bob persona',
  overrideTtsVoices: { qwen: B, kokoro: { name: 'am_p' } },
  ...over,
});

const silentBob: Row = { id: 'bob' };

/** An English book in a project on Qwen. */
const context = (shown: Row) => ({ engine: 'qwen' as const, language: 'en', shown });

/** The caller of takeFromLink sets the new link. */
const link = (row: Row, voice: Row): Row => ({
  ...takeFromLink(row, voice, BOB, context(row)),
  matchedFrom: BOB,
  voiceId: 'bob',
});

const NOTHING_LENT = { slots: [], ttsEngine: false, voiceStyle: false };
const ALL_OF_B = { slots: ['qwen'], ttsEngine: true, voiceStyle: true };

describe('takeFromLink', () => {
  it('row 1: lent A and Kokoro take B and Kokoro P, all lent', () => {
    const next = link(lentA(), bob());
    expect(next.overrideTtsVoices).toEqual({ qwen: B, kokoro: { name: 'am_p' } });
    expect(next.voiceUuid).toBe('b');
    expect(next.voiceStyle).toBe('bob persona');
    expect(next.linkedVoice).toEqual({
      from: BOB,
      voiceUuid: 'b',
      ttsEngine: 'qwen',
      voiceStyle: 'bob persona',
      slots: { qwen: B, kokoro: { name: 'am_p' } },
    });
    expect(lentOf(next)).toEqual({ slots: ['qwen', 'kokoro'], ttsEngine: true, voiceStyle: true });
  });

  it('row 2: the new character has only B, so the Kokoro slot goes', () => {
    const next = link(lentA(), bob({ overrideTtsVoices: { qwen: B } }));
    expect(next.overrideTtsVoices).toEqual({ qwen: B });
    expect(lentOf(next)).toEqual(ALL_OF_B);
  });

  it('row 3: the new character has no voice, so nothing is left', () => {
    const next = link(lentA(), silentBob);
    expect(next.overrideTtsVoices).toEqual({});
    expect(next.voiceUuid).toBeUndefined();
    expect(next.ttsEngine).toBeUndefined();
    expect(next.voiceStyle).toBeUndefined();
    expect(next.linkedVoice).toEqual({ from: BOB });
  });

  it('row 4: after row 3 the new character gets B, and she takes it, lent', () => {
    const next = link(link(lentA(), silentBob), bob({ overrideTtsVoices: { qwen: B } }));
    expect(next.overrideTtsVoices).toEqual({ qwen: B });
    expect(next.voiceUuid).toBe('b');
    expect(lentOf(next)).toEqual(ALL_OF_B);
  });

  it('row 5: the new character has a clone, so she keeps A as her own', () => {
    const clone = { name: 'qwen-c', libraryUuid: 'c', provenance: 'cloned' as const };
    const next = link(lentA(), bob({ overrideTtsVoices: { qwen: clone } }));
    expect(next.overrideTtsVoices).toEqual({ qwen: A, kokoro: { name: 'af_old' } });
    expect(next.voiceUuid).toBe('a');
    expect(next.voiceStyle).toBe('old persona');
    expect(next.linkedVoice).toEqual({ from: BOB });
    expect(lentOf(next)).toEqual(NOTHING_LENT);
  });

  it.each(['bob', 'x'])('row 6: own tuned T stays T (her voiceId is %s)', (voiceId) => {
    const own: Row & { voiceState: string } = {
      id: 'x',
      voiceId,
      matchedFrom: WREN,
      voiceUuid: 't',
      voiceState: 'tuned',
      overrideTtsVoices: { qwen: T },
    };
    const next = link(own, bob({ overrideTtsVoices: { qwen: B } }));
    expect(next.overrideTtsVoices).toEqual({ qwen: T });
    expect(next.voiceUuid).toBe('t');
    expect(lentOf(next).slots).toEqual([]);

    // A pick on Bob also sets his engine (routes/voices.ts).
    const again = link(next, bob({ ttsEngine: 'kokoro' }));
    expect(again.overrideTtsVoices).toEqual({ qwen: T, kokoro: { name: 'am_p' } });
    expect(again.voiceUuid).toBe('t');
    expect(lentOf(again).slots).toEqual(['kokoro']);
    expect(again.ttsEngine).toBe('qwen');
    expect(lentOf(again).ttsEngine).toBe(false);
  });

  it('row 7: own Kokoro P and engine stay, the lent Qwen voice becomes B', () => {
    const row = lentA({
      ttsEngine: 'kokoro',
      overrideTtsVoices: { qwen: A, kokoro: { name: 'af_mine' } },
    });
    const next = link(row, bob());
    expect(next.overrideTtsVoices).toEqual({ qwen: B, kokoro: { name: 'af_mine' } });
    expect(next.ttsEngine).toBe('kokoro');
    expect(next.voiceUuid).toBe('b');
    expect(lentOf(next)).toEqual({ slots: ['qwen'], ttsEngine: false, voiceStyle: true });
  });

  it('row 8: lent A on a tuned row takes B, lent', () => {
    const row = { ...lentA(), voiceState: 'tuned' };
    const next = link(row, bob({ overrideTtsVoices: { qwen: B } }));
    expect(next.overrideTtsVoices).toEqual({ qwen: B });
    expect(lentOf(next)).toEqual(ALL_OF_B);
  });

  it('row 12: the same character is on T now, so she takes T, lent', () => {
    const wren = bob({ id: 'wren', voiceUuid: 't', overrideTtsVoices: { qwen: T } });
    const next = takeFromLink(lentA(), wren, WREN, context(lentA()));
    expect(next.overrideTtsVoices).toEqual({ qwen: T });
    expect(next.voiceUuid).toBe('t');
    expect(lentOf(next)).toEqual(ALL_OF_B);
  });

  it('a Qwen My voice taken through a link keeps the whole slot', () => {
    const mine = {
      name: 'qwen-lib',
      libraryUuid: 'lib',
      provenance: 'designed' as const,
      variants: { angry: { name: 'qwen-lib-angry' } },
    };
    const next = link(lentA(), bob({ voiceUuid: 'lib', overrideTtsVoices: { qwen: mine } }));
    expect(next.overrideTtsVoices?.qwen).toEqual(mine);
    expect(next.voiceUuid).toBe('lib');
    expect(next.linkedVoice?.slots?.qwen).toEqual({ name: 'qwen-lib', libraryUuid: 'lib' });
  });

  it('reads the old field overrideTtsVoice on the source', () => {
    const old: Row = { id: 'bob', overrideTtsVoice: { engine: 'qwen', name: 'qwen-b' } };
    const next = link(lentA(), old);
    expect(next.overrideTtsVoices).toEqual({ qwen: B });
    expect(next.voiceUuid).toBeUndefined();
    expect(lentOf(next).slots).toEqual(['qwen']);
  });

  it('drops the own-voice mark and an outdated shared mark when the Qwen voice is replaced', () => {
    const next = link(lentA({ ownVoiceId: 'wren', sharedVoiceId: 'wren' }), bob());
    expect(next.ownVoiceId).toBeUndefined();
    expect(next.sharedVoiceId).toBeUndefined();
    expect(link(lentA({ sharedVoiceId: 'bob' }), bob()).sharedVoiceId).toBe('bob');
  });

  it('keeps both marks when the Qwen voice is her own', () => {
    const own = lentA({ voiceUuid: 't', ownVoiceId: 'wren', sharedVoiceId: 'wren' });
    const next = link(own, bob());
    expect(next.ownVoiceId).toBe('wren');
    expect(next.sharedVoiceId).toBe('wren');
  });

  /* A row with only a Kokoro voice of its own and Bob's voiceId, whose link was removed. */
  const unlinked = (): Row =>
    dropLink({
      id: 'x',
      voiceId: 'bob',
      sharedVoiceId: 'wren',
      ttsEngine: 'kokoro',
      overrideTtsVoices: { kokoro: { name: 'af_mine' } },
    });

  it('drops the own-voice mark when it fills an empty Qwen slot', () => {
    expect(unlinked().ownVoiceId).toBe('x');
    const next = link(unlinked(), bob());
    expect(next.overrideTtsVoices).toEqual({ qwen: B, kokoro: { name: 'af_mine' } });
    expect(lentOf(next).slots).toEqual(['qwen']);
    expect(next.ownVoiceId).toBeUndefined();
    expect(next.sharedVoiceId).toBeUndefined();
    expect(next.ttsEngine).toBe('kokoro');
  });

  it('drops the own-voice mark also when neither row has a Qwen voice', () => {
    expect(link(unlinked(), silentBob).ownVoiceId).toBeUndefined();
  });
});

describe('takeFromLink: a My voice she had only through the old link, and a clone', () => {
  const myVoice = { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' as const };
  const clone = { name: 'qwen-c', libraryUuid: 'c', provenance: 'cloned' as const };
  const cloned = bob({ voiceUuid: 'c', overrideTtsVoices: { qwen: clone } });
  /** Her stored row holds nothing: the voice comes to her through the old link. */
  const bare: Row = { id: 'x', voiceId: 'wren', matchedFrom: WREN };

  it.each(['lib', undefined])('she keeps and plays the My voice (voiceUuid %s)', (voiceUuid) => {
    const shown: Row = {
      ...bare,
      voiceUuid,
      voiceStyle: 'a sly voice',
      overrideTtsVoices: { qwen: myVoice },
    };
    const next = takeFromLink(bare, cloned, BOB, context(shown));
    expect(next.overrideTtsVoices).toEqual({ qwen: myVoice });
    expect(next.voiceUuid).toBe(voiceUuid);
    expect(next.voiceStyle).toBe('a sly voice');
    expect(next.ttsEngine).toBe('qwen');
    expect(playingEngine(next, context(shown))).toBe('qwen');
    expect(next.linkedVoice).toEqual({ from: BOB });
  });

  it('a My voice on a row without a uuid leaves the voiceUuid she has', () => {
    const row: Row = { ...bare, voiceUuid: 'old' };
    const shown: Row = { ...bare, overrideTtsVoices: { qwen: myVoice } };
    expect(takeFromLink(row, cloned, BOB, context(shown)).voiceUuid).toBe('old');
  });

  it('she gets nothing of a lent clone', () => {
    const shown: Row = { ...bare, voiceUuid: 'c', overrideTtsVoices: { qwen: clone } };
    const next = takeFromLink(bare, cloned, BOB, context(shown));
    expect(next.overrideTtsVoices).toBeUndefined();
    expect(next.voiceUuid).toBeUndefined();
    expect(next.linkedVoice).toEqual({ from: BOB });
  });
});

describe('takeFromLink: nothing of another character is put beside a clone', () => {
  const coqui = { name: 'xtts-real', libraryUuid: 'lib-123', provenance: 'cloned' as const };

  it('fills no gap and sets no engine or persona on a row that holds a clone', () => {
    const row: Row = { id: 'x', overrideTtsVoices: { coqui } };
    const next = takeFromLink(row, bob(), BOB, context(row));
    expect(next.overrideTtsVoices).toEqual({ coqui });
    expect(next.voiceUuid).toBeUndefined();
    expect(next.ttsEngine).toBeUndefined();
    expect(next.voiceStyle).toBeUndefined();
    expect(next.linkedVoice).toEqual({ from: BOB });
  });

  it('still replaces what came through the old link', () => {
    const row = lentA({ overrideTtsVoices: { qwen: A, coqui } });
    const next = takeFromLink(row, bob(), BOB, context(row));
    expect(next.overrideTtsVoices).toEqual({ qwen: B, coqui });
    expect(next.voiceUuid).toBe('b');
    expect(next.voiceStyle).toBe('bob persona');
  });
});

describe('takeFromLink: a uuid beside a My voice', () => {
  it('takes the My voice without the uuid, and writes none in the mark', () => {
    const mine = { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' as const };
    const row: Row = { id: 'x', voiceUuid: 'old' };
    const next = takeFromLink(row, bob({ overrideTtsVoices: { qwen: mine } }), BOB, context(row));
    expect(next.overrideTtsVoices).toEqual({ qwen: mine });
    expect(next.voiceUuid).toBeUndefined();
    expect(next.linkedVoice?.voiceUuid).toBeUndefined();
  });
});

describe('lendDeclined', () => {
  const own: Row = { id: 'x', voiceUuid: 't', overrideTtsVoices: { qwen: T } };

  it('a designed voice on a row with no link becomes lent, so the link takes it', () => {
    const lent = lendDeclined(own, BOB);
    expect(lentOf(lent).slots).toEqual(['qwen']);
    expect(takeFromLink(lent, bob(), BOB, context(own)).voiceUuid).toBe('b');
  });

  it.each([
    ['a My voice', { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' as const }],
    ['a clone', { name: 'qwen-c', libraryUuid: 'c', provenance: 'cloned' as const }],
  ])('%s stays hers', (_what, qwen) => {
    const row: Row = { ...own, overrideTtsVoices: { qwen } };
    expect(lendDeclined(row, BOB)).toBe(row);
  });
});

describe('takeFromLink: a voice she keeps is never named by the mark', () => {
  const myVoice = { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' as const };
  const theirs = { name: 'qwen-their-lib', libraryUuid: 'their', provenance: 'designed' as const };
  const clone = { name: 'qwen-c', libraryUuid: 'c', provenance: 'cloned' as const };
  const kept: [string, TtsEngine, Partial<Row>][] = [
    ['designed', 'qwen', { voiceUuid: 't', overrideTtsVoices: { qwen: T } }],
    ['My', 'qwen', { voiceUuid: 'lib', overrideTtsVoices: { qwen: myVoice } }],
    ['Kokoro', 'kokoro', { overrideTtsVoices: { kokoro: { name: 'af_mine' } } }],
  ];
  const others: [string, Row][] = [
    ['a designed voice', bob({ overrideTtsVoices: { qwen: B } })],
    ['a My voice', bob({ voiceUuid: 'their', overrideTtsVoices: { qwen: theirs } })],
    ['a Kokoro voice', { id: 'bob', overrideTtsVoices: { kokoro: { name: 'am_p' } } }],
    ['a clone', bob({ voiceUuid: 'c', overrideTtsVoices: { qwen: clone } })],
    ['no voice', silentBob],
  ];
  const cases = kept.flatMap(([mine, engine, voice]) =>
    others.map(([his, other]) => [mine, his, engine, voice, other] as const),
  );

  it.each(cases)('her %s voice, the new character has %s', (_mine, _his, engine, voice, other) => {
    const row: Row = {
      id: 'x',
      voiceId: 'wren',
      matchedFrom: WREN,
      linkedVoice: { from: WREN },
      ...voice,
    };
    const next = link(row, other);
    expect(next.overrideTtsVoices?.[engine]).toEqual(voice.overrideTtsVoices?.[engine]);
    expect(next.linkedVoice?.from).toEqual(BOB);
    expect(lentOf(next).slots).not.toContain(engine);
    expect(holdsOwnVoice(next, other.voiceUuid)).toBe(true);
  });
});

describe('withLinkId', () => {
  /** Her row with a voice of her own, and the own-voice mark on `ownVoiceId`. */
  const own = (ownVoiceId: string | undefined): Row => ({
    id: 'x',
    voiceId: 'wren',
    ...(ownVoiceId ? { ownVoiceId } : {}),
    matchedFrom: WREN,
    voiceUuid: 't',
    overrideTtsVoices: { qwen: T },
  });
  const relink = (row: Row) => withLinkId(row, takeFromLink(row, bob(), BOB, context(row)), 'bob');

  it('moves a valid own-voice mark to the new id', () => {
    const next = relink(own('wren'));
    expect(next.voiceId).toBe('bob');
    expect(next.ownVoiceId).toBe('bob');
  });

  it('leaves an outdated own-voice mark as it is', () => {
    const next = relink(own('older'));
    expect(next.voiceId).toBe('bob');
    expect(next.ownVoiceId).toBe('older');
  });

  it('adds no mark', () => {
    const next = relink(own(undefined));
    expect(next.voiceId).toBe('bob');
    expect(next).not.toHaveProperty('ownVoiceId');
  });

  it('gives no mark back that takeFromLink took off', () => {
    const next = relink(lentA({ ownVoiceId: 'wren' }));
    expect(next.voiceId).toBe('bob');
    expect(next).not.toHaveProperty('ownVoiceId');
  });

  it('a lent voice without a uuid is found by the new voiceId', () => {
    const row: Row = { id: 'x', voiceId: 'wren', matchedFrom: WREN };
    const source: Row = { id: 'bob', voiceId: 'bob', overrideTtsVoices: { qwen: B } };
    const taken = takeFromLink(row, source, BOB, context(row));
    const next: Row = { ...withLinkId(row, taken, 'bob'), matchedFrom: BOB };
    expect(qwenStorageKey(next, next.id)).toBe(qwenStorageKey(source, source.id));
    expect(lentOf(next).slots).toEqual(['qwen']);
  });

  it('changes neither row', () => {
    const before = own('wren');
    const next = takeFromLink(before, bob(), BOB, context(before));
    const copies = structuredClone([before, next]);
    withLinkId(before, next, 'bob');
    expect([before, next]).toEqual(copies);
  });
});

describe('lentOf', () => {
  it('lends nothing on a row without a mark', () => {
    expect(lentOf(lentA({ linkedVoice: undefined }))).toEqual(NOTHING_LENT);
  });

  it('lends nothing when the link changed and the mark is old', () => {
    expect(lentOf(lentA({ matchedFrom: BOB }))).toEqual(NOTHING_LENT);
    expect(lentOf(lentA({ matchedFrom: { bookId: 'other', characterId: 'wren' } }))).toEqual(
      NOTHING_LENT,
    );
  });

  it('row 27: a mark that names file K lends nothing on a row whose slot is T', () => {
    const mark: LinkedVoice = { from: WREN, voiceUuid: 'k', slots: { qwen: { name: 'qwen-k' } } };
    const row: Row = {
      id: 'x',
      matchedFrom: WREN,
      voiceUuid: 't',
      overrideTtsVoices: { qwen: T },
      linkedVoice: mark,
    };
    expect(lentOf(row)).toEqual(NOTHING_LENT);
  });

  it('lends the Qwen voice only when slot and uuid both match', () => {
    expect(lentOf(lentA({ voiceUuid: 't' })).slots).toEqual(['kokoro']);
  });

  it('never lends a cloned voice, also when it equals the mark', () => {
    const row = lentA({ overrideTtsVoices: { qwen: { ...A, provenance: 'cloned' } } });
    expect(lentOf(row).slots).toEqual([]);
  });

  it.each([
    null,
    'text',
    {},
    { from: null },
    { from: {} },
    { slots: { qwen: A }, voiceUuid: 'a' },
    { from: { bookId: 'one' }, slots: { qwen: A }, voiceUuid: 'a' },
    { from: WREN, slots: null },
    { from: WREN, slots: { qwen: null } },
  ])('a damaged mark lends nothing and does not throw (%j)', (damaged) => {
    const linkedVoice = damaged as unknown as LinkedVoice;
    expect(lentOf(lentA({ linkedVoice }))).toEqual(NOTHING_LENT);
    for (const matchedFrom of [null, { bookId: 'one' }]) {
      expect(lentOf(lentA({ linkedVoice, matchedFrom }))).toEqual(NOTHING_LENT);
    }
    expect(link(lentA({ linkedVoice }), bob()).overrideTtsVoices?.qwen).toEqual(A);
  });
});

describe('ownValue', () => {
  it('row 26: on Kokoro it leaves a lent Qwen voice lent', () => {
    const row = lentA();
    const next = ownValue(row, 'kokoro');
    expect(lentOf(next)).toEqual({ slots: ['qwen'], ttsEngine: true, voiceStyle: true });
    expect(next.overrideTtsVoices).toEqual(row.overrideTtsVoices);
  });

  it('on Qwen it takes the slot and its uuid out of the mark', () => {
    const next = ownValue(lentA(), 'qwen');
    expect(next.linkedVoice).toEqual({
      from: WREN,
      ttsEngine: 'qwen',
      voiceStyle: 'old persona',
      slots: { kokoro: { name: 'af_old' } },
    });
    expect(next.voiceUuid).toBe('a');
  });
});

describe('carryLent', () => {
  it('a lent file that moves to another uuid stays lent', () => {
    const before = lentA();
    const moved = {
      ...before,
      voiceUuid: 'm',
      overrideTtsVoices: { ...before.overrideTtsVoices, qwen: { name: 'qwen-m' } },
    };
    const next = carryLent(before, moved);
    expect(lentOf(next).slots).toEqual(['qwen', 'kokoro']);
    expect(next.linkedVoice?.voiceUuid).toBe('m');
  });

  it('an own file that moves stays own', () => {
    const before = lentA({ voiceUuid: 't', overrideTtsVoices: { qwen: T } });
    const moved = { ...before, voiceUuid: 'm', overrideTtsVoices: { qwen: { name: 'qwen-m' } } };
    expect(lentOf(carryLent(before, moved)).slots).toEqual([]);
  });

  it('a row that lost its mark in the write gets it back', () => {
    const moved = lentA({ voiceUuid: 'm', linkedVoice: undefined });
    expect(lentOf(carryLent(lentA(), moved)).slots).toEqual(['qwen', 'kokoro']);
  });

  it('a new mark on the written row wins over the old one', () => {
    const relinked = lentA({ matchedFrom: BOB, linkedVoice: { from: BOB } });
    expect(carryLent(lentA(), relinked).linkedVoice?.from).toEqual(BOB);
  });

  it('a lent engine and persona that change stay lent', () => {
    const next = carryLent(lentA(), lentA({ ttsEngine: 'kokoro', voiceStyle: 'new persona' }));
    expect(lentOf(next)).toEqual({ slots: ['qwen', 'kokoro'], ttsEngine: true, voiceStyle: true });
  });

  it('a lent voice that moves to a row without a uuid stays lent', () => {
    const next = carryLent(lentA(), lentA({ voiceUuid: undefined }));
    expect(lentOf(next).slots).toEqual(['qwen', 'kokoro']);
    expect(next.linkedVoice).not.toHaveProperty('voiceUuid');
  });
});

/** A row saved before the mark: linked to the old Wren, on the same designed file as that row. */
const unmarked = (over: Partial<Row> & { voiceState?: string } = {}): Row =>
  lentA({ linkedVoice: undefined, ...over });

/** The row of the character `unmarked` is linked to. */
const oldWren = (over: Partial<Row> = {}): Row => ({
  id: 'wren',
  voiceUuid: 'a',
  ttsEngine: 'qwen',
  voiceStyle: 'old persona',
  overrideTtsVoices: { qwen: A, kokoro: { name: 'af_old' } },
  ...over,
});

describe('oldLent', () => {
  const onlyB = bob({ overrideTtsVoices: { qwen: B } });

  it('row 10: same file, so the equal Kokoro slot, engine and persona are lent too', () => {
    const row = unmarked();
    const mark = oldLent(row, oldWren());
    expect(mark).toEqual({
      from: WREN,
      voiceUuid: 'a',
      ttsEngine: 'qwen',
      voiceStyle: 'old persona',
      slots: { qwen: A, kokoro: { name: 'af_old' } },
    });
    const next = link({ ...row, linkedVoice: mark }, onlyB);
    expect(next.overrideTtsVoices).toEqual({ qwen: B });
    expect(next.voiceStyle).toBe('bob persona');
    expect(lentOf(next)).toEqual(ALL_OF_B);
  });

  it('row 11: another file is hers', () => {
    const row = unmarked({ voiceUuid: 't', overrideTtsVoices: { qwen: T } });
    expect(oldLent(row, oldWren())).toBeUndefined();
    const next = link(row, onlyB);
    expect(next.overrideTtsVoices).toEqual({ qwen: T });
    expect(next.voiceUuid).toBe('t');
    expect(next.voiceStyle).toBe('old persona');
  });

  it('row 11: an equal ready-made voice alone proves nothing', () => {
    const slots = { kokoro: { name: 'af_old' } };
    const row = unmarked({ voiceUuid: undefined, overrideTtsVoices: slots });
    const source = oldWren({ voiceUuid: undefined, overrideTtsVoices: slots });
    expect(oldLent(row, source)).toBeUndefined();
    const next = link(row, bob({ overrideTtsVoices: { kokoro: { name: 'am_p' } } }));
    expect(next.overrideTtsVoices).toEqual(slots);
    expect(next.voiceStyle).toBe('old persona');
  });

  it('row 11: an equal My voice (libraryUuid) alone proves nothing', () => {
    const mine = { name: 'qwen-lib', libraryUuid: 'lib', provenance: 'designed' as const };
    const row = unmarked({ voiceUuid: 'lib', overrideTtsVoices: { qwen: mine } });
    const source = oldWren({ voiceUuid: 'lib', overrideTtsVoices: { qwen: mine } });
    expect(oldLent(row, source)).toBeUndefined();
    const next = link(row, onlyB);
    expect(next.overrideTtsVoices).toEqual({ qwen: mine });
    expect(next.voiceUuid).toBe('lib');
  });

  it.each(['row', 'source'])('a My voice on the %s only gives no mark', (side) => {
    const mine = { qwen: { ...A, libraryUuid: 'a' } };
    const row = unmarked(side === 'row' ? { overrideTtsVoices: mine } : {});
    const source = oldWren(side === 'source' ? { overrideTtsVoices: mine } : {});
    expect(oldLent(row, source)).toBeUndefined();
  });

  it('row 9: a locked row on the same file gets no mark', () => {
    expect(oldLent(unmarked({ voiceState: 'locked' }), oldWren())).toBeUndefined();
  });

  it('a row with the own-voice mark on the same file gets no mark', () => {
    expect(oldLent(unmarked({ ownVoiceId: 'wren' }), oldWren())).toBeUndefined();
  });

  it.each(['row', 'source'])('a cloned Qwen slot on the %s gives no mark', (side) => {
    const clone = { qwen: { ...A, provenance: 'cloned' as const } };
    const row = unmarked(side === 'row' ? { overrideTtsVoices: clone } : {});
    const source = oldWren(side === 'source' ? { overrideTtsVoices: clone } : {});
    expect(oldLent(row, source)).toBeUndefined();
  });

  it.each(['row', 'source'])('a cloned Coqui slot on the %s is not lent', (side) => {
    const plain = { qwen: A, coqui: { name: 'xtts-c' } };
    const clone = { qwen: A, coqui: { name: 'xtts-c', provenance: 'cloned' as const } };
    const row = unmarked({ overrideTtsVoices: side === 'row' ? clone : plain });
    const source = oldWren({ overrideTtsVoices: side === 'source' ? clone : plain });
    expect(oldLent(row, source)?.slots).toEqual({ qwen: A });
  });

  it.each([{ from: WREN }, { from: WREN, voiceUuid: 'a', slots: { qwen: A } }])(
    'a row that has a mark already gets no other one (%o)',
    (linkedVoice) => {
      expect(oldLent(lentA({ linkedVoice }), oldWren())).toBeUndefined();
    },
  );

  it('a damaged mark counts as none', () => {
    const linkedVoice = {} as unknown as LinkedVoice;
    expect(oldLent(lentA({ linkedVoice }), oldWren())).toEqual(oldLent(unmarked(), oldWren()));
    expect(oldLent(unmarked(), oldWren())).toBeDefined();
  });

  it.each([null, { bookId: 'one' }, { characterId: 'wren' }])(
    'a row without a full link gets no mark (%o)',
    (matchedFrom) => {
      expect(oldLent(unmarked({ matchedFrom }), oldWren())).toBeUndefined();
    },
  );

  it('same file, another Kokoro slot, engine and persona: only the Qwen voice is lent', () => {
    const row = unmarked({
      ttsEngine: 'kokoro',
      voiceStyle: 'her persona',
      overrideTtsVoices: { qwen: A, kokoro: { name: 'af_mine' } },
    });
    expect(oldLent(row, oldWren())).toEqual({ from: WREN, voiceUuid: 'a', slots: { qwen: A } });
  });

  it('two rows without a voiceUuid whose voiceId names one file are lent', () => {
    const row = unmarked({ voiceUuid: undefined });
    const source = oldWren({ voiceUuid: undefined, voiceId: 'wren' });
    const mark = oldLent(row, source);
    expect(mark?.slots?.qwen).toEqual(A);
    expect(mark).not.toHaveProperty('voiceUuid');
    expect(lentOf({ ...row, linkedVoice: mark }).slots).toEqual(['qwen', 'kokoro']);
  });

  it('reads the old field overrideTtsVoice on both rows', () => {
    const old: Partial<Row> = {
      overrideTtsVoices: undefined,
      overrideTtsVoice: { engine: 'qwen', name: 'qwen-a' },
    };
    expect(oldLent(unmarked(old), oldWren(old))?.slots).toEqual({ qwen: A });
  });
});

describe('dropLink', () => {
  it.each([
    ['with the other character\'s voiceId', 'bob'],
    ['without a voiceId', undefined],
  ])('%s: the voice stays and is her own, under her own id', (_name, voiceId) => {
    const row = lentA({ voiceId, sharedVoiceId: 'bob' });
    const next = dropLink(row);
    expect(next.voiceId).toBe(row.id);
    expect(next.ownVoiceId).toBe(row.id);
    expect(next).not.toHaveProperty('linkedVoice');
    expect(next.overrideTtsVoices).toEqual(row.overrideTtsVoices);
    expect(next.voiceUuid).toBe('a');
    expect(next.ttsEngine).toBe('qwen');
    expect(next.voiceStyle).toBe('old persona');
    expect(next.sharedVoiceId).toBe('bob');
    expect(next.matchedFrom).toEqual(WREN);
  });
});

describe('hasOwnVoiceMark', () => {
  const marked = (extra: Partial<Row>): Row => ({ id: 'x', voiceId: 'x', ownVoiceId: 'x', ...extra });

  it.each([
    ['a ready-made voice', { overrideTtsVoices: { kokoro: { name: 'af_mine' } } }],
    ['a voice designed and not saved yet', { voiceUuid: 't' }],
  ])('counts %s', (_name, voice) => {
    expect(hasOwnVoiceMark(marked(voice))).toBe(true);
  });

  it('does not count a row with no voice, or a mark on another id', () => {
    expect(hasOwnVoiceMark(marked({}))).toBe(false);
    expect(hasOwnVoiceMark(marked({ voiceId: 'bob', voiceUuid: 't' }))).toBe(false);
    expect(hasOwnVoiceMark(marked({ ownVoiceId: undefined, voiceUuid: 't' }))).toBe(false);
  });
});

describe('purity of oldLent and dropLink', () => {
  it('neither changes its input', () => {
    const inputs = [unmarked(), oldWren(), lentA()];
    const copies = structuredClone(inputs);
    oldLent(inputs[0], inputs[1]);
    dropLink(inputs[2]);
    expect(inputs).toEqual(copies);
  });
});

describe('purity', () => {
  it('no function changes its input', () => {
    const row = lentA({ ownVoiceId: 'wren', sharedVoiceId: 'wren' });
    const voice = bob();
    const moved = lentA({ voiceUuid: 'm' });
    const inputs = [row, voice, moved];
    const copies = structuredClone(inputs);
    lentOf(row);
    takeFromLink(row, voice, BOB, context(row));
    takeFromLink(row, silentBob, BOB, context(row));
    carryLent(row, moved);
    ownValue(row, 'qwen');
    expect(inputs).toEqual(copies);
  });
});

describe('markFilled', () => {
  const row = (extra: object = {}) => ({ id: 'wren', matchedFrom: WREN, ...extra });
  const clone = { name: 'xtts-lib-9', libraryUuid: 'lib-9', provenance: 'cloned' as const };

  it('marks the values that were empty, never a clone, and leaves the others', () => {
    const before = row({ voiceStyle: 'hers' });
    const filled = row({
      voiceStyle: 'hers',
      ttsEngine: 'coqui',
      overrideTtsVoices: { coqui: clone, kokoro: { name: 'af_heart' } },
    });

    expect(markFilled(before as never, filled as never)).toEqual({
      ...filled,
      linkedVoice: { from: WREN, slots: { kokoro: { name: 'af_heart' } } },
    });
  });

  it('gives no mark when nothing was filled', () => {
    const same = row({ overrideTtsVoices: { qwen: A } });

    expect(markFilled(same as never, same as never)).toBe(same);
  });
});

describe('lentByPlay (a linked row with no mark, plan 317 step 24b)', () => {
  const link = { id: 'wren', voiceId: 'bob', matchedFrom: BOB };
  const preset = (name: string) => ({ ttsEngine: 'kokoro' as const, overrideTtsVoices: { kokoro: { name } } });
  const coqui = (name: string) => ({ ttsEngine: 'coqui' as const, overrideTtsVoices: { coqui: { name } } });
  const mine = (uuid: string) => ({
    ttsEngine: 'qwen' as const,
    overrideTtsVoices: { qwen: { name: `qwen-${uuid}`, libraryUuid: uuid } },
  });
  const file = (uuid: string) => ({
    voiceUuid: uuid,
    ttsEngine: 'qwen' as const,
    overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } },
  });
  const ask = (hers: object, his: object, slot?: TtsEngine) => {
    const row = { ...link, ...hers } as Row;
    return lentByPlay(row, { id: 'bob', ...his } as Row, { engine: 'qwen', language: 'en', shown: row, slot });
  };

  it.each([
    ['a ready-made voice', preset('af_heart'), preset('am_adam'), 'kokoro'],
    ['a Coqui voice', coqui('one'), coqui('two'), 'coqui'],
    ['a My voice', mine('lib-1'), mine('lib-2'), 'qwen'],
    ['a designed voice', file('a'), file('b'), 'qwen'],
  ])('%s: lent when he has the same, her own when his differs', (_kind, hers, theirs, engine) => {
    expect(Object.keys(ask(hers, hers)!.slots!)).toEqual([engine]);
    expect(ask(hers, theirs)).toBeUndefined();
  });

  it('names every other equal value beside the one she plays, and no differing one', () => {
    const slots = { kokoro: { name: 'af_heart' }, coqui: { name: 'one' } };
    const mark = ask(
      { ttsEngine: 'kokoro', overrideTtsVoices: slots, voiceStyle: 'warm' },
      { ttsEngine: 'kokoro', overrideTtsVoices: { ...slots, coqui: { name: 'two' } }, voiceStyle: 'warm' },
    );
    expect(mark).toEqual({ from: BOB, ttsEngine: 'kokoro', voiceStyle: 'warm', slots: { kokoro: slots.kokoro } });
  });

  it('asks about the engine it is given, not the one she plays', () => {
    const hers = { voiceUuid: 'a', ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'x' }, ...file('a').overrideTtsVoices } };
    expect(ask(hers, file('a'), 'qwen')?.slots).toHaveProperty('qwen');
    expect(ask(hers, file('b'), 'qwen')).toBeUndefined();
  });

  it('is nothing when he has no voice for that engine, or she plays no stored voice', () => {
    expect(ask(preset('af_heart'), coqui('one'))).toBeUndefined();
    expect(ask({}, preset('af_heart'))).toBeUndefined();
  });

  it('is nothing for a row with a valid own-voice mark, and for a clone', () => {
    expect(ask({ ...preset('af_heart'), ownVoiceId: 'bob' }, preset('af_heart'))).toBeUndefined();
    const clone = {
      ttsEngine: 'coqui',
      overrideTtsVoices: { coqui: { name: 'c', libraryUuid: 'lib-9', provenance: 'cloned' } },
    };
    expect(ask(clone, clone)).toBeUndefined();
  });
});
