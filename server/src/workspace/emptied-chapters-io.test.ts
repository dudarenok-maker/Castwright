/* readEmptiedChapterIds (#5319): the emptied-chapter mark read from the book's
 * manuscript-edits.json. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { honouredEmptiedChapterIds, readEmptiedChapterIds } from './emptied-chapters-io.js';
import { manuscriptEditsJsonPath } from './paths.js';

let bookDir: string;

beforeEach(async () => {
  bookDir = await mkdtemp(join(tmpdir(), 'emptied-chapters-io-'));
  await mkdir(join(bookDir, '.audiobook'), { recursive: true });
});

afterEach(async () => {
  await rm(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const writeEdits = (value: unknown) =>
  writeFile(manuscriptEditsJsonPath(bookDir), JSON.stringify(value));

describe('honouredEmptiedChapterIds', () => {
  const cache = (confirmReached?: boolean) => ({ chapters: {}, confirmReached }) as never;

  it('answers the mark once the book has reached Confirm', async () => {
    await writeEdits({ emptiedChapterIds: [3] });
    expect([...(await honouredEmptiedChapterIds({ castConfirmed: true }, cache(), bookDir))]).toEqual([3]);
    expect([...(await honouredEmptiedChapterIds({}, cache(true), bookDir))]).toEqual([3]);
  });

  it('answers nothing before Confirm', async () => {
    await writeEdits({ emptiedChapterIds: [3] });
    expect((await honouredEmptiedChapterIds({ castConfirmed: false }, cache(), bookDir)).size).toBe(0);
  });

  it('answers nothing while the saved edits predate the chapter list: the mark names other chapters', async () => {
    await writeEdits({ emptiedChapterIds: [3] });
    const state = { castConfirmed: true, sentencesPredateChapters: true };
    expect((await honouredEmptiedChapterIds(state, cache(), bookDir)).size).toBe(0);
    expect((await honouredEmptiedChapterIds({ sentencesPredateChapters: true }, cache(true), bookDir)).size).toBe(0);
  });

  it('answers nothing, after telling onError, for a malformed mark', async () => {
    await writeEdits({ emptiedChapterIds: 'three' });
    const errors: unknown[] = [];
    const ids = await honouredEmptiedChapterIds({ castConfirmed: true }, cache(), bookDir, (e) => errors.push(e));
    expect(ids.size).toBe(0);
    expect(errors).toHaveLength(1);
  });
});

describe('readEmptiedChapterIds', () => {
  it('answers undefined when the edits file does not exist', async () => {
    expect(await readEmptiedChapterIds(bookDir)).toBeUndefined();
  });

  it('answers the ids the edits file marks as emptied', async () => {
    await writeEdits({ sentences: [], emptiedChapterIds: [3] });
    expect(await readEmptiedChapterIds(bookDir)).toEqual([3]);
  });

  it('rejects a malformed field', async () => {
    await writeEdits({ emptiedChapterIds: 'three' });
    await expect(readEmptiedChapterIds(bookDir)).rejects.toThrow('malformed emptiedChapterIds');
  });
});
