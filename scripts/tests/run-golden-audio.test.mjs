// Runs under `npm run test:hooks` (node --test over scripts/tests/*.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, symlinkSync, rmdirSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import {
  maxNvidiaSmiUtil,
  gpuBusyWarningFor,
  CONTENTION_UNKNOWN_MESSAGE,
  warnIfGpuBusyForBless,
  run,
} from '../run-golden-audio.mjs';

// Resolve relative to THIS file, not the process cwd — `node --test` can be
// invoked from a different working directory than the repo root (e.g. a
// worktree helper, or an editor's test runner), and a bare relative path
// would then silently read the wrong file or throw ENOENT.
const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_PATH = join(HERE, '..', 'run-golden-audio.mjs');
const REPO_ROOT = join(HERE, '..', '..');
const src = readFileSync(SRC_PATH, 'utf8');

// The exact non-leaking shape both Suite calls must use: `undefined` (not
// `{}`) on the non-bless arm, so `run()`'s `{ ...scrubGitEnv(), ...env }`
// spread actually clears an ambient GOLDEN_BLESS instead of leaving it to
// leak through. Anchored on the `'1'` / `undefined` ORDER, so an inverted
// ternary (`bless ? undefined : '1'`) fails this regex — it would silently
// bless on every non-bless run and assert on every bless run.
const BLESS_ENV_SHAPE = /GOLDEN_BLESS:\s*bless\s*\?\s*'1'\s*:\s*undefined/;

// #2036 review round 2, finding R2: a previous version of this test sliced
// the source text from `run('assembly (Suite B)'` to the next `\n  }`,
// anchoring on the wrapper's exact nesting depth (two spaces). De-indenting
// that closing brace by even one level — which the #2036 `isDirectInvocation`
// wrapper did in passing — let the slice run past Suite B's call entirely and
// swallow Suite A's env object too, so a mutated Suite B call (env: {} —
// reintroducing the exact ambient-bless leak this test exists to prevent)
// still matched somewhere inside the widened slice and stayed green. Counting
// occurrences instead of slicing is depth-independent: it can't be widened by
// a reindent, because there is no window to widen.
test('GOLDEN_BLESS is cleared (not left ambient) on the non-bless path for BOTH suites', () => {
  const occurrences = [...src.matchAll(/GOLDEN_BLESS:[^\n,}]*/g)].map((m) => m[0]);
  assert.equal(
    occurrences.length,
    2,
    `expected exactly 2 "GOLDEN_BLESS:" occurrences (Suite A's run() + Suite B's), ` +
      `found ${occurrences.length}: ${JSON.stringify(occurrences)} — a suite's env object ` +
      'was removed, duplicated, or no longer sets GOLDEN_BLESS at all',
  );
  for (const occurrence of occurrences) {
    assert.match(
      occurrence,
      BLESS_ENV_SHAPE,
      `"${occurrence}" must set GOLDEN_BLESS to exactly \`1\` when blessing and ` +
        '`undefined` (which clears an ambient value) otherwise — an inverted ternary, ' +
        'or a bare `env: {}`, must fail this test',
    );
  }
});

// #1994 — a bare `--sidecar-only --bless` (no `--engine`) must not silently
// re-bless qwen-duration-baseline.json alongside kokoro-baseline.json /
// instruct-baseline.json: Qwen duration requires an explicit `--engine=qwen`
// selector. `pytestArgs` is built inline (not an exported function, unlike
// this file's other testable pieces), so this pins the exact ternary shape
// via source-text anchoring, the same technique `BLESS_ENV_SHAPE` above
// uses — a reordered branch, a dropped `not`, or a swapped condition all
// fail this regex even though `pytestArgs` itself can't be called directly.
// (The companion logic on the PowerShell side — run-golden-tests.ps1's own
// bare-bless guard for a DIRECT `npm run test:golden-audio:sidecar`
// invocation, bypassing this script entirely — has its own unit-testable
// coverage in scripts/lib/golden-bless-pytest-args.ps1 +
// scripts/tests/golden-bless-pytest-args.Tests.ps1; this test covers only
// the Node-side wrapper's own selection logic.)
const PYTEST_ARGS_SHAPE =
  /const pytestArgs = engine\s*\?\s*\[\s*'-k',\s*engine\s*\]\s*:\s*bless\s*\?\s*\[\s*'-k',\s*'not qwen_duration'\s*\]\s*:\s*\[\s*\]/;

test('a bare bless (no --engine) excludes qwen_duration; an explicit --engine runs only that engine', () => {
  assert.match(
    src,
    PYTEST_ARGS_SHAPE,
    'expected pytestArgs to: run only the named engine when --engine is set; ' +
      "otherwise exclude qwen_duration when blessing (bare --bless mustn't touch " +
      'the Qwen duration baseline); otherwise pass no -k filter at all. Any other ' +
      'shape (e.g. always excluding qwen_duration regardless of --engine, or never ' +
      'excluding it on a bare bless) fails this pattern.',
  );
});

// #2193 — run()'s spawned children used to inherit `process.env` verbatim,
// so an ambient GIT_DIR/GIT_WORK_TREE (e.g. exported by a parent git hook,
// or left behind in an operator's shell) would pass straight through to the
// `npm`/pytest child. This calls the real exported `run()` and observes the
// child's OWN view of GIT_DIR — not the options object `run()` built — so a
// regression that reverts the `scrubGitEnv()` spread fails this test.
// `stdio: 'inherit'` (run()'s own default) forwards the child's stdout
// straight to this test process's stdout rather than back through
// spawnSync's return value, so the probe child writes what it saw to a temp
// file instead, which this test then reads back.
//
// #2217 review, F2 — asserting only GIT_DIR's absence is equally satisfied
// by `scrubGitEnv({})` (an empty base, dropping the REST of the parent
// environment too) as by the real fix (`scrubGitEnv()`, which scrubs the
// real `process.env`) — both leave GIT_DIR absent. `GOLDEN_COQUI`,
// `GOLDEN_QWEN_VOICE`, `CUDA_VISIBLE_DEVICES`, etc. all ride the same spread
// as an ordinary ambient var, so this also asserts a decoy non-git ambient
// variable DOES reach the child, ruling out the empty-base regression.
test('run() scrubs an inherited GIT_DIR from the spawned child env, while an unrelated ambient var survives', () => {
  const probeFile = join(
    tmpdir(),
    `run-golden-audio-gitdir-probe-${process.pid}-${Date.now()}.txt`,
  );
  const SENTINEL_KEY = 'RUN_GOLDEN_AUDIO_TEST_SENTINEL';
  const savedGitDir = process.env.GIT_DIR;
  const savedSentinel = process.env[SENTINEL_KEY];
  process.env.GIT_DIR = '/decoy/.git';
  process.env[SENTINEL_KEY] = 'sentinel-value';
  try {
    const code = run('gitdir-probe', process.execPath, [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(probeFile)}, ` +
        `String(process.env.GIT_DIR) + '\\n' + String(process.env.${SENTINEL_KEY}))`,
    ]);
    assert.equal(code, 0);
    const [gitDirSeen, sentinelSeen] = readFileSync(probeFile, 'utf8').split('\n');
    assert.equal(
      gitDirSeen,
      'undefined',
      `expected the spawned child to see no GIT_DIR at all; it saw ${JSON.stringify(gitDirSeen)}`,
    );
    assert.equal(
      sentinelSeen,
      'sentinel-value',
      'expected an unrelated ambient var to survive the scrub and reach the child; saw ' +
        JSON.stringify(sentinelSeen),
    );
  } finally {
    if (savedGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = savedGitDir;
    if (savedSentinel === undefined) delete process.env[SENTINEL_KEY];
    else process.env[SENTINEL_KEY] = savedSentinel;
    rmSync(probeFile, { force: true });
  }
});

// #2193 — the regex test above (line 51) only proves the two call sites
// still WRITE `env: { GOLDEN_BLESS: bless ? '1' : undefined }`; it does not
// prove that shape actually clears an ambient GOLDEN_BLESS at the spawned
// child now that run()'s spread base changed from `process.env` to
// `scrubGitEnv()`. Same probe-file pattern as the GIT_DIR test above.
//
// #2217 review, F1 — the positive control below must NOT set the ambient
// GOLDEN_BLESS to the SAME value ('1') it then asserts the child saw: with
// the ambient also '1', the assertion can't tell "the caller's explicit '1'
// reached the child" from "the ambient '1' leaked through uncleared" — those
// are two different bugs and the control was blind to the first. Fixed by
// deleting the ambient entirely before the control run, so a '1' at the
// child can only have come from the caller-supplied `env`. What this now
// catches: a `run()` that honours a caller key only when its value is
// `undefined` (i.e. only ever clears, never sets) and silently drops any
// caller key carrying a real value — which in production would make
// `npm run test:golden-audio -- --bless` silently degrade to an ordinary
// assert run that never blesses.
test('run() clears an ambient GOLDEN_BLESS via an explicit undefined, and honours an explicit "1" with no ambient present', () => {
  const probeFile = join(
    tmpdir(),
    `run-golden-audio-bless-probe-${process.pid}-${Date.now()}.txt`,
  );
  const savedBless = process.env.GOLDEN_BLESS;
  try {
    // Non-bless shape: an ambient '1' must be cleared by an explicit `undefined`.
    process.env.GOLDEN_BLESS = '1';
    run(
      'bless-probe-clear',
      process.execPath,
      [
        '-e',
        `require('fs').writeFileSync(${JSON.stringify(probeFile)}, String(process.env.GOLDEN_BLESS))`,
      ],
      { env: { GOLDEN_BLESS: undefined } },
    );
    const seenWhileClearing = readFileSync(probeFile, 'utf8');
    assert.equal(
      seenWhileClearing,
      'undefined',
      'an explicit `undefined` must clear the ambient GOLDEN_BLESS at the spawned child; saw ' +
        JSON.stringify(seenWhileClearing),
    );

    // Positive control: bless shape, with NO ambient GOLDEN_BLESS at all —
    // the child can only see '1' if run() actually forwarded the caller's
    // explicit value, not because it happened to match a leaked ambient one.
    delete process.env.GOLDEN_BLESS;
    run(
      'bless-probe-set',
      process.execPath,
      [
        '-e',
        `require('fs').writeFileSync(${JSON.stringify(probeFile)}, String(process.env.GOLDEN_BLESS))`,
      ],
      { env: { GOLDEN_BLESS: '1' } },
    );
    const seenWhileSetting = readFileSync(probeFile, 'utf8');
    assert.equal(
      seenWhileSetting,
      '1',
      'an explicit GOLDEN_BLESS: "1" must still reach the spawned child even with no ambient ' +
        `value present; saw ${JSON.stringify(seenWhileSetting)}`,
    );
  } finally {
    if (savedBless === undefined) delete process.env.GOLDEN_BLESS;
    else process.env.GOLDEN_BLESS = savedBless;
    rmSync(probeFile, { force: true });
  }
});

test('the header documents that --bless follows suite selection', () => {
  assert.match(src, /--bless[\s\S]{0,400}suite selection/i);
});

// #2036: the GPU-contention warning used to read only the FIRST GPU line
// (`parseNvidiaSmiUtil`), which on a dual-GPU box misses a busy SECOND card —
// the exact scenario it exists to catch. `maxNvidiaSmiUtil` / `gpuBusyWarningFor`
// take a local max() over every parsed line instead.

test('maxNvidiaSmiUtil takes the max across a two-GPU output, not just the first line', () => {
  // cuda:0 (4070) idle at 3%, cuda:1 (5070 Ti) busy at 97% — the second line
  // is the busy one, mirroring this dev box's real dual-GPU shape.
  assert.equal(maxNvidiaSmiUtil('3\n97\n'), 97);
  // Order shouldn't matter.
  assert.equal(maxNvidiaSmiUtil('97\n3\n'), 97);
});

test('maxNvidiaSmiUtil returns null on empty / unparseable output', () => {
  assert.equal(maxNvidiaSmiUtil(''), null);
  assert.equal(maxNvidiaSmiUtil('\n'), null);
  assert.equal(maxNvidiaSmiUtil('N/A\nN/A\n'), null);
});

test('maxNvidiaSmiUtil ignores unparseable lines but keeps the max of the rest', () => {
  assert.equal(maxNvidiaSmiUtil('N/A\n85\n'), 85);
});

test('gpuBusyWarningFor fires when the SECOND GPU (not the first) is over threshold', () => {
  // cuda:0 idle (3%), cuda:1 busy (97%) — a first-line-only read (the pre-#2036
  // behaviour) would see 3% and stay silent, missing exactly this case.
  const warning = gpuBusyWarningFor('3\n97\n');
  assert.notEqual(warning, null);
  assert.match(warning, /\[contention\] GPU busy \(~97% util\)/);
});

test('gpuBusyWarningFor stays silent when every GPU is under threshold', () => {
  assert.equal(gpuBusyWarningFor('3\n12\n'), null);
});

// #6437: a bless pinned with CUDA_VISIBLE_DEVICES must not warn about a card it
// cannot use. Card 0 idle, card 1 busy. The filter applies only under
// CUDA_DEVICE_ORDER=PCI_BUS_ID, where CUDA's numbering matches nvidia-smi's.
const PCI = 'PCI_BUS_ID';

test('gpuBusyWarningFor ignores a busy card outside CUDA_VISIBLE_DEVICES', () => {
  assert.equal(gpuBusyWarningFor('0\n93\n', '0', PCI), null);
});

test('gpuBusyWarningFor considers every card unless CUDA_DEVICE_ORDER is PCI_BUS_ID', () => {
  for (const order of [undefined, '', 'FASTEST_FIRST']) {
    assert.match(gpuBusyWarningFor('0\n93\n', '0', order), /~93% util/, String(order));
  }
});

test('gpuBusyWarningFor considers every card when CUDA_VISIBLE_DEVICES is unset or empty', () => {
  assert.match(gpuBusyWarningFor('0\n93\n', undefined, PCI), /~93% util/);
  assert.match(gpuBusyWarningFor('0\n93\n', '', PCI), /~93% util/);
});

test('gpuBusyWarningFor warns when a card named by CUDA_VISIBLE_DEVICES is busy', () => {
  assert.match(gpuBusyWarningFor('0\n93\n', '1', PCI), /~93% util/);
  assert.match(gpuBusyWarningFor('0\n93\n', '1,0', PCI), /~93% util/);
});

test('gpuBusyWarningFor counts every listed card and only the listed ones', () => {
  assert.match(gpuBusyWarningFor('0\n93\n', '0,1', PCI), /~93% util/);
  assert.equal(gpuBusyWarningFor('0\n93\n5\n', '0,2', PCI), null);
});

test('gpuBusyWarningFor falls back to all cards on a non-integer CUDA_VISIBLE_DEVICES', () => {
  for (const value of ['GPU-73e7270e', 'MIG-GPU-73e7270e/1/0', '0,GPU-73e7270e', '-1']) {
    assert.match(gpuBusyWarningFor('0\n93\n', value, PCI), /~93% util/, value);
  }
});

test('gpuBusyWarningFor reports CONTENTION_UNKNOWN when a listed card has no readable value', () => {
  assert.equal(gpuBusyWarningFor('N/A\n93\n', '0', PCI), CONTENTION_UNKNOWN_MESSAGE);
});

test('gpuBusyWarningFor names CUDA_VISIBLE_DEVICES when it matches no nvidia-smi row', () => {
  const warning = gpuBusyWarningFor('0\n93\n', '2', PCI);
  assert.match(warning, /CUDA_VISIBLE_DEVICES="2" matched no card/);
  assert.match(warning, /unknown, not ruled out/);
  // With no rows at all, nvidia-smi is what failed.
  assert.equal(gpuBusyWarningFor('', '2', PCI), CONTENTION_UNKNOWN_MESSAGE);
});

test('warnIfGpuBusyForBless passes CUDA_VISIBLE_DEVICES and CUDA_DEVICE_ORDER through', () => {
  const warnings = (env) => {
    const logged = [];
    warnIfGpuBusyForBless({
      env,
      spawn: () => ({ status: 0, stdout: '0\n93\n' }),
      isBless: true,
      log: (line) => logged.push(line),
    });
    return logged;
  };
  assert.deepEqual(warnings({ CUDA_VISIBLE_DEVICES: '0', CUDA_DEVICE_ORDER: PCI }), []);
  assert.match(warnings({ CUDA_VISIBLE_DEVICES: '1', CUDA_DEVICE_ORDER: PCI })[0], /~93% util/);
  assert.match(warnings({ CUDA_VISIBLE_DEVICES: '0' })[0], /~93% util/);
});

// The production call passes neither `env` nor `log`, so their defaults are what
// a real bless runs with.
test('warnIfGpuBusyForBless reads process.env and logs through console.log by default', () => {
  const keys = ['CUDA_VISIBLE_DEVICES', 'CUDA_DEVICE_ORDER'];
  const saved = keys.map((key) => process.env[key]);
  const savedLog = console.log;
  const logged = [];
  const call = (visible) => {
    process.env.CUDA_VISIBLE_DEVICES = visible;
    logged.length = 0;
    warnIfGpuBusyForBless({ spawn: () => ({ status: 0, stdout: '0\n93\n' }), isBless: true });
    return [...logged];
  };
  try {
    process.env.CUDA_DEVICE_ORDER = PCI;
    console.log = (line) => logged.push(line);
    const idleCardListed = call('0');
    const busyCardListed = call('1');
    console.log = savedLog;
    assert.deepEqual(idleCardListed, []);
    assert.equal(busyCardListed.length, 1);
    assert.match(busyCardListed[0], /~93% util/);
  } finally {
    console.log = savedLog;
    keys.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
  }
});

test('the direct-invocation block runs the bless contention check with its defaults', () => {
  const mainBlock = src.slice(src.indexOf('if (isDirectInvocation) {'));
  assert.match(mainBlock, /^ {2}warnIfGpuBusyForBless\(\);/m);
});

// #2036 review round 2, finding R4: an absent/unparseable probe used to
// return `null` here — indistinguishable at the console from "checked, GPU
// idle". On a `--bless` run that permanently re-records thresholds, "I could
// not tell" is materially different information from "it was idle", so it
// now gets its own message instead of silently reading as the good case.
test('gpuBusyWarningFor reports CONTENTION_UNKNOWN, not silence, on empty/unparseable nvidia-smi output', () => {
  assert.equal(gpuBusyWarningFor(''), CONTENTION_UNKNOWN_MESSAGE);
  assert.equal(gpuBusyWarningFor('N/A\n'), CONTENTION_UNKNOWN_MESSAGE);
});

// #2036 review round 2, finding R1: `isDirectInvocation`'s strict
// `import.meta.url` equality check silently evaluates false — and the whole
// script silently exits 0 having run nothing — whenever the invoked path
// crosses a symlink or junction. Node resolves symlinks when computing the
// entry module's own `import.meta.url`, but `pathToFileURL(argv[1])` reflects
// the raw, unresolved invocation path, so the two sides disagree even for a
// perfectly ordinary `node scripts/run-golden-audio.mjs`. Verified directly:
//   import.meta.url             file:///…/real/probe.mjs
//   pathToFileURL(argv[1]).href file:///…/link/probe.mjs
// This repo junctions aggressively for worktrees, and POSIX's `/tmp` is
// itself commonly a symlink (macOS: `/tmp` -> `/private/tmp`), so this is not
// a hypothetical shape. Reproduces it for real: a link stands in for a
// worktree root, and the script is invoked THROUGH it via a real subprocess
// (an in-process import can't reproduce an argv[1]-vs-import.meta.url
// mismatch — argv[1] would just be the test runner's own path). That real
// subprocess is what proves the guard, not the pure exports.
//
// #2036 review round 2, finding R2: an earlier version of this test invoked
// `--assembly-only` for real, reaching the real Suite B — real ffmpeg, real
// `synthesiseChapter`, real two-pass loudnorm — inside `npm run test:hooks`,
// which runs in pre-commit, pre-push, `test:all` AND `verify.yml`'s
// `lint-and-checks` job (which does not install ffmpeg). So this test spawns
// with `RUN_GOLDEN_AUDIO_PROBE_GUARD_ONLY=1`, an internal, undocumented test
// hook (see its call site in run-golden-audio.mjs) that proves the guard
// resolved TRUE and exits before either suite is spawned — no ffmpeg, no
// weights, no venv needed, and it still goes red if the guard reverts to
// strict-only (mutation-verified: reverting `computeIsDirectInvocation` to
// the strict-only check left the probe line unprinted and this test red).
test('a junction/symlink earlier in the invoked path does not silently no-op the guard', (t) => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'rga-junction-'));
  const linkPath = join(tmpRoot, 'repo-link');
  let linkCreated = false;
  try {
    try {
      // 'junction' is honoured on Windows; POSIX ignores the type argument
      // and creates an ordinary symlink to the directory — both reproduce
      // the same import.meta.url-vs-argv[1] mismatch, so no OS branch is
      // needed for creation. #2036 review round 2, finding R4: a restricted
      // container, a hardened Windows policy, or a filesystem without
      // reparse-point support can make this throw (EPERM and friends) — skip
      // rather than fail the whole suite over an environment that can't
      // exercise this scenario at all.
      symlinkSync(REPO_ROOT, linkPath, 'junction');
      linkCreated = true;
    } catch (err) {
      t.skip(`cannot create a symlink/junction in this environment: ${err.message}`);
      return;
    }

    const target = join(linkPath, 'scripts', 'run-golden-audio.mjs');
    const r = spawnSync(process.execPath, [target, '--assembly-only'], {
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, CUDA_VISIBLE_DEVICES: '', RUN_GOLDEN_AUDIO_PROBE_GUARD_ONLY: '1' },
      windowsHide: true,
    });
    assert.equal(
      r.status,
      0,
      `expected a clean exit through the junction; got status=${r.status}, ` +
        `error=${r.error}, stderr=${r.stderr}`,
    );
    assert.match(
      r.stdout,
      /direct-invocation guard resolved TRUE/,
      'the guard must have resolved TRUE through the junction — empty/silent stdout ' +
        `means it silently no-op'd. stdout was: ${JSON.stringify(r.stdout)}`,
    );
    // The probe hook exits before either suite's own `run()` call, so its
    // "=== golden-audio: …" label must never appear — if it does, the probe
    // didn't actually pre-empt a real suite spawn, and this test would no
    // longer be proving what its own name claims.
    assert.doesNotMatch(r.stdout, /=== golden-audio:/);
  } finally {
    // Remove the link FIRST, and only proceed to the recursive delete once
    // that succeeded — never a recursive delete while the link might still
    // be present, which would follow it straight into the real repo this
    // test points at (the exact worktree-teardown hazard CLAUDE.md warns
    // about). #2036 review round 2, finding R3: `rmdirSync` removes just the
    // reparse point on Windows (a junction OR a symlink-to-directory), but
    // throws ENOTDIR for an ordinary symlink on POSIX — `unlinkSync` is the
    // POSIX-correct non-recursive removal for a symlink there.
    let junctionRemoved = !linkCreated;
    if (linkCreated) {
      try {
        if (process.platform === 'win32') rmdirSync(linkPath);
        else unlinkSync(linkPath);
        junctionRemoved = true;
      } catch (cleanupErr) {
        console.error(
          'run-golden-audio test: failed to remove the junction at',
          linkPath,
          '— leaving the temp dir in place rather than risk a recursive delete ' +
            'through a still-live link:',
          cleanupErr,
        );
      }
    }
    if (junctionRemoved) rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
