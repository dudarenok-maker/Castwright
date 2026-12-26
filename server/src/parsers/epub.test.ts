// Pairs with docs/features/archive/116-epub-parsing.md (EPUB parser).

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { EPub } from 'epub2';
import { ZipFile } from 'yazl';
import {
  buildEmptyHrefEpub,
  buildEpub,
  buildSingleChapterEpub,
  PARITY_CHAPTER_XHTML,
  PARITY_NAV_LABEL,
} from '../test-utils/empty-href-epub.js';
import { bestMs } from '../test-utils/best-ms.js';
import {
  parseEpub,
  UnusableEpubError,
  decodeEntities,
  dcElementText,
  decodeXmlEntities,
  epubChapterHtml,
  htmlBodyOnly,
  manifestItemAttrs,
  mergeChapterTitle,
  ncxNavPoints,
  readCalibreMeta,
  tagAttrValues,
} from './epub.js';
import { parseSeriesFromTitle } from './text.js';

const { mkdtempSpy } = vi.hoisted(() => ({ mkdtempSpy: vi.fn() }));

/* #2100 — the "no temp dir created when sourcePath is provided" tests need
   to observe whether parseEpub CALLS mkdtemp, not whether a directory is
   left behind afterward: parseEpub's own `finally` removes any tempdir it
   creates before returning, so scanning the filesystem post-call (even a
   directory the test privately owns, scoped away from the shared %TEMP%
   namespace) can only ever detect a LEAKED tempdir — create AND skip
   cleanup, a two-part mutation — not the one-part defect this test exists
   to catch (create a tempdir at all on the sourcePath path). Spying on
   mkdtemp observes the call directly; everything else passes through to
   the real implementation unchanged. */
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdtemp: (...args: Parameters<typeof actual.mkdtemp>) => {
      mkdtempSpy(...args);
      return actual.mkdtemp(...args);
    },
  };
});

const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(here, '__fixtures__/sample.epub');
const titleFallbackFixturePath = resolve(here, '__fixtures__/sample-title-fallback.epub');
const seriesFromTitleFixturePath = resolve(here, '__fixtures__/sample-title-no-calibre.epub');
const opfPrefixedFixturePath = resolve(here, '__fixtures__/sample-opf-prefixed.epub');
const opfPrefixedTitlesFixturePath = resolve(here, '__fixtures__/sample-opf-prefixed-titles.epub');
const drmFixturePath = resolve(here, '__fixtures__/sample-epub-drm.epub');
const imageOnlyFixturePath = resolve(here, '__fixtures__/sample-epub-image-only.epub');

describe('parseEpub', () => {
  it('returns format: "epub"', async () => {
    const buf = await readFile(fixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample.epub' });
    expect(out.format).toBe('epub');
  });

  it('neutralizes a traversal upload filename (basenamed, stays in temp dir)', async () => {
    const buf = await readFile(fixturePath);
    // `../../evil.epub` -> basename `evil.epub` -> safeSegment passes -> parses normally,
    // never writing outside the mkdtemp dir.
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: '../../evil.epub' });
    expect(out.format).toBe('epub');
  });

  it('decodeEntities decodes &amp; last (no double-unescaping)', () => {
    expect(decodeEntities('&amp;lt;')).toBe('&lt;');
    expect(decodeEntities('&amp;amp;lt;')).toBe('&amp;lt;');
  });

  /* #2310: decodeEntities now shares stripHtml's rules — decodeNamedEntities
     runs before decodeNumericEntities. That reorders this specific case:
     the named pass decodes `&amp;` to `&` first, turning `&amp;#39;` into
     `&#39;`, and the numeric pass that follows then decodes THAT to `'`.
     Previously this returned the literal `&#39;` — no named pass ran ahead
     of the numeric one to expose it. Deliberate consequence of sharing
     stripHtml's rules; pinned at its actual new value since the retained
     case above (`&amp;amp;lt;`) never reaches this reordering. */
  it('#2310: decodeEntities on &amp;#39; now fully decodes (named-before-numeric reorder)', () => {
    expect(decodeEntities('&amp;#39;')).toBe("'");
  });

  it('#2310: decodeEntities decodes the full named set (titles carry them too)', () => {
    expect(decodeEntities('L&rsquo;&Eacute;t&eacute; &mdash; Tome I')).toBe('L’Été — Tome I');
  });
  it('#2310: decodeEntities decodes hex numeric refs (the Coalfall gap, never fixed here)', () => {
    expect(decodeEntities("Oduvan&#x27;s Forge")).toBe("Oduvan's Forge");
  });
  it('#2310: decodeEntities leaves a bare ampersand alone', () => {
    expect(decodeEntities('Smith &amp; Sons, AT&T')).toBe('Smith & Sons, AT&T');
  });

  it('uses dc:title from the OPF metadata', async () => {
    const buf = await readFile(fixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample.epub' });
    expect(out.title).toBe('The Solway Light');
  });

  it('exposes dc:creator as the author', async () => {
    const buf = await readFile(fixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample.epub' });
    expect(out.author).toBe('Jane Doe');
  });

  it('parses Calibre series + index from <meta name="calibre:series">', async () => {
    const buf = await readFile(fixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample.epub' });
    expect(out.series).toBe('Solway Bay');
    expect(out.seriesPosition).toBe(2);
    /* Authoritative Calibre meta wins — heuristic flag stays false. */
    expect(out.seriesFromTitle).toBe(false);
  });

  /* Bug B regression: EPUB with `dc:title` = "The Tidewatcher’s Oath (The Hollow
     Tide Book 3)" and NO Calibre series tags. The parser should
     split the parenthetical off and populate series + seriesPosition
     from the heuristic, and mark `seriesFromTitle: true`. */
  describe('parseEpub — series-from-title fallback when Calibre meta absent', () => {
    it('extracts series + position from the dc:title parenthetical', async () => {
      const buf = await readFile(seriesFromTitleFixturePath);
      const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample-title-no-calibre.epub' });
      expect(out.title).toBe('The Tidewatcher’s Oath');
      expect(out.series).toBe('The Hollow Tide');
      expect(out.seriesPosition).toBe(3);
      expect(out.seriesFromTitle).toBe(true);
    });
  });

  it('turns each spine entry into a chapter', async () => {
    const buf = await readFile(fixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample.epub' });
    expect(out.chapters).toHaveLength(2);
  });

  it('strips HTML tags from chapter bodies but preserves visible text', async () => {
    const buf = await readFile(fixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample.epub' });
    const allBody = out.chapters.map((c) => c.body).join('\n');
    expect(allBody).toContain('The tower stood at the edge of the world.');
    expect(allBody).not.toContain('<p>');
    expect(allBody).not.toContain('<em>');
  });

  it('applies tagHtmlEmphasis to inline emphasis tags', async () => {
    const buf = await readFile(fixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample.epub' });
    const allBody = out.chapters.map((c) => c.body).join('\n');
    // chapter1 contains <em>across</em> — should land as [emphatic] across.
    expect(allBody).toContain('[emphatic] across');
  });

  it('applies tagShoutingDialog to HTML-stripped content', async () => {
    const buf = await readFile(fixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample.epub' });
    const allBody = out.chapters.map((c) => c.body).join('\n');
    // chapter2 contains "GET OUT NOW," — should be tagged + title-cased.
    expect(allBody).toContain('[shouting] Get Out Now');
  });

  it('falls back to filename metadata when neither OPF nor Calibre meta provide series', async () => {
    // Same fixture has Calibre series → use a fileName with a different
    // series pattern and confirm OPF wins.
    const buf = await readFile(fixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'Other Author - Other Series 09 - X.epub' });
    expect(out.series).toBe('Solway Bay');
    expect(out.seriesPosition).toBe(2);
    expect(out.author).toBe('Jane Doe');
  });

  /* Title-fallback fixture: chapter1 has generic NCX label ("Chapter 1")
     + descriptive body <h1>; chapter2 has empty NCX label + body <h2>;
     chapter3 has descriptive NCX matching the body (NCX should win). */
  describe('parseEpub — chapter title extraction', () => {
    it('merges generic NCX label with descriptive body <h1> ("Chapter 1 — The Berth at Liverpool")', async () => {
      const buf = await readFile(titleFallbackFixturePath);
      const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample-title-fallback.epub' });
      expect(out.chapters[0].title).toBe('Chapter 1 — The Berth at Liverpool');
    });

    it('uses body <h2> as title when NCX label is empty', async () => {
      const buf = await readFile(titleFallbackFixturePath);
      const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample-title-fallback.epub' });
      expect(out.chapters[1].title).toBe('A Manifest Two Names Short');
    });

    it('keeps descriptive NCX label as-is (does not duplicate body heading)', async () => {
      const buf = await readFile(titleFallbackFixturePath);
      const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample-title-fallback.epub' });
      expect(out.chapters[2].title).toBe('What the Captain Knew');
    });
  });

  /* Re-parse path: when sourcePath is supplied, parseEpub reads directly
     from that path instead of writing the buffer to a fresh tempdir. The
     buffer arg may even be empty — sourcePath wins. This dodges the
     %TEMP%-roundtrip race against AV/OneDrive on Windows that produced
     "Invalid/missing file C:\\Users\\…\\Temp\\epub-XXXX\\manuscript.epub". */
  describe('parseEpub — sourcePath path (re-parse from workspace location)', () => {
    it('reads from sourcePath verbatim when provided, ignoring the buffer', async () => {
      /* Pass an empty buffer to prove sourcePath is the actual data source. */
      const out = await parseEpub(Buffer.alloc(0), { extractorVersion: 1,
        fileName: 'sample.epub',
        sourcePath: fixturePath,
      });
      expect(out.format).toBe('epub');
      expect(out.title).toBe('The Solway Light');
      expect(out.chapters.length).toBeGreaterThan(0);
    });

    it('does not create a temp directory under %TEMP%/epub-* when sourcePath is provided', async () => {
      mkdtempSpy.mockClear();
      await parseEpub(Buffer.alloc(0), { extractorVersion: 1, fileName: 'sample.epub', sourcePath: fixturePath });
      expect(mkdtempSpy).not.toHaveBeenCalled();
    });
  });
});

/* Regression: namespace-prefixed OPF (plan 116). Publisher EPUBs (e.g. Simon
   & Schuster's "The Drowning Bell") namespace every package element with an `opf:`
   prefix (`<opf:manifest>`, `<opf:item>`, `<opf:spine>`, `<opf:itemref>`).
   epub2's manifest/spine walker only recognises UNPREFIXED names, so the
   primary path extracts zero chapters and — before this fix — threw "EPUB had
   no extractable text in its spine." (HTTP 500). The yauzl-based raw-zip
   fallback recovers the text. Chapters in this fixture live at
   OEBPS/text/chapterN.xhtml (deeper than the OPF) to exercise
   href-relative-to-OPF-dir resolution. */
describe('parseEpub — namespace-prefixed OPF fallback (raw-zip parser)', () => {
  it('recovers chapters epub2 cannot walk', async () => {
    const buf = await readFile(opfPrefixedFixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample-opf-prefixed.epub' });
    expect(out.format).toBe('epub');
    expect(out.chapters.length).toBe(2);
    const allBody = out.chapters.map((c) => c.body).join('\n');
    expect(allBody).toContain('The tower stood at the edge of the world.');
  });

  it('carries metadata + Calibre series through the fallback', async () => {
    const buf = await readFile(opfPrefixedFixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample-opf-prefixed.epub' });
    expect(out.title).toBe('The Solway Light');
    expect(out.author).toBe('Jane Doe');
    expect(out.series).toBe('Solway Bay');
    expect(out.seriesPosition).toBe(2);
    expect(out.seriesFromTitle).toBe(false);
  });

  it('runs the same audio-tag pipeline as the primary path', async () => {
    const buf = await readFile(opfPrefixedFixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample-opf-prefixed.epub' });
    const allBody = out.chapters.map((c) => c.body).join('\n');
    expect(allBody).toContain('[emphatic] across');
    expect(allBody).toContain('[shouting] Get Out Now');
  });

  it('reads from sourcePath verbatim (re-parse path) without a temp dir', async () => {
    mkdtempSpy.mockClear();
    const out = await parseEpub(Buffer.alloc(0), { extractorVersion: 1,
      fileName: 'sample-opf-prefixed.epub',
      sourcePath: opfPrefixedFixturePath,
    });
    expect(out.chapters.length).toBe(2);
    expect(mkdtempSpy).not.toHaveBeenCalled();
  });
});

/* srv-13: the raw-zip fallback now reads chapter titles from the NCX navMap
   (parity with the epub2 path), not just the body <h1>. This prefixed-OPF
   fixture carries the same three NCX-vs-body scenarios as the unprefixed
   sample-title-fallback.epub, so the fallback must produce identical titles.
   The merged "Chapter 1 — …" title is only reachable if the NCX was parsed —
   body headings alone would yield "The Berth at Liverpool". */
describe('parseEpub — NCX titles through the raw-zip fallback (srv-13)', () => {
  it('merges generic NCX label with descriptive body <h1>', async () => {
    const buf = await readFile(opfPrefixedTitlesFixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample-opf-prefixed-titles.epub' });
    expect(out.chapters[0].title).toBe('Chapter 1 — The Berth at Liverpool');
  });

  it('uses body <h2> as title when the NCX label is empty', async () => {
    const buf = await readFile(opfPrefixedTitlesFixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample-opf-prefixed-titles.epub' });
    expect(out.chapters[1].title).toBe('A Manifest Two Names Short');
  });

  it('keeps a descriptive NCX label as-is', async () => {
    const buf = await readFile(opfPrefixedTitlesFixturePath);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'sample-opf-prefixed-titles.epub' });
    expect(out.chapters[2].title).toBe('What the Captain Knew');
  });

  it('matches the titles the epub2 path produces for the unprefixed equivalent', async () => {
    const [prefixed, plain] = await Promise.all([
      readFile(opfPrefixedTitlesFixturePath),
      readFile(titleFallbackFixturePath),
    ]);
    const fromFallback = await parseEpub(prefixed, { extractorVersion: 1,
      fileName: 'sample-opf-prefixed-titles.epub',
    });
    const fromEpub2 = await parseEpub(plain, { extractorVersion: 1, fileName: 'sample-title-fallback.epub' });
    expect(fromFallback.chapters.map((c) => c.title)).toEqual(
      fromEpub2.chapters.map((c) => c.title),
    );
  });
});

/* Regression: when even the fallback finds no extractable text, parseEpub
   throws UnusableEpubError (mapped to HTTP 415 by the route) with a classified
   message rather than the cryptic generic. */
describe('parseEpub — unusable-EPUB diagnostics', () => {
  it.each([0, 4096])('refuses a %i-byte zero-filled file as unusable, not a raw zip error (#5728)', async (n) => {
    const err = await parseEpub(Buffer.alloc(n, 0), { extractorVersion: 1, fileName: 'zeros.epub' }).catch((e) => e);
    expect(err).toBeInstanceOf(UnusableEpubError);
    expect(err.message).toMatch(/damaged|incomplete|re-download/i);
  });

  it('reports DRM when META-INF/encryption.xml is present', async () => {
    const buf = await readFile(drmFixturePath);
    await expect(parseEpub(buf, { extractorVersion: 1, fileName: 'sample-epub-drm.epub' })).rejects.toThrow(
      UnusableEpubError,
    );
    await expect(parseEpub(buf, { extractorVersion: 1, fileName: 'sample-epub-drm.epub' })).rejects.toThrow(/DRM/i);
  });

  it('reports image-only when spine docs resolve but hold no text', async () => {
    const buf = await readFile(imageOnlyFixturePath);
    await expect(parseEpub(buf, { extractorVersion: 1, fileName: 'sample-epub-image-only.epub' })).rejects.toThrow(
      UnusableEpubError,
    );
    await expect(parseEpub(buf, { extractorVersion: 1, fileName: 'sample-epub-image-only.epub' })).rejects.toThrow(
      /image-only/i,
    );
  });
});

describe('mergeChapterTitle — titleSynthesized (#3628)', () => {
  it('flags the made-up "Chapter N" when there is no NCX label and no body heading', () => {
    expect(mergeChapterTitle('', null, 3)).toEqual({ title: 'Chapter 3', synthesized: true });
  });

  it('does not flag a generic NCX label such as "Chapter 1"', () => {
    expect(mergeChapterTitle('Chapter 1', null, 1)).toEqual({
      title: 'Chapter 1',
      synthesized: false,
    });
  });

  it('does not flag an empty NCX label that falls back to a body heading', () => {
    expect(mergeChapterTitle('', 'The Berth', 2)).toEqual({
      title: 'The Berth',
      synthesized: false,
    });
  });

  it('does not flag a generic NCX label merged with a descriptive body heading', () => {
    expect(mergeChapterTitle('Chapter 1', 'The Berth', 1)).toEqual({
      title: 'Chapter 1 — The Berth',
      synthesized: false,
    });
  });
});

/* #3628 — call-site wiring: parseEpub must put `titleSynthesized` on the chapters
   it makes up a title for, on both parse paths (epub2 and the raw-zip fallback).
   The pure mergeChapterTitle tests above cannot see a dropped spread. */
describe('parseEpub — titleSynthesized wiring (#3628)', () => {
  function buildEpub(prefixed: boolean): Promise<Buffer> {
    return new Promise((resolveBuf, reject) => {
      const zip = new ZipFile();
      const p = prefixed ? 'opf:' : '';
      zip.addBuffer(Buffer.from('application/epub+zip'), 'mimetype', { compress: false });
      zip.addBuffer(
        Buffer.from(
          '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        ),
        'META-INF/container.xml',
      );
      zip.addBuffer(
        Buffer.from(
          `<?xml version="1.0"?><${p}package xmlns${prefixed ? ':opf' : ''}="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id"><${p}metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>T</dc:title><dc:creator>A</dc:creator><dc:identifier id="id">x</dc:identifier><dc:language>en</dc:language></${p}metadata><${p}manifest><${p}item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/><${p}item id="c2" href="c2.xhtml" media-type="application/xhtml+xml"/></${p}manifest><${p}spine><${p}itemref idref="c1"/><${p}itemref idref="c2"/></${p}spine></${p}package>`,
        ),
        'content.opf',
      );
      const doc = (inner: string) =>
        `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>${inner}</body></html>`;
      zip.addBuffer(Buffer.from(doc('<p>Just some prose here.</p>')), 'c1.xhtml');
      zip.addBuffer(Buffer.from(doc('<h1>Real Heading</h1><p>More prose here.</p>')), 'c2.xhtml');
      zip.end();
      const chunks: Buffer[] = [];
      zip.outputStream
        .on('data', (c: Buffer) => chunks.push(c))
        .on('end', () => resolveBuf(Buffer.concat(chunks)))
        .on('error', reject);
    });
  }

  for (const [label, prefixed] of [
    ['epub2 path', false],
    ['raw-zip path (namespace-prefixed OPF)', true],
  ] as const) {
    it(`${label}: flags the chapter with no heading, not the one with a heading`, async () => {
      const out = await parseEpub(await buildEpub(prefixed), { extractorVersion: 1, fileName: 'x.epub' });
      expect(out.chapters.map((c) => c.title)).toEqual(['Chapter 1', 'Real Heading']);
      expect(out.chapters[0].titleSynthesized).toBe(true);
      expect('titleSynthesized' in out.chapters[1]).toBe(false);
    });
  }
});

/* #4239 — epub2's getChapter rewrites every `href` inside a zip callback and
   throws `linkparts.shift is not a function` on `<a href="">`. A throw there
   is an uncaughtException no await can catch, which kills the server. The
   parser runs getChapter's transform over the raw text in its own stack, where
   the throw is catchable; when it throws, the whole book goes to the raw-zip
   reader, the same path the older code took whenever the throw was catchable. */
describe('parseEpub — empty href does not crash (#4239)', () => {
  it('parses a chapter containing <a href=""> instead of throwing out of a zip callback', async () => {
    const buf = await buildEmptyHrefEpub();
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'empty-href.epub' });
    expect(out.chapters).toHaveLength(1);
    /* Exact, so the fallback's body trimming is pinned: the <title>x</title> in
       the head must not lead the prose. */
    expect(out.chapters[0].body).toBe('Some prose with an empty link in it.');
  });
});

/* #4239 — books that imported fine before must extract byte-identically: the
   sentence offsets persisted for them derive from this text. The expected
   strings are what the pre-#4239 getChapter path produced for this fixture
   (generated by running the merge-base parser over it). The fixture's heading
   markup is 397 chars raw and 413 once rewritten, and its navLabel is generic,
   so a raw-text path (htmlBodyOnly for every chapter) gives a different title
   and body — this pins that a book with no throwing chapter keeps getChapter's
   text. */
describe('parseEpub — getChapter parity (#4239)', () => {
  it('keeps getChapter output for U+2029, `on…=` prose and a length-bounded heading', async () => {
    const buf = await buildSingleChapterEpub(PARITY_CHAPTER_XHTML, PARITY_NAV_LABEL);
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'parity.epub' });
    expect(out.chapters).toHaveLength(1);
    // The head <title> leads (U+2029 defeats getChapter's body regex), the prose
    // reads `skip-one` (handler rewrite), the heading stays in the body and the
    // title stays the NCX label (the rewritten href pushes it past the bound).
    expect(out.chapters[0].title).toBe('Chapter 3');
    expect(out.chapters[0].body).toBe(
      'Head Title Text\n\nChapter 3\nSUBTITLE[4]\nFirst line\u2029second line.\n\nEven skip-one = better than none.',
    );
  });
});

/* #4239 — with STORED zip entries adm-zip answers a chapter read synchronously,
   so on the older code epub2's `<a href="">` throw was already catchable: it
   rejected the epub2 walk and the whole book went to the raw-zip reader. A
   book like that must keep reading that way — chapter 2 here is extracted with
   no getChapter quirks (no head <title> lead, no `on…=` rewrite). */
describe('parseEpub — a throwing chapter sends the whole book to the raw-zip reader (#4239)', () => {
  it('reads a stored two-chapter book the way the older fallback did', async () => {
    const quirk =
      '<?xml version="1.0" encoding="utf-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml">\n<head><title>Head Title Text</title></head>\n<body>\n' +
      '<h1>Chapter 2</h1>\n<p>First line\u2029second line.</p>\n<p>Even one = better than none.</p>\n</body>\n</html>';
    const buf = await buildEpub(
      [
        '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body><p>Some prose with an <a href="">empty link</a> in it.</p></body></html>',
        quirk,
      ],
      { compress: false },
    );
    const out = await parseEpub(buf, { extractorVersion: 1, fileName: 'stored.epub' });
    expect(out.chapters).toHaveLength(2);
    expect(out.chapters[1].body).toBe('Chapter 2\nFirst line\u2029second line.\n\nEven one = better than none.');
  });
});

/* #4217 — under extractorVersion 2 the `</div>` closers break paragraphs on
   both EPUB paths; version 1 keeps them glued. E1 mutation: call stripHtml at
   epub.ts:163 without the version. E2 mutation: same at epub.ts:307. */
describe('parseEpub — block-closer paragraphs by extractorVersion (#4217)', () => {
  const divs = (extra: string) =>
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body><div>Alpha${extra}</div><div>Beta</div></body></html>`;

  it('E1: <div> paragraphs are split at version 2 and glued at version 1', async () => {
    const buf = await buildEpub([divs('')]);
    const v2 = await parseEpub(buf, { fileName: 'divs.epub', extractorVersion: 2 });
    const v1 = await parseEpub(buf, { fileName: 'divs.epub', extractorVersion: 1 });
    expect(v2.chapters[0].body).toContain('Alpha\n\nBeta');
    expect(v1.chapters[0].body).toContain('AlphaBeta');
    expect(v1.chapters[0].body).not.toContain('\n\n');
  });

  it('E2: the same through the raw-zip path (<a href="">) splits at 2, not at 1', async () => {
    const buf = await buildEpub([divs(' <a href="">link</a>')]);
    const v2 = await parseEpub(buf, { fileName: 'divs-raw.epub', extractorVersion: 2 });
    const v1 = await parseEpub(buf, { fileName: 'divs-raw.epub', extractorVersion: 1 });
    expect(v2.chapters[0].body).toContain('Alpha link\n\nBeta');
    expect(v1.chapters[0].body).toContain('Alpha linkBeta');
    expect(v1.chapters[0].body).not.toContain('\n\n');
  });
});

/* #4217 — under extractorVersion 2 the raw-zip reader decodes XML entities in
   manifest hrefs and NCX srcs. */
describe('decodeXmlEntities (#4217)', () => {
  /* X1 mutation (M4): implement it as `decodeEntities` — `&amp;#38;` is then
     double-unescaped to `&`, and `&nbsp;` is folded to a space. */
  it('X1: decodes the five XML names and numeric refs exactly once; leaves the rest as typed', () => {
    expect(decodeXmlEntities('A &amp; B')).toBe('A & B');
    expect(decodeXmlEntities('&amp;#38;')).toBe('&#38;');
    expect(decodeXmlEntities('&#38;')).toBe('&');
    expect(decodeXmlEntities('&#x26;')).toBe('&');
    expect(decodeXmlEntities('&lt;&gt;&quot;&apos;')).toBe(`<>"'`);
    expect(decodeXmlEntities('&nbsp;')).toBe('&nbsp;');
    expect(decodeXmlEntities('AT&T')).toBe('AT&T');
    expect(decodeXmlEntities('&#xZZ;')).toBe('&#xZZ;');
    expect(decodeXmlEntities('&#x110000;')).toBe('&#x110000;');
  });
});

/* X2 mutations: M1 (drop the decode in the manifest) turns the version-2
   case into a rejection; M3 (decode at every version) makes the version-1
   case resolve instead of rejecting. X3 mutation M2 (drop the decode on the
   NCX src) loses the NCX titles. */
describe('parseEpub — XML-entity hrefs in the raw-zip reader (#4217)', () => {
  const plain =
    '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body><p>Plain prose, nothing odd.</p></body></html>';
  const emptyHref =
    '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body><p>Some prose with an <a href="">empty link</a> in it.</p></body></html>';
  const fileNames = ['Part 1 & More.xhtml', 'Part 2 & More.xhtml'];

  it('X2: version 1 rejects, version 2 finds the chapter files', async () => {
    const buf = await buildEpub([plain, emptyHref], { fileNames });
    await expect(parseEpub(buf, { fileName: 'amp.epub', extractorVersion: 1 })).rejects.toThrow(UnusableEpubError);
    await expect(parseEpub(buf, { fileName: 'amp.epub', extractorVersion: 1 })).rejects.toThrow(/readable text/);
    const v2 = await parseEpub(buf, { fileName: 'amp.epub', extractorVersion: 2 });
    expect(v2.chapters.map((c) => c.title)).toEqual(['Part 1', 'Part 2']);
    expect(v2.chapters.map((c) => c.body)).toEqual(['Plain prose, nothing odd.', 'Some prose with an empty link in it.']);
  });

  /* X4 mutation (M5): decode the manifest href twice at the call site
     (`decodeXmlEntities(decodeXmlEntities(href))`). The zip entry is literally
     `a&amp;b.xhtml`, so the OPF carries `a&amp;amp;b.xhtml`; one decode yields
     the entry name, a second yields `a&b.xhtml` and the chapter is not found.
     X1 tests only the function in isolation. */
  it('X4: an entry literally named a&amp;b.xhtml is found by decoding the href once', async () => {
    const buf = await buildEpub([plain, emptyHref], { fileNames: ['a&amp;b.xhtml', 'c.xhtml'] });
    const v2 = await parseEpub(buf, { fileName: 'amp.epub', extractorVersion: 2 });
    expect(v2.chapters.map((c) => c.body)).toEqual(['Plain prose, nothing odd.', 'Some prose with an empty link in it.']);
  });

  /* X5 mutation: decode the NCX src twice (`decodeXmlEntities(decodeXmlEntities(m[2]))`).
     The NCX src for the entry `a&amp;b.xhtml` is `a&amp;amp;b.xhtml`; a second
     decode yields `a&b.xhtml`, which misses the chapter path and loses its title. */
  it('X5: NCX src of an entry literally named a&amp;b.xhtml is decoded once', async () => {
    const buf = await buildEpub([plain, emptyHref], {
      fileNames: ['a&amp;b.xhtml', 'c.xhtml'],
      navLabels: ['Opening', 'Closing'],
    });
    const v2 = await parseEpub(buf, { fileName: 'amp.epub', extractorVersion: 2 });
    expect(v2.chapters.map((c) => c.title)).toEqual(['Opening', 'Closing']);
  });

  it('X3: NCX labels still match the decoded chapter paths at version 2', async () => {
    const buf = await buildEpub([plain, emptyHref], { fileNames, navLabels: ['Opening', 'Closing'] });
    const v2 = await parseEpub(buf, { fileName: 'amp.epub', extractorVersion: 2 });
    expect(v2.chapters.map((c) => c.title)).toEqual(['Opening', 'Closing']);
  });
});

/* #5512 — an empty spacer block after a decorative first letter must not split the word at version 3. */
describe('parseEpub — empty spacer blocks by extractorVersion (#5512)', () => {
  const chapter =
    '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>' +
    '<p class="calibre_25"><div class="calibre6"><span class="calibre_27">T</span><div class="calibre_5"></div>he fat Reverend Mother stood.</div></p>' +
    '<div class="paragraph">Second paragraph.</div>' +
    '</body></html>';

  it('joins the word at version 3 and keeps the real paragraph break', async () => {
    const out = await parseEpub(await buildEpub([chapter]), {
      fileName: 'spacer.epub',
      extractorVersion: 3,
    });
    expect(out.chapters[0].body).toBe('The fat Reverend Mother stood.\n\nSecond paragraph.');
  });

  it('keeps the version-2 split', async () => {
    const out = await parseEpub(await buildEpub([chapter]), {
      fileName: 'spacer.epub',
      extractorVersion: 2,
    });
    expect(out.chapters[0].body).toBe(
      'T\n\nhe fat Reverend Mother stood.\n\nSecond paragraph.',
    );
  });
});

/* Untimed warm-up: the first parse in a process pays module load, JIT and lazy regex
   compilation, which is not the linear-scan property under test (#5875). */
const warmParse = async (): Promise<void> => {
  const warm = await buildSingleChapterEpub('<html xmlns="http://www.w3.org/1999/xhtml"><body><p>warm</p></body></html>');
  for (const v of [1, 2, 3]) await parseEpub(warm, { fileName: 'w.epub', extractorVersion: v });
};

/* #5708 — four sibling passes on the import path were quadratic on a malformed
   chapter: the first-heading regex, the v3 in-word-spacer regex, the final
   whitespace collapse (all at the chapter's last paragraph, where `</p>` and
   `</body>` are gone) and the body / script / style regexes, on both readers: the
   raw-zip one (`htmlBodyOnly`) and epub2's `getChapter`, which `epubChapterHtml`
   now reimplements.
   Each run is sized so the quadratic form takes seconds; a linear pass takes
   milliseconds, so the budget is wide. */
describe('parseEpub — malformed-markup runs stay linear at every extractor version (#5708)', () => {
  const BUDGET_MS = 500;
  beforeAll(warmParse);
  const doc = (inner: string) =>
    `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>c</title></head><body><p>It began.</p>${inner}</body></html>`;
  // A namespace-prefixed OPF: epub2 yields no chapters, so the raw-zip reader parses the book.
  const PREFIXED_OPF =
    '<?xml version="1.0"?><opf:package xmlns:opf="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id"><opf:metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>T</dc:title><dc:creator>A</dc:creator><dc:identifier id="id">x</dc:identifier><dc:language>en</dc:language></opf:metadata><opf:manifest><opf:item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></opf:manifest><opf:spine><opf:itemref idref="c1"/></opf:spine></opf:package>';

  // `bare` skips the wrapper: with no real `<body>` / `</body>` every `<body` opener is a candidate.
  const cases: [string, string, number[], boolean, boolean?][] = [
    ['`<h1` x26667 in the last paragraph (first heading)', `<p>He said ${'<h1'.repeat(26667)}`, [1, 2, 3], false],
    ['`<A<div` x13334 in the last paragraph (v3 spacer)', `<p>He said ${'<A<div'.repeat(13334)}`, [3], false],
    ['80,000 spaces with no newline (whitespace collapse)', `<p>a${' '.repeat(80000)}b</p>`, [1, 2, 3], false],
    ['`<script` x20000 through the raw-zip reader', `<p>He said ${'<script'.repeat(20000)}`, [1, 2, 3], true],
    /* 60,000 characters after the `>` give the opener run a tail to rescan: without the
       `finished` skip in removeScriptAndStyle each opener scans it again. */
    ['`<script` x20000 then a `>` and a tail through the raw-zip reader', `<p>He said ${'<script'.repeat(20000)}>${'x'.repeat(60000)}`, [1, 2, 3], true],
    ['`<body` x20000 through the raw-zip reader', `<p>He said ${'<body'.repeat(20000)}`, [1, 2, 3], true, true],
    // the standard OPF: epub2 reads the book, and `epubChapterHtml` stands in for its `getChapter`
    ['`<script` x20000 through epub2', `<p>He said ${'<script'.repeat(20000)}`, [1, 2, 3], false],
    ['`<style` x20000 through epub2', `<p>He said ${'<style'.repeat(20000)}`, [1, 2, 3], false],
    ['`<body` x20000 through epub2', `<p>He said ${'<body'.repeat(20000)}`, [1, 2, 3], false, true],
  ];
  it.each(cases)('%s', async (_name, inner, versions, rawZip, bare) => {
    const buf = await buildEpub([bare ? inner : doc(inner)], rawZip ? { opfXml: PREFIXED_OPF } : {});
    for (const v of versions) {
      let out!: Awaited<ReturnType<typeof parseEpub>>;
      const ms = await bestMs(async () => {
        out = await parseEpub(buf, { fileName: 'x.epub', extractorVersion: v });
      }, BUDGET_MS);
      expect(out.chapters.length, `v${v}`).toBe(1);
      expect(ms, `v${v}`).toBeLessThan(BUDGET_MS);
    }
  });
});

/* #5708 — htmlBodyOnly was two regexes until the linear form replaced them. They
   are kept here, verbatim, as an oracle: the linear form must return exactly
   what they did. */
describe('htmlBodyOnly equals the original regexes (#5708)', () => {
  function oracle(html: string): string {
    const m = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
    let body = m ? m[1] : html;
    let prev: string;
    do {
      prev = body;
      body = body.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
    } while (body !== prev);
    return body;
  }

  // The one-line mutants of the linear form, each with the input that tells it from the regex.
  it.each([
    ['the first `<body` has no closer, so a later one has none either', '<body x><p>a</p><body y>'],
    ['an opener whose `>` is shared with a later opener', '<body <body>a</body>'],
    ['an uppercase body closer', '<BODY>a</BODY>b'],
    ['a closer inside the opener, before its `>`', '<body x="</body>">a</body>b'],
    ['`<bodyx` is not a body', '<bodyx>a</bodyx><p>b</p>'],
    ['a reconstructed script tag is removed on the next pass', '<scr<script></script>ipt>x</script>y'],
    ['an unclosed script leaves a later style to be removed', '<script x><style>a</style>b'],
    ['a style closer in another case', '<STYLE>a</style>b<Script>c</SCRIPT>d'],
    ['a script opener with no `>` after it', 'a<script'],
    ['a closer left behind would split the next element', '<script>a</script><style>b</style>c'],
    ['`<scripts>` is not a script', '<scripts>a</scripts>'],
    ['a closer before the opener is not its closer', '</script>a<script>b'],
  ])('%s', (_name, html) => {
    expect(htmlBodyOnly(html)).toBe(oracle(html));
  });

  describe('seeded differential', () => {
    // mulberry32: deterministic, so a failure names a reproducible case.
    function rng(seed: number): () => number {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    const TOKENS = ['<body>', '<body', '<BODY class="x">', '<bodyx>', '</body>', '</BODY>', '</body', '<script>', '<script', '</script>', '</SCRIPT>', '<style>', '<STYLE type=a>', '</style>', '</style', '>', '<', '/', ' ', 'text', '\n', '<scr<script></script>ipt>', '<sty<style></style>le>', '<script/>', '<script x="a>b">', '<scripts>', '<head>', '</head>', '<p>', '</p>', '<style\n>', '<body\n>'];

    it('matches the regexes on 8000 generated inputs', () => {
      const r = rng(5708);
      let changed = 0;
      for (let k = 0; k < 8000; k++) {
        let input = '';
        const run = r() < 0.4 ? TOKENS[Math.floor(r() * TOKENS.length)] : '';
        for (let j = Math.floor(r() * 24); j > 0; j--) {
          input += r() < 0.1 ? run.repeat(1 + Math.floor(r() * 8)) : TOKENS[Math.floor(r() * TOKENS.length)];
        }
        const want = oracle(input);
        if (want !== input) changed++;
        expect(htmlBodyOnly(input), JSON.stringify(input)).toBe(want);
      }
      expect(changed).toBeGreaterThan(2000); // the generator must reach real removals
    });
  });
});

/* #5708 — epubChapterHtml reimplements epub2's `getChapter` so that its body,
   script and style regexes can be linear. The real `getChapter` is the oracle:
   epub2 3.0.2 is pinned, so what it returns for a text is what a book imported
   before this change got, and the sentence offsets persisted for it derive from
   that. A book whose manifest holds the ids and hrefs below keeps the `src` and
   `href` rewrites in reach of the generated inputs. */
describe('epubChapterHtml equals epub2 getChapter (#5708)', () => {
  const book = Object.create(EPub.prototype) as EPub;
  Object.assign(book, {
    manifest: {
      c1: { id: 'c1', href: 'OEBPS/c1.xhtml', 'media-type': 'application/xhtml+xml' },
      img: { id: 'img', href: 'OEBPS/img/a b.png' },
      css: { id: 'css', href: 'style.css' },
      anchor: { id: 'anchor', href: 'OEBPS/x.xhtml#frag' },
      c2: { id: 'c2', href: 'OEBPS/Text/chapter01.xhtml' },
      orn: { id: 'orn', href: 'OEBPS/Images/chapter%20ornament.png' },
      map: { id: 'map', href: 'OEBPS/Images/map 1.png' },
    },
    rootFile: 'OEBPS/content.opf',
    imageroot: '/images/',
    linkroot: '/links/',
  });
  function real(raw: string, id = 'c1'): string {
    const proxy = Object.create(book, { getChapterRaw: { value: (_id: string, cb: (e: null, t: string) => void) => cb(null, raw) } });
    let out: string | undefined;
    let failure: Error | undefined;
    book.getChapter.call(proxy, id, (err: Error | null, text?: string) => {
      if (err) failure = err;
      else out = text;
    });
    if (failure) throw failure;
    return out as string;
  }
  const outcome = (f: () => string): string => {
    try {
      return `ok:${f()}`;
    } catch (e) {
      return `throw:${(e as Error).message}`;
    }
  };

  // The one-line mutants of the linear forms, each with the input that tells it from the regex.
  it.each([
    ['a body opener followed by a lone CR cannot reach its closer; a later opener can', '<body>a\r<body>b</body>c'],
    ['the greedy body closer is the last one on its line', '<body>a</body>b</body>c</body >d'],
    ['a body closer on the next line is out of reach of `.`', '<body>a\u2029</body>b'],
    ['a body closer with no `>` after its name is no closer', '<body>a</body'],
    ['the last `>` bounds the body closer', '<body>a</body>b</body'],
    ['an uppercase body', '<BODY>a</BODY>b'],
    ['an unclosed body, then a script', '<body><script>x</script>y'],
    ['a script closer past a CR is out of reach', '<script>a\r</script>b<script>c</script>d'],
    ['a script opener sharing its `>` with a later one', '<script <script>a</script>b'],
    ['a script whose closer has no `>`', 'a<script>b</script'],
    ['a style after an unclosed script', '<script><style>a</style>b'],
    ['script and style in other cases', '<SCRIPT>a</Script>b<STYLE>c</style >d'],
    ['a reconstructed script is left (one pass)', '<scr<script></script>ipt>x</script>y'],
    ['an `on…=` handler', '<p onclick="go()">a</p>'],
    ['a manifest src and href', '<img src="img/a b.png"/><a href="c1.xhtml#f">x</a><a href="x.xhtml#frag">y</a><a href="gone.html">z</a>'],
    ['an empty href throws as getChapter does', '<a href="">x</a>'],
  ])('%s', (_name, raw) => {
    expect(outcome(() => epubChapterHtml(book, 'c1', raw))).toBe(outcome(() => real(raw)));
  });

  // A Calibre-style layout: the chapter sits in OEBPS/Text and the images in OEBPS/Images, so a
  // `src` resolves against the CHAPTER's directory (not the OPF's), may be percent-encoded or
  // decoded against the manifest's spelling, and a `data-src` is not a `src`.
  it.each([
    ['a decoded src against an encoded manifest href', '<h1><img src="../Images/chapter ornament.png"/> One</h1>'],
    ['a `%20` src against a manifest href holding a space', '<img src="../../OEBPS/img/a%20b.png"/>'],
    ['a decoded src against the same space href', '<img src="../../OEBPS/img/a b.png"/>'],
    ['a `data-src` is not rewritten, its own `src` is', '<img data-src="../Images/map 1.png" src="../Images/map 1.png"/>'],
    ['a `data-src` before a `src` that names no manifest entry', '<img data-src="../Images/map 1.png" src="x"/>'],
    ['a src at the start of the text and after a tab', "src=\"../Images/map 1.png\"\n<img\tsrc='../Images/map 1.png'>"],
  ])('in a subdirectory: %s', (_name, raw) => {
    expect(outcome(() => epubChapterHtml(book, 'c2', raw))).toBe(outcome(() => real(raw, 'c2')));
  });

  it('the subdirectory cases do rewrite (the oracle itself changes them)', () => {
    expect(real('<img src="../Images/chapter ornament.png"/>', 'c2')).toBe('<img src="/images/OEBPS/Images/chapter%20ornament.png"/>');
    expect(real('<img src="../../OEBPS/img/a%20b.png"/>', 'c2')).toContain('/images/');
    expect(real('<img data-src="../Images/map 1.png" src="x"/>', 'c2')).toBe('<img data-src="../Images/map 1.png" src="x"/>');
  });

  describe('seeded differential', () => {
    // mulberry32: deterministic, so a failure names a reproducible case.
    function rng(seed: number): () => number {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    const TOKENS = ['<body>', '<body', '<BODY class="x">', '<bodyx>', '</body>', '</BODY>', '</body', '</bodyx >', '<script>', '<script', '<SCRIPT type="a">', '</script>', '</SCRIPT >', '</script', '<style>', '<STYLE a=b>', '</style>', '</style', '<scripts>', '>', '<', '/', ' ', 'text', 'a', '\n', '\r\n', '\r', '\u2028', '\u2029', '\u0000', '\t', '<scr<script></script>ipt>', '<script/>', '<script x="a>b">', '<head>', '</head>', '<p>', '</p>', ' onclick="x"', ' onload=y>', ' on=', '<a href="c1.xhtml">', '<a href="c1.xhtml#f">', '<a href="gone.html">', '<a href="">', '<a href="x.xhtml#frag">', ' href=', ' href=x ', '<img src="img/a b.png">', '<img src="../img/a b.png"/>', ' src=x', ' src="', ' src=\'', '"', "'", '='];

    it('matches getChapter on 8000 generated inputs', () => {
      const r = rng(5708);
      let changed = 0;
      let threw = 0;
      for (let k = 0; k < 8000; k++) {
        let input = '';
        const run = r() < 0.4 ? TOKENS[Math.floor(r() * TOKENS.length)] : '';
        for (let j = Math.floor(r() * 26); j > 0; j--) {
          input += r() < 0.12 ? run.repeat(1 + Math.floor(r() * 8)) : TOKENS[Math.floor(r() * TOKENS.length)];
        }
        const want = outcome(() => real(input));
        if (want.startsWith('throw:')) threw++;
        else if (want !== `ok:${input.trim()}`) changed++;
        expect(outcome(() => epubChapterHtml(book, 'c1', input)), JSON.stringify(input)).toBe(want);
      }
      expect(changed).toBeGreaterThan(3000); // the generator must reach real rewrites
      expect(threw).toBeGreaterThan(100); // and the empty-href throw
    });
  });
});

/* #5765 — the raw-zip reader's package and container regexes rescanned from every
   opener of a run with no `>` (or no closer) after it: `<itemref` x20000 held the
   import for 4.8 s.
   #5875 — the first version of these tests timed a whole `parseEpub` against 500 ms, and
   went red on a slow CI runner (the file ran 2.4x slower in that attempt, and the retry,
   already warm, was slower still). 85-90% of a healthy `parseEpub` of `<itemref` x20000
   is epub2/sax parsing the malformed OPF, so the budget was a thin margin on third-party
   work, not on the scan under test. So the scans are timed directly: each input is sized
   until the pre-#5765 regex takes 1-4 s per attempt on the dev box (20x or more over the budget),
   while the linear scan takes 0.0-3.6 ms (14x or more under it). The closed `<meta content="a">`
   guard runs 6-13 ms, so it has its own 200 ms budget (15x under it, its memo-off form 5.3 s). The best of three
   attempts counts, so one slow tick cannot fail a pass. The end-to-end cases below only
   pin that `parseEpub` still calls those scans, with a wide budget. */
describe('the raw-zip package scans stay linear on a malformed package document (#5765)', () => {
  const BUDGET_MS = 50;
  const OPF_HEAD =
    '<?xml version="1.0"?><opf:package xmlns:opf="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id"><opf:metadata xmlns:dc="http://purl.org/dc/elements/1.1/">';
  const OPF_TAIL =
    '<dc:identifier id="id">x</dc:identifier><dc:language>en</dc:language></opf:metadata><opf:manifest><opf:item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></opf:manifest><opf:spine><opf:itemref idref="c1"/></opf:spine></opf:package>';
  const OPF = `${OPF_HEAD}<dc:title>T</dc:title><dc:creator>A</dc:creator>${OPF_TAIL}`;
  const NO_META_OPF = `${OPF_HEAD}${OPF_TAIL}`;
  const NCX_HEAD =
    '<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap><navPoint id="n1"><navLabel><text>One</text></navLabel><content src="c1.xhtml"/></navPoint>';
  const series = (s: string) => readCalibreMeta(s, 'calibre:series');
  const itemref = (s: string) => [...tagAttrValues(s, '<(?:\\w+:)?itemref', 'idref')];
  const first = (s: string, opener: string, attr: string) => tagAttrValues(s, opener, attr).next().value;

  // [name, input, the scan]; the pre-#5765 form of each takes `~Ns` of the dev box as noted
  const cases: [string, string, (s: string) => unknown, number?][] = [
    ['`<itemref` x12000 after the spine (1.2 s)', OPF + '<itemref'.repeat(12000), itemref],
    // the Calibre series scans, each rescanning from every `<meta` opener
    ['`<meta` x10000 after the package (0.9 s)', OPF + '<meta'.repeat(10000), series],
    ['`<opf:meta` x8000 after the package (1.0 s)', OPF + '<opf:meta'.repeat(8000), series],
    ['`<meta name="calibre:series"` x500 after the package (1.0 s)', OPF + '<meta name="calibre:series"'.repeat(500), series],
    ['`<meta content="a" ` x600 after the package, content first (0.9 s)', OPF + '<meta content="a" '.repeat(600), series],
    ['`<spine` x20000 after a spine with no toc (1.5 s)', OPF + '<spine'.repeat(20000), (s) => first(s, '<(?:\\w+:)?spine', 'toc')],
    ['`<navPoint` x10000 after the navMap (1.2 s)', NCX_HEAD + '<navPoint'.repeat(10000) + '</navMap></ncx>', (s) => [...ncxNavPoints(s)]],
    ['`<item` x20000 after the package (1.4 s)', OPF + '<item'.repeat(20000), (s) => [...manifestItemAttrs(s)]],
    [
      '`<rootfile` x14000 in a comment of container.xml (1.2 s)',
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><!-- ' +
        '<rootfile'.repeat(14000) +
        ' --><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      (s) => first(s, '<rootfile', 'full-path'),
    ],
    ['`<dc:title` x20000 with no title element (2.2 s)', NO_META_OPF + '<dc:title'.repeat(20000), (s) => dcElementText(s, 'title')],
    ['`<dc:title>` x25000 with no closer (1.2 s)', NO_META_OPF + '<dc:title>'.repeat(25000), (s) => dcElementText(s, 'title')],
    ['`<dc:creator` x12000 with no creator element (1.1 s)', NO_META_OPF + '<dc:creator'.repeat(12000), (s) => dcElementText(s, 'creator')],
    ['`<dc:creator>` x20000 with no closer (1.0 s)', NO_META_OPF + '<dc:creator>'.repeat(20000), (s) => dcElementText(s, 'creator')],
    // closed tags without the wanted attribute: only `rememberedSearch`'s memo keeps these linear
    ['`<itemref>` x20000 after the package, closed with no idref', OPF + '<itemref>'.repeat(20000), itemref],
    ['`<meta content="a">` x20000 after the package, closed', OPF + '<meta content="a">'.repeat(20000), series, 200],
    // the NCX reader's own use of the memo: the original NCX regex is linear on this input
    [
      '`<navPoint><text>a</text><content x>`: one navPoint, `<content x>` x20000, closed with no src',
      NCX_HEAD + '<navPoint><text>a</text>' + '<content x>'.repeat(20000) + '</navMap></ncx>',
      (s) => [...ncxNavPoints(s)],
    ],
    // not the memo: the closed-tag detector for the original NCX regex (~1.6 s)
    [
      '`<navPoint><text>a</text><content x>` x150 after the navMap, closed with no src (~1.6 s)',
      NCX_HEAD + '<navPoint><text>a</text><content x>'.repeat(150) + '</navMap></ncx>',
      (s) => [...ncxNavPoints(s)],
    ],
  ];

  it.each(cases)('%s', async (_name, input, scan, budget = BUDGET_MS) => {
    expect(await bestMs(() => scan(input), budget)).toBeLessThan(budget);
  });
});

/* #5765 — the same malformed packages through `parseEpub`, so the call into each scan
   stays pinned (the describe above times the scans, not the call sites). The budget is
   wide on purpose (#5875), and per case: each budget is 10x or more its healthy parse on
   the dev box (a window like #5875's, about 7.3x slower, still passes), and the pre-#5765
   regex at that call site takes 3.1-9.3 s, 2.4x or more over it. A healthy parse is
   10-194 ms, so the two x40000 cases need 2.5 s, and the cheap ones need 500 ms (navPoint,
   rootfile) or 800 ms (dc:title, dc:creator). Raw-zip scans do not depend on the extractor
   version, so one version is run. */
describe('parseEpub — a malformed package document stays linear in the raw-zip reader (#5765)', () => {
  beforeAll(warmParse);
  const doc =
    '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>c</title></head><body><p>It began.</p></body></html>';
  const OPF_HEAD =
    '<?xml version="1.0"?><opf:package xmlns:opf="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id"><opf:metadata xmlns:dc="http://purl.org/dc/elements/1.1/">';
  const OPF_TAIL =
    '<dc:identifier id="id">x</dc:identifier><dc:language>en</dc:language></opf:metadata><opf:manifest><opf:item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></opf:manifest><opf:spine><opf:itemref idref="c1"/></opf:spine></opf:package>';
  const OPF = `${OPF_HEAD}<dc:title>T</dc:title><dc:creator>A</dc:creator>${OPF_TAIL}`;
  const NO_META_OPF = `${OPF_HEAD}${OPF_TAIL}`;
  const NCX_HEAD =
    '<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap><navPoint id="n1"><navLabel><text>One</text></navLabel><content src="c1.xhtml"/></navPoint>';
  const cases: [string, { opfXml?: string; containerXml?: string; ncxXml?: string }, number][] = [
    ['`<itemref` x20000 after the spine', { opfXml: OPF + '<itemref'.repeat(20000) }, 1500],
    ['`<meta` x20000 after the package (readCalibreMeta)', { opfXml: OPF + '<meta'.repeat(20000) }, 1200],
    ['`<spine` x40000 after a spine with no toc', { opfXml: OPF + '<spine'.repeat(40000) }, 2500],
    ['`<navPoint` x20000 after the navMap', { opfXml: OPF, ncxXml: NCX_HEAD + '<navPoint'.repeat(20000) + '</navMap></ncx>' }, 500],
    ['`<item` x40000 after the package', { opfXml: OPF + '<item'.repeat(40000) }, 2500],
    ['`<dc:title>` x50000 with no closer', { opfXml: NO_META_OPF + '<dc:title>'.repeat(50000) }, 800],
    ['`<dc:creator>` x40000 with no closer', { opfXml: NO_META_OPF + '<dc:creator>'.repeat(40000) }, 800],
    [
      '`<rootfile` x20000 in a comment of container.xml',
      {
        opfXml: OPF,
        containerXml:
          '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><!-- ' +
          '<rootfile'.repeat(20000) +
          ' --><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      },
      500,
    ],
  ];
  it.each(cases)('%s', async (_name, opts, budget) => {
    const buf = await buildEpub([doc], opts);
    let out!: Awaited<ReturnType<typeof parseEpub>>;
    const ms = await bestMs(async () => {
      out = await parseEpub(buf, { fileName: 'x.epub', extractorVersion: 3 });
    }, budget);
    expect(out.chapters.length).toBe(1);
    expect(ms).toBeLessThan(budget);
  });
});

/* #5765 — the production reads of the package scans, through `parseEpub` (the oracle
   describe below re-derives its slice itself, so it cannot pin the line in the reader). */
describe('parseEpub — the raw-zip reader keeps what the package scans must (#5765)', () => {
  const doc =
    '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>c</title></head><body><p>It began.</p></body></html>';
  const NS = 'xmlns:opf="http://www.idpf.org/2007/opf"';

  it('reads an `<item` whose `>` is the last character of the package file', async () => {
    const opfXml = `<?xml version="1.0"?><opf:package ${NS} version="2.0"><opf:spine><opf:itemref idref="c1"/></opf:spine></opf:package><opf:item id="c1" href="c1.xhtml" media-type="application/xhtml+xml">`;
    const out = await parseEpub(await buildEpub([doc], { opfXml }), { fileName: 'x.epub', extractorVersion: 3 });
    expect(out.chapters).toHaveLength(1);
  });

  it('reads the first rootfile of a container that names two renditions', async () => {
    const opf = (title: string) =>
      `<?xml version="1.0"?><opf:package ${NS} version="2.0"><opf:metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title></opf:metadata><opf:manifest><opf:item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></opf:manifest><opf:spine><opf:itemref idref="c1"/></opf:spine></opf:package>`;
    const containerXml =
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/><rootfile full-path="OEBPS/other.opf" media-type="application/oebps-package+xml"/></rootfiles></container>';
    const buf = await buildEpub([doc], { opfXml: opf('First'), containerXml, extraEntries: { 'OEBPS/other.opf': opf('Second') } });
    const out = await parseEpub(buf, { fileName: 'x.epub', extractorVersion: 3 });
    expect(out.title).toBe('First');
  });

  it('reads the `toc` of the first spine, not the last', async () => {
    const ncx = (label: string) =>
      `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap><navPoint id="p1"><navLabel><text>${label}</text></navLabel><content src="c1.xhtml"/></navPoint></navMap></ncx>`;
    const opfXml = `<?xml version="1.0"?><opf:package ${NS} version="2.0"><opf:manifest><opf:item id="n1" href="a.dat" media-type="text/plain"/><opf:item id="n2" href="b.dat" media-type="text/plain"/><opf:item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></opf:manifest><opf:spine toc="n1"><opf:itemref idref="c1"/></opf:spine><opf:spine toc="n2"/></opf:package>`;
    const buf = await buildEpub([doc], { opfXml, extraEntries: { 'OEBPS/a.dat': ncx('Alpha'), 'OEBPS/b.dat': ncx('Beta') } });
    const out = await parseEpub(buf, { fileName: 'x.epub', extractorVersion: 3 });
    expect(out.chapters[0]!.title).toBe('Alpha');
  });
});

/* #5765 — a package title is run through `parseSeriesFromTitle` when the book names no
   Calibre series; its regex rescanned the title from every `(`, so a 40 KB title of
   `( ` held the import for 4.5 s on both readers. As above (#5875), the scan is timed
   directly: the pre-#5765 regex takes 1.8 s on a title of `( ` x20000, the linear one
   0.0 ms against a 50 ms budget. The end-to-end cases pin the call on both readers with
   a wide budget. */
describe('parseSeriesFromTitle — a long title stays linear (#5765)', () => {
  const BUDGET_MS = 50;
  const title = 'A' + '( '.repeat(20000);
  it('parses a title of `( ` x20000 inside the budget', async () => {
    let out!: ReturnType<typeof parseSeriesFromTitle>;
    const ms = await bestMs(() => {
      out = parseSeriesFromTitle(title);
    }, BUDGET_MS);
    expect(out.series).toBeNull();
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});

describe('parseEpub — a long package title stays linear (#5765)', () => {
  const BUDGET_MS = 1000;
  beforeAll(warmParse);
  const doc =
    '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>c</title></head><body><p>It began.</p></body></html>';
  const title = 'A' + '( '.repeat(20000);
  const plain = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title><dc:creator>A</dc:creator><dc:identifier id="id">x</dc:identifier><dc:language>en</dc:language></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`;
  const prefixed = plain
    .replace(/<(\/?)(package|metadata|manifest|item|spine|itemref)\b/g, '<$1opf:$2')
    .replace('<opf:package xmlns=', '<opf:package xmlns:opf=');

  it.each([
    ['the epub2 reader', plain],
    ['the raw-zip reader', prefixed],
  ])('%s', async (_n, opfXml) => {
    const buf = await buildEpub([doc], { opfXml });
    let out!: Awaited<ReturnType<typeof parseEpub>>;
    const ms = await bestMs(async () => {
      out = await parseEpub(buf, { fileName: 'x.epub', extractorVersion: 3 });
    }, BUDGET_MS);
    expect(out.chapters.length).toBe(1);
    expect(out.series).toBeNull();
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});

/* #5765 — epub2's `src`/`href` rewrite looks each attribute up by walking the whole
   manifest, so a chapter with 4000 images in a manifest of 4000 took 11.8 s. */
describe('epubChapterHtml — the src/href rewrite is a lookup, not a manifest scan (#5765)', () => {
  const BUDGET_MS = 500;
  const N = 4000;
  const manifest: Record<string, { id: string; href: string }> = { c1: { id: 'c1', href: 'OEBPS/c1.xhtml' } };
  for (let i = 0; i < N; i++) manifest[`i${i}`] = { id: `i${i}`, href: `OEBPS/img/p ${i}.png` };
  for (let i = 0; i < N; i++) manifest[`d${i}`] = { id: `d${i}`, href: `OEBPS/d${i}.xhtml` };
  /* The lookup maps are cached per manifest object, so a book over a fresh copy of the
     manifest builds them on its first rewrite, as the first chapter of an import does. */
  const bookOver = (m: typeof manifest) => {
    const b = Object.create(EPub.prototype) as EPub;
    Object.assign(b, { manifest: { ...m }, rootFile: 'OEBPS/content.opf', imageroot: '/images/', linkroot: '/links/' });
    return b;
  };
  // untimed warm-up of the rewrite path on a throwaway copy, so `bookOver` stays cold (#5875)
  beforeAll(() => {
    const warm = bookOver(manifest);
    epubChapterHtml(warm, 'c1', '<img src="img/p 0.png"/><a href="d0.xhtml">x</a>');
  });

  it('rewrites 4000 images against a manifest of 4000', async () => {
    const raw = Array.from({ length: N }, (_, i) => `<img src="img/p ${N - 1 - i}.png"/>`).join('');
    let out = '';
    const ms = await bestMs(() => {
      out = epubChapterHtml(bookOver(manifest), 'c1', raw);
    }, BUDGET_MS);
    expect(out.startsWith(`<img src="/images/OEBPS/img/p%20${N - 1}.png"/>`)).toBe(true);
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  /* The lookup maps depend on the manifest alone, so a book builds them once, not once
     per chapter: 1000 chapters of one early-matching image each, in a manifest of 2000. */
  it('rewrites 1000 chapters against one manifest of 2000 without rebuilding the lookup', async () => {
    const big: Record<string, { id: string; href: string }> = { c1: { id: 'c1', href: 'OEBPS/c1.xhtml' }, o: { id: 'o', href: 'OEBPS/img/orn.png' } };
    for (let i = 0; i < 2000; i++) big[`d${i}`] = { id: `d${i}`, href: `OEBPS/d${i}.xhtml` };
    const raw = '<img src="img/orn.png"/><a href="d1999.xhtml">x</a>';
    let out = '';
    const ms = await bestMs(() => {
      const many = bookOver(big);
      for (let c = 0; c < 1000; c++) out = epubChapterHtml(many, 'c1', raw);
    }, BUDGET_MS);
    expect(out).toBe('<img src="/images/OEBPS/img/orn.png"/><a href="/links/d1999/OEBPS/d1999.xhtml">x</a>');
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('rewrites 4000 links against a manifest of 4000', async () => {
    const raw = Array.from({ length: N }, (_, i) => `<a href="d${N - 1 - i}.xhtml#f">x</a>`).join('');
    let out = '';
    const ms = await bestMs(() => {
      out = epubChapterHtml(bookOver(manifest), 'c1', raw);
    }, BUDGET_MS);
    expect(out.startsWith(`<a href="/links/d${N - 1}/OEBPS/d${N - 1}.xhtml#f">`)).toBe(true);
    expect(ms).toBeLessThan(BUDGET_MS);
  });
});

/* #5765 — the package scans were three regexes until the linear forms replaced them.
   They are kept here, verbatim, as an oracle: the linear forms must return exactly
   what they did, in the same order. */
describe('the raw-zip package scans equal the original regexes (#5765)', () => {
  const ITEMREF = /<(?:\w+:)?itemref\b[^>]*\bidref="([^"]+)"/gi;
  const ROOTFILE = /<rootfile\b[^>]*\bfull-path="([^"]+)"/i;
  const oracleTitle = (s: string, n: string) => new RegExp(`<dc:${n}[^>]*>([\\s\\S]*?)<\\/dc:${n}>`, 'i').exec(s)?.[1] ?? '';

  it.each([
    ['the last attribute before a `>` wins', '<itemref idref="a" idref="b">'],
    ['a value may run past the `>`', '<itemref idref="a>b">x'],
    ['an attribute after the `>` is out of reach', '<itemref a="1"><b idref="z">'],
    ['an overlapping candidate, the later wins', '<itemref idref="idref="x"'],
    ['a prefix and a case variant', '<opf:ITEMREF IDREF="Q"/><x:itemref  idRef="r"/>'],
    ['`\\b` before the attribute', '<itemref xidref="a" -idref="b" _idref="c">'],
    ['`\\b` after the opener', '<itemrefs idref="a"><itemref/idref="b">'],
    ['an opener inside the consumed match', '<itemref idref="a" <itemref idref="b">'],
    ['no closing quote', '<itemref idref="a'],
    ['an empty value', '<itemref idref="">'],
  ])('itemref: %s', (_n, s) => {
    expect([...tagAttrValues(s, '<(?:\\w+:)?itemref', 'idref')]).toEqual([...s.matchAll(ITEMREF)].map((m) => m[1]));
  });

  describe('seeded differential', () => {
    function rng(seed: number): () => number {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    const TOKENS = ['<itemref', '<opf:itemref', '<a:b:itemref', '<ITEMREF', '<itemrefs', '<rootfile', '<ROOTFILE', '<rootfiles', ' idref="', ' idref="a"', 'idref="b"', 'xidref="c"', '-idref="d"', ' IDREF="e"', ' full-path="p"', ' full-path="', 'Full-Path="q"', 'xfull-path="r"', ' idref=', ' idref', '"', "'", '>', '/>', '<', ' ', '\n', 'a', '=', '<dc:title', '<DC:TITLE>', '</dc:title>', '</dc:title', '<dc:creator', '<dc:creator>', '</DC:CREATOR>', '<dc:titles>', '\u2028', 'İ', 'ſ', 'K'];

    it('matches the original regexes on 20000 generated inputs', () => {
      const r = rng(5765);
      let hits = 0;
      for (let k = 0; k < 20000; k++) {
        let s = '';
        const run = r() < 0.4 ? TOKENS[Math.floor(r() * TOKENS.length)] : '';
        for (let j = Math.floor(r() * 24); j > 0; j--) {
          s += r() < 0.15 ? run.repeat(1 + Math.floor(r() * 6)) : TOKENS[Math.floor(r() * TOKENS.length)];
        }
        const want = [...s.matchAll(ITEMREF)].map((m) => m[1]);
        if (want.length) hits++;
        expect([...tagAttrValues(s, '<(?:\\w+:)?itemref', 'idref')], JSON.stringify(s)).toEqual(want);
        expect(tagAttrValues(s, '<rootfile', 'full-path').next().value, JSON.stringify(s)).toBe(ROOTFILE.exec(s)?.[1]);
        expect(dcElementText(s, 'title'), JSON.stringify(s)).toBe(oracleTitle(s, 'title'));
        expect(dcElementText(s, 'creator'), JSON.stringify(s)).toBe(oracleTitle(s, 'creator'));
        // the `<item …>` scan cut at the last `>`
        const ITEM = /<(?:\w+:)?item\b([^>]*)>/gi;
        expect([...s.slice(0, s.lastIndexOf('>') + 1).matchAll(ITEM)].map((m) => [m.index, m[1]]), JSON.stringify(s)).toEqual(
          [...s.matchAll(ITEM)].map((m) => [m.index, m[1]]),
        );
      }
      expect(hits).toBeGreaterThan(1500); // the generator must reach real matches
    });
  });
});

/* #5765 — the Calibre series read, the spine's `toc` and the NCX navPoint scan were
   regexes too; kept here, verbatim, as the oracle for their linear forms. */
describe('the Calibre meta, spine toc and NCX scans equal the original regexes (#5765)', () => {
  const calibreOracle = (opf: string, name: string): string | null => {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m =
      new RegExp(`<(?:\\w+:)?meta\\b[^>]*\\bname="${esc}"[^>]*\\bcontent="([^"]+)"`, 'i').exec(opf) ??
      new RegExp(`<(?:\\w+:)?meta\\b[^>]*\\bcontent="([^"]+)"[^>]*\\bname="${esc}"`, 'i').exec(opf);
    return m ? decodeEntities(m[1]) : null;
  };
  const NAV = /<(?:\w+:)?navPoint\b[\s\S]*?<(?:\w+:)?text>([\s\S]*?)<\/(?:\w+:)?text>[\s\S]*?<(?:\w+:)?content\b[^>]*\bsrc="([^"]+)"/gi;
  const navOracle = (s: string) => [...s.matchAll(NAV)].map((m) => [m[1], m[2]]);
  const TOC = /<(?:\w+:)?spine\b[^>]*\btoc="([^"]+)"/i;

  it.each([
    ['name before content', '<meta name="calibre:series" content="Saga"/>'],
    ['content before name', '<meta content="Saga" name="calibre:series"/>'],
    ['the last content of the stretch wins', '<meta name="calibre:series" content="a" content="b"/>'],
    ['a content value that runs past the `>` still needs a name before it', '<meta name="calibre:series" content="a>b" c="d">'],
    ['name after a value that holds a `>`', '<meta content="a>b" name="calibre:series">'],
    ['name past the next `>` is out of reach', '<meta content="a"><x name="calibre:series">'],
    ['the earlier opener wins', '<meta name="calibre:series" content="one"/><meta name="calibre:series" content="two"/>'],
    ['the forward form beats the reverse form', '<meta content="rev" name="calibre:series"/><meta name="calibre:series" content="fwd"/>'],
    ['a prefix and a case variant', '<opf:META NAME="Calibre:Series" CONTENT="Q"/>'],
    ['`\\b` before the attributes', '<meta xname="calibre:series" -content="a" _content="b">'],
    ['`\\b` after the opener', '<metas name="calibre:series" content="a"><meta/name="calibre:series" content="b">'],
    ['no closing quote', '<meta name="calibre:series" content="a'],
    ['an empty value', '<meta name="calibre:series" content="">'],
    ['an opener inside a stretch', '<meta <meta name="calibre:series" content="a">'],
  ])('calibre: %s', (_n, s) => {
    for (const name of ['calibre:series', 'calibre:series_index']) expect(readCalibreMeta(s, name)).toBe(calibreOracle(s, name));
  });

  it.each([
    ['a toc', '<spine toc="ncx"><itemref idref="a"/></spine>'],
    ['a prefix and a case variant', '<opf:SPINE TOC="n"/>'],
    ['no toc in the first spine', '<spine><itemref/></spine><spine toc="late">'],
  ])('spine toc: %s', (_n, s) => {
    expect(tagAttrValues(s, '<(?:\\w+:)?spine', 'toc').next().value).toBe(TOC.exec(s)?.[1]);
  });

  it.each([
    ['a navPoint', '<navPoint><navLabel><text>One</text></navLabel><content src="a.xhtml"/></navPoint>'],
    ['a nested navMap', '<navPoint><navLabel><text>A</text></navLabel><content src="a"/><navPoint><navLabel><text>B</text></navLabel><content src="b"/></navPoint></navPoint>'],
    ['a prefix and a case variant', '<ncx:NAVPOINT><ncx:text>T</ncx:TEXT><ncx:content SRC="x"/>'],
    ['a navPoint with no content', '<navPoint><text>A</text></navPoint><navPoint><text>B</text><content src="b"/>'],
    ['a navPoint with no text closer', '<navPoint><text>A<content src="a"/>'],
    ['the content of a later navPoint serves an earlier label', '<navPoint><text>A</text></navPoint><navPoint><text>B</text></navPoint><content src="z"/>'],
    ['`<textual>` is not a text', '<navPoint><textual>A</textual><content src="a"/>'],
    ['the last src of the content stretch wins', '<navPoint><text>A</text><content src="a" src="b"/>'],
    ['an opener inside the consumed match', '<navPoint><text>A</text><navPoint><text>B</text><content src="b"/>'],
  ])('ncx: %s', (_n, s) => {
    expect([...ncxNavPoints(s)]).toEqual(navOracle(s));
  });

  describe('seeded differential', () => {
    function rng(seed: number): () => number {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    const TOKENS = ['<meta name="calibre:series" content="S"/>', '<meta content="2" name="calibre:series_index"/>', '<navPoint><navLabel><text>T</text></navLabel>', '<content src="c.xhtml"/>', '<spine toc="ncx">',
      '<meta', '<opf:meta', '<META', '<metas', '<meta/', ' name="calibre:series"', ' name="calibre:series_index"', ' NAME="Calibre:Series"', ' xname="calibre:series"', ' content="a"', ' content="1.5"', ' content="', ' CONTENT="b"', '-content="c"', ' name=', ' content', '"', '>', '/>', '<', ' ', '\n', 'a',
      '<spine', '<opf:spine', '<spines', ' toc="ncx"', ' toc="', 'xtoc="q"',
      '<navPoint', '<ncx:navPoint', '<navPoints', '<text>', '<ncx:text>', '</text>', '</ncx:TEXT>', '<texts>', '<content', '<ncx:content', ' src="a.xhtml"', ' src="b"', ' src="', 'xsrc="z"', 'ſ', 'İ'];

    it('matches the original regexes on 30000 generated inputs', () => {
      const r = rng(5766);
      let metaHits = 0;
      let tocHits = 0;
      let navHits = 0;
      for (let k = 0; k < 30000; k++) {
        let s = '';
        const run = r() < 0.4 ? TOKENS[Math.floor(r() * TOKENS.length)] : '';
        for (let j = Math.floor(r() * 26); j > 0; j--) {
          s += r() < 0.15 ? run.repeat(1 + Math.floor(r() * 6)) : TOKENS[Math.floor(r() * TOKENS.length)];
        }
        for (const name of ['calibre:series', 'calibre:series_index']) {
          const want = calibreOracle(s, name);
          if (want) metaHits++;
          expect(readCalibreMeta(s, name), JSON.stringify(s)).toBe(want);
        }
        const toc = TOC.exec(s)?.[1];
        if (toc) tocHits++;
        expect(tagAttrValues(s, '<(?:\\w+:)?spine', 'toc').next().value, JSON.stringify(s)).toBe(toc);
        const nav = navOracle(s);
        if (nav.length) navHits++;
        expect([...ncxNavPoints(s)], JSON.stringify(s)).toEqual(nav);
      }
      // the generator must reach real matches
      expect(metaHits).toBeGreaterThan(1500);
      expect(tocHits).toBeGreaterThan(1500);
      expect(navHits).toBeGreaterThan(500);
    });
  });
});

/* #5765 — the manifest lookup must also throw where epub2's walk threw: a key whose
   href makes `decodeURI` / `encodeURI` / `split` throw ends the walk there, but only
   if no earlier key matched. */
describe('epubChapterHtml — a manifest href that throws, as in epub2 getChapter (#5765)', () => {
  const make = (extra: Record<string, { id: string; href: unknown }>) => {
    const book = Object.create(EPub.prototype) as EPub;
    Object.assign(book, {
      manifest: { c1: { id: 'c1', href: 'OEBPS/c1.xhtml' }, a: { id: 'a', href: 'OEBPS/a.png' }, ...extra },
      rootFile: 'OEBPS/content.opf',
      imageroot: '/images/',
      linkroot: '/links/',
    });
    return book;
  };
  function real(book: EPub, raw: string): string {
    const proxy = Object.create(book, { getChapterRaw: { value: (_id: string, cb: (e: null, t: string) => void) => cb(null, raw) } });
    let out = '';
    book.getChapter.call(proxy, 'c1', (err: Error | null, text?: string) => {
      if (err) throw err;
      out = text as string;
    });
    return out;
  }
  const outcome = (f: () => string) => {
    try {
      return `ok:${f()}`;
    } catch (e) {
      return `throw:${(e as Error).message}`;
    }
  };
  const bad = { id: 'bad', href: 'OEBPS/%E0%A4%A.png' }; // decodeURI throws
  const lone = { id: 'lone', href: 'OEBPS/\ud800.png' }; // encodeURI throws
  const nonString = { id: 'ns', href: undefined as unknown };
  it.each([
    ['decodeURI throws after the match', { bad }, '<img src="a.png"/>'],
    ['decodeURI throws before the match', { bad, z: { id: 'z', href: 'OEBPS/z.png' } }, '<img src="z.png"/>'],
    ['decodeURI throws, no match at all', { bad }, '<img src="nope.png"/>'],
    ['encodeURI throws after the match', { lone }, '<img src="a.png"/>'],
    ['encodeURI throws before the match', { lone, z: { id: 'z', href: 'OEBPS/z.png' } }, '<img src="z.png"/>'],
    ['a non-string href: src', { nonString }, '<img src="a.png"/><img src="q.png"/>'],
    ['a non-string href: link after the match', { nonString }, '<a href="c1.xhtml">x</a>'],
    ['a non-string href: link, no match', { nonString }, '<a href="nope.xhtml">x</a>'],
    ['a throwing href, a text with no src or href', { bad, lone, nonString }, '<p>plain</p>'],
    ['two throwing keys around a match: the first one throws', { bad, z: { id: 'z', href: 'OEBPS/z.png' }, lone }, '<img src="z.png"/>'],
    ['an encoded manifest href matched by its decoded form', { enc: { id: 'enc', href: 'OEBPS/b%20c.png' } }, '<img src="b c.png"/><img src="b%20c.png"/>'],
    ['the first of two keys with one href wins', { d1: { id: 'd1', href: 'OEBPS/d.png#x' }, d2: { id: 'd2', href: 'OEBPS/d.png#x' } }, '<a href="d.png">x</a><a href="d.png#y">z</a>'],
  ])('%s', (_n, extra, raw) => {
    const book = make(extra);
    expect(outcome(() => epubChapterHtml(book, 'c1', raw))).toBe(outcome(() => real(book, raw)));
  });
});

/* #6245 — ruby readings are dropped from version 9 on both EPUB paths. The second
   chapter link (<a href="">) sends the book through the raw-zip reader. */
describe('parseEpub — Japanese ruby readings by extractorVersion (#6245)', () => {
  const chapter = (extra: string) =>
    '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>' +
    '<h1><ruby>漢<rt>かん</rt></ruby>字の話</h1>' +
    `<p>彼は<ruby>漢字<rt>かんじ</rt></ruby>を読んだ。${extra}</p></body></html>`;

  it.each([
    ['epub2', '', ''],
    ['raw-zip', '<a href="">注</a>', '注'],
  ])('%s path: drops the readings at 9 and keeps version 8 output', async (_path, extra, tail) => {
    const buf = await buildSingleChapterEpub(chapter(extra), 'Chapter 1');
    const v9 = await parseEpub(buf, { fileName: 'ruby.epub', extractorVersion: 9 });
    expect(v9.chapters[0].title).toBe('Chapter 1 — 漢字の話');
    expect(v9.chapters[0].body).toBe(`彼は漢字を読んだ。${tail}`);
    const v8 = await parseEpub(buf, { fileName: 'ruby.epub', extractorVersion: 8 });
    expect(v8.chapters[0].title).toBe('Chapter 1 — 漢 かん 字の話');
    expect(v8.chapters[0].body).toBe(`彼は漢字かんじを読んだ。${tail}`);
  });

  /* A publisher writes a contents-list label with the readings run into it. */
  it.each([
    ['epub2', ''],
    ['raw-zip', '<a href="">注</a>'],
  ])('%s path: takes the readings out of a label that is the heading\'s own text', async (_path, extra) => {
    const html =
      '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>' +
      '<h1><ruby>灯台<rt>とうだい</rt></ruby>の<ruby>夜<rt>よる</rt></ruby></h1>' +
      `<p>彼は来た。${extra}</p></body></html>`;
    const buf = await buildSingleChapterEpub(html, '灯台とうだいの夜よる');
    const v9 = await parseEpub(buf, { fileName: 'ruby.epub', extractorVersion: 9 });
    expect(v9.chapters[0].title).toBe('灯台の夜');
    expect(v9.chapters[0].body).not.toContain('灯台');
    const v8 = await parseEpub(buf, { fileName: 'ruby.epub', extractorVersion: 8 });
    expect(v8.chapters[0].title).toBe('灯台とうだいの夜よる');
  });
});
