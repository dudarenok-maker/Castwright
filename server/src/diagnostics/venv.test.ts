import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sidecarVenvPresent, resolveSidecarVenvDir } from './venv.js';

describe('sidecarVenvPresent', () => {
  beforeEach(() => {
    vi.stubEnv('SIDECAR_VENV_DIR', undefined); // default venv, not a versioned-install override
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('false when the venv python is absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'venv-'));
    expect(sidecarVenvPresent(root)).toBe(false);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('true when a venv python exists under either layout', () => {
    const root = mkdtempSync(join(tmpdir(), 'venv-'));
    mkdirSync(join(root, 'server', 'tts-sidecar', '.venv', 'bin'), { recursive: true });
    writeFileSync(join(root, 'server', 'tts-sidecar', '.venv', 'bin', 'python'), '');
    expect(sidecarVenvPresent(root)).toBe(true);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('treats an empty SIDECAR_VENV_DIR as unset (matches start.ps1 / start.sh)', () => {
    vi.stubEnv('SIDECAR_VENV_DIR', '');
    const root = mkdtempSync(join(tmpdir(), 'venv-'));
    expect(resolveSidecarVenvDir(root)).toBe(join(root, 'server', 'tts-sidecar', '.venv'));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('uses a non-empty SIDECAR_VENV_DIR as given', () => {
    vi.stubEnv('SIDECAR_VENV_DIR', '/opt/app/venv');
    expect(resolveSidecarVenvDir('/repo')).toBe('/opt/app/venv');
  });
});
