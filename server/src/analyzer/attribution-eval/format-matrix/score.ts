/* Scores the saved results of the stage-2 format test against the labels (plan
   308, "Scoring"). Pure functions over the runner's result lines and the passage
   texts. Reachable from nothing in the app.

   Everything is counted in words, or in characters for zh and ja. A reply is
   located by aligning its words with the passage's, letters and digits only, in
   order: a retyped or dropped word loses that word and nothing after it. */

import { MAX_TRIES, oneBuildOf, sha256, type Arm, type Passage, type ResultLine } from './runner.js';

export const BOOTSTRAP_DRAWS = 10_000;
export const BOOTSTRAP_SEED = 6180;

export interface Token {
  /** Letters and digits only. */
  key: string;
  /** Offset of the token's first character in the source text. */
  start: number;
}

const WORD_RE = /[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu;
const CHAR_RE = /[\p{L}\p{N}]\p{M}*/gu;

export function tokensOf(text: string, language: string): Token[] {
  const unspaced = /^(?:zh|ja)\b/i.test(language);
  return [...text.matchAll(unspaced ? CHAR_RE : WORD_RE)].map((m) => ({
    key: m[0].replace(/['’]/g, '').normalize('NFC'),
    start: m.index,
  }));
}

/** Where the token ends in the text it came from. */
export function tokenEnd(text: string, token: Token, language: string): number {
  const re = /^(?:zh|ja)\b/i.test(language) ? CHAR_RE : WORD_RE;
  const at = new RegExp(re.source, 'uy');
  at.lastIndex = token.start;
  return token.start + (at.exec(text)?.[0].length ?? 0);
}

/* Myers' diff: for each item of `a`, its partner in `b` on a longest common
   subsequence, or -1. */
function align(a: string[], b: string[]): Int32Array {
  const out = new Int32Array(a.length).fill(-1);
  let from = 0;
  while (from < a.length && from < b.length && a[from] === b[from]) out[from] = from++;
  let endA = a.length;
  let endB = b.length;
  while (endA > from && endB > from && a[endA - 1] === b[endB - 1]) out[--endA] = --endB;
  const n = endA - from;
  const m = endB - from;
  if (!n || !m) return out;

  const max = n + m;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  const goesDown = (at: Int32Array, mid: number, k: number, d: number) =>
    k === -d || (k !== d && at[mid + k - 1] < at[mid + k + 1]);
  search: for (let d = 0; d <= max; d++) {
    trace.push(v.slice(max - d, max + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = goesDown(v, max, k, d) ? v[max + k + 1] : v[max + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[from + x] === b[from + y]) {
        x++;
        y++;
      }
      v[max + k] = x;
      if (x >= n && y >= m) break search;
    }
  }

  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const at = trace[d];
    const k = x - y;
    const down = goesDown(at, d, k, d);
    const prevK = down ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at[d + prevK];
    const prevY = d === 0 ? 0 : prevX - prevK;
    const snakeX = d === 0 || down ? prevX : prevX + 1;
    const snakeY = d === 0 || !down ? prevY : prevY + 1;
    while (x > snakeX && y > snakeY) {
      x--;
      y--;
      out[from + x] = from + y;
    }
    x = prevX;
    y = prevY;
  }
  return out;
}

export interface Sentence {
  characterId: string;
  text: string;
}

/** For each token of the passage, the speaker the reply gave it, or null when
    the reply's text does not hold it. */
export function speakersOf(
  tokens: Token[],
  sentences: Sentence[],
  language: string,
): Array<string | null> {
  const reply: string[] = [];
  const speaker: string[] = [];
  for (const s of sentences) {
    for (const t of tokensOf(s.text, language)) {
      reply.push(t.key);
      speaker.push(s.characterId);
    }
  }
  const partner = align(
    tokens.map((t) => t.key),
    reply,
  );
  return tokens.map((_, i) => (partner[i] < 0 ? null : speaker[partner[i]]));
}

export interface LabelledSpan {
  speakerId: string;
  start: number;
  end: number;
}

/** For each token, the labelled speaker, or null outside the labelled speech. */
export function truthOf(tokens: Token[], spans: LabelledSpan[]): Array<string | null> {
  return tokens.map(
    (t) => spans.find((s) => t.start >= s.start && t.start < s.end)?.speakerId ?? null,
  );
}

export interface ArmCount {
  /** Speech words given the labelled speaker. */
  right: number;
  /** Speech words the reply's text holds. */
  located: number;
}

export interface PassageScore {
  passageId: string;
  bookId: string;
  /** Speech words of the passage. */
  total: number;
  full: ArmCount;
  compact: ArmCount;
}

export function countArm(
  truth: Array<string | null>,
  predicted: Array<string | null>,
): ArmCount {
  const count = { right: 0, located: 0 };
  truth.forEach((speaker, i) => {
    if (speaker === null || predicted[i] === null) return;
    count.located++;
    if (predicted[i] === speaker) count.right++;
  });
  return count;
}

const points = (part: number, whole: number) => (whole ? (100 * part) / whole : 0);

export interface Accuracy {
  full: number;
  compact: number;
  /** compact − full, in points. */
  score: number;
}

/** Both figures of the plan: with unlocated words counted wrong (the score), and
    leaving them out. */
export function accuracyOf(passages: PassageScore[]): { counted: Accuracy; located: Accuracy } {
  const sum = (f: (p: PassageScore) => number) => passages.reduce((n, p) => n + f(p), 0);
  const total = sum((p) => p.total);
  const right = { full: sum((p) => p.full.right), compact: sum((p) => p.compact.right) };
  const full = points(right.full, total);
  const compact = points(right.compact, total);
  const fullLocated = points(right.full, sum((p) => p.full.located));
  const compactLocated = points(right.compact, sum((p) => p.compact.located));
  return {
    counted: { full, compact, score: points(right.compact - right.full, total) },
    located: { full: fullLocated, compact: compactLocated, score: compactLocated - fullLocated },
  };
}

/** A small seeded generator (mulberry32), so an interval repeats exactly. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Interval {
  low: number;
  high: number;
}

/** The 95% interval of the score: books are drawn with replacement, then the
    passages of each drawn book. */
export function bootstrap(
  passages: PassageScore[],
  draws = BOOTSTRAP_DRAWS,
  seed = BOOTSTRAP_SEED,
): Interval {
  if (!passages.length) return { low: 0, high: 0 };
  const byBook = new Map<string, PassageScore[]>();
  /* Sorted, so that the order the results were saved in does not matter. */
  for (const p of [...passages].sort((a, b) => (a.passageId < b.passageId ? -1 : 1))) {
    const list = byBook.get(p.bookId);
    if (list) list.push(p);
    else byBook.set(p.bookId, [p]);
  }
  const books = [...byBook.keys()].sort().map((k) => byBook.get(k)!);
  const random = seeded(seed);
  const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)];
  const scores = new Float64Array(draws);
  for (let d = 0; d < draws; d++) {
    let diff = 0;
    let total = 0;
    for (let b = 0; b < books.length; b++) {
      const book = pick(books);
      for (let i = 0; i < book.length; i++) {
        const p = pick(book);
        diff += p.compact.right - p.full.right;
        total += p.total;
      }
    }
    scores[d] = points(diff, total);
  }
  scores.sort();
  return {
    low: scores[Math.floor(0.025 * draws)],
    high: scores[Math.ceil(0.975 * draws) - 1],
  };
}

export interface Measurement {
  planned: number;
  /** Passages where both formats finished: only these are scored. */
  finished: number;
  passages: PassageScore[];
  accuracy: { counted: Accuracy; located: Accuracy };
  interval: Interval;
  shortCalls: number;
  fallbacks: Record<string, number>;
  /** compact's output tokens over full's, fallbacks included. */
  tokenRatio: number;
  /** compact's time over full's, without rate-limit waits, with every second
      request and failed try of the scored passages. */
  timeRatio: number;
  /** Calls of the scored passages that reported no output tokens. */
  callsWithoutTokens: number;
  /** Words of the passages the reply does not hold, in percent. */
  lost: { full: number; compact: number };
  /** Passages a format gave up on. */
  failed: { full: number; compact: number };
  /** Every failed try, by reason. */
  failures: { full: Record<string, number>; compact: Record<string, number> };
}

export interface MeasureInput {
  /** The passages of one language that the rule covers. */
  planned: Passage[];
  /** The result lines of one engine. */
  results: ResultLine[];
  readPassage: (passage: Passage) => string;
  labels: (passage: Passage) => LabelledSpan[];
  /** In place of the labels, for passages that have none: the card verdicts. */
  score?: (passage: Passage) => Pick<PassageScore, 'total' | 'full' | 'compact'>;
  draws?: number;
}

const add = (counts: Record<string, number>, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1;
};

/** Everything the decision rule reads, for one engine and language. The second
    pass over some passages is not scored. */
export function measure(input: MeasureInput): Measurement {
  const ids = new Set(input.planned.map((p) => p.id));
  const done = new Map<string, ResultLine>();
  const tries = new Map<string, number>();
  const failures: Measurement['failures'] = { full: {}, compact: {} };
  const name = (arm: Arm) => (arm === 'full' ? 'full' : 'compact');
  for (const line of input.results) {
    if (line.pass !== 1 || !ids.has(line.passageId)) continue;
    const key = `${line.passageId} ${line.arm}`;
    if (line.status === 'ok') done.set(key, line);
    else {
      tries.set(key, (tries.get(key) ?? 0) + 1);
      add(failures[name(line.arm)], line.reason ?? 'unknown');
    }
  }

  oneBuildOf(done.values());

  const passages: PassageScore[] = [];
  const fallbacks: Record<string, number> = {};
  const failed = { full: 0, compact: 0 };
  const tokens = { full: 0, units: 0 };
  const lost = { full: 0, units: 0 };
  const scoredIds = new Set<string>();
  let words = 0;
  let shortCalls = 0;
  let callsWithoutTokens = 0;
  for (const passage of input.planned) {
    for (const arm of ['full', 'units'] as const) {
      const key = `${passage.id} ${arm}`;
      if (!done.has(key) && (tries.get(key) ?? 0) >= MAX_TRIES) failed[name(arm)]++;
    }
    const full = done.get(`${passage.id} full`);
    const units = done.get(`${passage.id} units`);
    if (!full || !units) continue;

    const text = input.readPassage(passage);
    const hash = sha256(text);
    if (full.textSha256 !== hash || units.textSha256 !== hash) {
      throw new Error(`the text of passage ${passage.id} is not the one its results were made from`);
    }
    const passageTokens = tokensOf(text, passage.language);
    const verdicts = input.score?.(passage);
    const truth = verdicts ? [] : truthOf(passageTokens, input.labels(passage));
    words += passageTokens.length;
    scoredIds.add(passage.id);

    const counts = {} as Record<Arm, ArmCount>;
    for (const line of [full, units]) {
      const predicted = speakersOf(passageTokens, line.sentences ?? [], passage.language);
      counts[line.arm] = countArm(truth, predicted);
      lost[line.arm] += predicted.filter((s) => s === null).length;
      for (const call of line.calls) {
        const output = call.usage?.outputTokens ?? call.evalCount;
        if (output === undefined) callsWithoutTokens++;
        else tokens[line.arm] += output;
      }
    }
    shortCalls += units.shortCalls;
    for (const reason of units.fallbacks) add(fallbacks, reason);
    passages.push({
      passageId: passage.id,
      bookId: passage.bookId,
      total: truth.filter((s) => s !== null).length,
      full: counts.full,
      compact: counts.units,
      ...verdicts,
    });
  }

  if (passages.length && (!tokens.full || !tokens.units)) {
    throw new Error('the results record no output tokens');
  }
  if (!input.score && passages.length && passages.every((p) => p.total === 0)) {
    throw new Error('the labels mark no speech in any scored passage');
  }
  const time = { full: 0, units: 0 };
  for (const line of input.results) {
    if (line.pass === 1 && scoredIds.has(line.passageId)) {
      time[line.arm] += line.wallMs - line.throttleMs;
    }
  }
  return {
    planned: input.planned.length,
    finished: passages.length,
    passages,
    accuracy: accuracyOf(passages),
    interval: bootstrap(passages, input.draws),
    shortCalls,
    fallbacks,
    tokenRatio: tokens.full ? tokens.units / tokens.full : 0,
    timeRatio: time.full ? time.units / time.full : 0,
    callsWithoutTokens,
    lost: { full: points(lost.full, words), compact: points(lost.units, words) },
    failed,
    failures,
  };
}
