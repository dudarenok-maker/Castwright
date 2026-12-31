/* Interim companion-app distribution — GET /api/companion/apk streams the
   packaged Android APK as a download (the "third distribution method" next to
   the two store buttons), 404s when none is present, and answers HEAD as the
   frontend's availability probe. The APK location is COMPANION_APK_PATH-driven
   so the test points it at a temp fixture. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express, { type Express } from 'express';
import request from 'supertest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { companionRouter } from './companion.js';
import { failOpen, failRead } from '../test-utils/fail-open.js';

let app: Express;
let tmpDir: string;
const ORIG_ENV = process.env.COMPANION_APK_PATH;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'castwright-apk-'));
  app = express();
  app.use('/api/companion', companionRouter);
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (ORIG_ENV === undefined) delete process.env.COMPANION_APK_PATH;
  else process.env.COMPANION_APK_PATH = ORIG_ENV;
});

describe('GET /api/companion/apk', () => {
  it('404s when no APK is present at the drop location', async () => {
    process.env.COMPANION_APK_PATH = join(tmpDir, 'missing.apk');
    const res = await request(app).get('/api/companion/apk');
    expect(res.status).toBe(404);
  });

  it('streams the APK as an attachment when present', async () => {
    const apkPath = join(tmpDir, 'castwright-companion.apk');
    writeFileSync(apkPath, Buffer.from('PK fake apk payload'));
    process.env.COMPANION_APK_PATH = apkPath;

    const res = await request(app).get('/api/companion/apk');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/vnd.android.package-archive');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename=/);
    expect(res.headers['content-disposition']).toMatch(/\.apk"?$/);
  });

  it('answers HEAD 200 + Content-Length when present, 404 when absent', async () => {
    const apkPath = join(tmpDir, 'castwright-companion.apk');
    const bytes = Buffer.from('PK more fake bytes for the probe');
    writeFileSync(apkPath, bytes);
    process.env.COMPANION_APK_PATH = apkPath;

    let res = await request(app).head('/api/companion/apk');
    expect(res.status).toBe(200);
    expect(Number(res.headers['content-length'])).toBe(bytes.length);

    process.env.COMPANION_APK_PATH = join(tmpDir, 'gone.apk');
    res = await request(app).head('/api/companion/apk');
    expect(res.status).toBe(404);
  });
});

describe('GET /api/companion/apk sendFile callback (#5669)', () => {
  it('logs a real send failure at error level but not a client abort', async () => {
    const apkPath = join(tmpDir, 'castwright-companion.apk');
    writeFileSync(apkPath, Buffer.from('PK fake apk payload'));
    process.env.COMPANION_APK_PATH = apkPath;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sf = vi.spyOn(express.response, 'sendFile');
    try {
      sf.mockImplementation(function (this: express.Response, _p: unknown, _o: unknown, cb?: (e?: Error) => void) {
        cb?.(Object.assign(new Error('Request aborted'), { code: 'ECONNABORTED' }));
        if (!this.writableEnded) this.end();
      } as never);
      await request(app).get('/api/companion/apk');
      expect(errSpy).not.toHaveBeenCalled();

      sf.mockImplementation(function (this: express.Response, _p: unknown, _o: unknown, cb?: (e?: Error) => void) {
        cb?.(new Error('disk exploded'));
      } as never);
      const res = await request(app).get('/api/companion/apk');
      expect(res.status).toBe(500);
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(String(errSpy.mock.calls[0][0])).toContain('[companion] sendFile failed for');
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('GET /api/companion/apk when the APK cannot be opened (#6918)', () => {
  it('answers a complete 500 without the path', async () => {
    const apkPath = join(tmpDir, 'castwright-companion.apk');
    writeFileSync(apkPath, Buffer.from('PK fake apk payload'));
    process.env.COMPANION_APK_PATH = apkPath;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failOpen(apkPath);
    try {
      const res = await request(app).get('/api/companion/apk');
      expect(res.status).toBe(500);
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.headers['content-disposition']).toBeUndefined();
      expect(res.body).toEqual({ error: 'Files could not be read or written right now. Try again.' });
    } finally {
      vi.restoreAllMocks();
    }
  });

  function apk(): string {
    const apkPath = join(tmpDir, 'castwright-companion.apk');
    writeFileSync(apkPath, Buffer.from('PK fake apk payload'));
    process.env.COMPANION_APK_PATH = apkPath;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    return apkPath;
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a deleted file answers 404 "not found"', async () => {
    failOpen(apk(), 'ENOENT');
    const res = await request(app).get('/api/companion/apk');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Companion APK not available' });
  });

  it('a Range past the end answers 416 with the file size', async () => {
    apk();
    const res = await request(app).get('/api/companion/apk').set('Range', 'bytes=99999999-');
    expect(res.status).toBe(416);
    expect(res.headers['content-range']).toMatch(/^bytes \*\/\d+$/);
  });

  it('a read that fails part-way closes the connection', async () => {
    failRead(apk());
    await expect(request(app).get('/api/companion/apk').timeout(5000)).rejects.toThrow(/aborted/);
  });
});
