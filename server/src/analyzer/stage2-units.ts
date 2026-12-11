/* Stage-2 "numbered units" (#2366, plan 298): the server splits a call's body
   into units the model attributes by position. Pure: no I/O, no model calls, no
   config reads. */

import type { SentenceOutput, Stage1Output } from '../handoff/schemas.js';
import { AUDIO_TAGS } from '../parsers/audio-tags.js';
import { locateSentenceRanges } from './dialogue-structure/aligner.js';
import { conventionsFor } from './dialogue-structure/lang/index.js';
import { buildNameIndex } from './dialogue-structure/name-matcher.js';
import { parseChapterStructure } from './dialogue-structure/parser.js';
import type {
  LanguageConventions,
  ParagraphEvidence,
  SpanEvidence,
} from './dialogue-structure/types.js';
import { SENTENCE_SPLIT_RE } from './sentence-split-re.js';
import { cutTags, cutTagsWithMap, WORD_TOKEN_RE } from './stage2-compact.js';

/** Languages the units shape is switched on for. */
export const UNIT_LANGUAGES: readonly string[] = ['en'];

/* A period after a lone capital is an initial ("Seamus T. Steepe"). */
const INITIAL_RE = /(?<![\p{L}\p{M}\p{N}])\p{Lu}\.$/u;
const LAST_WORD_RE = /(?<![\p{L}\p{M}\p{N}])([\p{L}\p{M}]+)\.$/u;

/** Sentence ranges of `text`: offsets into it, whitespace-trimmed. No split
    after one of the language's `abbreviations` or after an initial. Throws for
    zh/ja, whose prose this Latin boundary cannot split. */
export function splitUnitSentences(
  text: string,
  lang: string,
): Array<{ start: number; end: number }> {
  const conventions = conventionsFor(lang);
  if (conventions?.language === 'zh' || conventions?.language === 'ja') {
    throw new Error(`splitUnitSentences has no sentence splitter for '${conventions.language}'`);
  }
  const abbreviations = new Set(conventions?.abbreviations);
  const ranges: Array<{ start: number; end: number }> = [];
  const push = (from: number, to: number): void => {
    const piece = text.slice(from, to);
    const start = from + (piece.length - piece.trimStart().length);
    const end = to - (piece.length - piece.trimEnd().length);
    if (start < end) ranges.push({ start, end });
  };
  let from = 0;
  for (const match of text.matchAll(new RegExp(SENTENCE_SPLIT_RE, 'g'))) {
    const before = text.slice(from, match.index);
    if (INITIAL_RE.test(before)) continue;
    const word = LAST_WORD_RE.exec(before)?.[1];
    if (word && abbreviations.has(word)) continue;
    push(from, match.index);
    from = match.index + match[0].length;
  }
  push(from, text.length);
  return ranges;
}

/** One piece of a call's body the model attributes. `start`/`end` are raw
    offsets into that body; `kind` is its structure span's; `evidence` is the
    speaker a strong dialogue tag names. */
export interface Stage2Unit {
  id: number;
  start: number;
  end: number;
  paragraph: number;
  kind: SpanEvidence['kind'];
  evidence?: string;
}

type Range = { start: number; end: number };
type DraftUnit = Omit<Stage2Unit, 'id' | 'paragraph'>;

const TAG_RUN_RE = new RegExp(`\\[(?:${AUDIO_TAGS.join('|')})\\]\\s*`, 'gi');
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
/* A parser tag is spelled with letters but is not a word of the book. */
const holdsWord = (text: string): boolean => WORD_CHAR_RE.test(text.replace(TAG_RUN_RE, ''));

function extend(unit: Range, piece: Range): void {
  unit.start = Math.min(unit.start, piece.start);
  unit.end = Math.max(unit.end, piece.end);
}

/** The units of one paragraph. A paragraph with no word yields none; otherwise
    each of its non-whitespace characters ends up in exactly one unit. */
function paragraphUnits(body: string, paragraph: ParagraphEvidence, lang: string): DraftUnit[] {
  const units: DraftUnit[] = [];
  const speech: Array<Range & { first?: DraftUnit; last?: DraftUnit }> = [];
  const wordFree: Range[] = [];

  for (const span of paragraph.spans) {
    const raw = body.slice(span.start, span.end);
    const start = span.start + (raw.length - raw.trimStart().length);
    const end = span.end - (raw.length - raw.trimEnd().length);
    if (start >= end) continue;
    const { speaker } = span;
    const evidence =
      speaker?.source === 'tag-name' && speaker.strength !== 'weak'
        ? speaker.characterId
        : undefined;

    /* A sentence piece with no word joins its own span's previous unit, or
       its next one when it leads the span. */
    const own: DraftUnit[] = [];
    let leading: number | undefined;
    for (const sentence of splitUnitSentences(body.slice(start, end), lang)) {
      const piece = { start: start + sentence.start, end: start + sentence.end };
      if (holdsWord(body.slice(piece.start, piece.end))) {
        own.push({
          start: leading ?? piece.start,
          end: piece.end,
          kind: span.kind,
          ...(evidence ? { evidence } : {}),
        });
        leading = undefined;
      } else if (own.length) {
        extend(own[own.length - 1], piece);
      } else {
        leading ??= piece.start;
      }
    }
    if (!own.length) wordFree.push({ start, end });
    if (span.kind === 'speech') speech.push({ start, end, first: own[0], last: own.at(-1) });
    units.push(...own);
  }

  /* Quote glyphs and the leading dash lie outside every span. One that touches
     a speech span belongs to it, by position: a straight `"` both opens and
     closes. */
  const isGlyph = (at: number): boolean =>
    /\S/u.test(body[at]) && !paragraph.spans.some((s) => at >= s.start && at < s.end);
  const bridges = (from: number, to: number): boolean => {
    for (let at = from; at < to; at++) if (/\S/u.test(body[at]) && !isGlyph(at)) return false;
    return true;
  };
  for (let at = paragraph.start; at < paragraph.end; at++) {
    if (!isGlyph(at)) continue;
    const touched =
      speech.find((s) => s.end === at) ??
      speech.find((s) => s.start === at + 1) ??
      speech.filter((s) => s.end <= at && bridges(s.end, at)).at(-1) ??
      speech.find((s) => s.start > at && bridges(at + 1, s.start));
    const unit = touched && (touched.end <= at ? touched.last : touched.first);
    const glyph = { start: at, end: at + 1 };
    if (unit) extend(unit, glyph);
    else wordFree.push(glyph);
  }

  /* Whatever is still word-free joins the previous unit, else the next. */
  for (const piece of wordFree.sort((a, b) => a.start - b.start)) {
    const unit = units.filter((u) => u.start <= piece.start).at(-1) ?? units[0];
    if (unit) extend(unit, piece);
  }
  return units;
}

/** The numbered units of a stage-2 call's body, in reading order: the dialogue
    structure's spans, cut into sentences. */
export function buildStage2Units(
  body: string,
  roster: Stage1Output['characters'],
  conventions: LanguageConventions,
): Stage2Unit[] {
  const units: Stage2Unit[] = [];
  const paragraphs = parseChapterStructure(body, buildNameIndex(roster, conventions));
  paragraphs.forEach((paragraph, index) => {
    for (const unit of paragraphUnits(body, paragraph, conventions.language)) {
      units.push({ id: units.length + 1, paragraph: index, ...unit });
    }
  });
  return units;
}

/** A speaker id as ids are compared: trimmed, NFKC, case-folded. */
export const normaliseSpeakerId = (id: string): string => id.trim().normalize('NFKC').toLowerCase();

/** The first word of `text` as the drift echo compares it: parser tags cut,
    case-folded, `’` read as `'`. Null when it holds no word. */
export function normaliseEcho(text: string): string | null {
  const word = cutTags(text).match(WORD_TOKEN_RE)?.[0];
  return word ? word.toLowerCase().replaceAll('’', "'") : null;
}

/** How many of a call's units may carry a neighbour or stray echo. */
export const echoStrayLimit = (unitCount: number): number =>
  Math.max(1, Math.floor(0.05 * unitCount));

/** Per unit, whether its echo is its own first word (also when a neighbour
    shares that word), the first word of the unit before or after it, or
    neither. `echoes[i]` belongs to `units[i]`. */
export function classifyEchoes(
  body: string,
  units: Stage2Unit[],
  echoes: string[],
): Array<'own' | 'neighbour' | 'stray'> {
  const firstWords = units.map((u) => normaliseEcho(body.slice(u.start, u.end)));
  return units.map((_, i) => {
    const echo = normaliseEcho(echoes[i]);
    if (echo === null) return 'stray';
    if (echo === firstWords[i]) return 'own';
    return echo === firstWords[i - 1] || echo === firstWords[i + 1] ? 'neighbour' : 'stray';
  });
}

/** Shift run lengths: against tag evidence (EV-RUN), and against a full-text
    reply in shadow mode (SH-RUN). */
export const EV_RUN_LENGTH = 2;
export const SH_RUN_LENGTH = 3;

/** What the shift walk found. `offset` +1 means entry k holds unit k−1's
    answer; `atUnit` is the unit id the longest run starts at; each of `runs`
    lists the 0-based indices of the units that extended it. */
export type ShiftRun = {
  shifted: boolean;
  longest: number;
  offset: 1 | -1 | null;
  atUnit: number | null;
  runs: Array<{ offset: 1 | -1; units: number[] }>;
};

/** Looks for stretches where `reply` matches `expected` only when read one
    entry away. A unit undefined on either side, or one where the as-is and
    offset readings are both right or both wrong, neither extends nor breaks a
    run. Both offsets are walked to the end; +1 wins a tie. */
export function findShiftRuns(
  expected: Array<string | undefined>,
  reply: Array<string | undefined>,
  runLength: number,
): ShiftRun {
  const normalise = (id: string | undefined) =>
    id === undefined ? undefined : normaliseSpeakerId(id);
  const want = expected.map(normalise);
  const got = reply.map(normalise);
  const result: ShiftRun = { shifted: false, longest: 0, offset: null, atUnit: null, runs: [] };
  for (const offset of [1, -1] as const) {
    let run: number[] = [];
    const close = (): void => {
      if (run.length > result.longest) {
        result.longest = run.length;
        result.offset = offset;
        result.atUnit = run[0] + 1;
      }
      if (run.length >= runLength) result.runs.push({ offset, units: run });
      run = [];
    };
    for (let i = 0; i < want.length; i++) {
      if (want[i] === undefined || got[i] === undefined) continue;
      const asIs = got[i] === want[i];
      const shifted = got[i + offset] === want[i];
      if (asIs === shifted) continue;
      if (shifted) run.push(i);
      else close();
    }
    close();
  }
  result.shifted = result.longest >= runLength;
  return result;
}

/** For each character of a tag-cut body, the sentence that covers it. */
function paintSentences(
  cutBody: string,
  sentences: SentenceOutput[],
): Array<SentenceOutput | undefined> {
  const painted = new Array<SentenceOutput | undefined>(cutBody.length);
  const needles = sentences.map((s) => ({ text: cutTags(s.text) }));
  locateSentenceRanges(needles, cutBody).forEach((range, i) => {
    if (range) painted.fill(sentences[i], range.start, range.end);
  });
  return painted;
}

/** How far two sentence lists agree on who speaks each non-whitespace character
    of `body`, parser tags excluded. Only characters both lists place are
    compared; `unlocatedChars` counts the ones each list leaves unplaced. */
export function compareSpeakerMaps(
  body: string,
  a: SentenceOutput[],
  b: SentenceOutput[],
): {
  comparedChars: number;
  agreeingChars: number;
  emotionAgreeingChars: number;
  unlocatedChars: { a: number; b: number };
} {
  const { text } = cutTagsWithMap(body);
  const paintedA = paintSentences(text, a);
  const paintedB = paintSentences(text, b);
  const result = {
    comparedChars: 0,
    agreeingChars: 0,
    emotionAgreeingChars: 0,
    unlocatedChars: { a: 0, b: 0 },
  };
  for (let at = 0; at < text.length; at++) {
    if (/\s/u.test(text[at])) continue;
    const left = paintedA[at];
    const right = paintedB[at];
    if (!left) result.unlocatedChars.a++;
    if (!right) result.unlocatedChars.b++;
    if (!left || !right) continue;
    result.comparedChars++;
    if (normaliseSpeakerId(left.characterId) === normaliseSpeakerId(right.characterId)) {
      result.agreeingChars++;
    }
    if ((left.emotion ?? 'neutral') === (right.emotion ?? 'neutral')) {
      result.emotionAgreeingChars++;
    }
  }
  return result;
}

/** Per unit, the speaker of the full-text sentence that covers most of it, or
    undefined when no sentence was placed on it. `mixedUnits` counts the units
    whose placed characters carry more than one speaker. */
export function mapFullSpeakersOntoUnits(
  body: string,
  units: Stage2Unit[],
  full: SentenceOutput[],
): { speakers: Array<string | undefined>; mixedUnits: number } {
  const { text, kept } = cutTagsWithMap(body);
  const painted = paintSentences(text, full);
  const covered = units.map(() => new Map<SentenceOutput, number>());
  let index = 0;
  for (let at = 0; at < text.length; at++) {
    while (index < units.length && kept[at] >= units[index].end) index++;
    const sentence = painted[at];
    if (!sentence || /\s/u.test(text[at])) continue;
    if (index >= units.length || kept[at] < units[index].start) continue;
    covered[index].set(sentence, (covered[index].get(sentence) ?? 0) + 1);
  }
  let mixedUnits = 0;
  const speakers = covered.map((counts) => {
    const ids = new Set([...counts.keys()].map((s) => normaliseSpeakerId(s.characterId)));
    if (ids.size > 1) mixedUnits++;
    return [...counts].sort((x, y) => y[1] - x[1])[0]?.[0].characterId;
  });
  return { speakers, mixedUnits };
}
