/* #6396 -- the two checks a backup's cast and text corrections must pass. */
import { describe, expect, it } from 'vitest';
import { checkPortableCast, checkPortableEdits } from './portable-files.js';

const bytes = (text: string): Buffer => Buffer.from(text, 'utf8');
const BOM = String.fromCharCode(0xfeff);

describe('checkPortableCast', () => {
  it.each([
    ['rows with ids', '{"characters":[{"id":"narrator"},{"id":"alice","name":"Alice"}]}'],
    ['no rows', '{"characters":[]}'],
    ['a leading BOM', `${BOM}{"characters":[{"id":"narrator"}]}`],
  ])('accepts %s', (_name, text) => {
    expect(checkPortableCast(bytes(text))).toBeNull();
  });

  it.each([
    ['empty bytes', ''],
    ['not JSON', '{"characters":['],
    ['null', 'null'],
    ['an array', '[]'],
    ['no characters', '{}'],
    ['characters that is not an array', '{"characters":{}}'],
    ['a row that is null', '{"characters":[null]}'],
    ['a row that is a string', '{"characters":["alice"]}'],
    ['a row that is an array', '{"characters":[[]]}'],
    ['a row without an id', '{"characters":[{"name":"Alice"}]}'],
    ['a row with an empty id', '{"characters":[{"id":""}]}'],
    ['a row with a number id', '{"characters":[{"id":7}]}'],
    ['one bad row after a good one', '{"characters":[{"id":"a"},{}]}'],
  ])('refuses %s', (_name, text) => {
    expect(checkPortableCast(bytes(text))).toEqual(expect.any(String));
  });
});

describe('checkPortableEdits', () => {
  it.each([
    ['sentences', '{"sentences":[{"id":1,"chapterId":1}]}'],
    ['no sentences', '{}'],
    ['a leading BOM', `${BOM}{"sentences":[]}`],
  ])('accepts %s', (_name, text) => {
    expect(checkPortableEdits(bytes(text))).toBeNull();
  });

  it.each([
    ['empty bytes', ''],
    ['not JSON', '{"sentences":'],
    ['null', 'null'],
    ['an array', '[]'],
    ['a number', '3'],
    ['sentences that is an object', '{"sentences":{}}'],
    ['sentences that is null', '{"sentences":null}'],
  ])('refuses %s', (_name, text) => {
    expect(checkPortableEdits(bytes(text))).toEqual(expect.any(String));
  });
});
