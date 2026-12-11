import type { Request, Response } from '../http.js';

/* A listener who pauses, seeks or closes the player (or a browser that
   cancels a download) drops the socket mid-stream. Express 5's `sendfile`
   (lib/response.js `onaborted`) reports that to the `res.sendFile` callback
   as `new Error('Request aborted')` with `code = 'ECONNABORTED'` and no
   `.status`, which the route callbacks used to log as a `{ status: 500 }`
   error. It is a normal end of the stream, not a server failure.

   Real send failures carry a `.status` (dotfile-deny, ENOENT, ...) or are some
   other Error on a still-open response; those are NOT aborts. `req.destroyed`
   is deliberately not consulted: Node marks a fully-read GET request destroyed
   on a healthy connection, so it would misclassify real errors. */
export function isClientAbort(err: unknown, req: Request, res: Response): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown; status?: unknown };
  if (e.code === 'ECONNABORTED' || e.message === 'Request aborted') return true;
  if (typeof e.status === 'number') return false;
  return (req as { aborted?: boolean }).aborted === true || res.destroyed;
}
