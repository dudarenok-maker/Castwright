/* #6301 — which chapters with line breaks inside their paragraphs are joined for the
   short stage-2 format, by where the text came from. */

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { MANUSCRIPT_EXTRACTOR_VERSION } from '../parsers/version.js';
import { parseText } from '../parsers/text.js';
import type { ManuscriptFormat } from '../store/manuscripts.js';
import { wrapLines } from '../test-utils/wrap-lines.js';
import { conventionsFor } from './dialogue-structure/lang/index.js';
import { JOINED_LAYOUTS, joinForUnits } from './stage2-wrapped.js';
import { hasWrappedLines, joinWrappedLines } from './wrapped-lines.js';

const en = conventionsFor('en')!;
const CHAPTERS = parseText(
  readFileSync(new URL('../__fixtures__/the-coalfall-commission.md', import.meta.url), 'utf8'),
  { format: 'markdown', extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION },
).chapters;
const COALFALL = CHAPTERS.find((c) => c.title.startsWith('Chapter One'))!.body;

const WRAPPED = wrapLines(COALFALL);
const NO_BLANKS = wrapLines(COALFALL, [72], '\n');
const UNEVEN = wrapLines(COALFALL, [72, 72, 40, 72, 68]);

describe('joinForUnits', () => {
  it('joins a plain-text chapter whose paragraphs are separated by blank lines', () => {
    const joined = joinForUnits(WRAPPED, en, 'plaintext');
    expect(joined).toEqual(joinWrappedLines(WRAPPED, en));
    expect('text' in joined && hasWrappedLines(joined.text)).toBe(false);
  });

  it.each<ManuscriptFormat | undefined>(['pdf', 'markdown', 'epub', 'mobi', undefined])(
    'does not join the same chapter from %s: not measured, or below the limits',
    (source) => {
      expect(joinForUnits(WRAPPED, en, source)).toEqual({ reason: 'source' });
    },
  );

  it('does not join plain text without blank lines between paragraphs, though the rule accepts it', () => {
    expect(joinWrappedLines(NO_BLANKS, en)).toHaveProperty('text');
    expect(joinForUnits(NO_BLANKS, en, 'plaintext')).toEqual({ reason: 'no-blank-lines' });
  });

  describe('when a source is turned on for every layout', () => {
    const shipped = { ...JOINED_LAYOUTS };
    afterEach(() => {
      Object.assign(JOINED_LAYOUTS, shipped);
    });

    it('joins it with and without blank lines between paragraphs', () => {
      JOINED_LAYOUTS.pdf = 'all';
      expect(joinForUnits(WRAPPED, en, 'pdf')).toHaveProperty('text');
      expect(joinForUnits(NO_BLANKS, en, 'pdf')).toHaveProperty('text');
    });
  });

  /* 20 paragraphs whose last line is short, so each stays one paragraph when joined. */
  it.each([
    [12, 'joins'],
    [11, 'does not join'],
  ])('with %i of 20 paragraphs set apart by blank lines, %s the chapter', (blocks, outcome) => {
    const paragraphs = CHAPTERS.flatMap((c) => c.body.split(/\n+/))
      .map((p) => wrapLines(p))
      .filter((p) => p.includes('\n') && p.split('\n').at(-1)!.length < 50)
      .slice(0, 20);
    expect(paragraphs).toHaveLength(20);
    const chapter = paragraphs.map((p, i) => (i === 0 ? '' : i < blocks ? '\n\n' : '\n') + p).join('');
    const joined = joinWrappedLines(chapter, en);
    expect('text' in joined && joined.text.split('\n\n')).toHaveLength(20);
    expect(joinForUnits(chapter, en, 'plaintext')).toEqual(
      outcome === 'joins' ? joined : { reason: 'no-blank-lines' },
    );
  });

  it('passes on why the rule refused a chapter', () => {
    expect(joinForUnits(UNEVEN, en, 'plaintext')).toEqual({ reason: 'uneven-width' });
  });

  it('joins English only, the language the rule was measured on', () => {
    expect(joinForUnits(WRAPPED, { ...en, language: 'de' }, 'plaintext')).toEqual({ reason: 'language' });
  });
});
