/* #6396 — a refused portable export or import shows the server's sentence,
   never the raw answer. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { api } from './api';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function refuse(status: number, body: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status })),
  );
  vi.spyOn(console, 'error').mockImplementation(() => {});
}

const calls = [
  {
    name: 'export',
    run: () => api.exportPortable('b1'),
    fallback: "The server couldn't export this book (500).",
  },
  {
    name: 'import',
    run: () => api.importPortable(new File(['zip'], 'a.portable.zip')),
    fallback: "The server couldn't import this backup (500).",
  },
];

describe.each(calls)('a refused portable $name', ({ run, fallback }) => {
  const refusal = () =>
    run().then(
      () => {
        throw new Error('not refused');
      },
      (e: unknown) => (e as Error).message,
    );

  it('shows the sentence from `message`', async () => {
    refuse(409, JSON.stringify({ error: 'bundle_conflict', message: 'That title is taken.' }));
    expect(await refusal()).toBe('That title is taken.');
  });

  it('shows the sentence from `error` when there is no `message`', async () => {
    refuse(409, JSON.stringify({ error: 'This book is busy.', code: 'book_busy' }));
    expect(await refusal()).toBe('This book is busy.');
  });

  it.each(['<html>Bad gateway</html>', '', 'null', '{"code":"x"}'])(
    'shows a plain fallback for the answer %j',
    async (body) => {
      refuse(500, body);
      expect(await refusal()).toBe(fallback);
    },
  );
});

it.each([
  [{ 'X-Backup-Missing-Cast': 'older-copy-kept' }, 'older-copy-kept'],
  [{ 'X-Backup-Missing-Cast': 'no-older-copy' }, 'no-older-copy'],
  [{}, undefined],
])('reads the missing-cast flag of an export answered with %j (#6714)', async (headers, flag) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('zip', { headers: headers as Record<string, string> })),
  );
  expect((await api.exportPortable('b1')).missingCast).toBe(flag);
});
