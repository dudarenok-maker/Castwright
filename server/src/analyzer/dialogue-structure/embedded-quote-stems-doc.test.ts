import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EMBEDDED_QUOTE_POSTPOSED_STEMS, EMBEDDED_QUOTE_TAG_STEMS } from './parser.js';

/* #6028/#6062: the calibration doc carries the shipped tag-verb stem list
   (`TAG_STEMS`). This pins the code's list to the doc's, so the two cannot drift. */
const DOC = fileURLToPath(
  new URL('../../../../docs/testing/6028-embedded-quote-calibration.md', import.meta.url),
);

function docStems(title = '### The tag-verb stems the rule uses'): Record<string, string[]> {
  const md = readFileSync(DOC, 'utf8');
  const heading = md.indexOf(title);
  expect(heading).toBeGreaterThan(-1);
  const open = md.indexOf('```ts', heading);
  const close = md.indexOf('```', open + 5);
  expect(open).toBeGreaterThan(-1);
  expect(close).toBeGreaterThan(open);
  const block = md.slice(open + 5, close);
  const out: Record<string, string[]> = {};
  for (const m of block.matchAll(/^\s*([a-z]{2}):\s*\[([\s\S]*?)\],?\s*$/gm)) {
    out[m[1]] = [...m[2].matchAll(/'([^']*)'|"([^"]*)"/g)].map((s) => s[1] ?? s[2]);
  }
  return out;
}

describe('#6028 embedded-quote tag stems vs the calibration doc', () => {
  it('the doc lists exactly the languages the code lists', () => {
    expect(Object.keys(docStems()).sort()).toEqual(Object.keys(EMBEDDED_QUOTE_TAG_STEMS).sort());
  });

  for (const lang of Object.keys(EMBEDDED_QUOTE_TAG_STEMS)) {
    it(`${lang}: the doc's TAG_STEMS equals the code's list, in order`, () => {
      expect(docStems()[lang]).toEqual(EMBEDDED_QUOTE_TAG_STEMS[lang]);
    });
  }
});

describe('#6062 es postposed-only stems (addition H) vs the calibration doc', () => {
  const doc = () => docStems('### The es postposed-only stems (addition H)');
  it('the doc lists exactly the languages the code lists', () => {
    expect(Object.keys(doc()).sort()).toEqual(Object.keys(EMBEDDED_QUOTE_POSTPOSED_STEMS).sort());
  });
  for (const lang of Object.keys(EMBEDDED_QUOTE_POSTPOSED_STEMS)) {
    it(`${lang}: the doc's list equals the code's, in order`, () => {
      expect(doc()[lang]).toEqual(EMBEDDED_QUOTE_POSTPOSED_STEMS[lang]);
    });
  }
});
