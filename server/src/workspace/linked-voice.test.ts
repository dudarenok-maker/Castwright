/* #6608, plan 317 part 2 and its state table. Expected values are written by hand from the plan. */
import { describe, expect, it } from 'vitest';
import type { TtsEngine } from '../tts/model-keys.js';
import { resolveCharacterEngine } from '../tts/per-character-engine.js';
import { pickVoiceForEngine } from '../tts/voice-mapping.js';
import {
  carryLent,
  dropLink,
  lentOf,
  oldLent,
  ownValue,
  takeFromLink,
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

/** The caller of takeFromLink sets the new link. */
const link = (row: Row, voice: Row): Row => ({
  ...takeFromLink(row, voice, BOB),
  matchedFrom: BOB,
  voiceId: 'bob',
});

/** What a render plays for the row, on a run whose default engine is `runEngine`. A row on Qwen
    with no Qwen voice plays on `fallback`: Kokoro, or Coqui when the book is not in English
    (synthesise-chapter.ts). */
const plays = (
  row: Row,
  runEngine: TtsEngine = 'qwen',
  fallback: TtsEngine = 'kokoro',
): string => {
  const engine = resolveCharacterEngine(row, runEngine);
  const voice = pickVoiceForEngine(engine, row);
  return voice ? `${engine}:${voice}` : `${fallback}:${pickVoiceForEngine(fallback, row)}`;
};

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
    expect(plays(next)).toBe('qwen:qwen-t');

    // A pick on Bob also sets his engine (routes/voices.ts).
    const again = link(next, bob({ ttsEngine: 'kokoro' }));
    expect(again.overrideTtsVoices).toEqual({ qwen: T, kokoro: { name: 'am_p' } });
    expect(again.voiceUuid).toBe('t');
    expect(lentOf(again).slots).toEqual(['kokoro']);
    expect(again.ttsEngine).toBeUndefined();
    expect(plays(again)).toBe('qwen:qwen-t');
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
    expect(unlinked().ownVoiceId).toBe('bob');
    const next = link(unlinked(), bob());
    expect(next.overrideTtsVoices).toEqual({ qwen: B, kokoro: { name: 'af_mine' } });
    expect(lentOf(next).slots).toEqual(['qwen']);
    expect(next.ownVoiceId).toBeUndefined();
    expect(next.sharedVoiceId).toBeUndefined();
    expect(plays(next)).toBe('kokoro:af_mine');
  });

  it('drops the own-voice mark also when neither row has a Qwen voice', () => {
    expect(link(unlinked(), silentBob).ownVoiceId).toBeUndefined();
  });
});

describe('takeFromLink: a voice of her own keeps playing', () => {
  const clone = (name: string) => ({ name, libraryUuid: 'c', provenance: 'cloned' as const });
  const bobOnKokoro = bob({ ttsEngine: 'kokoro' });

  it('own Qwen voice and no engine; the linked character is on Kokoro', () => {
    const row: Row = { id: 'x', voiceUuid: 't', overrideTtsVoices: { qwen: T } };
    const next = link(row, bobOnKokoro);
    expect(plays(next)).toBe('qwen:qwen-t');
    expect(plays(link(next, bobOnKokoro))).toBe('qwen:qwen-t');
  });

  it('own Qwen voice on a lent engine; the linked character is on Kokoro', () => {
    const row = ownValue(lentA({ voiceUuid: 't', overrideTtsVoices: { qwen: T } }), 'qwen');
    const next = link(row, bobOnKokoro);
    expect(plays(next)).toBe('qwen:qwen-t');
    expect(lentOf(next).ttsEngine).toBe(false);
  });

  it('own Qwen clone on a lent engine; the linked character is on Kokoro', () => {
    const row = ownValue(lentA({ overrideTtsVoices: { qwen: clone('qwen-c') } }), 'qwen');
    expect(plays(link(row, bobOnKokoro))).toBe('qwen:qwen-c');
  });

  it('own Coqui clone and no engine; the linked character is on Qwen', () => {
    const row: Row = { id: 'x', overrideTtsVoices: { coqui: clone('xtts-c') } };
    expect(plays(link(row, bob()), 'coqui')).toBe('coqui:xtts-c');
  });

  const mine = { kokoro: { name: 'af_mine' } };

  it('own Kokoro pick on a lent Kokoro engine; the linked character is on Qwen', () => {
    const lent = lentA({ ttsEngine: 'kokoro' });
    lent.linkedVoice!.ttsEngine = 'kokoro';
    const row = ownValue({ ...lent, overrideTtsVoices: { qwen: A, ...mine } }, 'kokoro');
    const next = link(row, bob());
    expect(plays(next)).toBe('kokoro:af_mine');
    expect(lentOf(next).slots).toEqual(['qwen']);
  });

  it('a row without a mark, both on Kokoro with different voices; the new character is on Qwen', () => {
    const row = unmarked({ ttsEngine: 'kokoro', overrideTtsVoices: { qwen: A, ...mine } });
    const mark = oldLent(row, oldWren({ ttsEngine: 'kokoro' }));
    expect(mark?.ttsEngine).toBe('kokoro');
    expect(plays(link({ ...row, linkedVoice: mark }, bob()))).toBe('kokoro:af_mine');
  });

  it('an own voice on another engine does not hold back a lent engine that plays a lent voice', () => {
    const row = lentA({ overrideTtsVoices: { qwen: A, ...mine } });
    const coquiBob = bob({ ttsEngine: 'coqui', overrideTtsVoices: { coqui: { name: 'xtts-b' } } });
    expect(plays(row)).toBe('qwen:qwen-a');
    const next = link(row, coquiBob);
    expect(plays(next)).toBe('coqui:xtts-b');
    expect(next.overrideTtsVoices?.kokoro).toEqual({ name: 'af_mine' });
  });

  /* A row on Qwen with no Qwen voice plays her Kokoro or Coqui voice as the fallback. */
  const ownCoqui = { coqui: { name: 'xtts-mine' } };

  it.each(['qwen', 'kokoro', 'coqui'] as const)(
    'an own Kokoro voice and no engine, on a run with default %s',
    (runEngine) => {
      const row: Row = { id: 'x', overrideTtsVoices: mine };
      expect(plays(row)).toBe('kokoro:af_mine');
      const next = link(row, bob());
      expect(plays(next, runEngine)).toBe('kokoro:af_mine');
      expect(plays(link(next, bobOnKokoro), runEngine)).toBe('kokoro:af_mine');
      expect(next.overrideTtsVoices?.qwen).toEqual(B);
      expect(lentOf(next)).toEqual({ slots: ['qwen'], ttsEngine: false, voiceStyle: true });
    },
  );

  it('an own Kokoro voice on engine qwen without a Qwen voice', () => {
    const row: Row = { id: 'x', ttsEngine: 'qwen', overrideTtsVoices: mine };
    expect(plays(row)).toBe('kokoro:af_mine');
    expect(plays(link(row, bob()))).toBe('kokoro:af_mine');
  });

  it('an own Kokoro voice on a lent engine qwen without a Qwen voice; Bob has only Coqui', () => {
    const row = lentA({ overrideTtsVoices: mine });
    const coquiBob = bob({ ttsEngine: 'coqui', overrideTtsVoices: { coqui: { name: 'xtts-b' } } });
    expect(plays(row)).toBe('kokoro:af_mine');
    expect(plays(link(row, coquiBob))).toBe('kokoro:af_mine');
  });

  it('an own Coqui voice and no engine, in a book that is not in English', () => {
    const row: Row = { id: 'x', overrideTtsVoices: ownCoqui };
    expect(plays(row, 'qwen', 'coqui')).toBe('coqui:xtts-mine');
    expect(plays(link(row, bob()), 'qwen', 'coqui')).toBe('coqui:xtts-mine');
  });

  it('own Kokoro and Coqui voices and no engine: each run plays the one it played before', () => {
    const row: Row = { id: 'x', overrideTtsVoices: { ...mine, ...ownCoqui } };
    const next = link(row, bob());
    expect(plays(next)).toBe('kokoro:af_mine');
    expect(plays(next, 'qwen', 'coqui')).toBe('coqui:xtts-mine');
    expect(plays(next, 'coqui')).toBe('coqui:xtts-mine');
  });

  it('a cloned slot with no name and no libraryUuid is hers: not filled, not removed', () => {
    const broken = { provenance: 'cloned' } as unknown as typeof A;
    const row = lentA({ overrideTtsVoices: { qwen: broken } });
    expect(link(row, bob()).overrideTtsVoices?.qwen).toEqual(broken);
    expect(link(row, bobOnKokoro).ttsEngine).toBe('qwen');
    expect(link(row, silentBob).overrideTtsVoices?.qwen).toEqual(broken);
  });

  it('a broken Coqui clone gives nothing to play, so she takes the Qwen voice', () => {
    const broken = { provenance: 'cloned' } as unknown as typeof A;
    const next = link({ id: 'x', overrideTtsVoices: { coqui: broken } }, bob());
    expect(next.overrideTtsVoices?.coqui).toEqual(broken);
    expect(plays(next)).toBe('qwen:qwen-b');
  });
});

describe('takeFromLink: the engine follows the link when it has no voice left', () => {
  const onlyB = bob({ overrideTtsVoices: { qwen: B } });
  const onKokoro = lentA({ ttsEngine: 'kokoro' });

  it('she chose Kokoro for a lent voice; Bob has only a Qwen voice', () => {
    expect(plays(onKokoro)).toBe('kokoro:af_old');
    expect(lentOf(onKokoro).ttsEngine).toBe(false);
    const next = link(onKokoro, onlyB);
    expect(plays(next)).toBe('qwen:qwen-b');
    expect(lentOf(next)).toEqual(ALL_OF_B);
  });

  it.each([undefined, 'kokoro'] as const)(
    'Bob has only a Qwen voice and his engine (%s) does not play it',
    (ttsEngine) => {
      const next = link(onKokoro, { ...onlyB, ttsEngine });
      expect(plays(next, 'kokoro')).toBe('qwen:qwen-b');
      expect(plays(link(lentA(), { ...onlyB, ttsEngine }), 'kokoro')).toBe('qwen:qwen-b');
    },
  );

  it('keeps the engine she chose when Bob has a voice on it', () => {
    const next = link(onKokoro, bob());
    expect(plays(next)).toBe('kokoro:am_p');
    expect(lentOf(next).ttsEngine).toBe(false);
  });

  it.each([undefined, 'qwen'] as const)(
    'keeps the engine she chose when Bob has no voice (his engine: %s)',
    (ttsEngine) => {
      expect(link(onKokoro, { ...silentBob, ttsEngine }).ttsEngine).toBe('kokoro');
    },
  );

  it('an own Coqui voice that does not play does not hold back the link', () => {
    const row = lentA({
      ttsEngine: 'kokoro',
      overrideTtsVoices: { kokoro: { name: 'af_old' }, coqui: { name: 'xtts-mine' } },
    });
    expect(plays(row)).toBe('kokoro:af_old');
    expect(plays(link(row, onlyB))).toBe('qwen:qwen-b');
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
    ['with a voiceId', 'bob', 'bob'],
    ['without a voiceId', undefined, 'x'],
  ])('%s: the voice stays and is her own', (_name, voiceId, expected) => {
    const row = lentA({ voiceId, sharedVoiceId: 'bob' });
    const next = dropLink(row);
    expect(next.voiceId).toBe(expected);
    expect(next.ownVoiceId).toBe(expected);
    expect(next).not.toHaveProperty('linkedVoice');
    expect(next.overrideTtsVoices).toEqual(row.overrideTtsVoices);
    expect(next.voiceUuid).toBe('a');
    expect(next.ttsEngine).toBe('qwen');
    expect(next.voiceStyle).toBe('old persona');
    expect(next.sharedVoiceId).toBe('bob');
    expect(next.matchedFrom).toEqual(WREN);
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
    takeFromLink(row, voice, BOB);
    takeFromLink(row, silentBob, BOB);
    carryLent(row, moved);
    ownValue(row, 'qwen');
    expect(inputs).toEqual(copies);
  });
});
