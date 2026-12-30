/* #2366 (plan 298, "Seam, fallback, knob") — the stage-2 units seam in
   `attributeChapterStage2`, driven on parsed Coalfall Chapter One with a
   test-double analyzer. */

import { readFileSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import { stage1Schema, stage2Schema, type SentenceOutput, type Stage1Output } from '../handoff/schemas.js';
import { stage2HandoffKey, stage2UnitsHandoffKey, shadowRecordPath } from '../handoff/protocol.js';
import { readPrompt } from '../config/prompts.js';
import { configValue } from '../config/resolver.js';
import { AnalyzerInvalidOutputError, AnalyzerTruncatedError } from '../analyzer/errors.js';
import { RequestExceedsTpmError } from '../analyzer/rate-limit.js';
import { extractInlineEmotion } from '../handoff/emotion-from-tags.js';
import { cutTags, WORD_TOKEN_RE } from '../analyzer/stage2-compact.js';
import { buildStage2Units, renderUnitLines, shadowRecordSchema } from '../analyzer/stage2-units.js';
import { conventionsFor } from '../analyzer/dialogue-structure/lang/index.js';
import { dedupeRosterByName, EMPTY_DEDUP_CONSTRAINTS } from '../analyzer/roster-dedup.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { parsePdf } from '../parsers/pdf.js';
import { parseText } from '../parsers/text.js';
import { createStage2ShapeLatch } from '../analyzer/stage2-output-shape.js';
import { hasWrappedLines, joinWrappedLines } from '../analyzer/wrapped-lines.js';
import { captureChapterStages } from '../analyzer/attribution-eval/run-eval.js';
import { resolveCapacity } from '../analyzer/capacity.js';
import { OpenAIAnalyzer } from '../analyzer/openai.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';
import { wrapLines } from '../test-utils/wrap-lines.js';
import { attributeChapterStage2 } from './analysis.js';

/* The transport reads its retry backoffs at import; without this a re-sent 429 or 500
   waits seconds. */
vi.hoisted(() => {
  process.env.GEMINI_RETRY_BACKOFFS_MS = '10,10';
});

vi.mock('../config/prompts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/prompts.js')>();
  return {
    ...actual,
    readPrompt: vi.fn(async (id: string) => ({ id, text: 't', defaultText: 't', isForked: false })),
  };
});

vi.mock('../config/resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/resolver.js')>();
  return { ...actual, configValue: vi.fn(actual.configValue) };
});

const { configValue: realConfigValue } =
  await vi.importActual<typeof import('../config/resolver.js')>('../config/resolver.js');

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

const BODY = parseText(read('../__fixtures__/the-coalfall-commission.md'), {
  format: 'markdown',
  extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
}).chapters.find((c) => c.title.startsWith('Chapter One'))!.body;

const CHAPTER = { id: 1, title: 'Chapter One', body: BODY };

const STAGE1: Stage1Output = {
  characters: stage1Schema.shape.characters.parse(
    JSON.parse(read('../analyzer/__fixtures__/stage2-units/coalfall-ch1.roster.json')),
  ),
  chapters: [{ id: 1, title: 'Chapter One' }],
};

const FULL: SentenceOutput[] = stage2Schema.parse(
  JSON.parse(read('../analyzer/__fixtures__/stage2-compact/coalfall-ch1.full.json')),
).sentences;

/* #6494 — switches the second-opinion check off, for the pre-seam snapshots. */
const quotedCheck = vi.hoisted(() => ({ off: false }));
vi.mock('../analyzer/stage2-quoted-speech.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../analyzer/stage2-quoted-speech.js')>();
  return {
    ...real,
    isNarratedQuotesBreach: (share: Parameters<typeof real.isNarratedQuotesBreach>[0]) =>
      !quotedCheck.off && real.isNarratedQuotesBreach(share),
  };
});

/* #6494 — a double's reply must use the cast on spoken lines, or it gets a second opinion. */
const speakerOf = (line: string, spoken: string): string => (/[“"]/.test(line) ? spoken : 'narrator');

/** A full-text reply that covers any span: one sentence per paragraph, `spoken`
    speaking those with a quote mark and the narrator the rest. */
const paragraphSentences = (text: string, spoken = 'wren'): SentenceOutput[] =>
  text
    .split(/\n+/)
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
    .map((line, i) => ({
      id: i + 1,
      chapterId: 1,
      characterId: speakerOf(line, spoken),
      confidence: 0.9,
      text: line,
    }));

function baseDouble(runStage2Chapter: Analyzer['runStage2Chapter']): Analyzer {
  return {
    runStage1: () => Promise.reject(new Error('not used')),
    runStage1Chapter: () => Promise.reject(new Error('not used')),
    runStage2Chapter,
    runEmotionChapter: () => Promise.reject(new Error('not used')),
    runScriptReviewChapter: () => Promise.reject(new Error('not used')),
    runStage3Chapter: () => Promise.reject(new Error('not used')),
    runAttributionEscalation: () => Promise.resolve(null),
  };
}

type SeamOptions = Partial<Parameters<typeof attributeChapterStage2>[0]>;

function run(analyzer: Analyzer, chapter = CHAPTER, options: SeamOptions = {}) {
  return attributeChapterStage2({
    analyzer,
    manuscriptId: 'm1',
    title: 'The Coalfall Commission',
    stage1: STAGE1,
    chapter,
    stageCall: { language: 'en' } as StageCall,
    analyzerEngine: 'local',
    ...options,
  });
}

beforeEach(() => {
  vi.mocked(readPrompt).mockClear();
  vi.mocked(configValue).mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('attributeChapterStage2 — output shape `full` (invariant 2)', () => {
  /* `full` is not the default, so say so. */
  beforeEach(() => {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
    /* The snapshots hold an all-narrator reply, and predate the second opinion it
       now gets (#6494). */
    quotedCheck.off = true;
  });
  afterEach(() => {
    quotedCheck.off = false;
  });

  it('asks each section of that reply once more at the default settings', async () => {
    quotedCheck.off = false;
    vi.stubEnv('STAGE2_CHUNK_CHAR_BUDGET', '2500');
    const inputs: string[] = [];
    await run(
      baseDouble(async (_m, _c, _p, call) => {
        inputs.push(call.inputBody!);
        return { sentences: paragraphSentences(call.inputBody!, 'narrator') };
      }),
    );
    const sections = new Set(inputs).size;
    expect(sections).toBeGreaterThanOrEqual(2);
    expect(inputs).toHaveLength(2 * sections);
  });

  /* The snapshots were taken from the code before the units seam existed. */
  it.each([
    ['the whole chapter', undefined, FULL],
    ['a chunked chapter', '2500', undefined],
  ] as const)('keeps the prompt, handoff key and sentences of %s', async (_name, budget, reply) => {
    if (budget) vi.stubEnv('STAGE2_CHUNK_CHAR_BUDGET', budget);
    const calls: Array<{ prompt: string; handoffKey: string; inputBody: string | undefined }> = [];
    const result = await run(
      baseDouble(async (_manuscriptId, chapterId, prompt, call) => {
        calls.push({
          prompt,
          handoffKey: stage2HandoffKey(chapterId, call.stage2CallSeq),
          inputBody: call.inputBody,
        });
        return { sentences: structuredClone(reply ?? paragraphSentences(call.inputBody!, 'narrator')) };
      }),
    );
    expect(calls.length).toBeGreaterThanOrEqual(budget ? 2 : 1);
    expect(calls).toMatchSnapshot('calls');
    expect(result.sentences).toMatchSnapshot('sentences');
    expect(readPrompt).not.toHaveBeenCalled();
  });
});

/** The roster as the seam sees it: consolidated before stage 2. */
const ROSTER = dedupeRosterByName(STAGE1.characters, [], {
  language: 'en',
  constraints: EMPTY_DEDUP_CONSTRAINTS,
}).characters;

const UNITS = buildStage2Units(BODY, ROSTER, conventionsFor('en')!);

/** A units reply that passes U1 to U5: each line's first word; `spoken` speaks
    the lines with a quote mark. */
const goodReply = (inputBody: string, spoken = 'wren'): { u: Array<[number, string, string]> } => ({
  u: inputBody
    .split('\n')
    .filter(Boolean)
    .map((line) => [
      Number(/^(\d+): /.exec(line)![1]),
      cutTags(line.replace(/^\d+: /, '')).match(WORD_TOKEN_RE)?.[0] ?? '',
      speakerOf(line, spoken),
    ]),
});

type UnitsFn = NonNullable<Analyzer['runStage2ChapterUnits']>;

function unitsDouble(units: UnitsFn = async (_m, _c, _p, call) => goodReply(call.inputBody!)) {
  const full = vi.fn<Analyzer['runStage2Chapter']>(async (_m, _c, _p, call) => ({
    sentences: paragraphSentences(call.inputBody!),
  }));
  const numbered = vi.fn<UnitsFn>(units);
  const analyzer: Analyzer = { ...baseDouble(full), runStage2ChapterUnits: numbered };
  return { analyzer, full, units: numbered };
}

describe('attributeChapterStage2 — output shape `shadow`', () => {
  const unitsKey = stage2UnitsHandoffKey(1);
  const recordFile = shadowRecordPath('m1', unitsKey);
  const readRecord = async () => shadowRecordSchema.parse(JSON.parse(await readFile(recordFile, 'utf8')));
  let log: MockInstance<typeof console.log>;

  /* Every record any test here writes: the chunked ones (`-c1`, `-c2`) and a later run's
     `.rN` copy too, not only `recordFile`. They land in the real handoff outbox. */
  const clearRecords = async () => {
    const outbox = dirname(recordFile);
    for (const name of await readdir(outbox)) {
      if (/^m1-stagec2-ch\d+(-c\d+)?(\.r\d+)?\.shadow\.json$/.test(name)) {
        await rm(join(outbox, name), { force: true });
      }
    }
  };

  beforeEach(async () => {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'shadow');
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await clearRecords();
  });
  afterEach(clearRecords);

  /* fullA = the paragraph sentences; fullB = narrator for everything but the first. */
  function shadowDouble(
    opts: {
      units?: UnitsFn;
      fullA?: (call: StageCall) => Promise<{ sentences: SentenceOutput[] }>;
      fullB?: (call: StageCall) => Promise<{ sentences: SentenceOutput[] }>;
    } = {},
  ) {
    const full = vi.fn<Analyzer['runStage2Chapter']>(async (_m, _c, _p, call) =>
      call.stage2Control
        ? (opts.fullB ?? (async (c) => ({ sentences: paragraphSentences(c.inputBody!) })))(call)
        : (opts.fullA ?? (async (c) => ({ sentences: paragraphSentences(c.inputBody!) })))(call),
    );
    const numbered = vi.fn<UnitsFn>(opts.units ?? (async (_m, _c, _p, call) => goodReply(call.inputBody!)));
    return { analyzer: { ...baseDouble(full), runStage2ChapterUnits: numbered } as Analyzer, full, units: numbered };
  }

  it('returns fullA even when the units reply is valid and different and fullB differs', async () => {
    /* What the knob at `full` returns for the same fullA reply. */
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
    const expected = await run(shadowDouble().analyzer);
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'shadow');
    const double = shadowDouble({
      fullB: async () => ({
        sentences: paragraphSentences(BODY).map((s) => ({ ...s, characterId: 'someone-else' })),
      }),
      units: async (_m, _c, _p, call) => ({
        u: goodReply(call.inputBody!).u.map(([n, w]) => [n, w, 'wren'] as [number, string, string]),
      }),
    });
    const result = await run(double.analyzer);

    expect(result.sentences).toEqual(expected.sentences);
    expect(double.units).toHaveBeenCalledTimes(1);
    expect(double.full).toHaveBeenCalledTimes(2);
  });

  it('records an accepted reply that gives the dialogue to the narrator', async () => {
    const units: UnitsFn = async (_m, _c, _p, call) => goodReply(call.inputBody!, 'narrator');
    await run(shadowDouble({ units }).analyzer);
    expect(await readRecord()).toMatchObject({ verdict: 'accepted', narratedDialogue: true });
  });

  it('records a reply missing one number as unit-numbers, with no shift figures', async () => {
    const double = shadowDouble({
      units: async (_m, _c, _p, call) => ({ u: goodReply(call.inputBody!).u.slice(0, -1) }),
    });
    await run(double.analyzer);
    const record = await readRecord();

    expect(record.verdict).toBe('unit-numbers');
    expect(record.shRun).toBeNull();
    expect(record.evRun).toBeNull();
    expect(record.echo).toBeNull();
  });

  it('records how many units named an id outside the roster, accepted or not', async () => {
    let strangers = 1;
    const double = shadowDouble({
      units: async (_m, _c, _p, call) => ({
        u: goodReply(call.inputBody!).u.map(
          ([n, w], i) => [n, w, i < strangers ? 'stranger' : 'narrator'] as [number, string, string],
        ),
      }),
    });
    await run(double.analyzer);
    expect(await readRecord()).toMatchObject({ verdict: 'accepted', unknownSpeakers: 1 });

    await clearRecords();
    strangers = UNITS.length;
    await run(double.analyzer);
    expect(await readRecord()).toMatchObject({
      verdict: 'unknown-speaker',
      unknownSpeakers: UNITS.length,
    });
  });

  it('records a character both full replies hear and the units reply drops', async () => {
    const asWren = async (c: StageCall) => ({
      sentences: paragraphSentences(c.inputBody!).map((s) => ({ ...s, characterId: 'wren' })),
    });
    const units: UnitsFn = async (_m, _c, _p, call) => goodReply(call.inputBody!, 'narrator');
    await run(shadowDouble({ units, fullA: asWren, fullB: asWren }).analyzer);
    const { lostSpeakers } = await readRecord();

    expect(lostSpeakers).toHaveLength(1);
    expect(lostSpeakers![0].id).toBe('wren');
    expect(lostSpeakers![0].units.length).toBeGreaterThanOrEqual(3);
    expect(lostSpeakers![0].given).toEqual({ narrator: lostSpeakers![0].units.length });
  });

  /* #6489 — a shortened id is the same person on every side of the comparison. */
  it('resolves shortened ids in the full replies for the comparison only', async () => {
    const hale = { ...STAGE1.characters[0], id: 'mrs-adeline-hale', name: 'Mrs. Adeline Hale', aliases: [] };
    const asShort = async (c: StageCall) => ({
      sentences: paragraphSentences(c.inputBody!).map((s) => ({ ...s, characterId: 'adeline' })),
    });
    const double = shadowDouble({
      fullA: asShort,
      fullB: asShort,
      units: async (_m, _c, _p, call) => ({
        u: goodReply(call.inputBody!).u.map(([n, w]) => [n, w, 'adeline'] as [number, string, string]),
      }),
    });
    const result = await run(double.analyzer, CHAPTER, {
      stage1: { ...STAGE1, characters: [...STAGE1.characters, hale] },
    });
    const record = await readRecord();

    expect(record.verdict).toBe('accepted');
    for (const side of [record.unitsVsFullA!, record.fullBVsFullA!]) {
      expect(side.agreeingChars).toBe(side.comparedChars);
    }
    expect(record.lostSpeakers).toEqual([]);
    const stored = result.sentences.map((s) => s.characterId);
    expect(stored).toContain('adeline');
    expect(stored).not.toContain(hale.id);
  });

  it('compares a reply sent out of order by its numbers, not its array order', async () => {
    const speaker = (i: number) => ['a', 'b', 'c'][i % 3];
    /* The three made-up speakers go on the roster, so U2 accepts them. */
    const extras = ['Anzo', 'Borrin', 'Cadwy'].map((name, i) => ({
      ...STAGE1.characters[0],
      id: speaker(i),
      name,
      aliases: [],
    }));
    const double = shadowDouble({
      units: async (_m, _c, _p, call) => {
        const u = goodReply(call.inputBody!).u.map(
          ([n, w], i) => [n, w, speaker(i)] as [number, string, string],
        );
        /* Read by position, every entry would hold the next unit's speaker. */
        return { u: [...u.slice(1), u[0]] };
      },
      fullA: async () => ({
        sentences: UNITS.map((u, i) => ({
          id: i + 1,
          chapterId: 1,
          characterId: speaker(i),
          text: cutTags(BODY.slice(u.start, u.end)),
        })),
      }),
    });
    await run(double.analyzer, CHAPTER, {
      stage1: { ...STAGE1, characters: [...STAGE1.characters, ...extras] },
    });
    const record = await readRecord();

    expect(record.verdict).toBe('accepted');
    expect(record.shRun).toEqual({ shifted: false, longest: 0, offset: null, atUnit: null, runs: [] });
  });

  it('calls under the units key, today\'s key and the control flag, with identical full prompts', async () => {
    vi.stubEnv('STAGE2_CHUNK_CHAR_BUDGET', '2500');
    const double = shadowDouble();
    await run(double.analyzer);

    const [a, b] = [
      double.full.mock.calls.filter(([, , , call]) => !call.stage2Control),
      double.full.mock.calls.filter(([, , , call]) => call.stage2Control),
    ];
    expect(a.length).toBeGreaterThanOrEqual(2);
    expect(b.map(([, , , call]) => call.stage2CallSeq)).toEqual(a.map(([, , , call]) => call.stage2CallSeq));
    expect(a.map(([, , prompt]) => prompt)).toEqual(b.map(([, , prompt]) => prompt));
    expect(a.every(([, , , call]) => !('stage2Control' in call))).toBe(true);
    expect(double.units.mock.calls.map(([, , , call]) => call.stage2CallSeq)).toEqual(
      a.map(([, , , call]) => call.stage2CallSeq),
    );
    for (const [, , , call] of double.units.mock.calls) expect(call).not.toHaveProperty('stage2Control');
    for (const [, chapterId] of [...double.units.mock.calls, ...a, ...b]) expect(chapterId).toBe(1);
  });

  it('forwards chunks to the job from fullA only', async () => {
    const onChunk = vi.fn();
    const emit = (call: StageCall) =>
      call.onChunk?.({ receivedBytes: 1, receivedText: 'x', sinceLastChunkMs: 0, elapsedMs: 0 });
    const double = shadowDouble({
      units: async (_m, _c, _p, call) => {
        emit(call);
        return goodReply(call.inputBody!);
      },
      fullA: async (call) => {
        emit(call);
        return { sentences: paragraphSentences(call.inputBody!) };
      },
      fullB: async (call) => {
        emit(call);
        return { sentences: paragraphSentences(call.inputBody!) };
      },
    });
    await run(double.analyzer, CHAPTER, { stageCall: { language: 'en', onChunk } as StageCall });

    expect(onChunk).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the units call', 'units' as const],
    ['fullB', 'fullB' as const],
  ])('records an error thrown by %s and never fails the chapter', async (_name, which) => {
    const boom = () => Promise.reject(new AnalyzerTruncatedError('ollama', 'length', 100));
    const double = shadowDouble(
      which === 'units' ? { units: boom as UnitsFn } : { fullB: boom },
    );
    const result = await run(double.analyzer);

    expect(result.sentences.length).toBeGreaterThan(0);
    expect(double.full).toHaveBeenCalledTimes(2);
    const record = await readRecord();
    if (which === 'units') {
      expect(record.verdict).toBe('AnalyzerTruncatedError');
      expect(record.unitsVsFullA).toBeNull();
    } else {
      expect(record.fullB).toMatchObject({ ok: false, errorClass: 'AnalyzerTruncatedError' });
      expect(record.fullBVsFullA).toBeNull();
    }
  });

  it('writes the record in a finally: fullA throws, the record says so and the error propagates', async () => {
    const boom = new Error('boom');
    const double = shadowDouble({ fullA: () => Promise.reject(boom) });

    await expect(run(double.analyzer)).rejects.toBe(boom);
    const record = await readRecord();
    expect(record.fullA).toMatchObject({ ok: false, errorClass: 'Error' });
    expect(record.verdict).toBe('accepted');
  });

  it('writes one record holding every field, and one summary line', async () => {
    const usage = { usage: { inputTokens: 5 }, kind: 'ollama' as const, model: 'm' };
    const double = shadowDouble({
      units: async (_m, _c, _p, call) => {
        call.onUsage?.(usage);
        call.onUsage?.(usage);
        return goodReply(call.inputBody!);
      },
      fullA: async (call) => {
        call.onUsage?.(usage);
        return { sentences: paragraphSentences(call.inputBody!) };
      },
    });
    await run(double.analyzer);
    const record = await readRecord();

    expect(record.unitCount).toBe(UNITS.length);
    expect(record.verdict).toBe('accepted');
    expect(record.runnerRetry).toBe(true);
    expect(record.fullA).toMatchObject({ ok: true, errorClass: null });
    expect(record.fullB).toMatchObject({ ok: true, errorClass: null });
    expect(record.unitsVsFullA).not.toBeNull();
    expect(record.fullBVsFullA!.agreeingChars).toBe(record.fullBVsFullA!.comparedChars);
    expect(record.evRun).not.toBeNull();
    expect(record.echo).toMatchObject({ own: UNITS.length });
    expect(record.shRun).not.toBeNull();
    expect(record.shRunClasses).not.toBeNull();
    expect(record.controlShRun).toMatchObject({ shifted: false });
    expect(record.splits).toBe(0);
    expect(record.mixedUnits).not.toBeNull();
    expect(record.calls.units.usage).toEqual([usage, usage]);
    expect(record.calls.fullA.usage).toEqual([usage]);
    expect(record.calls.fullB.usage).toEqual([]);
    for (const call of Object.values(record.calls)) {
      expect(Date.parse(call.startedAt!)).not.toBeNaN();
      expect(Date.parse(call.endedAt!)).not.toBeNaN();
    }
    const lines = log.mock.calls.map((args) => String(args[0])).filter((l) => l.includes(' shadow verdict='));
    expect(lines).toHaveLength(1);
  });

  it('never overwrites an earlier run\'s record for the same chapter; the next one gets a numbered name', async () => {
    const second = recordFile.replace(/\.shadow\.json$/, '.r2.shadow.json');
    await rm(second, { force: true });
    try {
      await run(shadowDouble().analyzer);
      await writeFile(recordFile, 'first run, kept');
      await run(shadowDouble().analyzer);

      expect(await readFile(recordFile, 'utf8')).toBe('first run, kept');
      shadowRecordSchema.parse(JSON.parse(await readFile(second, 'utf8')));
    } finally {
      await rm(second, { force: true });
    }
  });

  it('makes no units call and writes no record for `ru` on Gemini', async () => {
    const double = shadowDouble();
    await run(double.analyzer, CHAPTER, { analyzerEngine: 'gemini', stageCall: { language: 'ru' } as StageCall });

    expect(double.units).not.toHaveBeenCalled();
    expect(double.full).toHaveBeenCalledTimes(1);
    await expect(readFile(recordFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('attributeChapterStage2 — output shape `compact`', () => {
  let log: MockInstance<typeof console.log>;
  const logLines = (part: string) =>
    log.mock.calls.map((args) => String(args[0])).filter((line) => line.includes(part));
  const fallbackLines = () => logLines('fallback reason=');
  const skipLines = () => logLines('[analysis:stage2-units] skipped:');

  beforeEach(() => {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('returns sentences cut from the body, with no full-text call', async () => {
    const double = unitsDouble();
    const result = await run(double.analyzer);

    expect(result.sentences.map((s) => s.text)).toEqual(
      UNITS.map((u) => extractInlineEmotion(cutTags(BODY.slice(u.start, u.end))).text),
    );
    expect(double.units).toHaveBeenCalledTimes(1);
    expect(double.full).not.toHaveBeenCalled();
    expect(fallbackLines()).toEqual([]);
  });

  it('accepts a reply full of shortened names, with no fallback (#6489)', async () => {
    const short = (i: number) => (i % 2 ? 'hollis' : 'sparrow');
    const double = unitsDouble(async (_m, _c, _p, call) => ({
      u: goodReply(call.inputBody!).u.map(([n, w], i) => [n, w, short(i)]),
    }));
    const result = await run(double.analyzer);

    /* The structure engine may move a tagged line to the tag's own speaker afterwards. */
    const spoke = new Set(result.sentences.map((s) => s.characterId));
    expect([...spoke]).toEqual(expect.arrayContaining(['pell', 'wren']));
    expect([...spoke].filter((id) => !STAGE1.characters.some((c) => c.id === id))).toEqual(
      spoke.has('narrator') ? ['narrator'] : [],
    );
    expect(double.full).not.toHaveBeenCalled();
    expect(fallbackLines()).toEqual([]);
  });

  it('accepts an echo that is the mark a line opens with, with no full-text call (#6490)', async () => {
    const double = unitsDouble(async (_m, _c, _p, call) => {
      const lines = call.inputBody!.split('\n').filter(Boolean);
      return {
        u: goodReply(call.inputBody!).u.map(([n, w, who], i) => [
          n,
          /^\d+: (\p{P})/u.exec(lines[i])?.[1] ?? w,
          who,
        ]),
      };
    });
    await run(double.analyzer);

    expect(double.full).not.toHaveBeenCalled();
    expect(fallbackLines()).toEqual([]);
  });

  it('ignores a split at a line’s own start, with no full-text call (#6490)', async () => {
    const double = unitsDouble(async (_m, _c, _p, call) => ({
      u: goodReply(call.inputBody!).u.map(([n, w, who]) => [
        n,
        w,
        who,
        ...(n === 1 ? [{ split: { start: w, who: 'wren' } }] : []),
      ]) as Array<[number, string, string]>,
    }));
    const result = await run(double.analyzer);

    expect(result.sentences).toHaveLength(UNITS.length);
    expect(double.full).not.toHaveBeenCalled();
    expect(fallbackLines()).toEqual([]);
  });

  it('keeps a split found nowhere for review, with no full-text call (#6490)', async () => {
    const double = unitsDouble(async (_m, _c, _p, call) => ({
      u: goodReply(call.inputBody!).u.map(([n, w]) => [
        n,
        w,
        'wren',
        ...(n === 2 ? [{ split: { start: 'no such words here', who: 'pell' } }] : []),
      ]) as Array<[number, string, string]>,
    }));
    const result = await run(double.analyzer);

    const text = extractInlineEmotion(cutTags(BODY.slice(UNITS[1].start, UNITS[1].end))).text;
    const marked = result.sentences.find((s) => s.text === text)!;
    expect(marked.confidence).toBeLessThan(0.75);
    expect(marked).not.toHaveProperty('review');
    expect(double.full).not.toHaveBeenCalled();
    expect(fallbackLines()).toEqual([]);
  });

  it('sends the numbered lines as the prompt body and as `inputBody`', async () => {
    const double = unitsDouble();
    await run(double.analyzer);

    const [, , prompt, call] = double.units.mock.calls[0];
    expect(call.inputBody).toBe(renderUnitLines(BODY, UNITS));
    expect(prompt).toContain(renderUnitLines(BODY, UNITS));
    expect(call).not.toHaveProperty('stage2CallSeq');
  });

  /* The full-text call a fallback must make: the one the knob at `full` makes. */
  async function fullTextRun() {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
    const double = unitsDouble();
    const result = await run(double.analyzer);
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
    return { call: double.full.mock.calls[0], sentences: result.sentences };
  }

  it.each([
    [
      'a reply missing its last entry',
      'unit-numbers',
      (async (_m, _c, _p, call) => ({ u: goodReply(call.inputBody!).u.slice(0, -1) })) as UnitsFn,
    ],
    [
      'a reply naming several ids outside the roster',
      'unknown-speaker',
      (async (_m, _c, _p, call) => ({
        u: goodReply(call.inputBody!).u.map(([n, w]) => [n, w, 'stranger']),
      })) as UnitsFn,
    ],
    [
      'AnalyzerInvalidOutputError',
      'invalid-output',
      (async () => {
        throw new AnalyzerInvalidOutputError('ollama', 'm', 'c2-ch1', 'bad shape', 'schema');
      }) as UnitsFn,
    ],
    /* #6294 — the units prompt carries the text twice, so a tokens-per-minute limit the
       full-text prompt fits can refuse it. */
    [
      'a units prompt over the tokens-per-minute limit',
      'over-tpm',
      (async () => {
        throw new RequestExceedsTpmError('openai:e1/m', 8500, 8000);
      }) as UnitsFn,
    ],
    /* A local run that fell back to Gemini: its SDK error carries `status`, not `httpStatus`. */
    [
      'a Gemini 400 naming the input limit',
      'over-limit',
      (async () => {
        throw Object.assign(
          new Error('The input token count (9000) exceeds the maximum number of tokens allowed (8000).'),
          { status: 400 },
        );
      }) as UnitsFn,
    ],
  ])('falls back to one full-text call on %s', async (_name, reason, units) => {
    const expected = await fullTextRun();
    const double = unitsDouble(units);
    /* Full-text calls already made at each reset: [0] is "once, before it". */
    const fullCallsAtReset: number[] = [];
    const result = await run(double.analyzer, CHAPTER, {
      onStreamReset: () => fullCallsAtReset.push(double.full.mock.calls.length),
    });

    expect(fullCallsAtReset).toEqual([0]);
    expect(double.units).toHaveBeenCalledTimes(1);
    expect(double.full.mock.calls).toEqual([expected.call]);
    expect(result.sentences).toEqual(expected.sentences);
    expect(fallbackLines()).toEqual([`[analysis:stage2-units] ch=1 seq=0 fallback reason=${reason}`]);
  });

  /* #6294 — the real endpoint analyzer against a server that refuses the units prompt. */
  describe('when the endpoint refuses the units call', () => {
    const MANUSCRIPT = 'm_6294_endpoint';
    let server: Server;
    let posts: string[];

    /* `message` null sends an empty body; `all` refuses the full-text call too. A 200 sends
       `message` as the units reply itself. */
    async function endpointRefusingUnits(status: number, message: string | null, all = false) {
      posts = [];
      server = createServer((req, res) => {
        let raw = '';
        req.on('data', (d) => (raw += d));
        req.on('end', () => {
          /* The analyzer lists the models before its first chat request. */
          if (req.method === 'GET') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ object: 'list', data: [] }));
            return;
          }
          posts.push(raw);
          const units = raw.includes('split into the numbered lines');
          if (status !== 200 && (units || (all && raw.includes('# Stage 2 ')))) {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(message === null ? '' : JSON.stringify({ error: { message, code: status } }));
            return;
          }
          const content = units && status === 200 ? message : JSON.stringify({ sentences: paragraphSentences(BODY) });
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
          res.end('data: [DONE]\n\n');
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      const { port } = server.address() as AddressInfo;
      const endpoint = analyzerEndpointSchema.parse({
        id: 'lab',
        name: 'Lab',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        gpu: 'any',
        contextTokens: 32768,
      });
      return new OpenAIAnalyzer({ endpoint, apiKey: null, model: 'qwen3-30b' });
    }

    const runOn = (analyzer: Analyzer) =>
      run(analyzer, CHAPTER, { manuscriptId: MANUSCRIPT, analyzerEngine: 'openai' });

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      for (const sub of ['inbox', 'outbox']) {
        const dir = fileURLToPath(new URL(`../../handoff/${sub}`, import.meta.url));
        const names = await readdir(dir).catch(() => [] as string[]);
        await Promise.all(
          names.filter((n) => n.startsWith(MANUSCRIPT)).map((n) => rm(join(dir, n), { force: true })),
        );
      }
    });

    /* A 413 means "too large" by its status, so its text does not matter. */
    it.each([
      [
        'a 400 naming a size limit',
        400,
        "This model's maximum context length is 16384 tokens. However, you requested 8192 output tokens and your prompt contains at least 8998 input tokens.",
      ],
      [
        "a 413 with Groq's message",
        413,
        'Request too large for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Requested 8102, please reduce your message size and try again.',
      ],
      ['a 413 with an unknown message', 413, 'nope'],
      ['a 413 with an empty body', 413, null],
    ])('stores the full-text reply on %s', async (_name, status, message) => {
      const analyzer = await endpointRefusingUnits(status, message);
      const result = await runOn(analyzer);

      /* The units call and the full-text call. A later structure-engine escalation
         window is a different prompt. */
      expect(posts.filter((p) => p.includes('# Stage 2 '))).toHaveLength(2);
      expect(result.sentences.map((s) => s.text)).toEqual(
        paragraphSentences(BODY).map((s) => s.text),
      );
      expect(fallbackLines()).toEqual([
        '[analysis:stage2-units] ch=1 seq=0 fallback reason=over-limit',
      ]);
    });

    it.each([
      ['a 400 about something else', 400, "'response_format.type' must be 'json_schema' or 'text'"],
      ['a 404 whose text names a size limit', 404, 'exceeds the available context size'],
      ['a 500 whose text names a size limit', 500, 'exceeds the available context size'],
    ])('still throws on %s', async (_name, status, message) => {
      const analyzer = await endpointRefusingUnits(status, message);

      await expect(runOn(analyzer)).rejects.toMatchObject({ httpStatus: status });
      /* A 500 is re-sent by the transport; none of these is followed by a full-text call. */
      expect(posts).toHaveLength(status === 500 ? 3 : 1);
      expect(posts.every((p) => p.includes('split into the numbered lines'))).toBe(true);
      expect(fallbackLines()).toEqual([]);
    });

    const brokenReply = () =>
      JSON.stringify(goodReply(renderUnitLines(BODY, UNITS))).replace('],[2,', ',[2,');

    it('reads a reply with a missing bracket line by line, with no second request (#6490)', async () => {
      const analyzer = await endpointRefusingUnits(200, brokenReply());
      const warned = vi.spyOn(console, 'warn');
      const result = await runOn(analyzer);

      expect(warned.mock.calls.map(String).filter((m) => m.includes('required JSON cleanup'))).toEqual([]);
      expect(warned.mock.calls.map(String).filter((m) => m.includes('read line by line'))).toHaveLength(1);

      expect(posts.filter((p) => p.includes('# Stage 2 '))).toHaveLength(1);
      expect(result.sentences).toHaveLength(UNITS.length);
      expect(fallbackLines()).toEqual([]);
    });

    it('asks again, then in full text, when a broken reply misses a line (#6490)', async () => {
      const analyzer = await endpointRefusingUnits(200, brokenReply().replace(/,\[3,[^\]]*\]/, ''));
      await runOn(analyzer);

      expect(posts.filter((p) => p.includes('# Stage 2 '))).toHaveLength(3);
      expect(fallbackLines()).toEqual([
        '[analysis:stage2-units] ch=1 seq=0 fallback reason=invalid-output',
      ]);
    });

    /* The transport re-sends a 429 itself; its text does not make it a size refusal. */
    it('does not treat a 429 as over the limit', async () => {
      const analyzer = await endpointRefusingUnits(429, 'exceeds the available context size');

      await expect(runOn(analyzer)).rejects.toMatchObject({ httpStatus: 429 });
      expect(posts).toHaveLength(3);
      expect(posts.every((p) => p.includes('split into the numbered lines'))).toBe(true);
      expect(fallbackLines()).toEqual([]);
    });

    it('lets the full-text call report its own 413', async () => {
      const analyzer = await endpointRefusingUnits(413, 'nope', true);

      await expect(runOn(analyzer)).rejects.toMatchObject({ httpStatus: 413 });
      expect(posts).toHaveLength(2);
      expect(fallbackLines()).toEqual([
        '[analysis:stage2-units] ch=1 seq=0 fallback reason=over-limit',
      ]);
    });
  });

  it('runs the units call on the `units` override, whatever the knob and language list say', async () => {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
    const double = unitsDouble();
    await run(double.analyzer, CHAPTER, {
      outputShapeOverride: 'units',
      stageCall: { language: 'de' } as StageCall,
    });

    expect(double.units).toHaveBeenCalledTimes(1);
  });

  it('tells the fallback callback why a units reply was rejected', async () => {
    const onUnitsFallback = vi.fn();
    const double = unitsDouble(async (_m, _c, _p, call) => ({
      u: goodReply(call.inputBody!).u.slice(0, -1),
    }));
    await run(double.analyzer, CHAPTER, { onUnitsFallback });

    expect(onUnitsFallback.mock.calls).toEqual([['unit-numbers']]);
  });

  it('tells the fallback callback about a truncated units reply', async () => {
    const onUnitsFallback = vi.fn();
    let first = true;
    const double = unitsDouble(async (_m, _c, _p, call) => {
      if (first) {
        first = false;
        throw new AnalyzerTruncatedError('ollama', 'length', 100);
      }
      return goodReply(call.inputBody!);
    });
    await run(double.analyzer, CHAPTER, { onUnitsFallback });

    expect(onUnitsFallback.mock.calls).toEqual([['truncated']]);
  });

  it('does not reset the stream when the units reply is good', async () => {
    const onStreamReset = vi.fn();
    await run(unitsDouble().analyzer, CHAPTER, { onStreamReset });

    expect(onStreamReset).not.toHaveBeenCalled();
  });

  /* Two chapters of one analysis run: one latch, so one skip line. */
  async function twoChapters(analyzer: Analyzer, options: SeamOptions = {}) {
    const stage2ShapeLatch = createStage2ShapeLatch();
    const first = await run(analyzer, CHAPTER, { ...options, stage2ShapeLatch });
    await run(analyzer, CHAPTER, { ...options, stage2ShapeLatch });
    return first;
  }

  it('runs full text with the engine off, logging the skip once per run', async () => {
    vi.mocked(configValue).mockImplementation(<T extends number | boolean | string>(key: string) =>
      key === 'analyzer.structure.enabled' ? (false as T) : realConfigValue<T>(key),
    );
    const expected = await fullTextRun();
    const double = unitsDouble();
    const result = await twoChapters(double.analyzer);

    expect(double.units).not.toHaveBeenCalled();
    expect(double.full).toHaveBeenCalledTimes(2);
    expect(result.sentences).toEqual(expected.sentences);
    expect(skipLines()).toEqual([
      '[analysis:stage2-units] skipped: analyzer.structure.enabled is off',
    ]);
  });

  it('runs full text for `ru` on Gemini, logging the skip once per run', async () => {
    const double = unitsDouble();
    await twoChapters(double.analyzer, { analyzerEngine: 'gemini', stageCall: { language: 'ru' } as StageCall });

    expect(double.units).not.toHaveBeenCalled();
    expect(double.full).toHaveBeenCalledTimes(2);
    expect(skipLines()).toEqual(['[analysis:stage2-units] skipped: language=ru engine=gemini']);
  });

  it('runs full text on a forked attribution prompt, logging the skip once per run', async () => {
    vi.mocked(readPrompt).mockResolvedValueOnce({
      id: 'prompt.sentenceAttribution',
      text: 'mine',
      defaultText: 't',
      isForked: true,
    } as Awaited<ReturnType<typeof readPrompt>>);
    const double = unitsDouble();
    await twoChapters(double.analyzer);

    expect(double.units).not.toHaveBeenCalled();
    expect(double.full).toHaveBeenCalledTimes(2);
    expect(skipLines()).toEqual([
      '[analysis:stage2-units] skipped: prompt.sentenceAttribution is forked',
    ]);
  });

  it('skips the gate entirely when the caller overrides the shape to `full`', async () => {
    /* `ru` on Gemini would log a skip line if the gate ran at all. */
    const double = unitsDouble();
    await run(double.analyzer, CHAPTER, { outputShapeOverride: 'full' });
    await run(double.analyzer, CHAPTER, {
      outputShapeOverride: 'full',
      analyzerEngine: 'gemini',
      stageCall: { language: 'ru' } as StageCall,
    });

    expect(double.units).not.toHaveBeenCalled();
    expect(double.full).toHaveBeenCalledTimes(2);
    expect(skipLines()).toEqual([]);
  });

  /* A body with line breaks inside its paragraphs: a unit would end at each. One of them
     is a short line, so the width says nothing and the lines are not joined (#6301). */
  const WRAPPED_BODY = [
    ...Array(4).fill('She had never once thought about how in the world she\nwas going to get out again.'),
    'He said\nnothing at all that anyone on the quay could make out.',
  ].join('\n\n');
  const wrappedChapter = { id: 7, title: 'Seven', body: WRAPPED_BODY };
  const wrappedLine = (id: number) =>
    `[analysis:stage2-units] skipped: line breaks inside paragraphs ch=${id} (uneven-width)`;

  it('gives the chapters of a parsed PDF the short format, on their joined lines', async () => {
    const pdf = await parsePdf(
      readFileSync(
        new URL('../parsers/__fixtures__/gutenberg-alice-bare-numeral.pdf', import.meta.url),
      ),
      { fileName: 'alice.pdf', extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION },
    );
    const chapters = pdf.chapters.slice(0, 4);
    const double = unitsDouble();
    for (const chapter of chapters) {
      await run(double.analyzer, { id: chapter.id, title: chapter.title, body: chapter.body });
    }

    expect(double.units).toHaveBeenCalled();
    expect(double.full).not.toHaveBeenCalled();
    expect(skipLines()).toEqual([]);
  });

  it('runs a hard-wrapped text body as full text, logging once though it is chunked', async () => {
    vi.stubEnv('STAGE2_CHUNK_CHAR_BUDGET', '150');
    const double = unitsDouble();
    await run(double.analyzer, wrappedChapter);

    expect(double.units).not.toHaveBeenCalled();
    expect(double.full.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(skipLines()).toEqual([wrappedLine(7)]);
  });

  it('decides on the whole chapter, so every chunk of it agrees', async () => {
    /* Three wraps at the front, clean lines after: the later chunks alone look clean. */
    const clean = Array.from({ length: 30 }, (_, i) => `He walked to door number ${i}.`);
    vi.stubEnv('STAGE2_CHUNK_CHAR_BUDGET', '300');
    const double = unitsDouble();
    await run(double.analyzer, { ...wrappedChapter, body: [WRAPPED_BODY, ...clean].join('\n\n') });

    expect(double.full.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(double.units).not.toHaveBeenCalled();
  });

  /* #6682 — `“` closes German dialogue. German is not on the unit list yet, so the
     `units` override takes the chapter to the gate. */
  const german = async (body: string) => {
    const double = unitsDouble();
    await run(double.analyzer, { ...wrappedChapter, body }, {
      outputShapeOverride: 'units',
      stageCall: { language: 'de' } as StageCall,
    });
    return double;
  };

  it('does not take German dialogue, one paragraph per line, for wrapped text', async () => {
    const body = Array.from({ length: 12 }, (_, i) => `„Die Lampe Nummer ${10 + i} brennt noch.“`);
    const double = await german(body.join('\n'));

    expect(skipLines()).toEqual([]);
    expect(double.units).toHaveBeenCalled();
  });

  it('runs German text broken in mid-sentence as full text', async () => {
    const double = await german(Array(14).fill('und die Boote schlugen leise gegen die').join('\n'));

    expect(skipLines()).toEqual([
      '[analysis:stage2-units] skipped: line breaks inside paragraphs ch=7 (language)',
    ]);
    expect(double.units).not.toHaveBeenCalled();
  });

  it('gates `shadow` the same way', async () => {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'shadow');
    const double = unitsDouble();
    await run(double.analyzer, wrappedChapter);

    expect(double.units).not.toHaveBeenCalled();
    expect(double.full).toHaveBeenCalledTimes(1);
    expect(skipLines()).toEqual([wrappedLine(7)]);
  });

  it.each([
    ['the Coalfall chapter', BODY],
    ['one paragraph per line', 'He ran home.\nShe stayed in.\nThey met at noon.'],
    [
      'a chapter with a few verse lines',
      [
        ...Array.from({ length: 30 }, (_, i) => `He walked to door number ${i}.`),
        'Twinkle, twinkle, little bat,\nHow I wonder where you are,\nLike a tea-tray in the sky.',
      ].join('\n\n'),
    ],
  ])('keeps the short format for %s', async (_name, body) => {
    const double = unitsDouble();
    await run(double.analyzer, { ...CHAPTER, body });

    expect(double.units).toHaveBeenCalledTimes(1);
    expect(skipLines()).toEqual([]);
  });

  it('keeps the attribution eval on full text', async () => {
    const double = unitsDouble();
    await captureChapterStages({
      analyzer: double.analyzer,
      manuscriptId: 'm1',
      title: 'The Coalfall Commission',
      chapterId: 1,
      chapterText: BODY,
      roster: { characters: STAGE1.characters },
      stageCall: { language: 'en' } as StageCall,
      capacity: resolveCapacity({ engine: 'gemini', model: 'm' }),
    });

    expect(double.units).not.toHaveBeenCalled();
    expect(double.full).toHaveBeenCalled();
  });

  it('lets AnalyzerTruncatedError reach the re-split, with no full-text call', async () => {
    let first = true;
    const double = unitsDouble(async (_m, _c, _p, call) => {
      if (first) {
        first = false;
        throw new AnalyzerTruncatedError('ollama', 'length', 100);
      }
      return goodReply(call.inputBody!);
    });
    await run(double.analyzer);

    expect(double.units.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(double.full).not.toHaveBeenCalled();
    expect(fallbackLines()).toEqual(['[analysis:stage2-units] ch=1 seq=0 fallback reason=truncated']);
  });

  it('propagates any other error untouched', async () => {
    const boom = new Error('boom');
    const double = unitsDouble(async () => {
      throw boom;
    });

    await expect(run(double.analyzer)).rejects.toBe(boom);
    expect(double.full).not.toHaveBeenCalled();
  });

  it('runs full text on an analyzer without the units method', async () => {
    const full = vi.fn<Analyzer['runStage2Chapter']>(async () => ({ sentences: structuredClone(FULL) }));
    await run(baseDouble(full));

    expect(full).toHaveBeenCalledTimes(1);
    expect(full.mock.calls[0][3].inputBody).toBe(BODY);
  });

  it('runs full text for a span with no units', async () => {
    const double = unitsDouble();
    await run(double.analyzer, { ...CHAPTER, body: '---' });

    expect(double.units).not.toHaveBeenCalled();
    expect(double.full).toHaveBeenCalled();
  });

  it('applies a knob change to the next call of the same chapter', async () => {
    vi.stubEnv('STAGE2_CHUNK_CHAR_BUDGET', '2500');
    const double = unitsDouble(async (_m, _c, _p, call) => {
      vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
      return goodReply(call.inputBody!);
    });
    await run(double.analyzer);

    expect(double.units).toHaveBeenCalledTimes(1);
    expect(double.units.mock.calls[0][2]).toContain('## Section to attribute');
    expect(double.full.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it.each([true, false])(
    'reads the structure knob once per call (first read %s, then flipped)',
    async (first) => {
      let reads = 0;
      vi.mocked(configValue).mockImplementation(<T extends number | boolean | string>(key: string) => {
        if (key !== 'analyzer.structure.enabled') return realConfigValue<T>(key);
        reads += 1;
        return (reads === 1 ? first : !first) as T;
      });
      const double = unitsDouble();
      const result = await run(double.analyzer);

      expect(reads).toBe(1);
      expect(double.units).toHaveBeenCalledTimes(first ? 1 : 0);
      expect(double.full).toHaveBeenCalledTimes(first ? 0 : 1);
      /* The engine reports; the narrator default does not. */
      expect(result.structureReport !== undefined).toBe(first);
    },
  );
});

describe('attributeChapterStage2 — output shape with the knob unset (default)', () => {
  /* No env var here; test-setup.ts points user settings at an empty temp file. */
  beforeEach(() => {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('uses the units call for an English chapter', async () => {
    expect(process.env.STAGE2_OUTPUT_SHAPE).toBeUndefined();
    const double = unitsDouble();
    await run(double.analyzer);

    expect(double.units).toHaveBeenCalledTimes(1);
    expect(double.full).not.toHaveBeenCalled();
  });

  it('uses the units call for a Russian chapter on a local model', async () => {
    const double = unitsDouble();
    await run(double.analyzer, CHAPTER, { stageCall: { language: 'ru' } as StageCall });

    expect(double.units).toHaveBeenCalledTimes(1);
    /* The language reaches the call, which picks the word grammar from it. */
    expect(double.units.mock.calls[0][3].language).toBe('ru');
  });

  it('uses full text for a Russian chapter on Gemini', async () => {
    const double = unitsDouble();
    await run(double.analyzer, CHAPTER, { analyzerEngine: 'gemini', stageCall: { language: 'ru' } as StageCall });

    expect(double.units).not.toHaveBeenCalled();
    expect(double.full).toHaveBeenCalledTimes(1);
  });
});

/* #6301 (plan 298, "Joining wrapped lines"): a hard-wrapped chapter runs the
   short format on its joined text. */
describe('attributeChapterStage2 — a chapter with its wrapped lines joined', () => {
  const en = conventionsFor('en')!;
  /* A scene break, and a word broken at a line end that the chapter also prints whole. */
  const INTACT = BODY.replace(/\n\n/, '\n\n* * *\n\n');
  const WRAPPED = (() => {
    const text = wrapLines(INTACT);
    for (const m of text.matchAll(/(?<=\p{Ll})\n(\p{Ll}{6,}) /gu)) {
      if (text.split(m[1]).length < 3) continue;
      const at = m.index;
      return `${text.slice(0, at)} ${m[1].slice(0, 3)}-\n${m[1].slice(3)}${text.slice(at + 1 + m[1].length)}`;
    }
    throw new Error('no word to break');
  })();
  const JOINED = (joinWrappedLines(WRAPPED, en) as { text: string }).text;
  const chapter = (body: string) => ({ ...CHAPTER, body });
  const joinedLine = '[analysis:stage2-units] joined wrapped lines ch=1';

  let log: MockInstance<typeof console.log>;
  const lines = (part: string) =>
    log.mock.calls.map((args) => String(args[0])).filter((line) => line.includes(part));

  beforeEach(() => {
    vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('stores whole sentences: no cut at a line end, no line break, no stray hyphen', async () => {
    expect(hasWrappedLines(WRAPPED)).toBe(true);
    const intact = await run(unitsDouble().analyzer, chapter(INTACT));
    const double = unitsDouble();
    const result = await run(double.analyzer, chapter(WRAPPED));

    expect(double.units).toHaveBeenCalledTimes(1);
    expect(double.full).not.toHaveBeenCalled();
    expect(double.units.mock.calls[0][2]).toContain(JOINED);
    expect(result.sentences.filter((s) => /\n/.test(s.text))).toEqual([]);
    /* Text, speaker, confidence and scene break of the book as it was before wrapping. */
    expect(result.sentences).toEqual(intact.sentences);
    expect(result.sentences.some((s) => s.sceneBreakBefore)).toBe(true);
    expect(lines(joinedLine)).toHaveLength(1);
    expect(lines('skipped:')).toEqual([]);
  });

  it('joins an English chapter that Gemini serves, and asks for the short format', async () => {
    const double = unitsDouble();
    await run(double.analyzer, chapter(WRAPPED), { analyzerEngine: 'gemini' });

    expect(double.units).toHaveBeenCalledTimes(1);
    expect(double.full).not.toHaveBeenCalled();
    expect(lines(joinedLine)).toHaveLength(1);
  });

  it('puts the scene break after a sentence with a word broken at a line end', async () => {
    const body = [
      WRAPPED,
      'The harbour lamps had been burning since four that morning, and the har-\nbour master had not come to put them out.',
      '* * *',
      'Morning came slowly.',
    ].join('\n\n');
    const { sentences } = await run(unitsDouble().analyzer, chapter(body));

    expect(sentences.filter((s) => s.sceneBreakBefore).at(-1)!.text).toBe('Morning came slowly.');
  });

  it('keeps the speaker of a quotation that ran over a line end', async () => {
    const roster = ROSTER;
    const joinedUnits = buildStage2Units(JOINED, roster, en);
    const speech = joinedUnits.flatMap((u, i) => (u.kind === 'speech' && u.evidence ? [i] : []));
    const right: UnitsFn = async (_m, _c, _p, call) => ({
      u: goodReply(call.inputBody!).u.map(([n, w], i) => [n, w, joinedUnits[i].evidence ?? 'narrator']),
    });
    const { sentences } = await run(unitsDouble(right).analyzer, chapter(WRAPPED));

    expect(speech.length).toBeGreaterThan(3);
    expect(speech.map((i) => sentences[i].characterId)).toEqual(speech.map((i) => joinedUnits[i].evidence));
  });

  const refuse = (err: unknown): UnitsFn => async () => {
    throw err;
  };
  /* Every step must read the one joined text, so the chapter runs exactly as a book
     that was never wrapped. */
  it.each<[string, () => UnitsFn | undefined, Record<string, string>]>([
    ['in one call', () => undefined, {}],
    ['in several sections', () => undefined, { STAGE2_CHUNK_CHAR_BUDGET: '2500' }],
    [
      'with a rejected reply redone in the long format',
      () => async (_m, _c, _p, call) => ({ u: goodReply(call.inputBody!).u.slice(0, -1) }),
      { STAGE2_CHUNK_CHAR_BUDGET: '2500' },
    ],
    ['over the tokens-per-minute limit', () => refuse(new RequestExceedsTpmError('k', 8500, 8000)), {}],
    [
      'over a size limit of the provider',
      () => refuse(Object.assign(new Error('too large'), { status: 413 })),
      {},
    ],
    [
      'with a cut-off reply, split again',
      () => {
        let first = true;
        return async (_m, _c, _p, call) => {
          if (first) {
            first = false;
            throw new AnalyzerTruncatedError('ollama', 'length', 100);
          }
          return goodReply(call.inputBody!);
        };
      },
      {},
    ],
    [
      'with the knob changed to `full` part-way',
      () => async (_m, _c, _p, call) => {
        vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'full');
        return goodReply(call.inputBody!);
      },
      { STAGE2_CHUNK_CHAR_BUDGET: '2500' },
    ],
    ['in shadow mode', () => undefined, { STAGE2_OUTPUT_SHAPE: 'shadow' }],
  ])('makes the calls and the sentences of a book that was never wrapped: %s', async (_name, reply, env) => {
    const go = async (body: string, options: SeamOptions) => {
      vi.stubEnv('STAGE2_OUTPUT_SHAPE', 'compact');
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const double = unitsDouble(reply());
      const result = await run(double.analyzer, chapter(body), options);
      const calls = [double.units, double.full].map((f) => f.mock.calls.map(([, , p, c]) => [p, c.inputBody]));
      return { calls, sentences: result.sentences };
    };
    const got = await go(WRAPPED, {});
    const expected = await go(JOINED, {});

    expect(expected.calls[0].length).toBeGreaterThan(0);
    expect(got).toEqual(expected);
  });

  /* What stays long must stay today's call, byte for byte: the stored lines, unjoined. */
  const stayedLong = async (body: string, options: SeamOptions) => {
    const double = unitsDouble();
    const result = await run(double.analyzer, chapter(body), options);
    const plain = unitsDouble();
    const expected = await run(plain.analyzer, chapter(body), {
      ...options,
      outputShapeOverride: 'full',
    });
    expect(double.units).not.toHaveBeenCalled();
    expect(double.full.mock.calls.map(([, , p, c]) => [p, c.inputBody])).toEqual(
      plain.full.mock.calls.map(([, , p, c]) => [p, c.inputBody]),
    );
    expect(double.full.mock.calls[0][2]).toContain(body.trim());
    expect(result.sentences).toEqual(expected.sentences);
    expect(lines(joinedLine)).toEqual([]);
  };

  const paragraphs = INTACT.split('\n\n');
  const verse = Array.from({ length: 40 }, (_, i) => `The ${i} lamps along the quay\nBurned low above the water\nAnd nobody was there`);
  it.each<[string, string, SeamOptions]>([
    ['uneven-width', wrapLines(INTACT, [72, 72, 40, 72, 68]), {}],
    ['verse', [...paragraphs.slice(0, 6).map((p) => wrapLines(p)), ...verse].join('\n\n'), {}],
  ])('sends the present long prompt when the chapter is not joined: %s (%#)', async (reason, body, options) => {
    await stayedLong(body, options);
    expect(lines('skipped:')).toEqual([
      `[analysis:stage2-units] skipped: line breaks inside paragraphs ch=1 (${reason})`,
    ]);
  });

  it.each<[string, SeamOptions, Record<string, string>]>([
    ['the knob is `full`', {}, { STAGE2_OUTPUT_SHAPE: 'full' }],
    ['the caller pins `full`', { outputShapeOverride: 'full' }, {}],
    [
      'Gemini serves a Russian chapter',
      { analyzerEngine: 'gemini', stageCall: { language: 'ru' } as StageCall },
      {},
    ],
    [
      'Gemini serves a Japanese chapter',
      { analyzerEngine: 'gemini', stageCall: { language: 'ja' } as StageCall },
      {},
    ],
    ['the structure engine is off', {}, { STRUCTURE_ENGINE: 'false' }],
  ])('sends the present long prompt, unjoined, when %s', async (_name, options, env) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    await stayedLong(WRAPPED, options);
    expect(lines('line breaks inside paragraphs')).toEqual([]);
  });

  it('sends the present long prompt, unjoined, with a forked attribution prompt', async () => {
    vi.mocked(readPrompt).mockResolvedValueOnce({
      id: 'prompt.sentenceAttribution',
      text: 'mine',
      defaultText: 't',
      isForked: true,
    } as Awaited<ReturnType<typeof readPrompt>>);
    await stayedLong(WRAPPED, {});
  });

  it('sends the present long prompt, unjoined, to an analyzer without the units method', async () => {
    const full = vi.fn<Analyzer['runStage2Chapter']>(async (_m, _c, _p, call) => ({
      sentences: paragraphSentences(call.inputBody!),
    }));
    await run(baseDouble(full), chapter(WRAPPED));

    expect(full.mock.calls[0][3].inputBody).toBe(WRAPPED);
  });

  it('leaves a chapter without wrapped lines as it is', async () => {
    const double = unitsDouble();
    await run(double.analyzer, CHAPTER);

    expect(double.units.mock.calls[0][3].inputBody).toBe(renderUnitLines(BODY, UNITS));
    expect(lines('wrapped lines')).toEqual([]);
  });
});

describe('attributeChapterStage2 — whether a chapter prints straight single marks (#6321)', () => {
  const narration = Array.from({ length: 12 }, (_, i) => `He walked to door number ${i}.`);
  const unitLinesOf = async (paragraphs: string[], language = 'en') => {
    vi.stubEnv('STAGE2_CHUNK_CHAR_BUDGET', '150');
    const double = unitsDouble();
    await run(double.analyzer, { ...CHAPTER, body: paragraphs.join('\n\n') }, {
      outputShapeOverride: 'units',
      stageCall: { language } as StageCall,
    });
    expect(double.units.mock.calls.length).toBeGreaterThan(2);
    return double.units.mock.calls.flatMap((c) => c[3].inputBody!.split('\n'));
  };
  const textsOf = (lines: string[]) => lines.map((l) => l.replace(/^\d+: /, ''));

  it('reads the pair in a part that alone shows too little of it', async () => {
    const lead = ["'Good night,' said Bliss.", "'Is it?' said Marlow.", "'It is,' said Keiko."];
    const lines = await unitLinesOf([...lead, ...narration, "'Go home,' said Bliss."]);
    expect(textsOf(lines)).toContain("'Go home,'");
  });

  it('reads it in no part of a double-quoted chapter, however one part looks', async () => {
    const double = Array.from({ length: 6 }, (_, i) => `"Door ${i}," said Bliss.`);
    const phrases = "'One,' 'Two,' and 'Three.'";
    const lines = await unitLinesOf([...double, ...narration, phrases]);
    expect(textsOf(lines)).toContain(phrases);
  });

  it('reads it in no part of a chapter in another language', async () => {
    const lead = ["'Good night,' said Bliss.", "'Is it?' said Marlow.", "'It is,' said Keiko."];
    const line = "'Go home,' said Bliss.";
    const lines = await unitLinesOf([...lead, ...narration, line], 'de');
    expect(textsOf(lines)).toContain(line);
  });
});
