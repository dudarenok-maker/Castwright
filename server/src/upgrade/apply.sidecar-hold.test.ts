/* #5770 — pipInstall must run inside the TTS sidecar hold. On Windows the
   running sidecar maps onnxruntime_providers_shared.dll, so pip (and the ORT
   swap) dies with WinError 5 unless the sidecar is held down first. Injected
   fakes only: no real spawn, no live sidecar. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// pipInstall -> effectiveProfile -> detectVendor probes the GPU through
// execSync; the real one would start powershell/lspci (#4451).
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execSync: vi.fn(() => ''),
}));

import { applyUpgrade, createApplySteps, type ApplySteps } from './apply.js';
import { installCandidatePlanner } from './test-support/candidate-fixture.js';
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
  // nvidia's torch pre-install reads the candidate overlay's pins, so the release
  // dir must really hold one.
  const rel = mkdtempSync(join(tmpdir(), 'hold-rel-'));
  mkdirSync(join(rel, 'server', 'tts-sidecar', 'requirements'), { recursive: true });
  installCandidatePlanner(rel);
  writeTorchPins(rel);
  return { calls, steps, deps, rel };
}

/** nvidia everywhere and cpu on linux pre-install torch from an index, reading
 *  the pins from the candidate overlay, so the release dir must hold both. */
function writeTorchPins(rel: string): void {
  const dir = join(rel, 'server', 'tts-sidecar', 'requirements');
  mkdirSync(dir, { recursive: true });
  for (const f of ['nvidia-cuda.txt', 'cpu.txt']) {
    writeFileSync(join(dir, f), 'torch==2.1.0\ntorchaudio==2.1.0\n');
  }
}

const releases: string[] = [];
afterEach(() => {
  for (const r of releases.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A fake release dir that carries the candidate planner modules. */
function fakeRelease(): string {
  const rel = mkdtempSync(join(tmpdir(), 'hold-rel-'));
  releases.push(rel);
  installCandidatePlanner(rel);
  writeTorchPins(rel);
  return rel;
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
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    // Positive control: real work happened between enter and exit.
    expect(h.calls.length).toBeGreaterThan(2);
    expect(h.calls.some((c) => c.startsWith('pip '))).toBe(true);
    expectAllInsideHold(h.calls);
  });

  it('runs the ORT swap and marker write inside the hold (nvidia)', async () => {
    const h = harness('nvidia');
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    expect(h.deps.markerWrite).toHaveBeenCalledOnce();
    expectAllInsideHold(h.calls);
    expect(h.calls[h.calls.length - 2]).toBe('marker:write');
  });

  it('releases the hold and rethrows when pip fails', async () => {
    const h = harness('nvidia');
    h.deps.run.mockImplementation(async (_py: string, args: string[]) => {
      h.calls.push(`pip ${args.join(' ')}`);
      // The load check fails too, so nothing loads and the failure is fatal (#6170).
      if (args.includes('--force-reinstall') || args[0] === '-c') throw new Error('boom');
    });
    await h.steps.loadPlanner(h.rel);
    await expect(h.steps.pipInstall(h.rel)).rejects.toThrow('boom');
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
    const rel = fakeRelease();
    await steps.loadPlanner(rel);
    await steps.pipInstall(rel);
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
    const rel = fakeRelease();
    await steps.loadPlanner(rel);
    await steps.pipInstall(rel);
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

  function refusing(msg: string) {
    const calls: string[] = [];
    const run = vi.fn(async () => {
      calls.push('pip');
    });
    const steps = createApplySteps(
      { venvDir: '/venv', log: () => {} },
      {
        holdSidecar: async () => {
          throw new SidecarHoldRefusedError(msg);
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
      throw new SidecarHoldRefusedError('A voice engine is still running on its port.');
    });
    registerActiveSupervisor({ withSidecarHeld } as unknown as SidecarSupervisor);
    const run = vi.fn(async () => {});
    const steps = createApplySteps({ venvDir: '/venv', log: () => {} }, { run, markerDel: () => {}, markerWrite: () => {} });
    const rel = fakeRelease();
    await steps.loadPlanner(rel);
    await expect(steps.pipInstall(rel)).rejects.toThrow('still running on its port');
    expect(withSidecarHeld).toHaveBeenCalledWith(expect.any(Function), { fenceIfDown: true });
    expect(run).not.toHaveBeenCalled();
  });

  it.each(OTHER)('refuses without running pip, and LAN sees the refusal sentence (%s)', async (_n, msg) => {
    process.env.ACCELERATOR = 'cpu';
    const h = refusing(msg);
    const rel = fakeRelease();
    await h.steps.loadPlanner(rel);
    await expect(h.steps.pipInstall(rel)).rejects.toThrow(msg);
    expect(h.run).not.toHaveBeenCalled();

    const steps: ApplySteps = {
      rmDir: async () => {},
      exists: () => false,
      extract: async () => {},
      npmCi: async () => {},
      loadPlanner: async () => {},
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
        runningVersion: '0.9.0',
        oldPid: 1,
      },
      steps,
    );
    expect(res.ok).toBe(false);
    expect(res.phase).toBe('pip-install');
    expect(res.errorLan).toBe(msg);
    expect(res.errorLan).not.toContain('(pip) failed');
  });
});
