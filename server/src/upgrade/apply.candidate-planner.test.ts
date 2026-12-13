/* #5809 step 2 — the in-app upgrade loads the CANDIDATE release's install planner
   as its own named step, fails loudly there, and takes the install profile from it. */

import { describe, it, expect, vi, afterEach } from 'vitest';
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

import { resolveRequired } from '../../tts-sidecar/scripts/venv-migration.mjs';
import { applyUpgrade, createApplySteps, type ApplyContext, type ApplySteps } from './apply.js';
import { CandidatePlannerError } from './candidate-planner.js';
import { installCandidatePlanner } from './test-support/candidate-fixture.js';

const ORIGINAL_ACCELERATOR = process.env.ACCELERATOR;
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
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
