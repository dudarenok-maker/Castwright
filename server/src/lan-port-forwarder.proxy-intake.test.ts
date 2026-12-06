/* #1309 end to end: a real :443-style forwarder in front of a real LAN HTTPS
   server. Each client's own address must reach the app as its rate-limit
   identity, while req.ip stays the forwarder's 127.0.0.2. */

import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import { request, type Server as HttpsServer } from 'node:https';
import type { Server as NetServer } from 'node:net';
import { startPortForwarder, type PortForwarderHandle } from './lan-port-forwarder.js';
import { clientAddress, createLanHttpsServer } from './proxy-protocol.js';
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from './test-utils/test-tls-cert.js';

let server: HttpsServer | undefined;
let handle: PortForwarderHandle | undefined;

afterEach(async () => {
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

function getFrom(port: number, localAddress: string): Promise<{ status?: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, localAddress, rejectUnauthorized: false, agent: false },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('port forwarder -> LAN HTTPS server PROXY preamble', () => {
  it('gives each forwarded client its own rate-limit address while req.ip stays 127.0.0.2', async () => {
    const app = express();
    app.get('/', (req, res) => {
      res.json({ ip: req.ip, client: clientAddress(req) });
    });
    server = createLanHttpsServer({ key: TEST_TLS_KEY_PEM, cert: TEST_TLS_CERT_PEM }, app);
    server.listen(0, '127.0.0.1');
    const httpsPort = await listeningPort(server);

    handle = startPortForwarder(httpsPort, { listenPort: 0 });
    const forwarderPort = await listeningPort(handle.server);

    for (const localAddress of ['127.0.0.3', '127.0.0.4']) {
      const answer = await getFrom(forwarderPort, localAddress);
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({ ip: '127.0.0.2', client: localAddress });
    }
  });
});
