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

import { applyUpgrade, createApplySteps, type ApplySteps } from './apply.js';
import {
  registerActiveSupervisor,
  SidecarHoldRefusedError,
  type SidecarSupervisor,
} from '../tts/sidecar-supervisor.js';

const ORIGINAL_ACCELERATOR = process.env.ACCELERATOR;

afterEach(() => {
  registerActiveSupervisor(null);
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

describe('pipInstall default hold (#5770)', () => {
  it('without an injected hold it runs inside the registered supervisor withSidecarHeld', async () => {
    process.env.ACCELERATOR = 'cpu';
    const calls: string[] = [];
    const withSidecarHeld = vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => {
      calls.push('hold:enter');
      try {
        return await fn();
      } finally {
        calls.push('hold:exit');
      }
    });
    registerActiveSupervisor({ withSidecarHeld } as unknown as SidecarSupervisor);
    const steps = createApplySteps(
      { venvDir: '/venv', log: () => {} },
      {
        run: vi.fn(async (_py: string, args: string[]) => {
          calls.push(`pip ${args.join(' ')}`);
        }),
        markerDel: () => {
          calls.push('marker:delete');
        },
        markerWrite: () => {},
      },
    );
    await steps.pipInstall('/rel');
    expect(withSidecarHeld).toHaveBeenCalledOnce();
    expect(calls[0]).toBe('hold:enter');
    expect(calls[1]).toBe('marker:delete');
    expect(calls[calls.length - 1]).toBe('hold:exit');
  });
});

describe('pipInstall refused hold (#5770, owner decision 2026-12-13)', () => {
  const OTHER = [
    ['a live sidecar on a give-up supervisor', 'A voice engine is still running on its port.'],
    ['a code-43 trip with the fence not offered', 'The voice engine is held down after repeated crash-loop exits (code-43 streak).'],
    ['a hold already running', 'The voice engine is already held for another maintenance task.'],
    ['an adopted sidecar', 'The voice engine on this port was started outside Castwright.'],
    ['a respawn in flight', 'The voice engine is still starting or restarting.'],
  ] as const;

  function refusing(msg: string, noProcess: boolean) {
    const calls: string[] = [];
    const run = vi.fn(async () => {
      calls.push('pip');
    });
    const steps = createApplySteps(
      { venvDir: '/venv', log: () => {} },
      {
        holdSidecar: async () => {
          throw new SidecarHoldRefusedError(msg, noProcess);
        },
        run,
        markerDel: () => {},
        markerWrite: () => {},
      },
    );
    return { steps, run };
  }

  it('asks the supervisor for the fenced hold, and runs no pip when it refuses a live sidecar', async () => {
    process.env.ACCELERATOR = 'cpu';
    const withSidecarHeld = vi.fn(async () => {
      throw new SidecarHoldRefusedError('A voice engine is still running on its port.', false);
    });
    registerActiveSupervisor({ withSidecarHeld } as unknown as SidecarSupervisor);
    const run = vi.fn(async () => {});
    const steps = createApplySteps({ venvDir: '/venv', log: () => {} }, { run, markerDel: () => {}, markerWrite: () => {} });
    await expect(steps.pipInstall('/rel')).rejects.toThrow('still running on its port');
    expect(withSidecarHeld).toHaveBeenCalledWith(expect.any(Function), { fenceIfDown: true });
    expect(run).not.toHaveBeenCalled();
  });

  it.each(OTHER)('refuses without running pip, and LAN sees the refusal sentence (%s)', async (_n, msg) => {
    process.env.ACCELERATOR = 'cpu';
    const h = refusing(msg, false);
    await expect(h.steps.pipInstall('/rel')).rejects.toThrow(msg);
    expect(h.run).not.toHaveBeenCalled();

    const steps: ApplySteps = {
      rmDir: async () => {},
      exists: () => false,
      extract: async () => {},
      npmCi: async () => {},
      pipInstall: h.steps.pipInstall,
      readReqHash: () => 'old',
      writeReqHash: () => {},
      readStamp: () => ({ pythonTag: 'cp312', profile: 'cpu', reqHash: 'x' }),
      resolveRequired: () => ({ pythonTag: 'cp312', profile: 'cpu', reqHash: 'y' }),
      flipPointer: async () => {},
      spawnRestarter: () => {},
    };
    const res = await applyUpgrade(
      {
        installRoot: '/install',
        releasesDir: '/install/releases',
        stagedZipPath: '/z',
        topDir: 't',
        candidateVersion: '1.0.0',
        reqHash: 'new',
        oldPid: 1,
      },
      steps,
    );
    expect(res.ok).toBe(false);
    expect(res.phase).toBe('pip-install');
    expect(res.errorLan).toBe(msg);
    expect(res.errorLan).not.toContain('(pip) failed');
  });

  it('a pip failure inside a granted hold passes through unchanged', async () => {
    process.env.ACCELERATOR = 'cpu';
    const run = vi.fn(async () => {
      throw new SidecarHoldRefusedError('lookalike from inside fn', true);
    });
    const steps = createApplySteps(
      { venvDir: '/venv', log: () => {} },
      { holdSidecar: (fn) => fn(), run, markerDel: () => {}, markerWrite: () => {} },
    );
    await expect(steps.pipInstall('/rel')).rejects.toThrow('lookalike');
    expect(run).toHaveBeenCalledTimes(1);
  });
});
