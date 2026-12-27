/* #6494 — a reply that gives a passage's clear dialogue to the narrator. */

import { describe, it, expect, vi } from 'vitest';
import { conventionsFor } from './dialogue-structure/lang/index.js';
import {
  isNarratedQuotesBreach,
  narratedQuotesShare,
  STAGE2_MIN_QUOTED_SPANS,
} from './stage2-quoted-speech.js';
import {
  isBetterCoverage,
  runStage2WithCoverageGuard,
  validateStage2Coverage,
  narratedSpeechShare,
} from './stage2-coverage.js';
import { runStage2ChapterChunked } from './stage2-chunk.js';

/* One spoken paragraph per language and convention. */
const LINES: Array<[string, string, string]> = [
  ['en curly quotes', 'en', '“We leave at dawn,” said Anna.'],
  ['en straight quotes', 'en', '"We leave at dawn," said Anna.'],
  ['en curly single quotes', 'en', '‘We leave at dawn,’ said Anna.'],
  ['en straight single quotes', 'en', "'We leave at dawn,' said Anna."],
  ['de', 'de', '„Wir gehen morgen früh“, sagte Anna.'],
  ['fr guillemets', 'fr', '« Nous partons demain », dit Anna.'],
  ['fr dash', 'fr', '— Nous partons demain.'],
  ['es dash', 'es', '—Nos vamos mañana —dijo Ana.'],
  ['es guillemets', 'es', '«Nos vamos mañana», dijo Ana.'],
  ['ja', 'ja', '「明日の朝に出発します」とアンナは言った。'],
  ['ja with no tag', 'ja', '「明日の朝に出発します」'],
  ['zh', 'zh', '安娜说：“我们明天出发。”'],
  ['ru', 'ru', '— Мы уходим завтра, — сказала Анна.'],
];

const repeat = (line: string, n: number): string => Array.from({ length: n }, () => line).join('\n');

/** One sentence per paragraph, each given to `who`. */
const reply = (body: string, who: (i: number) => string) =>
  body.split('\n').map((text, i) => ({ id: i + 1, chapterId: 1, characterId: who(i), text }));

const narrated = (body: string) => reply(body, () => 'narrator');

const share = (body: string, sentences: ReturnType<typeof reply>, lang = 'en') =>
  narratedQuotesShare(body, sentences, conventionsFor(lang)!);

const EN = '“We leave at dawn,” said Anna.';

describe('narratedQuotesShare', () => {
  it.each(LINES)('counts the spoken lines: %s', (_name, lang, line) => {
    const body = repeat(line, 10);
    expect(share(body, narrated(body), lang)).toEqual({ spans: 10, narrated: 10, pct: 100 });
    expect(share(body, reply(body, () => 'anna'), lang)).toEqual({ spans: 10, narrated: 0, pct: 0 });
  });

  it('does not count quoted words inside narration', () => {
    const body = repeat('The “sitting” lasted two hours in the “blue” room.', 12);
    expect(share(body, narrated(body)).spans).toBe(0);
  });

  it('counts a quoted line that stands alone, and one with its own punctuation in narration', () => {
    const alone = repeat('“Never again”', 3);
    expect(share(alone, narrated(alone)).spans).toBe(3);
    const punctuated = repeat('She turned to the door. “Never again.” The lamp was out.', 3);
    expect(share(punctuated, narrated(punctuated)).spans).toBe(3);
  });

  it('does not read a parser tag as narration', () => {
    const body = repeat('[excited] “Run now”', 8);
    const bare = narrated(body).map((x) => ({ ...x, text: x.text.replace('[excited] ', '') }));
    expect(share(body, bare)).toEqual({ spans: 8, narrated: 8, pct: 100 });
  });

  it('leaves out a line the reply does not hold', () => {
    const body = repeat(EN, 10);
    expect(share(body, narrated(body).slice(0, 4)).spans).toBe(4);
  });
});

describe('isNarratedQuotesBreach', () => {
  const measure = (spans: number, given: number) => {
    const body = repeat(EN, spans);
    return isNarratedQuotesBreach(share(body, reply(body, (i) => (i < given ? 'narrator' : 'anna'))));
  };

  it(`needs ${STAGE2_MIN_QUOTED_SPANS} spoken lines`, () => {
    expect(STAGE2_MIN_QUOTED_SPANS).toBe(8);
    expect(measure(7, 7)).toBe(false);
    expect(measure(8, 8)).toBe(true);
  });

  it('needs more than 90% of them', () => {
    expect(measure(10, 9)).toBe(false);
    expect(measure(11, 10)).toBe(true);
  });
});

describe('validateStage2Coverage — quoted dialogue given to the narrator', () => {
  const body = repeat(EN, 10);
  const validate = (sentences: ReturnType<typeof reply>) =>
    validateStage2Coverage(
      body,
      sentences,
      undefined,
      undefined,
      undefined,
      undefined,
      conventionsFor('en')!,
    );

  it('fails the take and says why', () => {
    const verdict = validate(narrated(body));
    expect(verdict.ok).toBe(false);
    expect(verdict.narratedQuotes).toEqual({ spans: 10, narrated: 10, pct: 100 });
    expect(verdict.issues).toEqual([expect.stringMatching(/10\/10 quoted or spoken lines/)]);
  });

  it('ranks a take with less of the dialogue narrated as the better one', () => {
    const all = validate(narrated(body));
    const fewer = { ...all, narratedQuotes: { spans: 11, narrated: 10, pct: 91 } };
    expect(isBetterCoverage(fewer, all)).toBe(true);
    expect(isBetterCoverage(all, fewer)).toBe(false);
  });

  it('passes a take that uses the cast', () => {
    expect(validate(reply(body, () => 'anna'))).toMatchObject({ ok: true, narratedQuotes: null });
  });

  it('adds nothing to a take the dash guard already fails', () => {
    const dash = repeat('— Мы уходим завтра, — сказала Анна.', 25);
    const verdict = validateStage2Coverage(
      dash,
      narrated(dash),
      undefined,
      conventionsFor('ru')!.dialogueOpen!,
      undefined,
      undefined,
      conventionsFor('ru')!,
    );
    expect(verdict.issues).toEqual([expect.stringMatching(/^Dialogue collapse/)]);
    expect(verdict.narratedQuotes).toBeNull();
  });
});

describe('the coverage retry', () => {
  const body = repeat(EN, 10);
  const conventions = conventionsFor('en')!;

  it('keeps the result after the retries, when every reply is narrated', async () => {
    let n = 0;
    /* A sentence more each time, so no reply repeats the one before. */
    const call = vi.fn(async () => ({
      sentences: [...narrated(body), ...narrated(body).slice(0, n++)],
    }));
    const out = await runStage2WithCoverageGuard({
      body,
      maxRetries: 2,
      call,
      thresholds: { minCoverageRatio: 0.6, maxCoverageRatio: 3, endingTailWords: 8, minDupRun: 4 },
      quotedSpeech: conventions,
    });
    expect(call).toHaveBeenCalledTimes(3);
    expect(out.coverage.narratedQuotes).not.toBeNull();
    expect(out.result.sentences.length).toBeGreaterThan(0);
  });

  it('takes the retry that uses the cast', async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce({ sentences: narrated(body) })
      .mockResolvedValue({ sentences: reply(body, () => 'anna') });
    const out = await runStage2WithCoverageGuard({
      body,
      maxRetries: 2,
      call,
      quotedSpeech: conventions,
    });
    expect(call).toHaveBeenCalledTimes(2);
    expect(out.coverage.ok).toBe(true);
    expect(out.result.sentences[0].characterId).toBe('anna');
  });

  it('never re-splits a section for this failure', async () => {
    const onDeterministicSplit = vi.fn();
    const callForBody = vi.fn(async (sub: string) => ({ sentences: narrated(sub) }));
    const out = await runStage2ChapterChunked({
      body,
      charBudget: 100_000,
      coverageRetries: 2,
      callForBody,
      quotedSpeech: conventions,
      onDeterministicSplit,
    });
    expect(callForBody).toHaveBeenCalledTimes(2);
    expect(onDeterministicSplit).not.toHaveBeenCalled();
    expect(out.coverage.ok).toBe(false);
  });

  it('never re-splits a section of a chunked chapter either', async () => {
    const onDeterministicSplit = vi.fn();
    const two = `${repeat(EN, 10)}\n\n${repeat(EN, 10)}`;
    const callForBody = vi.fn(async (sub: string) => ({
      sentences: narrated(sub.trim()),
    }));
    await runStage2ChapterChunked({
      body: two,
      charBudget: 350,
      coverageRetries: 2,
      callForBody,
      quotedSpeech: conventions,
      onDeterministicSplit,
    });
    expect(callForBody).toHaveBeenCalledTimes(4);
    expect(onDeterministicSplit).not.toHaveBeenCalled();
  });
});

/* #6490 — a line the units rebuild gave to the narrator because its speaker is not in
   the cast carries `review: 'speaker'`. */
describe('a line of a speaker the cast lacks', () => {
  const marked = (body: string) => narrated(body).map((s) => ({ ...s, review: 'speaker' as const }));

  it('is not counted as narrated, quoted or behind a dash', () => {
    const quoted = repeat(EN, 10);
    expect(share(quoted, marked(quoted))).toEqual({ spans: 10, narrated: 0, pct: 0 });
    const dash = repeat('— Мы уходим завтра, — сказала Анна.', 25);
    const ru = conventionsFor('ru')!;
    expect(narratedSpeechShare(marked(dash), ru.dialogueOpen!)).toMatchObject({
      speechHalves: 25,
      narrated: 0,
    });
  });
});
