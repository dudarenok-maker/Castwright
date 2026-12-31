/* #7017 — the DELETE names which row is meant: two library rows can share a bookId. */
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('api.deleteBook', () => {
  it.each([
    [true, '/api/books/two__saga__book?idFromFolder=1'],
    [false, '/api/books/two__saga__book?idFromFolder=0'],
    [undefined, '/api/books/two__saga__book'],
  ])('idFromFolder %s → %s', async (idFromFolder, url) => {
    vi.stubEnv('VITE_USE_MOCKS', 'false');
    vi.resetModules();
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const { api } = await import('./api');
    await api.deleteBook('two__saga__book', idFromFolder);
    expect(fetchMock).toHaveBeenCalledWith(url, { method: 'DELETE' });
  });
});
