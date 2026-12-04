/* #2347 — the folder saved in Settings (`workspaceDirOverride`) outranks the
   WORKSPACE_DIR env var, which silently defeats per-worktree isolation. The
   owner kept that order and asked for the collision to be visible, so these
   pin the order and the boot warning. Dynamic import after setting the env
   vars is required: paths.js resolves everything at module-eval time. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

describe('workspace folder precedence (#2347)', () => {
  let dir: string;
  const originalUserSettingsFile = process.env.USER_SETTINGS_FILE;
  const originalWorkspaceDir = process.env.WORKSPACE_DIR;

  function restore(name: 'USER_SETTINGS_FILE' | 'WORKSPACE_DIR', value: string | undefined) {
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
    vi.resetModules();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    restore('USER_SETTINGS_FILE', originalUserSettingsFile);
    restore('WORKSPACE_DIR', originalWorkspaceDir);
  });

  it('lets the saved folder outrank WORKSPACE_DIR and reports the collision', async () => {
    const saved = join(dir, 'saved-a');
    const fromEnv = join(dir, 'env-b');
    writeSettings({ workspaceDirOverride: saved });
    process.env.WORKSPACE_DIR = fromEnv;

    const mod = await import('./paths.js');

    expect(mod.WORKSPACE_ROOT).toBe(resolve(saved));
    expect(mod.WORKSPACE_SOURCE).toBe('override');
    expect(mod.WORKSPACE_OVERRIDE_COLLISION).not.toBeNull();
    expect(mod.WORKSPACE_OVERRIDE_COLLISION).toContain(resolve(saved));
    expect(mod.WORKSPACE_OVERRIDE_COLLISION).toContain(resolve(fromEnv));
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
      ),
    ).toBeNull();
  });

  it.runIf(process.platform === 'win32')(
    'does not warn when the two differ only in letter case on Windows',
    async () => {
      const { describeWorkspaceOverrideCollision } = await import('./paths.js');
      const folder = join(dir, 'Library');

      expect(
        describeWorkspaceOverrideCollision(folder.toUpperCase(), folder.toLowerCase(), dir),
      ).toBeNull();
    },
  );

  it.each([undefined, '', '   '])('does not warn when the env value is %j', async (envDir) => {
    const { describeWorkspaceOverrideCollision } = await import('./paths.js');

    expect(describeWorkspaceOverrideCollision(join(dir, 'saved'), envDir, dir)).toBeNull();
  });

  it('does not warn when there is no saved folder', async () => {
    const { describeWorkspaceOverrideCollision } = await import('./paths.js');

    expect(describeWorkspaceOverrideCollision(null, join(dir, 'env'), dir)).toBeNull();
  });
});
