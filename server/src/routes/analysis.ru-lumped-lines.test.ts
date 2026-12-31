import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildStage2Units } from '../analyzer/stage2-units.js';
import { conventionsFor } from '../analyzer/dialogue-structure/lang/index.js';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import { EMPTY_DEDUP_CONSTRAINTS } from '../analyzer/roster-dedup.js';
import type { CharacterOutput, SentenceOutput, Stage1Output } from '../handoff/schemas.js';
import { attributeChapterStage2, recoverNarratorLines, runStructureEngine } from './analysis.js';

/* #6841 — a full reply that returns a Russian line and its tag as one sentence. All the
   lines are invented. */

const CHARACTERS: CharacterOutput[] = [
  { id: 'vera', name: 'Вера', role: '', color: '#111111', gender: 'female' },
  { id: 'ignat', name: 'Игнат', role: '', color: '#222222', gender: 'male' },
];
const stage1Of = (characters: CharacterOutput[]): Stage1Output => ({
  characters,
  chapters: [{ id: 1, title: 'One' }],
});

type Answer = [text: string, characterId: string, extra?: Partial<SentenceOutput>];
const sentencesOf = (answers: Answer[]): SentenceOutput[] =>
  answers.map(([text, characterId, extra], i) => ({
    id: i + 1,
    chapterId: 1,
    characterId,
    text,
    confidence: 0.9,
    ...extra,
  }));

/** A chapter of these lines, one paragraph each. The tag that recovers the line before it
    stands in that line's paragraph, as a line is not taken across a paragraph break (#6898). */
const chapterOf = (lines: string[]) =>
  lines.join('\n\n').replace(/\n\n(?=Игнат ответил|dijo Berrin)/g, ' ');

/** The structure engine's result for a chapter of these lines. */
function engine(lines: string[], answers: Answer[], language = 'ru', characters = CHARACTERS) {
  return runStructureEngine({
    sentences: sentencesOf(answers),
    body: chapterOf(lines),
    stage1: stage1Of(characters),
    conventions: conventionsFor(language)!,
  });
}
const PLAIN = 'Лодка качалась у берега.';
/** What becomes of one line that the model returned whole, in a book not told by an "I". */
const cut = (line: string, who = 'vera', text = line) =>
  engine([PLAIN, line], [[PLAIN, 'narrator'], [text, who]])
    .examined.sentences.slice(1)
    .map((s) => [s.characterId, s.text]);

describe('ru: a line returned in one sentence is cut where speech and narration meet (#6841)', () => {
  it.each<[string, string, string[][]]>([
    [
      'one tag',
      '— Идём, — сказала Вера.',
      [['vera', '— Идём,'], ['narrator', '— сказала Вера.']],
    ],
    [
      'a tag in the middle, and speech again',
      '— Идём, — сказала Вера. — Уже поздно.',
      [['vera', '— Идём,'], ['narrator', '— сказала Вера.'], ['vera', '— Уже поздно.']],
    ],
    [
      'two tags',
      '— Снег! — сказала Вера. — Бегом! — Она схватила санки. — Кто первый?',
      [
        ['vera', '— Снег!'],
        ['narrator', '— сказала Вера.'],
        ['vera', '— Бегом!'],
        ['narrator', '— Она схватила санки.'],
        ['vera', '— Кто первый?'],
      ],
    ],
    [
      'a quotation that is only a part of the speech',
      '— Это не «Чайка», — сказала Вера.',
      [['vera', '— Это не «Чайка»,'], ['narrator', '— сказала Вера.']],
    ],
  ])('%s', (_name, line, expected) => {
    expect(cut(line)).toEqual(expected);
  });

  it('cuts a sentence that starts with the narration', () => {
    const line = '— Идём, — сказала Вера. — Уже поздно.';
    const { sentences } = engine([line], [['— Идём,', 'vera'], ['— сказала Вера. — Уже поздно.', 'vera']])
      .examined;
    expect(sentences.map((s) => [s.characterId, s.text])).toEqual([
      ['vera', '— Идём,'],
      ['narrator', '— сказала Вера.'],
      ['vera', '— Уже поздно.'],
    ]);
  });

  it('cuts where the short format cuts', () => {
    const line = '— Идём, «Чайка» ждёт, — сказала Вера и встала. — Уже поздно!';
    const units = buildStage2Units(line, CHARACTERS, conventionsFor('ru')!);
    expect(cut(line).map(([, text]) => text)).toEqual(units.map((u) => line.slice(u.start, u.end)));
  });

  it("keeps the model's own characters, not the chapter's", () => {
    const text = 'Идем... - сказала Вера. - Ещё рано?';
    const pieces = cut('— Идём… — сказала Вера. — Еще рано?', 'vera', text);
    expect(pieces).toEqual([
      ['vera', 'Идем...'],
      ['narrator', '- сказала Вера.'],
      ['vera', '- Ещё рано?'],
    ]);
  });

  it('makes no piece without a word', () => {
    const line = '— Идём, — сказала Вера. — Уже поздно, — и встала.';
    expect(cut(line, 'vera', '— Идём, — сказала Вера. —')).toEqual([
      ['vera', '— Идём,'],
      ['narrator', '— сказала Вера. —'],
    ]);
    expect(cut('— Идём, — сказала Вера. — Уже поздно.', 'vera', '— Идём, —')).toEqual([
      ['vera', '— Идём, —'],
    ]);
  });

  it('puts a mark that the model split off with the narration behind it', () => {
    const line = '— Идём, — сказала Вера. — Уже поздно.';
    const { sentences } = engine([line], [['— Идём', 'vera'], [', — сказала Вера. — Уже поздно.', 'vera']])
      .examined;
    expect(sentences.map((s) => [s.characterId, s.text])).toEqual([
      ['vera', '— Идём'],
      ['narrator', ', — сказала Вера.'],
      ['vera', '— Уже поздно.'],
    ]);
  });

  it('reads an "I" inside a quotation of the narration as no teller', () => {
    expect(cut('— Идём, — сказала Вера и подумала: «Мне пора».')).toEqual([
      ['vera', '— Идём,'],
      ['narrator', '— сказала Вера и подумала: «Мне пора».'],
    ]);
  });

  it('leaves a voice cue beside a dash with the speech', () => {
    const line = '— Стой! [shouting] — сказала Вера. [sighs] — Уже поздно.';
    expect(cut(line)).toEqual([
      ['vera', '— Стой! [shouting]'],
      ['narrator', '— сказала Вера.'],
      ['vera', '[sighs] — Уже поздно.'],
    ]);
  });

  it('fills the speech of a line that the model gave to the narrator', () => {
    expect(cut('— Идём, — сказала Вера.', 'narrator')).toEqual([
      ['vera', '— Идём,'],
      ['narrator', '— сказала Вера.'],
    ]);
  });

  it('gives the tag of an "I" to the narrator in a book told by an "I"', () => {
    const plain = 'Я сидел у окна.';
    const line = '— Идём, — сказал я.';
    const { sentences } = engine([plain, line], [[plain, 'narrator'], [line, 'ignat']]).examined;
    expect(sentences.map((s) => [s.characterId, s.text])).toEqual([
      ['narrator', plain],
      ['ignat', '— Идём,'],
      ['narrator', '— сказал я.'],
    ]);
  });
});

it('ru: a book is told by an "I" when a third of its plain paragraphs are (#6841)', () => {
  const plain = [PLAIN, PLAIN, 'Я сидел у окна.'];
  const line = '— Идём, — сказал я.';
  const { sentences } = engine(
    [...plain, line],
    [...plain.map((p): Answer => [p, 'narrator']), [line, 'ignat']],
  ).examined;
  expect(sentences.at(-1)).toMatchObject({ characterId: 'narrator', text: '— сказал я.' });
});

describe('ru: ids and fields of the pieces (#6841)', () => {
  it('numbers the chapter anew and leaves the delivery with the speech', () => {
    const line = '— Идём, — сказала Вера. — Уже поздно.';
    const result = engine(
      [PLAIN, line, 'Она встала.'],
      [
        [PLAIN, 'narrator'],
        [line, 'vera', { emotion: 'angry', instruct: 'fast', vocalization: true, sceneBreakBefore: true }],
        ['Она встала.', 'narrator'],
      ],
    );
    const { sentences } = result.examined;
    expect(sentences.map((s) => s.id)).toEqual([1, 2, 3, 4, 5]);
    const delivery = { emotion: 'angry', instruct: 'fast', vocalization: true };
    expect(sentences[1]).toMatchObject({ ...delivery, sceneBreakBefore: true });
    expect(sentences[2]).toEqual({
      id: 3,
      chapterId: 1,
      characterId: 'narrator',
      priorCharacterId: 'vera',
      text: '— сказала Вера.',
      confidence: 0.9,
    });
    expect(sentences[3]).toMatchObject(delivery);
    expect(sentences[3]).not.toHaveProperty('sceneBreakBefore');
    /* Every list of the result has one entry a sentence. */
    expect(result.examined.reasons.map((r) => r.index)).toEqual([0, 1, 2, 3, 4]);
    expect(result.alignment.aligned.map((a) => a.sentence.text)).toEqual(sentences.map((s) => s.text));
  });
});

describe('ru: what stays whole, as before (#6841)', () => {
  it.each([
    ['a quotation behind a colon', '— А он мне: «Уходи», — сказал старик. — И ушёл сам.'],
    ['a quotation as the whole speech', '— «Уходи!» — сказал старик. — Так и было.'],
    ['a quotation that runs over the tag', '— «Уходи, — сказал старик, — и не возвращайся».'],
    ['one that was opened on an earlier line', '— Уходи, — сказал старик, — и не возвращайся».'],
    ['straight quotation marks', '— "Уходи, — сказал старик, — и не возвращайся".'],
    ['an "I" who tells it', '— Уходи! — закричал я. — И он ушёл.'],
    ['a bare verb in the present tense', '— А он мне: уходи, — говорит. — Я и ушёл.'],
    ['the same with an "I"', '— А я ему: уходи, — говорю. — Он и ушёл.'],
  ])('a retold dialogue: %s', (_name, line) => {
    const { sentences, reasons } = engine([PLAIN, line], [[PLAIN, 'narrator'], [line, 'vera']]).examined;
    expect(sentences.map((s) => [s.characterId, s.text])).toEqual([
      ['narrator', PLAIN],
      ['vera', line],
    ]);
    expect(reasons[1].reason).toBe('lumped');
  });

  it('cuts the tag in front of a retold dialogue', () => {
    const line = '— Ну вот, — сказала Вера. — «Уходи, — сказал старик, — и не возвращайся». — Он встал.';
    expect(cut(line)).toEqual([
      ['vera', '— Ну вот,'],
      ['narrator', '— сказала Вера.'],
      ['vera', '— «Уходи, — сказал старик, — и не возвращайся». — Он встал.'],
    ]);
  });

  it('the rest of a line that still holds narration is marked for review', () => {
    const line = '— Пора, — сказала Вера. — Он мне: «Уходи», — говорит. — Я и ушёл.';
    const { sentences, reasons, flags } = engine([PLAIN, line], [[PLAIN, 'narrator'], [line, 'vera']]).examined;
    expect(sentences.at(-1)).toMatchObject({
      characterId: 'vera',
      text: '— Он мне: «Уходи», — говорит. — Я и ушёл.',
      confidence: 0.65,
    });
    expect(reasons.at(-1)!.reason).toBe('lumped');
    expect(flags.map((f) => f.index)).toContain(sentences.length - 1);
  });

  it('an "I" in a quotation does not make the book told by one', () => {
    const plain = 'Вера прочла: «Я скоро вернусь».';
    const line = '— Уходи! — закричал я. — И он ушёл.';
    const { sentences } = engine([plain, line], [[plain, 'narrator'], [line, 'vera']]).examined;
    expect(sentences.at(-1)).toMatchObject({ characterId: 'vera', text: line });
  });

  it('a few paragraphs of an "I" do not make the book told by one', () => {
    const plain = [...Array(9).fill(PLAIN), 'Меня окликнул старик.'];
    const line = '— Уходи! — закричал я. — И он ушёл.';
    const { sentences } = engine(
      [...plain, line],
      [...plain.map((p): Answer => [p, 'narrator']), [line, 'vera']],
    ).examined;
    expect(sentences.at(-1)).toMatchObject({ characterId: 'vera', text: line });
  });

  it('a sentence whose words are not the chapter’s', () => {
    const line = '— Идём скорее к старой лодке, — сказала Вера. — Уже поздно.';
    const text = '— Идём скорее к старой лодке, — сказала Вера. — Уже очень поздно.';
    expect(cut(line, 'vera', text)).toEqual([['vera', text]]);
  });

  it('a sentence that ends in a full stop where the chapter has an ellipsis', () => {
    const text = '— Идём, — сказала Вера. — Уже поздно.';
    expect(cut('— Идём, — сказала Вера. — Уже поздно…', 'vera', text)).toEqual([['vera', text]]);
  });

  it('a repeated line that can be found in two places', () => {
    const line = '— Идём, — сказала Вера.';
    const between = 'Старая лодка медленно качалась у самого берега.';
    const text = 'Старая лодка медленно качалась у берега.';
    const { sentences, reasons } = engine([line, between, line], [[text, 'narrator'], [line, 'vera']])
      .examined;
    expect(sentences.map((s) => s.text)).toEqual([text, line]);
    expect(reasons[1].reason).toBe('lumped');
  });

  it('a sentence over two paragraphs', () => {
    const lines = ['— Идём, — сказала Вера.', '— Идём, — сказал Игнат.'];
    const text = lines.join('\n\n');
    const { sentences } = engine(lines, [[text, 'vera']]).examined;
    expect(sentences.map((s) => s.text)).toEqual([text]);
  });

  it('a quotation inside a plain paragraph', () => {
    const line = 'Вера сказала: «Идём», и встала.';
    expect(cut(line)).toEqual([['vera', line]]);
  });

  it('quotations and their tag in a paragraph without a dash', () => {
    const line = '«Идём!» «Уже поздно!» — сказала Вера.';
    expect(cut(line)).toEqual([['vera', line]]);
  });

  it('a chapter under the alignment floor', () => {
    const line = '— Идём, — сказала Вера.';
    const { sentences, report } = engine([line], [[line, 'vera'], ['Ничего такого в главе нет.', 'narrator']])
      .examined;
    expect(report.flagOnly).toBe(true);
    expect(sentences.map((s) => s.text)).toEqual([line, 'Ничего такого в главе нет.']);
  });

  it('a chapter whose lines break inside its paragraphs', () => {
    const half = 'Старая лодка медленно качалась у самого берега, и вода тихо';
    const rest = 'плескалась о доски, пока над рекой поднимался белый густой туман.';
    const line = '— Идём, — сказала Вера.';
    const plain = Array.from({ length: 12 }, () => [half, rest]).flat();
    const answers: Answer[] = [...plain.map((p): Answer => [p, 'narrator']), [line, 'vera']];
    const { sentences } = runStructureEngine({
      sentences: sentencesOf(answers),
      body: [...plain, line].join('\n'),
      stage1: stage1Of(CHARACTERS),
      conventions: conventionsFor('ru')!,
    }).examined;
    expect(sentences.at(-1)).toMatchObject({ characterId: 'vera', text: line });
  });
});

describe('ru: a sentence that only touches the span beside it (#6841)', () => {
  const LINE = '— Идём, — сказала Вера. — Уже поздно.';
  const decided = (answers: Answer[], lines = [LINE], language = 'ru') => {
    const { sentences, reasons, flags } = engine(lines, answers, language).examined;
    return {
      ids: sentences.map((s) => s.characterId),
      reasons: reasons.map((r) => r.reason),
      flagged: flags.map((f) => f.index),
    };
  };

  it('is plain speech when it ends in the dash of its tag', () => {
    const { ids, reasons, flagged } = decided([
      ['— Идём, —', 'vera'],
      ['сказала Вера.', 'narrator'],
      ['— Уже поздно.', 'vera'],
    ]);
    expect(ids).toEqual(['vera', 'narrator', 'vera']);
    expect(reasons[0]).toBe(reasons[2]);
    expect(reasons[0]).not.toBe('lumped');
    expect(flagged).toEqual([]);
  });

  it('is filled from its tag when the model gave it to the narrator', () => {
    const { ids } = decided([
      ['— Идём, —', 'narrator'],
      ['сказала Вера. —', 'narrator'],
      ['Уже поздно.', 'narrator'],
    ]);
    expect(ids).toEqual(['vera', 'narrator', 'vera']);
  });

  it('is plain narration when it ends in the dash of the speech behind it', () => {
    const { ids, reasons } = decided([
      ['— Идём,', 'vera'],
      ['сказала Вера. —', 'vera'],
      ['Уже поздно.', 'vera'],
    ]);
    expect(ids).toEqual(['vera', 'narrator', 'vera']);
    expect(reasons[1]).toBe('tag-span-narrator');
  });

  it('is plain narration when it starts with a mark of the speech', () => {
    const { reasons } = decided([
      ['— Идём', 'vera'],
      [', — сказала Вера.', 'narrator'],
      ['— Уже поздно.', 'vera'],
    ]);
    expect(reasons[1]).toBe('tag-span-narrator');
  });

  it('keeps the numbers of a chapter in which nothing is cut', () => {
    const answers: Answer[] = [['— Идём, —', 'vera', { id: 7 }], ['сказала Вера.', 'narrator', { id: 9 }]];
    expect(engine([LINE], answers).examined.sentences.map((s) => s.id)).toEqual([7, 9]);
  });

  it('is still marked when its words are not the chapter’s', () => {
    const line = '— Идём скорее к старой лодке у берега, — сказала Вера.';
    const { reasons } = decided(
      [['— Идём скорее к старой лодке к берегу, —', 'vera'], ['сказала Вера.', 'narrator']],
      [line],
    );
    expect(reasons[0]).toBe('lumped');
  });

  it('is filled in a paragraph that opens with the quoted speech', () => {
    const lines = ['«Пойдём», — сказала Вера.'];
    expect(decided([['«Пойдём», —', 'narrator'], ['сказала Вера.', 'narrator']], lines).ids).toEqual(['vera', 'narrator']);
  });

  it('is still marked in a paragraph that opens with narration', () => {
    const lines = ['На двери висела табличка. «Закрыто». Вера ответила не сразу.'];
    const answers: Answer[] = [
      ['На двери висела табличка.', 'narrator'],
      ['«Закрыто».', 'narrator'],
      ['Вера ответила не сразу.', 'narrator'],
    ];
    const { ids, reasons } = decided(answers, lines);
    expect(ids).toEqual(['narrator', 'narrator', 'narrator']);
    expect(reasons[1]).toBe('lumped');
  });

  it('is still marked when it holds no word at all', () => {
    const { reasons } = decided([['— Идём', 'vera'], [', —', 'vera'], ['сказала Вера.', 'narrator']]);
    expect(reasons[1]).toBe('lumped');
  });

  it('is still marked under the alignment floor', () => {
    const { alignment } = engine([LINE], [['— Идём, —', 'vera'], ['Ничего такого в главе нет.', 'narrator']]);
    expect(alignment.aligned[0].lumped).toBe(true);
  });

  it.each([
    ['es', '—Vamos —dijo Vera—. Ya es tarde.', '—Vamos —'],
    ['fr', '— Viens, — dit Vera. — Il est tard.', '— Viens, —'],
  ])('is still marked in %s', (language, line, text) => {
    expect(decided([[text, 'vera']], [line], language).reasons).toEqual(['lumped']);
  });
});

describe('ru: narration stays with the narrator when tagged lines are recovered (#6841)', () => {
  afterEach(() => vi.unstubAllEnvs());

  const recover = (lines: string[], sentences: SentenceOutput[], language = 'ru', characters = CHARACTERS) =>
    recoverNarratorLines({
      sentences,
      characters,
      chapters: [{ id: 1, body: chapterOf(lines) }],
      language,
      constraints: EMPTY_DEDUP_CONSTRAINTS,
    }).sentences.map((s) => [s.characterId, s.text]);
  /** The engine's sentences, then the recovery. */
  const both = (lines: string[], answers: Answer[]) =>
    recover(lines, engine(lines, answers).examined.sentences);
  const SQUINT = ['narrator', '— Вера прищурилась.'];

  it('beside narration that names another speaker', () => {
    const lines = ['— Что там? — Вера прищурилась.', 'Игнат ответил не сразу.'];
    expect(both(lines, [[lines[0], 'vera'], [lines[1], 'narrator']])).toEqual([
      ['vera', '— Что там?'],
      SQUINT,
      ['narrator', lines[1]],
    ]);
  });

  it('beside a line that stays whole', () => {
    const lines = ['— Что там? — Вера прищурилась.', '— «Чайка», — сказал Игнат.'];
    expect(both(lines, [[lines[0], 'vera'], [lines[1], 'ignat']])[1]).toEqual(SQUINT);
  });

  it('beside speech that reports a saying', () => {
    const lines = ['— Игнат сказал, что лодка утонула. — Вера отвернулась. — Пойдём.'];
    expect(both(lines, [[lines[0], 'vera']])).toEqual([
      ['vera', '— Игнат сказал, что лодка утонула.'],
      ['narrator', '— Вера отвернулась.'],
      ['vera', '— Пойдём.'],
    ]);
  });

  it('when the model returned it alone, with its dash', () => {
    const lines = ['— Что там? — Вера прищурилась. —', 'Игнат ответил не сразу.'];
    const answers: Answer[] = [
      ['— Что там?', 'vera'],
      ['— Вера прищурилась. —', 'narrator'],
      [lines[1], 'narrator'],
    ];
    expect(both(lines, answers)[1]).toEqual(['narrator', '— Вера прищурилась. —']);
  });

  /* The reply's own sentences, as a chapter the engine did not fill. */
  const LEFT: Answer[] = [['— Пойдём.', 'narrator'], ['Игнат ответил не сразу.', 'narrator']];
  const LEFT_LINES = LEFT.map(([text]) => text);

  it('but speech left on the narrator still goes to the speaker', () => {
    expect(recover(LEFT_LINES, sentencesOf(LEFT))[0]).toEqual(['ignat', '— Пойдём.']);
  });

  it('and so does a turn behind a dash inside a plain paragraph', () => {
    const lines = ['Лодка качалась у берега. — Пойдём.', 'Игнат ответил не сразу.'];
    const answers: Answer[] = [[PLAIN, 'narrator'], ['— Пойдём.', 'narrator'], [lines[1], 'narrator']];
    expect(recover(lines, sentencesOf(answers))[1]).toEqual(['ignat', '— Пойдём.']);
  });

  const APART: Answer[] = [
    ['— Что там?', 'vera'],
    ['— Вера прищурилась.', 'narrator'],
    ['Игнат ответил не сразу.', 'narrator'],
  ];
  const APART_LINES = ['— Что там? — Вера прищурилась.', 'Игнат ответил не сразу.'];

  it('with the engine off, as before', () => {
    vi.stubEnv('STRUCTURE_ENGINE', 'false');
    expect(recover(APART_LINES, sentencesOf(APART))[1][0]).toBe('ignat');
  });

  /* The second piece `— сказала Вера, улыбаясь.` is placed on the first, so the lines
     between them have no place and the chapter falls under the floor. */
  it.each<[string, Answer[]]>([
    ['the model changed the first', [['— Лодка уже готова, — сказала Вера, улыбаясь.', 'vera']]],
    ['the model left the first out', []],
  ])('beside a long piece that the chapter holds twice, when %s', (_case, first) => {
    const lines = [
      'Старая лодка медленно качалась у самого берега.',
      '— Лодка готова, — сказала Вера, улыбаясь.',
      ...APART_LINES,
      '— Пора, — сказала Вера, улыбаясь.',
      'Шёл дождь.',
      'Стемнело.',
      'Было тихо.',
      'Лодка ушла.',
    ];
    const rest = lines.slice(2).map((l): Answer => [l, l.startsWith('—') ? 'vera' : 'narrator']);
    expect(both(lines, [[lines[0], 'narrator'], ...first, ...rest])).toContainEqual(SQUINT);
  });

  /* #6888 meets the case above: the long piece placed on its first copy is the tag whose
     next line is asked about. */
  it.each<[string, Answer[]]>([
    ['the model kept the first', [['— Лодка готова, — сказала Вера, улыбаясь.', 'vera']]],
    ['the model changed the first', [['— Лодка уже готова, — сказала Вера, улыбаясь.', 'vera']]],
    ['the model left the first out', []],
  ])('and the line after the second copy of that piece, when %s', (_case, first) => {
    const around = (last: string[]) => [
      'Старая лодка медленно качалась у самого берега.',
      '— Лодка готова, — сказала Вера, улыбаясь.',
      ...APART_LINES,
      ...last,
      'Шёл дождь.',
      'Стемнело.',
      'Было тихо.',
      'Лодка ушла.',
    ];
    const answersOf = (lines: string[]): Answer[] => [
      [lines[0], 'narrator'],
      ...first,
      ...lines.slice(2).map((l): Answer => [l, l.startsWith('— Пора') || l === lines[2] ? 'vera' : 'narrator']),
    ];
    const who = (found: Array<Array<string>>, text: string) => found.find(([, t]) => t === text)![0];

    const nextParagraph = around(['— Пора, — сказала Вера, улыбаясь.', '— Я остался дома.']);
    const apart = both(nextParagraph, answersOf(nextParagraph));
    expect(apart).toContainEqual(SQUINT);
    expect(who(apart, '— Я остался дома.')).toBe('narrator');

    /* The interrupted speech, returned as its own sentence and left on the narrator. */
    const interrupted = around(['— Пора, — сказала Вера, улыбаясь. — Скорее!']);
    const sameLine = answersOf(interrupted).flatMap((a): Answer[] =>
      a[0].endsWith('Скорее!')
        ? [['— Пора, — сказала Вера, улыбаясь.', 'vera'], ['— Скорее!', 'narrator']]
        : [a],
    );
    const found = recover(interrupted, engine(interrupted, sameLine).examined.sentences);
    expect(found).toContainEqual(SQUINT);
    expect(who(found, '— Скорее!')).toBe('vera');
  });

  const LOST = Array.from({ length: 3 }, (): Answer => ['Ничего такого в главе нет.', 'narrator']);
  /* Игнат says the words of the narration, so only its place tells the two apart. */
  const SAID = '— Вера прищурилась.';

  it('under the alignment floor when its words are only ever narration', () => {
    expect(recover(APART_LINES, sentencesOf([...APART, ...LOST]))[1]).toEqual(SQUINT);
  });

  it('under the floor not when somebody says the same words, as before', () => {
    const lines = [...APART_LINES, SAID];
    const answers: Answer[] = [...APART, [SAID, 'ignat'], ...LOST];
    expect(recover(lines, sentencesOf(answers))[1][0]).toBe('ignat');
  });

  it('but the same words are recovered where they are speech', () => {
    const lines = ['— Что там? — Вера прищурилась.', PLAIN, SAID, 'Игнат ответил не сразу.'];
    const answers: Answer[] = [...APART.slice(0, 2), [PLAIN, 'narrator'], [SAID, 'narrator'], APART[2]];
    expect(recover(lines, sentencesOf(answers)).map(([who]) => who)).toEqual([
      'vera', 'narrator', 'narrator', 'ignat', 'narrator',
    ]);
  });

  it('by its place also with the dash of the speech behind it', () => {
    const lines = [
      '— Что там? — Вера прищурилась. — Пойдём.',
      APART_LINES[1],
      '— Вера прищурилась. — Игнат отвернулся.',
    ];
    const answers: Answer[] = [
      APART[0],
      ['— Вера прищурилась. —', 'narrator'],
      APART[2],
      ['— Вера прищурилась. —', 'ignat'],
      ['Игнат отвернулся.', 'narrator'],
    ];
    expect(recover(lines, sentencesOf(answers))[1]).toEqual(['narrator', '— Вера прищурилась. —']);
  });

  it('but a reply without words is still recovered', () => {
    const lines = ['— …', 'Игнат ответил не сразу.'];
    expect(recover(lines, sentencesOf(lines.map((l): Answer => [l, 'narrator'])))[0]).toEqual(['ignat', '— …']);
  });

  it('not when the model changed a word of it, as before', () => {
    const lines = ['— Что там? — Вера прищурилась и подняла свой фонарь.', APART_LINES[1]];
    const changed = '— Вера прищурилась и подняла фонарь.';
    expect(recover(lines, sentencesOf([APART[0], [changed, 'narrator'], APART[2]]))[1][0]).toBe('ignat');
  });

  it('in the second chapter as in the first', () => {
    const lines = [...APART_LINES, SAID];
    const answers: Answer[] = [...APART, [SAID, 'ignat']];
    const second = sentencesOf(answers).map((s) => ({ ...s, chapterId: 2 }));
    const found = recoverNarratorLines({
      sentences: [...sentencesOf(LEFT), ...second],
      characters: CHARACTERS,
      chapters: [
        { id: 1, body: chapterOf(LEFT_LINES) },
        { id: 2, body: chapterOf(lines) },
      ],
      language: 'ru',
      constraints: EMPTY_DEDUP_CONSTRAINTS,
    }).sentences;
    expect(found.map((s) => s.characterId)).toEqual([
      'ignat', 'narrator', 'vera', 'narrator', 'narrator', 'ignat',
    ]);
  });

  it('behind a line that was stored whole while the engine was off', () => {
    const whole = '— Идём, — сказала Вера.';
    const lines = [whole, ...APART_LINES, PLAIN, ...LEFT_LINES, SAID];
    const answers: Answer[] = [[whole, 'vera'], ...APART, [PLAIN, 'narrator'], ...LEFT, [SAID, 'ignat']];
    const found = recover(lines, sentencesOf(answers));
    expect(found[2]).toEqual(SQUINT);
    expect(found[5]).toEqual(['ignat', '— Пойдём.']);
  });

  it('in a chapter whose lines break inside its paragraphs, as before', () => {
    const half = 'Старая лодка медленно качалась у самого берега, и вода тихо';
    const rest = 'плескалась о доски, пока над рекой поднимался белый густой туман.';
    const plain = Array.from({ length: 12 }, () => [half, rest]).flat();
    const answers: Answer[] = [...plain.map((p): Answer => [p, 'narrator']), ...APART];
    const found = recoverNarratorLines({
      sentences: sentencesOf(answers),
      characters: CHARACTERS,
      chapters: [{ id: 1, body: [...plain, ...APART_LINES].join('\n') }],
      language: 'ru',
      constraints: EMPTY_DEDUP_CONSTRAINTS,
    }).sentences;
    expect(found.at(-2)).toMatchObject({ characterId: 'ignat', text: '— Вера прищурилась.' });
  });

  it('in Spanish as before', () => {
    const lines = ['—¿Qué es? —comentó Vera.'];
    const characters = [CHARACTERS[0], { ...CHARACTERS[1], id: 'berrin', name: 'Berrin' }].map((c, i) =>
      i ? c : { ...c, name: 'Vera' },
    );
    const answers: Answer[] = [
      ['—¿Qué es?', 'vera'],
      ['—comentó Vera.', 'narrator'],
      ['dijo Berrin', 'narrator'],
    ];
    expect(recover([...lines, 'dijo Berrin'], sentencesOf(answers), 'es', characters)[1][0]).toBe('berrin');
  });
});

describe('every other language keeps the sentence whole (#6841)', () => {
  it.each([
    ['en', 'Vera', '“Come,” said Vera. “It is late.”'],
    ['de', 'Vera', '„Komm“, sagte Vera. „Es ist spät.“'],
    ['es', 'Vera', '—Vamos —dijo Vera—. Ya es tarde.'],
    ['fr', 'Vera', '— Viens, — dit Vera. — Il est tard.'],
    ['zh', '薇拉', '「走吧。」薇拉说。「很晚了。」'],
    ['ja', 'ヴェラ', '「行こう」とヴェラは言った。「もう遅い」'],
  ])('%s', (language, name, line) => {
    const characters = [{ ...CHARACTERS[0], name }];
    const { examined, alignment } = engine([line], [[line, 'vera']], language, characters);
    expect(alignment.aligned[0].lumped).toBe(true);
    expect(examined.sentences).toEqual([
      { id: 1, chapterId: 1, characterId: 'vera', text: line, confidence: 0.65 },
    ]);
  });
});

describe('a chapter through attributeChapterStage2 (#6841)', () => {
  beforeEach(() => {
    vi.stubEnv('STRUCTURE_ENGINE', 'true');
    vi.stubEnv('STAGE2_COVERAGE_GUARD', 'off');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const LINES = [
    '— Идём, — сказала Вера. — Уже поздно.',
    PLAIN,
    '— Стой! — крикнул кто-то в темноте.',
    '* * *',
    '— Снег! — сказал Игнат. — Бегом!',
  ];
  const ANSWERS: Answer[] = [
    [LINES[0], 'vera'],
    [PLAIN, 'narrator'],
    [LINES[2], 'narrator'],
    ['* * *', 'narrator'],
    [LINES[4], 'ignat'],
  ];
  const attribute = (escalate: Analyzer['runAttributionEscalation'], onStages?: (s: never) => void) => {
    const no = () => Promise.reject(new Error('not used'));
    const analyzer: Analyzer = {
      runStage1: no,
      runStage1Chapter: no,
      runStage2Chapter: () => Promise.resolve({ sentences: sentencesOf(ANSWERS) }),
      runEmotionChapter: no,
      runScriptReviewChapter: no,
      runStage3Chapter: no,
      runAttributionEscalation: escalate,
    };
    return attributeChapterStage2({
      analyzer,
      manuscriptId: 'm1',
      title: 'Test',
      stage1: stage1Of(CHARACTERS),
      chapter: { id: 1, title: 'One', body: LINES.join('\n\n') },
      stageCall: { language: 'ru' } as StageCall,
      outputShapeOverride: 'full',
      onStages: onStages as never,
    });
  };

  it('a full reply is stored in pieces, with the scene break on the first of them', async () => {
    vi.stubEnv('ATTRIBUTION_ESCALATION', 'off');
    const { sentences } = await attribute(() => Promise.resolve(null));
    expect(sentences.map((s) => `${s.id} ${s.characterId} ${s.text}`)).toEqual([
      '1 vera — Идём,',
      '2 narrator — сказала Вера.',
      '3 vera — Уже поздно.',
      `4 narrator ${PLAIN}`,
      '5 narrator — Стой!',
      '6 narrator — крикнул кто-то в темноте.',
      '7 narrator * * *',
      '8 ignat — Снег!',
      '9 narrator — сказал Игнат.',
      '10 ignat — Бегом!',
    ]);
    expect(sentences.filter((s) => s.sceneBreakBefore).map((s) => s.id)).toEqual([8]);
  });

  it('the second look at an open line fills its speech, not its tag', async () => {
    vi.stubEnv('ATTRIBUTION_ESCALATION', 'local');
    const asked: string[] = [];
    const { sentences } = await attribute((_m, _c, _w, prompt) => {
      asked.push(prompt);
      return Promise.resolve({ assignments: [{ line: 5, characterId: 'ignat' }] });
    });
    expect(asked.some((prompt) => prompt.includes('>>5<<'))).toBe(true);
    expect(sentences.slice(4, 6).map((s) => s.characterId)).toEqual(['ignat', 'narrator']);
  });
});
