// #6599 — a script's default analysis cache is the library's, not the checkout's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..');

function run(script, env) {
  const childEnv = { ...process.env, ...env };
  if (!env.CACHE_DIR) delete childEnv.CACHE_DIR;
  return spawnSync(process.execPath, [join(SCRIPTS, script)], { env: childEnv, encoding: 'utf8', windowsHide: true });
}

test('migrate-emotion-from-tags reads <workspace>/.analysis-cache unless CACHE_DIR says otherwise', () => {
  const root = mkdtempSync(join(tmpdir(), 'cache-default-'));
  try {
    const byDefault = run('migrate-emotion-from-tags.mjs', { WORKSPACE_DIR: root });
    assert.ok(byDefault.stdout.includes(join(root, '.analysis-cache')), byDefault.stdout + byDefault.stderr);
    const override = run('migrate-emotion-from-tags.mjs', { WORKSPACE_DIR: root, CACHE_DIR: join(root, 'other') });
    assert.ok(override.stdout.includes(join(root, 'other')), override.stdout + override.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
