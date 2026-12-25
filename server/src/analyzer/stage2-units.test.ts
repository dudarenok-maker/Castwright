import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { extractInlineEmotion } from '../handoff/emotion-from-tags.js';
import {
  stage1Schema,
  stage2Schema,
  stage2UnitsSchema,
  type Stage1Output,
  type Stage2UnitsOutput,
} from '../handoff/schemas.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { parseText } from '../parsers/text.js';
import { SENTENCE_SPLIT_RE } from './sentence-split-re.js';
import { cutTags, WORD_TOKEN_RE } from './stage2-compact.js';
import { words } from './stage2-coverage.js';
import {
  buildStage2Units,
  classifyEchoes,
  countRosterMentions,
  echoStrayLimit,
  EV_RUN_LENGTH,
  findShiftRuns,
  mapFullSpeakersOntoUnits,
  normaliseEcho,
  normaliseSpeakerId,
  orderRosterByMentions,
  orderUnitEntries,
  rehydrateUnitsStage2,
  SH_RUN_LENGTH,
  splitUnitSentences,
  UNIT_LANGUAGES,
  type Stage2Unit,
  renderUnitLines,
} from './stage2-units.js';
import { conventionsFor } from './dialogue-structure/lang/index.js';

const pieces = (text: string, lang = 'en'): string[] =>
  splitUnitSentences(text, lang).map((r) => text.slice(r.start, r.end));

describe('SENTENCE_SPLIT_RE', () => {
  it('carries no g flag, so sharing it keeps no lastIndex state', () => {
    expect(SENTENCE_SPLIT_RE.flags).not.toContain('g');
  });
});

describe('splitUnitSentences', () => {
  it('splits after each sentence-ending mark', () => {
    expect(pieces('He ran. She hid! Did he? Yes.')).toEqual([
      'He ran.',
      'She hid!',
      'Did he?',
      'Yes.',
    ]);
  });

  it('keeps an abbreviation and an initial inside their sentence', () => {
    expect(pieces('Mr. Fedgewick met Seamus T. Steepe. They left.')).toEqual([
      'Mr. Fedgewick met Seamus T. Steepe.',
      'They left.',
    ]);
  });

  it('does not split after Dr. or Rev.', () => {
    expect(pieces('Dr. No. Then Rev. Green spoke.')).toEqual(['Dr. No.', 'Then Rev. Green spoke.']);
  });

  it('does not split after any abbreviation seeded for English', () => {
    const seeded = [
      'Mr',
      'Mrs',
      'Ms',
      'Dr',
      'St',
      'Prof',
      'Sr',
      'Jr',
      'Capt',
      'Lt',
      'Col',
      'Gen',
      'Rev',
    ];
    expect(conventionsFor('en')?.abbreviations).toEqual(expect.arrayContaining(seeded));
    for (const word of seeded) {
      expect(pieces(`Ask ${word}. Hale today.`)).toEqual([`Ask ${word}. Hale today.`]);
    }
  });

  it('keeps a single initial, but splits after a longer capitalised word', () => {
    expect(pieces('J. Hale came. We saw NASA. It left.')).toEqual([
      'J. Hale came.',
      'We saw NASA.',
      'It left.',
    ]);
  });

  it('still splits when a closing mark follows the period', () => {
    expect(pieces('"Ask for the Col." He left.')).toEqual(['"Ask for the Col."', 'He left.']);
  });

  it('does not split after an ellipsis character', () => {
    expect(pieces('Wait… what? No.')).toEqual(['Wait… what?', 'No.']);
  });

  it('returns whitespace-trimmed offsets into the text', () => {
    expect(splitUnitSentences('  One.\n  Two.  ', 'en')).toEqual([
      { start: 2, end: 6 },
      { start: 9, end: 13 },
    ]);
    expect(splitUnitSentences('   ', 'en')).toEqual([]);
  });

  it('splits zh and ja after each full-width terminator, with no space needed', () => {
    expect(pieces('他走了。她留下！谁？好…完', 'zh')).toEqual([
      '他走了。',
      '她留下！',
      '谁？',
      '好…',
      '完',
    ]);
    expect(pieces('彼は去った。彼女は残った。', 'ja-JP')).toEqual(['彼は去った。', '彼女は残った。']);
  });

  it('keeps a doubled ellipsis in one piece', () => {
    expect(pieces('我……不知道。', 'zh')).toEqual(['我……', '不知道。']);
    expect(pieces('そう……。行こう。', 'ja')).toEqual(['そう……。', '行こう。']);
  });

  it('keeps a closing quote or bracket with the sentence it ends', () => {
    expect(pieces('「走。」他说。', 'zh')).toEqual(['「走。」', '他说。']);
    expect(pieces('“走！”他说。', 'zh')).toEqual(['“走！”', '他说。']);
    expect(pieces('他走了（真的。）她没走。', 'zh')).toEqual(['他走了（真的。）', '她没走。']);
    expect(pieces('"走。"他说。"好。"', 'zh')).toEqual(['"走。"', '他说。', '"好。"']);
  });

  it('keeps every closer of nested brackets with the sentence', () => {
    expect(pieces('『彼は「行く（今。）」』と言った。', 'ja')).toEqual([
      '『彼は「行く（今。）」』',
      'と言った。',
    ]);
  });

  it('leaves the next opening quote or bracket with the next sentence', () => {
    expect(pieces('好。「走。」', 'zh')).toEqual(['好。', '「走。」']);
    expect(pieces('好。“走。”', 'zh')).toEqual(['好。', '“走。”']);
  });
});

describe('UNIT_LANGUAGES', () => {
  it('contains neither zh nor ja', () => {
    expect(UNIT_LANGUAGES).toEqual({ local: ['en'], gemini: ['en'], openai: ['en'] });
    for (const languages of Object.values(UNIT_LANGUAGES)) {
      expect(languages).not.toContain('zh');
      expect(languages).not.toContain('ja');
    }
  });
});

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
const coalfallBody = parseText(read('../__fixtures__/the-coalfall-commission.md'), {
  format: 'markdown',
  extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
}).chapters.find((c) => c.title.startsWith('Chapter One'))!.body;
const roster: Stage1Output['characters'] = stage1Schema.shape.characters.parse(
  JSON.parse(read('./__fixtures__/stage2-units/coalfall-ch1.roster.json')),
);

const unitsOf = (body: string, lang = 'en') =>
  buildStage2Units(body, roster, conventionsFor(lang)!).map((u) => ({
    ...u,
    text: body.slice(u.start, u.end),
  }));
const texts = (body: string, lang = 'en'): string[] => unitsOf(body, lang).map((u) => u.text);

describe('buildStage2Units on Coalfall Chapter One', () => {
  const units = unitsOf(coalfallBody);
  const covering = (at: number) => units.filter((u) => at >= u.start && at < u.end).length;

  it('puts every non-whitespace character of a worded paragraph in exactly one unit', () => {
    let offset = 0;
    const wrong: string[] = [];
    for (const line of coalfallBody.split('\n')) {
      if (/[\p{L}\p{N}]/u.test(line)) {
        for (let i = 0; i < line.length; i++) {
          if (/\S/u.test(line[i]) && covering(offset + i) !== 1)
            wrong.push(`${offset + i}:${line[i]}`);
        }
      }
      offset += line.length + 1;
    }
    expect(wrong).toEqual([]);
  });

  it('covers the closing --- paragraph with no unit', () => {
    const at = coalfallBody.lastIndexOf('---');
    expect(at).toBeGreaterThan(0);
    expect([at, at + 1, at + 2].map(covering)).toEqual([0, 0, 0]);
  });

  it('numbers ordered, non-overlapping, trimmed units 1..N, each holding a word', () => {
    expect(units.length).toBeGreaterThan(40);
    expect(units.map((u) => u.id)).toEqual(units.map((_, i) => i + 1));
    for (const [i, u] of units.entries()) {
      expect(u.end).toBeGreaterThan(u.start);
      if (i > 0) expect(u.start).toBeGreaterThanOrEqual(units[i - 1].end);
      expect(u.text).toBe(u.text.trim());
      expect(u.text.replace(/\[excited\]\s*/g, '')).toMatch(/[\p{L}\p{N}]+(?:[’'][\p{L}\p{N}]+)*/u);
    }
  });

  it('splits a tagged line into the quote and its tag, with the tag name as evidence', () => {
    const at = units.findIndex((u) => u.text === '"Leave it,"');
    expect(units.slice(at, at + 2)).toMatchObject([
      { text: '"Leave it,"', kind: 'speech', evidence: 'oduvan' },
      { text: 'said Master Oduvan, without looking up.', kind: 'tag' },
    ]);
    expect(units[at + 1]).not.toHaveProperty('evidence');
    expect(units[at + 1].paragraph).toBe(units[at].paragraph);
    expect(units[at - 1].paragraph).toBeLessThan(units[at].paragraph);
  });
});

describe.each([
  ['zh', '../__fixtures__/the-coalfall-commission.zh.md'],
  ['ja', '../__fixtures__/the-coalfall-commission.ja.md'],
])('buildStage2Units on the %s Coalfall file', (lang, path) => {
  const bodies = parseText(read(path), {
    format: 'markdown',
    extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
  }).chapters.map((c) => c.body);

  it('tiles every worded paragraph completely into non-empty, ordered units', () => {
    const wrong: string[] = [];
    let total = 0;
    for (const body of bodies) {
      const units = unitsOf(body, lang);
      total += units.length;
      for (const [i, u] of units.entries()) {
        expect(u.text).toMatch(/[\p{L}\p{N}]/u);
        if (i > 0) expect(u.start).toBeGreaterThanOrEqual(units[i - 1].end);
      }
      let offset = 0;
      for (const line of body.split('\n')) {
        if (/[\p{L}\p{N}]/u.test(line)) {
          for (let i = 0; i < line.length; i++) {
            const at = offset + i;
            if (/\S/u.test(line[i]) && units.filter((u) => at >= u.start && at < u.end).length !== 1)
              wrong.push(`${at}:${line[i]}`);
          }
        }
        offset += line.length + 1;
      }
    }
    expect(wrong).toEqual([]);
    expect(total).toBeGreaterThan(100);
  });

  it('round-trips a reply that echoes the first two characters of each unit', () => {
    for (const body of bodies) {
      const units = buildStage2Units(body, roster, conventionsFor(lang)!);
      if (!units.length) continue;
      const echoes = units.map((u) =>
        [...cutTags(body.slice(u.start, u.end)).match(WORD_TOKEN_RE)![0]].slice(0, 2).join(''),
      );
      expect(classifyEchoes(body, units, echoes).filter((c) => c !== 'own')).toEqual([]);
      const reply: Stage2UnitsOutput = { u: units.map((u, i) => [u.id, echoes[i], 'narrator']) };
      const result = rehydrateUnitsStage2(body, 1, units, reply, new Set(['narrator']));
      expect(result).toMatchObject({ ok: true, echo: { own: units.length, neighbour: 0 } });
    }
  });
});

describe('buildStage2Units German closing mark', () => {
  it('keeps the closing mark with the speech when the tag follows with no space', () => {
    expect(texts('„Geh jetzt“sagte er.', 'de')).toEqual(['„Geh jetzt“', 'sagte er.']);
    expect(texts('„Geh jetzt“sagte er', 'de')).toEqual(['„Geh jetzt“', 'sagte er']);
  });

  it('keeps the closing mark with the first part when a reply splits there', () => {
    const { body, units } = lineUnits(['„Geh jetzt“sagte er']);
    const result = rehydrateUnitsStage2(
      body,
      1,
      units,
      { u: [[1, 'Geh', 'narrator', { split: { start: 'sagte', who: 'narrator' } }]] },
      new Set(['narrator']),
    );
    expect(result.ok && result.sentences.map((s) => s.text)).toEqual(['„Geh jetzt“', 'sagte er']);
  });

  it('still opens the second part with a “ that no „ is waiting for', () => {
    const { body, units } = lineUnits(['„Nein“, rief er—“Go now']);
    const result = rehydrateUnitsStage2(
      body,
      1,
      units,
      { u: [[1, 'Nein', 'narrator', { split: { start: 'Go', who: 'narrator' } }]] },
      new Set(['narrator']),
    );
    expect(result.ok && result.sentences.map((s) => s.text)).toEqual([
      '„Nein“, rief er—',
      '“Go now',
    ]);
  });
});

describe('buildStage2Units glyph and word-free rules', () => {
  it('joins an empty quote pair to the previous unit', () => {
    expect(texts('He said "" and left.')).toEqual(['He said ""', 'and left.']);
  });

  it('keeps an unclosed opening quote with its word', () => {
    expect(texts('"Wait')).toEqual(['"Wait']);
  });

  it('joins a word-free piece at the start of a paragraph to the next unit', () => {
    expect(texts('"" He left.')).toEqual(['"" He left.']);
  });

  it('yields no unit for a dash-only or scene-break paragraph', () => {
    expect(texts('He ran.\n—\n* * *\nShe hid.')).toEqual(['He ran.', 'She hid.']);
  });

  it('keeps a word-free piece inside its own span (... Fine.)', () => {
    expect(texts('He stopped. "... Fine."')).toEqual(['He stopped.', '"... Fine."']);
  });

  it('gives a span with no word, and its quotes, to the next unit', () => {
    expect(texts('"..." He shrugged.')).toEqual(['"..." He shrugged.']);
    expect(texts('"..." "Fine."')).toEqual(['"..." "Fine."']);
  });

  it('gives each quote to the speech span it touches directly ("A." "B.")', () => {
    expect(texts('"A." "B."')).toEqual(['"A."', '"B."']);
  });

  it('keeps the closing quote with the speech it ends', () => {
    expect(texts('"Go,"she said.')).toEqual(['"Go,"', 'she said.']);
  });

  it('does not count a parser tag as a word', () => {
    expect(texts('Stop! [laughs]')).toEqual(['Stop! [laughs]']);
  });

  it('starts a Russian dash turn with its leading dash', () => {
    expect(texts('— Идём, — сказала она.', 'ru')).toEqual(['— Идём,', '— сказала она.']);
  });
});

describe('buildStage2Units evidence', () => {
  it('inherits a strong tag name', () => {
    expect(unitsOf('"Go." said Oduvan.')[0].evidence).toBe('oduvan');
  });

  it('takes none from a weak, beat-only tag', () => {
    expect(unitsOf('"Go." Oduvan nodded.')[0]).not.toHaveProperty('evidence');
  });
});

/* One unit per line of the body. */
const lineUnits = (lines: string[]): { body: string; units: Stage2Unit[] } => {
  let at = 0;
  const units = lines.map((line, i): Stage2Unit => {
    const start = at;
    at += line.length + 1;
    return { id: i + 1, start, end: start + line.length, paragraph: i, kind: 'speech' };
  });
  return { body: lines.join('\n'), units };
};
const classes = (lines: string[], echoes: string[]) => {
  const { body, units } = lineUnits(lines);
  return classifyEchoes(body, units, echoes);
};

describe('normaliseEcho', () => {
  it('takes the first word token, tags cut, case-folded, with a straight apostrophe', () => {
    expect(normaliseEcho('[excited] Run, you fools')).toBe('run');
    expect(normaliseEcho('"Don’t')).toBe("don't");
    expect(normaliseEcho('well-known')).toBe('well');
  });

  it('is null when there is no word', () => {
    expect(normaliseEcho('')).toBeNull();
    expect(normaliseEcho('... [laughs]')).toBeNull();
  });
});

describe('normaliseEcho in unspaced text', () => {
  it('cuts a Chinese or Japanese word to its first two characters', () => {
    expect(normaliseEcho('「炉火已褪成日暮的颜色', true)).toBe('炉火');
    expect(normaliseEcho('レンが最後の鉱滓を', true)).toBe('レン');
    expect(normaliseEcho('我……', true)).toBe('我');
    expect(normaliseEcho('Castwright 原创', true)).toBe('ca');
  });

  const zh = (lines: string[], echoes: string[]) => {
    const body = lines.join('\n');
    return classifyEchoes(body, buildStage2Units(body, roster, conventionsFor('zh')!), echoes);
  };

  it('matches an echo of the whole clause, or of two characters, to its unit', () => {
    expect(zh(['说不定是客人。'], ['说不'])).toEqual(['own']);
    expect(zh(['说不定是客人。'], ['说不定是客人'])).toEqual(['own']);
    expect(zh(['说不定是客人。'], ['这个'])).toEqual(['stray']);
  });

  it('cuts a Latin word in unspaced text the same way', () => {
    expect(zh(['Castwright 原创作品。'], ['Ca'])).toEqual(['own']);
  });

  it('finds a neighbour echo between unspaced units', () => {
    expect(zh(['说不定是客人。', '这个时辰。'], ['这个', '这个'])).toEqual([
      'neighbour',
      'own',
    ]);
  });
});

/* #6180: a zh/ja echo is asked for as two characters, so for a unit that opens
   with a quote mark the model sends the mark and one character. */
describe('classifyEchoes on a zh/ja echo that is the start of its unit', () => {
  const unspaced = (lines: string[]) => {
    const { body, units } = lineUnits(lines);
    return { body, units: units.map((u) => ({ ...u, unspaced: true as const })) };
  };
  const zhClasses = (lines: string[], echoes: string[]) => {
    const { body, units } = unspaced(lines);
    return classifyEchoes(body, units, echoes);
  };

  it.each([
    ['「且说那日天晴。」', '「且'],
    ['『原来是客人。』', '『原'],
    ['“却说次日清晨。”', '“却'],
    ['「レンが帰った。」', '「レ'],
    ['『灯はまだ消えない。』', '『灯'],
    ['“もう行こう。”', '“も'],
    ['[excited] 「且说那日天晴。」', ' 「且 '],
    ['「[excited] 且说那日天晴。」', '「且'],
  ])('counts the unit %s as own for the echo %s', (unit, echo) => {
    expect(zhClasses([unit], [echo])).toEqual(['own']);
  });

  it.each([
    ['zh', ['「且说那日天晴。」', '『原来是客人。』', '“却说次日清晨。”']],
    ['ja', ['「レンが帰った。」', '『灯はまだ消えない。』', '“もう行こう。”']],
  ])('counts the %s echo of the unit before or after as neighbour', (_, lines) => {
    const [first, second, third] = lines.map((line) => [...line].slice(0, 2).join(''));
    expect(zhClasses(lines, [second, first, second])).toEqual([
      'neighbour',
      'neighbour',
      'neighbour',
    ]);
    expect(zhClasses(lines, [first, third, third])).toEqual(['own', 'neighbour', 'own']);
  });

  it.each([
    ['one bare character behind a mark', '「且说那日天晴。」', '且'],
    ['one bare character the unit starts with', '且说那日天晴。', '且'],
    ['a mark alone', '「且说那日天晴。」', '「'],
    ["a mark and a character that is not the unit's", '「且说那日天晴。」', '「却'],
    ['two punctuation marks alone', '「『且说那日天晴。』」', '「『'],
  ])('counts %s as stray', (_, unit, echo) => {
    expect(zhClasses([unit], [echo])).toEqual(['stray']);
  });

  it('counts two punctuation marks a neighbour starts with as stray', () => {
    expect(zhClasses(['「『且说那日天晴。』」', '原来是客人。'], ['「『', '「『'])).toEqual([
      'stray',
      'stray',
    ]);
  });

  const starts = [...'且原却忽只次众遂正方那这先后今昔或若虽既'];
  const lines = starts.map((c) => `「${c}说那日天晴。」`);
  const echoes = starts.map((c) => `「${c}`);
  const rebuild = (sent: string[]) => {
    const { body, units } = unspaced(lines);
    const reply: Stage2UnitsOutput = { u: units.map((u, i) => [u.id, sent[i], 'narrator']) };
    return rehydrateUnitsStage2(body, 1, units, reply, new Set(['narrator']));
  };

  it('accepts a whole reply of such echoes', () => {
    expect(rebuild(echoes)).toMatchObject({
      ok: true,
      echo: { own: lines.length, neighbour: 0, stray: 0 },
    });
  });

  it('still rejects that reply with its echoes moved along by one unit', () => {
    expect(rebuild([echoes.at(-1)!, ...echoes.slice(0, -1)])).toMatchObject({
      ok: false,
      reason: 'shifted',
      echo: { own: 0, neighbour: lines.length - 1, stray: 1 },
    });
  });

  it('leaves an English mark and one letter stray', () => {
    expect(classes(['“No,” she said.'], ['“N'])).toEqual(['stray']);
  });
});

describe('echoStrayLimit', () => {
  it('is 5% of the units, rounded down, and never below 1', () => {
    expect(echoStrayLimit(40)).toBe(2);
    expect(echoStrayLimit(59)).toBe(2);
    expect(echoStrayLimit(10)).toBe(1);
  });
});

describe('classifyEchoes', () => {
  it.each([
    ['"Leave it,"', 'Leave'],
    ['[excited] Run, you fools.', 'Run'],
    ['Mr. Fedgewick left.', 'mr'],
    ['well-known to all.', 'well-known'],
    ["'Tis late.", '’Tis'],
  ])('counts the unit %s as own for the echo %s', (unit, echo) => {
    expect(classes([unit], [echo])).toEqual(['own']);
  });

  it('counts a case-only difference as own', () => {
    expect(classes(['Leave it.'], ['LEAVE'])).toEqual(['own']);
  });

  it('counts a difference of apostrophe glyph as own', () => {
    expect(classes(['Don’t go.', "Can't stay."], ["Don't", 'Can’t'])).toEqual(['own', 'own']);
  });

  it("counts the previous or the next unit's first word as neighbour", () => {
    const lines = ['Alpha one.', 'Bravo two.', 'Charlie three.'];
    expect(classes(lines, ['Bravo', 'Alpha', 'Bravo'])).toEqual([
      'neighbour',
      'neighbour',
      'neighbour',
    ]);
    expect(classes(lines, ['Alpha', 'Charlie', 'Charlie'])).toEqual(['own', 'neighbour', 'own']);
  });

  it('counts an echo matching both its own unit and a neighbour as own', () => {
    expect(classes(['He ran.', 'He hid.'], ['He', 'He'])).toEqual(['own', 'own']);
  });

  it('counts any other word, and an empty echo, as stray', () => {
    const lines = ['Alpha one.', 'Bravo two.', 'Charlie three.'];
    expect(classes(lines, ['Charlie', '', 'Charlei'])).toEqual(['stray', 'stray', 'stray']);
  });

  it.each([
    ['“It’s late.', 'it'],
    ['“It’s late.', 'It'],
    ["Skulduggery's here.", 'skulduggery'],
  ])('counts the first word of %s cut at its apostrophe (%s) as own', (unit, echo) => {
    expect(classes([unit], [echo])).toEqual(['own']);
  });

  it.each(['[excited]', '“[excited]'])("counts the unit's own leading tag %s as own", (echo) => {
    expect(classes(['“[excited] Oh no!”'], [echo])).toEqual(['own']);
  });

  it('counts a tag the unit does not open with as stray', () => {
    expect(classes(['“[excited] Oh no!”'], ['[sighs]'])).toEqual(['stray']);
    expect(classes(['Oh no!'], ['[excited]'])).toEqual(['stray']);
  });

  it('counts any other shortening of the first word, and an empty echo, as stray', () => {
    expect(classes(['It’s late.'], ['its'])).toEqual(['stray']);
    expect(classes(['It’s late.'], [''])).toEqual(['stray']);
    expect(classes(["Skulduggery's here."], ['Skul'])).toEqual(['stray']);
    expect(classes(['Alpha one.'], ['Al'])).toEqual(['stray']);
  });

  it("still counts the next unit's first word as neighbour", () => {
    expect(classes(['It’s late.', 'Bravo two.'], ['Bravo', 'Bravo'])).toEqual(['neighbour', 'own']);
  });

  it('counts a cut contraction as own although the next unit starts with that word', () => {
    expect(classes(["It's late.", 'It was.'], ['it', 'It'])).toEqual(['own', 'own']);
  });
});

describe('normaliseSpeakerId', () => {
  it('trims, applies NFKC and case-folds', () => {
    expect(normaliseSpeakerId('  Ｏduvan ')).toBe('oduvan');
  });
});

describe('findShiftRuns', () => {
  const ev = (reply: Array<string | undefined>, expected: Array<string | undefined>) =>
    findShiftRuns(expected, reply, EV_RUN_LENGTH);
  const none = { shifted: false, longest: 0, offset: null, atUnit: null, runs: [] };

  it('uses a run of 2 for tag evidence and 3 for shadow mode', () => {
    expect([EV_RUN_LENGTH, SH_RUN_LENGTH]).toEqual([2, 3]);
  });

  it('finds nothing in a reply that agrees everywhere', () => {
    expect(ev(['a', 'b', 'c'], ['a', 'b', 'c'])).toEqual(none);
  });

  it('accepts one disagreement that the neighbour speaker would fix (run 1)', () => {
    /* Unit 2 is wrong as it stands and right one entry later. */
    expect(ev(['n', 'x', 'a'], [undefined, 'a', undefined])).toEqual({
      shifted: false,
      longest: 1,
      offset: 1,
      atUnit: 2,
      runs: [],
    });
  });

  it('does not let a unit where as-is and offset are both right extend or break a run', () => {
    /* Units 1 and 3 are fixed by +1; unit 2 is right both ways. */
    expect(ev(['x', 'b', 'b', 'c'], ['b', 'b', 'c', undefined])).toEqual({
      shifted: true,
      longest: 2,
      offset: 1,
      atUnit: 1,
      runs: [{ offset: 1, units: [0, 2] }],
    });
  });

  it('resets the run at a unit where only as-is is right', () => {
    /* Units 1 and 3 are fixed by +1; unit 2 is right only as it stands. */
    const result = ev(['x', 'a', 'z', 'c'], ['a', 'a', 'c', undefined]);
    expect(result).toEqual({ shifted: false, longest: 1, offset: 1, atUnit: 1, runs: [] });
  });

  it('finds a shift of -1, where entry k holds the answer of unit k+1', () => {
    expect(ev(['b', 'c', 'd', 'd'], [undefined, 'b', 'c', undefined])).toEqual({
      shifted: true,
      longest: 2,
      offset: -1,
      atUnit: 2,
      runs: [{ offset: -1, units: [1, 2] }],
    });
  });

  it('compares normalised ids', () => {
    expect(ev(['N', 'A', 'B'], ['a', 'b', undefined])).toMatchObject({
      shifted: true,
      longest: 2,
      offset: 1,
      atUnit: 1,
    });
  });

  it('walks to the end, reporting the longest run and every run of the length', () => {
    /* +1 fixes units 1-2, unit 4 is right only as it stands, then +1 fixes 6-8. */
    const expected = ['a', 'b', undefined, 'c', undefined, 'd', 'e', 'f', undefined];
    const reply = ['x', 'a', 'b', 'c', 'z', 'y', 'd', 'e', 'f'];
    expect(ev(reply, expected)).toEqual({
      shifted: true,
      longest: 3,
      offset: 1,
      atUnit: 6,
      runs: [
        { offset: 1, units: [0, 1] },
        { offset: 1, units: [5, 6, 7] },
      ],
    });
  });

  it('skips an index undefined in the reply like one undefined in expected', () => {
    /* The next entry matches, so reading either index would extend a run. */
    expect(ev([undefined, 'a'], ['a', undefined])).toEqual(none);
    expect(ev(['x', 'a'], [undefined, undefined])).toEqual(none);
  });

  it('reports +1 when +1 and -1 have equal runs', () => {
    const expected = [undefined, 'a', 'b', undefined, undefined, 'c', 'd', undefined];
    /* Units 2-3 are fixed by -1, units 6-7 by +1. */
    const reply = ['a', 'b', 'x', undefined, undefined, 'y', 'c', 'd'];
    expect(ev(reply, expected)).toEqual({
      shifted: true,
      longest: 2,
      offset: 1,
      atUnit: 6,
      runs: [
        { offset: 1, units: [5, 6] },
        { offset: -1, units: [1, 2] },
      ],
    });
  });

  it('applies the run length it is given', () => {
    const expected = ['a', 'b', undefined];
    const reply = ['x', 'a', 'b'];
    expect(findShiftRuns(expected, reply, SH_RUN_LENGTH)).toEqual({
      shifted: false,
      longest: 2,
      offset: 1,
      atUnit: 1,
      runs: [],
    });
  });
});

type Entry = Stage2UnitsOutput['u'][number];

/* Each unit's correct echo: its first word as it stands in the body. */
const echoOf = (body: string, unit: Stage2Unit): string =>
  cutTags(body.slice(unit.start, unit.end)).match(WORD_TOKEN_RE)![0];
const replyFor = (
  body: string,
  units: Stage2Unit[],
  who: (i: number) => string = () => 'narrator',
): Entry[] => units.map((unit, i): Entry => [i + 1, echoOf(body, unit), who(i)]);
/* `a` and `b` are the made-up speakers of the split cases. */
const ROSTER_IDS: ReadonlySet<string> = new Set(['narrator', ...roster.map((c) => c.id), 'a', 'b']);
const rebuild = (body: string, units: Stage2Unit[], u: Entry[]) =>
  rehydrateUnitsStage2(body, 7, units, stage2UnitsSchema.parse({ u }), ROSTER_IDS);
const accepted = (result: ReturnType<typeof rebuild>) => {
  if (!result.ok) throw new Error(`rejected ${result.reason}: ${result.detail}`);
  return result;
};
const rejected = (result: ReturnType<typeof rebuild>) => {
  if (result.ok) throw new Error('accepted');
  return result;
};

const coalfall = (() => {
  const units = buildStage2Units(coalfallBody, roster, conventionsFor('en')!);
  const full = stage2Schema.parse(
    JSON.parse(read('./__fixtures__/stage2-compact/coalfall-ch1.full.json')),
  ).sentences;
  const { speakers } = mapFullSpeakersOntoUnits(coalfallBody, units, full);
  const reply = replyFor(coalfallBody, units, (i) => speakers[i]!);
  return { units, speakers, reply };
})();

describe('rehydrateUnitsStage2 round trip on Coalfall', () => {
  const { units, speakers, reply } = coalfall;
  const result = accepted(rebuild(coalfallBody, units, reply));

  it('leaves no unit unmapped and numbers the sentences 1..N in the given chapter', () => {
    expect(speakers.filter((s) => s === undefined)).toEqual([]);
    expect(result.sentences.map((s) => s.id)).toEqual(units.map((_, i) => i + 1));
    expect(new Set(result.sentences.map((s) => s.chapterId))).toEqual(new Set([7]));
    expect(result.sentences.map((s) => s.characterId)).toEqual(speakers);
    expect(result).toMatchObject({
      splits: 0,
      echo: { own: units.length, neighbour: 0, stray: 0 },
      evRun: { shifted: false },
    });
    expect(stage2Schema.safeParse({ sentences: result.sentences }).success).toBe(true);
  });

  it('tiles the body, with tag-free text cut from each unit', () => {
    /* Invariant 4. */
    expect(result.sentences.flatMap((s) => words(s.text))).toEqual(words(coalfallBody));
    for (const [i, sentence] of result.sentences.entries()) {
      const slice = coalfallBody.slice(units[i].start, units[i].end);
      /* Invariants 5 and 11. */
      expect(sentence.text).toBe(extractInlineEmotion(cutTags(slice)).text);
      expect(sentence.text).not.toContain('[');
      expect(sentence.text).toMatch(/[\p{L}\p{N}]/u);
    }
  });

  it('keeps an opening quote with the words it introduces', () => {
    /* Invariant 6. */
    const texts = result.sentences.map((s) => s.text);
    const openings = (text: string) => text.match(/(?<=^|\s)"(?=\p{L})/gu)?.length ?? 0;
    expect(texts).toContain('"Leave it,"');
    expect(openings(cutTags(coalfallBody))).toBeGreaterThan(5);
    expect(texts.reduce((n, t) => n + openings(t), 0)).toBe(openings(cutTags(coalfallBody)));
  });

  const tagged = units.findIndex((u) =>
    coalfallBody.slice(u.start, u.end).includes('[excited] Run, you fools'),
  );

  it("takes a unit's emotion from its tag when the reply gives none", () => {
    expect(tagged).toBeGreaterThanOrEqual(0);
    expect(result.sentences[tagged].text).toContain('Run, you fools');
    expect(result.sentences[tagged].text).not.toContain('[');
    expect(result.sentences[tagged].emotion).toBe('excited');
    expect(result.serverStampedEmotions).toBeGreaterThanOrEqual(1);
  });

  it("keeps the reply's own emotion over the tag's", () => {
    const u = [...reply];
    u[tagged] = [u[tagged][0], u[tagged][1], u[tagged][2], { e: 'angry' }];
    const own = accepted(rebuild(coalfallBody, units, u));
    expect(own.sentences[tagged].emotion).toBe('angry');
    expect(own.serverStampedEmotions).toBe(result.serverStampedEmotions - 1);
  });

  it('gives an absent confidence 0.9 and keeps a present one', () => {
    const u = [...reply];
    u[0] = [u[0][0], u[0][1], u[0][2], { c: 0.4 }];
    const sentences = accepted(rebuild(coalfallBody, units, u)).sentences;
    expect(sentences.slice(0, 2).map((s) => s.confidence)).toEqual([0.4, 0.9]);
  });
});

/* One unit holding a split, as the real units builder cuts it. */
const splitOf = (body: string, start: string, extras: object = {}, own: object = {}) => {
  const units = buildStage2Units(body, roster, conventionsFor('en')!);
  expect(units).toHaveLength(1);
  return rebuild(body, units, [
    [1, echoOf(body, units[0]), 'narrator', { ...own, split: { start, who: 'wren', ...extras } }],
  ]);
};

describe('rehydrateUnitsStage2 splits', () => {
  const kettle = 'The kettle had already boiled [emphatic] twice and Valkyrie laughed.';

  it('cuts one unit into two sentences, dropping the tag', () => {
    const result = accepted(splitOf(kettle, 'twice and Valkyrie'));
    expect(result.splits).toBe(1);
    expect(result.sentences).toEqual([
      {
        id: 1,
        chapterId: 7,
        characterId: 'narrator',
        text: 'The kettle had already boiled',
        confidence: 0.9,
      },
      {
        id: 2,
        chapterId: 7,
        characterId: 'wren',
        text: 'twice and Valkyrie laughed.',
        confidence: 0.9,
      },
    ]);
  });

  it("starts the second part at the tag's position, so the tag's emotion goes with it", () => {
    const result = accepted(splitOf(kettle.replace('emphatic', 'excited'), 'twice'));
    expect(result.sentences.map((s) => s.emotion)).toEqual([undefined, 'excited']);
    expect(result.serverStampedEmotions).toBe(1);
  });

  it("applies a split part's own confidence and emotion to that part", () => {
    const result = accepted(splitOf(kettle, 'twice', { c: 0.3, e: 'sad' }, { c: 0.5, e: 'angry' }));
    expect(result.sentences.map((s) => [s.confidence, s.emotion])).toEqual([
      [0.5, 'angry'],
      [0.3, 'sad'],
    ]);
  });

  it.each([
    ['He turned and said “Run now.', 'Run now', ['He turned and said', '“Run now.']],
    ['He turned and said "[excited] Run now.', 'Run', ['He turned and said', '"Run now.']],
    ['He waited,(then) he ran.', 'then', ['He waited,', '(then) he ran.']],
  ])('moves the cut of %s left over what opens the second part', (body, start, parts) => {
    const { body: line, units } = lineUnits([body]);
    const result = accepted(
      rebuild(line, units, [[1, echoOf(line, units[0]), 'a', { split: { start, who: 'b' } }]]),
    );
    expect(result.sentences.map((s) => s.text)).toEqual(parts);
  });

  it('leaves a closing quote on the first part', () => {
    const { body, units } = lineUnits(['"Wait,"then he ran.']);
    const result = accepted(
      rebuild(body, units, [[1, 'Wait', 'a', { split: { start: 'then', who: 'b' } }]]),
    );
    expect(result.sentences.map((s) => s.text)).toEqual(['"Wait,"', 'then he ran.']);
  });

  it('matches the start on word tokens, across punctuation, tags and apostrophe glyphs', () => {
    const { body, units } = lineUnits(['We sat until [sighs] they didn’t, come back.']);
    const result = accepted(
      rebuild(body, units, [[1, 'We', 'a', { split: { start: '"they didn\'t come', who: 'b' } }]]),
    );
    expect(result.sentences.map((s) => s.text)).toEqual([
      'We sat until',
      'they didn’t, come back.',
    ]);
  });

  /* Unit 2 holds the words unit 1's split asks for. */
  const two = lineUnits(['Alpha ran and ran home.', 'Bravo hid in the barn.']);
  const withStart = (start: string) =>
    rejected(
      rebuild(two.body, two.units, [
        [1, 'Alpha', 'a', { split: { start, who: 'b' } }],
        [2, 'Bravo', 'a'],
      ]),
    );

  it.each([
    ['in the barn', 'split-not-found'],
    ['Alpha ran', 'split-not-found'],
    ['...', 'split-not-found'],
    ['ran', 'split-ambiguous'],
  ])('rejects the split start %s as %s', (start, reason) => {
    const result = withStart(start);
    expect(result.reason).toBe(reason);
    expect(result.evRun).not.toBeNull();
    expect(result.echo).toEqual({ own: 2, neighbour: 0, stray: 0 });
  });
});

/* `count` units with distinct first words and no tag evidence. */
const synthetic = (count: number) => {
  const { body, units } = lineUnits(Array.from({ length: count }, (_, i) => `Word${i} was said.`));
  return { body, units, reply: replyFor(body, units) };
};
const echoing = (u: Entry[], echoes: Record<number, string>): Entry[] =>
  u.map((entry, i): Entry => (i in echoes ? [entry[0], echoes[i], entry[2]] : entry));

describe('orderUnitEntries', () => {
  const { reply } = synthetic(10);
  const order = (count: number, u: Entry[]) => orderUnitEntries(count, stage2UnitsSchema.parse({ u }));
  const shuffled = [...reply].reverse();
  const detailOf = (count: number, u: Entry[]): string => {
    const result = order(count, u);
    if (result.ok) throw new Error('ordered');
    return result.detail;
  };

  it('accepts entries numbered 1..N in order', () => {
    expect(order(10, reply)).toEqual({ ok: true, entries: reply });
  });

  it('returns shuffled entries in order, without changing the reply', () => {
    const parsed = stage2UnitsSchema.parse({ u: shuffled });
    expect(orderUnitEntries(10, parsed)).toEqual({ ok: true, entries: reply });
    expect(parsed.u).toEqual(shuffled);
  });

  it.each([
    ['one number is missing', reply.filter(([n]) => n !== 4), 'missing 4'],
    ['one number is repeated', [...reply, reply[6]], 'repeated 7'],
    ['a number is 0', [...reply, [0, 'x', 'a'] as Entry], 'out of range 0'],
    ['a number is N + 1', [...reply, [11, 'x', 'a'] as Entry], 'out of range 11'],
  ])('fails when %s, naming it', (_, u, detail) => {
    expect(detailOf(10, u)).toBe(detail);
  });

  it('fails on a repeat that keeps the length at N', () => {
    const u = reply.map((entry, i): Entry => (i === 3 ? reply[6] : entry));
    expect(detailOf(10, u)).toBe('missing 4; repeated 7');
  });

  it('fails on an empty reply', () => {
    expect(detailOf(2, [])).toBe('missing 1, 2');
  });

  it('lists five of seven missing numbers', () => {
    expect(detailOf(10, reply.slice(0, 3))).toBe('missing 4, 5, 6, 7, 8');
  });
});

describe('rehydrateUnitsStage2 unit numbers', () => {
  const { units, reply } = coalfall;

  it('rebuilds a shuffled complete reply like the ordered one', () => {
    const ordered = accepted(rebuild(coalfallBody, units, reply));
    const shuffled = accepted(rebuild(coalfallBody, units, [...reply].reverse()));
    expect(shuffled.sentences).toEqual(ordered.sentences);
    expect(shuffled.echo).toEqual(ordered.echo);
  });

  it('rejects a dropped entry balanced by a repeated one as unit-numbers', () => {
    const u = reply.map((entry, i): Entry => (i === 3 ? reply[6] : entry));
    expect(u).toHaveLength(units.length);
    expect(rejected(rebuild(coalfallBody, units, u))).toMatchObject({
      reason: 'unit-numbers',
      detail: 'missing 4; repeated 7',
      evRun: null,
      echo: null,
    });
  });
});

describe('rehydrateUnitsStage2 length and speakers', () => {
  const { body, units, reply } = synthetic(10);

  it.each([
    ['one entry too few', reply.slice(1)],
    ['one entry too many', [...reply, reply[0]]],
    ['an empty u array', []],
  ])('rejects %s as unit-numbers, with no echo or shift figures', (_, u) => {
    expect(rejected(rebuild(body, units, u))).toMatchObject({
      reason: 'unit-numbers',
      evRun: null,
      echo: null,
    });
  });

  it.each([
    ['an entry', [1, 'Word0', '  '] as Entry],
    ['a split', [1, 'Word0', 'a', { split: { start: 'said', who: '  ' } }] as Entry],
  ])('rejects a blank speaker on %s as empty-speaker', (_, entry) => {
    const result = rejected(rebuild(body, units, [entry, ...reply.slice(1)]));
    expect(result.reason).toBe('empty-speaker');
    expect(result.evRun).not.toBeNull();
    expect(result.echo).not.toBeNull();
  });

  it('counts a swapped entry as one stray', () => {
    const u: Entry[] = [[1, 'narrator', 'Word0'], ...reply.slice(1)];
    expect(accepted(rebuild(body, units, u)).echo).toEqual({ own: 9, neighbour: 0, stray: 1 });
  });
});

describe('rehydrateUnitsStage2 unknown speakers (U2)', () => {
  const { units, reply } = coalfall;
  const limit = echoStrayLimit(units.length);
  /* `reply` with `count` speakers outside the roster, from unit 1 on. */
  const strangers = (count: number): Entry[] =>
    reply.map((entry, i): Entry => (i < count ? [entry[0], entry[1], `stranger-${i + 1}`] : entry));

  it('accepts one id outside the roster, keeps it and counts it', () => {
    const result = accepted(rebuild(coalfallBody, units, strangers(1)));
    expect(result.unknownSpeakers).toBe(1);
    expect(result.sentences[0].characterId).toBe('stranger-1');
  });

  it('accepts as many unknown units as the limit', () => {
    expect(accepted(rebuild(coalfallBody, units, strangers(limit))).unknownSpeakers).toBe(limit);
  });

  it('rejects one more than the limit, counting split.who, as unknown-speaker', () => {
    const u = strangers(limit);
    const [n, w, who] = u[limit];
    u[limit] = [n, w, who, { split: { start: 'unused', who: 'stranger-split' } }];
    expect(rejected(rebuild(coalfallBody, units, u))).toMatchObject({
      reason: 'unknown-speaker',
      detail: `unit ${units[0].id} "stranger-1"`,
      unknownSpeakers: limit + 1,
    });
  });

  const short = synthetic(10);
  const first = (entry: Entry): Entry[] => [entry, ...short.reply.slice(1)];

  it('counts a unit once when both who and split.who are unknown', () => {
    const u = first([1, 'Word0', 'x', { split: { start: 'said', who: 'y' } }]);
    expect(accepted(rebuild(short.body, short.units, u)).unknownSpeakers).toBe(1);
  });

  it.each(['Narrator', 'narrator ', 'Wren'])('compares ids exactly: %j is unknown', (who) => {
    const u = first([1, 'Word0', who]);
    expect(accepted(rebuild(short.body, short.units, u)).unknownSpeakers).toBe(1);
  });

  it('leaves a blank speaker as empty-speaker', () => {
    const u = strangers(limit + 1);
    u[limit + 1] = [u[limit + 1][0], u[limit + 1][1], ' '];
    expect(rejected(rebuild(coalfallBody, units, u)).reason).toBe('empty-speaker');
  });
});

describe('rehydrateUnitsStage2 drift echo (U5)', () => {
  const forty = synthetic(40);
  const outcome = (set: ReturnType<typeof synthetic>, echoes: Record<number, string>) =>
    rebuild(set.body, set.units, echoing(set.reply, echoes));

  it('rejects a dropped entry balanced by an extra one as shifted', () => {
    const r = forty.reply;
    /* The answers move by one line; the numbers stay 1..40. */
    const u = [...r.slice(0, 9), ...r.slice(10, 30), r[29], ...r.slice(30)].map(
      (entry, i): Entry => [i + 1, entry[1], entry[2]],
    );
    expect(u).toHaveLength(40);
    expect(rejected(rebuild(forty.body, forty.units, u))).toMatchObject({
      reason: 'shifted',
      echo: { neighbour: 20 },
      evRun: { shifted: false },
    });
  });

  it('accepts a single typo', () => {
    expect(accepted(outcome(forty, { 5: 'Wrod5' })).echo).toEqual({
      own: 39,
      neighbour: 0,
      stray: 1,
    });
  });

  it('accepts strays up to 5% of 40 units and rejects one more', () => {
    expect(accepted(outcome(forty, { 5: 'x', 9: '' })).echo.stray).toBe(2);
    expect(rejected(outcome(forty, { 5: 'x', 9: '', 20: 'x' }))).toMatchObject({
      reason: 'echo-mismatch',
      echo: { stray: 3 },
    });
  });

  it('accepts 5 cut contractions in 40 units, but not 5 unrelated words', () => {
    const cut = [3, 11, 19, 27, 35];
    const { body, units } = lineUnits(
      Array.from({ length: 40 }, (_, i) =>
        cut.includes(i) ? `It's Word${i}.` : `Word${i} was said.`,
      ),
    );
    const reply = replyFor(body, units);
    const withEcho = (w: string) =>
      rebuild(body, units, echoing(reply, Object.fromEntries(cut.map((i) => [i, w]))));
    expect(accepted(withEcho('it')).echo).toEqual({ own: 40, neighbour: 0, stray: 0 });
    expect(rejected(withEcho('x'))).toMatchObject({
      reason: 'echo-mismatch',
      echo: { stray: 5 },
    });
  });

  it('allows one stray in 10 units', () => {
    const ten = synthetic(10);
    expect(accepted(outcome(ten, { 2: 'x' })).echo.stray).toBe(1);
    expect(rejected(outcome(ten, { 2: 'x', 6: 'x' })).reason).toBe('echo-mismatch');
  });

  it('counts isolated neighbour echoes against the limit', () => {
    expect(rejected(outcome(forty, { 5: 'Word6', 10: 'Word11', 20: 'Word19' }))).toMatchObject({
      reason: 'echo-mismatch',
      echo: { neighbour: 3, stray: 0 },
    });
    expect(accepted(outcome(forty, { 5: 'Word6', 20: 'x' })).echo).toEqual({
      own: 38,
      neighbour: 1,
      stray: 1,
    });
  });

  it('reads both sides of the echo the same way', () => {
    const { body, units } = lineUnits([
      '"Leave it,"',
      '[excited] Run, you fools.',
      'Mr. Fedgewick left.',
      'well-known to all.',
      "'Tis late.",
      'Don’t go.',
      "Can't stay.",
      'He ran.',
      'He hid.',
    ]);
    const echoes = ['Leave', 'Run', 'mr', 'well-known', '’Tis', "DON'T", 'Can’t', 'He', 'He'];
    const u = echoes.map((w, i): Entry => [i + 1, w, 'a']);
    expect(accepted(rebuild(body, units, u)).echo).toEqual({ own: 9, neighbour: 0, stray: 0 });
  });

  it.each([1, -1])('rejects a 10-unit shift of %i on Coalfall that no evidence sees', (d) => {
    const { units, reply } = coalfall;
    const from = units.findIndex(
      (_, i) => i > 0 && i + 10 < units.length && units.slice(i, i + 10).every((u) => !u.evidence),
    );
    expect(from).toBeGreaterThan(0);
    const u = reply.map((entry, i): Entry =>
      i >= from && i < from + 10 ? [entry[0], reply[i - d][1], reply[i - d][2]] : entry,
    );
    expect(rejected(rebuild(coalfallBody, units, u))).toMatchObject({
      reason: 'shifted',
      evRun: { shifted: false },
    });
  });
});

describe('rehydrateUnitsStage2 evidence shift (EV-RUN)', () => {
  const { units, speakers, reply } = coalfall;
  /* A 10-unit run takes its neighbours' speakers; the echoes stay correct. */
  const shiftedAt = (from: number, d: number): Entry[] =>
    reply.map((entry, i): Entry =>
      i >= from && i < from + 10 ? [entry[0], entry[1], speakers[i - d]!] : entry,
    );
  const changedEvidence = (from: number, d: number, length = 10): number =>
    units.filter(
      (u, i) => u.evidence && i >= from && i < from + length && speakers[i - d] !== speakers[i],
    ).length;
  const starts = Array.from({ length: units.length - 11 }, (_, i) => i + 1);

  /* The changed units whose own answer moved to another entry of the run: a
     unit on the run's far edge hands its answer to nobody. */
  const visible = (from: number, d: number): number =>
    changedEvidence(from, d) - changedEvidence(d === 1 ? from + 9 : from, d, 1);

  it.each([1, -1])('rejects a 10-unit shift of %i that changes two evidence units', (d) => {
    const from = starts.find((s) => visible(s, d) >= 2)!;
    expect(changedEvidence(from, d)).toBeGreaterThanOrEqual(2);
    const result = rejected(rebuild(coalfallBody, units, shiftedAt(from, d)));
    expect(result).toMatchObject({
      reason: 'shifted',
      evRun: { shifted: true, offset: d },
      echo: { neighbour: 0, stray: 0 },
    });
    expect(result.evRun!.atUnit).toBeGreaterThanOrEqual(from + 1);
    expect(result.evRun!.atUnit).toBeLessThanOrEqual(from + 10);
  });

  it('blind spot: accepts a 10-unit shift that changes at most one evidence unit', () => {
    const from = starts.find((s) => changedEvidence(s, 1) <= 1)!;
    expect(changedEvidence(from, 1)).toBeLessThanOrEqual(1);
    const u = shiftedAt(from, 1);
    expect(u).not.toEqual(reply);
    expect(accepted(rebuild(coalfallBody, units, u)).evRun.shifted).toBe(false);
  });
});

describe('renderUnitLines', () => {
  it('numbers one unit per line, blank between paragraphs, tags kept', () => {
    const body = '“Leave it,” said Wren.\n\nThe kettle had already boiled [emphatic] twice.';
    const units = buildStage2Units(body, roster, conventionsFor('en')!);

    expect(renderUnitLines(body, units)).toBe(
      '1: “Leave it,”\n2: said Wren.\n\n3: The kettle had already boiled [emphatic] twice.',
    );
  });
});

describe('orderRosterByMentions', () => {
  type Entry = { id: string; name: string; aliases?: string[] };
  const order = (cast: Entry[], text: string) =>
    orderRosterByMentions(cast, text, conventionsFor('en')!).map((c) => c.id);

  it('puts a character named three times before one named once', () => {
    const cast = [
      { id: 'bliss', name: 'Bliss' },
      { id: 'marcus', name: 'Marcus' },
    ];
    expect(order(cast, 'Bliss waved. Marcus ran. “Marcus!” Marcus did not stop.')).toEqual([
      'marcus',
      'bliss',
    ]);
  });

  it('counts a one-word mention of a two-word name', () => {
    const cast = [
      { id: 'bliss', name: 'Bliss' },
      { id: 'marcus-vale', name: 'Marcus Vale' },
    ];
    expect(order(cast, 'Vale sat down. Vale stood up. Bliss watched.')).toEqual([
      'marcus-vale',
      'bliss',
    ]);
  });

  it('counts an alias', () => {
    const cast = [
      { id: 'bliss', name: 'Bliss' },
      { id: 'marcus', name: 'Marcus', aliases: ['Rook'] },
    ];
    expect(order(cast, 'Rook nodded. Rook left. Bliss stayed.')).toEqual(['marcus', 'bliss']);
  });

  it('does not count a name inside a longer word', () => {
    const cast = [
      { id: 'bliss', name: 'Bliss' },
      { id: 'ann', name: 'Ann' },
    ];
    expect(order(cast, 'The Anniversary, the Anniversary. Bliss came.')).toEqual(['bliss', 'ann']);
  });

  it('counts a name two entries share for neither', () => {
    const cast = [
      { id: 'bliss', name: 'Bliss' },
      { id: 'tom-reed', name: 'Tom Reed' },
      { id: 'tom-hale', name: 'Tom Hale' },
    ];
    expect(order(cast, 'Tom, Tom, Tom. Bliss sighed.')).toEqual(['bliss', 'tom-reed', 'tom-hale']);
  });

  it('counts a name spelled with an apostrophe, either glyph', () => {
    const cast = [
      { id: 'keiko', name: 'Keiko' },
      { id: 'obrien', name: 'O’Brien' },
    ];
    expect(order(cast, "O'Brien sat. O’Brien stood. O'Brien’s hat fell. Keiko watched.")).toEqual([
      'obrien',
      'keiko',
    ]);
  });

  it('counts a two-letter name where it is capitalised', () => {
    const cast = [
      { id: 'bliss', name: 'Bliss' },
      { id: 'jo', name: 'Jo' },
    ];
    expect(order(cast, 'Jo ran. Jo hid. Bliss waited.')).toEqual(['jo', 'bliss']);
  });

  it('does not count the article of a name such as `The Captain`', () => {
    const cast = [
      { id: 'captain', name: 'The Captain' },
      { id: 'marlow', name: 'Marlow' },
    ];
    const text = 'The sea, the sky, the wind and the rain. Marlow spoke. Marlow left. Marlow slept.';
    expect(order(cast, text)).toEqual([
      'marlow',
      'captain',
    ]);
  });

  it.each(['Lady with the Dog', 'Man in Black', 'Voice on the Radio'])(
    'does not count the lowercase words of `%s`',
    (name) => {
      const cast = [
        { id: 'other', name },
        { id: 'marlow', name: 'Marlow' },
      ];
      const text =
        'With a nod, with care, with luck, with ease. In June it rained. In May it snowed. ' +
        'In fog. In sun. On Monday. On Friday. On foot. On time. Marlow spoke. Marlow left. Marlow slept.';
      expect(order(cast, text)).toEqual(['marlow', 'other']);
    },
  );

  it('still counts the capitalised words of such a name', () => {
    const cast = [
      { id: 'bliss', name: 'Bliss' },
      { id: 'lady', name: 'Lady with the Dog' },
    ];
    expect(order(cast, 'The Dog barked. The Dog ran. Bliss sighed.')).toEqual(['lady', 'bliss']);
  });

  it('keeps the order of ties and of characters the text never names', () => {
    const cast = [
      { id: 'quill', name: 'Quill' },
      { id: 'bliss', name: 'Bliss' },
      { id: 'marcus', name: 'Marcus' },
      { id: 'wren', name: 'Wren' },
    ];
    expect(order(cast, 'Marcus met Bliss.')).toEqual(['bliss', 'marcus', 'quill', 'wren']);
  });

  it('puts narrator first even when never named, and returns a new array', () => {
    const cast = [
      { id: 'bliss', name: 'Bliss' },
      { id: 'narrator', name: 'Narrator' },
      { id: 'marcus', name: 'Marcus' },
    ];
    const before = [...cast];
    expect(order(cast, 'Marcus spoke.')).toEqual(['narrator', 'marcus', 'bliss']);
    expect(cast).toEqual(before);
  });
});

/* One roster per language; the pairs are a name and the other ways the file
   writes it. Expected counts are counted from the fixture text, not computed. */
const castOf = (rows: Array<[string, string, ...string[]]>) =>
  rows.map(([id, name, ...aliases]) => ({ id, name, aliases }));

describe.each([
  [
    'zh',
    '../__fixtures__/the-coalfall-commission.zh.md',
    castOf([
      ['coalfall', '煤落'],
      ['maerin', '玛俐恩'],
      ['oduvan', '奥杜万', '奥杜万师傅'],
      ['pell', '佩尔·霍利斯', '佩尔'],
      ['wren', '蕊恩', '小雀'],
    ]),
    { coalfall: 6, maerin: 11, oduvan: 12, pell: 7, wren: 21 },
  ],
  [
    'ja',
    '../__fixtures__/the-coalfall-commission.ja.md',
    castOf([
      ['coalfall', 'コールフォール'],
      ['maerin', 'マエリン'],
      ['oduvan', 'オドゥヴァン', 'オドゥヴァン親方'],
      ['pell', 'ペル・ホリス', 'ペル'],
      ['wren', 'レン', 'スズメ'],
    ]),
    { coalfall: 6, maerin: 11, oduvan: 12, pell: 7, wren: 22 },
  ],
])('countRosterMentions on the %s Coalfall file', (lang, path, cast, expected) => {
  const text = parseText(read(path), {
    format: 'markdown',
    extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION,
  })
    .chapters.map((c) => c.body)
    .join('\n\n');

  it('counts every mention inside unspaced text', () => {
    expect(Object.fromEntries(countRosterMentions(cast, text, conventionsFor(lang)!))).toEqual(
      expected,
    );
  });
});

describe('countRosterMentions in unspaced text', () => {
  const count = (cast: ReturnType<typeof castOf>, text: string) =>
    Object.fromEntries(countRosterMentions(cast, text, conventionsFor('zh')!));

  it('does not also count a longer name as the shorter name inside it', () => {
    const cast = castOf([
      ['ming', '小明'],
      ['wang', '王小明'],
    ]);
    expect(count(cast, '王小明来了。王小明走了。小明看着。')).toEqual({ wang: 2, ming: 1 });
  });

  it('counts one part of a name joined by a middle dot', () => {
    expect(count(castOf([['pell', '佩尔·霍利斯']]), '霍利斯说。佩尔走了。佩尔·霍利斯笑了。')).toEqual({
      pell: 3,
    });
  });

  it('counts a Latin name written against Chinese characters, as a whole word only', () => {
    const cast = castOf([['ann', 'Ann']]);
    expect(count(cast, '然后Ann说。Anniversary那天。')).toEqual({ ann: 1 });
  });

  it('does not count a one-character name', () => {
    expect(count(castOf([['wang', '王']]), '国王说。王走了。')).toEqual({});
  });

  it('orders the roster by those counts', () => {
    const cast = castOf([
      ['bei', '贝林'],
      ['bu', '布兰'],
    ]);
    const ordered = orderRosterByMentions(cast, '然后布兰说，布兰走了。', conventionsFor('zh')!);
    expect(ordered.map((c) => c.id)).toEqual(['bu', 'bei']);
  });
});

describe('rehydrateUnitsStage2 splits in unspaced text', () => {
  const split = (line: string, start: string) => {
    const units: Stage2Unit[] = [
      { id: 1, start: 0, end: line.length, paragraph: 0, kind: 'speech', unspaced: true },
    ];
    const w = normaliseEcho(line, true)!;
    const result = rehydrateUnitsStage2(
      line,
      1,
      units,
      { u: [[1, w, 'narrator', { split: { start, who: 'narrator' } }]] },
      new Set(['narrator']),
    );
    return result.ok ? result.sentences.map((s) => s.text) : result.reason;
  };

  it.each([
    ['zh', '他走了，她却留下了。', '她却留下', ['他走了，', '她却留下了。']],
    ['zh', '他走了她却留下了。', '她却留下', ['他走了', '她却留下了。']],
    ['ja', '彼は去ったが彼女は残った。', '彼女は残', ['彼は去ったが', '彼女は残った。']],
  ])('places a %s split that starts mid-clause: %s', (_lang, line, start, parts) => {
    expect(split(line, start)).toEqual(parts);
  });

  it('ignores punctuation and tags in the copied characters', () => {
    expect(split('他走了她说，好吧。', '她说好')).toEqual(['他走了', '她说，好吧。']);
    expect(split('他走了[excited]她说好吧。', '她说好')).toEqual(['他走了', '她说好吧。']);
  });

  it.each(['「', '『', '（', '《'])('moves an opening %s with the second part', (mark) => {
    expect(split(`他说道${mark}把火浇了`, '把火浇')).toEqual(['他说道', `${mark}把火浇了`]);
  });

  it('rejects characters that occur twice, overlapping or not', () => {
    expect(split('他说好的好的。', '好的')).toBe('split-ambiguous');
    expect(split('他笑哈哈哈。', '哈哈')).toBe('split-ambiguous');
  });

  it('rejects characters that are absent, empty, or at the start of the line', () => {
    expect(split('他走了她留下。', '你好')).toBe('split-not-found');
    expect(split('他走了她留下。', '。')).toBe('split-not-found');
    expect(split('他走了她留下。', '他走')).toBe('split-not-found');
  });
});
