/* Task 8 — pin pipInstall's ORT marker wiring on the in-app upgrade path.
   pipInstall's real body has zero coverage elsewhere: apply.test.ts replaces
   the whole member with a stub. This is the only place its marker-delete/
   marker-write ordering is exercised. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// execSync is mocked: pipInstall -> effectiveProfile -> detectVendor probes the
// GPU through it, and the real one starts powershell/lspci (#4451).
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execSync: vi.fn(() => ''),
}));

import { execSync } from 'node:child_process';
import { createApplySteps } from './apply.js';
import { installCandidatePlanner } from './test-support/candidate-fixture.js';

const ORIGINAL_ACCELERATOR = process.env.ACCELERATOR;

const rels: string[] = [];

afterEach(() => {
  for (const r of rels.splice(0)) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (ORIGINAL_ACCELERATOR === undefined) delete process.env.ACCELERATOR;
  else process.env.ACCELERATOR = ORIGINAL_ACCELERATOR;
});

function harness(profile: 'nvidia' | 'cpu') {
  const calls: string[] = [];
  process.env.ACCELERATOR = profile;
  const deps = {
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
  // pipInstall reads the candidate release's overlay for the torch pins (#5771
  // review), so give it a real one.
  const rel = mkdtempSync(join(tmpdir(), 'apply-ort-'));
  rels.push(rel);
  installCandidatePlanner(rel);
  mkdirSync(join(rel, 'server', 'tts-sidecar', 'requirements'), { recursive: true });
  for (const f of ['nvidia-cuda.txt', 'cpu.txt']) {
    writeFileSync(join(rel, 'server', 'tts-sidecar', 'requirements', f), '-r base.txt\ntorch==2.11.0\ntorchaudio==2.11.0\nfoo>=1\n');
  }
  return { calls, steps, deps, rel };
}

describe('pipInstall ORT marker wiring', () => {
  // detectVendor short-circuits to 'apple' on darwin without probing (#4451),
  // so the probe is only expected off darwin.
  it('the GPU probe goes through the mocked execSync, never a real spawn', async () => {
    vi.mocked(execSync).mockClear();
    await (() => { const h = harness('cpu'); return h.steps.loadPlanner(h.rel).then(() => h.steps.pipInstall(h.rel)); })();
    if (process.platform === 'darwin') expect(execSync).not.toHaveBeenCalled();
    else expect(execSync).toHaveBeenCalled();
  });

  it('deletes before the first pip call', async () => {
    const h = harness('cpu');
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    // Positive control: the delete actually ran, not just "nothing ran first".
    expect(h.deps.markerDel).toHaveBeenCalledOnce();
    expect(h.calls[0]).toBe('marker:delete');
  });

  it('writes after the swap on nvidia', async () => {
    const h = harness('nvidia');
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    // Positive control: the write actually ran.
    expect(h.deps.markerWrite).toHaveBeenCalledOnce();
    expect(h.calls[h.calls.length - 1]).toBe('marker:write');
  });

  it('never writes on cpu', async () => {
    const h = harness('cpu');
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    // Positive control: pipInstall did run pip work (calls isn't just empty),
    // so the absence of 'marker:write' below is a real assertion.
    expect(h.calls.length).toBeGreaterThan(0);
    expect(h.deps.markerWrite).not.toHaveBeenCalled();
    expect(h.calls).not.toContain('marker:write');
  });

  it('deletes and does not write when a swap step throws', async () => {
    const h = harness('nvidia');
    h.deps.run.mockImplementation(async (_py: string, args: string[]) => {
      h.calls.push(`pip ${args.join(' ')}`);
      if (args.includes('--force-reinstall')) throw new Error('boom');
    });
    await h.steps.loadPlanner(h.rel);
    await expect(h.steps.pipInstall(h.rel)).rejects.toThrow('boom');
    expect(h.calls.filter((c) => c === 'marker:delete')).toHaveLength(2);
    expect(h.deps.markerWrite).not.toHaveBeenCalled();
    expect(h.calls).not.toContain('marker:write');
  });

  it('a failing GPU install (first swap step) leaves plain onnxruntime installed: no uninstall, no repair', async () => {
    const h = harness('nvidia');
    h.deps.run.mockImplementation(async (_py: string, args: string[]) => {
      h.calls.push(`pip ${args.join(' ')}`);
      if (args.includes('--force-reinstall')) throw new Error('boom');
    });
    await h.steps.loadPlanner(h.rel);
    await expect(h.steps.pipInstall(h.rel)).rejects.toThrow('boom');
    expect(h.calls.filter((c) => c.includes('uninstall'))).toHaveLength(0);
    expect(h.calls.filter((c) => c.includes('--force-reinstall'))).toHaveLength(1);
  });

  it('a failure after the plain uninstall reinstalls the GPU wheel (repair) and rethrows the original', async () => {
    const h = harness('nvidia');
    let reinstalls = 0;
    h.deps.run.mockImplementation(async (_py: string, args: string[]) => {
      h.calls.push(`pip ${args.join(' ')}`);
      if (args.includes('--force-reinstall') && ++reinstalls === 2) throw new Error('relay failed');
    });
    await h.steps.loadPlanner(h.rel);
    await expect(h.steps.pipInstall(h.rel)).rejects.toThrow('relay failed');
    const swap = h.calls.filter((c) => c.includes('--force-reinstall') || c.includes('uninstall'));
    expect(swap.map((c) => (c.includes('uninstall') ? 'U' : 'I'))).toEqual(['I', 'U', 'I', 'I']);
    expect(h.deps.markerWrite).not.toHaveBeenCalled();
  });

  it('a failing REPAIR does not mask the original error, and is logged (#5771 pass-2)', async () => {
    const h = harness('nvidia');
    const logs: string[] = [];
    const steps = createApplySteps({ venvDir: '/venv', log: (m) => logs.push(m) }, h.deps);
    let reinstalls = 0;
    h.deps.run.mockImplementation(async (_py: string, args: string[]) => {
      if (args.includes('--force-reinstall')) {
        reinstalls += 1;
        if (reinstalls === 2) throw new Error('relay failed');
        if (reinstalls === 3) throw new Error('repair failed');
      }
    });
    await steps.loadPlanner(h.rel);
    await expect(steps.pipInstall(h.rel)).rejects.toThrow('relay failed');
    expect(reinstalls).toBe(3); // the repair really ran and threw
    expect(logs.some((m) => m.includes('ORT repair failed') && m.includes('repair failed'))).toBe(true);
  });

  it('on nvidia installs the overlay torch pins from the CUDA index BEFORE the overlay -r', async () => {
    const h = harness('nvidia');
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    const idx = h.calls.findIndex((c) => c.includes('--index-url'));
    const overlay = h.calls.findIndex((c) => c.includes('install -r '));
    expect(idx).toBeGreaterThan(-1);
    expect(overlay).toBeGreaterThan(idx);
    expect(h.calls[idx]).toMatch(
      /^pip -m pip install torch==2\.11\.0 torchaudio==2\.11\.0 --index-url https:\/\/download\.pytorch\.org\/whl\/cu128$/,
    );
  });

  // The cpu recipe differs by platform (linux pre-installs from the cpu index),
  // so both are stubbed to run on every CI OS.
  describe.each([
    ['win32', []],
    [
      'linux',
      [
        'pip -m pip install torch==2.11.0 torchaudio==2.11.0 --index-url https://download.pytorch.org/whl/cpu',
      ],
    ],
  ])('on cpu on %s', (platform, expected) => {
    const realPlatform = process.platform;
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
    });

    it(`runs ${expected.length} index pre-install(s)`, async () => {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      const h = harness('cpu');
      await h.steps.loadPlanner(h.rel);
      await h.steps.pipInstall(h.rel);
      expect(h.calls.length).toBeGreaterThan(0);
      expect(h.calls.filter((c) => c.includes('--index-url'))).toEqual(expected);
    });
  });
});
