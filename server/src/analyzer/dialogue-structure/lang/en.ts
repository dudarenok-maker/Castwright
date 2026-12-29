import type { LanguageConventions } from '../types.js';

export const en: LanguageConventions = {
  language: 'en',
  dialogueOpen: null, // English opens with quotes, not paragraph dashes
  quotePairs: [
    ['“', '”'],
    ['"', '"'],
    ['‘', '’'],
  ],
  // #2279 — `«…»` added for translated works typeset with guillemets. NOT the
  // straight-single `'…'` pair: `'` is English's apostrophe, so a same-glyph
  // pair would open a quote run on `don't` / `she'd` / `the dogs'`. A chapter that
  // clearly prints its speech in that pair is read by `straight-single.ts` (#6321). Secondary
  // tier (#2288 M2): only fills gaps between primary runs.
  secondaryQuotePairs: [['«', '»']],
  speechVerbStems: [
    'said', 'say', 'ask', 'repli', 'whisper', 'shout', 'mutter', 'murmur', 'call', 'answer',
    'snap', 'sigh', 'groan', 'growl', 'hiss', 'yell$', 'yells$', 'yelled$', 'yelling$', 'cried', 'cry', 'added', 'add', 'agree',
    'insist', 'demand', 'wonder', 'continu', 'interrupt', 'observ', 'remark', 'promis', 'warn',
    /* #6681 — these hold a stem above later in the word, where it does not count. */
    'recall', 'disagreed', 'disagrees', 'forewarn', 'gainsaid', 'gainsay', 'decried',
  ],
  beatVerbStems: ['nod', 'smil', 'shrug', 'frown', 'laugh', 'grin'],
  determiners: [
    'his', 'her', 'my', 'their', 'your', 'our', 'its', 'this', 'that', 'these', 'those',
  ],
  nameStemmer: (t) => t.replace(/'s$/u, '').replace(/'$/u, ''),
  minStemLength: 3,
  pronouns: {
    firstPerson: /(^|[^a-z])i([^a-z]|$)/iu,
    male: /(^|[^a-z])he([^a-z]|$)/iu,
    female: /(^|[^a-z])she([^a-z]|$)/iu,
  },
  addresseePrepositions: ['to', 'at', 'toward', 'towards', 'for'],
  relativePronouns: ['who', 'which', 'whose'],
  phrasePrepositions: ['to', 'at', 'toward', 'towards', 'with', 'of', 'upon'],
  tagClauseConjunctions: ['and', 'but'],
  pronounBeforeVerbIsSubject: true,
  subordinators: [
    'when', 'after', 'as', 'before', 'while', 'once', 'until', 'because', 'though', 'although',
    'if', 'since',
  ],
  articles: ['the', 'a', 'an'],
  titles: [
    'miss', 'mrs', 'mister', 'master', 'sir', 'lady', 'lord', 'captain', 'colonel', 'major',
    'general', 'lieutenant', 'sergeant', 'corporal', 'admiral', 'commander', 'doctor',
    'professor', 'reverend', 'pastor', 'bishop', 'deacon', 'father', 'mother', 'brother',
    'sister', 'uncle', 'aunt', 'king', 'queen', 'prince', 'princess', 'count', 'countess',
    'baron', 'duke', 'duchess', 'madame', 'monsieur', 'inspector', 'constable', 'detective',
    'officer', 'judge', 'mayor', 'governor', 'senator', 'president', 'nurse',
  ],
  abbreviations: [
    'Mr', 'Mrs', 'Ms', 'Dr', 'St', 'Prof', 'Sr', 'Jr', 'Capt', 'Lt', 'Col', 'Gen', 'Rev',
  ],
};
