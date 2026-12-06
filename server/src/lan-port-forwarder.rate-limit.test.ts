/* #1309 acceptance end to end: through the real :443-style forwarder, one
   device's failed pairing attempts must not lock out another device. */

import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { request, type Server as HttpsServer } from 'node:https';
import type { Server as NetServer } from 'node:net';
import { startPortForwarder, type PortForwarderHandle } from './lan-port-forwarder.js';
import { createLanHttpsServer } from './proxy-protocol.js';
import { pairRedeemRouter, redeemLimiter } from './routes/pairing.js';
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from './test-utils/test-tls-cert.js';

const DEVICE_A = '127.0.0.3';
const DEVICE_B = '127.0.0.4';

let server: HttpsServer | undefined;
let handle: PortForwarderHandle | undefined;

afterEach(async () => {
  redeemLimiter.resetKey(ipKeyGenerator(DEVICE_A));
  redeemLimiter.resetKey(ipKeyGenerator(DEVICE_B));
  await handle?.close();
  handle = undefined;
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

function listeningPort(s: NetServer): Promise<number> {
  return new Promise((resolve) => {
    s.once('listening', () => {
      const addr = s.address();
      if (addr === null || typeof addr === 'string') throw new Error('expected AddressInfo');
      resolve(addr.port);
    });
  });
}

function redeemFrom(port: number, localAddress: string): Promise<number | undefined> {
  const body = JSON.stringify({ code: 'WRONGWRONGWRONG1' });
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        localAddress,
        method: 'POST',
        path: '/api/pair/redeem-browser',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        rejectUnauthorized: false,
        agent: false,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('port forwarder -> pairing redeem rate limit', () => {
  it("one device's failed attempts do not lock out another device", async () => {
    const app = express();
    app.use('/api/pair', pairRedeemRouter);
    server = createLanHttpsServer({ key: TEST_TLS_KEY_PEM, cert: TEST_TLS_CERT_PEM }, app);
    server.listen(0, '127.0.0.1');
    const httpsPort = await listeningPort(server);

    handle = startPortForwarder(httpsPort, { listenPort: 0 });
    const forwarderPort = await listeningPort(handle.server);

    for (let i = 0; i < 5; i++) {
      expect(await redeemFrom(forwarderPort, DEVICE_A)).not.toBe(429);
    }
    expect(await redeemFrom(forwarderPort, DEVICE_A)).toBe(429);
    expect(await redeemFrom(forwarderPort, DEVICE_B)).not.toBe(429);
  });
});
