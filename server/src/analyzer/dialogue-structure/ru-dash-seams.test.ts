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
/** What the structure engine makes of the model's answers, given as [text, character]. */
const examined = (body: string, answers: [string, string][]) => {
  const paras = parseChapterStructure(body, index);
  resolveWindows(paras, genders, null);
  const sentences = answers.map(([text, characterId], i) => ({
    id: i + 1,
    chapterId: 1,
    characterId,
    text,
    confidence: 0.9,
  })) as SentenceOutput[];
  return crossExamine(alignSentences(sentences, paras, body, true), {
    rosterIds: new Set(['vera', 'ignat', 'elli', 'narrator']),
    unknownBucketIds: new Set(),
    alignmentFloorPct: 80,
    dialogueOpen: ru.dialogueOpen,
  }).sentences;
};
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
    ['a second person behind the tag itself', '— Течёт? — спросил Егор, но лесник отмахнулся: не до тебя, мол.', 'SA'],
    ['the same behind a comma', '— Течёт, — сказала Вера, и ты бы ей поверил.', 'SA'],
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

describe('ru dash lines — a verb of saying with its subject is the tag (#6593)', () => {
  it.each([
    ['— Нет, — даже не взглянув на него, сказала Вера.', 'vera'],
    ['— Нет! — даже не обернувшись, крикнул Игнат.', 'ignat'],
    ['— Да, — словно извиняясь, сказал Игнат.', 'ignat'],
    ['— Ничего, — как всегда спокойно ответил Игнат.', 'ignat'],
    ['— Да, — как можно спокойнее ответил Игнат.', 'ignat'],
    ['— Не знаю, — вся дрожа, прошептала Вера.', 'vera'],
    ['— Да, — как эхо повторил Игнат.', 'ignat'],
    ['— Пора, — чтобы не молчать, пробормотал Игнат.', 'ignat'],
    ['— Хватит, — в который раз сказала Вера.', 'vera'],
    ['— Идём! — что есть мочи закричал Игнат.', 'ignat'],
    ['— Идём, — раз десять повторил Игнат.', 'ignat'],
    ['— Пора, — так же тихо, но не глядя на лесника, сказала Вера.', 'vera'],
    ['— Садитесь, — сухо сказала Вера, снова перейдя на «вы».', 'vera'],
    ['— Да, — кивнул Игнат, словно говоря: ты прав.', 'ignat'],
  ])('names its speaker: %s', (line, id) => {
    expect(kinds(line)).toBe('SA');
    expect(spansOf(line)[0].speaker).toEqual({ characterId: id, source: 'tag-name' });
  });

  it.each([
    '— Пойдём, — сказал он, неожиданно перейдя на «ты».',
    '— Нет, — даже не обернувшись, сказал старик.',
    '— Нет, — как всегда спокойно ответил старик.',
    '— Нет, — словно не слыша её, продолжал старик.',
    '— Нет, — будто ничего не случилось, сказала мать.',
    '— Он уехал, — так сказал он.',
    '— Помоги! — что было сил закричал он.',
    '— Готов? — тот кивнул.',
    '— Зачем? — в который уже раз спросил он.',
    '— Хватит, — в который раз сказал старик.',
  ])('also where nobody in the cast is named: %s', (line) => expect(kinds(line)).toBe('SA'));

  it.each([
    '— Лодка, — как сказал Игнат, — дырявая.',
    '— Лодка, — как мне сказал Игнат, — дырявая.',
    '— Лодка, — о которой вчера говорил Игнат, — утонула.',
    '— Я ждала, — а он сказал Вере правду.',
    '— Я ждала, — а потом сказал Игнату правду.',
    '— Я ждала, — ты сказал Вера придёт.',
    '— Спроси Игната, — тот сказал правду.',
    '— Лодка, — хотя вчера говорил Игнат, — течёт.',
    '— Он молчал, — вчера спросил Игната, не видел ли ты лодку.',
    '— Он молчал, — вчера сказал Марине, что ты придёшь.',
    '— Молчи, — может спросить Игнат, где ты был.',
    '— Не слушай, — он сказал Вера ушла к тебе.',
  ])('but not in a clause of the speech itself: %s', (line) => expect(kinds(line)).toMatch(/^S+$/));

  it('leaves such a tag to the narrator in a conversation', () => {
    const lines: [string, string][][] = [
      [['— Готов?', 'vera'], ['— спросила Вера.', 'narrator']],
      [['— Готов,', 'ignat'], ['— ответил Игнат.', 'narrator']],
      [['— Опять без меня,', 'elli'], ['— даже не обернувшись, сказала Элли.', 'narrator']],
      [['— Опять,', 'ignat'], ['— ответил Игнат.', 'narrator']],
      [['— Идём,', 'vera'], ['— сказала Вера.', 'narrator']],
    ];
    const answers = lines.flat();
    const body = lines.map((l) => l.map(([text]) => text).join(' ')).join('\n');
    expect(examined(body, answers).map((s) => s.characterId)).toEqual(answers.map(([, id]) => id));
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
    ['somebody who spoke to the listener', '— Вчера, — говорил тебе отец, — всё было иначе.'],
    ['an address to somebody', '— Садись. — Ты опоздала на час.'],
    ['a pronoun and its verb', '— Это наш лесник, — он приехал вчера.'],
    ['a phrase as somebody put it', '— Лодка, — как сказал лесник, — дырявая.'],
    ['a word begun again', '— Он… — он утонул.'],
    ['a word begun again behind a comma', '— Лодка, — лодка утонула.'],
    ['two words begun again', '— Лодка… Я не… — я не увидела.'],
    ['a question', '— Садись. — Кто опоздал на час?'],
    ['turns run together in one line', '— Где Пётр? — Он уехал. — Куда? — В город. — Давно? — Вчера.'],
  ])('%s', (_, line) => expect(kinds(line)).toMatch(/^S+$/));
});

describe('ru dash lines — the tag behind a piece that looks like the author (#6593)', () => {
  it.each([
    ['— Я… — забыла, — сказала Элли.', 'elli'],
    ['— Он… — умер, — сказала Вера.', 'vera'],
    ['— Нет! — он пришёл сам! — крикнула Элли.', 'elli'],
    ['— Нет! — он пришёл сам, — тихо сказала Элли.', 'elli'],
    ['— Как? — уже ушли? — спросила Вера.', 'vera'],
    ['— Лодка течёт. — Лесник вычерпал воду, — сказала Вера.', 'vera'],
    ['— Он… — ответил, — сказала Вера.', 'vera'],
    ['— Нет! — обрадовалась Вера, — сказала Элли.', 'elli'],
    ['— Я… — добавила соли, — сказала Элли.', 'elli'],
    ['— Я… — забыла весло, — сказала тётя Вера.', 'vera'],
    ['— Я… — забыла весло, — даже не обернувшись, сказала Элли.', 'elli'],
    ['— Я… — забыла весло, — не поднимая глаз от старой книги, сказала Элли.', 'elli'],
    ['— Там… — стояла лодка, — тихо и грустно сказала Элли.', 'elli'],
  ])('is still the tag, and what stood before it is speech: %s', (line, id) => {
    expect(kinds(line)).toBe('SA');
    expect(spansOf(line)[0].speaker).toEqual({ characterId: id, source: 'tag-name' });
  });

  it('holds with a speaker who is not in the cast', () => {
    expect(kinds('— Я… — забыла, — сказала соседка.')).toBe('SA');
  });

  it('lets speech go on behind the tag', () => {
    const line = '— Я… — забыла, — сказала Элли. — Прости.';
    expect(kinds(line)).toBe('SAS');
    expect(spansOf(line)[2].speaker?.characterId).toBe('elli');
  });

  it.each([
    ['two clauses of the author', '— Снег! — просияла Вера, — сказала она и засмеялась.', 'SA'],
    ['a verb of saying the tables lack', '— Снег! — заверил её лесник, — говорили тихо.', 'SAS'],
    ['speech behind a verb only the longer list holds', '— Когда я спросил, — продолжал Игнат, — ответила Вера, а не отец.', 'SAS'],
    ['speech behind a tag that names somebody', '— Вчера, — сказал Игнат, — говорила Вера другое.', 'SAS'],
    ['speech that opens with such a verb', '— Вера, — кивнул Игнат, — говорила другое.', 'SAS'],
    ['the same behind a verb no list holds', '— Вера, — поморщился он, — говорила другое.', 'SAS'],
  ])('leaves alone %s', (_, line, want) => expect(kinds(line)).toBe(want));

  it.each([
    '— Как? — уже ушли?',
    '— Что? — не понял?',
    '— Нет! — он пришёл сам!',
  ])('a piece that asks or cries out as a whole stays speech: %s', (line) => expect(kinds(line)).toBe('S'));

  it.each([
    ['a listed verb', '— Как? — спросила Вера?'],
    ['a thought behind a colon', '— Снег, — лесник выглянул в окно: не ушли ли?'],
  ])('but not where it holds %s', (_, line) => expect(kinds(line)).toBe('SA'));
});

describe('ru dash lines — an importer tag inside the line (#6593)', () => {
  it.each([
    ['— Стой! — [emphatic] Мама уже пришла! — сказала Вера.', 'SA'],
    ['— Тебе письмо! — [emphatic] Папа прислал!', 'S'],
    ['— Стой! — [emphatic] он уже пришёл! — сказала Вера.', 'SA'],
    ['— Я ждала, — [emphatic] а он ушёл.', 'S'],
    ['— Лодка течёт. — [emphatic] Он вычерпал воду. — Греби.', 'SAS'],
    ['— Стой! — [excited] сказала Вера. — [emphatic] [sighs] Мама пришла!', 'SAS'],
    ['— Стой! [emphatic] — сказала Вера.', 'SA'],
  ])('changes nothing: %s', (line, want) => {
    const bare = line.replace(/\[[a-z]+\] /g, '');
    expect(kinds(bare)).toBe(want);
    expect(kinds(line)).toBe(want);
    expect(spansOf(line).map((s) => s.speaker)).toEqual(spansOf(bare).map((s) => s.speaker));
  });
});

it('reads a very long line in time that grows with its length (#6593)', () => {
  const line = '— ' + 'Тот, кто пришёл, — молчал, лес шумел. '.repeat(3000);
  const from = performance.now();
  kinds(line);
  expect(performance.now() - from).toBeLessThan(3000);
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
    ['— Снег, — сообщила Вера.', 'vera'],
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

  it('leaves the words of a tag to the narrator in a conversation', () => {
    const lines: [string, string][][] = [
      [['— Готов?', 'vera'], ['— спросила Вера.', 'narrator']],
      [['— Готов,', 'ignat'], ['— ответил Игнат.', 'narrator']],
      [['— Я… — забыла,', 'elli'], ['— сказала Элли.', 'narrator']],
      [['— Опять,', 'ignat'], ['— ответил Игнат.', 'narrator']],
      [['— Идём,', 'vera'], ['— сказала Вера.', 'narrator']],
    ];
    const body = lines.map((l) => l.map(([text]) => text).join(' ')).join('\n');
    const answers = lines.flat();
    expect(examined(body, answers).map((s) => s.characterId)).toEqual(answers.map(([, id]) => id));
  });

  it.each([
    [['— Снег!', '— просияла Вера.', '— Бегом!']],
    [['— Снег.', '— Вера распахнула окно.', '— Бегом!']],
  ])('moves narration from a cast member to the narrator only without its dash, speech never: %s', (texts) => {
    const ids = (answers: string[]) =>
      examined(texts.join(' '), answers.map((text) => [text, 'ignat'])).map((s) => s.characterId);
    // Behind a dash the sentence still reads as a line of dialogue, so the model's answer stays.
    expect(ids(texts)).toEqual(['ignat', 'ignat', 'ignat']);
    expect(ids(texts.map((text) => text.replace(/^— /, '')))).toEqual(['ignat', 'narrator', 'ignat']);
  });

  it('does not give narration the model left to the narrator to the speaker of the line', () => {
    const answers: [string, string][] = [
      ['— Снег,', 'vera'],
      ['— сказала Вера.', 'narrator'],
      ['— Бегом!', 'vera'],
      ['— Она села у окна.', 'narrator'],
    ];
    const body = answers.map(([text]) => text).join(' ');
    expect(examined(body, answers).map((s) => s.characterId)).toEqual(answers.map(([, id]) => id));
  });
});
