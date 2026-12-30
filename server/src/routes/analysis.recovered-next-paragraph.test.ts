/* #6888 — a tag gives the line after it to its speaker only inside its own paragraph: a new
   paragraph is a new turn, unless a tag that ends in a colon introduces it. All the lines are
   invented. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_DEDUP_CONSTRAINTS } from '../analyzer/roster-dedup.js';
import type { CharacterOutput, SentenceOutput } from '../handoff/schemas.js';
import { recoverNarratorLines } from './analysis.js';

const cast = (name: string) =>
  [
    { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'narrator' },
    { id: 'vera', name, role: 'character', color: 'unset', gender: 'female' },
  ] as CharacterOutput[];

const sentences = (texts: string[], chapterId = 1): SentenceOutput[] =>
  texts.map((text, i) => ({
    id: i + 1,
    chapterId,
    text,
    characterId: 'narrator',
    confidence: 0.9,
  }));

const LANGUAGES = {
  ru: {
    language: 'ru',
    name: 'Вера',
    tag: '— Идём, — сказала Вера.',
    colon: 'Вера сказала:',
    mid: 'Вера сказала: пора.',
    later: 'Когда Вера спросила об этом, Антон ответил:',
    after: '— Идём, — сказала Вера. Антон ответил:',
    reversed: '— Идём, — сказала Вера. — Нет, — ответил Антон и добавил:',
    same: 'Когда Вера спросила об этом, Вера ответила:',
    earlier: 'Когда Антон спросил об этом, ответила Вера:',
    next: '— Я остался дома.',
    on: '— Скорее!',
  },
  es: {
    language: 'es',
    name: 'Vera',
    tag: '—Vamos —dijo Vera.',
    colon: 'Vera dijo:',
    mid: 'Vera dijo: basta.',
    later: 'Cuando Vera preguntó por eso, Tom respondió:',
    after: '—Vamos —dijo Vera. Tom respondió:',
    reversed: '—Vamos —dijo Vera. —No —contestó Tom y añadió:',
    same: 'Cuando Vera preguntó por eso, Vera respondió:',
    earlier: 'Cuando Tom preguntó por eso, respondió Vera:',
    next: '—Yo me quedé en casa.',
    on: '—¡Deprisa!',
  },
  'fr, dashes': {
    language: 'fr',
    name: 'Vera',
    tag: '— Viens, dit Vera.',
    colon: 'Vera dit :',
    mid: 'Vera dit : assez.',
    later: 'Quand Vera demanda pourquoi, Tom répondit :',
    after: '— Viens, dit Vera. Tom répondit :',
    reversed: '— Viens, dit Vera. — Non, répondit Tom avant d’ajouter :',
    same: 'Quand Vera demanda pourquoi, Vera répondit :',
    earlier: 'Quand Tom demanda pourquoi, répondit Vera :',
    next: '— Je suis resté chez moi.',
    on: '— Vite !',
  },
  'fr, guillemets': {
    language: 'fr',
    name: 'Vera',
    tag: '« Viens », dit Vera.',
    colon: 'Vera dit :',
    mid: 'Vera dit : assez.',
    later: 'Quand Vera demanda pourquoi, Tom répondit :',
    after: '« Viens », dit Vera. Tom répondit :',
    reversed: '« Viens », dit Vera. « Non », répondit Tom avant d’ajouter :',
    same: 'Quand Vera demanda pourquoi, Vera répondit :',
    earlier: 'Quand Tom demanda pourquoi, répondit Vera :',
    next: '« Je suis resté chez moi. »',
    on: '« Vite ! »',
  },
  de: {
    language: 'de',
    name: 'Vera',
    tag: '„Komm“, sagte Vera.',
    colon: 'Vera sagte:',
    mid: 'Vera sagte: genug.',
    later: 'Vera fragte das leise, und Tom antwortete:',
    after: '„Komm“, sagte Vera. Tom antwortete:',
    reversed: '„Komm“, sagte Vera. „Nein“, antwortete Tom und rief:',
    same: 'Vera fragte das leise, und Vera antwortete:',
    earlier: 'Als Tom das fragte, antwortete Vera:',
    next: '„Ich blieb zu Hause.“',
    on: '„Schnell!“',
  },
};

const speakers = (language: string, name: string, texts: string[], body: string) =>
  recoverNarratorLines({
    sentences: sentences(texts),
    characters: cast(name),
    chapters: [{ id: 1, body }],
    language,
    constraints: EMPTY_DEDUP_CONSTRAINTS,
  }).sentences.map((s) => s.characterId);

afterEach(() => vi.unstubAllEnvs());

describe.each(Object.entries(LANGUAGES))('%s', (_, row) => {
  const { language, name, tag, next, on, colon, mid, later, after, reversed, same, earlier } = row;
  const taken = (texts: string[], body: string) => speakers(language, name, texts, body)[1];

  it.each([
    ['a blank line', '\n\n'],
    ['a line break', '\n'],
  ])('does not take the first line of the next paragraph, after %s', (_, gap) => {
    expect(taken([tag, next], `${tag}${gap}${next}`)).toBe('narrator');
  });

  it.each([
    ['a line break', '\n'],
    ['a blank line', '\n\n'],
  ])('takes the line that a colon introduces, after %s', (_, gap) => {
    expect(taken([colon, next], `${colon}${gap}${next}`)).toBe('vera');
    vi.stubEnv('STRUCTURE_ENGINE', 'false');
    expect(taken([colon, next], `${colon}${gap}${next}`)).toBe('vera');
  });

  it.each([
    ['a space', ' '],
    ['a closing mark', '\u00bb '],
    ['a quotation mark', '"'],
    ['a voice cue', ' [whispers]'],
  ])('reads the colon through %s', (_, after) => {
    expect(taken([colon + after, next], `${colon}${after}\n\n${next}`)).toBe('vera');
  });

  it('does not count a colon in the middle of the tag', () => {
    expect(taken([mid, on], `${mid} ${on}`)).toBe('vera');
    expect(taken([mid, next], `${mid}\n\n${next}`)).toBe('narrator');
  });

  it.each([
    ['in a later clause', later],
    ['in a second sentence', after],
    ['in a second tag, verb first', reversed],
  ])('does not count the colon when another person is tagged %s', (_, lead) => {
    expect(taken([lead, next], `${lead}\n\n${next}`)).toBe('narrator');
  });

  it('counts the colon when the second tag names the same person', () => {
    expect(taken([same, next], `${same}\n\n${next}`)).toBe('vera');
  });

  it('counts the colon when the other person is tagged earlier in the sentence', () => {
    expect(taken([earlier, next], `${earlier}\n\n${next}`)).toBe('vera');
  });

  it('takes the speech that the tag interrupts', () => {
    expect(taken([tag, on], `${tag} ${on}`)).toBe('vera');
  });

  it('the same with the structure engine off', () => {
    vi.stubEnv('STRUCTURE_ENGINE', 'false');
    expect(taken([tag, next], `${tag}\n\n${next}`)).toBe('narrator');
    expect(taken([tag, on], `${tag} ${on}`)).toBe('vera');
  });

  it('places repeated texts by their order', () => {
    const texts = [tag, on, tag, on];
    const body = `${tag} ${on}\n\n${tag}\n\n${on}`;
    expect(speakers(language, name, texts, body)).toEqual(['narrator', 'vera', 'narrator', 'narrator']);
  });

  it('reads each chapter in its own text', () => {
    const chapters = [
      { id: 1, body: `${tag} ${on}` },
      { id: 2, body: `${tag}\n\n${on}` },
    ];
    const found = recoverNarratorLines({
      sentences: [...sentences([tag, on], 1), ...sentences([tag, on], 2)],
      characters: cast(name),
      chapters,
      language,
      constraints: EMPTY_DEDUP_CONSTRAINTS,
    }).sentences.map((s) => s.characterId);
    expect(found).toEqual(['narrator', 'vera', 'narrator', 'narrator']);
  });

  it('does not take the first line of the next chapter', () => {
    const found = recoverNarratorLines({
      sentences: [...sentences([tag], 1), ...sentences([on], 2)],
      characters: cast(name),
      chapters: [
        { id: 1, body: tag },
        { id: 2, body: on },
      ],
      language,
      constraints: EMPTY_DEDUP_CONSTRAINTS,
    }).sentences.map((s) => s.characterId);
    expect(found).toEqual(['narrator', 'narrator']);
  });

  it('takes it as before when its place is not found', () => {
    expect(taken([tag, '«Zzz qqq xxx www».'], `${tag}\n\n${next}`)).toBe('vera');
  });

  it('keeps the line before the tag, as before', () => {
    expect(speakers(language, name, [next, tag], `${next}\n\n${tag}`)[0]).toBe('vera');
  });
});

/* A long sentence that the chapter repeats is placed on its first copy. */
describe('a tag placed on an earlier copy of its words', () => {
  const { name, next, on } = LANGUAGES.ru;
  const tag = '— сказала Вера, улыбаясь.';
  const lines = (last: string) => [`— Лодка, ${tag}`, 'Шёл дождь.', last].join('\n\n');

  it('still takes the speech on its own line', () => {
    expect(speakers('ru', name, [tag, on], lines(`— Пора, ${tag} ${on}`)).at(-1)).toBe('vera');
  });

  it('still does not take the next paragraph', () => {
    expect(speakers('ru', name, [tag, next], lines(`— Пора, ${tag}\n\n${next}`)).at(-1)).toBe(
      'narrator',
    );
  });
});

describe('a chapter whose lines break inside its paragraphs', () => {
  const half = 'Старая лодка медленно качалась у самого берега, и вода тихо';
  const rest = 'плескалась о доски, пока над рекой поднимался белый густой туман.';
  const plain = Array.from({ length: 12 }, () => [half, rest]).flat();
  const { name, tag, next, on } = LANGUAGES.ru;
  const taken = (following: string, gap: string) =>
    speakers('ru', name, [...plain, tag, following], `${plain.join('\n')}\n${tag}${gap}${following}`).at(
      -1,
    );

  it('takes speech over a line break, which may be a wrap', () => {
    expect(taken(on, '\n')).toBe('vera');
  });

  it('does not take it over a blank line', () => {
    expect(taken(next, '\n\n')).toBe('narrator');
  });
});

it('en takes the line before the tag only, as before', () => {
  const texts = ['“Come.”', 'Vera said.', '“Wait.”'];
  expect(speakers('en', 'Vera', texts, texts.join(' '))).toEqual(['vera', 'narrator', 'narrator']);
});
