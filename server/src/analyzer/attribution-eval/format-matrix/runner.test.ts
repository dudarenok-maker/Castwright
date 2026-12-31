import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { INBOX, OUTBOX, writeInbox } from '../../../handoff/protocol.js';
import { AnalyzerInvalidOutputError, LocalUnreachableError } from '../../errors.js';
import { DailyQuotaExhaustedError } from '../../rate-limit.js';
import type { Analyzer, StageCall } from '../../types.js';
import { OLLAMA_RETRY_POLICY } from '../../runner/retry-policy.js';
import { identitySchemaAdapter, StageRunner } from '../../runner/stage-runner.js';
import { TransportAnalyzer } from '../../runner/transport-analyzer.js';
import type { ChatTransport } from '../../runner/transport.js';
import { CallSession, wrapAnalyzer, type SavedCall } from './reuse.js';
import {
  buildHash,
  callsPath,
  halfOf,
  HeaderMismatchError,
  readHalfway,
  rosterPassages,
  ManifestSchema,
  readJsonl,
  repliesPath,
  resultsPath,
  runMatrix,
  sha256,
  statusOf,
  workList,
  type Halfway,
  type Lists,
  type Passage,
  type ResultLine,
  type RunOptions,
} from './runner.js';

/* Invented text. */
const BODY = [
  '"We have no lamp tonight," said Ada.',
  '',
  '"Then we row in the dark," said Bram.',
  '',
  'The ferry left the quay a little after seven.',
].join('\n');

const ROSTER = JSON.stringify({
  characters: [
    { id: 'ada', name: 'Ada', gender: 'female' },
    { id: 'bram', name: 'Bram', gender: 'male' },
  ],
});

const passage = (id: string, group: Passage['group'] = 'en', language = 'en'): Passage => ({
  id,
  group,
  language,
  bookId: `book-${id}`,
  sha256: sha256(BODY),
  roster: 'r1',
});

/* One sentence per paragraph is enough for the coverage check. */
const FULL_REPLY = {
  sentences: [
    { id: 1, chapterId: 1, characterId: 'ada', text: '"We have no lamp tonight,"' },
    { id: 2, chapterId: 1, characterId: 'narrator', text: 'said Ada.' },
    { id: 3, chapterId: 1, characterId: 'bram', text: '"Then we row in the dark,"' },
    { id: 4, chapterId: 1, characterId: 'narrator', text: 'said Bram.' },
    { id: 5, chapterId: 1, characterId: 'narrator', text: 'The ferry left the quay a little after seven.' },
  ],
};

/* Answers each numbered unit line with its own first word. */
function unitsReply(unitLines: string) {
  const speakers = ['ada', 'narrator', 'bram', 'narrator', 'narrator'];
  const lines = unitLines.split('\n').filter(Boolean);
  return {
    u: lines.map((line, i) => {
      const [, n, text] = /^(\d+): (.*)$/.exec(line)!;
      return [Number(n), /[\p{L}']+/u.exec(text)![0], speakers[i] ?? 'narrator'] as [number, string, string];
    }),
  };
}

/** `fail` may throw for a call; `log` holds one entry per call, "<passage> <shape>". */
function mockAnalyzer(log: string[], fail?: (entry: string) => void): Analyzer {
  const send = <T>(manuscriptId: string, shape: string, call: StageCall, reply: T): T => {
    const entry = `${manuscriptId.replace('fmt6180-', '')} ${shape}`;
    log.push(entry);
    const text = JSON.stringify(reply);
    call.onChunk?.({ receivedBytes: 4, receivedText: text.slice(0, 4), sinceLastChunkMs: 0, elapsedMs: 0 });
    call.onChunk?.({ receivedBytes: text.length, receivedText: text, sinceLastChunkMs: 0, elapsedMs: 0 });
    fail?.(entry);
    call.onUsage?.({ usage: { outputTokens: 7 }, kind: 'ollama', model: 'm' });
    return reply;
  };
  return {
    runStage2Chapter: async (m: string, _c: number, _p: string, call: StageCall) =>
      send(m, 'full', call, FULL_REPLY),
    runStage2ChapterUnits: async (m: string, _c: number, _p: string, call: StageCall) =>
      send(m, 'units', call, unitsReply(call.inputBody!)),
  } as Partial<Analyzer> as Analyzer;
}

let dir: string;
let log: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'format-matrix-'));
  log = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const lists = (...manifest: Passage[]): Lists => ({ manifest, pilot: [] });

function options(over: Partial<RunOptions> = {}): RunOptions {
  return {
    engine: 'local',
    group: 'all',
    lists: lists(passage('a', 'other'), passage('b', 'other')),
    resultsDir: dir,
    maxMinutes: 60,
    analyzer: mockAnalyzer(log),
    capacity: { family: 'context', contextTokens: 32_768, maxOutputTokens: 8192 },
    header: { build: 'b1', model: 'm', contextSize: 32_768, reasoning: 'off', structuredOutput: 'schema' },
    promptHashes: async (language) => ({ full: `full-${language}`, units: `units-${language}` }),
    readPassage: () => BODY,
    readRoster: () => ROSTER,
    log: () => {},
    ...over,
  };
}

const results = () => readJsonl<ResultLine>(resultsPath(dir, 'local', 'all'));
const armsOf = (lines: ResultLine[]) => lines.map((l) => `${l.passageId} ${l.arm} ${l.status}`);
/* A clock that moves one minute on each reading. */
const minuteClock = () => {
  let t = 0;
  return () => (t += 60_000);
};

describe('runMatrix', () => {
  it('runs each passage once per format, alternating which goes first', async () => {
    const summary = await runMatrix(options());

    expect(summary).toEqual({ stopped: 'done', ok: 4, failed: 0, left: 0 });
    expect(log).toEqual(['a full', 'a units', 'b units', 'b full']);
    const [full, units] = results();
    expect(full.sentences!.map((s) => s.characterId)).toEqual(['ada', 'narrator', 'bram', 'narrator', 'narrator']);
    expect(units.sentences!.map((s) => s.characterId)).toEqual(['ada', 'narrator', 'bram', 'narrator', 'narrator']);
    expect([full.shortCalls, units.shortCalls, units.fallbacks]).toEqual([0, 1, []]);
    expect(units.calls).toEqual([{ shape: 'units', usage: { outputTokens: 7 } }]);
    expect(units.header).toEqual({
      build: 'b1',
      model: 'm',
      contextSize: 32_768,
      reasoning: 'off',
      structuredOutput: 'schema',
      promptHashes: { full: 'full-en', units: 'units-en' },
    });
  });

  it('stops at the time limit and a restart continues without repeating a finished arm', async () => {
    const first = await runMatrix(options({ maxMinutes: 5, now: minuteClock() }));
    expect(first.stopped).toBe('time-limit');
    expect(first.ok).toBeGreaterThan(0);
    expect(first.ok).toBeLessThan(4);
    const ran = log.length;

    const second = await runMatrix(options());
    expect(second).toEqual({ stopped: 'done', ok: 4 - ran, failed: 0, left: 0 });
    expect(log).toEqual(['a full', 'a units', 'b units', 'b full']);

    const third = await runMatrix(options());
    expect(third).toEqual({ stopped: 'done', ok: 0, failed: 0, left: 0 });
    expect(log).toHaveLength(4);
  });

  it('refuses a result file made with another set-up, before any call', async () => {
    await runMatrix(options({ maxMinutes: 3, now: minuteClock() }));
    const ran = log.length;
    const base = options();
    const changed: Array<Partial<RunOptions>> = [
      { header: { ...base.header, build: 'b2' } },
      { header: { ...base.header, model: 'other' } },
      { header: { ...base.header, contextSize: 8192 } },
      { promptHashes: async () => ({ full: 'full-en', units: 'changed' }) },
      { readRoster: () => ROSTER.replace('female', 'neutral') },
    ];
    for (const over of changed) {
      await expect(runMatrix(options(over))).rejects.toBeInstanceOf(HeaderMismatchError);
    }
    expect(log).toHaveLength(ran);
  });

  it('refuses a passage text that does not match the manifest', async () => {
    await expect(runMatrix(options({ readPassage: () => `${BODY} ` }))).rejects.toThrow(/does not match/);
    expect(log).toEqual([]);
  });

  it('tries a failed arm once more on the next start, then gives it up', async () => {
    const analyzer = mockAnalyzer(log, (entry) => {
      if (entry === 'a full') throw new Error('boom');
    });

    expect(await runMatrix(options({ analyzer }))).toEqual({ stopped: 'done', ok: 3, failed: 1, left: 1 });
    expect(log.filter((e) => e === 'a full')).toHaveLength(1);
    expect(statusOf(dir, 'local', options().lists)[3]).toMatchObject({ ok: 3, failed: 0, left: 1, retrying: 1 });

    expect(await runMatrix(options({ analyzer }))).toEqual({ stopped: 'done', ok: 0, failed: 1, left: 0 });
    expect(await runMatrix(options({ analyzer }))).toEqual({ stopped: 'done', ok: 0, failed: 0, left: 0 });
    expect(log.filter((e) => e === 'a full')).toHaveLength(2);
    expect(results().filter((l) => l.status === 'failed').map((l) => [l.reason, l.message])).toEqual([
      ['Error', 'boom'],
      ['Error', 'boom'],
    ]);
    expect(statusOf(dir, 'local', options().lists)[3]).toMatchObject({ ok: 3, failed: 1, left: 0 });
  });

  it('ends cleanly with the reset time when the daily quota is used up', async () => {
    const resetAt = new Date('2026-12-26T08:00:00.000Z');
    const analyzer = mockAnalyzer(log, (entry) => {
      if (entry === 'a units') throw new DailyQuotaExhaustedError('gemini-x', resetAt);
    });

    expect(await runMatrix(options({ analyzer }))).toEqual({
      stopped: 'daily-quota',
      resetAt: '2026-12-26T08:00:00.000Z',
      ok: 1,
      failed: 0,
      left: 3,
    });
    expect(log).toEqual(['a full', 'a units']);
    expect(armsOf(results())).toEqual(['a full ok']);
  });

  it('stops at once when the graphics card is lost and marks nothing failed', async () => {
    let card = true;
    const analyzer = mockAnalyzer(log, (entry) => {
      if (entry !== 'a units') return;
      card = false;
      throw new Error('CUDA error');
    });

    const summary = await runMatrix(options({ analyzer, gpuOk: () => card }));

    expect(summary).toEqual({ stopped: 'gpu-lost', ok: 1, failed: 0, left: 3 });
    expect(log).toEqual(['a full', 'a units']);
    expect(armsOf(results())).toEqual(['a full ok']);
  });

  it('does not keep the result of an arm during which the card was lost', async () => {
    let card = true;
    const analyzer = mockAnalyzer(log, () => {
      card = false;
    });

    const summary = await runMatrix(options({ analyzer, gpuOk: () => card }));

    expect(summary).toEqual({ stopped: 'gpu-lost', ok: 0, failed: 0, left: 4 });
    expect(results()).toEqual([]);
  });

  it('stops without a failed arm when the engine cannot be reached', async () => {
    const analyzer = mockAnalyzer(log, () => {
      throw new LocalUnreachableError('down');
    });

    expect((await runMatrix(options({ analyzer }))).stopped).toBe('engine-unreachable');
    expect(results()).toEqual([]);
  });

  it('saves the raw reply of every call, fallback and failed calls included', async () => {
    const analyzer = mockAnalyzer(log, (entry) => {
      if (entry === 'a units') throw new AnalyzerInvalidOutputError('ollama', 'm', '2-ch1', 'bad', 'schema');
    });

    await runMatrix(options({ analyzer, lists: lists(passage('a', 'other')) }));

    const replies = readJsonl<{ arm: string; shape: string; text: string; complete: boolean }>(
      repliesPath(dir, 'local', 'all'),
    );
    expect(replies.map((r) => [r.arm, r.shape, r.complete])).toEqual([
      ['full', 'full', true],
      ['units', 'units', false],
      ['units', 'full', true],
    ]);
    expect(replies[0].text).toBe(JSON.stringify(FULL_REPLY));
    expect(replies[1].text).toMatch(/^\{"u":/);
    expect(replies[2].text).toBe(JSON.stringify(FULL_REPLY));
    expect(results()[1]).toMatchObject({ arm: 'units', status: 'ok', shortCalls: 1, fallbacks: ['invalid-output'] });
  });

  it('stops when the short arm never asks for units, and records nothing for it', async () => {
    /* A language with no quote rules is answered with full text in both arms. */
    const list = lists(passage('a', 'other', 'fi'), passage('b', 'other'));

    await expect(runMatrix(options({ lists: list }))).rejects.toThrow(/made no short call/);

    expect(log).toEqual(['a full', 'a full']);
    expect(armsOf(results())).toEqual(['a full ok']);
  });

  it('leaves no passage in the handoff folders, which sit inside the checkout', async () => {
    const inner = mockAnalyzer(log);
    let written = 0;
    const analyzer = {
      ...inner,
      runStage2Chapter: async (m: string, c: number, p: string, call: StageCall) => {
        await writeInbox(m, '2-ch1', p);
        written++;
        return inner.runStage2Chapter(m, c, p, call);
      },
    } as Analyzer;

    await runMatrix(options({ analyzer, lists: lists(passage('handoff-check', 'other')) }));

    expect(written).toBe(1);
    for (const folder of [INBOX, OUTBOX]) {
      expect(readdirSync(folder).filter((n) => n.startsWith('fmt6180-handoff-check'))).toEqual([]);
    }
  });

  it('changes the build hash with the analyzer code and not with tests or the eval harness', () => {
    const file = (path: string, text: string) => {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    file('analyzer/a.ts', 'one');
    file('handoff/schemas.ts', 's');
    file('config/registry.ts', 'r');
    file('routes/analysis.ts', 'x');
    file('parsers/audio-tags.ts', 't');
    const before = buildHash(dir);

    file('analyzer/a.test.ts', 'test');
    file('analyzer/attribution-eval/format-matrix/manifest.json', '{}');
    file('analyzer/attribution-eval/scorer.ts', 'score');
    file('routes/other.ts', 'other');
    file('analyzer/a.ts', 'one\r\n');
    file('analyzer/a.ts', 'one');
    expect(buildHash(dir)).toBe(before);

    file('analyzer/a.ts', 'two');
    expect(buildHash(dir)).not.toBe(before);
  });

  it('keeps the pilot in files of its own', async () => {
    const both: Lists = { manifest: [passage('a', 'other')], pilot: [passage('p', 'other')] };

    await runMatrix(options({ group: 'pilot', lists: both }));

    expect(log).toEqual(['p full', 'p units']);
    expect(results()).toEqual([]);
    expect(readFileSync(resultsPath(dir, 'local', 'pilot'), 'utf8').trim().split('\n')).toHaveLength(2);
  });
});

describe('workList and statusOf', () => {
  const english = Array.from({ length: 20 }, (_, i) => passage(`e${i}`));
  const sample: Lists = {
    manifest: [...english, passage('c', 'contemporary'), passage('d', 'other', 'de')],
    pilot: [passage('p')],
  };

  it('puts the labelled English in `en` and the rest, contemporary English too, in `other`', () => {
    const ids = (group: Parameters<typeof workList>[1]) => [...new Set(workList(sample, group, 'local').map((w) => w.passage.id))];
    expect(ids('en')).toEqual(english.map((p) => p.id));
    expect(ids('other')).toEqual(['c', 'd']);
    expect(ids('all')).toEqual([...english.map((p) => p.id), 'c', 'd']);
    expect(ids('pilot')).toEqual(['p']);
  });

  it('runs ten English passages spread over the sample a second time, last, on the local model only', () => {
    const repeats = workList(sample, 'en', 'local').filter((w) => w.pass === 2);
    expect(repeats).toHaveLength(20);
    expect([...new Set(repeats.map((w) => w.passage.id))]).toEqual(
      [0, 2, 4, 6, 8, 10, 12, 14, 16, 18].map((i) => `e${i}`),
    );
    expect(workList(sample, 'en', 'local').slice(40)).toEqual(repeats);
    expect(workList(sample, 'en', 'gemini').filter((w) => w.pass === 2)).toEqual([]);
    expect(workList(sample, 'en', 'gemini')).toHaveLength(40);
  });

  it('counts what is left for each group', () => {
    expect(statusOf(dir, 'gemini', sample).map((s) => [s.group, s.passages, s.arms, s.left])).toEqual([
      ['pilot', 1, 2, 2],
      ['en', 20, 40, 40],
      ['other', 2, 4, 4],
      ['all', 22, 44, 44],
      ['first half', 12, 24, 24],
      ['rest', 10, 20, 20],
    ]);
  });
});

/* Six books of German, five passages each, and in each the last two are long by
   turns, so that 9 of 30 are long; 12 labelled English passages of three books;
   two contemporary ones. */
const german = Array.from({ length: 30 }, (_, i) => ({
  ...passage(`de${i}`, 'other', 'de'),
  bookId: `de-book-${Math.floor(i / 5)}`,
  long: i % 5 === 4 || (i % 5 === 3 && i < 15),
}));
const labelled = Array.from({ length: 12 }, (_, i) => ({
  ...passage(`en${i}`),
  bookId: `en-book-${i % 3}`,
  long: i < 3,
}));
const halved = [...labelled, passage('c1', 'contemporary'), passage('c2', 'contemporary'), ...german];
const halvedLists: Lists = { manifest: halved, pilot: [passage('p')] };
const idsOf = (work: ReturnType<typeof workList>) => [...new Set(work.map((w) => w.passage.id))];
const firstOf = (list: Passage[]) => list.filter((p) => halfOf(halved, p) === 'first');

describe('halfOf', () => {
  it('takes one passage from each book in turn until half the group is reached', () => {
    const first = firstOf(german);
    expect(first).toHaveLength(15);
    const perBook = new Map<string, number>();
    for (const p of first) perBook.set(p.bookId, (perBook.get(p.bookId) ?? 0) + 1);
    expect([...perBook.values()].sort()).toEqual([2, 2, 2, 3, 3, 3]);
    expect(firstOf(labelled)).toHaveLength(6);
    expect(new Set(firstOf(labelled).map((p) => p.bookId)).size).toBe(3);
  });

  it('keeps the share of long passages within 10 points of the group', () => {
    const long = firstOf(german).filter((p) => p.long).length;
    /* 10 points of 15 passages is 1.5. */
    expect(Math.abs(long - (15 * 9) / 30)).toBeLessThanOrEqual(1.5);
  });

  it('puts every contemporary passage in the first half and answers the same every time', () => {
    expect(halfOf(halved, halved[12])).toBe('first');
    expect(halfOf(halved, halved[13])).toBe('first');
    const answers = halved.map((p) => halfOf(halved, p));
    expect(halved.map((p) => halfOf(structuredClone(halved), p))).toEqual(answers);
  });

  it('refuses a group whose half cannot hold both rules, with the counts', () => {
    const lopsided = Array.from({ length: 8 }, (_, i) => ({
      ...passage(`x${i}`, 'other', 'de'),
      bookId: i === 0 ? 'only-long' : 'standard',
      long: i === 0,
    }));
    expect(() => halfOf(lopsided, lopsided[0])).toThrow(/2 books, 1 long of 4 passages against 1 of 8/);
  });
});

describe('the halves of a run', () => {
  const halfway: Halfway = { local: { de: 'on' }, gemini: { de: 'undecided', en: 'undecided' } };

  it('runs only the first half, each passage in the order it has in the whole manifest', () => {
    const whole = workList(halvedLists, 'all', 'gemini');
    const first = workList(halvedLists, 'all', 'gemini', 'first');
    expect(idsOf(first)).toEqual(firstOf(halved).map((p) => p.id));
    const ids = new Set(idsOf(first));
    expect(first).toEqual(whole.filter((w) => ids.has(w.passage.id)));
  });

  it('does not halve local English, which keeps its repeats', () => {
    const first = workList(halvedLists, 'en', 'local', 'first');
    expect(first).toEqual(workList(halvedLists, 'en', 'local'));
    expect(first.some((w) => w.pass === 2)).toBe(true);
    expect(workList(halvedLists, 'en', 'local', 'rest', { local: { en: 'undecided' } })).toEqual([]);
  });

  it('runs the rest only of what the check left undecided on that engine', () => {
    const rest = (engine: 'local' | 'gemini') => idsOf(workList(halvedLists, 'all', engine, 'rest', halfway));
    const otherHalf = halved.filter((p) => halfOf(halved, p) === 'rest');
    expect(rest('gemini')).toEqual(otherHalf.map((p) => p.id));
    expect(rest('local')).toEqual([]);
    expect(idsOf(workList(halvedLists, 'all', 'gemini', 'rest', { gemini: { de: 'off' } }))).toEqual([]);
  });

  it('counts each half in the status, the rest as the check leaves it', () => {
    const halves = (over?: Halfway) =>
      statusOf(dir, 'local', halvedLists, over)
        .slice(4)
        .map((s) => [s.group, s.passages, s.arms]);
    /* 12 English, 2 contemporary, 15 German; 10 English repeats, two arms each. */
    expect(halves()).toEqual([
      ['first half', 29, 78],
      ['rest', 15, 30],
    ]);
    expect(halves(halfway)[1]).toEqual(['rest', 0, 0]);
  });

  it('refuses the rest before the halfway check, and halves of the pilot', async () => {
    const over = { lists: halvedLists, engine: 'gemini' as const };
    await expect(runMatrix(options({ ...over, half: 'rest' }))).rejects.toThrow(/halfway\.json is missing/);
    await expect(runMatrix(options({ ...over, half: 'rest', halfway }))).rejects.toThrow(
      /of build 348808911e5ce52b/,
    );
    await expect(runMatrix(options({ ...over, half: 'first', group: 'pilot' }))).rejects.toThrow(/not halved/);
    expect(log).toEqual([]);
  });

  it('refuses the rest where only a language left out of the check remains', async () => {
    const over = { lists: halvedLists, engine: 'gemini' as const, half: 'rest' as const };
    const left: Halfway = { build: 'b1', gemini: { en: 'off' } };
    await expect(runMatrix(options({ ...over, halfway: left }))).rejects.toThrow(
      'gemini de: not measured at halfway, so there is no rest to run',
    );
    expect(log).toEqual([]);
  });

  it('runs the undecided rest and names a language left out of the check', async () => {
    const said: string[] = [];
    await runMatrix(
      options({
        lists: halvedLists,
        engine: 'gemini',
        half: 'rest',
        halfway: { build: 'b1', gemini: { en: 'undecided' } },
        log: (line) => said.push(line),
      }),
    );
    expect(said).toContain('[format-matrix] gemini de: not measured at halfway, so there is no rest to run');
    expect(log.length).toBeGreaterThan(0);
    expect(log.some((e) => e.startsWith('de'))).toBe(false);
  });

  it('passes the half on to the run', async () => {
    const list = lists(...german);
    await runMatrix(options({ lists: list, half: 'first' }));
    expect(new Set(log.map((e) => e.split(' ')[0]))).toEqual(
      new Set(german.filter((p) => halfOf(german, p) === 'first').map((p) => p.id)),
    );
  });

  it('makes rosters for a half, the rest where either engine is undecided', () => {
    const ids = (list: Passage[]) => list.map((p) => p.id);
    const otherHalf = ids(halved.filter((p) => halfOf(halved, p) === 'rest' && p.language === 'de'));
    expect(ids(rosterPassages(halved, 'first'))).toEqual(ids(firstOf(halved)));
    expect(ids(rosterPassages(halved, 'rest', { local: { de: 'undecided' }, gemini: { de: 'on' } }))).toEqual(otherHalf);
    expect(ids(rosterPassages(halved, 'rest', { local: { de: 'on' } }))).toEqual([]);
    expect(() => rosterPassages(halved, 'rest')).toThrow(/halfway\.json is missing/);
  });

  it('reads halfway.json, and refuses another shape', () => {
    const path = join(dir, 'halfway.json');
    expect(readHalfway(path)).toBeUndefined();
    writeFileSync(path, JSON.stringify(halfway));
    expect(readHalfway(path)).toEqual(halfway);
    for (const bad of [{ openai: { de: 'on' } }, { local: { de: 'maybe' } }]) {
      writeFileSync(path, JSON.stringify(bad));
      expect(() => readHalfway(path)).toThrow();
    }
  });
});

describe('ManifestSchema', () => {
  it('refuses two passages with one id', () => {
    expect(ManifestSchema.safeParse({ passages: [passage('a'), passage('a')] }).success).toBe(false);
  });
});

describe('runMatrix with saved replies (#6180)', () => {
  /* The real stage runner over an invented engine, so that prompts, validation and
     the parser are the app's own. */
  function engine(sent: string[]) {
    const transport: ChatTransport = {
      kind: 'ollama',
      model: 'm',
      send: async (req) => {
        const units = JSON.stringify(req.structuredOutput).includes('"u"');
        sent.push(units ? 'units' : 'full');
        const lines = req.messages[0].content.match(/^\d+: .*$/gm) ?? [];
        const text = JSON.stringify(units ? unitsReply(lines.join('\n')) : FULL_REPLY);
        return {
          text,
          reasoningSeen: false,
          finish: 'stop',
          usage: { outputTokens: 7 },
          receivedBytes: text.length,
        };
      },
    };
    return new TransportAnalyzer(
      new StageRunner({
        transport,
        policy: OLLAMA_RETRY_POLICY,
        settings: () => ({ structuredOutput: 'schema', maxOutputTokens: -1, reasoning: 'off' }),
        adaptSchema: identitySchemaAdapter,
      }),
    );
  }

  function build(name: string, sources: string[], offline: boolean, over: Partial<RunOptions> = {}) {
    const sent: string[] = [];
    let clock = 0;
    const calls = new CallSession({
      engine: 'local',
      model: 'm',
      contextSize: 32_768,
      transport: 't',
      outputCap: (req) => req.maxOutputTokens,
      build: name,
      sources: sources.map((s) => readJsonl<SavedCall>(callsPath(join(dir, s), 'local'))),
      offline,
      now: () => (clock += 500),
    });
    const base = options(over);
    return {
      sent,
      run: () =>
        runMatrix({
          ...base,
          resultsDir: join(dir, name),
          header: { ...base.header, build: name },
          analyzer: wrapAnalyzer(engine(sent), calls),
          calls,
        }),
      results: () => readJsonl<ResultLine>(resultsPath(join(dir, name), 'local', 'all')),
      saved: () => readJsonl<SavedCall>(callsPath(join(dir, name), 'local')),
    };
  }

  it('builds another build’s results from saved replies, calling nothing', async () => {
    const first = build('b1', [], false);
    await first.run();
    expect(first.sent).toHaveLength(4);

    const second = build('b2', ['b1'], true);
    const summary = await second.run();

    expect(summary).toEqual({ stopped: 'done', ok: 4, failed: 0, left: 0 });
    expect(second.sent).toEqual([]);
    expect(second.results().map((l) => l.sentences)).toEqual(first.results().map((l) => l.sentences));
    for (const [i, line] of second.results().entries()) {
      const made = first.results()[i];
      expect(line.header.build).toBe('b2');
      expect(line.requests).toEqual([{ shape: line.arm, reused: true, wallMs: 500 }]);
      expect(made.requests).toEqual([{ shape: line.arm, reused: false, wallMs: 500 }]);
      /* A reused call is never timed as zero. */
      expect(line.wallMs).toBeGreaterThanOrEqual(500);
      expect(line.calls).toEqual(made.calls);
    }
    expect(second.saved().map((c) => [c.reused, c.build])).toEqual(Array(4).fill([true, 'b1']));
  });

  it('offline, lists what is missing and writes no result for it', async () => {
    const first = build('b1', [], false);
    await first.run();
    const kept = first.saved().filter((c) => !(c.passageId === 'b' && c.arm === 'units'));
    writeFileSync(callsPath(join(dir, 'b1'), 'local'), kept.map((c) => JSON.stringify(c)).join('\n'));

    const second = build('b2', ['b1'], true);
    const summary = await second.run();

    expect(summary).toMatchObject({ ok: 3, failed: 0, left: 1 });
    expect(summary.missing!.map((m) => [m.passageId, m.arm, m.shape])).toEqual([['b', 'units', 'units']]);
    expect(armsOf(second.results())).not.toContain('b units ok');
    expect(second.results()).toHaveLength(3);

    /* The run then makes only that one. */
    const third = build('b2', ['b1'], false);
    expect(await third.run()).toEqual({ stopped: 'done', ok: 1, failed: 0, left: 0 });
    expect(third.sent).toEqual(['units']);
  });

  it('saves no call of an arm during which the card dropped out', async () => {
    let answers = 0;
    const lost = build('b1', [], false, { gpuOk: () => answers++ === 0 });

    expect((await lost.run()).stopped).toBe('gpu-lost');
    expect(lost.saved()).toEqual([]);
  });
});

describe('the library group', () => {
  const lists: Lists = {
    manifest: [
      passage('e1'),
      passage('c1', 'contemporary'),
      passage('d1', 'other', 'de'),
      passage('lib-01-01', 'library'),
    ],
    pilot: [],
  };
  const ids = (group: Parameters<typeof workList>[1], engine: 'local' | 'gemini') => [
    ...new Set(workList(lists, group, engine).map((w) => w.passage.id)),
  ];

  it('is its own group, and part of all', () => {
    expect(ids('library', 'local')).toEqual(['lib-01-01']);
    expect(ids('other', 'local')).toEqual(['c1', 'd1']);
    expect(ids('en', 'local')).toEqual(['e1']);
    expect(ids('all', 'local')).toContain('lib-01-01');
    expect(halfOf(lists.manifest, lists.manifest[3])).toBe('first');
  });

  it('is never work for Gemini', () => {
    expect(ids('library', 'gemini')).toEqual([]);
    expect(ids('all', 'gemini')).toEqual(['e1', 'c1', 'd1']);
    expect(ids('other', 'gemini')).toEqual(['c1', 'd1']);
    for (const half of ['first', 'rest'] as const) {
      expect(workList(lists, 'all', 'gemini', half).map((w) => w.passage.id)).not.toContain(
        'lib-01-01',
      );
    }
  });
});
