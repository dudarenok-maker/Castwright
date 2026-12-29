/* The HTTP server index.ts starts, and the request time both app servers use
   (the HTTPS one is createLanHttpsServer in proxy-protocol.ts). */

import { createServer, type RequestListener, type Server } from 'node:http';

/** #6462: Node ends a request that is still arriving after 5 minutes by default,
    which a large backup uploaded over Wi-Fi reaches. */
export const REQUEST_TIMEOUT_MS = 60 * 60 * 1000;

export function createAppHttpServer(app: RequestListener): Server {
  return createServer({ requestTimeout: REQUEST_TIMEOUT_MS }, app);
}
