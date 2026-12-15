/* #5968 — the mock upload must return a server-shaped same-origin path (not a
   blob: URL, which safeImageSrc rejects) and hand the bytes to the Vite dev
   server's mock-cover middleware so that path can be served. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockUploadCover } from './api';
import { safeImageSrc } from './safe-url';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('mockUploadCover (#5968)', () => {
  it('returns a path safeImageSrc accepts and PUTs the file for the middleware to serve', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const file = new File(['x'], 'c.png', { type: 'image/png' });

    const res = await mockUploadCover('bk_1', file);

    expect(res.coverImageUrl).toBe('/api/books/bk_1/cover');
    expect(safeImageSrc(res.coverImageUrl)).toBe(res.coverImageUrl);
    expect(res.originalFilename).toBe('c.png');
    expect(fetchMock).toHaveBeenCalledWith(
      '/__mock/cover/bk_1',
      expect.objectContaining({ method: 'PUT', body: file }),
    );
  });

  it('warns, naming the status, when the PUT is not ok (stale dev server)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mockUploadCover('bk_1', new File(['x'], 'c.png', { type: 'image/png' }));
    expect(warn.mock.calls.flat().join(' ')).toContain('404');
    warn.mockRestore();
  });

  it('still returns the path when no dev server answers the PUT', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('failed to fetch')));
    const res = await mockUploadCover('bk_1', new File(['x'], 'c.png', { type: 'image/png' }));
    expect(safeImageSrc(res.coverImageUrl)).toBe('/api/books/bk_1/cover');
  });
});
