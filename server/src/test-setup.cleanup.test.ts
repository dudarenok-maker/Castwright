/* #6133 — test-setup.ts removes the temp folders it made when a test file ends. Runs one small
   test file in a nested vitest whose temp dir is a folder of ours, then looks in that folder. */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SERVER_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

describe('server test temp folders', () => {
  it('leaves none behind after a test file ends', () => {
    const temp = mkdtempSync(join(tmpdir(), 'audiobook-cleanup-probe-'));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
      /* unset, so the child's setup file makes all three itself */
      delete env.USER_SETTINGS_FILE;
      delete env.COVER_FONTS_DIR;
      const out = spawnSync(
        process.execPath,
        [join(SERVER_ROOT, 'node_modules/vitest/vitest.mjs'), 'run', 'src/test-setup.workspace-isolation.test.ts'],
        { cwd: SERVER_ROOT, encoding: 'utf8', env, windowsHide: true, timeout: 50_000 },
      );
      expect(out.status, `${out.stdout}\n${out.stderr}`).toBe(0);
      expect(readdirSync(temp).filter((n) => /^audiobook-(workspace|settings|cover-fonts)-/.test(n))).toEqual([]);
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 60_000);
});
