import { describe, it, expect, vi } from 'vitest';
import { WORKSPACE_ROOT, WORKSPACE_SOURCE } from './paths.js';

/* test-setup.ts points WORKSPACE_DIR at a temp dir; this file is about the unset case. It only
   reads the resolved path, so nothing touches the real default folder. */
vi.hoisted(() => {
  delete process.env.WORKSPACE_DIR;
});

describe('default workspace dir', () => {
  it('defaults to ../castwright-workspace when WORKSPACE_DIR unset', () => {
    // Neither WORKSPACE_DIR nor a saved workspaceDirOverride is set here.
    expect(WORKSPACE_SOURCE).toBe('default');
    expect(WORKSPACE_ROOT.replace(/\\/g, '/')).toMatch(/\/castwright-workspace$/);
  });

  it('the default path token is castwright-workspace (not audiobook-workspace)', () => {
    // Structural: when defaults apply, the resolved dir must use the new name.
    // Mirrors the resolution in paths.ts: SERVER_ROOT + '../castwright-workspace'.
    // This also documents the expected path for a fresh install.
    const resolved = WORKSPACE_ROOT.replace(/\\/g, '/');
    expect(resolved).not.toMatch(/audiobook-workspace/);
    expect(resolved).toMatch(/castwright-workspace$/);
  });
});
