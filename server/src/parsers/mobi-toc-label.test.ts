// #6733: which legacy MOBI TOC labels count as chapter titles. One case per shape,
// each named after its rule.

import { describe, expect, it } from 'vitest';
import { isTitleLikeTocLabel } from './mobi.js';

describe('isTitleLikeTocLabel rejects', () => {
  it.each([
    ['too long: 101 Cyrillic code points', 'а'.repeat(101)],
    ['too long: a 1000-character paragraph', 'Слово и дело. '.repeat(72).slice(0, 1000)],
    ['contents label: Contents', 'Contents'],
    ['contents label: Table of Contents', 'Table of Contents'],
    ['contents label: upper case with a colon', 'TABLE OF CONTENTS:'],
    ['contents label: Содержание', 'Содержание'],
    ['contents label: Оглавление', 'Оглавление'],
    ['URL: http with www', 'http://www.likebook.ru/'],
    ['URL: https', 'https://example.org/x'],
    ['URL: bare www', 'www.example.com'],
    ['URL: bare domain of three parts', 'articlopedia.gigcities.com'],
    ['URL: upper case scheme', 'HTTP://Example.org/x'],
    ['URL: upper case www', 'WWW.LIKEBOOK.RU'],
    ['footnote mark: [1]', '[1]'],
    ['footnote mark: [12]', '[12]'],
    ['dialogue line: hyphen', '- Режь пальцы!'],
    ['dialogue line: en dash', '– Да.'],
    ['dialogue line: em dash', '— Нет.'],
    ['dialogue line: speech and attribution', '- Нормально, - буркнул Глеб.'],
    ['dialogue line: two dashes inside', '- Воняет… - Согласился Ксива. - Будто сдох ктото.'],
    ['dialogue line: long speech', '- Етить колотить… - Ксива полез под приборную панель.'],
    ['bare generic word: CHAPTER', 'CHAPTER'],
    ['bare generic word: Глава', 'Глава'],
    ['empty label: empty string', ''],
    ['empty label: only spaces', '   '],
  ])('%s', (_rule, label) => {
    expect(isTitleLikeTocLabel(label)).toBe(false);
  });
});

describe('isTitleLikeTocLabel keeps', () => {
  it.each([
    ['ordinary title', 'The Lamp at Dusk'],
    ['length limit: exactly 100 code points of astral characters', '𝔸'.repeat(100)],
    ['bare number: 1', '1'],
    ['bare number: 17', '17'],
    ['numbered generic word: CHAPTER 1', 'CHAPTER 1'],
    ['numbered generic word: Глава 4', 'Глава 4'],
    ['not a URL: 1.2.3', '1.2.3'],
    ['not a URL: Chapter 1.2', 'Chapter 1.2'],
    ['page name: Copyright', 'Copyright'],
    ['page name: Title Page', 'Title Page'],
    ['not a URL: ANGELS&DEMONS', 'ANGELS&DEMONS'],
    ['not a URL: Mr. Smith Goes On', 'Mr. Smith Goes On'],
    ['dash with no space after it: -30 Degrees', '-30 Degrees'],
    ['set between dashes: em dash', '— 1 —'],
    ['set between dashes: hyphen', '- 1 -'],
    ['set between dashes: en dash', '– Пролог –'],
    ['set between dashes: numbered chapter', '— Глава 1 —'],
    ['dotted title: section number', '1.2.Введение'],
    ['dotted title: section number, Latin', '2.1.Prologue'],
    ['dotted title: date', '12.04.Понедельник'],
    ['dotted title: Cyrillic initials', 'А.С.Пушкин'],
    ['dotted title: Latin initials', 'J.R.R.Tolkien'],
    ['two-part name, not treated as a domain', 'likebook.ru'],
  ])('%s', (_rule, label) => {
    expect(isTitleLikeTocLabel(label)).toBe(true);
  });
});

/* #6733: a label that starts with a chapter word and a number gets a higher length limit. */
describe('isTitleLikeTocLabel with a numbered chapter label', () => {
  /* The label padded with invented words to `length` code points. */
  const long = (start: string, length = 150) =>
    `${start} ${'and so on '.repeat(30)}`.slice(0, length - 1) + '.';

  it.each([
    ['Глава 4, 105 code points', long('Глава 4 Философия', 105)],
    ['Глава XI, 111 code points', long('Глава XI ПОВЕСТВУЮЩАЯ', 111)],
    ['Chapter 12', long('Chapter 12')],
    ['upper case CHAPTER IV', long('CHAPTER IV')],
    ['Часть 2 with a full stop', long('Часть 2.')],
    ['part 3 with a colon', long('part 3:')],
    ['exactly 200 code points', long('Глава 4', 200)],
  ])('keeps %s', (_case, label) => {
    expect([...label].length).toBeGreaterThan(100);
    expect(isTitleLikeTocLabel(label)).toBe(true);
  });

  it.each([
    ['201 code points', long('Глава 4', 201)],
    ['a whole paragraph', long('Глава 1', 260)],
    ['Part of the reason', long('Part of the reason')],
    ['Глава семьи', long('Глава семьи')],
    ['Chapter and verse', long('Chapter and verse')],
    ['a word that starts like a numeral: Part Imagine', long('Part Imagine')],
    ['a word that starts like a numeral: Глава Идол', long('Глава Идол')],
    ['lower case letters that spell a numeral', long('Part did')],
    ['a Cyrillic letter right after a numeral', long('Глава XЯ')],
    ['a number run into a word', long('Глава 4я')],
    ['no space before the number', long('Глава4')],
    ['the chapter word not at the start', long('Июль, 1941 год, глава вторая')],
    ['ordinary prose', long('The lighthouse keeper climbed')],
  ])('drops %s', (_case, label) => {
    expect([...label].length).toBeGreaterThan(100);
    expect(isTitleLikeTocLabel(label)).toBe(false);
  });
});
