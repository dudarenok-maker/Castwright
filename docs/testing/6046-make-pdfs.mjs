// #6046: render Project Gutenberg HTML editions to PDF the way a user would
// (Chromium print-to-PDF via Playwright). Usage, from any directory:
//   node docs/testing/6046-make-pdfs.mjs <dir holding <id>.html> <out dir> [id,id,...]
// Writes <id>.pdf (plain A4) and <id>-hf.pdf (A4 with a running title header
// and a page-number footer, as many distributed PDFs carry) and <id>-txt.pdf.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const require = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'));
const { chromium } = require('playwright');

const [inDir, outDir] = process.argv.slice(2, 4).map((p) => resolve(p));
const ids = (process.argv[4] ?? '5230').split(',');

// The same book as a user prints it from a text editor: the plain-text edition,
// monospace, wrapped by the browser, one PDF per book (<id>-txt.pdf).
async function renderTxt(id) {
  const text = readFileSync(join(inDir, `${id}.txt`), 'utf8')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;');
  const page = await browser.newPage();
  await page.setContent(`<pre style="white-space:pre-wrap;font:11pt 'Courier New',monospace">${text}</pre>`);
  await page.pdf({ path: join(outDir, `${id}-txt.pdf`), format: 'A4' });
  await page.close();
}

const browser = await chromium.launch();
for (const id of ids) {
  await renderTxt(id);
  const page = await browser.newPage();
  await page.goto(pathToFileURL(join(inDir, `${id}.html`)).href, { waitUntil: 'load' });
  const title = (await page.title())
    .replace(/\s*\|.*$/, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;');
  await page.pdf({ path: join(outDir, `${id}.pdf`), format: 'A4' });
  await page.pdf({
    path: join(outDir, `${id}-hf.pdf`),
    format: 'A4',
    displayHeaderFooter: true,
    margin: { top: '25mm', bottom: '25mm', left: '15mm', right: '15mm' },
    headerTemplate: `<div style="font-size:9px;width:100%;text-align:center">${title}</div>`,
    footerTemplate: '<div style="font-size:9px;width:100%;text-align:center"><span class="pageNumber"></span></div>',
  });
  await page.close();
}
await browser.close();

