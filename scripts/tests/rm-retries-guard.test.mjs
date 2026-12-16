// Guard (#5975): a recursive directory delete in test code must pass
// `maxRetries`.
//
// Symptom this locks down: on Windows a test teardown doing a bare
// `rmSync(dir, { recursive: true, force: true })` flakes with EBUSY / EPERM /
// ENOTEMPTY whenever any process (AV scanner, indexer, a child not yet
// reaped) briefly holds a file in the temp dir. `maxRetries: 5,
// retryDelay: 100` makes Node retry the delete (#5973 / #5977 fixed the first
// 30 sites by hand; #5975 swept the rest and added this guard).
//
// Where it lives: two halves, mirroring check:budget-poll. This file (run by
// `npm run test:hooks`) tests the scanner against planted source. The real
// tree scan is `npm run check:rm-retries` (scripts/check-rm-retries.mjs), its
// own verify-cache STEPS[] entry and verify.yml leg, whose inputs are the
// scanned test trees - so a server-only or frontend-only test edit schedules
// it. Folding the scan into test:hooks would make every server test edit bust
// that step's cache (verify-cache.test.mjs pins that it must not). A
// server-vitest guard would not run for a src/ edit and vice versa.
//
// Scanned (SCAN_GLOBS in scripts/lib/rm-retries-scan.mjs): every
// .ts/.tsx/.mjs/.js file under e2e/ and scripts/tests/, every *.test.* /
// *.spec.* file under server/src, src and scripts, and any file under a
// `test-utils` dir.
//
// BLIND SPOTS (deliberate, cheap to state):
//   - options imported from another module (`rmSync(d, SHARED_OPTS)`): only a
//     same-file `const NAME = { ... }` is resolved;
//   - a bare function reference (`dirs.forEach(rmSync)`) or a computed callee;
//   - `rimraf` / `del` / `fs-extra`'s `remove`, which this repo's tests do not
//     use today;
//   - a spread of an options object built by a call (`...makeOpts()`);
//   - a regex literal containing a quote (the comment/string walker is
//     quote-to-quote), and a delete call written inside a template-literal
//     `${...}` expression (the whole template is blanked);
//   - helpers outside the scanned globs (tts-sidecar scripts, docs/, pinokio);
//   - a `maxRetries` that is present but nonsensical (`maxRetries: 0`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBareRecursiveRm } from '../lib/rm-retries-scan.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'check-rm-retries.mjs');

test('flags a bare single-line recursive rmSync', () => {
  const r = findBareRecursiveRm(`rmSync(dir, { recursive: true, force: true });\n`);
  assert.equal(r.length, 1);
  assert.equal(r[0].line, 1);
});

test('flags fs.rmSync, awaited rm and fsp.rm, and a multi-line call', () => {
  const src = [
    `fs.rmSync(a, { recursive: true });`,
    `await rm(b, { recursive: true, force: true });`,
    `await fsp.rm(`,
    `  c,`,
    `  { force: true, recursive: true },`,
    `);`,
  ].join('\n');
  assert.deepEqual(
    findBareRecursiveRm(src).map((x) => x.line),
    [1, 2, 3],
  );
});

test('passes when maxRetries is present (any position, any line layout)', () => {
  const src = [
    `rmSync(a, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });`,
    `await rm(b, {`,
    `  recursive: true,`,
    `  maxRetries: 5,`,
    `});`,
  ].join('\n');
  assert.deepEqual(findBareRecursiveRm(src), []);
});

test('ignores non-recursive deletes', () => {
  const src = `rmSync(f, { force: true });\nrmSync(g);\nawait rm(h, { force: true });\n`;
  assert.deepEqual(findBareRecursiveRm(src), []);
});

test('resolves options passed through a same-file const', () => {
  const bad = `const RM = { recursive: true, force: true };\nrmSync(d, RM);\n`;
  const good = `const RM = { recursive: true, force: true, maxRetries: 5 };\nrmSync(d, RM);\nrmSync(e, { ...RM });\n`;
  assert.equal(findBareRecursiveRm(bad).length, 1);
  assert.deepEqual(findBareRecursiveRm(good), []);
});

test('ignores delete calls that only appear in comments or strings', () => {
  const src = [
    `// rmSync(d, { recursive: true })`,
    `/* rmSync(d, { recursive: true }) */`,
    `const s = "rmSync(d, { recursive: true })";`,
    'const t = `rm(d, { recursive: true })`;',
  ].join('\n');
  assert.deepEqual(findBareRecursiveRm(src), []);
});

test('CLI scans the tree: fails on a planted bare delete, passes once it has maxRetries', () => {
  const root = mkdtempSync(join(tmpdir(), 'rm-retries-'));
  try {
    mkdirSync(join(root, 'e2e'), { recursive: true });
    const spec = join(root, 'e2e', 'x.spec.ts');
    writeFileSync(spec, `rmSync(d, { recursive: true, force: true });\n`);
    const run = () => spawnSync(process.execPath, [CLI, root], { encoding: 'utf8', windowsHide: true });
    const bad = run();
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /e2e\/x\.spec\.ts:1/);
    writeFileSync(spec, `rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });\n`);
    const ok = run();
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /check-rm-retries: OK/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CLI exits non-zero when no file matches the scan globs (a broken glob must not read as clean)', () => {
  const root = mkdtempSync(join(tmpdir(), 'rm-retries-'));
  try {
    const r = spawnSync(process.execPath, [CLI, root], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 1);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
