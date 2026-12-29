import { describe, expect, it } from 'vitest';
import type { SentenceOutput } from '../../handoff/schemas.js';
import { alignSentences } from './aligner.js';
import { crossExamine } from './cross-examine.js';
import { conventionsFor } from './lang/index.js';
import { buildNameIndex } from './name-matcher.js';
import { parseChapterStructure } from './parser.js';
import { resolveWindows } from './windows.js';

/* #6593 — where speech and the author's words meet inside a Russian line. */

const ru = conventionsFor('ru')!;
const index = buildNameIndex(
  [
    { id: 'vera', name: 'Вера' },
    { id: 'ignat', name: 'Игнат' },
    { id: 'elli', name: 'Элли' },
  ],
  ru,
);
const genders = { vera: 'female', ignat: 'male', elli: 'female' } as const;

const spansOf = (line: string) => parseChapterStructure(line, index).flatMap((p) => p.spans);
/** `S` for speech, `A` for the author, one letter a span. */
const kinds = (line: string) => spansOf(line).map((s) => (s.kind === 'speech' ? 'S' : 'A')).join('');
const pieces = (line: string) => spansOf(line).map((s) => line.slice(s.start, s.end));
const speakers = (lines: string[]) => {
  const paras = parseChapterStructure(lines.join('\n'), index);
  resolveWindows(paras, genders, null);
  return paras
    .flatMap((p) => p.spans)
    .filter((s) => s.kind === 'speech')
    .map((s) => `${s.turnIndex} ${s.speaker?.characterId ?? '-'} ${s.speaker?.source ?? '-'}`);
};

describe('ru dash lines — the author starts (#6593)', () => {
  it.each([
    ['a verb no list holds', '— Наконец-то снег, — просиял лесник.', 'SA'],
    ['the same behind an exclamation mark', '— Снег! — просиял лесник. — Бегом за санками!', 'SAS'],
    ['words in front of the verb', '— Лодка течёт, — с досадой поморщился лесник.', 'SA'],
    ['a participle clause in front of the verb', '— Лодка течёт, — щурясь от солнца, крякнул лесник.', 'SA'],
    ['a verb without л', '— Лодка течёт, — тихо произнёс лесник.', 'SA'],
    ['a verb in the present tense', '— Лодка течёт, — смеётся она.', 'SA'],
    ['a verb in the first person', '— Лодка течёт, — шучу я.', 'SA'],
    ['a subject first, closed by a dash', '— Этот берег, — он ткнул веслом в туман, — давно размыло.', 'SAS'],
    ['a capital pronoun', '— Лодка течёт. — Он вычерпал воду. — Греби к берегу.', 'SAS'],
    ['a capital name', '— Лодка течёт? — Вера заглянула под скамью. — Греби к берегу.', 'SAS'],
    ['a capital noun', '— Лодка течёт. — Старый лесник вычерпал воду. — Греби.', 'SAS'],
    ['a capital place', '— Лодка течёт… — На дне плескалась вода. — Греби.', 'SAS'],
    ['the first person', '— Лодка течёт. — Я вычерпал воду. — Греби.', 'SAS'],
    ['a capital name behind a comma', '— Лодка, — Игнат вычерпал воду, — течёт.', 'SAS'],
    ['a noun in front of the verb', '— Лодка течёт, — старый лесник вычерпал воду.', 'SA'],
    ['an adverb that ends like a verb', '— Лодка течёт, — весело сообщил лесник.', 'SA'],
    ['an adverb phrase', '— Лодка течёт? — как ни в чём не бывало зевнул лесник.', 'SA'],
    ['the same with a listed verb', '— Лодка течёт? — как можно тише спросил он.', 'SA'],
    ['speech that broke off', '— Там… — прогудел лесник. — Течёт.', 'SAS'],
    ['a verb without a subject', '— Лодка течёт, — вырвалось у лесника.', 'SA'],
    ['a second person in a later sentence', '— Лодка течёт, — просиял лесник. Ты бы видел!', 'SA'],
    ['nothing behind it', '— Лодка течёт. — Лесник вычерпал воду.', 'SA'],
    ['two in one line', '— Снег! — просиял лесник. — Бегом! — Он схватил санки. — Кто первый?', 'SASAS'],
  ])('%s', (_, line, want) => expect(kinds(line)).toBe(want));

  it('cuts at the dash and keeps every character', () => {
    const line = '— Лодка течёт. — Он вычерпал воду. — Греби.';
    expect(pieces(line)).toEqual(['Лодка течёт.', ' — Он вычерпал воду.', ' — Греби.']);
  });

  it('reads the inside of a quotation the same way', () => {
    expect(kinds('«Лодка течёт, — просиял лесник. — Бегом!»')).toMatch(/^SAS/);
  });

  it('keeps the other pieces when one of them has no listed verb', () => {
    expect(kinds('— Снег, — сказал Игнат. — Бегом! — просиял он. — Кто первый?')).toBe('SASAS');
  });
});

describe('ru dash lines — speech resumes inside the author piece (#6593)', () => {
  it.each([
    ['behind a comma', '— Лодка, — сказал он, — а весло где?', 'SAS'],
    ['behind a comma, twice', '— Лодка, — сказал он, — течёт, — и добавил тише: — Греби.', 'SAS'],
    ['behind a colon', '— Лодка течёт, — он заглянул под скамью и добавил: — То есть тонет.', 'SAS'],
    ['behind a capital author piece and a colon', '— Лодка течёт. — Лесник вычерпал воду и крикнул: — Греби!', 'SAS'],
    ['in lower case behind a full stop', '— Лодка течёт, — сказал он. — и весло сломано.', 'SAS'],
  ])('%s', (_, line, want) => expect(kinds(line).startsWith(want)).toBe(true));
});

describe('ru dash lines — what stays speech (#6593)', () => {
  it.each([
    ['a dash with no mark before it', '— Лес — это дом, а поле — работа.'],
    ['a relative clause', '— То, что он сказал, — ложь.'],
    ['a relative clause and a past verb', '— Тот, кто это придумал, — сбежал ещё весной.'],
    ['a list summed up', '— Вёсла, сеть, фонарь, — всё утонуло.'],
    ['a clause that opens with a conjunction', '— Я звала его, — а он ушёл в лес.'],
    ['a trailing thought', '— Я думала… — но это уже неважно.'],
    ['a noun that ends like a verb', '— Там, за рекой, — стол и две лавки.'],
    ['an address to somebody', '— Садись. — Ты опоздала на час.'],
    ['a pronoun and its verb', '— Это наш лесник, — он приехал вчера.'],
    ['a phrase as somebody put it', '— Лодка, — как сказал лесник, — дырявая.'],
    ['a question', '— Садись. — Кто опоздал на час?'],
    ['turns run together in one line', '— Где Пётр? — Он уехал. — Куда? — В город. — Давно? — Вчера.'],
  ])('%s', (_, line) => expect(kinds(line)).toMatch(/^S+$/));
});

describe('ru dash lines — who speaks (#6593)', () => {
  const named = (line: string) =>
    spansOf(line)
      .filter((s) => s.kind === 'speech')
      .map((s) => s.speaker?.characterId ?? '-');

  it('a tag that names a cast member names the whole line, on both sides', () => {
    const line = '— Снег! — Он распахнул окно. — Бегом, — сказала Вера, — а то растает.';
    expect(kinds(line)).toBe('SASAS');
    expect(named(line)).toEqual(['vera', 'vera', 'vera']);
  });

  it('keeps such a tag strong next to a piece that describes somebody else', () => {
    const line = '— Снег, — сказала Вера. — Бегом! — Игнат распахнул окно. — Кто первый?';
    const speech = spansOf(line).filter((s) => s.kind === 'speech');
    expect(speech.map((s) => s.speaker)).toEqual(
      Array(3).fill({ characterId: 'vera', source: 'tag-name' }),
    );
  });

  it.each([
    '— Снег. — Он посмотрел на Игната. — Бегом!',
    '— Снег. — Игнат кивнул Вере. — Бегом!',
    '— Снег. — Он обернулся к Вере и сказал: — Бегом!',
    '— Снег, — с улыбкой взглянул на Игната лесник.',
    '— Снег! — обнял Игната лесник.',
    '— Снег! — обрадовал Веру лесник.',
    '— Снег! — обнял Элли лесник.',
    '— Снег! — обнял Элли.',
  ])('a piece that only describes names nobody: %s', (line) => {
    expect(kinds(line)).toMatch(/^SAS?$/);
    expect(named(line).every((id) => id === '-')).toBe(true);
  });

  it.each([
    ['— Снег! — просияла Вера. — Бегом!', 'vera'],
    ['— Снег, — удивился Игнат и выглянул в окно.', 'ignat'],
  ])('a verb with its subject right behind it names the speaker, weakly: %s', (line, id) => {
    for (const s of spansOf(line).filter((x) => x.kind === 'speech'))
      expect(s.speaker).toEqual({ characterId: id, source: 'tag-name', strength: 'weak' });
  });

  it('counts a line as one turn between the lines before and after it', () => {
    expect(
      speakers([
        '— Готов? — спросила Вера.',
        '— Готов, — ответил Игнат.',
        '— Тогда пошли. — Она распахнула дверь. — Снег!',
        '— Вижу.',
      ]),
    ).toEqual([
      '0 vera tag-name',
      '1 ignat tag-name',
      '2 vera alternation',
      '2 vera alternation',
      '3 ignat alternation',
    ]);
  });

  it('counts a line with a tag that names the speaker as one turn too', () => {
    expect(
      speakers(['— Готов? — спросила Вера. — Пора.', '— Готов.', '— Тогда пошли, — сказала Вера.', '— Иду, — ответил Игнат.']),
    ).toEqual([
      '0 vera tag-name',
      '0 vera tag-name',
      '1 ignat alternation',
      '2 vera tag-name',
      '3 ignat tag-name',
    ]);
  });

  it('keeps two turns where the tags of one line name two people', () => {
    expect(speakers(['— Готов? — спросила Вера. — Готов, — ответил Игнат. — Идём.'])).toEqual([
      '0 vera tag-name',
      '1 ignat tag-name',
      '2 ignat tag-name',
    ]);
  });

  it.each([
    ['— Снег! — просияла Вера. — Бегом!', 'ignat'],
    ['— Снег. — Вера распахнула окно. — Бегом!', 'ignat'],
  ])('does not replace the cast member the model named: %s', (body, modelId) => {
    const paras = parseChapterStructure(body, index);
    resolveWindows(paras, genders, null);
    const sentences = pieces(body).map((text, i) => ({
      id: i + 1,
      chapterId: 1,
      characterId: modelId,
      text: text.trim(),
      confidence: 0.9,
    })) as SentenceOutput[];
    const out = crossExamine(alignSentences(sentences, paras, body, true), {
      rosterIds: new Set(['vera', 'ignat', 'elli', 'narrator']),
      unknownBucketIds: new Set(),
      alignmentFloorPct: 80,
      dialogueOpen: ru.dialogueOpen,
    });
    expect([out.sentences[0].characterId, out.sentences[2].characterId]).toEqual([modelId, modelId]);
  });
});
