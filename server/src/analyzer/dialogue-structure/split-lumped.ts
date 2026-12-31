import type { SentenceOutput } from '../../handoff/schemas.js';
import { AUDIO_TAG_RUN } from '../../parsers/audio-tags.js';
import { paragraphUnits } from '../stage2-units.js';
import {
  buildNormalizedMap,
  locateSentenceRanges,
  type AlignedSentence,
  type AlignmentResult,
} from './aligner.js';
import type { LanguageConventions, ParagraphEvidence, SpanEvidence } from './types.js';

/* #6841 — in the full stage-2 format the model often returns a Russian line and its tag as
   one sentence (`— Идём, — сказала Вера.`), so the tag is read in the character's voice.
   Such a sentence is cut here where speech and narration meet, at the places where the
   short format cuts (`paragraphUnits`), and the narration goes to the narrator. A sentence
   that holds only a dash or a mark of the span beside it (`— Идём, —`) is not lumped: it
   is speech or narration alone. Pure. */

const WORD_RE = /[\p{L}\p{N}]/u;
const VOICE_CUES_RE = new RegExp(`(?=\\[)${AUDIO_TAG_RUN}`, 'giu');

/* The narrator speaks as "I" when at least this share of the chapter's plain paragraphs
   does. Measured: 36% and more in books told by an "I", 9% and less in the others. */
const FIRST_PERSON_SHARE = 0.2;
const FIRST_PERSON_RE =
  /(?<!\p{L})(?:я|меня|мне|мной|мною|мой|моя|мо[её]|мои|моего|моей|моих|моим|мою)(?!\p{L})/iu;
/* `— говорю.`, `— говорит мне, —`: a verb in the present tense with no subject behind it. */
const BARE_I_RE = /^\P{L}*\p{L}+ю(?:\s+(?:ему|ей|им|тебе|вам))?\P{L}*$/u;
const BARE_OTHER_RE = /^\P{L}*\p{L}+(?:[её]т|ит|[уюая]т)(?:\s+(?:мне|ему|ей|нам|им))?\P{L}*$/u;
const QUOTATION_RE = /«[^«»]*»/gu;
/* Speech that is one quotation, or ends in one behind a colon. */
const QUOTED_SPEECH_RE = /(?:^[\s—–-]*|:\s*)«[^«»]*»[\s.,!?…]*$/u;

/** The text with every quotation mark as `«` or `»`, at the same places. */
function withPlainQuotes(text: string): string {
  let open = 0;
  return text.replace(/["«»„“”]/gu, (mark) => {
    const opens = /[«„]/u.test(mark) || (/["“]/u.test(mark) && open === 0);
    open = Math.max(0, open + (opens ? 1 : -1));
    return opens ? '«' : '»';
  });
}

/** Whether a quotation runs over the place `at` of a line. */
function insideQuotation(line: string, at: number): boolean {
  let depth = 0;
  for (const mark of line.slice(0, at).match(/[«»]/gu) ?? [])
    depth = Math.max(0, depth + (mark === '«' ? 1 : -1));
  if (depth > 0) return true;
  for (const mark of line.slice(at).match(/[«»]/gu) ?? []) {
    depth += mark === '«' ? 1 : -1;
    if (depth < 0) return true;
  }
  return false;
}

function toldByI(body: string, paras: ParagraphEvidence[], dialogueOpen: RegExp): boolean {
  const plain = paras
    .map((p) => body.slice(p.start, p.end))
    .filter((text) => WORD_RE.test(text) && !dialogueOpen.test(text));
  const byI = plain.filter((text) =>
    FIRST_PERSON_RE.test(withPlainQuotes(text).replace(QUOTATION_RE, ' ')),
  );
  return byI.length > 0 && byI.length >= FIRST_PERSON_SHARE * plain.length;
}

/** A stretch of a line that is all speech or all narration, as offsets into the chapter. */
interface Stretch {
  start: number;
  end: number;
  speech: boolean;
}

/** Whether the narration at `i` belongs to a character who retells a dialogue inside their
    own speech (`— А он мне: «Уходи», — говорит. — Я и ушёл.`): the talk before it is a
    quotation or one runs over it, an "I" tells it in a book that is not told by an "I", or
    its verb has no subject and stands in the present tense. `quoted` is the line, `base`
    its place in the chapter. */
function isRetold(quoted: string, base: number, line: Stretch[], i: number, byI: boolean): boolean {
  const start = line[i].start - base;
  const text = quoted.slice(start, line[i].end - base).replace(QUOTATION_RE, ' ');
  if (!byI && (FIRST_PERSON_RE.test(text) || BARE_I_RE.test(text))) return true;
  if (BARE_OTHER_RE.test(text)) return true;
  if (insideQuotation(quoted, start)) return true;
  const before = line[i - 1];
  return (
    before !== undefined &&
    QUOTED_SPEECH_RE.test(quoted.slice(before.start - base, before.end - base))
  );
}

/** The stretches of one line, cut and joined as the short format's units are. From a
    retold piece on the rest of the line is the character's. */
function stretchesOf(
  body: string,
  para: ParagraphEvidence,
  language: string,
  byI: boolean,
): Stretch[] {
  const stretches: Stretch[] = [];
  for (const { start, end, kind } of paragraphUnits(body, para, language)) {
    const speech = kind === 'speech';
    const last = stretches.at(-1);
    if (last?.speech === speech) last.end = end;
    else stretches.push({ start, end, speech });
  }
  const quoted = withPlainQuotes(body.slice(para.start, para.end));
  const retold = stretches.findIndex(
    (s, i) => !s.speech && isRetold(quoted, para.start, stretches, i, byI),
  );
  if (retold < 0) return stretches;
  const from = Math.max(0, retold - 1);
  return [
    ...stretches.slice(0, from),
    { start: stretches[from].start, end: stretches.at(-1)!.end, speech: true },
  ];
}

/** The visible characters of a text as the aligner compares them, each with its place. */
function visible(text: string): { chars: string; start: number[]; end: number[] } {
  const { text: norm, rawStart, rawEnd } = buildNormalizedMap(text);
  const kept = [...norm.split('').keys()].filter((i) => norm[i] !== ' ');
  return {
    chars: kept.map((i) => norm[i]).join(''),
    start: kept.map((i) => rawStart[i]),
    end: kept.map((i) => rawEnd[i]),
  };
}

/** A sentence's own visible characters, its voice cues blanked. */
const visibleSentence = (text: string): ReturnType<typeof visible> =>
  visible(text.replace(VOICE_CUES_RE, (cues) => ' '.repeat(cues.length)));

/** The sentence's own text for each stretch it covers, or null when its text is not
    exactly the chapter's. A stretch it holds no word of goes with its neighbour. */
function cutText(
  text: string,
  range: { start: number; end: number },
  stretches: Stretch[],
  body: string,
): Array<Stretch & { text: string }> | null {
  const own = visibleSentence(text);
  const source = visible(body.slice(range.start, range.end));
  /* The match may start at a dash that the model left out. */
  const missing = source.chars.length - own.chars.length;
  if (!source.chars.endsWith(own.chars) || !/^-*$/u.test(source.chars.slice(0, missing))) return null;

  const covered: Stretch[] = [];
  for (const s of stretches) {
    const part = { ...s, start: Math.max(s.start, range.start), end: Math.min(s.end, range.end) };
    if (part.start >= part.end) continue;
    const last = covered.at(-1);
    if (last && (last.speech === part.speech || !WORD_RE.test(body.slice(part.start, part.end)))) {
      last.end = part.end;
    } else if (last && !WORD_RE.test(body.slice(last.start, last.end))) {
      covered[covered.length - 1] = { ...part, start: last.start };
    } else covered.push(part);
  }

  let from = 0;
  return covered.map((part, i) => {
    let to = text.length;
    if (i + 1 < covered.length) {
      const k = source.start.findIndex((at) => range.start + at >= covered[i + 1].start) - missing;
      /* A voice cue between the two belongs to the speech. */
      to = part.speech ? own.start[k] : own.end[k - 1];
    }
    const piece = { ...part, text: text.slice(from, to).trim() };
    from = to;
    return piece;
  });
}

/** The spans of which the text from `start` to `end` holds a letter or digit. */
function spansWithWords(spans: SpanEvidence[], body: string, start: number, end: number): SpanEvidence[] {
  return spans.filter((s) => WORD_RE.test(body.slice(Math.max(s.start, start), Math.min(s.end, end))));
}

const holdsBoth = (spans: SpanEvidence[]): boolean =>
  spans.some((s) => s.kind === 'speech') && spans.some((s) => s.kind !== 'speech');

/** The narration's own copy of a sentence: what says how a character speaks stays behind. */
function withoutDelivery(sentence: SentenceOutput): SentenceOutput {
  const { emotion: _emotion, instruct: _instruct, vocalization: _vocalization, ...rest } = sentence;
  return rest;
}

/** The one paragraph that a sentence stands in and its place, or null when its text is not
    exactly the chapter's. */
function placeOf(
  as: AlignedSentence,
  range: { start: number; end: number } | null,
  paras: ParagraphEvidence[],
): { para: ParagraphEvidence; start: number; end: number } | null {
  if (!range) return null;
  const para = paras.find((p) => range.start >= p.start && range.end <= p.end);
  if (!para) return null;
  /* The aligner's fuzzy search can have put it elsewhere. */
  if (!as.spans.every((s) => s.start < range.end && s.end > range.start)) return null;
  return { para, ...range };
}

/** The indexes of the sentences that are narration inside a dash line. */
export function narrationInDashLines(
  alignment: AlignmentResult,
  paras: ParagraphEvidence[],
  body: string,
  { dialogueOpen }: LanguageConventions,
): number[] {
  if (!dialogueOpen) return [];
  const ranges = locateSentenceRanges(
    alignment.aligned.map((a) => a.sentence),
    body,
    true,
  );
  return alignment.aligned.flatMap((as, i) => {
    const place = placeOf(as, ranges[i], paras);
    if (!place || !dialogueOpen.test(body.slice(place.para.start, place.para.end))) return [];
    const own = spansWithWords(as.spans, body, place.start, place.end);
    return own.length > 0 && own.every((s) => s.kind !== 'speech') ? [i] : [];
  });
}

/** Whether the chapter holds a sentence's text, and only as narration inside dash lines.
    Such a sentence is narration wherever it stands, so it needs no place: a long piece that
    the chapter repeats can be placed on the wrong copy, and the lines before it are lost. */
export function onlyDashLineNarration(
  paras: ParagraphEvidence[],
  body: string,
  { dialogueOpen }: LanguageConventions,
): (text: string) => boolean {
  const source = visible(body);
  return (text) => {
    const own = visibleSentence(text).chars;
    if (!dialogueOpen || !WORD_RE.test(own)) return false;
    const first = source.chars.indexOf(own);
    for (let at = first; at >= 0; at = source.chars.indexOf(own, at + 1)) {
      const start = source.start[at];
      const end = source.end[at + own.length - 1];
      const para = paras.find((p) => start >= p.start && end <= p.end);
      if (!para || !dialogueOpen.test(body.slice(para.start, para.end))) return false;
      if (spansWithWords(para.spans, body, start, end).some((s) => s.kind === 'speech')) return false;
    }
    return first >= 0;
  };
}

/** The alignment with every lumped sentence of a dash line cut into speech and narration,
    and one that only touches the span beside it no longer lumped. The ids are numbered
    anew when something is cut. */
export function splitLumpedDashLines(
  alignment: AlignmentResult,
  paras: ParagraphEvidence[],
  body: string,
  conventions: LanguageConventions,
): AlignmentResult {
  const { dialogueOpen, language } = conventions;
  if (!dialogueOpen || !alignment.aligned.some((a) => a.lumped)) return alignment;
  const ranges = locateSentenceRanges(
    alignment.aligned.map((a) => a.sentence),
    body,
    true,
  );
  const byI = toldByI(body, paras, dialogueOpen);
  const lines = new Map<ParagraphEvidence, Stretch[]>();
  const aligned = alignment.aligned.flatMap((as, i): AlignedSentence[] => {
    const place = as.lumped ? placeOf(as, ranges[i], paras) : null;
    if (!place) return [as];
    const { para } = place;
    const dashLine = dialogueOpen.test(body.slice(para.start, para.end));
    /* Quotation marks inside narration can hold a sign or a title. */
    if (!dashLine && para.spans[0].kind !== 'speech') return [as];
    const own = spansWithWords(as.spans, body, place.start, place.end);
    if (own.length > 0 && !holdsBoth(own)) return [{ ...as, spans: own, lumped: false }];
    if (!dashLine) return [as];
    const line = lines.get(para) ?? stretchesOf(body, para, language, byI);
    lines.set(para, line);
    const pieces = cutText(as.sentence.text, place, line, body);
    if (!pieces || pieces.length < 2) return [as];
    return pieces.map(({ start, end, speech, text }, n) => {
      const { sceneBreakBefore, ...sentence } = as.sentence;
      const spans = spansWithWords(as.spans, body, start, end);
      return {
        sentence: {
          ...(speech ? sentence : withoutDelivery(sentence)),
          text,
          ...(sceneBreakBefore !== undefined && n === 0 ? { sceneBreakBefore } : {}),
        },
        spans,
        lumped: speech && spans.some((s) => s.kind !== 'speech'),
        ...(speech ? {} : { cutNarration: true as const }),
      };
    });
  });
  if (aligned.length === alignment.aligned.length) return { ...alignment, aligned };
  return {
    ...alignment,
    aligned: aligned.map((as, i) => ({ ...as, sentence: { ...as.sentence, id: i + 1 } })),
  };
}
