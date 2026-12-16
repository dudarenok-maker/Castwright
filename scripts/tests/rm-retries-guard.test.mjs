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
// Scanned (SCAN_GLOBS in scripts/lib/rm-retries-scan.mjs, extensions
// ts/tsx/mts/cts/js/jsx/mjs/cjs): every file under e2e/ and scripts/tests/,
// every *.test.* / *.spec.* file under server/src, src, scripts and
// pinokio-scripts, any file under a `test-utils` dir, and
// scripts/lib/scratch-repo.mjs by name. The verify-cache STEPS[] globs are
// SCAN_GLOBS itself, so scope and scan cannot drift.
//
// BLIND SPOTS (deliberate, cheap to state):
//   - options imported from another module (`rmSync(d, SHARED_OPTS)`): only a
//     same-file `const NAME = { ... }` is resolved, and the lookup takes the
//     FIRST such declaration in the file, ignoring scope. A const is folded
//     in only when it is a bare option argument or a spread (never the path
//     argument), so an unrelated `const tmp = { maxRetries }` no longer
//     suppresses `rmSync(tmp.dir, { recursive: true })`; but a same-named,
//     differently-scoped const still can;
//   - options wrapped in a call (`Object.freeze({ ... })`, `makeOpts()`,
//     `{ ...makeOpts() }`): not unwrapped, so the call fails OPEN when
//     `recursive` is not visible and is judged on its visible text otherwise;
//   - an aliased or destructured-rename import (`import { rmSync as rm2 }`,
//     `const { rm: del } = fsp`): the callee name is not found;
//   - a bare function reference (`dirs.forEach(rmSync)`) or a computed callee;
//   - `rimraf` / `del` / `fs-extra`'s `remove`, which this repo's tests do not
//     use today;
//   - a regex literal containing a quote (the comment/string walker is
//     quote-to-quote), and a delete call written inside a template-literal
//     `${...}` expression (the whole template is blanked);
//   - helpers outside SCAN_GLOBS: production code under server/src and
//     scripts/ that also deletes recursively (about 25 sites) is deliberately
//     out of scope, and a NEW test-support helper outside test-utils/ must be
//     added to SCAN_GLOBS by name (scripts/lib/scratch-repo.mjs is);
//   - a `maxRetries` that is present but nonsensical (`maxRetries: 0`).
// A `recursive: false` option is treated as non-recursive; a `maxRetries`
// that is only a member read (`cfg.maxRetries`) does not count as an option.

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

test('recursive: false and a member-read maxRetries do not count as options', () => {
  assert.deepEqual(findBareRecursiveRm(`rmSync(d, { recursive: false, force: true });\n`), []);
  assert.equal(findBareRecursiveRm(`rmSync(d, { recursive: true, retries: cfg.maxRetries });\n`).length, 1);
});

test('an unrelated same-file const does not suppress a bare delete through the path argument', () => {
  const src = `const tmp = { maxRetries: 5, dir: 'x' };\nrmSync(tmp.dir, { recursive: true, force: true });\n`;
  assert.equal(findBareRecursiveRm(src).length, 1);
});

// One planted bare delete per SCAN_GLOBS root (and per extension family): each
// must be reported, so dropping or narrowing any glob turns this red.
const PLANTED = [
  'e2e/a.spec.ts',
  'scripts/tests/b.inner.test.mts',
  'server/src/x/c.test.ts',
  'src/d.test.tsx',
  'scripts/e.test.mjs',
  'pinokio-scripts/lib/f.test.js',
  'server/src/test-utils/g.ts',
  'src/test-utils/h.tsx',
  'scripts/lib/scratch-repo.mjs',
];

test('CLI reports a planted bare delete under every scanned glob root', () => {
  const root = mkdtempSync(join(tmpdir(), 'rm-retries-'));
  try {
    for (const f of PLANTED) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), `rmSync(d, { recursive: true, force: true });\n`);
    }
    const r = spawnSync(process.execPath, [CLI, root], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 1);
    for (const f of PLANTED) assert.match(r.stderr, new RegExp(`${f.replace(/[.]/g, '\\.')}:1`), f);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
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
