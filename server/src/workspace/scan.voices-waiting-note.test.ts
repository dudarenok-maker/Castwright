/* #7007 step 3 -- a book re-parsed before the `voicesWaiting` note has a waiting file and no
   note: the library scan adds it, and takes away one that sits beside a cast.
   Shared mocks and fixtures: routes/__test-helpers__/own-voice-write-paths.ts. */
import {
  KEY,
  QWEN_KEY,
  app,
  bookDir,
  bookId,
  hide,
  post,
  readPt,
  row,
  setupOwnVoiceApp,
  stateOf,
  world,
  writeBook,
} from '../routes/__test-helpers__/own-voice-write-paths.js';
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

setupOwnVoiceApp();

beforeAll(async () => {
  const { libraryRouter } = await import('../routes/library.js');
  app.use('/api/library', libraryRouter);
});

const file = (t: string, name: string) => join(bookDir(t), '.audiobook', name);
const waiting = (t: string) => file(t, 'cast-reuse-carryover.json');
const castFile = (t: string) => file(t, 'cast.json');
const noted = (t: string): unknown =>
  JSON.parse(readFileSync(file(t, 'state.json'), 'utf8')).voicesWaiting;
const rows = JSON.stringify({ characters: [row('wren')] });

const scan = async () => {
  const { scanLibrary } = await import('./scan.js');
  return scanLibrary();
};
const library = async () => {
  const res = await request(app).get('/api/library');
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};

/* As an older version's re-parse left a book: no cast.json, its rows waiting, no note. */
function reparsedEarlier(t = 'Book One') {
  renameSync(castFile(t), waiting(t));
  stateOf(t, { castConfirmed: false });
}
function oldBook(waitingText = rows) {
  writeBook('Book One', 1, []);
  rmSync(castFile('Book One'));
  stateOf('Book One', { castConfirmed: false });
  writeFileSync(waiting('Book One'), waitingText);
}

/** Start a scan that has to queue for the book's lock, run `meanwhile`, then let it write. */
async function scanBehind(meanwhile: () => void) {
  const { withBookLock } = await import('./book-lock.js');
  let release!: () => void;
  const held = withBookLock(bookId('Book One'), () => new Promise<void>((r) => (release = r)));
  const scanning = scan();
  await new Promise((r) => setTimeout(r, 500));
  meanwhile();
  release();
  await held;
  await scanning;
}

describe('the library scan and a book re-parsed by an older version (#7007)', () => {
  it('has the note after one library request, and then a design is refused while the file is hidden', async () => {
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false });
    reparsedEarlier();
    await library();
    expect(noted('Book One')).toBe(true);

    renameSync(waiting('Book One'), `${waiting('Book One')}.hidden`);
    const res = await post('Book Two', 'wren-sparrow/design-voice', {
      modelKey: QWEN_KEY,
      sampleVoiceId: 'wren-sparrow',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toMatch(/"Book One" could not be read/);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('notes a book whose waiting file is damaged', async () => {
    oldBook('{ torn');
    await scan();
    expect(noted('Book One')).toBe(true);
    expect(readFileSync(waiting('Book One'), 'utf8')).toBe('{ torn');
  });

  it('does not note a never-analysed book', async () => {
    oldBook();
    rmSync(waiting('Book One'));
    await scan();
    expect(noted('Book One')).toBeUndefined();
  });

  it('does not note a book whose waiting file has no rows', async () => {
    oldBook(JSON.stringify({ characters: [] }));
    await scan();
    expect(noted('Book One')).toBeUndefined();
  });

  it('does not note a book with an old waiting file beside its cast', async () => {
    writeBook('Book One', 1, [row('wren')]);
    stateOf('Book One', { castConfirmed: false });
    writeFileSync(waiting('Book One'), rows);
    await scan();
    expect(noted('Book One')).toBeUndefined();
  });

  it('does not note a confirmed book, with or without its cast', async () => {
    writeBook('Book One', 1, [row('wren')]);
    writeFileSync(waiting('Book One'), rows);
    await scan();
    expect(noted('Book One')).toBeUndefined();
    rmSync(castFile('Book One'));
    await scan();
    expect(noted('Book One')).toBeUndefined();
  });

  it('takes away a note beside a readable cast with rows', async () => {
    writeBook('Book One', 1, [row('wren')]);
    stateOf('Book One', { voicesWaiting: true });
    await scan();
    expect(noted('Book One')).toBeUndefined();
  });

  it('keeps a note beside a cast with no rows', async () => {
    writeBook('Book One', 1, []);
    stateOf('Book One', { voicesWaiting: true });
    await scan();
    expect(noted('Book One')).toBe(true);
  });

  it('is not run by a read that serves one request', async () => {
    oldBook();
    const { findBookByBookId, scanSeriesBooks } = await import('./scan.js');
    await findBookByBookId(bookId('Book One'));
    await scanSeriesBooks('Della Renwick', 'The Hollow Tide');
    expect(noted('Book One')).toBeUndefined();
  });

  it('ends with the note after two scans at once', async () => {
    oldBook();
    await Promise.all([scan(), scan()]);
    expect(noted('Book One')).toBe(true);
  });

  it('does not note a book whose analysis wrote the cast after the scan looked', async () => {
    oldBook();
    await scanBehind(() => writeFileSync(castFile('Book One'), rows));
    expect(noted('Book One')).toBeUndefined();
  });

  it('keeps the note of a book re-parsed after the scan looked', async () => {
    writeBook('Book One', 1, [row('wren')]);
    stateOf('Book One', { voicesWaiting: true });
    await scanBehind(() => reparsedEarlier());
    expect(noted('Book One')).toBe(true);
  });

  it.each([
    ['for the whole scan', ''],
    ['for the read under its lock only', 'file-lock'],
  ])('goes on when state.json is held %s, and the next scan notes the book', async (_when, from) => {
    oldBook();
    Object.assign(hide, { file: 'state.json', from, looks: 1000, busy: true });
    await expect(scan()).resolves.toBeTruthy();
    const heldLooks = 1000 - hide.looks;
    hide.file = '';
    expect(heldLooks).toBeGreaterThan(0);
    expect(noted('Book One')).toBeUndefined();
    await scan();
    expect(noted('Book One')).toBe(true);
  });
});
