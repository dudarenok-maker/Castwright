import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/* #5178 (second describe below) — the segment-QA / ASR / speaker knobs must not leak in from the host
   either; same child-vitest technique.

   #4576 — the LAN-address suites must not depend on the host. The leak is the
   CWD's `.env`: importing the app runs load-env.ts (`process.loadEnvFile('.env')`),
   so a box whose server/.env sets LAN_HTTPS=1 + LAN_AUTH_TOKEN 401s every
   LAN-address request. Re-run the suite in a child vitest whose CWD holds such
   a .env AND whose parent env carries the same values; test-setup.ts must pin
   them. The child's output is read from a JSON report (colour-proof, and it lets
   us require the LAN block RAN rather than was skipped); on a host with no LAN
   IPv4 that block is skipped by design, so this test skips with it. */

const hasLanIp = Object.values(networkInterfaces())
  .flat()
  .some((i) => i && i.family === 'IPv4' && !i.internal);

const serverRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const vitestBin = join(
  dirname(createRequire(import.meta.url).resolve('vitest/package.json')),
  'vitest.mjs',
);

describe('LAN-address suites are hermetic against the host env (#4576)', () => {
  it('app.health-loopback passes with LAN_HTTPS=1 + LAN_AUTH_TOKEN in the env and in the CWD .env', (ctx) => {
    if (!hasLanIp) ctx.skip('no non-internal IPv4 on this host: the LAN block cannot run');
    const cwd = mkdtempSync(join(tmpdir(), 'cw-hermetic-cwd-'));
    try {
      writeFileSync(join(cwd, '.env'), 'LAN_HTTPS=1\nLAN_AUTH_TOKEN=host-leaked-token\n');
      const reportFile = join(cwd, 'report.json');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        LAN_HTTPS: '1',
        LAN_AUTH_TOKEN: 'host-leaked-token',
        NO_COLOR: '1',
      };
      delete env.FORCE_COLOR;
      const res = spawnSync(
        process.execPath,
        [
          vitestBin,
          'run',
          '--root',
          serverRoot,
          '--reporter=json',
          `--outputFile=${reportFile}`,
          'src/app.health-loopback.test.ts',
        ],
        { cwd, env, encoding: 'utf8', timeout: 100_000, windowsHide: true },
      );
      const tail = (s: string | null) => (s ?? '').slice(-1500);
      // a spawn failure / timeout must say so, not surface as a missing report
      expect(
        res.error,
        `child vitest did not finish (${res.error?.message}; signal ${res.signal}); stdout: ${tail(res.stdout)} stderr: ${tail(res.stderr)}`,
      ).toBeUndefined();
      if (!existsSync(reportFile)) {
        expect.fail(
          `child vitest wrote no report (status ${res.status}); stdout: ${tail(res.stdout)} stderr: ${tail(res.stderr)}`,
        );
      }
      const report = JSON.parse(readFileSync(reportFile, 'utf8')) as {
        testResults: {
          message?: string;
          assertionResults: {
            title: string;
            ancestorTitles: string[];
            status: string;
            failureMessages: string[];
          }[];
        }[];
      };
      const lan = report.testResults
        .flatMap((f) => f.assertionResults)
        .filter((a) => a.ancestorTitles.some((t) => t.startsWith('from a LAN address')));
      // the LAN block must have RAN and passed, not been skipped
      expect(
        lan.length,
        `no LAN-address test ran; file-level: ${report.testResults.map((f) => f.message).join('|')}`,
      ).toBeGreaterThan(0);
      const failing = lan
        .filter((a) => a.status !== 'passed')
        .map((a) => `${a.title} [${a.status}]: ${a.failureMessages[0] ?? ''}`);
      expect(failing).toEqual([]);
      expect(res.status).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 110_000);
});

/* #5178 — the segment-QA / ASR / speaker knobs reach every test file through the INHERITED process env.
   A QA-repair suite assumes ASR + speaker checks are off; with them on it calls the sidecar's /transcribe
   and /embed. The sidecar and Ollama are pointed at a dead port so a failure is a clean red, never a call
   into a live engine. The CWD .env below is there for completeness only: none of the child files import
   the app, so load-env.ts never re-reads it for them (a file that does import the app would re-populate
   a deleted name from it, a known limit noted in test-setup.ts). */
describe('segment-QA knobs are dropped for the whole server suite (#5178)', () => {
  it('QA-repair, commit-span and models-inventory suites pass with SEG_*/ASR_*/SPK_* knobs in the env', () => {
    const leaked = {
      SEG_ASR_ENABLED: '1',
      SEG_SPK_ENABLED: '1',
      SEG_ASR_MAX_WER: '0.4',
      ASR_MODEL: 'large-v3',
    };
    const cwd = mkdtempSync(join(tmpdir(), 'cw-hermetic-cwd-'));
    try {
      writeFileSync(
        join(cwd, '.env'),
        Object.entries(leaked)
          .map(([k, v]) => `${k}=${v}`)
          .join('\n') + '\n',
      );
      const reportFile = join(cwd, 'report.json');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...leaked,
        LOCAL_TTS_URL: 'http://127.0.0.1:1',
        OLLAMA_URL: 'http://127.0.0.1:1',
        NO_COLOR: '1',
      };
      delete env.FORCE_COLOR;
      const res = spawnSync(
        process.execPath,
        [
          vitestBin,
          'run',
          '--root',
          serverRoot,
          '--reporter=json',
          `--outputFile=${reportFile}`,
          'src/routes/chapter-qa-repair.test.ts',
          'src/routes/generation.commit-span.test.ts',
          'src/routes/models-inventory.test.ts',
        ],
        { cwd, env, encoding: 'utf8', timeout: 100_000, windowsHide: true },
      );
      const tail = (s: string | null) => (s ?? '').slice(-1500);
      expect(
        res.error,
        `child vitest did not finish (${res.error?.message}; signal ${res.signal}); stdout: ${tail(res.stdout)} stderr: ${tail(res.stderr)}`,
      ).toBeUndefined();
      if (!existsSync(reportFile)) {
        expect.fail(
          `child vitest wrote no report (status ${res.status}); stdout: ${tail(res.stdout)} stderr: ${tail(res.stderr)}`,
        );
      }
      const report = JSON.parse(readFileSync(reportFile, 'utf8')) as {
        testResults: {
          assertionResults: { title: string; status: string; failureMessages: string[] }[];
        }[];
      };
      const all = report.testResults.flatMap((f) => f.assertionResults);
      expect(all.length, 'no QA-repair / commit-span / models-inventory test ran').toBeGreaterThan(0);
      const failing = all
        .filter((a) => a.status === 'failed')
        .map((a) => `${a.title}: ${(a.failureMessages[0] ?? '').slice(0, 200)}`);
      expect(failing).toEqual([]);
      expect(res.status).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 110_000);
});
