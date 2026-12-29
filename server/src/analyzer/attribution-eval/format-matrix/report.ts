/* The report of the stage-2 format test (plan 308, "Scoring", "Decision rule"
   and task 7): markdown built from the saved results, the labels and the card
   verdicts, the same for the same inputs. It holds no book text. Reachable from
   nothing in the app. */

import {
  buildCardSet,
  collectDisagreements,
  sameDraw,
  scaleOf,
  scoreCards,
  type Answer,
  type CardKey,
  type CardSource,
  type FormatKeyEntry,
  type ReaderTestResult,
} from './cards.js';
import { decide, type Decision, type SimulationRow } from './decide.js';
import {
  buildsOf,
  requireSameBuild,
  rosterPassages,
  type Engine,
  type Half,
  type Halfway,
  type Passage,
  type ResultLine,
} from './runner.js';
import {
  measure,
  speakersOf,
  tokensOf,
  truthOf,
  type LabelledSpan,
  type MeasureInput,
  type Measurement,
} from './score.js';

const FEW_BOOKS = 4;
const WEAK_SCORE = -2;
const LOST_NET = 3;
const FINISHED_SHARE = 0.8;
/* The build of every result behind the card sets whose key names none. */
const UNNAMED_CARD_BUILD = '348808911e5ce52b';

export interface ReportInput extends CardSource {
  manifest: Passage[];
  engines: Array<{ engine: Engine; results: ResultLine[] }>;
  labels: (passage: Passage) => LabelledSpan[];
  /** A card set that has been read, by name, or null. */
  cards: (set: string) => { key: CardKey; verdicts: Map<number, Answer> } | null;
  readerTest: ReaderTestResult | null;
  simulation: SimulationRow[];
  /** `halfway.json`, once the halfway check is in. */
  halfway?: Halfway;
  draws?: number;
}

/** The card set of an engine and an unlabelled group: a language, `contemporary`
    or `library`. */
export const setName = (engine: Engine, lang: string) => `${engine}-${lang}`;

/** The manifest's passages in one group of the report: `en` (labelled),
    `contemporary`, `library`, or another language. */
export function passagesOf(manifest: Passage[], lang: string): Passage[] {
  if (lang === 'en' || lang === 'contemporary' || lang === 'library') {
    return manifest.filter((p) => p.group === lang);
  }
  return manifest.filter((p) => p.group === 'other' && p.language === lang);
}

/** One half of a group of the report. */
export function halfPassages(manifest: Passage[], lang: string, half: Half): Passage[] {
  const first = new Set(rosterPassages(manifest, 'first').map((p) => p.id));
  return passagesOf(manifest, lang).filter((p) => first.has(p.id) === (half === 'first'));
}

/** The card set of one half: the first keeps the plain name. */
export const halfSetName = (engine: Engine, lang: string, half: Half) =>
  half === 'first' ? setName(engine, lang) : `${setName(engine, lang)}-rest`;

/** The score of passages whose cards are not read: every row of the rule but the
    accuracy ones can still be applied. */
export const unread: NonNullable<MeasureInput['score']> = () => ({
  total: 1,
  full: { right: 0, located: 1 },
  compact: { right: 0, located: 1 },
});

export const signed = (n: number) => `${n >= 0 ? '+' : ''}${n.toFixed(2)}`;
const percent = (n: number) => `${n.toFixed(2)}%`;
const counts = (record: Record<string, number>) =>
  Object.entries(record)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([reason, n]) => `${reason} ${n}`)
    .join(', ') || 'none';

/* Speech words of each passage, with the card verdicts in place of labels: only
   words a reader judged count for either format, scaled up to all the cards. */
export function verdictScores(
  input: CardSource,
  planned: Passage[],
  results: ResultLine[],
  read: { key: CardKey; verdicts: Map<number, Answer> },
): NonNullable<MeasureInput['score']> {
  const source = { readPassage: input.readPassage, readRoster: input.readRoster };
  const collected = collectDisagreements({ planned, results, ...source });
  const now = buildCardSet(
    read.key.set,
    collected,
    planned,
    source,
    undefined,
    read.key.prior,
  ).key;
  const builds = now.builds ?? [];
  const then = read.key.builds ?? [UNNAMED_CARD_BUILD];
  /* The same speakers at the same places still name other text after a code change. */
  const otherCode = builds.length > 0 && builds.join() !== then.join();
  if (otherCode || !sameDraw(read.key, now)) {
    throw new Error(`the cards of ${read.key.set} were made from other results`);
  }
  const scale = scaleOf(read.key);
  const right = new Map<string, { full: number; compact: number }>();
  for (const card of read.key.cards as FormatKeyEntry[]) {
    const verdict = read.verdicts.get(card.n);
    if (verdict !== 'A' && verdict !== 'B') continue;
    const at = right.get(card.passageId) ?? { full: 0, compact: 0 };
    at[verdict === card.compact ? 'compact' : 'full'] += card.words * scale(card);
    right.set(card.passageId, at);
  }
  const speech = new Map<string, number>();
  return (passage) => {
    const speechWords =
      speech.get(passage.id) ??
      collectDisagreements({ planned: [passage], results, ...source }).speechWords;
    speech.set(passage.id, speechWords);
    const at = right.get(passage.id) ?? { full: 0, compact: 0 };
    return {
      total: speechWords,
      full: { right: at.full, located: speechWords },
      compact: { right: at.compact, located: speechWords },
    };
  };
}

interface Slice {
  name: string;
  books: number;
  passages: Passage[];
}

function sliceBy(passages: Passage[], keys: (p: Passage) => string[]): Slice[] {
  const groups = new Map<string, Passage[]>();
  for (const p of passages) {
    for (const key of keys(p)) {
      const list = groups.get(key);
      if (list) list.push(p);
      else groups.set(key, [p]);
    }
  }
  return [...groups.keys()].sort().map((name) => {
    const list = groups.get(name)!;
    return { name, books: new Set(list.map((p) => p.bookId)).size, passages: list };
  });
}

const tagsOf = (p: Passage): string[] =>
  Object.entries((p as { tags?: Record<string, unknown> }).tags ?? {}).map(
    ([k, v]) => `${k}: ${String(v)}`,
  );

/* Speakers one format's reply names in a passage and the other's does not. */
function lostSpeakers(ids: string[], done: Map<string, ResultLine>) {
  const out = { compact: 0, full: 0 };
  const named = (line: ResultLine) =>
    new Set((line.sentences ?? []).map((s) => s.characterId).filter((c) => c !== 'narrator'));
  for (const id of ids) {
    const full = named(done.get(`${id} full 1`)!);
    const compact = named(done.get(`${id} units 1`)!);
    out.compact += [...full].filter((c) => !compact.has(c)).length;
    out.full += [...compact].filter((c) => !full.has(c)).length;
  }
  return out;
}

/* How much a format disagrees with itself on a second pass, over speech words
   both passes hold. */
function secondPass(
  input: ReportInput,
  passages: Passage[],
  done: Map<string, ResultLine>,
): string | null {
  const differ = { full: 0, units: 0 };
  const seen = { full: 0, units: 0 };
  for (const p of passages) {
    for (const arm of ['full', 'units'] as const) {
      const first = done.get(`${p.id} ${arm} 1`);
      const second = done.get(`${p.id} ${arm} 2`);
      if (!first || !second) continue;
      const tokens = tokensOf(input.readPassage(p), p.language);
      const truth = truthOf(tokens, input.labels(p));
      const a = speakersOf(tokens, first.sentences ?? [], p.language);
      const b = speakersOf(tokens, second.sentences ?? [], p.language);
      truth.forEach((speaker, i) => {
        if (speaker === null || a[i] === null || b[i] === null) return;
        seen[arm]++;
        if (a[i] !== b[i]) differ[arm]++;
      });
    }
  }
  if (!seen.full && !seen.units) return null;
  const share = (arm: 'full' | 'units') => (seen[arm] ? (100 * differ[arm]) / seen[arm] : 0);
  return `Second pass (speech words given another speaker than in the first; not scored): full ${percent(share('full'))}, compact ${percent(share('units'))}`;
}

/* About how large a sample would put the interval past a bar, if the score
   stayed: the interval narrows with the square root of the passages. */
function settles(m: Measurement, decision: Decision): string {
  if (decision.outcome !== 'undecided') return '';
  if (decision.row === 1) {
    return `Undecided: ${Math.ceil(FINISHED_SHARE * m.planned) - m.finished} more finished passages are needed first.`;
  }
  const { score } = m.accuracy.counted;
  const needs: number[] = [];
  const on = score + 1.5;
  if (on > 0) needs.push((score - m.interval.low) / on);
  if (score <= -0.5) needs.push((m.interval.high - score) / -score);
  if (!needs.length) return '';
  const n = Math.ceil(m.finished * Math.min(...needs) ** 2);
  return `Undecided: about ${n} passages would settle it, if the score stayed where it is.`;
}

interface Section {
  row: string;
  owner: string[];
  body: string[];
}

function section(
  input: ReportInput,
  engine: Engine,
  results: ResultLine[],
  lang: string,
): Section | null {
  /* What the halfway check answered; a settled language ends at its first half. */
  const halfway = input.halfway?.[engine]?.[lang];
  const settled = halfway === 'undecided' ? undefined : halfway;
  const planned = settled
    ? halfPassages(input.manifest, lang, 'first')
    : passagesOf(input.manifest, lang);
  /* The library is never run on Gemini. */
  if (!planned.length || (lang === 'library' && engine === 'gemini')) return null;
  const labelled = lang === 'en';
  const byId = new Map(planned.map((p) => [p.id, p]));
  const done = new Map<string, ResultLine>();
  for (const line of results) {
    if (line.status === 'ok' && byId.has(line.passageId)) {
      done.set(`${line.passageId} ${line.arm} ${line.pass}`, line);
    }
  }
  const finishedIds = planned
    .map((p) => p.id)
    .filter((id) => done.has(`${id} full 1`) && done.has(`${id} units 1`));

  /* A language run in both halves has a card set for each, and each set's
     verdicts are scaled within that set. */
  const parts =
    halfway === 'undecided'
      ? (['first', 'rest'] as const).map((half) => ({
          label: ` (${half === 'first' ? 'first half' : 'rest'})`,
          set: halfSetName(engine, lang, half),
          passages: halfPassages(input.manifest, lang, half),
        }))
      : [{ label: '', set: setName(engine, lang), passages: planned }];
  const sets = labelled
    ? []
    : parts
        .filter((part) => part.passages.some((p) => finishedIds.includes(p.id)))
        .map((part) => ({ ...part, read: input.cards(part.set) }));
  const read = sets.length && sets.every((s) => s.read) ? sets : null;
  const scored = labelled || read !== null;
  let score: MeasureInput['score'] = labelled ? undefined : unread;
  if (read) {
    const scorers = read.map((s) => ({
      ids: new Set(s.passages.map((p) => p.id)),
      of: verdictScores(input, s.passages, results, s.read!),
    }));
    score = (p) => scorers.find((s) => s.ids.has(p.id))!.of(p);
  }
  const measured = (passages: Passage[], draws?: number) =>
    measure({
      planned: passages,
      results,
      readPassage: input.readPassage,
      labels: input.labels,
      score,
      draws,
    });
  const m = measured(planned, input.draws);

  /* Local English had run in full, and an undecided language runs its rest:
     either way the whole sample is all there will be. */
  const final = halfway === 'undecided' || (engine === 'local' && lang === 'en');
  const decision = decide({ ...m, final });
  const unfinished = decision.row === 1;
  let outcome: string = decision.outcome;
  let row = String(decision.row);
  /* Plan 308, "The owner's library": the score against -2 alone decides. */
  const library = lang === 'library';
  const weakLibrary = library && scored && !unfinished && m.accuracy.counted.score < WEAK_SCORE;
  if (lang === 'contemporary') [outcome, row] = ['beside English', '—'];
  else if (library && !unfinished) {
    row = '—';
    outcome = !input.readerTest?.passed
      ? 'not decided'
      : !scored
        ? 'not read yet'
        : weakLibrary
          ? 'to the owner'
          : 'stays on';
  }
  else if (settled) [outcome, row] = [`${settled}, settled at halfway`, '—'];
  else if (!labelled && !unfinished && !input.readerTest?.passed) {
    [outcome, row] = ['not decided', '—'];
  } else if (!scored && !unfinished) [outcome, row] = ['not read yet', '—'];
  const readerError =
    labelled || !input.readerTest ? '—' : `${input.readerTest.all.errorRate.toFixed(1)}%`;
  const scoreText = scored ? signed(m.accuracy.counted.score) : '—';
  const intervalText = scored ? `${signed(m.interval.low)} to ${signed(m.interval.high)}` : '—';

  const finished = planned.filter((p) => finishedIds.includes(p.id));
  /* Totals over the finished passages among `ids`. */
  const spent = (ids: string[]) => {
    const lines = ids.flatMap((id) => [done.get(`${id} full 1`)!, done.get(`${id} units 1`)!]);
    const total = (arm: 'full' | 'units', of: (line: ResultLine) => number) =>
      lines.filter((l) => l.arm === arm).reduce((n, l) => n + of(l), 0);
    const wall = (arm: 'full' | 'units') => Math.round(total(arm, (l) => l.wallMs) / 1000);
    const output = (arm: 'full' | 'units') =>
      total(arm, (l) =>
        l.calls.reduce((n, c) => n + (c.usage?.outputTokens ?? c.evalCount ?? 0), 0),
      );
    return { wall, output, lost: lostSpeakers(ids, done) };
  };
  const fellBack = (of: Measurement) =>
    `${Object.values(of.fallbacks).reduce((n, x) => n + x, 0)} of ${of.shortCalls}`;
  const { wall, output, lost } = spent(finishedIds);
  /* Each slice is measured like the whole; its interval is not printed. */
  const slices = (list: Slice[]) =>
    list.map((slice) => {
      const of = measured(slice.passages, 1);
      const s = spent(slice.passages.map((p) => p.id));
      return { ...slice, of, spent: s };
    });
  const tags = slices(sliceBy(finished, tagsOf));
  const books = slices(sliceBy(finished, (p) => [p.bookId]));
  const table = (title: string, list: typeof tags, markFew: boolean) =>
    !list.length
      ? []
      : [
          '',
          `| ${title} | passages | novels | | score | fallbacks | wall time full / compact | output tokens full / compact | text loss full / compact | lost speakers by compact / full | failed full / compact |`,
          '|---|---|---|---|---|---|---|---|---|---|---|',
          ...list.map(
            ({ name, passages, books, of, spent: s }) =>
              `| ${name} | ${passages.length} | ${books} | ${markFew && books < FEW_BOOKS ? 'few books' : ''} ` +
              `| ${scored ? signed(of.accuracy.counted.score) : '—'} | ${fellBack(of)}: ${counts(of.fallbacks)} ` +
              `| ${s.wall('full')} / ${s.wall('units')} s | ${s.output('full')} / ${s.output('units')} ` +
              `| ${percent(of.lost.full)} / ${percent(of.lost.compact)} | ${s.lost.compact} / ${s.lost.full} ` +
              `| ${of.failed.full} / ${of.failed.compact} |`,
          ),
        ];

  const owner: string[] = [];
  if (weakLibrary) {
    owner.push(`- ${engine} library: below ${WEAK_SCORE}, so it goes to the owner with the losses`);
  }
  const net = lost.compact - lost.full;
  if (net >= LOST_NET) owner.push(`- ${engine} ${lang}: compact lost ${net} speakers net of full's`);
  if (scored) {
    for (const t of tags.filter((t) => t.of.accuracy.counted.score < WEAK_SCORE)) {
      owner.push(
        `- ${engine} ${lang}: ${t.name} scores ${signed(t.of.accuracy.counted.score)} over ${t.books} novels` +
          (t.books < FEW_BOOKS ? ' (few books)' : ''),
      );
    }
  }

  const accuracy = !scored
    ? 'Accuracy: the cards are not read yet'
    : labelled
      ? `Accuracy, unlocated words counted wrong: full ${percent(m.accuracy.counted.full)}, compact ${percent(m.accuracy.counted.compact)}, score ${scoreText}\n` +
        `Accuracy, unlocated words left out: full ${percent(m.accuracy.located.full)}, compact ${percent(m.accuracy.located.compact)}, score ${signed(m.accuracy.located.score)}`
      : `Accuracy, from the reading cards: score ${scoreText} (readers' error rate ${readerError}, which pulls it towards 0)`;
  const cardLines = (read ?? []).map((s) => {
    const c = scoreCards(s.read!.key, s.read!.verdicts);
    return `Cards${s.label}: ${c.cards} of ${c.total} disagreements: compact right ${c.compactRight}, full right ${c.fullRight}, neither ${c.neither}, unclear ${c.unclear}`;
  });
  const repeat = labelled ? secondPass(input, planned, done) : null;

  return {
    row: `| ${engine} | ${lang} | ${m.finished} of ${m.planned} | ${scoreText} | ${intervalText} | ${readerError} | ${outcome} | ${row} |`,
    owner,
    body: [
      '',
      `## ${engine} ${lang}`,
      '',
      ...(settled ? ['Settled at halfway: the figures are those of the first half.'] : []),
      accuracy,
      `95% interval: ${intervalText}`,
      ...cardLines,
      `Fallbacks: ${fellBack(m)} short calls: ${counts(m.fallbacks)}`,
      `Wall time: full ${wall('full')} s, compact ${wall('units')} s`,
      `Time without rate-limit waits, failed tries included: compact ${(100 * m.timeRatio).toFixed(1)}% of full`,
      `Output tokens: full ${output('full')}, compact ${output('units')} (${(100 * m.tokenRatio).toFixed(1)}%); calls that reported none: ${m.callsWithoutTokens}`,
      `Text loss (words of the passage the reply does not hold): full ${percent(m.lost.full)}, compact ${percent(m.lost.compact)}`,
      `Lost speakers (named by one format in a passage, not by the other): by compact ${lost.compact}, by full ${lost.full}`,
      `Failed arms: full ${m.failed.full} passages (tries: ${counts(m.failures.full)}), compact ${m.failed.compact} passages (tries: ${counts(m.failures.compact)})`,
      ...(repeat ? [repeat] : []),
      ...(lang === 'contemporary' || library || !scored || settled
        ? []
        : [settles(m, decision)].filter(Boolean)),
      ...(tags.length ? ['', 'By tag:', ...table('tag', tags, true)] : []),
      ...(books.length ? ['', 'By book:', ...table('book', books, false)] : []),
    ],
  };
}

export function buildReport(input: ReportInput): string {
  if (input.halfway) {
    for (const { results } of input.engines) {
      for (const build of buildsOf(results.filter((l) => l.status === 'ok'))) {
        requireSameBuild(input.halfway, build);
      }
    }
  }
  const others = [
    ...new Set(input.manifest.filter((p) => p.group === 'other').map((p) => p.language)),
  ].sort();
  const sections = input.engines.flatMap(({ engine, results }) =>
    ['en', 'contemporary', 'library', ...others]
      .map((lang) => section(input, engine, results, lang))
      .filter((s): s is Section => s !== null),
  );
  const owner = sections.flatMap((s) => s.owner);
  const test = input.readerTest;
  const code = input.engines.flatMap(({ engine, results }) => {
    const builds = buildsOf(results.filter((l) => l.status === 'ok'));
    return builds.length ? [`${engine} ${builds.join(' and ')}`] : [];
  });
  const figures = (name: string, f: ReaderTestResult['all']) =>
    `${name}: ${f.agree} of ${f.cards - f.unclear} agree (${percent(f.agreement)}), unclear ${percent(f.unclearShare)}, error rate ${percent(f.errorRate)}`;

  return [
    '# Stage-2 reply format test (#6180)',
    '',
    '## Outcome',
    '',
    'Score is compact minus full, in points of speech words.',
    '',
    ...(code.length ? [`Server code of the results: ${code.join(', ')}.`, ''] : []),
    "| engine | language | passages | score | 95% interval | readers' error rate | outcome | row |",
    '|---|---|---|---|---|---|---|---|',
    ...sections.map((s) => s.row),
    '',
    test
      ? `Reader test: ${test.passed ? 'passed' : 'failed'}. ${figures('English', test.english)}; ${figures('German', test.german)}; ${figures('all', test.all)}.`
      : 'Reader test: not run.',
    '',
    '## For the owner',
    '',
    ...(owner.length
      ? owner
      : [`No tag below ${WEAK_SCORE} points and no ${LOST_NET} or more speakers lost net.`]),
    ...sections.flatMap((s) => s.body),
    '',
    '## The rule on simulated data',
    '',
    '| sample | compact worse by | swap rate | on | off | undecided |',
    '|---|---|---|---|---|---|',
    ...input.simulation.map(
      (r) =>
        `| ${r.sample} | ${r.worse} | ${r.swapRate ? `1 in ${Math.round(1 / r.swapRate)}` : '0'} | ${r.on.toFixed(0)}% | ${r.off.toFixed(0)}% | ${r.undecided.toFixed(0)}% |`,
    ),
    '',
    '## Limits',
    '',
    '- Not tested: Russian, Dutch, Italian, Portuguese, Finnish and OpenAI-compatible endpoints.',
    '- The Chinese texts are Ming, Qing and early vernacular, the Japanese about 1910 to 1940: a pass covers those, not modern books.',
    '- The PDNC novels are famous, and a model may know who says a line. Playing with Fire, Coalfall and the contemporary group are shown on their own for this reason; contemporary English is not part of the English rule.',
    '- The library books are mostly genre series; their publication decade and genre tags are given by hand.',
    '- PDNC labels quotations only. Narration wrongly given to a character is not scored.',
    '- The readers are models, tested in English and German only.',
    '- The result holds for the models measured.',
    '- Chapters with line breaks inside their paragraphs use full text, whatever this test decides, except English chapters whose lines can be joined: those can use the short format.',
    '',
  ].join('\n');
}
