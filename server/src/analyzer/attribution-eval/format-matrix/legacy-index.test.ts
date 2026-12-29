import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveCapacity } from '../../capacity.js';
import { OllamaAnalyzer } from '../../ollama.js';
import type { ChatTransport } from '../../runner/transport.js';
import { indexBuild } from './legacy-index.js';
import { CallSession, transportHash, wrapAnalyzer } from './reuse.js';
import {
  buildHash,
  readJsonl,
  resultsPath,
  runMatrix,
  sha256,
  type Passage,
  type ResultLine,
  type RunOptions,
} from './runner.js';

/* Invented text. */
const BODY = [
  '"We have no lamp tonight," said Ada.',
  '',
  '"Then we row in the dark," said Bram.',
].join('\n');
const ROSTER = JSON.stringify({
  characters: [
    { id: 'ada', name: 'Ada', gender: 'female' },
    { id: 'bram', name: 'Bram', gender: 'male' },
  ],
});
const PASSAGE: Passage = {
  id: 'a',
  group: 'en',
  language: 'en',
  bookId: 'book-a',
  sha256: sha256(BODY),
  roster: 'r1',
};
const FULL_REPLY = {
  sentences: [
    { id: 1, chapterId: 1, characterId: 'ada', text: '"We have no lamp tonight,"' },
    { id: 2, chapterId: 1, characterId: 'narrator', text: 'said Ada.' },
    { id: 3, chapterId: 1, characterId: 'bram', text: '"Then we row in the dark,"' },
    { id: 4, chapterId: 1, characterId: 'narrator', text: 'said Bram.' },
  ],
};
const MODEL = 'm';
const SRC = fileURLToPath(new URL('../../../', import.meta.url));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'format-matrix-index-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

/* The app's own analyzer, answered by an invented engine in place of its transport. */
function analyzer(sent: string[], brokenUnits = false) {
  const made = new OllamaAnalyzer({ url: 'http://127.0.0.1:1', model: MODEL });
  const transport: ChatTransport = {
    kind: 'ollama',
    model: MODEL,
    send: async (req) => {
      const units = JSON.stringify(req.structuredOutput).includes('"u"');
      sent.push(units ? 'units' : 'full');
      const speakers = ['ada', 'narrator', 'bram', 'narrator'];
      const lines = req.messages[0].content.match(/^\d+: .*$/gm) ?? [];
      const reply = units
        ? {
            u: lines.map((line, i) => {
              const [, n, said] = /^(\d+): (.*)$/.exec(line)!;
              return [Number(n), /[\p{L}']+/u.exec(said)![0], speakers[i]];
            }),
          }
        : FULL_REPLY;
      const text = units && brokenUnits ? 'not JSON' : JSON.stringify(reply);
      req.call.onChunk?.({
        receivedBytes: text.length,
        receivedText: text,
        sinceLastChunkMs: 0,
        elapsedMs: 0,
      });
      return {
        text,
        reasoningSeen: false,
        finish: 'stop',
        usage: { outputTokens: units ? 25 : 75 },
        receivedBytes: text.length,
      };
    },
  };
  Object.assign(made.runner, { transport });
  return made;
}

function options(over: Partial<RunOptions>): RunOptions {
  return {
    engine: 'local',
    group: 'all',
    lists: { manifest: [PASSAGE], pilot: [] },
    resultsDir: join(dir, 'runs'),
    maxMinutes: 60,
    analyzer: analyzer([]),
    capacity: resolveCapacity({ engine: 'local', model: MODEL }),
    header: {
      build: buildHash(SRC),
      model: MODEL,
      contextSize: 32_768,
      reasoning: 'off',
      structuredOutput: 'schema',
    },
    promptHashes: async () => ({ full: '', units: '' }),
    readPassage: () => BODY,
    readRoster: () => ROSTER,
    log: () => {},
    ...over,
  };
}

describe('indexBuild', () => {
  it('indexes a build’s replies by the request its own code sends', async () => {
    const prompt = await import('../../runner/prompt.js');
    const hash = async (skill: 'per_chapter_stage2' | 'per_chapter_stage2_units') =>
      sha256(prompt.buildSystemInstruction(await prompt.loadSkill(skill), 'en', skill));
    const promptHashes = {
      full: await hash('per_chapter_stage2'),
      units: await hash('per_chapter_stage2_units'),
    };
    await runMatrix(options({ promptHashes: async () => promptHashes }));
    const old = readJsonl<ResultLine>(resultsPath(join(dir, 'runs'), 'local', 'all'));

    const index = await indexBuild({
      srcDir: SRC,
      resultsDir: join(dir, 'runs'),
      engine: 'local',
      group: 'all',
      passages: [PASSAGE],
      readPassage: () => BODY,
      readRoster: () => ROSTER,
    });

    expect([index.arms, index.reproduced, index.records.length]).toEqual([4, 4, 4]);
    /* One call an arm: it keeps the arm's whole time. */
    expect(index.records.map((r) => r.wallMs)).toEqual(old.map((l) => l.wallMs));

    const sent: string[] = [];
    const calls = new CallSession({
      engine: 'local',
      model: MODEL,
      contextSize: 32_768,
      transport: transportHash(SRC, 'local'),
      outputCap: (req) => req.maxOutputTokens,
      build: 'next',
      sources: [index.records],
      offline: true,
    });
    const summary = await runMatrix(
      options({
        resultsDir: join(dir, 'next'),
        analyzer: wrapAnalyzer(analyzer(sent), calls),
        calls,
        promptHashes: async () => promptHashes,
      }),
    );

    expect(summary).toMatchObject({ ok: 4, left: 0 });
    expect(sent).toEqual([]);
    expect(
      readJsonl<ResultLine>(resultsPath(join(dir, 'next'), 'local', 'all')).map((l) => l.sentences),
    ).toEqual(old.map((l) => l.sentences));
  });

  /* Both attempts stopped by themselves: read as cut off, the text would be split
     and asked again instead of being sent on in the full format. */
  it('does not take a reply that was asked again for one cut off at the limit', async () => {
    const prompt = await import('../../runner/prompt.js');
    const hash = async (skill: 'per_chapter_stage2' | 'per_chapter_stage2_units') =>
      sha256(prompt.buildSystemInstruction(await prompt.loadSkill(skill), 'en', skill));
    const promptHashes = {
      full: await hash('per_chapter_stage2'),
      units: await hash('per_chapter_stage2_units'),
    };
    await runMatrix(
      options({ analyzer: analyzer([], true), promptHashes: async () => promptHashes }),
    );

    const index = await indexBuild({
      srcDir: SRC,
      resultsDir: join(dir, 'runs'),
      engine: 'local',
      group: 'all',
      passages: [PASSAGE],
      readPassage: () => BODY,
      readRoster: () => ROSTER,
    });

    expect([index.arms, index.reproduced]).toEqual([4, 4]);
  });

  it('refuses source code that is not the one the replies were made on', async () => {
    await runMatrix(options({ header: { ...options({}).header, build: 'another' } }));

    await expect(
      indexBuild({
        srcDir: SRC,
        resultsDir: join(dir, 'runs'),
        engine: 'local',
        group: 'all',
        passages: [PASSAGE],
        readPassage: () => BODY,
        readRoster: () => ROSTER,
      }),
    ).rejects.toThrow(/made on build another/);
  });
});
