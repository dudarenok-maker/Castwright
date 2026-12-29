/* PROXY protocol v1 header codec (HAProxy spec, "2.1. Human-readable header
   format") for the :443 forwarder (server/src/lan-port-forwarder.ts) and the
   LAN HTTPS server behind it. See #1309 and the owner decision of 2026-12-06
   there: the forwarder prepends the real client address to each upstream
   connection so the rate limiters can key on it.

   The parser never trusts anything: it only says whether the bytes are a
   well-formed header. Deciding WHICH connections may carry one is the
   caller's job.

   `PROXY UNKNOWN` is in the spec but our forwarder never sends it, so it is
   treated as malformed. */

import type { RequestListener } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { isIPv4, isIPv6, type Server as NetServer, type Socket } from 'node:net';
import { Duplex } from 'node:stream';
import { REQUEST_TIMEOUT_MS } from './app-http-server.js';
import type { Request } from './http.js';

/** Longest v1 line the spec allows, including the terminating CRLF. */
export const PROXY_V1_MAX_HEADER_BYTES = 107;

const PREAMBLE = Buffer.from('PROXY ', 'latin1');
const PORT_PATTERN = /^(0|[1-9][0-9]{0,4})$/;

export interface ProxyV1Endpoints {
  source: string;
  sourcePort: number;
  destination: string;
  destinationPort: number;
}

export type ProxyV1Parse =
  | { kind: 'incomplete' }
  | { kind: 'invalid'; reason: 'no-preamble' | 'oversized' | 'malformed' }
  | ({ kind: 'ok'; headerLength: number } & ProxyV1Endpoints);

function isPort(port: number | undefined): port is number {
  return port !== undefined && Number.isInteger(port) && port >= 0 && port <= 65535;
}

/** null when either address is missing, the two addresses are not the same family, or a port is not an integer in 0..65535. */
export function formatProxyV1Header(e: Partial<ProxyV1Endpoints>): string | null {
  const { source, sourcePort, destination, destinationPort } = e;
  if (source === undefined || destination === undefined) return null;
  if (!isPort(sourcePort) || !isPort(destinationPort)) return null;

  let family: 'TCP4' | 'TCP6';
  if (isIPv4(source) && isIPv4(destination)) family = 'TCP4';
  else if (isIPv6(source) && isIPv6(destination)) family = 'TCP6';
  else return null;

  return `PROXY ${family} ${source} ${destination} ${sourcePort} ${destinationPort}\r\n`;
}

function parsePort(text: string): number | null {
  if (!PORT_PATTERN.test(text)) return null;
  const port = Number(text);
  return isPort(port) ? port : null;
}

export function parseProxyV1Header(buf: Buffer): ProxyV1Parse {
  const prefixLength = Math.min(buf.length, PREAMBLE.length);
  if (!buf.subarray(0, prefixLength).equals(PREAMBLE.subarray(0, prefixLength))) {
    return { kind: 'invalid', reason: 'no-preamble' };
  }

  /* The first LF in the window is either the end of the CRLF terminator or a
     bare LF ahead of it. */
  const lineFeed = buf.subarray(0, PROXY_V1_MAX_HEADER_BYTES).indexOf('\n');
  if (lineFeed === -1) {
    return buf.length >= PROXY_V1_MAX_HEADER_BYTES
      ? { kind: 'invalid', reason: 'oversized' }
      : { kind: 'incomplete' };
  }

  const malformed: ProxyV1Parse = { kind: 'invalid', reason: 'malformed' };
  if (buf[lineFeed - 1] !== 0x0d) return malformed;

  const fields = buf.toString('latin1', 0, lineFeed - 1).split(' ');
  if (fields.length !== 6) return malformed;
  const [keyword, family, source, destination, sourcePortText, destinationPortText] = fields;
  if (keyword !== 'PROXY') return malformed;

  if (family === 'TCP4') {
    if (!isIPv4(source) || !isIPv4(destination)) return malformed;
  } else if (family === 'TCP6') {
    if (!isIPv6(source) || !isIPv6(destination)) return malformed;
  } else {
    return malformed;
  }

  const sourcePort = parsePort(sourcePortText);
  const destinationPort = parsePort(destinationPortText);
  if (sourcePort === null || destinationPort === null) return malformed;

  return {
    kind: 'ok',
    headerLength: lineFeed + 1,
    source,
    sourcePort,
    destination,
    destinationPort,
  };
}

/* Intake: the LAN HTTPS server's side of the preamble. */

/** The forwarder's fixed upstream source (lan-port-forwarder.ts), plain and IPv4-mapped. */
export const FORWARDER_SOURCE_ADDRESSES: ReadonlySet<string> = new Set([
  '127.0.0.2',
  '::ffff:127.0.0.2',
]);

export const PROXY_PREAMBLE_TIMEOUT_MS = 5_000;

const forwardedClients = new WeakMap<object, string>();

export function recordForwardedClient(socket: object, address: string): void {
  forwardedClients.set(socket, address);
}

export function forwardedClientAddress(socket: object | undefined): string | undefined {
  return socket === undefined ? undefined : forwardedClients.get(socket);
}

/** The rate-limit identity: the carried address for a forwarded connection, else req.ip, else the socket peer. Never use it for an auth or loopback decision. */
export function clientAddress(req: Request): string | undefined {
  return forwardedClientAddress(req.socket) ?? req.ip ?? req.socket?.remoteAddress;
}

/* Set only while handshake bytes are being pushed into one connection's bridge.
   The server emits 'secureConnection' synchronously inside that push, which is
   how the new TLS socket is matched to its preamble using public events only. */
let pushing: { carried: string; raw: Socket } | null = null;

/** Hands the bytes after the preamble to the TLS layer through a plain Duplex.
    Not socket.unshift(): TLS reads the native handle directly, never sees the
    unshifted bytes, and the handshake hangs. */
function bridgeToTls(
  raw: Socket,
  carried: string,
  leftover: Buffer,
  handToTls: (bridge: Duplex) => void,
): void {
  const bridge = new Duplex({
    read() {
      raw.resume();
    },
    write(chunk, encoding, callback) {
      raw.write(chunk, encoding, callback);
    },
    final(callback) {
      raw.end(() => callback());
    },
    destroy(error, callback) {
      raw.destroy();
      callback(error);
    },
  });
  const push = (chunk: Buffer): boolean => {
    pushing = { carried, raw };
    try {
      return bridge.push(chunk);
    } finally {
      pushing = null;
    }
  };

  raw.on('data', (chunk: Buffer) => {
    if (!push(chunk)) raw.pause();
  });
  raw.on('end', () => bridge.push(null));
  raw.on('error', () => bridge.destroy());
  raw.on('close', () => bridge.destroy());

  handToTls(bridge);
  if (leftover.length > 0) push(leftover);
}

/** Makes a TLS server require the forwarder's PROXY v1 preamble on connections
    whose real TCP peer is the forwarder, and only on those. Every other
    connection reaches the TLS layer untouched. Install right after
    construction, before listen(). */
export function installProxyProtocolIntake(
  server: NetServer,
  opts: { preambleTimeoutMs?: number; warn?: (...a: unknown[]) => void } = {},
): void {
  const { preambleTimeoutMs = PROXY_PREAMBLE_TIMEOUT_MS, warn = console.warn } = opts;

  const tlsListeners = server.listeners('connection') as Array<(socket: Duplex) => void>;
  if (tlsListeners.length === 0) {
    throw new Error('installProxyProtocolIntake: the server has no connection listener to wrap');
  }
  server.removeAllListeners('connection');
  const handToTls = (socket: Duplex) => {
    for (const listener of tlsListeners) listener.call(server, socket);
  };

  const readPreamble = (socket: Socket) => {
    let received: Buffer = Buffer.alloc(0);
    const drop = (reason: string) => {
      clearTimeout(timer);
      warn(`[proxy-protocol] dropped a forwarded connection: ${reason}`);
      socket.destroy();
    };
    const timer = setTimeout(() => drop('timed out'), preambleTimeoutMs);
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const parsed = parseProxyV1Header(received);
      if (parsed.kind === 'incomplete') return;
      if (parsed.kind === 'invalid') {
        drop(parsed.reason);
        return;
      }
      clearTimeout(timer);
      socket.off('data', onData);
      socket.pause();
      bridgeToTls(socket, parsed.source, received.subarray(parsed.headerLength), handToTls);
    };
    /* Without a listener, a reset during the preamble would crash the process. */
    socket.on('error', () => {});
    socket.once('close', () => clearTimeout(timer));
    socket.on('data', onData);
  };

  server.on('connection', (socket: Socket) => {
    if (!FORWARDER_SOURCE_ADDRESSES.has(socket.remoteAddress ?? '')) {
      handToTls(socket);
      return;
    }
    readPreamble(socket);
  });

  /* Prepended so it runs before the HTTP layer sees the socket. */
  server.prependListener('secureConnection', (tlsSocket: object) => {
    if (pushing === null) return;
    const { carried, raw } = pushing;
    recordForwardedClient(tlsSocket, carried);
    /* A TLS socket over a plain Duplex has no peer address, so req.ip would be
       undefined, and routes/design-progress-relay.ts treats an empty req.ip as
       loopback. Show the raw socket's real peer instead. */
    Object.defineProperties(tlsSocket, {
      remoteAddress: { value: raw.remoteAddress },
      remotePort: { value: raw.remotePort },
      remoteFamily: { value: raw.remoteFamily },
    });
  });
}

/** What index.ts calls: https.createServer + installProxyProtocolIntake, so tests build the exact server production uses. */
export function createLanHttpsServer(
  tls: { key: Buffer | string; cert: Buffer | string },
  app: RequestListener,
  opts: { preambleTimeoutMs?: number } = {},
): HttpsServer {
  const server = createHttpsServer(
    { key: tls.key, cert: tls.cert, requestTimeout: REQUEST_TIMEOUT_MS },
    app,
  );
  installProxyProtocolIntake(server, opts);
  return server;
}
