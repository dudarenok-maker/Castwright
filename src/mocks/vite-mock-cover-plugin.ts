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

/* A malformed percent-escape is never one of ours (mockUploadCover always
   encodeURIComponent()s the id), so both verbs fall through on it rather than
   throwing out of the middleware. */
function decodeId(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function createMockCoverMiddleware() {
  const store = new Map<string, { type: string; body: Buffer }>();
  return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const path = (req.url ?? '').split('?')[0];
    const put = req.method === 'PUT' ? PUT_RE.exec(path) : null;
    if (put) {
      const id = decodeId(put[1]);
      if (id === null) return next();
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
    const getId = get ? decodeId(get[1]) : null;
    const hit = getId === null ? undefined : store.get(getId);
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
