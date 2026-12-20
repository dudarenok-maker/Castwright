import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parsePdf } from './pdf.js';
import { MANUSCRIPT_EXTRACTOR_VERSION } from './version.js';
import { readOutlineWithPages } from './pdf-structure.js';

const here = dirname(fileURLToPath(import.meta.url));
const load = (f: string) => readFileSync(join(here, '__fixtures__', f));

describe('readOutlineWithPages (#6074)', () => {
  it('reads a two-part outline with ascending page indices', async () => {
    const out = await readOutlineWithPages(new Uint8Array(load('structure-outline-parts.pdf')));
    expect(out).not.toBeNull();
    expect(out).toHaveLength(2);
    const flat: number[] = [];
    for (const part of out!) {
      expect(part.children).toHaveLength(3);
      flat.push(part.pageIndex as number);
      for (const c of part.children) flat.push(c.pageIndex as number);
    }
    for (const p of flat) expect(typeof p).toBe('number');
    for (let i = 1; i < flat.length; i++) expect(flat[i]).toBeGreaterThanOrEqual(flat[i - 1]);
  });

  it('returns null when there is no outline', async () => {
    expect(await readOutlineWithPages(new Uint8Array(load('structure-typo-notes.pdf')))).toBeNull();
  });

  it('coexists with parsePdf on the same buffer in one process', async () => {
    const buf = load('structure-outline-parts.pdf');
    const parsed = await parsePdf(buf, { fileName: 'structure-outline-parts.pdf', extractorVersion: MANUSCRIPT_EXTRACTOR_VERSION });
    const outline = await readOutlineWithPages(new Uint8Array(buf));
    expect(parsed.chapters.length).toBeGreaterThan(0);
    expect(outline).not.toBeNull();
    expect(buf.byteLength).toBeGreaterThan(0);
  });
});
