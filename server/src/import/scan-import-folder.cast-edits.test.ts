/* #6396 (plan 316 §3) -- an import restores the cast files and the text
   corrections a portable bundle carries. */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { ZipFile } from 'yazl';
import type { BookStateJson } from '../workspace/scan.js';

/* paths.ts reads WORKSPACE_DIR when it loads, so it is set before the imports. */
const workspace = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'portable-cast-edits-'));
  const previous = process.env.WORKSPACE_DIR;
  process.env.WORKSPACE_DIR = root;
  return { root, previous };
});

import { BOOKS_ROOT, dotAudiobook, stateJsonPath } from '../workspace/paths.js';
import { InvalidBundleError, importPortableBundle as importFromSource } from './scan-import-folder.js';
import { describeForms, inCurrentForm } from '../test-utils/portable-import-forms.js';

const importPortableBundle = inCurrentForm(importFromSource);

afterAll(async () => {
  const { rmSync } = await import('node:fs');
  rmSync(workspace.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (workspace.previous === undefined) delete process.env.WORKSPACE_DIR;
  else process.env.WORKSPACE_DIR = workspace.previous;
});

const AUTHOR = 'Cast Edits Author';

function stateOf(title: string, over: Partial<BookStateJson> = {}): BookStateJson {
  return {
    bookId: `cast-edits__standalones__${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    manuscriptId: `mns_${title.replace(/[^a-z0-9]+/gi, '')}`,
    title,
    author: AUTHOR,
    series: 'Standalones',
    seriesPosition: null,
    isStandalone: true,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: true,
    chapters: [{ id: 1, title: 'Chapter 1', slug: '01-chapter-1' }],
    coverGradient: ['#abc', '#def'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    ...over,
  };
}

/* A BOM and odd spacing: only a byte-for-byte copy keeps them. */
const CAST = '\uFEFF{"characters":[{"id":"narrator"},  {"id":"ann"}]}\n';
const EDITS = '{"sentences":[{"id":1,"chapterId":1,"characterId":"ann","text":"Corrected."}]}';
const EVERY_CAST_FILE: Record<string, string> = {
  'cast.json': CAST,
  'cast-id-history.json': '{"history":  []}',
  'cast-merges.json': '{"merges":[ ]}',
  'cast-merge-suggestions.json': '{"suggestions":[]}',
  'cast-reuse-carryover.json': '{"characters": []}',
};

function bundleOf(state: BookStateJson, extra: Record<string, string> = {}): Promise<Buffer> {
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

const targetOf = (state: BookStateJson, title = state.title): string =>
  join(BOOKS_ROOT, AUTHOR, 'Standalones', title);
const local = (bookDir: string, name: string): string => join(dotAudiobook(bookDir), name);
const readState = (bookDir: string): BookStateJson =>
  JSON.parse(readFileSync(stateJsonPath(bookDir), 'utf8')) as BookStateJson;
const tree = (): string[] => (readdirSync(workspace.root, { recursive: true }) as string[]).sort();

describeForms('portable import: cast and text corrections (#6396)', () => {
  it('restores every cast file and the edits byte for byte', async () => {
    const state = stateOf('Byte Copy');
    const files = { ...EVERY_CAST_FILE, 'manuscript-edits.json': EDITS };
    const result = await importPortableBundle(await bundleOf(state, files), { onConflict: 'fail' });
    for (const [name, text] of Object.entries(files)) {
      expect(readFileSync(local(targetOf(state), name)), name).toEqual(Buffer.from(text));
    }
    expect(result.restored).toBe('complete');
  });

  it('restores them into a renamed copy', async () => {
    const state = stateOf('Renamed Copy');
    const bundle = await bundleOf(state, { 'cast.json': CAST, 'manuscript-edits.json': EDITS });
    await importPortableBundle(bundle);
    /* Another book of the same title: the folder is taken, the bookId is free.
       A copy beside its own original gets new voices instead (plan 316 §4,
       exports-portable.book-copy.test.ts). */
    const other = { ...state, bookId: `${state.bookId}-other` };
    const second = await importPortableBundle(
      await bundleOf(other, { 'cast.json': CAST, 'manuscript-edits.json': EDITS }),
    );
    expect(second.targetPath).toBe(targetOf(state, 'Renamed Copy (imported)'));
    expect(readFileSync(local(second.targetPath, 'cast.json'))).toEqual(Buffer.from(CAST));
    expect(readFileSync(local(second.targetPath, 'manuscript-edits.json'), 'utf8')).toBe(EDITS);
    expect(second.restored).toBe('complete');
  });

  it.each([
    ['cast.json', 'malformed_cast', '{ broken'],
    ['cast.json', 'malformed_cast', '{"characters":[{"name":"no id"}]}'],
    ['manuscript-edits.json', 'malformed_edits', '{ broken'],
    ['manuscript-edits.json', 'malformed_edits', '{"sentences":{}}'],
  ])('refuses a bad %s with %s and writes nothing (%s)', async (name, reason, text) => {
    const state = stateOf('Refused');
    const bundle = await bundleOf(state, {
      'cast.json': CAST,
      'manuscript-edits.json': EDITS,
      [name]: text,
    });
    const before = tree();
    const failure = await importPortableBundle(bundle).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(InvalidBundleError);
    expect((failure as InvalidBundleError).reason).toBe(reason);
    expect(tree()).toEqual(before);
  });

  it('leaves out a cast file that is not JSON, with a warning', async () => {
    const state = stateOf('Broken Merges');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await importPortableBundle(
        await bundleOf(state, { 'cast.json': CAST, 'cast-merges.json': '{ broken' }),
      );
      expect(warn.mock.calls.flat().join(' ')).toContain('cast-merges.json');
    } finally {
      warn.mockRestore();
    }
    expect(existsSync(local(targetOf(state), 'cast-merges.json'))).toBe(false);
    expect(readFileSync(local(targetOf(state), 'cast.json'))).toEqual(Buffer.from(CAST));
  });

  /* #6868 -- the voices are still in it, so the imported book must ask, as the book did. */
  it.each([
    ['Broken Voices', '{ broken'],
    ['Shapeless Voices', '{"characters":{}}'],
    ['Unusable Voices', '{"characters":[{"id":"ann","voiceId":7}]}'],
  ])('places a damaged carryover byte for byte (%s)', async (title, damaged) => {
    const state = stateOf(title);
    const bundle = await bundleOf(state, { 'cast-reuse-carryover.json': damaged });
    await importPortableBundle(bundle);
    expect(readFileSync(local(targetOf(state), 'cast-reuse-carryover.json'), 'utf8')).toBe(damaged);
    /* And into a copy, which gets voices of its own for the rows of a good one. */
    const copy = await importPortableBundle(bundle);
    expect(readFileSync(local(copy.targetPath, 'cast-reuse-carryover.json'), 'utf8')).toBe(damaged);
  });

  it.each([
    ['Confirmed With Cast', true, { 'cast.json': CAST }, 'complete'],
    ['Confirmed Without Cast', true, {}, 'no-cast'],
    ['Unconfirmed With Cast', false, { 'cast.json': CAST }, 'not-confirmed'],
    ['Unconfirmed Without Cast', false, {}, 'not-confirmed'],
  ] as const)('%s (castConfirmed %s)', async (title, castConfirmed, files, restored) => {
    const state = stateOf(title, { castConfirmed });
    const result = await importPortableBundle(await bundleOf(state, files));
    expect(result.restored).toBe(restored);
    expect(readState(targetOf(state)).castConfirmed).toBe(castConfirmed);
  });

  it('imports a backup without the new entries as before', async () => {
    const state = stateOf('Old Backup', { sentencesPredateChapters: true });
    await importPortableBundle(await bundleOf(state));
    for (const name of [...Object.keys(EVERY_CAST_FILE), 'manuscript-edits.json']) {
      expect(existsSync(local(targetOf(state), name)), name).toBe(false);
    }
    expect(readState(targetOf(state))).not.toHaveProperty('sentencesPredateChapters');
  });

  it('keeps the stale-sentences marker when the bundle carries the edits', async () => {
    const state = stateOf('Marker Kept', { sentencesPredateChapters: true });
    const bundle = await bundleOf(state, { 'manuscript-edits.json': EDITS });
    await importPortableBundle(bundle);
    const copy = await importPortableBundle(bundle);
    expect(readState(targetOf(state)).sentencesPredateChapters).toBe(true);
    expect(readState(copy.targetPath).sentencesPredateChapters).toBe(true);
  });

  it('adds no marker to edits whose bundle has none', async () => {
    const state = stateOf('Marker Absent');
    await importPortableBundle(await bundleOf(state, { 'manuscript-edits.json': EDITS }));
    expect(readState(targetOf(state))).not.toHaveProperty('sentencesPredateChapters');
  });

  /* §5's replacement of the set is scan-import-folder.overwrite-cast.test.ts. */
  it('an overwrite of a bundle without cast and edits leaves the local ones alone', async () => {
    const state = stateOf('Overwrite Plain', { sentencesPredateChapters: true });
    const plain = await importPortableBundle(await bundleOf(state));
    const target = targetOf(state);
    const mine = '{"characters":[{"id":"mine"}]}';
    writeFileSync(local(target, 'cast.json'), mine);
    writeFileSync(local(target, 'manuscript-edits.json'), '{"sentences":[]}');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      /* No cast.json, no carryover, no edits: the other cast files are not placed. */
      const { 'cast.json': _cast, 'cast-reuse-carryover.json': _carry, ...others } = EVERY_CAST_FILE;
      const result = await importPortableBundle(await bundleOf(state, others), {
        onConflict: 'overwrite',
      });
      expect(result.importedFiles).toBe(plain.importedFiles);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
    expect(readFileSync(local(target, 'cast.json'), 'utf8')).toBe(mine);
    expect(readFileSync(local(target, 'manuscript-edits.json'), 'utf8')).toBe('{"sentences":[]}');
    for (const name of Object.keys(EVERY_CAST_FILE).filter((n) => n !== 'cast.json')) {
      expect(existsSync(local(target, name)), name).toBe(false);
    }
    expect(readState(target)).not.toHaveProperty('sentencesPredateChapters');
  });
});
