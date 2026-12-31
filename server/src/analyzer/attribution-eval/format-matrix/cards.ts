/* Blind reading cards of the stage-2 format test (plan 308, "No labels", "The
   readers are tested" and task 7). Where the two formats name different
   speakers, a card shows the passage and the two names in random order; the key
   is kept in another folder. Cards and answers stay outside the repo. Reachable
   from nothing in the app. */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { conventionsFor } from '../../dialogue-structure/lang/index.js';
import { buildNameIndex } from '../../dialogue-structure/name-matcher.js';
import { parseChapterStructure } from '../../dialogue-structure/parser.js';
import type { LabelledChapter } from '../schema.js';
import { parseRosterSnapshot } from '../roster-schema.js';
import { oneBuildOf, sha256, type Passage, type ResultLine } from './runner.js';
import { seeded, speakersOf, tokenEnd, tokensOf, truthOf, type LabelledSpan } from './score.js';

export const CARDS_PER_SET = 80;
export const BATCH_SIZE = 40;
export const READER_TEST_CARDS = 100;
export const CARD_SEED = 6180;
export const MIN_AGREEMENT = 90;
export const MAX_UNCLEAR = 15;

/* How much of the passage a card shows around the marked words, out to the
   next paragraph end. */
const BEFORE = 1500;
const AFTER = 800;

export type Letter = 'A' | 'B';
export type Answer = Letter | 'neither' | 'unclear';

export interface CardSource {
  readPassage: (passage: Passage) => string;
  readRoster: (passage: Passage) => string;
}

export interface CardInput extends CardSource {
  planned: Passage[];
  /** The result lines of one engine. */
  results: ResultLine[];
  /** Given for labelled passages; without it the dialogue parser says what is speech. */
  labels?: (passage: Passage) => LabelledSpan[];
}

/** A run of speech words the two formats give to different speakers. */
export interface Disagreement {
  passageId: string;
  bookId: string;
  /** Offsets of the run in the passage. */
  from: number;
  to: number;
  words: number;
  full: string;
  compact: string;
  /** The labelled speaker, on labelled passages. */
  truth?: string;
}

export interface Collected {
  /** Speech words of every passage both formats finished. */
  speechWords: number;
  disagreements: Disagreement[];
  /** The server code the results were made on. */
  builds?: string[];
}

/* Which speech each token is in: the labelled speaker, or the parser's speech
   span; null outside speech. */
function speechOf(
  input: CardInput,
  passage: Passage,
  text: string,
): { of: Array<string | null>; truth: Array<string | null> | null } {
  const tokens = tokensOf(text, passage.language);
  if (input.labels) {
    const truth = truthOf(tokens, input.labels(passage));
    return { of: truth, truth };
  }
  const conventions = conventionsFor(passage.language);
  if (!conventions) throw new Error(`no dialogue table for language ${passage.language}`);
  const roster = parseRosterSnapshot(JSON.parse(input.readRoster(passage))).characters;
  const spans = parseChapterStructure(text, buildNameIndex(roster, conventions))
    .flatMap((p) => p.spans)
    .filter((s) => s.kind === 'speech');
  const of = tokens.map((t) => {
    const at = spans.findIndex((s) => t.start >= s.start && t.start < s.end);
    return at < 0 ? null : String(at);
  });
  return { of, truth: null };
}

/** The disagreements of the passages both formats finished, first pass only. A
    word one format's reply does not hold has no second answer and makes no card. */
export function collectDisagreements(input: CardInput): Collected {
  const done = new Map<string, ResultLine>();
  for (const line of input.results) {
    if (line.pass === 1 && line.status === 'ok') done.set(`${line.passageId} ${line.arm}`, line);
  }
  const ids = new Set(input.planned.map((p) => p.id));
  const builds = oneBuildOf([...done.values()].filter((l) => ids.has(l.passageId)));
  const out: Collected = { speechWords: 0, disagreements: [], builds };
  for (const passage of input.planned) {
    const full = done.get(`${passage.id} full`);
    const units = done.get(`${passage.id} units`);
    if (!full || !units) continue;
    const text = input.readPassage(passage);
    const hash = sha256(text);
    if (full.textSha256 !== hash || units.textSha256 !== hash) {
      throw new Error(`the text of passage ${passage.id} is not the one its results were made from`);
    }
    const tokens = tokensOf(text, passage.language);
    const { of, truth } = speechOf(input, passage, text);
    const a = speakersOf(tokens, full.sentences ?? [], passage.language);
    const b = speakersOf(tokens, units.sentences ?? [], passage.language);
    out.speechWords += of.filter((s) => s !== null).length;

    let open: { d: Disagreement; speech: string; last: number } | null = null;
    tokens.forEach((token, i) => {
      const speech = of[i];
      const x = a[i];
      const y = b[i];
      if (speech === null || x === null || y === null || x === y) return;
      const to = tokenEnd(text, token, passage.language);
      if (
        open &&
        open.last === i - 1 &&
        open.speech === speech &&
        open.d.full === x &&
        open.d.compact === y
      ) {
        open.d.to = to;
        open.d.words++;
        open.last = i;
        return;
      }
      const d: Disagreement = {
        passageId: passage.id,
        bookId: passage.bookId,
        from: token.start,
        to,
        words: 1,
        full: x,
        compact: y,
        ...(truth ? { truth: truth[i]! } : {}),
      };
      out.disagreements.push(d);
      open = { d, speech, last: i };
    });
  }
  return out;
}

export interface Card {
  n: number;
  /** The passage around the marked words, which sit between ⟦ and ⟧. */
  text: string;
  a: string;
  b: string;
}

export interface FormatKeyEntry {
  n: number;
  passageId: string;
  bookId: string;
  from: number;
  words: number;
  /** The letter of the short format's answer. */
  compact: Letter;
  /** Which of the key's `strata` the card was drawn from. */
  stratum?: number;
}

export interface ReaderKeyEntry {
  n: number;
  language: 'en' | 'de';
  truth: Letter | 'neither';
}

export interface CardKey {
  set: string;
  kind: 'formats' | 'reader-test';
  /** Disagreements there are, of which the cards are a draw. */
  total: number;
  speechWords: number;
  /** The server code of the results the cards were drawn from. The sets made before this
      was recorded name none. */
  builds?: string[];
  cards: Array<FormatKeyEntry | ReaderKeyEntry>;
  /** Every disagreement drawn from, by identity, with its stratum. */
  population?: Array<[string, number]>;
  /** The drawn cards by identity, with the letter of the short format's answer. */
  drawn?: Array<[string, Letter]>;
  /** The earlier set this one was drawn after, and each stratum's size and cards. */
  prior?: PriorSet;
  strata?: Array<{ total: number; cards: number }>;
}

/** What an earlier set of the same group drew from, and what it drew. */
export interface PriorSet {
  population: Array<[string, number]>;
  drawn: Array<[string, Letter]>;
}

export interface CardSet {
  key: CardKey;
  cards: Card[];
}

function shuffled<T>(list: T[], random: () => number): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function windowOf(text: string, from: number, to: number): string {
  const start = from > BEFORE ? text.lastIndexOf('\n', from - BEFORE) + 1 : 0;
  const next = text.indexOf('\n', to + AFTER);
  const end = next < 0 ? text.length : next;
  return `${text.slice(start, from)}⟦${text.slice(from, to)}⟧${text.slice(to, end)}`;
}

/* The names a card shows. Two characters of one name are told apart by id. */
function namesOf(rosterJson: string, ids: [string, string]): [string, string] {
  const roster = parseRosterSnapshot(JSON.parse(rosterJson)).characters;
  const name = (id: string) =>
    id === 'narrator' ? 'Narrator' : (roster.find((c) => c.id === id)?.name ?? id);
  const [a, b] = ids.map(name);
  return a === b ? [`${a} (${ids[0]})`, `${b} (${ids[1]})`] : [a, b];
}

interface Draft {
  card: Omit<Card, 'n'>;
  key: Omit<FormatKeyEntry, 'n'> | Omit<ReaderKeyEntry, 'n'>;
}

function draftOf(
  d: Disagreement,
  passage: Passage,
  source: CardSource,
  ids: [string, string],
  key: Draft['key'],
): Draft {
  const [a, b] = namesOf(source.readRoster(passage), ids);
  return { card: { text: windowOf(source.readPassage(passage), d.from, d.to), a, b }, key };
}

function numbered(head: Omit<CardKey, 'cards'>, drafts: Draft[]): CardSet {
  return {
    key: { ...head, cards: drafts.map((d, i) => ({ n: i + 1, ...d.key }) as CardKey['cards'][0]) },
    cards: drafts.map((d, i) => ({ n: i + 1, ...d.card })),
  };
}

interface Member {
  d: Disagreement;
  /* One card: its passage, its place, the text it shows and both speakers. */
  id: string;
}

/* The disagreements an earlier set could have drawn are drawn apart from the new
   ones, and apart by the group the earlier set had them in. Its cards are a random
   draw within each group, so keeping them and drawing the rest of the group's
   share at random leaves a random draw of the group (plan 308, "Cards of a later
   build"). */
function drawAfter(members: Member[], prior: PriorSet, random: () => number) {
  const before = new Map(prior.population);
  const drawn = new Set(prior.drawn.map(([id]) => id));
  const groups = new Map<number, Member[]>();
  for (const member of members) {
    const label = before.get(member.id) ?? Infinity;
    groups.set(label, [...(groups.get(label) ?? []), member]);
  }
  const share = (size: number) =>
    members.length <= CARDS_PER_SET
      ? size
      : Math.max(1, Math.round((CARDS_PER_SET * size) / members.length));
  const stratum = new Map<string, number>();
  const chosen: Member[] = [];
  const strata = [...groups.keys()]
    .sort((a, b) => a - b)
    .map((label, i) => {
      const group = groups.get(label)!;
      for (const member of group) stratum.set(member.id, i);
      const kept = group.filter((m) => drawn.has(m.id));
      const others = shuffled(
        group.filter((m) => !drawn.has(m.id)),
        random,
      );
      const more = others.slice(0, Math.max(0, share(group.length) - kept.length));
      chosen.push(...kept, ...more);
      return { total: group.length, cards: kept.length + more.length };
    });
  return { chosen: shuffled(chosen, random), stratum, strata };
}

/** Up to 80 of the disagreements, drawn at random with a seed, in random order.
    After an earlier set, its unchanged cards are kept, so there can be more. */
export function buildCardSet(
  set: string,
  collected: Collected,
  passages: Passage[],
  source: CardSource,
  seed = CARD_SEED,
  prior?: PriorSet,
): CardSet {
  const random = seeded(seed);
  const byId = new Map(passages.map((p) => [p.id, p]));
  const members: Member[] = collected.disagreements.map((d) => {
    const { card } = draftOf(d, byId.get(d.passageId)!, source, [d.full, d.compact], {
      language: 'en',
      truth: 'neither',
    });
    return { d, id: sha256(JSON.stringify([d.passageId, d.from, card.text, card.a, card.b])) };
  });
  const after = prior && drawAfter(members, prior, random);
  const chosen = after ? after.chosen : shuffled(members, random).slice(0, CARDS_PER_SET);
  const letters = new Map(prior?.drawn);
  const drawn: Array<[string, Letter]> = [];
  const drafts = chosen.map(({ d, id }) => {
    /* Drawn for a kept card too, so that the others do not depend on it. */
    const toss: Letter = random() < 0.5 ? 'A' : 'B';
    const compact = letters.get(id) ?? toss;
    drawn.push([id, compact]);
    const ids: [string, string] = compact === 'A' ? [d.compact, d.full] : [d.full, d.compact];
    return draftOf(d, byId.get(d.passageId)!, source, ids, {
      passageId: d.passageId,
      bookId: d.bookId,
      from: d.from,
      words: d.words,
      compact,
      ...(after ? { stratum: after.stratum.get(id)! } : {}),
    });
  });
  return numbered(
    {
      set,
      kind: 'formats',
      total: members.length,
      speechWords: collected.speechWords,
      builds: collected.builds,
      population: members.map((m) => [m.id, after?.stratum.get(m.id) ?? 0]),
      drawn,
      ...(after ? { prior, strata: after.strata } : {}),
    },
    drafts,
  );
}

/** Whether a stored key is the draw `rebuilt` gives. A key made before the
    population was recorded has none to compare. */
export function sameDraw(stored: CardKey, rebuilt: CardKey): boolean {
  const of = ({ builds: _, population, drawn, ...key }: CardKey) =>
    JSON.stringify({ ...key, ...(stored.population ? { population, drawn } : {}) });
  return of(stored) === of(rebuilt);
}

/** What a later build draws after. For a key that recorded none, `rebuild` draws
    the set again from its own results; null where that is not the same set. */
export function priorFrom(stored: CardKey, rebuild: () => CardKey | null): PriorSet | null {
  if (stored.population) return { population: stored.population, drawn: stored.drawn! };
  const made = rebuild();
  if (!made || !sameDraw(stored, made)) return null;
  return { population: made.population!, drawn: made.drawn! };
}

export type CarriedAnswers = Record<keyof Answers, Record<number, Answer>>;

/** The answers of an earlier set for the cards that are unchanged, where that set
    had settled them. */
export function carriedAnswers(next: CardKey, old: CardKey, answers: Answers): CarriedAnswers {
  const numbers = new Map(old.drawn?.map(([id, letter], i) => [`${id} ${letter}`, old.cards[i].n]));
  const out: CarriedAnswers = { first: {}, second: {}, third: {} };
  next.drawn?.forEach(([id, letter], i) => {
    const n = numbers.get(`${id} ${letter}`);
    if (n === undefined) return;
    const a = answers.first.get(n);
    const b = answers.second.get(n);
    const c = answers.third.get(n);
    if (!a || !b || (a !== b && !c)) return;
    const at = next.cards[i].n;
    out.first[at] = a;
    out.second[at] = b;
    if (c) out.third[at] = c;
  });
  return out;
}

export interface ReaderTestPool {
  /** Labelled English disagreements of one engine. */
  collected: Collected;
  passages: Passage[];
  source: CardSource;
}

/** 100 cards: every speech line of the labelled German chapter, with a wrong
    name beside the right one, and for the rest English disagreements. */
export function buildReaderTest(
  english: ReaderTestPool[],
  german: LabelledChapter,
  germanRoster: string,
  seed = CARD_SEED,
): CardSet {
  const random = seeded(seed);
  const speakers = parseRosterSnapshot(JSON.parse(germanRoster))
    .characters.map((c) => c.id)
    .filter((id) => id !== 'narrator');

  let at = 0;
  const germanDrafts: Draft[] = [];
  for (const line of german.lines) {
    const from = german.chapterText.indexOf(line.text, at);
    if (from < 0) throw new Error('a labelled German line is not in its chapter');
    at = from + line.text.length;
    if (line.speakerId === 'narrator') continue;
    const others = speakers.filter((id) => id !== line.speakerId);
    const other = others[Math.floor(random() * others.length)];
    const truth: Letter = random() < 0.5 ? 'A' : 'B';
    const ids: [string, string] =
      truth === 'A' ? [line.speakerId, other] : [other, line.speakerId];
    const [a, b] = namesOf(germanRoster, ids);
    germanDrafts.push({
      card: { text: windowOf(german.chapterText, from, at), a, b },
      key: { language: 'de', truth },
    });
  }

  const pool = english.flatMap((e) => {
    const byId = new Map(e.passages.map((p) => [p.id, p]));
    return e.collected.disagreements.map((d) => ({ d, passage: byId.get(d.passageId)!, e }));
  });
  const englishDrafts = shuffled(pool, random)
    .slice(0, READER_TEST_CARDS - germanDrafts.length)
    .map(({ d, passage, e }) => {
      const swap = random() < 0.5;
      const ids: [string, string] = swap ? [d.compact, d.full] : [d.full, d.compact];
      const truth = ids[0] === d.truth ? 'A' : ids[1] === d.truth ? 'B' : 'neither';
      return draftOf(d, passage, e.source, ids, { language: 'en', truth });
    });

  const drafts = shuffled([...germanDrafts, ...englishDrafts], random);
  return numbered(
    {
      set: 'reader-test',
      kind: 'reader-test',
      total: pool.length,
      speechWords: 0,
      builds: [...new Set(english.flatMap((e) => e.collected.builds ?? []))].sort(),
    },
    drafts,
  );
}

const PROMPT =
  'Read each passage and decide who speaks the marked words, between ⟦ and ⟧. ' +
  'Answer A, B, neither or unclear, with one short reason.';

const render = (card: Card) => `## Card ${card.n}\n\n${card.text}\n\nA: ${card.a}\nB: ${card.b}\n`;

function writeBatches(folder: string, stem: string, cards: string[]): string[] {
  const names: string[] = [];
  for (let i = 0; i < cards.length; i += BATCH_SIZE) {
    const name = `${stem}-${names.length + 1}.md`;
    writeFileSync(join(folder, name), `${PROMPT}\n\n${cards.slice(i, i + BATCH_SIZE).join('\n')}`);
    names.push(name);
  }
  return names;
}

export const keyPath = (cardsDir: string, set: string) => join(cardsDir, 'keys', `${set}.json`);

/** Writes `<cards>/<set>/batch-N.md` and, apart from them, `<cards>/keys/<set>.json`.
    A card with a carried answer is in no batch: its answers are written beside
    them. A set already made is left alone: saved answers belong to its numbers. */
export function writeCardSet(cardsDir: string, set: CardSet, carried?: CarriedAnswers): string[] {
  const key = keyPath(cardsDir, set.key.set);
  if (existsSync(key)) {
    throw new Error(`the card set ${set.key.set} already exists; move ${key} and its folder first`);
  }
  const folder = join(cardsDir, set.key.set);
  mkdirSync(folder, { recursive: true });
  mkdirSync(dirname(key), { recursive: true });
  const unread = set.cards.filter((card) => !carried?.first[card.n]);
  const names = writeBatches(folder, 'batch', unread.map(render));
  if (unread.length < set.cards.length) {
    for (const [i, reader] of (['first', 'second', 'third'] as const).entries()) {
      writeFileSync(join(folder, `reader${i + 1}-carried.json`), JSON.stringify(carried![reader]));
    }
  }
  writeFileSync(key, JSON.stringify(set.key, null, 1));
  return names;
}

export function readKey(setDir: string): CardKey {
  return JSON.parse(readFileSync(keyPath(dirname(setDir), basename(setDir)), 'utf8')) as CardKey;
}

export interface Answers {
  first: Map<number, Answer>;
  second: Map<number, Answer>;
  third: Map<number, Answer>;
}

const ANSWERS: Record<string, Answer> = { a: 'A', b: 'B', neither: 'neither', unclear: 'unclear' };

/** The files `reader<1|2|3>*.json` of a set folder, each mapping a card number
    to an answer, or to `{ "answer": ..., "reason": ... }`. */
export function readAnswers(setDir: string): Answers {
  const answers: Answers = { first: new Map(), second: new Map(), third: new Map() };
  for (const name of readdirSync(setDir).sort()) {
    const reader = /^reader([123])[\w.-]*\.json$/.exec(name)?.[1];
    if (!reader) continue;
    const into = [answers.first, answers.second, answers.third][Number(reader) - 1];
    const file = JSON.parse(readFileSync(join(setDir, name), 'utf8')) as Record<string, unknown>;
    for (const [n, value] of Object.entries(file)) {
      const said =
        typeof value === 'string' ? value : (value as { answer?: unknown } | null)?.answer;
      const answer = ANSWERS[String(said).trim().toLowerCase()];
      if (!answer) throw new Error(`${name}, card ${n}: "${String(said)}" is not an answer`);
      into.set(Number(n), answer);
    }
  }
  return answers;
}

/** Where the first two readers agree, that is the verdict. A third reader
    settles the split cards, and no others. */
export function settle(
  cards: number[],
  answers: Answers,
): { verdicts: Map<number, Answer>; split: number[] } {
  const verdicts = new Map<number, Answer>();
  const split: number[] = [];
  for (const n of cards) {
    const a = answers.first.get(n);
    const b = answers.second.get(n);
    if (!a || !b) throw new Error(`reader ${a ? 2 : 1} has no answer for card ${n}`);
    const verdict = a === b ? a : answers.third.get(n);
    if (verdict) verdicts.set(n, verdict);
    else split.push(n);
  }
  return { verdicts, split };
}

/** The split cards, cut out of the set's batches, for the third reader. */
export function writeSplitBatches(setDir: string, split: number[]): string[] {
  const cards = new Map<number, string>();
  for (const name of readdirSync(setDir).sort()) {
    if (!/^batch-\d+\.md$/.test(name)) continue;
    for (const piece of readFileSync(join(setDir, name), 'utf8').split(/^(?=## Card \d+$)/m)) {
      const n = /^## Card (\d+)/.exec(piece)?.[1];
      if (n) cards.set(Number(n), `${piece.trimEnd()}\n`);
    }
  }
  return writeBatches(
    setDir,
    'split-batch',
    split.map((n) => cards.get(n)!),
  );
}

export interface CardScore {
  cards: number;
  total: number;
  /** Cards each format was right on. */
  compactRight: number;
  fullRight: number;
  neither: number;
  unclear: number;
  compactWords: number;
  fullWords: number;
  /** What a drawn card stands for, on average: in a set drawn after an earlier one
      it differs between the two groups. */
  scale: number;
  /** (compact right − full right) ÷ all speech words, in points. */
  score: number;
}

/** What a card stands for: the disagreements of its stratum over the cards of it. */
export function scaleOf(key: CardKey): (card: FormatKeyEntry) => number {
  const all = key.cards.length ? key.total / key.cards.length : 1;
  return (card) => {
    const stratum = key.strata?.[card.stratum!];
    return stratum ? stratum.total / stratum.cards : all;
  };
}

export function scoreCards(key: CardKey, verdicts: Map<number, Answer>): CardScore {
  const cards = key.cards as FormatKeyEntry[];
  const out: CardScore = {
    cards: cards.length,
    total: key.total,
    compactRight: 0,
    fullRight: 0,
    neither: 0,
    unclear: 0,
    compactWords: 0,
    fullWords: 0,
    scale: cards.length ? key.total / cards.length : 1,
    score: 0,
  };
  const scale = scaleOf(key);
  let net = 0;
  for (const card of cards) {
    const verdict = verdicts.get(card.n);
    if (!verdict) throw new Error(`card ${card.n} of ${key.set} has no verdict`);
    if (verdict === 'neither') out.neither++;
    else if (verdict === 'unclear') out.unclear++;
    else if (verdict === card.compact) {
      out.compactRight++;
      out.compactWords += card.words;
      net += card.words * scale(card);
    } else {
      out.fullRight++;
      out.fullWords += card.words;
      net -= card.words * scale(card);
    }
  }
  if (key.speechWords) out.score = (100 * net) / key.speechWords;
  return out;
}

export interface ReaderFigures {
  cards: number;
  agree: number;
  unclear: number;
  /** Percent of the cards not called unclear that agree with the labels. */
  agreement: number;
  unclearShare: number;
  errorRate: number;
}

export function readerFigures(cards: number, agree: number, unclear: number): ReaderFigures {
  const answered = cards - unclear;
  const agreement = answered ? (100 * agree) / answered : 0;
  return {
    cards,
    agree,
    unclear,
    agreement,
    unclearShare: cards ? (100 * unclear) / cards : 0,
    errorRate: 100 - agreement,
  };
}

export interface ReaderTestResult {
  english: ReaderFigures;
  german: ReaderFigures;
  all: ReaderFigures;
  passed: boolean;
}

/** The readers pass with at least 90% agreement with the labels and at most 15%
    unclear, over all the cards. */
export function judgeReaderTest(key: CardKey, verdicts: Map<number, Answer>): ReaderTestResult {
  const figures = (cards: ReaderKeyEntry[]) => {
    let agree = 0;
    let unclear = 0;
    for (const card of cards) {
      const verdict = verdicts.get(card.n);
      if (!verdict) throw new Error(`card ${card.n} of ${key.set} has no verdict`);
      if (verdict === 'unclear') unclear++;
      else if (verdict === card.truth) agree++;
    }
    return readerFigures(cards.length, agree, unclear);
  };
  const cards = key.cards as ReaderKeyEntry[];
  const all = figures(cards);
  return {
    english: figures(cards.filter((c) => c.language === 'en')),
    german: figures(cards.filter((c) => c.language === 'de')),
    all,
    passed: all.agreement >= MIN_AGREEMENT - 1e-9 && all.unclearShare <= MAX_UNCLEAR + 1e-9,
  };
}
