/* #5770 — pipInstall must run inside the TTS sidecar hold. On Windows the
   running sidecar maps onnxruntime_providers_shared.dll, so pip (and the ORT
   swap) dies with WinError 5 unless the sidecar is held down first. Injected
   fakes only: no real spawn, no live sidecar. */

import { describe, it, expect, vi, afterEach } from 'vitest';

// pipInstall -> effectiveProfile -> detectVendor probes the GPU through
// execSync; the real one would start powershell/lspci (#4451).
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execSync: vi.fn(() => ''),
}));

import { createApplySteps } from './apply.js';

const ORIGINAL_ACCELERATOR = process.env.ACCELERATOR;

afterEach(() => {
  if (ORIGINAL_ACCELERATOR === undefined) delete process.env.ACCELERATOR;
  else process.env.ACCELERATOR = ORIGINAL_ACCELERATOR;
});

function harness(profile: 'nvidia' | 'cpu') {
  const calls: string[] = [];
  process.env.ACCELERATOR = profile;
  const deps = {
    holdSidecar: async <T>(fn: () => Promise<T>): Promise<T> => {
      calls.push('hold:enter');
      try {
        return await fn();
      } finally {
        calls.push('hold:exit');
      }
    },
    run: vi.fn(async (_py: string, args: string[]) => {
      calls.push(`pip ${args.join(' ')}`);
    }),
    markerDel: vi.fn(() => {
      calls.push('marker:delete');
    }),
    markerWrite: vi.fn(() => {
      calls.push('marker:write');
    }),
  };
  const steps = createApplySteps({ venvDir: '/venv', log: () => {} }, deps);
  return { calls, steps, deps };
}

function expectAllInsideHold(calls: string[]) {
  expect(calls[0]).toBe('hold:enter');
  expect(calls[calls.length - 1]).toBe('hold:exit');
  expect(calls.filter((c) => c === 'hold:enter')).toHaveLength(1);
  expect(calls.filter((c) => c === 'hold:exit')).toHaveLength(1);
}

describe('pipInstall sidecar hold (#5770)', () => {
  it('runs the marker delete and every pip call strictly inside the hold (cpu)', async () => {
    const h = harness('cpu');
    await h.steps.pipInstall('/rel');
    // Positive control: real work happened between enter and exit.
    expect(h.calls.length).toBeGreaterThan(2);
    expect(h.calls.some((c) => c.startsWith('pip '))).toBe(true);
    expectAllInsideHold(h.calls);
  });

  it('runs the ORT swap and marker write inside the hold (nvidia)', async () => {
    const h = harness('nvidia');
    await h.steps.pipInstall('/rel');
    expect(h.deps.markerWrite).toHaveBeenCalledOnce();
    expectAllInsideHold(h.calls);
    expect(h.calls[h.calls.length - 2]).toBe('marker:write');
  });

  it('releases the hold and rethrows when pip fails', async () => {
    const h = harness('nvidia');
    h.deps.run.mockImplementation(async (_py: string, args: string[]) => {
      h.calls.push(`pip ${args.join(' ')}`);
      if (args.includes('--force-reinstall')) throw new Error('boom');
    });
    await expect(h.steps.pipInstall('/rel')).rejects.toThrow('boom');
    expectAllInsideHold(h.calls);
    expect(h.deps.markerWrite).not.toHaveBeenCalled();
  });

  it('without an injected hold it passes through (no active supervisor)', async () => {
    process.env.ACCELERATOR = 'cpu';
    const run = vi.fn(async () => {});
    const steps = createApplySteps(
      { venvDir: '/venv', log: () => {} },
      { run, markerDel: () => {}, markerWrite: () => {} },
    );
    await steps.pipInstall('/rel');
    expect(run).toHaveBeenCalled();
  });
});
