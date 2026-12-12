/* #5695: a book renamed by Library Edit keeps its real bookId X while its folder moves. Deleting it from
   its unreadable row addresses the PATH-derived id Y, so X's repaired-book gate entry (and in-memory export
   rows) must be found from the folder's own export manifests and forgotten too, unless a readable twin
   still carries X. */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const AUTHOR = 'Rename Gate Author';
const SERIES = 'Standalones';
const ORIGINAL = 'Original Title';
const RENAMED = 'Renamed Title';
const EXPORT_ID = 'exp_5695';

let workspaceRoot: string;
let X: string;
let Y: string;
let Z: string;
let app: Express;
let resetJobs: () => void;
let registerRepaired: (id: string, ms: string | null) => Promise<void>;
let isRepaired: (id: string) => boolean;
let gated: () => string[];

const dirOf = (title: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, title);

function writeState(dir: string, bookId: string, title: string, manuscriptId: string): void {
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId,
      title,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#abc', '#def'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
}

function writeManifest(dir: string, bookId: string, name = `${EXPORT_ID}.json`): void {
  mkdirSync(join(dir, '.audiobook', 'export-manifests'), { recursive: true });
  mkdirSync(join(dir, 'exports'), { recursive: true });
  writeFileSync(join(dir, 'exports', 'old.zip'), 'old artifact');
  writeFileSync(
    join(dir, '.audiobook', 'export-manifests', name),
    JSON.stringify({
      id: EXPORT_ID,
      bookId,
      format: 'mp3-zip',
      destination: 'download',
      status: 'done',
      filename: 'old.zip',
      sizeBytes: 1,
      progress: 1,
      downloadUrl: `/api/books/${encodeURIComponent(bookId)}/exports/${EXPORT_ID}/download`,
      syncPath: null,
      errorReason: null,
      createdAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
    }),
  );
}

const breakState = (dir: string) => writeFileSync(join(dir, '.audiobook', 'state.json'), '{ not json');

/** The renamed folder as a rename leaves it: state names X, folder (hence Y) says Renamed Title. */
function scaffoldRenamed(withManifest = true): string {
  const dir = dirOf(RENAMED);
  writeState(dir, X, RENAMED, 'mns_5695_renamed');
  if (withManifest) writeManifest(dir, X);
  return dir;
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-delete-renamed-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const [
    { exportRouter, _resetExportJobs },
    { bookStateRouter },
    { makeBookId },
    gate,
  ] = await Promise.all([
    import('./export.js'),
    import('./book-state.js'),
    import('../workspace/paths.js'),
    import('../workspace/repaired-book-gate.js'),
  ]);
  resetJobs = _resetExportJobs;
  registerRepaired = gate.registerRepairedBook;
  isRepaired = gate.isRepairedBook;
  gated = gate.gatedBookIds;
  X = makeBookId(AUTHOR, SERIES, ORIGINAL);
  Y = makeBookId(AUTHOR, SERIES, RENAMED);
  Z = makeBookId(AUTHOR, SERIES, 'Unrelated Gated Book');

  app = express();
  app.use(express.json());
  app.use('/api/books', exportRouter);
  app.use('/api/books', bookStateRouter);
});

beforeEach(async () => {
  resetJobs();
  for (const id of [X, Y, Z]) await gateForget(id);
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true });
});

async function gateForget(id: string): Promise<void> {
  const { forgetRepairedBook } = await import('../workspace/repaired-book-gate.js');
  await forgetRepairedBook(id);
}

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true });
  delete process.env.WORKSPACE_DIR;
});

describe('deleting a renamed book from its unreadable row (#5695)', () => {
  it("forgets the book's real id, so a book re-created under it is not gated", async () => {
    const dir = scaffoldRenamed();
    await registerRepaired(X, null);
    breakState(dir);

    const del = await request(app).delete(`/api/books/${Y}`);
    expect(del.status).toBe(204);
    expect(existsSync(dir)).toBe(false);
    expect(isRepaired(X)).toBe(false);
    expect(gated()).not.toContain(X);

    writeState(dirOf(ORIGINAL), X, ORIGINAL, 'mns_5695_reborn');
    expect(isRepaired(X)).toBe(false);
  });

  it('keeps the gate when a readable twin still carries that id', async () => {
    const dir = scaffoldRenamed();
    const twin = dirOf(ORIGINAL);
    writeState(twin, X, ORIGINAL, 'mns_5695_twin');
    writeManifest(twin, X, 'exp_twin.json');
    await registerRepaired(X, null);
    breakState(dir);

    const del = await request(app).delete(`/api/books/${Y}`);
    expect(del.status).toBe(204);
    expect(existsSync(dir)).toBe(false);
    expect(isRepaired(X)).toBe(true);
    const exportsRes = await request(app).get(`/api/books/${X}/exports`);
    expect(exportsRes.status).toBe(200);
  });

  it('behaves as before when no source yields an id', async () => {
    const dir = scaffoldRenamed(false);
    await registerRepaired(Y, null);
    await registerRepaired(Z, null);
    breakState(dir);

    const del = await request(app).delete(`/api/books/${Y}`);
    expect(del.status).toBe(204);
    expect(existsSync(dir)).toBe(false);
    expect(isRepaired(Y)).toBe(false);
    expect(isRepaired(Z)).toBe(true);
  });

  it('ignores junk manifests and still forgets the id a good one names', async () => {
    const dir = scaffoldRenamed(false);
    const manifests = join(dir, '.audiobook', 'export-manifests');
    mkdirSync(manifests, { recursive: true });
    writeFileSync(join(manifests, 'junk.json'), 'not json');
    writeFileSync(join(manifests, 'array.json'), JSON.stringify([{ bookId: Z }]));
    writeFileSync(join(manifests, 'nobook.json'), JSON.stringify({ id: 'n' }));
    writeFileSync(join(manifests, 'num.json'), JSON.stringify({ bookId: 7 }));
    writeManifest(dir, X, 'good.json');
    await registerRepaired(X, null);
    await registerRepaired(Z, null);
    breakState(dir);

    const del = await request(app).delete(`/api/books/${Y}`);
    expect(del.status).toBe(204);
    expect(isRepaired(X)).toBe(false);
    expect(isRepaired(Z)).toBe(true);
  });

  it("drops the real id's export rows too", async () => {
    const dir = scaffoldRenamed();
    const before = await request(app).get(`/api/books/${X}/exports`);
    expect(before.body).toMatchObject([{ id: EXPORT_ID, bookId: X }]);
    breakState(dir);

    const del = await request(app).delete(`/api/books/${Y}`);
    expect(del.status).toBe(204);

    writeState(dirOf(ORIGINAL), X, ORIGINAL, 'mns_5695_reborn');
    const after = await request(app).get(`/api/books/${X}/exports`);
    expect(after.status).toBe(200);
    expect(after.body).toEqual([]);
  });
});
