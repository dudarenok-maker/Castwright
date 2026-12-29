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
    ['footnote mark: [1]', '[1]'],
    ['footnote mark: [12]', '[12]'],
    ['dialogue line: hyphen', '- Режь пальцы!'],
    ['dialogue line: en dash', '– Да.'],
    ['dialogue line: em dash', '— Нет.'],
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
  ])('%s', (_rule, label) => {
    expect(isTitleLikeTocLabel(label)).toBe(true);
  });
});
