/* The halfway check of the stage-2 format test (plan 308, "Halfway check"): the
   cards of one half, and the rule on each first half, kept in one file for each
   build. Reachable from nothing in the app. */

import { existsSync, writeFileSync } from 'node:fs';
import {
  buildCardSet,
  collectDisagreements,
  type CardSet,
  type CardSource,
  type PriorSet,
} from './cards.js';
import { decide, type Decision } from './decide.js';
import {
  halfPassages,
  halfSetName,
  passagesOf,
  signed,
  unread,
  verdictScores,
  type ReportInput,
} from './report.js';
import {
  buildsOf,
  MAX_TRIES,
  notMeasured,
  SetupError,
  type Engine,
  type Half,
  type Halfway,
  type Passage,
  type ResultLine,
} from './runner.js';
import { measure, type Measurement } from './score.js';

const ENGINES: Engine[] = ['local', 'gemini'];

/* Rows 3, 5 and 6 of the rule need no reading. */
const offUnread = (d: Decision) => d.outcome === 'off' && [3, 5, 6].includes(d.row);

/* The rule on passages whose cards are not read: only rows 1, 3, 5 and 6 mean
   anything. */
function beforeReading(planned: Passage[], results: ResultLine[], source: CardSource) {
  const m = measure({
    planned,
    results,
    readPassage: source.readPassage,
    labels: () => [],
    score: unread,
    draws: 1,
  });
  return { m, decision: decide(m) };
}

export interface HalfCardsInput extends CardSource {
  manifest: Passage[];
  /** The result lines of one engine. */
  results: ResultLine[];
  /** What the set of an earlier build drew from. */
  prior?: PriorSet;
  /** The build's halfway outcomes, once the check is in. */
  halfway?: Halfway;
}

export type HalfCards =
  | { kind: 'cards'; set: CardSet }
  /** The first half is already off by this row: there is nothing to read. */
  | { kind: 'off'; row: number }
  | { kind: 'unfinished' };

/** The cards of one half of an unlabelled group. */
export function halfCards(
  input: HalfCardsInput,
  engine: Engine,
  lang: string,
  half: Half,
): HalfCards {
  const planned = halfPassages(input.manifest, lang, half);
  if (half === 'rest' && input.halfway && notMeasured(planned, engine, input.halfway).length) {
    throw new SetupError(`${engine} ${lang}: not measured at halfway, so there is no rest to read`);
  }
  const source = { readPassage: input.readPassage, readRoster: input.readRoster };
  if (half === 'first' && planned.length) {
    const { decision } = beforeReading(planned, input.results, source);
    if (offUnread(decision)) return { kind: 'off', row: decision.row };
  }
  const collected = collectDisagreements({ planned, results: input.results, ...source });
  if (!collected.speechWords) return { kind: 'unfinished' };
  return {
    kind: 'cards',
    set: buildCardSet(
      halfSetName(engine, lang, half),
      collected,
      planned,
      source,
      undefined,
      input.prior,
    ),
  };
}

export type HalfwayInput = Pick<
  ReportInput,
  'manifest' | 'labels' | 'cards' | 'readerTest' | 'draws' | 'readPassage' | 'readRoster'
> & {
  results: Record<Engine, ResultLine[]>;
  /** The build the check is of. */
  build: string;
};

/* Arms of the passages that are neither done nor given up. */
function unfinishedArms(planned: Passage[], results: ResultLine[]): number {
  let open = 0;
  for (const passage of planned) {
    for (const arm of ['full', 'units'] as const) {
      const lines = results.filter(
        (l) => l.passageId === passage.id && l.arm === arm && l.pass === 1,
      );
      const failed = lines.filter((l) => l.status === 'failed').length;
      if (failed < MAX_TRIES && !lines.some((l) => l.status === 'ok')) open++;
    }
  }
  return open;
}

function lineOf(name: string, m: Measurement, scored: boolean, d: Decision): string {
  const fallbacks = Object.values(m.fallbacks).reduce((n, x) => n + x, 0);
  const score = scored ? signed(m.accuracy.counted.score) : '—';
  const interval = scored ? `${signed(m.interval.low)} to ${signed(m.interval.high)}` : '—';
  return (
    `${name}: ${m.finished} of ${m.planned} passages, score ${score}, interval ${interval}, ` +
    `fallbacks ${fallbacks} of ${m.shortCalls}, time share ${(100 * m.timeRatio).toFixed(1)}%, ` +
    `${d.outcome} (row ${d.row})`
  );
}

/** The rule on the first half of every engine and language that was halved. A
    pair with no result at all is left out and named; otherwise it refuses as a
    whole, naming everything that is missing. */
export function checkHalfway(input: HalfwayInput): { halfway: Halfway; lines: string[] } {
  if (!input.readerTest?.passed) {
    throw new SetupError(
      `the reader test ${input.readerTest ? 'failed' : 'is not read'}: no halfway check without it`,
    );
  }
  const others = [
    ...new Set(input.manifest.filter((p) => p.group === 'other').map((p) => p.language)),
  ].sort();
  const other = buildsOf([...input.results.local, ...input.results.gemini]).find(
    (b) => b !== input.build,
  );
  if (other) {
    throw new SetupError(`results of build ${other} make no halfway check of build ${input.build}`);
  }
  const halfway: Halfway = { build: input.build };
  const lines: string[] = [];
  const missing: string[] = [];
  const absent: string[] = [];
  for (const engine of ENGINES) {
    const results = input.results[engine];
    for (const lang of ['en', ...others]) {
      /* Local English had run in full before the halves: it is not halved. */
      if (engine === 'local' && lang === 'en') continue;
      const ids = new Set(passagesOf(input.manifest, lang).map((p) => p.id));
      if (!ids.size) continue;
      const name = `${engine} ${lang}`;
      if (!results.some((l) => ids.has(l.passageId))) {
        absent.push(name);
        lines.push(`${name}: not measured, left out of the halfway file`);
        continue;
      }
      const planned = halfPassages(input.manifest, lang, 'first');
      const open = unfinishedArms(planned, results);
      if (open) {
        missing.push(`${name}: ${open} unfinished arms in the first half`);
        continue;
      }
      const measured = (score?: ReturnType<typeof verdictScores>) =>
        measure({
          planned,
          results,
          readPassage: input.readPassage,
          labels: input.labels,
          score,
          draws: input.draws,
        });

      let m: Measurement;
      let scored = true;
      if (lang === 'en') {
        m = measured();
      } else {
        const early = beforeReading(planned, results, input);
        if (offUnread(early.decision) || !early.m.finished) {
          m = early.m;
          scored = false;
        } else {
          const set = halfSetName(engine, lang, 'first');
          const read = input.cards(set);
          if (!read) {
            missing.push(`${name}: the cards of ${set} are not made or have no settled answers`);
            continue;
          }
          m = measured(verdictScores(input, planned, results, read));
        }
      }
      const decision = decide(m);
      (halfway[engine] ??= {})[lang] = decision.outcome;
      lines.push(lineOf(name, m, scored, decision));
    }
  }
  if (missing.length) throw new SetupError(missing.join('; '));
  if (!halfway.local && !halfway.gemini) {
    throw new SetupError(`no results to check: ${absent.join(', ')}`);
  }
  return { halfway, lines };
}

/** Runs the check once: its outcomes are kept and are not looked at again. */
export function writeHalfway(path: string, input: () => HalfwayInput): string[] {
  if (existsSync(path)) {
    throw new SetupError(`${path} already exists: the halfway check is made once`);
  }
  const { halfway, lines } = checkHalfway(input());
  writeFileSync(path, `${JSON.stringify(halfway, null, 2)}\n`, { flag: 'wx' });
  return lines;
}
