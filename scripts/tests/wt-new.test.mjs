// Tests for scripts/wt-new.mjs port-allocation + branch-name validation +
// .env.local rendering + install-step wiring, and for scripts/lib/branch-name.mjs.
// Run via `npm run test:hooks` (node --test, no extra deps).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBranchName } from '../lib/branch-name.mjs';
import {
  buildInstallCommands,
  computePorts,
  parseArgs,
  renderEnvLocal,
  renderLaunchBlock,
  renderServerEnv,
  extractSlotFromEnvLocal,
  findClaimedSlots,
  collectSlotClaims,
  listWorktreePaths,
  allocateNextSlot,
  main as wtNewMain,
} from '../wt-new.mjs';
import { parseEnvLocal, parseWorktreePorcelain, buildRows } from '../wt-list.mjs';
import { readSlotClaims } from '../lib/worktree-slot.mjs';
import { scrubGitEnvForThrowawayRepo } from '../git-env.mjs';

// ---- parseBranchName --------------------------------------------------------

const acceptedBranches = [
  ['feat/server-batch-retry', { type: 'feat', scope: 'server', slug: 'batch-retry' }],
  ['fix/frontend-voice-swatch-click', { type: 'fix', scope: 'frontend', slug: 'voice-swatch-click' }],
  ['refactor/sidecar-synth-pipeline', { type: 'refactor', scope: 'sidecar', slug: 'synth-pipeline' }],
  ['docs/docs-plan-38', { type: 'docs', scope: 'docs', slug: 'plan-38' }],
  ['chore/deps-bump-vitest', { type: 'chore', scope: 'deps', slug: 'bump-vitest' }],
  ['perf/server-cache-prompts', { type: 'perf', scope: 'server', slug: 'cache-prompts' }],
  ['test/e2e-sticky-generation', { type: 'test', scope: 'e2e', slug: 'sticky-generation' }],
  ['build/deps-bump-node', { type: 'build', scope: 'deps', slug: 'bump-node' }],
  ['ci/ci-pin-node-version', { type: 'ci', scope: 'ci', slug: 'pin-node-version' }],
];

for (const [branch, expected] of acceptedBranches) {
  test(`parseBranchName accepts ${branch}`, () => {
    const result = parseBranchName(branch);
    assert.equal(result.ok, true, `expected ok for ${branch}: ${JSON.stringify(result)}`);
    assert.equal(result.type, expected.type);
    assert.equal(result.scope, expected.scope);
    assert.equal(result.slug, expected.slug);
  });
}

const rejectedBranches = [
  '',
  'feat/server', // no slug
  'feat/server-', // slug is empty after dash
  'feat-server-thing', // no slash
  'wip/server-thing', // unknown type
  'feat/unknown-thing', // unknown scope
  'feat/Server-Caps', // uppercase
  'main',
  'feat/server-batch_retry', // underscore not allowed
  'feat//server-thing', // double slash
  null,
  undefined,
  123,
];

for (const branch of rejectedBranches) {
  test(`parseBranchName rejects ${JSON.stringify(branch)}`, () => {
    const result = parseBranchName(branch);
    assert.equal(result.ok, false, `expected reject for ${JSON.stringify(branch)}`);
    assert.ok(typeof result.reason === 'string' && result.reason.length > 0);
  });
}

// ---- computePorts -----------------------------------------------------------

test('computePorts slot 0 yields stock ports (main worktree)', () => {
  const ports = computePorts(0);
  assert.equal(ports.VITE_PORT, 5173);
  assert.equal(ports.PORT, 8080);
  assert.equal(ports.VITE_API_PORT, 8080);
  assert.equal(ports.LOCAL_TTS_PORT, 9000);
  assert.equal(ports.PLAYWRIGHT_PORT, 5174);
});

test('computePorts slot 1 offsets every port by +10', () => {
  const ports = computePorts(1);
  assert.equal(ports.VITE_PORT, 5183);
  assert.equal(ports.PORT, 8090);
  assert.equal(ports.VITE_API_PORT, 8090);
  assert.equal(ports.LOCAL_TTS_PORT, 9010);
  assert.equal(ports.PLAYWRIGHT_PORT, 5184);
});

test('computePorts slot 2 offsets every port by +20', () => {
  const ports = computePorts(2);
  assert.equal(ports.VITE_PORT, 5193);
  assert.equal(ports.PORT, 8100);
  assert.equal(ports.LOCAL_TTS_PORT, 9020);
  assert.equal(ports.PLAYWRIGHT_PORT, 5194);
});

test('computePorts slot 9 offsets every port by +90', () => {
  const ports = computePorts(9);
  assert.equal(ports.VITE_PORT, 5263);
  assert.equal(ports.PORT, 8170);
  assert.equal(ports.LOCAL_TTS_PORT, 9090);
  assert.equal(ports.PLAYWRIGHT_PORT, 5264);
});

test('computePorts keeps VITE_API_PORT == PORT so the Vite proxy stays correct', () => {
  for (const slot of [0, 1, 2, 5, 9]) {
    const ports = computePorts(slot);
    assert.equal(
      ports.VITE_API_PORT,
      ports.PORT,
      `slot ${slot}: proxy target must match server port`,
    );
  }
});

test('computePorts rejects negative or non-integer slots', () => {
  assert.throws(() => computePorts(-1));
  assert.throws(() => computePorts(1.5));
  assert.throws(() => computePorts('1'));
  assert.throws(() => computePorts(null));
});

// ---- renderEnvLocal ---------------------------------------------------------

test('renderEnvLocal emits all five port variables', () => {
  const ports = computePorts(2);
  const env = renderEnvLocal({ slot: 2, branch: 'feat/server-foo', ports });
  for (const key of ['VITE_PORT', 'PORT', 'VITE_API_PORT', 'LOCAL_TTS_PORT', 'PLAYWRIGHT_PORT']) {
    assert.match(env, new RegExp(`^${key}=`, 'm'), `missing ${key}`);
  }
});

test('renderEnvLocal header names the source script and slot', () => {
  const env = renderEnvLocal({ slot: 3, branch: 'fix/frontend-x', ports: computePorts(3) });
  assert.match(env, /scripts\/wt-new\.mjs/);
  assert.match(env, /slot 3/);
  assert.match(env, /fix\/frontend-x/);
});

test('renderEnvLocal is round-trippable via parseEnvLocal', () => {
  const ports = computePorts(4);
  const env = renderEnvLocal({ slot: 4, branch: 'feat/server-bar', ports });
  const parsed = parseEnvLocal(env);
  assert.equal(parsed.VITE_PORT, String(ports.VITE_PORT));
  assert.equal(parsed.PORT, String(ports.PORT));
  assert.equal(parsed.LOCAL_TTS_PORT, String(ports.LOCAL_TTS_PORT));
  assert.equal(parsed.PLAYWRIGHT_PORT, String(ports.PLAYWRIGHT_PORT));
});

// ---- renderServerEnv (#2345 — server/.env isolation) ------------------------

test('renderServerEnv PORT matches renderEnvLocal PORT for the same slot (must not drift)', () => {
  for (const slot of [0, 1, 2, 5, 9]) {
    const ports = computePorts(slot);
    const envLocal = parseEnvLocal(renderEnvLocal({ slot, branch: 'feat/server-x', ports }));
    const serverEnv = parseEnvLocal(renderServerEnv({ slot, branch: 'feat/server-x', ports }));
    assert.equal(
      serverEnv.PORT,
      envLocal.PORT,
      `slot ${slot}: server/.env PORT must match .env.local PORT`,
    );
  }
});

test('renderServerEnv sets an isolated WORKSPACE_DIR (not the primary checkout, relative to server/)', () => {
  const ports = computePorts(1);
  const serverEnv = parseEnvLocal(renderServerEnv({ slot: 1, branch: 'feat/server-x', ports }));
  assert.ok(serverEnv.WORKSPACE_DIR, 'WORKSPACE_DIR must be set');
  // Relative (not absolute) — resolves against THIS worktree's own server/
  // per server/src/workspace/paths.ts, so it's isolated purely by virtue of
  // living inside this worktree, without hardcoding a disk path.
  assert.ok(
    !/^[A-Za-z]:[\\/]/.test(serverEnv.WORKSPACE_DIR) && !serverEnv.WORKSPACE_DIR.startsWith('/'),
    `WORKSPACE_DIR should be relative, got ${serverEnv.WORKSPACE_DIR}`,
  );
});

// #2347: a folder saved in Settings (workspaceDirOverride) outranks WORKSPACE_DIR,
// so the isolation this file promises holds only while none is saved. The
// generated header has to say so rather than promise it unconditionally.
test('renderServerEnv header says isolation is conditional on no saved workspace folder', () => {
  const ports = computePorts(1);
  const text = renderServerEnv({ slot: 1, branch: 'feat/server-x', ports });
  assert.match(text, /saved in Settings/i);
  assert.match(text, /workspaceDirOverride/);
});

test('renderServerEnv still carries PORT and WORKSPACE_DIR', () => {
  const ports = computePorts(2);
  const serverEnv = parseEnvLocal(renderServerEnv({ slot: 2, branch: 'feat/server-x', ports }));
  assert.equal(serverEnv.PORT, String(ports.PORT));
  assert.ok(serverEnv.WORKSPACE_DIR, 'WORKSPACE_DIR must be set');
});

// #2632 fix: LOCAL_TTS_PORT MUST appear in the generated server/.env so both
// the server (spawn-sidecar.ts → resolveSidecarPort, getResolvedSidecarUrl)
// and sidecar (start.ps1/start.sh) read the same variable and coordinate on
// the same port. Before #2632, spawn-sidecar.ts and sidecar-owner.ts hardcoded
// :9000, and every request path hardcoded localhost:9000 — setting LOCAL_TTS_PORT
// here alone would have diverged them. Now both read it, so per-worktree isolation
// works and two worktrees never fight over :9000.
test('renderServerEnv sets LOCAL_TTS_PORT so server and sidecar coordinate on the per-worktree port (#2632)', () => {
  const ports = computePorts(1);
  const env = renderServerEnv({ slot: 1, branch: 'feat/server-x', ports });
  const parsed = parseEnvLocal(env);
  assert.equal(
    parsed.LOCAL_TTS_PORT,
    '9010',
    'server/.env must carry LOCAL_TTS_PORT matching the slot so spawn-sidecar and getResolvedSidecarUrl both probe/talk on the same per-worktree port (#2632)',
  );
  assert.match(env, /^LOCAL_TTS_PORT=9010$/m);
});

test('renderServerEnv never carries secret-shaped keys copied from a primary .env', () => {
  const ports = computePorts(0);
  const env = renderServerEnv({ slot: 0, branch: 'feat/server-x', ports });
  const parsed = parseEnvLocal(env);
  for (const secretKey of [
    'GEMINI_API_KEY',
    'OLLAMA_MODEL',
    'GEMINI_MODEL',
    'VOICE_STYLE_MODEL',
    'ANALYZER',
  ]) {
    assert.equal(parsed[secretKey], undefined, `${secretKey} must not appear in generated server/.env`);
  }
  // Belt-and-suspenders: no line is an ASSIGNMENT of a key containing
  // API_KEY (the header prose legitimately explains "no GEMINI_API_KEY" as
  // text — that's not a config line, so a bare substring match would be a
  // false positive; anchor to line-start so only a real `KEY=` counts).
  assert.doesNotMatch(env, /^[A-Z_]*API_KEY=/m);
});

test('renderServerEnv header names the source script and slot (matches renderEnvLocal convention)', () => {
  const env = renderServerEnv({ slot: 3, branch: 'fix/frontend-x', ports: computePorts(3) });
  assert.match(env, /scripts\/wt-new\.mjs/);
  assert.match(env, /slot 3/);
  assert.match(env, /fix\/frontend-x/);
});

test('renderLaunchBlock server port matches renderServerEnv PORT for the same slot', () => {
  for (const slot of [0, 1, 4]) {
    const ports = computePorts(slot);
    const serverEnv = parseEnvLocal(renderServerEnv({ slot, branch: 'feat/server-x', ports }));
    const block = renderLaunchBlock({
      worktreePath: 'C:/Claude/Projects/wt-foo',
      branch: 'feat/server-x',
      ports,
      slot,
      install: true,
    });
    assert.match(
      block,
      new RegExp(`server :${serverEnv.PORT}\\b`),
      `slot ${slot}: printed launch block server port must match generated server/.env PORT`,
    );
  }
});

// ---- parseWorktreePorcelain (consumed by wt-list) ---------------------------

test('parseWorktreePorcelain extracts path + branch for each worktree', () => {
  const sample = [
    'worktree C:/Claude/Projects/Audiobook-Generator',
    'HEAD abc123',
    'branch refs/heads/main',
    '',
    'worktree C:/Claude/Projects/wt-batch-retry',
    'HEAD def456',
    'branch refs/heads/feat/server-batch-retry',
    '',
  ].join('\n');
  const trees = parseWorktreePorcelain(sample);
  assert.equal(trees.length, 2);
  assert.equal(trees[0].path, 'C:/Claude/Projects/Audiobook-Generator');
  assert.equal(trees[0].branch, 'main');
  assert.equal(trees[1].path, 'C:/Claude/Projects/wt-batch-retry');
  assert.equal(trees[1].branch, 'feat/server-batch-retry');
});

test('parseWorktreePorcelain handles detached HEAD', () => {
  const sample = ['worktree C:/some/path', 'HEAD abc123', 'detached', ''].join('\n');
  const trees = parseWorktreePorcelain(sample);
  assert.equal(trees.length, 1);
  assert.equal(trees[0].branch, '(detached)');
});

test('parseWorktreePorcelain captures a `locked <reason>` marker', () => {
  // Consumed as scripts/wt-gc.mjs's refusal #7. Discarding this line made a
  // locked worktree read `prunable? yes`: --prune stripped its junctions and
  // only THEN hit `fatal: cannot remove a locked working tree`.
  const sample = [
    'worktree C:/wt/locked',
    'HEAD abc123',
    'branch refs/heads/feat/locked',
    'locked agent lane in flight',
    '',
  ].join('\n');
  const trees = parseWorktreePorcelain(sample);
  assert.equal(trees[0].locked, true);
  assert.equal(trees[0].lockReason, 'agent lane in flight');
});

test('parseWorktreePorcelain captures a bare `locked` marker (lock taken with no reason)', () => {
  const sample = ['worktree C:/wt/locked', 'HEAD abc123', 'branch refs/heads/feat/locked', 'locked', ''].join('\n');
  const trees = parseWorktreePorcelain(sample);
  assert.equal(trees[0].locked, true);
  assert.equal(trees[0].lockReason, '');
});

test('parseWorktreePorcelain reports locked:false for an unlocked worktree (proves the flag is read, not always-on)', () => {
  const sample = ['worktree C:/wt/open', 'HEAD abc123', 'branch refs/heads/feat/open', ''].join('\n');
  const trees = parseWorktreePorcelain(sample);
  assert.equal(trees[0].locked, false);
  assert.equal(trees[0].lockReason, null);
});

test('parseWorktreePorcelain does not leak one tree\'s lock onto the next', () => {
  const sample = [
    'worktree C:/wt/locked',
    'HEAD abc123',
    'branch refs/heads/feat/locked',
    'locked in flight',
    '',
    'worktree C:/wt/open',
    'HEAD def456',
    'branch refs/heads/feat/open',
    '',
  ].join('\n');
  const trees = parseWorktreePorcelain(sample);
  assert.equal(trees[0].locked, true);
  assert.equal(trees[1].locked, false);
});

test('parseEnvLocal skips comments and blank lines', () => {
  const text = ['# header comment', '', 'VITE_PORT=5183', '   PORT=8090   ', '#PORT=999', ''].join(
    '\n',
  );
  const parsed = parseEnvLocal(text);
  assert.equal(parsed.VITE_PORT, '5183');
  assert.equal(parsed.PORT, '8090');
});

// ---- parseArgs (CLI flags) --------------------------------------------------

test('parseArgs defaults: install = true, from = main', () => {
  const args = parseArgs(['feat/server-foo']);
  assert.equal(args.branch, 'feat/server-foo');
  assert.equal(args.from, 'main');
  assert.equal(args.install, true);
});

test('parseArgs honours --no-install', () => {
  const args = parseArgs(['feat/server-foo', '--no-install']);
  assert.equal(args.branch, 'feat/server-foo');
  assert.equal(args.install, false);
});

test('parseArgs --no-install order-independent (flag before branch)', () => {
  const args = parseArgs(['--no-install', 'feat/server-foo']);
  assert.equal(args.branch, 'feat/server-foo');
  assert.equal(args.install, false);
});

test('parseArgs --from coexists with --no-install', () => {
  const args = parseArgs(['feat/server-foo', '--from', 'release/v2', '--no-install']);
  assert.equal(args.branch, 'feat/server-foo');
  assert.equal(args.from, 'release/v2');
  assert.equal(args.install, false);
});

test('parseArgs rejects unknown flags including typos like --noinstall', () => {
  assert.throws(() => parseArgs(['feat/server-foo', '--noinstall']));
  assert.throws(() => parseArgs(['feat/server-foo', '--bogus']));
});

// ---- buildInstallCommands ---------------------------------------------------

function makeTmpWorktree(layout = 'with-server') {
  const dir = mkdtempSync(join(tmpdir(), 'wt-new-test-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'castwright' }));
  if (layout === 'with-server') {
    mkdirSync(join(dir, 'server'));
    writeFileSync(join(dir, 'server', 'package.json'), JSON.stringify({ name: 'castwright-server' }));
  }
  return dir;
}

test('buildInstallCommands returns root + server when both package.json exist', () => {
  const dir = makeTmpWorktree('with-server');
  try {
    const cmds = buildInstallCommands(dir);
    assert.equal(cmds.length, 2);
    assert.deepEqual(cmds[0].args, ['install']);
    assert.equal(cmds[0].cwd, dir);
    assert.equal(cmds[0].label, 'root');
    assert.deepEqual(cmds[1].args, ['install', '--prefix', 'server']);
    assert.equal(cmds[1].cwd, dir);
    assert.equal(cmds[1].label, 'server');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('buildInstallCommands skips server when server/package.json is missing', () => {
  const dir = makeTmpWorktree('no-server');
  try {
    const cmds = buildInstallCommands(dir);
    assert.equal(cmds.length, 1);
    assert.equal(cmds[0].label, 'root');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---- renderLaunchBlock install-aware output ---------------------------------

test('renderLaunchBlock omits npm install when install=true (auto-installed)', () => {
  const block = renderLaunchBlock({
    worktreePath: 'C:/Claude/Projects/wt-foo',
    branch: 'feat/server-foo',
    ports: computePorts(1),
    slot: 1,
    install: true,
  });
  // Body of the launch block should not tell the user to run npm install again.
  assert.doesNotMatch(block, /^\s*npm install\b/m, 'auto-install mode should not print npm install lines');
  assert.match(block, /npm run dev/);
});

test('renderLaunchBlock names the requested base and the first-push command (#4449)', () => {
  const block = renderLaunchBlock({
    worktreePath: 'C:/Claude/Projects/wt-foo',
    branch: 'feat/server-foo',
    from: 'origin/main',
    ports: computePorts(1),
    slot: 1,
    install: true,
  });
  assert.match(block, /branch feat\/server-foo \(from origin\/main,/);
  assert.match(block, /git push -u origin feat\/server-foo/);
});

test('renderLaunchBlock reminds about the .venv AND voices/ junctions for sidecar/TTS work (#2811)', () => {
  const block = renderLaunchBlock({
    worktreePath: 'C:/Claude/Projects/wt-foo',
    branch: 'feat/server-foo',
    ports: computePorts(1),
    slot: 1,
    install: true,
  });
  assert.match(block, /server\/tts-sidecar\/\.venv/);
  assert.match(block, /server\/tts-sidecar\/voices\//);
});

test('renderLaunchBlock includes both npm install lines when install=false', () => {
  const block = renderLaunchBlock({
    worktreePath: 'C:/Claude/Projects/wt-foo',
    branch: 'feat/server-foo',
    ports: computePorts(1),
    slot: 1,
    install: false,
  });
  assert.match(block, /npm install\b.*husky hooks/);
  assert.match(block, /npm install --prefix server/);
});


// ---- extractSlotFromEnvLocal ------------------------------------------------

test('extractSlotFromEnvLocal parses slot from header comment', () => {
  const env = renderEnvLocal({ slot: 2, branch: 'feat/server-foo', ports: computePorts(2) });
  assert.equal(extractSlotFromEnvLocal(env), 2);
});

test('extractSlotFromEnvLocal handles slot 0 (primary)', () => {
  const env = renderEnvLocal({ slot: 0, branch: 'main', ports: computePorts(0) });
  assert.equal(extractSlotFromEnvLocal(env), 0);
});

test('extractSlotFromEnvLocal handles multi-digit slot numbers', () => {
  const env = renderEnvLocal({ slot: 42, branch: 'feat/server-foo', ports: computePorts(42) });
  assert.equal(extractSlotFromEnvLocal(env), 42);
});

test('extractSlotFromEnvLocal returns null when the marker is absent', () => {
  assert.equal(extractSlotFromEnvLocal('# Some comment\nVITE_PORT=5173\n'), null);
});

test('extractSlotFromEnvLocal returns null for empty content', () => {
  assert.equal(extractSlotFromEnvLocal(''), null);
});

test('extractSlotFromEnvLocal ignores a marker phrase below the settings, not just below line 1', () => {
  // The scan covers the leading comment block, so it must stop at the first
  // KEY=value line: a "worktree slot 9" phrase in a hand-added note further
  // down must not be mistaken for the generated marker.
  const env = 'VITE_PORT=5173\n# note: this pairs with worktree slot 9\n';
  assert.equal(extractSlotFromEnvLocal(env), null);
});

test('extractSlotFromEnvLocal round-trips every slot renderEnvLocal writes', () => {
  for (const slot of [0, 1, 5, 20]) {
    const env = renderEnvLocal({ slot, branch: 'feat/server-test', ports: computePorts(slot) });
    assert.equal(extractSlotFromEnvLocal(env), slot, `round-trip failed for slot ${slot}`);
  }
});

// ---- findClaimedSlots -------------------------------------------------------

// Builds a fixture directory holding one subdirectory per fake worktree, and
// returns their absolute paths in the order given. A `slot` of null means the
// tree exists but has no .env.local at all (an EnterWorktree-made tree); a
// string value is written verbatim as the file's contents.
function makeWorktreeFixture(t, specs) {
  const root = mkdtempSync(join(tmpdir(), 'wt-slots-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return specs.map((spec, i) => {
    const treePath = join(root, `tree-${i}`);
    mkdirSync(treePath, { recursive: true });
    if (spec === null) return treePath;
    const contents =
      typeof spec === 'string'
        ? spec
        : renderEnvLocal({ slot: spec, branch: `feat/server-t${i}`, ports: computePorts(spec) });
    writeFileSync(join(treePath, '.env.local'), contents, 'utf8');
    return treePath;
  });
}

test('findClaimedSlots reads the slot each worktree .env.local claims', (t) => {
  const paths = makeWorktreeFixture(t, [0, 3, 1]);
  assert.deepEqual(findClaimedSlots(paths), [0, 1, 3]);
});

test('findClaimedSlots returns an empty list when there are no worktrees', () => {
  assert.deepEqual(findClaimedSlots([]), []);
});

test('findClaimedSlots ignores a worktree with no .env.local (claims no slot)', (t) => {
  // #3052: EnterWorktree / Agent isolation:"worktree" trees never write
  // .env.local. Such a tree must claim nothing and must not block allocation.
  const paths = makeWorktreeFixture(t, [null, 2, null]);
  assert.deepEqual(findClaimedSlots(paths), [2]);
  assert.equal(allocateNextSlot(findClaimedSlots(paths)), 1);
});

test('findClaimedSlots skips an .env.local with no slot marker', (t) => {
  const paths = makeWorktreeFixture(t, ['# hand-written\nVITE_PORT=5173\n', 4]);
  assert.deepEqual(findClaimedSlots(paths), [4]);
});

test('findClaimedSlots de-duplicates two worktrees claiming the same slot', (t) => {
  // The #3052 collision state itself: two live trees both stamped slot 2.
  const paths = makeWorktreeFixture(t, [2, 2, 5]);
  assert.deepEqual(findClaimedSlots(paths), [2, 5]);
});

// ---- allocateNextSlot -------------------------------------------------------

test('allocateNextSlot returns 1 when no slots are claimed', () => {
  assert.equal(allocateNextSlot([]), 1);
});

test('allocateNextSlot fills the lowest gap: claimed [1,3,4] -> 2', () => {
  assert.equal(allocateNextSlot([1, 3, 4]), 2);
});

test('allocateNextSlot returns next after a contiguous run: claimed [1,2,3] -> 4', () => {
  assert.equal(allocateNextSlot([1, 2, 3]), 4);
});

test('allocateNextSlot never hands out slot 0, reserved for the primary checkout', () => {
  // Slot 0 belongs to the primary checkout, so allocation starts at 1 whether
  // or not a tree has stamped slot 0 — including when nothing is claimed and
  // when the first claim already sits above the floor.
  for (const claimed of [[], [0], [0, 1], [1, 3], [0, 2, 3], [4]]) {
    const got = allocateNextSlot(claimed);
    assert.ok(got >= 1, `allocateNextSlot(${JSON.stringify(claimed)}) returned ${got}, below the floor`);
  }
  assert.equal(allocateNextSlot([0]), 1);
  assert.equal(allocateNextSlot([0, 1]), 2);
});

test('allocateNextSlot returns the first gap in a sparse claim: [1,2,5,10] -> 3', () => {
  assert.equal(allocateNextSlot([1, 2, 5, 10]), 3);
});

test('allocateNextSlot never returns a slot that is already claimed', () => {
  const claimedSets = [[], [1], [0, 1], [1, 3, 4], [1, 2, 5, 10], [2, 3], [0, 2, 3, 7]];
  for (const claimed of claimedSets) {
    const got = allocateNextSlot(claimed);
    assert.ok(got >= 1, `slot ${got} for claimed ${JSON.stringify(claimed)} must be >= 1`);
    assert.ok(
      !claimed.includes(got),
      `allocateNextSlot(${JSON.stringify(claimed)}) returned already-claimed slot ${got}`,
    );
  }
});

// The #3052 regression. Old behaviour allocated `slot = <number of worktrees>`.
// Fixture: five trees were created at slots 0..4, then slots 1 and 2 were torn
// down. Three trees survive (0, 3, 4), so the old count-based rule hands the
// next tree slot 3 — colliding head-on with the surviving tree already on 3.
// The fix allocates the lowest unclaimed slot, 1.
test('allocateNextSlot does not re-issue a surviving worktree slot after teardown (#3052)', (t) => {
  const paths = makeWorktreeFixture(t, [0, 3, 4]);
  const claimed = findClaimedSlots(paths);
  assert.deepEqual(claimed, [0, 3, 4]);

  const allocated = allocateNextSlot(claimed);

  // Passes only under the fix; the old count-based rule yields paths.length === 3.
  assert.equal(allocated, 1, 'expected the lowest free slot');
  assert.notEqual(
    allocated,
    paths.length,
    `old count-based allocation would have returned ${paths.length}, colliding with a live tree`,
  );
  assert.ok(!claimed.includes(allocated), 'allocated slot collides with a live worktree');

  // And the collision the old rule caused is a real port clash, not just a
  // number clash. Oracle is the surviving tree's OWN generated file, read
  // back off disk — not computePorts() compared against itself, which is
  // what this assertion used to do (paths.length === 3 by construction, so
  // `deepEqual(computePorts(paths.length), computePorts(3))` compared one
  // call with an identical one and passed even with computePorts' body
  // replaced by `return { ...BASE_PORTS }`).
  const oldRuleSlot = paths.length; // 3 — exactly what the retired count rule returned
  const survivor = paths.find(
    (p) => extractSlotFromEnvLocal(readFileSync(join(p, '.env.local'), 'utf8')) === oldRuleSlot,
  );
  assert.ok(survivor, 'fixture must hold a live tree on the slot the old rule would re-issue');
  const survivorPorts = parseEnvLocal(readFileSync(join(survivor, '.env.local'), 'utf8'));
  assert.equal(
    Number(survivorPorts.PORT),
    computePorts(oldRuleSlot).PORT,
    'the old count-based slot lands on the live tree\'s own PORT',
  );
  assert.notEqual(
    Number(survivorPorts.PORT),
    computePorts(allocated).PORT,
    'the allocated slot must not reuse that live tree\'s PORT',
  );
});

// ---- the leading comment block, not just line 1 -----------------------------

test('extractSlotFromEnvLocal finds the marker under a prepended comment line', () => {
  // CLAUDE.md "Worktree setup" step 5 tells operators to hand-write these
  // files, and .env.local's own header says "Safe to edit" — so a lane note
  // above the marker is an expected input. Reading only lines[0] answered
  // null here, and allocation then re-issued a slot a live tree was holding.
  const generated = renderEnvLocal({ slot: 1, branch: 'feat/server-foo', ports: computePorts(1) });
  assert.equal(extractSlotFromEnvLocal(`# lane: keep this tree, mid-work\n${generated}`), 1);
});

test('extractSlotFromEnvLocal finds the marker under a leading blank line', () => {
  const generated = renderEnvLocal({ slot: 7, branch: 'feat/server-foo', ports: computePorts(7) });
  assert.equal(extractSlotFromEnvLocal(`\n${generated}`), 7);
});

// ---- server/.env is scanned too --------------------------------------------

// Builds fixture worktrees where each spec names the contents of .env.local
// and/or server/.env — `{ envLocal: 2, serverEnv: 2 }`, a number meaning "the
// file wt-new.mjs would generate for that slot", a string written verbatim,
// and an omitted key meaning the file is absent.
function makeClaimFixture(t, specs) {
  const root = mkdtempSync(join(tmpdir(), 'wt-claims-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return specs.map((spec, i) => {
    const treePath = join(root, `tree-${i}`);
    mkdirSync(join(treePath, 'server'), { recursive: true });
    const branch = `feat/server-t${i}`;
    if (spec.envLocal !== undefined) {
      const body =
        typeof spec.envLocal === 'string'
          ? spec.envLocal
          : renderEnvLocal({ slot: spec.envLocal, branch, ports: computePorts(spec.envLocal) });
      writeFileSync(join(treePath, '.env.local'), body, 'utf8');
    }
    if (spec.serverEnv !== undefined) {
      const body =
        typeof spec.serverEnv === 'string'
          ? spec.serverEnv
          : renderServerEnv({ slot: spec.serverEnv, branch, ports: computePorts(spec.serverEnv) });
      writeFileSync(join(treePath, 'server', '.env'), body, 'utf8');
    }
    return treePath;
  });
}

test('findClaimedSlots keeps the claim when only server/.env survives', (t) => {
  // .env.local's own generated header says "safe to delete" — and it is, for
  // Vite. But the tree's server and sidecar stay bound to the slot's ports,
  // so the claim must survive that deletion or the next allocation collides
  // with a live PORT.
  const paths = makeClaimFixture(t, [{ serverEnv: 1 }, { envLocal: 2, serverEnv: 2 }]);
  assert.deepEqual(findClaimedSlots(paths), [1, 2]);
  assert.equal(allocateNextSlot(findClaimedSlots(paths)), 3);
});

test('findClaimedSlots unions two disagreeing claim files rather than picking one', (t) => {
  const paths = makeClaimFixture(t, [{ envLocal: 4, serverEnv: 5 }]);
  assert.deepEqual(findClaimedSlots(paths), [4, 5]);
});

test('wt-list port columns read server/.env when both claim files carry different values (server/.env wins)', (t) => {
  // SLOT_CLAIM_FILES order is ['.env.local', 'server/.env'], so the merge
  // processes .env.local first and server/.env second, giving server/.env
  // precedence on any key both carry. This matters because the server and
  // sidecar actually read server/.env, not .env.local — a collision must not
  // hand them different ports than wt-list reports.
  const root = mkdtempSync(join(tmpdir(), 'wt-merge-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  mkdirSync(join(root, 'server'), { recursive: true });
  // .env.local claims slot 3
  writeFileSync(
    join(root, '.env.local'),
    renderEnvLocal({ slot: 3, branch: 'feat/server-merge-test', ports: computePorts(3) }),
    'utf8',
  );
  // server/.env claims slot 7 (different value)
  writeFileSync(
    join(root, 'server', '.env'),
    renderServerEnv({ slot: 7, branch: 'feat/server-merge-test', ports: computePorts(7) }),
    'utf8',
  );
  // Port merge should prefer server/.env's values
  const [row] = buildRows([{ path: root, branch: 'feat/server-merge-test' }]);
  const ports7 = computePorts(7);
  assert.equal(row[4], String(ports7.PORT), 'PORT must come from server/.env, not .env.local');
  assert.equal(row[5], String(ports7.LOCAL_TTS_PORT), 'LOCAL_TTS_PORT must come from server/.env, not .env.local');
});

test('readSlotClaims reports a tree with no generated env file as claiming nothing', (t) => {
  const [treePath] = makeClaimFixture(t, [{}]);
  assert.deepEqual(readSlotClaims(treePath), { slots: [], present: 0 });
});

test('collectSlotClaims counts trees whose generated file yields no slot', (t) => {
  // A total detection failure must not look like an empty fleet: `silent` is
  // what main() prints, so an unreadable marker is visible rather than
  // silently surrendering a live slot.
  const paths = makeClaimFixture(t, [
    { envLocal: 1 },
    { envLocal: '# hand-rewritten, marker lost\nVITE_PORT=5173\n' },
    {},
  ]);
  const claims = collectSlotClaims(paths);
  assert.deepEqual(claims.slots, [1]);
  assert.equal(claims.scanned, 3);
  assert.equal(claims.silent, 1, 'the marker-less generated file counts as a silent skip');
});

// ---- wt-list reports the claimed slot, not the enumeration index ------------

test('wt-list buildRows reports the slot each tree claims, not its list position', (t) => {
  // #3052: the slot column used to be `trees.map((tree, slot) => ...)`, the
  // same count-based premise wt-new.mjs abandoned — so the tool a maintainer
  // reaches for to diagnose a collision printed N distinct slots over a fleet
  // that was colliding. Fixture: three trees whose claimed slots are neither
  // their index nor distinct from one another.
  const paths = makeClaimFixture(t, [{ envLocal: 5 }, { envLocal: 2, serverEnv: 2 }, { envLocal: 2 }]);
  const rows = buildRows(paths.map((p) => ({ path: p, branch: 'feat/server-x' })));
  assert.deepEqual(
    rows.map((r) => r[0]),
    ['5', '2', '2'],
    'index-as-slot would have produced 0, 1, 2 and hidden the duplicate',
  );
});

test('wt-list buildRows prints (none) for a tree with no generated env file', (t) => {
  const paths = makeClaimFixture(t, [{}]);
  const rows = buildRows(paths.map((p) => ({ path: p, branch: 'feat/server-x' })));
  assert.equal(rows[0][0], '(none)');
});

// ---- the composition root: the zero-argument path production uses ----------
//
// Everything above drives the pure core through an explicit argument. That
// left the DEFAULT parameters and main()'s own call — the wiring this change
// introduced — covered by nothing: four one-line mutations that hand every
// future worktree slot 1 (`allocateNextSlot(claimed = [])`,
// `findClaimedSlots(worktreePaths = [])`, `listWorktreePaths()` returning
// `[]`, and main()'s allocation replaced by a literal `1`) all shipped the
// suite green. These two tests build a REAL throwaway git repo with REAL
// worktrees and drive the zero-argument path, so each of those mutations
// reddens by name.

function gitAt(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    // Strip every GIT_* var, not just the four scrubGitEnv() drops: an
    // inherited GIT_DIR / GIT_INDEX_FILE would point these fixture commands
    // at the REAL repository. Same helper and rationale as
    // scripts/tests/verify-cache-test-support.mjs's cleanGitEnv().
    env: scrubGitEnvForThrowawayRepo(),
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

// A throwaway repo with one real git worktree per requested slot, each
// carrying the env files renderEnvLocal()/renderServerEnv() actually
// generate. Layout matches what main() expects: worktrees are siblings of
// the repo root, since main() resolves `<repoRoot>/../wt-<slug>`.
function makeRealWorktreeRepo(t, slots, { markerless = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wt-live-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'server'), { recursive: true });
  // main() only writes server/.env for a worktree that carries a
  // server/package.json, so the fixture repo must have one committed.
  writeFileSync(join(repo, 'server', 'package.json'), '{"name":"fixture-server"}\n', 'utf8');
  gitAt(repo, ['init', '-q', '-b', 'main']);
  gitAt(repo, ['config', 'user.email', 'test@example.com']);
  gitAt(repo, ['config', 'user.name', 'Test']);
  gitAt(repo, ['add', '.']);
  gitAt(repo, ['commit', '-q', '-m', 'base']);
  // EVERY real clone's primary checkout has a hand-written, git-ignored
  // server/.env — it is where GEMINI_API_KEY lives — and wt-new.mjs never
  // writes into the primary checkout, so it carries no slot marker. Written
  // after the commit and never `git add`ed, exactly as on a real box.
  //
  // Without this the fixture's "primary checkout" was `present=0`, a shape no
  // real clone has, and the silent-skip warning that fires on 100% of genuine
  // runs was invisible to the suite.
  writeFileSync(
    join(repo, 'server', '.env'),
    '# hand-written by the operator; not generated by wt-new.mjs\nPORT=8080\nGEMINI_API_KEY=fake-key\nWORKSPACE_DIR=../castwright-workspace\n',
    'utf8',
  );
  for (const slot of slots) {
    const branch = `feat/server-t${slot}`;
    const treePath = join(root, `wt-t${slot}`);
    gitAt(repo, ['worktree', 'add', '-q', '-b', branch, treePath, 'main']);
    const ports = computePorts(slot);
    writeFileSync(join(treePath, '.env.local'), renderEnvLocal({ slot, branch, ports }), 'utf8');
    writeFileSync(join(treePath, 'server', '.env'), renderServerEnv({ slot, branch, ports }), 'utf8');
  }
  // Linked worktrees whose generated .env.local exists but has lost its
  // marker — the genuine detection failure the warning exists to surface.
  for (const name of markerless) {
    const treePath = join(root, `wt-${name}`);
    gitAt(repo, ['worktree', 'add', '-q', '-b', `feat/server-${name}`, treePath, 'main']);
    writeFileSync(join(treePath, '.env.local'), '# hand-rewritten, marker lost\nVITE_PORT=5173\n', 'utf8');
  }
  return { root, repo };
}

// Run `fn` with process.stderr.write captured, returning what it wrote. The
// silent-skip warning goes to stderr, which no test captured — which is why a
// warning firing on every real invocation shipped green.
async function captureStderr(fn) {
  const chunks = [];
  const realWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const result = await fn();
    return { result, stderr: chunks.join('') };
  } finally {
    process.stderr.write = realWrite;
  }
}

// wt-new.mjs's git calls resolve the repository from the process cwd, so the
// zero-argument path can only be pointed at the fixture by chdir'ing into
// it. GIT_* vars are stripped for the duration for the same reason gitAt()
// strips them, and both are restored in a finally.
// The strip and the chdir both live INSIDE the try, so the finally covers
// them: with the strip above the try, a throwing chdir (a removed fixture
// dir, a permissions failure) left every GIT_* var deleted from process.env
// with nothing to put them back, and every later test in the file then ran
// against a mutated environment — surfacing as some unrelated test failing.
async function inRepo(repo, fn) {
  const savedCwd = process.cwd();
  const savedGitEnv = {};
  try {
    for (const key of Object.keys(process.env)) {
      if (key.toUpperCase().startsWith('GIT_')) {
        savedGitEnv[key] = process.env[key];
        delete process.env[key];
      }
    }
    process.chdir(repo);
    return await fn();
  } finally {
    process.chdir(savedCwd);
    Object.assign(process.env, savedGitEnv);
  }
}

test('findClaimedSlots() and allocateNextSlot() read the live worktree list with NO arguments (#3052)', async (t) => {
  const { repo } = makeRealWorktreeRepo(t, [1, 2]);
  await inRepo(repo, () => {
    assert.equal(listWorktreePaths().length, 3, 'the primary checkout plus both worktrees');
    assert.deepEqual(findClaimedSlots(), [1, 2], 'the zero-argument scan must see both live trees');
    assert.equal(allocateNextSlot(), 3, 'the zero-argument allocation must skip both claimed slots');
  });
});

test('wt-new main() stamps the allocated slot into the worktree it creates (#3052)', async (t) => {
  const { root, repo } = makeRealWorktreeRepo(t, [1, 2]);
  const stdout = [];
  const realWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    stdout.push(String(chunk));
    return true;
  };
  let code;
  try {
    code = await inRepo(repo, () => wtNewMain(['feat/server-fresh', '--no-install']));
  } finally {
    process.stdout.write = realWrite;
  }
  const printed = stdout.join('');
  assert.equal(code, 0, printed);

  const created = join(root, 'wt-fresh');
  const envLocal = readFileSync(join(created, '.env.local'), 'utf8');
  const serverEnv = readFileSync(join(created, 'server', '.env'), 'utf8');

  // Slots 1 and 2 are live, so the new tree must be stamped 3 — and the port
  // it binds must be slot 3's, not slot 1's 8090.
  assert.equal(extractSlotFromEnvLocal(envLocal), 3, `.env.local slot marker\n${printed}`);
  assert.equal(extractSlotFromEnvLocal(serverEnv), 3, 'server/.env slot marker');
  assert.equal(Number(parseEnvLocal(envLocal).PORT), computePorts(3).PORT);
  assert.equal(Number(parseEnvLocal(serverEnv).PORT), computePorts(3).PORT);
  assert.notEqual(Number(parseEnvLocal(serverEnv).PORT), computePorts(1).PORT);

  // The scan reports what it saw, so a silent total failure cannot pass for
  // an empty fleet.
  assert.match(printed, /scanned 3 worktree\(s\); slots claimed: 1, 2/);
});

// ---- the silent-skip warning: both directions ------------------------------
//
// The warning was added so a detection failure could not hide. It then fired
// on 100% of real invocations, because every clone's primary checkout has a
// hand-written, marker-less server/.env — and it told the operator that the
// one structurally-safe tree (slot 0, which allocation starts above and can
// never issue) was at risk. Both of these tests read stderr, which nothing
// did before; that is why it shipped.

test("wt-new main() does not warn about the primary checkout’s hand-written server/.env (#3052)", async (t) => {
  const { repo } = makeRealWorktreeRepo(t, [1, 2]);
  // Verify the fixture’s primary checkout is correctly set up with a marker-less
  // server/.env. This line is load-bearing: if it is ever deleted, the two tests
  // below must still redden (deletion alone leaves both 85/0 green).
  assert.equal(readSlotClaims(repo).present, 1, "fixture must give the primary a marker-less server/.env");
  const { result: code, stderr } = await captureStderr(() =>
    inRepo(repo, () => wtNewMain(["feat/server-fresh", "--no-install"])),
  );
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(
    stderr,
    /WARNING/,
    "the primary checkout is a known non-claimant; warning about it fires on every real run",
  );
  await inRepo(repo, () => {
    assert.equal(collectSlotClaims().silent, 0, "the primary checkout must not count as a lost claim");
  });
});

test('wt-new main() DOES warn when a LINKED worktree lost its slot marker (#3052)', async (t) => {
  // Same fixture, plus one linked worktree whose .env.local exists but no
  // longer carries a marker — the real detection failure, which must stay
  // visible now that the primary checkout is exempt.
  const { repo } = makeRealWorktreeRepo(t, [1, 2], { markerless: ['lost'] });
  const { result: code, stderr } = await captureStderr(() =>
    inRepo(repo, () => wtNewMain(['feat/server-fresh', '--no-install'])),
  );
  assert.equal(code, 0, stderr);
  assert.match(stderr, /WARNING: 1 linked worktree\(s\)/, stderr || '(nothing written to stderr)');
  await inRepo(repo, () => {
    assert.equal(collectSlotClaims().silent, 1, 'exactly the marker-less linked tree');
  });
});

test('wt-list buildRows prints slot 0 for the primary checkout, not (none) (#3052)', (t) => {
  // The primary checkout claims nothing (wt-new never writes into it) but it
  // IS slot 0 — it runs the stock ports. Printing (none) there reads as
  // "unknown" for the one slot on the fleet that is certain.
  const { repo } = makeRealWorktreeRepo(t, [1]);
  const trees = parseWorktreePorcelain(gitAt(repo, ['worktree', 'list', '--porcelain']));
  const rows = buildRows(trees);
  assert.equal(rows[0][0], '0', 'primary checkout');
  assert.equal(rows[1][0], '1', 'the linked worktree still reports its claimed slot');
});

test('wt-list port columns read server/.env when .env.local is deleted (#3052)', (t) => {
  // .env.local's own generated header says "safe to delete" — and Vite is
  // fine with that — but the server and sidecar stay bound to the slot's
  // PORT / LOCAL_TTS_PORT via server/.env. Reading only .env.local printed
  // (default) for both, telling a maintainer the tree was free to collide
  // with while it was bound to 8120/9040.
  const paths = makeClaimFixture(t, [{ serverEnv: 4 }]);
  const [row] = buildRows(paths.map((p) => ({ path: p, branch: 'feat/server-x' })));
  const ports = computePorts(4);
  assert.equal(row[0], '4', 'slot column');
  assert.equal(row[4], String(ports.PORT), 'PORT must come from server/.env');
  assert.equal(row[5], String(ports.LOCAL_TTS_PORT), 'LOCAL_TTS_PORT must come from server/.env');
  // VITE_PORT / PLAYWRIGHT_PORT genuinely only live in .env.local, so those
  // two really do fall back — the row must not invent them.
  assert.equal(row[3], '(default)', 'VITE_PORT');
  assert.equal(row[6], '(default)', 'PLAYWRIGHT_PORT');
});

test('inRepo restores GIT_* vars even when the chdir into the fixture throws', async () => {
  // The strip used to run before the try, so a throwing chdir left the
  // process env stripped with nothing to restore it — and the damage would
  // surface later, as an unrelated test failing.
  const key = 'GIT_SENTINEL_FOR_INREPO_TEST';
  const savedCwd = process.cwd();
  process.env[key] = 'sentinel';
  try {
    await assert.rejects(() => inRepo(join(tmpdir(), 'wt-does-not-exist-3052'), async () => 'unreachable'));
    assert.equal(process.env[key], 'sentinel', 'the GIT_* strip must sit inside the try the finally protects');
    assert.equal(process.cwd(), savedCwd);
  } finally {
    delete process.env[key];
  }
});

// Each case pins branch.autoSetupMerge in the fixture's repo-local config (which
// beats any global/system setting, so the result cannot depend on the box) and
// carries a positive control: a plain `git branch ctl <base>` MUST pick up an
// upstream under that same config. Without the control, a fixture where git
// would never have set an upstream anyway (no `origin` remote configured, or
// autoSetupMerge=false) passes vacuously with --no-track removed.
for (const { from, mode } of [
  { from: 'origin/main', mode: 'true' },
  { from: 'origin/main', mode: 'always' },
  // The default invocation: `main` itself tracks origin/main, so `inherit`
  // would hand the new branch that upstream.
  { from: 'main', mode: 'inherit' },
]) {
  test(`wt-new main() --from ${from} under autoSetupMerge=${mode} leaves the new branch with NO upstream (#4449)`, async (t) => {
    const { repo } = makeRealWorktreeRepo(t, [1]);
    // The `origin` remote is load-bearing: without a configured remote git
    // does not treat refs/remotes/origin/main as a remote-tracking branch and
    // never sets an upstream, so the test could not go red.
    gitAt(repo, ['remote', 'add', 'origin', 'https://example.invalid/fixture.git']);
    gitAt(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    gitAt(repo, ['config', 'branch.main.remote', 'origin']);
    gitAt(repo, ['config', 'branch.main.merge', 'refs/heads/main']);
    gitAt(repo, ['config', 'branch.autoSetupMerge', mode]);
    const branchConfig = (name) =>
      spawnSync('git', ['config', '--get-regexp', `^branch[.]${name}[.](remote|merge)$`], {
        cwd: repo,
        encoding: 'utf8',
        windowsHide: true,
        env: scrubGitEnvForThrowawayRepo(),
      });
    // Positive control.
    gitAt(repo, ['branch', 'ctl', from]);
    const control = branchConfig('ctl');
    assert.match(
      control.stdout,
      /branch\.ctl\.merge refs\/heads\/main/,
      `control: plain \`git branch ctl ${from}\` must get an upstream here, else the test cannot fail`,
    );

    const realWrite = process.stdout.write.bind(process.stdout);
    let out = '';
    process.stdout.write = (chunk) => {
      out += String(chunk);
      return true;
    };
    let code;
    try {
      code = await inRepo(repo, () => wtNewMain(['feat/server-fresh', '--from', from, '--no-install']));
    } finally {
      process.stdout.write = realWrite;
    }
    assert.equal(code, 0);
    // main() -> renderLaunchBlock hand-off: the default `from = 'main'` would
    // hide a dropped `from:` argument for the `main` case but not `origin/main`.
    assert.ok(out.includes(`(from ${from},`), `launch block must name the base ${from}, got:\n${out}`);
    assert.ok(
      out.includes('git push -u origin feat/server-fresh'),
      `launch block must carry the push -u hint, got:\n${out}`,
    );
    const result = branchConfig('feat/server-fresh');
    // status 1 = "no matching key"; any other status is a git error, which
    // would also print nothing to stdout.
    assert.equal(result.status, 1, `expected git config exit 1 (no keys), got ${result.status}: ${result.stderr}`);
    assert.equal(result.stdout, '', `new branch must carry no upstream config, got:\n${result.stdout}`);
  });
}
