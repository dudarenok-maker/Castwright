/* #4961 — the boot-time Coqui text-splitting auto-install trigger. Offline:
   probe / install / listening / installed-state are all injected. */

import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ensureCoquiTextSplitPackages,
  getCoquiExtrasNotice,
  _resetCoquiExtrasNotice,
  type CoquiExtrasDeps,
  type ProbeResult,
} from './coqui-extras-autoinstall.js';

let markerDir = '';
let markerFile = '';

function makeDeps(over: Partial<CoquiExtrasDeps> = {}) {
  // false = packages missing at boot; true = the post-install re-probe finds them.
  const probeFn = vi.fn<(verifyImport?: boolean) => Promise<boolean>>()
    .mockResolvedValueOnce(false)
    .mockResolvedValue(true);
  const installFn = vi.fn(async () => {});
  const deps: CoquiExtrasDeps = {
    repoRoot: '/repo',
    autoStart: true,
    coquiInstalledFn: () => true,
    sidecarListeningFn: async () => false,
    probeFn,
    installFn,
    markerFile,
    log: () => {},
    warn: () => {},
    ...over,
  };
  return { deps, probeFn, installFn };
}

beforeEach(() => {
  _resetCoquiExtrasNotice();
  markerDir = mkdtempSync(join(tmpdir(), 'coqui-extras-'));
  markerFile = join(markerDir, '.coqui-extras-check-failed.json');
});
afterEach(() => rmSync(markerDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe('ensureCoquiTextSplitPackages (#4961)', () => {
  it('installs once when Coqui is installed, the sidecar is down and the packages are missing', async () => {
    const { deps, installFn } = makeDeps();
    expect(await ensureCoquiTextSplitPackages(deps)).toBe('installed');
    expect(installFn).toHaveBeenCalledTimes(1);
    expect(getCoquiExtrasNotice()?.status).toBe('installed');
  });

  it('does nothing when the packages are already importable', async () => {
    const { deps, installFn } = makeDeps({ probeFn: vi.fn(async () => true) });
    expect(await ensureCoquiTextSplitPackages(deps)).toBe('present');
    expect(installFn).not.toHaveBeenCalled();
    expect(getCoquiExtrasNotice()).toBeNull();
  });

  it('does not probe or install when Coqui is not installed', async () => {
    const { deps, probeFn, installFn } = makeDeps({ coquiInstalledFn: () => false });
    expect(await ensureCoquiTextSplitPackages(deps)).toBe('skipped-no-coqui');
    expect(probeFn).not.toHaveBeenCalled();
    expect(installFn).not.toHaveBeenCalled();
  });

  it('does nothing when the server will not auto-start the sidecar (nothing retries until it is on)', async () => {
    const { deps, probeFn, installFn } = makeDeps({ autoStart: false });
    expect(await ensureCoquiTextSplitPackages(deps)).toBe('skipped-no-autostart');
    expect(probeFn).not.toHaveBeenCalled();
    expect(installFn).not.toHaveBeenCalled();
  });

  it('never touches the venv while a sidecar is already listening (it holds the DLLs)', async () => {
    const { deps, probeFn, installFn } = makeDeps({ sidecarListeningFn: async () => true });
    expect(await ensureCoquiTextSplitPackages(deps)).toBe('skipped-sidecar-running');
    expect(probeFn).not.toHaveBeenCalled();
    expect(installFn).not.toHaveBeenCalled();
  });

  it('a failed install resolves (never rejects), leaves a failed notice, and Coqui is untouched', async () => {
    const warn = vi.fn();
    const { deps } = makeDeps({
      installFn: vi.fn(async () => {
        throw new Error('pip exploded');
      }),
      warn,
    });
    await expect(ensureCoquiTextSplitPackages(deps)).resolves.toBe('failed');
    const n = getCoquiExtrasNotice();
    expect(n?.status).toBe('failed');
    expect(n?.message).toMatch(/Coqui still works/);
    expect(n?.message).not.toMatch(/pip exploded/); // raw error stays in the log
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('pip exploded'));
  });

  it('a probe that throws is contained (resolves failed, no install)', async () => {
    const { deps, installFn } = makeDeps({
      probeFn: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    await expect(ensureCoquiTextSplitPackages(deps)).resolves.toBe('failed');
    expect(installFn).not.toHaveBeenCalled();
  });

  it('re-probes with a real import after the install, and the boot probe is the cheap one (#4961 S2/M1)', async () => {
    const { deps, probeFn } = makeDeps();
    await ensureCoquiTextSplitPackages(deps);
    expect(probeFn).toHaveBeenCalledTimes(2);
    expect(probeFn.mock.calls[0][0]).toBeFalsy(); // boot gate: presence only
    expect(probeFn.mock.calls[1][0]).toBe(true); // post-install: full import
  });

  it('reports failed, not installed, when pip exits 0 but the packages still cannot be imported (#4961 S2)', async () => {
    const warn = vi.fn();
    const { deps, installFn } = makeDeps({
      probeFn: vi.fn(async () => false), // missing before AND after the install
      warn,
    });
    await expect(ensureCoquiTextSplitPackages(deps)).resolves.toBe('failed');
    expect(installFn).toHaveBeenCalledTimes(1);
    const n = getCoquiExtrasNotice();
    expect(n?.status).toBe('failed');
    expect(n?.message).not.toMatch(/installed\.$/);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('still'));
  });

  it('a post-install probe that throws or times out is failed too, never installed (#4961 S2)', async () => {
    const { deps } = makeDeps({
      probeFn: vi
        .fn<(verifyImport?: boolean) => Promise<boolean>>()
        .mockResolvedValueOnce(false)
        .mockRejectedValueOnce(new Error('probe timed out')),
    });
    await expect(ensureCoquiTextSplitPackages(deps)).resolves.toBe('failed');
    expect(getCoquiExtrasNotice()?.status).toBe('failed');
  });

  it('names the unimportable modules and the error in the check-failure warning (#4961 N2)', async () => {
    const warn = vi.fn();
    const { deps } = makeDeps({
      probeFn: vi
        .fn<(verifyImport?: boolean) => Promise<boolean | ProbeResult>>()
        .mockResolvedValueOnce(false)
        .mockResolvedValue({ ok: false, detail: 'missing or unimportable: sudachidict_core. exited with code 1. sudachidict_core: ImportError: boom' }),
      warn,
    });
    await ensureCoquiTextSplitPackages(deps);
    const line = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes('still cannot be imported'));
    expect(line).toContain('sudachidict_core');
    expect(line).toContain('ImportError: boom');
  });

  it('a failed post-install check leaves a marker; a clean one leaves none (#4961 N2)', async () => {
    const failing = makeDeps({ probeFn: vi.fn(async () => false) });
    await ensureCoquiTextSplitPackages(failing.deps);
    expect(existsSync(markerFile)).toBe(true);

    rmSync(markerFile);
    const ok = makeDeps();
    await expect(ensureCoquiTextSplitPackages(ok.deps)).resolves.toBe('installed');
    expect(existsSync(markerFile)).toBe(false);
  });

  it('with the marker present the next boot uses the real import probe, retries, and clears it on success (#4961 N2)', async () => {
    writeFileSync(markerFile, '{}');
    const probeFn = vi
      .fn<(verifyImport?: boolean) => Promise<boolean>>()
      .mockResolvedValueOnce(false) // boot: real probe still fails
      .mockResolvedValue(true); // post-install verify succeeds
    const { deps, installFn } = makeDeps({ probeFn });
    await expect(ensureCoquiTextSplitPackages(deps)).resolves.toBe('installed');
    expect(probeFn.mock.calls[0][0]).toBe(true); // NOT the cheap presence gate
    expect(installFn).toHaveBeenCalledTimes(1);
    expect(existsSync(markerFile)).toBe(false);
  });

  it('the retry after a failed check force-reinstalls; a first-time install does not (#4961)', async () => {
    const first = makeDeps();
    await ensureCoquiTextSplitPackages(first.deps);
    expect(first.installFn).toHaveBeenCalledWith({ forceReinstall: false });

    writeFileSync(markerFile, '{}');
    const probeFn = vi.fn<(verifyImport?: boolean) => Promise<boolean>>().mockResolvedValueOnce(false).mockResolvedValue(true);
    const retry = makeDeps({ probeFn });
    await ensureCoquiTextSplitPackages(retry.deps);
    expect(retry.installFn).toHaveBeenCalledWith({ forceReinstall: true });
  });

  it('an install killed by shutdown logs no "install failed", sets no failed notice and writes no marker (#4961 N6)', async () => {
    const warn = vi.fn();
    let down = false;
    const installFn = vi.fn(async () => {
      down = true; // shutdown began while the install ran; the reaper then killed it
      throw new Error('install-coqui --extras-only exited with code 1.');
    });
    const { deps } = makeDeps({ installFn, warn, isShuttingDown: () => down });
    await expect(ensureCoquiTextSplitPackages(deps)).resolves.toBe('skipped-shutdown');
    expect(warn).not.toHaveBeenCalled();
    expect(getCoquiExtrasNotice()?.status).not.toBe('failed');
    expect(existsSync(markerFile)).toBe(false);
  });

  it('an install that fails while the server is NOT shutting down still logs and reports failed (#4961 N6)', async () => {
    const warn = vi.fn();
    const installFn = vi.fn(async () => {
      throw new Error('pip failed');
    });
    const { deps } = makeDeps({ installFn, warn, isShuttingDown: () => false });
    await expect(ensureCoquiTextSplitPackages(deps)).resolves.toBe('failed');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('install failed: pip failed'));
    expect(getCoquiExtrasNotice()?.status).toBe('failed');
  });

  it('with the marker present and the real probe now passing, clears the marker without installing (#4961 N2)', async () => {
    writeFileSync(markerFile, '{}');
    const probeFn = vi.fn(async () => true);
    const { deps, installFn } = makeDeps({ probeFn });
    await expect(ensureCoquiTextSplitPackages(deps)).resolves.toBe('present');
    expect(probeFn).toHaveBeenCalledWith(true);
    expect(installFn).not.toHaveBeenCalled();
    expect(existsSync(markerFile)).toBe(false);
  });

  it('with the marker present and the install still unverifiable, the marker stays (#4961 N2)', async () => {
    writeFileSync(markerFile, '{}');
    const { deps } = makeDeps({ probeFn: vi.fn(async () => false) });
    await expect(ensureCoquiTextSplitPackages(deps)).resolves.toBe('failed');
    expect(existsSync(markerFile)).toBe(true);
  });

  it('shows an installing notice while the install runs', async () => {
    let during: string | undefined;
    const { deps } = makeDeps({
      installFn: vi.fn(async () => {
        during = getCoquiExtrasNotice()?.status;
      }),
    });
    await ensureCoquiTextSplitPackages(deps);
    expect(during).toBe('installing');
  });
});

/* #4961 M2 — the DEFAULT probe/install command lines. Everything above injects
   probeFn/installFn, so dropping `--extras-only` (which would run the FULL installer
   at boot), a wrong script path or a wrong python would otherwise go unnoticed. */
describe('default probe and install command lines (#4961 M2)', () => {
  const savedVenv = process.env.SIDECAR_VENV_DIR;
  beforeEach(() => {
    process.env.SIDECAR_VENV_DIR = join('/', 'versioned', 'venv');
  });
  afterEach(() => {
    if (savedVenv === undefined) delete process.env.SIDECAR_VENV_DIR;
    else process.env.SIDECAR_VENV_DIR = savedVenv;
  });

  function recordingSpawn(exitCode: number | ((n: number) => number)) {
    const calls: { cmd: string; args: readonly string[]; opts: unknown }[] = [];
    const spawnFn = vi.fn((cmd: string, args: readonly string[], opts?: unknown) => {
      const n = calls.push({ cmd, args, opts });
      const proc = new EventEmitter() as unknown as ChildProcess & EventEmitter;
      (proc as unknown as { stdout: EventEmitter }).stdout = new EventEmitter();
      (proc as unknown as { stderr: EventEmitter }).stderr = new EventEmitter();
      setImmediate(() => proc.emit('close', typeof exitCode === 'function' ? exitCode(n) : exitCode));
      return proc;
    });
    return { spawnFn, calls };
  }

  const py = () =>
    process.platform === 'win32'
      ? join('/', 'versioned', 'venv', 'Scripts', 'python.exe')
      : join('/', 'versioned', 'venv', 'bin', 'python');

  it('probes with the resolved venv python on text_split_deps.py, presence-only at boot', async () => {
    const { spawnFn, calls } = recordingSpawn(0);
    const out = await ensureCoquiTextSplitPackages({
      repoRoot: '/repo',
      autoStart: true,
      coquiInstalledFn: () => true,
      sidecarListeningFn: async () => false,
      spawnFn,
      log: () => {},
      warn: () => {},
    });
    expect(out).toBe('present');
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe(py());
    expect(calls[0].args).toEqual([join('/repo', 'server', 'tts-sidecar', 'text_split_deps.py')]);
    expect(calls[0].opts).toMatchObject({ cwd: '/repo' });
  });

  it('with the failed-check marker present the install argv carries --force-reinstall; without it, not (#4961)', async () => {
    const run = async (withMarker: boolean) => {
      if (withMarker) writeFileSync(markerFile, '{}');
      else rmSync(markerFile, { force: true });
      const { spawnFn, calls } = recordingSpawn((n) => (n === 1 ? 1 : 0));
      await ensureCoquiTextSplitPackages({
        repoRoot: '/repo',
        autoStart: true,
        coquiInstalledFn: () => true,
        sidecarListeningFn: async () => false,
        spawnFn,
        markerFile,
        log: () => {},
        warn: () => {},
      });
      return calls.find((c) => c.cmd === 'node')!.args;
    };
    const script = join('/repo', 'server', 'tts-sidecar', 'scripts', 'install-coqui.mjs');
    expect(await run(false)).toEqual([script, '--extras-only']);
    expect(await run(true)).toEqual([script, '--extras-only', '--force-reinstall']);
  });

  it('missing -> installs with `node install-coqui.mjs --extras-only`, then verifies with --import', async () => {
    // probe (exit 1: missing), install (0), post-install verify (0)
    const { spawnFn, calls } = recordingSpawn((n) => (n === 1 ? 1 : 0));
    const out = await ensureCoquiTextSplitPackages({
      repoRoot: '/repo',
      autoStart: true,
      coquiInstalledFn: () => true,
      sidecarListeningFn: async () => false,
      spawnFn,
      log: () => {},
      warn: () => {},
    });
    expect(out).toBe('installed');
    expect(calls).toHaveLength(3);
    expect(calls[1].cmd).toBe('node');
    expect(calls[1].args).toEqual([
      join('/repo', 'server', 'tts-sidecar', 'scripts', 'install-coqui.mjs'),
      '--extras-only',
    ]);
    expect(calls[2].cmd).toBe(py());
    expect(calls[2].args).toEqual([join('/repo', 'server', 'tts-sidecar', 'text_split_deps.py'), '--import']);
  });
  it('the default --import probe carries the module names and the error into the warning (#4961 N2)', async () => {
    const spawnFn = vi.fn((_cmd: string, args: readonly string[]) => {
      const proc = new EventEmitter() as unknown as ChildProcess & EventEmitter;
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      (proc as unknown as { stdout: EventEmitter }).stdout = stdout;
      (proc as unknown as { stderr: EventEmitter }).stderr = stderr;
      const verify = args.includes('--import');
      const isInstall = args.includes('--extras-only');
      setImmediate(() => {
        if (verify) {
          stdout.emit('data', Buffer.from('sudachidict_core\n'));
          stderr.emit('data', Buffer.from('sudachidict_core: ImportError: boom\n'));
        }
        proc.emit('close', isInstall ? 0 : 1);
      });
      return proc;
    });
    const warn = vi.fn();
    const out = await ensureCoquiTextSplitPackages({
      repoRoot: '/repo',
      autoStart: true,
      coquiInstalledFn: () => true,
      sidecarListeningFn: async () => false,
      spawnFn,
      markerFile,
      log: () => {},
      warn,
    });
    expect(out).toBe('failed');
    const line = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes('still cannot be imported'));
    expect(line).toContain('missing or unimportable: sudachidict_core');
    expect(line).toContain('ImportError: boom');
  });
});
