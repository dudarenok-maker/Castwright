/* #7018 — the snapshot list marks a snapshot whose manuscriptId differs from the
   book's current one. A deleted and re-imported book keeps its bookId, so the
   imports share one snapshot folder. Driven through the real routes. */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

let workspaceRoot: string;
let app: Express;
let paths: typeof import('../workspace/paths.js');
let backup: typeof import('../workspace/auto-backup.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'earlier-import-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  process.env.USER_SETTINGS_FILE = join(workspaceRoot, 'user-settings.json');
  paths = await import('../workspace/paths.js');
  backup = await import('../workspace/auto-backup.js');
  const { importRouter } = await import('./import.js');
  const { manuscriptsRouter } = await import('./manuscripts.js');
  const { bookStateRouter } = await import('./book-state.js');
  const { backupRouter } = await import('./backup.js');
  const { portableExportRouter, portableImportRouter } = await import('./exports-portable.js');
  app = express();
  app.use(express.json());
  app.use('/api', importRouter);
  app.use('/api/manuscripts', manuscriptsRouter);
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', backupRouter);
  app.use('/api/books', portableExportRouter);
  app.use('/api/import', portableImportRouter);
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

/* One book per test, told apart by its title. */
function testBook(title: string) {
  const meta = { author: 'Id Author', series: 'Id Series', title, seriesPosition: 1 };
  const dir = () => paths.bookDirByDisplay(meta.author, meta.series, meta.title);
  let bookId = '';
  const readState = () =>
    JSON.parse(readFileSync(paths.stateJsonPath(dir()), 'utf8')) as Record<string, unknown>;
  return {
    dir,
    readState,
    id: () => bookId,
    currentId: () => readState().manuscriptId as string,
    async import(): Promise<void> {
      const staged = await request(app)
        .post('/api/import')
        .send({ text: `# Chapter One\n\n${title}.\nTwo.\n` });
      expect(staged.status).toBe(200);
      const res = await request(app)
        .post('/api/books')
        .send({ tempId: staged.body.tempId, ...meta, language: 'en' });
      expect(res.status).toBeLessThan(300);
      bookId = res.body.bookId as string;
    },
    async delete(): Promise<void> {
      expect((await request(app).delete(`/api/books/${bookId}`)).status).toBeLessThan(300);
    },
    async snapshot(hour: number): Promise<string> {
      const file = await backup.backupBook(
        { bookId, bookDir: dir() },
        { keep: 14, now: new Date(2026, 0, 1, hour, 0, 0) },
      );
      return file!;
    },
    /* file → whether the list marks it */
    async marks(): Promise<Record<string, boolean>> {
      const res = await request(app).get(`/api/books/${bookId}/backups`);
      expect(res.status).toBe(200);
      const list = res.body.backups as { file: string; otherImport?: boolean }[];
      return Object.fromEntries(list.map((s) => [s.file, s.otherImport === true]));
    },
    async restore(backupFile: string): Promise<void> {
      const res = await request(app)
        .post(`/api/books/${bookId}/backups/restore`)
        .send({ backupFile });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
    },
  };
}

describe('GET /:bookId/backups — snapshots of a different import (#7018)', () => {
  it('delete and import again: the old snapshot is marked, the new one not', async () => {
    const book = testBook('Twice Imported');
    await book.import();
    const old = await book.snapshot(9);
    expect(await book.marks()).toEqual({ [old]: false });
    await book.delete();
    await book.import();
    const fresh = await book.snapshot(10);
    expect(await book.marks()).toEqual({ [old]: true, [fresh]: false });
  });

  it('restore works for a marked and an ordinary one; after a marked one the newer import is marked', async () => {
    const book = testBook('Restored Back');
    await book.import();
    const first = book.currentId();
    const old = await book.snapshot(9);
    await book.delete();
    await book.import();
    const second = book.currentId();
    const fresh = await book.snapshot(10);

    await book.restore(fresh);
    expect(book.currentId()).toBe(second);
    await book.restore(old);
    expect(book.currentId()).toBe(first);
    expect(await book.marks()).toEqual({ [old]: false, [fresh]: true });
  });

  it('a full backup over a book: the snapshot of the replaced import is marked', async () => {
    const book = testBook('Backup Over');
    await book.import();
    const old = await book.snapshot(9);
    const zip = await request(app)
      .get(`/api/books/${book.id()}/export/portable`)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
    expect(zip.status).toBe(200);
    const zipPath = join(workspaceRoot, 'first-import.zip');
    writeFileSync(zipPath, zip.body as Buffer);
    await book.delete();
    await book.import();
    const fresh = await book.snapshot(10);

    const over = await request(app)
      .post('/api/import/portable?onConflict=overwrite')
      .attach('file', zipPath);
    expect(over.status).toBeLessThan(300);
    expect(over.body.conflict).toBeUndefined();
    expect(await book.marks()).toEqual({ [old]: false, [fresh]: true });
  });

  it('re-parse and Replace manuscript give no mark', async () => {
    const book = testBook('Reparsed');
    await book.import();
    const before = await book.snapshot(9);
    expect((await request(app).post(`/api/books/${book.id()}/reparse`)).status).toBe(200);
    expect(await book.marks()).toEqual({ [before]: false });
    const replaced = await request(app)
      .post(`/api/books/${book.id()}/replace-manuscript`)
      .attach('file', Buffer.from('# Another\n\nText.\n'), 'another.md');
    expect(replaced.status).toBe(200);
    expect(await book.marks()).toEqual({ [before]: false });
  });

  it('claims nothing for a snapshot it cannot read or one without an id', async () => {
    const book = testBook('Unreadable Snapshots');
    await book.import();
    const dir = paths.bookBackupsDir(book.id());
    mkdirSync(dir, { recursive: true });
    const texts = ['{ not json', 'null', '{}', '{"manuscriptId":""}', '{"manuscriptId":7}'];
    texts.forEach((text, i) => writeFileSync(join(dir, `20260101-00000${i}.json`), text));
    writeFileSync(join(dir, '20260101-000009.json'), '{"manuscriptId":"mns_other"}');
    /* The oldest, so the list reads it last: every file is read, not the first few. */
    writeFileSync(join(dir, '20251231-000000.json'), '{"manuscriptId":"mns_other"}');

    expect(Object.entries(await book.marks()).filter(([, marked]) => marked)).toEqual([
      ['20260101-000009.json', true],
      ['20251231-000000.json', true],
    ]);
    expect(Object.keys(await book.marks())).toHaveLength(texts.length + 2);
  });

  it('claims nothing when the book itself has no id', async () => {
    const book = testBook('Book Without Id');
    await book.import();
    const own = await book.snapshot(9);
    const { manuscriptId: _dropped, ...state } = book.readState();
    writeFileSync(paths.stateJsonPath(book.dir()), JSON.stringify(state));

    expect(await book.marks()).toEqual({ [own]: false });
  });
});
