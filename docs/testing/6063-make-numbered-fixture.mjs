// #6063: build the committed, Castwright-owned fixture for the "N. Title" chapter-heading
// shape (calibre-style conversions): every chapter opens with `<number>. <Title>` on a single
// line that pdf-parse emits with NO blank line before or after it, and the book opens with a
// contents list of the same lines. All text is generated here from a small invented word pool;
// nothing comes from any real book. Follows docs/testing/6046-make-fixture.mjs (headless
// Chromium prints HTML to PDF). Usage:
//   node docs/testing/6063-make-numbered-fixture.mjs [out dir]
// Default out dir: server/src/parsers/__fixtures__ (writes numbered-heading-run.pdf).
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, '..', '..', 'package.json'));
const { chromium } = require('playwright');
const outDir = resolve(process.argv[2] ?? join(here, '..', '..', 'server', 'src', 'parsers', '__fixtures__'));

const TITLES = [
  'The Lantern Maker', 'A Letter From the Coast', 'Salt and Copper', 'The Night Ferry',
  'What the Tide Left', 'Mending the Nets', 'The Clockwright Returns', 'Under a Paper Moon',
];
const SUBJECTS = ['The harbour clerk', 'Ilsa Marrow', 'The old ferryman', 'A lamp-trimmer', 'Corin the net-mender', 'The clockwright', 'Her sister', 'The night watch'];
const VERBS = ['carried the ledger down to the quay', 'counted the lamps along the sea wall', 'spoke quietly about the weather', 'watched the tide turn against the pilings', 'oiled the hinges of the harbour gate', 'argued over the price of rope', 'read the letter twice and folded it small', 'waited for the last ferry to clear the bar'];
const TAILS = ['while the gulls wheeled over the empty market', 'and nobody on the quay said a word about it', 'because the fog had come in early that year', 'though the bells had stopped an hour before', 'as the lanterns were lit one by one', 'with the patience of someone who had done it for years', 'and the water slapped steadily at the stones', 'before the first light touched the chimneys'];

// Deterministic body text: each chapter is >= 1,500 characters, several paragraphs.
function chapterParas(n) {
  const paras = [];
  for (let p = 0; p < 4; p++) {
    const sentences = [];
    for (let s = 0; s < 4; s++) {
      const i = n * 7 + p * 3 + s;
      sentences.push(`${SUBJECTS[i % 8]} ${VERBS[(i * 3 + 1) % 8]} ${TAILS[(i * 5 + 2) % 8]}.`);
    }
    paras.push(sentences.join(' '));
  }
  return paras;
}

const heading = (n) => `${n + 1}. ${TITLES[n]}`;
const toc = TITLES.map((_, n) => `<div class="toc">${heading(n)}</div>`).join('');
const intro = [
  'This short invented novella exists only to exercise the importer. It has an unnumbered opening note, a contents list, and eight numbered chapters.',
  'Nothing here is taken from a published book; the sentences are assembled from a small word pool by the script that prints this file. Read it as a plain test page and nothing more.',
];
const body = TITLES.map((_, n) => `<div class="h">${heading(n)}</div>${chapterParas(n).map((t) => `<p>${t}</p>`).join('')}`).join('');
// Headings are bold and a little larger but carry no margin, padding or page break, so
// pdf-parse sees them butted directly against the paragraphs around them.
const html = `<html><head><style>
body{font:11pt Georgia,serif;margin:0;line-height:1.35}
p{margin:0;text-indent:1.2em;text-align:justify}
.h{font-weight:bold;font-size:13pt;margin:0;padding:0}
.toc{margin:0;padding:0}
</style></head><body>${toc}${intro.map((t) => `<p>${t}</p>`).join('')}${body}</body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent(html);
await page.pdf({ path: join(outDir, 'numbered-heading-run.pdf'), format: 'Letter', margin: { top: '22mm', bottom: '22mm', left: '22mm', right: '22mm' } });
await browser.close();
