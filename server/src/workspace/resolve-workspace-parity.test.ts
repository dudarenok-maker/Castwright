/* #2347 — scripts/lib/resolve-workspace.mjs is the Node scripts' copy of this
   module's workspace precedence (a script cannot import paths.ts: it resolves
   at import time and pulls in server runtime code). Run both on the same
   fixtures so the copy cannot drift. Dynamic import after setting the env
   vars is required: paths.js resolves everything at module-eval time. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as scriptResolver from '../../../scripts/lib/resolve-workspace.mjs';

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('scripts/lib/resolve-workspace.mjs matches paths.ts (#2347)', () => {
  let dir: string;
  const originalUserSettingsFile = process.env.USER_SETTINGS_FILE;
  const originalWorkspaceDir = process.env.WORKSPACE_DIR;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audiobook-parity-test-'));
    delete process.env.WORKSPACE_DIR;
    vi.resetModules();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (originalUserSettingsFile === undefined) delete process.env.USER_SETTINGS_FILE;
    else process.env.USER_SETTINGS_FILE = originalUserSettingsFile;
    if (originalWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR;
    else process.env.WORKSPACE_DIR = originalWorkspaceDir;
  });

  const settingsBodies: Array<[string, (saved: string) => string | null]> = [
    ['a saved folder', (saved) => JSON.stringify({ workspaceDirOverride: saved })],
    ['a saved folder behind a BOM', (saved) => '﻿' + JSON.stringify({ workspaceDirOverride: saved })],
    ['a saved folder with padding', (saved) => JSON.stringify({ workspaceDirOverride: `  ${saved}  ` })],
    ['a relative saved folder', () => JSON.stringify({ workspaceDirOverride: '../rel-saved' })],
    ['a blank saved folder', () => JSON.stringify({ workspaceDirOverride: '   ' })],
    ['a non-string saved folder', () => JSON.stringify({ workspaceDirOverride: 7 })],
    ['malformed JSON', () => '{ broken'],
    ['no settings file', () => null],
  ];

  describe.each([
    ['with a process WORKSPACE_DIR', 'env-lib'],
    ['with a blank process WORKSPACE_DIR', '  '],
    ['without WORKSPACE_DIR', undefined],
  ] as const)('%s', (_label, envLib) => {
    it.each(settingsBodies)('agrees on the workspace root with %s', async (_name, body) => {
      const settingsPath = join(dir, 'user-settings.json');
      const content = body(join(dir, 'saved-lib'));
      if (content !== null) writeFileSync(settingsPath, content);
      process.env.USER_SETTINGS_FILE = settingsPath;
      if (envLib !== undefined) process.env.WORKSPACE_DIR = envLib.trim() ? join(dir, envLib) : envLib;

      const server = (await import('./paths.js')).WORKSPACE_ROOT;
      const script = scriptResolver.resolveWorkspaceRoot({
        serverRoot: SERVER_ROOT,
        env: process.env,
        envFilePath: join(dir, 'no-such.env'),
      });

      expect(script).toBe(server);
    });
  });

  it('agrees on the override read, including the legacy fallback and USER_SETTINGS_FILE gate', async () => {
    const { readBootOverride } = await import('./paths.js');
    const shared = join(dir, 'shared.json');
    const legacy = join(dir, 'legacy.json');
    const write = (path: string, v: string | null) => {
      rmSync(path, { force: true });
      if (v !== null) writeFileSync(path, JSON.stringify({ workspaceDirOverride: v }));
    };
    const cases: Array<[string | null, string | null, NodeJS.ProcessEnv]> = [
      ['/s', '/l', {}],
      [null, '/l', {}],
      [null, '/l', { USER_SETTINGS_FILE: shared }],
      [null, '/l', { USER_SETTINGS_FILE: '   ' }],
      [null, null, {}],
      ['  ', '/l', {}],
    ];
    for (const [s, l, env] of cases) {
      write(shared, s);
      write(legacy, l);
      expect(scriptResolver.readBootOverride(shared, legacy, env)).toBe(
        readBootOverride(shared, legacy, env),
      );
    }
  });
});
