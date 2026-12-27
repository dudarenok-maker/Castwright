/* #6490 — a units reply with broken brackets, read line by line. */

import { describe, it, expect } from 'vitest';
import { readUnitsLineByLine } from './units-lines.js';

const LINES = '1: “Go,”\n2: said Wren.\n\n3: He left.';
const read = (raw: string) => readUnitsLineByLine(raw, LINES);

const ONE = '[1,"Go","wren"]';
const TWO = '[2,"said","narrator"]';
const THREE = '[3,"He","narrator",{"e":"sad","split":{"start":"left","who":"wren"}}]';
const ENTRIES = [
  [1, 'Go', 'wren'],
  [2, 'said', 'narrator'],
  [3, 'He', 'narrator', { e: 'sad', split: { start: 'left', who: 'wren' } }],
];

describe('readUnitsLineByLine', () => {
  it.each([
    ['a bracket too many', `{"u":[${ONE}],${TWO},${THREE}]}`],
    ['no closing bracket on a line', `{"u":[[1,"Go","wren",${TWO},${THREE}]}`],
    ['no closing brace on the extras', `{"u":[[1,"Go","wren",{"e":"angry"],${TWO},${THREE}]}`],
    ['a brace for a line’s bracket', `{"u":[{1,"Go","wren"},${TWO},${THREE}]}`],
    ['a speaker in brackets', `{"u":[[1,"Go",["wren"]],${TWO},${THREE}]}`],
    ['extras without braces', `{"u":[[1,"Go","wren","c":0.5],${TWO},${THREE}]}`],
    ['a code fence', `\`\`\`json\n{"u":[${ONE},${TWO},${THREE}}\n\`\`\``],
  ])('reads a reply with %s', (_name, raw) => {
    expect(read(raw)?.u.map((entry) => entry.slice(0, 3))).toEqual(
      ENTRIES.map((entry) => entry.slice(0, 3)),
    );
  });

  it('keeps a delivery inside its split’s braces on the split', () => {
    const three = '[3,"He","narrator",{"split":{"start":"left","who":"wren","e":"sad"}}]';
    expect(read(`{"u":[${ONE}],${TWO},${three}]}`)?.u[2][3]).toEqual({
      split: { start: 'left', who: 'wren', e: 'sad' },
    });
  });

  it('keeps a line’s extras, the split included', () => {
    expect(read(`{"u":[${ONE}],${TWO},${THREE}]}`)?.u[2]).toEqual(ENTRIES[2]);
  });

  it.each([
    ['misses a line', `{"u":[${ONE}],${THREE}]}`],
    ['repeats a line', `{"u":[${ONE}],${TWO},${TWO},${THREE}]}`],
    ['numbers a line past the last', `{"u":[${ONE}],${TWO},${THREE},[4,"No","wren"]]}`],
    ['has a speaker id with a bracket in it', `{"u":[[1,"Go","[wren"]],${TWO},${THREE}]}`],
    ['has a split speaker with a space', `{"u":[${ONE}],${TWO},${THREE.replace('"wren"}', '"the wren"}')}]}`],
    ['has a delivery without its name', `{"u":[[1,"Go","wren","sad"]],${TWO},${THREE}]}`],
    ['has a delivery that is not one', `{"u":[[1,"Go","wren",{"e":"loud"}],${TWO},${THREE}]}`],
    ['has a line whose speaker cannot be read', `{"u":[[1,"Go",wren],${TWO},${THREE}]}`],
    ['has a line followed by more of it', `{"u":[[1,"Go","wren"],"sad",${TWO},${THREE}]}`],
    [
      'writes a delivery after its split, where it is the line’s own',
      `{"u":[${ONE}],${TWO},[3,"He","narrator",{"split":{"start":"left","who":"wren"}},"e":"sad"]]}`,
    ],
    [
      'writes a confidence after its split, inside the extras',
      `{"u":[${ONE}],${TWO},[3,"He","narrator",{"split":{"start":"left","who":"wren"},"c":0.5}]]}`,
    ],
    [
      'writes a delivery after a split whose braces are wrong',
      `{"u":[${ONE}],${TWO},[3,"He","narrator",{"split":{"start":"left","who":"wren"],"e":"sad"}]]}`,
    ],
    [
      'writes a delivery after a split that was never closed',
      `{"u":[${ONE}],${TWO},[3,"He","narrator",{"split":{"start":"left","who":"wren","e":"sad"}]]}`,
    ],
  ])('reads nothing of a reply that %s', (_name, raw) => {
    expect(read(raw)).toBeNull();
  });

  it('never takes a cut-off reply for a different complete one', () => {
    const full = `{"u":[${ONE},${TWO},${THREE}]}`;
    for (let end = 0; end < full.length; end++) {
      const got = read(full.slice(0, end));
      if (got) expect(got.u).toEqual(ENTRIES);
    }
    expect(read(full.slice(0, full.indexOf(',"split"')))).toBeNull();
    expect(read(`{"u":[${ONE},${TWO},[3,"He","narrator"`)).toBeNull();
  });

  it('reads nothing without the numbered lines', () => {
    expect(readUnitsLineByLine('{"u":[]}', '')).toBeNull();
  });
});
