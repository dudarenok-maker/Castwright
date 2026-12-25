import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { ipKeyGenerator } from 'express-rate-limit';
import { CONTAINER_LAN_OFF_HINT } from '../container-lan-hint.js';
import request from 'supertest';

// supertest's loopback socket surfaces as the IPv4-mapped IPv6 address; the
// redeemLimiter normalises that through ipKeyGenerator, so reset the SAME
// normalised key (→ '127.0.0.1') or the per-IP bucket bleeds across cases.
const LOOPBACK_KEY = ipKeyGenerator('::ffff:127.0.0.1');

// A real self-signed cert (parses via node X509Certificate). Its SHA-256's
// first 10 bytes Crockford-base32-encode to fpTag "5CEE77RAKV3EN9JX".
const TEST_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIDFTCCAf2gAwIBAgIUIbK4LygapM3JSNcloQ29h8z5Ms8wDQYJKoZIhvcNAQEL
BQAwGjEYMBYGA1UEAwwPY2FzdHdyaWdodC10ZXN0MB4XDTI2MDYwOTIzNTQxN1oX
DTI2MDYxMTIzNTQxN1owGjEYMBYGA1UEAwwPY2FzdHdyaWdodC10ZXN0MIIBIjAN
BgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAzIoO0K/L5PyJR8uRFWD3dsa5ZS6R
MM6BHuY4xS2wNYY9fuOdtWrtJp/8knyCtIhiC4+2+zDr2t6zDjqiSQpM9anMJr3E
NuDf82ktDh4Skp8VgYX4tBgQs0VWQiajNVamzWlPRzzUqNzxcF7nDT+IkEOpS8Cp
xQqOsekThL5NF+IpGvnGdFN5c60sM7z4qGW6w2Mv5XmGLJwINh3e7YWT/3YKsIO5
9rvWAwJwSohDPp2Qm1AQxmiiTE10VkH8v9uO+yJdH3c/bwhG2iRqRNtwf18oMsWu
KImB6gkpOtfuR5+ywq1dM29KkbdJncwIrDLvBE2NBo7ewUrrndeJLBaI1wIDAQAB
o1MwUTAdBgNVHQ4EFgQUPla1YM1+g1R0FJ/DVZGyTAjR46cwHwYDVR0jBBgwFoAU
Pla1YM1+g1R0FJ/DVZGyTAjR46cwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0B
AQsFAAOCAQEAeTjntz2jONNLfye5xRrwopx9dzWanMMhWYaOLxiH7ZmwoJoWyHKS
QYwuSJjkBXvZvjxjVFHbTLujh6+b7foab1N5cCdyXai4PkF11G4cWFQ+x+T0c+vi
gU7diabXdmGyVCUhCYkFGYyJe9lplB7Cgn7rUEE2QobzZfvMvR8UtOzPT5e1HYFm
F9h2gi5FCdQ5/HtykuO5+p58OP6mDHIzyGX36GdI7DuIh/CPq7IHicBW3r7xgACQ
YnfkDgmHygMhGW3R2KBwRjyVnnbUz4Flys3JKquOG+QXQeAnTWrbJymzHa/USSjs
mXs+glZrizT6pLoIQQucbslLc15G85a7tw==
-----END CERTIFICATE-----`;

vi.mock('../lan-auth.js', () => ({
  isLoopbackRequest: vi.fn(() => true),
  mayStartPairingSession: vi.fn(() => true),
  isLanTokenEnforced: vi.fn(() => true),
  isPrivateNetworkRequest: vi.fn(() => true),
  // requireLanToken must be present so app.ts can mount it; the body-size tests
  // use pairRedeemRouter (pre-guard), so the guard never fires for them.
  requireLanToken: vi.fn((_req: unknown, _res: unknown, next: () => void) => next()),
  getLanAuthToken: vi.fn(() => undefined),
  extractToken: vi.fn(() => undefined),
  readCwLanCookie: vi.fn(() => undefined),
  // #2278 review Finding 1/7 — pairing.ts's 403 branch calls this; without a
  // mock here it would be undefined and throw (masking the 403 as a 500).
  // #2278 review round 3, Finding 4 — a NON-default port (9443, not 8443):
  // the earlier 8443 return coupled this test to a hand-copied string that
  // proves the route emits the mock's return value, but nothing about the
  // port actually being dynamic (lan-auth.test.ts covers that directly).
  pairingOriginHint: vi.fn(
    () =>
      'Start pairing from https://localhost:9443 or https://castwright.local on the computer running Castwright.',
  ),
}));
vi.mock('./export-lan.js', async (orig) => {
  const real = await orig<typeof import('./export-lan.js')>();
  return {
    ...real,
    enumerateLanUrls: () => ({ urls: ['https://192.168.1.5:8443'], port: 8443, protocol: 'https' as const }),
  };
});
// The /session route gates on the ACTUAL bound runtime, not the requested flag.
// A vi.fn so a test can flip httpsActive to exercise the not-lan-https 409 branch.
vi.mock('../lan-runtime.js', () => ({
  getLanRuntime: vi.fn(() => ({ httpsActive: true, port: 8443 })),
  setLanRuntime: () => {},
}));
vi.mock('./cert-root.js', () => ({ resolveRootCaPath: () => ({ path: 'FAKE', source: 'default' as const }) }));
vi.mock('../config/resolver.js', () => ({ configValue: (_key: string) => 365 }));
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>();
  return { ...real, readFileSync: (p: unknown, ...rest: unknown[]) =>
    p === 'FAKE' ? Buffer.from(TEST_CERT_PEM) : (real.readFileSync as any)(p, ...rest) };
});
vi.mock('../workspace/device-tokens.js', () => {
  // Matches the real class's no-arg constructor (checked by TypeScript
  // against the real export's type even though the mock supplies the
  // runtime value) with a fixed, known message tests can assert against.
  class DeviceStoreDegradedError extends Error {
    constructor() {
      super('store unreadable');
    }
  }
  return {
    createDevice: vi.fn(async (label: string, ttlDays: number, _scope: string, opts?: { selfBind?: boolean }) => ({
      device: {
        id: 'd1',
        label,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + ttlDays * 86_400_000).toISOString(),
        revoked: false,
        ...(opts?.selfBind ? { selfBind: true } : {}),
      },
      token: 'tok_test',
    })),
    clampTtlDays: (v: unknown) =>
      typeof v === 'number' && Number.isInteger(v) ? Math.min(Math.max(v, 1), 400) : 365,
    DeviceStoreDegradedError,
  };
});

import { pairSessionRouter, pairRedeemRouter, redeemLimiter } from './pairing.js';
import { devicesRouter } from './devices.js';
import { recordForwardedClient } from '../proxy-protocol.js';
import { _resetPairingSessionsForTests, createPairingSession } from '../workspace/pairing-sessions.js';
import { mayStartPairingSession, isLanTokenEnforced, isPrivateNetworkRequest } from '../lan-auth.js';
import { getLanRuntime } from '../lan-runtime.js';
import { createDevice, DeviceStoreDegradedError } from '../workspace/device-tokens.js';

function appWith(router: express.Router) {
  const app = express();
  app.use(express.json());
  app.use('/api/pair', router);
  return app;
}

describe('pairing routes', () => {
  beforeEach(() => {
    _resetPairingSessionsForTests();
    redeemLimiter.resetKey(LOOPBACK_KEY);
  });

  it('POST /session returns a qrPayload + code + fpTag', async () => {
    const res = await request(appWith(pairSessionRouter)).post('/api/pair/session').send({});
    expect(res.status).toBe(200);
    expect(res.body.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(res.body.fpTag).toBe('5CEE77RAKV3EN9JXTB2C9QD4JW');
    expect(res.body.hostPort).toBe('192.168.1.5:8443');
    expect(res.body.qrPayload).toBe(
      `https://www.castwright.ai/pair?h=192.168.1.5%3A8443&c=${res.body.code}&f=5CEE77RAKV3EN9JXTB2C9QD4JW`,
    );
    expect(res.body.expiresAt).toBeGreaterThan(0);
  });

  it('POST /session 409s not-lan-https when HTTPS is not actually bound (cert-less degrade)', async () => {
    vi.mocked(getLanRuntime).mockReturnValueOnce({ httpsActive: false, port: 8080 });
    const res = await request(appWith(pairSessionRouter)).post('/api/pair/session').send({});
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('not-lan-https');
  });

  it('POST /redeem mints a token for a fresh code, then 410 on reuse', async () => {
    const session = await request(appWith(pairSessionRouter)).post('/api/pair/session').send({});
    const redeem = appWith(pairRedeemRouter);
    const first = await request(redeem).post('/api/pair/redeem').send({ code: session.body.code, label: 'Pixel' });
    expect(first.status).toBe(201);
    expect(first.body.token).toBe('tok_test');
    // The companion QR redeem path must never self-bind -- it has no way to
    // know it's running on the host, unlike redeem-browser's server-derived
    // session.selfBind. createDevice is called with no options argument at all.
    expect(vi.mocked(createDevice).mock.lastCall?.length).toBe(3);
    expect(vi.mocked(createDevice).mock.lastCall?.[3]).toBeUndefined();
    // M11: the Android companion gets the restricted scope.
    expect(vi.mocked(createDevice).mock.lastCall?.[2]).toBe('companion');
    const second = await request(redeem).post('/api/pair/redeem').send({ code: session.body.code });
    expect(second.status).toBe(410);
  });

  it('POST /redeem 401s an unknown code', async () => {
    const res = await request(appWith(pairRedeemRouter)).post('/api/pair/redeem').send({ code: 'ZZZZZZZZ' });
    expect(res.status).toBe(401);
  });

  // #2204 review (F2/F7, pairing-ordering note) — redeemPairingSession
  // already consumed the code before createDevice ever runs, so a degraded
  // device store used to burn the one-time code for nothing: the user would
  // have to generate a whole fresh QR code with no explanation. The code
  // must survive a failed mint and still work on retry.
  it('POST /redeem does not burn the pairing code when the device store is degraded, and answers 503', async () => {
    const session = await request(appWith(pairSessionRouter)).post('/api/pair/session').send({});
    vi.mocked(createDevice).mockRejectedValueOnce(new DeviceStoreDegradedError());
    const redeem = appWith(pairRedeemRouter);

    const first = await request(redeem).post('/api/pair/redeem').send({ code: session.body.code, label: 'Pixel' });
    expect(first.status).toBe(503);
    expect(first.body.error).toBe('store unreadable');

    // The code was NOT consumed by the failed attempt -- a retry with the
    // same code succeeds once createDevice is healthy again (the mock's
    // default implementation, restored automatically after the one-shot
    // mockRejectedValueOnce above).
    const second = await request(redeem).post('/api/pair/redeem').send({ code: session.body.code, label: 'Pixel' });
    expect(second.status).toBe(201);
    expect(second.body.token).toBe('tok_test');
  });

  // Same fix, the cookie-setting sibling endpoint.
  it('POST /redeem-browser does not burn the pairing code when the device store is degraded, and answers 503', async () => {
    const { code } = createPairingSession('browser', 'x', undefined, 10);
    vi.mocked(createDevice).mockRejectedValueOnce(new DeviceStoreDegradedError());
    const redeem = appWith(pairRedeemRouter);

    const first = await request(redeem).post('/api/pair/redeem-browser').send({ code });
    expect(first.status).toBe(503);
    expect(first.body.error).toBe('store unreadable');

    const second = await request(redeem).post('/api/pair/redeem-browser').send({ code });
    expect(second.status).toBe(201);
  });

  // A genuine (non-degraded) createDevice failure must still surface as a
  // plain 500 -- the `instanceof DeviceStoreDegradedError` check must
  // actually discriminate, not swallow every error as a 503. The code is
  // still restored (the restore happens unconditionally in the catch, not
  // gated on the error type): burning a one-time code because of a
  // transient, unrelated failure is exactly the same user-hostile outcome
  // the degraded-store case was fixed for, so the fix generalises rather
  // than special-casing one error class.
  it('POST /redeem still 500s on a non-degraded createDevice failure, but still restores the code', async () => {
    const session = await request(appWith(pairSessionRouter)).post('/api/pair/session').send({});
    vi.mocked(createDevice).mockRejectedValueOnce(new Error('boom'));
    const redeem = appWith(pairRedeemRouter);

    const first = await request(redeem).post('/api/pair/redeem').send({ code: session.body.code, label: 'Pixel' });
    expect(first.status).toBe(500);

    const second = await request(redeem).post('/api/pair/redeem').send({ code: session.body.code, label: 'Pixel' });
    expect(second.status).toBe(201);
  });

  it('POST /session 403s when the caller may not start a pairing session (non-loopback, non-friendly)', async () => {
    vi.mocked(mayStartPairingSession).mockReturnValueOnce(false);
    const res = await request(appWith(pairSessionRouter)).post('/api/pair/session').send({});
    expect(res.status).toBe(403);
    // #2278 review Finding 1 — the 403 body is pairingOriginHint()'s
    // port-correct guidance, not a hardcoded string.
    expect(res.body.error).toBe(
      'Start pairing from https://localhost:9443 or https://castwright.local on the computer running Castwright.',
    );
  });

  it('POST /session stores the desktop label; /redeem prefers it over the phone-supplied label', async () => {
    const session = await request(appWith(pairSessionRouter))
      .post('/api/pair/session')
      .send({ label: 'Anna phone' });
    expect(session.status).toBe(200);
    const res = await request(appWith(pairRedeemRouter))
      .post('/api/pair/redeem')
      .send({ code: session.body.code, label: 'phone-self-name' });
    expect(res.status).toBe(201);
    expect(vi.mocked(createDevice).mock.lastCall?.[0]).toBe('Anna phone');
  });

  it('POST /redeem falls back to the phone-supplied label when the session carried none', async () => {
    const session = await request(appWith(pairSessionRouter)).post('/api/pair/session').send({});
    const res = await request(appWith(pairRedeemRouter))
      .post('/api/pair/redeem')
      .send({ code: session.body.code, label: 'Pixel-self' });
    expect(res.status).toBe(201);
    expect(vi.mocked(createDevice).mock.lastCall?.[0]).toBe('Pixel-self');
  });

  it('redeem-browser sets the __Host-cw_lan cookie and returns no raw token', async () => {
    const { code } = createPairingSession('browser', 'Mike phone', undefined, 10);
    const res = await request(appWith(pairRedeemRouter)).post('/api/pair/redeem-browser').send({ code });
    expect(res.status).toBe(201);
    expect(res.body).toHaveProperty('label', 'Mike phone');
    expect(res.body).toHaveProperty('expiresAt');
    expect(res.body).not.toHaveProperty('token');
    const setCookie = String(res.headers['set-cookie'] ?? '');
    expect(setCookie).toMatch(/__Host-cw_lan=tok_test/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    expect(setCookie).toMatch(/Secure/i);
    expect(setCookie).toMatch(/Max-Age=31536000/); // 365 days — must track ttl()
  });

  // #2257 — the real revoke-prior-self-bind logic lives in device-tokens.ts
  // (createDevice, covered by its own unit tests); createDevice is mocked
  // module-wide in this file, so the route-level contract to pin here is
  // that /redeem-browser threads the session's server-derived selfBind flag
  // through to createDevice's opts — which is what actually triggers the
  // revoke downstream. A self-bind session's redeem calls createDevice with
  // { selfBind: true } ...
  it('redeem-browser of a self-bind session calls createDevice with selfBind:true (which is what revokes the prior self-bind)', async () => {
    const { code } = createPairingSession('browser', 'This computer', undefined, 10, true);
    const res = await request(appWith(pairRedeemRouter)).post('/api/pair/redeem-browser').send({ code });
    expect(res.status).toBe(201);
    expect(vi.mocked(createDevice).mock.lastCall?.[3]).toEqual({ selfBind: true });
    // M12: redeem-browser mints for a LAN browser running the full UI; 'companion' would 403 the entire web app.
    expect(vi.mocked(createDevice).mock.lastCall?.[2]).toBe('full');
  });

  // ... a non-self-bind session's redeem (the QR cross-device pairing flow)
  // must NOT — marking it as one would let a phone's pairing revoke the
  // desktop's own credential.
  it('redeem-browser of a non-self-bind session calls createDevice with selfBind:false (does not revoke anything)', async () => {
    const { code } = createPairingSession('browser', 'Pixel', undefined, 10); // selfBind defaults false
    const res = await request(appWith(pairRedeemRouter)).post('/api/pair/redeem-browser').send({ code });
    expect(res.status).toBe(201);
    expect(vi.mocked(createDevice).mock.lastCall?.[3]).toEqual({ selfBind: false });
    // M12: redeem-browser mints for a LAN browser running the full UI; 'companion' would 403 the entire web app.
    expect(vi.mocked(createDevice).mock.lastCall?.[2]).toBe('full');
  });

  it('redeem-browser 409s when LAN auth not enforced', async () => {
    vi.mocked(isLanTokenEnforced).mockReturnValueOnce(false);
    const { code } = createPairingSession('browser', 'x', undefined, 10);
    const res = await request(appWith(pairRedeemRouter)).post('/api/pair/redeem-browser').send({ code });
    expect(res.status).toBe(409);
  });

  it('redeem-browser rate-limits after 5/min', async () => {
    for (let i = 0; i < 5; i++) await request(appWith(pairRedeemRouter)).post('/api/pair/redeem-browser').send({ code: 'WRONGWRONGWRONG1' });
    const res = await request(appWith(pairRedeemRouter)).post('/api/pair/redeem-browser').send({ code: 'WRONGWRONGWRONG1' });
    expect(res.status).toBe(429);
  });

  it('redeem rate limit is per carried client, not per forwarder', async () => {
    const app = express();
    // Test-only stand-in for the PROXY intake: record the carried address on this socket.
    app.use((req, _res, next) => {
      const carried = req.get('x-test-carried');
      if (carried) recordForwardedClient(req.socket, carried);
      next();
    });
    app.use('/api/pair', pairRedeemRouter);
    const attempt = (carried: string) =>
      request(app)
        .post('/api/pair/redeem-browser')
        .set('x-test-carried', carried)
        .send({ code: 'WRONGWRONGWRONG1' });
    try {
      for (let i = 0; i < 5; i++) await attempt('192.168.1.50');
      expect((await attempt('192.168.1.50')).status).toBe(429);
      expect((await attempt('192.168.1.51')).status).not.toBe(429);
    } finally {
      redeemLimiter.resetKey(ipKeyGenerator('192.168.1.50'));
      redeemLimiter.resetKey(ipKeyGenerator('192.168.1.51'));
    }
  });

  // #4824 — the phone QR's code must not be exchangeable for a full-scope
  // browser cookie. The refusal looks like an unknown code and leaves the
  // session redeemable by the endpoint of its own kind.
  it('a /session code is refused by /redeem-browser (401, no cookie) and still works on /redeem', async () => {
    const session = await request(appWith(pairSessionRouter)).post('/api/pair/session').send({});
    const redeem = appWith(pairRedeemRouter);
    vi.mocked(createDevice).mockClear();

    const wrong = await request(redeem).post('/api/pair/redeem-browser').send({ code: session.body.code });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ error: 'unknown' });
    expect(wrong.headers['set-cookie']).toBeUndefined();
    expect(createDevice).not.toHaveBeenCalled();

    const right = await request(redeem).post('/api/pair/redeem').send({ code: session.body.code });
    expect(right.status).toBe(201);
    expect(right.body.token).toBe('tok_test');
  });

  it('a /devices/pair-session code is refused by /redeem (401) and still works on /redeem-browser', async () => {
    const devicesApp = express();
    devicesApp.use(express.json());
    devicesApp.use('/api', devicesRouter);
    const session = await request(devicesApp).post('/api/devices/pair-session').send({ label: 'Laptop' });
    expect(session.status).toBe(200);
    const redeem = appWith(pairRedeemRouter);
    vi.mocked(createDevice).mockClear();

    const wrong = await request(redeem).post('/api/pair/redeem').send({ code: session.body.code });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ error: 'unknown' });
    expect(createDevice).not.toHaveBeenCalled();

    const right = await request(redeem).post('/api/pair/redeem-browser').send({ code: session.body.code });
    expect(right.status).toBe(201);
    expect(String(right.headers['set-cookie'] ?? '')).toMatch(/__Host-cw_lan=tok_test/);
  });

  it('POST /redeem 403s a non-private caller', async () => {
    vi.mocked(isPrivateNetworkRequest).mockReturnValueOnce(false);
    const session = await request(appWith(pairSessionRouter)).post('/api/pair/session').send({});
    const res = await request(appWith(pairRedeemRouter))
      .post('/api/pair/redeem').send({ code: session.body.code });
    expect(res.status).toBe(403);
  });

  it('redeem-browser 403s a non-private caller', async () => {
    vi.mocked(isPrivateNetworkRequest).mockReturnValueOnce(false);
    const { code } = createPairingSession('browser', 'x', undefined, 10);
    const res = await request(appWith(pairRedeemRouter)).post('/api/pair/redeem-browser').send({ code });
    expect(res.status).toBe(403);
  });

  // Follow-up (#900): the companion /redeem now shares the dedicated redeemLimiter
  // (the global apiLimiter never covered these pre-guard routes).
  it('redeem rate-limits after 5/min', async () => {
    for (let i = 0; i < 5; i++) await request(appWith(pairRedeemRouter)).post('/api/pair/redeem').send({ code: 'WRONGWRONGWRONG1' });
    const res = await request(appWith(pairRedeemRouter)).post('/api/pair/redeem').send({ code: 'WRONGWRONGWRONG1' });
    expect(res.status).toBe(429);
  });

  // Follow-up (#900): the redeem-browser consumed/expired (410) branch was untested.
  it('redeem-browser returns 410 for an already-consumed code', async () => {
    const { code } = createPairingSession('browser', 'x', undefined, 10);
    const first = await request(appWith(pairRedeemRouter)).post('/api/pair/redeem-browser').send({ code });
    expect(first.status).toBe(201);
    const second = await request(appWith(pairRedeemRouter)).post('/api/pair/redeem-browser').send({ code });
    expect(second.status).toBe(410);
  });
});

// Body-size enforcement tests — reproduce the parser-order bug by building a
// minimal app that mimics app.ts: global 20MB parser THEN pairRedeemRouter.
// Before the fix: the global parser swallows the body; the per-route 1KB parser
// sees req._body already set and early-returns → large bodies are accepted (no 413).
// After the fix: pairRedeemRouter is mounted BEFORE the global parser, so its own
// per-route 1KB parsers engage first → large bodies are rejected with 413.
function appReproducingGlobalParserFirst() {
  const a = express();
  // Mimics app.ts pre-fix: global 20MB parser runs before pairRedeemRouter is mounted.
  a.use(express.json({ limit: '20mb' }));
  a.use('/api/pair', pairRedeemRouter);
  return a;
}

function appWithPreGuardRouterFirst() {
  const a = express();
  // Mimics app.ts post-fix: pairRedeemRouter mounted BEFORE global parser.
  a.use('/api/pair', pairRedeemRouter);
  a.use(express.json({ limit: '20mb' }));
  return a;
}

describe('pairing body-size cap — parser-order regression', () => {
  beforeEach(() => {
    _resetPairingSessionsForTests();
    redeemLimiter.resetKey(LOOPBACK_KEY);
  });

  // These two tests FAIL before the fix (global parser accepts the body, no 413)
  // and PASS after the fix (pairRedeemRouter is pre-guard with its own 1KB parser).
  it('POST /api/pair/redeem-browser rejects a body > 1KB with 413', async () => {
    const res = await request(appWithPreGuardRouterFirst())
      .post('/api/pair/redeem-browser')
      .send({ code: 'x'.repeat(2000) });
    expect(res.status).toBe(413);
  });

  it('POST /api/pair/redeem rejects a body > 1KB with 413', async () => {
    const res = await request(appWithPreGuardRouterFirst())
      .post('/api/pair/redeem')
      .send({ code: 'x'.repeat(2000) });
    expect(res.status).toBe(413);
  });

  // Sanity check: the bug is real — global-first layout accepts the oversized body.
  it('global-parser-first layout (pre-fix shape) accepts an oversized body (no 413)', async () => {
    const res = await request(appReproducingGlobalParserFirst())
      .post('/api/pair/redeem-browser')
      .send({ code: 'x'.repeat(2000) });
    // Anything but 413 — the 1KB route-level parser is a no-op when body already parsed.
    expect(res.status).not.toBe(413);
  });
});

// ops-2 (#433) -- in a container with LAN off the LAN compose instruction is
// answered before the origin check (see devices.test.ts for the paired route).
describe('POST /api/pair/session in a container (#433)', () => {
  const post = () => request(appWith(pairSessionRouter)).post('/api/pair/session').send({});

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(mayStartPairingSession).mockReturnValue(true);
  });

  it.each([
    ['a bridged browser', false],
    ['a caller that passes the origin check', true],
  ])('with LAN off answers %s with the LAN compose instruction', async (_n, mayStart) => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    vi.stubEnv('LAN_HTTPS', '0');
    vi.mocked(mayStartPairingSession).mockReturnValue(mayStart);
    const res = await post();
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: CONTAINER_LAN_OFF_HINT });
  });

  it.each([
    ['outside a container with LAN off', '', '0'],
    ['outside a container with LAN on', '', '1'],
    ['in a container with LAN on', '1', '1'],
  ])('keeps the origin refusal %s', async (_n, container, lanHttps) => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', container);
    vi.stubEnv('LAN_HTTPS', lanHttps);
    vi.mocked(mayStartPairingSession).mockReturnValue(false);
    const res = await post();
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/^Start pairing from https:\/\/localhost:9443 /);
  });

  it('in a container with LAN on still issues a session', async () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    vi.stubEnv('LAN_HTTPS', '1');
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.code).toBeTruthy();
  });
});
