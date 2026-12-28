/* #6494 — the other dialogue-collapse measure, for dialogue the #2325 dash guard
   cannot see (quoted speech, and every language without a dash marker): how much
   of the SOURCE's clear spoken text a reply gave to `narrator`. The spoken spans
   come from the dialogue-structure parser. Pure: no I/O, no model calls. */

import { AUDIO_TAGS } from '../parsers/audio-tags.js';
import { NARRATOR_CHARACTER_IDS } from './narrator-identity.js';
import { locateSentenceRanges } from './dialogue-structure/aligner.js';
import { buildNameIndex } from './dialogue-structure/name-matcher.js';
import { parseChapterStructure } from './dialogue-structure/parser.js';
import type { LanguageConventions, SpanEvidence } from './dialogue-structure/types.js';
import { structureText } from './wrapped-lines.js';

/* Calibrated on the raw replies of #6180 and #6301 (plan 298, "All dialogue
   given to the narrator"): at 8 spans or more, the replies known to have failed
   sit at 97.8% to 100%, and none lies between 80% and 90%. A breach is not proof
   of a failure (speakers missing from the cast, a list of quoted headlines), so
   it only buys one second opinion. */
export const STAGE2_MIN_QUOTED_SPANS = 8;
export const STAGE2_MAX_NARRATED_QUOTED_PCT = 90;

export interface NarratedQuotesShare {
  /** clear spoken spans the reply's sentences were placed on. */
  spans: number;
  /** how many of them went mostly to `narrator`. */
  narrated: number;
  pct: number;
}

const TAG_RE = new RegExp(`\\[(?:${AUDIO_TAGS.join('|')})\\]\\s*`, 'gi');
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
/* Punctuation inside the marks: what a spoken line ends in, and a quoted term does
   not. No comma: American typography puts one after a quoted title too. */
const SENTENCE_END_RE = /[.!?…。！？—―–-]["'’”」』»“)]*$/u;

/** The spans of `body` that are clearly spoken: a speech span beside a tag, in a
    paragraph with no narration, or ending like a sentence. A quoted title or term
    inside narration is mostly none of these; a list of them one per line, or one
    opened with dashes, still counts. */
function clearSpokenSpans(body: string, conventions: LanguageConventions): SpanEvidence[] {
  const paragraphs = parseChapterStructure(body, buildNameIndex([], conventions));
  return paragraphs.flatMap((paragraph) => {
    const has = (kind: SpanEvidence['kind']) =>
      paragraph.spans.some((s) => s.kind === kind && WORD_CHAR_RE.test(body.slice(s.start, s.end)));
    const tagged = has('tag');
    const narration = has('narration');
    return paragraph.spans.filter((s) => {
      const text = body.slice(s.start, s.end).trim();
      if (s.kind !== 'speech' || !WORD_CHAR_RE.test(text)) return false;
      if (tagged || !narration) return true;
      return SENTENCE_END_RE.test(text);
    });
  });
}

/** Share of `body`'s clear spoken spans that the reply gave to `narrator`. A span
    counts by the speaker of most of its letters; one the reply does not hold is
    left out. */
export function narratedQuotesShare(
  body: string,
  sentences: ReadonlyArray<{ text: string; characterId?: string }>,
  conventions: LanguageConventions,
): NarratedQuotesShare {
  /* With wrapped lines joined, so that speech running over a line end is found (#6303). */
  const text = structureText(body, conventions).body.replace(TAG_RE, '');
  const spoken = clearSpokenSpans(text, conventions);
  const speaker = new Array<string | undefined>(text.length);
  if (spoken.length) {
    locateSentenceRanges(
      sentences.map((s) => ({ text: s.text.replace(TAG_RE, '') })),
      text,
    ).forEach((range, i) => {
      if (range) speaker.fill(sentences[i].characterId, range.start, range.end);
    });
  }
  let spans = 0;
  let narrated = 0;
  for (const span of spoken) {
    let toNarrator = 0;
    let toCast = 0;
    for (let at = span.start; at < span.end; at++) {
      if (speaker[at] === undefined || !WORD_CHAR_RE.test(text[at])) continue;
      if (NARRATOR_CHARACTER_IDS.includes(speaker[at]!)) toNarrator++;
      else toCast++;
    }
    if (toNarrator + toCast === 0) continue;
    spans++;
    if (toNarrator > toCast) narrated++;
  }
  return { spans, narrated, pct: spans ? (100 * narrated) / spans : 0 };
}

/** Whether all, or nearly all, of a passage's clear dialogue went to the narrator. */
export function isNarratedQuotesBreach(share: NarratedQuotesShare): boolean {
  return share.spans >= STAGE2_MIN_QUOTED_SPANS && share.pct > STAGE2_MAX_NARRATED_QUOTED_PCT;
}
