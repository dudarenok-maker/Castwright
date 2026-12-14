/* #5860 — the capped cloud stage-1 path (a Gemma model at 16000 TPM) trims the running roster and the series prior to
   the model's TPM with the SAME shared-budget ranking the small Ollama window uses. Before, both lists rode every
   request untouched and past ~165 series entries the request estimate crossed the TPM, so RequestExceedsTpmError
   dropped the chapter. The budget is the model's finite TPM, never perRequestInputCap (12000 for every Gemini model). */

import { describe, it, expect, afterEach } from 'vitest';
import { trimStage1CastToFit, stage1CastTrimmed, resolveStage1ChunkCharBudget } from './stage1-chunk.js';
import { splitBodyIntoChunks } from './stage2-chunk.js';
import { parseAndValidate } from './runner/parse.js';
import { stage1ChapterSchema } from '../handoff/schemas.js';
import { buildSystemInstruction, loadSkill, estimateInputTokens } from './gemini.js';
import { buildStage1ChapterInbox, type SeriesPriorCharacter } from '../routes/analysis.js';
import { GeminiRateLimiter, RequestExceedsTpmError, resolveLimits } from './rate-limit.js';
import { resolveCapacity } from './capacity.js';
import { GEMINI_RETRY_POLICY, OPENAI_RETRY_POLICY } from './runner/retry-policy.js';
import { analyzerEndpointSchema } from '../workspace/analyzer-endpoints.js';
import type { ChatMessage } from './runner/transport.js';
import { _resetUserSettingsCache, _setUserSettingsCacheForTest } from '../workspace/user-settings.js';
import type { CharacterOutput } from '../handoff/schemas.js';

const GEMMA = 'gemma-4-31b-it';
const FLASH_LITE = 'gemini-3.5-flash-lite';
/* About 165 series entries is where an untrimmed request first crosses the 16000 TPM (see the precondition asserts). */
const PRIOR_SIZE = 200;
const ROSTER_SIZE = 20;

const rosterOf = (n: number, nameOf: (i: number) => string, role: string): CharacterOutput[] =>
  Array.from({ length: n }, (_, i) => ({ id: `personazh-${i}`, name: nameOf(i), role, color: '#ffffff' }));
const enRoster = (n: number) => rosterOf(n, (i) => `Anton Gorodetsky ${i}`, 'a supporting character');
const ruRoster = (n: number) => rosterOf(n, (i) => `Антон Городецкий ${i}`, 'второстепенный персонаж');
/* The shape dedupSeriesPrior produces: id, name, two aliases, one source-book title. */
const enPrior = (n: number): SeriesPriorCharacter[] =>
  Array.from({ length: n }, (_, i) => ({ id: `series-${i}`, name: `Svetlana Zavulon ${i}`, aliases: [`Sveta ${i}`, `Svetlana ${i}`], fromBookTitles: ['Night Watch'] }));
const ruPrior = (n: number): SeriesPriorCharacter[] =>
  Array.from({ length: n }, (_, i) => ({ id: `seriya-${i}`, name: `Светлана Завулон ${i}`, aliases: [`Света ${i}`, `Светлана ${i}`], fromBookTitles: ['Ночной дозор'] }));

afterEach(() => {
  _resetUserSettingsCache();
});

/* The estimate the TPM guard compares, with the real system instruction and inbox. */
const requestTokens = async (lang: string, body: string, roster: CharacterOutput[], prior: SeriesPriorCharacter[]) => {
  const system = buildSystemInstruction(await loadSkill('per_chapter_stage1'), lang, 'per_chapter_stage1');
  const inbox = buildStage1ChapterInbox('m_5860', 'Book', { id: 1, title: 'Chapter', body }, roster, prior, 'Author');
  return estimateInputTokens(system, [{ role: 'user', parts: [{ text: inbox }] }]);
};

/* A stage-1 reply sized like the recorded E112 one (4103 chars, 6 characters with verbatim quotes), in the book's script. */
const replyOf = (quote: string, dropRoleOfFirst = false, brokenCharacters = 0): string => {
  const characters = Array.from({ length: 6 }, (_, i) => ({
    id: `personazh-${i}`,
    name: quote.slice(0, 18),
    role: quote.slice(0, 40),
    color: '#ffffff',
    evidence: [{ quote: quote.repeat(3) }, { quote: quote.repeat(3) }],
  }));
  if (dropRoleOfFirst) delete (characters[0] as Partial<(typeof characters)[number]>).role;
  /* #5881 pass 2 B: each broken character is missing `role` AND `color`, so 2 zod issues apiece. */
  for (let i = 0; i < brokenCharacters; i += 1) {
    delete (characters[i] as Partial<(typeof characters)[number]>).role;
    delete (characters[i] as Partial<(typeof characters)[number]>).color;
  }
  const raw = JSON.stringify({ characters }, null, 2);
  return raw.length > 4103 ? raw.slice(0, 4103) : raw.padEnd(4103, ' ');
};

/* The estimate the limiter charges a whole conversation: the real system instruction plus every message. */
const conversationTokens = (system: string, messages: ChatMessage[]) =>
  estimateInputTokens(
    system,
    messages.map((m) => ({ role: m.role === 'assistant' ? ('model' as const) : ('user' as const), parts: [{ text: m.content }] })),
  );

describe('#5860 — the ~165-entry shape no longer drops the chapter', () => {
  it.each([
    ['en', 'a', enRoster, enPrior],
    ['ru', 'а', ruRoster, ruPrior],
  ] as const)('%s: the trimmed request fits the model TPM and clears the guard; the untrimmed one does not', async (lang, ch, rosterFn, priorFn) => {
    const tpm = resolveLimits(GEMMA).tpm;
    expect(tpm).toBe(16_000);
    const capacity = resolveCapacity({ engine: 'gemini', model: GEMMA });
    const body = ch.repeat(2000); // the section the resolver floors to
    const roster = rosterFn(ROSTER_SIZE);
    const prior = priorFn(PRIOR_SIZE);

    const untrimmed = await requestTokens(lang, body, roster, prior);
    expect(untrimmed).toBeGreaterThan(tpm); // the shape is pinned: on main this request is rejected
    await expect(new GeminiRateLimiter().acquire(GEMMA, untrimmed)).rejects.toBeInstanceOf(RequestExceedsTpmError);

    const sent = trimStage1CastToFit(capacity, roster, body, { seriesPrior: prior });
    expect(sent.roster).toHaveLength(ROSTER_SIZE); // this book's characters are kept whole
    expect(sent.seriesPrior.length).toBeGreaterThan(0);
    expect(sent.seriesPrior.length).toBeLessThan(PRIOR_SIZE);
    expect(stage1CastTrimmed(capacity, roster, body, { seriesPrior: prior })).toBe(true);
    const trimmed = await requestTokens(lang, body, sent.roster, sent.seriesPrior);
    expect(trimmed).toBeLessThanOrEqual(tpm);
    await expect(new GeminiRateLimiter().acquire(GEMMA, trimmed)).resolves.toBeUndefined();
  });
});

describe('#5860 — the ranking is the shared one', () => {
  const body = 'a'.repeat(2000);

  it('this book’s characters come first: the prior only gets what the roster leaves', () => {
    const capacity = resolveCapacity({ engine: 'gemini', model: GEMMA });
    const small = trimStage1CastToFit(capacity, enRoster(2), body, { seriesPrior: enPrior(400) });
    expect(small.roster).toHaveLength(2);
    expect(small.seriesPrior.length).toBeGreaterThan(0);
    expect(small.seriesPrior.length).toBeLessThan(400);
    const whole = trimStage1CastToFit(capacity, enRoster(ROSTER_SIZE), body, { seriesPrior: enPrior(PRIOR_SIZE) });
    expect(whole.roster).toHaveLength(ROSTER_SIZE); // kept whole before any series entry is dropped in its favour
    const big = trimStage1CastToFit(capacity, enRoster(600), body, { seriesPrior: enPrior(40) });
    expect(big.seriesPrior).toHaveLength(0); // the roster alone fills the budget
    expect(big.roster.length).toBeGreaterThan(0);
    expect(big.roster.length).toBeLessThan(600);
  });

  it('series entries rank by appearance count across the prior books, then by their given order', () => {
    const capacity = resolveCapacity({ engine: 'gemini', model: GEMMA });
    const prior = [...enPrior(400), { ...enPrior(1)[0], id: 'in-three-books', fromBookTitles: ['One', 'Two', 'Three'] }];
    const kept = trimStage1CastToFit(capacity, [], body, { seriesPrior: prior }).seriesPrior;
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(prior.length);
    expect(kept.map((p) => p.id)).toContain('in-three-books'); // last in the list, ranked first
    expect(kept.filter((p) => p.id !== 'in-three-books').map((p) => p.id)).toEqual(prior.slice(0, kept.length - 1).map((p) => p.id));
  });
});

describe('#5860 — untouched where it should be', () => {
  const body = 'a'.repeat(2000);

  it('lists that already fit come back as the same arrays', () => {
    const capacity = resolveCapacity({ engine: 'gemini', model: GEMMA });
    const roster = enRoster(5);
    const prior = enPrior(5);
    const out = trimStage1CastToFit(capacity, roster, body, { seriesPrior: prior });
    expect(out.roster).toBe(roster);
    expect(out.seriesPrior).toBe(prior);
  });

  it('flash-lite (250000 TPM) keeps 200 + 200 entries: the 12000 soft cap is not the budget', () => {
    const capacity = resolveCapacity({ engine: 'gemini', model: FLASH_LITE });
    expect(capacity.tpmLimit).toBe(250_000);
    const roster = enRoster(200);
    const prior = enPrior(200);
    const out = trimStage1CastToFit(capacity, roster, body, { seriesPrior: prior });
    expect(out.roster).toBe(roster);
    expect(out.seriesPrior).toBe(prior);
  });

  it('a model with an unlimited TPM has no tpmLimit and is never trimmed', () => {
    _setUserSettingsCacheForTest({ analyzerRateLimitsByModel: { [GEMMA]: { tpm: 0 } } });
    const capacity = resolveCapacity({ engine: 'gemini', model: GEMMA });
    expect(capacity.tpmLimit).toBeUndefined();
    const roster = enRoster(ROSTER_SIZE);
    const prior = enPrior(PRIOR_SIZE);
    const out = trimStage1CastToFit(capacity, roster, body, { seriesPrior: prior });
    expect(out.roster).toBe(roster);
    expect(out.seriesPrior).toBe(prior);
  });

  it('an omitted capacity and the local family without a clamp send both lists as given', () => {
    const roster = enRoster(ROSTER_SIZE);
    const prior = enPrior(PRIOR_SIZE);
    expect(trimStage1CastToFit(undefined, roster, body, { seriesPrior: prior }).seriesPrior).toBe(prior);
    const local = trimStage1CastToFit(resolveCapacity({ engine: 'local', model: 'gemma2:2b' }), roster, body, { seriesPrior: prior });
    expect(local.roster).toBe(roster);
    expect(local.seriesPrior).toBe(prior);
  });
});

/* The validation retry replays the first reply as an assistant turn plus a correction (GEMINI_RETRY_POLICY), and the
   limiter re-acquires the WHOLE replayed conversation against the TPM, so a trim sized to the first request alone leaves
   the retry over the guard and the chapter dropped. */
describe('#5860 — the validation retry clears the TPM guard too', () => {
  it.each([
    ['en', 'a', enRoster, enPrior, 'Anton said that the night was long and the watch was over. '],
    ['ru', 'а', ruRoster, ruPrior, 'Антон сказал, что ночь была долгой, а дозор окончен. '],
  ] as const)('%s: attempt 1 and the replayed retry both clear acquire at the 200-entry shape', async (lang, ch, rosterFn, priorFn, quote) => {
    const capacity = resolveCapacity({ engine: 'gemini', model: GEMMA });
    const body = ch.repeat(2000);
    const sent = trimStage1CastToFit(capacity, rosterFn(ROSTER_SIZE), body, { seriesPrior: priorFn(PRIOR_SIZE) });
    expect(sent.seriesPrior.length).toBeLessThan(PRIOR_SIZE); // still the trimmed shape

    const system = buildSystemInstruction(await loadSkill('per_chapter_stage1'), lang, 'per_chapter_stage1');
    const inbox = buildStage1ChapterInbox('m_5860', 'Book', { id: 1, title: 'Chapter', body }, sent.roster, sent.seriesPrior, 'Author');
    const first: ChatMessage[] = [{ role: 'user', content: inbox }];
    const failure = { ok: false as const, kind: 'schema-validation' as const, detail: [{ path: 'characters.0.role', message: 'Required' }] };
    const retry = GEMINI_RETRY_POLICY.buildRetry({ messages: first, firstRaw: replyOf(quote), failure } as never).messages;
    expect(retry).toHaveLength(3);

    await expect(new GeminiRateLimiter().acquire(GEMMA, conversationTokens(system, first))).resolves.toBeUndefined();
    await expect(new GeminiRateLimiter().acquire(GEMMA, conversationTokens(system, retry))).resolves.toBeUndefined();
  });
});


/* #5860 owner extension — an OpenAI-compatible endpoint with a saved finite tokens-per-minute limit is the same
   hazard: resolveLimits gives its `openai:<id>::<model>` id that TPM, acquire fails fast past it, and the stage-1 cast
   lists rode every request untouched on the context family. OPENAI_RETRY_POLICY replays the first reply on a schema
   failure exactly as GEMINI_RETRY_POLICY does, so the same retry reserve applies. */
describe('#5860 — an endpoint with a saved finite TPM is trimmed like the capped cloud model', () => {
  const ENDPOINT_MODEL = 'openai:lab::qwen3-30b';
  const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'none', contextTokens: 131072 });
  const saveEndpoint = (tpm: number | undefined) =>
    _setUserSettingsCacheForTest({
      analyzerEndpoints: [lab],
      analyzerRateLimitsByModel: tpm === undefined ? {} : { [ENDPOINT_MODEL]: { tpm } },
    });

  it.each([
    ['en', 'a', enRoster, enPrior, 'Anton said that the night was long and the watch was over. '],
    ['ru', 'а', ruRoster, ruPrior, 'Антон сказал, что ночь была долгой, а дозор окончен. '],
  ] as const)('%s: attempt 1 and the replayed retry both clear acquire at the 200-entry shape', async (lang, ch, rosterFn, priorFn, quote) => {
    saveEndpoint(16_000);
    const tpm = resolveLimits(ENDPOINT_MODEL).tpm;
    expect(tpm).toBe(16_000);
    const capacity = resolveCapacity({ engine: 'openai', model: ENDPOINT_MODEL });
    const body = ch.repeat(2000);
    const roster = rosterFn(ROSTER_SIZE);
    const prior = priorFn(PRIOR_SIZE);

    const untrimmed = await requestTokens(lang, body, roster, prior);
    await expect(new GeminiRateLimiter().acquire(ENDPOINT_MODEL, untrimmed)).rejects.toBeInstanceOf(RequestExceedsTpmError);

    const sent = trimStage1CastToFit(capacity, roster, body, { seriesPrior: prior });
    expect(sent.roster).toHaveLength(ROSTER_SIZE);
    expect(sent.seriesPrior.length).toBeGreaterThan(0);
    expect(sent.seriesPrior.length).toBeLessThan(PRIOR_SIZE);
    expect(stage1CastTrimmed(capacity, roster, body, { seriesPrior: prior })).toBe(true);

    const system = buildSystemInstruction(await loadSkill('per_chapter_stage1'), lang, 'per_chapter_stage1');
    const inbox = buildStage1ChapterInbox('m_5860', 'Book', { id: 1, title: 'Chapter', body }, sent.roster, sent.seriesPrior, 'Author');
    const first: ChatMessage[] = [{ role: 'user', content: inbox }];
    const failure = { ok: false as const, kind: 'schema-validation' as const, detail: [{ path: 'characters.0.role', message: 'Required' }] };
    const retry = OPENAI_RETRY_POLICY.buildRetry({ messages: first, firstRaw: replyOf(quote), failure } as never).messages;
    expect(retry).toHaveLength(3);
    await expect(new GeminiRateLimiter().acquire(ENDPOINT_MODEL, conversationTokens(system, first))).resolves.toBeUndefined();
    await expect(new GeminiRateLimiter().acquire(ENDPOINT_MODEL, conversationTokens(system, retry))).resolves.toBeUndefined();
  });

  it('an endpoint with no saved TPM, or an unlimited (0) one, has no tpmLimit and sends both lists as given', () => {
    const body = 'a'.repeat(2000);
    for (const tpm of [undefined, 0]) {
      saveEndpoint(tpm);
      const capacity = resolveCapacity({ engine: 'openai', model: ENDPOINT_MODEL });
      expect(capacity.tpmLimit).toBeUndefined();
      const roster = enRoster(ROSTER_SIZE);
      const prior = enPrior(PRIOR_SIZE);
      const out = trimStage1CastToFit(capacity, roster, body, { seriesPrior: prior });
      expect(out.roster).toBe(roster);
      expect(out.seriesPrior).toBe(prior);
    }
  });

  it('a finite TPM that already fits the lists leaves them as the same arrays', () => {
    saveEndpoint(1_000_000);
    const capacity = resolveCapacity({ engine: 'openai', model: ENDPOINT_MODEL });
    const roster = enRoster(ROSTER_SIZE);
    const prior = enPrior(PRIOR_SIZE);
    const out = trimStage1CastToFit(capacity, roster, 'a'.repeat(2000), { seriesPrior: prior });
    expect(out.roster).toBe(roster);
    expect(out.seriesPrior).toBe(prior);
  });
});

/* #5881 pass 2 — the retry reserve is taken out of the LIST budget only; the section sizing then spent it again on a
   capacity whose per-request cap IS its TPM (an endpoint with a saved TPM, or Gemini at a lowered one). These drive the
   real resolver, the real splitter and the real runner retry policy, with ONE issue from parseAndValidate on a real
   broken reply, on chapters well past the 2000-char floor (the one length where the section cannot grow). */
describe('#5881 — the section sizing keeps the retry reserve', () => {
  const ENDPOINT_MODEL = 'openai:lab::qwen3-30b';
  const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'none', contextTokens: 131072 });
  const paragraphs = (sentence: string, chars: number) => {
    const para = sentence.repeat(Math.ceil(400 / sentence.length)).trim();
    return Array.from({ length: Math.ceil(chars / (para.length + 2)) }, () => para).join('\n\n').slice(0, chars);
  };
  const EN_SENTENCE = 'The watch walked the long night road and said little. ';
  const RU_SENTENCE = 'Дозор шёл по ночной дороге и почти не говорил. ';
  const EN_QUOTE = 'Anton said that the night was long and the watch was over. ';
  const RU_QUOTE = 'Антон сказал, что ночь была долгой, а дозор окончен. ';

  const retryEstimate = async (opts: {
    engine: 'gemini' | 'openai';
    model: string;
    lang: string;
    body: string;
    quote: string;
    roster: CharacterOutput[];
    prior: SeriesPriorCharacter[];
    brokenCharacters?: number;
  }) => {
    const capacity = resolveCapacity({ engine: opts.engine, model: opts.model });
    const charBudget = resolveStage1ChunkCharBudget(capacity, opts.body, opts.roster, 'stage-1', { seriesPrior: opts.prior });
    const section = splitBodyIntoChunks(opts.body, charBudget)[0];
    const sent = trimStage1CastToFit(capacity, opts.roster, opts.body, { seriesPrior: opts.prior });
    const system = buildSystemInstruction(await loadSkill('per_chapter_stage1'), opts.lang, 'per_chapter_stage1');
    const inbox = buildStage1ChapterInbox('m_5881', 'Book', { id: 1, title: 'Chapter', body: section }, sent.roster, sent.seriesPrior, 'Author');
    const first: ChatMessage[] = [{ role: 'user', content: inbox }];
    const firstRaw = opts.brokenCharacters ? replyOf(opts.quote, false, opts.brokenCharacters) : replyOf(opts.quote, true);
    const failure = parseAndValidate(firstRaw, stage1ChapterSchema);
    expect(failure.ok).toBe(false);
    if (failure.ok) throw new Error('unreachable');
    expect(failure.kind).toBe('schema-validation');
    if (failure.kind === 'schema-validation') expect(failure.detail).toHaveLength(opts.brokenCharacters ? opts.brokenCharacters * 2 : 1);
    const policy = opts.engine === 'gemini' ? GEMINI_RETRY_POLICY : OPENAI_RETRY_POLICY;
    const retry = policy.buildRetry({ messages: first, firstRaw, failure }).messages;
    expect(retry).toHaveLength(3);
    return { system, first, retry, tpm: resolveLimits(opts.model).tpm, sectionChars: section.length };
  };

  it.each([
    ['en', 6000],
    ['en', 20000],
    ['ru', 6000],
    ['ru', 20000],
  ] as const)('endpoint at a saved 16000 TPM, %s, %i-char chapter: the replayed retry clears acquire', async (lang, chars) => {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab], analyzerRateLimitsByModel: { [ENDPOINT_MODEL]: { tpm: 16_000 } } });
    const en = lang === 'en';
    const r = await retryEstimate({
      engine: 'openai',
      model: ENDPOINT_MODEL,
      lang,
      body: paragraphs(en ? EN_SENTENCE : RU_SENTENCE, chars),
      quote: en ? EN_QUOTE : RU_QUOTE,
      roster: (en ? enRoster : ruRoster)(ROSTER_SIZE),
      prior: (en ? enPrior : ruPrior)(PRIOR_SIZE),
    });
    expect(r.tpm).toBe(16_000);
    await expect(new GeminiRateLimiter().acquire(ENDPOINT_MODEL, conversationTokens(r.system, r.first))).resolves.toBeUndefined();
    await expect(new GeminiRateLimiter().acquire(ENDPOINT_MODEL, conversationTokens(r.system, r.retry))).resolves.toBeUndefined();
  });

  it('gemma at a lowered saved 12000 TPM, en, 20000-char chapter, prior 60: the replayed retry clears acquire', async () => {
    _setUserSettingsCacheForTest({ analyzerRateLimitsByModel: { [GEMMA]: { tpm: 12_000 } } });
    const r = await retryEstimate({
      engine: 'gemini',
      model: GEMMA,
      lang: 'en',
      body: paragraphs(EN_SENTENCE, 20000),
      quote: EN_QUOTE,
      roster: enRoster(ROSTER_SIZE),
      prior: enPrior(60),
    });
    expect(r.tpm).toBe(12_000);
    await expect(new GeminiRateLimiter().acquire(GEMMA, conversationTokens(r.system, r.first))).resolves.toBeUndefined();
    await expect(new GeminiRateLimiter().acquire(GEMMA, conversationTokens(r.system, r.retry))).resolves.toBeUndefined();
  });

  it('default gemma (16000 TPM, 12000 soft cap) sizes its section exactly as before: the reserve does not bind', () => {
    const capacity = resolveCapacity({ engine: 'gemini', model: GEMMA });
    const body = paragraphs(EN_SENTENCE, 20000);
    const roster = enRoster(ROSTER_SIZE);
    const prior = enPrior(60);
    const unchanged = 6622; // the budget on main, before the section saw the reserve
    expect(resolveStage1ChunkCharBudget(capacity, body, roster, 'stage-1', { seriesPrior: prior })).toBe(unchanged);
  });
});

/* #5881 pass 2 finding B (owner decision 2026-12-15: cap the issue list). The reviewer's repro: default gemma, roster 20
   + prior 200, the 4103-char E112-size reply and a REAL 12-issue failure from parseAndValidate. Uncapped, the correction
   alone was ~625 tokens and the retry was 16187 against the 16000 TPM (RequestExceedsTpmError, chapter dropped). */
describe('#5881 — a many-issue validation failure still clears the replayed retry', () => {
  const ENDPOINT_MODEL = 'openai:lab::qwen3-30b';
  const lab = analyzerEndpointSchema.parse({ id: 'lab', name: 'Lab', baseUrl: 'http://127.0.0.1:8080/v1', gpu: 'none', contextTokens: 131072 });
  const paragraphs = (sentence: string, chars: number) => {
    const para = sentence.repeat(Math.ceil(400 / sentence.length)).trim();
    return Array.from({ length: Math.ceil(chars / (para.length + 2)) }, () => para).join('\n\n').slice(0, chars);
  };
  const cases = {
    en: { sentence: 'The watch walked the long night road and said little. ', quote: 'Anton said that the night was long and the watch was over. ', roster: enRoster, prior: enPrior },
    ru: { sentence: 'Дозор шёл по ночной дороге и почти не говорил. ', quote: 'Антон сказал, что ночь была долгой, а дозор окончен. ', roster: ruRoster, prior: ruPrior },
  } as const;

  const retryFor = async (engine: 'gemini' | 'openai', model: string, lang: 'en' | 'ru', chars: number) => {
    const c = cases[lang];
    const body = paragraphs(c.sentence, chars);
    const capacity = resolveCapacity({ engine, model });
    const charBudget = resolveStage1ChunkCharBudget(capacity, body, c.roster(ROSTER_SIZE), 'stage-1', { seriesPrior: c.prior(PRIOR_SIZE) });
    const section = splitBodyIntoChunks(body, charBudget)[0];
    const sent = trimStage1CastToFit(capacity, c.roster(ROSTER_SIZE), body, { seriesPrior: c.prior(PRIOR_SIZE) });
    const system = buildSystemInstruction(await loadSkill('per_chapter_stage1'), lang, 'per_chapter_stage1');
    const inbox = buildStage1ChapterInbox('m_5881b', 'Book', { id: 1, title: 'Chapter', body: section }, sent.roster, sent.seriesPrior, 'Author');
    const first: ChatMessage[] = [{ role: 'user', content: inbox }];
    const firstRaw = replyOf(c.quote, false, 6);
    const failure = parseAndValidate(firstRaw, stage1ChapterSchema);
    if (failure.ok || failure.kind !== 'schema-validation') throw new Error('expected a schema failure');
    expect(failure.detail).toHaveLength(12); // the reviewer's 6 characters x (role + color)
    const policy = engine === 'gemini' ? GEMINI_RETRY_POLICY : OPENAI_RETRY_POLICY;
    const retry = policy.buildRetry({ messages: first, firstRaw, failure }).messages;
    expect(retry).toHaveLength(3);
    return { system, first, retry };
  };

  it.each([
    ['en', 20000],
    ['ru', 20000],
    ['en', 6000],
    ['ru', 6000],
  ] as const)('default gemma 16000 TPM, %s, %i-char chapter, 12 real issues: the retry clears acquire', async (lang, chars) => {
    const r = await retryFor('gemini', GEMMA, lang, chars);
    await expect(new GeminiRateLimiter().acquire(GEMMA, conversationTokens(r.system, r.first))).resolves.toBeUndefined();
    await expect(new GeminiRateLimiter().acquire(GEMMA, conversationTokens(r.system, r.retry))).resolves.toBeUndefined();
  });

  it.each([
    ['en', 20000],
    ['ru', 20000],
  ] as const)('endpoint at a saved 16000 TPM, %s, %i-char chapter, 12 real issues: the retry clears acquire', async (lang, chars) => {
    _setUserSettingsCacheForTest({ analyzerEndpoints: [lab], analyzerRateLimitsByModel: { [ENDPOINT_MODEL]: { tpm: 16_000 } } });
    const r = await retryFor('openai', ENDPOINT_MODEL, lang, chars);
    await expect(new GeminiRateLimiter().acquire(ENDPOINT_MODEL, conversationTokens(r.system, r.first))).resolves.toBeUndefined();
    await expect(new GeminiRateLimiter().acquire(ENDPOINT_MODEL, conversationTokens(r.system, r.retry))).resolves.toBeUndefined();
  });
});
