/* #6608, plan 317 part 2 and its state table. Expected values are written by hand from the plan. */
import { describe, expect, it } from 'vitest';
import { carryLent, lentOf, ownValue, takeFromLink, type LinkedVoice } from './linked-voice.js';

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

/** The caller of takeFromLink sets the new link. */
const link = (row: Row, voice: Row): Row => ({
  ...takeFromLink(row, voice, BOB),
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

    const again = link(next, bob());
    expect(again.overrideTtsVoices).toEqual({ qwen: T, kokoro: { name: 'am_p' } });
    expect(again.voiceUuid).toBe('t');
    expect(lentOf(again).slots).toEqual(['kokoro']);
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
    const next = takeFromLink(lentA(), wren, WREN);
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
});

describe('purity', () => {
  it('no function changes its input', () => {
    const row = lentA({ ownVoiceId: 'wren', sharedVoiceId: 'wren' });
    const voice = bob();
    const moved = lentA({ voiceUuid: 'm' });
    const inputs = [row, voice, moved];
    const copies = structuredClone(inputs);
    lentOf(row);
    takeFromLink(row, voice, BOB);
    takeFromLink(row, silentBob, BOB);
    carryLent(row, moved);
    ownValue(row, 'qwen');
    expect(inputs).toEqual(copies);
  });
});
