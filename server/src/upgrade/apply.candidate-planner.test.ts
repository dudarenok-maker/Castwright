/* #5809 step 2 — the in-app upgrade loads the CANDIDATE release's install planner
   as its own named step, fails loudly there, and takes the install profile from it. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Nothing may probe a GPU through execSync (#4451).
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execSync: vi.fn(() => ''),
}));

// Record which profile resolveRequired is asked for; everything else stays real.
vi.mock('../../tts-sidecar/scripts/venv-migration.mjs', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../tts-sidecar/scripts/venv-migration.mjs')>();
  return {
    ...orig,
    resolveRequired: vi.fn((_dir: string, profile: string) => ({ pythonTag: 'cp312', profile, reqHash: 'h' })),
  };
});

import { resolveRequired, writeStamp } from '../../tts-sidecar/scripts/venv-migration.mjs';
import { applyUpgrade, createApplySteps, type ApplyContext, type ApplySteps } from './apply.js';
import { CandidatePlannerError } from './candidate-planner.js';
import { installCandidatePlanner } from './test-support/candidate-fixture.js';

const ORIGINAL_ACCELERATOR = process.env.ACCELERATOR;
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  vi.mocked(resolveRequired).mockClear();
  if (ORIGINAL_ACCELERATOR === undefined) delete process.env.ACCELERATOR;
  else process.env.ACCELERATOR = ORIGINAL_ACCELERATOR;
});

const LAN_SENTENCE = "The new version's install recipe could not be loaded. See the server log for details.";

function ctx(): ApplyContext {
  return {
    installRoot: '/install',
    releasesDir: '/install/releases',
    stagedZipPath: '/install/.upgrade-staging/incoming.zip',
    topDir: 'castwright-v1.6.0',
    candidateVersion: '1.6.0',
    runningVersion: '1.5.0',
    oldPid: 4242,
  };
}

function fakeSteps(calls: string[], over: Partial<ApplySteps> = {}): ApplySteps {
  const rec = <A extends unknown[]>(name: string) => vi.fn(async (..._a: A) => void calls.push(name));
  return {
    rmDir: vi.fn(async () => {}),
    exists: vi.fn(() => false),
    extract: rec('extract'),
    npmCi: rec('npmCi'),
    loadPlanner: vi.fn(async (_d: string) => void calls.push('loadPlanner')),
    pipInstall: rec('pipInstall'),
    readReqHash: vi.fn(() => 'hash-old'),
    writeReqHash: vi.fn(),
    readStamp: vi.fn(() => ({ pythonTag: 'cp312', profile: 'nvidia', reqHash: 'whatever' })),
    resolveRequired: vi.fn(() => {
      calls.push('resolveRequired');
      return { pythonTag: 'cp312', profile: 'nvidia', reqHash: 'req-hash' };
    }),
    flipPointer: rec('flipPointer'),
    spawnRestarter: vi.fn(),
    ...over,
  };
}

function fakeRelease(): string {
  const rel = mkdtempSync(join(tmpdir(), 'cand-plan-'));
  dirs.push(rel);
  installCandidatePlanner(rel);
  return rel;
}

const scriptsOf = (rel: string) => join(rel, 'server', 'tts-sidecar', 'scripts');

/** Overwrite the candidate's resolveInstallProfile so it answers `sentinel`. */
function withSentinelProfile(rel: string, sentinel: string): void {
  const file = join(scriptsOf(rel), 'accelerator-profile.mjs');
  const real = readFileSync(file, 'utf8').replace('export function resolveInstallProfile(', 'function realResolveInstallProfile(');
  writeFileSync(file, `${real}\nexport const resolveInstallProfile = () => '${sentinel}';\n`);
}

function realSteps() {
  const run = vi.fn(async () => {});
  const steps = createApplySteps(
    { venvDir: join(tmpdir(), 'cand-plan-nonexistent-venv'), log: () => {} },
    { run, markerDel: () => {}, markerWrite: () => {} },
  );
  return { steps, run };
}

/** Real createApplySteps members for loadPlanner, everything else faked. */
function applyWith(real: ApplySteps, calls: string[]): ApplySteps {
  return fakeSteps(calls, { loadPlanner: real.loadPlanner });
}

describe('applyUpgrade: load-planner step', () => {
  it('(a) loads the planner once, after npmCi and before resolveRequired, with the candidate dir', async () => {
    const calls: string[] = [];
    const steps = fakeSteps(calls);
    const res = await applyUpgrade(ctx(), steps);
    expect(res.ok).toBe(true);
    expect(steps.loadPlanner).toHaveBeenCalledTimes(1);
    expect(steps.loadPlanner).toHaveBeenCalledWith(join('/install/releases', 'v1.6.0'));
    expect(calls.slice(0, 4)).toEqual(['extract', 'npmCi', 'loadPlanner', 'resolveRequired']);
  });

  it('(b) a load failure fails loudly at that step, with a path-free LAN sentence and cleanup', async () => {
    const calls: string[] = [];
    const steps = fakeSteps(calls, {
      exists: vi.fn(() => true),
      loadPlanner: vi.fn(async () => {
        throw new Error('Cannot find module C:\\secret\\path\\install-torch.mjs');
      }),
    });
    const res = await applyUpgrade(ctx(), steps);
    expect(res.ok).toBe(false);
    expect(res.phase).toBe('load-planner');
    expect(res.error).toContain('Cannot find module C:\\secret\\path\\install-torch.mjs');
    expect(res.errorLan).toBe(LAN_SENTENCE);
    expect(res.errorLan).not.toContain('secret');
    expect(res.errorLan).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(steps.resolveRequired).not.toHaveBeenCalled();
    expect(steps.pipInstall).not.toHaveBeenCalled();
    expect(steps.flipPointer).not.toHaveBeenCalled();
    expect(steps.spawnRestarter).not.toHaveBeenCalled();
    expect(steps.rmDir).toHaveBeenLastCalledWith(join('/install/releases', 'v1.6.0')); // cleanup ran
  });

  it('(c) real loader, module absent: rejects with CandidatePlannerError and fails at load-planner', async () => {
    const rel = fakeRelease();
    rmSync(join(scriptsOf(rel), 'install-ort.mjs'));
    const { steps } = realSteps();
    await expect(steps.loadPlanner(rel)).rejects.toBeInstanceOf(CandidatePlannerError);

    // through applyUpgrade: the real loader reads the candidate dir under ctx.releasesDir
    const releasesDir = mkdtempSync(join(tmpdir(), 'cand-plan-releases-'));
    dirs.push(releasesDir);
    const candidate = join(releasesDir, 'v1.6.0');
    installCandidatePlanner(candidate);
    rmSync(join(scriptsOf(candidate), 'install-ort.mjs'));
    const calls: string[] = [];
    const res = await applyUpgrade({ ...ctx(), releasesDir }, applyWith(realSteps().steps, calls));
    expect(res.ok).toBe(false);
    expect(res.phase).toBe('load-planner');
    expect(res.errorLan).toBe(LAN_SENTENCE);
    expect(res.errorLan).not.toContain('install-ort');
  });

  it('(d) real loader, export absent: names the missing export; phase load-planner', async () => {
    const rel = fakeRelease();
    writeFileSync(join(scriptsOf(rel), 'install-torch.mjs'), 'export const somethingElse = () => 1;\n');
    const { steps } = realSteps();
    const err = await steps.loadPlanner(rel).catch((e) => e);
    expect(err).toBeInstanceOf(CandidatePlannerError);
    expect(err.message).toContain('planTorchPreinstall');

    const releasesDir = mkdtempSync(join(tmpdir(), 'cand-plan-releases-'));
    dirs.push(releasesDir);
    const candidate = join(releasesDir, 'v1.6.0');
    installCandidatePlanner(candidate);
    writeFileSync(join(scriptsOf(candidate), 'install-torch.mjs'), 'export const somethingElse = () => 1;\n');
    const res = await applyUpgrade({ ...ctx(), releasesDir }, applyWith(realSteps().steps, []));
    expect(res.ok).toBe(false);
    expect(res.phase).toBe('load-planner');
    expect(res.error).toContain('planTorchPreinstall');
    expect(res.errorLan).toBe(LAN_SENTENCE);
  });

  it('(h) phase is restored: a resolveRequired throw after a good load reports npm-ci', async () => {
    const steps = fakeSteps([], {
      resolveRequired: vi.fn(() => {
        throw new Error('overlay missing');
      }),
    });
    const res = await applyUpgrade(ctx(), steps);
    expect(steps.loadPlanner).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(false);
    expect(res.phase).toBe('npm-ci');
  });
});

describe('createApplySteps: the profile comes from the candidate', () => {
  it('(e) resolveRequired is asked for the candidate planner’s profile, not the running release’s', async () => {
    process.env.ACCELERATOR = 'cpu'; // the running release's function would answer 'cpu'
    const rel = fakeRelease();
    withSentinelProfile(rel, 'candidate-sentinel');
    const { steps } = realSteps();
    await steps.loadPlanner(rel);
    steps.resolveRequired(join(rel, 'server', 'tts-sidecar'));
    expect(resolveRequired).toHaveBeenCalledTimes(1);
    expect(vi.mocked(resolveRequired).mock.calls[0][1]).toBe('candidate-sentinel');
  });

  it('(f) not loaded is an error, never a fallback', async () => {
    process.env.ACCELERATOR = 'cpu';
    const rel = fakeRelease();
    const { steps, run } = realSteps();
    expect(() => steps.resolveRequired(join(rel, 'server', 'tts-sidecar'))).toThrow('install planner not loaded');
    await expect(steps.pipInstall(rel)).rejects.toThrow('install planner not loaded');
    expect(run).not.toHaveBeenCalled();
    expect(resolveRequired).not.toHaveBeenCalled();
  });

  it('(g) a reload resets the profile memo', async () => {
    const relA = fakeRelease();
    withSentinelProfile(relA, 'sentinel-A');
    const relB = fakeRelease();
    withSentinelProfile(relB, 'sentinel-B');
    const { steps } = realSteps();
    await steps.loadPlanner(relA);
    steps.resolveRequired(join(relA, 'server', 'tts-sidecar'));
    await steps.loadPlanner(relB);
    steps.resolveRequired(join(relB, 'server', 'tts-sidecar'));
    const profiles = vi.mocked(resolveRequired).mock.calls.map((c) => c[1]);
    expect(profiles).toEqual(['sentinel-A', 'sentinel-B']);
  });
});

/* ---- step 3: torch / ORT planners and ORT markers come from the candidate ---- */

import { mkdirSync } from 'node:fs';
// @ts-expect-error — standalone install script ships no .d.ts.
import { TORCH_CUDA_INDEX } from '../../tts-sidecar/scripts/cuda-packages.mjs';

const MARKER_CALLS = '__markerCalls';

afterEach(() => {
  delete (globalThis as Record<string, unknown>)[MARKER_CALLS];
});

function pipHarness(profile: string, depsOver: Record<string, unknown> = {}) {
  process.env.ACCELERATOR = profile;
  const calls: string[][] = [];
  const run = vi.fn(async (_py: string, args: string[]) => {
    calls.push(args);
  });
  const steps = createApplySteps(
    { venvDir: join(tmpdir(), 'cand-plan-nonexistent-venv'), log: () => {} },
    { run, holdSidecar: (fn: () => Promise<unknown>) => fn(), ...depsOver } as never,
  );
  const rel = fakeRelease();
  const req = join(scriptsOf(rel), '..', 'requirements');
  mkdirSync(req, { recursive: true });
  for (const f of ['nvidia-cuda.txt', 'cpu.txt', 'amd-rocm.txt', 'amd-rocm-win.txt']) {
    writeFileSync(join(req, f), '-r base.txt\ntorch==2.99.0\ntorchaudio==2.99.0\nfoo>=1\n');
  }
  return { steps, run, calls, rel };
}

const flat = (calls: string[][]) => calls.map((c) => c.join(' '));

/** Append `export` overrides to a candidate module (later `export const` cannot clash: rename the original). */
function overrideExport(rel: string, file: string, name: string, body: string): void {
  const p = join(scriptsOf(rel), file);
  const src = readFileSync(p, 'utf8').replace(`export function ${name}(`, `function real_${name}(`);
  writeFileSync(p, `${src}\nexport const ${name} = ${body};\n`);
}

describe('createApplySteps: planners come from the candidate', () => {
  it('(a) torch index URL is the candidate planner’s', async () => {
    const realUrl = TORCH_CUDA_INDEX as string;
    expect(realUrl).not.toBe('https://candidate.invalid/cu999');
    const h = pipHarness('nvidia', { markerDel: () => {}, markerWrite: () => {} });
    overrideExport(h.rel, 'install-torch.mjs', 'planTorchPreinstall',
      "() => ({ action: 'install-index', url: 'https://candidate.invalid/cu999' })");
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    const lines = flat(h.calls);
    const torchCall = h.calls.find((c) => c.includes('torch==2.99.0') && c.includes('--index-url'));
    expect(torchCall).toBeDefined();
    expect(torchCall!.slice(-2)).toEqual(['--index-url', 'https://candidate.invalid/cu999']);
    expect(lines.some((l) => l.includes(realUrl))).toBe(false);
  });

  it('(b) AMD wheels are the candidate planner’s', async () => {
    const h = pipHarness('amd', { markerDel: () => {}, markerWrite: () => {} });
    overrideExport(h.rel, 'install-torch.mjs', 'planTorchPreinstall',
      "() => ({ action: 'install', wheels: ['https://candidate.invalid/rocm-torch.whl'] })");
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    expect(h.calls[0]).toEqual(['-m', 'pip', 'install', '--no-cache-dir', 'https://candidate.invalid/rocm-torch.whl']);
  });

  it('(c) the ORT plan is the candidate’s; a failed step asks whether ORT loads and calls no ortRepairSteps (#6170)', async () => {
    let loads = true;
    const h = pipHarness('nvidia', { markerDel: () => {}, markerWrite: () => {}, ortLoads: async () => loads });
    overrideExport(h.rel, 'install-ort.mjs', 'planOrtSwap',
      "() => ({ action: 'swap', steps: [['uninstall','-y','cand-ort'], ['install','cand-ort-gpu==9.9']] })");
    overrideExport(h.rel, 'install-ort.mjs', 'ortRepairSteps',
      "() => [['install','cand-ort-gpu==9.9','--repair-sentinel']]");
    h.run.mockImplementation(async (_py: string, args: string[]) => {
      h.calls.push(args);
      if (args.includes('cand-ort-gpu==9.9')) throw new Error('step two failed');
    });
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    expect(flat(h.calls).slice(-2)).toEqual(['-m pip uninstall -y cand-ort', '-m pip install cand-ort-gpu==9.9']);

    loads = false;
    h.calls.length = 0;
    await expect(h.steps.pipInstall(h.rel)).rejects.toThrow('step two failed');
    expect(flat(h.calls).slice(-2)).toEqual([
      '-m pip install cand-ort-gpu==9.9',
      '-m pip install --force-reinstall --no-deps onnxruntime',
    ]);
    expect(flat(h.calls).some((l) => l.includes('--repair-sentinel'))).toBe(false);
  });

  it('(d) markers default to the candidate’s functions (delete first, write last); injected seams still win', async () => {
    const h = pipHarness('nvidia');
    overrideExport(h.rel, 'install-ort.mjs', 'planOrtSwap', "() => ({ action: 'swap', steps: [['install','x']] })");
    overrideExport(h.rel, 'install-ort.mjs', 'applyOrtMarkerDelete',
      "() => { (globalThis.__markerCalls ??= []).push('delete'); }");
    overrideExport(h.rel, 'install-ort.mjs', 'applyOrtMarkerWrite',
      "() => { (globalThis.__markerCalls ??= []).push('write'); }");
    h.run.mockImplementation(async (_py: string, args: string[]) => {
      ((globalThis as Record<string, unknown>)[MARKER_CALLS] ??= [] as string[]);
      ((globalThis as Record<string, unknown>)[MARKER_CALLS] as string[]).push(`pip ${args.join(' ')}`);
    });
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    const seen = (globalThis as Record<string, unknown>)[MARKER_CALLS] as string[];
    expect(seen[0]).toBe('delete');
    expect(seen[seen.length - 1]).toBe('write');
    expect(seen.filter((s) => s === 'delete')).toHaveLength(1);

    // injected seams win over the candidate's
    delete (globalThis as Record<string, unknown>)[MARKER_CALLS];
    const del = vi.fn();
    const wr = vi.fn();
    const h2 = pipHarness('nvidia', { markerDel: del, markerWrite: wr });
    overrideExport(h2.rel, 'install-ort.mjs', 'planOrtSwap', "() => ({ action: 'swap', steps: [['install','x']] })");
    overrideExport(h2.rel, 'install-ort.mjs', 'applyOrtMarkerDelete',
      "() => { (globalThis.__markerCalls ??= []).push('delete'); }");
    await h2.steps.loadPlanner(h2.rel);
    await h2.steps.pipInstall(h2.rel);
    expect(del).toHaveBeenCalledTimes(1);
    expect(wr).toHaveBeenCalledTimes(1);
    expect((globalThis as Record<string, unknown>)[MARKER_CALLS]).toBeUndefined();
  });
});

/* ---- an action the running apply.ts does not know fails at load-planner, never silently skips ---- */

describe('createApplySteps: a plan action this release does not understand is refused at load-planner', () => {
  const REFUSED = 'candidate planner returned a plan this release does not understand';
  const REFUSED_NO_TORCH_PINS =
    'candidate requirements overlay has no top-level torch/torchaudio pins this release can act on';

  /** A candidate whose torch plan is `install-index`, the only kind that reads the overlay. */
  const planFromIndex = (rel: string) =>
    overrideExport(rel, 'install-torch.mjs', 'planTorchPreinstall',
      "() => ({ action: 'install-index', url: 'https://candidate.invalid/cu999' })");

  it('(a) an unknown torch action on nvidia rejects at loadPlanner; pip never runs', async () => {
    const h = pipHarness('nvidia', { markerDel: () => {}, markerWrite: () => {} });
    overrideExport(h.rel, 'install-torch.mjs', 'planTorchPreinstall',
      "() => ({ action: 'install-index-v2', url: 'https://candidate.invalid/cu130' })");
    overrideExport(h.rel, 'install-ort.mjs', 'planOrtSwap',
      "() => ({ action: 'swap-v2', steps: [['install','x']] })");
    const err = await h.steps.loadPlanner(h.rel).catch((e) => e);
    expect(err).toBeInstanceOf(CandidatePlannerError);
    expect(err.message).toBe(REFUSED);
    expect(h.run).not.toHaveBeenCalled();
  });

  it('(b) an unknown ORT action rejects at loadPlanner', async () => {
    const h = pipHarness('nvidia', { markerDel: () => {}, markerWrite: () => {} });
    overrideExport(h.rel, 'install-ort.mjs', 'planOrtSwap',
      "() => ({ action: 'swap-v2', steps: [['install','x']] })");
    await expect(h.steps.loadPlanner(h.rel)).rejects.toThrow(REFUSED);
  });

  it.each([
    ['install-index without a url', 'install-torch.mjs', 'planTorchPreinstall', "() => ({ action: 'install-index' })"],
    ['install without wheels', 'install-torch.mjs', 'planTorchPreinstall', "() => ({ action: 'install', wheels: [] })"],
    ['swap without steps', 'install-ort.mjs', 'planOrtSwap', "() => ({ action: 'swap' })"],
    ['a non-object plan', 'install-torch.mjs', 'planTorchPreinstall', '() => undefined'],
  ])('(c) %s rejects at loadPlanner', async (_label, file, name, body) => {
    const h = pipHarness('nvidia', { markerDel: () => {}, markerWrite: () => {} });
    overrideExport(h.rel, file, name, body);
    await expect(h.steps.loadPlanner(h.rel)).rejects.toThrow(REFUSED);
  });

  it('(d) through applyUpgrade: phase load-planner, LAN sentence, no pip, no flip', async () => {
    process.env.ACCELERATOR = 'nvidia';
    const releasesDir = mkdtempSync(join(tmpdir(), 'cand-plan-releases-'));
    dirs.push(releasesDir);
    const candidate = join(releasesDir, 'v1.6.0');
    installCandidatePlanner(candidate);
    overrideExport(candidate, 'install-torch.mjs', 'planTorchPreinstall',
      "() => ({ action: 'install-index-v2', url: 'https://candidate.invalid/cu130' })");
    const run = vi.fn(async () => {});
    const real = createApplySteps(
      { venvDir: join(tmpdir(), 'cand-plan-nonexistent-venv'), log: () => {} },
      { run, markerDel: () => {}, markerWrite: () => {} },
    );
    const calls: string[] = [];
    const steps = fakeSteps(calls, { loadPlanner: real.loadPlanner, pipInstall: real.pipInstall });
    const res = await applyUpgrade({ ...ctx(), releasesDir }, steps);
    expect(res.ok).toBe(false);
    expect(res.phase).toBe('load-planner');
    expect(res.errorLan).toBe(LAN_SENTENCE);
    expect(run).not.toHaveBeenCalled();
    expect(steps.flipPointer).not.toHaveBeenCalled();
  });

  it('(f) an install-index plan whose overlay has no top-level torch pins rejects at loadPlanner; pip never runs', async () => {
    const h = pipHarness('nvidia', { markerDel: () => {}, markerWrite: () => {} });
    planFromIndex(h.rel);
    const req = join(scriptsOf(h.rel), '..', 'requirements');
    writeFileSync(join(req, 'nvidia-cuda.txt'), '-r base.txt\n-r torch-cuda.txt\nqwen-tts==0.1\n');
    writeFileSync(join(req, 'torch-cuda.txt'), 'torch==2.12.0\ntorchaudio==2.12.0\n');
    const err = await h.steps.loadPlanner(h.rel).catch((e) => e);
    expect(err).toBeInstanceOf(CandidatePlannerError);
    expect(err.message).toBe(REFUSED_NO_TORCH_PINS);
    expect(err.message).not.toContain(h.rel);
    expect(h.run).not.toHaveBeenCalled();
  });

  it('(h) an unreadable overlay is its own failure, not "no top-level pins"; path-free; pip never runs', async () => {
    const h = pipHarness('nvidia', { markerDel: () => {}, markerWrite: () => {} });
    planFromIndex(h.rel);
    rmSync(join(scriptsOf(h.rel), '..', 'requirements', 'nvidia-cuda.txt'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = await h.steps.loadPlanner(h.rel).catch((e) => e);
    expect(err).toBeInstanceOf(CandidatePlannerError);
    expect(err.message).toBe('candidate requirements overlay could not be read');
    expect(err.message).not.toContain(h.rel);
    expect(warn.mock.calls.flat().join(' ')).toContain('nvidia-cuda.txt'); // the raw error is logged
    warn.mockRestore();
    expect(h.run).not.toHaveBeenCalled();
  });

  it('(g) only the effective profile’s plan is checked: a malformed amd plan is refused on amd, not on nvidia', async () => {
    const bad = "(p) => (p === 'amd' ? { action: 'install-v2' } : { action: 'skip' })";
    const amd = pipHarness('amd', { markerDel: () => {}, markerWrite: () => {} });
    overrideExport(amd.rel, 'install-torch.mjs', 'planTorchPreinstall', bad);
    await expect(amd.steps.loadPlanner(amd.rel)).rejects.toThrow(REFUSED);
    const nv = pipHarness('nvidia', { markerDel: () => {}, markerWrite: () => {} });
    overrideExport(nv.rel, 'install-torch.mjs', 'planTorchPreinstall', bad);
    await expect(nv.steps.loadPlanner(nv.rel)).resolves.toBeUndefined();
  });

  it('(e) the real candidate planners are accepted for every profile', async () => {
    for (const profile of ['nvidia', 'amd', 'apple', 'cpu']) {
      const h = pipHarness(profile, { markerDel: () => {}, markerWrite: () => {} });
      await expect(h.steps.loadPlanner(h.rel)).resolves.toBeUndefined();
    }
  });
});

/* ---- #6319: the candidate's driver check stops the upgrade before any pip call ---- */

describe('createApplySteps: an old NVIDIA driver', () => {
  const SENTENCE =
    'Your NVIDIA driver is version 572.16. This release needs version 580 or newer. ' +
    'Update the driver, then try again. The voice engine was not changed.';

  it('loadPlanner rejects with the sentence, before any pip call', async () => {
    const h = pipHarness('nvidia', { markerDel: () => {}, markerWrite: () => {} });
    overrideExport(h.rel, 'nvidia-driver.mjs', 'readNvidiaDriver', "() => '572.16'");
    await expect(h.steps.loadPlanner(h.rel)).rejects.toThrow(SENTENCE);
    expect(h.run).not.toHaveBeenCalled();
  });
});

/* ---- #6562: the candidate's Mac check stops the upgrade before any pip call ---- */

describe('createApplySteps: an unsupported Mac', () => {
  const SENTENCE =
    "This Mac's macOS is older than version 14, which this release needs. " +
    'Update macOS, then try again. The voice engine was not changed.';

  it('loadPlanner rejects with the sentence, before any pip call', async () => {
    const h = pipHarness('apple', { markerDel: () => {}, markerWrite: () => {} });
    overrideExport(h.rel, 'mac-support.mjs', 'macRefusal', `() => ${JSON.stringify(SENTENCE)}`);
    await expect(h.steps.loadPlanner(h.rel)).rejects.toThrow(SENTENCE);
    expect(h.run).not.toHaveBeenCalled();
  });
});

/* ---- #6340: an in-app update to the new AMD torch installs it, or stops before pip ---- */

describe('createApplySteps: AMD on Windows, the real candidate planners (#6340)', () => {
  const PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const ORIGINAL_VENV_DIR = process.env.SIDECAR_VENV_DIR;
  // 3 + 74 = 77 characters, one more than AMD's files allow.
  const LONG_VENV_DIR = `C:\\${'v'.repeat(74)}`;
  const SENTENCE =
    'The folder of the voice engine runtime has a path of 77 characters. ' +
    "AMD's files need 76 or fewer. Move Castwright to a folder with a shorter path, " +
    'or turn on long paths in Windows, then try again. The voice engine was not changed.';
  const REG_QUERY = 'reg query HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem /v LongPathsEnabled';

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { ...PLATFORM, value: 'win32' });
    delete process.env.SIDECAR_VENV_DIR;
    vi.mocked(execSync).mockClear();
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', PLATFORM);
    if (ORIGINAL_VENV_DIR === undefined) delete process.env.SIDECAR_VENV_DIR;
    else process.env.SIDECAR_VENV_DIR = ORIGINAL_VENV_DIR;
  });

  it("the first pip call installs AMD's torch from the planner's wheels list, in order", async () => {
    const h = pipHarness('amd', { markerDel: () => {}, markerWrite: () => {} });
    await h.steps.loadPlanner(h.rel);
    await h.steps.pipInstall(h.rel);
    expect(h.calls[0]).toEqual([
      '-m',
      'pip',
      'install',
      '--no-cache-dir',
      'torch[device-all]==2.11.0+rocm7.14.1',
      'torchaudio==2.11.0+rocm7.14.1',
      '--index-url',
      'https://repo.amd.com/rocm/whl-multi-arch',
      '--timeout',
      '120',
    ]);
  });

  it('a runtime folder of 77 characters: loadPlanner rejects with the sentence, and pip never runs', async () => {
    expect(LONG_VENV_DIR).toHaveLength(77);
    process.env.SIDECAR_VENV_DIR = LONG_VENV_DIR;
    const h = pipHarness('amd', { markerDel: () => {}, markerWrite: () => {} });
    await expect(h.steps.loadPlanner(h.rel)).rejects.toThrow(SENTENCE);
    expect(h.run).not.toHaveBeenCalled();
    // The candidate's own registry read reached the mock: no real `reg` decided this.
    expect(execSync).toHaveBeenCalledWith(REG_QUERY, expect.anything());
  });

  it('a runtime folder of 77 characters: applyUpgrade stops at load-planner and keeps the old release', async () => {
    process.env.ACCELERATOR = 'amd';
    process.env.SIDECAR_VENV_DIR = LONG_VENV_DIR;
    const releasesDir = mkdtempSync(join(tmpdir(), 'cand-plan-releases-'));
    dirs.push(releasesDir);
    installCandidatePlanner(join(releasesDir, 'v1.6.0'));
    const run = vi.fn(async () => {});
    const real = createApplySteps(
      { venvDir: join(tmpdir(), 'cand-plan-nonexistent-venv'), log: () => {} },
      { run, markerDel: () => {}, markerWrite: () => {} },
    );
    const steps = fakeSteps([], { loadPlanner: real.loadPlanner, pipInstall: real.pipInstall });
    const res = await applyUpgrade({ ...ctx(), releasesDir }, steps);
    expect(res.ok).toBe(false);
    expect(res.phase).toBe('load-planner');
    expect(res.error).toContain(SENTENCE);
    expect(res.errorLan).toBe(LAN_SENTENCE);
    expect(res.errorLan).not.toContain('vvvv');
    expect(run).not.toHaveBeenCalled();
    expect(steps.flipPointer).not.toHaveBeenCalled();
    expect(execSync).toHaveBeenCalledWith(REG_QUERY, expect.anything());
  });

  it('after a fallback to the CPU, the update installs the cpu requirements and does not ask for a reinstall', async () => {
    const venvDir = mkdtempSync(join(tmpdir(), 'cand-plan-fallback-venv-'));
    dirs.push(venvDir);
    writeStamp(venvDir, { pythonTag: 'cp312', profile: 'cpu', reqHash: 'old' });
    writeFileSync(
      join(venvDir, '.accelerator-fallback.json'),
      JSON.stringify({ requested: 'amd', effective: 'cpu', reason: 'card-unsupported' }),
    );
    process.env.ACCELERATOR = 'amd';
    process.env.SIDECAR_VENV_DIR = venvDir;
    const releasesDir = mkdtempSync(join(tmpdir(), 'cand-plan-releases-'));
    dirs.push(releasesDir);
    const candidate = join(releasesDir, 'v1.6.0');
    installCandidatePlanner(candidate);
    const req = join(scriptsOf(candidate), '..', 'requirements');
    mkdirSync(req, { recursive: true });
    for (const f of ['cpu.txt', 'amd-rocm.txt']) writeFileSync(join(req, f), 'foo>=1\n');
    const run = vi.fn(async (_py: string, _args: string[]) => {});
    const real = createApplySteps(
      { venvDir, log: () => {} },
      { run, markerDel: () => {}, markerWrite: () => {}, holdSidecar: (fn: () => Promise<unknown>) => fn() } as never,
    );
    const steps = fakeSteps([], {
      loadPlanner: real.loadPlanner,
      readStamp: real.readStamp,
      resolveRequired: real.resolveRequired,
      pipInstall: real.pipInstall,
    });

    const res = await applyUpgrade({ ...ctx(), releasesDir }, steps);

    expect(res.phase).not.toBe('needs-reinstall');
    expect(res.ok).toBe(true);
    expect(vi.mocked(resolveRequired).mock.calls.map((c) => c[1])).toEqual(['cpu']);
    const args = run.mock.calls.flatMap((c) => c[1]);
    expect(args.some((a) => a.endsWith('cpu.txt'))).toBe(true);
    expect(args.some((a) => a.endsWith('amd-rocm.txt') || a.includes('rocm'))).toBe(false);
  });
});
