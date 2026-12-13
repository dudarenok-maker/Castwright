/* #5809 — loadCandidatePlanner reads the install recipe from the candidate
   release dir, fails loudly, and never falls back to the running release. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, copyFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Nothing may probe a GPU through execSync (#4451).
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execSync: vi.fn(() => ''),
}));

import { loadCandidatePlanner, CandidatePlannerError } from './candidate-planner.js';
// @ts-expect-error — standalone install scripts ship no .d.ts.
import { planTorchPreinstall as realPlanTorch } from '../../tts-sidecar/scripts/install-torch.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const REAL_SCRIPTS = join(here, '..', '..', 'tts-sidecar', 'scripts');
const REAL_IS_MAIN = join(here, '..', '..', '..', 'scripts', 'lib', 'is-main-module.mjs');
const FILES = ['accelerator-profile.mjs', 'install-torch.mjs', 'install-ort.mjs'] as const;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeCandidate(): { root: string; scripts: string } {
  const root = mkdtempSync(join(tmpdir(), 'cand-'));
  dirs.push(root);
  const scripts = join(root, 'server', 'tts-sidecar', 'scripts');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
  for (const f of FILES) copyFileSync(join(REAL_SCRIPTS, f), join(scripts, f));
  copyFileSync(REAL_IS_MAIN, join(root, 'scripts', 'lib', 'is-main-module.mjs'));
  return { root, scripts };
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

  it('(f) does not hand back a stale module on a second load', async () => {
    const { root, scripts } = fakeCandidate();
    writeFileSync(join(scripts, 'install-torch.mjs'), torchWith('https://one.invalid/a'));
    const first = await loadCandidatePlanner(root);
    expect(first.planTorchPreinstall('nvidia', 'win32').url).toBe('https://one.invalid/a');
    writeFileSync(join(scripts, 'install-torch.mjs'), torchWith('https://two.invalid/b'));
    const second = await loadCandidatePlanner(root);
    expect(second.planTorchPreinstall('nvidia', 'win32').url).toBe('https://two.invalid/b');
  });
});
