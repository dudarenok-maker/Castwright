/* Server test bootstrap (vitest `setupFiles`). Runs before any test module
   imports — so it lands before user-settings.ts computes USER_SETTINGS_PATH
   at module-eval time.

   Plan 122 moved user settings to a shared ~/.castwright file. We
   redirect that to a throwaway temp file for the whole test run so a suite
   never reads or MUTATES the developer's real settings — a round-trip test
   that crashes between its write and its restore must not be able to corrupt
   them. `??=` respects an explicit override a dev/CI may already have set. */

import { afterAll, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KNOBS } from './config/registry.js';

/* #6133 — the temp folders THIS file made, removed when it ends. A folder named by an override is not
   in the list. `rmSync` is taken off the built-in module so a test file that mocks node:fs cannot
   reach it. Registered here, this afterAll runs after the test file's own (vitest's default 'stack'
   order). Best-effort: a handle still held on Windows must not fail a test file. A file whose tests are
   all skipped runs no hooks, so its empty folders stay. */
const { rmSync } = process.getBuiltinModule('node:fs');
const ownDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  ownDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of ownDirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* left for the OS temp cleanup */
    }
  }
});

/* #6665 -- the recheck of a voice file found absent waits 50 ms in production; the suite makes
   thousands of them, so here it is 1 ms. Read by workspace/rename-optional.ts. */
(globalThis as { castwrightAbsentRecheckMs?: number }).castwrightAbsentRecheckMs = 1;
/* #6891 -- the same for the cast save's longer wait, read by workspace/preserve-cast-voices.ts. */
(globalThis as { castwrightDeletedVoiceRecheckMs?: number }).castwrightDeletedVoiceRecheckMs = 1;
/* #6933 -- the same for the wait for a hidden sentences file, read by workspace/edits-read.ts. */
(globalThis as { castwrightHiddenEditsWaitMs?: number }).castwrightHiddenEditsWaitMs = 5;

process.env.USER_SETTINGS_FILE ??= join(tempDir('audiobook-settings-'), 'user-settings.json');

/* #4013 — a per-run cover-fonts directory, so no server test reads the real
   ~/.castwright/cover-fonts. */
process.env.COVER_FONTS_DIR ??= tempDir('audiobook-cover-fonts-');

/* #6133 — a workspace of its own per test file, so no server test reads or writes the real books
   folder. Assigned, not `??=`: a WORKSPACE_DIR from the shell or the CI job must not reach a test.
   A suite that wants another value sets (or deletes) it before importing paths.ts. */
process.env.WORKSPACE_DIR = tempDir('audiobook-workspace-');

/* #4576 — pin the LAN auth switches. importing the app pulls in load-env.ts,
   which runs `process.loadEnvFile('.env')` against the CWD; on a box whose
   server/.env carries LAN_HTTPS=1 + LAN_AUTH_TOKEN every LAN-address request
   in the suites 401s, while CI (no .env) stays green. loadEnvFile never
   overrides a variable that is already set, so a pinned value beats the file —
   deleting would not (it would be re-populated). `0` is what an unset value
   means outside production; an empty token is "no token" (getLanAuthToken).
   A suite that wants LAN mode sets its own value. */
process.env.LAN_HTTPS = '0';
process.env.LAN_AUTH_TOKEN = '';

/* #5178 — drop the segment-QA / ASR / speaker-check knobs inherited from the host. A dev box's shell or
   server/.env carries SEG_ASR_ENABLED=1, SEG_SPK_ENABLED=1, SEG_ASR_MAX_WER, ASR_MODEL …, and every server
   test file inherits them through process.env: the QA-repair, generation and resolver suites then call a
   live sidecar (or fail on a changed default), while CI (no such values) stays green. DELETED, never
   pinned to '0' — an env value locks the knob over a saved override (config/resolver.ts), and tests that
   set a saved override need it unset. The names come from the registry so a new SEG_/ASR_/SPK_ knob is
   covered without editing this list. (A file that imports the app re-reads a CWD .env through
   load-env.ts, which re-populates a deleted name — a known limit; the process env is the leak path
   that reaches every file.) A suite that wants a value sets its own. */
for (const knob of KNOBS) {
  if (knob.env && /^(SEG|ASR|SPK)_/.test(knob.env)) delete process.env[knob.env];
}

/* #4995 — the Qwen render pre-flight asks the live sidecar (GET /health, then a check-only probe)
   from inside the render seam of routes/generation.ts. Every route test that renders with Qwen would
   otherwise reach 127.0.0.1:9000 — nothing on CI, a real sidecar on a dev box. So it is a resolved
   no-op for the whole server suite; qwen-render-preflight.test.ts opts back in with vi.unmock, and a
   file that wants to observe or arm it (generation-fallback-gate.test.ts) mocks it itself, which
   overrides this. qwen-render-preflight.hermetic.test.ts fails if this stub is lost. (A setup-file
   mock with no importOriginal on purpose: loading the real module here would pull the capacity /
   analyzer graph into every test file before its own vi.mock calls.) */
vi.mock('./tts/qwen-render-preflight.js', () => ({
  preflightQwenLoad: async () => undefined,
}));
