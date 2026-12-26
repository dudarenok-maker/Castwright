import { describe, it, expect } from 'vitest';
import {
  inferProfile,
  resolveDisplayTtsVoice,
  resolveTtsVoiceForCharacter,
  rowSampleSubject,
} from './tts-voice-mapping';

/* Build minimal Character/Voice values off the function's own parameter types
   so this unit test needs no fixture/type imports. */
type C = Parameters<typeof resolveDisplayTtsVoice>[0];
type V = NonNullable<Parameters<typeof resolveDisplayTtsVoice>[1]>;

const ch = (o: Partial<C> = {}): C => ({ id: 'c1', name: 'Test', ...o }) as C;
const vx = (o: Partial<V> = {}): V =>
  ({ id: 'v1', ttsVoice: { provider: 'coqui', name: 'Damien Black', description: '' }, ...o }) as V;

describe('resolveDisplayTtsVoice', () => {
  it('uses the character qwen override when present', () => {
    const r = resolveDisplayTtsVoice(
      ch({ ttsEngine: 'qwen', overrideTtsVoices: { qwen: { name: 'qwen-wren' } } }),
      undefined,
      'kokoro',
    );
    expect(r).toEqual({ provider: 'qwen', name: 'qwen-wren', description: 'Designed voice' });
  });

  it('falls back to the matched qwen Voice for a reused row with no override', () => {
    /* Regression: reused qwen characters carry the designed voice on the matched
       library Voice (override empty). The row must show that voice, not the
       "No voice designed yet" stub. */
    const r = resolveDisplayTtsVoice(
      ch({
        ttsEngine: 'qwen',
        matchedFrom: { bookId: 'b0', characterId: 'c0', bookTitle: 'Prior Book' },
      }),
      vx({
        ttsVoice: { provider: 'qwen', name: 'qwen-lord-vane', description: 'Designed voice' },
        overrideTtsVoices: { qwen: { name: 'qwen-lord-vane' } },
      }),
      'kokoro',
    );
    expect(r).toEqual({ provider: 'qwen', name: 'qwen-lord-vane', description: 'Designed voice' });
  });

  it('returns the empty qwen stub when neither override nor a named qwen Voice resolves', () => {
    const r = resolveDisplayTtsVoice(ch({ ttsEngine: 'qwen' }), undefined, 'kokoro');
    expect(r).toEqual({ provider: 'qwen', name: '', description: 'No voice designed yet' });
  });

  it('does not borrow a non-qwen matched Voice for a qwen character', () => {
    const r = resolveDisplayTtsVoice(
      ch({ ttsEngine: 'qwen' }),
      vx({ ttsVoice: { provider: 'kokoro', name: 'af_bella', description: '' } }),
      'kokoro',
    );
    expect(r.name).toBe('');
  });

  it("a preset row names its own automatic voice, not the card's (#6259)", () => {
    const own = resolveTtsVoiceForCharacter(ch(), 'coqui');
    const card = vx({ ttsVoice: { provider: 'coqui', name: 'Not This One', description: '' } });
    expect(resolveDisplayTtsVoice(ch(), card, 'coqui')).toEqual(own);
  });

  it('a row on a preset engine of its own names its pick on a Qwen project (#6259)', () => {
    const row = ch({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name: 'bf_emma' } } });
    const card = vx({ ttsVoice: { provider: 'qwen', name: 'qwen-x', description: '' } });
    expect(resolveDisplayTtsVoice(row, card, 'qwen').name).toBe('bf_emma');
  });

  it('a Qwen row with a design of its own names it, not the design on the shared card (#6259)', () => {
    const row = ch({ overrideTtsVoices: { qwen: { name: 'qwen-own' } } });
    const card = vx({ ttsVoice: { provider: 'qwen', name: 'qwen-card', description: '' } });
    expect(resolveDisplayTtsVoice(row, card, 'qwen').name).toBe('qwen-own');
  });

  it('matches a narrator id as the server does, without lower-casing it', () => {
    const upper = ch({ id: 'Narrator', name: 'The voice', gender: undefined });
    const other = ch({ id: 'Narrator', name: 'The voice', attributes: ['male', 'deep'] });
    expect(inferProfile({ id: upper.id, name: upper.name, attributes: other.attributes })).toBe(
      'male-deep',
    );
  });
});

describe('resolveDisplayTtsVoice — coqui clone resolution (fs-38 Wave 3c Task 25 [ADV-H1])', () => {
  /* No matched library Voice in any of these — forces the fallback stub
     (resolveTtsVoiceForCharacter) so the coqui branch under test actually
     runs, mirroring the server's pickVoiceForEngine isCloneEngine branch. */
  it('resolves a cloned coqui slot to its storage key, not a human name', () => {
    const r = resolveDisplayTtsVoice(
      ch({
        overrideTtsVoices: {
          coqui: { name: 'Aunt Marta', libraryUuid: 'lib-uuid-1', provenance: 'cloned' },
        },
      }),
      undefined,
      'coqui',
    );
    expect(r).toEqual({ provider: 'coqui', name: 'xtts-lib-uuid-1', description: 'Local voice' });
  });

  it('resolves a designed (not yet cloned) coqui library slot the same way', () => {
    const r = resolveDisplayTtsVoice(
      ch({
        overrideTtsVoices: {
          coqui: { name: 'Designed Voice', libraryUuid: 'lib-uuid-2', provenance: 'designed' },
        },
      }),
      undefined,
      'coqui',
    );
    expect(r.name).toBe('xtts-lib-uuid-2');
  });

  it('does not treat an imported coqui slot as a clone — names the slot, as the server does', () => {
    const r = resolveDisplayTtsVoice(
      ch({
        overrideTtsVoices: {
          coqui: { name: 'Imported Name', libraryUuid: 'lib-uuid-3', provenance: 'imported' },
        },
      }),
      undefined,
      'coqui',
    );
    expect(r.name).toBe('Imported Name');
  });

  it('a slot with a libraryUuid but no provenance (legacy drift) names the slot', () => {
    const r = resolveDisplayTtsVoice(
      ch({ overrideTtsVoices: { coqui: { name: 'Legacy Slot', libraryUuid: 'lib-uuid-4' } } }),
      undefined,
      'coqui',
    );
    expect(r.name).toBe('Legacy Slot');
  });

  it('a slot with a name but no libraryUuid names the slot', () => {
    const r = resolveDisplayTtsVoice(
      ch({ overrideTtsVoices: { coqui: { name: 'Plain Pick', provenance: 'cloned' } } }),
      undefined,
      'coqui',
    );
    expect(r.name).toBe('Plain Pick');
  });
});

describe('resolveDisplayTtsVoice — an old Assign row (#6243)', () => {
  it('reads "No voice designed yet" when matchedFrom carries only the title', () => {
    const r = resolveDisplayTtsVoice(
      ch({ voiceId: 'v1', matchedFrom: { bookTitle: 'Prior Book' } }),
      vx({
        ttsVoice: { provider: 'qwen', name: 'qwen-source', description: 'Designed voice' },
        overrideTtsVoices: { qwen: { name: 'qwen-source' } },
      }),
      'qwen',
    );
    expect(r).toEqual({ provider: 'qwen', name: '', description: 'No voice designed yet' });
  });
});

/* A row whose own card is not in the library gets the card under its bare id. */
describe('rowSampleSubject (#6259)', () => {
  it('asks for the row by its own voice id: the automatic voice is seeded from it', () => {
    const card = vx({ ttsVoice: { provider: 'kokoro', name: 'am_onyx', description: '' } });
    expect(rowSampleSubject(card, ch({ voiceId: 'v_own' }), 'kokoro').id).toBe('v_own');
  });
});
