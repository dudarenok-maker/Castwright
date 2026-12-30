/* #6609 -- when must the save after a design write her row only? */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const FILTER = { author: AUTHOR, series: SERIES };

type Row = Record<string, any>;

let root: string;
let designWritesRowOnly: typeof import('./design-write-scope.js').designWritesRowOnly;

const bookDir = (t: string) => join(root, 'books', AUTHOR, SERIES, t);

function writeBook(t: string, characters: Row[], state: Row = {}, history?: Row) {
  mkdirSync(join(bookDir(t), '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir(t), '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: t,
      title: t,
      author: AUTHOR,
      series: SERIES,
      isStandalone: false,
      castConfirmed: true,
      chapters: [],
      ...state,
    }),
  );
  writeFileSync(join(bookDir(t), '.audiobook', 'cast.json'), JSON.stringify({ characters }));
  if (history)
    writeFileSync(join(bookDir(t), '.audiobook', 'cast-id-history.json'), JSON.stringify(history));
}

const on = (uuid: string) => ({ voiceUuid: uuid, overrideTtsVoices: { qwen: { name: `qwen-${uuid}` } } });
const wren = (extra: Row = {}): Row => ({ id: 'wren', name: 'Wren', voiceId: 'bob', ...extra });
const bob = (extra: Row = {}): Row => ({ id: 'bob', name: 'Bob', ...extra });
const linked = (characterId = 'bob') => ({ matchedFrom: { bookId: 'One', characterId } });
/* `null`: no series, as for a standalone book. */
const ask = (row: Row, filter: typeof FILTER | null = FILTER) =>
  designWritesRowOnly(bookDir('Two'), row as never, filter ?? undefined);

async function decide(row: Row, one: Row[], extraTwo: Row[] = []) {
  writeBook('One', one);
  writeBook('Two', [row, ...extraTwo]);
  return ask(row);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'audiobook-design-scope-'));
  process.env.WORKSPACE_DIR = root;
  ({ designWritesRowOnly } = await import('./design-write-scope.js'));
});
beforeEach(() => rmSync(join(root, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('the voice id is somebody else\'s', () => {
  it('yes when a row in another book is another person', async () => {
    expect(await decide(wren(), [bob()])).toBe(true);
  });
  it('yes when that row is in her own book', async () => {
    expect(await decide(wren(), [], [bob()])).toBe(true);
  });
  it('yes in her own book without a series, and in one that is not confirmed', async () => {
    writeBook('Two', [wren(), bob()], { castConfirmed: false });
    expect(await ask(wren(), null)).toBe(true);
    expect(await ask(wren())).toBe(true);
  });
  it('no when the other person is in a book the save does not reach', async () => {
    writeBook('One', [bob()], { castConfirmed: false });
    writeBook('Two', [wren()]);
    expect(await ask(wren())).toBe(false);
    writeBook('One', [bob()]);
    expect(await ask(wren(), null)).toBe(false);
  });
  it('no when every row on the id is the same person', async () => {
    expect(await decide(wren(), [wren()])).toBe(false);
  });
  it('no when the other row only borrowed the id', async () => {
    expect(await decide(wren(), [bob({ id: 'x', voiceId: 'bob', ownVoiceId: 'bob' })])).toBe(false);
  });
  it('no when she shares the voice on purpose', async () => {
    expect(await decide(wren({ sharedVoiceId: 'bob' }), [bob()])).toBe(false);
  });
  it('no when her link id is her own', async () => {
    expect(await decide(wren({ voiceId: undefined }), [bob()])).toBe(false);
  });
});

describe('she is linked and her voice is her own', () => {
  const own = (extra: Row = {}) => wren({ ...on('w'), ...linked(), ...extra });

  it('yes when the row she is linked to plays another file', async () => {
    expect(await decide(own(), [bob(on('b'))])).toBe(true);
  });
  it('no when it plays the same file: the voice came through the link', async () => {
    expect(await decide(own(on('b')), [bob(on('b'))])).toBe(false);
  });
  it('yes when that row cannot be found', async () => {
    expect(await decide(own(linked('gone')), [bob(on('w'))])).toBe(true);
  });
  it('finds that row through the character id history', async () => {
    writeBook('One', [bob(on('w'))], {}, { schema: 1, supersededBy: { 'old-bob': 'bob' } });
    writeBook('Two', [own(linked('old-bob'))]);
    expect(await ask(own(linked('old-bob')))).toBe(false);
  });
  it('no when she has no voice of her own yet', async () => {
    expect(await decide(wren(linked()), [bob(on('b'))])).toBe(false);
  });
  it('no when she shares the voice on purpose', async () => {
    expect(await decide(own({ sharedVoiceId: 'bob' }), [bob(on('b'))])).toBe(false);
  });
});
