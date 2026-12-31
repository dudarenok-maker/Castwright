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
  echoStrayLimit,
  EV_RUN_LENGTH,
  findShiftRuns,
  mapFullSpeakersOntoUnits,
  normaliseEcho,
  normaliseSpeakerId,
  orderUnitEntries,
  rehydrateUnitsStage2,
  applyReviewMarks,
  type ReviewSentence,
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

describe('splitUnitSentences on Spanish and French titles (#6180)', () => {
  it.each([
    ['es', 'El Dr. Ruiz abrió la puerta.'],
    ['es', '¿Cómo está la Sra. Pérez con el Excmo. Sr. Vidal?'],
    ['es', 'Se lo dije a Vds. ayer mismo.'],
    ['fr', 'MM. Durand et Petit entrèrent chez Mme. Roux.'],
    ['fr', 'La maison Roux et Cie. ferma ses portes.'],
    ['es', 'Aquel día Mr. Brown, Mrs. Brown y Ms. Gray llegaron tarde.'],
    ['es', 'Lo firmó el Exmo. Vidal ante la Exma. Diputación.'],
    ['fr', 'Alors Mr. Brown, Mrs. Brown et Ms. Gray arrivèrent.'],
  ])('keeps a %s title with what follows: %s', (lang, line) => {
    expect(pieces(line, lang)).toEqual([line]);
  });

  it.each([
    ['es', 'Gracias a Vds. Ahora me marcho.', ['Gracias a Vds.', 'Ahora me marcho.']],
    ['fr', 'Il signa pour Roux et Cie. Puis il partit.', ['Il signa pour Roux et Cie.', 'Puis il partit.']],
    ['fr', 'Il aime l’art. Elle aussi.', ['Il aime l’art.', 'Elle aussi.']],
  ])('still ends a %s sentence: %s', (lang, line, parts) => {
    expect(pieces(line, lang)).toEqual(parts);
  });

  it.each([
    ['es', '—Buenos días, Dr. —Pase usted.', ['—Buenos días, Dr.', '—Pase usted.']],
    ['es', '--Sí, Sr. -Pase usted.', ['--Sí, Sr.', '-Pase usted.']],
    ['es', '—Sí, Sr. ―Pase.', ['—Sí, Sr.', '―Pase.']],
    ['fr', '— Oui, Dr. — Entrez.', ['— Oui, Dr.', '— Entrez.']],
    ['fr', '– Oui, Dr. – Entrez.', ['– Oui, Dr.', '– Entrez.']],
  ])('does not join a %s title to a dash: %s', (lang, line, parts) => {
    expect(pieces(line, lang)).toEqual(parts);
  });

  it.each([
    ['en', 'Good day, Dr. —Come in.'],
    ['de', 'Guten Tag, Dr. – Kommen Sie herein.'],
  ])('keeps the %s title joined to a dash: %s', (lang, line) => {
    expect(pieces(line, lang)).toEqual([line]);
  });

  it('leaves the tables name matching reads without a list', () => {
    expect(conventionsFor('es')?.abbreviations).toBeUndefined();
    expect(conventionsFor('fr')?.abbreviations).toBeUndefined();
  });
});

describe('UNIT_LANGUAGES', () => {
  it('holds the languages the #6180 and #6593 comparisons switched on, per engine', () => {
    expect(UNIT_LANGUAGES).toEqual({
      local: ['en', 'de', 'es', 'fr', 'ja', 'zh', 'ru'],
      gemini: ['en', 'de', 'es', 'fr'],
      openai: ['en'],
    });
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
      const result = rehydrateUnitsStage2(body, 1, units, reply, []);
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
      [],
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
      [],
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

  it('reads a ‘ between two letters or digits as an apostrophe (#6648)', () => {
    expect(normaliseEcho('It‘s late.')).toBe("it's");
    expect(normaliseEcho('"We‘re')).toBe("we're");
  });

  it('keeps a ‘ that opens a quotation a quote mark', () => {
    expect(normaliseEcho('‘Stay,’ she said.')).toBe('stay');
    expect(normaliseEcho('No ‘buts’ today.')).toBe('no');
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
    ["a mark and a character that is not the unit's", '「且说那日天晴。」', '「却'],
  ])('counts %s as stray', (_, unit, echo) => {
    expect(zhClasses([unit], [echo])).toEqual(['stray']);
  });

  /* #6490: a punctuation echo the unit opens with names it, in zh/ja too. */
  it.each([
    ['a mark alone', '「且说那日天晴。」', '「'],
    ['two punctuation marks alone', '「『且说那日天晴。』」', '「『'],
  ])('counts %s the unit opens with as own', (_, unit, echo) => {
    expect(zhClasses([unit], [echo])).toEqual(['own']);
  });

  it('gives no line the marks a neighbour alone opens with', () => {
    expect(zhClasses(['「『且说那日天晴。』」', '原来是客人。'], ['「『', '「『'])).toEqual([
      'own',
      'stray',
    ]);
  });

  /* #6490, ported to unspaced text: one of the echo's two characters is right
     and in place. */
  it.each([
    ['zh', '且说那日天晴。', '且看'],
    ['zh', '且说那日天晴。', '却说'],
    ['ja', '「レンが帰った。」', 'レイ'],
  ])('counts a near %s echo as own: %s for %s', (_, unit, echo) => {
    expect(zhClasses([unit], [echo])).toEqual(['own']);
  });

  it.each([
    ['both characters wrong', '且说那日天晴。', '原来'],
    ['the right characters swapped', '且说那日天晴。', '说且'],
    ['one bare character that is not the start', '且说那日天晴。', '说'],
  ])('counts a near echo with %s as stray', (_, unit, echo) => {
    expect(zhClasses([unit], [echo])).toEqual(['stray']);
  });

  it.each([
    ['before', ['且听下回分解。', '且说那日天晴。', '原来是客人。'], ['且听', '且看', '原来']],
    ['after', ['原来是客人。', '且说那日天晴。', '且听下回分解。'], ['原来', '且看', '且听']],
  ])('makes a near echo silent when the unit %s is as near', (_, lines, echoes) => {
    expect(zhClasses(lines, echoes)).toEqual(['own', 'silent', 'own']);
  });

  it('counts a near echo that is a neighbour’s own as neighbour', () => {
    expect(zhClasses(['且看下回分解。', '且说那日天晴。'], ['且看', '且看'])).toEqual([
      'own',
      'neighbour',
    ]);
  });

  it('gives a spaced language no near echo', () => {
    expect(classes(['Leave it there.'], ['Lv'])).toEqual(['stray']);
    expect(classes(['Leave it there.'], ['L'])).toEqual(['stray']);
  });

  /* #6180: a one-character echo counts when it is the unit's first character and
     no unit beside it starts with it. */
  it.each([
    ['bare', '且说那日天晴。', '且'],
    ['behind the unit’s mark', '「且说那日天晴。」', '且'],
    ['behind another mark', '「且说那日天晴。」', '『且'],
    ['ja', '「レンが帰った。」', 'レ'],
  ])('counts a one-character echo, %s, as own', (_, unit, echo) => {
    expect(zhClasses([unit], [echo])).toEqual(['own']);
  });

  it.each([
    ['before', ['且听下回分解。', '且说那日天晴。', '原来是客人。'], ['且听', '且', '原来']],
    ['after', ['原来是客人。', '且说那日天晴。', '且听下回分解。'], ['原来', '且', '且听']],
  ])('counts a one-character echo the unit %s also starts with as stray', (_, lines, echoes) => {
    expect(zhClasses(lines, echoes)).toEqual(['own', 'stray', 'own']);
  });

  const starts = [...'且原却忽只次众遂正方那这先后今昔或若虽既'];
  const lines = starts.map((c) => `「${c}说那日天晴。」`);
  const echoes = starts.map((c) => `「${c}`);
  const rebuild = (sent: string[]) => {
    const { body, units } = unspaced(lines);
    const reply: Stage2UnitsOutput = { u: units.map((u, i) => [u.id, sent[i], 'narrator']) };
    return rehydrateUnitsStage2(body, 1, units, reply, []);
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

  it('counts the unit said‘Yes, its space missing, as own for the echo said', () => {
    expect(classes(['said‘Yes, at noon.’'], ['said'])).toEqual(['own']);
  });

  it.each([
    ['That’s‘enough’ for me.', "That's"],
    ['O‘Brien‘s boat left.', 'O‘Brien'],
  ])('counts %s, its ‘ glued to the word before, as own for %s (#6648)', (unit, echo) => {
    expect(classes([unit], [echo])).toEqual(['own']);
  });

  it.each(['It‘s', 'It’s', "It's"])(
    "counts an %s line's first word cut at its apostrophe as neighbour (#6648)",
    (word) => {
      expect(classes([`${word} late.`, 'Bravo two.'], ['Bravo', 'It'])).toEqual([
        'neighbour',
        'neighbour',
      ]);
    },
  );

  it("counts a neighbour's first word printed with ‘ as neighbour (#6648)", () => {
    expect(classes(['It‘s late.', 'Bravo two.'], ['Bravo', "It's"])).toEqual([
      'neighbour',
      'neighbour',
    ]);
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

  it('counts the leading tag of the line before or after as neighbour (#6648)', () => {
    expect(classes(['“[excited] Run!”', 'Bravo hid.'], ['Bravo', '[excited]'])).toEqual([
      'neighbour',
      'neighbour',
    ]);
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
const ROSTER = [...roster, { id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
const rebuild = (body: string, units: Stage2Unit[], u: Entry[]) =>
  rehydrateUnitsStage2(body, 7, units, stage2UnitsSchema.parse({ u }), ROSTER);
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

describe('rehydrateUnitsStage2 on a book that prints It‘s (#6648)', () => {
  const lines = [
    'It‘s raining on the pier.',
    'We‘re late for the ferry.',
    'It‘s the green boat.',
    'We‘re nearly there.',
  ];
  const { body, units } = lineUnits(lines);

  it.each(["'", '’', '‘'])('accepts echoes that write the apostrophe as %s', (mark) => {
    const u = ['It', 'We', 'It', 'We'].map((word, i): Entry => {
      const rest = word === 'It' ? 's' : 're';
      return [i + 1, `${word}${mark}${rest}`, 'narrator'];
    });
    const result = accepted(rebuild(body, units, u));
    expect(result.echo).toEqual({ own: 4, neighbour: 0, stray: 0 });
    expect(result.sentences.map((s) => s.text)).toEqual(lines);
  });
});

describe('rehydrateUnitsStage2 two swapped answers beside an It‘s line (#6648)', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `Word${i} stands here.`);

  it.each(['‘', '’', "'"])('rejects them as shifted when It%ss is echoed It', (mark) => {
    lines[20] = `“It${mark}s late.”`;
    lines[21] = '“Bravo, I hear.”';
    const { body, units } = lineUnits(lines);
    const u = lines.map((_, i): Entry => [i + 1, `Word${i}`, 'narrator']);
    u[20] = [21, 'Bravo', 'b'];
    u[21] = [22, 'It', 'a'];
    expect(rejected(rebuild(body, units, u))).toMatchObject({
      reason: 'shifted',
      detail: 'echo: units 21 and 22',
    });
  });
});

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

  it.each(['It‘s time', "It's time", 'It’s time'])(
    'finds the start %j in a line that prints It‘s (#6648)',
    (start) => {
      const { body, units } = lineUnits(['He waited. It‘s time, she thought.']);
      const result = accepted(
        rebuild(body, units, [[1, 'He', 'a', { split: { start, who: 'b' } }]]),
      );
      expect(result.sentences.map((s) => s.text)).toEqual([
        'He waited.',
        'It‘s time, she thought.',
      ]);
    },
  );

  it.each([
    ['Tom said‘Yes, at noon.', '‘Yes, at noon', ['Tom said', '‘Yes, at noon.']],
    [
      '“He told me‘never again’ and left,”',
      'never again',
      ['“He told me', '‘never again’ and left,”'],
    ],
  ])('splits %s at a ‘ glued to the word before it (#6648)', (line, start, parts) => {
    const { body, units } = lineUnits([line]);
    const result = accepted(
      rebuild(body, units, [[1, echoOf(body, units[0]), 'a', { split: { start, who: 'b' } }]]),
    );
    expect(result.sentences.map((s) => s.text)).toEqual(parts);
  });

  it('splits two such lines of one short call (#6648)', () => {
    const { body, units } = lineUnits(['Tom said‘Yes, at noon.', 'Ann said‘No, at one.']);
    const result = accepted(
      rebuild(body, units, [
        [1, 'Tom', 'a', { split: { start: '‘Yes, at noon', who: 'b' } }],
        [2, 'Ann', 'a', { split: { start: '‘No, at one', who: 'b' } }],
      ]),
    );
    expect(result.sentences.map((s) => s.text)).toEqual([
      'Tom said',
      '‘Yes, at noon.',
      'Ann said',
      '‘No, at one.',
    ]);
  });

  it('does not look again for a start that is twice in the line (#6648)', () => {
    const { body, units } = lineUnits(['He knew it‘s late, it’s true.']);
    const result = rebuild(body, units, [
      [1, 'He', 'a', { split: { start: "it's", who: 'b' } }],
    ]);
    expect(rejected(result).reason).toBe('split-ambiguous');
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
    ['ran', 'split-ambiguous'],
  ])('rejects the split start %s as %s', (start, reason) => {
    const result = withStart(start);
    expect(result.reason).toBe(reason);
    expect(result.evRun).not.toBeNull();
    expect(result.echo).toEqual({ own: 2, neighbour: 0, stray: 0 });
  });
});

describe('rehydrateUnitsStage2 a split that splits nothing (#6490)', () => {
  const { body, units } = lineUnits(['Alpha ran and ran home.', 'Bravo hid in the barn.']);
  const withSplit = (start: string, who = 'b', echo = 'Alpha') =>
    rebuild(body, units, [
      [1, echo, 'a', { split: { start, who } }],
      [2, 'Bravo', 'a'],
    ]);

  it.each([
    ['its own line starts there', 'Alpha ran', 'b'],
    ['the next line starts there', 'Bravo hid', 'b'],
    ['the next line starts there, in other case', 'bravo', 'b'],
    ['it runs from its own start into the next line', 'Alpha ran and ran home. Bravo', 'b'],
    ['both speakers are the same and the start is nowhere', 'in the sea', 'a'],
    ['both speakers are the same and the start is twice', 'ran', 'a'],
  ])('ignores the split when %s, and keeps the line’s own speaker', (_name, start, who) => {
    const result = accepted(withSplit(start, who));
    expect(result.splits).toBe(0);
    expect(result.sentences.map((s) => [s.characterId, s.text])).toEqual([
      ['a', 'Alpha ran and ran home.'],
      ['a', 'Bravo hid in the barn.'],
    ]);
    /* Ignored, not dropped as found nowhere. */
    expect(result.sentences.filter((s) => 'review' in s)).toEqual([]);
  });

  it('knows the next line starts there when that line prints It‘s (#6648)', () => {
    const { body: two, units: lines } = lineUnits(['Alpha ran home.', 'It‘s late.']);
    const result = accepted(
      rebuild(two, lines, [
        [1, 'Alpha', 'a', { split: { start: "It's late", who: 'b' } }],
        [2, "It's", 'a'],
      ]),
    );
    expect(result.splits).toBe(0);
    expect(result.sentences.filter((s) => 'review' in s)).toEqual([]);
  });

  it('knows the next line starts there across a glued ‘ (#6648)', () => {
    const { body: two, units: lines } = lineUnits(['Alpha ran home.', 'Come‘now, he said.']);
    const result = accepted(
      rebuild(two, lines, [
        [1, 'Alpha', 'a', { split: { start: 'Come now', who: 'b' } }],
        [2, 'Come', 'a'],
      ]),
    );
    expect(result.splits).toBe(0);
    expect(result.sentences.filter((s) => 'review' in s)).toEqual([]);
  });

  it('does not take a start longer than a short next line for that line’s start', () => {
    const { body: short, units: two } = lineUnits(['Alpha ran and ran home.', '“No.”']);
    const u: Entry[] = [
      [1, 'Alpha', 'a', { split: { start: 'No where to', who: 'b' } }],
      [2, 'No', 'a'],
    ];
    expect(accepted(rebuild(short, two, u)).sentences.filter((s) => 'review' in s)).toHaveLength(1);
  });

  it('still rejects a start that is twice in the line', () => {
    expect(rejected(withSplit('ran')).reason).toBe('split-ambiguous');
  });

  it('still rejects a drifted reply that carries such a split', () => {
    const many = synthetic(10);
    const u = many.reply.map((entry, i): Entry => [entry[0], `Word${(i + 1) % 10}`, 'a']);
    u[0] = [1, 'Word1', 'a', { split: { start: 'Word0', who: 'b' } }];
    expect(rejected(rebuild(many.body, many.units, u)).reason).toBe('shifted');
  });
});

describe('rehydrateUnitsStage2 a split found nowhere (#6490)', () => {
  const lost = { split: { start: 'in the sea', who: 'b' } };
  const withLost = (count: number, at: number[]) => {
    const set = synthetic(count);
    const u = set.reply.map((entry, i): Entry => (at.includes(i) ? [i + 1, entry[1], 'a', lost] : entry));
    return rebuild(set.body, set.units, u);
  };

  it('keeps the line whole with its own speaker, and marks it for review', () => {
    const result = accepted(withLost(10, [3]));
    expect(result.splits).toBe(0);
    expect(result.sentences[3]).toMatchObject({ characterId: 'a', text: 'Word3 was said.' });
    expect(result.sentences.filter((s) => 'review' in s)).toEqual([result.sentences[3]]);

    applyReviewMarks(result.sentences);
    expect(result.sentences[3].confidence).toBe(0.5);
    expect(result.sentences[2].confidence).toBe(0.9);
    expect(result.sentences.filter((s) => 'review' in s)).toEqual([]);
  });

  it('only ever lowers the confidence of a marked line', () => {
    const marked = (confidence?: number) => ({
      id: 1,
      chapterId: 1,
      characterId: 'a',
      text: 'Word was said.',
      ...(confidence === undefined ? {} : { confidence }),
      review: 'split' as const,
    });
    const lines = [marked(0.3), marked()];
    applyReviewMarks(lines);
    expect(lines.map((line) => line.confidence)).toEqual([0.3, 0.5]);
  });

  it('accepts as many as 5% of the lines and rejects one more', () => {
    expect(accepted(withLost(40, [3, 9])).sentences).toHaveLength(40);
    expect(rejected(withLost(40, [3, 9, 20]))).toMatchObject({ reason: 'split-not-found' });
    expect(rejected(withLost(10, [3, 5]))).toMatchObject({ reason: 'split-not-found' });
  });

  it('still rejects a drifted reply that carries one', () => {
    const many = synthetic(10);
    const u = many.reply.map((entry, i): Entry => [entry[0], `Word${(i + 1) % 10}`, 'a']);
    u[4] = [5, 'Word5', 'a', lost];
    expect(rejected(rebuild(many.body, many.units, u)).reason).toBe('shifted');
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

  it.each(['Narrator', 'narrator ', 'Stranger'])('counts %j as unknown', (who) => {
    const u = first([1, 'Word0', who]);
    expect(accepted(rebuild(short.body, short.units, u)).unknownSpeakers).toBe(1);
  });

  it('leaves a blank speaker as empty-speaker', () => {
    const u = strangers(limit + 1);
    u[limit + 1] = [u[limit + 1][0], u[limit + 1][1], ' '];
    expect(rejected(rebuild(coalfallBody, units, u)).reason).toBe('empty-speaker');
  });
});

describe('rehydrateUnitsStage2 shortened speaker ids (#6489)', () => {
  const person = (id: string, name: string, ...aliases: string[]) => ({ id, name, aliases });
  const CAST = [
    person('narrator', 'Tamsin Vell', 'Tam'),
    person('harriet-smith', 'Harriet Smith'),
    person('noah-claypole', 'Noah Claypole'),
    person('mrs-adeline-archer', 'Mrs. Adeline Archer'),
    person('newland-archer', 'Newland Archer'),
    person('old-man-gorse', 'Old Man Gorse', 'The Old Man of the Quay'),
    person('elsie-lark', 'Elsie Lark', "Noah's mother"),
    person('unknown-male', 'Unknown male'),
    person('анна-орлова', 'Анна Орлова', 'Пётрова'),
    person('林晓梅', '林晓梅', '小梅'),
  ];
  const short = synthetic(10);
  const rebuildWith = (cast: typeof CAST, u: Entry[], units = short.units) =>
    accepted(rehydrateUnitsStage2(short.body, 7, units, stage2UnitsSchema.parse({ u }), cast));
  const speakerOf = (who: string, cast = CAST) => {
    const result = rebuildWith(cast, [[1, 'Word0', who], ...short.reply.slice(1)]);
    return [result.sentences[0].characterId, result.unknownSpeakers];
  };

  it.each([
    ['harriet', 'harriet-smith'],
    ['Harriet-Smith', 'harriet-smith'],
    ['claypole', 'noah-claypole'],
    ['mrs-archer', 'mrs-adeline-archer'],
    ['adeline', 'mrs-adeline-archer'],
    ['gorse', 'old-man-gorse'],
    ['tam', 'narrator'],
    ['vell', 'narrator'],
    ['анна', 'анна-орлова'],
    ['пётрова', 'анна-орлова'],
    ['小梅', '林晓梅'],
  ])('reads %j as %s, the one member it fits', (who, id) => {
    expect(speakerOf(who)).toEqual([id, 0]);
  });

  it.each([
    'archer', // two people
    'noah', // Noah Claypole, and in `Noah's mother`
    'mrs', // a title, though one member alone has it
    'the-old-man', // titles and articles alone
    'mr-archer', // nobody has that title
    'harriet-claypole', // words of two different people
    'narr', // part of a word
    '林', // part of a word
    'unknown-female',
    'stranger',
  ])('leaves %j as it is and counts it unknown', (who) => {
    expect(speakerOf(who)).toEqual([who, 1]);
  });

  it('never reads an unknown bucket or the narrator as another member', () => {
    const cast = [person('quill', 'Quill', 'Unknown female', 'The Narrator')];
    expect(speakerOf('unknown-female', cast)).toEqual(['unknown-female', 1]);
    expect(speakerOf('Narrator', cast)).toEqual(['Narrator', 1]);
    expect(speakerOf('narrator', cast)).toEqual(['narrator', 0]);
  });

  it('keeps an exact id, though the same words are part of another name', () => {
    const cast = [...CAST, person('harriet', 'Harriet')];
    expect(speakerOf('harriet', cast)).toEqual(['harriet', 0]);
  });

  it('does not take the owner in a possessive alias for that member', () => {
    const cast = CAST.filter((c) => c.id !== 'noah-claypole');
    expect(speakerOf('noah', cast)).toEqual(['noah', 1]);
    expect(speakerOf('mother', cast)).toEqual(['mother', 1]);
  });

  it.each([
    ['sam', 'sam-brace-s-wife', "Sam Brace's Wife"],
    ['therese', 'therese-de-vitre-s-father', "Thérèse De Vitré's Father"],
    ['harriet', 'quill', "Harriet Smith's mother"],
    ['smith', 'quill', "Harriet Smith's mother"],
    ['harriet', 'quill', 'Friend of Harriet'],
    ['james', 'quill', "James' wife"],
    ['collins', 'mr-collins-father', 'Mr Collins Father'],
    ['harriet', 'harriet-s-spaniel', "Harriet's Spaniel"], // the id has lost the apostrophe
    ['walter', 'quill', 'The Walter Cousin'],
    ['walter', 'quill', 'Walter Cousin'], // ends in a relation
    ['cheshire', 'quill', 'The Cheshire Cat'],
    ['tom', 'toms-ferryman', 'Tom‘s Ferryman'], // #6648
    ['james', 'quill', 'James‘ Boat'],
  ])('does not take %j for the %s, known as %j', (who, id, alias) => {
    expect(speakerOf(who, [person(id, alias)])).toEqual([who, 1]);
  });

  it.each([
    ['madame', 'Madame Olenska'],
    ['monsieur', 'Hercule Poirot'],
    ['signora', 'Signora Bertolini'],
    ['admiral', 'Admiral Crawford'],
    ['brother', 'Brother Cadfael'],
    ['sister', 'Sister Clodagh'],
    ['nurse', 'Nurse Thingummy'],
    ['husband', "Angela's Husband"],
    ['male', 'Unknown male'],
    ['unknown', 'Unknown male'],
    ['van', 'Luther Van Dross'],
    ['weston', 'Mr. Weston'], // a surname behind a title is shared by a family
    ['stanfort', 'M. Stanfort'],
    ['e', 'Mr. E.'],
    ['k', 'Josef K'], // an initial
  ])('leaves %j, which is no name of the member %j', (who, name) => {
    expect(speakerOf(who, [person('quill', name)])).toEqual([who, 1]);
  });

  it.each([
    ['waiter', 'The Waiter'], // a whole alias, its article aside
    ['the-waiter', 'The Waiter'],
    ['admiral', 'Admiral'],
    ['mr-weston', 'Mr. John Weston'],
    ['frank', 'Mr. Frank Churchill'],
    ['samuel', 'Samuel S. Smith'], // an initial, not a possessive
  ])('reads %j as the one member known as %j', (who, name) => {
    expect(speakerOf(who, [person('quill', name)])).toEqual(['quill', 0]);
  });

  it('takes a middle initial for no possessive', () => {
    const cast = [
      person('samuel-s-smith', 'Samuel S. Smith'),
      person('samuel-jones', 'Samuel Jones'),
    ];
    expect(speakerOf('samuel', cast)).toEqual(['samuel', 1]);
  });

  /* A form that cannot name its member by part still makes that part doubtful. */
  it.each([
    ['weston', person('mr-weston', 'Mr. Weston', 'Weston'), person('mrs-weston', 'Mrs. Weston')],
    ['collins', person('mr-collins', 'Mr. Collins', 'Collins'), person('quill', 'Mr Collins Father')],
    ['lady', person('quill', 'The Lady'), person('lady-otway', 'Lady Otway')],
  ])('leaves %j, which two members have, though only one may match it', (who, a, b) => {
    expect(speakerOf(who, [a, b])).toEqual([who, 1]);
  });

  /* A member a form cannot name still has its words: leaving them out would hand the
     name to whoever is left. */
  it.each([
    ['anne', person('anne-of-cleves', 'Anne of Cleves'), person('anne-boleyn', 'Anne Boleyn')],
    ['james', person('james-fingers-malone', "James 'Fingers' Malone"), person('james-carter', 'James Carter')],
    ['tom', person('quill', "Tom (Harriet's brother)"), person('tom-jones', 'Tom Jones')],
    ['vicar', person('vicar-of-st-peter-s', "Vicar of St Peter's"), person('the-vicar', 'The Vicar')],
    [
      'solicitor',
      person('brenda-s-solicitor', "Brenda's Solicitor"),
      person('the-soliciter', 'The Soliciter', 'The Solicitor'),
    ],
    ['sam', person('sam-brace', 'Sam Brace'), person('sam-brace-s-wife', "Sam Brace's Wife")],
  ])('leaves %j, which two members have, one of them in a description', (who, a, b) => {
    expect(speakerOf(who, [a, b])).toEqual([who, 1]);
  });

  it('counts the words of an id that no name or alias spells', () => {
    const cast = [person('tom-gorse', 'Tom'), person('ann-gorse', 'Ann Gorse')];
    expect(speakerOf('gorse', cast)).toEqual(['gorse', 1]);
  });

  it('does not reach the narrator through its id', () => {
    expect(speakerOf('the-narrator')).toEqual(['the-narrator', 1]);
  });

  it('resolves split.who too', () => {
    const u: Entry[] = [
      [1, 'Word0', 'harriet', { split: { start: 'said', who: 'gorse' } }],
      ...short.reply.slice(1),
    ];
    const result = rebuildWith(CAST, u);
    expect(result.sentences.slice(0, 2).map((s) => s.characterId)).toEqual([
      'harriet-smith',
      'old-man-gorse',
    ]);
    expect(result.unknownSpeakers).toBe(0);
  });

  /* #6593: the roster and the reply may write one name in different alphabets. */
  const RU_CAST = [
    person('колобов', 'Аркадий Колобов'),
    person('жанна-щукина', 'Жанна Щукина'),
    person('mikhail-tsvetkov', 'Mikhail Tsvetkov'),
  ];

  it.each([
    ['kolobov', 'колобов'],
    ['arkadiy', 'колобов'],
    ['zhanna-shchukina', 'жанна-щукина'],
    ['kолобов', 'колобов'], // a Latin k
    ['цветков', 'mikhail-tsvetkov'],
    ['михаил-цветков', 'mikhail-tsvetkov'],
  ])('reads %j as %s across the two alphabets', (who, id) => {
    expect(speakerOf(who, RU_CAST)).toEqual([id, 0]);
  });

  it('leaves a name two members romanise alike, and keeps what matches as written', () => {
    const cast = [person('quill', 'Пётр Сёмин'), person('nib', 'Павел Семин')];
    expect(speakerOf('semin', cast)).toEqual(['semin', 1]);
    expect(speakerOf('сёмин', cast)).toEqual(['quill', 0]);
  });

  it('judges a romanised word generic by the word as it was written', () => {
    const cast = [person('quill', 'Ю. Орехов')];
    expect(speakerOf('orekhov', cast)).toEqual(['quill', 0]);
    expect(speakerOf('yu', cast)).toEqual(['yu', 1]); // the initial `ю`
  });

  it('never reads a fixed id written with a Cyrillic letter as a member', () => {
    const cast = [person('quill', 'Quill', 'Narrator')];
    expect(speakerOf('narrаtor', cast)).toEqual(['narrаtor', 1]);
  });

  it('leaves a Cyrillic name that no member of an English cast has', () => {
    expect(speakerOf('колобов')).toEqual(['колобов', 1]);
  });

  it('accepts a reply that names a Cyrillic cast in Latin letters on every line', () => {
    const u = short.reply.map(([n, w]): Entry => [n, w, 'kolobov']);
    const result = rebuildWith(RU_CAST, u);
    expect(result.unknownSpeakers).toBe(0);
    expect(result.sentences.every((s) => s.characterId === 'колобов')).toBe(true);
  });

  /* #6593: a Russian title, rank, relation or role is no personal name, in either alphabet. */
  it.each([
    ['капитан', 'Капитан Орлов'],
    ['kapitan', 'Капитан Орлов'],
    ['господин', 'Господин Орлов'],
    ['уэстон', 'Миссис Уэстон'], // a surname behind a title is shared by a family
    ['ueston', 'Миссис Уэстон'],
    ['мать', 'Мать Веры'],
    ['mat', 'Мать Веры'],
    ['веры', 'Мать Веры'], // the name after a relation says whose
    ['тётя', 'Тётя Маша'],
    ['тетя', 'Тётя Маша'],
    ['старик', 'Старик Ефим'],
  ])('leaves %j, which is no name of the Russian member %j', (who, name) => {
    expect(speakerOf(who, [person('quill', name)])).toEqual([who, 1]);
  });

  /* The id is romanised and no name spells it, so it is a form of its own. */
  it.each([
    ['kapitan', 'kapitan-orlov', 'Капитан Орлов'],
    ['mat', 'mat-very', 'Мать Веры'],
    ['very', 'mat-very', 'Мать Веры'],
    ['missis', 'missis-ueston', 'Миссис Уэстон'],
    ['ueston', 'missis-ueston', 'Миссис Уэстон'],
  ])('leaves %j, though the member %j spells it in the id', (who, id, name) => {
    expect(speakerOf(who, [person(id, name)])).toEqual([who, 1]);
  });

  it.each([
    ['капитан-орлов', 'Капитан Орлов'],
    ['kapitan-orlov', 'Капитан Орлов'],
    ['орлов', 'Капитан Орлов'],
    ['orlov', 'Капитан Орлов'],
    ['мать-веры', 'Мать Веры'],
    ['mat-very', 'Мать Веры'],
    ['маша', 'Тётя Маша'], // no genitive follows an aunt
    ['орлов', 'Аркадий Орлов'],
    ['mat', 'Mat Orlov'], // romanised Russian words count for a member written in Cyrillic
  ])('reads %j as the one Russian member known as %j', (who, name) => {
    expect(speakerOf(who, [person('quill', name)])).toEqual(['quill', 0]);
  });

  it('rejects a reply that gives another captain\'s lines to a bare `kapitan`', () => {
    const cast = [person('kapitan-orlov', 'Капитан Орлов'), person('vera', 'Вера')];
    const u = short.reply.map(([n, w], i): Entry => [n, w, i < 2 ? 'kapitan' : 'vera']);
    const result = rehydrateUnitsStage2(short.body, 7, short.units, stage2UnitsSchema.parse({ u }), cast);
    expect(rejected(result)).toMatchObject({ reason: 'unknown-speaker', unknownSpeakers: 2 });
  });

  /* #6593: the Russian words leave a German, French or Spanish name alone. */
  it.each([
    ['könig', 'Der König'],
    ['capitaine', 'Le Capitaine'],
    ['capitán', 'El Capitán'],
    ['nina', 'Nina Weber'],
    ['franz', 'Franz König'],
    ['könig', 'Franz König'],
  ])('reads %j as the one member known as %j', (who, name) => {
    expect(speakerOf(who, [person('quill', name)])).toEqual(['quill', 0]);
  });

  it.each([
    ['горничная', 'Горничная Даша'],
    ['прапорщик', 'Прапорщик Сидоров'],
    ['комиссар', 'Комиссар Волков'],
    ['мачеха', 'Мачеха Инга'],
    ['прокурор', 'Прокурор Волков'],
    ['prokuror', 'Прокурор Волков'],
    ['орлова', 'Младший брат Орлова'], // a relation behind another word says whose too
    ['orlova', 'Младший брат Орлова'],
    ['князь', 'Иван Князь'],
    ['лейтенант', 'Старший лейтенант'],
    ['старший', 'Старший лейтенант'],
    ['петин', 'Дядя Петин друг'], // the genitive stands before the relation
  ])('leaves %j, which may be somebody other than the member %j', (who, name) => {
    expect(speakerOf(who, [person('quill', name)])).toEqual([who, 1]);
  });

  it.each([
    ['nina', 'Нина Петрова'],
    ['нина', 'Нина Петрова'],
    ['франц', 'Франц Король'],
    ['frants', 'Франц Король'],
    ['иван', 'Иван Князь'], // the surname is a title word, the first name is not
    ['даша', 'Горничная Даша'],
    ['младший-брат-орлова', 'Младший брат Орлова'],
  ])('still reads %j as the one Russian member %j', (who, name) => {
    expect(speakerOf(who, [person('quill', name)])).toEqual(['quill', 0]);
  });

  /* #6593: a Russian name that ends in a listed word, behind an adjective or ending in a
     relation, is a description. */
  it.each([
    ['больной', 'Больной ребёнок'],
    ['bolnoy', 'Больной ребёнок'],
    ['военный', 'Военный врач'],
    ['voennyy', 'Военный врач'],
    ['пожилая', 'Пожилая женщина'],
    ['высокий', 'Высокий мужчина'],
    ['петров', 'Петров-сын'],
    ['petrov', 'Петров-сын'],
    ['петин', 'Петин друг'],
    ['ильин', 'Ильин отец'],
    ['koroleva', 'Анна Королёва'], // Latin letters cannot tell the surname from a queen
    ['королева', 'Королева Анна'],
  ])('leaves %j, which describes the member %j', (who, name) => {
    expect(speakerOf(who, [person('quill', name)])).toEqual([who, 1]);
  });

  it.each([
    ['bolnoy', 'bolnoy-rebenok', 'Больной ребёнок'],
    ['petrov', 'petrov-syn', 'Петров-сын'],
  ])('leaves %j, though the member %j spells it in the id', (who, id, name) => {
    expect(speakerOf(who, [person(id, name)])).toEqual([who, 1]);
  });

  it.each([
    ['королёва', 'Анна Королёва'],
    ['королёва', 'Капитан Королёва'],
    ['кузина', 'Анна Кузина'],
    ['kuzina', 'Анна Кузина'],
  ])('reads the surname %j as the one Russian member %j', (who, name) => {
    expect(speakerOf(who, [person('quill', name)])).toEqual(['quill', 0]);
  });

  it('counts a member as written in Cyrillic when only an alias is', () => {
    const cast = [person('kapitan-orlov', 'The Stranger', 'Капитан Орлов')];
    expect(speakerOf('kapitan', cast)).toEqual(['kapitan', 1]);
  });

  it('compares tag evidence with the resolved id', () => {
    const who = (i: number) => (i % 2 ? 'claypole' : 'harriet');
    const units = short.units.map((unit, i) => ({
      ...unit,
      evidence: i % 2 ? 'harriet-smith' : 'noah-claypole',
    }));
    const u = short.reply.map(([n, w], i): Entry => [n, w, who(i)]);
    const result = rehydrateUnitsStage2(short.body, 7, units, stage2UnitsSchema.parse({ u }), CAST);
    expect(rejected(result).reason).toBe('shifted');
  });
});

describe('classifyEchoes of a line that opens with punctuation (#6490)', () => {
  it.each([
    ['“Leave it,”', '“'],
    ['«Reste ici.»', '«'],
    ['¿Vienes mañana?', '¿'],
    ['—Ya voy.', '—'],
    ['... and then nothing.', '...'],
  ])('counts the unit %s as own for the echo %s', (unit, echo) => {
    expect(classes([unit, 'He left.'], [echo, 'He'])).toEqual(['own', 'own']);
  });

  const quoted = (count: number) => Array.from({ length: count }, (_, i) => `“Word${i}.”`);
  const marked = (lines: string[]) => lines.map((line) => (line.startsWith('“') ? '“' : line.split(' ')[0]));
  const kinds = (lines: string[]) => classes(lines, marked(lines));

  it('counts a run of three such echoes neither way and a longer one as strays', () => {
    const narration = Array.from({ length: 12 }, (_, i) => `Line${i} was read.`);
    expect(kinds([...quoted(3), ...narration]).slice(0, 3)).toEqual(Array(3).fill('silent'));
    expect(kinds([...quoted(4), ...narration]).slice(0, 4)).toEqual(Array(4).fill('stray'));
  });

  it('counts them as strays when short runs make up more than a fifth of the lines', () => {
    const block = (i: number) => [`“Go${i}.”`, `“No${i}.”`, `Line${i} was read.`];
    const lines = Array.from({ length: 6 }, (_, i) => block(i)).flat();
    expect(kinds(lines).filter((k) => k === 'stray')).toHaveLength(12);
  });

  /* Two quoted lines, then a narrated one, `blocks` times, padded with narration to `total`. */
  const pairs = (blocks: number, total: number) => {
    const lines = Array.from({ length: blocks }, (_, i) => [
      `“Go${i}.”`,
      `“No${i}.”`,
      `Line${i} was read.`,
    ]).flat();
    while (lines.length < total) lines.push(`Pad${lines.length} was read.`);
    return kinds(lines).filter((k) => k === 'silent').length;
  };

  it('allows a fifth of the lines and no more', () => {
    expect(pairs(4, 40)).toBe(8);
    expect(pairs(5, 40)).toBe(0);
  });

  it('allows three in a call too short for its fifth to be three', () => {
    const lines = ['“Go.”', '“No.”', 'He left.', '“Now.”', 'She sat.', 'It rained.'];
    expect(kinds(lines).filter((k) => k === 'silent')).toHaveLength(2);
    expect(kinds(['“A.”', '“B.”', '“C.”', 'He left.']).slice(0, 3)).toEqual(Array(3).fill('silent'));
    expect(kinds(['“A.”', '“B.”', 'He left.', '“C.”', '“D.”']).filter((k) => k === 'stray')).toHaveLength(4);
  });

  it('rejects a long run of dialogue moved by one line that echoes only quote marks', () => {
    const lines = [...Array.from({ length: 24 }, (_, i) => `Line${i} was read.`), ...quoted(24)];
    const { body: long, units: many } = lineUnits(lines);
    const echoes = marked(lines);
    const u = many.map((_, i): Entry => [i + 1, echoes[i], i < 24 ? 'narrator' : i % 2 ? 'b' : 'a']);
    expect(rejected(rebuild(long, many, u)).reason).toBe('echo-mismatch');
  });

  it('stays a stray when the line does not open with it', () => {
    expect(classes(['He left.', '“Go.”'], ['“', 'Go'])).toEqual(['stray', 'own']);
    expect(classes(['“Go.”', 'He left.'], ['—', 'He'])).toEqual(['stray', 'own']);
  });

  /* Every second line is speech, so no quote echo has a neighbour that opens alike. */
  const { body, units } = lineUnits(
    Array.from({ length: 20 }, (_, i) => (i % 2 ? `Word${i} was said.` : `“Word${i}.”`)),
  );
  const marks: Entry[] = units.map((_, i): Entry => [i + 1, i % 2 ? `Word${i}` : '“', 'a']);

  it('accepts a reply that echoes the quote mark, leaving a silent echo out of the counts', () => {
    expect(accepted(rebuild(body, units, marks)).echo).toEqual({
      own: 20,
      neighbour: 0,
      stray: 0,
    });
  });

  it('still rejects the same reply moved by one line', () => {
    const u = marks.map((entry, i): Entry => [entry[0], (marks[i + 1] ?? entry)[1], 'a']);
    expect(rejected(rebuild(body, units, u)).reason).toBe('echo-mismatch');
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

describe('rehydrateUnitsStage2 opening marks of other languages (#6180)', () => {
  const split = (line: string, start: string) => {
    const { body, units } = lineUnits([line]);
    const w = normaliseEcho(line)!;
    const result = rehydrateUnitsStage2(
      body,
      1,
      units,
      { u: [[1, w, 'narrator', { split: { start, who: 'narrator' } }]] },
      [],
    );
    return result.ok ? result.sentences.map((s) => s.text) : result.reason;
  };

  it.each([
    ['Ana dudó, y Luis: ¿vienes o no?', 'vienes', ['Ana dudó, y Luis:', '¿vienes o no?']],
    ['Ana dudó, y Luis: ¡ven ya!', 'ven', ['Ana dudó, y Luis:', '¡ven ya!']],
    ['Paul dit «Venez avec moi', 'Venez', ['Paul dit', '«Venez avec moi']],
    ['Paul dit « Venez avec moi', 'Venez', ['Paul dit', '« Venez avec moi']],
    ['Er rief »Komm zu mir', 'Komm', ['Er rief', '»Komm zu mir']],
    ['Er rief „Komm zu mir', 'Komm', ['Er rief', '„Komm zu mir']],
    ['Er rief ‚Komm zu mir', 'Komm', ['Er rief', '‚Komm zu mir']],
    ['»Geh«, sagte er, »komm mit', 'komm mit', ['»Geh«, sagte er,', '»komm mit']],
    ['»Aber ich –«, sagte er, »komm mit', 'komm mit', ['»Aber ich –«, sagte er,', '»komm mit']],
    ['»Er rief ›Komm zu mir‹ und lief«', 'Komm', ['»Er rief', '›Komm zu mir‹ und lief«']],
    ['Il dit ‹ Venez avec moi', 'Venez', ['Il dit', '‹ Venez avec moi']],
    /* A repeated `»` carries a quotation on: the `«` behind a space still opens. */
    ['»Dijo la diosa: «Oh infeliz', 'Oh', ['»Dijo la diosa:', '«Oh infeliz']],
    [
      'Fin du discours. » Il ajouta : « Venez',
      'Venez',
      ['Fin du discours. » Il ajouta :', '« Venez'],
    ],
  ])('moves the opening mark with the second part: %s', (line, start, parts) => {
    expect(split(line, start)).toEqual(parts);
  });

  it.each([
    ['Er rief: »Geh«sagte er', 'sagte', ['Er rief: »Geh«', 'sagte er']],
    ['Il cria « Va »puis sortit', 'puis', ['Il cria « Va »', 'puis sortit']],
    ['»Geh« sagte er', 'sagte', ['»Geh«', 'sagte er']],
    ['»Aber ich –« sagte er leise', 'sagte er', ['»Aber ich –«', 'sagte er leise']],
    ['›Aber ich –‹ sagte er leise', 'sagte er', ['›Aber ich –‹', 'sagte er leise']],
  ])('keeps a closing guillemet with the first part: %s', (line, start, parts) => {
    expect(split(line, start)).toEqual(parts);
  });
});

describe('rehydrateUnitsStage2 a guillemet left open on an earlier line (#6180)', () => {
  it('does not make a later line’s opening mark a closing one', () => {
    const { body, units } = lineUnits(['« Un long discours', 'Puis il dit »Venez avec moi']);
    const result = rehydrateUnitsStage2(
      body,
      1,
      units,
      {
        u: [
          [1, 'Un', 'narrator'],
          [2, 'Puis', 'narrator', { split: { start: 'Venez', who: 'narrator' } }],
        ],
      },
      [],
    );
    expect(result.ok && result.sentences.map((s) => s.text)).toEqual([
      '« Un long discours',
      'Puis il dit',
      '»Venez avec moi',
    ]);
  });
});

describe('buildStage2Units, a quote opening inside a quotation (#6180)', () => {
  it.each([
    ['zh', '「他说：「快走！」我就走了。」'],
    ['ja', '「彼は言った：「早く行け！」私は去った。」'],
  ])('gives the inner opening mark to the %s sentence it opens', (lang, line) => {
    const units = texts(line, lang);
    expect(units.filter((u) => u.endsWith('「'))).toEqual([]);
    expect(units.some((u) => u.startsWith('「') && u !== units[0])).toBe(true);
    expect(units.join('')).toBe(line);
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
      /* Two speakers: a split between one person's own words is simply left out. */
      { u: [[1, w, 'narrator', { split: { start, who: 'unknown-male' } }]] },
      [{ id: 'unknown-male', name: 'Unknown male' }],
    );
    if (!result.ok) return result.reason;
    return result.sentences.map((s: ReviewSentence) => (s.review ? `review:${s.text}` : s.text));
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

  it('marks the line for review when the characters are absent or empty', () => {
    expect(split('他走了她留下。', '你好')).toEqual(['review:他走了她留下。']);
    expect(split('他走了她留下。', '。')).toEqual(['review:他走了她留下。']);
  });

  it('keeps the line, unmarked, when the characters are how it starts', () => {
    expect(split('他走了她留下。', '他走')).toEqual(['他走了她留下。']);
  });
});

describe('buildStage2Units, a tag inside a line (#6493)', () => {
  it.each([
    ['es', '—No lo sé —dijo Ana—. Mañana veremos.', ['—No lo sé', '—dijo Ana—.', 'Mañana veremos.']],
    ['fr', '— Je ne sais pas, dit Paul, nous verrons.', ['— Je ne sais pas,', 'dit Paul,', 'nous verrons.']],
  ])('%s gives the tag a unit of its own', (lang, body, expected) => {
    expect(texts(body, lang)).toEqual(expected);
    expect(unitsOf(body, lang).map((u) => u.kind)).toEqual(['speech', 'tag', 'speech']);
  });
});

describe('#6708 — a unit rebuilt from text with a tag beside its own space', () => {
  it('saves the two words apart', () => {
    const body = 'He was[emphatic]  very tired of it.';
    const units = buildStage2Units(body, roster, conventionsFor('en')!);
    const result = accepted(rebuild(body, units, [[1, 'He', 'narrator']]));
    expect(result.sentences.map((s) => s.text)).toEqual(['He was very tired of it.']);
  });
});
