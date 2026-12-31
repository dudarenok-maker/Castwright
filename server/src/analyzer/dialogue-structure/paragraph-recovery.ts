import type { NameIndex } from './name-matcher.js';
import { findRosterName } from './name-matcher.js';
import { hasStem } from './verb-stems.js';
import { AUDIO_TAG_RUN, stripAudioTagsKeepingLines } from '../../parsers/audio-tags.js';

/* Conservative recovery for DEGRADED manuscripts — where a source
   conversion (most commonly a Calibre TXT→EPUB) collapsed many dialogue turns
   into a single <p>, so dash-dialogue no longer opens a line and the parser's
   paragraph-start detection can't see it.

   This is a BODY TRANSFORMATION on narration-open lines: it inserts a line break
   before a mid-paragraph dash ONLY when the turned-out segment carries ending
   dialogue EVIDENCE — an interior tag clause that anchors a SPEAKER. The tag
   must (a) contain a speech/beat verb AND (b) carry a roster NAME or a
   first-person pronoun (я) — the same attribution bar parseDialogueSpans uses.
   That combined gate keeps fabrication structurally impossible:

     • a genuine turn like “. — Речь, — сказал Антон.” splits      (named tag)
     • a first-person turn like “. — Возьми, — сказал я.” splits    (я tag)
     • a bare narration tail “. — Толик отличался запасливостью…” never splits
       (no tag) → stays glued, never mis-detected;
     • a beat/pronoun narration interruption, e.g. “. — Картина, — воскликнул он
       мысленно…” does NOT split — the tag is neither named nor first-person, so
       an un-attributable beat verb can never promote narration to speech;
     • an apposition dash (X — это Y) is never preceded by a sentence end, so it
       is not even a candidate.

   #6804 — Spanish and French also tag a turn in ways TAG_OPEN misses: a dash with no
   mark before it (“. —Nieve —dijo Ana.”) and, in French, no dash at all (“. — De la
   neige ! dit Anne.”). The caller passes the parser's tag clauses for these; such a
   clause is evidence under the same name-or-first-person bar, and the words in front
   of it never are.

   #6804, es and fr — where a recovered turn ends, and where no break goes. All of it is
   for lines of up to MAX_LIMITED_LINE characters:

     • the parser reads all that stands behind an unclosed tag as speech, so where the tag
       of a recovered turn ends at a sentence end (`.` or `…`, not behind a title or an
       initial) before any dash, a second break goes there: the words behind stay narration,
       and an untagged next turn gets its own line. A French tag with no dash that ends in a
       comma or `;` gets none, because speech goes on there (“— Non, dit Paul, je reste.”);
     • in French, speech resumed behind a comma or another such mark of a tag with no dash
       stops at the first sentence end behind the last such tag of the turn. An untagged next
       turn is not held to that: its line runs on as far as the next break;
     • a turn also ends behind a `»` or `”` whose opening mark it does not hold, and in front
       of a quotation that opens a sentence (`«`, `“`, or a `"` with no space or a capital behind it).
       Nothing beyond that is evidence for it;
     • a dash inside a `«…»`, `“…”` or `"…"` closed on the same line gets no break, so no turn is cut
       out of a quotation. The break behind a tag is not held to this.

   TRADEOFF, explicit: evidence requires a SPEAKER ANCHOR, so a genuine turn
   whose tag is only a bare third-person pronoun (“. — Нет, — ответил он.”) is
   NOT recovered — the ambiguity (could be narration: «он покачал головой») is
   deliberately resolved against recovery. Recovery restores COVERAGE only for
   turns it can attribute (named or first-person); everything else is left glued
   rather than fabricated.

   OFFSET GUARANTEE: this transformation is STRICTLY LENGTH-PRESERVING — it only
   replaces the single whitespace char before an evidenced dash with '\n' (1:1)
   and never removes/trims anything else. The returned body has the SAME LENGTH
   and IDENTICAL span offsets as the input, so recovery can run ON BY DEFAULT
   without disturbing the aligner/model: structure spans, the aligner, and
   downstream all stay in the original body's coordinate space. (The only
   change is whitespace type at recovered boundaries, which the aligner's
   whisper-normalization treats as equivalent.)

   The inserted break makes the turn a line-starting dash, which the existing
   parseChapterStructure / parseDashParagraph machinery then handles normally
   (interior spans, anchoring, windows). Recovery runs by default (callers can pass
   recoverMidParagraphTurns: false); the length-preserving split is what makes
   that safe, since no span offset moves. */

const DASH = String.raw`(?:&mdash;|&ndash;|[-–—])`;

/** Candidate turn start: a sentence end followed by a dash (excludes the
    apposition “X — это Y”, which follows a word, not a period). The importer's tag in
    front of the dash belongs to the turn. */
const CANDIDATE = new RegExp(String.raw`([.!?…]|\.{3})\s*${AUDIO_TAG_RUN}${DASH}\s*`, 'gu');

/** Interior tag opener: punctuation + dash + lowercase, same as parser.TAG_OPEN. */
const TAG_OPEN = new RegExp(String.raw`([,!?…]|\.{3})\s*${DASH}\s*(?=\p{Ll})`, 'gu');
/** #6593 — the same behind the Russian `?..` and `!..`. */
const RU_TAG_OPEN = new RegExp(String.raw`([,!?…]|\.{3}|[!?]\.\.)\s*${DASH}\s*(?=\p{Ll})`, 'gu');

/** #6593, #6804 — languages where a dash behind `!` `?` `…` may open the turn's own tag. */
const TAG_DASH_LANGUAGES = new Set(['ru', 'es', 'fr']);

/** #6804 — languages of the two limits on breaks (unclosed tag, `«…»`). */
const BREAK_LIMIT_LANGUAGES = new Set(['es', 'fr']);

/* #6804 — not behind an initial or a title. */
const NOT_ABBREVIATED = String.raw`(?<!(?<!\p{L})(?:\p{Lu}|Sr|Sra|Srta|Dr|Dra|Dña|Mme|Mlle|MM|St|Ste|Sta|Sto|Mgr|Fr))`;
/** #6804 — a sentence end in front of what can open a sentence. */
export const SENTENCE_END = String.raw`${NOT_ABBREVIATED}[.…](?=\s+(?:(?:--|[—–-])\s*)?[\p{Lu}¿¡])`;
/** #6804 — where French speech stops: any sentence end in front of what can open one. */
const SPEECH_STOP_RE = new RegExp(
  String.raw`${NOT_ABBREVIATED}[.!?…](?=\s+(?:(?:--|[—–-])\s*)?[\p{Lu}¿¡])`,
  'gu',
);
/** #6804 — a longer es or fr line holds so many paragraphs run together that the breaks
    below read more narration as speech than they recover, so it is read without them. */
const MAX_LIMITED_LINE = 4000;
/** #6804 — a sentence end in front of a quotation. */
const BEFORE_QUOTATION_RE = new RegExp(String.raw`${NOT_ABBREVIATED}[.!?…](?=\s+(?:[«“]|"(?=\S|\s+\p{Lu})))`, 'gu');
/** #6804 — what stands behind a `»` or `”` that ends a turn; a tag goes on in lowercase. */
const SENTENCE_OPENS_RE = /^\s+(?:(?:--|[—–-])\s*)?[\p{Lu}«“"¿¡]/u;

/** #6804 — the offsets in a turn where its tags stop. */
export interface TagEnds {
  /** Behind the first tag that stops at a sentence end with no dash in front of it. */
  unclosed: number | null;
  /** Behind the comma or other mark where a French tag with no dash hands back to speech. */
  resumed: number | null;
}

/** #6804 — what the parser reads inside an es or fr turn: its tag clauses, and where its
    tags stop. */
export interface TurnReader {
  clauses: (turn: string) => string[];
  tagEnds: (turn: string) => TagEnds;
}

/** #6804 — where a turn that starts at `start` stops being that turn: behind a `»` whose
    `«` it does not hold, or in front of a quotation that opens a sentence; else the line's
    end. The line is read once, so that a long one stays linear; call with rising starts. */
function turnEnds(line: string, pairs: [number, number][]): (start: number) => number {
  const quotations = [...line.matchAll(BEFORE_QUOTATION_RE)].map((m) => m.index + 1);
  const opener = new Map(pairs.map(([open, close]) => [close, open]));
  const closers = [...line.matchAll(/[»”]/gu)]
    .map((m) => m.index)
    .filter((at) => SENTENCE_OPENS_RE.test(line.slice(at + 1, at + 8)));
  let q = 0;
  let c = 0;
  return (start) => {
    while (q < quotations.length && quotations[q] <= start) q++;
    while (c < closers.length && closers[c] < start) c++;
    const end = quotations[q] ?? line.length;
    for (let i = c; i < closers.length && closers[i] < end; i++)
      if ((opener.get(closers[i]) ?? -1) < start) return closers[i] + 1;
    return end;
  };
}

/** The `[open, close]` offsets of each closed `«…»`, `“…”` or `"…"` on a line. A straight
    `"` opens with a space in front and none behind, and closes the other way round; where
    both sides are alike it closes the one that is open, else opens one. */
function quotationPairs(line: string): [number, number][] {
  const open: number[] = [];
  const pairs: [number, number][] = [];
  let straight: number | null = null;
  for (const m of line.matchAll(/[«»“”"]/gu)) {
    if (m[0] === '«' || m[0] === '“') open.push(m.index);
    else if (m[0] !== '"') {
      if (open.length) pairs.push([open.pop()!, m.index]);
    } else {
      const spaceBefore = /^[\s([—–-]?$/u.test(line[m.index - 1] ?? '');
      const spaceBehind = /^[\s.,;:!?…)\]—–-]?$/u.test(line[m.index + 1] ?? '');
      if (spaceBefore !== spaceBehind ? spaceBefore : straight === null) straight = m.index;
      else if (straight !== null) {
        pairs.push([straight, m.index]);
        straight = null;
      }
    }
  }
  return pairs;
}

/** Terminal punctuation that ends a clause/segment (a tag runs to the next one). */
const CLAUSE_END = /[.!?…]\s*/u;

function hasSpeechOrBeatVerb(text: string, index: NameIndex): boolean {
  const conv = index.conventions;
  return hasStem(text, [...conv.speechVerbStems, ...conv.beatVerbStems], index);
}

/* Third-person pronouns are NOT evidence (он/она appear in narration beats). */
function namesSpeaker(tagText: string, index: NameIndex): boolean {
  if (findRosterName(tagText, index)) return true;
  return index.conventions.pronouns.firstPerson?.test(tagText) ?? false;
}

/** true when `segment` (a candidate turn, starting after its leading dash) is a
    real attributed dialogue turn: it must contain a tag clause that BOTH carries
    a speech/beat verb AND anchors a speaker (a roster name or first-person я).
    A beat/pronoun narration interruption has neither → it is left as narration,
    never fabricated as speech. */
function hasTurnEvidence(segment: string, index: NameIndex): boolean {
  const conv = index.conventions;
  for (const m of segment.matchAll(conv.language === 'ru' ? RU_TAG_OPEN : TAG_OPEN)) {
    // tag text runs from just past the dash to the next clause end (or end).
    const tagStart = (m.index ?? 0) + m[0].length;
    const tail = segment.slice(tagStart);
    const end = tail.search(CLAUSE_END);
    const tagText = (end === -1 ? tail : tail.slice(0, end)).trim();
    if (!hasSpeechOrBeatVerb(tagText, index)) continue;
    // evidence must anchor a speaker: a roster name OR first-person pronoun.
    if (namesSpeaker(tagText, index)) return true;
  }
  return false;
}

/** Insert a line break before each evidenced mid-paragraph dash turn in a
    narration-open line. Returns the transformed body (paras joined by '\n').
    More breaks may follow a recovered turn (es, fr; see above).
    Pure; never mutates the input. `reader` is passed in because parser.ts imports
    this file. */
export function splitEvidencedInteriorTurns(
  body: string,
  index: NameIndex,
  reader: TurnReader = {
    clauses: () => [],
    tagEnds: () => ({ unclosed: null, resumed: null }),
  },
): string {
  const conv = index.conventions;
  if (!conv.dialogueOpen) return body; // only dash-dialogue languages
  const out: string[] = [];
  let changed = false;
  for (const line of body.split('\n')) {
    if (!line.trim()) { out.push(line); continue; }
    // skip lines that already open dialogue (nothing hidden to recover there)
    if (conv.dialogueOpen.test(line)) { out.push(line); continue; }
    /* #6804 — past MAX_LIMITED_LINE an es or fr line gets only the breaks that need no
       tag clause: no turn is added, ended or limited. */
    /* Voice tags are not counted: the stage 2 units are cut from text that holds them and the
       engine reads it without them, and both have to agree. */
    const capped =
      BREAK_LIMIT_LANGUAGES.has(conv.language) &&
      stripAudioTagsKeepingLines(line).length > MAX_LIMITED_LINE;
    const limited = BREAK_LIMIT_LANGUAGES.has(conv.language) && !capped;
    const french = limited && conv.language === 'fr';
    // collect ALL candidate turn-start dash offsets first, so each candidate is
    // evidenced only against ITS OWN turn (up to the next candidate or end),
    // never the whole remainder (a later turn's verb tag must not promote an
    // earlier narration segment).
    const candidates: { dash: number; start: number; mayBeTag: boolean }[] = [];
    for (const m of line.matchAll(CANDIDATE)) {
      const punctLen = m[1].length;
      const dashRel = m[0].slice(punctLen).search(/\S/);
      const start = (m.index ?? 0) + m[0].length;
      candidates.push({
        dash: (m.index ?? 0) + punctLen + dashRel,
        start,
        mayBeTag:
          !capped &&
          TAG_DASH_LANGUAGES.has(conv.language) &&
          /(?:[!?…]|\.\.)$/u.test(line.slice(0, (m.index ?? 0) + punctLen)) &&
          /^\p{Ll}/u.test(line.slice(start)),
      });
    }
    const quoted = limited ? quotationPairs(line) : [];
    const endOf = limited ? turnEnds(line, quoted) : () => line.length;
    const cuts: number[] = [];
    /* The dash of a next turn given its own line: it is a turn without further evidence. */
    let nextTurn = -1;
    for (let i = 0; i < candidates.length; i++) {
      const { dash, start } = candidates[i];
      if (quoted.some(([open, close]) => open < dash && dash < close)) continue;
      /* #6593 — in «— Снег! — сказал Антон» the second dash opens the tag, not a turn. */
      let next = i + 1;
      while (next < candidates.length && candidates[next].mayBeTag) next++;
      const segEnd = next < candidates.length ? candidates[next].start : line.length;
      /* The next turn's own dash is left off: it would read as this tag's closing dash. */
      const whole = line.slice(start, candidates[next]?.dash ?? line.length);
      const length = endOf(start) - start;
      const turn = whole.slice(0, length);
      const seg = line.slice(start, Math.min(segEnd, start + length));
      if (
        dash !== nextTurn &&
        !hasTurnEvidence(seg, index) &&
        !(capped ? [] : reader.clauses(turn)).some((clause) => namesSpeaker(clause.trim(), index))
      ) {
        /* The dashes skipped above read less of the same text: trying each would take
           quadratic time and find nothing. */
        while (i + 1 < next && candidates[i + 1].dash < start + length) i++;
        continue;
      }
      cuts.push(dash);
      /* Only behind a turn that does get its break: one with no space before its dash stays
         part of the narration line. */
      if (limited && /\s/u.test(line[dash - 1] ?? '')) {
        /* The next dash and the letter behind it show whether a sentence ends in front. */
        const seen = line.slice(start, Math.min(segEnd + 1, start + length));
        const ends = reader.tagEnds(seen);
        let end = ends.unclosed;
        /* French speech resumed behind a comma stops at the first sentence end behind the last
           such tag. */
        if (french && ends.resumed !== null) {
          SPEECH_STOP_RE.lastIndex = ends.resumed;
          const stop = SPEECH_STOP_RE.exec(seen);
          /* Never behind `unclosed`: that is a sentence end too, and past `resumed`. */
          if (stop) end = stop.index + 1;
        }
        /* `cuts` holds the offset a break goes in front of, here one past the space. */
        if (end !== null) {
          cuts.push(start + end + 1);
          nextTurn = start + end + 1;
        } else if (french && next < candidates.length && candidates[next].dash <= start + length) {
          /* A French next turn is read as a turn of its own, to find where it stops. */
          nextTurn = candidates[next].dash;
        }
        if (start + length < line.length) cuts.push(start + length + 1);
      }
      i = next - 1;
    }
    if (cuts.length === 0) { out.push(line); continue; }
    changed = true;
    /* LENGTH-PRESERVING split: replace the single whitespace char immediately
       before each cut with '\n' (1:1), and NOTHING else. This keeps
       the body the SAME LENGTH and every span offset UNCHANGED, so recovery can
       run by default without the aligner/model seeing shifted offsets even when
       the whole pipeline is fed the original body. A dash with no whitespace
       before it (rare) is skipped rather than risking a length change. */
    /* Cuts are UTF-16 offsets (from m.index), so index the string by UTF-16 unit,
       never a [...line] code-point array (astral chars would skew the offsets). */
    const units = line.split('');
    for (const c of cuts) {
      if (c > 0 && /\s/u.test(units[c - 1])) units[c - 1] = '\n';
    }
    out.push(units.join(''));
  }
  return changed ? out.join('\n') : body;
}