import { describe, it, expect, beforeEach } from 'vitest';
import {
  createPairingSession,
  redeemPairingSession,
  _resetPairingSessionsForTests,
} from './pairing-sessions.js';

describe('pairing-sessions', () => {
  beforeEach(() => _resetPairingSessionsForTests());

  it('creates a session with an 8-char code and future expiry', () => {
    const now = 1_000_000;
    const s = createPairingSession('companion', undefined, now);
    expect(s.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(s.expiresAt).toBeGreaterThan(now);
  });

  it('redeems a valid code exactly once', () => {
    const now = 1_000_000;
    const { code } = createPairingSession('companion', undefined, now);
    expect(redeemPairingSession(code, 'companion', now + 1)).toEqual({ ok: true, selfBind: false });
    expect(redeemPairingSession(code, 'companion', now + 2)).toEqual({ ok: false, reason: 'consumed' });
  });

  it('rejects an unknown code', () => {
    expect(redeemPairingSession('ZZZZZZZZ', 'companion', 1)).toEqual({ ok: false, reason: 'unknown' });
  });

  it('rejects an expired code', () => {
    const now = 1_000_000;
    const { code, expiresAt } = createPairingSession('companion', undefined, now);
    expect(redeemPairingSession(code, 'companion', expiresAt + 1)).toEqual({ ok: false, reason: 'expired' });
  });

  it('stashes a label and returns it on redeem', () => {
    const { code } = createPairingSession('companion', 'Mike phone');
    expect(redeemPairingSession(code, 'companion')).toEqual({ ok: true, label: 'Mike phone', selfBind: false });
  });

  it('mints a 16-char (80-bit) code at bytes=10', () => {
    const { code } = createPairingSession('browser', 'x', undefined, 10);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{16}$/);
  });

  it('keeps the 8-char companion code at the default bytes', () => {
    const { code } = createPairingSession('companion');
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
  });

  it('is single-use: a second redeem of the same code is consumed', () => {
    const { code } = createPairingSession('companion', 'x');
    expect(redeemPairingSession(code, 'companion')).toEqual({ ok: true, label: 'x', selfBind: false });
    expect(redeemPairingSession(code, 'companion')).toEqual({ ok: false, reason: 'consumed' });
  });

  it('reports unknown for a code never minted', () => {
    expect(redeemPairingSession('NEVERMINTED12345', 'companion')).toEqual({ ok: false, reason: 'unknown' });
  });

  // #2257 — the 4th positional selfBind param travels through to redeem.
  it('carries the selfBind marker from createPairingSession through to redeem', () => {
    const { code } = createPairingSession('browser', 'This computer', undefined, 10, true);
    expect(redeemPairingSession(code, 'browser')).toEqual({ ok: true, label: 'This computer', selfBind: true });
  });

  it('defaults selfBind to false when omitted', () => {
    const { code } = createPairingSession('browser', 'x', undefined, 10);
    expect(redeemPairingSession(code, 'browser')).toEqual({ ok: true, label: 'x', selfBind: false });
  });

  // #4824 — a session is pinned to the redeem endpoint of its kind. A mismatch
  // answers like an unknown code and must leave the session redeemable.
  it('refuses a companion session redeemed as browser, without consuming it', () => {
    const { code } = createPairingSession('companion', 'x');
    expect(redeemPairingSession(code, 'browser')).toEqual({ ok: false, reason: 'unknown' });
    expect(redeemPairingSession(code, 'companion')).toEqual({ ok: true, label: 'x', selfBind: false });
  });

  it('refuses a browser session redeemed as companion, without consuming it', () => {
    const { code } = createPairingSession('browser', 'x', undefined, 10);
    expect(redeemPairingSession(code, 'companion')).toEqual({ ok: false, reason: 'unknown' });
    expect(redeemPairingSession(code, 'browser')).toEqual({ ok: true, label: 'x', selfBind: false });
  });

  it.each([
    ['companion', 'browser'],
    ['browser', 'companion'],
  ] as const)(
    'answers unknown, not expired, for an expired %s session redeemed as %s, and keeps it',
    (kind, other) => {
      const now = 1_000_000;
      const { code, expiresAt } = createPairingSession(kind, undefined, now);
      expect(redeemPairingSession(code, other, expiresAt + 1)).toEqual({ ok: false, reason: 'unknown' });
      expect(redeemPairingSession(code, kind, expiresAt + 1)).toEqual({ ok: false, reason: 'expired' });
    },
  );

  it('answers unknown, not consumed, for an already-used session redeemed as the other kind', () => {
    const { code } = createPairingSession('companion');
    expect(redeemPairingSession(code, 'companion').ok).toBe(true);
    expect(redeemPairingSession(code, 'browser')).toEqual({ ok: false, reason: 'unknown' });
  });
});
