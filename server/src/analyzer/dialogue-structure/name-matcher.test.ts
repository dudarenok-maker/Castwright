import { describe, expect, it } from 'vitest';
import { conventionsFor } from './lang/index.js';
import { en } from './lang/en.js';
import { de } from './lang/de.js';
import { es } from './lang/es.js';
import { fr } from './lang/fr.js';
import { ru as ruConventions } from './lang/ru.js';
import { buildNameIndex, findRosterName, findSubjectName } from './name-matcher.js';
import { hasStem } from './verb-stems.js';

const ru = conventionsFor('ru')!;
const roster = [
  { id: 'anton', name: 'Антон', aliases: ['я'] },
  { id: 'boris-ignatyevich', name: 'Борис Игнатьевич', aliases: ['шеф'] },
  { id: 'olga', name: 'Ольга' },
];

describe('name-matcher (ru)', () => {
  const idx = buildNameIndex(roster, ru);
  it('matches inflected case forms', () => {
    expect(findRosterName('— сказал Антону вслед', idx)).toBe('anton');
    expect(findRosterName('ответила Ольге', idx)).toBe('olga');
  });
  it('matches multi-token names and aliases by any token', () => {
    expect(findRosterName('проворчал Борис Игнатьевич', idx)).toBe('boris-ignatyevich');
    expect(findRosterName('заметил шеф', idx)).toBe('boris-ignatyevich');
  });
  it('does NOT match substrings inside unrelated words', () => {
    // "Антенна" must not hit the "Ант..." stem — token-boundary + full-stem equality only
    expect(findRosterName('антенна на крыше дрожала', idx)).toBeNull();
  });
  it('ignores stems shorter than minStemLength (the "я" alias never text-matches)', () => {
    expect(findRosterName('я не знаю', idx)).toBeNull();
  });

  it('drops a stem shared by two distinct roster ids (ambiguous match)', () => {
    const ambiguousRoster = [
      { id: 'ivan-a', name: 'Иван' },
      { id: 'ivan-b', name: 'Иван' },
    ];
    const ambIdx = buildNameIndex(ambiguousRoster, ru);
    expect(findRosterName('позвал Ивана вслед', ambIdx)).toBeNull();
  });

  it('uses tokenized full-stem equality, not whole-text substring matching', () => {
    const marsRoster = [{ id: 'mars', name: 'Марс' }];
    const marsIdx = buildNameIndex(marsRoster, ru);
    // "марсианина" contains the roster stem "марс" as a literal substring,
    // but its own stem ("марсианин") is not equal to "марс" -- a naive
    // text.includes(stem) regression would wrongly match here.
    expect(findRosterName('он смотрел на марсианина', marsIdx)).toBeNull();
    // Confirm the negative isn't "nothing ever matches": a genuine inflected
    // form of the same name still resolves correctly.
    expect(findRosterName('он позвал Марса', marsIdx)).toBe('mars');
  });
});

describe('name-matcher (ja, CJK substring containment — fs-59 W3, Task 3.5)', () => {
  const ja = conventionsFor('ja')!;
  it('matches a roster name with no inter-word spacing around it (the tokenizer-gap case)', () => {
    const idx = buildNameIndex([{ id: 'tanaka', name: '田中' }], ja);
    expect(findRosterName('と田中は言った', idx)).toBe('tanaka');
  });
  it('prefers the longest matching stem (田中太郎 over 田中)', () => {
    const idx = buildNameIndex(
      [
        { id: 'tanaka', name: '田中' },
        { id: 'tanaka-taro', name: '田中太郎' },
      ],
      ja,
    );
    expect(findRosterName('と田中太郎は言った', idx)).toBe('tanaka-taro');
  });
  it('ignores 1-char roster stems (guard against false-positive substring hits)', () => {
    const idx = buildNameIndex([{ id: 'ta', name: '田' }], ja);
    expect(findRosterName('と田中は言った', idx)).toBeNull();
  });
  it('returns null when no roster stem is contained in the clause', () => {
    const idx = buildNameIndex([{ id: 'tanaka', name: '田中' }], ja);
    expect(findRosterName('と鈴木は言った', idx)).toBeNull();
  });
});

const subjIdx = buildNameIndex(
  [
    { id: 'anton', name: 'Anton' },
    { id: 'boris', name: 'Boris' },
    { id: 'valkyrie', name: 'Valkyrie' },
    { id: 'skulduggery', name: 'Skulduggery' },
  ],
  en,
);
const subj = (t: string) => findSubjectName(t, subjIdx)?.id ?? null;

describe('findSubjectName', () => {
  it('before-verb subject', () => {
    expect(subj('Anton said')).toBe('anton');
    expect(subj('Sanguine said, shaking his head')).toBe(null); // Sanguine not in roster → no name
    expect(subj('Anton said, folding his arms')).toBe('anton');
  });
  it('inverted subject (said X)', () => {
    expect(subj('said Anton')).toBe('anton');
    expect(subj('said Anton to Boris')).toBe('anton'); // addressee Boris ignored
  });
  it('rejects addressee after a preposition → null (pronoun fallthrough)', () => {
    expect(subj('he said to Valkyrie')).toBe(null);
    expect(subj('she shouted at Valkyrie')).toBe(null);
  });
  it('rejects bystander after a conjunction → null', () => {
    expect(subj('a voice said and Valkyrie turned')).toBe(null);
  });
  it('picks the earlier subject when both subject and addressee are named', () => {
    expect(subj('Skulduggery said to Valkyrie')).toBe('skulduggery');
  });
  it('nearest-before-verb resolves a perception frame', () => {
    // "say" is the only verb; nearest name before it is Skulduggery, not Valkyrie
    expect(subj('Valkyrie heard Skulduggery say')).toBe('skulduggery');
  });
  it('does NOT treat `from` as an addressee marker', () => {
    expect(subj('came a shout from Skulduggery')).toBe('skulduggery');
  });
  it('a pronoun between the name and the verb is the subject (#6679)', () => {
    expect(subj('when Boris came near her, she said')).toBe(null);
    expect(subj('Boris waved. He said')).toBe(null);
  });
  it('a name before the verb with no pronoun between stays the subject', () => {
    expect(subj('Anton arrived before Boris said')).toBe('boris');
  });
  it('a pronoun ahead of the name does not count (#6679)', () => {
    expect(subj('he was tired, Anton said')).toBe('anton');
  });
  it('substring is not a verb match', () => {
    // "essay" must not register as the verb "say"; no verb, single name → that name
    expect(subj('Anton essay')).toBe('anton');
  });
});

describe('buildNameIndex — alias token gate (#1774)', () => {
  // A junk multi-word alias like "her mother" (a relational descriptor the
  // analyzer emits, not a proper name) tokenizes to "her"/"mother" — both
  // lowercase, both ≥ minStemLength. Before the gate they indexed as NAME
  // stems for an absent character, letting "…in her hand, she said" name-match
  // that character via findSubjectName's unguarded before-verb branch (a STRONG
  // tag-name that #1768's evidence-layer guard can't catch). Gate: an ALIAS
  // token whose first char is a cased-lowercase letter is not indexed.
  it('does NOT index lowercase alias tokens as names', () => {
    const idx = buildNameIndex([{ id: 'mrs-fenn', name: 'Mrs Fenn', aliases: ['her mother'] }], en);
    expect([...idx.stems.keys()].sort()).toEqual(['fenn', 'mrs']); // her/mother dropped
    // the strong-anchor leak is closed: "her" before a speech verb no longer names Mrs Fenn
    expect(findSubjectName('the letter still in her hand, she said', idx)).toBeNull();
  });

  it('still indexes a single-word alias, whatever its case (lowercase epithet)', () => {
    // The gate is multi-word-only: a single-word lowercase epithet ("шеф", "boss")
    // is a legitimate attribution anchor and must survive.
    const idx = buildNameIndex([{ id: 'val', name: 'Valkyrie', aliases: ['Stephanie', 'boss'] }], en);
    expect(idx.stems.has('stephanie')).toBe(true);
    expect(idx.stems.has('boss')).toBe(true);
    expect(findRosterName('said Stephanie quietly', idx)).toBe('val');
    expect(findRosterName('the boss frowned', idx)).toBe('val');
  });

  it('keeps only the capitalized token of a mixed-case multi-word alias', () => {
    const idx = buildNameIndex([{ id: 'sp', name: 'Skulduggery', aliases: ['the Captain'] }], en);
    expect(idx.stems.has('captain')).toBe(true); // proper-name part kept
    expect(idx.stems.has('the')).toBe(false); // determiner dropped
  });

  it('leaves the roster name field unconditional (a lowercase name token still indexes)', () => {
    const idx = buildNameIndex([{ id: 'ee', name: 'ee cummings' }], en);
    expect(idx.stems.has('cummings')).toBe(true);
  });

  it('does not gate caseless-script (CJK) alias tokens — fs-59 safe', () => {
    const ja = conventionsFor('ja')!;
    const idx = buildNameIndex([{ id: 'tanaka', name: '田中', aliases: ['田中太郎'] }], ja);
    expect(findRosterName('と田中太郎は言った', idx)).toBe('tanaka'); // alias survived the gate
  });
});

describe('buildNameIndex — a name that names someone by their owner (#6680)', () => {
  const alice = { id: 'alice', name: 'Alice' };
  const subjectIn = (other: { id: string; name: string; aliases?: string[] }, text: string) =>
    findSubjectName(text, buildNameIndex([alice, other], en))?.id ?? null;

  it("keeps Alice when the cast holds Alice's Sister", () => {
    expect(subjectIn({ id: 'sister', name: "Alice's Sister" }, 'said Alice')).toBe('alice');
  });
  it('keeps Alice when the other name has a curly apostrophe', () => {
    expect(subjectIn({ id: 'sister', name: 'Alice’s Sister' }, 'said Alice')).toBe('alice');
    // The stemmer leaves `’s` in place, so only the index shows that the word was left out.
    const idx = buildNameIndex([{ id: 'sister', name: 'Alice’s Sister' }], en);
    expect([...idx.stems.keys()]).toEqual(['sister']);
  });
  it("keeps Alice when the other name is wrongly title-cased (Alice'S Sister)", () => {
    expect(subjectIn({ id: 'sister', name: "Alice'S Sister" }, 'said Alice')).toBe('alice');
  });
  it('still finds the sister by her own word', () => {
    expect(subjectIn({ id: 'sister', name: "Alice's Sister" }, 'said the sister')).toBe('sister');
  });
  it('keeps Alice when the owner word is in an alias of another character', () => {
    const other = { id: 'lorina', name: 'Lorina', aliases: ["Alice's Sister"] };
    expect(subjectIn(other, 'said Alice')).toBe('alice');
  });
  it("still finds a one-word name that ends in 's", () => {
    const idx = buildNameIndex([{ id: 'fagin', name: "Fagin's" }], en);
    expect(findSubjectName('said Fagin', idx)?.id).toBe('fagin');
  });
  it.each([
    ['James', "James' Wife", 'said James'],
    ['James', 'James’ Wife', 'said James'],
    ['Jenkins', "Jenkins' Daughter", 'said Jenkins'],
  ])('keeps %s when the other name is %s', (name, other, tag) => {
    const idx = buildNameIndex(
      [
        { id: 'owner', name },
        { id: 'other', name: other },
      ],
      en,
    );
    expect(findSubjectName(tag, idx)?.id).toBe('owner');
  });
  it.each(["said James' wife", 'said James’ Wife'])('goes to the wife: %s', (tag) => {
    const idx = buildNameIndex(
      [
        { id: 'james', name: 'James' },
        { id: 'wife', name: "James' Wife" },
      ],
      en,
    );
    expect(findSubjectName(tag, idx)?.id).toBe('wife');
  });
  it('does not read the closing mark of a quoted name as a possessive', () => {
    const idx = buildNameIndex([{ id: 'james', name: 'James' }], en);
    expect(findSubjectName('said ‘James’ quietly', idx)?.id).toBe('james');
  });

  it('leaves a first name shared by two characters ambiguous', () => {
    const idx = buildNameIndex(
      [
        { id: 'brown', name: 'Alice Brown' },
        { id: 'green', name: 'Alice Green' },
      ],
      en,
    );
    expect(findSubjectName('said Alice', idx)).toBeNull();
  });
});

describe('findSubjectName — a name that owns the subject (#6680)', () => {
  const idx = buildNameIndex(
    [
      { id: 'alice', name: 'Alice' },
      { id: 'sister', name: "Alice's Sister" },
      { id: 'tom', name: 'Tom' },
    ],
    en,
  );
  const who = (t: string) => findSubjectName(t, idx)?.id ?? null;

  it.each([
    "said Alice's sister",
    'said Alice’s sister',
    "asked Alice'S Sister",
    'Alice’s sister said',
  ])('goes to the sister, not to Alice: %s', (tag) => {
    expect(who(tag)).toBe('sister');
  });
  it.each([
    ["Tom's shout startled Alice", 'tom'],
    ['came Tom’s answer', 'tom'],
    ["Alice heard Tom's whisper", 'tom'],
    ["said Tom's mother", 'tom'],
    ["said Alice's elder sister", 'alice'],
  ])('keeps the owner where the next word names nobody else: %s', (tag, id) => {
    expect(who(tag)).toBe(id);
  });
  it('keeps a name before a quoted word (`the Boss` is no possessive)', () => {
    const boss = buildNameIndex([{ id: 'boss', name: 'Boss' }], en);
    expect(findSubjectName("said the one they called 'the Boss' quietly", boss)?.id).toBe('boss');
  });
});

describe('findSubjectName — a German verb added for the start of a word (#6681)', () => {
  const idx = buildNameIndex(
    [
      { id: 'anna', name: 'Anna' },
      { id: 'tom', name: 'Tom' },
    ],
    de,
  );

  it('does not reach back into an earlier sentence for the first name', () => {
    expect(findSubjectName('Tom ging. Dann hat Anna leise gemeint', idx)?.id).toBe('anna');
  });
});

describe('findSubjectName — other languages', () => {
  const ruIdx = buildNameIndex(
    [{ id: 'anton', name: 'Антон' }, { id: 'valeri', name: 'Валери' }, { id: 'olga', name: 'Ольга' }],
    ruConventions,
  );
  const ruSubj = (t: string) => findSubjectName(t, ruIdx)?.id ?? null;
  it('ru inverted subject accepts (сказал Антон)', () => {
    expect(ruSubj('сказал Антон')).toBe('anton');
    expect(ruSubj('сказала Ольга')).toBe('olga');
  });
  it('ru caseless dative addressee rejected via pronoun-between (сказал он Валери)', () => {
    // no preposition — `он` between verb and Валери marks Валери as the dative addressee
    expect(ruSubj('сказал он Валери')).toBe(null);
  });
  it('ru «к» preposition marks an addressee (mechanism; recognized verb + к + name)', () => {
    // synthetic phrasing to isolate the preposition clause: `к` before the name → reject
    expect(ruSubj('сказал что-то к Антону')).toBe(null);
  });
  it('ru still takes a name before the verb across a pronoun (#6679, English only)', () => {
    expect(ruSubj('когда Антон подошёл, она сказала')).toBe('anton');
  });

  const deIdx = buildNameIndex([{ id: 'oduvan', name: 'Oduvan' }, { id: 'maerin', name: 'Maerin' }], de);
  it('de inverted subject with title accepts; `zu` addressee rejected', () => {
    expect(findSubjectName('sagte Meister Oduvan', deIdx)?.id).toBe('oduvan');
    expect(findSubjectName('sagte er zu Maerin', deIdx)).toBeNull();
  });
  it('de still takes a name before the verb across a pronoun (#6679, English only)', () => {
    expect(findSubjectName('als Oduvan kam, sie sagte', deIdx)?.id).toBe('oduvan');
  });

  const esIdx = buildNameIndex([{ id: 'boris', name: 'Boris' }, { id: 'ana', name: 'Ana' }], es);
  it('es `a` addressee rejected; nearer inverted subject wins', () => {
    expect(findSubjectName('dijo a Ana', esIdx)).toBeNull();
    expect(findSubjectName('dijo Boris a Ana', esIdx)?.id).toBe('boris'); // Boris nearer, Ana is addressee
  });
  it('es still takes a name before the verb across a pronoun (#6679, English only)', () => {
    expect(findSubjectName('cuando Boris llegó, ella dijo', esIdx)?.id).toBe('boris');
  });

  const frIdx = buildNameIndex([{ id: 'marie', name: 'Marie' }, { id: 'paul', name: 'Paul' }], fr);
  it('fr `à` addressee rejected; inverted subject accepted', () => {
    expect(findSubjectName('dit à Marie', frIdx)).toBeNull();          // à → addressee
    expect(findSubjectName('dit Paul', frIdx)?.id).toBe('paul');       // inverted subject
  });
  it('fr still takes a name before the verb across a pronoun (#6679, English only)', () => {
    expect(findSubjectName('quand Paul arriva, elle dit', frIdx)?.id).toBe('paul');
  });
});

describe('findSubjectName — an owned word the index cannot hold alone (#6680)', () => {
  type Other = { id: string; name: string; aliases?: string[] };
  const who = (others: Other[], text: string) =>
    findSubjectName(
      text,
      buildNameIndex([{ id: 'alice', name: 'Alice' }, { id: 'tom', name: 'Tom' }, ...others], en),
    )?.id ?? null;
  const lorina = [{ id: 'lorina', name: 'Lorina', aliases: ["Alice's sister"] }];
  const sisters = [
    { id: 'alices', name: "Alice's Sister" },
    { id: 'toms', name: 'Tom’s Sister' },
  ];
  const mothers = [
    { id: 'alicem', name: 'Alice’s Mother' },
    { id: 'tomm', name: "Tom's Mother" },
  ];

  it.each([
    ['a lowercase alias word', lorina, "said Alice's sister", 'lorina'],
    ['a lowercase alias word, curly', lorina, 'said Alice’s sister', 'lorina'],
    ['a word two characters share', sisters, "said Tom's sister", 'toms'],
    ['a word two characters share, curly', sisters, 'said Alice’s sister', 'alices'],
    ['a shared word before the verb', mothers, "Tom's mother said", 'tomm'],
    ['a shared word before the verb, curly', mothers, 'Alice’s mother said', 'alicem'],
    ['a two-letter word', [{ id: 'pa', name: "Alice's Pa" }], "said Alice's pa", 'pa'],
    ['a two-letter word, curly', [{ id: 'pa', name: 'Alice’s Pa' }], 'said Alice’s pa', 'pa'],
  ])('goes to the owned name: %s', (_case, others, text, id) => {
    expect(who(others, text)).toBe(id);
  });

  it.each(["said The Neighbours' Servant", 'said The Neighbours’ Servant'])(
    'names the character whose owner is not in the cast: %s',
    (text) => {
      const others = [
        { id: 'servant', name: "The Neighbours' Servant" },
        { id: 'other', name: "Alice's Servant" },
        { id: 'cook', name: 'The Cook' },
      ];
      expect(who(others, text)).toBe('servant');
    },
  );

  it('names nobody where two characters are called by the same owner and word', () => {
    const others = [
      { id: 'a', name: "Alice's Sister" },
      { id: 'b', name: "Alice's Sister" },
    ];
    expect(who(others, "said Alice's sister")).toBeNull();
  });
});

describe('findSubjectName — a name with its own speech verb (#6679)', () => {
  const idx = buildNameIndex(
    [{ id: 'alice', name: 'Alice' }, { id: 'tom', name: 'Tom Sawyer' }],
    en,
  );
  it.each([
    ['When he asked, Alice said', 'alice'],
    ['After he answered, Alice asked', 'alice'],
  ])('takes the name: %s', (tag, id) => {
    expect(findSubjectName(tag, idx)?.id).toBe(id);
  });
  /* #6718 — a second sentence is not the tag of the words before the first. */
  it.each([
    'She called his name. Tom answered',
    'she called his name. Tom Sawyer answered',
    'he asked. Alice said',
    'he said. Alice opened the window.',
  ])('takes the pronoun: %s', (tag) => {
    expect(findSubjectName(tag, idx)?.id).toBeNull();
  });
});

describe('a name that holds an apostrophe (#6705)', () => {
  const idx = buildNameIndex(
    [
      { id: 'oshea', name: "O'Shea" },
      { id: 'darcy', name: 'D’Arcy' },
      { id: 'porthos', name: 'Porthos', aliases: ["Baron d'Artagnan"] },
      { id: 'mary', name: 'Mary', aliases: ["O'Shea's sister"] },
    ],
    en,
  );

  it.each([
    ["said O'Shea.", 'oshea'],
    ['said O’Shea.', 'oshea'],
    ['O’Shea said', 'oshea'],
    ["said D'Arcy.", 'darcy'],
    ['said D’Arcy.', 'darcy'],
    ['said d’Artagnan.', 'porthos'],
    ["said O'Shea's sister", 'mary'],
    ['said O’Shea’s sister', 'mary'],
    ["O'Shea's sister said", 'mary'],
  ])('finds it: %s', (text, id) => {
    expect(findSubjectName(text, idx)?.id).toBe(id);
    expect(findRosterName(text.replace(/['’]s sister/u, ''), idx)).not.toBeNull();
  });

  it('passes over an owner of another character’s name', () => {
    const two = buildNameIndex(
      [
        { id: 'oshea', name: "O'Shea" },
        { id: 'wife', name: 'The Cook', aliases: ['Wife'] },
      ],
      en,
    );
    expect(findSubjectName('said O’Shea’s Wife', two)?.id).toBe('wife');
  });

  it('still finds a name behind an elided word (fr)', () => {
    const french = buildNameIndex([{ id: 'art', name: 'Artagnan' }], fr);
    expect(findSubjectName('s’écria d’Artagnan', french)?.id).toBe('art');
  });
});

describe('an article in a cast name is no name (#6701)', () => {
  const cast = (...names: string[]) => names.map((name) => ({ id: name.toLowerCase(), name }));

  it.each([
    ['en', 'The Keeper', 'the man continued'],
    ['en', 'The Keeper', 'said the baker'],
    ['en', 'Man of the House', 'said the baker'],
    ['de', 'Der Müller', 'sagte der Bäcker'],
    ['fr', 'Le Meunier', 'dit le boulanger'],
    ['es', 'El Molinero', 'dijo el panadero'],
  ])('%s, %s: %s', (lang, name, text) => {
    const idx = buildNameIndex(cast(name, 'Anna'), conventionsFor(lang)!);
    expect(findSubjectName(text, idx)).toBeNull();
  });

  it.each([
    ['en', 'The Keeper', 'said the Keeper'],
    ['de', 'Der Müller', 'sagte der Müller'],
    ['fr', 'Le Meunier', 'dit le Meunier'],
    ['es', 'El Molinero', 'dijo el Molinero'],
  ])('%s still finds %s by the rest of the name', (lang, name, text) => {
    const idx = buildNameIndex(cast(name, 'Anna'), conventionsFor(lang)!);
    expect(findSubjectName(text, idx)?.id).toBe(name.toLowerCase());
  });

  it('keeps a name that is that word and nothing else', () => {
    const idx = buildNameIndex(cast('Die'), de);
    expect(findSubjectName('sagte Die', idx)?.id).toBe('die');
  });
});

describe('a title shared with somebody else (#6717)', () => {
  const who = (lang: string, names: string[], text: string) =>
    findSubjectName(
      text,
      buildNameIndex(names.map((name) => ({ id: name, name })), conventionsFor(lang)!),
    )?.id ?? null;

  it.each([
    ['en', 'Miss Dale', 'said Miss Hall'],
    ['en', 'Captain Dale', 'said Captain Hall'],
    ['en', 'Mrs Dale', 'said Mrs. Hall'],
    ['en', 'Captain Dale', 'Captain Hall said'],
    ['de', 'Frau Stein', 'sagte Frau Holz'],
    ['de', 'Herr Stein', 'sagte Herr Holz'],
    ['de', 'Herr Stein', 'sagte Herr Doktor Holz'],
    ['fr', 'Madame Roche', 'dit Madame Pierre'],
  ])('%s, %s: nobody for "%s"', (lang, name, text) => {
    expect(who(lang, [name], text)).toBeNull();
  });
  it('es has no title rule: nothing measured or reported shows that it gains', () => {
    expect(who('es', ['Capitán Dale'], 'dijo el capitán Hall')).not.toBeNull();
  });

  it.each([
    ['en', 'Miss Dale', 'said Miss Dale'],
    ['en', 'Doctor Dale', 'said the doctor'],
    ['en', 'Captain Dale', 'said the Captain.'],
    ['en', 'Captain Dale', 'said the Captain. Hall left'],
    ['en', 'The Captain', 'said Captain Hall'],
    ['de', 'Frau Stein', 'sagte Frau Stein'],
    ['de', 'Doktor Stein', 'sagte der Doktor'],
  ])('%s, %s: still named by "%s"', (lang, name, text) => {
    expect(who(lang, [name], text)).toBe(name);
  });

  it('names the other holder of the surname where the cast has one', () => {
    expect(who('en', ['Miss Dale', 'Hall'], 'said Miss Hall')).toBe('Hall');
    expect(who('de', ['Frau Stein', 'Holz'], 'sagte Frau Holz')).toBe('Holz');
  });
});

describe('findSubjectName — a dot that ends no sentence in German (#6718)', () => {
  const idx = buildNameIndex(
    ['anna', 'tom', 'weber'].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) })),
    de,
  );
  it.each([
    'hatte Anna zu Dr. Weber gesagt',
    'hatte Anna zu J. Weber gesagt',
    'hatte Anna am 3. Mai zu Tom gesagt',
    'hatte Anna … nun ja … zu Tom gesagt',
    'Anna ging zu Tom. Dann hatte sie leise gefragt',
    'Tom kam. Anna ging zu Tom. Dann hatte sie leise gefragt',
  ])('takes Anna: %s', (tag) => {
    expect(findSubjectName(tag, idx)?.id).toBe('anna');
  });
});

describe('findSubjectName — an owned phrase of several words (#6718)', () => {
  const who = (alias: string, text: string) =>
    findSubjectName(
      text,
      buildNameIndex(
        [
          { id: 'alice', name: 'Alice' },
          { id: 'other', name: 'Mara', aliases: [alias] },
          { id: 'cook', name: 'The Cook' },
        ],
        en,
      ),
    )?.id ?? null;

  it.each([
    ["Alice's old nurse", 'said Alice’s old friend', null],
    ["Alice's mother-in-law", 'said Alice’s mother', null],
    ["Alice's old nurse", 'said Alice’s old nurse', 'other'],
    ["Alice's mother-in-law", "said Alice's mother-in-law", 'other'],
    ["Alice's old nurse", "said Alice's cook", 'cook'],
    ["Alice's old nurse", "said Alice's hat", 'alice'],
  ])('%s: %s', (alias, text, id) => {
    expect(who(alias, text)).toBe(id);
  });
});

describe('findSubjectName — a pronoun at its verb, before a name (#6718)', () => {
  const idx = buildNameIndex(
    [{ id: 'alice', name: 'Alice' }, { id: 'eliza', name: 'Elizabeth Bennet' }, { id: 'jane', name: 'Jane Bennet' }],
    en,
  );
  it.each([
    ['When he asked, Alice quietly said', 'alice'],
    ['When he asked, Alice’s sister said', 'alice'],
    ['When he asked, Elizabeth Bennet said', 'eliza'],
  ])('takes the name behind a comma: %s', (tag, id) => {
    expect(findSubjectName(tag, idx)?.id).toBe(id);
  });
  it.each([
    'he said. Alice sighed.',
    'he said. Alice nodded.',
    'he said, and Alice added nothing',
    'he said, with a nod to Alice.',
  ])('keeps the pronoun: %s', (tag) => {
    expect(findSubjectName(tag, idx)).toEqual({ id: null, pronoun: 'he' });
  });
  it('keeps the pronoun where the name has a verb of another kind', () => {
    expect(findSubjectName('When he asked, Alice nodded.', idx)?.id).toBeNull();
  });
});

describe('findSubjectName — the nearest name is not always the subject (#6713)', () => {
  const who = (lang: string, text: string) =>
    findSubjectName(
      text,
      buildNameIndex(
        ['Tom', 'Alice', 'Anna', 'Queen'].map((name) => ({ id: name.toLowerCase(), name })),
        conventionsFor(lang)!,
      ),
    )?.id ?? null;

  it.each([
    ['en', 'Tom, turning to Alice, said', 'tom'],
    ['en', 'Tom, seeing Alice, said', 'tom'],
    ['en', 'Tom looked at Alice and said', 'tom'],
    ['en', 'Tom turned to the Queen and said', 'tom'],
    ['en', 'Tom kissed Alice and said', 'tom'],
    ['de', 'Anna sah Tom an und sagte', 'anna'],
  ])('%s: takes the subject: %s', (lang, text, id) => {
    expect(who(lang, text)).toBe(id);
  });

  it.each([
    ['en', 'Tom looked up and Alice said', 'alice'],
    ['en', 'Tom waited until Alice arrived and said', 'alice'],
    ['en', 'Tom left. Turning to Alice and Anna said', 'anna'],
    ['en', 'Tom sat down, and Alice said', 'alice'],
    ['en', 'Tom looked at Alice, who said', 'alice'],
    ['de', 'Anna sah zu Tom, der sagte', 'tom'],
    /* German knows the one shape `sah X an und`; anything else keeps the nearest name. */
    ['de', 'Anna umarmte Tom und sagte', 'tom'],
    ['de', 'Anna, mit einem Blick auf Tom, sagte', 'tom'],
    ['de', 'als Anna bei Tom war, sagt Tom', 'tom'],
    ['en', 'Tom, Alice said', 'alice'],
    ['en', 'When Tom arrived, Alice, smiling, said', 'alice'],
    ['en', 'Tom left. With a look to Alice and a wave said', 'alice'],
    ['de', 'Tom kam und Anna sagte', 'anna'],
  ])('%s: keeps the nearest name: %s', (lang, text, id) => {
    expect(who(lang, text)).toBe(id);
  });

  it.each([
    ['en', 'He turned to Alice and said', 'he'],
    ['de', 'Er sah Anna an und sagte', 'er'],
  ])('%s: takes the pronoun that is the subject: %s', (lang, text, pronoun) => {
    const idx = buildNameIndex(
      ['Alice', 'Anna'].map((name) => ({ id: name.toLowerCase(), name })),
      conventionsFor(lang)!,
    );
    expect(findSubjectName(text, idx)).toEqual({ id: null, pronoun });
  });
});

describe('a function word that opens a cast name is no name (#6720)', () => {
  const who = (lang: string, name: string, text: string) =>
    findSubjectName(
      text,
      buildNameIndex([{ id: name, name }], conventionsFor(lang)!),
    )?.id ?? null;

  it.each([
    ['en', 'His Valet', 'said his wife'],
    ['en', 'Her Ladyship', 'said her brother'],
    ['de', 'Seine Frau', 'sagte seine Mutter'],
    ['fr', 'Son Valet', 'dit son frère'],
    ['es', 'Su Criado', 'dijo su hermano'],
  ])('%s, %s: nobody for "%s"', (lang, name, text) => {
    expect(who(lang, name, text)).toBeNull();
  });

  it.each([
    ['en', 'His Valet', 'said his valet'],
    ['de', 'Seine Frau', 'sagte seine Frau'],
    ['fr', 'Son Valet', 'dit son valet'],
    ['es', 'Su Criado', 'dijo su criado'],
  ])('%s, %s: still named by "%s"', (lang, name, text) => {
    expect(who(lang, name, text)).toBe(name);
  });
});

describe('"yellow" is no yell (#6720)', () => {
  const idx = buildNameIndex([{ id: 'tom', name: 'Tom' }], en);
  const speaks = (word: string) => hasStem(`Tom ${word}`, en.speechVerbStems, idx);
  it.each(['yell', 'yells', 'yelled', 'yelling'])('still reads "%s"', (verb) => {
    expect(speaks(verb)).toBe(true);
  });
  it.each(['yellow', 'yellowed'])('does not read "%s"', (word) => {
    expect(speaks(word)).toBe(false);
  });
});
