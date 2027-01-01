/* #7007 step 1 -- a bundle export and import keep `state.json`'s `voicesWaiting` note true to
   the cast files the book has afterwards: there with waiting voices and no cast, else not. */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { ZipFile } from 'yazl';
import type { BookStateJson } from '../workspace/scan.js';

/* Lets one test fail the rename that places the bundle's cast.json. */
const renameFault = vi.hoisted(() => ({ cast: false }));
vi.mock('../workspace/atomic-rename.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/atomic-rename.js')>();
  return {
    ...actual,
    renameWithRetry: (src: string, dest: string): Promise<void> =>
      renameFault.cast && /[\\/]cast\.json$/.test(dest)
        ? Promise.reject(Object.assign(new Error('held open'), { code: 'EACCES' }))
        : actual.renameWithRetry(src, dest),
  };
});

/* paths.ts reads WORKSPACE_DIR when it loads, so it is set before the imports. */
const workspace = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'portable-voices-waiting-'));
  const previous = {
    WORKSPACE_DIR: process.env.WORKSPACE_DIR,
    USER_SETTINGS_FILE: process.env.USER_SETTINGS_FILE,
  };
  process.env.WORKSPACE_DIR = root;
  process.env.USER_SETTINGS_FILE = join(root, 'user-settings.json');
  return { root, previous };
});

import { BOOKS_ROOT, dotAudiobook, stateJsonPath } from '../workspace/paths.js';
import { buildPortableBundle } from '../export/build-portable-book.js';
import { importPortableBundle as importFromSource } from './scan-import-folder.js';
import { inCurrentForm } from '../test-utils/portable-import-forms.js';

const importPortableBundle = inCurrentForm(importFromSource);

afterAll(() => {
  rmSync(workspace.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  for (const [name, value] of Object.entries(workspace.previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const AUTHOR = 'Waiting Bundle Author';
const CAST = 'cast.json';
const WAITING = 'cast-reuse-carryover.json';
const ROWS = '{"characters":[{"id":"ann","name":"Ann"}]}';

function stateOf(title: string, over: Partial<BookStateJson> = {}): BookStateJson {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return {
    bookId: `waiting-bundle__standalones__${slug}`,
    manuscriptId: `mns_wb_${slug}`,
    title,
    author: AUTHOR,
    series: 'Standalones',
    seriesPosition: null,
    isStandalone: true,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: false,
    chapters: [{ id: 1, title: 'Chapter 1', slug: '01-chapter-1' }],
    coverGradient: ['#abc', '#def'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    ...over,
  };
}

function bundleOf(state: BookStateJson, extra: Record<string, string>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const zip = new ZipFile();
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (c: Buffer) => chunks.push(c));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
    zip.addBuffer(Buffer.from(JSON.stringify({ schemaVersion: 1, book: {} })), 'MANIFEST.json');
    zip.addBuffer(Buffer.from(JSON.stringify(state)), 'state.json');
    zip.addBuffer(Buffer.from('# Chapter 1\nbody\n'), state.manuscriptFile);
    for (const [name, text] of Object.entries(extra)) zip.addBuffer(Buffer.from(text), name);
    zip.end();
  });
}

const dirOf = (title: string): string => join(BOOKS_ROOT, AUTHOR, 'Standalones', title);
const noteOf = (title: string): unknown =>
  (JSON.parse(readFileSync(stateJsonPath(dirOf(title)), 'utf8')) as Record<string, unknown>)
    .voicesWaiting;
const load = async (
  title: string,
  files: Record<string, string>,
  over: Partial<BookStateJson> = {},
  onConflict: 'fail' | 'overwrite' = 'fail',
): Promise<void> => {
  await importPortableBundle(await bundleOf(stateOf(title, over), files), { onConflict });
};
/** A book on disk holding `files`, with or without the note. */
const target = async (title: string, files: Record<string, string>, noted: boolean): Promise<void> => {
  await load(title, {});
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dotAudiobook(dirOf(title)), name), text);
  }
  if (noted) {
    const path = stateJsonPath(dirOf(title));
    const state = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...state, voicesWaiting: true }));
  }
};

describe('#7007 - the note through a bundle export and import', () => {
  it('an export carries the note and the waiting file, and the import keeps both', async () => {
    await target('Exported', { [WAITING]: ROWS }, true);
    const state = JSON.parse(readFileSync(stateJsonPath(dirOf('Exported')), 'utf8')) as BookStateJson;
    const { buffer } = await buildPortableBundle(dirOf('Exported'), { ...state, title: 'Reimported' });
    await importPortableBundle(buffer, { onConflict: 'rename' });
    expect(noteOf('Reimported')).toBe(true);
    expect(existsSync(join(dotAudiobook(dirOf('Reimported')), WAITING))).toBe(true);
  });

  it.each([
    ['adds the note to waiting voices that came without one', 'No Note', { [WAITING]: ROWS }, {}, true],
    ['notes voices waiting beside an empty cast', 'Empty Cast', { [CAST]: '{"characters":[]}', [WAITING]: ROWS }, {}, true],
    ['notes a damaged waiting file', 'Damaged', { [WAITING]: '{ broken' }, {}, true],
    ['drops a note that came without the waiting file', 'No File', {}, { voicesWaiting: true }, undefined],
    ['drops a note that came with a cast', 'With Cast', { [CAST]: ROWS, [WAITING]: ROWS }, { voicesWaiting: true }, undefined],
  ] as const)('a new book %s', async (_what, title, files, over, note) => {
    await load(title, files, over);
    expect(noteOf(title)).toBe(note);
  });

  it.each([
    ['keeps the note when the bundle has no cast files', 'Keep Local', { [WAITING]: ROWS }, true, {}, true],
    ['keeps the note of a local waiting file out of sight', 'Keep Hidden', {}, true, {}, true],
    ['adds it when local voices wait and the bundle has no cast files', 'Add Local', { [WAITING]: ROWS }, false, {}, true],
    ['drops it when the bundle brings a cast', 'Gets Cast', { [WAITING]: ROWS }, true, { [CAST]: ROWS }, undefined],
    ['adds it when the bundle brings waiting voices', 'Gets Waiting', { [CAST]: ROWS }, false, { [WAITING]: ROWS }, true],
    ['places a damaged waiting file with it', 'Gets Damaged', {}, false, { [WAITING]: '{ broken' }, true],
    ['leaves a book with its own cast without it', 'Own Cast', { [CAST]: ROWS }, false, { [WAITING]: '{ broken' }, undefined],
  ] as const)('an overwrite %s', async (_what, title, local, noted, bundle, note) => {
    await target(title, local, noted);
    await load(title, bundle, {}, 'overwrite');
    expect(noteOf(title)).toBe(note);
  });

  it("keeps the note of an overwrite that stops before the bundle's cast is in place", async () => {
    await target('Half Done', { [WAITING]: ROWS }, true);
    renameFault.cast = true;
    try {
      await expect(load('Half Done', { [CAST]: ROWS }, {}, 'overwrite')).rejects.toThrow('held open');
    } finally {
      renameFault.cast = false;
    }
    expect(existsSync(join(dotAudiobook(dirOf('Half Done')), CAST))).toBe(false);
    expect(noteOf('Half Done')).toBe(true);
  });

  it("an overwrite never takes the bundle's own note for a book with a cast", async () => {
    await target('Bundle Note', { [CAST]: ROWS }, false);
    await load('Bundle Note', {}, { voicesWaiting: true }, 'overwrite');
    expect(noteOf('Bundle Note')).toBeUndefined();
  });
});
