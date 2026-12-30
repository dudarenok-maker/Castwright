/* "Try the GPU again" (#6170, plan 311) through the DEFAULT /api/kokoro
   bootstrap: it asks the server's own CPU-reason reader whether an install that
   is already on disk still needs its GPU support. Offline: the reader, the
   disk probe, the sidecar probe and the runtime-version check are mocked. */

import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { kokoroInstallRouter } from './kokoro-install.js';

let cpuReason: 'no-build' | 'not-installed' | null = null;
vi.mock('../tts/kokoro-cpu-reason.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/kokoro-cpu-reason.js')>()),
  readKokoroCpuReason: () => cpuReason,
}));
vi.mock('./sidecar-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sidecar-health.js')>()),
  probeSidecarHealth: async () => ({ status: 'reachable', kokoroImportOk: true }),
}));
vi.mock('../tts/kokoro-install-detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tts/kokoro-install-detect.js')>()),
  detectKokoroInstalledOnDisk: () => true,
}));
/* It reads the stamp of this computer's sidecar venv; an outdated one ends the
   job before the generation gate (#6319). */
vi.mock('../../tts-sidecar/scripts/install-ort.mjs', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ortSwapFitsRuntime: () => true,
}));

async function runInstall() {
  const app = express();
  app.use('/api/kokoro', kokoroInstallRouter);
  const start = await request(app).post('/api/kokoro/install');
  return await vi.waitFor(async () => {
    const res = await request(app).get(`/api/kokoro/install/${start.body.id}`);
    expect(['installed', 'error']).toContain(res.body.status);
    return res.body;
  });
}

describe('POST /api/kokoro/install with the default bootstrap (#6170)', () => {
  it('goes past "Already installed." when the reader says not-installed', async () => {
    cpuReason = 'not-installed';
    const job = await runInstall();
    /* No generation-gate accessor is registered here, so the real gate fails
       closed: reaching it proves the run did not short-circuit. */
    expect(job.error).toMatch(/while a chapter is being generated/);
  });

  it('serves ortOutcome: null on a job that stopped at "Already installed."', async () => {
    cpuReason = null;
    const job = await runInstall();
    expect(job.step).toBe('Already installed.');
    expect(job.ortOutcome).toBeNull();
  });
});
