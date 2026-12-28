/* #6462 (plan 316 §6) — Node ends a request still arriving after 5 minutes; a
   large backup over Wi-Fi takes longer. Both servers the app starts allow an
   hour. */

import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { createAppHttpServer } from './app-http-server.js';
import { createLanHttpsServer } from './proxy-protocol.js';
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from './test-utils/test-tls-cert.js';

const ONE_HOUR_MS = 60 * 60 * 1000;

async function listeningTimeout(server: Server): Promise<number> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    return server.requestTimeout;
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}

describe('request timeout of the app servers (#6462)', () => {
  it('is one hour on the HTTP server', async () => {
    expect(await listeningTimeout(createAppHttpServer(() => {}))).toBe(ONE_HOUR_MS);
  });

  it('is one hour on the LAN HTTPS server', async () => {
    const tls = { key: TEST_TLS_KEY_PEM, cert: TEST_TLS_CERT_PEM };
    expect(await listeningTimeout(createLanHttpsServer(tls, () => {}))).toBe(ONE_HOUR_MS);
  });

  it('index.ts builds its HTTP server through the same helper', () => {
    const index = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    expect(index).toContain('createAppHttpServer(app)');
    expect(index).not.toMatch(/createHttpServer\(/);
  });
});
