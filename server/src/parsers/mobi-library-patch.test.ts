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
