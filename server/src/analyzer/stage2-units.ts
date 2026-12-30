/* Stage-2 "numbered units" (#2366, plan 298): the server splits a call's body
   into units the model attributes by position. Pure: no I/O, no model calls, no
   config reads. */

import { z } from 'zod';
import { extractInlineEmotion } from '../handoff/emotion-from-tags.js';
import type { SentenceOutput, Stage1Output, Stage2UnitsOutput } from '../handoff/schemas.js';
import { AUDIO_TAGS } from '../parsers/audio-tags.js';
import { unicodeKebab } from '../util/safe-id.js';
import { locateSentenceRanges } from './dialogue-structure/aligner.js';
import { conventionsFor } from './dialogue-structure/lang/index.js';
import type { AnalysisEngine } from './model-id.js';
import { buildNameIndex, type RosterEntry } from './dialogue-structure/name-matcher.js';
import { parseChapterStructure } from './dialogue-structure/parser.js';
import type {
  LanguageConventions,
  ParagraphEvidence,
  SpanEvidence,
} from './dialogue-structure/types.js';
import { REASONING_LEVELS } from './reasoning-level.js';
import { isStopword } from './roster-coverage.js';
import { SENTENCE_SPLIT_RE } from './sentence-split-re.js';
import { cutTags, cutTagsWithMap, WORD_TOKEN_RE } from './stage2-compact.js';

/** Languages the units shape is switched on for, per analyzer engine, set from
    the #6180 test (2026-12-29) and, for Russian on `local`, the #6593
    comparison (2026-12-30). `gemini`: ja and zh stay on full text (ja: no time
    saved, too many replies were rejected and redone; zh: lost more text, and
    scored -5.19), and ru is not measured (its test passages are from private
    books, which may not be sent to Google). `openai` (any OpenAI-compatible
    endpoint) is not measured: it keeps `en` by the owner's decision. */
export const UNIT_LANGUAGES: Record<AnalysisEngine, readonly string[]> = {
  local: ['en', 'de', 'es', 'fr', 'ja', 'zh', 'ru'],
  gemini: ['en', 'de', 'es', 'fr'],
  openai: ['en'],
};

/* A period after a lone capital is an initial ("Seamus T. Steepe"). */
const INITIAL_RE = /(?<![\p{L}\p{M}\p{N}])\p{Lu}\.$/u;
const LAST_WORD_RE = /(?<![\p{L}\p{M}\p{N}])([\p{L}\p{M}]+)\.$/u;

/* es/fr titles for this splitter alone: name matching reads a table's `abbreviations`. */
const SPLITTER_ABBREVIATIONS: Record<string, string> = {
  es: 'Sr Sra Srta Sres Sras Srtas Dr Dra Dª Dña Da Sto Sta Excmo Excma Ilmo Ilma Gral Cap cap Prof Lic Mons Fr pág págs pp núm núms Mr Mrs Ms Exmo Exma',
  fr: 'MM Mme Mmes Mlle Mlles Dr Pr Me Mgr St Ste chap p cf Mr Mrs Ms',
};
/* These often end a sentence too, so they join only a lowercase continuation. */
const BEFORE_LOWERCASE: Record<string, string> = { es: 'Ud Uds Vd Vds Vm', fr: 'Cie' };
const listed = (lists: Record<string, string>, language = ''): string[] =>
  lists[language]?.split(' ') ?? [];

/* The zh/ja boundary: full-width sentence-ending marks, plus any closing quotes
   and brackets after them; no space follows. A straight `"` closes only when an
   odd number of them precede it, else it opens the next sentence. */
const UNSPACED_SENTENCE_END_RE =
  /(?:[。！？…]+(?:[\p{Pe}\p{Pf}]|(?<=^[^"]*"(?:[^"]*"[^"]*")*[^"]*)")*)+/gu;

/** Whether `language` (a convention table's) is written without spaces. */
export const isUnspaced = (language: string | undefined): boolean =>
  language === 'zh' || language === 'ja';

/** Sentence ranges of `text`: offsets into it, whitespace-trimmed. zh/ja split
    after `。！？…`; other languages split at the Latin boundary, never after one
    of the language's `abbreviations` or after an initial. */
export function splitUnitSentences(
  text: string,
  lang: string,
): Array<{ start: number; end: number }> {
  const conventions = conventionsFor(lang);
  const abbreviations = new Set([
    ...(conventions?.abbreviations ?? []),
    ...listed(SPLITTER_ABBREVIATIONS, conventions?.language),
  ]);
  const beforeLowercase = new Set(listed(BEFORE_LOWERCASE, conventions?.language));
  const dashOpensSpeech = listed(SPLITTER_ABBREVIATIONS, conventions?.language).length > 0;
  const ranges: Array<{ start: number; end: number }> = [];
  const push = (from: number, to: number): void => {
    const piece = text.slice(from, to);
    const start = from + (piece.length - piece.trimStart().length);
    const end = to - (piece.length - piece.trimEnd().length);
    if (start < end) ranges.push({ start, end });
  };
  let from = 0;
  if (isUnspaced(conventions?.language)) {
    for (const match of text.matchAll(UNSPACED_SENTENCE_END_RE)) {
      push(from, match.index + match[0].length);
      from = match.index + match[0].length;
    }
    push(from, text.length);
    return ranges;
  }
  for (const match of text.matchAll(new RegExp(SENTENCE_SPLIT_RE, 'g'))) {
    const before = text.slice(from, match.index);
    if (INITIAL_RE.test(before)) continue;
    const word = LAST_WORD_RE.exec(before)?.[1];
    const next = text.slice(match.index + match[0].length);
    /* es/fr: a dash there is the next speaker's line, so a title does not join it. */
    if (word && abbreviations.has(word) && !(dashOpensSpeech && /^[-–—―]/.test(next))) continue;
    if (word && beforeLowercase.has(word) && /^\p{Ll}/u.test(next)) continue;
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
  /* Set on zh/ja units, whose echo is two characters and not a word. */
  unspaced?: true;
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
    const after = speech.find((s) => s.start === at + 1);
    /* zh/ja set no space, so an inner `「` touches both sides: it opens the right one. */
    const touched =
      (isUnspaced(lang) && opensText(body, at) ? after : undefined) ??
      speech.find((s) => s.end === at) ??
      after ??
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
  /** #6321 — the whole chapter's answer, when `body` is a part of it. */
  straightSingle?: boolean,
): Stage2Unit[] {
  const units: Stage2Unit[] = [];
  const paragraphs = parseChapterStructure(body, buildNameIndex(roster, conventions), {
    straightSingle,
  });
  paragraphs.forEach((paragraph, index) => {
    for (const unit of paragraphUnits(body, paragraph, conventions.language)) {
      units.push({
        id: units.length + 1,
        paragraph: index,
        ...unit,
        ...(isUnspaced(conventions.language) ? { unspaced: true as const } : {}),
      });
    }
  });
  return units;
}

/** The body as the model sees it: `<id>: <raw unit slice>` one per line, parser
    tags kept, a blank line between paragraphs. */
export function renderUnitLines(body: string, units: Stage2Unit[]): string {
  return units
    .map((unit, i) => {
      const gap = i > 0 && unit.paragraph !== units[i - 1].paragraph ? '\n' : '';
      return `${gap}${unit.id}: ${body.slice(unit.start, unit.end)}`;
    })
    .join('\n');
}

/** A speaker id as ids are compared: trimmed, NFKC, case-folded. */
export const normaliseSpeakerId = (id: string): string => id.trim().normalize('NFKC').toLowerCase();

/* #6648 — some books print `It‘s`, so `’` and `‘` read as `'` before words are cut; offsets
   do not move. A `‘` can also open a quotation glued to the word before it (`said‘Yes`), where
   that joins two words, so split location and the echo check also try `‘` as printed. */
type Reading = (text: string) => string;
const straighten: Reading = (text) => text.replace(/[‘’]/g, "'");
const asPrinted: Reading = (text) => text.replaceAll('’', "'");
const READINGS = [straighten, asPrinted];

/** The first word of `text` as the drift echo compares it: parser tags cut,
    case-folded, apostrophes straightened. For `unspaced` (zh/ja) text, where a "word"
    is a whole clause, its first two characters, read as printed: there `‘` and `’`
    are quotation marks. Null when it holds no word. */
export function normaliseEcho(
  text: string,
  unspaced = false,
  reading: Reading = straighten,
): string | null {
  const word = (unspaced ? asPrinted : reading)(cutTags(text)).match(WORD_TOKEN_RE)?.[0];
  if (!word) return null;
  const whole = word.toLowerCase();
  return unspaced ? [...whole].slice(0, 2).join('') : whole;
}

const ECHO_TAG_RE = new RegExp(`\\[(${AUDIO_TAGS.join('|')})\\]`, 'i');
/* The tag a unit opens with, behind any quote marks and spaces. */
const LEADING_UNIT_TAG_RE = new RegExp(
  `^[\\s\\p{Quotation_Mark}]*\\[(${AUDIO_TAGS.join('|')})\\]`,
  'iu',
);

/** zh/ja only: whether `echo`, two characters or more and holding a word, is
    literally how `text` starts. The model's two characters for `「且说` are
    `「且`, which `normaliseEcho` cuts to one. */
function startsUnit(text: string, echo: string, unspaced?: boolean): boolean {
  if (!unspaced || normaliseEcho(echo, unspaced) === null) return false;
  const start = cutTags(echo).trim();
  return [...start].length >= 2 && cutTags(text).trim().startsWith(start);
}

/** Whether `echo` names the unit `text`: its first word, whole or cut at its
    apostrophe, or (for an echo with no word) the tag it opens with, or in zh/ja
    the unit's own start (see `startsUnit`). */
function echoesUnit(text: string, echo: string, unspaced?: boolean): boolean {
  if (startsUnit(text, echo, unspaced)) return true;
  if (normaliseEcho(echo, unspaced) === null) {
    const tag = ECHO_TAG_RE.exec(echo)?.[1].toLowerCase();
    return tag !== undefined && tag === LEADING_UNIT_TAG_RE.exec(text)?.[1].toLowerCase();
  }
  return READINGS.some((reading) => {
    const word = normaliseEcho(echo, unspaced, reading);
    const first = normaliseEcho(text, unspaced, reading);
    return word === first || (!!first?.includes("'") && word === first.split("'")[0]);
  });
}

/** Whether `echo` is punctuation only and `text` opens with it (#6490). */
function opensWith(text: string, echo: string): boolean {
  const mark = cutTags(echo).trim();
  return mark !== '' && !WORD_CHAR_RE.test(mark) && cutTags(text).trim().startsWith(mark);
}

/* A zh/ja "word" is a whole clause, so a split or a near echo there is read on
   characters. */
const CHARACTER_RE = /[\p{L}\p{N}]/gu;

/** zh/ja (#6490): whether one of the echo's two characters is how `text` has it, in
    the same place. */
function nearlyOpens(text: string, echo: string): boolean {
  const [want, have] = [echo, text].map((t) => (cutTags(t).match(CHARACTER_RE) ?? []).slice(0, 2));
  return want.length === 2 && want.some((c, k) => c === have[k]);
}

/** How many of a call's units may carry a neighbour or stray echo. */
export const echoStrayLimit = (unitCount: number): number =>
  Math.max(1, Math.floor(0.05 * unitCount));

/* #6490 — a mark shared with a neighbour proves nothing about where a line's answer came
   from, so it counts neither way only in short runs and on a small share of a call. */
export const SILENT_RUN_LENGTH = 3;
export const SILENT_SHARE = 0.2;

/** Per unit, whether its echo names it (see `echoesUnit`; this wins when a
    neighbour matches too), names the unit before or after it the same way, or
    neither. A zh/ja echo of one character names the unit that starts with it, unless a
    unit beside it does too. A punctuation echo the unit opens with names it, and so does
    a zh/ja echo that is `nearlyOpens`; either is `silent`,
    when a neighbour matches it the same way, and is then counted neither way; a `silent` run
    longer than `SILENT_RUN_LENGTH`, or more `silent` units than `SILENT_SHARE` of the
    call, are strays instead. `echoes[i]` belongs to `units[i]`. */
export function classifyEchoes(
  body: string,
  units: Stage2Unit[],
  echoes: string[],
): Array<'own' | 'neighbour' | 'stray' | 'silent'> {
  const texts = units.map((u) => body.slice(u.start, u.end));
  const kinds = texts.map((text, i): 'own' | 'neighbour' | 'stray' | 'silent' => {
    const { unspaced } = units[i];
    if (echoesUnit(text, echoes[i], unspaced)) return 'own';
    if (opensWith(text, echoes[i])) {
      const near = [texts[i - 1], texts[i + 1]];
      return near.some((t) => t !== undefined && opensWith(t, echoes[i])) ? 'silent' : 'own';
    }
    const near = [texts[i - 1], texts[i + 1]];
    if (near.some((t) => t !== undefined && echoesUnit(t, echoes[i], unspaced))) return 'neighbour';
    const [only, more] = cutTags(echoes[i]).match(CHARACTER_RE) ?? [];
    if (unspaced && only !== undefined && more === undefined) {
      const opens = (t: string | undefined): boolean => t?.match(CHARACTER_RE)?.[0] === only;
      const [own, ...beside] = [text, ...near].map((t) => t !== undefined && opens(cutTags(t)));
      return own && !beside.some(Boolean) ? 'own' : 'stray';
    }
    if (!unspaced || !nearlyOpens(text, echoes[i])) return 'stray';
    return near.some((t) => t !== undefined && nearlyOpens(t, echoes[i])) ? 'silent' : 'own';
  });
  let from = 0;
  for (let i = 0; i <= kinds.length; i++) {
    if (kinds[i] === 'silent') continue;
    if (i - from > SILENT_RUN_LENGTH) kinds.fill('stray', from, i);
    from = i + 1;
  }
  const silent = kinds.filter((kind) => kind === 'silent').length;
  if (silent <= Math.max(SILENT_RUN_LENGTH, SILENT_SHARE * units.length)) return kinds;
  return kinds.map((kind) => (kind === 'silent' ? 'stray' : kind));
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

/* #6490 — below the UI's low-confidence line (0.75). */
const REVIEW_CONFIDENCE = 0.5;

/** A rebuilt sentence a person should check: its `split` was dropped. The mark travels
    with the sentence until `applyReviewMarks`. */
export type ReviewSentence = SentenceOutput & { review?: 'split' };

/** Lowers the confidence of the marked sentences and drops the mark. It runs after the
    structure engine, which sets a confidence of its own. */
export function applyReviewMarks(sentences: ReviewSentence[]): void {
  for (const sentence of sentences) {
    if (!sentence.review) continue;
    sentence.confidence = Math.min(sentence.confidence ?? 1, REVIEW_CONFIDENCE);
    delete sentence.review;
  }
}

export type UnitsRejectReason =
  | 'unit-numbers'
  | 'empty-speaker'
  | 'unknown-speaker'
  | 'split-not-found'
  | 'split-ambiguous'
  | 'shifted'
  | 'echo-mismatch';

export type EchoCounts = { own: number; neighbour: number; stray: number };

export type UnitsRehydrateResult =
  | {
      ok: true;
      sentences: SentenceOutput[];
      splits: number;
      serverStampedEmotions: number;
      evRun: ShiftRun;
      echo: EchoCounts;
      unknownSpeakers: number;
    }
  | {
      ok: false;
      reason: UnitsRejectReason;
      detail: string;
      /* All null only when the unit numbers are wrong (U1). */
      evRun: ShiftRun | null;
      echo: EchoCounts | null;
      unknownSpeakers: number | null;
    };

/* The model writes `c` only below the UI's low-confidence line. */
const DEFAULT_CONFIDENCE = 0.9;
const TRAILING_TAG_RE = new RegExp(`\\[(?:${AUDIO_TAGS.join('|')})\\]\\s*$`, 'i');

/* Each guillemet and the one that can open the quotation it closes. */
const GUILLEMET_PAIRS: Record<string, string> = { '«': '»', '»': '«', '‹': '›', '›': '‹' };

/** Whether the character at `at` opens what follows it. A straight quote, a
    guillemet (French and German point it opposite ways) or a dash does so only when it does not hang off the text before it: `"Go,"then`
    keeps its closing quote. */
function opensText(body: string, at: number): boolean {
  /* German closes with `“`: while a `„` waits for it, it opens nothing. */
  if (body[at] === '“' && body.lastIndexOf('„', at) > body.lastIndexOf('“', at - 1)) return false;
  /* French closes with `»` and German with `«`: while the other one, having opened,
     waits for it, it opens nothing. Looks no further back than its own line. */
  const pair = GUILLEMET_PAIRS[body[at]];
  if (pair) {
    const open = body.lastIndexOf(pair, at);
    const waits = open > body.lastIndexOf(body[at], at - 1) && open > body.lastIndexOf('\n', at);
    /* `«` and `‹` close only with no space before them: a repeated `»` opens nothing. */
    const hangs = '»›'.includes(body[at]) || !/\s/u.test(body[at - 1] ?? ' ');
    if (hangs && waits && opensText(body, open)) return false;
  }
  if ('“‘([{「『（《【〈〔¿¡„‚'.includes(body[at])) return true;
  if (!pair && !`"'-–—`.includes(body[at])) return false;
  return at === 0 || /\s/u.test(body[at - 1]) || opensText(body, at - 1);
}

/** Where a split's second part begins: its first matched word, moved left over
    the parser tags and opening marks directly before it, never past `floor`. */
function splitCut(body: string, wordAt: number, floor: number): number {
  let at = wordAt;
  for (;;) {
    const tag = TRAILING_TAG_RE.exec(body.slice(floor, at));
    /* French sets a space inside `« ` and `‹ `. */
    const spaced = /[«‹]\s+$/u.exec(body.slice(floor, at));
    if (tag) at = floor + tag.index;
    else if (spaced && opensText(body, floor + spaced.index)) at = floor + spaced.index;
    else if (at > floor && opensText(body, at - 1)) at -= 1;
    else return at;
  }
}

/** U3: the raw offset at which `start` splits `unit`, found on word tokens (zh/ja:
    letters and digits) inside that unit only, or the reason it cannot. */
function locateSplit(
  body: string,
  unit: Stage2Unit,
  start: string,
): number | 'split-not-found' | 'split-ambiguous' {
  const { text, kept } = cutTagsWithMap(body.slice(unit.start, unit.end));
  const pattern = unit.unspaced ? CHARACTER_RE : WORD_TOKEN_RE;
  if (!cutTags(start).match(pattern)) return 'split-not-found';
  const search = (reading: Reading) => {
    const tokens = [...reading(text).matchAll(pattern)];
    const wanted: string[] = reading(cutTags(start)).match(pattern) ?? [];
    const found = tokens.flatMap((_, i) =>
      wanted.every((word, k) => tokens[i + k]?.[0] === word) ? [i] : [],
    );
    return { tokens, found };
  };
  let { tokens, found } = search(straighten);
  /* Only when nothing is found: a second reading does not settle an ambiguous start. */
  if (!found.length) ({ tokens, found } = search(asPrinted));
  if (found.length > 1) return 'split-ambiguous';
  /* No match, or one at the unit's first word, leaves no first part. */
  if (!found[0]) return 'split-not-found';
  return splitCut(body, unit.start + kept[tokens[found[0]].index], unit.start);
}

/** #6490 — whether a split's `start` is how `unit` starts. One longer than the unit must
    be how the text goes on. */
function startsAt(body: string, unit: Stage2Unit, start: string): boolean {
  const pattern = unit.unspaced ? CHARACTER_RE : WORD_TOKEN_RE;
  return READINGS.some((reading) => {
    const words = (text: string) =>
      (reading(cutTags(text)).match(pattern) ?? []).map((word) => word.toLowerCase());
    const wanted = words(start);
    const have = words(body.slice(unit.start));
    return wanted.length > 0 && wanted.every((word, k) => word === have[k]);
  });
}

/* How many numbers of each kind a `unit-numbers` detail lists. */
const LISTED_NUMBERS = 5;

/** U1: the reply's entries in unit order, when their numbers are exactly
    1..unitCount, each once; else what is wrong with them. `reply` is not
    changed. */
export function orderUnitEntries(
  unitCount: number,
  reply: Stage2UnitsOutput,
): { ok: true; entries: Stage2UnitsOutput['u'] } | { ok: false; detail: string } {
  const seen = new Set<number>();
  const repeated = new Set<number>();
  const outOfRange = new Set<number>();
  for (const [n] of reply.u) {
    if (n < 1 || n > unitCount) outOfRange.add(n);
    else if (seen.has(n)) repeated.add(n);
    else seen.add(n);
  }
  const missing: number[] = [];
  for (let n = 1; n <= unitCount; n++) if (!seen.has(n)) missing.push(n);
  const wrong = (
    [
      ['missing', missing],
      ['repeated', [...repeated]],
      ['out of range', [...outOfRange]],
    ] as const
  ).filter(([, numbers]) => numbers.length);
  if (wrong.length) {
    const detail = wrong
      .map(([what, numbers]) => `${what} ${numbers.slice(0, LISTED_NUMBERS).join(', ')}`)
      .join('; ');
    return { ok: false, detail };
  }
  return { ok: true, entries: [...reply.u].sort(([a], [b]) => a - b) };
}

/* Titles that stand before a name. */
const HONORIFICS = new Set(
  (
    'm mr mister mrs ms miss mx dr doctor madame monsieur mademoiselle mme mlle signor signora ' +
    'signorina herr frau fraulein senor senora senorita don dona sir lady lord dame master ' +
    'mistress madam rev reverend father brother sister mother uncle aunt captain colonel ' +
    'general major admiral lieutenant sergeant corporal inspector detective constable officer ' +
    'commander commodore professor judge mayor bishop archdeacon vicar rector nurse count ' +
    'countess duke duchess baron baroness prince princess king queen emperor saint st comrade'
  ).split(' '),
);
/* Words that name nobody by themselves, with the honorifics and `isStopword`: relations,
   roles, epithets, particles. */
const OTHER_GENERIC_WORDS = new Set(
  (
    'husband wife son daughter parent baby friend cousin nephew niece grandfather grandmother ' +
    'grandpa grandma granny gran mamma mama papa nanny mum mummy widow servant maid footman ' +
    'butler waiter porter driver coachman clerk cook solicitor lawyer landlord keeper ' +
    'policeman secretary president gentleman stranger unknown male female narrator old young ' +
    'little elder junior senior late poor dear first second third fourth his her my their ' +
    'of and van der den de la le du von y ' +
    /* German, French and Spanish ranks, relations and roles (#6593). Not among the titles
       above, so a surname alone still names `Hauptmann Weber`. `koch`, `richter` and `mari`
       are left out: they are more often names. */
    'hauptmann leutnant oberst feldwebel unteroffizier gefreiter soldat kommandant arzt ' +
    'pfarrer priester polizist wachtmeister kommissar burgermeister graf grafin baronin ' +
    'herzog herzogin furst furstin konig konigin prinzessin kaiser kaiserin mutter vater ' +
    'sohn tochter bruder schwester onkel tante großmutter großvater oma opa ehemann ehefrau ' +
    'fremde fremder diener magd kutscher kochin lehrer lehrerin alte alter wirtin ' +
    'capitaine sergent caporal commandant docteur medecin cure abbe pere mere fils fille ' +
    'frere soeur sœur oncle maman femme epouse enfant garcon homme vieux vieille jeune ' +
    'inconnu inconnue comte comtesse duc duchesse roi reine princesse marquis marquise ' +
    'vicomte maitre maitresse domestique servante valet cocher cuisiniere juge maire ' +
    'commissaire inspecteur ' +
    'capitan teniente coronel sargento cabo comandante medico cura padre madre hijo hija ' +
    'hermano hermana tio tia abuelo abuela esposo esposa marido mujer nino nina chico chica ' +
    'hombre viejo vieja joven desconocido desconocida conde condesa duque duquesa rey reina ' +
    'principe princesa marques marquesa criado criada cochero cocinera maestro maestra juez ' +
    'alcalde'
  ).split(' '),
);
/* Ids that are never read as some other member. */
const FIXED_IDS = new Set(['narrator', 'unknown-male', 'unknown-female']);
/* `'s`, or the bare apostrophe of a plural or a name in s. */
const POSSESSIVE_RE = /['’‘]s(?![\p{L}\p{N}])|s['’‘](?=\s|$)/iu;
const ARTICLES = new Set(['the', 'a', 'an']);

const idWords = (text: string): string[] => unicodeKebab(text).split('-').filter(Boolean);
const withoutArticle = (words: string[]): string[] =>
  words.length > 1 && ARTICLES.has(words[0]) ? words.slice(1) : words;

interface ReplyForm {
  words: string[];
  /* It says whose somebody is (a possessive, `of`, a relation before a genitive or a
     particle): it names its member whole only. */
  relational: boolean;
  /* Its member is written in Cyrillic. */
  cyrillic: boolean;
}

/* #6593 — a reply may write a Cyrillic name in Latin letters, or the reverse (the stage-1
   prompt asks for romanised ids). Only for this reply-against-roster reading: plan 219
   keeps transliteration out of `safe-id` and stored-cast matching. */
const ROMAN: Record<string, string> = Object.fromEntries(
  (
    'а=a б=b в=v г=g д=d е=e ё=e ж=zh з=z и=i й=y к=k л=l м=m н=n о=o п=p р=r с=s т=t у=u ' +
    'ф=f х=kh ц=ts ч=ch ш=sh щ=shch ъ= ы=y ь= э=e ю=yu я=ya і=i ї=yi є=ye ґ=g ў=u'
  )
    .split(' ')
    .map((pair) => pair.split('=')),
);
const romanise = (word: string): string =>
  word.replace(/\p{Script=Cyrillic}/gu, (letter) => ROMAN[letter] ?? letter);

/* #6593 — the Russian words, in Cyrillic with `ё` written `е`. A member written in Cyrillic
   may spell one in Latin letters, in its id or the reply (`kapitan`), so their romanised
   spellings count for such a member only: `mat` is a name in an English cast. */
const russian = (words: string) => {
  const cyrillic = words.split(' ');
  return { cyrillic: new Set(cyrillic), latin: new Set(cyrillic.map(romanise)) };
};
const isRussian = (list: ReturnType<typeof russian>, word: string, latin: boolean): boolean =>
  list.cyrillic.has(word.replaceAll('ё', 'е')) || (latin && list.latin.has(word));

/* Titles that stand before a surname, as `HONORIFICS`. */
const RU_HONORIFICS = russian(
  'господин госпожа барин барыня сударь сударыня мистер миссис мисс сэр леди лорд мадам ' +
    'мадемуазель месье мсье синьор синьора сеньор сеньора сеньорита герр фрау фройляйн пан ' +
    'пани дон донья донна товарищ гражданин гражданка',
);
/* Relations a genitive name follows (`Мать Веры`). An aunt or a grandfather is left out:
   the name after those is their own (`Тётя Маша`). */
const RU_RELATIONS = russian(
  'муж жена сын дочь дочка отец мать мама папа брат сестра внук внучка племянник племянница ' +
    'свекровь свекор теща тесть зять невестка сноха жених невеста вдова вдовец друг подруга ' +
    'приятель подружка сосед соседка слуга служанка',
);
/* Ranks, roles, other relations and words for a person. */
const RU_GENERIC_WORDS = russian(
  'капитан лейтенант майор полковник генерал подполковник сержант ефрейтор рядовой матрос ' +
    'боцман штурман шкипер адмирал командир командующий командор маршал офицер солдат ' +
    'поручик подпоручик ротмистр есаул атаман староста старшина мичман корнет юнкер курсант ' +
    'часовой стражник страж охранник князь княгиня княжна княжич граф графиня барон ' +
    'баронесса герцог герцогиня виконт маркиз маркиза царь царица царевич царевна король ' +
    'королева принц принцесса император императрица святой святая епископ архиепископ поп ' +
    'священник монах монахиня игумен игуменья настоятель дьяк батюшка матушка доктор врач ' +
    'лекарь медсестра санитар профессор учитель учительница директор начальник начальница ' +
    'шеф хозяин хозяйка лакей дворецкий кучер ямщик извозчик водитель шофер повар кухарка ' +
    'секретарь президент министр судья инспектор детектив следователь милиционер ' +
    'полицейский констебль адвокат трактирщик официант официантка продавец продавщица ' +
    'пассажир сторож дворник няня гувернантка колдун ведьма ведун жрец воин рыцарь вождь ' +
    'старейшина губернатор мэр посол сынок маменька папенька мамаша папаша родитель ребенок ' +
    'малыш братец сестрица дед дедушка бабушка баба дядя дядюшка тетя тетушка тетка кузен ' +
    'кузина мужчина женщина человек старик старуха старушка старичок парень девушка девочка ' +
    'мальчик мальчишка девчонка юноша дама господа незнакомец незнакомка гость гостья ' +
    'прохожий голос рассказчик неизвестный неизвестная старый старая молодой молодая ' +
    'маленький маленькая старший старшая младший младшая бедный бедная первый второй третий ' +
    'его ее их мой моя фон ван дер де ле ла',
);

/* #6593 — a German, French or Spanish relation before a particle says whose (`Mutter von
   Vera`, `L'ami d'Hélène`), as `idWords` spells them. A particle alone does not: `Hans von
   Stein` and `Duque de Alba` are names. */
const RELATIONS = new Set(
  (
    'mutter vater sohn tochter bruder schwester onkel tante großmutter grossmutter großvater ' +
    'grossvater oma opa mama papa frau ehefrau gattin ehemann gatte mann witwe witwer freund ' +
    'freundin nachbar nachbarin diener dienerin magd knecht vetter cousin cousine neffe ' +
    'nichte enkel enkelin braut brautigam schwiegermutter schwiegervater kind ' +
    'mere pere fils fille frere soeur sœur oncle maman femme mari epouse enfant ami amie ' +
    'voisin voisine servante domestique valet neveu niece veuve veuf fiance fiancee ' +
    'madre padre hijo hija hermano hermana tio tia abuelo abuela esposo esposa marido mujer ' +
    'nino nina amigo amiga vecino vecina criado criada sirviente sirvienta primo prima ' +
    'sobrino sobrina nieto nieta viuda viudo novio novia suegro suegra yerno nuera'
  ).split(' '),
);
/* `grand-mère`, `belle-mère`, `petit-fils`: two words here. */
const RELATION_PREFIXES = new Set(['grand', 'petit', 'petite', 'beau', 'belle']);
const FOREIGN_ARTICLES = new Set('der die das ein eine le la les l un une el los las una'.split(' '));
const PARTICLES = new Set('von vom des der eines einer de du d del'.split(' '));
const saysWhose = (words: string[]): boolean => {
  let at = FOREIGN_ARTICLES.has(words[0]) ? 1 : 0;
  if (RELATION_PREFIXES.has(words[at])) at++;
  /* `Frau von Stein` is a title and a name; `die Frau von Stein` is his wife. */
  if (at === 0 && words[0] === 'frau' && words[1] === 'von') return false;
  return RELATIONS.has(words[at]) && PARTICLES.has(words[at + 1]);
};

const isHonorific = (word: string, latin: boolean): boolean =>
  HONORIFICS.has(word) || isRussian(RU_HONORIFICS, word, latin);
/* A single letter of an alphabet is an initial; a single Han character can be a name. */
const isGeneric = (word: string, latin: boolean): boolean =>
  /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]$/u.test(word) ||
  isStopword(word) ||
  isHonorific(word, latin) ||
  OTHER_GENERIC_WORDS.has(word) ||
  isRussian(RU_RELATIONS, word, latin) ||
  isRussian(RU_GENERIC_WORDS, word, latin);

/* What two words are compared as. Whether a word is a title, an article or generic is read
   from the word as written, and from the member's word it stands for. */
type Spelling = (word: string) => string;
const asWritten: Spelling = (word) => word;

const sameWords = (a: string[], b: string[], spell: Spelling): boolean =>
  withoutArticle(a).map(spell).join('-') === withoutArticle(b).map(spell).join('-');
const hasWords = (words: string[], form: string[], spell: Spelling): boolean => {
  const spelled = new Set(form.map(spell));
  return words.every((word) => spelled.has(spell(word)));
};

/* Whether the shortened `words` may name the member one of whose forms is `form`. */
function namesForm(
  words: string[],
  { words: form, relational, cyrillic }: ReplyForm,
  spell: Spelling,
): boolean {
  if (sameWords(words, form, spell)) return true;
  /* A description matches whole only: one that is relational, starts with an article, or
     ends in a relation, a role or a title. */
  if (relational || ARTICLES.has(form[0]) || isGeneric(form.at(-1) ?? '', cyrillic)) return false;
  /* A reply word is generic if it is so itself, or the form's word it stands for is. */
  const generic = (word: string): boolean =>
    isGeneric(word, cyrillic) ||
    form.some((f) => spell(f) === spell(word) && isGeneric(f, cyrillic));
  if (!hasWords(words, form, spell) || words.every(generic)) return false;
  /* The one name behind a title (`Mr. Weston`) is a family's: it takes a title to name it. */
  const titled =
    isHonorific(form[0], cyrillic) &&
    form.filter((word) => !isGeneric(word, cyrillic)).length === 1;
  return !titled || words.some((word) => isHonorific(word, cyrillic));
}

function replyForms(member: RosterEntry): ReplyForm[] {
  const cyrillic = [member.name, ...(member.aliases ?? [])].some((raw) =>
    /\p{Script=Cyrillic}/u.test(raw),
  );
  const form = (words: string[], raw: string): ReplyForm => ({
    words,
    relational:
      POSSESSIVE_RE.test(raw) ||
      words.includes('of') ||
      saysWhose(words) ||
      (words.length > 1 && isRussian(RU_RELATIONS, words[0], cyrillic)),
    cyrillic,
  });
  /* Such a description is matched whole, its article aside. */
  const named = [member.name, ...(member.aliases ?? [])].flatMap((raw) => {
    const words = idWords(raw);
    const bare = FOREIGN_ARTICLES.has(words[0]) && saysWhose(words) ? [words.slice(1)] : [];
    return [words, ...bare].map((spelled) => form(spelled, raw));
  });
  if (member.id === 'narrator') return named;
  /* An id that a name or alias spells is covered by that form, which kept its
     apostrophes. */
  const words = idWords(member.id);
  const spelled = named.some((f) => f.words.join('-') === words.join('-'));
  return spelled ? named : [form(words, ''), ...named];
}

/** #6489 — the reply with each shortened speaker id (`harriet` for `harriet-smith`)
    read as the one roster member it names: a whole id, name or alias (a leading article
    aside), or words of a personal name of theirs. No other member may have those words
    in any form, one that could not match included. The narrator is reached by name or alias only. An
    exact id stands, and so does one that names nobody or several. A wrong person is worse
    than an unknown one. An id that no member holds as written is read once more with the
    Cyrillic letters of both sides romanised (#6593).
    This reads a model reply against its own prompt's roster, before anything is saved;
    it is not a matcher for stored cast ids (`buildCastResolver` is). */
export function resolveReplySpeakers(
  entries: Stage2UnitsOutput['u'],
  roster: readonly RosterEntry[],
): Stage2UnitsOutput['u'] {
  const ids = new Set(['narrator', ...roster.map((c) => c.id)]);
  const members = roster.map((c) => ({ id: c.id, forms: replyForms(c) }));
  const resolve = (who: string): string => {
    if (ids.has(who) || FIXED_IDS.has(unicodeKebab(who))) return who;
    const words = idWords(who);
    if (!words.length) return who;
    const holding = (spell: Spelling) =>
      members.filter((m) =>
        m.forms.some((f) => sameWords(words, f.words, spell) || hasWords(words, f.words, spell)),
      );
    let spell = asWritten;
    let holders = holding(spell);
    if (!holders.length && !FIXED_IDS.has(words.map(romanise).join('-'))) {
      spell = romanise;
      holders = holding(spell);
    }
    const [only] = holders;
    const named = holders.length === 1 && only.forms.some((f) => namesForm(words, f, spell));
    return named ? only.id : who;
  };
  return entries.map(([n, w, who, extras]): Stage2UnitsOutput['u'][number] => {
    if (!extras) return [n, w, resolve(who)];
    const { split } = extras;
    const resolved = split && { ...split, who: resolve(split.who) };
    return [n, w, resolve(who), resolved ? { ...extras, split: resolved } : extras];
  });
}

/** `resolveReplySpeakers` for a full-text reply's sentences (`shadow`'s comparison). */
export function resolveSentenceSpeakers(
  sentences: readonly SentenceOutput[],
  roster: readonly RosterEntry[],
): SentenceOutput[] {
  const resolved = resolveReplySpeakers(
    sentences.map((s) => [s.id, '', s.characterId]),
    roster,
  );
  return sentences.map((s, i) => ({ ...s, characterId: resolved[i][2] }));
}

/** Rebuild full sentences from a units reply and the body its units were cut
    from; the entry numbered k answers `units[k - 1]`. `roster` is the roster of
    the call's prompt; `narrator` counts as on it. The reply is accepted whole or
    rejected whole (rules U1 to U5). */
export function rehydrateUnitsStage2(
  body: string,
  chapterId: number,
  units: Stage2Unit[],
  reply: Stage2UnitsOutput,
  roster: readonly RosterEntry[],
): UnitsRehydrateResult {
  const ordered = orderUnitEntries(units.length, reply);
  if (!ordered.ok) {
    return {
      ok: false,
      reason: 'unit-numbers',
      detail: ordered.detail,
      evRun: null,
      echo: null,
      unknownSpeakers: null,
    };
  }
  const entries = resolveReplySpeakers(ordered.entries, roster);
  const rosterIds = new Set(['narrator', ...roster.map((c) => c.id)]);

  const classes = classifyEchoes(
    body,
    units,
    entries.map(([, w]) => w),
  );
  const echo: EchoCounts = { own: 0, neighbour: 0, stray: 0 };
  for (const kind of classes) if (kind !== 'silent') echo[kind]++;
  const evRun = findShiftRuns(
    units.map((u) => u.evidence),
    entries.map(([, , who]) => who),
    EV_RUN_LENGTH,
  );
  /* U2: per unit with a speaker outside the roster, the unit and the first such id. */
  const unknown = entries.flatMap(([, , who, extras], i) => {
    const id = [who, extras?.split?.who].find((s) => s !== undefined && !rosterIds.has(s));
    return id === undefined ? [] : [{ unit: units[i].id, id }];
  });
  const unknownSpeakers = unknown.length;
  const reject = (reason: UnitsRejectReason, detail: string): UnitsRehydrateResult => ({
    ok: false,
    reason,
    detail,
    evRun,
    echo,
    unknownSpeakers,
  });

  const blank = entries.findIndex(
    ([, , who, extras]) => !who.trim() || (extras?.split && !extras.split.who.trim()),
  );
  if (blank !== -1) return reject('empty-speaker', `unit ${units[blank].id}`);
  if (unknownSpeakers > echoStrayLimit(units.length)) {
    return reject('unknown-speaker', `unit ${unknown[0].unit} ${JSON.stringify(unknown[0].id)}`);
  }

  const cuts: Array<number | undefined> = [];
  /* The units whose split was dropped as found nowhere. */
  const lost = new Set<number>();
  for (const [i, [, , who, extras]] of entries.entries()) {
    if (!extras?.split) continue;
    const { start } = extras.split;
    const cut = locateSplit(body, units[i], start);
    if (typeof cut === 'number') {
      cuts[i] = cut;
      continue;
    }
    /* #6490 — a split that splits nothing: the line keeps its own speaker. */
    if (normaliseSpeakerId(who) === normaliseSpeakerId(extras.split.who)) continue;
    const next = units[i + 1];
    const atALineStart =
      cut === 'split-not-found' &&
      (startsAt(body, units[i], start) || (next !== undefined && startsAt(body, next, start)));
    if (atALineStart) continue;
    if (cut === 'split-not-found' && lost.size < echoStrayLimit(units.length)) {
      lost.add(i);
      continue;
    }
    return reject(cut, `unit ${units[i].id} ${JSON.stringify(start)}`);
  }

  const pair = classes.findIndex((c, i) => c === 'neighbour' && classes[i + 1] === 'neighbour');
  if (pair !== -1) {
    return reject('shifted', `echo: units ${units[pair].id} and ${units[pair + 1].id}`);
  }
  const wrong = echo.neighbour + echo.stray;
  const limit = echoStrayLimit(units.length);
  if (wrong > limit) {
    return reject('echo-mismatch', `${wrong} echoes are not their unit's, limit ${limit}`);
  }
  if (evRun.shifted) {
    return reject('shifted', `evidence: offset ${evRun.offset} from unit ${evRun.atUnit}`);
  }

  const sentences: ReviewSentence[] = [];
  let serverStampedEmotions = 0;
  const add = (
    from: number,
    to: number,
    characterId: string,
    given: { e?: SentenceOutput['emotion']; c?: number } = {},
    dropped = false,
  ): void => {
    const slice = body.slice(from, to);
    const { emotion } = extractInlineEmotion(slice, given.e);
    if (emotion && !given.e) serverStampedEmotions++;
    /* Each tag goes AND its trailing space, so `"[excited] Run` reads `"Run`. */
    const { text } = extractInlineEmotion(cutTags(slice));
    sentences.push({
      id: sentences.length + 1,
      chapterId,
      characterId,
      text,
      confidence: given.c ?? DEFAULT_CONFIDENCE,
      ...(emotion ? { emotion } : {}),
      ...(dropped ? { review: 'split' as const } : {}),
    });
  };
  for (const [i, [, , who, extras]] of entries.entries()) {
    const cut = cuts[i];
    add(units[i].start, cut ?? units[i].end, who, extras, lost.has(i));
    if (cut !== undefined) add(cut, units[i].end, extras!.split!.who, extras!.split);
  }
  return {
    ok: true,
    sentences,
    splits: sentences.length - units.length,
    serverStampedEmotions,
    evRun,
    echo,
    unknownSpeakers,
  };
}

type SpeakerMapComparison = ReturnType<typeof compareSpeakerMaps>;

/** One character both full replies hear and the units reply mostly does not:
    the numbers of the units both give to `id`, and who the units reply gives
    those units to (unit counts and unit numbers per speaker). */
export type LostSpeaker = {
  id: string;
  units: number[];
  given: Record<string, number>;
  givenUnits: Record<string, number[]>;
};

/* Bar 5 sees a character only from this many units, and calls it lost below this
   share of them. */
const LOST_MIN_UNITS = 3;
const LOST_KEPT_SHARE = 0.5;

/** Bar 5 (plan 298, "no lost speaker") over one speaker per unit for each side. */
function findLostSpeakers(
  units: Stage2Unit[],
  fullA: Array<string | undefined>,
  fullB: Array<string | undefined>,
  reply: Array<string | undefined>,
): LostSpeaker[] {
  const norm = (id: string | undefined) => (id === undefined ? '' : normaliseSpeakerId(id));
  const heard = new Map<string, number[]>();
  units.forEach((_, i) => {
    const id = norm(fullA[i]);
    if (!id || id === 'narrator' || id !== norm(fullB[i])) return;
    heard.set(id, [...(heard.get(id) ?? []), i]);
  });
  return [...heard].flatMap(([id, at]) => {
    if (at.length < LOST_MIN_UNITS) return [];
    const given = new Map<string, number[]>();
    for (const i of at) given.set(norm(reply[i]), [...(given.get(norm(reply[i])) ?? []), units[i].id]);
    if ((given.get(id)?.length ?? 0) >= at.length * LOST_KEPT_SHARE) return [];
    return [
      {
        id,
        units: at.map((i) => units[i].id),
        given: Object.fromEntries([...given].map(([who, ids]) => [who, ids.length])),
        givenUnits: Object.fromEntries(given),
      },
    ];
  });
}

/** A speech unit the units reply and fullA give to different speakers. */
export type SpeechDiff = { unit: number; units: string; full: string };

function findSpeechDiffs(
  units: Stage2Unit[],
  full: Array<string | undefined>,
  reply: Array<string | undefined>,
): SpeechDiff[] {
  return units.flatMap((unit, i) => {
    const a = full[i];
    const b = reply[i];
    if (unit.kind !== 'speech' || a === undefined || b === undefined) return [];
    /* Both normalised: a difference of case would show which reply an id is from. */
    const diff = { unit: unit.id, units: normaliseSpeakerId(b), full: normaliseSpeakerId(a) };
    return diff.units === diff.full ? [] : [diff];
  });
}

/** Shadow mode's measurements (plan task 11), all pure. `unitsVsFullA` and
    `shRunClasses` exist only for an accepted reply (`rebuilt` non-null);
    `shRun` whenever `entries` (the reply in unit order, `orderUnitEntries`) is
    non-null and fullA returned; `fullBVsFullA` and `controlShRun` whenever both
    full calls returned; `lostSpeakers` for an accepted reply with both;
    `speechDiffs` for an accepted reply with fullA. */
export function compareUnitsWithFull(
  body: string,
  units: Stage2Unit[],
  rebuilt: { sentences: SentenceOutput[]; splits: number; serverStampedEmotions: number } | null,
  entries: Stage2UnitsOutput['u'] | null,
  echoClasses: ReturnType<typeof classifyEchoes> | null,
  fullA: SentenceOutput[] | null,
  fullB: SentenceOutput[] | null,
): {
  unitsVsFullA: SpeakerMapComparison | null;
  fullBVsFullA: SpeakerMapComparison | null;
  shRun: ShiftRun | null;
  shRunClasses: Array<'shift' | 'speech-only'> | null;
  controlShRun: ShiftRun | null;
  splits: number | null;
  serverStampedEmotions: number | null;
  mixedUnits: number | null;
  lostSpeakers: LostSpeaker[] | null;
  speechDiffs: SpeechDiff[] | null;
} {
  const mappedA = fullA ? mapFullSpeakersOntoUnits(body, units, fullA) : null;
  const shRun =
    entries && mappedA
      ? findShiftRuns(
          mappedA.speakers,
          entries.map(([, , who]) => who),
          SH_RUN_LENGTH,
        )
      : null;
  /* A run is a real shift when one of the units that extended it is not
     speech, or its echo points at a neighbour; else only speech units with
     their own echoes moved, which a quote-only drift can explain. */
  const shRunClasses =
    rebuilt && shRun
      ? shRun.runs.map((run): 'shift' | 'speech-only' =>
          run.units.some((i) => units[i]?.kind !== 'speech' || echoClasses?.[i] === 'neighbour')
            ? 'shift'
            : 'speech-only',
        )
      : null;
  const mappedB = fullA && fullB ? mapFullSpeakersOntoUnits(body, units, fullB) : null;
  /* The units side is read off the rebuilt sentences, as the full sides are, so
     a split unit goes to whoever speaks most of it. */
  const mappedUnits =
    rebuilt && mappedA ? mapFullSpeakersOntoUnits(body, units, rebuilt.sentences).speakers : null;
  return {
    unitsVsFullA: rebuilt && fullA ? compareSpeakerMaps(body, rebuilt.sentences, fullA) : null,
    fullBVsFullA: fullA && fullB ? compareSpeakerMaps(body, fullB, fullA) : null,
    shRun,
    shRunClasses,
    controlShRun:
      mappedA && mappedB ? findShiftRuns(mappedA.speakers, mappedB.speakers, SH_RUN_LENGTH) : null,
    splits: rebuilt?.splits ?? null,
    serverStampedEmotions: rebuilt?.serverStampedEmotions ?? null,
    mixedUnits: mappedA?.mixedUnits ?? null,
    lostSpeakers:
      mappedUnits && mappedA && mappedB
        ? findLostSpeakers(units, mappedA.speakers, mappedB.speakers, mappedUnits)
        : null,
    speechDiffs: mappedUnits && mappedA ? findSpeechDiffs(units, mappedA.speakers, mappedUnits) : null,
  };
}

const shiftRunSchema = z.object({
  shifted: z.boolean(),
  longest: z.number().int().nonnegative(),
  offset: z.union([z.literal(1), z.literal(-1)]).nullable(),
  atUnit: z.number().int().positive().nullable(),
  runs: z.array(
    z.object({
      offset: z.union([z.literal(1), z.literal(-1)]),
      units: z.array(z.number().int().nonnegative()),
    }),
  ),
});

const speakerMapComparisonSchema = z.object({
  comparedChars: z.number().int().nonnegative(),
  agreeingChars: z.number().int().nonnegative(),
  emotionAgreeingChars: z.number().int().nonnegative(),
  unlocatedChars: z.object({
    a: z.number().int().nonnegative(),
    b: z.number().int().nonnegative(),
  }),
});

/* One `onUsage` report as step 14 defined it. */
const usageReportSchema = z.object({
  usage: z
    .object({
      inputTokens: z.number().optional(),
      outputTokens: z.number().optional(),
      reasoningTokens: z.number().optional(),
    })
    .optional(),
  kind: z.enum(['ollama', 'gemini', 'openai']),
  model: z.string(),
  reasoningLevel: z.enum(REASONING_LEVELS).optional(),
});

/* A full-text call's outcome: its result, or the class of what it threw. */
const fullOutcomeSchema = z.object({
  ok: z.boolean(),
  errorClass: z.string().nullable(),
  sentenceCount: z.number().int().nonnegative().nullable(),
});

const callTimingSchema = z.object({
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  usage: z.array(usageReportSchema),
});

/** What one shadow-mode call leaves on disk (plan "Shadow mode"). */
export const shadowRecordSchema = z.object({
  unitCount: z.number().int().nonnegative(),
  /* `accepted`, a UnitsRejectReason, or the class of an error the units call threw. */
  verdict: z.string(),
  detail: z.string().nullable(),
  /* #6494 — an accepted units reply that live use would ask a second opinion on. */
  narratedDialogue: z.boolean().optional(),
  fullA: fullOutcomeSchema,
  fullB: fullOutcomeSchema,
  /* The units call made two transport calls (two `onUsage` fires). */
  runnerRetry: z.boolean(),
  /* Units naming a speaker outside the roster (U2). Absent when U1 failed, when the
     units call threw, and in records written before the count. */
  unknownSpeakers: z.number().int().nonnegative().optional(),
  unitsVsFullA: speakerMapComparisonSchema.nullable(),
  fullBVsFullA: speakerMapComparisonSchema.nullable(),
  evRun: shiftRunSchema.nullable(),
  echo: z.object({ own: z.number(), neighbour: z.number(), stray: z.number() }).nullable(),
  shRun: shiftRunSchema.nullable(),
  shRunClasses: z.array(z.enum(['shift', 'speech-only'])).nullable(),
  controlShRun: shiftRunSchema.nullable(),
  splits: z.number().int().nonnegative().nullable(),
  serverStampedEmotions: z.number().int().nonnegative().nullable(),
  mixedUnits: z.number().int().nonnegative().nullable(),
  /* Bar 5. Null unless the reply was accepted and both full calls returned; absent
     in records written before it. */
  lostSpeakers: z
    .array(
      z.object({
        id: z.string(),
        units: z.array(z.number().int().positive()),
        given: z.record(z.string(), z.number().int().positive()),
        givenUnits: z.record(z.string(), z.array(z.number().int().positive())),
      }),
    )
    .nullable()
    .optional(),
  /* The units to read after the run. Null unless the reply was accepted and fullA
     returned; absent in records written before it. */
  speechDiffs: z
    .array(z.object({ unit: z.number().int().positive(), units: z.string(), full: z.string() }))
    .nullable()
    .optional(),
  calls: z.object({
    units: callTimingSchema,
    fullA: callTimingSchema,
    fullB: callTimingSchema,
  }),
});
export type ShadowRecord = z.infer<typeof shadowRecordSchema>;
