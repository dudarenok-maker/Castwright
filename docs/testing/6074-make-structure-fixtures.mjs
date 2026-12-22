// #6074: build the committed, Castwright-owned PDF fixtures for the shapes that page text alone
// cannot tell apart: numbered notes inside a "Notes" chapter, numbered sections inside a
// chapter, and untitled numbered chapters grouped under parts. Three carry an embedded document
// outline (page.pdf({ outline: true }) builds one from h1-h6); two "typo" twins carry none and
// differ only by heading typography. All text is generated here from a small invented word pool;
// nothing comes from any real book. Follows docs/testing/6063-make-numbered-fixture.mjs
// (headless Chromium prints HTML to PDF). Usage:
//   node docs/testing/6074-make-structure-fixtures.mjs [out dir]
// Default out dir: server/src/parsers/__fixtures__.
// Pass --only=name.pdf[,name.pdf] to write just those files and leave the others untouched.
// #6088 adds structure-typography-chapters.pdf: 8 chapters at 18 pt, each on a new page with
// 3,500+ characters of body and a bold 14 pt section heading inside it, no outline, ~16 pages, so
// the chapter-level typography rule's gate (2 <= count <= pages / 2) can accept it.
// #6118 adds three version 8 shapes: structure-outline-prefixed.pdf (bookmarks carrying one extra
// leading number over non-bold headings, one of which wraps), structure-typography-midpage.pdf (bold
// headings partway down the page, no outline) and structure-outline-one-numbered.pdf (a trusted
// outline with a single numbered title).
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, '..', '..', 'package.json'));
const { chromium } = require('playwright');
const args = process.argv.slice(2);
const only = args.find((a) => a.startsWith('--only='))?.slice('--only='.length).split(',');
const outDir = resolve(args.find((a) => !a.startsWith('--')) ?? join(here, '..', '..', 'server', 'src', 'parsers', '__fixtures__'));

const TITLES = ['The Lantern Road', 'A Letter From the Coast', 'Salt and Copper', 'The Night Ferry'];
const SUBJECTS = ['The harbour clerk', 'Ilsa Marrow', 'The old ferryman', 'A lamp-trimmer', 'Corin the net-mender', 'The clockwright', 'Her sister', 'The night watch'];
const VERBS = ['carried the ledger down to the quay', 'counted the lamps along the sea wall', 'spoke quietly about the weather', 'watched the tide turn against the pilings', 'oiled the hinges of the harbour gate', 'argued over the price of rope', 'read the letter twice and folded it small', 'waited for the last ferry to clear the bar'];
const TAILS = ['while the gulls wheeled over the empty market', 'and nobody on the quay said a word about it', 'because the fog had come in early that year', 'though the bells had stopped an hour before', 'as the lanterns were lit one by one', 'with the patience of someone who had done it for years', 'and the water slapped steadily at the stones', 'before the first light touched the chimneys'];

// Deterministic prose: `paras` paragraphs of 4 sentences each, seeded by n (>= 1,500 chars at 4 paras).
function paras(n, count = 4) {
  const out = [];
  for (let p = 0; p < count; p++) {
    const sentences = [];
    for (let s = 0; s < 4; s++) {
      const i = n * 7 + p * 3 + s;
      sentences.push(`${SUBJECTS[i % 8]} ${VERBS[(i * 3 + 1) % 8]} ${TAILS[(i * 5 + 2) % 8]}.`);
    }
    out.push(`<p>${sentences.join(' ')}</p>`);
  }
  return out.join('');
}
const note = (n) => `<p class="note">${n}. ${SUBJECTS[n % 8]} ${VERBS[(n * 3) % 8]}.</p>`;

const chapters = (from, to) => TITLES.slice(from, to).map((t, k) => `<h1>${t}</h1>${paras(from + k)}`).join('');

// 5 true chapters: four word-titled, then a Notes section holding seven short numbered notes.
const notesBody = () => `${chapters(0, 4)}<h1>Notes</h1>${[1, 2, 3, 4, 5, 6, 7].map(note).join('')}`;

// 4 true chapters; chapter 1 holds five numbered sections, each opening with an h2 of just its number.
const sectionsBody = () => {
  const first = [1, 2, 3, 4, 5].map((n) => `<h2>${n}</h2>${paras(10 + n, 1)}`).join('');
  return `<h1>${TITLES[0]}</h1>${first}${chapters(1, 4)}`;
};

// 6 true chapters: two parts, each holding untitled numbered chapters 1-3 (h2).
const partsBody = () => {
  const part = (name, seed) => `<h1>${name}</h1>${[1, 2, 3].map((n) => `<h2>${n}</h2>${paras(seed + n)}`).join('')}`;
  return `${part('Part One', 20)}${part('Part Two', 30)}`;
};

// #6088: 8 invented chapter titles; each chapter opens a new page and holds one 14 pt bold section
// heading mid-chapter. Body prose is the same invented word pool (12 paragraphs, ~4,000+ chars).
const CHAPTER_TITLES = ['The Lantern Road', 'A Letter From the Coast', 'Salt and Copper', 'The Night Ferry', "The Clockwright's Debt", 'Low Water', 'The Net Loft', 'Last Light at the Bar'];
const SECTION_TITLES = ['The Ledger', 'The Sea Wall', 'The Price of Rope', 'The Late Ferry', 'The Hinges', 'The Turn of the Tide', 'The Second Letter', 'The Bells'];
const typographyChaptersBody = () =>
  CHAPTER_TITLES.map((t, k) => `<h1>${t}</h1>${paras(40 + k * 5, 6)}<h2>${SECTION_TITLES[k]}</h2>${paras(43 + k * 5, 6)}`).join('');
const typographyCss = `
body{font:11pt Georgia,serif;margin:0;line-height:1.35}
p{margin:0 0 .6em 0;text-indent:1.2em;text-align:justify}
h1{font-size:18pt;font-weight:bold;margin:0 0 .6em 0;break-before:page}
h1:first-child{break-before:auto}
h2{font-size:14pt;font-weight:bold;margin:1em 0 .4em 0}
`;

// #6088 review: the same book with a decorative floated drop cap on each chapter's first paragraph
// (`::first-letter`, 44 pt). Chromium paints the floated letter before the heading, so the text
// layer reads `T`, `The Lantern Road`, `hat morning...`: a one-character line far larger than the
// heading. Two openers: ordinary letters, and letters a bare-numeral read takes for roman numerals
// (I, M, L, D, C), so a drop cap picked as the chapter level would also merge chapters.
const OPENERS = ['That morning, the harbour clerk', 'When the tide turned, Ilsa', 'Nobody on the quay', 'By the second bell, the ferryman', 'Rain came early and the clockwright', 'Salt had crusted the lamps and her sister', 'Under the sea wall the night watch', 'Grey light found the net-mender'];
const ROMAN_OPENERS = ['In the end the harbour clerk', 'Many years on, Ilsa', 'In winter the old ferryman', 'Long after that, the lamp-trimmer', 'Dawn came late and the clockwright', 'Cold rain fell while her sister', 'It was low water when the night watch', 'Many boats stood idle while the net-mender'];
const dropCapBody = (openers) => () =>
  CHAPTER_TITLES.map((t, k) => `<h1>${t}</h1><p>${openers[k]} ${VERBS[k]} ${TAILS[(k * 3 + 1) % 8]}.</p>${paras(40 + k * 5, 6)}<h2>${SECTION_TITLES[k]}</h2>${paras(43 + k * 5, 6)}`).join('');
const dropCapCss = `${typographyCss}
h1 + p::first-letter{float:left;font-size:44pt;line-height:1;font-weight:normal;padding-right:4pt}
`;

// #6118: chapters that run on without page breaks. The prefixed book's headings are large but not
// bold, and its fourth title is long enough to wrap onto two lines.
const PREFIXED_TITLES = [
  'The Tollhouse Stair',
  'A Basket of Grey Wool',
  'What the Tanner Remembered',
  'The Long Account of the Winter the Harbour Froze From Wall to Wall',
  'Pitch and Tallow',
  'The Keeper of the Weir',
];
const prefixedBody = () =>
  `<h1>Before the Lamps</h1>${paras(60, 5)}${PREFIXED_TITLES.map((t, k) => `<h1>${k + 1}. ${t}</h1>${paras(61 + k * 3, 6)}`).join('')}`;
const prefixedCss = `
body{font:11pt Georgia,serif;margin:0;line-height:1.35}
p{margin:0 0 .6em 0;text-indent:1.2em;text-align:justify}
h1{font-size:18pt;font-weight:normal;margin:1.2em 0 .5em 0}
`;

const MIDPAGE_TITLES = ['The Tollhouse Stair', 'A Basket of Grey Wool', 'What the Tanner Remembered', 'The Frozen Harbour', 'Pitch and Tallow', 'The Keeper of the Weir', "The Chandler's Window", 'Slack Water'];
const midpageBody = () =>
  `<h1>Before the Lamps</h1>${paras(80, 14)}${MIDPAGE_TITLES.map((t, k) => `<h1>${k + 1}. ${t}</h1>${paras(81 + k * 3, 14)}`).join('')}`;
const midpageCss = `
body{font:14pt Georgia,serif;margin:0;line-height:1.35}
p{margin:0 0 .6em 0;text-indent:1.2em;text-align:justify}
h1{font-size:20pt;font-weight:bold;margin:1.2em 0 .5em 0}
`;

// #6118: ten chapters with matching bookmarks, only the third of them numbered.
const ONE_NUMBERED_TITLES = ['The Tollhouse Stair', 'A Basket of Grey Wool', '3. The Third Bell', 'The Frozen Harbour', 'Pitch and Tallow', 'The Keeper of the Weir', "The Chandler's Window", 'Slack Water', 'The Rope Walk', 'Home by the Causeway'];
const oneNumberedBody = () => ONE_NUMBERED_TITLES.map((t, k) => `<h1>${t}</h1>${paras(100 + k * 3)}`).join('');

// Append a standard PDF incremental update that replaces outline item titles. No dependency.
// Copied from docs/testing/6063-reference/retitle.mjs.
function retitleOutline(buf, map) {
  const src = buf.toString('latin1');
  const prev = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(src)[1]);
  const trailer = /trailer\s*<<([\s\S]*?)>>\s*startxref\s+\d+\s+%%EOF\s*$/.exec(src)[1];
  let out = src.endsWith('\n') ? src : src + '\n';
  const at = [];
  for (const m of src.matchAll(/(?:^|\n)(\d+) 0 obj\s*<<((?:(?!endobj)[\s\S])*?)>>\s*endobj/g)) {
    const t = /\/Title \(((?:\\.|[^\\)])*)\)/.exec(m[2]);
    if (!t || !/\/Dest|\/Parent/.test(m[2])) continue;
    const next = map(t[1]);
    if (next === t[1]) continue;
    at.push([Number(m[1]), out.length]);
    out += `${m[1]} 0 obj\n<<${m[2].replace(t[0], () => `/Title (${next})`)}>>\nendobj\n`;
  }
  const xref = out.length;
  out += 'xref\n' + at.map(([n, o]) => `${n} 1\n${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<<${trailer.replace(/\/Prev \d+/, '')}/Prev ${prev}>>\nstartxref\n${xref}\n%%EOF\n`;
  return { bytes: Buffer.from(out, 'latin1'), changed: at.length };
}

// Every bookmark of the prefixed book gets one more leading number than its heading prints.
function prefixBookmarks(buf) {
  let k = 0;
  const { bytes, changed } = retitleOutline(buf, (t) => `${++k}. ${t}`);
  if (changed !== PREFIXED_TITLES.length + 1) throw new Error(`retitled ${changed} bookmarks`);
  return bytes;
}

// Outline files: h1/h2 sized by the browser defaults except sections, which sit at body size.
// Typo files: no outline; headings are 1.5x body size and bold, section numbers stay body size/weight.
const css = `
body{font:11pt Georgia,serif;margin:0;line-height:1.35}
p{margin:0 0 .6em 0;text-indent:1.2em;text-align:justify}
p.note{text-indent:0;margin:0 0 .3em 0}
h1{font-size:1.5em;font-weight:bold;margin:1.2em 0 .5em 0}
h2{font-size:1em;font-weight:normal;margin:.8em 0 .3em 0}
`;
const doc = (body, sheet = css) => `<html><head><style>${sheet}</style></head><body>${body}</body></html>`;

const FILES = [
  { name: 'structure-outline-notes.pdf', outline: true, body: notesBody },
  { name: 'structure-outline-sections.pdf', outline: true, body: sectionsBody },
  { name: 'structure-outline-parts.pdf', outline: true, body: partsBody },
  { name: 'structure-typo-notes.pdf', outline: false, body: notesBody },
  { name: 'structure-typo-sections.pdf', outline: false, body: sectionsBody },
  { name: 'structure-typography-chapters.pdf', outline: false, body: typographyChaptersBody, sheet: typographyCss },
  { name: 'structure-typography-dropcap.pdf', outline: false, body: dropCapBody(OPENERS), sheet: dropCapCss },
  { name: 'structure-typography-dropcap-roman.pdf', outline: false, body: dropCapBody(ROMAN_OPENERS), sheet: dropCapCss },
  { name: 'structure-outline-prefixed.pdf', outline: true, body: prefixedBody, sheet: prefixedCss, rewrite: prefixBookmarks },
  { name: 'structure-typography-midpage.pdf', outline: false, body: midpageBody, sheet: midpageCss },
  { name: 'structure-outline-one-numbered.pdf', outline: true, body: oneNumberedBody },
];

const unknown = only?.filter((name) => !FILES.some((f) => f.name === name)) ?? [];
if (unknown.length) throw new Error(`unknown fixture: ${unknown.join(', ')}`);

// CHROMIUM_EXECUTABLE points at a Chromium build when playwright's own download is not installed.
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
const page = await browser.newPage();
for (const f of FILES.filter((x) => !only || only.includes(x.name))) {
  await page.setContent(doc(f.body(), f.sheet));
  await page.pdf({
    path: join(outDir, f.name),
    format: 'Letter',
    margin: { top: '22mm', bottom: '22mm', left: '22mm', right: '22mm' },
    outline: f.outline,
    tagged: f.outline,
  });
  if (f.rewrite) writeFileSync(join(outDir, f.name), f.rewrite(readFileSync(join(outDir, f.name))));
}
await browser.close();
