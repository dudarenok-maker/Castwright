/* Plan 67 — streaming-link share route tests.

   Scaffolds a synthetic workspace with one book, then drives:
     1. POST /api/books/:bookId/share — slug mint, idempotency, 404 path.
     2. GET /share/:slug — slug → bookId → M4B stream, 404 on unknown
        slug, 409 when no M4B export exists yet.
     3. share-links.json persistence — slug-to-bookId mapping written to
        the workspace root survives a re-read.

   #7080 — the M4B that a link serves is built through the real export route
   (ffmpeg). `seedM4bExport` writes only the records that the route cannot be
   made to produce (two at once, a bad file name, unfinished), at the paths
   that paths.ts names. The workspace lies under a dot folder, which `send`
   refuses without `dotfiles: 'allow'`.

   Pairs with docs/features/archive/68-streaming-link-tile.md. */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import { failOpen, failRead } from '../test-utils/fail-open.js';
import { encodePcmToAudio } from '../tts/mp3.js';

/* Reads of a record file that fail as when another program holds it. */
const held = vi.hoisted(() => ({ name: '', times: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    if (held.times && String(args[0]).endsWith(held.name)) {
      held.times--;
      throw Object.assign(new Error(`EBUSY: ${String(args[0])}`), {
        code: 'EBUSY',
        syscall: 'open',
        path: String(args[0]),
      });
    }
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  return { ...actual, readFile };
});

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Streaming Bonus';

let tempRoot: string;
let workspaceRoot: string;
let bookDir: string;
let exportsDir: string;
let manifestsDir: string;
let awaitInFlightJobs: () => Promise<void>;
let resetJobs: () => void;
let app: Express;
let bookId: string;
let resetShareLinks: () => Promise<void>;
let shareLinksPath: string;

/* The "M4B" is just a few bytes — the share route doesn't probe the
   file's container, it streams the raw bytes with Content-Type:
   audio/mp4. Plenty for the proxy contract. */
const FAKE_M4B_BYTES = Buffer.from('ftypM4B placeholder bytes for the share route', 'utf8');

beforeAll(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), 'audiobook-share-test-'));
  workspaceRoot = join(tempRoot, '.workspace');
  process.env.WORKSPACE_DIR = workspaceRoot;

  const [
    { shareRouter, sharePublicRouter, _resetShareLinks },
    { makeBookId, bookExportsDir, bookExportManifestsDir },
    { exportRouter, _awaitInFlightExportJobs, _resetExportJobs },
    { bookStateRouter },
  ] = await Promise.all([
    import('./share.js'),
    import('../workspace/paths.js'),
    import('./export.js'),
    import('./book-state.js'),
  ]);
  awaitInFlightJobs = _awaitInFlightExportJobs;
  resetJobs = _resetExportJobs;
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  resetShareLinks = _resetShareLinks;
  shareLinksPath = join(workspaceRoot, '.audiobook', 'share-links.json');

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  exportsDir = bookExportsDir(bookDir);
  manifestsDir = bookExportManifestsDir(bookDir);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });

  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: 'mns_test',
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [{ id: 1, title: 'Chapter One', slug: '01-chapter-one', duration: '0:01' }],
      coverGradient: ['#abc', '#def'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  mkdirSync(join(bookDir, 'audio'), { recursive: true });
  writeFileSync(
    join(bookDir, 'audio', '01-chapter-one.mp3'),
    await encodePcmToAudio(Buffer.alloc(24_000 * 2 * 0.2), 24_000, { quality: 9 }),
  );

  app = express();
  app.use(express.json());
  app.use('/api/books', shareRouter);
  app.use('/api/books', exportRouter);
  app.use('/api/books', bookStateRouter);
  app.use('/', sharePublicRouter);
});

beforeEach(async () => {
  await resetShareLinks();
  await awaitInFlightJobs();
  resetJobs();
  for (const dir of [exportsDir, manifestsDir]) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

afterAll(async () => {
  await awaitInFlightJobs?.();
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

/** Write a record and its file by hand, for the shapes the export route
    cannot be made to produce. Returns the artifact path. */
function seedM4bExport(opts?: {
  exportId?: string;
  filename?: string;
  status?: 'done' | 'failed' | 'in_progress';
  format?: 'm4b' | 'mp3-zip';
  completedAt?: string;
  bytes?: Buffer;
}): string {
  const exportId = opts?.exportId ?? `exp_seed_${Date.now().toString(36)}`;
  const filename = opts?.filename ?? 'streaming-bonus.m4b';
  const status = opts?.status ?? 'done';
  const bytes = opts?.bytes ?? FAKE_M4B_BYTES;
  mkdirSync(exportsDir, { recursive: true });
  mkdirSync(manifestsDir, { recursive: true });
  const artifact = join(exportsDir, filename);
  writeFileSync(artifact, bytes);
  writeFileSync(
    join(manifestsDir, `${exportId}.json`),
    JSON.stringify({
      id: exportId,
      bookId,
      format: opts?.format ?? 'm4b',
      destination: 'download',
      status,
      filename,
      sizeBytes: bytes.length,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      completedAt: status === 'done' ? (opts?.completedAt ?? new Date().toISOString()) : null,
    }),
  );
  return artifact;
}

function rewriteRecord(exportId: string, patch: Record<string, unknown>): void {
  const file = join(manifestsDir, `${exportId}.json`);
  const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...record, ...patch }));
}

/** Export through the real route and wait for the record to be on disk. Returns
    the artifact path. */
async function buildExport(format: 'm4b' | 'mp3-zip' = 'm4b'): Promise<string> {
  const create = await request(app)
    .post(`/api/books/${bookId}/exports`)
    .send({ format, destination: 'download' });
  expect(create.status).toBe(201);
  await awaitInFlightJobs();
  const record = JSON.parse(
    readFileSync(join(manifestsDir, `${create.body.id as string}.json`), 'utf8'),
  ) as { status: string; filename: string };
  expect(record.status).toBe('done');
  return join(exportsDir, record.filename);
}

async function openLink(range?: string) {
  const mint = await request(app).post(`/api/books/${bookId}/share`).send({});
  const req = request(app).get(`/share/${mint.body.slug as string}`);
  if (range) req.set('Range', range);
  return req.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c) => chunks.push(Buffer.from(c)));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
}

describe('a link to an M4B built by the app (#7080)', () => {
  it('streams the file the export route built, and answers a Range request', async () => {
    const artifact = await buildExport();
    const bytes = readFileSync(artifact);

    const res = await openLink();
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/audio\/mp4/);
    expect((res.body as Buffer).equals(bytes)).toBe(true);

    const part = await openLink('bytes=4-11');
    expect(part.status).toBe(206);
    expect((part.body as Buffer).equals(bytes.subarray(4, 12))).toBe(true);
  }, 60_000);

  it('does not count a newer MP3 export', async () => {
    const m4b = await buildExport();
    await buildExport('mp3-zip');
    expect(readdirSync(manifestsDir)).toHaveLength(2);
    const res = await openLink();
    expect(res.status).toBe(200);
    expect((res.body as Buffer).equals(readFileSync(m4b))).toBe(true);
  }, 60_000);

  it('still serves it after the book is renamed', async () => {
    const bytes = readFileSync(await buildExport());
    const rename = (title: string) =>
      request(app).put(`/api/books/${bookId}/state`).send({ slice: 'state', patch: { title } });
    expect((await rename('Renamed Bonus')).status).toBe(200);
    try {
      expect(existsSync(bookDir)).toBe(false);
      const res = await openLink();
      expect(res.status).toBe(200);
      expect((res.body as Buffer).equals(bytes)).toBe(true);
    } finally {
      expect((await rename(TITLE)).status).toBe(200);
    }
  }, 60_000);

  /* A cancel during the final rename leaves the new file in place and the old
     record done; the export list and the download serve the new file. */
  it('streams the whole new file under an older record, then 409 once deleted', async () => {
    const artifact = await buildExport();
    const bytes = Buffer.concat([readFileSync(artifact), Buffer.from('a longer, newer export')]);
    writeFileSync(artifact, bytes);

    const res = await openLink();
    expect(res.status).toBe(200);
    expect(res.headers['content-length']).toBe(String(bytes.length));
    expect((res.body as Buffer).equals(bytes)).toBe(true);

    rmSync(artifact);
    expect((await openLink()).status).toBe(409);
  }, 60_000);
});

describe('which export record a link follows (#7080)', () => {
  const older = Buffer.from('older bytes');
  const newer = Buffer.from('the newer bytes');
  const seedTwo = (): void => {
    /* The newer one is named to be listed first and last, so the order of the
       directory cannot pick it. */
    for (const [exportId, filename, completedAt, bytes] of [
      ['exp_a', 'a.m4b', '2020-01-01T00:00:00.000Z', older],
      ['exp_b', 'b.m4b', '2024-01-01T00:00:00.000Z', newer],
      ['exp_c', 'c.m4b', '2022-01-01T00:00:00.000Z', older],
    ] as const) {
      seedM4bExport({ exportId, filename, completedAt, bytes });
    }
  };

  it('takes the newest finished one, and the next when its file is gone', async () => {
    seedTwo();
    expect(((await openLink()).body as Buffer).equals(newer)).toBe(true);
    rmSync(join(exportsDir, 'b.m4b'));
    expect(((await openLink()).body as Buffer).equals(older)).toBe(true);
  });

  it('skips a broken record file', async () => {
    seedM4bExport();
    writeFileSync(join(manifestsDir, 'exp_broken.json'), '{ not json');
    writeFileSync(join(manifestsDir, 'exp_null.json'), 'null');
    expect((await openLink()).status).toBe(200);
  });

  /* Records with no `completedAt` are ordered by when they were created. */
  it('orders records without a completion time by their creation time', async () => {
    for (const [exportId, filename, createdAt, bytes] of [
      ['exp_a', 'a.m4b', '2020-01-01T00:00:00.000Z', older],
      ['exp_b', 'b.m4b', '2024-01-01T00:00:00.000Z', newer],
      ['exp_c', 'c.m4b', '2022-01-01T00:00:00.000Z', older],
    ] as const) {
      seedM4bExport({ exportId, filename, bytes });
      rewriteRecord(exportId, { createdAt, completedAt: null });
    }
    expect(((await openLink()).body as Buffer).equals(newer)).toBe(true);
  });

  it('does not serve a record that names another book', async () => {
    seedM4bExport({ exportId: 'exp_other' });
    rewriteRecord('exp_other', { bookId: 'another__book__id' });
    expect((await openLink()).status).toBe(409);
  });

  describe('when a record file cannot be read', () => {
    afterEach(() => {
      held.times = 0;
    });

    it('answers "try again" without the path, not "no M4B"', async () => {
      seedM4bExport({ exportId: 'exp_held' });
      Object.assign(held, { name: 'exp_held.json', times: Infinity });
      const res = await request(app).get(
        `/share/${(await request(app).post(`/api/books/${bookId}/share`)).body.slug}`,
      );
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: 'Files could not be read or written right now. Try again.' });
    });

    it('looks once more, and streams when the file is free again', async () => {
      seedM4bExport({ exportId: 'exp_held' });
      Object.assign(held, { name: 'exp_held.json', times: 1 });
      expect((await openLink()).status).toBe(200);
    });

    it('streams a usable record beside the held one', async () => {
      seedM4bExport({ exportId: 'exp_free' });
      seedM4bExport({ exportId: 'exp_held', filename: 'held.m4b' });
      Object.assign(held, { name: 'exp_held.json', times: Infinity });
      expect((await openLink()).status).toBe(200);
    });

    it('still answers 409 when the only record is broken JSON', async () => {
      mkdirSync(manifestsDir, { recursive: true });
      writeFileSync(join(manifestsDir, 'exp_broken.json'), '{ not json');
      expect((await openLink()).status).toBe(409);
    });
  });

  it.each([{ status: 'in_progress' as const }, { status: 'failed' as const }])(
    'answers 409 for a record that is $status',
    async ({ status }) => {
      seedM4bExport({ status });
      expect((await openLink()).status).toBe(409);
    },
  );

  it.each(['../manuscript.txt', '..\\manuscript.txt', '..', '.', ''])(
    'does not leave the exports folder for the file name "%s"',
    async (filename) => {
      seedM4bExport({ exportId: 'exp_bad' });
      rewriteRecord('exp_bad', { filename });
      expect((await openLink()).status).toBe(409);
    },
  );

  it('ignores the old .audiobook/exports layout, as the export list does', async () => {
    const dir = join(bookDir, '.audiobook', 'exports', 'exp_old');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'old.m4b'), FAKE_M4B_BYTES);
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({ id: 'exp_old', bookId, format: 'm4b', status: 'done', filename: 'old.m4b' }),
    );
    try {
      expect((await openLink()).status).toBe(409);
    } finally {
      rmSync(join(bookDir, '.audiobook', 'exports'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('POST /api/books/:bookId/share', () => {
  it('mints a 12-char Crockford base32 slug for a known book', async () => {
    const res = await request(app).post(`/api/books/${bookId}/share`).send({});
    expect(res.status).toBe(201);
    expect(typeof res.body.slug).toBe('string');
    expect(res.body.slug).toMatch(/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{12}$/);
    expect(res.body.url).toMatch(new RegExp(`/share/${res.body.slug}$`));
  });

  it('persists the slug → bookId mapping to <workspace>/.audiobook/share-links.json', async () => {
    const res = await request(app).post(`/api/books/${bookId}/share`).send({});
    expect(res.status).toBe(201);
    expect(existsSync(shareLinksPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(shareLinksPath, 'utf8')) as {
      links: Record<string, { bookId: string }>;
    };
    expect(parsed.links[res.body.slug]).toBeDefined();
    expect(parsed.links[res.body.slug].bookId).toBe(bookId);
  });

  it('returns the SAME slug on a re-POST for the same book (idempotent)', async () => {
    const first = await request(app).post(`/api/books/${bookId}/share`).send({});
    const second = await request(app).post(`/api/books/${bookId}/share`).send({});
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.slug).toBe(first.body.slug);
  });

  it('404s on an unknown bookId', async () => {
    const res = await request(app).post(`/api/books/unknown__bookid__here/share`).send({});
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('book_not_found');
  });
});

describe('GET /share/:slug', () => {
  it('streams the M4B bytes with Content-Type: audio/mp4', async () => {
    seedM4bExport();
    const mint = await request(app).post(`/api/books/${bookId}/share`).send({});
    const slug = mint.body.slug as string;

    const res = await request(app).get(`/share/${slug}`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/audio\/mp4/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename=/);
    expect((res.body as Buffer).equals(FAKE_M4B_BYTES)).toBe(true);
  });

  it('404s on an unknown slug', async () => {
    /* Use a string that matches the strict slug regex but isn't in
       the table, plus a string that fails the regex, to cover both
       gates. */
    const r1 = await request(app).get(`/share/ABCDEFGHJKMN`);
    expect(r1.status).toBe(404);
    expect(r1.body.error).toBe('slug_not_found');
    const r2 = await request(app).get(`/share/not-a-valid-slug`);
    expect(r2.status).toBe(404);
  });

  it('409s when no M4B export is ready yet', async () => {
    /* Slug minted but no M4B on disk — the share-link UI should
       render a "Build an M4B first" hint rather than mistake a 404
       for a broken slug. */
    const mint = await request(app).post(`/api/books/${bookId}/share`).send({});
    const res = await request(app).get(`/share/${mint.body.slug}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('no_m4b_ready');
  });

  it('ignores non-m4b exports and failed-status manifests when resolving', async () => {
    seedM4bExport({ exportId: 'exp_zip', format: 'mp3-zip', filename: 'zipped.zip' });
    seedM4bExport({ exportId: 'exp_failed', status: 'failed', filename: 'failed.m4b' });
    const mint = await request(app).post(`/api/books/${bookId}/share`).send({});
    const res = await request(app).get(`/share/${mint.body.slug}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('no_m4b_ready');
  });
});

describe('GET /share/:slug sendFile callback (#5669)', () => {
  it('logs a real send failure at error level but not a client abort', async () => {
    seedM4bExport();
    const mint = await request(app).post(`/api/books/${bookId}/share`).send({});
    const url = `/share/${mint.body.slug}`;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sf = vi.spyOn(express.response, 'sendFile');
    try {
      sf.mockImplementation(function (this: express.Response, _p: unknown, _o: unknown, cb?: (e?: Error) => void) {
        cb?.(Object.assign(new Error('Request aborted'), { code: 'ECONNABORTED' }));
        if (!this.writableEnded) this.end();
      } as never);
      await request(app).get(url);
      expect(errSpy).not.toHaveBeenCalled();

      sf.mockImplementation(function (this: express.Response, _p: unknown, _o: unknown, cb?: (e?: Error) => void) {
        cb?.(new Error('disk exploded'));
      } as never);
      const res = await request(app).get(url);
      expect(res.status).toBe(500);
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(String(errSpy.mock.calls[0][0])).toContain('[share] sendFile failed for');
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('GET /share/:slug when the M4B cannot be opened (#6918)', () => {
  it('answers a complete 500 without the path', async () => {
    seedM4bExport();
    const { slug } = (await request(app).post(`/api/books/${bookId}/share`)).body;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sendFile = express.response.sendFile;
    vi.spyOn(express.response, 'sendFile').mockImplementation(function (
      this: express.Response,
      p: string,
      o: object,
      cb: (e?: Error) => void,
    ) {
      failOpen(p);
      return sendFile.call(this, p, o, cb);
    } as never);
    try {
      const res = await request(app).get(`/share/${slug}`);
      expect(res.status).toBe(500);
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.headers['content-disposition']).toBeUndefined();
      expect(res.body).toEqual({ error: 'Files could not be read or written right now. Try again.' });
    } finally {
      vi.restoreAllMocks();
    }
  });

  /* The slug of a share whose M4B `fault` breaks as it is sent. */
  async function shareUrl(fault?: (artifact: string) => void): Promise<string> {
    seedM4bExport();
    const { slug } = (await request(app).post(`/api/books/${bookId}/share`)).body;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sendFile = express.response.sendFile;
    vi.spyOn(express.response, 'sendFile').mockImplementation(function (
      this: express.Response,
      p: string,
      o: object,
      cb: (e?: Error) => void,
    ) {
      fault?.(p);
      return sendFile.call(this, p, o, cb);
    } as never);
    return `/share/${slug}`;
  }
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a deleted file answers 404 "not found"', async () => {
    const res = await request(app).get(await shareUrl((p) => failOpen(p, 'ENOENT')));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'export_artifact_missing' });
  });

  it('a Range past the end answers 416 with the file size', async () => {
    const res = await request(app).get(await shareUrl()).set('Range', 'bytes=99999999-');
    expect(res.status).toBe(416);
    expect(res.headers['content-range']).toMatch(/^bytes \*\/\d+$/);
  });

  it('a read that fails part-way closes the connection', async () => {
    const url = await shareUrl((p) => failRead(p));
    await expect(request(app).get(url).timeout(5000)).rejects.toThrow(/aborted/);
  });
});

describe('the download name of a shared book (#7075)', () => {
  const statePath = (): string => join(bookDir, '.audiobook', 'state.json');
  let stateBefore: string;
  beforeAll(() => {
    stateBefore = readFileSync(statePath(), 'utf8');
  });
  afterEach(() => writeFileSync(statePath(), stateBefore));

  async function header(title: string): Promise<string> {
    writeFileSync(statePath(), JSON.stringify({ ...JSON.parse(stateBefore), title }));
    seedM4bExport();
    const mint = await request(app).post(`/api/books/${bookId}/share`).send({});
    const res = await request(app).get(`/share/${mint.body.slug as string}`);
    expect(res.status).toBe(200);
    return res.headers['content-disposition'] as string;
  }

  it('sends a Russian title in filename*, with an ASCII stand-in', async () => {
    expect(await header('Ночной дозор')).toBe(
      `attachment; filename="______ _____.m4b"; filename*=UTF-8''${encodeURIComponent('Ночной дозор.m4b')}`,
    );
  });

  it('keeps quotes, a backslash, a line break and an emoji out of filename', async () => {
    const title = 'Say "Yes"; a\\b\r\nline 🎉 it\'s (new)*!';
    const value = await header(title);
    const [, plain, encoded] = /^attachment; filename="([^"]*)"; filename\*=UTF-8''(\S+)$/.exec(
      value,
    )!;
    expect(plain).toBe("Say _Yes_; a_b__line _ it's (new)*!.m4b");
    /* RFC 5987: ' ( ) * may not stand unencoded. */
    expect(encoded).not.toMatch(/['()*";\\]/);
    expect(decodeURIComponent(encoded)).toBe(`${title}.m4b`);
  });

  it('answers for a title with half of a surrogate pair', async () => {
    expect(await header('a\ud800b')).toBe(
      `attachment; filename="a_b.m4b"; filename*=UTF-8''a%EF%BF%BDb.m4b`,
    );
  });

  it.each(['Dune', 'Streaming Bonus'])('sends the plain title %s as it is', async (title) => {
    expect(await header(title)).toBe(`attachment; filename="${title}.m4b"`);
  });

  /* ſ and the Kelvin sign fold to ASCII letters under a case-insensitive match. */
  it('replaces letters that only look ASCII to a case-folding match', async () => {
    expect(await header('\u017f \u212a')).toBe(
      `attachment; filename="_ _.m4b"; filename*=UTF-8''%C5%BF%20%E2%84%AA.m4b`,
    );
  });

  /* A client may decode %XX in `filename`. */
  it('does not leave a percent escape in filename', async () => {
    expect(await header('50%20 off')).toBe(
      `attachment; filename="50_20 off.m4b"; filename*=UTF-8''50%2520%20off.m4b`,
    );
  });
});
