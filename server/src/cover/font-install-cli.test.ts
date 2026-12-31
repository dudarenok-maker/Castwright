/* #4013 (plan 302) — the font CLI, run as a child process against a local HTTP
   server. Nothing here touches the network or the real server/.env. */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CjkManifest } from './fonts.js';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, 'font-install-cli.ts');
const REPO_ROOT = resolve(here, '../../..');
const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const temp = () => mkdtempSync(join(tmpdir(), 'font-cli-'));
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

const subset = (name: string) =>
  readFileSync(join(here, '__fixtures__/fonts', `${name}.subset.otf`));
const FONTS: Record<string, Buffer> = Object.fromEntries(
  ['SC-Regular', 'SC-SemiBold', 'JP-Regular', 'JP-SemiBold'].map((v) => [
    `NotoSerif${v}.otf`,
    subset(`NotoSerif${v}`),
  ]),
);

let server: Server;
let base: string;
let serve: (file: string, res: ServerResponse) => void;

beforeEach(async () => {
  serve = (file, res) => void res.end(FONTS[file]);
  server = createServer((req, res) => serve(req.url!.split('/').pop()!, res));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
});

function writeManifest(change: (entry: CjkManifest['fonts'][number]) => void = () => {}): string {
  const manifest: CjkManifest = {
    fonts: Object.entries(FONTS).map(([file, bytes]) => ({
      file,
      url: `${base}/primary/${file}`,
      mirrorUrl: `${base}/mirror/${file}`,
      size: bytes.length,
      sha256: sha256(bytes),
    })),
  };
  manifest.fonts.forEach(change);
  const path = join(temp(), 'manifest.json');
  writeFileSync(path, JSON.stringify(manifest));
  return path;
}

function runCli(
  args: string[],
  { env = {}, preload }: { env?: NodeJS.ProcessEnv; preload?: string } = {},
): Promise<{ code: number | null; output: string }> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  if (env.COVER_FONTS_DIR === undefined) delete childEnv.COVER_FONTS_DIR;
  const child = spawn(
    process.execPath,
    ['--import', TSX, ...(preload ? ['--import', preload] : []), CLI, ...args],
    { cwd: REPO_ROOT, env: childEnv, windowsHide: true },
  );
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  return new Promise((done) => child.on('close', (code) => done({ code, output })));
}

const expectInstalled = (dir: string) => {
  expect(readdirSync(dir).sort()).toEqual(Object.keys(FONTS).sort());
  for (const [file, bytes] of Object.entries(FONTS)) {
    expect(sha256(readFileSync(join(dir, file)))).toBe(sha256(bytes));
  }
};

describe('font-install-cli', { timeout: 60_000 }, () => {
  it('two processes against one dir both exit 0 and leave correct files', async () => {
    const dir = temp();
    const manifest = writeManifest();
    /* Hold the first file until both processes have asked for it, then send it in
       two halves, so their downloads overlap. */
    const first = Object.keys(FONTS)[0];
    const waiting: ServerResponse[] = [];
    let released = false;
    serve = (file, res) => {
      if (file !== first || released) return void res.end(FONTS[file]);
      waiting.push(res);
      if (waiting.length < 2) return;
      released = true;
      const half = Math.floor(FONTS[file].length / 2);
      for (const held of waiting) held.write(FONTS[file].subarray(0, half));
      setTimeout(() => {
        for (const held of waiting) held.end(FONTS[file].subarray(half));
      }, 500);
    };

    const args = ['--manifest', manifest];
    const env = { COVER_FONTS_DIR: dir };
    const results = await Promise.all([runCli(args, { env }), runCli(args, { env })]);

    for (const r of results) expect(r, r.output).toMatchObject({ code: 0 });
    expect(released).toBe(true);
    expectInstalled(dir);
  });

  it('picks up COVER_FONTS_DIR from server/.env when run from the repo root', async () => {
    const dir = temp();
    const scratch = temp();
    const fixtureEnv = join(scratch, 'fixture.env');
    writeFileSync(fixtureEnv, `COVER_FONTS_DIR=${dir.replaceAll('\\', '/')}\n`);
    /* Stands the fixture in for server/.env, so the real one is never written. */
    const preload = join(scratch, 'preload.mjs');
    writeFileSync(
      preload,
      `const real = process.loadEnvFile.bind(process);
process.loadEnvFile = (path) => {
  if (path !== ${JSON.stringify(join(REPO_ROOT, 'server', '.env'))}) throw new Error('not server/.env: ' + path);
  real(${JSON.stringify(fixtureEnv)});
};
`,
    );

    const r = await runCli(['--manifest', writeManifest()], {
      preload: pathToFileURL(preload).href,
    });

    expect(r, r.output).toMatchObject({ code: 0 });
    expectInstalled(dir);
  });

  it('exits non-zero when a download fails, and 0 with a warning under --best-effort', async () => {
    serve = (_file, res) => {
      res.statusCode = 404;
      res.end();
    };
    const env = { COVER_FONTS_DIR: temp() };
    const manifest = writeManifest();

    const strict = await runCli(['--manifest', manifest], { env });
    const lenient = await runCli(['--manifest', manifest, '--best-effort'], { env });

    expect(strict, strict.output).toMatchObject({ code: 1 });
    expect(lenient, lenient.output).toMatchObject({ code: 0 });
    expect(lenient.output).toContain('WARNING');
  });

  it('--verify-manifest passes for correct bytes and leaves the fonts dir alone', async () => {
    const dir = join(temp(), 'fonts');

    const r = await runCli(['--verify-manifest', '--manifest', writeManifest()], {
      env: { COVER_FONTS_DIR: dir },
    });

    expect(r, r.output).toMatchObject({ code: 0 });
    expect(r.output).toContain('zh cover rendered');
    expect(r.output).toContain('ja cover rendered');
    expect(existsSync(dir)).toBe(false);
  });

  it('--verify-manifest fails for a wrong sha256, without trying the mirror', async () => {
    const asked: string[] = [];
    server.on('request', (req) => asked.push(req.url!));
    const manifest = writeManifest((entry) => {
      if (entry.file === 'NotoSerifJP-Regular.otf') entry.sha256 = '0'.repeat(64);
    });

    const r = await runCli(['--verify-manifest', '--manifest', manifest], {
      env: { COVER_FONTS_DIR: temp() },
    });

    expect(r, r.output).toMatchObject({ code: 1 });
    expect(r.output).toContain('NotoSerifJP-Regular.otf: sha256 mismatch');
    expect(asked.filter((url) => url.startsWith('/mirror/'))).toEqual([]);
  });

  /* #6548 — Pinokio stops an Install or Update on output that matches one of these,
     and both run the command with --best-effort. */
  const PINOKIO_STOPS = /error:|errno /i;

  const textFile = (text: string): string => {
    const path = join(temp(), 'file.mjs');
    writeFileSync(path, text);
    return path;
  };
  /* A fetch that fails the way a socket does, with a cause. */
  const failingFetch = () =>
    pathToFileURL(
      textFile(`globalThis.fetch = async () => {
  throw new TypeError('socket error: errno 104', { cause: new Error('read ECONNRESET') });
};
`),
    ).href;

  it.each([
    [
      'a missing manifest',
      () => ({ args: ['--manifest', join(temp(), 'none.json')] }),
      'Error - ENOENT',
    ],
    [
      'a manifest that is not JSON',
      () => ({ args: ['--manifest', textFile('not json')] }),
      'SyntaxError - ',
    ],
    [
      'a manifest of the wrong shape',
      () => ({ args: ['--manifest', textFile('{}')] }),
      'TypeError - ',
    ],
    [
      'a download that is rejected',
      () => ({ args: ['--manifest', writeManifest()], preload: failingFetch() }),
      'socket error - errno=104',
    ],
  ])('--best-effort prints nothing that stops Pinokio for %s', async (_case, setup, shown) => {
    const { args, preload } = setup() as { args: string[]; preload?: string };
    const env = { COVER_FONTS_DIR: temp() };

    const r = await runCli([...args, '--best-effort'], { env, preload });

    expect(r, r.output).toMatchObject({ code: 0 });
    expect(r.output).not.toMatch(PINOKIO_STOPS);
    expect(r.output).toContain(shown);
    expect(r.output).toContain('WARNING');
  });

  it('without --best-effort a failure is printed as it is', async () => {
    const r = await runCli(['--manifest', join(temp(), 'none.json')], {
      env: { COVER_FONTS_DIR: temp() },
    });

    expect(r, r.output).toMatchObject({ code: 1 });
    expect(r.output).toContain('Error: ENOENT');
  });
});
