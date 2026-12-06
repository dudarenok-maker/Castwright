/* #1309: the LAN HTTPS server reads the :443 forwarder's PROXY v1 preamble, only
   on connections whose real peer is the forwarder's fixed source 127.0.0.2.
   Real sockets and a real TLS server, built the way index.ts builds it. */

import net, { type AddressInfo } from 'node:net';
import tls from 'node:tls';
import type { Server as HttpsServer } from 'node:https';
import { Duplex } from 'node:stream';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLoopbackRequest } from './loopback.js';
import { clientAddress, createLanHttpsServer } from './proxy-protocol.js';
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from './test-utils/test-tls-cert.js';

const FORWARDER_SOURCE = '127.0.0.2';
const DROP_PREFIX = '[proxy-protocol] dropped a forwarded connection:';
const REQUEST = 'GET /who HTTP/1.1\r\nHost: localhost\r\n\r\n';

let server: HttpsServer;
let port: number;
let calls: number;
let warn: ReturnType<typeof vi.spyOn>;
const clients: net.Socket[] = [];

beforeEach(async () => {
  calls = 0;
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const app = express();
  app.get('/who', (req, res) => {
    calls += 1;
    res.json({
      ip: req.ip,
      remote: req.socket.remoteAddress,
      client: clientAddress(req),
      loopback: isLoopbackRequest(req),
    });
  });
  server = createLanHttpsServer({ key: TEST_TLS_KEY_PEM, cert: TEST_TLS_CERT_PEM }, app, {
    preambleTimeoutMs: 200,
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const socket of clients.splice(0)) socket.destroy();
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  warn.mockRestore();
});

function connectRaw(forwarded: boolean): net.Socket {
  const raw = net.connect({
    host: '127.0.0.1',
    port,
    ...(forwarded ? { localAddress: FORWARDER_SOURCE } : {}),
  });
  raw.on('error', () => {});
  clients.push(raw);
  return raw;
}

/** A transport for tls.connect() that sends `preamble` in the same write as the
    ClientHello, so the server reads both in one chunk, as it can behind the real
    forwarder. Writing the preamble to the socket first does not guarantee that. */
function prefixed(raw: net.Socket, preamble: string): Duplex {
  let pending: Buffer | null = Buffer.from(preamble, 'latin1');
  const transport = new Duplex({
    read() {
      raw.resume();
    },
    write(chunk: Buffer, _encoding, callback) {
      raw.write(pending ? Buffer.concat([pending, chunk]) : chunk, callback);
      pending = null;
    },
    final(callback) {
      raw.end(() => callback());
    },
    destroy(error, callback) {
      raw.destroy();
      callback(error);
    },
  });
  raw.on('data', (chunk: Buffer) => {
    if (!transport.push(chunk)) raw.pause();
  });
  raw.on('end', () => transport.push(null));
  raw.on('close', () => transport.destroy());
  return transport;
}

function connectTls(opts: { forwarded: boolean; preamble?: string }): tls.TLSSocket {
  const raw = connectRaw(opts.forwarded);
  const socket = opts.preamble === undefined ? raw : prefixed(raw, opts.preamble);
  const secure = tls.connect({ socket, rejectUnauthorized: false });
  secure.on('error', () => {});
  return secure;
}

function preambleFor(source: string): string {
  return `PROXY TCP4 ${source} 127.0.0.1 51000 443\r\n`;
}

interface Who {
  ip: string;
  remote: string;
  client: string;
  loopback: boolean;
}

/** Sends one request and resolves with the status and JSON body of its response. */
function request(secure: tls.TLSSocket): Promise<{ status: number; body: Who }> {
  return new Promise((resolve, reject) => {
    let text = '';
    const onData = (chunk: Buffer) => {
      text += chunk.toString('utf8');
      const split = text.indexOf('\r\n\r\n');
      if (split === -1) return;
      const length = Number(/content-length: (\d+)/i.exec(text.slice(0, split))?.[1]);
      const body = text.slice(split + 4);
      if (Buffer.byteLength(body) < length) return;
      cleanup();
      resolve({ status: Number(text.split(' ')[1]), body: JSON.parse(body) as Who });
    };
    const onClose = () => {
      cleanup();
      reject(new Error('connection closed before a response'));
    };
    const cleanup = () => {
      secure.off('data', onData);
      secure.off('close', onClose);
      secure.off('error', onClose);
    };
    secure.on('data', onData);
    secure.on('close', onClose);
    secure.on('error', onClose);
    secure.write(REQUEST);
  });
}

function closed(socket: net.Socket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.closed) resolve();
    else socket.once('close', () => resolve());
  });
}

/** Resolves once a TLS attempt that must be refused has closed or errored. */
async function expectRefused(opts: { forwarded: boolean; preamble?: string }): Promise<void> {
  const secure = connectTls(opts);
  await expect(request(secure)).rejects.toThrow('connection closed before a response');
  expect(calls).toBe(0);
}

function expectOneDropWarning(): void {
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0]?.[0]).startsWith(DROP_PREFIX)).toBe(true);
}

describe('createLanHttpsServer PROXY preamble intake', () => {
  it('(a) keys a forwarded connection on the carried address, across keep-alive requests', async () => {
    const secure = connectTls({ forwarded: true, preamble: preambleFor('192.168.1.50') });
    const expected = {
      ip: FORWARDER_SOURCE,
      remote: FORWARDER_SOURCE,
      client: '192.168.1.50',
      loopback: false,
    };

    expect(await request(secure)).toEqual({ status: 200, body: expected });
    expect(await request(secure)).toEqual({ status: 200, body: expected });
    expect(calls).toBe(2);
  });

  it('(b) never loopback-trusts a forwarded connection whose carried address is loopback', async () => {
    const secure = connectTls({ forwarded: true, preamble: preambleFor('127.0.0.1') });

    const { body } = await request(secure);

    expect(body).toMatchObject({ client: '127.0.0.1', ip: FORWARDER_SOURCE, loopback: false });
  });

  it('(c) leaves a direct connection unchanged', async () => {
    const secure = connectTls({ forwarded: false });

    expect(await request(secure)).toEqual({
      status: 200,
      body: { ip: '127.0.0.1', remote: '127.0.0.1', client: '127.0.0.1', loopback: true },
    });
  });

  it('(d) closes a direct connection that forges a preamble, without parsing it', async () => {
    await expectRefused({ forwarded: false, preamble: 'PROXY TCP4 10.9.9.9 127.0.0.1 1 2\r\n' });

    expect(warn).not.toHaveBeenCalled();
  });

  it('(e) closes a forwarded connection with no preamble', async () => {
    await expectRefused({ forwarded: true });

    expectOneDropWarning();
  });

  it('(f) closes a forwarded connection with an oversized preamble', async () => {
    await expectRefused({ forwarded: true, preamble: `PROXY ${'A'.repeat(200)}` });

    expectOneDropWarning();
  });

  it.each(['PROXY UNKNOWN\r\n', 'PROXY TCP4 999.1.1.1 127.0.0.1 1 2\r\n'])(
    '(g) closes a forwarded connection with the malformed preamble %j',
    async (preamble) => {
      await expectRefused({ forwarded: true, preamble });

      expectOneDropWarning();
    },
  );

  it('(h) closes a forwarded connection whose preamble never finishes', async () => {
    const raw = connectRaw(true);
    raw.write('PROXY TCP4 ');
    raw.resume();

    const outcome = await Promise.race([
      closed(raw).then(() => 'closed'),
      new Promise<string>((resolve) => setTimeout(() => resolve('still open'), 2000).unref()),
    ]);

    expect(outcome).toBe('closed');
    expect(calls).toBe(0);
    expectOneDropWarning();
  });

  it('(i) survives a reset during the preamble and still answers a following request', async () => {
    const serverSide = new Promise<net.Socket>((resolve) => server.once('connection', resolve));
    const raw = connectRaw(true);
    raw.write('PROXY TCP4 ');
    const accepted = await serverSide;
    const serverClosed = closed(accepted);
    await new Promise((done) => setTimeout(done, 50));
    raw.resetAndDestroy();
    await serverClosed;

    const secure = connectTls({ forwarded: false });
    expect((await request(secure)).status).toBe(200);
  });
});
