import { describe, it, expect } from 'vitest';
import { describeCertlessHttpBind, selectBindHost } from './bind-host.js';

describe('selectBindHost (srv-19)', () => {
  it('binds loopback (127.0.0.1) by default in plain-HTTP mode', () => {
    expect(selectBindHost(false, {})).toBe('127.0.0.1');
  });

  it('binds all interfaces (0.0.0.0) in LAN HTTPS mode', () => {
    expect(selectBindHost(true, {})).toBe('0.0.0.0');
  });

  it('LAN HTTPS mode ignores BIND_HOST/HOST (always all interfaces)', () => {
    expect(selectBindHost(true, { BIND_HOST: '127.0.0.1', HOST: '127.0.0.1' })).toBe('0.0.0.0');
  });

  it('honours BIND_HOST override in plain-HTTP mode', () => {
    expect(selectBindHost(false, { BIND_HOST: '0.0.0.0' })).toBe('0.0.0.0');
  });

  it('honours HOST override in plain-HTTP mode', () => {
    expect(selectBindHost(false, { HOST: '192.168.1.50' })).toBe('192.168.1.50');
  });

  it('BIND_HOST takes precedence over HOST', () => {
    expect(selectBindHost(false, { BIND_HOST: '0.0.0.0', HOST: '10.0.0.1' })).toBe('0.0.0.0');
  });
});

describe('describeCertlessHttpBind (#433)', () => {
  const unreachable = " Phones/tablets can't reach this until certs exist.";

  it.each(['127.0.0.1', '127.0.0.2', '::1', 'localhost'])('calls %s loopback', (host) => {
    expect(describeCertlessHttpBind(host, 8080)).toBe(`on loopback :8080 instead.${unreachable}`);
  });

  it.each([
    ['0.0.0.0', 'on 0.0.0.0:8080 instead.'],
    ['192.168.1.50', 'on 192.168.1.50:8080 instead.'],
    ['::', 'on [::]:8080 instead.'],
    ['', 'on all interfaces :8080 instead.'],
  ])('names the wider bind %j and does not claim phones are shut out', (host, expected) => {
    expect(describeCertlessHttpBind(host, 8080)).toBe(expected);
  });
});
