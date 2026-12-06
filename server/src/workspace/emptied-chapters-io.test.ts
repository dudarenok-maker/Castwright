/* readEmptiedChapterIds (#5319): the emptied-chapter mark read from the book's
 * manuscript-edits.json. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEmptiedChapterIds } from './emptied-chapters-io.js';
import { manuscriptEditsJsonPath } from './paths.js';

let bookDir: string;

beforeEach(async () => {
  bookDir = await mkdtemp(join(tmpdir(), 'emptied-chapters-io-'));
  await mkdir(join(bookDir, '.audiobook'), { recursive: true });
});

afterEach(async () => {
  await rm(bookDir, { recursive: true, force: true });
});

const writeEdits = (value: unknown) =>
  writeFile(manuscriptEditsJsonPath(bookDir), JSON.stringify(value));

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
