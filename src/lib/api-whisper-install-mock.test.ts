/* #6319 — the mock half of api.installWhisper: the seeded health line moves to
   "installing", which is what the Playwright spec and demo mode show. */
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  delete (globalThis as Record<string, unknown>).__SEED_SIDECAR_HEALTH__;
});

it('moves a seeded missing line to installing', async () => {
  vi.stubEnv('VITE_USE_MOCKS', 'true');
  vi.resetModules();
  const { api } = await import('./api');
  (globalThis as Record<string, unknown>).__SEED_SIDECAR_HEALTH__ = {
    whisperGpu: { status: 'missing', message: 'x' },
  };
  await api.installWhisper();
  expect((await api.getSidecarHealth()).whisperGpu?.status).toBe('installing');
});
