// #6046: build the committed public-domain fixture for the "bare-numeral chapter
// heading" shape found by the library sweep (6046-library-sweep.mjs). Source: Project
// Gutenberg #11 (Alice's Adventures in Wonderland), chapters I-IV. Each "CHAPTER I."
// heading line is rewritten to a bare numeral ("1") set as a large centred block, the
// way many commercial PDFs typeset chapter openers. Usage:
//   node docs/testing/6046-make-fixture.mjs <path to Gutenberg 11.txt> <out dir>
// Writes gutenberg-alice-bare-numeral.txt and .pdf into <out dir>.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'));
const { chromium } = require('playwright');
const [src, outDir] = process.argv.slice(2, 4).map((p) => resolve(p));

const lines = readFileSync(src, 'utf8').replace(/\r\n/g, '\n').split('\n');
const start = lines.findIndex((l) => l.startsWith('*** START OF'));
const ch = (n) => lines.findIndex((l, i) => i > start && l.trim() === `CHAPTER ${['I', 'II', 'III', 'IV', 'V'][n]}.`);
const header = lines.slice(0, start + 1); // keeps the Gutenberg header/licence lines
const bodies = [0, 1, 2, 3].map((n) => lines.slice(ch(n) + 1, ch(n + 1)));
const footer = ['', '*** END OF THIS EXCERPT OF THE PROJECT GUTENBERG EBOOK ALICE\'S ADVENTURES IN WONDERLAND ***'];

const txt = [...header, '', ...bodies.flatMap((b, i) => [String(i + 1), ...b]), ...footer].join('\n');
writeFileSync(join(outDir, 'gutenberg-alice-bare-numeral.txt'), txt);

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const paras = (b) => b.join('\n').split(/\n\s*\n/).map((p) => `<p>${esc(p.trim().replace(/\n/g, ' '))}</p>`).join('');
const html = `<html><body style="font:12pt Georgia,serif;margin:0">${bodies
  .map((b, i) => `<h2 style="text-align:center;font-size:40pt;margin:2.5em 0 1em;page-break-before:${i ? 'always' : 'auto'}">${i + 1}</h2>${paras(b)}`)
  .join('')}</body></html>`;
const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent(html);
await page.pdf({ path: join(outDir, 'gutenberg-alice-bare-numeral.pdf'), format: 'A4', margin: { top: '20mm', bottom: '20mm', left: '20mm', right: '20mm' } });
await browser.close();
