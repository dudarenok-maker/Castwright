/* Route smoke tests for /api/books/:bookId/export/portable + /api/import/portable
   (plan 75).

   Scaffolds a synthetic workspace with one complete book, hits the export
   endpoint with supertest to download the zip, then POSTs the same zip
   back to the import endpoint and verifies the new book lands on disk. */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { ZipFile } from 'yazl';

/* Pass-through spy on node:fs/promises.writeFile so a test can inject a
   part-way write failure (#4218); every other test sees the real function. */
const fsMock = vi.hoisted(() => ({ writeFile: vi.fn() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsMock.writeFile.mockImplementation(actual.writeFile as never);
  return { ...actual, writeFile: fsMock.writeFile };
});

const AUTHOR = 'Portable Test Author';
const SERIES = 'Standalones';
const TITLE = 'Portable Test Book';

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'portable-route-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const [{ portableExportRouter, portableImportRouter }, { makeBookId }] = await Promise.all([
    import('./exports-portable.js'),
    import('../workspace/paths.js'),
  ]);
  bookId = makeBookId(AUTHOR, SERIES, TITLE);

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });

  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify(
      {
        bookId,
        manuscriptId: 'mns_test',
        title: TITLE,
        author: AUTHOR,
        series: SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [
          { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
          { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
        ],
        coverGradient: ['#abc', '#def'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'fixture manuscript bytes');
  writeFileSync(join(bookDir, 'audio', '01-chapter-one.mp3'), Buffer.from('mp3-bytes-1'));
  writeFileSync(join(bookDir, 'audio', '02-chapter-two.mp3'), Buffer.from('mp3-bytes-2'));

  app = express();
  app.use(express.json());
  app.use('/api/books', portableExportRouter);
  app.use('/api/import', portableImportRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('GET /api/books/:bookId/export/portable', () => {
  it('returns 200 with a zip body + attachment Content-Disposition', async () => {
    const res = await request(app)
      .get(`/api/books/${encodeURIComponent(bookId)}/export/portable`)
      .buffer(true)
      .parse((response, callback) => {
        /* supertest's default parser concatenates strings; for binary
           payloads we collect raw bytes and hand them back as a Buffer
           via the callback. */
        const chunks: Buffer[] = [];
        response.on('data', (c: Buffer) => chunks.push(c));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toMatch(/attachment; filename=".*\.portable\.zip"/);
    /* Local zip header magic: 'PK\x03\x04'. */
    const body = res.body as Buffer;
    expect(body[0]).toBe(0x50);
    expect(body[1]).toBe(0x4b);
  });

  it('returns 404 when the book does not exist', async () => {
    const res = await request(app).get('/api/books/nonexistent__nope__nope/export/portable');
    expect(res.status).toBe(404);
  });

  it('answers a build failure with a fixed message, never an absolute path (#3535)', async () => {
    /* A missing manuscript makes buildPortableBundle throw an Error whose
       message names the absolute manuscript path. */
    const manuscript = join(bookDir, 'manuscript.txt');
    const hidden = `${manuscript}.hidden`;
    renameSync(manuscript, hidden);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await request(app).get(
        `/api/books/${encodeURIComponent(bookId)}/export/portable`,
      );
      expect(res.status).toBe(500);
      expect(res.body.error).toBe('portable_export_failed');
      expect(String(res.body.message)).not.toContain(workspaceRoot);
      expect(String(res.body.message)).not.toContain('manuscript.txt');
      expect(err).toHaveBeenCalled();
    } finally {
      err.mockRestore();
      renameSync(hidden, manuscript);
    }
  });

  /* Plan 79 — portable bundle also writes a local copy into
     <bookDir>/exports/<slug>.portable.zip so the user can pick it up
     from File Explorer without re-running the download. The HTTP stream
     still wins (best-effort local save; failures don't abort). */
  it('stages a local copy at <bookDir>/exports/<slug>.portable.zip alongside the streamed download', async () => {
    const res = await request(app)
      .get(`/api/books/${encodeURIComponent(bookId)}/export/portable`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (c: Buffer) => chunks.push(c));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);

    /* Local file landed in <bookDir>/exports/, matches stream size. */
    const local = join(bookDir, 'exports');
    expect(existsSync(local)).toBe(true);
    const entries = readdirSync(local);
    const portable = entries.find((n) => n.endsWith('.portable.zip'));
    expect(portable).toBeDefined();
    const localBytes = readFileSync(join(local, portable as string));
    const streamBytes = res.body as Buffer;
    expect(localBytes.length).toBe(streamBytes.length);
  });

  /* #4218: a part-way temp write (ENOSPC mid-file) must not strand the partial
     `.tmp-*` in exports/; the local save stays best-effort, so the original error
     surfaces in the warn log and the download still succeeds. */
  it('unlinks the partial temp file when the local-copy write itself fails (#4218)', async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const enospc = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    fsMock.writeFile.mockImplementation(async (p: string, ...rest: unknown[]) => {
      if (!String(p).includes('.tmp-')) return (actual.writeFile as (...a: unknown[]) => Promise<void>)(p, ...rest);
      await actual.writeFile(p, 'partial');
      throw enospc;
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const exportsDir = join(bookDir, 'exports');
    try {
      const res = await request(app).get(
        `/api/books/${encodeURIComponent(bookId)}/export/portable`,
      );
      expect(res.status).toBe(200);
      expect(warn).toHaveBeenCalledWith('[portable-export] local copy failed (non-fatal)', enospc);
    } finally {
      warn.mockRestore();
      fsMock.writeFile.mockImplementation(actual.writeFile as never);
    }
    expect(readdirSync(exportsDir).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });
});

describe('POST /api/import/portable', () => {
  it('accepts a multipart bundle and writes it under a renamed target dir', async () => {
    /* Export the existing fixture, then post the bytes back. The default
       'rename' strategy lands the imported book at "<title> (imported)". */
    const exportRes = await request(app)
      .get(`/api/books/${encodeURIComponent(bookId)}/export/portable`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (c: Buffer) => chunks.push(c));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(exportRes.status).toBe(200);
    const zipBytes: Buffer = exportRes.body as Buffer;

    /* supertest's `.attach(field, buffer)` chokes on raw Buffer — write
       to a temp file and attach by path. */
    const tmpZip = join(workspaceRoot, 'roundtrip-upload.zip');
    writeFileSync(tmpZip, zipBytes);

    const importRes = await request(app).post('/api/import/portable').attach('file', tmpZip);

    expect(importRes.status).toBe(201);
    expect(importRes.body.targetPath).toContain('(imported)');
    expect(importRes.body.importedFiles).toBeGreaterThan(0);
    expect(importRes.body.conflict).toEqual({
      strategy: 'rename',
      renamedTo: importRes.body.targetPath,
    });

    /* And the bytes landed: */
    const importedTarget = importRes.body.targetPath as string;
    expect(existsSync(join(importedTarget, 'manuscript.txt'))).toBe(true);
    expect(existsSync(join(importedTarget, 'audio', '01-chapter-one.mp3'))).toBe(true);

    const stateRead = JSON.parse(
      readFileSync(join(importedTarget, '.audiobook', 'state.json'), 'utf8'),
    );
    expect(stateRead.title).toContain('(imported)');
  });

  /* #3714 review pass 1 — the 409 used to carry the target's absolute path (in
     `existingPath` and in `message`), and this app is served over LAN HTTPS.
     The body is a fixed sentence now; the path goes to the server log only. */
  it("answers 'fail' on an existing title with a 409 that names no path", async () => {
    const exportRes = await request(app)
      .get(`/api/books/${encodeURIComponent(bookId)}/export/portable`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (c: Buffer) => chunks.push(c));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(exportRes.status).toBe(200);
    const failZip = join(workspaceRoot, 'conflict-upload.zip');
    writeFileSync(failZip, exportRes.body as Buffer);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const res = await request(app)
        .post('/api/import/portable')
        .field('onConflict', 'fail')
        .attach('file', failZip);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('bundle_conflict');
      expect(res.body).not.toHaveProperty('existingPath');
      expect(JSON.stringify(res.body)).not.toContain(workspaceRoot);
      /* JSON doubles each backslash, so on Windows the raw root never matches the serialised body. */
      expect(JSON.stringify(res.body)).not.toContain(JSON.stringify(workspaceRoot).slice(1, -1));
      expect(JSON.stringify(res.body)).not.toContain(AUTHOR);
      expect(res.body.message).toMatch(/already exists/i);
      /* The raw conflict (with its path) is logged for the operator. */
      expect(warnSpy.mock.calls.flat().join(' ')).toContain(bookDir);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('returns 400 with `invalid_bundle` when the upload is not a valid bundle', async () => {
    const badPath = join(workspaceRoot, 'bad.zip');
    writeFileSync(badPath, Buffer.from('not a zip'));
    const res = await request(app).post('/api/import/portable').attach('file', badPath);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_bundle');
  });

  it('returns 400 when the multipart body is missing the file field', async () => {
    const res = await request(app).post('/api/import/portable');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('missing_file');
  });

  it('answers a non-bundle import failure with a fixed message, never an absolute path (#3535)', async () => {
    /* `audio/x` (a file) + `audio/x/y.mp3` (under it) pass validation, then
       phase 2's rename fails with an fs error naming the workspace path. */
    const zipBytes = await new Promise<Buffer>((resolve, reject) => {
      const zip = new ZipFile();
      const chunks: Buffer[] = [];
      zip.outputStream.on('data', (c: Buffer) => chunks.push(c));
      zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
      zip.outputStream.on('error', reject);
      const state = {
        bookId: 'leak__standalones__leak-test',
        manuscriptId: 'mns_leak',
        title: 'Leak Test',
        author: 'Leak Author',
        series: 'Standalones',
        manuscriptFile: 'manuscript.txt',
        chapters: [],
        createdAt: '2025-01-01T00:00:00Z',
        updatedAt: '2025-01-01T00:00:00Z',
      };
      zip.addBuffer(Buffer.from(JSON.stringify({ schemaVersion: 1, book: {} })), 'MANIFEST.json');
      zip.addBuffer(Buffer.from(JSON.stringify(state)), 'state.json');
      zip.addBuffer(Buffer.from('body'), 'manuscript.txt');
      zip.addBuffer(Buffer.from('a'), 'audio/x');
      zip.addBuffer(Buffer.from('b'), 'audio/x/y.mp3');
      zip.end();
    });
    const leakZip = join(workspaceRoot, 'leak-upload.zip');
    writeFileSync(leakZip, zipBytes);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await request(app).post('/api/import/portable').attach('file', leakZip);
      expect(res.status).toBe(500);
      expect(res.body.error).toBe('portable_import_failed');
      expect(res.body.message).not.toContain(workspaceRoot);
      expect(res.body.message).not.toMatch(/ENOENT|ENOTDIR|EPERM|rename/);
      expect(errSpy).toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
