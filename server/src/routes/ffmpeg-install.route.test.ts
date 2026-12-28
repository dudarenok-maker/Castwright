/* Plan 307 task 7 (#433) — the /api/ffmpeg routes, offline. */

import { describe, it, expect, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  ffmpegInstallRouter,
  setFfmpegInstallBootstrap,
  _resetFfmpegInstallBootstrap,
} from './ffmpeg-install.js';
import { FfmpegInstallBootstrap } from '../ffmpeg/install-bootstrap.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/ffmpeg', ffmpegInstallRouter);
  return app;
}

/** Reports ffmpeg as present, so a job ends without downloading anything. */
function present() {
  const b = new FfmpegInstallBootstrap({ detectFn: () => true, onInstalled: () => {} });
  setFfmpegInstallBootstrap(b);
  return b;
}

afterEach(() => {
  vi.unstubAllEnvs();
  _resetFfmpegInstallBootstrap();
});

describe('GET /api/ffmpeg/detect', () => {
  it.each([
    [true, { state: 'installed', installed: true }],
    [false, { state: 'not-installed', installed: false }],
  ])('reports installed=%s', async (installed, body) => {
    setFfmpegInstallBootstrap(new FfmpegInstallBootstrap({ detectFn: () => installed }));
    const res = await request(makeApp()).get('/api/ffmpeg/detect');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(body);
  });
});

describe('POST /api/ffmpeg/install', () => {
  it('answers 409 outside a container and starts no job', async () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '');
    const b = present();
    const start = vi.spyOn(b, 'start');
    const res = await request(makeApp()).post('/api/ffmpeg/install');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/container/);
    expect(start).not.toHaveBeenCalled();
  });

  it('starts a job (202) in a container, which can then be polled', async () => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
    present();
    const app = makeApp();
    const start = await request(app).post('/api/ffmpeg/install');
    expect(start.status).toBe(202);
    await vi.waitFor(async () => {
      const res = await request(app).get(`/api/ffmpeg/install/${start.body.id}`);
      expect(res.body.status).toBe('installed');
    });
  });

  it('404s polling an unknown job id', async () => {
    present();
    const res = await request(makeApp()).get('/api/ffmpeg/install/nope');
    expect(res.status).toBe(404);
  });
});
