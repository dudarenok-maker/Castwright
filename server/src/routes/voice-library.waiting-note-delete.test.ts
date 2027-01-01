/* #7007 with #7027 -- deleting a voice from My voices beside a book with the `voicesWaiting` note,
   and beside the books the note says nothing about. All through the real DELETE route.
   Shared mocks and fixtures: __test-helpers__/own-voice-write-paths.ts. */
import {
  app,
  bookDir,
  libraryEntry,
  libSlot,
  noCast,
  row,
  setupOwnVoiceApp,
  stateHook,
  stateOf,
  workspaceRoot,
  writeBook,
} from './__test-helpers__/own-voice-write-paths.js';
import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

setupOwnVoiceApp();

const meta = (file: string) => join(bookDir('Book One'), '.audiobook', file);
const waiting = () => meta('cast-reuse-carryover.json');

const USES = { uses: libSlot, 'does not use': {} };
/** The voice `lib-1` and one book of one character, confirmed and analysed. */
async function book(extra: object = libSlot) {
  await libraryEntry();
  writeBook('Book One', 1, [row('wren', { name: 'Wren', ...extra })]);
}
/* As a re-parse leaves it: no cast.json or lines, the rows in the reuse carryover, the note. */
function reparse(patch: object = {}) {
  renameSync(meta('cast.json'), waiting());
  rmSync(meta('manuscript-edits.json'));
  stateOf('Book One', { castConfirmed: false, voicesWaiting: true, ...patch });
}
const hideWaiting = () => renameSync(waiting(), `${waiting()}.hidden`);

const remove = (query = '') => request(app).delete(`/api/voice-library/lib-1${query}`);
const kept = async () => {
  const { readEntry } = await import('../workspace/voice-library.js');
  return !!(await readEntry('lib-1'));
};

/** Refused with exactly `sentence`, which names no path, and nothing was erased. */
async function refused(sentence: string) {
  const res = await remove();
  expect(res.status, JSON.stringify(res.body)).toBe(409);
  expect(res.body).toEqual({ error: sentence, code: 'scan_blind' });
  expect(JSON.stringify(res.body)).not.toContain(workspaceRoot.split(/[\\/]/).pop());
  expect(await kept()).toBe(true);
}

const HIDDEN =
  'The saved voices of "Book One" could not be read, so this voice was not deleted. Try again in a moment. If you see this again, analyse that book, without the saved voices if it asks.';

describe('a noted book whose waiting file is hidden (#7007)', () => {
  it.each(Object.entries(USES))('refuses, whether the hidden file %s the voice', async (_, extra) => {
    await book(extra);
    reparse();
    hideWaiting();
    await refused(HIDDEN);
  });

  it('refuses for a confirmed one too, as a restored snapshot leaves it', async () => {
    await book();
    reparse({ castConfirmed: true });
    hideWaiting();
    await refused(HIDDEN);
  });

  it('refuses although the note cannot be read again once the walk has read it', async () => {
    await book();
    reparse();
    hideWaiting();
    const held = () => {
      stateHook.book = 'Book One'; // every later read of the note too
      throw Object.assign(new Error('mock EBUSY'), { code: 'EBUSY' });
    };
    Object.assign(stateHook, { book: 'Book One', from: 'waitingVoicesNoted', skip: 0, run: held });
    await refused(HIDDEN);
  });
});

describe('a noted book whose waiting file can be read (#7007)', () => {
  it('lists the character using the voice, and the confirmed delete clears the waiting row', async () => {
    await book();
    reparse();
    const listed = await remove();
    expect(listed.status, JSON.stringify(listed.body)).toBe(409);
    expect(listed.body.usage.map((u: { characterId: string }) => u.characterId)).toEqual(['wren']);

    const done = await remove(`?confirm=1&usageDigest=${listed.body.usageDigest}`);
    expect(done.body).toEqual({ deleted: true });
    expect(JSON.parse(readFileSync(waiting(), 'utf8')).characters[0].overrideTtsVoices).toEqual({});
    expect(existsSync(meta('cast.json'))).toBe(false);
  });

  it('lets a voice it does not use be deleted, and leaves the file as it was', async () => {
    await book({});
    reparse();
    const before = readFileSync(waiting(), 'utf8');
    expect((await remove()).body).toEqual({ deleted: true });
    expect(readFileSync(waiting(), 'utf8')).toBe(before);
  });
});

describe('a noted book whose waiting file is held or damaged (#7007)', () => {
  it('held: try again', async () => {
    await book();
    reparse();
    rmSync(waiting());
    mkdirSync(waiting()); // reads as EISDIR: there, and not readable
    await refused('"Book One" could not be read just now, so this voice was not deleted. Try again in a moment.');
  });

  it('damaged: analyse without the saved voices', async () => {
    await book();
    reparse();
    writeFileSync(waiting(), '{"characters":');
    await refused(
      'The saved voices of "Book One" are damaged, so this voice was not deleted. Analyse that book without the saved voices, or delete it if you have imported a full backup (.zip) of it, then try once more.',
    );
  });
});

describe('books with no note (#7007)', () => {
  it('an analysed book whose cast.json is missing still refuses', async () => {
    await book();
    noCast('Book One');
    await refused(
      'The cast of "Book One" is missing, so this voice was not deleted. Try again in a moment. If it stays missing, re-parse that book, or delete it if you have imported a full backup (.zip) of it.',
    );
  });

  it.each([false, true])('a never-analysed book (confirmed: %s) does not block', async (castConfirmed) => {
    await book({});
    noCast('Book One');
    rmSync(meta('manuscript-edits.json'));
    stateOf('Book One', { castConfirmed });
    expect((await remove()).body).toEqual({ deleted: true });
  });
});
