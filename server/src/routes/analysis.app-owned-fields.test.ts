/* #7116 - a model reply that sets fields only the user or the app may set, through the main
   analysis job: a stub transport returns the raw text, the real StageRunner and TransportAnalyzer
   check it. Shared mocks and fixtures: __test-helpers__/analysis-single-matcher.ts. */
import {
  mkSibling,
  LOADED_BOX_TIMEOUT_MS,
  setupSingleMatcher,
} from './__test-helpers__/analysis-single-matcher.js';
import { describe, it, expect, afterEach, beforeEach, afterAll } from 'vitest';
import { readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NARR,
  cleanupBook,
  mkApp,
  mkBook,
  phase0,
  putCast,
  readCast,
  readSuggestions,
  resetHarness,
  run,
  type HarnessBook,
  type Row,
} from './__test-helpers__/analysis-job-harness.js';
import { StageRunner, identitySchemaAdapter } from '../analyzer/runner/stage-runner.js';
import { TransportAnalyzer } from '../analyzer/runner/transport-analyzer.js';
import { OLLAMA_RETRY_POLICY } from '../analyzer/runner/retry-policy.js';
import type { ChatTransport } from '../analyzer/runner/transport.js';
import type { Analyzer } from '../analyzer/index.js';

setupSingleMatcher();

const BODY_PELL = 'The hall was quiet.\n\nNothing moved.';
const HANDOFF_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'handoff');

/** A Phase-0 analyzer whose stage-1 replies are `characters` as raw text. */
function replying(characters: Row[]): Analyzer {
  const text = JSON.stringify({ characters: [NARR, ...characters] });
  const transport: ChatTransport = {
    kind: 'ollama',
    model: 'stub:1',
    send: async () => ({ text, reasoningSeen: false, finish: 'stop', receivedBytes: text.length }),
  };
  const real = new TransportAnalyzer(
    new StageRunner({
      transport,
      policy: OLLAMA_RETRY_POLICY,
      settings: () => ({ structuredOutput: 'schema', maxOutputTokens: undefined }),
      adaptSchema: identitySchemaAdapter,
    }),
  );
  return { ...phase0([]), runStage1Chapter: real.runStage1Chapter.bind(real) };
}

const found = (id: string, gender: string, over: Row = {}): Row => ({
  id,
  name: 'Pell Arden',
  role: 'lead',
  color: '#111111',
  gender,
  evidence: [{ quote: 'The hall was quiet' }],
  ...over,
});

describe('#7116: app-owned fields in a stage-1 reply', { timeout: LOADED_BOX_TIMEOUT_MS }, () => {
  const orig = process.env.STAGE2_COVERAGE_RETRIES;
  const books: HarnessBook[] = [];
  const siblings: string[] = [];
  const seed = (cast: Row[] = []): HarnessBook => {
    const b = mkBook(cast, undefined, BODY_PELL);
    books.push(b);
    return b;
  };
  const analyse = (b: HarnessBook, rows: Row[]) =>
    run(
      b.manuscriptId,
      b.bookDir,
      'main',
      { roster: [], speakerId: rows.map((r) => String(r.id)) },
      { phase0: replying(rows) },
    );
  const entries = (b: HarnessBook) => readCast(b.bookDir).filter((c) => c.id !== 'narrator');

  beforeEach(() => {
    process.env.STAGE2_COVERAGE_RETRIES = '0';
  });
  afterEach(async () => {
    resetHarness();
    for (const d of siblings.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    for (const b of books.splice(0)) await cleanupBook(b);
    if (orig === undefined) delete process.env.STAGE2_COVERAGE_RETRIES;
    else process.env.STAGE2_COVERAGE_RETRIES = orig;
  });
  /* The runner writes each prompt and reply under the handoff folder. */
  afterAll(() => {
    for (const box of ['inbox', 'outbox']) {
      const dir = join(HANDOFF_ROOT, box);
      for (const f of readdirSync(dir)) {
        if (f.startsWith('t4031-')) rmSync(join(dir, f), { force: true });
      }
    }
  });

  it('a made-up voiceStyle, matchedFrom and voiceId do not reach cast.json', async () => {
    const b = seed();
    await analyse(b, [
      found('pell', 'male', {
        voiceStyle: 'made-up style',
        matchedFrom: { bookTitle: 'Nowhere', confidence: 1 },
        voiceId: 'made-up-voice',
      }),
    ]);
    expect(entries(b).map((c) => c.id)).toEqual(['pell']);
    expect(entries(b)[0].voiceStyle).toBeUndefined();
    expect(entries(b)[0].matchedFrom).toBeUndefined();
    expect(entries(b)[0].voiceId).toBeUndefined();
  });

  it('two entries of one name get no merge suggestion because of a made-up voice', async () => {
    const b = seed();
    const rows = [found('pell-a', 'male', { voiceStyle: 'made-up style' })];
    await analyse(b, rows);
    /* The user then has a second entry of that name, with a persona and a voice of their own. A
       stored made-up persona on the first would read as a second, different voice (#7033). */
    const own = { voiceState: 'tuned', voiceStyle: 'gruff', overrideTtsVoices: { qwen: { name: 'own-voice' } } };
    const saved = await putCast(mkApp(), b.bookId, [
      ...readCast(b.bookDir),
      { id: 'pell-b', name: 'Pell Arden', gender: 'male', role: 'lead', color: '#222222', ...own },
    ]);
    expect(saved.status).toBe(200);
    await analyse(b, rows);
    expect(readSuggestions(b.bookDir)).toEqual([]);
    expect(entries(b)).toHaveLength(1);
    expect(entries(b)[0]).toMatchObject(own);
  });

  it('the series link and reused voice the server writes are still there', async () => {
    const b = seed();
    const earlier = mkSibling(
      b,
      [
        {
          id: 'pell',
          name: 'Pell Arden',
          gender: 'male',
          voiceState: 'tuned',
          voiceId: 'pell',
          overrideTtsVoices: { qwen: { name: 'earlier-voice' } },
        },
      ],
      siblings,
    );
    await analyse(b, [
      found('pell', 'male', { matchedFrom: { bookTitle: 'Nowhere', confidence: 1 }, voiceId: 'made-up-voice' }),
    ]);
    expect(entries(b)[0]).toMatchObject({
      matchedFrom: { bookId: earlier, characterId: 'pell', bookTitle: 'Book One' },
      voiceId: 'pell',
      voiceState: 'reused',
      overrideTtsVoices: { qwen: { name: 'earlier-voice' } },
    });
  });
});
