/* #2366 — the aggregate CLI end to end (`server/scripts/stage2-units-aggregate.ts`):
   a repeated `--shadow` pools every directory, and a record that reaches the pool
   twice (copied into two run directories, or one directory passed twice) counts once. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShadowRecord } from './stage2-units.js';
import { parseAggregateArgs } from './stage2-units-aggregate.js';

const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(SERVER, 'scripts', 'stage2-units-aggregate.ts');

const run = {
  shifted: false,
  longest: 0,
  offset: null,
  atUnit: null,
  runs: [],
};
const compared = {
  comparedChars: 2500,
  agreeingChars: 2475,
  emotionAgreeingChars: 2400,
  unlocatedChars: { a: 0, b: 0 },
};
const usage = (n: number) => [{ usage: { outputTokens: n }, kind: 'ollama' as const, model: 'm' }];
/* A clean accepted call whose three timestamps are unique to `n`. */
function record(n: number): ShadowRecord {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 12, 10, 0, n * 10 + s)).toISOString();
  return {
    unitCount: 30,
    verdict: 'accepted',
    detail: null,
    fullA: { ok: true, errorClass: null, sentenceCount: 31 },
    fullB: { ok: true, errorClass: null, sentenceCount: 31 },
    runnerRetry: false,
    unitsVsFullA: compared,
    fullBVsFullA: compared,
    evRun: run,
    echo: { own: 30, neighbour: 0, stray: 0 },
    shRun: run,
    shRunClasses: [],
    controlShRun: run,
    splits: 0,
    serverStampedEmotions: 0,
    mixedUnits: 0,
    calls: {
      units: { startedAt: at(0), endedAt: at(1), usage: usage(22) },
      fullA: { startedAt: at(2), endedAt: at(3), usage: usage(100) },
      fullB: { startedAt: at(4), endedAt: at(5), usage: usage(100) },
    },
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
function runDir(ns: number[]): string {
  const d = mkdtempSync(join(tmpdir(), 'shadow-cli-'));
  dirs.push(d);
  for (const n of ns) writeFileSync(join(d, `m-stagec2-ch${n}.shadow.json`), JSON.stringify(record(n)));
  return d;
}
function cli(...args: string[]): string {
  const out = spawnSync(process.execPath, ['--import', 'tsx', SCRIPT, ...args], {
    cwd: SERVER,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(out.error).toBeUndefined();
  expect(out.status, out.stderr).toBe(0);
  return out.stdout;
}
const line = (text: string, label: string) => text.split('\n').find((l) => l.startsWith(label));

describe('parseAggregateArgs', () => {
  it('keeps every repeated --shadow, not only the last', () => {
    expect(parseAggregateArgs(['--shadow', 'a', '--shadow', 'b']).shadow).toEqual(['a', 'b']);
  });
});

describe('stage2-units-aggregate CLI', () => {
  it('counts a record copied into two run directories once, and reports the duplicate', () => {
    const one = runDir([1, 2, 3]);
    const two = runDir([3, 4]);
    const out = cli('--shadow', one, '--shadow', two);
    expect(line(out, 'calls attempted')).toMatch(/^calls attempted: 4 /);
    expect(line(out, 'duplicate records dropped')).toBe('duplicate records dropped: 1');
  });

  it('counts a directory passed twice once', () => {
    const one = runDir([1, 2, 3]);
    const out = cli('--shadow', one, '--shadow', one);
    expect(line(out, 'calls attempted')).toMatch(/^calls attempted: 3 /);
    expect(line(out, 'duplicate records dropped')).toBe('duplicate records dropped: 3');
  });

  it('prints no duplicate line when there are none', () => {
    const out = cli('--shadow', runDir([1, 2]), '--shadow', runDir([3]));
    expect(line(out, 'duplicate records dropped')).toBeUndefined();
  });
});

describe('stage2-units-aggregate CLI: --check-calls', () => {
  it('accepts --mode compact', () => {
    const inbox = runDir([]);
    writeFileSync(join(inbox, 'm-stagec2-ch3.md'), 'x');
    const out = cli('--check-calls', inbox, '--chapters', '3', '--run-start', '2020-01-01', '--mode', 'compact');
    expect(line(out, 'run proof')).toBe('run proof: pass');
  });
});

describe('stage2-units-aggregate CLI: the lost-speaker key', () => {
  const lostCase = { id: 'wren', units: [1, 2, 3], given: { oduvan: 3 }, givenUnits: { oduvan: [1, 2, 3] } };

  it('writes the key into the first --shadow directory, and prints its path, not its content', () => {
    const one = runDir([1]);
    const two = runDir([2]);
    writeFileSync(
      join(two, 'm-stagec2-ch2.shadow.json'),
      JSON.stringify({ ...record(2), lostSpeakers: [lostCase] }),
    );
    const out = cli('--shadow', one, '--shadow', two);

    const keyPath = join(one, 'lost-speakers-key.json');
    expect(line(out, 'lost speaker key')).toBe(`lost speaker key: ${keyPath}`);
    expect(existsSync(join(two, 'lost-speakers-key.json'))).toBe(false);
    const [entry] = JSON.parse(readFileSync(keyPath, 'utf8'));
    expect([entry.answer1, entry.answer2].sort()).toEqual(['full', 'units']);
    /* The key says which printed answer is the units reply; the case line does not. */
    const answers = /answer 1 = (.*); answer 2 = (.*)$/.exec(line(out, 'lost speaker case 1')!)!;
    expect(answers[entry.answer1 === 'units' ? 1 : 2]).toBe('oduvan');
    expect(answers[entry.answer1 === 'full' ? 1 : 2]).toBe('wren');
    expect(out).not.toMatch(/answer1|answer2/);
    /* The key is not read back as a record. */
    expect(line(cli('--shadow', one), 'invalid records')).toBeUndefined();
  });

  it('writes no key when there is no case', () => {
    const one = runDir([1]);
    const out = cli('--shadow', one);
    expect(existsSync(join(one, 'lost-speakers-key.json'))).toBe(false);
    expect(line(out, 'lost speaker key')).toBeUndefined();
  });
});

describe('stage2-units-aggregate CLI: the differing-unit key', () => {
  it('writes it into the first --shadow directory and prints the path', () => {
    const one = runDir([1]);
    writeFileSync(
      join(one, 'm-stagec2-ch2.shadow.json'),
      JSON.stringify({ ...record(2), speechDiffs: [{ unit: 7, units: 'oduvan', full: 'wren' }] }),
    );
    const out = cli('--shadow', one);
    const keyPath = join(one, 'differing-units-key.json');
    expect(line(out, 'differing unit key')).toBe(`differing unit key: ${keyPath}`);
    expect(JSON.parse(readFileSync(keyPath, 'utf8'))).toMatchObject([{ unit: 7 }]);
    expect(line(out, 'differing unit 1:')).toMatch(/unit 7: answer 1 = (oduvan|wren); answer 2 = /);
  });
});
