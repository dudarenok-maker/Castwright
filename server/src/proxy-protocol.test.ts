import { describe, it, expect } from 'vitest';
import {
  PROXY_V1_MAX_HEADER_BYTES,
  formatProxyV1Header,
  parseProxyV1Header,
  type ProxyV1Endpoints,
} from './proxy-protocol.js';

const v4: ProxyV1Endpoints = {
  source: '192.168.1.50',
  sourcePort: 51000,
  destination: '192.168.1.10',
  destinationPort: 443,
};

const v6: ProxyV1Endpoints = {
  source: 'fd00::50',
  sourcePort: 65535,
  destination: 'fd00::10',
  destinationPort: 0,
};

const parse = (text: string) => parseProxyV1Header(Buffer.from(text, 'latin1'));

describe('formatProxyV1Header', () => {
  it.each([
    ['TCP4', v4],
    ['TCP6', v6],
  ])('round trips a %s header through the parser', (family, endpoints) => {
    const header = formatProxyV1Header(endpoints)!;
    expect(header.startsWith(`PROXY ${family} `)).toBe(true);
    expect(parse(header)).toEqual({ kind: 'ok', headerLength: header.length, ...endpoints });
  });

  it('writes the exact wire line', () => {
    expect(formatProxyV1Header(v4)).toBe('PROXY TCP4 192.168.1.50 192.168.1.10 51000 443\r\n');
  });

  it.each([
    ['an undefined source', { source: undefined }],
    ['an undefined destination', { destination: undefined }],
    ['an undefined source port', { sourcePort: undefined }],
    ['an undefined destination port', { destinationPort: undefined }],
    ['mixed families', { source: '192.168.1.5', destination: '::1' }],
    ['a non-address source', { source: 'castwright.local' }],
    ['source port -1', { sourcePort: -1 }],
    ['source port 65536', { sourcePort: 65536 }],
    ['source port 1.5', { sourcePort: 1.5 }],
    ['destination port 65536', { destinationPort: 65536 }],
  ])('returns null for %s', (_label, override) => {
    expect(formatProxyV1Header({ ...v4, ...override })).toBeNull();
  });
});

describe('parseProxyV1Header', () => {
  it('parses a header and leaves the following bytes out of headerLength', () => {
    expect(parse('PROXY TCP4 192.168.1.50 192.168.1.10 51000 443\r\n\x16\x03\x01rest\r\n')).toEqual(
      {
        kind: 'ok',
        headerLength: 48,
        ...v4,
      },
    );
  });

  it.each([
    ['PR', 'PR'],
    ['a partial line', 'PROXY TCP4 192.168.1.50'],
    ['a 106-byte prefix-valid buffer with no CRLF', `PROXY ${'A'.repeat(100)}`],
  ])('reports incomplete for %s', (_label, text) => {
    expect(parse(text)).toEqual({ kind: 'incomplete' });
  });

  it.each([
    ['a TLS record', '\x16\x03\x01'],
    ['the first byte of a TLS record', '\x16'],
    ['a plain HTTP request', 'GET / HTTP/1.1\r\n'],
    ['PROXZ', 'PROXZ'],
  ])('reports no-preamble for %s', (_label, text) => {
    expect(parse(text)).toEqual({ kind: 'invalid', reason: 'no-preamble' });
  });

  it.each([
    ['107 bytes with no CRLF', `PROXY ${'A'.repeat(101)}`],
    ['500 bytes with no CRLF', `PROXY ${'A'.repeat(494)}`],
    ['a CRLF that ends past byte 107', `PROXY ${'A'.repeat(100)}\r\n`],
  ])('reports oversized for %s', (_label, text) => {
    expect(text.length).toBeGreaterThanOrEqual(PROXY_V1_MAX_HEADER_BYTES);
    expect(parse(text)).toEqual({ kind: 'invalid', reason: 'oversized' });
  });

  it.each([
    ['UNKNOWN', 'PROXY UNKNOWN\r\n'],
    ['an out-of-range IPv4 address', 'PROXY TCP4 999.1.1.1 1.1.1.1 1 2\r\n'],
    ['IPv6 addresses under TCP4', 'PROXY TCP4 ::1 ::1 1 2\r\n'],
    ['IPv4 addresses under TCP6', 'PROXY TCP6 1.2.3.4 1.2.3.4 1 2\r\n'],
    ['a bad destination address', 'PROXY TCP4 1.1.1.1 nope 1 2\r\n'],
    ['an unknown protocol token', 'PROXY UDP4 1.1.1.1 1.1.1.1 1 2\r\n'],
    ['port 65536', 'PROXY TCP4 1.1.1.1 1.1.1.1 65536 2\r\n'],
    ['port 01', 'PROXY TCP4 1.1.1.1 1.1.1.1 01 2\r\n'],
    ['port -1', 'PROXY TCP4 1.1.1.1 1.1.1.1 -1 2\r\n'],
    ['port x', 'PROXY TCP4 1.1.1.1 1.1.1.1 x 2\r\n'],
    ['a bad destination port', 'PROXY TCP4 1.1.1.1 1.1.1.1 1 65536\r\n'],
    ['a double space', 'PROXY TCP4  1.1.1.1 1.1.1.1 1 2\r\n'],
    ['a trailing space before CRLF', 'PROXY TCP4 1.1.1.1 1.1.1.1 1 2 \r\n'],
    ['a bare LF terminator', 'PROXY TCP4 1.1.1.1 1.1.1.1 1 2\n'],
    ['a bare LF ahead of a CRLF', 'PROXY TCP4 1.1.1.1 1.1.1.1 1 2\nx\r\n'],
    ['five fields', 'PROXY TCP4 1.1.1.1 1.1.1.1 1\r\n'],
    ['seven fields', 'PROXY TCP4 1.1.1.1 1.1.1.1 1 2 3\r\n'],
  ])('reports malformed for %s', (_label, text) => {
    expect(parse(text)).toEqual({ kind: 'invalid', reason: 'malformed' });
  });
});
