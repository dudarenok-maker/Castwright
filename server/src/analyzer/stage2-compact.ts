/* Compact stage-2 output (#2366, plan 298).

   In the compact shape the model names a speaker and copies the first few words
   of each sentence-segment; the server cuts the text out of the body it already
   holds. This module is that cut. It is pure: no I/O, no model calls.

   Every rule fails in the same direction. A reply that breaks one is rejected
   whole, for the caller to repeat in the full-text shape; nothing here repairs a
   reply. */

import { extractInlineEmotion } from '../handoff/emotion-from-tags.js';
import type { SentenceOutput, Stage2CompactOutput, Stage2Output } from '../handoff/schemas.js';
import {
  AUDIO_TAGS,
  AUDIO_TAG_CUT_RE,
  stripAudioTagsKeepingLines,
} from '../parsers/audio-tags.js';
import { buildNormalizedMap } from './dialogue-structure/aligner.js';
import { countSentencesHeuristic } from './sentence-progress.js';
import { words } from './stage2-coverage.js';

export type CompactRejectReason =
  | 'empty-anchor'
  | 'anchor-not-found'
  | 'anchor-mid-word'
  | 'anchor-ambiguous'
  | 'leading-gap'
  | 'segment-spans-lines'
  | 'end-missing'
  | 'too-few-segments';

export type CompactRehydrateResult =
  | { ok: true; sentences: SentenceOutput[] }
  /* `at` is the raw body offset where the rule failed. */
  | { ok: false; reason: CompactRejectReason; detail: string; at: number };

/** Switches for the offline replay's comparison tallies. Both default on, and
    nothing that serves an analysis turns one off. */
export interface CompactRehydrateOptions {
  /** Cut parser tags out of the body before anchors are matched against it. */
  skipTags?: boolean;
  /** Move each segment's start left over tags and opening marks. */
  boundaryRule?: boolean;
}

/* The model writes `confidence` only below the UI's low-confidence line. */
const DEFAULT_CONFIDENCE = 0.9;
const LOW_CONFIDENCE_BELOW = 0.75;
/* V8: segments ÷ heuristic sentence count. A starting value, to be calibrated
   from shadow records. */
const MIN_SEGMENT_RATIO = 0.6;

const TAG = `\\[(?:${AUDIO_TAGS.join('|')})\\]`;
const TRAILING_TAG_RE = new RegExp(`${TAG}\\s*$`, 'i');

const WORD_CHAR = /[\p{L}\p{N}]/u;
/** Global: iterate it with `matchAll` or a copy, never `.test`/`.exec` on it. */
export const WORD_TOKEN_RE = /[\p{L}\p{N}]+(?:[’'][\p{L}\p{N}]+)*/gu;

export const cutTags = stripAudioTagsKeepingLines;

/** `body` with its tags cut out as `cutTags` does; `kept[i]` is the raw offset of character
    `i` of the cut text. */
export function cutTagsWithMap(body: string): { text: string; kept: number[] } {
  const kept: number[] = [];
  let text = '';
  let from = 0;
  const keep = (to: number) => {
    for (let i = from; i < to; i++) kept.push(i);
    text += body.slice(from, to);
  };
  for (const tag of body.matchAll(AUDIO_TAG_CUT_RE)) {
    keep(tag.index);
    from = tag.index + tag[0].length;
  }
  keep(body.length);
  return { text, kept };
}

/** The body as anchors are matched against it: tag runs cut out, then the
    aligner's normaliser, with both offset maps composed back to raw offsets. */
function buildHaystack(body: string, skipTags: boolean) {
  const { text: stripped, kept } = skipTags
    ? cutTagsWithMap(body)
    : { text: body, kept: Array.from({ length: body.length }, (_, i) => i) };
  const map = buildNormalizedMap(stripped);
  return {
    text: map.text,
    rawStart: (at: number) => kept[map.rawStart[at]],
    rawEnd: (end: number) => kept[map.rawEnd[end - 1] - 1] + 1,
  };
}

const isMidWord = (text: string, at: number) => at > 0 && WORD_CHAR.test(text[at - 1]);

/** Whether the non-word, non-space character at `at` opens what follows it.
    Brackets and opening-only quotes always do. A dash, or a glyph that closes a
    quote in some language, does so only when it does not hang off the text
    before it: `"Go,"she` keeps its closing quote. */
function isOpeningMark(body: string, at: number): boolean {
  const c = body[at];
  if ('([{（¿¡「『„‚'.includes(c)) return true;
  /* “ and ‘ close a German „…“ / ‚…‘ pair; « closes a reversed »…« pair. */
  if (c === '“' && !body.includes('„')) return true;
  if (c === '‘' && !body.includes('‚')) return true;
  if (c === '«' && !/»\p{L}/u.test(body)) return true;
  if (c === '‹' && !/›\p{L}/u.test(body)) return true;
  if (!/["'“”‘’«»‹›\-–—]/.test(c)) return false;
  return at === 0 || /\s/.test(body[at - 1]) || isOpeningMark(body, at - 1);
}

/** The boundary rule: move a segment's start left from its anchor's match over
    tags and opening marks, so they stay with the words they introduce. It never
    crosses a word, and never passes `floor` (the previous anchor's end). */
function boundaryFor(body: string, matchStart: number, floor: number): number {
  let at = matchStart;
  for (;;) {
    const before = body.slice(floor, at);
    const tag = TRAILING_TAG_RE.exec(before);
    if (tag) {
      at = floor + before.slice(0, tag.index).trimEnd().length;
      continue;
    }
    if (at > floor && !/\s/.test(body[at - 1]) && !WORD_CHAR.test(body[at - 1])) {
      if (isOpeningMark(body, at - 1)) {
        at -= 1;
        continue;
      }
    }
    /* A dash, « or ‹ that a space (Russian `— `, French `« `) parts from its words.
       A spaced dash opens the text only after punctuation or a line start: one
       that follows a letter (`if — No.`) is an interruption ending that text. */
    let spaced = at;
    while (spaced > floor && /[^\S\n]/.test(body[spaced - 1])) spaced -= 1;
    if (spaced < at && spaced > floor && '«‹-–—'.includes(body[spaced - 1])) {
      let before = spaced - 1;
      while (before > 0 && /[^\S\n]/.test(body[before - 1])) before -= 1;
      const afterLetter = before > 0 && /[\p{L}\p{N}]/u.test(body[before - 1]);
      if (isOpeningMark(body, spaced - 1) && ('«‹'.includes(body[spaced - 1]) || !afterLetter)) {
        at = spaced - 1;
        continue;
      }
    }
    break;
  }
  const lineStart = at === 0 ? 0 : body.lastIndexOf('\n', at - 1) + 1;
  return WORD_CHAR.test(body.slice(lineStart, at)) ? at : Math.max(lineStart, floor);
}

const reject = (
  reason: CompactRejectReason,
  detail: string,
  at: number,
): CompactRehydrateResult => ({ ok: false, reason, detail, at });

/** Rebuild full sentences from a compact reply and the body the model was given.
    Segments tile the body, so every word of it lands in exactly one sentence. */
export function rehydrateCompactStage2(
  body: string,
  chapterId: number,
  compact: Stage2CompactOutput,
  { skipTags = true, boundaryRule = true }: CompactRehydrateOptions = {},
): CompactRehydrateResult {
  const { segments } = compact;
  if (segments.length === 0) return reject('too-few-segments', 'the reply holds no segment', 0);

  const haystack = buildHaystack(body, skipTags);
  const matches: Array<{ anchor: string; at: number }> = [];
  let cursor = 0;
  for (const [i, segment] of segments.entries()) {
    const label = `segment ${i + 1} ${JSON.stringify(segment.start)}`;
    const anchor = buildNormalizedMap(segment.start).text;
    /* Where the search for this anchor starts, as a raw body offset. */
    const searchedFrom = () => (cursor === 0 ? 0 : haystack.rawEnd(cursor));
    if (!anchor || !segment.who.trim()) return reject('empty-anchor', label, searchedFrom());
    const at = haystack.text.indexOf(anchor, cursor);
    if (at === -1) return reject('anchor-not-found', label, searchedFrom());
    if (isMidWord(haystack.text, at)) {
      return reject('anchor-mid-word', label, haystack.rawStart(at));
    }
    matches.push({ anchor, at });
    cursor = at + anchor.length;
  }

  for (const [i, { anchor, at }] of matches.entries()) {
    const segmentEnd = matches[i + 1]?.at ?? haystack.text.length;
    for (
      let again = haystack.text.indexOf(anchor, at + 1);
      again !== -1 && again + anchor.length <= segmentEnd;
      again = haystack.text.indexOf(anchor, again + 1)
    ) {
      if (!isMidWord(haystack.text, again)) {
        return reject(
          'anchor-ambiguous',
          `segment ${i + 1} ${JSON.stringify(segments[i].start)}`,
          haystack.rawStart(at),
        );
      }
    }
  }

  const boundaries = matches.map((match, i) => {
    const previous = matches[i - 1];
    const floor = previous ? haystack.rawEnd(previous.at + previous.anchor.length) : 0;
    const matchStart = haystack.rawStart(match.at);
    return boundaryRule ? boundaryFor(body, matchStart, floor) : matchStart;
  });
  if (words(body.slice(0, boundaries[0])).length > 0) {
    return reject('leading-gap', body.slice(0, boundaries[0]), 0);
  }

  const slices = boundaries.map((boundary, i) =>
    body.slice(i === 0 ? 0 : boundary, boundaries[i + 1]),
  );
  for (const [i, slice] of slices.entries()) {
    if (slice.split('\n').filter((line) => words(line).length > 0).length > 1) {
      return reject(
        'segment-spans-lines',
        `segment ${i + 1} ${JSON.stringify(slice)}`,
        boundaries[i],
      );
    }
  }

  const endWords = words(compact.end ?? '');
  const tail = (text: string) => words(text).slice(-endWords.length).join(' ');
  const wanted = endWords.join(' ');
  /* The last slice runs to the end of the body, so its words are always a suffix of
     the body's; the body-tail check alone covers it, and a last sentence shorter
     than `end` is still accepted. */
  if (!wanted || tail(body) !== wanted) {
    return reject('end-missing', JSON.stringify(compact.end ?? null), body.length);
  }

  const expected = countSentencesHeuristic(body);
  if (segments.length < MIN_SEGMENT_RATIO * expected) {
    return reject(
      'too-few-segments',
      `${segments.length} segments for about ${expected} sentences`,
      0,
    );
  }

  return {
    ok: true,
    sentences: segments.map((segment, i) => {
      const { emotion } = extractInlineEmotion(slices[i], segment.emotion);
      /* The text comes from the slice with each tag AND its trailing space cut,
         so `"[excited] Run` reads `"Run`, not `" Run`. */
      const { text } = extractInlineEmotion(cutTags(slices[i]));
      return {
        id: i + 1,
        chapterId,
        characterId: segment.who,
        text,
        confidence: segment.confidence ?? DEFAULT_CONFIDENCE,
        ...(emotion ? { emotion } : {}),
      };
    }),
  };
}

/** The first (or last) `count` words of `text`, copied with their punctuation;
    the whole text when it holds no more than that. */
function wordRun(text: string, count: number, from: 'start' | 'end'): string {
  const tokens = [...text.matchAll(WORD_TOKEN_RE)];
  if (tokens.length <= count) return text;
  if (from === 'end') return text.slice(tokens[tokens.length - count].index);
  const last = tokens[count - 1];
  return text.slice(0, last.index + last[0].length);
}

/** The compact reply a model would owe for a full-text one. Used by the tests
    and the offline replay. */
export function toCompact(full: Stage2Output, anchorWords: number): Stage2CompactOutput {
  const texts = full.sentences.map((s) => cutTags(s.text).trim());
  return {
    segments: full.sentences.map((s, i) => ({
      who: s.characterId,
      start: wordRun(texts[i], anchorWords, 'start'),
      ...(s.confidence !== undefined && s.confidence < LOW_CONFIDENCE_BELOW
        ? { confidence: s.confidence }
        : {}),
      ...(s.emotion ? { emotion: s.emotion } : {}),
    })),
    end: wordRun(texts.join(' '), anchorWords, 'end'),
  };
}
