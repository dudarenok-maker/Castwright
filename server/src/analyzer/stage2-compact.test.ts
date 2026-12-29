/* Plan 298 task 1 (#2366): the compact stage-2 schema and the pure rebuild.
   Every body here comes from the real parser or is plain prose the parser would
   leave unchanged, so it carries the tags a real body carries. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { stage2CompactSchema, stage2Schema, type Stage2CompactOutput } from '../handoff/schemas.js';
import { parseText } from '../parsers/text.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { countSentencesHeuristic } from './sentence-progress.js';
import { cutTags, cutTagsWithMap, rehydrateCompactStage2, toCompact } from './stage2-compact.js';
import { words } from './stage2-coverage.js';

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

const coalfallBody = parseText(read('../__fixtures__/the-coalfall-commission.md'), {
  format: 'markdown',
  extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
}).chapters.find((c) => c.title.startsWith('Chapter One'))!.body;

const coalfallFull = stage2Schema.parse(
  JSON.parse(read('./__fixtures__/stage2-compact/coalfall-ch1.full.json')),
);

const reply = (): Stage2CompactOutput => toCompact(coalfallFull, 4);

const parsedBody = (text: string) => parseText(text, { format: 'plaintext', extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION })
    .chapters[0].body;

const compactOf = (starts: string[], end: string): Stage2CompactOutput => ({
  segments: starts.map((start) => ({ who: 'narrator', start })),
  end,
});

function sentencesOf(body: string, compact: Stage2CompactOutput) {
  const result = rehydrateCompactStage2(body, 1, compact);
  if (!result.ok) throw new Error(`rejected: ${result.reason} (${result.detail})`);
  return result.sentences;
}

const textsOf = (body: string, starts: string[], end: string) =>
  sentencesOf(body, compactOf(starts, end)).map((s) => s.text);

function reasonOf(body: string, compact: Stage2CompactOutput) {
  const result = rehydrateCompactStage2(body, 1, compact);
  return result.ok ? 'ok' : result.reason;
}

describe('toCompact', () => {
  it('anchors a long segment on its first four words and a short one whole', () => {
    const compact = reply();
    expect(compact.segments[0].start).toBe('The forge had gone');
    expect(compact.segments[1].start).toBe('"Leave it,"');
    expect(compact.end).toBe('nothing but time. Begin." ---');
    expect(stage2CompactSchema.parse(compact)).toEqual(compact);
  });

  it('writes confidence only below 0.75 and never copies a tag into an anchor', () => {
    const compact = toCompact(
      {
        sentences: [
          { id: 1, chapterId: 1, characterId: 'a', text: '"[excited] Run now!"', confidence: 0.6 },
          { id: 2, chapterId: 1, characterId: 'a', text: 'Go.', confidence: 0.9 },
        ],
      },
      4,
    );
    expect(compact.segments).toEqual([
      { who: 'a', start: '"Run now!"', confidence: 0.6 },
      { who: 'a', start: 'Go.' },
    ]);
  });
});

describe('rehydrateCompactStage2: the Coalfall round trip', () => {
  it('returns the fixture speakers and texts with server-assigned ids', () => {
    const sentences = sentencesOf(coalfallBody, reply());
    expect(sentences.map((s) => [s.characterId, s.text])).toEqual(
      coalfallFull.sentences.map((s) => [s.characterId, s.text]),
    );
    expect(sentences.map((s) => s.id)).toEqual(sentences.map((_, i) => i + 1));
    expect(new Set(sentences.map((s) => s.chapterId))).toEqual(new Set([1]));
    expect(stage2Schema.safeParse({ sentences }).success).toBe(true);
  });

  it('tiles the body and leaves no tag in any sentence', () => {
    expect(coalfallBody).toContain('[excited]');
    const sentences = sentencesOf(coalfallBody, reply());
    expect(sentences.flatMap((s) => words(s.text))).toEqual(words(coalfallBody));
    expect(sentences.filter((s) => s.text.includes('['))).toEqual([]);
  });

  it('fills an absent confidence with 0.9 and keeps a present one', () => {
    const compact = reply();
    expect(compact.segments[0].confidence).toBeUndefined();
    expect(compact.segments[26].confidence).toBe(0.55);
    const sentences = sentencesOf(coalfallBody, compact);
    expect(sentences[0].confidence).toBe(0.9);
    expect(sentences[26].confidence).toBe(0.55);
  });

  it('stamps the chapter id it is given', () => {
    const result = rehydrateCompactStage2(coalfallBody, 7, reply());
    expect(result.ok && result.sentences[0].chapterId).toBe(7);
  });
});

describe('rehydrateCompactStage2: parser tags', () => {
  const body = parsedBody('"Run, you fools!"');

  it('matches an anchor across a tag, strips it and maps it to emotion', () => {
    expect(body).toBe('"[excited] Run, you fools!"');
    const [sentence] = sentencesOf(body, compactOf(['"Run, you fools'], 'Run you fools'));
    expect(sentence.text).toBe('"Run, you fools!"');
    expect(sentence.emotion).toBe('excited');
  });

  it("keeps the reply's own emotion over the tag's", () => {
    const [sentence] = sentencesOf(body, {
      segments: [{ who: 'a', start: '"Run, you fools', emotion: 'angry' }],
      end: 'Run you fools',
    });
    expect(sentence.emotion).toBe('angry');
  });

  it('matches across [emphatic] and sets no emotion', () => {
    const emphatic = parsedBody('He was *very* sure.');
    expect(emphatic).toBe('He was [emphatic] very sure.');
    const [sentence] = sentencesOf(emphatic, compactOf(['He was very sure'], 'was very sure'));
    expect(sentence.text).toBe('He was very sure.');
    expect(sentence.emotion).toBeUndefined();
  });

  it('gives a tag to the segment it precedes', () => {
    const two = 'He waited. [emphatic] Now it came.';
    expect(textsOf(two, ['He waited.', 'Now it came.'], 'Now it came')).toEqual([
      'He waited.',
      'Now it came.',
    ]);
  });
});

describe('rehydrateCompactStage2: boundary rule', () => {
  it('keeps a Russian paragraph dash with its line when the anchor drops it', () => {
    const body = 'Они ждали.\n— Идём, — сказала она.';
    expect(textsOf(body, ['Они ждали.', 'Идём,', '— сказала она.'], 'сказала она')).toEqual([
      'Они ждали.',
      '— Идём,',
      '— сказала она.',
    ]);
  });

  it('keeps an English opening quote when the anchor drops it', () => {
    expect(textsOf('"Leave it," he said.', ['Leave it,', 'he said.'], 'he said')).toEqual([
      '"Leave it,"',
      'he said.',
    ]);
  });

  it('keeps an opening quote that sits in the middle of a line', () => {
    const body = 'He turned. "Leave it," he said.';
    expect(textsOf(body, ['He turned.', 'Leave it,', 'he said.'], 'he said')).toEqual([
      'He turned.',
      '"Leave it,"',
      'he said.',
    ]);
  });

  it.each([
    ['straight', '"Go,"she said.', '"Go,"'],
    ['curly', '“Go,”she said.', '“Go,”'],
    ['German', '„Geh,“sie sagte.', '„Geh,“'],
  ])('leaves a %s closing quote with the words it closes', (_label, body, first) => {
    const second = body.slice(first.length);
    expect(textsOf(body, [first.slice(0, -1), second], second)).toEqual([first, second]);
  });

  it('keeps a mid-line Russian dash, which a space separates from its words', () => {
    const body = 'Они ждали.\n— Идём, — сказала она. — Пора уже идти домой.';
    const anchors = ['Они ждали.', 'Идём,', 'сказала она.', 'Пора уже идти домой.'];
    expect(textsOf(body, anchors, 'Пора уже идти домой')).toEqual([
      'Они ждали.',
      '— Идём,',
      '— сказала она.',
      '— Пора уже идти домой.',
    ]);
  });

  it('leaves an English interruption dash, which follows a letter, with the sentence it ends', () => {
    expect(
      textsOf(
        'She wondered if — No. She would not think of it.',
        ['She wondered if', 'No.', 'She would not think'],
        'think of it',
      ),
    ).toEqual(['She wondered if —', 'No.', 'She would not think of it.']);
    expect(
      textsOf('He began to say — Then he stopped.', ['He began to say', 'Then he stopped.'], 'he stopped'),
    ).toEqual(['He began to say —', 'Then he stopped.']);
  });

  it('keeps a French opening guillemet and leaves the closing one behind', () => {
    const body = 'Il attendit. Il dit : « Viens vite. » Puis il partit.';
    expect(
      textsOf(body, ['Il attendit.', 'Il dit :', 'Viens vite.', 'Puis il partit.'], 'Puis il partit'),
    ).toEqual(['Il attendit.', 'Il dit :', '« Viens vite. »', 'Puis il partit.']);
  });

  it.each([
    ['NBSP', ' '],
    ['U+202F', ' '],
  ])('keeps a French guillemet that a %s parts from its words', (_label, space) => {
    const body = `Il attendit. Il dit :${space}«${space}Viens vite.${space}» Puis il partit.`;
    expect(
      textsOf(body, ['Il attendit.', 'Il dit :', 'Viens vite.', 'Puis il partit.'], 'Puis il partit'),
    ).toEqual(['Il attendit.', 'Il dit :', '« Viens vite. »', 'Puis il partit.']);
  });

  it.each([
    ['spaced', 'Il dit : ‹ Viens vite. › Puis il partit.', '‹ Viens vite. ›'],
    ['unspaced', 'Il dit : ‹Viens vite.› Puis il partit.', '‹Viens vite.›'],
  ])('keeps a single guillemet (%s) with the words it opens', (_label, body, quoted) => {
    expect(
      textsOf(body, ['Il dit :', 'Viens vite.', 'Puis il partit.'], 'Puis il partit'),
    ).toEqual(['Il dit :', quoted, 'Puis il partit.']);
  });

  it('keeps a word-free scene rule in the first sentence', () => {
    const body = '---\n\nThe forge had gone cold.';
    expect(textsOf(body, ['The forge had gone'], 'forge had gone cold')).toEqual([
      '--- The forge had gone cold.',
    ]);
  });
});

describe('rehydrateCompactStage2: rejects', () => {
  const segmentIndex = (compact: Stage2CompactOutput, start: string) => {
    const index = compact.segments.findIndex((s) => s.start === start);
    expect(index).toBeGreaterThanOrEqual(0);
    return index;
  };

  it('segment-spans-lines: the last third is missing but end is claimed', () => {
    const compact = reply();
    compact.segments = compact.segments.slice(0, Math.floor((compact.segments.length * 2) / 3));
    expect(reasonOf(coalfallBody, compact)).toBe('segment-spans-lines');
  });

  it('anchor-not-found: segments 5 to 9 are repeated', () => {
    const compact = reply();
    compact.segments.splice(9, 0, ...compact.segments.slice(4, 9));
    expect(reasonOf(coalfallBody, compact)).toBe('anchor-not-found');
  });

  it('accepts a reply because the cursor moves past the whole matched anchor', () => {
    const body = 'Tick tock tick tock.\nTick tock.';
    expect(textsOf(body, ['Tick tock tick tock.', 'Tick tock.'], 'tick tock')).toEqual([
      'Tick tock tick tock.',
      'Tick tock.',
    ]);
  });

  it('end-missing: end is absent', () => {
    const compact = reply() as Partial<Stage2CompactOutput>;
    delete compact.end;
    expect(reasonOf(coalfallBody, compact as Stage2CompactOutput)).toBe('end-missing');
  });

  it('accepts a reply whose last segment is shorter than end', () => {
    expect(reasonOf('We wait.\nBegin.', compactOf(['We wait.', 'Begin.'], 'wait Begin'))).toBe('ok');
    expect(
      reasonOf(
        '"Are you coming with us tonight?" he asked.\n"No."',
        compactOf(['"Are you coming with us tonight?" he asked.', '"No."'], 'he asked No'),
      ),
    ).toBe('ok');
  });

  it('end-missing: end names words the body does not finish with', () => {
    expect(reasonOf('We wait.\nBegin.', compactOf(['We wait.', 'Begin.'], 'We wait'))).toBe(
      'end-missing',
    );
  });

  it('end ignores punctuation and tags but not a different word', () => {
    const body = 'He left the room at once.';
    const starts = ['He left the room'];
    expect(reasonOf(body, compactOf(starts, 'the room, at [excited] once!'))).toBe('ok');
    expect(reasonOf(body, compactOf(starts, 'the room at last.'))).toBe('end-missing');
  });

  it('empty-anchor: a start is empty', () => {
    const compact = reply();
    compact.segments[3].start = '  ';
    expect(reasonOf(coalfallBody, compact)).toBe('empty-anchor');
  });

  it('empty-anchor: a speaker is empty', () => {
    const compact = reply();
    compact.segments[3].who = '';
    expect(reasonOf(coalfallBody, compact)).toBe('empty-anchor');
  });

  it('anchor-mid-word: an anchor begins inside a word', () => {
    const compact = reply();
    compact.segments[segmentIndex(compact, 'Nobody ran.')].start = 'obody ran.';
    expect(reasonOf(coalfallBody, compact)).toBe('anchor-mid-word');
  });

  it('anchor-ambiguous: the anchor recurs inside its own segment', () => {
    const compact = reply();
    compact.segments[segmentIndex(compact, 'It was the sound')].start = 'It';
    expect(reasonOf(coalfallBody, compact)).toBe('anchor-ambiguous');
  });

  it('leading-gap: the first anchor skips the opening sentence', () => {
    const compact = reply();
    compact.segments.shift();
    expect(reasonOf(coalfallBody, compact)).toBe('leading-gap');
  });

  it('too-few-segments: only the first sentence of each line is segmented', () => {
    const lines = Array.from({ length: 10 }, (_, i) => i + 1);
    const body = lines
      .map((n) => `Row ${n} starts here. Then it moves. Then it turns. Then row ${n} ends.`)
      .join('\n');
    const compact = compactOf(
      lines.map((n) => `Row ${n} starts here.`),
      'Then row 10 ends',
    );
    expect(compact.segments.length / countSentencesHeuristic(body)).toBeLessThan(0.6);
    expect(reasonOf(body, compact)).toBe('too-few-segments');
  });

  it('too-few-segments: the reply holds no segment at all', () => {
    expect(reasonOf(coalfallBody, compactOf([], 'nothing but time Begin'))).toBe(
      'too-few-segments',
    );
  });
});

describe('stage2CompactSchema', () => {
  it.each([
    ['text', 'x'],
    ['id', 1],
    ['chapterId', 1],
  ])('rejects an entry carrying %s', (key, value) => {
    const entry = { who: 'narrator', start: 'The forge', [key]: value };
    expect(stage2CompactSchema.safeParse({ segments: [entry], end: 'x' }).success).toBe(false);
  });

  it('puts no minLength in its JSON schema', () => {
    const json = JSON.stringify(
      z.toJSONSchema(stage2CompactSchema, { target: 'draft-07', reused: 'inline' }),
    );
    expect(json).toContain('"start"');
    expect(json).not.toContain('minLength');
  });
});

describe('#6708 — a tag beside the text’s own space', () => {
  const BODY = 'He was[emphatic]  very tired of it.';

  it('keeps the two words apart, with the offsets still on the right characters', () => {
    const { text, kept } = cutTagsWithMap(BODY);
    expect(text).toBe('He was very tired of it.');
    expect(cutTags(BODY)).toBe(text);
    expect(kept.map((at) => BODY[at]).join('')).toBe(text);
  });
});
