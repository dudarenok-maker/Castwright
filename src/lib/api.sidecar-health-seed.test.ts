/* api.sidecar-health-seed.test.ts — the __SEED_SIDECAR_HEALTH__ override on the
   mock sidecar health, which e2e/asr-load-failure.spec.ts uses to put mock mode
   into a state it cannot reach by itself (#2131). */

import { afterEach, describe, expect, it } from 'vitest';
import { mockGetSidecarHealth } from './api';

const g = globalThis as unknown as { __SEED_SIDECAR_HEALTH__?: Record<string, unknown> };

/* The unseeded mock, spelled out: comparing two calls would not notice a change
   that altered both. */
const UNSEEDED = {
  status: 'reachable',
  url: '(mock)',
  engines: ['coqui', 'kokoro', 'qwen', 'gemini'],
  modelLoaded: false,
  loading: false,
  kokoroLoaded: true,
  kokoroLoading: false,
  qwenLoaded: false,
  qwenLoading: false,
  qwenInstallState: 'ready',
  qwenPackageInstalled: true,
  qwenWeightsPresent: true,
  qwenBase17WeightsPresent: true,
  whisperPackageInstalled: true,
  device: 'cuda',
};

describe('mockGetSidecarHealth seed', () => {
  afterEach(() => {
    delete g.__SEED_SIDECAR_HEALTH__;
  });

  it('merges the seed over the default mock health', async () => {
    g.__SEED_SIDECAR_HEALTH__ = { asrLoadFailedModel: 'basee', kokoroLoaded: false };

    expect(await mockGetSidecarHealth()).toStrictEqual({
      ...UNSEEDED,
      asrLoadFailedModel: 'basee',
      kokoroLoaded: false,
    });
  });

  it('returns the unchanged object when nothing is seeded', async () => {
    expect(await mockGetSidecarHealth()).toStrictEqual(UNSEEDED);
  });
});
