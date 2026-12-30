import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildStage2Units } from '../analyzer/stage2-units.js';
import { conventionsFor } from '../analyzer/dialogue-structure/lang/index.js';
import type { Analyzer, StageCall } from '../analyzer/index.js';
import type { CharacterOutput, SentenceOutput, Stage1Output } from '../handoff/schemas.js';
import { attributeChapterStage2, runStructureEngine } from './analysis.js';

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

/** The structure engine's result for a chapter of these lines. */
function engine(lines: string[], answers: Answer[], language = 'ru', characters = CHARACTERS) {
  return runStructureEngine({
    sentences: sentencesOf(answers),
    body: lines.join('\n\n'),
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
