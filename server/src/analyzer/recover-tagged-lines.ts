/* Deterministic recovery of dialogue lines that stage-2 left on the narrator.

   The roster-coverage guard (plan 182) ensures a tagged speaker is in the
   roster, but stage-2 attribution still sometimes leaves their quoted lines on
   `narrator` (observed: The Drowning Bell ch16 Behnam — `"…," Behnam noted.` with the
   quote stuck on narrator even though Behnam was in the cast). Those 0-line
   speakers are then deleted by the minor-cast fold, so a found character never
   persists (#537) and never speaks (#529).

   This post-stage-2 pass closes that gap with the same conservative heuristic as
   `scripts/recover-missing-character.mjs`: for a `<Name> <speech-verb>` tag
   sentence (the narrator action beat), the IMMEDIATELY-PRECEDING sentence is the
   speaker's quote — if it's currently `narrator` and `<Name>` resolves
   unambiguously to one rostered character, flip it to that character. Where the
   tag may also follow speech or interrupt it (es, ru, fr, de), neither neighbour
   is taken across a proven paragraph break, but for a line behind a colon. It only
   ever moves a line OFF narrator onto a real, prose-named speaker, so a
   correctly-attributed book is a no-op (the quote before `"…," Wren said` is
   already `wren`, not narrator).

   `taggedSpeakerIds` exposes the same name-tag detection so `foldMinorCast` can
   keep a 0-line speaker that the prose clearly tags (backstop for speakers whose
   quote isn't narrator-adjacent and so can't be flipped). Pure — no I/O. */

import {
  grammarFor,
  tagRegexesFor,
  tagScanRegexesFor,
  verbBeatRegexFor,
  isQuoteBearing,
  speakerTags,
  type SpeakerTag,
  type TagGrammar,
} from './tag-grammar.js';
import { stripAudioTagsKeepingLines } from '../parsers/audio-tags.js';

interface Sentence {
  id: number;
  chapterId: number;
  characterId: string;
  text: string;
}
interface RosterChar {
  id: string;
  name: string;
  aliases?: string[];
}

const NARRATOR_ID = 'narrator';

/* A colon at the end of a sentence, with nothing but marks behind it. */
const LEADS_IN_RE = /:[\s"'«»“”„‘’‹›)\]*_]*$/u;

/* Pronoun / article / generic openers that look like a name before a verb but
   aren't — kept in sync with roster-coverage.ts's intent (a tag name is only
   accepted if it resolves to a rostered character, so this is a light guard). */
const STOPWORDS = new Set([
  'i', 'you', 'he', 'she', 'it', 'we', 'they', 'me', 'him', 'her', 'them',
  'who', 'that', 'this', 'the', 'a', 'an', 'and', 'but', 'so', 'then', 'there',
  'here', 'what', 'well', 'no', 'yes', 'his', 'their', 'its',
]);

/** Module STOPWORDS unioned with a grammar’s language stopwords. Returns the
    shared set unchanged when there are no extras (English path stays identical). */
function stopwordsFor(extra?: readonly string[]): Set<string> {
  return extra && extra.length ? new Set([...STOPWORDS, ...extra]) : STOPWORDS;
}

function stripPossessive(name: string): string {
  return name.replace(/['’]s$/i, '');
}

/* Build a token → characterId map for matching a bare prose name to a roster
   character. Each character contributes their full lowercased name plus every
   whitespace/dot/hyphen sub-token (len ≥ 2): "Behnam Aria" → "behnam aria",
   "behnam", "aria". A token that maps to MORE THAN ONE id is marked ambiguous
   (value null) so we never guess between two characters who share a name. */
function buildNameToId(roster: RosterChar[], stop: Set<string> = STOPWORDS): Map<string, string | null> {
  const map = new Map<string, string | null>();
  const add = (tok: string, id: string) => {
    if (!tok || stop.has(tok)) return;
    if (!map.has(tok)) map.set(tok, id);
    else if (map.get(tok) !== id) map.set(tok, null); // ambiguous
  };
  for (const c of roster) {
    if (c.id === NARRATOR_ID) continue;
    for (const raw of [c.name, ...(c.aliases ?? [])]) {
      const n = stripPossessive((raw || '').trim()).toLowerCase();
      if (!n) continue;
      add(n, c.id);
      for (const tok of n.split(/[\s.-]+/).filter((t) => t.length >= 2)) add(tok, c.id);
    }
  }
  return map;
}

/** Resolve a captured prose name to a single roster id, or null if unknown /
    ambiguous / a stopword. */
function resolveNameToId(rawName: string, nameToId: Map<string, string | null>, stop: Set<string> = STOPWORDS): string | null {
  const key = stripPossessive(rawName).toLowerCase();
  if (stop.has(key)) return null;
  return nameToId.get(key) ?? null;
}

/** The first tag of one order that can name a speaker. */
function firstSpeakerTag(
  g: TagGrammar,
  tagRe: RegExp,
  text: string,
  castNames: readonly string[],
  idOf: (name: string) => string | null,
): SpeakerTag | null {
  for (const tag of speakerTags(g, tagRe, text, castNames)) {
    if (tag.behind === undefined) return tag;
    const spokenTo = idOf(tag.behind);
    const id = idOf(tag.name);
    if (id && id !== spokenTo && (spokenTo || tag.overStranger)) return tag;
  }
  return null;
}

function castNamesOf(roster: RosterChar[]): string[] {
  return roster.flatMap((c) => [c.name, ...(c.aliases ?? [])]).filter(Boolean);
}

/** Ids of rostered characters the prose tags with a `<Name> <speech-verb>` beat
    somewhere in `sentences`. Used by the fold to keep a 0-line tagged speaker.
    §4.3 — mapped languages (en/es/ru/fr/de) are detected; unmapped languages return an
    empty set. */
export function taggedSpeakerIds(
  sentences: Sentence[],
  roster: RosterChar[],
  language: string = 'en',
): Set<string> {
  const g = grammarFor(language);
  if (!g) return new Set<string>(); // unmapped language → stay gated
  const stop = stopwordsFor(g.stopwords);
  const nameToId = buildNameToId(roster, stop);
  const tagRes = tagRegexesFor(g);
  const castNames = castNamesOf(roster);
  const idOf = (name: string) => resolveNameToId(name, nameToId, stop);
  const ids = new Set<string>();
  for (const s of sentences) {
    for (const tagRe of tagRes) {
      const tag = firstSpeakerTag(g, tagRe, s.text, castNames, idOf);
      const id = tag && idOf(tag.name);
      if (id) ids.add(id);
    }
  }
  return ids;
}

/** Flip narrator quotes that sit immediately before (or around) a `<Name> <speech-verb>`
    tag onto the resolved speaker. Returns a new sentence array (input not
    mutated), the number flipped, and a per-id breakdown.
    English uses the preceding-only strategy; es/ru/fr/de use a guarded adjacency rule.
    `isNarration` names the sentences (by index) that are proven narration: with the
    adjacency rule they are never flipped, though they open with a dash (#6841).
    `startsNewParagraph` says that the sentence at an index is proven to stand in a later
    paragraph than the one before it. The adjacency rule then does not take a line across that
    break, neither the one after a tag (#6888) nor the one before it (#6898).
    A tag that ends in a colon introduces the line in the next paragraph, which is taken, unless
    another tag behind it in the sentence does not name the same speaker. A tag in a later
    paragraph than the following line says nothing about that line. */
export function recoverTaggedNarratorLines<T extends Sentence>(
  sentences: T[],
  roster: RosterChar[],
  language: string = 'en',
  isNarration: (index: number) => boolean = () => false,
  startsNewParagraph: (index: number) => boolean = () => false,
): { sentences: T[]; flipped: number; byId: Map<string, number> } {
  const g = grammarFor(language);
  if (!g) return { sentences, flipped: 0, byId: new Map() }; // unmapped → no-op
  const stop = stopwordsFor(g.stopwords);
  const nameToId = buildNameToId(roster, stop);
  const tagRes = tagRegexesFor(g);
  const out = sentences.map((s) => ({ ...s }));
  const byId = new Map<string, number>();
  let flipped = 0;

  // helper local to recoverTaggedNarratorLines:
  const castNames = castNamesOf(roster);
  const idOf = (name: string) => resolveNameToId(name, nameToId, stop);
  const firstTagMatch = (text: string): SpeakerTag | null => {
    for (const tagRe of tagRes) {
      const tag = firstSpeakerTag(g, tagRe, text, castNames, idOf);
      if (tag) return tag;
    }
    return null;
  };

  const flipQ = (q: T, id: string) => {
    if (q.characterId !== NARRATOR_ID || q.characterId === id) return;
    q.characterId = id;
    // #1984 D18 — this is a re-assignment, not a demotion. A stale
    // priorCharacterId from an earlier site would misreport this sentence as
    // engine-demoted narrator once this pass has since flipped it off narrator.
    delete (q as unknown as { priorCharacterId?: string }).priorCharacterId;
    byId.set(id, (byId.get(id) ?? 0) + 1);
    flipped += 1;
  };

  if (g.flipStrategy === 'preceding') {
    // English — UNCHANGED behaviour: the tag is its own beat; flip the prior sentence.
    for (let i = 1; i < out.length; i++) {
      const m = firstTagMatch(out[i].text);
      if (!m) continue;
      const id = idOf(m.name);
      if (!id) continue;
      const prev = out[i - 1];
      if (prev.chapterId !== out[i].chapterId) continue;
      flipQ(prev, id);
    }
    return { sentences: out, flipped, byId };
  }

  const scanRes = tagScanRegexesFor(g);
  const tagsAnother = (text: string, id: string): boolean =>
    scanRes.some((re) =>
      [...text.matchAll(re)].some((m) => resolveNameToId(m[1], nameToId, stop) !== id),
    );

  // 'adjacent' (es/ru/fr/de) — preceding-first; following only under the interrupted
  // signature (S+1 not itself followed by its own tag in the same paragraph). Never flip S.
  const verbBeat = verbBeatRegexFor(g);
  const qualifies = (q: T | undefined, index: number, chapterId: number): boolean =>
    !!q &&
    !isNarration(index) &&
    q.chapterId === chapterId &&
    q.characterId === NARRATOR_ID &&
    isQuoteBearing(q.text) &&
    !verbBeat.test(q.text); // a neighbour that is itself a tag is never stolen

  for (let i = 0; i < out.length; i++) {
    const m = firstTagMatch(out[i].text);
    if (!m) continue;
    const id = idOf(m.name);
    if (!id) continue;
    const chapterId = out[i].chapterId;
    const prev = out[i - 1];
    const next = out[i + 1];
    if (qualifies(prev, i - 1, chapterId) && !startsNewParagraph(i)) flipQ(prev, id);
    /* The colon is the last tag's: `When Vera asked, Anton said:` introduces Anton's line. */
    const leadsIn =
      LEADS_IN_RE.test(stripAudioTagsKeepingLines(out[i].text)) &&
      !tagsAnother(out[i].text.slice(m.end), id);
    if (qualifies(next, i + 1, chapterId) && (leadsIn || !startsNewParagraph(i + 1))) {
      const after = out[i + 2];
      const afterIsTag =
        !!after &&
        after.chapterId === chapterId &&
        verbBeat.test(after.text) &&
        !startsNewParagraph(i + 2);
      if (!afterIsTag) flipQ(next, id);
    }
  }
  return { sentences: out, flipped, byId };
}
