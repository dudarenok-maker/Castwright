/* #6658 — a units reply that is not valid JSON, read by its entries. */

import { describe, it, expect } from 'vitest';
import { stage2UnitsSchema } from '../../handoff/schemas.js';
import { parseAndValidate } from './parse.js';
import { readSlippedUnits } from './units-slips.js';

const LINES = '1: “Go,”\n2: said Wren.\n\n3: He left.';
const read = (raw: string) => readSlippedUnits(raw, LINES);

const ONE = '[1,"Go","wren"]';
const TWO = '[2,"said","narrator"]';
const THREE = '[3,"He","narrator"]';
const ENTRIES = [
  [1, 'Go', 'wren'],
  [2, 'said', 'narrator'],
  [3, 'He', 'narrator'],
];
const GOOD = `{"u":[${ONE},${TWO},${THREE}]}`;

describe('readSlippedUnits', () => {
  it.each([
    ['a quote before the next number', `{"u":[[1,"Go","wren"},{"2,"said","narrator"},${THREE}]}`],
    ['braces for an entry’s brackets', `{"u":[[1,"Go","wren"},{2,"said","narrator"},${THREE}]}`],
    ['an entry closed with a brace', `{"u":[[1,"Go","wren"},${TWO},${THREE}]}`],
    ['a quote and a brace at the end', `{"u":[${ONE},${TWO},[3,"He","narrator"}]}`],
    ['a quote after the last entry', `{"u":[${ONE},${TWO},[3,"He","narrator""}]}`],
    ['braces piled up at the end', `{"u":[${ONE},${TWO},[3,"He","narrator"}]}]}`],
    ['no quote before the first word', `{"u":[${ONE},[2,said","narrator"],${THREE}]}`],
    ['a number in quotes', `{"u":[[1,"Go","wren"},{"2","said","narrator"},${THREE}]}`],
    ['a code fence', `\`\`\`json\n{"u":[{1,"Go","wren"},${TWO},${THREE}]}\n\`\`\``],
  ])('reads a reply with %s', (_name, raw) => {
    expect(() => JSON.parse(raw)).toThrow();
    expect(read(raw)).toEqual({ u: ENTRIES });
  });

  it('keeps extras that a slip follows', () => {
    const raw = `{"u":[[1,"Go","wren",{"e":"excited"}},{"2,"said","narrator",{"c":0.5,"split":{"start":"Wren","who":"wren","e":"sad"}}},${THREE}]}`;
    expect(read(raw)).toEqual({
      u: [
        [1, 'Go', 'wren', { e: 'excited' }],
        [2, 'said', 'narrator', { c: 0.5, split: { start: 'Wren', who: 'wren', e: 'sad' } }],
        [3, 'He', 'narrator'],
      ],
    });
  });

  it('drops a tone object, as a valid reply does', () => {
    const entry = '[1,"Go","wren",{"t":{"w":50,"p":50,"a":50,"e":50}}';
    const good = parseAndValidate(`{"u":[${entry}],${TWO},${THREE}]}`, stage2UnitsSchema);
    expect(read(`{"u":[${entry}},${TWO},${THREE}]}`)).toEqual(good.ok && good.value);
  });

  it('drops a tone written out in full, as a valid reply does', () => {
    const entry = '[1,"Go","wren",{"tone":{"warmth":50,"pace":50,"authority":40,"emotion":30}}';
    const good = parseAndValidate(`{"u":[${entry}],${TWO},${THREE}]}`, stage2UnitsSchema);
    expect(read(`{"u":[${entry}},${TWO},${THREE}]}`)).toEqual(good.ok && good.value);
  });

  it('keeps brackets, commas and escaped quotes inside a first word', () => {
    const word = '"Go],[2,\\"';
    const raw = `{"u":[[1,${JSON.stringify(word)},"wren"},{2,"said","narrator"},${THREE}]}`;
    expect(read(raw)?.u[0]).toEqual([1, word, 'wren']);
  });

  it('gives a valid reply its own value', () => {
    const full = `{"u":[[1,"\\"Go,","wren",{"e":"sad","split":{"start":"Wren","who":"wren"}}],${TWO},${THREE}]}`;
    expect(read(full)).toEqual(stage2UnitsSchema.parse(JSON.parse(full)));
  });

  it.each([
    ['misses a number', `{"u":[${ONE},${THREE}}]}`],
    ['stops before the last number', `{"u":[${ONE},${TWO}}]}`],
    ['repeats a number', `{"u":[${ONE},${TWO},${TWO},${THREE}}]}`],
    ['has its numbers out of order', `{"u":[${TWO},${ONE},${THREE}}]}`],
    ['goes past the last number', `{"u":[${ONE},${TWO},${THREE},[4,"No","wren"}]}`],
    ['has a number with a leading zero', `{"u":[${ONE},[02,"said","narrator"},${THREE}]}`],
    ['has entries with no bracket between them', `{"u":[[1,"Go","wren",2,"said","narrator"},${THREE}]}`],
    ['has entries with no comma between them', `{"u":[[1,"Go","wren"}{2,"said","narrator"},${THREE}]}`],
    ['has a word after an entry', `{"u":[[1,"Go","wren"],sad,${TWO},${THREE}]}`],
    ['has a quote after a number with none before it', `{"u":[${ONE},[2","said","narrator"},${THREE}]}`],
    ['has a colon after a number', `{"u":[${ONE},{"2":"said","narrator"},${THREE}]}`],
    ['has a second speaker', `{"u":[[1,"Go","wren","maerin"},${TWO},${THREE}]}`],
    ['has a delivery without braces', `{"u":[[1,"Go","wren","e":"sad"},${TWO},${THREE}]}`],
    ['has text before the reply', `Here: {"u":[${ONE},${TWO},${THREE}}]}`],
    ['has text after the reply', `{"u":[${ONE},${TWO},${THREE}]} done}`],
    ['has another key', `{"x":1,"u":[${ONE},${TWO},${THREE}}]}`],
    ['has no first word', `{"u":[${ONE},[2,","narrator"],${THREE}]}`],
    ['has a bare first word of two words', `{"u":[${ONE},[2,said Wren","narrator"],${THREE}]}`],
    ['has a bare first word with no speaker string', `{"u":[${ONE},[2,said",narrator],${THREE}]}`],
    ['has no speaker', `{"u":[${ONE},[2,"said"],${THREE}}]}`],
    ['has a speaker without quotes', `{"u":[${ONE},[2,"said",narrator],${THREE}]}`],
    ['has a speaker id with a bracket in it', `{"u":[[1,"Go","wren]"},${TWO},${THREE}]}`],
    ['has a split speaker with a space', `{"u":[[1,"Go","wren",{"split":{"start":"a","who":"the wren"}}},${TWO},${THREE}]}`],
    ['has a delivery that is not one', `{"u":[[1,"Go","wren",{"e":"loud"}},${TWO},${THREE}]}`],
    ['has an unknown extra', `{"u":[[1,"Go","wren",{"x":1}},${TWO},${THREE}]}`],
    ['has a full tone with a word in it', `{"u":[[1,"Go","wren",{"tone":{"warmth":"high","pace":1,"authority":1,"emotion":1}}},${TWO},${THREE}]}`],
    ['has a tone of another shape', `{"u":[[1,"Go","wren",{"t":{"w":50}}},${TWO},${THREE}]}`],
    ['has extras closed with a bracket', `{"u":[[1,"Go","wren",{"e":"sad"]],${TWO},${THREE}]}`],
    ['has extras that were never closed', `{"u":[[1,"Go","wren",{"e":"sad"],${TWO},${THREE}]}`],
    ['has two extras', `{"u":[[1,"Go","wren",{"e":"sad"},{"c":1}},${TWO},${THREE}]}`],
    ['has extras after the entry closed', `{"u":[[1,"Go","wren"],{"e":"sad"},${TWO},${THREE}]}`],
    ['is cut inside a string', `{"u":[${ONE},${TWO},[3,"He","narr`],
    ['is cut after the last speaker', `{"u":[${ONE},${TWO},[3,"He","narrator"`],
  ])('reads nothing of a reply that %s', (_name, raw) => {
    expect(read(raw)).toBeNull();
  });

  it('never takes a cut-off reply for a different complete one', () => {
    const full = `{"u":[${ONE},${TWO},[3,"He","narrator",{"e":"sad"}]]}`;
    for (let end = 0; end < full.length; end++) {
      const got = read(full.slice(0, end));
      if (got) expect(got).toEqual(JSON.parse(full));
    }
  });

  it('reads nothing without the numbered lines', () => {
    expect(readSlippedUnits(GOOD, '')).toBeNull();
  });
});
