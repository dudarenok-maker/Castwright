/* #2347 — scripts/lib/resolve-workspace.mjs is the Node scripts' copy of this
   module's workspace precedence (a script cannot import paths.ts: it resolves
   at import time and pulls in server runtime code). Run both on the same
   fixtures so the copy cannot drift. The server's own order is
   resolveServerWorkspaceRoot; the explicit per-run tier one-off scripts put in
   front of it (#5159) is not part of the server and is tested in
   scripts/tests/resolve-workspace.test.mjs. Dynamic import after setting the env
   vars is required: paths.js resolves everything at module-eval time. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as scriptResolver from '../../../scripts/lib/resolve-workspace.mjs';

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('scripts/lib/resolve-workspace.mjs matches paths.ts (#2347)', () => {
  let dir: string;
  const originalUserSettingsFile = process.env.USER_SETTINGS_FILE;
  const originalWorkspaceDir = process.env.WORKSPACE_DIR;
  const originalContainer = process.env.CASTWRIGHT_CONTAINER;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audiobook-parity-test-'));
    delete process.env.WORKSPACE_DIR;
    vi.resetModules();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (originalUserSettingsFile === undefined) delete process.env.USER_SETTINGS_FILE;
    else process.env.USER_SETTINGS_FILE = originalUserSettingsFile;
    if (originalWorkspaceDir === undefined) delete process.env.WORKSPACE_DIR;
    else process.env.WORKSPACE_DIR = originalWorkspaceDir;
    if (originalContainer === undefined) delete process.env.CASTWRIGHT_CONTAINER;
    else process.env.CASTWRIGHT_CONTAINER = originalContainer;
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
      const script = scriptResolver.resolveServerWorkspaceRoot({
        serverRoot: SERVER_ROOT,
        env: process.env,
        envFilePath: join(dir, 'no-such.env'),
      });

      expect(script).toBe(server);
    });
  });

  it('agrees on where the analysis cache lives in that workspace (#6599)', async () => {
    const paths = await import('./paths.js');
    expect(scriptResolver.analysisCacheDirIn(paths.WORKSPACE_ROOT)).toBe(paths.analysisCacheDir());
  });

  it('agrees that a container ignores the saved folder (#433)', async () => {
    const settingsPath = join(dir, 'user-settings.json');
    writeFileSync(settingsPath, JSON.stringify({ workspaceDirOverride: join(dir, 'saved-lib') }));
    process.env.USER_SETTINGS_FILE = settingsPath;
    process.env.WORKSPACE_DIR = join(dir, 'env-lib');
    process.env.CASTWRIGHT_CONTAINER = '1';

    const server = (await import('./paths.js')).WORKSPACE_ROOT;
    const script = scriptResolver.resolveServerWorkspaceRoot({
      serverRoot: SERVER_ROOT,
      env: process.env,
      envFilePath: join(dir, 'no-such.env'),
    });

    expect(script).toBe(server);
    expect(script).toBe(join(dir, 'env-lib'));
  });

  /* The server loads server/.env (process.loadEnvFile: never overwrites a key
     the process already has) BEFORE paths.ts evaluates, so a USER_SETTINGS_FILE
     or WORKSPACE_DIR there counts. The script side is handed the env as it was
     BEFORE the load, plus the same file, and must overlay it itself. */
  describe('with a real server/.env', () => {
    const save = (path: string, saved: string) => writeFileSync(path, JSON.stringify({ workspaceDirOverride: saved }));
    const agree = async (envLines: string[], processEnv: Record<string, string> = {}) => {
      const dotenv = join(dir, '.env');
      writeFileSync(dotenv, envLines.join('\n') + '\n');
      delete process.env.USER_SETTINGS_FILE;
      delete process.env.WORKSPACE_DIR;
      Object.assign(process.env, processEnv);
      const before = { ...process.env };
      process.loadEnvFile(dotenv);
      const server = (await import('./paths.js')).WORKSPACE_ROOT;
      const script = scriptResolver.resolveServerWorkspaceRoot({
        serverRoot: SERVER_ROOT,
        env: before,
        envFilePath: dotenv,
      });
      expect(script).toBe(server);
      return server;
    };

    it('honours USER_SETTINGS_FILE from .env (absolute): its saved folder beats the .env WORKSPACE_DIR', async () => {
      const settings = join(dir, 'isolated.json');
      save(settings, join(dir, 'saved-lib'));
      const got = await agree([`USER_SETTINGS_FILE=${settings}`, `WORKSPACE_DIR=${join(dir, 'env-lib')}`]);
      expect(got).toBe(join(dir, 'saved-lib'));
    });

    it('resolves a relative USER_SETTINGS_FILE from .env against server/ (the server cwd)', async () => {
      expect(process.cwd()).toBe(SERVER_ROOT);
      const settings = join(dir, 'isolated.json');
      save(settings, join(dir, 'saved-lib'));
      const got = await agree([`USER_SETTINGS_FILE=${relative(SERVER_ROOT, settings)}`]);
      expect(got).toBe(join(dir, 'saved-lib'));
    });

    it('an isolating USER_SETTINGS_FILE with no saved folder falls through to the .env WORKSPACE_DIR', async () => {
      const got = await agree([`USER_SETTINGS_FILE=${join(dir, 'absent.json')}`, `WORKSPACE_DIR=${join(dir, 'wt-lib')}`]);
      expect(got).toBe(join(dir, 'wt-lib'));
    });

    it('a process USER_SETTINGS_FILE beats the one in .env', async () => {
      const a = join(dir, 'a.json');
      const b = join(dir, 'b.json');
      save(a, join(dir, 'a-lib'));
      save(b, join(dir, 'b-lib'));
      const got = await agree([`USER_SETTINGS_FILE=${b}`], { USER_SETTINGS_FILE: a });
      expect(got).toBe(join(dir, 'a-lib'));
    });

    it('a blank process WORKSPACE_DIR blocks the .env one', async () => {
      const got = await agree([`USER_SETTINGS_FILE=${join(dir, 'absent.json')}`, `WORKSPACE_DIR=${join(dir, 'wt-lib')}`], {
        WORKSPACE_DIR: '  ',
      });
      expect(got).toBe(resolve(SERVER_ROOT, '..', 'castwright-workspace'));
    });

    it('parses a quoted value and an inline comment the same way', async () => {
      const spaced = join(dir, 'My Books');
      const got = await agree([`USER_SETTINGS_FILE=${join(dir, 'absent.json')}`, `WORKSPACE_DIR="${spaced}" # a note`]);
      expect(got).toBe(spaced);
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
      ['/s', '/l', { CASTWRIGHT_CONTAINER: '1' }],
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
