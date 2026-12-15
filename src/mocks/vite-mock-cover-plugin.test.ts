// @vitest-environment node
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createMockCoverMiddleware } from './vite-mock-cover-plugin';

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

async function start(): Promise<string> {
  const mw = createMockCoverMiddleware();
  server = createServer((req, res) =>
    mw(req, res, () => {
      res.statusCode = 404;
      res.end('fell-through');
    }),
  );
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

describe('mock cover middleware (#5968)', () => {
  it('serves back the bytes PUT for a book at /api/books/:id/cover', async () => {
    const base = await start();
    const put = await fetch(`${base}/__mock/cover/bk_1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(put.status).toBe(204);
    const got = await fetch(`${base}/api/books/bk_1/cover?t=123`);
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('image/png');
    expect(Array.from(new Uint8Array(await got.arrayBuffer()))).toEqual([1, 2, 3, 4]);
  });

  it('falls through on a malformed percent-escape in a GET path instead of throwing', async () => {
    const base = await start();
    const got = await fetch(`${base}/api/books/%E0%A4%A/cover`);
    expect(got.status).toBe(404);
    expect(await got.text()).toBe('fell-through');
  });

  it('falls through on a malformed percent-escape in a PUT path instead of throwing', async () => {
    const base = await start();
    const put = await fetch(`${base}/__mock/cover/%E0%A4%A`, { method: 'PUT', body: 'x' });
    expect(put.status).toBe(404);
    expect(await put.text()).toBe('fell-through');
  });

  it('falls through for a book with no mock upload', async () => {
    const base = await start();
    const got = await fetch(`${base}/api/books/other/cover`);
    expect(got.status).toBe(404);
    expect(await got.text()).toBe('fell-through');
  });
});
