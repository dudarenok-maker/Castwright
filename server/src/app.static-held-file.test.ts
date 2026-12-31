/* #6918 — `express.static` sets a file's headers before it opens the file, so a
   held file reached the error handler labelled as the file and cacheable for an
   hour, and the browser kept serving that 500 after the file was free. One case
   per static mount. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { failOpen } from './test-utils/fail-open.js';
import { errorHandler } from './error-handler.js';
import { mountFrontendStatic } from './frontend-static.js';

const NAME = `held-6918-${process.pid}.mp3`;
/* app.ts serves /audio from the repo's own (git-ignored) folder. */
const audioFile = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'audio', 'voices', NAME);

let dir: string;
let app: Express;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cw-static-held-'));
  process.env.WORKSPACE_DIR = dir;
  vi.resetModules();
  ({ app } = await import('./app.js'));
  writeFileSync(audioFile, 'sample');
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  rmSync(audioFile, { force: true });
  delete process.env.WORKSPACE_DIR;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function expectPlain500(target: Express, url: string, file: string) {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  failOpen(file);
  const res = await request(target).get(url);
  expect(res.status).toBe(500);
  expect(res.headers['content-type']).toContain('application/json');
  expect(res.headers['cache-control']).toBeUndefined();
  expect(res.headers['last-modified']).toBeUndefined();
  expect(res.body).toEqual({ error: 'Internal server error.' });
}

describe('a static file that cannot be opened answers a plain, uncached 500 (#6918)', () => {
  it('/audio', async () => {
    await expectPlain500(app, `/audio/voices/${NAME}`, audioFile);
  });

  it('/workspace', async () => {
    mkdirSync(join(dir, 'voices'), { recursive: true });
    writeFileSync(join(dir, 'voices', NAME), 'sample');
    await expectPlain500(app, `/workspace/voices/${NAME}`, join(dir, 'voices', NAME));
  });

  it('the web app files', async () => {
    const dist = join(dir, 'dist');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<!doctype html>');
    writeFileSync(join(dist, 'assets', 'app.js'), 'void 0;');
    const web = express();
    mountFrontendStatic(web, dist);
    web.use(errorHandler);
    await expectPlain500(web, '/assets/app.js', join(dist, 'assets', 'app.js'));
  });
});
