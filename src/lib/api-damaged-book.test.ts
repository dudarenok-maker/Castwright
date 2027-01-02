/* #7012 — a damaged row is named by `idFromFolder=1` and `folder`: two rows can share a bookId. */
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function loadApi(mocks: boolean) {
  vi.stubEnv('VITE_USE_MOCKS', String(mocks));
  vi.resetModules();
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const { api } = await import('./api');
  return { api, fetchMock };
}

const WHICH = '?idFromFolder=1&folder=Two%20%26%20Co%2FSaga%2FBook';

describe('the snapshot calls of a damaged row', () => {
  it('list and restore send both parameters, and the restore gives the id back', async () => {
    const { api, fetchMock } = await loadApi(false);
    fetchMock.mockResolvedValueOnce(new Response('{"backups":[]}'));
    await api.listBookBackups('two__saga__book', true, 'Two & Co/Saga/Book');
    expect(fetchMock.mock.lastCall![0]).toBe(`/api/books/two__saga__book/backups${WHICH}`);
    fetchMock.mockResolvedValueOnce(new Response('{"ok":true,"bookId":"real"}'));
    await expect(api.restoreBookBackup('two__saga__book', 'f.json', true, 'Two & Co/Saga/Book')).resolves.toEqual({
      bookId: 'real',
    });
    expect(fetchMock.mock.lastCall![0]).toBe(`/api/books/two__saga__book/backups/restore${WHICH}`);
  });

  it('a healthy book sends neither', async () => {
    const { api, fetchMock } = await loadApi(false);
    fetchMock.mockResolvedValueOnce(new Response('{"backups":[]}'));
    await api.listBookBackups('sb');
    expect(fetchMock.mock.lastCall![0]).toBe('/api/books/sb/backups');
    fetchMock.mockResolvedValueOnce(new Response('{"ok":true}'));
    await expect(api.restoreBookBackup('sb', 'f.json')).resolves.toEqual({});
    expect(fetchMock.mock.lastCall![0]).toBe('/api/books/sb/backups/restore');
  });

  it("a refused list carries the server's sentence, not the raw answer", async () => {
    const { api, fetchMock } = await loadApi(false);
    fetchMock.mockResolvedValueOnce(new Response('{"error":"The book is in use. Try again."}', { status: 503 }));
    await expect(api.listBookBackups('b', true, 'A/S/B')).rejects.toThrow(/^The book is in use\. Try again\.$/);
    /* The screens tell "no longer there" (404) from "in use" by it. */
    fetchMock.mockResolvedValueOnce(new Response('{"error":"book not found"}', { status: 404 }));
    await expect(api.listBookBackups('b', true, 'A/S/B')).rejects.toMatchObject({ status: 404 });
  });

  it('the mock library has one damaged book with two snapshots, healthy after a restore', async () => {
    const { api } = await loadApi(true);
    const rows = async () => (await api.getLibrary()).authors.flatMap((a) => a.series.flatMap((s) => s.books));
    const damaged = (await rows()).filter((b) => b.status === 'unreadable');
    expect(damaged).toHaveLength(1);
    const [book] = damaged;
    const snapshots = await api.listBookBackups(book.bookId, true, book.folder);
    expect(snapshots).toHaveLength(2);
    const { bookId } = await api.restoreBookBackup(book.bookId, snapshots[0].file, true, book.folder);
    const after = await rows();
    expect(after.filter((b) => b.status === 'unreadable')).toHaveLength(0);
    expect(after.find((b) => b.bookId === bookId)).toMatchObject({ title: book.title, idFromFolder: false });
    expect(await api.getBookState(bookId!)).toMatchObject({ state: { bookId, title: book.title } });
  });
});
