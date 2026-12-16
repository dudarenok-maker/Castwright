// Tests for scripts/lib/resolve-workspace.mjs (#2347, #5159): the Node scripts'
// copy of server/src/workspace/paths.ts's workspace precedence, plus the
// "explicit per-run workspace" tier one-off scripts put in front of it. The
// server-side parity test (server/src/workspace/resolve-workspace-parity.test.ts)
// pins resolveServerWorkspaceRoot to the real resolver; these pin the rest.
// Run via `npm run test:hooks` (node --test).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import {
  readBootOverride,
  resolveServerWorkspaceRoot,
  resolveWorkspaceRoot,
} from '../lib/resolve-workspace.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'resolve-ws-'));
  const serverRoot = join(root, 'repo', 'server');
  const home = join(root, 'home');
  mkdirSync(serverRoot, { recursive: true });
  mkdirSync(join(home, '.castwright'), { recursive: true });
  return {
    root,
    serverRoot,
    home,
    shared: join(home, '.castwright', 'user-settings.json'),
    legacy: join(serverRoot, 'user-settings.json'),
    dotenv: join(serverRoot, '.env'),
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}
const resolveIn = (f, env = {}) => resolveServerWorkspaceRoot({ serverRoot: f.serverRoot, env, home: f.home });
const save = (path, dir) => writeFileSync(path, JSON.stringify({ workspaceDirOverride: dir }));
const DEFAULT = (f) => resolve(f.serverRoot, '..', 'castwright-workspace');

test('saved folder in ~/.castwright beats process and .env WORKSPACE_DIR', () => {
  const f = fixture();
  try {
    save(f.shared, join(f.root, 'saved'));
    writeFileSync(f.dotenv, `WORKSPACE_DIR=${join(f.root, 'dotenv')}\n`);
    assert.equal(resolveIn(f, { WORKSPACE_DIR: join(f.root, 'proc') }), join(f.root, 'saved'));
  } finally { f.cleanup(); }
});

test('shared file wins over the legacy file when both hold an override', () => {
  const f = fixture();
  try {
    save(f.shared, join(f.root, 'shared-lib'));
    save(f.legacy, join(f.root, 'legacy-lib'));
    assert.equal(resolveIn(f), join(f.root, 'shared-lib'));
  } finally { f.cleanup(); }
});

test('legacy file is the fallback only when USER_SETTINGS_FILE is unset', () => {
  const f = fixture();
  try {
    save(f.legacy, join(f.root, 'legacy-lib'));
    assert.equal(resolveIn(f), join(f.root, 'legacy-lib'));
    const custom = join(f.root, 'custom.json');
    writeFileSync(custom, '{}');
    assert.equal(resolveIn(f, { USER_SETTINGS_FILE: custom }), DEFAULT(f));
  } finally { f.cleanup(); }
});

test('USER_SETTINGS_FILE replaces the shared file', () => {
  const f = fixture();
  try {
    const custom = join(f.root, 'custom.json');
    save(custom, join(f.root, 'custom-lib'));
    save(f.shared, join(f.root, 'shared-lib'));
    assert.equal(resolveIn(f, { USER_SETTINGS_FILE: custom }), join(f.root, 'custom-lib'));
  } finally { f.cleanup(); }
});

test('a blank USER_SETTINGS_FILE is unset: the shared file is read and the legacy fallback stays open', () => {
  const f = fixture();
  try {
    save(f.shared, join(f.root, 'shared-lib'));
    assert.equal(resolveIn(f, { USER_SETTINGS_FILE: '   ' }), join(f.root, 'shared-lib'));
    rmSync(f.shared);
    save(f.legacy, join(f.root, 'legacy-lib'));
    assert.equal(resolveIn(f, { USER_SETTINGS_FILE: '   ' }), join(f.root, 'legacy-lib'));
  } finally { f.cleanup(); }
});

test('a process WORKSPACE_DIR beats server/.env; .env beats the default', () => {
  const f = fixture();
  try {
    writeFileSync(f.dotenv, `WORKSPACE_DIR=${join(f.root, 'dotenv')}\n`);
    assert.equal(resolveIn(f, { WORKSPACE_DIR: join(f.root, 'proc') }), join(f.root, 'proc'));
    assert.equal(resolveIn(f), join(f.root, 'dotenv'));
  } finally { f.cleanup(); }
});

test('an empty process WORKSPACE_DIR still blocks server/.env (loadEnvFile never overwrites)', () => {
  const f = fixture();
  try {
    writeFileSync(f.dotenv, `WORKSPACE_DIR=${join(f.root, 'dotenv')}\n`);
    assert.equal(resolveIn(f, { WORKSPACE_DIR: '  ' }), DEFAULT(f));
  } finally { f.cleanup(); }
});

test('USER_SETTINGS_FILE in server/.env is honoured, absolute or relative to server/ (#2347 isolation)', () => {
  const f = fixture();
  try {
    save(f.shared, join(f.root, 'shared-lib'));
    const isolated = join(f.root, 'isolated.json');
    save(isolated, join(f.root, 'isolated-lib'));
    writeFileSync(f.dotenv, `USER_SETTINGS_FILE=${isolated}\nWORKSPACE_DIR=${join(f.root, 'dotenv')}\n`);
    assert.equal(resolveIn(f), join(f.root, 'isolated-lib'));
    writeFileSync(f.dotenv, `USER_SETTINGS_FILE=${relative(f.serverRoot, isolated)}\n`);
    assert.equal(resolveIn(f), join(f.root, 'isolated-lib'));
  } finally { f.cleanup(); }
});

test('an isolating USER_SETTINGS_FILE in server/.env also shuts out the legacy file and the shared one', () => {
  const f = fixture();
  try {
    save(f.shared, join(f.root, 'shared-lib'));
    save(f.legacy, join(f.root, 'legacy-lib'));
    writeFileSync(f.dotenv, `USER_SETTINGS_FILE=${join(f.root, 'absent.json')}\nWORKSPACE_DIR=${join(f.root, 'wt-lib')}\n`);
    assert.equal(resolveIn(f), join(f.root, 'wt-lib'));
  } finally { f.cleanup(); }
});

test('a process USER_SETTINGS_FILE beats the one in server/.env', () => {
  const f = fixture();
  try {
    const a = join(f.root, 'a.json');
    const b = join(f.root, 'b.json');
    save(a, join(f.root, 'a-lib'));
    save(b, join(f.root, 'b-lib'));
    writeFileSync(f.dotenv, `USER_SETTINGS_FILE=${b}\n`);
    assert.equal(resolveIn(f, { USER_SETTINGS_FILE: a }), join(f.root, 'a-lib'));
  } finally { f.cleanup(); }
});

test('server/.env values parse like loadEnvFile: quotes stripped, inline comments dropped', () => {
  const f = fixture();
  try {
    const spaced = join(f.root, 'My Books');
    writeFileSync(f.dotenv, `WORKSPACE_DIR="${spaced}"\n`);
    assert.equal(resolveIn(f), spaced);
    writeFileSync(f.dotenv, `WORKSPACE_DIR=${join(f.root, 'plain')} # a note\n`);
    assert.equal(resolveIn(f), join(f.root, 'plain'));
  } finally { f.cleanup(); }
});

test('defaults to ../castwright-workspace beside server/, never audiobook-workspace', () => {
  const f = fixture();
  try {
    assert.equal(resolveIn(f), DEFAULT(f));
  } finally { f.cleanup(); }
});

test('relative saved and env folders resolve against server/', () => {
  const f = fixture();
  try {
    save(f.shared, '../rel-saved');
    assert.equal(resolveIn(f), resolve(f.serverRoot, '../rel-saved'));
  } finally { f.cleanup(); }
});

test('readBootOverride tolerates a BOM, blanks, non-strings and malformed JSON', () => {
  const f = fixture();
  try {
    writeFileSync(f.shared, '﻿' + JSON.stringify({ workspaceDirOverride: '  /x/y  ' }));
    assert.equal(readBootOverride(f.shared, f.legacy, {}), '/x/y');
    for (const body of [JSON.stringify({ workspaceDirOverride: '   ' }), JSON.stringify({ workspaceDirOverride: 5 }), '{ broken']) {
      writeFileSync(f.shared, body);
      assert.equal(readBootOverride(f.shared, f.legacy, {}), null);
    }
  } finally { f.cleanup(); }
});

// --- the explicit per-run tier (#5159, owner decision 2026-12-04) ---

const explicitIn = (f, opts = {}) =>
  resolveWorkspaceRoot({ serverRoot: f.serverRoot, home: f.home, cwd: f.root, env: {}, ...opts });

test('an explicit flag beats the saved folder, the process env and server/.env', () => {
  const f = fixture();
  try {
    save(f.shared, join(f.root, 'saved'));
    writeFileSync(f.dotenv, `WORKSPACE_DIR=${join(f.root, 'dotenv')}\n`);
    assert.equal(
      explicitIn(f, { flag: join(f.root, 'flag'), env: { WORKSPACE_DIR: join(f.root, 'proc') } }),
      join(f.root, 'flag'),
    );
  } finally { f.cleanup(); }
});

test('a process WORKSPACE_DIR is explicit: it beats the saved folder', () => {
  const f = fixture();
  try {
    save(f.shared, join(f.root, 'saved'));
    assert.equal(explicitIn(f, { env: { WORKSPACE_DIR: join(f.root, 'proc') } }), join(f.root, 'proc'));
  } finally { f.cleanup(); }
});

test('a WORKSPACE_DIR that only comes from server/.env is NOT explicit: the saved folder wins', () => {
  const f = fixture();
  try {
    save(f.shared, join(f.root, 'saved'));
    writeFileSync(f.dotenv, `WORKSPACE_DIR=${join(f.root, 'dotenv')}\n`);
    assert.equal(explicitIn(f), join(f.root, 'saved'));
  } finally { f.cleanup(); }
});

test('with nothing explicit it resolves exactly like the server', () => {
  const f = fixture();
  try {
    writeFileSync(f.dotenv, `WORKSPACE_DIR=${join(f.root, 'dotenv')}\n`);
    assert.equal(explicitIn(f), join(f.root, 'dotenv'));
    rmSync(f.dotenv);
    assert.equal(explicitIn(f), DEFAULT(f));
  } finally { f.cleanup(); }
});

test('a blank flag or blank process WORKSPACE_DIR is not explicit', () => {
  const f = fixture();
  try {
    save(f.shared, join(f.root, 'saved'));
    assert.equal(explicitIn(f, { flag: '  ', env: { WORKSPACE_DIR: '  ' } }), join(f.root, 'saved'));
  } finally { f.cleanup(); }
});

test('explicit values resolve against the cwd, not server/', () => {
  const f = fixture();
  try {
    assert.equal(explicitIn(f, { flag: 'rel-flag' }), join(f.root, 'rel-flag'));
    assert.equal(explicitIn(f, { env: { WORKSPACE_DIR: 'rel-env' } }), join(f.root, 'rel-env'));
  } finally { f.cleanup(); }
});

test('explicitEnvKeys ADD to WORKSPACE_DIR (checked after it, in the order given); they never replace it', () => {
  const f = fixture();
  try {
    save(f.shared, join(f.root, 'saved'));
    const keys = ['BASE', 'AUDIOBOOK_WORKSPACE'];
    const env = { BASE: join(f.root, 'base'), WORKSPACE_DIR: join(f.root, 'ws'), AUDIOBOOK_WORKSPACE: join(f.root, 'aw') };
    assert.equal(explicitIn(f, { env, explicitEnvKeys: keys }), join(f.root, 'ws'));
    assert.equal(explicitIn(f, { env: { BASE: env.BASE, AUDIOBOOK_WORKSPACE: env.AUDIOBOOK_WORKSPACE }, explicitEnvKeys: keys }), join(f.root, 'base'));
    assert.equal(explicitIn(f, { env: { AUDIOBOOK_WORKSPACE: env.AUDIOBOOK_WORKSPACE }, explicitEnvKeys: keys }), join(f.root, 'aw'));
    // a key the script does not list is not explicit
    assert.equal(explicitIn(f, { env: { BASE: env.BASE } }), join(f.root, 'saved'));
  } finally { f.cleanup(); }
});

test('a script passing the wrong explicitEnvKeys cannot drop a shell WORKSPACE_DIR', () => {
  const f = fixture();
  try {
    save(f.shared, join(f.root, 'saved'));
    assert.equal(
      explicitIn(f, { env: { WORKSPACE_DIR: join(f.root, 'proc') }, explicitEnvKeys: ['AUDIOBOOK_WORKSPACE'] }),
      join(f.root, 'proc'),
    );
  } finally { f.cleanup(); }
});

test('both resolvers accept no arguments (the .d.mts declares opts optional)', () => {
  assert.equal(typeof resolveWorkspaceRoot(), 'string');
  assert.equal(typeof resolveServerWorkspaceRoot(), 'string');
});

// A hand-rolled copy is how relufs/rexing came to ignore the saved folder, and
// the first guard listed seven names and missed nine more. Discover instead:
// any top-level script that mentions the workspace env vars or a default folder
// name must use the shared resolver or be listed here with a reason.
const WORKSPACE_MENTION = /WORKSPACE_DIR|AUDIOBOOK_WORKSPACE|castwright-workspace|audiobook-workspace|AudiobookWorkspace|workspaceDirOverride/;
const NOT_LOCATING_THE_LIBRARY = {
  'repair-qwen-voice-uuid-keys.mjs': 'refuses to run without an explicit path (flag or WORKSPACE_DIR), so it has no default to get wrong',
  'repair-reanalysis-dropped-chapters.mjs': 'operates on two hard-coded book folders',
  'setup-versioned-install.mjs': 'moves the old workspace folder during an install; does not locate the live library',
  'start-app-prod.mjs': 'launcher: passes the environment to the server, which resolves it',
  'transition-local-to-castwright.mjs': 'renames the old default folder; does not locate the live library',
  'wt-gc.mjs': 'mentions the variable in a comment about a worktree .env',
  'wt-new.mjs': 'writes a worktree-local WORKSPACE_DIR into that worktree .env',
};
const scriptsDir = new URL('../', import.meta.url);
const topLevelScripts = readdirSync(scriptsDir).filter((n) => /\.(mjs|mts)$/.test(n));

test('guard discovery finds the scripts that locate the library (not a hand list)', () => {
  const found = topLevelScripts.filter((n) => WORKSPACE_MENTION.test(readFileSync(new URL(n, scriptsDir), 'utf8')));
  for (const name of ['relufs-existing.mjs', 'repair-cast-id-drift.mjs', 'backfill-qwen-voicestyle.mjs', 'audit-audio-asr-drift.mts']) {
    assert.ok(found.includes(name), `${name} should be discovered`);
  }
  for (const name of Object.keys(NOT_LOCATING_THE_LIBRARY)) {
    assert.ok(found.includes(name), `${name} is allowlisted but no longer mentions the workspace -- drop it from the list`);
  }
});

// A raw BASE / AUDIOBOOK_WORKSPACE read in the same STATEMENT as the resolver call (`[^;]*`, so a
// `(process.env.BASE && ...) ||` split over lines is caught too). Property access only: bracket access and
// destructuring still evade it, and so would a read hoisted into its own earlier statement.
const RAW_EXTRA_ENV_READ = /process\.env\.(?:BASE|AUDIOBOOK_WORKSPACE)\b[^;]*resolveWorkspaceRoot\(|resolveWorkspaceRoot\([^;]*process\.env\.(?:BASE|AUDIOBOOK_WORKSPACE)\b/;

test('the raw-read guard catches the one-line and the multi-line spelling, and not a separate statement', () => {
  assert.ok(RAW_EXTRA_ENV_READ.test('const B = process.env.BASE || resolveWorkspaceRoot({});'));
  assert.ok(RAW_EXTRA_ENV_READ.test("const B =\n  (process.env.BASE && path.resolve(process.env.BASE)) ||\n  resolveWorkspaceRoot({ explicitEnvKeys: ['AUDIOBOOK_WORKSPACE'] });"));
  assert.ok(RAW_EXTRA_ENV_READ.test('const B = resolveWorkspaceRoot({}) ||\n  process.env.AUDIOBOOK_WORKSPACE;'));
  assert.ok(!RAW_EXTRA_ENV_READ.test('const url = process.env.BASE;\nconst root = resolveWorkspaceRoot({});'));
});

test('every discovered workspace-locating script uses the shared resolver and has no hand-rolled default folder', () => {
  const offenders = [];
  for (const name of topLevelScripts) {
    if (name in NOT_LOCATING_THE_LIBRARY) continue;
    const src = readFileSync(new URL(name, scriptsDir), 'utf8');
    if (!WORKSPACE_MENTION.test(src)) continue;
    // an import STATEMENT and a call: a doc comment naming the file must not satisfy this
    if (!/^import\s*\{[^}]*\bresolveWorkspaceRoot\b[^}]*\}\s*from\s*'\.\/lib\/resolve-workspace\.mjs';?$/m.test(src)
      || !/\b(?:resolveWorkspaceRoot|resolveSharedWorkspaceRoot)\(/.test(src)) {
      offenders.push(`${name}: does not import and call the shared resolver`);
    }
    // quote chars are \u escapes: a literal quote class here desyncs the quote tracking in server/src/spawn-windows-hide.test.ts
    // a raw BASE / AUDIOBOOK_WORKSPACE read in front of the resolver call re-opens the hole explicitEnvKeys closes
    if (RAW_EXTRA_ENV_READ.test(src)) {
      offenders.push(`${name}: reads BASE / AUDIOBOOK_WORKSPACE itself instead of passing explicitEnvKeys`);
    }
    if (/([\u0027\u0022\u0060])(?:[^\u0027\u0022\u0060]*[\\/])?(?:audiobook-workspace|AudiobookWorkspace)\1/.test(src)) {
      offenders.push(`${name}: hand-rolled audiobook-workspace / AudiobookWorkspace default`);
    }
  }
  assert.deepEqual(offenders, []);
});
