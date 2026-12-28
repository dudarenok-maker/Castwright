/* #4972 — every installer / install-detect that reads the sidecar venv must go
   through SIDECAR_VENV_DIR (set by launch.mjs on the versioned install layout,
   where the release folder has no .venv of its own), not a hard-coded
   <repo>/server/tts-sidecar/.venv. One override + one default case per site. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { venvCorePackageInstalled } from './venv-core-package.js';
import { kokoroPackageInstalled } from './kokoro-install-detect.js';
import { qwenPackageInstalled } from './qwen-install-detect.js';
import { fasterWhisperInstalled } from './whisper-install-detect.js';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import * as qwenInstaller from '../../tts-sidecar/scripts/install-qwen3.mjs';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import * as whisperInstaller from '../../tts-sidecar/scripts/install-whisper.mjs';
// @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
import * as coquiInstaller from '../../tts-sidecar/scripts/install-coqui.mjs';

const tmps: string[] = [];
function mk(): string {
  const d = mkdtempSync(join(tmpdir(), 'venv-override-'));
  tmps.push(d);
  return d;
}

beforeEach(() => {
  vi.stubEnv('SIDECAR_VENV_DIR', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Seed <venv>/Lib/site-packages/<pkg>. */
function seedPkg(venv: string, pkg: string): void {
  mkdirSync(join(venv, 'Lib', 'site-packages', pkg), { recursive: true });
}
const defaultVenv = (repoRoot: string): string => join(repoRoot, 'server', 'tts-sidecar', '.venv');

const detects: Array<[string, string, (root: string) => boolean]> = [
  ['venvCorePackageInstalled', 'fastapi', venvCorePackageInstalled],
  ['kokoroPackageInstalled', 'kokoro_onnx', kokoroPackageInstalled],
  ['qwenPackageInstalled', 'qwen_tts', qwenPackageInstalled],
  ['fasterWhisperInstalled', 'faster_whisper', fasterWhisperInstalled],
];

describe.each(detects)('%s', (_name, pkg, detect) => {
  it('reads SIDECAR_VENV_DIR when set (versioned install: no <repo>/.venv)', () => {
    const repoRoot = mk();
    const venv = join(mk(), 'venv');
    seedPkg(venv, pkg);
    vi.stubEnv('SIDECAR_VENV_DIR', venv);
    expect(detect(repoRoot)).toBe(true);
  });

  it('does not fall back to <repo>/.venv when SIDECAR_VENV_DIR is set', () => {
    const repoRoot = mk();
    seedPkg(defaultVenv(repoRoot), pkg);
    vi.stubEnv('SIDECAR_VENV_DIR', join(mk(), 'venv'));
    expect(detect(repoRoot)).toBe(false);
  });

  it('reads <repo>/server/tts-sidecar/.venv when SIDECAR_VENV_DIR is unset', () => {
    const repoRoot = mk();
    seedPkg(defaultVenv(repoRoot), pkg);
    expect(detect(repoRoot)).toBe(true);
  });
});

const installers: Array<[string, typeof qwenInstaller]> = [
  ['install-qwen3.mjs', qwenInstaller],
  ['install-whisper.mjs', whisperInstaller],
];

/** Seed the platform's python launcher under <venv>. */
function seedPython(venv: string): string {
  const rel = process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  mkdirSync(join(venv, rel[0]), { recursive: true });
  const py = join(venv, ...rel);
  writeFileSync(py, '');
  return py;
}

describe.each(installers)('%s findVenvPython / venvDir', (_name, mod) => {
  it('honours SIDECAR_VENV_DIR from the env it is given', () => {
    const venv = join(mk(), 'venv');
    const py = seedPython(venv);
    expect(mod.venvDir({ SIDECAR_VENV_DIR: venv })).toBe(venv);
    expect(mod.findVenvPython({ SIDECAR_VENV_DIR: venv })).toBe(py);
  });

  it('has no fallback to <sidecar>/.venv when SIDECAR_VENV_DIR is set but empty of python', () => {
    // A REAL python under the sidecar root's .venv, so a fallback mutant finds it
    // (the real <sidecar>/.venv is absent on most CI legs and would hide one).
    const sidecarDir = mk();
    seedPython(join(sidecarDir, '.venv'));
    expect(mod.findVenvPython({ SIDECAR_VENV_DIR: join(mk(), 'no-venv') }, sidecarDir)).toBeNull();
  });

  it('finds <sidecar>/.venv python when SIDECAR_VENV_DIR is unset', () => {
    const sidecarDir = mk();
    const py = seedPython(join(sidecarDir, '.venv'));
    expect(mod.findVenvPython({}, sidecarDir)).toBe(py);
  });

  it('the failure hint on a versioned install points at the in-app setup, not a hand-built .venv', () => {
    const hint = mod.venvMissingHint({ SIDECAR_VENV_DIR: join(mk(), 'venv') }).join('\n');
    expect(hint).toMatch(/Open Model Manager[\s\S]*Set up the voice engine runtime/);
    expect(hint).not.toMatch(/launcher/);
    expect(hint).not.toMatch(/bootstrap-venv/);
  });

  it('the failure hint on a dev checkout names the setup script and where to run it', () => {
    const hint = mod.venvMissingHint({}).join('\n');
    expect(hint).toMatch(/from the Castwright folder/);
    expect(hint).toMatch(
      process.platform === 'win32'
        ? /node server\\tts-sidecar\\scripts\\bootstrap-venv\.mjs py -3\.12/
        : /node server\/tts-sidecar\/scripts\/bootstrap-venv\.mjs python3\.12/,
    );
  });

  it('treats an empty SIDECAR_VENV_DIR as unset', () => {
    const sidecarDir = mk();
    const py = seedPython(join(sidecarDir, '.venv'));
    expect(mod.venvDir({ SIDECAR_VENV_DIR: '' }, sidecarDir)).toBe(join(sidecarDir, '.venv'));
    expect(mod.findVenvPython({ SIDECAR_VENV_DIR: '' }, sidecarDir)).toBe(py);
    expect(mod.venvMissingHint({ SIDECAR_VENV_DIR: '' }).join('\n')).toMatch(/bootstrap-venv\.mjs/);
  });

  it('defaults to <sidecar>/.venv when SIDECAR_VENV_DIR is unset', () => {
    const dir = mod.venvDir({});
    expect(dir.replace(/\\/g, '/')).toMatch(/server\/tts-sidecar\/\.venv$/);
  });
});

/* #4968 owns install-coqui; its venvDir must agree with the other two on an empty value. */
describe('install-coqui.mjs empty SIDECAR_VENV_DIR', () => {
  it('treats an empty SIDECAR_VENV_DIR as unset, like install-qwen3 / install-whisper', () => {
    const dflt = coquiInstaller.venvDir({}).replace(/\\/g, '/');
    expect(dflt).toMatch(/server\/tts-sidecar\/\.venv$/);
    expect(coquiInstaller.venvDir({ SIDECAR_VENV_DIR: '' })).toBe(coquiInstaller.venvDir({}));
  });
});

/* #6602 — what each installer actually prints when the venv has no python. It
   exits before any pip step, so the real script is safe to run. */
describe.each(['install-coqui.mjs', 'install-qwen3.mjs', 'install-whisper.mjs'])(
  '%s run without a venv python',
  (name) => {
    it('on a versioned install points at the in-app setup, not the setup script', () => {
      const script = fileURLToPath(new URL(`../../tts-sidecar/scripts/${name}`, import.meta.url));
      const run = spawnSync(process.execPath, [script], {
        env: { ...process.env, SIDECAR_VENV_DIR: join(mk(), 'venv') },
        encoding: 'utf8',
        windowsHide: true,
      });
      expect(run.status).toBe(1);
      expect(run.stdout).toContain('Set up the voice engine runtime');
      expect(run.stdout).not.toContain('launcher');
      expect(run.stdout).not.toContain('bootstrap-venv');
      expect(run.stdout).not.toContain('.venv');
    });
  },
);
