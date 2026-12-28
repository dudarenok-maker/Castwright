/* #2347 — the folder saved in Settings (`workspaceDirOverride`) outranks the
   WORKSPACE_DIR env var, which silently defeats per-worktree isolation. The
   owner kept that order and asked for the collision to be visible, so these
   pin the order and the boot warning. Dynamic import after setting the env
   vars is required: paths.js resolves everything at module-eval time. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('workspace folder precedence (#2347)', () => {
  let dir: string;
  const originalUserSettingsFile = process.env.USER_SETTINGS_FILE;
  const originalWorkspaceDir = process.env.WORKSPACE_DIR;
  const originalContainer = process.env.CASTWRIGHT_CONTAINER;

  function restore(
    name: 'USER_SETTINGS_FILE' | 'WORKSPACE_DIR' | 'CASTWRIGHT_CONTAINER',
    value: string | undefined,
  ) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  function writeSettings(settings: object) {
    const settingsPath = join(dir, 'user-settings.json');
    writeFileSync(settingsPath, JSON.stringify(settings));
    process.env.USER_SETTINGS_FILE = settingsPath;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'audiobook-precedence-test-'));
    delete process.env.WORKSPACE_DIR;
    delete process.env.CASTWRIGHT_CONTAINER;
    vi.resetModules();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    restore('USER_SETTINGS_FILE', originalUserSettingsFile);
    restore('WORKSPACE_DIR', originalWorkspaceDir);
    restore('CASTWRIGHT_CONTAINER', originalContainer);
  });

  it('in a container, takes the root from WORKSPACE_DIR and ignores the saved folder (#433)', async () => {
    const saved = join(dir, 'saved-a');
    const fromEnv = join(dir, 'env-b');
    writeSettings({ workspaceDirOverride: saved });
    process.env.WORKSPACE_DIR = fromEnv;
    process.env.CASTWRIGHT_CONTAINER = '1';

    const mod = await import('./paths.js');

    expect(mod.WORKSPACE_ROOT).toBe(resolve(fromEnv));
    expect(mod.WORKSPACE_SOURCE).toBe('container');
    expect(mod.WORKSPACE_OVERRIDE_COLLISION).toBeNull();
  });

  it('lets the saved folder outrank WORKSPACE_DIR', async () => {
    const saved = join(dir, 'saved-a');
    const fromEnv = join(dir, 'env-b');
    writeSettings({ workspaceDirOverride: saved });
    process.env.WORKSPACE_DIR = fromEnv;

    const mod = await import('./paths.js');

    expect(mod.WORKSPACE_ROOT).toBe(resolve(saved));
    expect(mod.WORKSPACE_SOURCE).toBe('override');
    /* The warning is worktree-only (#2347): this suite runs in a linked
       worktree locally and a plain clone on CI, so assert the gate rather
       than a fixed answer. */
    const inWorktree = mod.isLinkedWorktree(resolve(__dirname, '..', '..', '..'));
    expect(mod.WORKSPACE_OVERRIDE_COLLISION === null).toBe(!inWorktree);
  });

  it('uses WORKSPACE_DIR without a warning when no folder is saved', async () => {
    const fromEnv = join(dir, 'env-b');
    writeSettings({});
    process.env.WORKSPACE_DIR = fromEnv;

    const mod = await import('./paths.js');

    expect(mod.WORKSPACE_ROOT).toBe(resolve(fromEnv));
    expect(mod.WORKSPACE_SOURCE).toBe('env');
    expect(mod.WORKSPACE_OVERRIDE_COLLISION).toBeNull();
  });

  it('uses the default without a warning when neither is set', async () => {
    writeSettings({});

    const mod = await import('./paths.js');

    expect(mod.WORKSPACE_SOURCE).toBe('default');
    expect(mod.WORKSPACE_OVERRIDE_COLLISION).toBeNull();
  });

  it('does not warn when both name the same folder, written relative and absolute', async () => {
    const { describeWorkspaceOverrideCollision } = await import('./paths.js');
    const serverRoot = join(dir, 'server');

    expect(
      describeWorkspaceOverrideCollision(
        resolve(serverRoot, '../library'),
        '../library',
        serverRoot,
        true,
      ),
    ).toBeNull();
  });

  it.runIf(process.platform === 'win32')(
    'does not warn when the two differ only in letter case on Windows',
    async () => {
      const { describeWorkspaceOverrideCollision } = await import('./paths.js');
      const folder = join(dir, 'Library');

      expect(
        describeWorkspaceOverrideCollision(folder.toUpperCase(), folder.toLowerCase(), dir, true),
      ).toBeNull();
    },
  );

  it.each([undefined, '', '   '])('does not warn when the env value is %j', async (envDir) => {
    const { describeWorkspaceOverrideCollision } = await import('./paths.js');

    expect(describeWorkspaceOverrideCollision(join(dir, 'saved'), envDir, dir, true)).toBeNull();
  });

  it('does not warn when there is no saved folder', async () => {
    const { describeWorkspaceOverrideCollision } = await import('./paths.js');

    expect(describeWorkspaceOverrideCollision(null, join(dir, 'env'), dir, true)).toBeNull();
  });

  it('warns, naming the folder in use and the displaced one, in a linked worktree', async () => {
    const { describeWorkspaceOverrideCollision } = await import('./paths.js');
    const saved = join(dir, 'saved-a');
    const fromEnv = join(dir, 'env-b');

    const message = describeWorkspaceOverrideCollision(saved, fromEnv, dir, true);

    expect(message).toContain(`(${resolve(saved)}) is in use`);
    expect(message).toContain(`overrides WORKSPACE_DIR (${resolve(fromEnv)})`);
    // The saved folder lives in a file every checkout reads: say so, and name the per-worktree way out.
    expect(message).toContain('for every checkout');
    expect(message).toContain('USER_SETTINGS_FILE in this worktree');
  });

  it('does not warn outside a worktree: a launcher or Pinokio install sets WORKSPACE_DIR and the saved folder is meant to win', async () => {
    const { describeWorkspaceOverrideCollision } = await import('./paths.js');

    expect(
      describeWorkspaceOverrideCollision(join(dir, 'saved-a'), join(dir, 'env-b'), dir, false),
    ).toBeNull();
  });

  it('isLinkedWorktree is true when <repo>/.git is a file and false when it is a directory or absent', async () => {
    const { isLinkedWorktree } = await import('./paths.js');
    const linked = join(dir, 'linked');
    const plain = join(dir, 'plain');
    const bare = join(dir, 'bare');
    mkdirSync(linked);
    mkdirSync(join(plain, '.git'), { recursive: true });
    mkdirSync(bare);
    writeFileSync(join(linked, '.git'), 'gitdir: /somewhere/.git/worktrees/x');

    expect(isLinkedWorktree(linked)).toBe(true);
    expect(isLinkedWorktree(plain)).toBe(false);
    expect(isLinkedWorktree(bare)).toBe(false);
  });
});
