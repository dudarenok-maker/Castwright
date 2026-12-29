/* Guard (#3712): no test may reach bootstrap-venv.mjs's real `pip install`.
   node:child_process is mocked so even the red run spawns nothing real. */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  // main() looks for the GPU through this: no real PowerShell or lspci.
  execSync: vi.fn(() => ''),
  spawnSync: vi.fn(() => ({ status: 0, stdout: '', stderr: '' })),
}));

import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  main,
  installForProfile,
  venvPythonPath,
  // @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
} from '../../tts-sidecar/scripts/bootstrap-venv.mjs';
import { readStamp, writeStamp, resolveRequired } from '../../tts-sidecar/scripts/venv-migration.mjs';

const SIDECAR_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tts-sidecar');

beforeEach(() => {
  vi.mocked(spawnSync).mockClear();
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('installForProfile never reaches a real pip install under vitest', () => {
  it('G0: running under vitest', () => {
    expect(process.env.VITEST).toBeTruthy();
  });

  it('G1: the default runPip is refused and spawnSync is never called', () => {
    expect(() =>
      installForProfile('C:/nonexistent-venv/python.exe', 'cpu', undefined, 'win32', null),
    ).toThrow(
      'installForProfile: real pip install refused under vitest (#3712); inject runPip',
    );
    expect(spawnSync).toHaveBeenCalledTimes(0);
  });

  it('G2: an injected runPip still works', () => {
    const calls: string[][] = [];
    installForProfile(
      'C:/nonexistent-venv/python.exe',
      'cpu',
      (a: string[]) => {
        calls.push(a);
        return true;
      },
      'win32',
      null,
    );
    expect(calls.length).toBeGreaterThan(0);
    expect(spawnSync).toHaveBeenCalledTimes(0);
  });
});

describe('main() never reaches a real Python run for the Coqui update under vitest', () => {
  let venvDir: string;

  beforeEach(() => {
    // A temp venv with a fake python file: nothing real can run from it.
    venvDir = mkdtempSync(join(tmpdir(), 'coqui-guard-'));
    const venvPy = venvPythonPath(venvDir, process.platform);
    mkdirSync(dirname(venvPy), { recursive: true });
    writeFileSync(venvPy, '');
    const { pythonTag } = resolveRequired(SIDECAR_DIR, 'cpu');
    writeStamp(venvDir, { pythonTag, profile: 'cpu', reqHash: 'old' });
    const list = join(venvDir, 'constraints.txt');
    writeFileSync(list, 'numpy==2.0.0\n');
    vi.stubEnv('SIDECAR_VENV_DIR', venvDir);
    vi.stubEnv('ACCELERATOR', 'cpu');
    vi.stubEnv('PIP_CONSTRAINT', list);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(venvDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('G3: the default runPython is refused, nothing is spawned and no stamp is written', () => {
    expect(() => main({ runPip: () => true })).toThrow(
      'updateCoquiPackages: real Python run refused under vitest (#3712); inject runPython',
    );
    expect(spawnSync).toHaveBeenCalledTimes(0);
    expect(readStamp(venvDir)?.reqHash).toBe('old');
  });
});
