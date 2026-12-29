import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeRuntimeDir, resolveSidecarVenvDir, runtimeState } from './venv.js';

const tmpDirs: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'venv-'));
  tmpDirs.push(root);
  return root;
}

const runtimeDir = (root: string): string => join(root, 'server', 'tts-sidecar', '.venv');

/** Create files (with their parent folders) under the runtime folder. */
function put(root: string, ...files: string[]): void {
  for (const f of files) {
    const full = join(runtimeDir(root), ...f.split('/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, '');
  }
}

/** A junction on Windows (no privilege needed), a symlink elsewhere. */
function link(target: string, path: string): void {
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
}

beforeEach(() => {
  vi.stubEnv('SIDECAR_VENV_DIR', undefined); // default venv, not a versioned-install override
  vi.stubEnv('CASTWRIGHT_CONTAINER', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of tmpDirs.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('resolveSidecarVenvDir', () => {
  it('treats an empty SIDECAR_VENV_DIR as unset (matches start.ps1 / start.sh)', () => {
    vi.stubEnv('SIDECAR_VENV_DIR', '');
    const root = makeRoot();
    expect(resolveSidecarVenvDir(root)).toBe(runtimeDir(root));
  });

  it('uses a non-empty SIDECAR_VENV_DIR as given', () => {
    vi.stubEnv('SIDECAR_VENV_DIR', '/opt/app/venv');
    expect(resolveSidecarVenvDir('/repo')).toBe('/opt/app/venv');
  });
});

describe.each([
  { where: 'in a container', env: '1' },
  { where: 'outside a container', env: undefined },
])('runtimeState $where', ({ env }) => {
  beforeEach(() => {
    vi.stubEnv('CASTWRIGHT_CONTAINER', env);
  });

  it('is absent when the runtime folder does not exist', () => {
    expect(runtimeState(makeRoot())).toBe('absent');
  });

  it('is unfinished for an empty folder', () => {
    const root = makeRoot();
    mkdirSync(runtimeDir(root), { recursive: true });
    expect(runtimeState(root)).toBe('unfinished');
  });

  it.each(['bin/python', 'Scripts/python.exe'])(
    'is unfinished when only %s exists (no stamp, no core package)',
    (python) => {
      const root = makeRoot();
      put(root, python);
      expect(runtimeState(root)).toBe('unfinished');
    },
  );

  it('is complete once the stamp exists', () => {
    const root = makeRoot();
    put(root, 'bin/python', '.venv-stamp.json');
    expect(runtimeState(root)).toBe('complete');
  });

  it('is unfinished, not absent, when bin/python is a dangling link', () => {
    const root = makeRoot();
    const python = join(runtimeDir(root), 'bin', 'python');
    mkdirSync(join(python, '..'), { recursive: true });
    link(join(root, 'gone'), python);
    expect(lstatSync(python).isSymbolicLink()).toBe(true);
    expect(existsSync(python)).toBe(false);
    expect(runtimeState(root)).toBe('unfinished');
  });

  it('follows SIDECAR_VENV_DIR', () => {
    const root = makeRoot();
    const elsewhere = join(makeRoot(), 'venv');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, '.venv-stamp.json'), '{}');
    vi.stubEnv('SIDECAR_VENV_DIR', elsewhere);
    expect(runtimeState(root)).toBe('complete');
  });
});

/* Old native installs carry no stamp. */
describe.each(['Lib/site-packages/fastapi/x', 'lib/python3.12/site-packages/fastapi/x'])(
  'runtimeState without a stamp but with the core package (%s)',
  (corePackage) => {
    it('is complete outside a container', () => {
      const root = makeRoot();
      put(root, 'bin/python', corePackage);
      expect(runtimeState(root)).toBe('complete');
    });

    it('is unfinished in a container', () => {
      vi.stubEnv('CASTWRIGHT_CONTAINER', '1');
      const root = makeRoot();
      put(root, 'bin/python', corePackage);
      expect(runtimeState(root)).toBe('unfinished');
    });
  },
);

describe('removeRuntimeDir', () => {
  it('removes the resolved runtime folder', async () => {
    const root = makeRoot();
    put(root, 'bin/python', 'lib/half');
    await removeRuntimeDir(root, runtimeDir(root));
    expect(existsSync(runtimeDir(root))).toBe(false);
  });

  it('refuses a folder holding files that are not part of a runtime, and deletes nothing', async () => {
    const root = makeRoot();
    put(root, 'lib/half', 'thesis.docx', 'photos/cat.jpg');
    await expect(removeRuntimeDir(root, runtimeDir(root))).rejects.toThrow(
      /it holds files that are not part of a voice engine runtime\. Point SIDECAR_VENV_DIR at an empty folder, then retry\./,
    );
    expect(existsSync(join(runtimeDir(root), 'thesis.docx'))).toBe(true);
    expect(existsSync(join(runtimeDir(root), 'photos', 'cat.jpg'))).toBe(true);
    expect(existsSync(join(runtimeDir(root), 'lib', 'half'))).toBe(true);
  });

  it('refuses a runtime path that is a file, and keeps it', async () => {
    const root = makeRoot();
    mkdirSync(join(runtimeDir(root), '..'), { recursive: true });
    writeFileSync(runtimeDir(root), 'x');
    await expect(removeRuntimeDir(root, runtimeDir(root))).rejects.toThrow(
      /not part of a voice engine runtime/,
    );
    expect(existsSync(runtimeDir(root))).toBe(true);
  });

  it.each([
    ['a cut-off environment with only lib and bin', ['lib/half', 'bin/python']],
    [
      'every folder and installer dot file of a cut-off environment',
      [
        'bin/x',
        'Scripts/x',
        'include/x',
        'lib/x',
        'lib64/x',
        'share/x',
        '.venv-stamp.json',
        '.accelerator-fallback.json',
      ],
    ],
    ['the capitalised Windows folders', ['Include/x', 'Lib/x', 'Scripts/x']],
    [
      'a cut-off removal holding the Coqui extras marker',
      ['lib/x', '.coqui-extras-check-failed.json'],
    ],
    ['a cut-off removal holding the upgrade requirements hash', ['lib/x', '.req-hash']],
    ['an AMD install killed while downloading', ['lib/x', '.pip-cache/http/finished']],
    ['an AMD update ended before its card check', ['lib/x', '.amd-card-check-owed']],
    ['one with pyvenv.cfg plus a foreign file', ['pyvenv.cfg', 'notes.txt']],
  ])('removes %s', async (_name, files) => {
    const root = makeRoot();
    put(root, ...files);
    await removeRuntimeDir(root, runtimeDir(root));
    expect(existsSync(runtimeDir(root))).toBe(false);
  });

  it('removes an empty folder', async () => {
    const root = makeRoot();
    mkdirSync(runtimeDir(root), { recursive: true });
    await removeRuntimeDir(root, runtimeDir(root));
    expect(existsSync(runtimeDir(root))).toBe(false);
  });

  it('refuses any other path', async () => {
    const root = makeRoot();
    put(root, 'bin/python');
    const other = join(root, 'keep');
    mkdirSync(other);
    writeFileSync(join(other, 'book.txt'), 'x');
    await expect(removeRuntimeDir(root, other)).rejects.toThrow(
      /not the voice engine runtime folder/,
    );
    await expect(removeRuntimeDir(root, join(runtimeDir(root), '..'))).rejects.toThrow(
      /not the voice engine runtime folder/,
    );
    expect(existsSync(join(other, 'book.txt'))).toBe(true);
    expect(existsSync(join(runtimeDir(root), 'bin', 'python'))).toBe(true);
  });

  it('refuses a runtime folder that is a link or a junction, with or without a trailing separator', async () => {
    const root = makeRoot();
    const target = join(root, 'target');
    mkdirSync(target);
    writeFileSync(join(target, 'keep.txt'), 'x');
    mkdirSync(join(runtimeDir(root), '..'), { recursive: true });
    link(target, runtimeDir(root));
    await expect(removeRuntimeDir(root, runtimeDir(root))).rejects.toThrow(/is a link/);
    await expect(removeRuntimeDir(root, `${runtimeDir(root)}/`)).rejects.toThrow(/is a link/);
    expect(existsSync(join(target, 'keep.txt'))).toBe(true);
    expect(lstatSync(runtimeDir(root)).isSymbolicLink()).toBe(true);
  });
});
