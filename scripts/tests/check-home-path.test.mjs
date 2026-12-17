// scripts/tests/check-home-path.test.mjs
// Acceptance tests for scripts/check-home-path.mjs (#4915). Fixtures live in an
// OS temp dir, never inside the repo. The matcher itself is pinned by
// src/mocks/no-real-home-path.test.ts; this file pins the CLI and file sets.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { scanDocs, scanMockLayer } from '../lib/home-path.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'check-home-path.mjs');

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'check-home-path-'));
  const base = {
    'docs/ok.md': 'see C:/Users/you/x\n',
    'server/tts-sidecar/README.md': 'clean\n',
    'src/lib/api.ts': '// clean\n',
    'src/mocks/m.ts': '// clean\n',
    'src/data/d.ts': '// clean\n',
    'e2e/a.spec.ts': '// clean\n',
  };
  for (const [rel, text] of Object.entries({ ...base, ...files })) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return root;
}

const run = (root) => spawnSync(process.execPath, [CLI], { cwd: root, encoding: 'utf8', windowsHide: true });

test('scanDocs: a real home path in any docs file, whatever its extension, is an offender', () => {
  const root = fixture({ 'docs/testing/evidence.txt': 'C:/Users/bob/x\n' });
  try {
    assert.ok(scanDocs(root).length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('scanDocs: the sidecar README is scanned', () => {
  const root = fixture({ 'server/tts-sidecar/README.md': '/home/bob/x\n' });
  try {
    assert.ok(scanDocs(root).length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('scanDocs: placeholder names pass', () => {
  const root = fixture({});
  try {
    assert.deepEqual(scanDocs(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('scanMockLayer: a real home path in api.ts, mocks, data or e2e is an offender', () => {
  for (const rel of ['src/lib/api.ts', 'src/mocks/m.ts', 'src/data/d.ts', 'e2e/a.spec.ts']) {
    const root = fixture({ [rel]: "const p = 'C:/Users/bob/x';\n" });
    try {
      assert.ok(scanMockLayer(root).length > 0, rel);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

test('CLI: exits 0 on a clean tree', () => {
  const root = fixture({});
  try {
    const r = run(root);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CLI: exits 1 naming the file, and never echoes the account name', () => {
  const root = fixture({ 'docs/bad.md': 'C:/Users/bob/x\n' });
  try {
    const r = run(root);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /bad\.md/);
    assert.doesNotMatch(r.stdout + r.stderr, /bob/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
