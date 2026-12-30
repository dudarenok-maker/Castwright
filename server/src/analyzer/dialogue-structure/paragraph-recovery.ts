import type { NameIndex } from './name-matcher.js';
import { findRosterName } from './name-matcher.js';
import { hasStem } from './verb-stems.js';
import { AUDIO_TAG_RUN } from '../../parsers/audio-tags.js';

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

   #6804, es and fr — two limits on the breaks:

     • the parser reads all that stands behind an unclosed tag as speech, so where the tag
       of a recovered turn ends at a sentence end (`.` or `…`) and no dash follows, a
       second break goes there and the words behind stay narration. A tag that ends in a
       comma or `;` gets none, because French speech goes on there (“— Non, dit Paul, je
       reste.”);
     • a dash between a `«` and its `»` on the same line gets no break, so no turn is cut
       out of a quotation. The second break above is not held to this.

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

/** A text that opens with a dash, behind any importer tags. */
const OPENS_WITH_DASH = new RegExp(String.raw`^\s*${AUDIO_TAG_RUN}${DASH}`, 'u');

/** A tag clause the parser finds inside a turn. `unclosedEnd` is the offset in the turn
    behind a tag that no dash closes and a sentence end stops, else null. */
export interface InlineTagClause {
  text: string;
  unclosedEnd: number | null;
}

/** The `[open, close]` offsets of each closed `«…»` on a line. */
function guillemetPairs(line: string): [number, number][] {
  const open: number[] = [];
  const pairs: [number, number][] = [];
  for (const m of line.matchAll(/[«»]/gu)) {
    if (m[0] === '«') open.push(m.index);
    else if (open.length) pairs.push([open.pop()!, m.index]);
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
    A second break may follow a recovered turn's unclosed tag (es, fr; see above).
    Pure; never mutates the input. `inlineTagClauses` returns the tag clauses of a turn
    that the parser finds inside a line; it is passed in because parser.ts imports
    this file. */
export function splitEvidencedInteriorTurns(
  body: string,
  index: NameIndex,
  inlineTagClauses: (turn: string) => InlineTagClause[] = () => [],
): string {
  const conv = index.conventions;
  if (!conv.dialogueOpen) return body; // only dash-dialogue languages
  const out: string[] = [];
  let changed = false;
  for (const line of body.split('\n')) {
    if (!line.trim()) { out.push(line); continue; }
    // skip lines that already open dialogue (nothing hidden to recover there)
    if (conv.dialogueOpen.test(line)) { out.push(line); continue; }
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
          TAG_DASH_LANGUAGES.has(conv.language) &&
          /(?:[!?…]|\.\.)$/u.test(line.slice(0, (m.index ?? 0) + punctLen)) &&
          /^\p{Ll}/u.test(line.slice(start)),
      });
    }
    const limited = BREAK_LIMIT_LANGUAGES.has(conv.language);
    const quoted = limited ? guillemetPairs(line) : [];
    const cuts: number[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const { dash, start } = candidates[i];
      if (quoted.some(([open, close]) => open < dash && dash < close)) continue;
      /* #6593 — in «— Снег! — сказал Антон» the second dash opens the tag, not a turn. */
      let next = i + 1;
      while (next < candidates.length && candidates[next].mayBeTag) next++;
      const segEnd = next < candidates.length ? candidates[next].start : line.length;
      const seg = line.slice(candidates[i].start, segEnd);
      /* The next turn's own dash is left off: it would read as this tag's closing dash. */
      const turn = line.slice(start, candidates[next]?.dash ?? line.length);
      const clauses = inlineTagClauses(turn);
      if (
        !hasTurnEvidence(seg, index) &&
        !clauses.some((clause) => namesSpeaker(clause.text.trim(), index))
      )
        continue;
      cuts.push(dash);
      const tagEnd = limited ? clauses.find((c) => c.unclosedEnd !== null)?.unclosedEnd : null;
      /* Only behind a turn that does get its break: one with no space before its dash stays
         part of the narration line. */
      if (tagEnd != null && /\s/u.test(line[dash - 1] ?? '')) {
        const behind = line.slice(start + tagEnd);
        /* `cuts` holds the offset a break goes in front of, here one past the space. */
        if (behind.trim() && !OPENS_WITH_DASH.test(behind)) cuts.push(start + tagEnd + 1);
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