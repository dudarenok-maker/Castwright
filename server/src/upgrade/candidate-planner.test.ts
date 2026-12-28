/* #5809 — loadCandidatePlanner reads the install recipe from the candidate
   release dir, fails loudly, and never falls back to the running release. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Nothing may probe a GPU through execSync (#4451).
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execSync: vi.fn(() => ''),
}));

// A spy over the real rmSync so a test can simulate a failed delete of the scratch copy.
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return { ...real, rmSync: vi.fn(real.rmSync) };
});

import * as nodeFs from 'node:fs';
const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
import { loadCandidatePlanner, CandidatePlannerError } from './candidate-planner.js';
import { installCandidatePlanner, CANDIDATE_PLANNER_FILES as FILES } from './test-support/candidate-fixture.js';
// @ts-expect-error — standalone install scripts ship no .d.ts.
import { planTorchPreinstall as realPlanTorch } from '../../tts-sidecar/scripts/install-torch.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function fakeCandidate(): { root: string; scripts: string } {
  const root = mkdtempSync(join(tmpdir(), 'cand-'));
  dirs.push(root);
  installCandidatePlanner(root);
  return { root, scripts: join(root, 'server', 'tts-sidecar', 'scripts') };
}

const ORT_ALL = `export const planOrtSwap = () => ({ action: 'none' });
export const ortRepairSteps = () => [];
export const applyOrtMarkerDelete = () => {};
export const applyOrtMarkerWrite = () => {};
`;
const torchWith = (url: string) =>
  `export const planTorchPreinstall = () => ({ action: 'install-index', url: '${url}' });\n`;

describe('loadCandidatePlanner', () => {
  it('(a) loads all three modules and matches the real planner', async () => {
    const { root } = fakeCandidate();
    const p = await loadCandidatePlanner(root);
    for (const v of Object.values(p)) expect(typeof v).toBe('function');
    expect(Object.keys(p)).toHaveLength(6);
    expect(p.planTorchPreinstall('nvidia', 'win32')).toEqual(realPlanTorch('nvidia', 'win32'));
  });

  it('(b) reads the candidate, not the running release', async () => {
    const { root, scripts } = fakeCandidate();
    writeFileSync(join(scripts, 'install-torch.mjs'), torchWith('https://candidate.invalid/cu999'));
    const p = await loadCandidatePlanner(root);
    expect(p.planTorchPreinstall('nvidia', 'win32').url).toBe('https://candidate.invalid/cu999');
  });

  it.each(FILES)('(c) rejects when %s is missing', async (file) => {
    const { root, scripts } = fakeCandidate();
    rmSync(join(scripts, file));
    const err = await loadCandidatePlanner(root).catch((e) => e);
    expect(err).toBeInstanceOf(CandidatePlannerError);
    expect(err.message).toContain(file);
    expect(err.message).toContain('could not be loaded');
  });

  it('(d) rejects when an export is missing', async () => {
    const { root, scripts } = fakeCandidate();
    writeFileSync(join(scripts, 'install-ort.mjs'), ORT_ALL.replace('export const ortRepairSteps = () => [];\n', ''));
    const err = await loadCandidatePlanner(root).catch((e) => e);
    expect(err).toBeInstanceOf(CandidatePlannerError);
    expect(err.message).toContain('ortRepairSteps');
    expect(err.message).toContain('install-ort.mjs');
  });

  it('(d) rejects when an export is not a function', async () => {
    const { root, scripts } = fakeCandidate();
    writeFileSync(join(scripts, 'install-ort.mjs'), ORT_ALL.replace("export const planOrtSwap = () => ({ action: 'none' });", 'export const planOrtSwap = 1;'));
    const err = await loadCandidatePlanner(root).catch((e) => e);
    expect(err).toBeInstanceOf(CandidatePlannerError);
    expect(err.message).toContain('planOrtSwap');
    expect(err.message).toContain('install-ort.mjs');
  });

  it('(e) wraps an evaluation failure with its cause', async () => {
    const { root, scripts } = fakeCandidate();
    writeFileSync(join(scripts, 'install-torch.mjs'), "throw new Error('boom');\n");
    const err = await loadCandidatePlanner(root).catch((e) => e);
    expect(err).toBeInstanceOf(CandidatePlannerError);
    expect(err.cause).toBeDefined();
    expect(err.message).toContain('install-torch.mjs');
  });

  describe('(g) a failed delete of the scratch copy', () => {
    const failDeleteOnce = () => {
      vi.mocked(nodeFs.rmSync).mockImplementationOnce((p, o) => {
        // Really remove it (no leak), then report the busy handle a Windows delete can hit.
        realFs.rmSync(p, o);
        throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
      });
    };

    it('does not replace a good load', async () => {
      const { root } = fakeCandidate();
      failDeleteOnce();
      const p = await loadCandidatePlanner(root);
      expect(typeof p.planTorchPreinstall).toBe('function');
    });

    it('does not replace the real CandidatePlannerError', async () => {
      const { root, scripts } = fakeCandidate();
      rmSync(join(scripts, 'install-ort.mjs'));
      failDeleteOnce();
      const err = await loadCandidatePlanner(root).catch((e) => e);
      expect(err).toBeInstanceOf(CandidatePlannerError);
      expect(err.message).toContain('install-ort.mjs');
    });
  });

  it('(f) does not hand back a stale module on a second load', async () => {
    const { root, scripts } = fakeCandidate();
    writeFileSync(join(scripts, 'install-torch.mjs'), torchWith('https://one.invalid/a'));
    const first = await loadCandidatePlanner(root);
    expect(first.planTorchPreinstall('nvidia', 'win32').url).toBe('https://one.invalid/a');
    writeFileSync(join(scripts, 'install-torch.mjs'), torchWith('https://two.invalid/b'));
    const second = await loadCandidatePlanner(root);
    expect(second.planTorchPreinstall('nvidia', 'win32').url).toBe('https://two.invalid/b');
  });

  it('(f) does not hand back a stale module for a helper the entry files import', async () => {
    const { root, scripts } = fakeCandidate();
    const packagesPath = join(scripts, 'cuda-packages.mjs');
    const real = readFileSync(packagesPath, 'utf8');
    expect(real).toContain('whl/cu132');
    const first = await loadCandidatePlanner(root);
    const index = (p: typeof first) => (p.planTorchPreinstall('nvidia', 'win32').wheels as string[]).at(-1);
    expect(index(first)).toContain('whl/cu132');
    writeFileSync(packagesPath, real.replaceAll('whl/cu132', 'whl/cu999'));
    const second = await loadCandidatePlanner(root);
    expect(index(second)).toContain('whl/cu999');
  });
});

/* ---- cross-release contract: older releases' apply.ts calls these functions (#5809) ---- */

import { assertPlansUnderstood, loadCandidatePlanner as loadReal } from './candidate-planner.js';

describe('the six planner functions: result vocabulary the running apply.ts understands', () => {
  const PROFILES = ['nvidia', 'amd', 'apple', 'cpu'];
  const PLATFORMS = ['win32', 'linux', 'darwin'];

  it('real planners return only torch install / install-index / skip and ORT swap / skip, with their fields', async () => {
    const { root } = fakeCandidate();
    const p = await loadReal(root);
    const torchActions = new Set<string>();
    const ortActions = new Set<string>();
    for (const profile of PROFILES) {
      for (const platform of PLATFORMS) {
        const torch = p.planTorchPreinstall(profile, platform);
        const ort = p.planOrtSwap(profile, platform);
        torchActions.add(torch.action);
        ortActions.add(ort.action);
        expect(['install', 'install-index', 'skip']).toContain(torch.action);
        if (torch.action === 'install') expect(Array.isArray(torch.wheels) && (torch.wheels as string[]).length > 0).toBe(true);
        if (torch.action === 'install-index') expect(typeof torch.url).toBe('string');
        expect(['swap', 'skip']).toContain(ort.action);
        if (ort.action === 'swap') {
          expect(Array.isArray(ort.steps) && ort.steps.every((s) => Array.isArray(s))).toBe(true);
          expect((ort as { marker?: { action?: string } }).marker?.action).toBe('write');
        }
        expect(() => assertPlansUnderstood(p, profile, platform)).not.toThrow();
        // the marker functions accept the plan they were given without throwing on a missing venv
        expect(typeof p.ortRepairSteps(ort, 0)).toBe('object');
      }
    }
    expect([...torchActions].sort()).toEqual(['install', 'install-index', 'skip']);
    expect([...ortActions].sort()).toEqual(['skip', 'swap']);
    expect(typeof p.resolveInstallProfile({ envOverride: 'cpu', stampProfile: null, platform: 'linux' })).toBe('string');
    expect(PROFILES).toContain(p.resolveInstallProfile({ envOverride: 'nvidia', stampProfile: null, platform: 'win32' }));
  });
});
