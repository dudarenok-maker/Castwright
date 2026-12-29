/* #6462 (plan 316 §6) — the import upload goes to a file, up to 4 GB, and the
   temporary file is removed on every exit. */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createWriteStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import request from 'supertest';
import { ZipFile } from 'yazl';

/* Pass-through spy: what the route handed the importer, and whether that file
   was on disk at that moment. */
const seen = vi.hoisted(() => ({ calls: [] as { path: string | null; onDisk: boolean }[] }));
vi.mock('../import/scan-import-folder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../import/scan-import-folder.js')>();
  const { existsSync: exists } = await import('node:fs');
  const importPortableBundle: typeof actual.importPortableBundle = (source, opts) => {
    const path = Buffer.isBuffer(source) ? null : source.path;
    seen.calls.push({ path, onDisk: path !== null && exists(path) });
    return actual.importPortableBundle(source, opts);
  };
  return { ...actual, importPortableBundle };
});

/* While `on`, a removal under `.staging/` is held back, so an answer sent before
   the removal finished is sure to arrive with the folder still there. */
const slowRemoval = vi.hoisted(() => ({ on: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const rm: typeof actual.rm = async (path, opts) => {
    if (slowRemoval.on && String(path).includes('.staging')) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return actual.rm(path, opts);
  };
  return { ...actual, default: { ...actual, rm }, rm };
});

const TOO_LARGE = "This backup is larger than 4 GB, so it can't be imported here.";

let workspaceRoot: string;
let staging: string;
let routes: typeof import('./exports-portable.js');
let app: Express;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'portable-upload-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  staging = join(workspaceRoot, '.staging');
  routes = await import('./exports-portable.js');
  app = express();
  app.use('/api/import', routes.portableImportRouter);
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

afterEach(() => {
  /* One test's leftover must not fail the next. */
  rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  seen.calls.length = 0;
  slowRemoval.on = false;
  vi.restoreAllMocks();
});

const staged = (): string[] => (existsSync(staging) ? readdirSync(staging) : []);
const nothingStaged = () => vi.waitFor(() => expect(staged()).toEqual([]), { timeout: 5_000 });

/** Write a bundle for a book called `title` to disk, with one audio entry. */
async function writeBundle(
  title: string,
  audio: Buffer,
  audioName = 'audio/01.mp3',
): Promise<string> {
  const zip = new ZipFile();
  const path = join(workspaceRoot, `${title}.zip`);
  const done = new Promise<void>((resolve, reject) => {
    zip.outputStream.pipe(createWriteStream(path)).on('finish', resolve).on('error', reject);
  });
  const state = {
    title,
    author: 'Upload Author',
    series: 'Standalones',
    manuscriptFile: 'manuscript.txt',
    chapters: [],
  };
  zip.addBuffer(Buffer.from(JSON.stringify({ schemaVersion: 1 })), 'MANIFEST.json');
  zip.addBuffer(Buffer.from(JSON.stringify(state)), 'state.json');
  zip.addBuffer(Buffer.from('body'), 'manuscript.txt');
  zip.addBuffer(audio, audioName, { compress: false });
  zip.end();
  await done;
  return path;
}

describe('POST /api/import/portable: large backups (#6462)', () => {
  it('imports a bundle over 50 MB from a temporary file, then removes it', async () => {
    const zipPath = await writeBundle('Large Book', Buffer.alloc(51 * 1024 * 1024));
    const res = await request(app).post('/api/import/portable').attach('file', zipPath);
    expect(res.status).toBe(201);
    expect(seen.calls).toEqual([{ path: expect.stringContaining(staging), onDisk: true }]);
    await nothingStaged();
  }, 60_000);

  it('answers an upload over the limit with 413 and leaves no temporary file', async () => {
    const small = express();
    small.use('/api/import', routes.createPortableImportRouter(1024));
    const big = join(workspaceRoot, 'over-limit.zip');
    writeFileSync(big, Buffer.alloc(8 * 1024));
    const res = await request(small).post('/api/import/portable').attach('file', big);
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: 'bundle_too_large', message: TOO_LARGE });
    expect(seen.calls).toEqual([]);
    await nothingStaged();
  });

  it('leaves no temporary file after a refused bundle', async () => {
    const bad = join(workspaceRoot, 'refused.zip');
    writeFileSync(bad, 'not a zip');
    const res = await request(app).post('/api/import/portable').attach('file', bad);
    expect(res.status).toBe(400);
    expect(seen.calls).toEqual([{ path: expect.stringContaining(staging), onDisk: true }]);
    await nothingStaged();
  });

  it('leaves no temporary file when the client breaks off the upload', async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const client = httpRequest({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        method: 'POST',
        path: '/api/import/portable',
        headers: {
          'content-type': 'multipart/form-data; boundary=cut',
          'content-length': String(10 * 1024 * 1024),
        },
      });
      client.on('error', () => {});
      client.write(
        '--cut\r\nContent-Disposition: form-data; name="file"; filename="a.zip"\r\n' +
          'Content-Type: application/zip\r\n\r\n',
      );
      client.write(Buffer.alloc(256 * 1024));
      await vi.waitFor(
        () => {
          const [dir] = staged();
          expect(dir && readdirSync(join(staging, dir))).toHaveLength(1);
        },
        { timeout: 5_000 },
      );
      client.destroy();
      await nothingStaged();
      expect(seen.calls).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('has removed the upload by the time it answers an import or a refusal', async () => {
    const good = await writeBundle('Prompt Book', Buffer.alloc(1024));
    const bad = join(workspaceRoot, 'malformed.zip');
    writeFileSync(bad, 'not a zip');
    slowRemoval.on = true;

    const imported = await request(app).post('/api/import/portable').attach('file', good);
    expect({ status: imported.status, staged: staged() }).toEqual({ status: 201, staged: [] });

    const refused = await request(app).post('/api/import/portable').attach('file', bad);
    expect({ status: refused.status, staged: staged() }).toEqual({ status: 400, staged: [] });
  }, 30_000);

  it('answers a failed write of the upload with a fixed sentence, never a path', async () => {    const fsCjs = createRequire(import.meta.url)('fs') as typeof import('node:fs');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const zipPath = join(workspaceRoot, 'write-fails.zip');
    writeFileSync(zipPath, 'bytes');
    vi.spyOn(fsCjs, 'createWriteStream').mockImplementationOnce((path) => {
      const full = Object.assign(new Error(`ENOSPC: no space left, write '${String(path)}'`), {
        code: 'ENOSPC',
        syscall: 'write',
      });
      return new Writable({ write: (_c, _e, done) => done(full) }) as never;
    });
    const res = await request(app).post('/api/import/portable').attach('file', zipPath);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: 'portable_import_failed',
      message: 'Importing the bundle failed. See the server log for details.',
    });
    await nothingStaged();
  });
});

/** A bundle whose compressed entry `damaged` cannot be inflated. */
async function writeDamagedBundle(title: string, damaged: string): Promise<string> {
  const zip = new ZipFile();
  const path = join(workspaceRoot, `${title}.zip`);
  const done = new Promise<void>((resolve, reject) => {
    zip.outputStream.pipe(createWriteStream(path)).on('finish', resolve).on('error', reject);
  });
  const state = {
    title,
    author: 'Upload Author',
    series: 'Standalones',
    manuscriptFile: 'manuscript.txt',
    chapters: [],
  };
  zip.addBuffer(Buffer.from(JSON.stringify({ schemaVersion: 1 })), 'MANIFEST.json');
  zip.addBuffer(Buffer.from(JSON.stringify(state)), 'state.json');
  zip.addBuffer(randomBytes(300_000), 'manuscript.txt', { compress: true });
  zip.end();
  await done;
  const bytes = readFileSync(path);
  const nameAt = bytes.indexOf(damaged);
  /* The data follows the name and the extra field of the local header. */
  const dataAt = nameAt + damaged.length + bytes.readUInt16LE(nameAt - 2);
  bytes.fill(0xff, dataAt, dataAt + 16);
  writeFileSync(path, bytes);
  return path;
}

describe('POST /api/import/portable: a damaged entry', () => {
  it('refuses a damaged compressed manuscript and leaves no temporary file', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const zipPath = await writeDamagedBundle('Damaged Book', 'manuscript.txt');
    const res = await request(app)
      .post('/api/import/portable')
      .attach('file', zipPath)
      .timeout(10_000);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_bundle', reason: 'malformed_zip' });
    await nothingStaged();
  }, 30_000);

  /* The entry is opened before its file is: a name no file can have fails in between. */
  it('refuses an audio entry whose file cannot be created, and answers', async () => {
    const zipPath = await writeBundle('Odd Name', randomBytes(300_000), 'audio/0\u00001.mp3');
    const res = await request(app)
      .post('/api/import/portable')
      .attach('file', zipPath)
      .timeout(10_000);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_bundle', reason: 'malformed_zip' });
    await nothingStaged();
  }, 30_000);
});

describe('upload limits of the routes (#6462)', () => {
  it('raises only the portable import to 4 GB', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const limits: Record<string, string> = {};
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
      for (const m of readFileSync(join(dir, name), 'utf8').matchAll(
        /limits:\s*\{\s*fileSize:\s*([^}]+?)\s*\}/g,
      )) {
        limits[name] = m[1];
      }
    }
    expect(limits).toEqual({
      'book-state.ts': '50 * 1024 * 1024',
      'cover.ts': 'MAX_UPLOAD_BYTES',
      'exports-portable.ts': 'maxUploadBytes',
      'import-cover.ts': 'MAX_UPLOAD_BYTES',
      'import.ts': '50 * 1024 * 1024',
      'manuscripts.ts': '20 * 1024 * 1024',
      'upgrade.ts': '200 * 1024 * 1024',
      'voice-library.ts': '25 * 1024 * 1024',
    });
    expect(routes.MAX_BUNDLE_BYTES).toBe(4 * 1024 ** 3);
  });
});
