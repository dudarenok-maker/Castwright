/* #7007 step 1 -- `state.json`'s `voicesWaiting` note: set by a re-parse that leaves voices in
   cast-reuse-carryover.json, kept by every other way the book is written, and put right where a
   backup restore brings a note without the voices or the voices without a note. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

const AUTHOR = 'Waiting Note';
const SERIES = 'Standalones';
const BODY = `# Chapter One\n\nFirst sentence.\n\n# Chapter Two\n\nMore text here.\n`;
const CAST = 'cast.json';
const WAITING = 'cast-reuse-carryover.json';
const VOICED = { characters: [{ id: 'wren', name: 'Wren', voiceId: 'v_wren' }] };

let root: string;
let app: Express;
let makeBookId: (a: string, s: string, t: string) => string;
let seq = 0;
const previous = { ws: process.env.WORKSPACE_DIR };

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'voices-waiting-note-'));
  process.env.WORKSPACE_DIR = root;
  const { bookStateRouter } = await import('./book-state.js');
  const { backupRouter } = await import('./backup.js');
  ({ makeBookId } = await import('../workspace/paths.js'));
  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
  app.use('/api/books', backupRouter);
}, 120_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (previous.ws === undefined) delete process.env.WORKSPACE_DIR;
  else process.env.WORKSPACE_DIR = previous.ws;
});

interface Book {
  id: string;
  dir: string;
}
function book(files: Record<string, unknown> = {}): Book {
  seq += 1;
  const title = `Note Book ${seq}`;
  const id = makeBookId(AUTHOR, SERIES, title);
  const dir = join(root, 'books', AUTHOR, SERIES, title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(join(dir, 'manuscript.md'), BODY);
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: id,
      manuscriptId: `m_note_${seq}_${Date.now()}`,
      title,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      language: 'en',
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      chapters: [
        { id: 1, title: 'Chapter One', slug: '01-chapter-one' },
        { id: 2, title: 'Chapter Two', slug: '02-chapter-two' },
      ],
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }),
  );
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(
      join(dir, '.audiobook', name),
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  }
  return { id, dir };
}
const state = (dir: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(dir, '.audiobook', 'state.json'), 'utf8')) as Record<string, unknown>;
const noteOf = (dir: string): unknown => state(dir).voicesWaiting;
const reparse = async (b: Book): Promise<void> => {
  const res = await request(app).post(`/api/books/${b.id}/reparse`).send({});
  expect(res.status).toBe(200);
};
const reparsed = async (): Promise<Book> => {
  const b = book({ [CAST]: VOICED });
  await reparse(b);
  return b;
};

describe('a re-parse notes that voices wait (#7007)', () => {
  it('notes a re-parse of a book with designed voices', async () => {
    const b = await reparsed();
    expect(noteOf(b.dir)).toBe(true);
    expect(existsSync(join(b.dir, '.audiobook', WAITING))).toBe(true);
  });

  it('notes nothing for a book with no cast and no waiting file', async () => {
    const b = book();
    await reparse(b);
    expect(state(b.dir)).not.toHaveProperty('voicesWaiting');
  });

  it('keeps the note over a second re-parse', async () => {
    const b = await reparsed();
    await reparse(b);
    expect(noteOf(b.dir)).toBe(true);
  });

  it('notes an older waiting file the re-parse left as it was', async () => {
    const b = book({ [WAITING]: VOICED });
    await reparse(b);
    expect(noteOf(b.dir)).toBe(true);
  });

  it('notes a waiting file it cannot read', async () => {
    const b = book({ [WAITING]: '{ broken' });
    await reparse(b);
    expect(noteOf(b.dir)).toBe(true);
  });

  it('notes a replaced manuscript', async () => {
    const b = book({ [CAST]: VOICED });
    const res = await request(app)
      .post(`/api/books/${b.id}/replace-manuscript`)
      .attach('file', Buffer.from(`${BODY}\nAnd more.\n`), 'revised.md');
    expect(res.status).toBe(200);
    expect(noteOf(b.dir)).toBe(true);
  });
});

describe('the note through other writes (#7007)', () => {
  const put = (b: Book, patch: Record<string, unknown>) =>
    request(app).put(`/api/books/${b.id}/state`).send({ slice: 'state', patch });

  it('PUT /state keeps the note on disk, with or without the field', async () => {
    const b = await reparsed();
    for (const patch of [{ notes: 'a' }, { notes: 'b', voicesWaiting: false }, { voicesWaiting: null }]) {
      expect((await put(b, patch)).status).toBe(200);
      expect(noteOf(b.dir)).toBe(true);
    }
  });

  it('PUT /state cannot add the note', async () => {
    const b = book({ [CAST]: VOICED });
    expect((await put(b, { notes: 'a', voicesWaiting: true })).status).toBe(200);
    expect(state(b.dir)).not.toHaveProperty('voicesWaiting');
  });

  it('a rename carries the note', async () => {
    const b = await reparsed();
    const title = `Renamed ${seq}`;
    expect((await put(b, { title })).status).toBe(200);
    expect(noteOf(join(root, 'books', AUTHOR, SERIES, title))).toBe(true);
  });

  it('a chapter change keeps the note', async () => {
    const b = await reparsed();
    const res = await request(app)
      .post(`/api/books/${b.id}/chapters/2/exclude`)
      .send({ excluded: true });
    expect(res.status).toBe(200);
    expect(noteOf(b.dir)).toBe(true);
  });
});

describe('a backup restore puts the note right (#7007)', () => {
  const snapshot = async (b: Book): Promise<string> => {
    const res = await request(app).post(`/api/books/${b.id}/backups/now`).send({});
    expect(res.status).toBe(200);
    return res.body.file as string;
  };
  const restore = async (b: Book, backupFile: string): Promise<void> => {
    const res = await request(app).post(`/api/books/${b.id}/backups/restore`).send({ backupFile });
    expect(res.status).toBe(200);
  };

  it('adds the note a snapshot from before the re-parse does not have', async () => {
    const b = book({ [CAST]: VOICED });
    const before = await snapshot(b);
    await reparse(b);
    await restore(b, before);
    expect(noteOf(b.dir)).toBe(true);
  });

  it("drops a snapshot's note once the book has its cast again", async () => {
    const b = await reparsed();
    const noted = await snapshot(b);
    writeFileSync(join(b.dir, '.audiobook', CAST), JSON.stringify(VOICED));
    await restore(b, noted);
    expect(state(b.dir)).not.toHaveProperty('voicesWaiting');
  });

  it("drops a snapshot's note for a book with no waiting voices", async () => {
    const b = await reparsed();
    const noted = await snapshot(b);
    rmSync(join(b.dir, '.audiobook', WAITING));
    const s = state(b.dir);
    delete s.voicesWaiting;
    writeFileSync(join(b.dir, '.audiobook', 'state.json'), JSON.stringify(s));
    await restore(b, noted);
    expect(state(b.dir)).not.toHaveProperty('voicesWaiting');
  });

  it('keeps the note of a book whose waiting file is out of sight', async () => {
    const b = book({ [CAST]: VOICED });
    const before = await snapshot(b);
    await reparse(b);
    rmSync(join(b.dir, '.audiobook', WAITING));
    await restore(b, before);
    expect(noteOf(b.dir)).toBe(true);
  });
});
