/* The EPUB's own cover image (#4013). Separate from the manuscript parser on
   purpose: `POST /import` calls it after a successful parse, so the parse path
   and the parse worker stay untouched, and a cover can never fail an import.

   Resolution order: EPUB 3 `properties="cover-image"`, EPUB 2
   `<meta name="cover">` (a manifest id, else an href), then the first image of
   the `<guide>` cover page. Only PNG and JPEG bytes reach sharp (never SVG,
   #3533), and nothing larger than MAX_COVER_BYTES is decompressed.

   The XML is read tag by tag with patterns that cannot backtrack across a
   `<`, and a tag name is always taken whole, so a hostile OPF stays linear
   (#5765). */

import { posix } from 'node:path';
import { fromBuffer, type Entry, type ZipFile } from 'yauzl';
import { MAX_COVER_BYTES } from '../cover/limits.js';
import { reencodeToJpeg } from '../cover/reencode.js';

const TIMEOUT_MS = 10_000;
/* container.xml, the OPF and the cover page: far above any real one. */
const MAX_XML_BYTES = 5 * 1024 * 1024;

type Attrs = Record<string, string>;

interface Tag {
  /** Local name, lowercased: `opf:item` → `item`. */
  name: string;
  attrs: Attrs;
}

interface ManifestItem {
  id: string;
  path: string;
  type: string;
  properties: string[];
}

export async function extractEpubCover(zip: Buffer): Promise<Buffer | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), TIMEOUT_MS);
  });
  try {
    return await Promise.race([extract(zip).catch(() => null), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function extract(bytes: Buffer): Promise<Buffer | null> {
  const { zipFile, entries } = await openZip(bytes);
  try {
    const find = (path: string): Entry | undefined => {
      const exact = entries.get(path);
      if (exact) return exact;
      const lower = path.toLowerCase();
      return [...entries].find(([name]) => name.toLowerCase() === lower)?.[1];
    };
    const readText = async (path: string): Promise<string> => {
      const entry = find(path);
      if (!entry || entry.uncompressedSize > MAX_XML_BYTES) return '';
      return (await readEntry(zipFile, entry)).toString('utf8');
    };

    const container = tags(await readText('META-INF/container.xml'));
    let opfPath = container.find((t) => t.name === 'rootfile')?.attrs['full-path'];
    if (!opfPath || !find(opfPath)) opfPath = [...entries.keys()].find((k) => /\.opf$/i.test(k));
    if (!opfPath) return null;

    const opf = tags(await readText(opfPath));
    const manifest: ManifestItem[] = opf
      .filter((t) => t.name === 'item' && t.attrs.href)
      .map((t) => ({
        id: t.attrs.id ?? '',
        path: resolveHref(opfPath, t.attrs.href),
        type: (t.attrs['media-type'] ?? '').toLowerCase(),
        properties: (t.attrs.properties ?? '').split(/\s+/),
      }));

    /* `type` is the manifest's label when it has one; the bytes are sniffed
       either way. */
    const load = async (path: string, type?: string): Promise<Buffer | null> => {
      if (type && type !== 'image/jpeg' && type !== 'image/png') return null;
      const entry = find(path);
      if (!entry || entry.uncompressedSize > MAX_COVER_BYTES) return null;
      try {
        const image = await readEntry(zipFile, entry);
        if (!isJpegOrPng(image)) return null;
        return await reencodeToJpeg(image, { tolerant: true });
      } catch {
        return null;
      }
    };

    for (const item of manifest.filter((m) => m.properties.includes('cover-image'))) {
      const cover = await load(item.path, item.type);
      if (cover) return cover;
    }

    const meta = opf.find((t) => t.name === 'meta' && t.attrs.name === 'cover')?.attrs.content;
    if (meta) {
      const item = manifest.find((m) => m.id === meta);
      const path = item?.path ?? resolveHref(opfPath, meta);
      const cover = await load(path, (item ?? manifest.find((m) => m.path === path))?.type);
      if (cover) return cover;
    }

    const guide = opf.find(
      (t) => t.name === 'reference' && t.attrs.type?.toLowerCase() === 'cover',
    )?.attrs.href;
    if (guide) {
      const pagePath = resolveHref(opfPath, guide);
      const image = tags(await readText(pagePath)).find(
        (t) => t.name === 'img' || t.name === 'image',
      );
      const src = image?.attrs.src ?? image?.attrs['xlink:href'] ?? image?.attrs.href;
      if (src) {
        const path = resolveHref(pagePath, src);
        return await load(path, manifest.find((m) => m.path === path)?.type);
      }
    }
    return null;
  } finally {
    zipFile.close();
  }
}

function isJpegOrPng(b: Buffer): boolean {
  return (
    b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ||
    b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  );
}

/** `href` as written in the document at `fromPath` → the zip entry path. */
function resolveHref(fromPath: string, href: string): string {
  let clean = href.split('#')[0];
  try {
    clean = decodeURIComponent(clean);
  } catch {
    /* a literal `%` in the name: keep it as written */
  }
  return posix.join(posix.dirname(fromPath), clean);
}

function stripComments(xml: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const open = xml.indexOf('<!--', from);
    if (open < 0) return out + xml.slice(from);
    out += xml.slice(from, open);
    const close = xml.indexOf('-->', open + 4);
    if (close < 0) return out;
    from = close + 3;
  }
}

/** Every opening tag, in document order. Quoted values may contain `>`. */
function tags(xml: string): Tag[] {
  const out: Tag[] = [];
  for (const m of stripComments(xml).matchAll(/<([A-Za-z][^\s/<>]*)(?![^\s/<>])((?:[^<>"']|"[^"<]*"|'[^'<]*')*)>/g)) {
    const attrs: Attrs = {};
    /* The lookbehind lets a match start only at the head of an attribute name. */
    for (const a of m[2].matchAll(/(?<=\s)([^\s=/"']+)\s{0,16}=\s{0,16}(?:"([^"]*)"|'([^']*)')/g)) {
      attrs[a[1].toLowerCase()] = decodeXml(a[2] ?? a[3]);
    }
    out.push({ name: m[1].slice(m[1].indexOf(':') + 1).toLowerCase(), attrs });
  }
  return out;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML_ENTITIES[name]);
}

/** Read the central directory only; entry data is decompressed on demand. */
function openZip(bytes: Buffer): Promise<{ zipFile: ZipFile; entries: Map<string, Entry> }> {
  return new Promise((resolve, reject) => {
    fromBuffer(bytes, { lazyEntries: true, autoClose: false }, (err, zipFile) => {
      if (err || !zipFile) return reject(err ?? new Error('yauzl: empty zipFile'));
      const entries = new Map<string, Entry>();
      zipFile.on('entry', (entry: Entry) => {
        entries.set(entry.fileName, entry);
        zipFile.readEntry();
      });
      zipFile.on('end', () => resolve({ zipFile, entries }));
      zipFile.on('error', reject);
      zipFile.readEntry();
    });
  });
}

/* yauzl errors the stream when an entry inflates past its declared size, so the
   size checks above bound what is buffered here. */
function readEntry(zipFile: ZipFile, entry: Entry): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (err, stream) => {
      if (err || !stream) return reject(err ?? new Error('yauzl: empty read stream'));
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  });
}
