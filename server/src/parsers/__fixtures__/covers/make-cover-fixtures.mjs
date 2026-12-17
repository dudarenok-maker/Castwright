/* Builds the committed EPUB fixtures for epub-cover.test.ts (#4013).
   Run from anywhere: `node server/src/parsers/__fixtures__/covers/make-cover-fixtures.mjs` */

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { ZipFile } from 'yazl';

const here = dirname(fileURLToPath(import.meta.url));
const mtime = new Date('2026-01-01T00:00:00Z');

const picture = () =>
  sharp({ create: { width: 40, height: 60, channels: 3, background: { r: 180, g: 40, b: 40 } } });
const jpeg = await picture().jpeg().toBuffer();
const png = await picture().png().toBuffer();
const svg = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="60"><rect width="40" height="60" fill="red"/></svg>',
);
/* A decodable JPEG padded past the 5 MB cap: deflates to a few KB, and sharp
   would happily decode it, so only the size cap can refuse it. */
const oversize = Buffer.concat([jpeg, Buffer.alloc(5 * 1024 * 1024)]);

const CONTAINER = `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;

const xhtml = (body) =>
  `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:xlink="http://www.w3.org/1999/xlink"><head><title>t</title></head><body>${body}</body></html>`;

const CHAPTER = xhtml(
  `<h1>Chapter One</h1><p>${'The lighthouse keeper counted the ships as they passed. '.repeat(20)}</p>`,
);

function opf({ prefix = '', version = '3.0', meta = '', items = '', guide = '' }) {
  const p = prefix ? `${prefix}:` : '';
  const ns = prefix ? `xmlns:${prefix}` : 'xmlns';
  return `<?xml version="1.0" encoding="utf-8"?>
<${p}package ${ns}="http://www.idpf.org/2007/opf" version="${version}" unique-identifier="id">
  <${p}metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="id">urn:cover-fixture</dc:identifier>
    <dc:title>Cover Fixture</dc:title>
    <dc:creator>Test Author</dc:creator>
    <dc:language>en</dc:language>
    ${meta}
  </${p}metadata>
  <${p}manifest>
    <${p}item id="c1" href="text/chapter1.xhtml" media-type="application/xhtml+xml"/>
    ${items}
  </${p}manifest>
  <${p}spine><${p}itemref idref="c1"/></${p}spine>
  ${guide}
</${p}package>`;
}

async function build(name, opfText, files = {}) {
  const zip = new ZipFile();
  const add = (path, data, compress = true) =>
    zip.addBuffer(Buffer.from(data), path, { mtime, compress });
  add('mimetype', 'application/epub+zip', false);
  add('META-INF/container.xml', CONTAINER);
  add('OEBPS/content.opf', opfText);
  add('OEBPS/text/chapter1.xhtml', CHAPTER);
  for (const [path, data] of Object.entries(files)) add(path, data);
  zip.end();
  const chunks = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk);
  writeFileSync(join(here, `${name}.epub`), Buffer.concat(chunks));
}

const item = (href, type, extra = '', id = 'img') =>
  `<item id="${id}" href="${href}" media-type="${type}" ${extra}/>`;
const COVER_PROP = 'properties="cover-image"';
const GUIDE =
  '<guide><reference type="cover" title="Cover" href="text/cover.xhtml#top"/></guide>';
const coverPage = item('text/cover.xhtml', 'application/xhtml+xml', '', 'coverpage');

await build('epub3-cover-image', opf({ items: item('images/cover.jpg', 'image/jpeg', COVER_PROP) }), {
  'OEBPS/images/cover.jpg': jpeg,
});
await build(
  'epub2-meta-id',
  opf({
    version: '2.0',
    meta: '<meta content="img" name="cover"/>',
    items: item('images/cover.png', 'image/png'),
  }),
  { 'OEBPS/images/cover.png': png },
);
await build(
  'epub2-meta-href',
  opf({
    version: '2.0',
    meta: '<meta name="cover" content="images/my%20cover.jpg"/>',
    items: item('images/my%20cover.jpg', 'image/jpeg'),
  }),
  { 'OEBPS/images/my cover.jpg': jpeg },
);
await build('guide-img', opf({ version: '2.0', items: coverPage, guide: GUIDE }), {
  'OEBPS/text/cover.xhtml': xhtml('<div><img alt="a > b" src="../images/cover.jpg"/></div>'),
  'OEBPS/images/cover.jpg': jpeg,
});
await build('guide-svg-image', opf({ version: '2.0', items: coverPage, guide: GUIDE }), {
  'OEBPS/text/cover.xhtml': xhtml(
    '<svg xmlns="http://www.w3.org/2000/svg"><image width="40" height="60" xlink:href="../images/cover.png"/></svg>',
  ),
  'OEBPS/images/cover.png': png,
});
await build('no-cover', opf({}));
await build('oversize', opf({ items: item('images/cover.jpg', 'image/jpeg', COVER_PROP) }), {
  'OEBPS/images/cover.jpg': oversize,
});
await build('svg-cover', opf({ items: item('images/cover.svg', 'image/svg+xml', COVER_PROP) }), {
  'OEBPS/images/cover.svg': svg,
});
await build('svg-mislabelled', opf({ items: item('images/cover.jpg', 'image/jpeg', COVER_PROP) }), {
  'OEBPS/images/cover.jpg': svg,
});
/* Real EPUBs mislabel JPEGs as image/jpg or image/pjpeg; the bytes decide. */
await build('epub3-jpg-label', opf({ items: item('images/cover.jpg', 'image/jpg', COVER_PROP) }), {
  'OEBPS/images/cover.jpg': jpeg,
});
await build(
  'epub3-pjpeg-label',
  opf({ items: item('images/cover.jpg', 'image/pjpeg', COVER_PROP) }),
  { 'OEBPS/images/cover.jpg': jpeg },
);
await build(
  'guide-jpg-label',
  opf({
    version: '2.0',
    items: coverPage + item('images/cover.jpg', 'image/jpg', '', 'pic'),
    guide: GUIDE,
  }),
  {
    'OEBPS/text/cover.xhtml': xhtml('<div><img src="../images/cover.jpg"/></div>'),
    'OEBPS/images/cover.jpg': jpeg,
  },
);
await build(
  'opf-prefixed',
  opf({
    prefix: 'opf',
    version: '2.0',
    meta: '<opf:meta name="cover" content="img"/>',
    items: '<opf:item id="img" href="images/cover.jpg" media-type="image/jpeg"/>',
  }),
  { 'OEBPS/images/cover.jpg': jpeg },
);
