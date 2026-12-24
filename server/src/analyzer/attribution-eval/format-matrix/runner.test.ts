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
import {
  buildHash,
  HeaderMismatchError,
  ManifestSchema,
  readJsonl,
  repliesPath,
  resultsPath,
  runMatrix,
  sha256,
  statusOf,
  workList,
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
afterEach(() => rmSync(dir, { recursive: true, force: true }));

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
    const ids = (group: Parameters<typeof workList>[1]) => [...new Set(workList(sample, group).map((w) => w.passage.id))];
    expect(ids('en')).toEqual(english.map((p) => p.id));
    expect(ids('other')).toEqual(['c', 'd']);
    expect(ids('all')).toEqual([...english.map((p) => p.id), 'c', 'd']);
    expect(ids('pilot')).toEqual(['p']);
  });

  it('runs ten English passages spread over the sample a second time, last', () => {
    const repeats = workList(sample, 'en').filter((w) => w.pass === 2);
    expect(repeats).toHaveLength(20);
    expect([...new Set(repeats.map((w) => w.passage.id))]).toEqual(
      [0, 2, 4, 6, 8, 10, 12, 14, 16, 18].map((i) => `e${i}`),
    );
    expect(workList(sample, 'en').slice(40)).toEqual(repeats);
  });

  it('counts what is left for each group', () => {
    expect(statusOf(dir, 'gemini', sample).map((s) => [s.group, s.passages, s.arms, s.left])).toEqual([
      ['pilot', 1, 2, 2],
      ['en', 20, 60, 60],
      ['other', 2, 4, 4],
      ['all', 22, 64, 64],
    ]);
  });
});

describe('ManifestSchema', () => {
  it('refuses two passages with one id', () => {
    expect(ManifestSchema.safeParse({ passages: [passage('a'), passage('a')] }).success).toBe(false);
  });
});
