import type { LanguageConventions, ParagraphEvidence, SpanEvidence } from './types.js';
import type { NameIndex } from './name-matcher.js';
import { findIntroducerName, findRosterName, findSubjectName } from './name-matcher.js';
import { splitEvidencedInteriorTurns, SENTENCE_END, type TagEnds } from './paragraph-recovery.js';
import { hasStem } from './verb-stems.js';
import { AUDIO_TAG_RUN } from '../../parsers/audio-tags.js';
import { ruDialoguePieces } from './ru-dash-seams.js';
import {
  holdsUnreadStraightSingle,
  mayHoldUnreadStraightSingle,
  straightSingleRuns,
  usesStraightSingleQuotes,
} from './straight-single.js';

/* Spec §5.1. Conservative by construction: only two interior-dash patterns
   toggle span state; anything ambiguous degrades to `unanchored` (flag, not
   guess). Paragraph = a body line (the EPUB/MD parsers emit one paragraph per
   line). Pure: no I/O, no model calls. */

const DASH = String.raw`(?:&mdash;|&ndash;|[-–—])`;
// ", — lowercase" / "! — lowercase" → close speech, open tag
const TAG_OPEN = new RegExp(String.raw`([,!?…]|\.{3})\s*${DASH}\s*(?=\p{Ll})`, 'gu');
// ". — Uppercase" (inside a dialogue paragraph) → close tag, resume speech
const SPEECH_RESUME = new RegExp(String.raw`([.!?…])\s*${DASH}\s*(?=\p{Lu})`, 'gu');

/* #6493 — es and fr mark a tag inside a line in ways TAG_OPEN misses: a dash with no
   punctuation before it (`—X —dijo Ana—. Y`, also typed `--`), and in French commas
   alone (`X, dit Paul, Y`). Only a clause that OPENS with a tag verb is cut. Such a tag
   names no speaker (anchoring on it turned narration into speech through alternation):
   its words go to the narrator, and the speech on both sides of it stays one turn. */
const INLINE_DASH = String.raw`(?:--|—|–|(?<=[\s,.;:!?…»])-)`;
/* es: the opening dash hugs the verb. fr also spaces it. */
const INLINE_DASH_OPEN: Record<string, RegExp> = {
  es: new RegExp(`(?<!-)${INLINE_DASH}(?=\\p{Ll})`, 'gu'),
  fr: new RegExp(`(?<!-)${INLINE_DASH}\\s*(?=\\p{Ll})`, 'gu'),
};
/* es: the closing dash hugs the tag's last word. A single hyphen closes only where no
   word goes on. */
const INLINE_DASH_CLOSE: Record<string, RegExp> = {
  es: /(?<=[^\s—–-])(?:--|—|–|-(?=[\s.,;:]|$))[.,;:]*/gu,
  fr: /(?:--|—|–|(?<=\s)-(?=\s)|(?<=\p{L})-(?=[.,;:]|$))[.,;:]*/gu,
};
/* A turn resumed behind a full stop, for the dashes and capitals SPEECH_RESUME misses. */
const INLINE_RESUME = /([.!?…])\s*(?:--\s*(?=[\p{Lu}¿¡«])|[—–-]\s*(?=[¿¡«]))/gu;
/* Where a tag that no dash closes stops: a sentence end (not behind an initial or a
   title), or a mark that only speech takes. */
const UNCLOSED_TAG_END_RE =
  /[¡¿!?]|(?<!(?<!\p{L})(?:\p{Lu}|Sr|Sra|Dr|Mme))[.…](?=\s+[\p{Lu}—–-])/u;
/* fr with no dash: the mark a tag may follow, and the mark that ends it. */
const FR_TAG_AFTER_RE = /(?:[,;!?…»]|\.{3})\s*(?=\p{Ll})/gu;
/* A period behind a lone capital is an initial or `M.`. */
const FR_TAG_END_RE = /[,;!?…»]|(?<!(?<![\p{L}])\p{Lu})\.(?=\s|$)|--|—|–/u;
/* Inversion (`dit-il`, `demanda-t-elle`); `on`, `tu` and `vous` also occur in speech. */
const FR_INVERTED_RE = /^(?:-t)?-(?:je|il|elle|ils|elles)(?![\p{L}-])/u;
/* Without inversion: a third-person past form, then who speaks. */
const FR_PAST_RE = /(?:a|it|ut|int|èrent|irent)$/u;
const FR_SUBJECT_RE = /^\s+(?:(?:le|la|un|une|mon|ma|son|sa)\s|l['’]|M\.|Mme\s|Mlle\s|\p{Lu})/u;

/* es speech verbs the embedded-quote lists do not hold, and the French pluperfect
   incise (`avait-elle dit`). */
const INLINE_EXTRA_STEMS: Record<string, string[]> = {
  es: ['agreg', 'aclar', 'articul', 'alegó$', 'alega$', 'alegan$', 'alegab', 'alegando$', 'profir', 'rogó', 'rogab', 'mugi', 'mugí', 'terminó$'],
  fr: ['proclam'],
};
const FR_PLUPERFECT_RE = /^(?:avait|a-t)-(?:il|elle|ils|elles)\s+(?:dit|répondu|ajouté|demandé)(?!\p{L})/u;

/** The tag verb `text` opens with, behind any clitic pronouns, and what follows it. */
function leadingTagVerb(
  text: string,
  lang: string,
): { verb: string; rest: string; inverted: boolean } | null {
  const clitics = EMBEDDED_QUOTE_CLITICS[lang];
  let at = text;
  for (let m = clitics.exec(at); m; m = clitics.exec(at)) at = at.slice(m[0].length);
  const compound = lang === 'fr' ? FR_PLUPERFECT_RE.exec(at)?.[0] : undefined;
  if (compound) return { verb: compound, rest: at.slice(compound.length), inverted: true };
  /* `dicho sea de paso` is an aside, though `dicho` opens some tags. */
  if (/^dicho sea(?!\p{L})/u.test(at)) return null;
  const verb = /^\p{Ll}+/u.exec(at)?.[0];
  const stems = [
    ...EMBEDDED_QUOTE_TAG_STEMS[lang],
    ...(EMBEDDED_QUOTE_POSTPOSED_STEMS[lang] ?? []),
    ...INLINE_EXTRA_STEMS[lang],
  ];
  if (!verb || !embeddedQuoteWordStart([verb], stems)) return null;
  const rest = at.slice(verb.length);
  return { verb, rest, inverted: FR_INVERTED_RE.test(rest) };
}

type Cut = { at: number; to: 'tag' | 'speech'; dash?: number; inline?: true };

/** #6493 — the extra cuts of an es or fr text; none for any other language. */
function inlineTagCuts(text: string, lang: string): Cut[] {
  const open = INLINE_DASH_OPEN[lang];
  if (!open) return [];
  const cuts: Cut[] = [];
  for (const m of text.matchAll(open)) {
    const after = text.slice(m.index + m[0].length);
    if (m.index === 0 || !leadingTagVerb(after, lang)) continue;
    const dash = /--|—|–/u.exec(after);
    /* es: the next dash must close the tag, or the closing one was lost and the words
       behind it may be speech. */
    if (dash && lang === 'es' && !/[^\s—–-]$/u.test(after.slice(0, dash.index))) continue;
    const end = dash ? null : UNCLOSED_TAG_END_RE.exec(after);
    if (end && !/^[.…]/u.test(end[0])) continue;
    cuts.push({ at: m.index, to: 'tag', inline: true });
    if (end) cuts.push({ at: m.index + m[0].length + end.index + 1, to: 'speech', inline: true });
  }
  for (const m of text.matchAll(INLINE_DASH_CLOSE[lang]))
    cuts.push({ at: m.index + m[0].length, to: 'speech', dash: m.index, inline: true });
  for (const m of text.matchAll(INLINE_RESUME)) cuts.push({ at: m.index + m[1].length, to: 'speech', inline: true });
  if (lang !== 'fr') return cuts;
  for (const m of text.matchAll(FR_TAG_AFTER_RE)) {
    const from = m.index + m[0].length;
    const tag = leadingTagVerb(text.slice(from), lang);
    if (!tag) continue;
    if (!tag.inverted && !(FR_PAST_RE.test(tag.verb) && FR_SUBJECT_RE.test(tag.rest))) continue;
    cuts.push({ at: from, to: 'tag', inline: true });
    const end = FR_TAG_END_RE.exec(text.slice(from));
    if (!end) continue;
    cuts.push({ at: from + end.index + end[0].length, to: 'speech', inline: true });
  }
  return cuts;
}

/* A dash with no word between it and the tag's start is the one that opened it. */
function mayCloseTag(cut: Cut, text: string, tagStart: number): boolean {
  return cut.dash === undefined || /\p{L}/u.test(text.slice(tagStart, cut.dash));
}

/** #6804 — each tag clause inlineTagCuts finds, for paragraph recovery: from a tag cut to
    the cut that resumes speech, or to the end of `text`. */
function inlineTagClauses(text: string, lang: string): string[] {
  const clauses: string[] = [];
  let from: number | null = null;
  for (const cut of inlineTagCuts(text, lang).sort((a, b) => a.at - b.at)) {
    if (cut.to === 'tag') from ??= cut.at;
    else if (from !== null && mayCloseTag(cut, text, from)) {
      clauses.push(text.slice(from, cut.at));
      from = null;
    }
  }
  if (from !== null) clauses.push(text.slice(from));
  return clauses;
}

/* #6804 — what ends a tag in a recovered turn: a sentence end, which leaves it unclosed, or a
   dash, behind which speech goes on. A French tag with no dash also ends at a mark. */
const TAG_STOP_RE = new RegExp(`${SENTENCE_END}|--|—|–|(?<=\\s)-(?=\\s)`, 'u');
const BARE_TAG_STOP_RE = new RegExp(`${TAG_STOP_RE.source}|[,;!?»]`, 'u');

/** #6804 — where the tags of `text` stop: see `TagEnds`. */
function tagEnds(text: string, lang: string): TagEnds {
  const tags = [...text.matchAll(TAG_OPEN)].map((m) => ({ at: m.index + m[0].length, bare: false }));
  /* The dash tags are looked for here: inlineTagCuts drops an es one whose next dash does
     not close it, which is what a next turn's dash looks like. */
  for (const m of text.matchAll(INLINE_DASH_OPEN[lang])) {
    const at = m.index + m[0].length;
    if (leadingTagVerb(text.slice(at), lang)) tags.push({ at, bare: false });
  }
  for (const cut of inlineTagCuts(text, lang))
    if (cut.to === 'tag' && !/^[—–-]/u.test(text.slice(cut.at))) tags.push({ at: cut.at, bare: true });
  /* Behind the dash or mark that closed a tag; that dash itself can read as an opener. */
  let closed = 0;
  let byMark = false;
  const ends = (unclosed: number | null): TagEnds => ({
    unclosed,
    resumed: byMark ? closed : null,
  });
  for (const { at, bare } of tags.sort((a, b) => a.at - b.at)) {
    if (at <= closed) continue;
    const stop = (bare ? BARE_TAG_STOP_RE : TAG_STOP_RE).exec(text.slice(at));
    if (!stop) break;
    if (/^[.…]/u.test(stop[0])) return ends(at + stop.index + 1);
    closed = at + stop.index + stop[0].length;
    byMark = /^[,;!?»]/u.test(stop[0]);
  }
  return ends(null);
}

/** Exported for Task 5: the pronoun classification of a tag clause that had
    no roster-name match. Recorded on the anchored span as `pendingPronoun`. */
export interface ParsedTag {
  pronoun?: 'first' | 'male' | 'female';
}

function classifyPronoun(
  text: string,
  pronouns: { firstPerson: RegExp | null; male: RegExp | null; female: RegExp | null },
): ParsedTag {
  if (pronouns.firstPerson?.test(text)) return { pronoun: 'first' };
  if (pronouns.male?.test(text)) return { pronoun: 'male' };
  if (pronouns.female?.test(text)) return { pronoun: 'female' };
  return {};
}

/** #2427, #6491 — a colon right before a quotation says that the words in front of it
    INTRODUCE the quotation. The one colon rule of this file. */
function endsInColon(text: string): boolean {
  return /[:：]\s*$/u.test(text);
}

/* `、` is left out: it parts the items of a list (`A对B、C道`), not two clauses. */
const CLAUSE_BREAK_RE = /[。！？…，；.,!?;—]/u;

/** #6491 — the last clause of an introducing tag, the one before its colon. */
function introducingClause(text: string): string {
  const clauses = text.replace(/[:：]\s*$/u, '').split(CLAUSE_BREAK_RE);
  return clauses.filter((c) => c.trim()).at(-1) ?? '';
}

/** Anchor `tag` spans onto adjacent `speech` spans within one paragraph's
    span list (dash-dialogue spans, or a quote-run's interior spans, or the
    top-level quote+narration/tag span list). Two-phase, highest-precedence
    first, so a tag can never claim a span that rightfully belongs to a
    DIFFERENT, later tag in the same paragraph:
      Phase 1: each tag anchors its immediately-PRECEDING speech span (its
      `target`) — this is unambiguous, the tag always belongs to that span.
      Phase 2: each tag anchors FOLLOWING speech spans, but only up to
      (exclusive) the next tag in the paragraph, and only spans phase 1 left
      unanchored (the single-tag continuation case, e.g. "— Привет, —
      сказал Антон. — Как дела?").
    #6491 — a language with `colonAddresseeMarkers` (Chinese) names the speaker
    BEFORE the speech (`X道：“…”`). There a tag ending in a colon anchors the speech
    after it, not the one before. It reaches back only where that speech ends in a
    comma and stands behind no colon of its own, and then with its first clause. In
    Phase 2, a gap that ends in a colon stops an earlier tag, speech verb or not. */
export function anchorSpansFromTags(
  spans: SpanEvidence[],
  line: string,
  base: number,
  index: NameIndex,
): void {
  const conv = index.conventions;
  const markers = conv.colonAddresseeMarkers;
  const spanText = (s: SpanEvidence) => line.slice(s.start - base, s.end - base);
  const introduces = (tag: SpanEvidence) => markers !== undefined && endsInColon(spanText(tag));
  /* Of an introducing tag, the speech after it hears the last clause only. */
  const forward = (tag: SpanEvidence) =>
    introduces(tag) ? introducingClause(spanText(tag)) : spanText(tag);
  const applyTag = (tag: SpanEvidence, sp: SpanEvidence | null, text = spanText(tag)) => {
    if (tag.noAnchor) return;
    if (!sp || sp.speaker || 'pendingPronoun' in sp) return;
    let name: string | null;
    let pronounText: string | undefined;
    if (markers && introduces(tag)) {
      name = findIntroducerName(text, index, markers);
      // `对他道` names the person addressed, not the speaker.
      for (const marker of markers) text = text.replace(new RegExp(`${marker}[他她我]`, 'gu'), '');
    } else if (conv.addresseePrepositions) {
      const subject = findSubjectName(text, index);
      name = subject?.id ?? null;
      /* #6679 — the pronoun that stopped the name, not the first one in the text. */
      if (subject?.id === null) pronounText = subject.pronoun;
    } else {
      name = findRosterName(text, index);
    }
    if (name) {
      const weak = 'weakTag' in tag; // set only on beat-only quote-gap tags (parseQuoteParagraph)
      sp.speaker = { characterId: name, source: 'tag-name', ...(weak ? { strength: 'weak' as const } : {}) };
    } else {
      /* The language's pronoun regexes want a boundary around the word. */
      const { pronoun } = classifyPronoun(pronounText ? ` ${pronounText} ` : text, conv.pronouns);
      if (pronoun) (sp as SpanEvidence & { pendingPronoun?: ParsedTag['pronoun'] }).pendingPronoun = pronoun;
    }
  };
  const precedingSpeech = (i: number): SpanEvidence | null => {
    for (let j = i - 1; j >= 0; j--) if (spans[j].kind === 'speech') return spans[j];
    return null;
  };
  /* A speech that ends in a comma goes on into the tag behind it. */
  const joined = (i: number) =>
    spans[i - 1]?.kind === 'speech' && /[,，]\s*$/u.test(spanText(spans[i - 1]));
  const tagIdx = spans.reduce<number[]>((acc, s, i) => {
    if (s.kind === 'tag') acc.push(i);
    return acc;
  }, []);
  const colonIdx = tagIdx.filter((i) => introduces(spans[i]));
  const firstClause = (tag: SpanEvidence) =>
    spanText(tag).split(CLAUSE_BREAK_RE).find((c) => c.trim()) ?? '';
  for (const i of tagIdx) {
    if (!joined(i)) continue;
    if (!introduces(spans[i])) applyTag(spans[i], precedingSpeech(i));
    else if (!(i > 1 && endsInColon(spanText(spans[i - 2]))))
      applyTag(spans[i], precedingSpeech(i), firstClause(spans[i]));
  }
  for (const i of colonIdx)
    if (spans[i + 1]?.kind === 'speech') applyTag(spans[i], spans[i + 1], forward(spans[i]));
  for (const i of tagIdx) if (!introduces(spans[i])) applyTag(spans[i], precedingSpeech(i));
  /* A speech that stood in front of a colon tag is not an earlier tag's to take. */
  const beforeColonTag = new Set(colonIdx.map(precedingSpeech));
  /* #6493 — what a line's own tag said covers the whole line before an earlier tag reaches. */
  shareAcrossCuts(spans);
  for (const i of tagIdx) {
    /* A narration gap is here only for Chinese: `introduces` is false elsewhere. */
    const end = spans.findIndex(
      (x, j) => j > i && ((x.kind === 'tag' && !x.noAnchor) || (x.kind === 'narration' && introduces(x))),
    );
    const following = spans
      .slice(i + 1, end < 0 ? spans.length : end)
      .filter((x) => x.kind === 'speech');
    for (const sp of following)
      if (!beforeColonTag.has(sp)) applyTag(spans[i], sp, forward(spans[i]));
  }
  shareAcrossCuts(spans);
}

/* #6493 — the pieces of one turn (`sameTurn`): whatever a tag said about one of them
   holds for all. */
function shareAcrossCuts(spans: SpanEvidence[]): void {
  type Piece = SpanEvidence & { pendingPronoun?: ParsedTag['pronoun'] };
  const turns: Piece[][] = [];
  spans.forEach((span) => {
    if (span.kind !== 'speech') return;
    if (span.sameTurn) turns[turns.length - 1].push(span);
    else turns.push([span]);
  });
  for (const turn of turns) {
    const named = turn.find((s) => s.speaker)?.speaker;
    const pending = turn.find((s) => s.pendingPronoun)?.pendingPronoun;
    for (const piece of turn) {
      if (piece.speaker) continue;
      if (named) piece.speaker = { ...named };
      else if (pending) piece.pendingPronoun = pending;
    }
  }
}

/** Parse a chapter body into per-paragraph span evidence.
    Tiling contract (binds Task 6's aligner too): within a paragraph's
    `spans`, CONTENT spans (`speech`/`tag`/`narration`) tile with no gaps
    BETWEEN them — but a single-character quote/dash delimiter glyph (the
    opening/closing quote mark, or the paragraph-leading dash + its
    trailing space) is intentionally left uncovered by any span. Callers
    must not assume `spans[].start`/`end` sum to the paragraph's full
    length; the aligner is overlap-based and tolerant of these
    micro-gaps. */
export interface ParseChapterOptions {
  /** Recovery for degraded manuscripts: run splitEvidencedInteriorTurns first so
      dialogue turns hidden inside narration-open merges become line-starting
      dashes. ON BY DEFAULT (length-preserving, offset-safe — see the
      splitEvidencedInteriorTurns doc). Pass `false` to disable. Quotes-only
      languages (no dialogueOpen) are a no-op either way. */
  recoverMidParagraphTurns?: boolean;
  /** #6321 — whether the chapter prints its speech in `'…'`, for a caller that parses
      part of one. Read off `body` when absent. */
  straightSingle?: boolean;
}

export function parseChapterStructure(
  body: string,
  index: NameIndex,
  opts?: ParseChapterOptions,
): ParagraphEvidence[] {
  const conv = index.conventions;
  const text = (opts?.recoverMidParagraphTurns ?? true)
    ? splitEvidencedInteriorTurns(body, index, {
        clauses: (turn) => inlineTagClauses(turn, conv.language),
        tagEnds: (turn) => tagEnds(turn, conv.language),
      })
    : body;
  const out: ParagraphEvidence[] = [];
  /* #6321 — decided once for the chapter, so that every line reads alike. */
  const straightSingle =
    opts?.straightSingle ?? (conv.language === 'en' && usesStraightSingleQuotes(text));
  const mayHoldUnread = conv.language === 'en' && mayHoldUnreadStraightSingle(text);
  /* The two tests above read the marks as printed, as every other reader of the chapter
     does; the lines are scanned with misprinted closers put right (#6388). */
  const scanned = conv.language === 'en' ? repairMisprintedClosers(text) : text;
  let offset = 0;
  // Callers pass \n-normalized text; offsets below are absolute into that body.
  for (const line of scanned.split('\n')) {
    const start = offset;
    offset += line.length + 1; // +1 for the split '\n'
    const trimmed = line.trim();
    if (!trimmed) continue;
    const open = conv.dialogueOpen ? line.match(conv.dialogueOpen) : null;
    if (!open) {
      const paragraph = parseQuoteParagraph(line, start, index, straightSingle);
      /* A sentence with a speech span never asks; the rest of the line no longer proves
         narration. */
      if (mayHoldUnread) {
        const runs = straightSingle ? straightSingleRuns(line) : [];
        if (holdsUnreadStraightSingle(line, runs))
          for (const span of paragraph.spans) span.maybeSpeech = true;
      }
      out.push(paragraph);
      continue;
    }
    out.push(parseDashParagraph(line, start, index, open[0].length));
  }
  return out;
}

/** Cut a dialogue-bearing text (a dash-paragraph body, or a quote-run's
    interior) into alternating speech/tag spans at dash-tag toggle points,
    validate the tag spans carry a speech/beat verb (else downgrade the whole
    text to one unanchored speech span), and anchor via `anchorSpansFromTags`.
    `openLen` skips a leading marker already excluded from the span text (the
    dash-paragraph's opening dash; 0 for a quote-run interior). Degenerates to
    a single speech span when the text has no interior dash-tag pattern —
    this is what makes it safe to call unconditionally on every quote run. */
function parseDialogueSpans(text: string, base: number, openLen: number, index: NameIndex): SpanEvidence[] {
  const conv = index.conventions;
  if (conv.language === 'ru') return parseRuDialogueSpans(text, base, openLen, index);
  const spans: SpanEvidence[] = [];
  const cuts: Cut[] = [];
  for (const m of text.matchAll(TAG_OPEN)) cuts.push({ at: m.index! + m[1].length, to: 'tag' });
  for (const m of text.matchAll(SPEECH_RESUME)) {
    /* #6493 — `J.-T.` is a name, not a turn resumed (es, fr). */
    if (conv.language in INLINE_DASH_OPEN && /^\p{Lu}\.-\p{Lu}/u.test(text.slice(m.index - 1))) continue;
    cuts.push({ at: m.index! + m[1].length, to: 'speech' });
  }
  /* #6493 — added last: the sort is stable, so where both start a tag at one place the
     cut above wins and the tag goes on naming its speaker. */
  cuts.push(...inlineTagCuts(text, conv.language));
  cuts.sort((a, b) => a.at - b.at);

  const verbs = [...conv.speechVerbStems, ...conv.beatVerbStems];
  const hasListedVerb = (tag: SpanEvidence): boolean =>
    hasStem(text.slice(tag.start - base, tag.end - base), verbs, index);
  let state: 'speech' | 'tag' = 'speech';
  let segStart = openLen;
  let inline = false;
  /* #6493 — the speech resumed behind a tag goes on from the speech before it, where
     the tag names nobody, only the es and fr cuts resume it, or the older verb lists do
     not hold the tag's verb (so the line was one piece before the cuts). */
  let resumedInline = false;
  const push = (end: number) => {
    if (end <= segStart) return;
    const [before, tag] = [spans.at(-2), spans.at(-1)];
    const sameTurn =
      state === 'speech' &&
      before?.kind === 'speech' &&
      tag !== undefined &&
      (tag.noAnchor || resumedInline || !hasListedVerb(tag));
    spans.push({
      ...(sameTurn ? { sameTurn: true as const } : {}),
      kind: state,
      start: base + segStart,
      end: base + end,
      ...(state === 'tag' && inline ? { noAnchor: true as const } : {}),
    });
  };
  for (const cut of cuts) {
    if (cut.to === 'tag' && state === 'speech') {
      push(cut.at);
      state = 'tag';
      segStart = cut.at;
      inline = cut.inline === true;
    } else if (cut.to === 'speech' && state === 'tag' && mayCloseTag(cut, text, segStart)) {
      push(cut.at);
      state = 'speech';
      segStart = cut.at;
      resumedInline = cut.inline === true;
    }
    /* a cut that doesn't match the current state is ignored — conservative */
  }
  push(text.length);

  /* Validate tag spans: a "tag" with no speech/beat verb was a mis-toggle →
     downgrade: whole text reverts to a single unanchored speech span. */
  const tagSpans = spans.filter((s) => s.kind === 'tag');
  const opensWithVerb = (tag: string): boolean =>
    conv.language in INLINE_DASH_OPEN &&
    leadingTagVerb(tag.replace(/^(?:\s|--|[—–-])+/u, ''), conv.language) !== null;
  if (
    tagSpans.some((t) => {
      const tag = text.slice(t.start - base, t.end - base);
      return !hasStem(tag, verbs, index) && !opensWithVerb(tag);
    })
  ) {
    return [{ kind: 'speech', start: base + openLen, end: base + text.length }];
  }

  anchorSpansFromTags(spans, text, base, index);
  return spans;
}

/** #6593 — a Russian line. All its speech is one turn, unless its tags point at two people. Only
    a tag the verb lists hold names a speaker as before; of the other pieces, one names its
    subject, weakly, and only where no listed tag speaks for the line. */
function parseRuDialogueSpans(text: string, base: number, openLen: number, index: NameIndex): SpanEvidence[] {
  const pieces = ruDialoguePieces(text, openLen, index, (word) =>
    embeddedQuoteWordStart(embeddedQuoteFinite('ru', [embeddedQuoteNorm(word)]), EMBEDDED_QUOTE_TAG_STEMS.ru),
  );
  const listed = pieces.filter((p) => p.names === 'listed');
  const speakers = new Set(
    listed.map((p) => findSubjectName(text.slice(p.start, p.end), index)?.id ?? null),
  );
  const spans = pieces.map(({ kind, start, end, names }, i): SpanEvidence & { weakTag?: boolean } => ({
    ...(kind === 'speech' && i > 0 && (speakers.size < 2 || pieces[i - 1].names !== 'listed')
      ? { sameTurn: true as const }
      : {}),
    kind,
    start: base + start,
    end: base + end,
    ...(names === 'describes' || (names === 'subject' && listed.length) ? { noAnchor: true as const } : {}),
    ...(names === 'subject' && !listed.length ? { weakTag: true } : {}),
  }));
  anchorSpansFromTags(spans, text, base, index);
  return spans;
}

const TAGS_BEFORE_DASH_RE = new RegExp(`^(?:\\s*(?=\\[)${AUDIO_TAG_RUN})?`, 'iu');

function parseDashParagraph(
  line: string,
  base: number,
  index: NameIndex,
  openLen: number,
): ParagraphEvidence {
  /* #6593 — cut off first, so that the line reads as it does without its tag. */
  const tags = TAGS_BEFORE_DASH_RE.exec(line)![0].length;
  const spans = parseDialogueSpans(line.slice(tags), base + tags, openLen - tags, index);
  return { start: base, end: base + line.length, kind: 'dialogue', spans };
}

interface QuoteRun {
  start: number;
  end: number;
  openLen: number;
  closeLen: number;
}

/** Scripts with no inter-word spacing, where a delimiter with letters on both
    sides is ordinary text rather than a mis-read apostrophe.
    LIVE PROTECTION as of #2286, not forward-cover: `en` used to be the only
    shipped table pairing an apostrophe-shaped glyph as a closer, but #2286
    added `['‘','’']` to `zh` and `ru`'s secondary tier, and the inner `’` of
    `“他说‘你好’然后走了”` is exactly the both-sides shape the first clause
    rejects — verified by mutation (dropping `\p{sc=Han}` from this regex):
    on `他说‘你好’很好。’然后走了。` the correctly-scoped speech span
    `你好` over-extends to `你好’很好。`, swallowing the following clause,
    because the now-"spaced" Han neighbours make the first `’` look like an
    apostrophe and the scan resumes onto the next occurrence instead. Do not
    delete this as dead code. Hangul is deliberately absent: modern Korean
    uses inter-word spacing like English, so a `’` with Hangul on both sides
    is not ordinary unspaced text — it's exactly the mis-read-apostrophe
    shape the first clause exists to catch. See `isSpacedLetter`'s comment
    for a gap this exclusion does NOT close: a decomposed combining mark's
    own script reads as `Inherited`, not the base character's script, so it
    can slip past this regex regardless of how far this set is widened. */
const UNSPACED_SCRIPT = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}]/u;
/** Only `’` is reachable today, and since #2286 that is true of three tables
    rather than one: `en` pairs it primarily, `ru` and `zh` in their secondary
    tier. `'` and `‘` are carried because nothing stops a future table pairing
    them, and because this is the exact set the corpus and the sweep were
    measured against. Do not narrow it without re-measuring. */
const APOSTROPHE_SHAPED = new Set(['’', "'", '‘']);

/** `\p{M}` alongside `\p{L}`: this path has no NFC-normalisation guarantee,
    and in decomposed (NFD) form a base letter and its combining mark are two
    separate code points — `André` decomposes to `Andr` + `e` + U+0301. Testing
    `\p{L}` alone misses the mark, so the character immediately before a
    closer reads as "not a letter" and the contraction clause in
    `isRealCloser` never fires for decomposed input — the #2288 bug,
    unfixed, whenever the manuscript arrives NFD.

    Known gap this widening opens in `UNSPACED_SCRIPT` above: `\p{M}` matches
    a combining mark's OWN script property, which for a great many marks
    (including the kana voicing mark U+3099 in decomposed が, and variation
    selectors like U+FE0F) is `Inherited` — not the script of whatever base
    character it's attached to. `UNSPACED_SCRIPT` tests the mark itself, so it
    cannot see the base character's script and cannot exclude these marks no
    matter how it's widened; a decomposed CJK sequence's combining mark reads
    as a "spaced letter" here. Unreachable today for the same reason
    `UNSPACED_SCRIPT` itself is (`en`, the only table this function's caller
    matters for today, has no CJK content to decompose) — a documented gap,
    not a live bug. Do not close it by narrowing `\p{M}` without re-verifying
    the `André`-shaped NFD case above stays covered. */
function isSpacedLetter(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{M}]/u.test(ch) && !UNSPACED_SCRIPT.test(ch);
}

/** Is `line[k]` really a closing delimiter, or an apostrophe? English writes
    both `’`, and `en`'s table carries ['‘','’'], so without this every
    contraction ends the run early: `‘I don’t know,’ she said.` yields the
    speech "I don" (#2288). Three shapes, all local to the glyph's neighbours:
      don’t / O’Brien   a letter on both sides
      ’em / ’cause      whitespace, a bracket or the line start, then a letter —
                        a real closer is never preceded by any of them, it closes
                        onto the last character of the speech it terminates
      ‘’Tis             its own opener, then a letter — accepting it would
                        close on an empty interior and yield NO speech span,
                        destroying the turn rather than truncating it
    The `before === undefined` arm is a line-initial `’em`. This parser never
    reaches it (`k` is always `>= start + open.length >= 1`); `quotesOpenAfter`
    in `wrapped-lines.ts`, which reads one printed line at a time, does. */
export function isRealCloser(line: string, k: number, closer: string, openers: Set<string>): boolean {
  if (!APOSTROPHE_SHAPED.has(closer)) return true;
  const before = line[k - 1];
  const after = line[k + 1];
  if (isSpacedLetter(before) && isSpacedLetter(after)) return false;
  if ((before === undefined || /[\s([{]/u.test(before)) && isSpacedLetter(after)) return false;
  if (before !== undefined && openers.has(before) && isSpacedLetter(after)) return false;
  return true;
}

/* #6388 — a curly opening mark where only a closing one can stand: behind punctuation
   and before white space (`standard-‘ She`), or set apart at the line end (`you. ‘`). */
const MISPRINTED_CLOSER_RE =
  /(?<=[,.!?…—–;:\-*_])[‘“](?=\s|$)|(?<=[,.!?…—–;:\-*_]\s+)[‘“](?=\s*$)/gu;
const CLOSER_OPENERS = new Set(['“', '"', '‘']);

/** #6388 — English text with each such mark written as its closing partner, unless a
    real closing one follows on the line: then it opens a quotation (`—“ sweeps.”`).
    One character for one, so offsets stay. For reading only, never stored. */
export function repairMisprintedClosers(text: string): string {
  return text
    .split('\n')
    .map((line) =>
      line.replace(MISPRINTED_CLOSER_RE, (mark, at: number) => {
        const closer = mark === '‘' ? '’' : '”';
        for (let i = at + 1; i < line.length; i++) {
          if (line[i] === mark) break;
          if (line[i] === closer && isRealCloser(line, i, closer, CLOSER_OPENERS)) return mark;
        }
        return closer;
      }),
    )
    .join('\n');
}

/** Find non-overlapping quoted runs for any of the language's quote pairs,
    leftmost-match-wins on overlap (conservative: never double-count a run).
    Closers are grouped BY OPENER so a run ends at the nearest closer of ANY
    glyph that pairs with its opener — not at a same-glyph closer sitting past
    a nearer, different-glyph one. Without this, German (the only language
    whose `„` opener maps to several closers — `“`/`”`/`"`) over-merges a
    mixed-closer paragraph: scanning the first `„` all the way to a later ASCII
    `"` while skipping past an intervening `“` would swallow the beat and the
    next turn (#1601). For each opener occurrence, the run ends at the NEAREST
    closer position across that opener's whole closer set; on a tie (two
    closers found at the same position) the earlier entry in the opener's
    closer list wins — so if a future language ever pairs prefix-related
    multi-char closers with one opener, order them longest-first there. A run's
    `closeLen` is the actually-matched closer's length (all current closers are
    one code unit).
    Rejecting an apostrophe-shaped closer (#2288) means the scan may resume
    looking for a LATER occurrence of that same glyph — and that resumed skip
    is bounded to the nearest following opener of ANY class, never crossing
    into a different turn. Without the bound, `Tom said the ‘phone wasn’t
    working. “I agree,” said Mary. It was the boys’ fault.` rejects the
    apostrophe in "wasn't", and with nothing to stop the skip it keeps hunting
    for another `’` straight through Mary's whole turn, landing on the
    "boys’" apostrophe and destroying "I agree," on the way there. The bound
    applies only to that resumed skip — a closer's FIRST occurrence is always
    eligible, unbounded, exactly as it was before #2288. This property is
    COMMENT-ENFORCED, not test-enforced: it cannot be pinned through
    `parseChapterStructure` alone. `nearestAny` (which feeds the never-delete
    fallback) is recorded on the first occurrence BEFORE any `limit` is
    consulted, so even a mutant that bounded the first occurrence too would
    still restore the identical position through the fallback whenever that
    first occurrence is the one actually accepted — every nesting/repair test
    below stays green. Catching such a leak needs a double mutation (bound the
    first occurrence AND disable the never-delete fallback in the same build)
    to force a difference through to the public surface.

    The bound is anchored at the REJECTED closer's own index, and recomputed
    at every rejection — not anchored once at the opening quote's interior
    start. An opener INSIDE the turn (a legitimately nested one, e.g. the “
    in `‘He said “yes,” but I don’t believe him,’`) must not cap the search;
    only an opener strictly after the point the scan is still hunting from can
    belong to a different turn. This is provably safe, not merely measured: a
    following turn always begins at an opener, so after a rejection at index k
    the bound sits at the nearest opener at index >= k, and an accepted closer
    must land strictly before it — half-open intervals, so a run ending at the
    bound never overlaps a run starting there. No `main` run can start inside
    the extension either: by construction there is no opener glyph between the
    rejection and the bound, so the extension can only ever reclaim text
    `main` classified as narration, never swallow a turn. And the
    recomputation cannot walk the bound forward: the next occurrence of this
    glyph, if any, sits in `[k, bound)` — there is no opener in that range by
    definition of the bound — so recomputing from it returns the identical
    index.

    That proof's precondition: it is a per-GLYPH argument. It bounds the
    resumed scan for the one closer glyph that rejected — it says nothing
    about a DIFFERENT closer glyph paired with the same opener. `end` is a
    minimum taken across every closer in the opener's set, so an unrejected
    SIBLING closer's first occurrence (first occurrences are always eligible,
    per above) can win `end` regardless of a bound another glyph's rejection
    established. `crossGlyphBound` in the scan below closes that gap by
    applying the earliest such rejection's bound to the OPENER OCCURRENCE as a
    whole, not to one glyph's scan — the never-delete fallback fires if the
    finally-chosen `end`, from whichever glyph, doesn't clear it.
    FORWARD-COVER, not live protection, same shape as `UNSPACED_SCRIPT`
    below: no shipped table pairs an apostrophe-shaped closer alongside a
    sibling closer for the same opener (German's `„` is the only shipped
    opener with several closers — `“`/`”`/`"` — and none is apostrophe-
    shaped). `crossGlyphBound` itself IS set on every rejection — `en`
    rejects on every contraction, so it is routinely non-null on shipped
    tables — but the GUARD below (`end.at >= crossGlyphBound`) never FIRES on
    any shipped table: verified by construction, from the precondition above,
    and by a 1,400,000-string differential fuzz across all seven shipped
    tables in which the guard fired 0 times with 0 output differences. Do not
    delete this as dead code — same rationale as `UNSPACED_SCRIPT`'s comment
    above. #2286 gave `zh` and `ru` a `‘`/`’` secondary pair, but re-checked
    across all seven shipped tables (2026-08-14) `‘` is still paired with the
    single closer `’` everywhere it appears — no opener carries `’` alongside
    a SIBLING closer, so the precondition this guard exists for still is not
    met, and it remains forward-cover. Reviewer's synthetic
    case (`quotePairs
    = [['«','’'], ['«','»'], ['“','”']]`, not any shipped table):
    `«He said don’t go. “Stop,” said Tom. Later» he left.` — without
    `crossGlyphBound`, `»`'s un-rejected first occurrence wins `end` past
    `“Stop,”`'s turn entirely, producing one merged run and destroying Tom's
    line; with it, `’`'s rejection (inside `don’t`) bounds the opener
    occurrence as a whole, `»` fails to clear it, and the fallback restores
    `’` as the closer — `["He said don", "Stop,"]`, matching the two-run
    reading a per-glyph-only bound cannot reach. */
function nearestOpenerAtOrAfter(line: string, from: number, openers: Set<string>): number {
  let best = line.length;
  for (const o of openers) {
    const at = line.indexOf(o, from);
    if (at >= 0 && at < best) best = at;
  }
  return best;
}

/** Sentence-final punctuation for the tag-clause guard, CJK full-width forms
    included — without them `zh`/`ja` read every tag as one unbounded clause.
    `;`/`；` are deliberately excluded (PR #2340 review finding 2): a
    semicolon joins two clauses of ONE sentence, it does not end one. `…` is
    excluded too: right before this guard's own candidate it is
    indistinguishable from a mid-clause pause (`said… "Anton"`) and a genuine
    trailing-off sentence, and treating it as a boundary was measured to
    defeat the guard on the former — the safer default is to extend the
    clause, not cut it short (same "never delete, extend instead" bias as the
    rest of this file). */
const SENTENCE_END_CHARS = new Set(['.', '!', '?', '。', '！', '？']);

/** Is `line[i]` a genuine sentence terminator, or a decimal point that only
    LOOKS like one (PR #2340 review finding 2)? `3.30` — a digit on both
    sides — is never a boundary.

    PR #2340 round 2 finding F1 (fixed): an earlier revision also excluded a
    period preceded by a short (<=4 char) capitalised run of letters, to stop
    `Mr.`/`Dr.` resetting the clause. Measured, that exclusion is a name
    filter, not a title filter: `«Hola», dijo Ana. "Adiós", dijo Ana.` (and
    the `fr`/`ru` equivalents, `Jean`/`Иван`) lost the SECOND turn entirely —
    `Ana.` matched the same pattern as `Mr.` and the clause search for the
    second candidate walked straight through it, back into the first turn's
    own tag, declining a genuine second turn. A short capitalised name is far
    more common than a title abbreviation, and corpus prevalence settles it
    either way: 0 of 726,385 real paragraphs exhibit the abbreviation shape
    at all, so excluding it bought nothing measured and cost all 11 of the
    11 second-turn shapes in a 22-case family
    (`server/src/analyzer/dialogue-structure/reopen-sweep
    .test.ts`'s short-name attribution family — the 42-case family's own
    second-turn count is 21; this replica family is smaller, 4 languages not
    6). Removing it is a residual,
    not a fix-in-place: `“Hi,” said Mr. «Anton».` (`parser.test.ts`) is
    re-pinned as a known gap the guard doesn't close, rather than silently
    reworked to keep passing. */
function isGuardSentenceEnd(line: string, i: number): boolean {
  const ch = line[i];
  if (!SENTENCE_END_CHARS.has(ch)) return false;
  if (ch !== '.') return true;
  const before = line[i - 1];
  const after = line[i + 1];
  if (before !== undefined && after !== undefined && /\d/.test(before) && /\d/.test(after)) return false;
  return true;
}

/** #2315 defect 2. A gained SECONDARY run that lands INSIDE a tag clause
    truncates it, `findRosterName` never reaches the name, and the adjacent
    real turn loses its speaker — so it is read in the wrong voice. The turn
    survives, so every turns-destroyed instrument in this strand reads 0.

    Declining requires an ALREADY-CAPTURED PRIMARY run to be at risk
    (PR #2340 review finding 1, fixed): the guard's whole premise is that a
    tag is attributing a turn that already exists as its own run — with no
    primary run anywhere before the candidate, there is nothing for a tag to
    be attributing, so the candidate can only be the turn itself. This isn't
    a per-language exception; it's what the guard's own docstring always
    claimed and the original implementation never actually checked. Without
    it, the guard is polarity-inverted for any language whose canonical tag
    order is VERB then quote (zh/ja: `他说，"你好"`), which the original
    clause-before-candidate model reads as `verb, no sentence end -> tag
    clause -> decline` — backwards, because there the verb introduces the
    turn rather than attributing an already-parsed one. Measured: 93.7% of
    one real Chinese book's speech spans falsely declined before this gate.

    Once a primary run is confirmed, the discriminator is a SENTENCE
    BOUNDARY, not a verb alone:
      `, сказал `      verb, no sentence end -> inside the tag clause -> decline
      `, сказал он. `  verb, sentence end    -> a new sentence, a turn -> admit
      ` en la portada. ` no verb             -> narration; M2's suppression
                                                class                  -> admit

    The window is the CLAUSE, not the whole gap: scoping it to the gap was
    measured and only moved the corpus figure 265 -> 165, because a long
    paragraph's gap contains earlier sentence-final punctuation. Secondary-tier
    only, so it is a measured no-op on every shipped table.

    #2346 defect B (#2427) added a THIRD test, and it runs FIRST: a colon
    immediately before the candidate (whitespace stripped) means the verb
    introduces the turn rather than attributing one, so the guard declines
    nothing at all there. That is a switch-off, not a narrowing — see the note
    on the rule itself. The proxy remains wrong in the other direction too
    (defect A: the guard is inert where no primary run precedes the candidate),
    which is accepted, priced at <=21 of 1,164, and pinned in `parser.test.ts`.
 */
function cutsATagClause(line: string, cand: QuoteRun, primaryRuns: QuoteRun[], index: NameIndex): boolean {
  const conv = index.conventions;
  /* #2346 defect B (#2427). A colon immediately before the candidate means the
     verb INTRODUCES what follows — `sagte er …: «…»`, the Latin analogue of
     CJK's `：`. Every test below assumes the opposite (that the verb ATTRIBUTES
     a turn already parsed), so none of them may run on a leading tag.

     Where this fires the guard is switched OFF entirely — it is an early
     `return false` ahead of every other test, not an extra condition. That is
     safe here only because the real corpus contains exactly TWO paragraphs
     where it fires and both were read (`pg/de/63460.txt`, `pg/zh/52200.txt`);
     it is an empirical bound, not a structural one, and it must be re-measured
     if the tables or the corpus change.

     The trailing-whitespace strip is LOAD-BEARING for the German paragraph
     specifically: its colon is followed by a space. It is NOT load-bearing for
     the Chinese one, which fires raw-adjacent (`：` is never followed by a
     space in CJK) — the corpus carries ~266,900 raw colon-adjacent contexts,
     not zero. Measured: remove the strip and corpus A/B still reports 1
     changed paragraph (the zh one); only the German half is lost. */
  if (endsInColon(line.slice(0, cand.start))) return false;

  let from = 0;
  let precededByPrimaryRun = false;
  for (const r of primaryRuns) {
    if (r.end <= cand.start && r.end > from) {
      from = r.end;
      precededByPrimaryRun = true;
    }
  }
  if (!precededByPrimaryRun) return false;
  for (let i = cand.start - 1; i >= from; i--) {
    if (isGuardSentenceEnd(line, i)) { from = i + 1; break; }
  }
  const verbs = [...conv.speechVerbStems, ...conv.beatVerbStems];
  return hasStem(line.slice(from, cand.start), verbs, index);
}

/** Two-tier scan (#2288 M2, rule B). Primary-pair runs are found first and
    always win; secondary-pair candidates then fill the gaps BETWEEN them,
    except one whose interior contains a primary OPENER glyph.

    Why a gap and not a paragraph verdict: the earlier design deferred to the
    primary tier for the whole paragraph whenever it produced ANY run. A
    primary scan is not a convention detector, it is an any-run detector — so a
    primary-convention title quoted in NARRATION (`Leía «Fausto» en la portada.
    "Hola", dijo él.`) suppressed every genuine dialogue turn in the paragraph.
    Measured: 21 of 21 such shapes lost BOTH turns. Gap scope loses none.

    Why the primary-opener test: a stray `‘…’` containing a genuine `«Пока»`
    turn and a legitimate nest `“He said ‘hi’ to me,”` are the same interval
    geometry, so no rule local to a candidate PAIR can separate them — but a
    SECONDARY candidate that swallowed a PRIMARY opener has straddled into that
    turn, while one sitting in narration contains no primary opener. That is a
    tier fact, not a geometry fact, which is why it works where the geometry
    rules measured in the design all failed.

    This cannot delete a primary run and cannot alter a table with an empty
    tier — M1's never-delete invariant and the 270-test suite hold by
    construction, not by measurement. */
function findQuoteRuns(
  line: string,
  pairs: Array<[string, string]>,
  secondary: Array<[string, string]>,
  index: NameIndex,
): QuoteRun[] {
  const primaryRuns = scanQuoteRuns(line, pairs);
  if (!secondary.length) return primaryRuns;

  const primaryOpeners = new Set(pairs.map(([open]) => open));
  const all = scanQuoteRuns(line, [...pairs, ...secondary]);
  const out = [...primaryRuns];
  for (const c of all) {
    if (out.some((r) => c.start < r.end && r.start < c.end)) continue;
    let straddles = false;
    for (const open of primaryOpeners) {
      const at = line.indexOf(open, c.start + c.openLen);
      if (at >= 0 && at < c.end - c.closeLen) {
        straddles = true;
        break;
      }
    }
    if (straddles) continue;
    if (cutsATagClause(line, c, primaryRuns, index)) continue;
    out.push(c);
  }
  return out.sort((a, b) => a.start - b.start);
}

/** #2315. A quotation run may not contain a further occurrence of its OWN
    opening glyph: a quotation cannot re-open without having closed.

    Why this is not an acceptance rule. The per-opener scan resumes at the end
    of an accepted run (`pos = end.at + end.glyph.length` below), so a re-opened
    glyph inside that range never becomes a candidate at all — there is nothing
    for any ordering, election, or tiering rule to choose. 258 of the 396 shapes
    in the design's family are this case, and `fr`, whose table has one pair, is
    entirely this case. */
function reopenCut(
  line: string,
  interiorStart: number,
  endAt: number,
  open: string,
  openers: Set<string>,
): number | null {
  const at = line.indexOf(open, interiorStart);
  if (at < 0 || at >= endAt) return null;
  /* No language nests a pair inside itself — conventions alternate BY DEPTH, so
     depth 3 re-uses depth 1's glyph. An opener of any class between this run's
     own opener and the re-occurrence means a nest is in play, and the
     re-occurrence is a nesting delimiter rather than a re-open. Refusing to act
     whenever nesting is anywhere in play costs family shapes (164 -> 172) and
     no real turns. */
  for (const o of openers) {
    const k = line.indexOf(o, interiorStart);
    if (k >= 0 && k < at) return null;
  }
  return at;
}

/* #2315 perf (PR #2340 review finding 3): bounds how many CONSECUTIVE
   re-open cuts (below, in `scanQuoteRuns`) one opener class may take before
   falling back to the pre-#2315 accept-and-resume behaviour for the rest of
   its chain. Each cut re-scans the remaining line for a closer, and
   `pos = cut` resumes only two characters past the last one — so a
   paragraph with N consecutive same-glyph re-opens and no real closer until
   the very end pays a full closer scan N times, each almost as expensive as
   the last: O(n^2). Real quote density is ~1 opener per 75 chars; even
   badly garbled prose measured at ~1 per 75 (400 joined real paragraphs,
   every closer retyped as an opener) never approaches this bound. It exists
   for the adversarial case, not the real one — capping it converts an
   unbounded quadratic blowup on adversarial input into a bounded linear
   one, without touching the closer-search machinery below at all. */
const REOPEN_CHAIN_LIMIT = 200;

function scanQuoteRuns(line: string, pairs: Array<[string, string]>): QuoteRun[] {
  const closersByOpener = new Map<string, string[]>();
  for (const [open, close] of pairs) {
    const list = closersByOpener.get(open);
    if (list) list.push(close);
    else closersByOpener.set(open, [close]);
  }
  const openers = new Set(closersByOpener.keys());
  const candidates: QuoteRun[] = [];
  for (const [open, closers] of closersByOpener) {
    let pos = 0;
    /* Per-opener-class chain counter — reset for each `open` glyph, unlike
       REOPEN_CHAIN_LIMIT above which is the shared, module-level bound. */
    let reopenChain = 0;
    for (;;) {
      const start = line.indexOf(open, pos);
      if (start < 0) break;
      const interiorStart = start + open.length;
      /* Nearest closer POSITION across the opener's closer set; ties go to the
         earlier entry in `closers`, matching the old alternation's
         leftmost-alternative rule. */
      let end: { at: number; glyph: string } | null = null;
      let nearestAny: { at: number; glyph: string } | null = null;
      /* OPENER-OCCURRENCE-WIDE bound (Task 1, #2288 round 4 review — forward-
         cover, see the doc comment above `nearestOpenerAtOrAfter`): the
         earliest bound produced by a rejection on ANY closer glyph for this
         opener occurrence, not just the glyph that is finally accepted. A
         per-glyph `limit` alone only bounds a resumed skip within the SAME
         glyph's own scan; it does nothing for a SIBLING closer whose first
         occurrence is never rejected. */
      let crossGlyphBound: number | null = null;
      for (const closer of closers) {
        let from = interiorStart;
        let firstOfGlyph = true;
        /* Bound for a REJECTED closer's resumed skip only (see the doc
           comment above): starts unbounded — a closer's first occurrence is
           never bounded — and is REPLACED (not narrowed) at each rejection
           with the nearest opener glyph at or after that rejection's own
           index. */
        let limit = line.length;
        for (;;) {
          const at = line.indexOf(closer, from);
          if (at < 0) break;
          if (firstOfGlyph) {
            if (nearestAny === null || at < nearestAny.at) nearestAny = { at, glyph: closer };
            firstOfGlyph = false;
          } else if (at >= limit) {
            /* A later occurrence, reached only because an earlier one of the
               same glyph was rejected: at or past the current bound it
               belongs to a different turn. Positions only increase from
               here, so no later occurrence of this closer is eligible
               either. */
            break;
          }
          if (isRealCloser(line, at, closer, openers)) {
            if (end === null || at < end.at) end = { at, glyph: closer };
            break;
          }
          limit = nearestOpenerAtOrAfter(line, at, openers);
          /* `nearestOpenerAtOrAfter` is monotonic non-decreasing in its `from`
             argument, so the smallest `crossGlyphBound` across every rejection
             (any glyph) is always the one produced by the EARLIEST rejection —
             tracking the running minimum here is equivalent to anchoring on
             that earliest rejection specifically. */
          if (crossGlyphBound === null || limit < crossGlyphBound) crossGlyphBound = limit;
          from = at + closer.length;
        }
      }
      /* NEVER DELETE A RUN. If every closer after this opener is an
         apostrophe, fall back to the nearest one — i.e. exactly what this
         function chose before #2288. Truncating a turn is bad; deleting it
         turns dialogue into narration, which is worse and is the same harm
         class this change exists to fix. Measured: without this fallback the
         change loses speech in 90 real paragraphs, 74 of them entirely.
         This is also the multi-closer fallback: once ANY closer has been
         rejected for this opener occurrence, whichever glyph `end` ended up
         coming from must clear the bound from the EARLIEST such rejection —
         otherwise it is a sibling closer's un-rejected first occurrence that
         slipped past a bound scoped to a different glyph, and the fallback
         applies exactly as if nothing had validated at all. */
      if (end === null || (crossGlyphBound !== null && end.at >= crossGlyphBound)) end = nearestAny;
      if (end === null) {
        /* No closer after this opener — and by the same shrinking-window
           argument, none after any LATER occurrence of it either: the
           closer-search window only shrinks as `start` increases, so once one
           occurrence of this opener has no closer, no later one can. Scanning
           still continues rather than stopping outright, so openers of OTHER
           classes still get their turn. */
        pos = start + open.length;
        reopenChain = 0; // PR #2340 nit 3: consistent with the accept path below
        continue;
      }
      /* #2315: end the run at a re-open rather than letting it swallow the next
         turn. The run is still EMITTED, with no closing delimiter — deleting it
         destroys a turn, the harm this strand refuses; the spurious speech span
         it can produce is the accepted lesser harm. Resuming at `cut` is what
         lets the next turn be seen at all. */
      const cut =
        reopenChain < REOPEN_CHAIN_LIMIT ? reopenCut(line, interiorStart, end.at, open, openers) : null;
      if (cut !== null && cut > interiorStart && cut < end.at) {
        candidates.push({ start, end: cut, openLen: open.length, closeLen: 0 });
        pos = cut;
        reopenChain++;
        continue;
      }
      reopenChain = 0;
      candidates.push({
        start,
        end: end.at + end.glyph.length,
        openLen: open.length,
        closeLen: end.glyph.length,
      });
      /* Scanning resumes at the END of the accepted run: a second opener of
         the same class INSIDE a run yields no candidate. (Task 2 may move that
         end LATER than the old regex would have — the resume point follows the
         run, not the regex.) */
      pos = end.at + end.glyph.length;
    }
  }
  candidates.sort((a, b) => a.start - b.start || b.end - a.end);
  const runs: QuoteRun[] = [];
  let cursor = 0;
  for (const c of candidates) {
    if (c.start < cursor) continue; // overlaps an already-accepted run
    runs.push(c);
    cursor = c.end;
  }
  return runs;
}

/* #6028 — tag-verb stems for `isEmbeddedNarrationQuote`. A stem matches the START
   of a word; a stem ending in `$` must equal the whole word. Only the languages
   the rule applies to (dash-dialogue: es, fr, ru) have a list. Copied verbatim
   from docs/testing/6028-embedded-quote-calibration.md (`TAG_STEMS`); the test
   embedded-quote-stems-doc.test.ts fails if the two lists differ. */
export const EMBEDDED_QUOTE_TAG_STEMS: Record<string, string[]> = {
  fr: ['dit$', 'dites$', 'disent', 'disant', 'admit', 'admet', 'dis$', 'disai', 'disa$', 'dire', 'dira', 'demand', 'répond', 'répon', 'réplique', 'répliqu', 'murmur', 'cria', 'crie', 'écri', 'soupir', 'ajout', 'repri', 'lanç', 'rétorqu',
    'continu', 'interromp', 'observ', 'remarqu', 'affirm', 'assur', 'promis', 'averti', 'déclar', 'pensa', 'pensai', 'pense$', 'songea', 'fit$', 'fis$', 'balbuti', 'bégay', 'proféra', 'gémi', 'hurl', 'prononç',
    'exclam', 'riposta', 'insist', 'conclu', 'poursuiv', 'objecta', 'ordonn', 'suppli', 'chuchot', 'grommel', 'marmott', 'sanglot', 'rugi', 'répét', 'répèt', 'expliqu', 'raconta', 'avoua', 'confia',
    'reprit', 'dirent', 'commenç', 'commenc', 'poursuivit', 'enchaîn', 'rugit', 'lâcha', 'jeta$', 'cria$', 'ditil', 'dit-', 'questionn', 'interrog', 'siffl', 'souffl', 'glapi', 'beugl', 'rican', 'disoit',
    'hocha', 'sourit', 'soupira', 'fronça', 'haussa', 'rit$'],
  es: ['dijo', 'dije', 'dice', 'dicho', 'decir', 'dicie', 'dicen', 'decía', 'decia', 'diciendo', 'pregunt', 'respond', 'respuesta$', 'susurr', 'grit', 'murmur', 'exclam', 'contest', 'añad', 'insist', 'coment', 'contó', 'cont$',
    'continu', 'interrump', 'observ', 'manifest', 'asegur', 'afirm', 'advier', 'advert', 'replic', 'repit', 'rugi', 'gimi', 'balbuce', 'tartamude', 'ordenó', 'mandó', 'suplic', 'pensó', 'pensé', 'pensab', 'declar',
    'explic', 'objet', 'prosigu', 'sollozó', 'rezong', 'cantó', 'comenzó', 'prosiguió', 'repuso', 'replicó', 'gruñ', 'bram', 'chill', 'vocifer', 'llamó', 'lloró', 'sugiri', 'propus', 'inquiri',
    'asintió', 'sonrió', 'suspiró', 'frunció', 'encogió', 'rió$'],
  ru: ['сказа', 'говор', 'ответил', 'отвеч', 'ответ$', 'спрос', 'спраш', 'переспрос', 'прошепт', 'шепн', 'шепт', 'крикн', 'крича', 'кричал', 'воскликн', 'восклиц', 'произнес', 'произнос', 'поинтерес',
    'пробормот', 'бормот', 'буркн', 'отрезал', 'заметил', 'замеч', 'добавил', 'добавл', 'продолжил', 'продолж', 'протянул', 'оборвал', 'согласил', 'возразил', 'возраж', 'предложил', 'попросил', 'прошипел',
    'рявкн', 'отозвал', 'откликн', 'подтвердил', 'объяснил', 'пояснил', 'промолвил', 'заявил', 'осведомил', 'уточнил', 'отмахн', 'проворчал', 'заворч', 'проворч', 'промямл', 'выдохн', 'повторил', 'напомнил',
    'поправил', 'перебил', 'вмешал', 'признал', 'усмехн', 'хмыкн', 'фыркн', 'засмея', 'молвил', 'вскричал', 'вскрикн', 'подумал', 'сообщил', 'спрашив', 'шепнул', 'рассказ', 'разсказ', 'изрек', 'изреч', 'вымолв', 'отозв',
    'кивн', 'улыбн', 'вздохн', 'нахмур', 'помолча', 'покача', 'пожал$', 'пожала$', 'пожали$'],
};

/* #6062 pass 3: es speech verbs whose form the list above does not enumerate
   (`advirtió`, `repetía`, `reflexionaba`; `repetía` also covers `repetían`). Tested ONLY
   against the first word after the closing mark: added to the shared list they would also join a
   fragment to a look-back verb (`repetía entre sollozos el «mea culpa»`). Not part of
   the doc's `TAG_STEMS`; the stems-doc test pins it to its own doc block. */
export const EMBEDDED_QUOTE_POSTPOSED_STEMS: Record<string, string[]> = {
  es: ['advirt', 'repetía', 'reflexionaba'],
};

const EMBEDDED_QUOTE_MAX_WORDS = 6;
/* #6062: how many words before a run may hold its tag verb. The calibration's R21
   used 3; the owner widened it (2026-12-19) to the smallest N that kept the bars:
   N=4 (0/34 speech lost, 61/67 fragments caught, as at N=3; calibration doc,
   "#6062 re-measure"). */
const EMBEDDED_QUOTE_LOOKBACK = 4;
/* Clitic/reflexive pronouns that may sit between the closing mark and a postposed
   verb («…» lui dit Paul, «…» se demanda Paul, «…» le dijo Pedro). `s'`/`m'`/`l'`
   need the apostrophe, so a bare letter is never eaten. */
const EMBEDDED_QUOTE_CLITICS: Record<string, RegExp> = {
  fr: /^(?:(?:me|te|se|lui|leur|nous|vous|le|la|les)\s+|[mtsl]['’])/iu,
  es: /^(?:(?:me|te|se|le|les|lo|la|los|las|nos|os)\s+)/iu,
};
const EMBEDDED_QUOTE_FINAL_P = /[.!?…。！？]/u;
const EMBEDDED_QUOTE_LETTER = /[\p{L}\p{N}]/u;
const EMBEDDED_QUOTE_AFTER_MARK = /["»”’」』)]/u;

const embeddedQuoteNorm = (t: string): string => t.toLowerCase().replace(/ё/g, 'е').replace(/[’]/g, "'");
const embeddedQuoteTokens = (t: string): string[] =>
  embeddedQuoteNorm(t).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const embeddedQuoteWordStart = (toks: string[], stems: string[]): boolean =>
  toks.some((w) => stems.some((s) => (s.endsWith('$') ? w === s.slice(0, -1) : w.startsWith(s))));
/* A Russian infinitive before a quote ("love to say: «…»") introduces a saying, not a turn. */
const embeddedQuoteFinite = (lang: string, toks: string[]): string[] =>
  lang === 'ru' ? toks.filter((w) => !/(ть|ти|ться|тись)$/u.test(w)) : toks;

/** #6028 (rule chosen in docs/testing/6028-embedded-quote-calibration.md, "R21 at
    N=6"). True when a quoted run found in a NON-dash paragraph is a fragment
    embedded in a narration sentence (a nickname, title, brand, term, saying), not
    a spoken line; `parseQuoteParagraph` then leaves it inside the surrounding
    `narration` span.

    Applies only to a language whose conventions set `dialogueOpen` (es, fr, ru);
    every other language (en, de, ja, zh) returns false: there the quote mark IS
    the dialogue convention, and the all-language rules lost 4 to 15 real turns
    on the labelled sample. A run is an embedded fragment when ALL hold:
      1. narration (a letter or digit) sits left or right of it in its sentence;
      2. no tag verb is joined to it (after a comma or dash on the right, before a
         colon or comma on the left, or among the 4 words just before it);
      3. its interior does not open with a dash;
      4. if a colon introduces it, it is at most 2 words and no dash turn follows
         it in the paragraph;
      5. its text does not end in a comma or semicolon (a tag follows the closer);
      6. it is at most 6 words;
      7. it holds no sentence-final punctuation.
    Calibration (labelled sample over es/fr/ru plus the sitting book, chapters 7
    and 8): corpus fragments caught 61/67 (91.0%), corpus speech lost 0/34;
    sitting fragments caught 36/41, sitting speech lost 0/10. An out-of-sample
    audit read 321 spans the rule touches and found 2 borderline (a called reply
    written as a noun phrase; a quotation formula `«…» dit la Bible`): the rule
    is NOT lossless, it lost none of 34 labelled and about 2 of 321 audited.
    Not solved: whole-sentence quotations with no narration beside them, and any
    run with sentence-final punctuation inside (5 of 41 sitting fragments).
    #6031 replay: the tag-verb test missed a tag verb straight after the closing
    mark with no comma (`«…» dit-il`, `«…» répondit`, `«…» pensa X`) and French
    inversion; 7+ genuine fr turns were removed. #6060 extends condition 2: for fr
    and es a tag verb as the first word after the closer (comma/dash optional,
    inverted pronoun allowed) also joins the quote to a tag, so it stays speech.
    #6062 (PR review) widens it again: clitic/reflexive pronouns before
    that verb are skipped (`«…» lui dit Paul`); any fr inversion `<verb>(-t)-il/elle/
    on/ils/elles` after the closer is a tag; ru `», — <word>` is a tag; the stem list
    gains word-shaped beat-verb entries (the conventions' own stems are substring-shaped
    and NOT joined: `cont` would match `contra`, `rí` `río`, `пожа` `пожар`); and the
    look-back before the run is 4 words, not 3. Pass 3 adds es postposed-only stems
    (`EMBEDDED_QUOTE_POSTPOSED_STEMS`), tested against the first word after the closer
    and never the look-back. */
function isEmbeddedNarrationQuote(line: string, run: QuoteRun, conv: LanguageConventions): boolean {
  if (!conv.dialogueOpen) return false;
  const lang = conv.language;
  const stems = EMBEDDED_QUOTE_TAG_STEMS[lang] ?? [];

  const interior = line.slice(run.start + run.openLen, run.end - run.closeLen);
  const trimmed = interior.trim();
  const units = trimmed.split(/\s+/u).filter(Boolean).length;
  // Cheap exits first: the length and punctuation bounds need no sentence context.
  if (units > EMBEDDED_QUOTE_MAX_WORDS) return false;
  if (EMBEDDED_QUOTE_FINAL_P.test(interior)) return false;
  if (/[,，、;]\s*$/u.test(trimmed)) return false;
  if (/^\s*(--|—|–)/u.test(interior)) return false;

  // The run's sentence on each side: cut at the nearest sentence-final mark that
  // is followed by whitespace or the end (closing quotes/brackets after it skipped).
  const leftAll = line.slice(0, run.start);
  const rightAll = line.slice(run.end);
  let cut = 0;
  for (let i = leftAll.length - 1; i >= 0; i--) {
    if (!EMBEDDED_QUOTE_FINAL_P.test(leftAll[i])) continue;
    let j = i + 1;
    while (j < leftAll.length && EMBEDDED_QUOTE_AFTER_MARK.test(leftAll[j])) j++;
    if (j >= leftAll.length || /\s/u.test(leftAll[j])) { cut = j; break; }
  }
  const left = leftAll.slice(cut);
  let rcut = rightAll.length;
  for (let i = 0; i < rightAll.length; i++) {
    if (!EMBEDDED_QUOTE_FINAL_P.test(rightAll[i])) continue;
    let j = i + 1;
    while (j < rightAll.length && EMBEDDED_QUOTE_AFTER_MARK.test(rightAll[j])) j++;
    if (j >= rightAll.length || /\s/u.test(rightAll[j])) { rcut = i; break; }
  }
  const right = rightAll.slice(0, rcut);
  // A `[n]` footnote marker straight after the closer is not a word: skip it for the narration and tag tests.
  const tagRight = right.replace(/^\s*\[\d{1,3}\]/u, '');
  if (!EMBEDDED_QUOTE_LETTER.test(left) && !EMBEDDED_QUOTE_LETTER.test(tagRight)) return false;

  const ltAll = embeddedQuoteTokens(left);
  const rtAll = embeddedQuoteTokens(tagRight);
  const colonL = /[:：]\s*[-—–―]*\s*$/u.test(left);
  const connR = /^\s*[,;–—―-]/u.test(tagRight);
  const connL = /[:：,，]\s*[-—–―]*\s*$/u.test(left);
  const tagAdj =
    (connR && embeddedQuoteWordStart(embeddedQuoteFinite(lang, rtAll.slice(0, 3)), stems)) ||
    (connL && embeddedQuoteWordStart(embeddedQuoteFinite(lang, ltAll.slice(colonL ? -8 : -4)), stems)) ||
    embeddedQuoteWordStart(embeddedQuoteFinite(lang, ltAll.slice(-EMBEDDED_QUOTE_LOOKBACK)), stems);
  if (tagAdj) return false;

  /* #6062 ru author's words: «…», — улыбнулся Антон. A comma then a dash then a
     word straight after the closer is the `, —` tag construction. */
  if (lang === 'ru' && /^\s*,\s*[—–―-]\s*\p{L}/u.test(tagRight)) return false;

  /* #6028/#6060 postposed tag: the first word right after the closing mark (a
     comma or dash optional, a `[n]` footnote marker and clitic/reflexive
     pronouns skipped) is a tag verb:
     «…» dit-il, «…» lui dit Paul, «…» se demanda Paul, «…» pensa X, «…» dijo
     Pedro. fr and es only. A fr inversion (`<verb>-il/-elle/-ils/-elles/-on`,
     `-t-il`) is a tag whatever the verb (incise inversion is a tag by grammar), so
     `fait`/`font` need no stem (`fait` as a stem would also match "il fait «…»"). */
  const clitics = EMBEDDED_QUOTE_CLITICS[lang];
  if (clitics) {
    // A bracketed numeric footnote marker (`"…"[8] comenzó`) sits between the closer and the verb.
    let after = right.replace(/^[\s,;–—―-]*(?:\[\d{1,3}\][\s,;–—―-]*)?/u, '');
    for (let m = clitics.exec(after); m; m = clitics.exec(after)) after = after.slice(m[0].length);
    const first = embeddedQuoteTokens(after)[0];
    const inverted = lang === 'fr' && /^[\p{L}]+(?:-t)?-(?:il|elle|ils|elles|on)(?![\p{L}])/u.test(after);
    const postposed = EMBEDDED_QUOTE_POSTPOSED_STEMS[lang] ?? [];
    if (inverted || (first && embeddedQuoteWordStart([first], [...stems, ...postposed]))) return false;
  }

  if (colonL) {
    const dashRight = /(^|[\s.!?…,;:»”)])(--|—|–)(?=[\s\p{L}«"“¿¡])/u.test(rightAll);
    if (dashRight || units > 2) return false;
  }
  return true;
}

/* What shows a short quoted piece to be a term: `「报仇」两个大字`, `「芦洲」号`, `匾“…”`. */
const TERM_BEHIND_RE =
  /^(?:[这這那]?[一二两兩三四五六七八九十几幾数數]?[个個]?大?字|[号號](?![哭啕叫])|之(?:文|义|義)|的(?:封条|封條|告示))/u;
const TERM_AHEAD_RE = /(?:名曰|匾[额額]?|上[写寫]|[写寫][着著])$/u;
/* A `…字` can as well be said (`发出“救命”两个字`), by more verbs than a list can hold: it
   is a term only where a word of writing or reading stands right in front of it (or `匾`,
   or `字样`, the wording of a paper). */
const WRITTEN_RE =
  /(?:(?:[写寫书書刻题題贴貼印绣繡看盯]|认[得识]|認[得識])[着著了过過见見到下上]?)(?:[这這那]?[一二两兩三四五六七八九十几幾数數]*[个個]?大?)?$/u;

/* #6720 — three more signs in front of a `…字`: a pointing word, a word of thinking or
   mentioning, and what stands on a thing one writes on. `说起` is left out: it holds a
   verb of saying. `提起`, `提到` and `解释` are left out too: they are done aloud. A pointing
   word counts where it follows such a word (or `以为` and the like): after any other verb
   (`甩下那个“滚”字`) the piece may well be said. One that only opens its clause
   (`那“滚”字出了口`) may be followed by any wording, so it counts only before `用得`, a
   remark on the word itself. Voices come from a door, a wall, a cloth or a screen (and
   `布` ends `瀑布`), so none of them counts; `里` counts for paper, a letter and a cover. */
const MENTION_WORDS = '讲起|講起|想起|记起|記起|忘了|懂得|不懂';
const POINTING_WORD = '(?:[这這那](?:个|個)?|此)';
const MENTIONED_RE = new RegExp(
  `(?:(?:${MENTION_WORDS}|以为|以為|觉得|覺得|认为|認為)${POINTING_WORD}` +
    `|${MENTION_WORDS}` +
    '|(?:(?:[纸紙信]|封面)[上里裡裏]|[碑牌]上)(?:只有|仍是|有|是))$',
  'u',
);
const OPENING_POINTER_RE = new RegExp(`(?:^|[，,。！？!?；;：:\\n])\\s*${POINTING_WORD}$`, 'u');
const REMARK_ON_WORD_RE = /^用[得的]/u;
/* A sound let out in the same sentence voices the piece, whatever it points at. No 叫出: 叫
   is a verb of saying. */
const VOICED_RE = /(?:[发發]|迸|吐|[挤擠]|蹦|喝|[念唸])了?出|[脱脫]口|嚷|吼/u;

/* The end of `text` behind its last `stop` mark. A loop: `/[^…]*$/` starts again at every
   character, which is quadratic on a long clause. */
function tailAfter(text: string, stop: RegExp): string {
  let at = text.length;
  while (at > 0 && !stop.test(text[at - 1])) at--;
  return text.slice(at);
}

/** #6720 — a term quoted inside narration. It takes a positive sign of one: the narrator
    reads a term, and a spoken line taken for a term overrules a model that had it right,
    so whatever shows no sign stays speech. A `…字` known by a new sign alone is only
    `mentioned`: it stays in the narration, and still ends the tag of the line beside it, as
    the quoted piece did before. One with a written sign bounds nothing. */
function isQuotedTerm(line: string, run: QuoteRun, index: NameIndex): 'written' | 'mentioned' | false {
  const conv = index.conventions;
  const interior = line.slice(run.start + run.openLen, run.end - run.closeLen);
  if (!conv.quotedTermMaxChars || interior.length > conv.quotedTermMaxChars) return false;
  /* Only the primary marks: a nested `‘…’` keeps its own reading. */
  if (!conv.quotePairs.some(([open]) => line.startsWith(open, run.start))) return false;
  if (/[。！？!?…，,；;：:—]/u.test(interior)) return false;
  const left = line.slice(0, run.start);
  const right = line.slice(run.end);
  if (!/\p{L}$/u.test(left) || !/^[\p{L}。、]/u.test(right)) return false;
  const sign = TERM_BEHIND_RE.exec(right)?.[0];
  if (!sign && !TERM_AHEAD_RE.test(left)) return false;
  const before = tailAfter(left, /[。！？!?；;\n」』”]/u);
  const behind = /^[^。！？!?；;\n「『“]*/u.exec(right)![0];
  const counted = sign?.endsWith('字') && !/^[字][样樣]/u.test(right.slice(sign.length - 1));
  const clauseBefore = tailAfter(before, /[，,。！？!?；;：:]/u);
  const clauseBehind = /^[^，,。！？!?；;：:]*/u.exec(behind)![0];
  const pointedAt = (): boolean =>
    MENTIONED_RE.test(left) ||
    (OPENING_POINTER_RE.test(left) && REMARK_ON_WORD_RE.test(right.slice(sign!.length)));
  const mentioned = counted && pointedAt() && !VOICED_RE.test(`${before} ${behind}`);
  const written = WRITTEN_RE.test(left) || TERM_AHEAD_RE.test(left);
  if (counted && !mentioned && !written) return false;
  /* The opening mark stays in, so `却说“…”` is not read as a storyteller's opener. */
  const mark = line.slice(run.start, run.start + run.openLen);
  if (hasStem(`${before}${mark} ${behind}`, conv.speechVerbStems, index)) return false;
  /* Beside one of the new signs, a smile or a nod in another clause says nothing about
     the piece (`王明笑了，这“好人”二字用得妙`). */
  const beside = mentioned
    ? `${clauseBefore}${mark} ${clauseBehind}`
    : `${before}${mark} ${behind}`;
  if (hasStem(beside, conv.beatVerbStems, index)) return false;
  return counted && !written ? 'mentioned' : 'written';
}

/** Quote-language (en, de) + embedded-quote (ru/fr «…») narration branch:
    scan the paragraph for quoted runs → `speech` (recursively re-parsed for
    an interior dash-tag, e.g. ru «…, — сказал X. — …»); gaps → `narration`,
    reclassified `tag` when they carry a speech/beat verb stem, then anchored
    onto adjacent speech spans exactly like the dash path. */
function parseQuoteParagraph(
  line: string,
  base: number,
  index: NameIndex,
  straightSingle: boolean,
): ParagraphEvidence {
  const conv = index.conventions;
  let runs = findQuoteRuns(line, conv.quotePairs, conv.secondaryQuotePairs, index);
  if (straightSingle) {
    /* #6321 — leftmost wins: a quotation in one kind of mark keeps what it nests. */
    let cursor = 0;
    runs = [...runs, ...straightSingleRuns(line)]
      .sort((a, b) => a.start - b.start || b.end - a.end)
      .filter((r) => {
        if (r.start < cursor) return false;
        cursor = r.end;
        return true;
      });
  }
  const spans: SpanEvidence[] = [];
  let cursor = 0;
  let emitted = 0;
  /* The line as the verb and name searches read it: a mentioned term stays in its gap, but
     is no verb and names nobody. Same length, so every offset holds. */
  let read = line;
  /* The same spans with each mentioned term still cutting the narration, as a piece of
     speech that is not emitted: who speaks a line is searched here. The lines are the same
     objects in both lists. */
  const search: SpanEvidence[] = [];
  let searched = 0;
  const searchUpTo = (end: number): void => {
    if (end > searched) search.push({ kind: 'narration', start: base + searched, end: base + end });
  };
  for (const run of runs) {
    /* #6028: an embedded fragment stays inside the surrounding narration span —
       `cursor` does not advance, so the next gap starts where this one did. */
    if (isEmbeddedNarrationQuote(line, run, conv)) continue;
    const term = isQuotedTerm(line, run, index);
    const from = run.start + run.openLen;
    const to = run.end - run.closeLen;
    if (term) {
      read = read.slice(0, from) + '□'.repeat(to - from) + read.slice(to);
      if (term === 'mentioned') {
        searchUpTo(run.start);
        search.push({ kind: 'speech', start: base + from, end: base + to });
        searched = run.end;
      }
      continue;
    }
    emitted++;
    if (run.start > cursor) spans.push({ kind: 'narration', start: base + cursor, end: base + run.start });
    const inside = parseDialogueSpans(line.slice(from, to), base + from, 0, index);
    spans.push(...inside);
    searchUpTo(run.start);
    search.push(...inside);
    cursor = searched = run.end;
  }
  if (cursor < line.length) spans.push({ kind: 'narration', start: base + cursor, end: base + line.length });
  searchUpTo(line.length);

  // Only a gap ADJACENT TO A REAL QUOTE RUN may be reclassified `narration`→`tag`.
  // When no run was emitted (none found, or every one skipped as embedded),
  // `spans` holds only the whole-paragraph fallback
  // span above (plain prose with no dialogue at all) — it must never be
  // reclassified, however many verb/beat stems ("smiled", "added", …) it
  // happens to contain.
  if (emitted > 0) {
    for (const s of [...spans, ...search]) {
      if (s.kind !== 'narration') continue;
      const gap = read.slice(s.start - base, s.end - base);
      const hasSpeechVerb = hasStem(gap, conv.speechVerbStems, index);
      const hasBeatVerb = hasStem(gap, conv.beatVerbStems, index);
      if (!hasSpeechVerb && !hasBeatVerb) continue;
      s.kind = 'tag';
      // A beat-only reclassification is weak evidence: an English "Anton
      // frowned." adjacent to a quote is a plausible beat attribution, but not
      // an authoritative speech tag. A speech-verb tag stays strong.
      if (!hasSpeechVerb) (s as SpanEvidence & { weakTag?: boolean }).weakTag = true;
    }
  }
  anchorSpansFromTags(search, read, base, index);

  const kind = spans.some((s) => s.kind === 'speech') ? 'dialogue' : 'narration';
  return { start: base, end: base + line.length, kind, spans };
}
