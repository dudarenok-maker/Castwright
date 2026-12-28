import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCertHosts } from '../setup-lan-certs.mjs';

test('buildCertHosts: always includes localhost + loopback + the friendly hostnames', () => {
  const hosts = buildCertHosts([]);
  assert.deepEqual(hosts, ['localhost', '127.0.0.1', 'castwright.local', 'castwright.dev.local']);
});

test('buildCertHosts: appends every detected LAN IP after the fixed entries', () => {
  const hosts = buildCertHosts(['192.168.1.42', '10.0.0.5']);
  assert.deepEqual(hosts, [
    'localhost',
    '127.0.0.1',
    'castwright.local',
    'castwright.dev.local',
    '192.168.1.42',
    '10.0.0.5',
  ]);
});

/* Runs the CLI with mkcert stubbed and a run folder that is a file, so the cert
   folder cannot be made. */
function runWithUnusableRunDir(...args) {
  const dir = mkdtempSync(join(tmpdir(), 'lan-certs-'));
  const runDir = join(dir, 'run');
  writeFileSync(runDir, '');
  const stub = [
    'import cp from \u0022node:child_process\u0022;',
    'import { syncBuiltinESMExports } from \u0022node:module\u0022;',
    'cp.execFileSync = () => \u0022v0.0.0\u0022;',
    'syncBuiltinESMExports();',
  ].join('');
  try {
    return spawnSync(
      process.execPath,
      [
        '--import',
        `data:text/javascript,${encodeURIComponent(stub)}`,
        fileURLToPath(new URL('../setup-lan-certs.mjs', import.meta.url)),
        ...args,
      ],
      { encoding: 'utf8', env: { ...process.env, APP_RUN_DIR: runDir }, windowsHide: true },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('--best-effort: a cert folder that cannot be made warns and exits 0', () => {
  const r = runWithUnusableRunDir('--best-effort');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /\[FAIL\] cannot make the certificate folder/);
});

test('without --best-effort a cert folder that cannot be made still fails', () => {
  const r = runWithUnusableRunDir();
  assert.equal(r.status, 1, r.stderr);
});
