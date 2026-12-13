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
