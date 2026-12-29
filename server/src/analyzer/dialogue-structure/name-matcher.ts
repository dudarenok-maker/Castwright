import type { LanguageConventions } from './types.js';
import { tokenHasStem } from './stem-match.js';

export interface RosterEntry { id: string; name: string; aliases?: string[] }
export type NameIndex = {
  stems: Map<string, string>;
  /** #6680 — `alice sister` for `Alice's Sister`: whose name the owner and the owned words
      are; null where two characters are called so. #6718 — `alice old` alone, the start of
      `Alice's old nurse`, is nobody's. */
  owned: Map<string, string | null>;
  /** #6717 — the words of a character's names besides titles and articles. */
  ownWords: Map<string, Set<string>>;
  conventions: LanguageConventions;
};

/** Whitespace/hyphen tokens of a roster string, empties dropped. */
function tokensOf(s: string): string[] {
  return String(s)
    .split(/[\s-]+/u)
    .filter(Boolean);
}

/* A word that names an owner: `Alice's`, or `James'` behind a final s. */
const OWNER_RE = /(?:['’]s|(?<=s)['’])$/iu;

function ownedKey(owner: string, word: string): string {
  return `${straight(owner.toLowerCase()).replace(OWNER_RE, '')} ${word.toLowerCase()}`;
}

/** #6705 — `O’Shea` and `O'Shea` are one name. Same length, so offsets hold. */
function straight(s: string): string {
  return s.replace(/’/gu, "'");
}

/** #6680 — `Alice's` in `Alice's Sister` names the owner, not this character, and indexing
    it made `alice` ambiguous. So does `James'` in `James' Wife`. The last word always
    stays (`Fagin's`). */
function withoutOwnerWords(toks: string[]): string[] {
  return toks.filter((tok, i) => i === toks.length - 1 || !OWNER_RE.test(tok));
}

/** A cased-lowercase leading char marks a determiner/common word, not a
    proper-name part (`d'Artagnan` is one, #6705). Caseless scripts (Han/Kana) have no case
    (`toUpperCase() === toLowerCase()`), so their tokens are never gated. */
function isLowercaseWord(tok: string): boolean {
  if (/^\p{Ll}['’]\p{Lu}/u.test(tok)) return false;
  const c = tok[0] ?? '';
  return c.toLowerCase() === c && c.toUpperCase() !== c;
}

/** Index roster name+alias TOKENS by stem. Ambiguous stems (two characters
    sharing a stem) are dropped — a match must be unique to anchor. */
export function buildNameIndex(roster: RosterEntry[], conventions: LanguageConventions): NameIndex {
  const stems = new Map<string, string>();
  const ambiguous = new Set<string>();
  const owned = new Map<string, string | null>();
  const ownWords = new Map<string, Set<string>>();
  const starts: string[] = [];
  /* `l'homme` out of `L'homme au chapeau`: an elided article and a word. */
  const elided: string[] = [];
  /* Kept whatever the case or length of the owned words, and though two characters share
     them. */
  const addOwned = (toks: string[], id: string) => {
    for (let i = 0; i + 1 < toks.length; i++) {
      if (!OWNER_RE.test(toks[i])) continue;
      const words = toks.slice(i + 1).map((w) => /^\p{L}+/u.exec(w)?.[0]);
      const end = words.indexOf(undefined);
      const phrase = (end < 0 ? words : words.slice(0, end)) as string[];
      if (!phrase.length) continue;
      for (let n = 1; n < phrase.length; n++)
        starts.push(ownedKey(toks[i], phrase.slice(0, n).join(' ')));
      const key = ownedKey(toks[i], phrase.join(' '));
      const prev = owned.get(key);
      owned.set(key, prev === undefined || prev === id ? id : null);
    }
  };
  const add = (tok: string, id: string, words: number, first: boolean) => {
    if (words > 1 && conventions.articles?.includes(tok.toLowerCase())) return; // #6701
    if (words > 1 && first && conventions.determiners?.includes(tok.toLowerCase())) return; // #6720
    const stem = conventions.nameStemmer(straight(tok.toLowerCase()));
    if (stem.length < conventions.minStemLength) return;
    if (words > 1 && stem.startsWith("l'")) elided.push(stem);
    const prev = stems.get(stem);
    if (prev && prev !== id) ambiguous.add(stem);
    else stems.set(stem, id);
  };
  for (const c of roster) {
    if (c.id === 'narrator') continue;
    const name = tokensOf(c.name);
    const words = [c.name, ...(c.aliases ?? [])]
      .flatMap(tokensOf)
      .map((w) => straight(w.toLowerCase()).replace(/\.$|'s$/gu, ''))
      .filter((w) => !conventions.titles?.includes(w) && !conventions.articles?.includes(w));
    ownWords.set(c.id, new Set(words));
    addOwned(name, c.id);
    for (const tok of withoutOwnerWords(name)) add(tok, c.id, name.length, tok === name[0]); // name field: no case gate
    for (const alias of c.aliases ?? []) {
      // #1774 — a MULTI-word alias is often a relational descriptor
      // ("her mother", "the captain"), not a proper name; its lowercase tokens
      // ("her", "mother", "the") must not index as NAME stems, or a possessive/
      // common word in prose name-matches an absent character (the #1768 root
      // cause: "her" tokenized out of "her mother"). A single-word alias stays
      // unconditional so a lowercase epithet ("шеф") still anchors.
      const toks = tokensOf(alias);
      addOwned(toks, c.id);
      for (const tok of withoutOwnerWords(toks)) {
        if (toks.length === 1 || !isLowercaseWord(tok)) add(tok, c.id, toks.length, tok === toks[0]);
      }
    }
  }
  for (const s of ambiguous) stems.delete(s);
  /* The word on its own is somebody's name: that one is meant. */
  for (const s of elided) if (stems.has(s.slice(2))) stems.delete(s);
  for (const key of starts) if (!owned.has(key)) owned.set(key, null);
  return { stems, owned, ownWords, conventions };
}

/** Han/Kana script — signals CJK text with no inter-word spacing, where the
    whitespace/letter-boundary tokenizer below never splits a tag clause into
    separate words (see findRosterName's CJK branch). */
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** First unique roster match among the text's word tokens, or null. */
export function findRosterName(text: string, index: NameIndex): string | null {
  if (CJK_RE.test(text)) {
    // CJK has no inter-word spacing, so `と田中は言った` is one token under
    // the tokenizer below and never matches. Fall back to substring
    // containment against the indexed stems, preferring the longest match
    // (so "田中太郎" wins over "田中" when both are roster stems). Guard out
    // 1-char stems -- too short to anchor without false-positive risk.
    let bestId: string | null = null;
    let bestLen = 0;
    for (const [stem, id] of index.stems) {
      // `stem.length < 2` is UTF-16 code units, not codepoints: a lone
      // supplementary-plane Han char (CJK Ext-B+, U+20000+) is one glyph but
      // length 2, so it slips this guard. Accepted — obscure beyond-BMP names
      // are out of the contemporary zh/ja fiction scope (fs-59 W3).
      // `!CJK_RE.test(stem)` skips Latin/Cyrillic stems: in a mixed clause with
      // a stray Han glyph we enter this branch, and substring-matching a short
      // romanized stem here would be a cross-script false positive.
      if (stem.length < 2 || !CJK_RE.test(stem)) continue;
      if (stem.length > bestLen && text.includes(stem)) {
        bestId = id;
        bestLen = stem.length;
      }
    }
    return bestId;
  }
  for (const { tok, start } of tokenizeWithOffsets(text, index)) {
    const id = rosterIdOf(tok, index);
    if (id && !titlesSomebodyElse(tok, text, start + tok.length, id, index)) return id;
  }
  return null;
}

/** #6491 — the first CJK roster name in a clause that introduces speech, passing over
    a name that stands behind an addressee marker. First, not longest: the subject
    opens the clause (`A对B道`). A name inside a passed-over one is passed over too, and
    so is one listed with it (`对A、B道`). `addresseeFillers` may stand between marker and name (#6720). */
export function findIntroducerName(clause: string, index: NameIndex, markers: string[]): string | null {
  const fillers = index.conventions.addresseeFillers ?? [];
  const hits: Array<{ at: number; end: number; id: string }> = [];
  for (const [stem, id] of index.stems) {
    if (stem.length < 2 || !CJK_RE.test(stem)) continue; // same guards as findRosterName
    for (let at = clause.indexOf(stem); at >= 0; at = clause.indexOf(stem, at + 1)) {
      hits.push({ at, end: at + stem.length, id });
    }
  }
  hits.sort((a, b) => a.at - b.at || b.end - a.end);
  let passed = 0;
  for (const hit of hits) {
    if (hit.at < passed) continue;
    const listed = /^[、和与與及]$/u.test(clause.slice(passed, hit.at));
    let before = clause.slice(0, hit.at);
    for (let f; (f = fillers.find((x) => before.endsWith(x))); ) before = before.slice(0, -f.length);
    if (!listed && !markers.some((m) => before.endsWith(m))) return hit.id;
    passed = hit.end;
  }
  return null;
}

/** Lowercased word tokens with their start offsets in `text`. An apostrophe ends a word
    (`don't`, `s’écria`), except inside a cast name (#6705, `O'Shea`); the `s` of a
    possessive stays a word of its own. */
function tokenizeWithOffsets(text: string, index: NameIndex): Array<{ tok: string; start: number }> {
  const words: Array<{ tok: string; start: number }> = [];
  const re = /\p{L}+/gu;
  const lower = straight(text.toLowerCase());
  for (let m = re.exec(lower); m; m = re.exec(lower)) words.push({ tok: m[0], start: m.index });
  const out: typeof words = [];
  for (let i = 0; i < words.length; i++) {
    const { start } = words[i];
    let { tok } = words[i];
    let end = start + tok.length;
    let joined = tok;
    for (let j = i + 1; j < words.length && words[j].start === end + 1 && lower[end] === "'"; j++) {
      end = words[j].start + words[j].tok.length;
      joined = lower.slice(start, end);
      if (words[j].tok !== 's' && rosterIdOf(joined, index) !== null) [tok, i] = [joined, j];
    }
    out.push({ tok, start });
  }
  return out;
}

/** A token is a speech/beat verb when a convention stem is its PREFIX (stems are
    word-initial). Prefix, not substring — `essay`.startsWith('say') is false.
    Known limitation: a roster NAME sharing a verb-stem prefix (`Addison`⊃`add`,
    `Rita`⊃`rit`) counts as both a verb and a name; acceptable — such a name in a
    tag clause is rare, and the eval no-regression gate backstops it. */
function isVerbToken(tok: string, index: NameIndex): boolean {
  const { speechVerbStems, beatVerbStems } = index.conventions;
  return [...speechVerbStems, ...beatVerbStems].some((s) => tokenHasStem(tok, s));
}

/** #6681 — whether only stems of `firstNameVerbStems` make `tok` a verb. */
function isFirstNameVerb(tok: string, index: NameIndex): boolean {
  const { speechVerbStems, beatVerbStems, firstNameVerbStems } = index.conventions;
  if (!firstNameVerbStems) return false;
  return [...speechVerbStems, ...beatVerbStems]
    .filter((s) => tokenHasStem(tok, s))
    .every((s) => firstNameVerbStems.includes(s));
}

function rosterIdOf(tok: string, index: NameIndex): string | null {
  const stem = index.conventions.nameStemmer(tok);
  if (stem.length < index.conventions.minStemLength) return null;
  return index.stems.get(stem) ?? null;
}

/* What stands behind a title: a capitalised word, behind a dot where the title is an
   abbreviation (`Mrs. Hall`). */
const AFTER_TITLE_RE = /(\.?)\s+(?:(von|van|zu|of|de|du|del)\s+)?(\p{Lu}[\p{L}'’]+)/uy;

/** #6717 — whether `tok`, ending at `end`, is a title of `id` that stands here before
    another surname. A holder known by no other word may be the person meant. So may one
    where a particle follows that the holder's name lacks: `the King of Spain` is a place. */
function titlesSomebodyElse(
  tok: string,
  text: string,
  end: number,
  id: string,
  index: NameIndex,
): boolean {
  const { titles, abbreviations } = index.conventions;
  const own = index.ownWords.get(id);
  let title = tok.replace(/^l'/u, ''); // `l'abbé Pierre`
  if (!titles?.includes(title) || !own?.size) return false;
  for (;;) {
    AFTER_TITLE_RE.lastIndex = end;
    const next = AFTER_TITLE_RE.exec(text);
    if (!next) return false;
    if (next[1] && !abbreviations?.some((a) => a.toLowerCase() === title)) return false;
    if (next[2] && !own.has(next[2])) return false;
    title = straight(next[3].toLowerCase()).replace(/'s$/u, '');
    /* `Frau Steins Stimme`: the genitive of the holder's own name. */
    if (!titles.includes(title)) {
      /* German puts the person spoken to right behind the speaker (`rief der Kommissar Anna
         zu`), so there another character's name ends the title only where the clause ends
         behind it (`sagte Frau Holz.`). */
      const other = index.conventions.language === 'de' ? rosterIdOf(title, index) : null;
      const rest = text.slice(end + next[0].length);
      if (other && other !== id && !/^\s*(?:[^\s\p{L}]|$)/u.test(rest)) return false;
      return !own.has(title) && !own.has(title.replace(/s$/u, ''));
    }
    end += next[0].length;
  }
}

/* The word a name owns: behind `'s`, or behind a bare apostrophe after a final s. */
const OWNED_WORD_RE = /(?:['’]s|(?<=s)['’])\s+(\p{L}+)/uy;

const MORE_WORDS_RE = /[\s-]+(\p{L}+)/uy;

/** Where the sentences of a tag clause after its first begin. #6718 — a dot behind an
    abbreviation, an initial or a number ends none (`Dr. Weber`, `3. Mai`), nor does a
    mark that a lowercase word follows. */
function sentenceStarts(text: string, index: NameIndex): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/([.!?…]+)["“”«»)]*\s+(?!\p{Ll})/gu)) {
    if (m[1] === '.') {
      const word = /(\p{L}+|\d+)$/u.exec(text.slice(0, m.index))?.[0];
      if (word && (word.length === 1 || /^\d/u.test(word))) continue;
      if (word && index.conventions.abbreviations?.includes(word)) continue;
    }
    out.push(m.index + m[0].length);
  }
  return out;
}

/** The roster id the word at `end` of `lower` stands for, or null. #6680 — an owner stands
    for the character called by it and the word behind it (`said Alice's sister`), and for
    nobody where that word is another character's. */
function subjectIdOf(
  tok: string,
  text: string,
  lower: string,
  end: number,
  index: NameIndex,
): string | null {
  let id = rosterIdOf(tok, index);
  if (id && titlesSomebodyElse(tok, text, end, id, index)) id = null;
  OWNED_WORD_RE.lastIndex = end;
  const word = OWNED_WORD_RE.exec(lower)?.[1];
  if (!word) return id;
  /* The longest phrase behind the owner that a name holds. */
  let phrase = word;
  let called = index.owned.get(ownedKey(tok, phrase));
  MORE_WORDS_RE.lastIndex = OWNED_WORD_RE.lastIndex;
  for (let next = MORE_WORDS_RE.exec(lower); next; next = MORE_WORDS_RE.exec(lower)) {
    phrase += ` ${next[1]}`;
    const longer = index.owned.get(ownedKey(tok, phrase));
    if (longer === undefined) break;
    called = longer;
  }
  if (called !== undefined) return called;
  const other = rosterIdOf(word, index);
  return other !== null && other !== id ? null : id;
}

/** A subject pronoun (per the language's `pronouns` regexes) — used to detect
    that a name is NOT the subject: an after-verb name behind a pronoun
    (`сказал он Валери`, `sagte er zu X`, `dit-il à X`), or, where the language
    opts in, a before-verb name with a pronoun between it and the verb. The regexes want boundary context,
    so test the token wrapped in spaces. */
function isPronounToken(tok: string, index: NameIndex): boolean {
  const p = index.conventions.pronouns;
  const w = ` ${tok} `;
  return [p.firstPerson, p.male, p.female].some((re) => re != null && re.test(w));
}

const VOICE_WORD_RE = /^(?:voice|stimme)$/u;

/** #6713 — the subject of the verb, where the name nearest to it is not: that name stands in
    a phrase (`turning to Alice`), between the commas behind the subject, or is the object of
    an earlier verb (`sah Tom an und sagte`). The subject is the first name or subject pronoun
    of that sentence. Null where the nearest name stands, or nothing tells otherwise. */
function subjectBehind(
  text: string,
  toks: Array<{ tok: string; start: number }>,
  names: Array<{ id: string; start: number }>,
  nearest: { id: string; start: number },
  verbIdx: number,
  index: NameIndex,
): SubjectHit | null {
  const { phrasePrepositions, tagClauseConjunctions, articles, titles } = index.conventions;
  if (!phrasePrepositions) return null;
  const idAt = new Map(names.map((n) => [n.start, n.id]));
  const at = toks.findIndex((t) => t.start === nearest.start);
  /* Whether no punctuation parts token `i` from the next one, but for the dot of an
     abbreviation or initial: `to the Queen, Tom` and `stand auf, Tom` are no phrases. */
  const joined = (i: number) => {
    const { tok, start } = toks[i];
    const gap = text.slice(start + tok.length, toks[i + 1].start);
    if (/^[\s'’-]*$/u.test(gap)) return true;
    return (
      /^\.\s*$/u.test(gap) &&
      (tok.length === 1 || !!index.conventions.abbreviations?.some((a) => a.toLowerCase() === tok))
    );
  };
  /* Back over the rest of the name, and its title and article: `to the old Queen`. A
     preposition that is a word of that name (`Duke of Marlow`) opens nothing, nor does the
     one in `the voice of Tom`. */
  const opensPhrase = (i: number, id: string) => {
    let j = i - 1;
    while (j >= 0) {
      const { tok, start } = toks[j];
      const partOfName =
        idAt.get(start) === id || titles?.includes(tok) || index.ownWords.get(id)?.has(tok);
      if (!partOfName && !articles?.includes(tok)) break;
      if (!joined(j)) return false;
      j--;
    }
    if (j < 0 || VOICE_WORD_RE.test(toks[j - 1]?.tok ?? '')) return false;
    return joined(j) && phrasePrepositions.includes(toks[j].tok);
  };
  const sentence = sentenceStarts(text, index).filter((s) => s <= nearest.start).at(-1) ?? 0;
  const subjectAt = toks.findIndex(
    (t, i) =>
      t.start >= sentence &&
      t.start < nearest.start &&
      (idAt.has(t.start)
        ? idAt.get(t.start) !== nearest.id && !opensPhrase(i, idAt.get(t.start)!)
        : isPronounToken(t.tok, index) &&
          !(phrasePrepositions.includes(toks[i - 1]?.tok) && joined(i - 1))),
  );
  if (subjectAt < 0) return null;
  const subject = toks[subjectAt];
  const id = idAt.get(subject.start);
  const between = text.slice(subject.start + subject.tok.length, toks[verbIdx].start);
  /* `Tom, seeing Alice, said` — not `Tom, Alice said`. */
  const aside =
    /^\p{L}*,\s*[^,]*,\s*$/u.test(between) &&
    !/^\p{L}*,\s*$/u.test(text.slice(subject.start + subject.tok.length, nearest.start));
  /* `… Tom und sagte`, `… Tom an und sagte`. Not behind a comma: in `Als Anna ging, stand
     Tom auf und sagte` the name is the subject of its own clause. */
  const object =
    !/[,;:]/u.test(text.slice(subject.start, nearest.start)) &&
    /* `when in walked Tom and said`: a new clause, comma or no. */
    !toks
      .slice(subjectAt + 1, at)
      .some((t) => t.tok === 'then' || index.conventions.subordinators?.includes(t.tok)) &&
    tagClauseConjunctions?.includes(toks[verbIdx - 1]?.tok) &&
    (at === verbIdx - 2 ||
      (at === verbIdx - 3 && phrasePrepositions.includes(toks[verbIdx - 2].tok)));
  if (!aside && !object && !opensPhrase(at, nearest.id)) return null;
  /* `bei Tom war, sagt Tom`: a name or pronoun right behind the verb is the subject. `at
     Ben, who said` (`who` and `whose` need no comma): the name in the phrase is. So is it
     in `listened to Tom saying`. */
  let behind = verbIdx + 1;
  while (articles?.includes(toks[behind]?.tok) || titles?.includes(toks[behind]?.tok)) behind++;
  const relative = toks
    .slice(at + 1, verbIdx)
    .some(
      (t) =>
        index.conventions.relativePronouns?.includes(t.tok) &&
        (t.tok === 'who' || t.tok === 'whose' || /,\s*$/u.test(text.slice(0, t.start))),
    );
  const participle =
    at === verbIdx - 1 &&
    toks[verbIdx].tok.endsWith('ing') &&
    !text.slice(nearest.start, toks[verbIdx].start).includes(',');
  const after = toks[behind]?.tok;
  /* `Als er an Modei vorüberging, sagte er`: there the pronoun is the subject found. */
  const pronounBehind = id !== undefined && after !== undefined && isPronounToken(after, index);
  const nameBehind = after !== undefined && rosterIdOf(after, index) !== null;
  if (relative || participle || pronounBehind || nameBehind) return null;
  return id ? { id, tokenStart: subject.start } : { id: null, pronoun: subject.tok };
}

/** #6713, German — `Anna sah Tom an und sagte`: the one who looks speaks. Only this shape,
    the subject opening its sentence: no labelled German text shows that more of the rule
    above gains anything there. */
function lookerBehind(
  text: string,
  toks: Array<{ tok: string; start: number }>,
  names: Array<{ id: string; start: number }>,
  nearest: { id: string; start: number },
  verbIdx: number,
  index: NameIndex,
): SubjectHit | null {
  const { lookerVerbs, titles } = index.conventions;
  const at = verbIdx - 3;
  if (
    !lookerVerbs?.includes(toks[at - 1]?.tok) ||
    toks[at]?.start !== nearest.start ||
    toks[verbIdx - 2].tok !== 'an' ||
    toks[verbIdx - 1].tok !== 'und'
  )
    return null;
  const sentence = sentenceStarts(text, index).filter((s) => s <= nearest.start).at(-1) ?? 0;
  const before = toks.slice(0, at - 1).filter((t) => t.start >= sentence);
  if (before.length === 1 && isPronounToken(before[0].tok, index))
    return { id: null, pronoun: before[0].tok };
  const subject = names.find((n) => n.start >= sentence && n.start < toks[at - 1].start);
  if (!subject || subject.id === nearest.id) return null;
  const named = before.every(
    (t) =>
      names.some((n) => n.start === t.start && n.id === subject.id) ||
      titles?.includes(t.tok) ||
      index.ownWords.get(subject.id)?.has(t.tok),
  );
  return named ? { id: subject.id, tokenStart: subject.start } : null;
}

/** A subject name, or the subject pronoun that stands where a name would be taken. */
export type SubjectHit = { id: string; tokenStart: number } | { id: null; pronoun: string };

/** The subject-positioned roster name of a tag clause, or null when the only
    roster match is an addressee (after an addressee preposition or the subject
    pronoun), a bystander (after a clause conjunction), or, with
    `pronounBeforeVerbIsSubject` (English only), a name before the verb with a
    subject pronoun between the two (the pronoun is the subject, and it is what
    comes back). An owner of another character's name (`Alice's sister`) is read as
    that character, or passed over.
    Language-general: keyed on per-language markers + the shared pronouns.
    Non-CJK opt-in path. */
export function findSubjectName(text: string, index: NameIndex): SubjectHit | null {
  const toks = tokenizeWithOffsets(text, index);
  const lower = straight(text.toLowerCase());
  const nameHits = toks
    .map((t) => ({ start: t.start, id: subjectIdOf(t.tok, text, lower, t.start + t.tok.length, index) }))
    .filter((t): t is { start: number; id: string } => t.id !== null);
  if (nameHits.length === 0) return null;

  const verbIdx = toks.findIndex((t) => isVerbToken(t.tok, index));
  if (verbIdx < 0) return { id: nameHits[0].id, tokenStart: nameHits[0].start }; // no verb → legacy first-match parity
  const verbStart = toks[verbIdx].start;

  const before = nameHits.filter((n) => n.start < verbStart);
  if (before.length) {
    let nearest = before[before.length - 1]; // token order → last before the verb
    /* #6681 — such a verb stands at the end of a German clause, so the nearest name is
       often the person spoken to: the first name of that sentence is taken (the verb's
       own, or the last one before it that names anybody). */
    if (isFirstNameVerb(toks[verbIdx].tok, index)) {
      const sentence = sentenceStarts(text, index).filter((at) => at <= nearest.start).at(-1) ?? 0;
      nearest = before.find((n) => n.start >= sentence)!;
    }
    // #6679 — a subject pronoun between that name and the verb is the subject.
    if (index.conventions.pronounBeforeVerbIsSubject) {
      const pronoun = toks
        .filter((t) => t.start > nearest.start && t.start < verbStart && isPronounToken(t.tok, index))
        .at(-1);
      if (pronoun) return { id: null, pronoun: pronoun.tok };
    }
    return (
      subjectBehind(text, toks, before, nearest, verbIdx, index) ??
      lookerBehind(text, toks, before, nearest, verbIdx, index) ?? {
        id: nearest.id,
        tokenStart: nearest.start,
      }
    );
  }

  const cand = nameHits.find((n) => n.start > verbStart);
  if (!cand) return null;
  /* #6679 — `he said. Alice …`: the pronoun right before a speech verb is the subject,
     and a name behind the verb is somebody else. */
  const { pronounBeforeVerbIsSubject, speechVerbStems, subordinators } = index.conventions;
  const isSpeechVerb = (t: { tok: string }) => speechVerbStems.some((s) => tokenHasStem(t.tok, s));
  /* #6718 — `When he asked, Alice quietly said`: the pronoun closes a clause that opens with
     a subordinator, so the name behind its comma, with a speech verb later in that
     sentence, is the subject. */
  const behindSubordinateClause = () => {
    if (!subordinators?.includes(toks[verbIdx - 2]?.tok)) return false;
    const starts = sentenceStarts(text, index);
    const next = starts.find((at) => at > verbStart) ?? text.length;
    if (cand.start >= next || !text.slice(verbStart, cand.start).includes(',')) return false;
    return toks.some((t) => t.start > cand.start && t.start < next && isSpeechVerb(t));
  };
  if (
    pronounBeforeVerbIsSubject &&
    verbIdx > 0 &&
    isPronounToken(toks[verbIdx - 1].tok, index) &&
    isSpeechVerb(toks[verbIdx]) &&
    !behindSubordinateClause()
  ) {
    return { id: null, pronoun: toks[verbIdx - 1].tok };
  }
  const between = toks.filter((t) => t.start > verbStart && t.start < cand.start);
  const preps = new Set(index.conventions.addresseePrepositions ?? []);
  const conjs = new Set(index.conventions.tagClauseConjunctions ?? []);
  // addressee (preposition), bystander (conjunction), OR a subject pronoun between
  // the verb and the name (caseless-dative addressee) → the name is not the subject.
  if (between.some((t) => preps.has(t.tok) || conjs.has(t.tok) || isPronounToken(t.tok, index))) return null;
  return { id: cand.id, tokenStart: cand.start };
}
