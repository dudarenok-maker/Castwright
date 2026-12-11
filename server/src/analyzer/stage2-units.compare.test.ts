import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { stage1Schema, stage2Schema, type SentenceOutput } from '../handoff/schemas.js';
import { parseText } from '../parsers/text.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { conventionsFor } from './dialogue-structure/lang/index.js';
import { cutTags, cutTagsWithMap } from './stage2-compact.js';
import { buildStage2Units, compareSpeakerMaps, mapFullSpeakersOntoUnits } from './stage2-units.js';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const body = parseText(read('../__fixtures__/the-coalfall-commission.md'), {
  format: 'markdown',
  extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
}).chapters.find((c) => c.title.startsWith('Chapter One'))!.body;

const full = stage2Schema.parse(
  JSON.parse(read('./__fixtures__/stage2-compact/coalfall-ch1.full.json')),
).sentences;

const roster = stage1Schema.shape.characters.parse(
  JSON.parse(read('./__fixtures__/stage2-units/coalfall-ch1.roster.json')),
);
const units = buildStage2Units(body, roster, conventionsFor('en')!);

const nonSpace = (text: string) => text.replace(/\s/g, '').length;

const sentence = (characterId: string, text: string, extra: Partial<SentenceOutput> = {}) => ({
  id: 1,
  chapterId: 1,
  characterId,
  text,
  ...extra,
});

describe('cutTagsWithMap', () => {
  it('cuts the tags and maps each kept character to its raw offset', () => {
    const raw = 'Go [excited] now.';
    const { text, kept } = cutTagsWithMap(raw);
    expect(text).toBe('Go now.');
    expect(kept).toHaveLength(text.length);
    expect(kept.map((at) => raw[at]).join('')).toBe(text);
    expect(kept[3]).toBe(raw.indexOf('now'));
  });
});

describe('compareSpeakerMaps', () => {
  it('agrees with itself on every Coalfall character', () => {
    const result = compareSpeakerMaps(body, full, full);
    expect(result.comparedChars).toBeGreaterThan(0);
    expect(result.agreeingChars).toBe(result.comparedChars);
    expect(result.emotionAgreeingChars).toBe(result.comparedChars);
    expect(result.unlocatedChars).toEqual({ a: 0, b: 0 });
  });

  it("loses exactly one sentence's non-whitespace characters when its speaker changes", () => {
    const changed = full.map((s, i) => (i === 5 ? { ...s, characterId: 'someone-else' } : s));
    const base = compareSpeakerMaps(body, full, full);
    const result = compareSpeakerMaps(body, full, changed);
    expect(result.comparedChars).toBe(base.comparedChars);
    expect(base.agreeingChars - result.agreeingChars).toBe(nonSpace(full[5].text));
    expect(result.emotionAgreeingChars).toBe(base.emotionAgreeingChars);
  });

  it('counts an emotion difference apart from the speaker', () => {
    const text = 'One two. Three.';
    const a = [sentence('x', 'One two.'), sentence('x', 'Three.')];
    const b = [sentence('x', 'One two.', { emotion: 'angry' }), sentence('x', 'Three.')];
    expect(compareSpeakerMaps(text, a, b)).toEqual({
      comparedChars: 13,
      agreeingChars: 13,
      emotionAgreeingChars: 6,
      unlocatedChars: { a: 0, b: 0 },
    });
  });

  it('treats speaker ids differing only in case, width or padding as one', () => {
    const result = compareSpeakerMaps(
      'Go.',
      [sentence('Wren', 'Go.')],
      [sentence(' ＷＲＥＮ ', 'Go.')],
    );
    expect(result.agreeingChars).toBe(3);
  });

  it('reports what one side could not place, and leaves it out of the comparison', () => {
    const text = 'One two. Three.';
    const a = [sentence('x', 'One two.'), sentence('x', 'Three.')];
    const b = [sentence('x', 'One two.'), sentence('x', 'Never said.')];
    expect(compareSpeakerMaps(text, a, b)).toMatchObject({
      comparedChars: 7,
      agreeingChars: 7,
      unlocatedChars: { a: 0, b: 6 },
    });
  });

  it('places a sentence across a parser tag, whether or not its text keeps the tag', () => {
    const text = 'Run [excited] you fools.';
    const result = compareSpeakerMaps(
      text,
      [sentence('x', 'Run you fools.')],
      [sentence('x', 'Run [excited] you fools.')],
    );
    expect(result).toMatchObject({ comparedChars: 12, unlocatedChars: { a: 0, b: 0 } });
  });
});

describe('mapFullSpeakersOntoUnits', () => {
  it('maps a speaker onto every Coalfall unit, the tagged one included', () => {
    expect(units.some((u) => body.slice(u.start, u.end).includes('[excited]'))).toBe(true);
    const { speakers } = mapFullSpeakersOntoUnits(body, units, full);
    expect(speakers).toHaveLength(units.length);
    expect(speakers).not.toContain(undefined);
  });

  it('gives units cut from the full fixture the same speaker per character', () => {
    const { speakers } = mapFullSpeakersOntoUnits(body, units, full);
    const rebuilt = units.map((u, i) =>
      sentence(speakers[i]!, cutTags(body.slice(u.start, u.end))),
    );
    const result = compareSpeakerMaps(body, rebuilt, full);
    expect(result.comparedChars).toBeGreaterThan(0);
    expect(result.agreeingChars).toBe(result.comparedChars);
  });

  const unit = (id: number, start: number, end: number) => ({
    id,
    start,
    end,
    paragraph: 0,
    kind: 'narration' as const,
  });

  it('takes the speaker covering most of a unit, and counts the unit as mixed', () => {
    const text = 'Go. Stay right here.';
    const result = mapFullSpeakersOntoUnits(
      text,
      [unit(1, 0, text.length)],
      [sentence('a', 'Go.'), sentence('b', 'Stay right here.')],
    );
    expect(result).toEqual({ speakers: ['b'], mixedUnits: 1 });
  });

  it('is not mixed when one speaker holds both sentences, and leaves an unplaced unit open', () => {
    const text = 'Go. Stay. Hm.';
    const result = mapFullSpeakersOntoUnits(
      text,
      [unit(1, 0, 9), unit(2, 10, 13)],
      [sentence('a', 'Go.'), sentence('A', 'Stay.')],
    );
    expect(result).toEqual({ speakers: ['A', undefined], mixedUnits: 0 });
  });
});
