import type { LanguageConventions } from '../types.js';

export const es: LanguageConventions = {
  language: 'es',
  /* #2289 / #2310 — the entity alternatives are RETAINED, not redundant.
     Since #2310 `stripHtml` decodes the full named set, so freshly-parsed body
     text reaches here with a real dash and the `[-–—]` branch does the work.
     But the text that reaches TTS is the stage-2 model's RETURNED sentence
     text, not a re-derivation of the parsed body, and that text is persisted
     in `manuscript-edits.json` and the analysis cache — neither refreshed by a
     re-parse. A model can also echo an entity whatever `stripHtml` did.
     Dropping these alternatives would regress dialogue ATTRIBUTION for
     already-analysed books — strictly worse than the mispronunciation #2310
     fixed. (`state.json` carries no chapter body at all, so that is not the
     reason — see the design spec's Appendix B finding 1.) Same reasoning
     covers the `DASH` constants in dialogue-structure/{parser,legibility}.ts
     and aligner.ts's 7-char atom. */
  dialogueOpen: /^\s*(?:&mdash;|&ndash;|[-–—])\s*/iu,
  quotePairs: [['«', '»'], ['“', '”']],
  // #2279 — `"…"` added for digital/converted texts that lost their curly
  // glyphs. Secondary tier (#2288 M2): only fills gaps between primary runs.
  secondaryQuotePairs: [['"', '"']],
  speechVerbStems: [
    'dijo', 'pregunt', 'respond', 'susurr', 'grit', 'murmur', 'exclam', 'contest', 'añad', 'insist',
    'coment', 'cont', 'interrump', 'observ', 'manifest', 'asegur', 'afirm', 'ment', 'advier', 'advert',
    /* #6681 — these hold a stem above later in the word, where it does not count. Past
       forms of `lamentar` and `argumentar`: the bare stems open `lamentable` and
       `argumento`. */
    'maldijo', 'predijo', 'bendijo', 'contradijo', 'repregunt', 'reafirm', 'lamentó', 'lamentaba',
    'lamentaron', 'argumentó', 'argumentaba', 'argumentaron',
    'complementó', 'desmentir', 'desmentí', 'lamenta$', 'lamentan$', 'lamentar$', 'lamentes',
    'lamentando', 'lamentándo', 'lamentase', 'lamentaría', 'argumenta$', 'argumentan$',
    'argumentar$', 'argumentando', 'lamentado$',
  ],
  beatVerbStems: [
    'asint', 'sonri', 'suspi', 'frunc', 'rí', 'encogi', 'sonrí', 'reirí', 'sonreirí',
    /* #6681 — these hold `rí` above later in the word, and are as weak a sign as it. */
    'diría', 'juraría', 'rogaría', 'negaría', 'explicaría', 'confesaría', 'aconsejaría',
    'protestaría', 'prometería', 'llamaría', 'hablaría', 'refería', 'profería', 'sugerí', 'inquirí',
  ],
  determiners: [
    'su', 'sus', 'mi', 'mis', 'tu', 'tus', 'nuestro', 'nuestra', 'nuestros', 'nuestras', 'vuestro',
    'vuestra', 'este', 'esta', 'ese', 'esa', 'aquel', 'aquella',
  ],
  nameStemmer: (t) => t,
  minStemLength: 3,
  pronouns: {
    firstPerson: /(^|[^\p{L}])yo([^\p{L}]|$)/iu,
    male: /(^|[^\p{L}])él([^\p{L}]|$)/iu,
    female: /(^|[^\p{L}])ella([^\p{L}]|$)/iu,
  },
  addresseePrepositions: ['a'],
  tagClauseConjunctions: ['y', 'pero'],
  articles: ['el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas'],
  titles: [
    'señor', 'señora', 'señorita', 'don', 'doña', 'capitán', 'coronel', 'general', 'teniente',
    'sargento', 'doctor', 'doctora', 'profesor', 'profesora', 'conde', 'condesa', 'marqués',
    'marquesa', 'duque', 'duquesa', 'rey', 'reina', 'príncipe', 'princesa', 'padre', 'madre',
    'hermano', 'hermana', 'tío', 'tía', 'fray', 'sor',
  ],
};
