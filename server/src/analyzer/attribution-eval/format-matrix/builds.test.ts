import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  armsMade,
  buildsIn,
  FIRST_BUILD,
  halfwayPath,
  previousCards,
  resultsDirOf,
  savedContextSize,
  savedSources,
} from './builds.js';

let corpus: string;
beforeEach(() => {
  corpus = mkdtempSync(join(tmpdir(), 'format-matrix-builds-'));
});
afterEach(() => rmSync(corpus, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

/* Sorts after the other, so only being the own build puts it first. */
const OWN = 'cccccccccccccccc';
const OTHER = 'bbbbbbbbbbbbbbbb';
const put = (path: string, ...lines: unknown[]) => {
  mkdirSync(dirname(join(corpus, path)), { recursive: true });
  writeFileSync(join(corpus, path), lines.map((l) => JSON.stringify(l)).join('\n'));
};
const result = (build: string, contextSize: number, at: string) => ({
  at,
  header: { build, model: 'm', contextSize },
});

describe('results by build', () => {
  it('keeps the first results where they are and every later build in its own folder', () => {
    expect(resultsDirOf(corpus, FIRST_BUILD)).toBe(join(corpus, 'runs'));
    expect(resultsDirOf(corpus, OWN)).toBe(join(corpus, 'builds', OWN));
  });

  it('lists every build that has results, and nothing else', () => {
    put('runs/local/results.jsonl', result(FIRST_BUILD, 1, '2026'));
    put(`builds/${OWN}/local/results.jsonl`, result(OWN, 1, '2026'));
    put('builds/index/x.jsonl');
    put('builds/scratch/x.json');

    expect(buildsIn(corpus)).toEqual([
      { build: FIRST_BUILD, dir: join(corpus, 'runs') },
      { build: OWN, dir: join(corpus, 'builds', OWN) },
    ]);
  });

  it('reads saved calls of the own build first, then other builds, then the indexes', () => {
    put(`builds/${OTHER}/local/calls.jsonl`, { key: 'other' });
    put(`builds/${OWN}/local/calls.jsonl`, { key: 'own' });
    put(`builds/index/${FIRST_BUILD}-local.jsonl`, { key: 'index' });
    put(`builds/index/${FIRST_BUILD}-gemini.jsonl`, { key: 'gemini' });

    expect(savedSources(corpus, 'local', OWN).map((s) => s.map((c) => c.key))).toEqual([
      ['own'],
      ['other'],
      ['index'],
    ]);
  });

  it('keeps a halfway file for each build, the first one under its old name', () => {
    expect(halfwayPath(corpus, FIRST_BUILD)).toBe(join(corpus, 'halfway.json'));
    expect(halfwayPath(corpus, OWN)).toBe(join(corpus, `halfway.${OWN}.json`));
  });

  it('finds the card set made last by another build', () => {
    const made = (path: string, at: number) => {
      put(path, { set: path });
      utimesSync(join(corpus, path), at, at);
    };
    expect(previousCards(corpus, OWN, 'local-de')).toBeNull();
    put('runs/local/results.jsonl', result(FIRST_BUILD, 1, '2026'));
    made('cards/keys/local-de.json', 2000);
    put(`builds/${OTHER}/local/results.jsonl`, result(OTHER, 1, '2026'));
    made(`builds/${OTHER}/cards/keys/local-de.json`, 3000);
    put(`builds/${OWN}/local/results.jsonl`, result(OWN, 1, '2026'));
    made(`builds/${OWN}/cards/keys/local-de.json`, 4000);

    expect(previousCards(corpus, OWN, 'local-de')).toEqual({
      build: OTHER,
      folder: join(corpus, 'builds', OTHER, 'cards', 'local-de'),
    });
  });

  it('gives the arms the other builds have a result of', () => {
    put('runs/local/results.jsonl', { passageId: 'a', arm: 'full', pass: 1 });
    put(`builds/${OTHER}/local/results.jsonl`, { passageId: 'b', arm: 'units', pass: 2 });
    put(`builds/${OWN}/local/results.jsonl`, { passageId: 'c', arm: 'full', pass: 1 });

    expect([...armsMade(corpus, 'local', OWN)]).toEqual(['a full 1', 'b units 2']);
  });

  it('gives the context size of the newest result of the engine and model', () => {
    put('runs/gemini/results.jsonl', result(FIRST_BUILD, 100, '2026-01'));
    put(`builds/${OWN}/gemini/results.jsonl`, result(OWN, 200, '2026-02'));

    expect(savedContextSize(corpus, 'gemini', 'm')).toBe(200);
    expect(savedContextSize(corpus, 'gemini', 'other')).toBeUndefined();
  });
});
