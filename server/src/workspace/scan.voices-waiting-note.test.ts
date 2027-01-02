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
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

/* #7007 -- the scan's read of state.json serves `.bak.N` for a main file that is gone or does not
   parse. The repair must never write that copy over the book's own file. */
describe('the library scan and a state.json it could only read from a backup (#7007)', () => {
  const state = () => file('Book One', 'state.json');
  const held = () => `${state()}.held`;
  const backUp = (patch: Record<string, unknown> = {}) =>
    writeFileSync(
      `${state()}.bak.1`,
      JSON.stringify({ ...JSON.parse(readFileSync(state(), 'utf8')), ...patch }),
    );
  const chapter = { id: 1, uuid: 'ch-1', title: 'One', slug: '01-one' };
  /* The main file is the newer one: its chapter is excluded, the backup's is not. */
  function excludedSinceTheBackup() {
    oldBook();
    stateOf('Book One', { chapters: [chapter] });
    backUp();
    stateOf('Book One', { chapters: [{ ...chapter, excluded: true }] });
  }

  it.each([
    ['a backup without the note, beside a waiting file', excludedSinceTheBackup],
    [
      'a backup with the note, beside a cast with rows',
      () => {
        writeBook('Book One', 1, [row('wren')]);
        backUp({ voicesWaiting: true });
      },
    ],
  ])('writes nothing while state.json is absent, with %s', async (_what, arrange) => {
    arrange();
    const bytes = readFileSync(state(), 'utf8');
    renameSync(state(), held());
    await library();
    expect(existsSync(state())).toBe(false);
    renameSync(held(), state());
    expect(readFileSync(state(), 'utf8')).toBe(bytes);
  });

  it('writes nothing over a state.json that does not parse', async () => {
    excludedSinceTheBackup();
    writeFileSync(state(), '{ torn');
    await library();
    expect(readFileSync(state(), 'utf8')).toBe('{ torn');
  });

  it('writes nothing when state.json goes between the scan read and the locked read', async () => {
    excludedSinceTheBackup();
    const bytes = readFileSync(state(), 'utf8');
    await scanBehind(() => renameSync(state(), held()));
    expect(existsSync(state())).toBe(false);
    renameSync(held(), state());
    expect(readFileSync(state(), 'utf8')).toBe(bytes);
  });

  it('leaves the note to the next scan when its own read came from a backup', async () => {
    oldBook();
    backUp();
    renameSync(state(), held());
    const { withBookLock } = await import('./book-lock.js');
    let release!: () => void;
    const lock = withBookLock(bookId('Book One'), () => new Promise<void>((r) => (release = r)));
    const scanning = scan();
    /* Ends at once: a scan that read a backup does not queue for the lock. */
    await Promise.race([scanning, new Promise((r) => setTimeout(r, 5000))]);
    renameSync(held(), state());
    release();
    await lock;
    await scanning;
    expect(noted('Book One')).toBeUndefined();
    await scan();
    expect(noted('Book One')).toBe(true);
  });
});
