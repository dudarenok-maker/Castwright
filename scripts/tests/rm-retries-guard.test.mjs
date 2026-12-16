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
// ts/tsx/mts/cts/js/jsx/mjs/cjs): every file under e2e/, scripts/tests/ and
// src/test/; every *.test.* / *.spec.* file under server/src, src, scripts,
// pinokio-scripts and skills/; any file under a `test-utils`, `test-support`
// or `__test-helpers__` dir; and scripts/lib/scratch-repo.mjs by name. The
// verify-cache STEPS[] globs are SCAN_GLOBS itself, so scope and scan cannot
// drift.
//
// BLIND SPOTS (deliberate, cheap to state):
//   - options imported from another module (`rmSync(d, SHARED_OPTS)`): only a
//     same-file `const NAME = { ... }` is resolved, and the lookup takes the
//     FIRST such declaration in the file, ignoring scope. Every identifier
//     after the path argument is folded in (so `RM as T`, `RM!`, `opts ?? RM`,
//     `c ? RM : RM`, `(RM)`, `{ ...RM }` all resolve), which over-approximates:
//     a stray identifier whose const has maxRetries, or a same-named
//     differently-scoped const, can suppress a real finding (fails open). The
//     path argument is never folded, so `const tmp = { maxRetries }` does not
//     suppress `rmSync(tmp.dir, { recursive: true })`;
//   - option-object order and value logic: `{ ...RM, recursive: true }` is
//     judged on the union of RM's keys and the literal, so a spread that
//     itself overrides `maxRetries`/`recursive` is not modelled, and
//     `recursive: false || x` / `recursive: cond ? false : true` count as
//     non-recursive when `recursive: false` appears anywhere in the options;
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
//   - helpers outside SCAN_GLOBS: production code that also deletes
//     recursively (28 sites under server/src and scripts/, 32 counting
//     server/tts-sidecar/scripts) is deliberately out of scope, and a NEW
//     test-support helper outside the dirs above must be added to SCAN_GLOBS
//     by name (scripts/lib/scratch-repo.mjs is);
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

test('resolves a const through as / non-null / ?? / ternary / parens / satisfies', () => {
  const decl = `const RM = { recursive: true, force: true, maxRetries: 5 };\n`;
  for (const opt of ['RM as T', 'RM!', 'opts ?? RM', 'c ? RM : RM', '(RM)', 'RM satisfies T']) {
    assert.deepEqual(findBareRecursiveRm(`${decl}rmSync(d, ${opt});\n`), [], opt);
  }
  const bare = `const RM = { recursive: true, force: true };\n`;
  for (const opt of ['RM as T', 'RM!', 'opts ?? RM', 'c ? RM : RM', '(RM)', 'RM satisfies T']) {
    assert.equal(findBareRecursiveRm(`${bare}rmSync(d, ${opt});\n`).length, 1, opt);
  }
});

test('a spread of a const without maxRetries is flagged; one with it passes', () => {
  const bare = `const RM = { force: true };\nrmSync(d, { ...RM, recursive: true });\n`;
  const good = `const RM = { force: true, maxRetries: 5 };\nrmSync(d, { ...RM, recursive: true });\n`;
  assert.equal(findBareRecursiveRm(bare).length, 1);
  assert.deepEqual(findBareRecursiveRm(good), []);
});

test('the path argument never counts toward maxRetries or const folding', () => {
  // A path variable literally named maxRetries is not an option.
  assert.equal(findBareRecursiveRm(`rmSync(maxRetries, { recursive: true });\n`).length, 1);
  // A first-argument identifier naming an options const is not folded in.
  const src = `const tmp = { maxRetries: 5 };\nrmSync(tmp, { recursive: true });\n`;
  assert.equal(findBareRecursiveRm(src).length, 1);
});

test('a single-argument call carries no options, so a path const is not folded', () => {
  const src = `const tmp = { recursive: true };\nrmSync(tmp);\n`;
  assert.deepEqual(findBareRecursiveRm(src), []);
});

test('an unrelated same-file const does not suppress a bare delete through the path argument', () => {
  const src = `const tmp = { maxRetries: 5, dir: 'x' };\nrmSync(tmp.dir, { recursive: true, force: true });\n`;
  assert.equal(findBareRecursiveRm(src).length, 1);
});

// One planted bare delete per SCAN_GLOBS root and per extension family, with
// at least one file matched by ONLY that glob (a `.inner.test.mts` under
// scripts/tests matches two globs, so the non-test-named c-test-support.* files
// are what pin scripts/tests/**). Each must be reported, so dropping or
// narrowing any single glob or extension turns this red (checked by mutation:
// every glob, each of mts/mjs/cjs/cts/jsx, `spec`, and the pinokio root).
const PLANTED = [
  'e2e/a.spec.ts',
  'scripts/tests/b.inner.test.mts',
  'scripts/tests/c-test-support.mjs',
  'scripts/tests/c-test-support.mts',
  'server/src/x/l.test.mts',
  'src/m.test.cjs',
  'src/n.test.jsx',
  'src/o.test.cts',
  'src/p.spec.ts',
  'server/src/routes/__test-helpers__/h.ts',
  'server/src/upgrade/test-support/i.ts',
  'src/test/j-helper.ts',
  'skills/k.test.ts',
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
