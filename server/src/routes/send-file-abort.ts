import type { Request, Response } from '../http.js';
import { requestFailureMessageFs } from '../workspace/file-lock.js';

/* A listener who pauses, seeks or closes the player (or a browser that
   cancels a download) drops the socket mid-stream. Express 5's `sendfile`
   (lib/response.js `onaborted`) reports that to the `res.sendFile` callback
   as `new Error('Request aborted')` with `code = 'ECONNABORTED'` and no
   `.status`, which the route callbacks used to log as a `{ status: 500 }`
   error. It is a normal end of the stream, not a server failure.

   Real send failures carry a `.status` (dotfile-deny, ENOENT, ...) or are some
   other Error on a still-open socket; those are NOT aborts. Express maps only
   ECONNRESET to the `Request aborted` error above: any other socket error
   (EPIPE, ETIMEDOUT on POSIX) reaches the callback status-less and BEFORE the
   socket's `close` has set `req.aborted` / `res.destroyed`, so the fallback
   keys on `req.socket.destroyed`, which is already true then. `req.destroyed`
   is deliberately not consulted: Node marks a fully-read GET request destroyed
   on a healthy connection, so it would misclassify real errors. */
export function isClientAbort(err: unknown, req: Request, res: Response): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown; status?: unknown };
  if (typeof e.status === 'number') return false;
  if (e.code === 'ECONNABORTED' || e.message === 'Request aborted') return true;
  return (
    (req as { aborted?: boolean }).aborted === true ||
    res.destroyed ||
    req.socket?.destroyed === true
  );
}

/* `send` sets the file's headers before it opens the file, so a failed open
   reaches the callback with them still on the response: ending it then promises
   a Content-Length that never comes, and the client waits (#6918). Call before
   answering. A 416 keeps Content-Range, which tells the player the file's size. */
export function clearFileHeaders(res: Response, status: number): void {
  for (const name of [
    'Accept-Ranges',
    'Cache-Control',
    'Content-Disposition',
    'Content-Length',
    'Content-Type',
    'ETag',
    'Last-Modified',
  ])
    res.removeHeader(name);
  if (status !== 416) res.removeHeader('Content-Range');
}

/* The answer to a send that failed and was not a client abort. Once headers are
   out, only closing the connection tells the client that the rest of the file is
   not coming. Before that, the error's own status is kept (404 for a file that
   was deleted, 416 for a bad Range). The body is under `key`, the field the
   route's other errors use. */
export function answerSendFailure(
  err: unknown,
  res: Response,
  key: 'error' | 'message',
  notFound: string,
  failed: string,
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const status = (err as { status?: number }).status ?? 500;
  clearFileHeaders(res, status);
  res
    .status(status)
    .json({ [key]: status === 404 ? notFound : requestFailureMessageFs(err, failed) });
}
