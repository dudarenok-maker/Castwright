import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import { makeApiLimiter } from './rate-limit.js';
import { recordForwardedClient } from '../proxy-protocol.js';

function appWith(limiter: express.RequestHandler) {
  const app = express();
  app.use(limiter);
  app.get('/ping', (_req, res) => res.json({ ok: true }));
  return app;
}

describe('makeApiLimiter', () => {
  it('passes under cap with standard headers', async () => {
    const res = await request(appWith(makeApiLimiter({ skip: () => false }))).get('/ping');
    expect(res.status).toBe(200);
    expect(res.headers).toHaveProperty('ratelimit-limit');
  });

  it('429s past the cap', async () => {
    const app = appWith(makeApiLimiter({ max: 1, skip: () => false }));
    await request(app).get('/ping');
    const blocked = await request(app).get('/ping');
    expect(blocked.status).toBe(429);
  });

  it('keys forwarded clients on their carried address', async () => {
    const app = express();
    // Test-only stand-in for the PROXY intake: record the carried address on this socket.
    app.use((req, _res, next) => {
      const carried = req.get('x-test-carried');
      if (carried) recordForwardedClient(req.socket, carried);
      next();
    });
    app.use(makeApiLimiter({ max: 1, skip: () => false }));
    app.get('/ping', (_req, res) => res.json({ ok: true }));
    const ping = (carried: string) => request(app).get('/ping').set('x-test-carried', carried);

    expect((await ping('192.168.1.50')).status).toBe(200);
    expect((await ping('192.168.1.50')).status).toBe(429);
    expect((await ping('192.168.1.51')).status).toBe(200);
  });
});
