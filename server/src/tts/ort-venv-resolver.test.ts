import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolveSidecarVenvDir, runtimeState } from '../diagnostics/venv.js';

const saved = process.env.SIDECAR_VENV_DIR;
afterEach(() => {
  if (saved === undefined) delete process.env.SIDECAR_VENV_DIR;
  else process.env.SIDECAR_VENV_DIR = saved;
});

describe('resolveSidecarVenvDir', () => {
  it('defaults to the in-repo venv', () => {
    delete process.env.SIDECAR_VENV_DIR;
    expect(resolveSidecarVenvDir('/repo')).toBe(join('/repo', 'server', 'tts-sidecar', '.venv'));
  });

  it('honours SIDECAR_VENV_DIR (the versioned-install override)', () => {
    process.env.SIDECAR_VENV_DIR = '/opt/app/venv';
    expect(resolveSidecarVenvDir('/repo')).toBe('/opt/app/venv');
  });

  it('runtimeState is absent when no venv exists at the resolved dir', () => {
    delete process.env.SIDECAR_VENV_DIR;
    const repoRoot = mkdtempSync(join(tmpdir(), 'repo-'));
    expect(runtimeState(repoRoot)).toBe('absent');
  });

  it('runtimeState is complete for a stamped venv under SIDECAR_VENV_DIR', () => {
    const dir = mkdtempSync(join(tmpdir(), 'venv-override-'));
    writeFileSync(join(dir, '.venv-stamp.json'), '{}');
    process.env.SIDECAR_VENV_DIR = dir;
    expect(runtimeState('/repo')).toBe('complete');
  });

  it('runtimeState finds the core package in the Windows and POSIX layouts of an unstamped venv', () => {
    delete process.env.SIDECAR_VENV_DIR;
    for (const layout of [['Lib'], ['lib', 'python3.12']]) {
      const repoRoot = mkdtempSync(join(tmpdir(), 'repo-'));
      const pkg = join(repoRoot, 'server', 'tts-sidecar', '.venv', ...layout, 'site-packages', 'fastapi');
      mkdirSync(pkg, { recursive: true });
      expect(runtimeState(repoRoot)).toBe('complete');
    }
  });
});
