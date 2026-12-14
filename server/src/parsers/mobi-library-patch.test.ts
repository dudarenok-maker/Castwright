// The patch must not skip silently: a library whose Mobi class no longer has
// the methods we wrap would otherwise just regress to the unpatched throws.

import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  vi.doUnmock('@lingo-reader/mobi-parser');
});

describe('ensureMobiLibraryTolerant', () => {
  it('warns once when the library shape is not recognised', async () => {
    class Renamed {
      destroy(): void {}
    }
    vi.doMock('@lingo-reader/mobi-parser', () => ({ initMobiFile: async () => new Renamed() }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ensureMobiLibraryTolerant } = await import('./mobi-library-patch.js');
    await ensureMobiLibraryTolerant('.');
    await ensureMobiLibraryTolerant('.');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/mobi-library-patch/);
  });

  it('warns when the probe parse itself fails', async () => {
    vi.doMock('@lingo-reader/mobi-parser', () => ({
      initMobiFile: async () => {
        throw new Error('boom');
      },
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ensureMobiLibraryTolerant } = await import('./mobi-library-patch.js');
    await ensureMobiLibraryTolerant('.');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

/* sax 1.6.1 strict mode newly rejects numeric refs to C0 controls other than
   NUL / tab / LF / CR, surrogates, U+FFFE and U+FFFF; sax 1.6.0 decoded them to
   the raw character, which 1.6.1 accepts. The repair must keep the TOC by writing
   the raw character in their place. NUL was already rejected by 1.6.0 and stays
   so: the TOC is dropped, as on main. */
describe('repairTocFragment: XML-illegal numeric character references', () => {
  const toc = (label: string, attr = ''): string =>
    `<p><a filepos=0000001000${attr}>${label}</a></p><p><a filepos=0000002000><i>Two</i></a></p>`;
  const repaired = (label: string, attr = ''): string =>
    `<p><a filepos="0000001000"${attr}>${label}</a></p><p><a filepos="0000002000"><i>Two</i></a></p>`;

  it('keeps the TOC, with the raw character, and labels survive flattening', async () => {
    const { repairTocFragment, flattenTocAnchors } = await import('./mobi-library-patch.js');
    const out = repairTocFragment(toc('Chapter&#x1F; One'));
    expect(out).toBe(repaired('Chapter\u001f One'));
    expect(flattenTocAnchors(out!)).toContain('>Chapter\u001f One<');
    expect(flattenTocAnchors(out!)).toContain('>Two<');
  });

  it.each([
    ['decimal control', 'a&#1;b', 'a\u0001b'],
    ['hex vertical tab', 'a&#xB;b', 'a\u000bb'],
    ['lone surrogate', 'a&#xD800;b', 'a\ud800b'],
    ['low end of the surrogate range', 'a&#xDFFF;b', 'a\udfffb'],
    ['a surrogate pair of refs', 'a&#xD83D;&#xDE00;b', 'a\ud83d\ude00b'],
    ['U+FFFF', 'a&#xFFFF;b', 'a￿b'],
    ['U+FFFE decimal', 'a&#65534;b', 'a￾b'],
  ])('%s', async (_name, label, raw) => {
    const { repairTocFragment } = await import('./mobi-library-patch.js');
    expect(repairTocFragment(toc(label))).toBe(repaired(raw));
  });

  it('rewrites one inside an attribute value too', async () => {
    const { repairTocFragment } = await import('./mobi-library-patch.js');
    expect(repairTocFragment(toc('One', ' title="x&#1;y"'))).toBe(repaired('One', ' title="x\u0001y"'));
  });

  it('rewrites an uppercase-X hex ref inside an attribute value', async () => {
    const { repairTocFragment } = await import('./mobi-library-patch.js');
    expect(repairTocFragment(toc('One', " title='x&#X1F;y'"))).toBe(repaired('One', ' title="x\u001fy"'));
  });

  it.each([
    ['&#x0; in text', toc('a&#x0;b')],
    ['&#00; in text', toc('a&#00;b')],
    ['&#x0000; in text', toc('a&#x0000;b')],
    ['&#0; in an attribute', toc('One', ' title="x&#0;y"')],
  ])('keeps the 1.6.0 behaviour for an all-zero ref (%s): chunk stays rejected', async (_n, chunk) => {
    const { repairTocFragment } = await import('./mobi-library-patch.js');
    expect(repairTocFragment(chunk)).toBeUndefined();
  });

  it('leaves legal references untouched', async () => {
    const { repairTocFragment } = await import('./mobi-library-patch.js');
    // A chunk that needs repair for another reason (bare `<`) keeps its legal refs.
    const out = repairTocFragment(toc('A&#x41; &amp; &#9; < B'));
    expect(out).toBe(repaired('A&#x41; &amp; &#9; &lt; B'));
    const clean = toc('A&#x41; &amp; B').replace('filepos=0000001000', 'filepos="0000001000"');
    expect(repairTocFragment(clean)).toBe(clean);
  });
});

describe('flattenTocAnchors', () => {
  it('flattens inline markup to its text and leaves a plain anchor untouched', async () => {
    const { flattenTocAnchors } = await import('./mobi-library-patch.js');
    const plain = '<p><a filepos="5">The Long Tide</a></p>';
    expect(flattenTocAnchors(plain)).toBe(plain);
    expect(flattenTocAnchors('<p><a filepos="5" title="a>b">1. <i>The  Lamp</i>\n<br/>at <b>Dusk</b><!-- x --></a></p>')).toBe(
      '<p><a filepos="5" title="a>b">1. The Lamp at Dusk</a></p>',
    );
  });

  it('a self-closing anchor opens nothing: the next anchor is flattened on its own', async () => {
    const { flattenTocAnchors } = await import('./mobi-library-patch.js');
    expect(flattenTocAnchors('<p><a id="t"/><a filepos="5"><i>The Lamp</i></a></p><p><a filepos="6">The Tide</a></p>')).toBe(
      '<p><a id="t"/><a filepos="5">The Lamp</a></p><p><a filepos="6">The Tide</a></p>',
    );
  });

  it('a nested anchor folds into the outer one', async () => {
    const { flattenTocAnchors } = await import('./mobi-library-patch.js');
    expect(flattenTocAnchors('<p><a filepos="5">The Lamp <a filepos="6">The Tide</a></a></p>')).toBe(
      '<p><a filepos="5">The Lamp The Tide</a></p>',
    );
  });

  it('reads `</a >`, a `>` inside an inner attribute, CDATA and block boundaries structurally', async () => {
    const { flattenTocAnchors } = await import('./mobi-library-patch.js');
    expect(flattenTocAnchors('<a filepos="5"><span title="x>y">The Lamp</span></a ><a filepos="6">The Tide</a>')).toBe(
      '<a filepos="5">The Lamp</a ><a filepos="6">The Tide</a>',
    );
    expect(flattenTocAnchors('<a filepos="5"><span>One</span><div>Two</div><![CDATA[a<b&c]]></a>')).toBe(
      '<a filepos="5">One Two a&lt;b&amp;c</a>',
    );
  });

  it('returns the chunk as it came when it is not well-formed', async () => {
    const { flattenTocAnchors } = await import('./mobi-library-patch.js');
    const broken = '<a filepos="5"><i>x</a></i>';
    expect(flattenTocAnchors(broken)).toBe(broken);
  });

  it('is linear on a large chunk of self-closing anchors', async () => {
    const { flattenTocAnchors } = await import('./mobi-library-patch.js');
    /* ~830 KB: the regex this replaced took ~13 s here (quadratic; ~2.5 s at
       400 KB, which a 5 s bound let through), the single pass ~0.1 s. */
    const chunk = `<p>${'<a name="x"/>'.repeat(64_000)}</p>`;
    const started = Date.now();
    expect(flattenTocAnchors(chunk)).toBe(chunk);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
