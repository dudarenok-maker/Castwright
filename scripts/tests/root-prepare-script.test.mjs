// The root `prepare` script must tolerate a missing husky bin (#5769). An
// in-app upgrade from an older release runs THAT release's apply code, whose
// `npm ci` (no --include=dev) inherits NODE_ENV=production from the launcher,
// so devDependencies (husky) are absent while `prepare` still runs against the
// candidate's package.json. A bare `husky` there fails the whole install.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));

test('root prepare script tolerates a missing husky bin', () => {
  assert.equal(pkg.scripts.prepare, 'husky || exit 0');
});

test('the prepare script exits 0 when husky is not on PATH (cmd.exe and sh)', () => {
  const emptyDir = mkdtempSync(resolve(tmpdir(), 'no-husky-'));
  try {
    // spawnSync with shell:true uses cmd.exe on Windows and /bin/sh elsewhere,
    // the same shells npm picks for lifecycle scripts.
    const res = spawnSync(pkg.scripts.prepare, {
      shell: true,
      env: { ...process.env, PATH: emptyDir, Path: emptyDir },
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
