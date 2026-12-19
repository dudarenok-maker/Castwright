// #6046: build the committed fixture for the "running folio drawn first on every page"
// shape (PR #6061 review): a header page number, as a LaTeX/fancyhdr or Word header
// emits it, reaches pdf-parse 2 as `...last body line\n\n7\nFirst body line` - a lone
// numeral after a blank line, i.e. a bare-numeral opener candidate on EVERY page.
// Synthetic text (no third-party content): 6 chapters headed CHAPTER I. ... CHAPTER VI.,
// paginated by hand into 22 A4 pages, the last page of each chapter short. Usage:
//   node docs/testing/6046-make-folio-fixture.mjs <out dir>
// Writes folio-header-roman.pdf into <out dir>.
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'));
const { chromium } = require('playwright');
const outDir = resolve(process.argv[2]);

const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI'];
const PAGES_PER_CHAPTER = [4, 3, 5, 3, 4, 3];
const sentence = (seed) =>
  `Then ${seed} walked on along the river road, and the long grey evening settled over the fields while the others followed.`;
const body = (seed, chars) => {
  let s = '';
  for (let i = 0; s.length < chars; i++) s += `${sentence(`${seed}-${i}`)} `;
  return s.trim();
};

let folio = 0;
const pages = [];
PAGES_PER_CHAPTER.forEach((count, ch) => {
  for (let p = 0; p < count; p++) {
    folio++;
    const last = p === count - 1;
    const head = p === 0 ? `<h2>CHAPTER ${ROMAN[ch]}.</h2>` : '';
    pages.push(
      `<div style="page-break-after:always"><div style="text-align:right;font-size:9pt">${folio}</div>${head}<p>${body(`c${ch}p${p}`, last ? 900 : 2700)}</p></div>`,
    );
  }
});

const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent(`<html><body style="font:10pt Georgia,serif">${pages.join('')}</body></html>`);
await page.pdf({ path: join(outDir, 'folio-header-roman.pdf'), format: 'A4' });
await browser.close();
