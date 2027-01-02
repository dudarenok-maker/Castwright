import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import {
  stage1Schema,
  stage2Schema,
  characterSchema,
  stage1ChapterSchema,
  sentenceSchema,
  emotionAnnotationSchema,
  EMOTIONS,
  analyzerCharacterSchema,
  stage1ChapterGrammarSchema,
  stage1GrammarSchema,
  scriptReviewSchema,
  ScriptReviewOp,
  ScriptReviewOutput,
  escalationSchema,
  stage2UnitsSchema,
  stage2UnitsGrammarSchema,
  stage2UnitsWordGrammarSchema,
  stage1ReplySchema,
  stage1ChapterReplySchema,
  APP_OWNED_CHARACTER_FIELDS,
} from './schemas.js';
import { TransportAnalyzer } from '../analyzer/runner/transport-analyzer.js';
import type { StageRunner } from '../analyzer/runner/stage-runner.js';

/* The Ollama analyzer (server/src/analyzer/ollama.ts) feeds these per-stage
   schemas through `z.toJSONSchema(schema, { target: 'draft-07', reused: 'inline' })`
   and hands the result to Ollama 0.5+ as the `format` for constrained decoding.
   The model literally cannot emit JSON that violates the schema, so the exact
   JSON-Schema shape is a load-bearing contract — these tests pin it across the
   Zod 3 → 4 bump (Zod 4's native z.toJSONSchema replaced zod-to-json-schema).
   Keep the options in sync with ollama.ts. */
const JSON_SCHEMA_OPTS = { target: 'draft-07', reused: 'inline' } as const;

/** Recursively collect every key name appearing anywhere in a JSON value. */
function allKeys(value: unknown, acc: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) allKeys(item, acc);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      acc.add(k);
      allKeys(v, acc);
    }
  }
  return acc;
}

describe('handoff schemas → Ollama structured-output JSON Schema', () => {
  it('stage1: strict objects → additionalProperties:false, .min(1) → minItems:1', () => {
    const json = z.toJSONSchema(stage1Schema, JSON_SCHEMA_OPTS) as Record<string, any>;
    // Top-level object is strict.
    expect(json.additionalProperties).toBe(false);
    // characters: z.array(characterSchema).min(1)
    expect(json.properties.characters.type).toBe('array');
    expect(json.properties.characters.minItems).toBe(1);
    // Each character object is strict too (nested .strict()).
    expect(json.properties.characters.items.additionalProperties).toBe(false);
  });

  it('stage2: sentences array carries minItems:1 and strict items', () => {
    const json = z.toJSONSchema(stage2Schema, JSON_SCHEMA_OPTS) as Record<string, any>;
    expect(json.properties.sentences.minItems).toBe(1);
    expect(json.properties.sentences.items.additionalProperties).toBe(false);
  });

  it('is fully inlined — no $ref / $defs that Ollama would have to resolve', () => {
    for (const schema of [stage1Schema, stage2Schema, characterSchema]) {
      const keys = allKeys(z.toJSONSchema(schema, JSON_SCHEMA_OPTS));
      expect(keys.has('$ref')).toBe(false);
      expect(keys.has('$defs')).toBe(false);
      expect(keys.has('definitions')).toBe(false);
    }
  });
});

describe('fs-25 — sentence emotion (Phase-1 inline, 4a)', () => {
  const base = { id: 1, chapterId: 1, characterId: 'narrator', text: 'hello' };

  it('exposes the fixed emotion enum', () => {
    expect([...EMOTIONS]).toEqual(['neutral', 'whisper', 'angry', 'excited', 'sad']);
  });

  it('accepts a valid emotion', () => {
    expect(sentenceSchema.parse({ ...base, emotion: 'angry' }).emotion).toBe('angry');
  });

  it('accepts a sentence with no emotion (back-compat)', () => {
    expect(sentenceSchema.parse(base).emotion).toBeUndefined();
  });

  it('rejects an out-of-enum emotion', () => {
    expect(sentenceSchema.safeParse({ ...base, emotion: 'furious' }).success).toBe(false);
  });

  it('carries emotion into the Ollama JSON schema as an enum', () => {
    const json = z.toJSONSchema(stage2Schema, JSON_SCHEMA_OPTS) as Record<string, any>;
    expect(json.properties.sentences.items.properties.emotion.enum).toEqual([
      'neutral',
      'whisper',
      'angry',
      'excited',
      'sad',
    ]);
  });
});

describe('fs-33 — emotion-only annotation schema', () => {
  it('accepts an annotations array of {sentenceId, emotion}', () => {
    const parsed = emotionAnnotationSchema.parse({
      annotations: [
        { sentenceId: 3, emotion: 'angry' },
        { sentenceId: 7, emotion: 'whisper' },
      ],
    });
    expect(parsed.annotations).toHaveLength(2);
    expect(parsed.annotations[0]).toEqual({ sentenceId: 3, emotion: 'angry' });
  });

  it('accepts an empty annotations array (a chapter the model left all-neutral)', () => {
    expect(emotionAnnotationSchema.parse({ annotations: [] }).annotations).toEqual([]);
  });

  it('rejects a re-attribution attempt — characterId is not allowed (strict)', () => {
    expect(
      emotionAnnotationSchema.safeParse({
        annotations: [{ sentenceId: 1, emotion: 'sad', characterId: 'wren' }],
      }).success,
    ).toBe(false);
  });

  it('rejects an out-of-enum emotion', () => {
    expect(
      emotionAnnotationSchema.safeParse({ annotations: [{ sentenceId: 1, emotion: 'furious' }] })
        .success,
    ).toBe(false);
  });

  it('rejects a non-positive / non-integer sentenceId', () => {
    expect(
      emotionAnnotationSchema.safeParse({ annotations: [{ sentenceId: 0, emotion: 'sad' }] })
        .success,
    ).toBe(false);
    expect(
      emotionAnnotationSchema.safeParse({ annotations: [{ sentenceId: 1.5, emotion: 'sad' }] })
        .success,
    ).toBe(false);
  });
});

describe('analyzer grammar schemas — required tone (Task 6)', () => {
  const charWithoutTone = { id: 'a', name: 'Alice', role: 'protagonist', color: '#abc' };
  const charWithTone = {
    ...charWithoutTone,
    tone: { warmth: 50, pace: 60, authority: 70, emotion: 40 },
  };
  // Grammar now also requires gender (constrained decoding forces the local
  // model to emit it — see the required-tone precedent). A fully-conformant
  // grammar character therefore carries BOTH tone and gender.
  const charWithToneAndGender = { ...charWithTone, gender: 'female' as const };

  it('analyzerCharacterSchema rejects a character with NO tone (grammar strict)', () => {
    expect(analyzerCharacterSchema.safeParse(charWithoutTone).success).toBe(false);
  });

  it('keeps the server-owned declinedVoiceFrom (#3992) out of the analyzer grammar', () => {
    expect('declinedVoiceFrom' in characterSchema.shape).toBe(true);
    expect('declinedVoiceFrom' in analyzerCharacterSchema.shape).toBe(false);
    /* The grammar schema is strict, so it rejects the key if asked. It never checks a reply: the
       stage-1 reply schemas drop the field there (#7116). */
    expect(
      analyzerCharacterSchema.safeParse({ ...charWithToneAndGender, declinedVoiceFrom: ['b'] }).success,
    ).toBe(false);
  });

  it.each(['sharedVoiceId', 'ownVoiceId'])(
    'keeps the server-owned %s (#6283) out of the analyzer grammar',
    (key) => {
      expect(key in characterSchema.shape).toBe(true);
      expect(key in analyzerCharacterSchema.shape).toBe(false);
    },
  );

  it('keeps the server-owned linkedVoice (#6608) out of the analyzer grammar', () => {
    const linkedVoice = {
      from: { bookId: 'b0', characterId: 'wren' },
      voiceUuid: 'u_wren',
      ttsEngine: 'qwen' as const,
      voiceStyle: 'warm, earnest',
      slots: { qwen: { name: 'qwen-u_wren' }, kokoro: { name: 'af_heart' } },
    };
    const parsed = characterSchema.safeParse({ ...charWithoutTone, linkedVoice });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.linkedVoice).toEqual(linkedVoice);
    expect('linkedVoice' in analyzerCharacterSchema.shape).toBe(false);
    const grammar = JSON.stringify(
      [stage1GrammarSchema, stage1ChapterGrammarSchema].map((s) => z.toJSONSchema(s, JSON_SCHEMA_OPTS)),
    );
    expect(grammar).not.toContain('linkedVoice');
    expect(grammar).not.toContain('byHand');
  });

  it.each([
    ['an empty bookId', { from: { bookId: '', characterId: 'wren' } }],
    ['an empty characterId', { from: { bookId: 'b0', characterId: '' } }],
    ['no from', { voiceStyle: 'warm' }],
    ['an unknown engine', { from: { bookId: 'b0', characterId: 'wren' }, slots: { nope: { name: 'x' } } }],
  ])('characterSchema rejects a linkedVoice with %s', (_label, linkedVoice) => {
    expect(characterSchema.safeParse({ ...charWithoutTone, linkedVoice }).success).toBe(false);
  });

  it('characterSchema still accepts a character with NO tone (validation tolerant)', () => {
    expect(characterSchema.safeParse(charWithoutTone).success).toBe(true);
  });

  it('analyzerCharacterSchema rejects a character with tone but NO gender (grammar strict)', () => {
    // charWithTone has tone but no gender — must fail the grammar schema so
    // constrained decoding forces the model to emit gender on every character.
    expect(analyzerCharacterSchema.safeParse(charWithTone).success).toBe(false);
  });

  it('characterSchema still accepts a character with NO gender (validation tolerant)', () => {
    // Stored cast.json validation stays lenient so pre-fix analyses keep loading.
    expect(characterSchema.safeParse(charWithTone).success).toBe(true);
  });

  it('analyzerCharacterSchema accepts a character with all four tone axes AND gender', () => {
    expect(analyzerCharacterSchema.safeParse(charWithToneAndGender).success).toBe(true);
  });

  it('stage1ChapterGrammarSchema JSON-schema marks tone required on character and axes required on tone', () => {
    const json = z.toJSONSchema(stage1ChapterGrammarSchema, {
      target: 'draft-07',
      reused: 'inline',
    }) as Record<string, unknown>;

    // Walk: properties.characters.items → character item schema
    const props = json['properties'] as Record<string, unknown>;
    const charArraySchema = props['characters'] as Record<string, unknown>;
    const charItemSchema = charArraySchema['items'] as Record<string, unknown>;

    // tone AND gender must appear in the character's required array so the
    // constrained decoder forces the local model to emit both every time.
    const charRequired = charItemSchema['required'] as string[];
    expect(Array.isArray(charRequired)).toBe(true);
    expect(charRequired).toContain('tone');
    expect(charRequired).toContain('gender');

    // tone's own JSON schema must list all four axes in its required array
    const charItemProps = charItemSchema['properties'] as Record<string, unknown>;
    const toneJsonSchema = charItemProps['tone'] as Record<string, unknown>;
    const toneRequired = toneJsonSchema['required'] as string[];
    expect(Array.isArray(toneRequired)).toBe(true);
    expect(toneRequired).toContain('warmth');
    expect(toneRequired).toContain('pace');
    expect(toneRequired).toContain('authority');
    expect(toneRequired).toContain('emotion');
  });

  it('stage1GrammarSchema rejects a character with no tone', () => {
    const result = stage1GrammarSchema.safeParse({
      characters: [charWithoutTone],
      chapters: [{ id: 1, title: 'Chapter 1' }],
    });
    expect(result.success).toBe(false);
  });

  it('stage1ChapterSchema (validation) still accepts characters with no tone', () => {
    expect(stage1ChapterSchema.safeParse({ characters: [charWithoutTone] }).success).toBe(true);
  });
});

describe('fs-58 — script review schema (flat envelope)', () => {
  it('parses a heterogeneous ops array with extract_dialogue including both anchor and anchorEnd', () => {
    const payload = {
      ops: [
        {
          id: 1,
          op: 'extract_dialogue',
          anchor: 'She said,',
          anchorEnd: 'goodbye"',
          rationale: 'Extracted dialogue from narration',
          confidence: 0.95,
        },
        {
          id: 2,
          op: 'strip_tag',
          newText: 'corrected text',
          rationale: 'Removed formatting tag',
          confidence: 0.88,
        },
        {
          id: 3,
          op: 'split',
          pieceCharacterIds: ['char-a', 'char-b'],
          rationale: 'Split sentence across speakers',
        },
        {
          id: 4,
          op: 'merge',
          mergeIds: [5, 6],
          rationale: 'Merged two related sentences',
        },
        {
          id: 5,
          op: 'fix_emotion',
          emotion: 'angry',
          rationale: 'Changed emotion for delivery',
          confidence: 0.92,
        },
      ],
    };

    const result = scriptReviewSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.ops).toHaveLength(5);
      expect(result.data.ops[0].op).toBe('extract_dialogue');
      expect(result.data.ops[0].anchor).toBe('She said,');
      expect(result.data.ops[0].anchorEnd).toBe('goodbye"');
      expect(result.data.ops[4].emotion).toBe('angry');
    }
  });

  it('rejects an unknown op type', () => {
    const payload = {
      ops: [
        {
          id: 1,
          op: 'frobnicate',
          rationale: 'This op does not exist',
        },
      ],
    };

    const result = scriptReviewSchema.safeParse(payload);
    expect(result.success).toBe(false);
  });

  it('rejects an op with an unknown emotion value', () => {
    const payload = {
      ops: [
        {
          id: 1,
          op: 'fix_emotion',
          emotion: 'furious',
          rationale: 'Invalid emotion',
        },
      ],
    };

    const result = scriptReviewSchema.safeParse(payload);
    expect(result.success).toBe(false);
  });

  it('rejects strict violations — extra fields on op or root', () => {
    const payloadExtraOpField = {
      ops: [
        {
          id: 1,
          op: 'strip_tag',
          rationale: 'test',
          unknownField: 'should not be here',
        },
      ],
    };

    const payloadExtraRootField = {
      ops: [{ id: 1, op: 'strip_tag', rationale: 'test' }],
      unknownField: 'should not be here',
    };

    expect(scriptReviewSchema.safeParse(payloadExtraOpField).success).toBe(false);
    expect(scriptReviewSchema.safeParse(payloadExtraRootField).success).toBe(false);
  });

  it('accepts an empty ops array — a chapter with no suggestions', () => {
    const payload = { ops: [] };
    const result = scriptReviewSchema.safeParse(payload);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.ops).toEqual([]);
    }
  });

  it('types ScriptReviewOp and ScriptReviewOutput correctly', () => {
    const payload: ScriptReviewOutput = {
      ops: [
        {
          id: 1,
          op: 'extract_dialogue',
          anchor: 'text',
          anchorEnd: 'text2',
          rationale: 'reason',
        },
      ],
    };

    // This is a type-only check; if it compiles, the types are correct.
    // We can also access individual ops:
    const op: ScriptReviewOp = payload.ops[0];
    expect(op.op).toBe('extract_dialogue');
  });
});

describe('sentenceSchema excludeFromSynthesis (fs-58 Unit B)', () => {
  it('accepts a sentence carrying excludeFromSynthesis', () => {
    const r = sentenceSchema.safeParse({
      id: 1, chapterId: 1, characterId: 'narrator', text: 'A line.', excludeFromSynthesis: true,
    });
    expect(r.success).toBe(true);
  });
  it('still accepts a sentence WITHOUT the field (additive)', () => {
    const r = sentenceSchema.safeParse({ id: 1, chapterId: 1, characterId: 'narrator', text: 'A line.' });
    expect(r.success).toBe(true);
  });
});

describe('scriptReviewSchema reattribute + flag_nonstory (fs-58 Unit B)', () => {
  const wrap = (op: object) => scriptReviewSchema.safeParse({ ops: [op] });

  it('accepts on-roster reattribute (characterId only)', () => {
    expect(wrap({ id: 3, op: 'reattribute', anchor: 'said Ferra', characterId: 'ferra', rationale: 'wrong speaker' }).success).toBe(true);
  });
  it('accepts off-roster reattribute (proposed only)', () => {
    expect(wrap({ id: 3, op: 'reattribute', anchor: 'said Ferra', proposed: { name: 'Ferra', gender: 'female' }, rationale: 'uncast' }).success).toBe(true);
  });
  it('rejects reattribute with BOTH characterId and proposed', () => {
    expect(wrap({ id: 3, op: 'reattribute', anchor: 'x', characterId: 'ferra', proposed: { name: 'Ferra' }, rationale: 'r' }).success).toBe(false);
  });
  it('rejects reattribute with NEITHER characterId nor proposed', () => {
    expect(wrap({ id: 3, op: 'reattribute', anchor: 'x', rationale: 'r' }).success).toBe(false);
  });
  it('accepts flag_nonstory', () => {
    expect(wrap({ id: 9, op: 'flag_nonstory', anchor: 'p. 42', rationale: 'page number' }).success).toBe(true);
  });
  it('still rejects an unknown op', () => {
    expect(wrap({ id: 1, op: 'rewrite_everything', rationale: 'r' }).success).toBe(false);
  });
});

describe('sentenceSchema fs-57 fields', () => {
  const base = { id: 1, chapterId: 1, characterId: 'narrator', text: 'Hello.' };

  it('parses without instruct/vocalization (pre-fs-57 analysis)', () => {
    expect(sentenceSchema.parse(base)).toMatchObject(base);
  });

  it('accepts optional instruct + vocalization', () => {
    const s = { ...base, text: 'Ah! Hello.', instruct: 'a short gasp', vocalization: true };
    expect(sentenceSchema.parse(s)).toMatchObject(s);
  });

  it('rejects a non-string instruct (string validator)', () => {
    expect(() => sentenceSchema.parse({ ...base, instruct: 5 })).toThrow();
  });
  it('still rejects unknown keys (.strict preserved)', () => {
    expect(() => sentenceSchema.parse({ ...base, bogus: 1 })).toThrow();
  });
});

describe('scriptReviewSchema — validate_instruct (fs-58)', () => {
  // §9 degradation gate (parse-identity half): adding the 6th op + 3 optional fields
  // must not change how the existing 5 classes parse.
  it('parses the 5 existing classes byte-identically after the widening', () => {
    const five = {
      ops: [
        { id: 1, op: 'strip_tag', anchor: 'x', newText: 'y', rationale: 'r' },
        { id: 2, op: 'split', anchor: 'a', pieceCharacterIds: ['n', 'm'], rationale: 'r' },
        { id: 3, op: 'extract_dialogue', anchor: 'a', anchorEnd: 'b', pieceCharacterIds: ['n', 'm', 'n'], rationale: 'r' },
        { id: 4, op: 'merge', mergeIds: [4, 5], rationale: 'r' },
        { id: 6, op: 'fix_emotion', anchor: 'a', emotion: 'neutral', rationale: 'r' },
      ],
    };
    expect(scriptReviewSchema.parse(five)).toEqual(five);
  });

  it('parses a validate_instruct op with instruct + vocalization edits', () => {
    const parsed = scriptReviewSchema.parse({
      ops: [
        {
          id: 14,
          op: 'validate_instruct',
          newInstruct: 'a long, tired sigh',
          newVocalizationText: 'Hhh… She closed her eyes.',
          vocalization: false,
          rationale: 'instruct contradicts the calm line',
          confidence: 0.8,
        },
      ],
    });
    expect(parsed.ops[0].op).toBe('validate_instruct');
    expect(parsed.ops[0].newVocalizationText).toContain('Hhh');
  });

  it('parses a strip (empty newInstruct) with no vocalization fields', () => {
    const parsed = scriptReviewSchema.parse({
      ops: [{ id: 3, op: 'validate_instruct', newInstruct: '', rationale: 'leaks spoken content' }],
    });
    expect(parsed.ops[0].newInstruct).toBe('');
  });
});

describe('sentenceSchema — sceneBreakBefore (scene separator)', () => {
  const base = { id: 1, chapterId: 1, characterId: 'narrator', text: 'A line.' };

  it('accepts sceneBreakBefore: true (additive-optional)', () => {
    const parsed = sentenceSchema.parse({ ...base, sceneBreakBefore: true });
    expect(parsed.sceneBreakBefore).toBe(true);
  });

  it('accepts a sentence WITHOUT the field (absent = undefined)', () => {
    const parsed = sentenceSchema.parse(base);
    expect(parsed.sceneBreakBefore).toBeUndefined();
  });

  it('rejects a non-boolean sceneBreakBefore', () => {
    expect(() => sentenceSchema.parse({ ...base, sceneBreakBefore: 'yes' })).toThrow();
  });
});

describe('escalationSchema (srv-59 Task 9) — inner assignment tolerance', () => {
  it('parses a normal reply', () => {
    const parsed = escalationSchema.parse({ assignments: [{ line: 4, characterId: 'anton' }] });
    expect(parsed.assignments).toEqual([{ line: 4, characterId: 'anton' }]);
  });

  it('strips an extra per-assignment key instead of rejecting the whole reply', () => {
    const parsed = escalationSchema.parse({
      assignments: [{ line: 4, characterId: 'anton', confidence: 0.9 }],
    });
    // stripped, not thrown: the assignment is still usable downstream
    expect(parsed.assignments).toEqual([{ line: 4, characterId: 'anton' }]);
  });

  it('still rejects an unknown key on the OUTER envelope (.strict preserved there)', () => {
    expect(() => escalationSchema.parse({ assignments: [], bogus: 1 })).toThrow();
  });
});

describe('stage-2 units schemas (#2366)', () => {
  const accepted: Array<[string, unknown]> = [
    ['a 3-element entry', { u: [[1, 'Leave', 'oduvan']] }],
    ['a 4-element entry', { u: [[1, 'Leave', 'oduvan', { e: 'angry', c: 0.6 }]] }],
    [
      'a split',
      { u: [[1, 'The', 'narrator', { split: { start: 'twice', who: 'x', e: 'angry', c: 0.5 } }]] },
    ],
    ['an empty echo', { u: [[1, '', 'oduvan']] }],
    ['no entries', { u: [] }],
  ];
  const rejected: Array<[string, unknown]> = [
    ['a 2-element entry', { u: [[1, 'Leave']] }],
    ['a 5-element entry', { u: [[1, 'Leave', 'oduvan', {}, 'x']] }],
    ['a number in position 1', { u: [[1, 1, 'oduvan']] }],
    ['a number in position 2', { u: [[1, 'Leave', 1]] }],
    ['a string number', { u: [['1', 'Leave', 'oduvan']] }],
    ['a fractional number', { u: [[1.5, 'Leave', 'oduvan']] }],
    ['an entry without a number', { u: [['Leave', 'oduvan']] }],
    ['a text extras', { u: [[1, 'Leave', 'oduvan', 'e']] }],
    ['an extras key text', { u: [[1, 'Leave', 'oduvan', { text: 'x' }]] }],
    ['an extras key chapterId', { u: [[1, 'Leave', 'oduvan', { chapterId: 1 }]] }],
    ['an extras key w', { u: [[1, 'Leave', 'oduvan', { w: 'x' }]] }],
    [
      'an unknown split key',
      { u: [[1, 'Leave', 'oduvan', { split: { start: 'a', who: 'b', w: 'c' } }]] },
    ],
  ];

  it.each(accepted)('both schemas accept %s', (_name, reply) => {
    expect(stage2UnitsSchema.safeParse(reply).success).toBe(true);
    expect(stage2UnitsGrammarSchema.safeParse(reply).success).toBe(true);
  });

  it.each(rejected)('the strict schema rejects %s', (_name, reply) => {
    expect(stage2UnitsSchema.safeParse(reply).success).toBe(false);
  });

  it('sends no minLength in the strict draft-07 JSON', () => {
    const keys = allKeys(z.toJSONSchema(stage2UnitsSchema, JSON_SCHEMA_OPTS));
    expect(keys.has('minLength')).toBe(false);
  });

  it('sends a grammar with one items schema, never a tuple', () => {
    const json = z.toJSONSchema(stage2UnitsGrammarSchema, JSON_SCHEMA_OPTS) as unknown as {
      properties: { u: { items: { items: unknown; minItems: number; maxItems: number } } };
    };
    const entry = json.properties.u.items;
    expect(Array.isArray(entry.items)).toBe(false);
    expect(entry.items).toHaveProperty('anyOf');
    expect(entry).toMatchObject({ minItems: 3, maxItems: 4 });
    const keys = allKeys(json);
    expect(keys.has('additionalItems')).toBe(false);
    expect(keys.has('prefixItems')).toBe(false);
  });
});

/* #6593 — the grammar a Russian call sends: a string in a tuple cannot be the line's dash. */
describe('stage2UnitsWordGrammarSchema', () => {
  /* Built from code points, so no look-alike character can slip in: the pattern holds
     the characters themselves, not escapes. */
  const ch = (code: number) => String.fromCharCode(code);
  const range = (from: number, to: number) => `${ch(from)}-${ch(to)}`;
  const refused =
    ' -/:-@[-`{-~' +
    range(0xa0, 0xbf) +
    range(0x2010, 0x2027) +
    range(0x2030, 0x205e) +
    range(0x2500, 0x257f) +
    range(0x3000, 0x303f) +
    range(0xff01, 0xff0f);
  const expected = '^[^' + refused + ']' + String.raw`[^"\\\n\r\t]*$`;
  const emitted = () => z.toJSONSchema(stage2UnitsWordGrammarSchema, JSON_SCHEMA_OPTS);
  const stringMember = () =>
    (
      emitted() as unknown as {
        properties: { u: { items: { items: { anyOf: { type: string; pattern?: string }[] } } } };
      }
    ).properties.u.items.items.anyOf[1];

  it('puts exactly this pattern on the string member', () => {
    expect(stringMember()).toEqual({ type: 'string', pattern: expected });
  });

  it('is otherwise the grammar every other language sends', () => {
    const json = JSON.parse(JSON.stringify(emitted()));
    delete json.properties.u.items.items.anyOf[1].pattern;
    expect(JSON.stringify(json)).toBe(
      JSON.stringify(z.toJSONSchema(stage2UnitsGrammarSchema, JSON_SCHEMA_OPTS)),
    );
  });

  it.each([ch(0x2013), ch(0x2014), '« Да', '...', ' Да', '-', '"Да"'])('refuses %j', (text) => {
    expect(new RegExp(stringMember().pattern!, 'u').test(text)).toBe(false);
  });

  it.each(['Именно!', 'narrator', 'дядя-яник', "It's", '42', 'Miss Smith'])('accepts %j', (text) => {
    expect(new RegExp(stringMember().pattern!, 'u').test(text)).toBe(true);
  });
});

/* #7116 - one row per field only the user or the app sets: a value of the right type, then of a
   wrong one. Written out here, not read from the list, so a field taken off the list fails its row. */
const APP_OWNED_ROWS: Array<[string, unknown, unknown]> = [
  ['voiceId', 'v1', 7],
  ['voiceUuid', 'u1', 7],
  ['ttsEngine', 'qwen', 7],
  ['ttsModelKey', 'qwen3-tts', 7],
  ['voiceStyle', 'warm', 7],
  ['overrideTtsVoice', { engine: 'qwen', name: 'x' }, 'x'],
  ['overrideTtsVoices', { qwen: { name: 'x' } }, 'x'],
  ['voiceState', 'locked', 'made-up'],
  ['matchedFrom', { bookTitle: 'B', confidence: 1 }, 'B'],
  ['matchFactors', ['name'], 7],
  ['notLinkedTo', [{ bookId: 'b', characterId: 'c' }], 'b'],
  ['declinedVoiceFrom', ['b'], 'b'],
  ['declinedVoiceUuids', ['u'], 'u'],
  ['sharedVoiceId', 'v1', 7],
  ['ownVoiceId', 'v1', 7],
  ['linkedVoice', { from: { bookId: 'b', characterId: 'c' } }, 'b'],
];

describe('app-owned character fields in the analyzer schemas (#7116)', () => {
  const asked = {
    id: 'wren',
    name: 'Wren',
    role: 'lead',
    color: '#111111',
    gender: 'female' as const,
    tone: { warmth: 50, pace: 60, authority: 70, emotion: 40 },
  };
  const chapters = [{ id: 1, title: 'One' }];

  it.each(APP_OWNED_ROWS)('%s is not in either grammar sent to the model', (field) => {
    for (const schema of [stage1GrammarSchema, stage1ChapterGrammarSchema]) {
      const json = z.toJSONSchema(schema, JSON_SCHEMA_OPTS) as Record<string, any>;
      const properties = Object.keys(json.properties.characters.items.properties);
      expect(properties).toContain('name');
      expect(properties).not.toContain(field);
    }
  });

  it.each(APP_OWNED_ROWS)('a reply with %s is accepted and the field dropped', (field, right, wrong) => {
    for (const value of [right, wrong]) {
      const characters = [{ ...asked, [field]: value }];
      expect(stage1ChapterReplySchema.parse({ characters }).characters).toEqual([asked]);
      expect(stage1ReplySchema.parse({ characters, chapters }).characters).toEqual([asked]);
    }
  });

  it('a reply with an unknown field that is not on the list is still refused', () => {
    const characters = [{ ...asked, voiceId: 'v1', nickname: 'W' }];
    expect(stage1ChapterReplySchema.safeParse({ characters }).success).toBe(false);
    expect(stage1ReplySchema.safeParse({ characters, chapters }).success).toBe(false);
  });

  it('the whole-book call checks its reply with the app-owned fields dropped', async () => {
    const runStage = vi.fn().mockResolvedValue({});
    await new TransportAnalyzer({ runStage } as unknown as StageRunner).runStage1('m', '# p', {});
    const reply = { characters: [{ ...asked, voiceStyle: 'made up' }], chapters };
    expect(runStage.mock.calls[0][0].validationSchema.parse(reply).characters).toEqual([asked]);
  });

  it('a whole-book reply without chapters is refused', () => {
    expect(stage1ReplySchema.safeParse({ characters: [asked] }).success).toBe(false);
  });

  it('a reply is otherwise held to the same shape as before', () => {
    expect(stage1ReplySchema.safeParse({ characters: [], chapters }).success).toBe(false);
    expect(stage1ChapterReplySchema.safeParse({ characters: [], extra: 1 }).success).toBe(false);
    expect(stage1ChapterReplySchema.safeParse({ characters: ['wren'] }).success).toBe(false);
  });

  it('every characterSchema field is either asked of the model or on the app-owned list', () => {
    /* A new field fails here until it is put on one of the two lists: one that only the user or
       the app sets goes on APP_OWNED_CHARACTER_FIELDS in schemas.ts. */
    const ASKED_OF_THE_MODEL = [
      'id',
      'name',
      'role',
      'color',
      'lines',
      'scenes',
      'attributes',
      'aliases',
      'tone',
      'gender',
      'ageRange',
      'description',
      'evidence',
      'detectionSource',
    ];
    const appOwned = new Set<string>(APP_OWNED_CHARACTER_FIELDS);
    const unsorted = Object.keys(characterSchema.shape).filter(
      (field) => !appOwned.has(field) && !ASKED_OF_THE_MODEL.includes(field),
    );
    expect(unsorted).toEqual([]);
    expect(Object.keys(analyzerCharacterSchema.shape).sort()).toEqual([...ASKED_OF_THE_MODEL].sort());
  });
});
