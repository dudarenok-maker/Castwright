/* #7027 -- three ways a confirmed book is left with no cast.json and a waiting file that holds its
   voices: a delete reads that file, as the book has no analysis cache. And the old backup the issue
   is about. All through the real routes. */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AdmZip from 'adm-zip';
import express, { type Express } from 'express';
import request from 'supertest';

const fault = vi.hoisted(() => ({ resetRevisions: false }));
/* A new book's cover is fetched in the background and written to state.json at any later time,
   over what a case has damaged by then. */
vi.mock('../cover/store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cover/store.js')>()),
  backgroundFetchCover: () => Promise.resolve(),
}));
vi.mock('../workspace/revisions-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/revisions-store.js')>();
  return {
    ...actual,
    resetRevisions: (dir: string) =>
      fault.resetRevisions ? Promise.reject(new Error('mock EPERM')) : actual.resetRevisions(dir),
  };
});

let workspaceRoot: string;
let app: Express;
let paths: typeof import('../workspace/paths.js');
let backup: typeof import('../workspace/auto-backup.js');
let voices: typeof import('../workspace/voice-library.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'restored-book-delete-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  process.env.VOICE_SAMPLE_AUDIO_DIR = join(workspaceRoot, 'audio-voices');
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNREFUSED'));
  paths = await import('../workspace/paths.js');
  backup = await import('../workspace/auto-backup.js');
  voices = await import('../workspace/voice-library.js');
  const { importRouter } = await import('./import.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { backupRouter } = await import('./backup.js');
  const { portableExportRouter, portableImportRouter } = await import('./exports-portable.js');
  const { voiceLibraryRouter } = await import('./voice-library.js');
  const { libraryRouter } = await import('./library.js');
  app = express();
  app.use(express.json());
  app.use('/api', importRouter);
  app.use('/api/library', libraryRouter);
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', backupRouter);
  app.use('/api/books', portableExportRouter);
  app.use('/api/import', portableImportRouter);
  app.use('/api/voice-library', voiceLibraryRouter);
});

afterAll(() => {
  vi.restoreAllMocks();
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.USER_SETTINGS_FILE;
  delete process.env.VOICE_SAMPLE_AUDIO_DIR;
});

/* One library for all cases: a book a case leaves refused would refuse the next one's delete. */
afterEach(() => rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

async function addVoice(voiceUuid: string): Promise<void> {
  await voices.writeEntry({
    voiceUuid,
    name: voiceUuid,
    provenance: 'designed',
    tags: [],
    pinned: false,
    engines: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
}

/* An imported book, confirmed, whose one character uses `used-<title>`. */
async function analysedBook(title: string) {
  const staged = await request(app)
    .post('/api/import')
    .send({ text: `# Chapter One\n\n${title}.\nTwo.\n` });
  const made = await request(app)
    .post('/api/books')
    .send({ tempId: staged.body.tempId, author: 'A', series: title, title, seriesPosition: 1, language: 'en' });
  expect(made.status).toBeLessThan(300);
  const bookId = made.body.bookId as string;
  const dir = paths.bookDirByDisplay('A', title, title);
  const used = `used-${title.replaceAll(' ', '-')}`;
  const unused = `un${used}`;
  await addVoice(used);
  await addVoice(unused);
  const state = JSON.parse(readFileSync(paths.stateJsonPath(dir), 'utf8')) as object;
  writeFileSync(paths.stateJsonPath(dir), JSON.stringify({ ...state, castConfirmed: true }));
  const row = { id: 'wren', name: 'Wren', overrideTtsVoices: { qwen: { name: `qwen-${used}`, libraryUuid: used } } };
  writeFileSync(paths.castJsonPath(dir), JSON.stringify({ characters: [row] }));
  return { bookId, dir, title, used, unused };
}
type Book = Awaited<ReturnType<typeof analysedBook>>;

const reparse = (book: Book) => request(app).post(`/api/books/${book.bookId}/reparse`);
const remove = (uuid: string) => request(app).delete(`/api/voice-library/${uuid}`);

/* The full backup of a book; `old`: as 1.18.0 made it, with no cast and no analysed lines. */
async function fullBackup(book: Book, old: boolean): Promise<string> {
  const res = await request(app)
    .get(`/api/books/${book.bookId}/export/portable`)
    .buffer(true)
    .parse((r, done) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => done(null, Buffer.concat(chunks)));
    });
  expect(res.status).toBe(200);
  const zip = new AdmZip(res.body as Buffer);
  if (old) {
    for (const entry of zip.getEntries().map((e) => e.entryName)) {
      if (/(^|\/)(cast[a-z-]*|manuscript-edits)\.json$/.test(entry)) zip.deleteFile(entry);
    }
  }
  const path = join(workspaceRoot, `${book.used}.zip`);
  zip.writeZip(path);
  return path;
}

const WAYS: Record<string, (book: Book) => Promise<void>> = {
  'a snapshot restored after a re-parse': async (book) => {
    const file = await backup.backupBook(
      { bookId: book.bookId, bookDir: book.dir },
      { keep: 14, now: new Date(2026, 0, 1) },
    );
    expect((await reparse(book)).status).toBe(200);
    const res = await request(app).post(`/api/books/${book.bookId}/backups/restore`).send({ backupFile: file });
    expect(res.status).toBe(200);
  },
  'an old backup imported over a re-parsed book': async (book) => {
    const zip = await fullBackup(book, true);
    expect((await reparse(book)).status).toBe(200);
    const res = await request(app).post('/api/import/portable?onConflict=overwrite').attach('file', zip);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  },
  'a re-parse that failed half-way': async (book) => {
    fault.resetRevisions = true;
    try {
      expect((await reparse(book)).status).toBe(500);
    } finally {
      fault.resetRevisions = false;
    }
  },
};

describe('#7027 — a confirmed book left with only its waiting file', () => {
  it.each(Object.keys(WAYS))('after %s the delete answers from that file', async (way) => {
    const book = await analysedBook(way);
    await WAYS[way](book);
    expect(existsSync(paths.castJsonPath(book.dir))).toBe(false);
    expect(existsSync(paths.castReuseCarryoverJsonPath(book.dir))).toBe(true);
    expect(JSON.parse(readFileSync(paths.stateJsonPath(book.dir), 'utf8')).castConfirmed).toBe(true);

    expect((await remove(book.unused)).body).toEqual({ deleted: true });
    const listed = await remove(book.used);
    expect(listed.body.usage.map((u: { characterId: string }) => u.characterId)).toEqual(['wren']);
  });

  it('a folder whose book details are gone: delete that row, then the voice goes', async () => {
    const book = await analysedBook('Lost Details');
    for (const file of [paths.stateJsonPath(book.dir), `${paths.stateJsonPath(book.dir)}.bak.1`]) {
      rmSync(file, { force: true });
    }

    const refused = await remove(book.used);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toContain(`"${book.title}" could not be read just now`);
    expect(refused.body.error).toContain('delete it there');

    /* The row the library shows as "Not set up" has this id, made from the folder names. */
    expect((await request(app).delete(`/api/books/${book.bookId}`)).status).toBe(204);
    expect(existsSync(book.dir)).toBe(false);
    expect((await remove(book.used)).body).toEqual({ deleted: true });
  });

  const row = async (bookId: string) => {
    const res = await request(app).get('/api/library');
    const books = (res.body.authors as Array<{ series: Array<{ books: Array<{ bookId: string; status: string }> }> }>)
      .flatMap((a) => a.series)
      .flatMap((s) => s.books);
    return books.find((b) => b.bookId === bookId);
  };

  it.each([
    ['a torn state.json.bak.1', 'its manuscript', 'Torn Manuscript', '.bak.1', '{"bookId":'],
    ['a state.json holding null', 'its manuscript', 'Null Manuscript', '', 'null'],
    ['a torn state.json.bak.1', 'a full backup', 'Torn Backup', '.bak.1', '{"bookId":'],
    ['a state.json holding null', 'a full backup', 'Null Backup', '', 'null'],
  ])('with %s the way out named for "State unreadable" works: %s', async (_what, way, title, suffix, bytes) => {
    const book = await analysedBook(title);
    const zip = way === 'a full backup' ? await fullBackup(book, false) : '';
    const state = paths.stateJsonPath(book.dir);
    for (const file of [state, `${state}.bak.1`]) rmSync(file, { force: true });
    writeFileSync(`${state}${suffix}`, bytes);

    expect((await row(book.bookId))?.status).toBe('unreadable');
    const refused = await remove(book.used);
    expect(refused.body.error, JSON.stringify(refused.body)).toContain(`The details of "${title}" are damaged`);

    /* What the sentence says: import it, then delete the damaged book. */
    let made: request.Response;
    if (zip) made = await request(app).post('/api/import/portable').attach('file', zip);
    else {
      const staged = await request(app).post('/api/import').send({ text: `# Chapter One\n\n${title}.\nTwo.\n` });
      const create = (name: string) =>
        request(app)
          .post('/api/books')
          .send({ tempId: staged.body.tempId, author: 'A', series: title, title: name, seriesPosition: 1, language: 'en' });
      made = await create(title);
      /* The damaged folder holds the title: the confirm screen takes the suggested one. */
      if (made.body.error === 'slug_collision') made = await create(made.body.suggestedTitle as string);
    }
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
    expect((await request(app).delete(`/api/books/${book.bookId}`)).status).toBe(204);
    expect(existsSync(book.dir)).toBe(false);
    /* What is left no longer refuses: an unused voice goes, and one the backup's cast uses is listed. */
    expect((await remove(book.unused)).body).toEqual({ deleted: true });
    const after = await remove(book.used);
    if (zip) expect(after.body.usage.map((u: { characterId: string }) => u.characterId), JSON.stringify(after.body)).toEqual(['wren']);
    else expect(after.body).toEqual({ deleted: true });
  });

  it('a book imported from a 1.18.0 backup, and opened, does not block a delete', async () => {
    const book = await analysedBook('Old Backup');
    const zip = await fullBackup(book, true);
    expect((await request(app).delete(`/api/books/${book.bookId}`)).status).toBeLessThan(300);
    const res = await request(app).post('/api/import/portable').attach('file', zip);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect((await request(app).get(`/api/books/${res.body.bookId}/state`)).status).toBe(200);
    expect(existsSync(paths.castJsonPath(book.dir))).toBe(false);

    expect((await remove(book.unused)).body).toEqual({ deleted: true });
  });
});
