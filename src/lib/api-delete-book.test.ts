/* #7017 — two library rows can share a bookId, so a request that throws work away names
   which one is meant. */
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function realApi(answer: Response) {
  vi.stubEnv('VITE_USE_MOCKS', 'false');
  vi.resetModules();
  const fetchMock = vi.fn().mockResolvedValue(answer);
  vi.stubGlobal('fetch', fetchMock);
  const { api } = await import('./api');
  return { api, fetchMock };
}

describe('api.deleteBook', () => {
  it('sends the folder name of the row, escaped', async () => {
    const { api, fetchMock } = await realApi(new Response(null, { status: 204 }));
    await api.deleteBook('two__saga__book', true, 'Two & Co/Saga/Book #1?');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/books/two__saga__book?idFromFolder=1&folder=Two%20%26%20Co%2FSaga%2FBook%20%231%3F',
      { method: 'DELETE' },
    );
  });

  it.each([
    [true, '/api/books/two__saga__book?idFromFolder=1'],
    [false, '/api/books/two__saga__book?idFromFolder=0'],
    [undefined, '/api/books/two__saga__book'],
  ])('idFromFolder %s → %s', async (idFromFolder, url) => {
    const { api, fetchMock } = await realApi(new Response(null, { status: 204 }));
    await api.deleteBook('two__saga__book', idFromFolder);
    expect(fetchMock).toHaveBeenCalledWith(url, { method: 'DELETE' });
  });
});

/* The library offers these only on a row whose id is its own. */
describe('api.reparseBook and api.replaceManuscript', () => {
  it('say that the healthy book is meant', async () => {
    const { api, fetchMock } = await realApi(new Response('{}'));
    await api.reparseBook('two__saga__book');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/books/two__saga__book/reparse?idFromFolder=0', { method: 'POST' });
    fetchMock.mockResolvedValue(new Response('{}'));
    await api.replaceManuscript('two__saga__book', new File(['x'], 'a.md'));
    expect(fetchMock.mock.lastCall![0]).toBe('/api/books/two__saga__book/replace-manuscript?idFromFolder=0');
  });
});
