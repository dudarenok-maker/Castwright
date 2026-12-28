import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  stage1Schema,
  stage2Schema,
  stage2UnitsSchema,
  type SentenceOutput,
  type Stage2UnitsOutput,
} from '../handoff/schemas.js';
import { parseText } from '../parsers/text.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { conventionsFor } from './dialogue-structure/lang/index.js';
import { cutTags, cutTagsWithMap, WORD_TOKEN_RE } from './stage2-compact.js';
import {
  buildStage2Units,
  classifyEchoes,
  compareSpeakerMaps,
  compareUnitsWithFull,
  mapFullSpeakersOntoUnits,
  rehydrateUnitsStage2,
  shadowRecordSchema,
  type ShadowRecord,
  type Stage2Unit,
} from './stage2-units.js';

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

/* ── compareUnitsWithFull and the ShadowRecord (plan task 11, step 15) ── */

type Entry = Stage2UnitsOutput['u'][number];
type Echo = 'own' | 'neighbour' | 'stray';

const echoOf = (text: string, unit: Stage2Unit): string =>
  cutTags(text.slice(unit.start, unit.end)).match(WORD_TOKEN_RE)![0];

/* A reply whose entry k names `who(k)` and echoes unit k's own first word. */
const replyOf = (text: string, us: Stage2Unit[], who: (i: number) => string): Stage2UnitsOutput =>
  stage2UnitsSchema.parse({
    u: us.map((unit, i): Entry => [i + 1, echoOf(text, unit), who(i)]),
  });

const accept = (text: string, us: Stage2Unit[], reply: Stage2UnitsOutput) => {
  /* Every id the reply names is on the roster: U2 is not under test here. */
  const roster = reply.u.map(([, , who]) => ({ id: who, name: who }));
  const result = rehydrateUnitsStage2(text, 1, us, reply, roster);
  if (!result.ok) throw new Error(`rejected ${result.reason}: ${result.detail}`);
  return result;
};

const ownEchoes = (n: number): Echo[] => Array.from({ length: n }, () => 'own' as const);

describe('compareUnitsWithFull on Coalfall', () => {
  /* The fixture's last full sentence carries the closing `---` scene break,
     which no unit covers (buildStage2Units), so both are cut: the body at the
     last unit's end, the break off that sentence. */
  const cutBody = body.slice(0, units.at(-1)!.end);
  const cutFull = full.map((s) => ({ ...s, text: s.text.replace(/\s*---$/, '') }));
  const { speakers } = mapFullSpeakersOntoUnits(cutBody, units, cutFull);
  const speakerOf = (i: number) => speakers[i]!;
  const unitChars = (i: number) => nonSpace(cutTags(cutBody.slice(units[i].start, units[i].end)));
  const compare = (
    who: (i: number) => string,
    fullA: SentenceOutput[] | null = cutFull,
    fullB: SentenceOutput[] | null = cutFull,
  ) => {
    const reply = replyOf(cutBody, units, who);
    const rebuilt = accept(cutBody, units, reply);
    return compareUnitsWithFull(
      cutBody,
      units,
      rebuilt,
      reply.u,
      classifyEchoes(
        cutBody,
        units,
        reply.u.map(([, w]) => w),
      ),
      fullA,
      fullB,
    );
  };

  it('agrees on every character with the reply mapped from the full fixture', () => {
    const result = compare(speakerOf);
    expect(result.unitsVsFullA!.comparedChars).toBeGreaterThan(0);
    expect(result.unitsVsFullA!.agreeingChars).toBe(result.unitsVsFullA!.comparedChars);
    expect(result.unitsVsFullA!.unlocatedChars).toEqual({ a: 0, b: 0 });
    expect(result.shRun!.shifted).toBe(false);
    expect(result.mixedUnits).toBe(0);
    expect(result.splits).toBe(0);
  });

  it("loses exactly one unit's non-whitespace characters when its speaker changes", () => {
    const at = 5;
    const base = compare(speakerOf).unitsVsFullA!;
    const result = compare((i) => (i === at ? 'someone-else' : speakerOf(i))).unitsVsFullA!;
    expect(result.comparedChars).toBe(base.comparedChars);
    expect(base.agreeingChars - result.agreeingChars).toBe(unitChars(at));
  });

  /* A window of 10 units, and the one before it, that no tag names, in which
     the speaker changes at least 3 times (a unit that repeats its
     predecessor's speaker reads the same shifted or not). */
  const window = (() => {
    for (let s = 1; s + 10 <= units.length; s++) {
      const span = Array.from({ length: 11 }, (_, k) => s - 1 + k);
      const changes = span.slice(1).filter((k) => speakers[k] !== speakers[k - 1]).length;
      if (changes >= 5 && span.every((k) => !units[k].evidence)) return s;
    }
    return -1;
  })();

  it('finds a 10-unit +1 shift that no tag evidence sees', () => {
    expect(window).toBeGreaterThan(0);
    const who = (i: number) => (i >= window && i < window + 10 ? speakerOf(i - 1) : speakerOf(i));
    const reply = replyOf(cutBody, units, who);
    expect(units.slice(window, window + 10).some((u) => u.evidence)).toBe(false);
    const result = compareUnitsWithFull(cutBody, units, null, reply.u, null, cutFull, cutFull);
    expect(result.shRun).toMatchObject({ shifted: true, offset: 1 });
    expect(result.shRun!.atUnit).toBeGreaterThanOrEqual(window);
    expect(result.shRun!.atUnit).toBeLessThanOrEqual(window + 10);
    expect(result.shRunClasses).toBeNull();
  });

  it('does not call 2 isolated wrong speakers a shift', () => {
    const wrong = new Set([3, 40]);
    const result = compare((i) => (wrong.has(i) ? 'someone-else' : speakerOf(i)));
    expect(result.shRun!.shifted).toBe(false);
    expect(result.shRunClasses).toEqual([]);
  });

  it('counts a tag-stamped emotion the reply left out, and agrees with a full reply that gave it', () => {
    const tagged = units.findIndex((u) => cutBody.slice(u.start, u.end).includes('[excited]'));
    expect(tagged).toBeGreaterThanOrEqual(0);
    const reply = replyOf(cutBody, units, speakerOf);
    const rebuilt = accept(cutBody, units, reply);
    expect(rebuilt.sentences[tagged].emotion).toBe('excited');
    const fullA = cutFull.map((s) =>
      cutTags(s.text) === rebuilt.sentences[tagged].text
        ? { ...s, emotion: 'excited' as const }
        : s,
    );
    const result = compareUnitsWithFull(cutBody, units, rebuilt, reply.u, null, fullA, fullA);
    expect(result.serverStampedEmotions).toBe(1);
    expect(result.unitsVsFullA!.emotionAgreeingChars).toBe(result.unitsVsFullA!.comparedChars);
  });

  it('measures the control: fullB equal to fullA agrees everywhere and shows no shift', () => {
    const result = compare(speakerOf);
    expect(result.fullBVsFullA!.agreeingChars).toBe(result.fullBVsFullA!.comparedChars);
    expect(result.controlShRun!.shifted).toBe(false);
  });

  it("loses a sentence's characters when fullB changes that speaker", () => {
    const changed = cutFull.map((s, i) => (i === 5 ? { ...s, characterId: 'someone-else' } : s));
    const base = compare(speakerOf).fullBVsFullA!;
    const result = compare(speakerOf, cutFull, changed).fullBVsFullA!;
    expect(result.comparedChars).toBe(base.comparedChars);
    expect(base.agreeingChars - result.agreeingChars).toBe(nonSpace(cutTags(cutFull[5].text)));
  });

  it('leaves out what each missing call cannot give', () => {
    const reply = replyOf(cutBody, units, speakerOf);
    expect(compareUnitsWithFull(cutBody, units, null, reply.u, null, null, cutFull)).toMatchObject({
      unitsVsFullA: null,
      fullBVsFullA: null,
      shRun: null,
      controlShRun: null,
      mixedUnits: null,
    });
    expect(compareUnitsWithFull(cutBody, units, null, null, null, cutFull, null)).toMatchObject({
      shRun: null,
      controlShRun: null,
      fullBVsFullA: null,
      splits: null,
      serverStampedEmotions: null,
    });
  });
});

describe('compareUnitsWithFull synthetic runs', () => {
  const text = Array.from({ length: 30 }, (_, i) => `Word${i}.`).join(' ');
  const us: Stage2Unit[] = Array.from({ length: 30 }, (_, i) => {
    const start = text.indexOf(`Word${i}.`);
    return {
      id: i + 1,
      start,
      end: start + `Word${i}.`.length,
      paragraph: 0,
      kind: i === 21 ? 'narration' : 'speech',
    };
  });
  const names = ['a', 'b', 'c'];
  const want = (i: number) => names[i % 3];
  const fullA = us.map((u, i) => sentence(want(i), text.slice(u.start, u.end)));
  const rebuilt = { sentences: fullA, splits: 0, serverStampedEmotions: 0 };
  /* Entries 2..12 hold the previous unit's answer (a 10-unit run), 20..23 too. */
  const shifted = (i: number) =>
    (i >= 2 && i <= 12) || (i >= 20 && i <= 23) ? want(i - 1) : want(i);
  const reply = replyOf(text, us, shifted);

  it('classes a long speech-only run apart from a later short shift run', () => {
    const result = compareUnitsWithFull(text, us, rebuilt, reply.u, ownEchoes(30), fullA, fullA);
    expect(result.shRun!.runs.map((r) => r.units.length)).toEqual([10, 3]);
    expect(result.shRunClasses).toEqual(['speech-only', 'shift']);
  });

  it('calls a run with a neighbour echo a shift', () => {
    const echoes = ownEchoes(30);
    echoes[5] = 'neighbour';
    const result = compareUnitsWithFull(text, us, rebuilt, reply.u, echoes, fullA, fullA);
    expect(result.shRunClasses).toEqual(['shift', 'shift']);
  });

  it('gives no classes for a reply that was not accepted', () => {
    const result = compareUnitsWithFull(text, us, null, reply.u, null, fullA, fullA);
    expect(result.shRun!.runs).toHaveLength(2);
    expect(result.shRunClasses).toBeNull();
  });

  it('counts a unit the full reply gives to two speakers once', () => {
    const one = 'Go. Stay right here.';
    const unit: Stage2Unit = { id: 1, start: 0, end: one.length, paragraph: 0, kind: 'speech' };
    const result = compareUnitsWithFull(
      one,
      [unit],
      null,
      stage2UnitsSchema.parse({ u: [[1, 'Go', 'a']] }).u,
      null,
      [sentence('a', 'Go.'), sentence('b', 'Stay right here.')],
      null,
    );
    expect(result.mixedUnits).toBe(1);
  });

  it('locates a full sentence that keeps its tag', () => {
    const tagged = 'Run [excited] you fools. Then stop.';
    const result = compareUnitsWithFull(
      tagged,
      [
        { id: 1, start: 0, end: 24, paragraph: 0, kind: 'speech' },
        { id: 2, start: 25, end: tagged.length, paragraph: 0, kind: 'narration' },
      ],
      {
        sentences: [sentence('x', 'Run you fools.'), sentence('y', 'Then stop.')],
        splits: 0,
        serverStampedEmotions: 1,
      },
      null,
      null,
      [sentence('x', 'Run [excited] you fools.'), sentence('y', 'Then stop.')],
      null,
    );
    expect(result.unitsVsFullA).toMatchObject({
      unlocatedChars: { a: 0, b: 0 },
      agreeingChars: result.unitsVsFullA!.comparedChars,
    });
  });
});

describe('shadowRecordSchema', () => {
  const timing = { startedAt: '2026-12-12T00:00:00.000Z', endedAt: '2026-12-12T00:00:05.000Z' };
  const compared = {
    comparedChars: 100,
    agreeingChars: 98,
    emotionAgreeingChars: 90,
    unlocatedChars: { a: 0, b: 2 },
  };
  const run = { shifted: false, longest: 1, offset: 1 as const, atUnit: 4, runs: [] };
  const record = {
    unitCount: 30,
    verdict: 'accepted',
    detail: null,
    fullA: { ok: true, errorClass: null, sentenceCount: 31 },
    fullB: { ok: false, errorClass: 'AnalyzerTruncatedError', sentenceCount: null },
    runnerRetry: true,
    unitsVsFullA: compared,
    fullBVsFullA: null,
    evRun: run,
    echo: { own: 29, neighbour: 1, stray: 0 },
    shRun: run,
    shRunClasses: ['shift', 'speech-only'],
    controlShRun: null,
    splits: 1,
    serverStampedEmotions: 1,
    mixedUnits: 0,
    calls: {
      units: {
        ...timing,
        usage: [
          {
            usage: { inputTokens: 900, outputTokens: 120 },
            kind: 'ollama',
            model: 'qwen',
            reasoningLevel: 'off',
          },
          { usage: undefined, kind: 'ollama', model: 'qwen' },
        ],
      },
      fullA: { ...timing, usage: [] },
      fullB: { startedAt: null, endedAt: null, usage: [] },
    },
  };

  it('parses a record holding every field', () => {
    expect(shadowRecordSchema.parse(record)).toMatchObject({ unitCount: 30, verdict: 'accepted' });
    const typed: ShadowRecord = shadowRecordSchema.parse(record);
    expect(typed.calls.units.usage).toHaveLength(2);
  });

  it('rejects a record without unitCount', () => {
    const { unitCount: _omitted, ...rest } = record;
    expect(shadowRecordSchema.safeParse(rest).success).toBe(false);
  });
});

/* ── Bar 5, no lost speaker (plan 298 task 17) ── */
describe('compareUnitsWithFull lostSpeakers', () => {
  const text = Array.from({ length: 6 }, (_, i) => `Word${i}.`).join(' ');
  const us: Stage2Unit[] = Array.from({ length: 6 }, (_, i) => {
    const start = text.indexOf(`Word${i}.`);
    return { id: i + 1, start, end: start + `Word${i}.`.length, paragraph: 0, kind: 'speech' };
  });
  /* One sentence per unit, the speaker of unit i being ids[i]. */
  const spoken = (ids: string[]) => us.map((u, i) => sentence(ids[i], text.slice(u.start, u.end)));
  const lost = (a: string[], b: string[], units_: string[] | null) =>
    compareUnitsWithFull(
      text,
      us,
      units_ ? { sentences: spoken(units_), splits: 0, serverStampedEmotions: 0 } : null,
      null,
      null,
      spoken(a),
      spoken(b),
    ).lostSpeakers;
  const three = ['wren', 'wren', 'wren', 'x', 'y', 'z'];
  const none = ['oduvan', 'oduvan', 'marcus', 'x', 'y', 'z'];

  it('records an id both full replies give to three units and the units reply gives to none', () => {
    expect(lost(three, three, none)).toEqual([
      {
        id: 'wren',
        units: [1, 2, 3],
        given: { oduvan: 2, marcus: 1 },
        givenUnits: { oduvan: [1, 2], marcus: [3] },
      },
    ]);
  });

  it('does not record two units', () => {
    const two = ['wren', 'wren', 'q', 'x', 'y', 'z'];
    expect(lost(two, two, none)).toEqual([]);
  });

  it('does not record three units where fullA and fullB disagree on one', () => {
    const other = ['wren', 'wren', 'q', 'x', 'y', 'z'];
    expect(lost(three, other, none)).toEqual([]);
    expect(lost(other, three, none)).toEqual([]);
  });

  it('does not record an id the units reply keeps on exactly half of its units', () => {
    const four = ['wren', 'wren', 'wren', 'wren', 'y', 'z'];
    expect(lost(four, four, ['wren', 'wren', 'q', 'q', 'y', 'z'])).toEqual([]);
    expect(lost(four, four, ['wren', 'q', 'q', 'q', 'y', 'z'])).toEqual([
      {
        id: 'wren',
        units: [1, 2, 3, 4],
        given: { wren: 1, q: 3 },
        givenUnits: { wren: [1], q: [2, 3, 4] },
      },
    ]);
  });

  it('never records narrator', () => {
    const told = ['narrator', 'narrator', 'Narrator ', 'x', 'y', 'z'];
    expect(lost(told, told, none)).toEqual([]);
  });

  it('compares ids through normaliseSpeakerId', () => {
    const shouted = ['Wren', ' WREN', 'wren', 'x', 'y', 'z'];
    expect(lost(shouted, three, none)).toMatchObject([{ id: 'wren', units: [1, 2, 3] }]);
    expect(lost(three, three, shouted)).toEqual([]);
  });

  it('gives a split unit to the speaker of its larger part', () => {
    const long = 'Go, said Wren, and stay right where you are now.';
    const unit: Stage2Unit = { id: 1, start: 0, end: long.length, paragraph: 0, kind: 'speech' };
    const full = [sentence('wren', long)];
    const split = [sentence('q', 'Go,'), sentence('wren', long.slice(4))];
    const result = compareUnitsWithFull(
      long,
      [unit],
      { sentences: split, splits: 1, serverStampedEmotions: 0 },
      null,
      null,
      full,
      full,
    );
    expect(result.lostSpeakers).toEqual([]);
  });

  it('gives null for a rejected reply or a missing full call', () => {
    expect(lost(three, three, null)).toBeNull();
    const rebuilt = { sentences: spoken(none), splits: 0, serverStampedEmotions: 0 };
    for (const [a, b] of [
      [null, spoken(three)],
      [spoken(three), null],
    ] as const) {
      expect(compareUnitsWithFull(text, us, rebuilt, null, null, a, b).lostSpeakers).toBeNull();
    }
  });

  it('parses a record saved before lostSpeakers, and one that holds cases', () => {
    const timing = { startedAt: null, endedAt: null, usage: [] };
    const old = {
      unitCount: 1,
      verdict: 'accepted',
      detail: null,
      fullA: { ok: true, errorClass: null, sentenceCount: 1 },
      fullB: { ok: true, errorClass: null, sentenceCount: 1 },
      runnerRetry: false,
      unitsVsFullA: null,
      fullBVsFullA: null,
      evRun: null,
      echo: null,
      shRun: null,
      shRunClasses: null,
      controlShRun: null,
      splits: null,
      serverStampedEmotions: null,
      mixedUnits: null,
      calls: { units: timing, fullA: timing, fullB: timing },
    };
    expect(shadowRecordSchema.parse(old).lostSpeakers).toBeUndefined();
    const cases = [
      { id: 'wren', units: [1, 2, 3], given: { q: 3 }, givenUnits: { q: [1, 2, 3] } },
    ];
    expect(shadowRecordSchema.parse({ ...old, lostSpeakers: cases }).lostSpeakers).toEqual(cases);
  });
});

describe('compareUnitsWithFull speechDiffs', () => {
  const text = 'Word0. Word1. Word2.';
  const us: Stage2Unit[] = (['speech', 'narration', 'speech'] as const).map((kind, i) => {
    const start = text.indexOf(`Word${i}.`);
    return { id: i + 1, start, end: start + `Word${i}.`.length, paragraph: 0, kind };
  });
  const spoken = (ids: string[]) => us.map((u, i) => sentence(ids[i], text.slice(u.start, u.end)));
  const diffs = (units_: string[] | null, a: string[] | null) =>
    compareUnitsWithFull(
      text,
      us,
      units_ ? { sentences: spoken(units_), splits: 0, serverStampedEmotions: 0 } : null,
      null,
      null,
      a ? spoken(a) : null,
      null,
    ).speechDiffs;

  it('lists the speech units whose speaker differs from fullA, ids normalised', () => {
    expect(diffs(['wren', 'wren', 'Pell'], ['wren', 'pell', ' ODUVAN'])).toEqual([
      { unit: 3, units: 'pell', full: 'oduvan' },
    ]);
  });

  it('gives null for a rejected reply or no fullA', () => {
    expect(diffs(null, ['wren', 'wren', 'wren'])).toBeNull();
    expect(diffs(['wren', 'wren', 'wren'], null)).toBeNull();
  });
});
