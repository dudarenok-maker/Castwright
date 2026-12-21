// Guards against two pdfjs-dist copies in one server process. pdf-parse bundles
// its own pdfjs-dist, and pdf-structure.ts imports pdfjs-dist directly. If the
// two resolve to different copies they share global worker state and crash with
// "API vN does not match Worker vM". The server pins pdfjs-dist to the exact
// version pdf-parse declares, so npm installs one hoisted copy.

import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const pdfParseEntry = require.resolve('pdf-parse');
const fromPdfParse = createRequire(pdfParseEntry);
// pdf-parse does not export its package.json, so walk up from the entry to find it.
let pdfParseDir = dirname(pdfParseEntry);
while (!existsSync(join(pdfParseDir, 'package.json'))) pdfParseDir = dirname(pdfParseDir);

describe('pdfjs-dist single copy (#6074)', () => {
  it('server and pdf-parse resolve the same pdfjs-dist path and version', () => {
    const a = require.resolve('pdfjs-dist/package.json');
    const b = fromPdfParse.resolve('pdfjs-dist/package.json');
    expect(b).toBe(a);
    expect(fromPdfParse('pdfjs-dist/package.json').version).toBe(require('pdfjs-dist/package.json').version);
  });

  it('the pinned version equals pdf-parse declared pdfjs-dist dependency', () => {
    const serverPkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const pdfParsePkg = JSON.parse(readFileSync(join(pdfParseDir, 'package.json'), 'utf8'));
    expect(serverPkg.dependencies['pdfjs-dist']).toBe(pdfParsePkg.dependencies['pdfjs-dist']);
  });
});
