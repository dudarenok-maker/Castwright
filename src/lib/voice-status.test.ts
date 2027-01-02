/* resolveVoiceStatus — the two-dimension Status resolver shared by the cast
   view's Status column and the profile drawer's Voice-profile header. Locks
   (a) the split that lets a reused Qwen voice read "Designed/Generated · Reused"
   instead of collapsing to a lone "Reused" pill, and (b) the effective-engine
   contract: a DEFAULT-engine character on a Qwen project follows the Qwen
   lifecycle ("Needs voice" when undesigned), not a stale preset pill. */

import { describe, it, expect } from 'vitest';
import {
  autoNamesOwnRow,
  borrowsVoiceLink,
  resolveVoiceStatus,
  statusFilterKeys,
  usedEmotionsByCharacter,
  countMissingVariants,
} from './voice-status';
import type { Character, Voice, TtsEngine, Sentence } from './types';

function char(partial: Partial<Character>): Character {
  return {
    id: 'c1',
    name: 'Char',
    role: 'role',
    color: 'narrator',
    lines: 1,
    scenes: 1,
    attributes: [],
    ...partial,
  } as Character;
}

function voice(partial: Partial<Voice>): Voice {
  return {
    id: 'v1',
    character: 'Char',
    bookTitle: 'Book',
    bookId: 'b1',
    attributes: [],
    gradient: ['#000', '#fff'],
    usedIn: 1,
    source: 'library',
    ttsVoice: { provider: 'coqui', name: 'Aaron Dreschner', description: 'Mid' },
    ...partial,
  } as Voice;
}

const matchedFrom = {
  bookTitle: 'Prior Book',
  bookId: 'b0',
  characterId: 'c0',
  confidence: 0.9,
};

/* Convenience: the caller passes the EFFECTIVE engine (the character's own
   override folded over the project default). `KOKORO` exercises the preset
   branch; `QWEN` the bespoke lifecycle. */
const KOKORO: TtsEngine = 'kokoro';
const QWEN: TtsEngine = 'qwen';

describe('resolveVoiceStatus — lifecycle pill (preset engine)', () => {
  it('maps preset voiceState values to their lifecycle pills', () => {
    expect(resolveVoiceStatus(char({ voiceState: 'generated' }), undefined, KOKORO).lifecycle).toEqual({
      label: 'Matched',
      color: 'success',
    });
    expect(resolveVoiceStatus(char({ voiceState: 'tuned' }), undefined, KOKORO).lifecycle).toEqual({
      label: 'Tuned',
      color: 'warning',
    });
    expect(resolveVoiceStatus(char({ voiceState: 'locked' }), undefined, KOKORO).lifecycle).toEqual({
      label: 'Locked',
      color: 'neutral',
    });
  });

  it('treats a reused preset voiceState as "Matched" (provenance moves to the badge)', () => {
    expect(resolveVoiceStatus(char({ voiceState: 'reused' }), undefined, KOKORO).lifecycle).toEqual({
      label: 'Matched',
      color: 'success',
    });
  });

  it('returns null lifecycle for a stateless preset row', () => {
    expect(resolveVoiceStatus(char({}), undefined, KOKORO).lifecycle).toBeNull();
  });
});

describe('resolveVoiceStatus — Qwen lifecycle', () => {
  it('reads "Needs voice" for a Qwen effective engine with no designed voice', () => {
    expect(resolveVoiceStatus(char({}), undefined, QWEN).lifecycle).toEqual({
      label: 'Needs voice',
      color: 'warning',
    });
  });

  it('reads "Fallback (Kokoro)" when the character actually rendered in Kokoro', () => {
    /* Render-time fact outranks the design lifecycle: a Qwen character that
       fell back to Kokoro (undesigned voice, or Qwen unavailable) shows the
       fallback pill rather than "Needs voice" / "Designed". */
    expect(resolveVoiceStatus(char({}), undefined, QWEN, 'kokoro').lifecycle).toEqual({
      label: 'Fallback (Kokoro)',
      color: 'warning',
    });
  });

  it('reads "Fallback (Coqui)" when the character actually rendered in Coqui', () => {
    /* fs-60: a non-English book's undesigned character can fall back to Coqui
       instead of Kokoro. Same render-time-fact-wins rule as the Kokoro case. */
    expect(resolveVoiceStatus(char({}), undefined, QWEN, 'coqui').lifecycle).toEqual({
      label: 'Fallback (Coqui)',
      color: 'warning',
    });
  });

  it('reads "Needs voice" for a DEFAULT-engine character on a Qwen project (the Lady Thorne bug)', () => {
    /* Effective engine is the project default (Qwen) even though the character
       carries no per-character `ttsEngine`. A stale preset pill ("Matched")
       from the default voiceState must NOT win here. */
    const c = char({ voiceState: 'generated' }); // no ttsEngine, no override
    expect(resolveVoiceStatus(c, undefined, QWEN).lifecycle).toEqual({
      label: 'Needs voice',
      color: 'warning',
    });
  });

  it('reads "Designed" for a designed Qwen voice that has not rendered audio', () => {
    const c = char({ overrideTtsVoices: { qwen: { name: 'qwen-x' } } });
    expect(resolveVoiceStatus(c, voice({ generated: false }), QWEN).lifecycle).toEqual({
      label: 'Designed',
      color: 'library',
    });
  });

  it('reads "Generated" once the matched voice is flagged generated', () => {
    const c = char({ overrideTtsVoices: { qwen: { name: 'qwen-x' } } });
    expect(resolveVoiceStatus(c, voice({ generated: true }), QWEN).lifecycle).toEqual({
      label: 'Generated',
      color: 'success',
    });
  });

  it('reads "Sampled" for a designed Qwen voice with a cached audition but no rendered chapter', () => {
    const c = char({ overrideTtsVoices: { qwen: { name: 'qwen-x' } } });
    expect(resolveVoiceStatus(c, voice({ sampled: true }), QWEN).lifecycle).toEqual({
      label: 'Sampled',
      color: 'peach',
    });
  });

  it('lets "Generated" outrank "Sampled" when both flags are set', () => {
    const c = char({ overrideTtsVoices: { qwen: { name: 'qwen-x' } } });
    expect(
      resolveVoiceStatus(c, voice({ sampled: true, generated: true }), QWEN).lifecycle,
    ).toEqual({ label: 'Generated', color: 'success' });
  });

  it('keeps "Needs voice" ahead of a stray sample flag on an undesigned voice', () => {
    /* A sample file could exist for a scope whose voice was later un-designed;
       the design gate still wins so the row reads "Needs voice", not "Sampled". */
    expect(resolveVoiceStatus(char({}), voice({ sampled: true }), QWEN).lifecycle).toEqual({
      label: 'Needs voice',
      color: 'warning',
    });
  });

  it('reads "Needs voice" for a non-reused, non-linked character whose only match is a stale id-fallback Voice (fe-48)', () => {
    /* Regression (fe-48, #1359): `findVoiceForCharacter`'s id-fallback (Voice.id ===
       Character.id, used when the character has no explicit `voiceId`) can return a
       library Voice that is stale — e.g. left behind after this exact character's own
       design fields were reset/cleared, without the Voice record being retired. Unlike
       the "reused" case below (trustworthy because of an explicit `voiceId` link or
       `matchedFrom` reuse provenance), a character with NEITHER carries no signal that
       the id-fallback match is actually CURRENT, so its own (now-empty) override fields
       must be the only source of truth — this must read "Needs voice", not "Designed". */
    const c = char({}); // no overrideTtsVoices, no voiceId, no matchedFrom
    const staleVoice = voice({
      id: 'c1', // coincidentally shares id with the character (the fallback match)
      ttsVoice: { provider: 'qwen', name: 'qwen-x', description: 'Stale design' },
    });
    expect(resolveVoiceStatus(c, staleVoice, QWEN).lifecycle).toEqual({
      label: 'Needs voice',
      color: 'warning',
    });
  });

  it('reads "Needs voice" for a reused voice whose matched Qwen Voice has an EMPTY name', () => {
    /* Regression: the matched Voice resolves to the qwen provider but carries no
       designed name (voiceId never linked, or the referenced Voice was lost to a
       persistence bug). Before the fix this fell through to "Designed"; it must
       read "Needs voice", matching the row's "No voice designed yet" sub-line. */
    const c = char({ voiceState: 'reused', matchedFrom });
    const v = voice({ ttsVoice: { provider: 'qwen', name: '', description: '' } });
    expect(resolveVoiceStatus(c, v, QWEN).lifecycle).toEqual({
      label: 'Needs voice',
      color: 'warning',
    });
  });

  it('treats a REUSED voice whose matched Voice is Qwen as a Qwen lifecycle even when the effective engine is a preset', () => {
    /* The reuse path leaves the character's own ttsEngine/override empty and
       carries the Qwen voice on the matched Voice — so the Qwen branch must
       also fire off `voice.ttsVoice.provider`, regardless of project engine. */
    const c = char({ voiceState: 'reused', matchedFrom });
    const v = voice({
      generated: true,
      ttsVoice: { provider: 'qwen', name: 'qwen-narrator', description: 'Designed voice' },
      overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
    });
    expect(resolveVoiceStatus(c, v, KOKORO).lifecycle).toEqual({
      label: 'Generated',
      color: 'success',
    });
  });
});

describe('resolveVoiceStatus — Reused badge (provenance)', () => {
  it('is true whenever matchedFrom is set', () => {
    expect(resolveVoiceStatus(char({ matchedFrom }), undefined, KOKORO).reused).toBe(true);
  });

  it('survives a later tune/lock (keyed off matchedFrom, not voiceState)', () => {
    expect(
      resolveVoiceStatus(char({ voiceState: 'tuned', matchedFrom }), undefined, KOKORO).reused,
    ).toBe(true);
    expect(
      resolveVoiceStatus(char({ voiceState: 'locked', matchedFrom }), undefined, KOKORO).reused,
    ).toBe(true);
  });

  it('is false for a character with no match provenance', () => {
    expect(resolveVoiceStatus(char({ voiceState: 'generated' }), undefined, KOKORO).reused).toBe(
      false,
    );
  });

  it('coexists with the lifecycle pill — a reused Qwen voice yields both', () => {
    const c = char({ voiceState: 'reused', matchedFrom });
    const v = voice({
      generated: true,
      ttsVoice: { provider: 'qwen', name: 'qwen-narrator', description: 'Designed voice' },
      overrideTtsVoices: { qwen: { name: 'qwen-narrator' } },
    });
    const status = resolveVoiceStatus(c, v, QWEN);
    expect(status.lifecycle).toEqual({ label: 'Generated', color: 'success' });
    expect(status.reused).toBe(true);
  });
});

describe('statusFilterKeys — cast-view filter keys', () => {
  it('keys an undesigned Qwen character as "Needs voice"', () => {
    expect(statusFilterKeys(char({}), undefined, QWEN)).toEqual(['Needs voice']);
  });

  it('keys a generated Qwen voice as "Generated"', () => {
    const c = char({ overrideTtsVoices: { qwen: { name: 'qwen-x' } } });
    expect(statusFilterKeys(c, voice({ generated: true }), QWEN)).toEqual(['Generated']);
  });

  it('keys a preset matched character as "Matched"', () => {
    expect(statusFilterKeys(char({ voiceState: 'generated' }), undefined, KOKORO)).toEqual([
      'Matched',
    ]);
  });

  it('keys a stateless preset row as "Unset"', () => {
    expect(statusFilterKeys(char({}), undefined, KOKORO)).toEqual(['Unset']);
  });

  it('appends "Reused" when the voice was matched from a prior book', () => {
    expect(statusFilterKeys(char({ voiceState: 'generated', matchedFrom }), undefined, KOKORO)).toEqual([
      'Matched',
      'Reused',
    ]);
  });

  it('keys a designed Qwen character with an unmet in-use emotion as "Needs variants"', () => {
    const c = char({ overrideTtsVoices: { qwen: { name: 'qwen-x', variants: {} } } });
    const used = new Set(['angry']);
    expect(statusFilterKeys(c, voice({ generated: true }), QWEN, used)).toEqual([
      'Generated',
      'Needs variants',
    ]);
  });

  it('omits "Needs variants" when every in-use emotion has a designed variant', () => {
    const c = char({
      overrideTtsVoices: { qwen: { name: 'qwen-x', variants: { angry: { name: 'qwen-x-angry' } } } },
    });
    // character has 1 designed variant (→ 'Variants' key) but all in-use emotions are covered
    // (→ no 'Needs variants' key)
    expect(statusFilterKeys(c, voice({ generated: true }), QWEN, new Set(['angry']))).toEqual([
      'Generated',
      'Variants',
    ]);
  });

  it('keys both "Variants" and "Needs variants" for a partially-designed character', () => {
    // Realistic mid-design state: angry/sad designed, surprised still in use but unmet.
    const c = char({
      overrideTtsVoices: {
        qwen: {
          name: 'qwen-x',
          variants: { angry: { name: 'qwen-x-angry' }, sad: { name: 'qwen-x-sad' } },
        },
      },
    });
    expect(
      statusFilterKeys(c, voice({ generated: true }), QWEN, new Set(['angry', 'sad', 'surprised'])),
    ).toEqual(['Generated', 'Variants', 'Needs variants']);
  });

  it('omits "Needs variants" when usedEmotions is undefined', () => {
    const c = char({ overrideTtsVoices: { qwen: { name: 'qwen-x', variants: {} } } });
    expect(statusFilterKeys(c, voice({ generated: true }), QWEN)).toEqual(['Generated']);
  });

  it('never keys "Needs variants" for a non-Qwen character', () => {
    const c = char({ voiceState: 'generated' });
    expect(statusFilterKeys(c, undefined, KOKORO, new Set(['angry']))).toEqual(['Matched']);
  });
});

describe('fs-25 — hasEmotionVariants (additive Variants badge + filter)', () => {
  const withVariants = char({
    overrideTtsVoices: {
      qwen: { name: 'qwen-c1', variants: { angry: { name: 'qwen-c1__angry' } } },
    },
  }) as Character;
  const noVariants = char({ overrideTtsVoices: { qwen: { name: 'qwen-c1' } } }) as Character;

  it('is true only when the qwen slot has ≥1 variant, and reports the count', () => {
    const a = resolveVoiceStatus(withVariants, undefined, QWEN);
    expect(a.hasEmotionVariants).toBe(true);
    expect(a.variantCount).toBe(1);
    const b = resolveVoiceStatus(noVariants, undefined, QWEN);
    expect(b.hasEmotionVariants).toBe(false);
    expect(b.variantCount).toBe(0);
  });

  it('is additive — it does NOT change the lifecycle pill or the reused badge', () => {
    const withVar = resolveVoiceStatus(
      char({
        voiceState: 'generated',
        matchedFrom,
        overrideTtsVoices: { qwen: { name: 'qwen-c1', variants: { sad: { name: 'x' } } } },
      }) as Character,
      undefined,
      QWEN,
    );
    // lifecycle (Designed/Generated…) + reused are unchanged; variants rides alongside.
    expect(withVar.reused).toBe(true);
    expect(withVar.lifecycle).not.toBeNull();
    expect(withVar.hasEmotionVariants).toBe(true);
  });

  it('adds a "Variants" filter key only when variants exist', () => {
    expect(statusFilterKeys(withVariants, undefined, QWEN)).toContain('Variants');
    expect(statusFilterKeys(noVariants, undefined, QWEN)).not.toContain('Variants');
  });
});

describe('fs-34 — usedEmotionsByCharacter + countMissingVariants', () => {
  const sentence = (characterId: string, emotion?: string): Sentence =>
    ({ id: Math.random(), chapterId: 1, characterId, text: 'x', emotion } as unknown as Sentence);

  it('indexes the distinct non-neutral emotions each character uses', () => {
    const map = usedEmotionsByCharacter([
      sentence('wren', 'angry'),
      sentence('wren', 'angry'),
      sentence('wren', 'whisper'),
      sentence('wren', 'neutral'),
      sentence('marlow'),
      sentence('marlow', 'excited'),
    ]);
    expect([...(map.get('wren') ?? [])].sort()).toEqual(['angry', 'whisper']);
    expect([...(map.get('marlow') ?? [])]).toEqual(['excited']);
  });

  it('counts used emotions that lack a designed variant', () => {
    const c = char({
      id: 'wren',
      overrideTtsVoices: { qwen: { name: 'qwen-wren', variants: { angry: { name: 'x' } } } },
    });
    const used = new Set(['angry', 'whisper', 'sad']);
    // angry is designed; whisper + sad are missing.
    expect(countMissingVariants(c, used)).toBe(2);
  });

  it('returns 0 when the character uses no emotions or all are designed', () => {
    const c = char({ id: 'wren' });
    expect(countMissingVariants(c, undefined)).toBe(0);
    expect(countMissingVariants(c, new Set())).toBe(0);
    const allDesigned = char({
      id: 'wren',
      overrideTtsVoices: { qwen: { name: 'q', variants: { angry: { name: 'a' } } } },
    });
    expect(countMissingVariants(allDesigned, new Set(['angry']))).toBe(0);
  });
});

describe('resolveVoiceStatus — a linked voice needs the link the render follows (#6243)', () => {
  const designedCard = voice({
    ttsVoice: { provider: 'qwen', name: 'qwen-source', description: 'Designed voice' },
    overrideTtsVoices: { qwen: { name: 'qwen-source' } },
  });
  const linked = char({ voiceState: 'reused', voiceId: 'v1', matchedFrom });

  it('reads "Needs voice" for an old Assign row whose matchedFrom carries only the title', () => {
    const c = char({ voiceId: 'v1', matchedFrom: { bookTitle: 'Prior Book' } });
    expect(resolveVoiceStatus(c, designedCard, QWEN).lifecycle?.label).toBe('Needs voice');
  });

  it('reads "Needs voice" for a row that carries only the voiceId', () => {
    const c = char({ voiceId: 'v1' });
    expect(resolveVoiceStatus(c, designedCard, QWEN).lifecycle?.label).toBe('Needs voice');
  });

  it('reads "Designed" for a full link to a designed voice, also on a preset project', () => {
    expect(resolveVoiceStatus(linked, designedCard, QWEN).lifecycle?.label).toBe('Designed');
    expect(resolveVoiceStatus(linked, designedCard, KOKORO).lifecycle?.label).toBe('Designed');
  });

  it('reads "Designed" for a full link to a card with an empty name and a voiceOwner', () => {
    const owned = voice({
      ttsVoice: { provider: 'qwen', name: '', description: '' },
      voiceOwner: { bookId: 'b0', characterId: 'c0', character: 'Source' },
    });
    expect(resolveVoiceStatus(linked, owned, QWEN).lifecycle?.label).toBe('Designed');
  });

  it('keeps the preset label for a linked row pinned to Kokoro', () => {
    const pinned = { ...linked, ttsEngine: 'kokoro' as const };
    expect(resolveVoiceStatus(pinned, designedCard, KOKORO).lifecycle?.label).toBe('Matched');
  });

  it('reads "Needs voice" for a full link to a card with a cloned slot', () => {
    const cloned = voice({
      ttsVoice: { provider: 'qwen', name: 'qwen-clone', description: '' },
      overrideTtsVoices: { qwen: { name: 'qwen-clone', provenance: 'cloned' } },
    });
    expect(resolveVoiceStatus(linked, cloned, QWEN).lifecycle?.label).toBe('Needs voice');
  });
});

describe('borrowsVoiceLink (#6243)', () => {
  /* The same table as server/src/workspace/borrowed-voice-link.test.ts: change both. */
  type Row = Partial<Omit<Character, 'matchedFrom'>> & {
    id: string;
    matchedFrom?: object;
    overrideTtsVoice?: { engine: string; name: string };
  };
  const slot = { overrideTtsVoices: { qwen: { name: 'qwen-u' } } };
  const full = { matchedFrom: { bookId: 'b0', characterId: 'x', confidence: 1 } };
  const old = { overrideTtsVoice: { engine: 'qwen', name: 'qwen-u' } };
  /** [what, the row, another row of the same book, does the row only borrow its link] */
  const CASES: [string, Row, Row, boolean][] = [
    ['a full link', { id: 'bob', voiceId: 'v', ...full }, { id: 'v' }, false],
    ['a title-only matchedFrom', { id: 'bob', voiceId: 'v', matchedFrom: { bookTitle: 'One' } }, { id: 'x' }, true],
    ['a title-only matchedFrom and no voiceId', { id: 'bob', matchedFrom: { bookTitle: 'One' } }, { id: 'x' }, false],
    [
      'a title-only matchedFrom and its own id as voiceId',
      { id: 'bob', voiceId: 'bob', matchedFrom: { bookTitle: 'One' } },
      { id: 'x', voiceId: 'bob', ...slot },
      false,
    ],
    ['no voiceId', { id: 'bob' }, { id: 'x' }, false],
    ['its own id as voiceId', { id: 'bob', voiceId: 'bob' }, { id: 'x', voiceId: 'bob', ...slot }, false],
    ['a voiceId no other row has', { id: 'bob', voiceId: 'v' }, { id: 'x', voiceId: 'w', ...slot }, false],
    ["another row's id", { id: 'bob', voiceId: 'v', ...slot }, { id: 'v' }, true],
    ['the voiceId of a fully linked row', { id: 'bob', voiceId: 'v', ...slot }, { id: 'x', voiceId: 'v', ...full }, true],
    ['no slot, and the voiceId of a row with one', { id: 'bob', voiceId: 'v' }, { id: 'x', voiceId: 'v', ...slot }, true],
    ['a slot, and the voiceId of a row with none', { id: 'bob', voiceId: 'v', ...slot }, { id: 'x', voiceId: 'v' }, false],
    [
      'a slot with no uuid, and the voiceId of a row with a slot and a uuid',
      { id: 'bob', voiceId: 'v', ...slot },
      { id: 'x', voiceId: 'v', voiceUuid: 'u', ...slot },
      true,
    ],
    [
      'a slot and a uuid, and the voiceId of a row with both',
      { id: 'bob', voiceId: 'v', voiceUuid: 'w', ...slot },
      { id: 'x', voiceId: 'v', voiceUuid: 'u', ...slot },
      false,
    ],
    [
      'no slot, and the voiceId of a row with an old-format one',
      { id: 'bob', voiceId: 'v' },
      { id: 'x', voiceId: 'v', ...old },
      true,
    ],
    ['an old-format slot, and the voiceId of a row with a slot', { id: 'bob', voiceId: 'v', ...old }, { id: 'x', voiceId: 'v', ...slot }, false],
    [
      'an old-format slot with no uuid, and the voiceId of a row with a slot and a uuid',
      { id: 'bob', voiceId: 'v', ...old },
      { id: 'x', voiceId: 'v', voiceUuid: 'u', ...slot },
      true,
    ],
    [
      'no slot, and the voiceId of a row with an old-format one for another engine',
      { id: 'bob', voiceId: 'v' },
      { id: 'x', voiceId: 'v', overrideTtsVoice: { engine: 'coqui', name: 'n' } },
      false,
    ],
  ];

  it.each(CASES)('%s', (_what, row, other, borrows) => {
    const rows = [other, row] as unknown as Character[];
    expect(borrowsVoiceLink(rows[1], rows)).toBe(borrows);
  });
});

/* #6283 -- the saved shared-voice mark, the same cases as the server's. */
describe('borrowsVoiceLink with a shared-voice mark (#6283)', () => {
  const other = {
    id: 'v',
    voiceId: 'v',
    overrideTtsVoices: { qwen: { name: 'qwen-u' } },
  } as unknown as Character;
  const borrows = (row: object) => borrowsVoiceLink(row as Character, [other, row as Character]);

  it.each([
    ["another row's id as voiceId", { id: 'bob', voiceId: 'v' }],
    ['a title-only matchedFrom', { id: 'bob', voiceId: 'v', matchedFrom: {} }],
  ])('%s: a mark equal to voiceId means not borrowed', (_what, row) => {
    expect(borrows(row)).toBe(true);
    expect(borrows({ ...row, sharedVoiceId: 'v' })).toBe(false);
  });

  it('a mark that differs from voiceId changes nothing', () => {
    expect(borrows({ id: 'bob', voiceId: 'v', sharedVoiceId: 'w' })).toBe(true);
    expect(borrows({ id: 'bob', voiceId: 'bob', sharedVoiceId: 'w' })).toBe(false);
  });
});

/* #6283 -- the own-voice mark, the same cases as the server's. */
describe('borrowsVoiceLink with an own-voice mark (#6283)', () => {
  const borrows = (row: object) => borrowsVoiceLink(row as Character, [row as Character]);

  it.each([
    ['alone in its book', { id: 'bob', voiceId: 'v' }],
    ['with a link that names a book', { id: 'bob', voiceId: 'v', matchedFrom: { bookId: 'b1' } }],
  ])('an own-voice mark equal to voiceId means borrowed, %s', (_what, row) => {
    expect(borrows(row)).toBe(false);
    expect(borrows({ ...row, ownVoiceId: 'v' })).toBe(true);
  });

  it('an own-voice mark that differs from voiceId changes nothing', () => {
    expect(borrows({ id: 'bob', voiceId: 'v', ownVoiceId: 'w' })).toBe(false);
    expect(borrows({ id: 'bob', voiceId: 'bob', ownVoiceId: 'bob' })).toBe(false);
  });
});

/* Plan 317 -- when an Auto must name her own row, and not the voice id. */
describe('autoNamesOwnRow (plan 317)', () => {
  const kokoro = { overrideTtsVoices: { kokoro: { name: 'af_sky' } } };
  const wren = (partial: Partial<Character> = {}) =>
    char({ id: 'wren', name: 'Wren', voiceId: 'bob', ...partial });
  const bob = char({ id: 'bob', name: 'Bob', voiceId: 'bob' });
  /* Bob's card from another book: he holds its voice. */
  const ownedCard = voice({
    id: 'bob',
    familyKey: 'bob',
    bookId: 'b0',
    voiceOwner: { bookId: 'b0', characterId: 'bob', character: 'Bob' },
  });
  /* A row with that id and no `voiceId` of its own has a card keyed by its book. */
  const idCard = voice({ id: 'bob', familyKey: 'b0::bob', bookId: 'b0' });
  /* Old casts: `v_wren` in every book, and no character of that id. */
  const sharedIdCard = voice({
    id: 'v_wren',
    familyKey: 'v_wren',
    bookId: 'b0',
    voiceOwner: { bookId: 'b0', characterId: 'wren', character: 'Wren' },
  });
  const names = (
    c: Character,
    opts: { cast?: Character[]; cards?: Voice[]; borrowsLink?: boolean } = {},
  ) =>
    autoNamesOwnRow(c, {
      bookId: 'b1',
      borrowsLink: opts.borrowsLink ?? false,
      cast: opts.cast ?? [c],
      cards: opts.cards ?? [],
    });

  const kept = { voiceId: 'wren', ownVoiceId: 'wren' };
  const rows: [string, Character, Parameters<typeof names>[1], boolean][] = [
    ['a borrowed link', wren({ voiceId: 'wren' }), { borrowsLink: true }, true],
    ['a link that names a book', wren({ matchedFrom }), {}, true],
    [
      'a link that names no book',
      wren({ voiceId: 'wren', matchedFrom: { bookTitle: 'B' } as never }),
      {},
      false,
    ],
    [
      'a kept designed voice',
      wren({ ...kept, overrideTtsVoices: { qwen: { name: 'qwen-wren' } } }),
      {},
      true,
    ],
    ['a kept ready-made voice', wren({ ...kept, ...kokoro }), {}, true],
    ['a kept design not saved yet', wren({ ...kept, voiceUuid: 'u1' }), {}, true],
    [
      'a kept voice in the old format',
      wren({ ...kept, overrideTtsVoice: { engine: 'kokoro', name: 'af_sky' } } as Partial<Character>),
      {},
      true,
    ],
    ['an own-voice mark with no voice', wren(kept), {}, false],
    ['an own-voice mark with an empty slot map', wren({ ...kept, overrideTtsVoices: {} }), {}, false],
    ['a voice on the row and no mark', wren({ voiceId: 'wren', ...kokoro }), {}, false],
    ['an own-voice mark on another id', wren({ ...kept, ownVoiceId: 'old', ...kokoro }), {}, false],
    ['the id of a character in the cast', wren(), { cast: [bob, wren()] }, true],
    ['the id of a character on an owned card', wren(), { cards: [ownedCard] }, true],
    ['the id of a character on a card keyed by its book', wren(), { cards: [idCard] }, true],
    ['an id that a sharedVoiceId names', wren({ sharedVoiceId: 'bob' }), { cards: [ownedCard] }, false],
    ['an id that names no other character', wren({ voiceId: 'v_wren' }), { cards: [sharedIdCard] }, false],
    ['an id with no card and no row', wren(), {}, false],
    ['her own id', wren({ voiceId: 'wren' }), { cards: [sharedIdCard] }, false],
    ['no voiceId', wren({ voiceId: undefined }), { cards: [ownedCard] }, false],
  ];

  it.each(rows)('%s', (_what, c, opts, expected) => {
    expect(names(c, opts)).toBe(expected);
  });

  it('does not count her own row on a card as another character', () => {
    const own = voice({
      id: 'v9',
      familyKey: 'v9',
      bookId: 'b1',
      voiceOwner: { bookId: 'b1', characterId: 'wren', character: 'Wren' },
    });
    expect(names(wren({ voiceId: 'v9' }), { cards: [own] })).toBe(false);
  });
});
