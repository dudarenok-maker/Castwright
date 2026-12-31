/* Per-language dialogue-tag grammar (fs-41/fs-50 §4.3 localisation, #1028).
   Single source of truth for how a language tags a quote's speaker, feeding the
   tag detection in recover-tagged-lines.ts. English reproduces the historical
   makeTagRegex exactly; es/ru/fr/de add verb-before-name order + Unicode names; any
   other language has no row and stays gated (caller returns the no-op). */

import { DIALOGUE_VERBS } from './dialogue-verbs.js';
import { normaliseBookLanguage } from '../tts/language.js';

export interface TagGrammar {
  /** Localized dialogue verbs. All gendered/inflected surface forms listed
      explicitly (not stemmed): RU 'сказал' AND 'сказала'. Inclusion-biased. */
  verbs: readonly string[];
  /** Word orders the language uses, in priority. Each yields its own regex
      (NEVER a single alternation — finding A: that would move the name out of
      capture group 1). en is name-verb only; es/ru/fr/de gain a second order
      in a later task. */
  orders: readonly ('name-verb' | 'verb-name')[];
  /** Regex source (no flags) capturing one capitalized name token. */
  nameCapture: string;
  /** Flip target: 'preceding' (en, the prior sentence) or 'adjacent' (es/ru/fr/de,
      guarded neighbours — see recover-tagged-lines.ts). */
  flipStrategy: 'preceding' | 'adjacent';
  /** Sentence openers (pronouns, conjunctions, adverbs) that a tag regex captures as a name but are not one. Also excluded from roster-name resolution. */
  stopwords?: readonly string[];
  /** Capitalized honorifics to skip before the name in verb-name order (de). */
  titles?: readonly string[];
  /** Words for "to", "with", "of": the name behind one is not the speaker (#6902).
      A closed list, matched whatever the capitals. */
  addresseeWords?: readonly string[];
  /** Articles, possessives and forms of address that may stand between such a word
      and the name. Closed, so that `con voz ronca Tom` still names Tom. */
  betweenWords?: readonly string[];
  /** The addressee word that is also part of surnames (`de la Cruz`, `von Berg`). */
  nameParticle?: string;
  /** The particle fused with the article (`del`): it too can sit inside a description. */
  particleWithArticle?: string;
  /** A title or the verb right before the particle makes it part of the name. */
  particleAfterTitleOrVerb?: boolean;
  /** Words and forms of address that, behind an article and before the particle,
      describe the name (`el bueno de Diego`): the particle is then no word for "to".
      No kinship words: `la madre de Ana` is not Ana. */
  describingWords?: readonly string[];
  /** The articles that open such a description. */
  articles?: readonly string[];
  /** The particle between a first name and a surname belongs to the name where the two
      are a cast name without it (`Karl von Weber` for `Karl Weber`). */
  particleInSurname?: boolean;
  /** Forms of address that make the particle behind the next name part of that name
      (`don Ramiro de Quiroga`). */
  addressForms?: readonly string[];
}

// Curated, inclusion-biased (a missing verb silently drops a real speaker; an
// over-broad one is filtered by the roster-resolution gate). Extend by adding here.
const ES_VERBS = [
  'dijo', 'preguntó', 'respondió', 'contestó', 'añadió', 'gritó', 'murmuró',
  'susurró', 'exclamó', 'replicó', 'repitió', 'insistió', 'continuó', 'pidió',
  'ordenó', 'suspiró',
] as const;
const RU_VERBS = [
  'сказал', 'сказала', 'спросил', 'спросила', 'ответил', 'ответила',
  'отозвался', 'отозвалась', 'проговорил', 'проговорила', 'пробормотал',
  'пробормотала', 'воскликнул', 'воскликнула', 'прошептал', 'прошептала',
  'продолжил', 'продолжила', 'добавил', 'добавила', 'крикнул', 'крикнула',
] as const;
const ES_STOPWORDS = [
  'él', 'ella', 'ellos', 'ellas', 'este', 'esta', 'eso', 'que', 'quien', 'aquí', 'allí',
  // name-verb openers (finding J)
  'entonces', 'luego', 'después', 'así', 'pero', 'aunque', 'mientras', 'cuando',
  'también', 'además', 'sin', 'por', 'finalmente', 'de', 'pronto',
] as const;
const RU_STOPWORDS = [
  'он', 'она', 'оно', 'они', 'это', 'тот', 'та', 'кто', 'что', 'там', 'тут', 'так', 'вот',
  // name-verb openers (finding J)
  'тогда', 'потом', 'затем', 'однако', 'хотя', 'наконец', 'вдруг', 'теперь', 'здесь', 'как',
  // oblique cases of он/она/оно/они that can open a sentence (#4651). The н-forms (ним, ними,
  // них, него, нему, нём, нем, неё, нее, нею, ней) are deliberately omitted: Russian uses them
  // only after a preposition so they never open a tag, and this list also gates roster
  // resolution (narrator-line recovery, the minor-cast fold), where «Ней» (Marshal Ney) is a name.
  'его', 'ему', 'им', 'ими', 'их', 'её', 'ее', 'ей', 'ею',
  // -о manner adverbs observed opening a sentence before a speech verb in the «Ночной дозор»
  // manuscript (#2369 part 2). Owner decision: an exact table, not a suffix rule, erring toward
  // not suppressing a real name.
  'осторожно', 'честно', 'хорошо', 'неохотно', 'глухо',
] as const;
const FR_VERBS = [
  'dit', 'demanda', 'répondit', 'répliqua', 'ajouta', 'cria', 'murmura',
  'chuchota', 's’exclama', 'reprit', 'répéta', 'insista', 'continua', 'soupira',
  'lança', 'ordonna',
] as const;
const DE_VERBS = [
  'sagte', 'fragte', 'antwortete', 'erwiderte', 'rief', 'flüsterte', 'murmelte',
  'entgegnete', 'fuhr', 'meinte', 'erklärte', 'wiederholte', 'fügte', 'seufzte',
  'brüllte', 'stammelte',
] as const;
const FR_STOPWORDS = [
  'il', 'elle', 'ils', 'elles', 'je', 'tu', 'nous', 'vous', 'ce', 'cela', 'qui', 'que',
  'alors', 'puis', 'ensuite', 'mais', 'donc', 'quand', 'enfin', 'ici', 'là',
] as const;
const DE_STOPWORDS = [
  'er', 'sie', 'es', 'ich', 'du', 'wir', 'ihr', 'das', 'dies', 'wer', 'was',
  'dann', 'da', 'als', 'und', 'doch', 'aber', 'also', 'hier', 'dort', 'schließlich', 'plötzlich',
] as const;
/* German honorifics: capitalized, so the lowercase role-token skip in the verb-name
   regex won't skip them — list them explicitly to capture the following surname. */
const DE_TITLES = [
  'Herr', 'Frau', 'Fräulein', 'Dr', 'Doktor', 'Professor', 'Prof', 'Graf',
  'Gräfin', 'Baron', 'Baronin', 'König', 'Königin', 'Prinz', 'Prinzessin',
  'Meister', 'Hauptmann',
] as const;

const ES_ADDRESSEE_WORDS = ['a', 'al', 'para', 'hacia', 'con', 'de', 'del'] as const;
const ES_BETWEEN_WORDS = [
  'el', 'la', 'los', 'las', 'un', 'una', 'su', 'sus', 'mi', 'mis', 'tu', 'tus', 'nuestro', 'nuestra',
  'don', 'doña', 'señor', 'señora', 'señorita', 'sr', 'sra', 'srta', 'tío', 'tía', 'padre', 'madre',
  'hermano', 'hermana', 'fray', 'sor', 'doctor', 'doctora', 'capitán', 'viejo', 'vieja', 'joven',
  'pequeño', 'pequeña', 'pobre', 'buen', 'buena', 'querido', 'querida',
] as const;
const ES_DESCRIBING_WORDS = [
  'bueno', 'buena', 'pobre', 'tonto', 'tonta', 'bobo', 'boba', 'pícaro', 'pícara', 'bribón',
  'bribona', 'ingenuo', 'ingenua', 'infeliz', 'necio', 'necia',
  'idiota', 'imbécil', 'bruto', 'bruta', 'loco', 'loca', 'listo', 'lista', 'pobrecito', 'pobrecita',
  'señor', 'señora', 'señorita', 'don', 'doña', 'sr', 'sra',
  'granuja', 'marqués', 'marquesa', 'conde', 'condesa', 'duque', 'duquesa',
] as const;
const ES_ADDRESS_FORMS = ['don', 'doña', 'señor', 'señora', 'señorita', 'sr', 'sra'] as const;
// `al` and `del` carry the article; they are also words for "to" and are read as such next.
const ES_ARTICLES = ['el', 'la', 'los', 'las', 'un', 'una', 'al', 'del'] as const;
const DE_ADDRESSEE_WORDS = [
  'zu', 'zum', 'zur', 'an', 'gegen', 'mit', 'von', 'vom', 'über', 'nach',
] as const;
const DE_BETWEEN_WORDS = [
  ...DE_TITLES, 'Herrn', 'Onkel', 'Tante',
  'der', 'die', 'den', 'dem', 'einen', 'einem', 'einer', 'eine', 'meinen', 'meinem', 'meiner',
  'seinen', 'seinem', 'seiner', 'ihren', 'ihrem', 'ihrer', 'unseren', 'unserem', 'unserer',
  'alten', 'alte', 'jungen', 'junge', 'kleinen', 'kleine', 'armen', 'arme', 'guten', 'gute',
  'lieben', 'liebe',
] as const;
const DE_DESCRIBING_WORDS = ['Schelm', 'Schurke', 'Lump', 'Narr', 'Kerl'] as const;
const DE_ARTICLES = [
  'der', 'die', 'das', 'den', 'dem', 'des', 'dieser', 'diese', 'dieses', 'diesen', 'diesem',
  'ein', 'eine', 'einen', 'einem', 'einer', 'eines',
] as const;
const FR_ADDRESSEE_WORDS = ['à', 'au', 'aux'] as const;
const FR_BETWEEN_WORDS = [
  'le', 'la', 'les', 'son', 'sa', 'ses', 'mon', 'ma', 'mes', 'un', 'une', 'monsieur', 'madame',
  'mademoiselle', 'm', 'mme', 'mlle', 'père', 'mère', 'vieux', 'vieil', 'vieille', 'jeune', 'petit',
  'petite', 'pauvre', 'docteur', 'capitaine',
] as const;

// English name token — the historical makeTagRegex character class, except that a hyphen
// before a hyphen (a typed dash, `Go--Wren`) ends the name (#6493).
const EN_NAME = "[A-Z](?:[A-Za-z’']|-(?!-))+";
// Unicode name token (es/ru): a capital letter + letters/apostrophes/hyphens. A hyphen
// counts only where a letter follows, so typed dashes (`Ana--se`) end the name (#6493).
const UNI_NAME = "\\p{Lu}(?:[\\p{L}’']|-(?=\\p{L}))+";

/* CJK GATE-OFF (fs-59): zh/ja are deliberately NOT in TAG_GRAMMARS. The roster-false-positive
   guard relies on case-based nameCapture, which is structurally inapplicable to caseless CJK.
   CJK attribution is instead carried by dialogue-structure conventions
   (server/src/analyzer/dialogue-structure/lang/{zh,ja}.ts)
   + the fs-59 Wave 1 attribution-eval harness. The caller stays gated and applies no tag
   scanning for CJK languages. */
const TAG_GRAMMARS: Record<string, TagGrammar> = {
  en: { verbs: DIALOGUE_VERBS, orders: ['name-verb'], nameCapture: EN_NAME, flipStrategy: 'preceding' },
  es: { verbs: ES_VERBS, orders: ['verb-name', 'name-verb'], nameCapture: UNI_NAME, flipStrategy: 'adjacent', stopwords: ES_STOPWORDS, addresseeWords: ES_ADDRESSEE_WORDS, betweenWords: ES_BETWEEN_WORDS, nameParticle: 'de', particleWithArticle: 'del', particleInSurname: true, addressForms: ES_ADDRESS_FORMS, describingWords: ES_DESCRIBING_WORDS, articles: ES_ARTICLES },
  ru: { verbs: RU_VERBS, orders: ['verb-name', 'name-verb'], nameCapture: UNI_NAME, flipStrategy: 'adjacent', stopwords: RU_STOPWORDS },
  fr: { verbs: FR_VERBS, orders: ['verb-name', 'name-verb'], nameCapture: UNI_NAME, flipStrategy: 'adjacent', stopwords: FR_STOPWORDS, addresseeWords: FR_ADDRESSEE_WORDS, betweenWords: FR_BETWEEN_WORDS },
  de: { verbs: DE_VERBS, orders: ['verb-name', 'name-verb'], nameCapture: UNI_NAME, flipStrategy: 'adjacent', stopwords: DE_STOPWORDS, titles: [...DE_TITLES, 'Herrn'], addresseeWords: DE_ADDRESSEE_WORDS, betweenWords: DE_BETWEEN_WORDS, nameParticle: 'von', particleAfterTitleOrVerb: true, particleInSurname: true, describingWords: DE_DESCRIBING_WORDS, articles: DE_ARTICLES },
};

/** Grammar row for a book language, or null when unmapped (caller stays gated). */
export function grammarFor(language: string): TagGrammar | null {
  return TAG_GRAMMARS[normaliseBookLanguage(language)] ?? null;
}

// A dialogue "beat" the verb anchors to in verb-name order: start-of-string or a
// quote-close / em-dash / en-dash / hyphen / comma / colon. NO bare-whitespace
// alternative (else a narrative polysemous verb false-matches — spec C).
const VERB_BEAT = '(?:^|[—–\\-«»""",:]\\s*)';

/* Build ONE regex for a single order. Name is capture group 1. No flags. */
function buildOrderRegex(g: TagGrammar, order: 'name-verb' | 'verb-name'): RegExp {
  const verbs = g.verbs.join('|');
  if (order === 'name-verb') {
    if (g.nameCapture === EN_NAME) {
      // English: byte-identical to the historical makeTagRegex (ASCII \b, no u).
      return new RegExp(`\\b(${g.nameCapture})\\s+(?:${verbs})\\b`);
    }
    // Unicode languages: \b is ASCII-only and fails next to non-ASCII letters on
    // BOTH ends (e.g. trailing \b after Cyrillic "сказал") — use lookarounds (R2-8).
    return new RegExp(`(?<!\\p{L})(${g.nameCapture})\\s+(?:${verbs})(?!\\p{L})`, 'u');
  }
  // verb-name: beat + verb + the name behind it.
  return new RegExp(`${VERB_BEAT}(?:${verbs})\\s+${nameBehindVerb(g)}`, 'u');
}

/* What stands behind the verb: up to two lowercase role tokens + optional
   capitalized title (de) + the name. */
function nameBehindVerb(g: TagGrammar): string {
  const titleSkip = g.titles?.length
    ? `(?:(?:${g.titles.join('|')})\\.?\\s+)?`
    : '';
  return `(?:\\p{Ll}[\\p{L}''-]*\\s+){0,2}${titleSkip}(${g.nameCapture})`;
}

/** One regex PER order (finding A: array, not alternation). Name = group 1 each.
    No `g` flag — for the per-sentence `.exec` model (recover-tagged-lines.ts). */
export function tagRegexesFor(g: TagGrammar): RegExp[] {
  return g.orders.map((order) => buildOrderRegex(g, order));
}

/** Body-scan variants: one FRESH regex PER order, each global (+ multiline so
    VERB_BEAT's ^ matches each line start). Body-scan ONLY — never use in the
    per-sentence model (its lastIndex would leak across sentences). */
export function tagScanRegexesFor(g: TagGrammar): RegExp[] {
  return g.orders.map((order) => {
    const re = buildOrderRegex(g, order);
    // Strip BOTH g and m before re-adding so a future builder that adds either
    // can't produce a duplicate-flag SyntaxError (P-3). Preserves u when present.
    return new RegExp(re.source, re.flags.replace(/[gm]/g, '') + 'gm');
  });
}

/** A name that a tag gives to its verb. */
export interface SpeakerTag {
  name: string;
  /** Span of the tag in the scanned text. */
  start: number;
  end: number;
  /** Set where the name stands behind the person spoken to (`dijo a Vera Tomás`):
      that person's name. `name` is the speaker only if it is another character;
      otherwise it is the second word of the same name. */
  behind?: string;
  /** Set with `behind`, for name then verb, where `name` is the speaker if `behind` is nobody
      in the cast: the word for "to" stands inside a phrase (`Al llegar a Madrid Diego dijo`), or
      it opens the clause before a place and `name` starts a cast name (`A Toledo Lope dijo`). */
  overStranger?: boolean;
}

/* If the name at `index` stands behind a word for "to": `head` is the first name behind that
   word (the person spoken to; `name` itself when nothing stands between), and `inPhrase` says
   that another word stands directly before the word for "to". Otherwise null. */
function addresseeAt(
  g: TagGrammar,
  text: string,
  index: number,
  name: string,
  castNames: readonly string[],
): { head: string; inPhrase: boolean } | null {
  if (!g.addresseeWords) return null;
  const has = (list: readonly string[] | undefined, word: string) =>
    !!list?.some((w) => w.toLowerCase() === word.toLowerCase());
  const lastWord = /(?<![\p{L}’'-])(\p{L}[\p{L}’'-]*)(\.?)\s+$/u;
  const inCast = (phrase: string) =>
    castNames.some((c) => ` ${c.toLowerCase()} `.includes(` ${phrase.toLowerCase()} `));
  const from = Math.max(0, index - 120);
  let before = text.slice(from, index);
  let head = name;
  const spokenTo = (wordAt: number) => ({ head, inPhrase: /\p{L}\s+$/u.test(text.slice(0, from + wordAt)) });
  for (let m = lastWord.exec(before); m; m = lastWord.exec(before)) {
    const [, word, dot] = m;
    const between = has(g.betweenWords, word);
    if (dot && !between) return null; // a sentence ends here
    if (has(g.addresseeWords, word)) {
      const particle = word.toLowerCase();
      const rest = before.slice(0, m.index);
      const priorMatch = lastWord.exec(rest);
      // Go on in front of a description: a word for "to" may stand there.
      if (
        (particle === g.nameParticle || particle === g.particleWithArticle) &&
        priorMatch &&
        has(g.describingWords, priorMatch[1])
      ) {
        const upToArticle = rest.slice(0, priorMatch.index);
        const article = lastWord.exec(upToArticle);
        if (article && has(g.articles, article[1])) {
          // `al` is the article and the word for "to" at once, so it is read next.
          before = has(g.addresseeWords, article[1]) ? upToArticle : upToArticle.slice(0, article.index);
          continue;
        }
      }
      if (particle !== g.nameParticle) return spokenTo(m.index);
      const phrase = text
        .slice(index - (before.length - m.index), index + name.length)
        .replace(/\s+/g, ' ');
      if (inCast(phrase)) return null;
      const prior = priorMatch?.[1];
      // A first name in front of the particle: go on in front of the whole name.
      if (g.particleInSurname && priorMatch && inCast(`${priorMatch[1]} ${head}`)) {
        before = rest.slice(0, priorMatch.index);
        continue;
      }
      // `don Ramiro de Quiroga`: the particle is in the name, whatever the cast holds.
      if (priorMatch && !priorMatch[2] && /^\p{Lu}/u.test(priorMatch[1])) {
        const form = lastWord.exec(rest.slice(0, priorMatch.index));
        if (form && has(g.addressForms, form[1])) {
          before = rest.slice(0, form.index);
          continue;
        }
      }
      const inName = !!prior && (has(g.titles, prior) || has(g.verbs, prior));
      return g.particleAfterTitleOrVerb && inName ? null : spokenTo(m.index);
    }
    if (!between) {
      if (!/^\p{Lu}/u.test(word) || has(g.verbs, word)) return null;
      head = word;
    }
    before = before.slice(0, m.index);
  }
  return null;
}

/** The tags of ONE order regex in `text`, without the names of persons spoken to.
    Where an order finds such a person, the speaker may still stand behind them:
    `Zu Vera sagte Anton`, `dijo a Vera Tomás`. */
export function* speakerTags(
  g: TagGrammar,
  orderRe: RegExp,
  text: string,
  castNames: readonly string[] = [],
): Generator<SpeakerTag> {
  const all = new RegExp(orderRe.source, orderRe.flags.includes('g') ? orderRe.flags : `${orderRe.flags}g`);
  // A whole cast name or alias, or its first word.
  const startsCastName = (name: string) =>
    castNames.some((c) => `${c.toLowerCase()} `.startsWith(`${name.toLowerCase()} `));
  for (const m of text.matchAll(all)) {
    const name = m[1];
    const start = m.index;
    const end = start + m[0].length;
    const at = start + m[0].indexOf(name);
    const spoken = addresseeAt(g, text, at, name, castNames);
    if (spoken === null) {
      yield { name, start, end };
      continue;
    }
    const { head } = spoken;
    const nameThenVerb = at + name.length !== end;
    if (head !== name) {
      const overStranger = nameThenVerb && (spoken.inPhrase || startsCastName(name));
      yield { name, start, end, behind: head, overStranger };
    }
    if (!nameThenVerb) {
      // verb, then name: further capitalised words
      let spokenTo = g.betweenWords?.some((w) => w.toLowerCase() === head.toLowerCase()) ? '' : head;
      const more = new RegExp(`\\s+(${g.nameCapture})`, 'uy');
      more.lastIndex = end;
      for (let n = more.exec(text); n; n = more.exec(text)) {
        if (spokenTo) yield { name: n[1], start, end: more.lastIndex, behind: spokenTo };
        else spokenTo = n[1];
      }
    } else {
      // name, then verb: the name behind the verb
      const after = new RegExp(`\\s+${nameBehindVerb(g)}`, 'uy');
      after.lastIndex = end;
      const n = after.exec(text);
      if (n && addresseeAt(g, text, after.lastIndex - n[1].length, n[1], castNames) === null) {
        yield { name: n[1], start, end: after.lastIndex };
      }
    }
  }
}

/** "This text carries a dialogue verb on a beat" — name NOT required; used to
    disqualify a flip neighbour that is itself a tag. OR of every order's beat;
    Unicode-safe (JS \b never fires on Cyrillic). */
export function verbBeatRegexFor(g: TagGrammar): RegExp {
  const verbs = g.verbs.join('|');
  const alts: string[] = [];
  for (const order of g.orders) {
    if (order === 'name-verb') {
      // ASCII for en (byte-identical), Unicode-safe lookarounds otherwise.
      alts.push(g.nameCapture === EN_NAME ? `\\b(?:${verbs})\\b` : `(?<!\\p{L})(?:${verbs})(?!\\p{L})`);
    } else {
      alts.push(`${VERB_BEAT}(?:${verbs})(?!\\p{L})`);
    }
  }
  // `u` is required by \p{…}; harmless for the en-only ASCII alternative.
  return new RegExp(alts.join('|'), 'u');
}

const QUOTE_GLYPHS = /[«»„"""]|^\s*[—–]/u;
/** True if the sentence looks like (part of) a quote: a guillemet/curly/straight
    quote glyph, or a leading em/en-dash (ES/RU dialogue opener). */
export function isQuoteBearing(text: string): boolean {
  return QUOTE_GLYPHS.test(text);
}
