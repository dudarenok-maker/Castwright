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

import { isIPv4, isIPv6 } from 'node:net';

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
