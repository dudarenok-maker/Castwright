// Tests for scripts/lib/resolve-workspace.mjs (#2347): the Node scripts' copy of
// server/src/workspace/paths.ts's workspace precedence. The server-side parity
// test (server/src/workspace/resolve-workspace-parity.test.ts) pins it to the
// real resolver; these pin the precedence itself.
// Run via `npm run test:hooks` (node --test).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readBootOverride, resolveWorkspaceRoot } from '../lib/resolve-workspace.mjs';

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
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}
const resolveIn = (f, env = {}) => resolveWorkspaceRoot({ serverRoot: f.serverRoot, env, home: f.home });
const save = (path, dir) => writeFileSync(path, JSON.stringify({ workspaceDirOverride: dir }));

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
    assert.equal(
      resolveIn(f, { USER_SETTINGS_FILE: custom }),
      resolve(f.serverRoot, '..', 'castwright-workspace'),
    );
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
    assert.equal(resolveIn(f, { WORKSPACE_DIR: '  ' }), resolve(f.serverRoot, '..', 'castwright-workspace'));
  } finally { f.cleanup(); }
});

test('defaults to ../castwright-workspace beside server/, never audiobook-workspace', () => {
  const f = fixture();
  try {
    assert.equal(resolveIn(f), resolve(f.serverRoot, '..', 'castwright-workspace'));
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

// Every script that locates the library must go through the shared resolver; a
// hand-rolled copy is how relufs/rexing came to ignore the saved folder.
test('every workspace-locating script uses the shared resolver and has no audiobook-workspace default', () => {
  for (const name of [
    'relufs-existing.mjs',
    'rexing-existing.mjs',
    'relink-stripped-qwen-voices.mjs',
    'repair-missing-speakers.mts',
    'audit-audio-asr-drift.mts',
    'audit-missing-speakers.mts',
    'audit-stage2-coverage.mts',
  ]) {
    const src = readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
    assert.match(src, /lib\/resolve-workspace\.mjs/, `${name} imports the shared resolver`);
    assert.doesNotMatch(src, /'\.\.\/audiobook-workspace'|'audiobook-workspace'/, `${name} has no audiobook-workspace default`);
  }
});
