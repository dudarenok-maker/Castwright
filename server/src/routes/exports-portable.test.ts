/* Route smoke tests for /api/books/:bookId/export/portable + /api/import/portable
   (plan 75).

   Scaffolds a synthetic workspace with one complete book, hits the export
   endpoint with supertest to download the zip, then POSTs the same zip
   back to the import endpoint and verifies the new book lands on disk. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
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
import { get as httpGet, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { ZipFile } from 'yazl';
import { createHash } from 'node:crypto';
import { fromBuffer as yauzlFromBuffer } from 'yauzl';

/* Pass-through spy on node:fs/promises.writeFile so a test can inject a
   part-way write failure (#4218); every other test sees the real function. */
const fsMock = vi.hoisted(() => ({
  writeFile: vi.fn(),
  /* #6396: runs before each read, so a test can act while the export is reading. */
  beforeRead: null as null | ((path: string) => Promise<void>),
  /* #6714: the next `times` reads of a path ending in `name` miss it (OneDrive). */
  hidden: { name: '', times: 0, skip: 0 },
  /* A scanner's lock: every read of a path ending in this name fails EBUSY. */
  locked: '',
  /* The same for `stat`, counted apart. */
  statHidden: { name: '', times: 0 },
  hide(path: unknown): boolean {
    const h = this.hidden;
    if (!h.times || !String(path).endsWith(h.name)) return false;
    if (h.skip) return !h.skip--;
    h.times--;
    return true;
  },
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const existsSync = (path: Parameters<typeof actual.existsSync>[0]) =>
    actual.existsSync(path) && !fsMock.hide(path);
  return { ...actual, existsSync };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsMock.writeFile.mockImplementation(actual.writeFile as never);
  const readFile = async (...args: Parameters<typeof actual.readFile>) => {
    if (fsMock.hide(args[0])) throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
    if (fsMock.locked && String(args[0]).endsWith(fsMock.locked)) {
      throw Object.assign(new Error('mock EBUSY'), { code: 'EBUSY' });
    }
    const bytes = await actual.readFile(...args);
    await fsMock.beforeRead?.(String(args[0]));
    return bytes;
  };
  const stat = (async (...args: Parameters<typeof actual.stat>) => {
    const h = fsMock.statHidden;
    if (h.times && String(args[0]).endsWith(h.name)) {
      h.times--;
      throw Object.assign(new Error('mock ENOENT'), { code: 'ENOENT' });
    }
    return actual.stat(...args);
  }) as typeof actual.stat;
  return { ...actual, writeFile: fsMock.writeFile, readFile, stat };
});

/* #6396: runs after the export job is registered and before its body, where
   another job or a removal can land. */
const jobMock = vi.hoisted(() => ({ afterRegistration: null as null | (() => void) }));
vi.mock('../workspace/book-jobs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/book-jobs.js')>();
  const runBookJob: typeof actual.runBookJob = (bookId, kind, fn, opts) =>
    actual.runBookJob(
      bookId,
      kind,
      (lease) => {
        jobMock.afterRegistration?.();
        return fn(lease);
      },
      opts,
    );
  return { ...actual, runBookJob };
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
  /* The book's cast is confirmed: without its file no local copy is written (#6714). */
  const cast = (): string => join(bookDir, '.audiobook', 'cast.json');
  beforeAll(() => writeFileSync(cast(), '{"characters":[{"id":"narrator"}]}'));
  afterAll(() => rmSync(cast()));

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

/* #6396: `res.send` hashes the whole body for its ETag, which throws over 2 GB, so
   the bundle goes out in pieces and without one. */
describe('GET /export/portable: sending a large bundle (#6396)', () => {
  const PIECE = 8 * 1024 * 1024;
  const audio = (): string => join(bookDir, 'audio', '01-chapter-one.mp3');
  let audioBefore: Buffer;
  /* The size of every chunk the route gave the response. */
  let sent: number[];
  let server: Server;
  let url: string;

  beforeAll(async () => {
    writeFileSync(join(bookDir, '.audiobook', 'cast.json'), '{"characters":[{"id":"narrator"}]}');
    audioBefore = readFileSync(audio());
    writeFileSync(audio(), Buffer.alloc(3 * PIECE, 7));
    const watched = express();
    watched.use((_req, res, next) => {
      for (const method of ['write', 'end'] as const) {
        const real = res[method].bind(res) as (...args: unknown[]) => unknown;
        res[method] = ((chunk: unknown, ...rest: unknown[]) => {
          if (Buffer.isBuffer(chunk)) sent.push(chunk.length);
          return real(chunk, ...rest);
        }) as never;
      }
      next();
    });
    watched.use('/api/books', (await import('./exports-portable.js')).portableExportRouter);
    server = watched.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/books/${encodeURIComponent(bookId)}/export/portable`;
  });

  afterAll(async () => {
    rmSync(join(bookDir, '.audiobook', 'cast.json'));
    writeFileSync(audio(), audioBefore);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    sent = [];
  });

  it('sends the bundle in bounded pieces, with its length and no ETag', async () => {
    const res = await fetch(url);
    const body = Buffer.from(await res.arrayBuffer());
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBeNull();
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toMatch(/attachment; filename=".*\.portable\.zip"/);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(Number(res.headers.get('content-length'))).toBe(body.length);
    expect(body.length).toBeGreaterThan(3 * PIECE);
    expect(Math.max(...sent)).toBeLessThanOrEqual(PIECE);
    expect(sent.reduce((a, b) => a + b, 0)).toBe(body.length);
    expect(body.equals(readFileSync(join(bookDir, 'exports', 'portable-test-book.portable.zip')))).toBe(
      true,
    );
  }, 30_000);

  it('logs a client that leaves part-way, and serves the next one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await new Promise<void>((resolve, reject) => {
      const client = httpGet(url, (res) => {
        res.once('data', () => {
          client.destroy();
          resolve();
        });
      });
      client.once('error', reject);
    });
    await vi.waitFor(
      () =>
        expect(warn).toHaveBeenCalledWith(
          '[portable-export] download not completed',
          'ERR_STREAM_PREMATURE_CLOSE',
        ),
      { timeout: 5_000 },
    );
    const res = await fetch(url);
    expect((await res.arrayBuffer()).byteLength).toBe(Number(res.headers.get('content-length')));
    warn.mockRestore();
  }, 30_000);
});

describe('GET /export/portable: cast and text corrections (#6396)', () => {
  const PENDING = "This book's last chapter change could not be finished. Try again in a moment.";
  const STATE_HIDDEN = expect.stringContaining('open Edit details') as unknown as string;
  const castBytes = (id: string): string => JSON.stringify({ characters: [{ id }] });
  const editsBytes = (text: string): string =>
    JSON.stringify({ sentences: [{ id: 1, chapterId: 1, characterId: 'narrator', text }] });
  const file = (name: string): string => join(bookDir, '.audiobook', name);
  const NAMES = ['cast.json', 'manuscript-edits.json', 'cast-merges.json', 'restructure-edits-journal.json'];
  let stateBefore: string;

  beforeAll(() => {
    stateBefore = readFileSync(file('state.json'), 'utf8');
  });

  afterEach(() => {
    fsMock.beforeRead = null;
    jobMock.afterRegistration = null;
    fsMock.hidden = { name: '', times: 0, skip: 0 };
    fsMock.locked = '';
    rmSync(file('state.json.bak.1'), { force: true });
    for (const name of NAMES) rmSync(file(name), { force: true });
    writeFileSync(file('state.json'), stateBefore);
    vi.restoreAllMocks();
  });

  const exportZip = () =>
    request(app)
      .get(`/api/books/${encodeURIComponent(bookId)}/export/portable`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (c: Buffer) => chunks.push(c));
        response.on('end', () => {
          const body = Buffer.concat(chunks);
          const json = String(response.headers['content-type']).includes('application/json');
          callback(null, json ? JSON.parse(body.toString('utf8')) : body);
        });
      })
      .then((r) => r);

  function zipEntries(zip: Buffer): Promise<Map<string, string>> {
    return new Promise((resolve, reject) => {
      yauzlFromBuffer(zip, { lazyEntries: true }, (err, z) => {
        if (err || !z) return reject(err);
        const out = new Map<string, string>();
        z.on('entry', (entry) => {
          z.openReadStream(entry, (e, stream) => {
            if (e || !stream) return reject(e);
            const chunks: Buffer[] = [];
            stream.on('data', (c: Buffer) => chunks.push(c));
            stream.on('end', () => {
              out.set(entry.fileName, Buffer.concat(chunks).toString('utf8'));
              z.readEntry();
            });
          });
        });
        z.on('end', () => resolve(out));
        z.readEntry();
      });
    });
  }

  it.each(['cast.json', 'manuscript-edits.json'])('fails when %s is broken', async (name) => {
    writeFileSync(file(name), '{ broken');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await exportZip();
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('portable_export_failed');
    expect(JSON.stringify(res.body)).not.toContain(name);
    expect(String(err.mock.calls[0]?.[1])).toContain(name);
  });

  it('ships a broken cast-merges.json as it is, with a warning', async () => {
    writeFileSync(file('cast-merges.json'), '{ broken');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await exportZip();
    expect(res.status).toBe(200);
    expect((await zipEntries(res.body)).get('cast-merges.json')).toBe('{ broken');
    expect(warn.mock.calls.flat().join(' ')).toContain('cast-merges.json');
  });

  /* A restructure that wrote state.json and died before rewriting the edits. */
  function plantUnfinishedChapterChange(): void {
    const state = JSON.parse(stateBefore);
    state.chapters = state.chapters.map((c: object, i: number) => ({ ...c, uuid: `uuid-${i + 1}` }));
    writeFileSync(file('state.json'), JSON.stringify(state));
    const edits = editsBytes('moved');
    writeFileSync(file('manuscript-edits.json'), edits);
    writeFileSync(
      file('restructure-edits-journal.json'),
      JSON.stringify({
        schema: 1,
        editsSha256: createHash('sha256').update(edits).digest('hex'),
        chapters: [
          { id: 1, uuid: 'uuid-1' },
          { id: 2, uuid: 'uuid-2' },
        ],
        remap: [{ oldChapterId: 1, oldSentenceId: 1, newChapterId: 2, newSentenceId: 1 }],
      }),
    );
  }

  it('finishes an unfinished chapter change first', async () => {
    plantUnfinishedChapterChange();
    const res = await exportZip();
    expect(res.status).toBe(200);
    const edits = JSON.parse((await zipEntries(res.body)).get('manuscript-edits.json') ?? '{}');
    expect(edits.sentences?.[0]?.chapterId).toBe(2);
    expect(existsSync(file('restructure-edits-journal.json'))).toBe(false);
  });

  /* Look 0 is the export's own; look 1 is the replay's, which then does nothing. */
  it.each([
    [0, 200],
    [1, 409],
  ])('never packs stale edits when look %i misses the journal (#6714)', async (skip, status) => {
    plantUnfinishedChapterChange();
    /* Counted from the job's body: registering the job looks for the journal too (#7044). */
    jobMock.afterRegistration = () => {
      fsMock.hidden = { name: 'restructure-edits-journal.json', times: 1, skip };
    };
    const res = await exportZip();
    expect(fsMock.hidden.times).toBe(0); // the fault fired
    expect(res.status).toBe(status);
    if (status !== 200) return;
    const edits = JSON.parse((await zipEntries(res.body)).get('manuscript-edits.json') ?? '{}');
    expect(edits.sentences?.[0]?.chapterId).toBe(2);
  });

  describe('a pending chapter change and a hidden file (#6856)', () => {
    const journal = (): string => file('restructure-edits-journal.json');
    const BOOK_FILES = ['state.json', 'manuscript-edits.json', 'restructure-edits-journal.json'];
    const snapshotBook = (): string[] => BOOK_FILES.map((n) => readFileSync(file(n), 'utf8'));
    const localDir = (): string => join(bookDir, 'exports');

    beforeEach(() => {
      plantUnfinishedChapterChange();
      /* The older copy: the chapter list from before the change. */
      writeFileSync(file('state.json.bak.1'), stateBefore.replace(TITLE, 'Older Title'));
      rmSync(localDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => rmSync(localDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    async function expectCorrectBackup(res: { status: number; body: Buffer }): Promise<void> {
      expect(res.status).toBe(200);
      const entries = await zipEntries(res.body);
      const state = JSON.parse(entries.get('state.json') ?? '{}');
      expect(state.title).toBe(TITLE);
      expect(state.chapters[0].uuid).toBe('uuid-1');
      expect(JSON.parse(entries.get('manuscript-edits.json') ?? '{}').sentences?.[0]?.chapterId).toBe(2);
      expect(existsSync(journal())).toBe(false);
    }

    it.each(['state.json', 'manuscript-edits.json', 'restructure-edits-journal.json'])(
      'packs a correct backup when %s is hidden for one look',
      async (name) => {
        jobMock.afterRegistration = () => {
          fsMock.hidden = { name, times: 1, skip: 0 };
        };
        const res = await exportZip();
        expect(fsMock.hidden.times).toBe(0);
        await expectCorrectBackup(res);
      },
    );

    it('packs a correct backup when the replay misses the edits once', async () => {
      fsMock.beforeRead = async (path) => {
        if (!path.endsWith('restructure-edits-journal.json')) return;
        fsMock.beforeRead = null;
        fsMock.hidden = { name: 'manuscript-edits.json', times: 1, skip: 0 };
      };
      const res = await exportZip();
      expect(fsMock.hidden.times).toBe(0);
      await expectCorrectBackup(res);
    });

    it('reads the state again after the replay, not the older copy it first fell back to', async () => {
      jobMock.afterRegistration = () => {
        fsMock.hidden = { name: 'state.json', times: Infinity, skip: 0 };
      };
      fsMock.beforeRead = async (path) => {
        if (path.endsWith('restructure-edits-journal.json')) fsMock.hidden.times = 0;
      };
      await expectCorrectBackup(await exportZip());
    });

    it.each(['state.json', 'manuscript-edits.json'])(
      'refuses, keeps the journal, then succeeds: %s hidden for the whole request',
      async (name) => {
        const before = snapshotBook();
        fsMock.hidden = { name, times: Infinity, skip: 0 };
        const res = await exportZip();
        expect(res.status).toBe(409);
        const message = name === 'state.json' ? STATE_HIDDEN : PENDING;
        expect(res.body).toEqual({ error: 'restructure_pending', message });
        fsMock.hidden = { name: '', times: 0, skip: 0 };
        expect(snapshotBook()).toEqual(before);
        expect(existsSync(localDir())).toBe(false);
        await expectCorrectBackup(await exportZip());
      },
    );

    it('keeps the journal when the state goes missing as the replay reads it', async () => {
      const before = snapshotBook();
      fsMock.beforeRead = async (path) => {
        if (!path.endsWith('restructure-edits-journal.json')) return;
        fsMock.beforeRead = null;
        fsMock.hidden = { name: 'state.json', times: Infinity, skip: 0 };
      };
      const res = await exportZip();
      expect(res.status).toBe(409);
      fsMock.hidden = { name: '', times: 0, skip: 0 };
      expect(snapshotBook()).toEqual(before);
    });

    it('refuses rather than pack the older state when it goes missing after the replay', async () => {
      let replaying = false;
      fsMock.beforeRead = async (path) => {
        if (path.endsWith('restructure-edits-journal.json')) replaying = true;
        if (!replaying || !path.endsWith('manuscript-edits.json')) return;
        fsMock.beforeRead = null;
        fsMock.hidden = { name: 'state.json', times: Infinity, skip: 0 };
      };
      const res = await exportZip();
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'restructure_pending', message: STATE_HIDDEN });
      expect(existsSync(localDir())).toBe(false);
    });

    it('refuses when the edits are missed only after the replay, then succeeds', async () => {
      /* The journal gone says the replay is over. */
      fsMock.beforeRead = async (path) => {
        if (!path.endsWith('state.json') || existsSync(journal())) return;
        fsMock.beforeRead = null;
        fsMock.hidden = { name: 'manuscript-edits.json', times: Infinity, skip: 0 };
      };
      const res = await exportZip();
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'restructure_pending', message: PENDING });
      expect(existsSync(localDir())).toBe(false);
      fsMock.hidden = { name: '', times: 0, skip: 0 };
      await expectCorrectBackup(await exportZip());
    });

    it('refuses and keeps a journal that is locked, then succeeds', async () => {
      const before = snapshotBook();
      fsMock.locked = 'restructure-edits-journal.json';
      const res = await exportZip();
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'restructure_pending', message: PENDING });
      expect(existsSync(localDir())).toBe(false);
      fsMock.locked = '';
      expect(snapshotBook()).toEqual(before);
      await expectCorrectBackup(await exportZip());
    });

    /* A stated limit: with the journal unseen nothing says a change is pending. */
    it('cannot tell when the journal is hidden for the whole request, and keeps it', async () => {
      const before = snapshotBook();
      fsMock.hidden = { name: 'restructure-edits-journal.json', times: Infinity, skip: 0 };
      const res = await exportZip();
      expect(res.status).toBe(200);
      const edits = JSON.parse((await zipEntries(res.body)).get('manuscript-edits.json') ?? '{}');
      expect(edits.sentences?.[0]?.chapterId).toBe(1);
      fsMock.hidden = { name: '', times: 0, skip: 0 };
      expect(snapshotBook()).toEqual(before);
    });
  });

  it('packs the current state when it is missed, not the older backup of it (#6714)', async () => {
    writeFileSync(file('state.json.bak.1'), stateBefore.replace(TITLE, 'Older Title'));
    jobMock.afterRegistration = () => {
      fsMock.hidden = { name: 'state.json', times: 2, skip: 0 };
    };
    const res = await exportZip();
    expect(fsMock.hidden.times).toBe(0);
    expect(JSON.parse((await zipEntries(res.body)).get('state.json') ?? '{}').title).toBe(TITLE);
  });

  describe('a confirmed cast that is not there (#6714)', () => {
    const localDir = (): string => join(bookDir, 'exports');
    const local = (): string => join(localDir(), 'portable-test-book.portable.zip');
    const olderCopy = (): void => {
      mkdirSync(localDir(), { recursive: true });
      writeFileSync(local(), 'older copy');
    };
    beforeEach(() => rmSync(localDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    it('still downloads, keeps the older copy and says so', async () => {
      olderCopy();
      const res = await exportZip();
      expect(res.status).toBe(200);
      expect(res.headers['x-backup-missing-cast']).toBe('older-copy-kept');
      expect([...(await zipEntries(res.body)).keys()]).toEqual(
        expect.arrayContaining(['state.json', 'manuscript.txt', 'audio/01-chapter-one.mp3']),
      );
      expect(readdirSync(localDir())).toEqual(['portable-test-book.portable.zip']);
      expect(readFileSync(local(), 'utf8')).toBe('older copy');
    });

    it('is not satisfied by the other cast files', async () => {
      olderCopy();
      const others = [
        'cast-id-history.json',
        'cast-merges.json',
        'cast-merge-suggestions.json',
        'cast-reuse-carryover.json',
      ];
      for (const name of others) writeFileSync(file(name), '{}');
      try {
        const res = await exportZip();
        expect(res.headers['x-backup-missing-cast']).toBe('older-copy-kept');
        expect(readFileSync(local(), 'utf8')).toBe('older copy');
      } finally {
        for (const name of others) rmSync(file(name), { force: true });
      }
    });

    it('writes no local copy when there was none', async () => {
      const res = await exportZip();
      expect(res.headers['x-backup-missing-cast']).toBe('no-older-copy');
      expect(existsSync(local())).toBe(false);
    });

    it.each([
      ['its cast file is there', true, true],
      ['the cast is not confirmed', false, false],
    ])('replaces the copy and sets no flag when %s', async (_why, hasCast, confirmed) => {
      olderCopy();
      if (hasCast) writeFileSync(file('cast.json'), castBytes('narrator'));
      writeFileSync(
        file('state.json'),
        JSON.stringify({ ...JSON.parse(stateBefore), castConfirmed: confirmed }),
      );
      const res = await exportZip();
      expect(res.headers['x-backup-missing-cast']).toBeUndefined();
      expect(readFileSync(local())).toEqual(res.body);
    });
  });

  it.each([
    ['one look', 1, 200],
    ['both looks', 2, 500],
  ])('audio hidden from %s while it is sized (#6714)', async (_looks, times, status) => {
    const local = join(bookDir, 'exports', 'portable-test-book.portable.zip');
    mkdirSync(join(bookDir, 'exports'), { recursive: true });
    writeFileSync(local, 'older copy');
    writeFileSync(file('cast.json'), castBytes('narrator'));
    fsMock.statHidden = { name: '01-chapter-one.mp3', times };
    const res = await exportZip();
    expect(fsMock.statHidden.times).toBe(0); // the fault fired
    expect(res.status).toBe(status);
    if (status === 500) {
      expect(readFileSync(local, 'utf8')).toBe('older copy');
    } else {
      expect([...(await zipEntries(res.body)).keys()]).toContain('audio/01-chapter-one.mp3');
      expect(readFileSync(local)).toEqual(res.body);
    }
  });

  it('answers 409 when a chapter change is unfinished and another job holds the book', async () => {
    plantUnfinishedChapterChange();
    const { __addBookJobToken } = await import('../workspace/book-op-lock.js');
    const release = __addBookJobToken(bookId, 'render');
    try {
      const res = await exportZip();
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: 'restructure_pending', message: PENDING });
      expect(existsSync(file('restructure-edits-journal.json'))).toBe(true);
    } finally {
      release();
    }
  });

  it('does not refuse for another job when no chapter change is unfinished', async () => {
    const { __addBookJobToken } = await import('../workspace/book-op-lock.js');
    const release = __addBookJobToken(bookId, 'render');
    try {
      expect((await exportZip()).status).toBe(200);
    } finally {
      release();
    }
  });

  it.each(['before the request', 'after the registration'])(
    'answers 409 with the sentence when state.json is locked %s (#6928)',
    async (when) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const lock = (): void => {
        fsMock.locked = 'state.json';
      };
      if (when === 'before the request') lock();
      else jobMock.afterRegistration = lock;
      const res = await request(app).get(`/api/books/${encodeURIComponent(bookId)}/export/portable`);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        error: 'state_unreadable',
        message:
          "The book's state file could not be read right now (it may be open in another program). Retry in a moment.",
      });
    },
  );

  it('answers 404 when the book is removed after the job registered', async () => {
    const away = join(workspaceRoot, 'removed-book');
    jobMock.afterRegistration = () => renameSync(bookDir, away);
    try {
      const res = await exportZip();
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('book_not_found');
    } finally {
      if (existsSync(away)) renameSync(away, bookDir);
    }
  });

  it('reads cast and edits from one moment: a write waiting on the lock lands after', async () => {
    const { withBookOp } = await import('../workspace/book-op-lock.js');
    writeFileSync(file('cast.json'), castBytes('before'));
    writeFileSync(file('manuscript-edits.json'), editsBytes('before'));
    let write: Promise<unknown> | undefined;
    fsMock.beforeRead = async (path) => {
      if (write || !path.endsWith('cast.json')) return;
      write = withBookOp(bookId, async () => {
        writeFileSync(file('cast.json'), castBytes('after'));
        writeFileSync(file('manuscript-edits.json'), editsBytes('after'));
      });
      /* Give the write every chance to land between the two reads. */
      await Promise.race([write, new Promise((r) => setTimeout(r, 300))]);
    };
    const res = await exportZip();
    await write;
    expect(res.status).toBe(200);
    const entries = await zipEntries(res.body);
    expect(entries.get('cast.json')).toBe(castBytes('before'));
    expect(entries.get('manuscript-edits.json')).toBe(editsBytes('before'));
    expect(readFileSync(file('cast.json'), 'utf8')).toBe(castBytes('after'));
  });

  it('waits for a write that holds the book before reading', async () => {
    const { withBookOp } = await import('../workspace/book-op-lock.js');
    writeFileSync(file('cast.json'), castBytes('before'));
    writeFileSync(file('manuscript-edits.json'), editsBytes('before'));
    let write: Promise<unknown> | undefined;
    jobMock.afterRegistration = () => {
      write = withBookOp(bookId, async () => {
        writeFileSync(file('cast.json'), castBytes('after'));
        await new Promise((r) => setTimeout(r, 300));
        writeFileSync(file('manuscript-edits.json'), editsBytes('after'));
      });
    };
    const res = await exportZip();
    await write;
    expect(res.status).toBe(200);
    const entries = await zipEntries(res.body);
    expect(entries.get('cast.json')).toBe(castBytes('after'));
    expect(entries.get('manuscript-edits.json')).toBe(editsBytes('after'));
  });
});

describe('export, delete, import (#6396)', () => {
  it('brings the cast and a corrected sentence back, byte for byte', async () => {
    const [{ bookStateRouter }, { makeBookId }] = await Promise.all([
      import('./book-state.js'),
      import('../workspace/paths.js'),
    ]);
    const title = 'Restored Book';
    const id = makeBookId(AUTHOR, SERIES, title);
    const dir = join(workspaceRoot, 'books', AUTHOR, SERIES, title);
    const file = (name: string): string => join(dir, '.audiobook', name);
    mkdirSync(join(dir, 'audio'), { recursive: true });
    mkdirSync(join(dir, '.audiobook'), { recursive: true });
    writeFileSync(join(dir, 'manuscript.txt'), 'Chapter One\nSomebody speaks.');
    writeFileSync(
      file('state.json'),
      JSON.stringify({
        bookId: id,
        manuscriptId: 'mns_restored',
        title,
        author: AUTHOR,
        series: SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one' }],
        coverGradient: ['#abc', '#def'],
        createdAt: '2025-01-01T00:00:00Z',
        updatedAt: '2025-01-01T00:00:00Z',
      }),
    );
    const cast = JSON.stringify({
      characters: [
        { id: 'narrator', name: 'Narrator' },
        { id: 'ann', name: 'Ann' },
        { id: 'bob', name: 'Bob' },
      ],
    });
    const edits = JSON.stringify({
      sentences: [{ id: 1, chapterId: 1, characterId: 'bob', text: 'Somebody speaks.' }],
    });
    writeFileSync(file('cast.json'), cast);
    writeFileSync(file('manuscript-edits.json'), edits);

    const exported = await request(app)
      .get(`/api/books/${encodeURIComponent(id)}/export/portable`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (c: Buffer) => chunks.push(c));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(exported.status).toBe(200);
    const zipPath = join(workspaceRoot, 'restore-upload.zip');
    writeFileSync(zipPath, exported.body as Buffer);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

    const imported = await request(app).post('/api/import/portable').attach('file', zipPath);
    expect(imported.status).toBe(201);
    expect(imported.body.restored).toBe('complete');
    expect(imported.body.bookId).toBe(id);
    expect(readFileSync(file('cast.json'), 'utf8')).toBe(cast);
    expect(readFileSync(file('manuscript-edits.json'), 'utf8')).toBe(edits);

    const stateApp = express();
    stateApp.use('/api/books', bookStateRouter);
    const state = await request(stateApp).get(`/api/books/${encodeURIComponent(id)}/state`);
    expect(state.status).toBe(200);
    expect(state.body.state.castConfirmed).toBe(true);
    expect(state.body.cast.characters.map((c: { id: string }) => c.id)).toEqual([
      'narrator',
      'ann',
      'bob',
    ]);
    expect(state.body.manuscriptEdits.sentences).toEqual(JSON.parse(edits).sentences);
  });

  it.each([
    ['cast.json', 'malformed_cast'],
    ['manuscript-edits.json', 'malformed_edits'],
  ])('answers 400 for a broken %s (%s)', async (name, reason) => {
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      const zip = new ZipFile();
      const chunks: Buffer[] = [];
      zip.outputStream.on('data', (c: Buffer) => chunks.push(c));
      zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
      zip.outputStream.on('error', reject);
      const state = { title: 'Refused', author: AUTHOR, manuscriptFile: 'manuscript.txt' };
      zip.addBuffer(Buffer.from(JSON.stringify({ schemaVersion: 1 })), 'MANIFEST.json');
      zip.addBuffer(Buffer.from(JSON.stringify(state)), 'state.json');
      zip.addBuffer(Buffer.from('body'), 'manuscript.txt');
      zip.addBuffer(Buffer.from('{ broken'), name);
      zip.end();
    });
    const zipPath = join(workspaceRoot, 'broken-upload.zip');
    writeFileSync(zipPath, bytes);
    const res = await request(app).post('/api/import/portable').attach('file', zipPath);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'invalid_bundle', reason });
    expect(existsSync(join(workspaceRoot, 'books', AUTHOR, SERIES, 'Refused'))).toBe(false);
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

  /* #6396 -- a rename import names the new folder twice; a client that is not
     loopback gets neither with the home folder in it. */
  it.each([
    { client: 'a LAN client', ip: '192.168.1.50', masked: true },
    { client: 'a loopback client', ip: '127.0.0.1', masked: false },
  ])('answers $client a renamed import with the folder path masked: $masked', async (c) => {
    const exported = await request(app)
      .get(`/api/books/${encodeURIComponent(bookId)}/export/portable`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(exported.status).toBe(200);
    const zipPath = join(workspaceRoot, 'masked-upload.zip');
    writeFileSync(zipPath, exported.body as Buffer);

    const { portableImportRouter } = await import('./exports-portable.js');
    const clientApp = express();
    clientApp.use((req, _res, done) => {
      Object.defineProperty(req, 'ip', { value: c.ip });
      done();
    });
    clientApp.use('/api/import', portableImportRouter);
    /* The home folder is the workspace, so the target lies under it everywhere. */
    vi.stubEnv('HOME', workspaceRoot);
    vi.stubEnv('USERPROFILE', workspaceRoot);
    try {
      const res = await request(clientApp).post('/api/import/portable').attach('file', zipPath);
      expect(res.status).toBe(201);
      const paths = [res.body.targetPath, res.body.conflict.renamedTo] as string[];
      expect(paths[1]).toBe(paths[0]);
      for (const p of paths) {
        expect(p).toContain('(imported');
        expect(p.startsWith(c.masked ? '~' : workspaceRoot), p).toBe(true);
        expect(p.includes(workspaceRoot), p).toBe(!c.masked);
      }
    } finally {
      vi.unstubAllEnvs();
    }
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

/* #7075 -- Node refuses a header value outside Latin-1, and the title goes into one. */
describe('the download name of a backup (#7075)', () => {
  const ru = 'Ночной дозор';
  const hostile = 'Say "Yes"; a\\b\nline 🎉 Ночь';
  const statePath = (): string => join(bookDir, '.audiobook', 'state.json');
  const cast = (): string => join(bookDir, '.audiobook', 'cast.json');
  let stateBefore: string;
  beforeAll(() => {
    stateBefore = readFileSync(statePath(), 'utf8');
    writeFileSync(cast(), '{"characters":[{"id":"narrator"}]}');
  });
  afterAll(() => {
    writeFileSync(statePath(), stateBefore);
    rmSync(cast());
  });

  async function download(title: string) {
    writeFileSync(statePath(), JSON.stringify({ ...JSON.parse(stateBefore), title }));
    return request(app)
      .get(`/api/books/${encodeURIComponent(bookId)}/export/portable`)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (c: Buffer) => chunks.push(c));
        response.on('end', () => callback(null, Buffer.concat(chunks)));
      });
  }

  it.each([
    { kind: 'Russian', title: ru, plain: '______-_____', real: 'ночной-дозор' },
    {
      kind: 'hostile',
      title: hostile,
      plain: 'say-yes-a-b-line-____',
      real: 'say-yes-a-b-line-ночь',
    },
  ])('answers 200 with both names for a $kind title', async ({ title, plain, real }) => {
    const res = await download(title);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="${plain}.portable.zip"; filename*=UTF-8''${encodeURIComponent(real)}.portable.zip`,
    );
  });

  it('leaves the header of an English title as it was', async () => {
    const res = await download(TITLE);
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="portable-test-book.portable.zip"',
    );
  });

  it('imports a full backup of a Russian book again', async () => {
    const res = await download(ru);
    expect(res.status).toBe(200);
    const zipPath = join(workspaceRoot, 'russian-upload.zip');
    writeFileSync(zipPath, res.body as Buffer);
    const imported = await request(app).post('/api/import/portable').attach('file', zipPath);
    expect(imported.status).toBe(201);
    const target = imported.body.targetPath as string;
    try {
      const state = JSON.parse(readFileSync(join(target, '.audiobook', 'state.json'), 'utf8'));
      expect(state.title).toContain(ru);
      expect(existsSync(join(target, 'audio', '01-chapter-one.mp3'))).toBe(true);
    } finally {
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
