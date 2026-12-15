import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';

/* #5968 — mock mode has no server, so a cover uploaded through mockUploadCover
   needs somewhere to live that a same-origin /api/books/:id/cover path can
   resolve to (safeImageSrc rejects blob: URLs). Every mock mode (`dev:mock`,
   `--mode e2e`, `--mode marketing`) runs under the Vite dev server, so this
   dev middleware holds the bytes in memory: mockUploadCover PUTs the file to
   /__mock/cover/:id, and GET /api/books/:id/cover serves it back. A GET for a
   book with no mock upload falls through (to the proxied real server under
   `dev:mock`, to a 404 otherwise). */

const MAX_BYTES = 12 * 1024 * 1024;
const PUT_RE = /^\/__mock\/cover\/([^/?#]+)$/;
const GET_RE = /^\/api\/books\/([^/?#]+)\/cover$/;

export function createMockCoverMiddleware() {
  const store = new Map<string, { type: string; body: Buffer }>();
  return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const path = (req.url ?? '').split('?')[0];
    const put = req.method === 'PUT' ? PUT_RE.exec(path) : null;
    if (put) {
      const id = decodeURIComponent(put[1]);
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size <= MAX_BYTES) chunks.push(c);
      });
      req.on('end', () => {
        if (size > MAX_BYTES) {
          res.statusCode = 413;
          res.end();
          return;
        }
        store.set(id, {
          type: String(req.headers['content-type'] ?? 'application/octet-stream'),
          body: Buffer.concat(chunks),
        });
        res.statusCode = 204;
        res.end();
      });
      return;
    }
    const get = req.method === 'GET' ? GET_RE.exec(path) : null;
    const hit = get ? store.get(decodeURIComponent(get[1])) : undefined;
    if (!hit) return next();
    res.setHeader('Content-Type', hit.type);
    res.setHeader('Cache-Control', 'no-store');
    res.end(hit.body);
  };
}

export function mockCoverPlugin(): Plugin {
  return {
    name: 'castwright-mock-cover',
    configureServer(server) {
      server.middlewares.use(createMockCoverMiddleware());
    },
  };
}
