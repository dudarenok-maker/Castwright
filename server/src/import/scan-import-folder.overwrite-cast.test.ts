/* #6396 (plan 316 §5) -- an overwrite import replaces the cast files as a set and
   the text corrections, so that a stop at any point leaves a book that is safe
   and that a second import repairs. */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { ZipFile } from 'yazl';
import type { BookStateJson } from '../workspace/scan.js';

/* paths.ts reads WORKSPACE_DIR when it loads, so it is set before the imports. */
const workspace = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'portable-overwrite-cast-'));
  const previous = {
    WORKSPACE_DIR: process.env.WORKSPACE_DIR,
    USER_SETTINGS_FILE: process.env.USER_SETTINGS_FILE,
  };
  process.env.WORKSPACE_DIR = root;
  process.env.USER_SETTINGS_FILE = join(root, 'user-settings.json');
  return { root, previous };
});

/* While set, every rename onto `rename` (after `skip` of them) and every rm of
   `rm` fails with EBUSY. The next rename onto `renameOnce` fails with EPERM.
   The next rm of `rmOnce` meets a brief lock: Node's own `maxRetries` rides it
   out, a call without it gets EBUSY. */
const fail = vi.hoisted(() => ({
  rename: null as string | null,
  renameOnce: null as string | null,
  skip: 0,
  rm: null as string | null,
  rmOnce: null as string | null,
  /* Every read of this path fails with EBUSY. */
  read: null as string | null,
  /* Only the next one does. */
  readOnce: null as string | null,
}));
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const busy = (what: string) => Object.assign(new Error(`EBUSY: injected ${what}`), { code: 'EBUSY' });
  return {
    ...actual,
    readFile: (async (...a: Parameters<typeof actual.readFile>) => {
      if (fail.read !== null && String(a[0]) === fail.read) throw busy('read');
      if (String(a[0]) === fail.readOnce) {
        fail.readOnce = null;
        throw busy('read');
      }
      return actual.readFile(...a);
    }) as typeof actual.readFile,
    rename: (async (from: string, to: string) => {
      if (fail.rename !== null && to === fail.rename) {
        if (fail.skip > 0) fail.skip -= 1;
        else throw busy('rename');
      }
      if (to === fail.renameOnce) {
        fail.renameOnce = null;
        throw Object.assign(new Error('EPERM: injected rename'), { code: 'EPERM' });
      }
      return actual.rename(from, to);
    }) as typeof actual.rename,
    rm: (async (p: Parameters<typeof actual.rm>[0], o?: Parameters<typeof actual.rm>[1]) => {
      if (fail.rm !== null && String(p) === fail.rm) throw busy('rm');
      if (String(p) === fail.rmOnce) {
        fail.rmOnce = null;
        if (!o?.maxRetries) throw busy('rm');
      }
      return actual.rm(p, o);
    }) as typeof actual.rm,
  };
});

import { BOOKS_ROOT, dotAudiobook, stateJsonPath } from '../workspace/paths.js';
import { withCastLock } from '../workspace/cast-lock.js';
import { withCastIdHistoryLock } from '../store/cast-id-history.js';
import { cachePath } from '../store/analysis-cache.js';
import { readStateJsonWithRecovery } from '../workspace/state-migrate.js';
import { importPortableBundle as importFromSource } from './scan-import-folder.js';
import { describeForms, inCurrentForm } from '../test-utils/portable-import-forms.js';

const importPortableBundle = inCurrentForm(importFromSource);

beforeEach(() => {
  fail.rename = null;
  fail.renameOnce = null;
  fail.skip = 0;
  fail.rm = null;
  fail.rmOnce = null;
  fail.read = null;
  fail.readOnce = null;
});

afterAll(() => {
  rmSync(workspace.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  for (const [name, value] of Object.entries(workspace.previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const AUTHOR = 'Overwrite Cast Author';
const CAST_FILES = [
  'cast.json',
  'cast-id-history.json',
  'cast-merges.json',
  'cast-merge-suggestions.json',
  'cast-reuse-carryover.json',
] as const;
const CARRYOVER = 'cast-reuse-carryover.json';
const EDITS = 'manuscript-edits.json';
const REVIEW = 'script-review-pending.json';

const BUNDLE_EDITS = '{"sentences":[{"id":1,"chapterId":1,"characterId":"ann","text":"Corrected."}]}';
/* All of the set but the merge suggestions. */
const BUNDLE_CAST: Record<string, string> = {
  'cast.json': '{"characters":[{"id":"narrator"},{"id":"ann"}]}',
  'cast-id-history.json': '{"schema":1,"supersededBy":{}}',
  'cast-merges.json': '{"merges":[ ]}',
  'cast-reuse-carryover.json': '{"characters": []}',
};
const FULL: Record<string, string> = { ...BUNDLE_CAST, [EDITS]: BUNDLE_EDITS };
const LOCAL_EDITS = '{"sentences":[{"id":1,"chapterId":1,"characterId":"mine","text":"Mine."}]}';
const LOCAL: Record<string, string> = {
  ...Object.fromEntries(CAST_FILES.map((name) => [name, `{"characters":[{"id":"mine"}],"of":"${name}"}`])),
  [EDITS]: LOCAL_EDITS,
  [REVIEW]: '{"nextVersion":1,"chapters":{}}',
};

function stateOf(title: string, over: Partial<BookStateJson> = {}): BookStateJson {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return {
    bookId: `overwrite-cast__standalones__${slug}`,
    manuscriptId: `mns_ow_${slug}`,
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

const local = (dir: string, name: string): string => join(dotAudiobook(dir), name);
const textOf = (dir: string, name: string): string | null =>
  existsSync(local(dir, name)) ? readFileSync(local(dir, name), 'utf8') : null;
/** What was kept under another name (#6868). */
const keptIn = (dir: string): Array<string | null> =>
  readdirSync(dotAudiobook(dir))
    .filter((f) => f.startsWith('cast-reuse-carryover.damaged-'))
    .map((f) => textOf(dir, f));
const filesOf = (dir: string): Record<string, string | null> =>
  Object.fromEntries([...CAST_FILES, EDITS, REVIEW].map((name) => [name, textOf(dir, name)]));
const readState = (dir: string): BookStateJson =>
  JSON.parse(readFileSync(stateJsonPath(dir), 'utf8')) as BookStateJson;

/** What a successful overwrite with `bundle` leaves of the files above. */
const replacedBy = (bundle: Record<string, string>): Record<string, string | null> =>
  Object.fromEntries([...CAST_FILES, EDITS, REVIEW].map((name) => [name, bundle[name] ?? null]));

/** A book on disk holding `files`, with a filled analysis cache. */
async function target(title: string, files: Record<string, string> = LOCAL) {
  const state = stateOf(title);
  const dir = join(BOOKS_ROOT, AUTHOR, 'Standalones', title);
  await importPortableBundle(await bundleOf(state, {}), { onConflict: 'fail' });
  for (const [name, text] of Object.entries(files)) writeFileSync(local(dir, name), text);
  const cache = cachePath(state.manuscriptId!);
  mkdirSync(dirname(cache), { recursive: true });
  writeFileSync(cache, '{"chapters":{}}');
  return { state, dir, cache };
}

const overwrite = async (state: BookStateJson, extra: Record<string, string>) =>
  importPortableBundle(await bundleOf(state, extra), { onConflict: 'overwrite' });

describeForms('portable overwrite: cast and text corrections (#6396)', () => {
  it('replaces the cast files as a set and the edits, and clears the analysis cache', async () => {
    const { state, dir, cache } = await target('Whole Set');
    const result = await overwrite(state, FULL);
    expect(filesOf(dir)).toEqual(replacedBy(FULL));
    expect(readState(dir)).not.toHaveProperty('sentencesPredateChapters');
    expect(existsSync(cache)).toBe(false);
    expect(result.restored).toBe('complete');
    /* state.json, the manuscript, four cast files and the edits. */
    expect(result.importedFiles).toBe(7);
  });

  it('a cast without edits removes the local edits and the pending script review', async () => {
    const { state, dir } = await target('Cast Only');
    await overwrite(state, BUNDLE_CAST);
    expect(filesOf(dir)).toEqual(replacedBy(BUNDLE_CAST));
    expect(readState(dir)).not.toHaveProperty('sentencesPredateChapters');
  });

  it('edits without a cast leave the local cast files alone', async () => {
    const { state, dir, cache } = await target('Edits Only');
    await overwrite(state, { [EDITS]: BUNDLE_EDITS, 'cast-merges.json': '{"merges":[1]}' });
    expect(filesOf(dir)).toEqual({ ...LOCAL, [EDITS]: BUNDLE_EDITS, [REVIEW]: null });
    expect(readState(dir)).not.toHaveProperty('sentencesPredateChapters');
    expect(existsSync(cache)).toBe(false);
  });

  it('a bundle with only the carryover places it', async () => {
    const { state, dir } = await target('Carryover Only');
    const bundle = { 'cast-reuse-carryover.json': '{"characters":[{"id":"ann"}]}' };
    await overwrite(state, bundle);
    expect(filesOf(dir)).toEqual(replacedBy(bundle));
  });

  /* #6868 -- a damaged carryover still holds voices, but it is not a cast. */
  it.each(['{ broken', '{"characters":{}}'])(
    'a bundle whose only cast file is a damaged carryover (%s) replaces no local cast file',
    async (damaged) => {
      const { state, dir } = await target(`Damaged Carryover ${damaged.length}`);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await overwrite(state, { 'cast-reuse-carryover.json': damaged });
        expect(warn.mock.calls.flat().join(' ')).toContain('cast-reuse-carryover.json');
      } finally {
        warn.mockRestore();
      }
      expect(filesOf(dir)).toEqual(LOCAL);
    },
  );

  it.each([
    ['replaces', FULL],
    ['removes', { 'cast.json': BUNDLE_CAST['cast.json']! }],
  ])('keeps a damaged local carryover under another name when the bundle %s it', async (verb, bundle) => {
    const { state, dir } = await target(`Local Damaged ${verb}`, { ...LOCAL, 'cast-reuse-carryover.json': '{ broken' });
    await overwrite(state, bundle as Record<string, string>);
    expect(filesOf(dir)).toEqual(replacedBy(bundle as Record<string, string>));
    expect(keptIn(dir)).toEqual(['{ broken']);
  });

  it.each([
    ['replaces', FULL],
    ['removes', { 'cast.json': BUNDLE_CAST['cast.json']! }],
  ])('keeps a local carryover it could not read when the bundle %s it', async (verb, bundle) => {
    const { state, dir } = await target(`Local Busy ${verb}`, { ...LOCAL, [CARRYOVER]: '{ broken' });
    fail.read = local(dir, CARRYOVER);
    await overwrite(state, bundle as Record<string, string>);
    fail.read = null;
    expect(filesOf(dir)).toEqual(replacedBy(bundle as Record<string, string>));
    expect(keptIn(dir)).toEqual(['{ broken']);
  });

  /* #6868 -- nothing here to protect, and the damaged file is the only trace of the voices. */
  it.each([
    ['no cast', {}],
    ['an empty cast', { 'cast.json': '{"characters":[]}' }],
    ['no cast and an empty carryover', { [CARRYOVER]: '{"characters":[]}' }],
    ['a damaged carryover of its own', { [CARRYOVER]: '{ local' }],
  ])("places the bundle's damaged carryover in a book with %s", async (name, files) => {
    for (const cast of [{}, { 'cast.json': '{"characters":[]}' }] as Array<Record<string, string>>) {
      const { state, dir } = await target(`Place ${name} ${Object.keys(cast).length}`, files as Record<string, string>);
      await overwrite(state, { ...cast, [CARRYOVER]: '{ broken' });
      expect(textOf(dir, CARRYOVER)).toBe('{ broken');
      expect(textOf(dir, 'cast.json')).toBe((files as Record<string, string>)['cast.json'] ?? null);
      expect(keptIn(dir)).toEqual(name.startsWith('a damaged') ? ['{ local'] : []);
    }
  });

  /* What decides whether the book has voices of its own (`hasLocalVoices`). */
  const DAMAGED = { [CARRYOVER]: '{ broken' };
  const OWN_CAST = { 'cast.json': LOCAL['cast.json']! };

  it('keeps a cast with characters, with no carryover beside it, from a damaged one in the bundle', async () => {
    const { state, dir } = await target('Own Cast Only', OWN_CAST);
    await overwrite(state, DAMAGED);
    expect(textOf(dir, 'cast.json')).toBe(OWN_CAST['cast.json']);
    expect(textOf(dir, CARRYOVER)).toBeNull();
  });

  it("places the bundle's damaged carryover beside a cast.json that is not JSON", async () => {
    const { state, dir } = await target('Own Cast Broken', { 'cast.json': '{ local' });
    await overwrite(state, DAMAGED);
    expect(textOf(dir, 'cast.json')).toBe('{ local');
    expect(textOf(dir, CARRYOVER)).toBe('{ broken');
  });

  it.each([
    ['cast.json', OWN_CAST],
    [CARRYOVER, { [CARRYOVER]: LOCAL[CARRYOVER]! }],
  ])('stops, and leaves a good %s, when it is locked for one read', async (name, files) => {
    const { state, dir } = await target(`Own Locked ${name}`, files as Record<string, string>);
    fail.readOnce = local(dir, name);
    await expect(overwrite(state, DAMAGED)).rejects.toThrow(/EBUSY/);
    expect(fail.readOnce).toBeNull();
    for (const f of ['cast.json', CARRYOVER]) {
      expect(textOf(dir, f)).toBe((files as Record<string, string>)[f] ?? null);
    }
    expect(keptIn(dir)).toEqual([]);
  });

  it('places a carryover with an empty id, which no analysis can use', async () => {
    const rows = '{"characters":[{"id":"ann","voiceId":"v1"},{"id":"","name":"x"}]}';
    for (const cast of [{}, { 'cast.json': '{"characters":[]}' }] as Array<Record<string, string>>) {
      const { state, dir } = await target(`Empty Id ${Object.keys(cast).length}`, {});
      await overwrite(state, { ...cast, [CARRYOVER]: rows });
      expect(textOf(dir, CARRYOVER)).toBe(rows);
    }
  });

  it('does not call a restore complete when the backup has a cast without characters', async () => {
    const { state, dir } = await target('Kept Own Cast');
    const result = await overwrite(state, { 'cast.json': '{"characters":[]}' });
    expect(result.restored).toBe('no-cast');
    expect(textOf(dir, 'cast.json')).toBe(LOCAL['cast.json']);
  });

  /* #6940 -- a book whose cast is empty has its voices in the carryover; a bundle with no
     characters has nothing to put in their place. */
  it.each([
    ['an empty cast', { 'cast.json': '{"characters":[]}' }],
    ['an empty cast and an empty carryover', { 'cast.json': '{"characters":[]}', [CARRYOVER]: '{"characters":[]}' }],
    ['a damaged carryover', { [CARRYOVER]: '{ broken' }],
    ['an empty cast and a damaged carryover', { 'cast.json': '{"characters":[]}', [CARRYOVER]: '{ broken' }],
  ])('a bundle with only %s keeps the saved voices of a book with an empty cast', async (name, bundle) => {
    const files = { 'cast.json': '{"characters":[]}', [CARRYOVER]: LOCAL[CARRYOVER]! };
    const { state, dir } = await target(`Empty Cast ${name}`, files);
    await overwrite(state, bundle as Record<string, string>);
    expect(textOf(dir, CARRYOVER)).toBe(LOCAL[CARRYOVER]);
    expect(keptIn(dir)).toEqual([]);
  });

  it("keeps the marker the bundle's own state carries along with the edits", async () => {
    const { state, dir } = await target('Bundle Marked');
    await overwrite({ ...state, sentencesPredateChapters: true }, FULL);
    expect(readState(dir).sentencesPredateChapters).toBe(true);
  });

  /* The step of plan 316 §5 that fails, and how. */
  it.each([
    ['2 (placing the cast)', 'Fail Cast', (t: { dir: string }) => {
      fail.rename = local(t.dir, 'cast.json');
    }],
    ['3 (clearing the cache)', 'Fail Cache', (t: { cache: string }) => {
      fail.rm = t.cache;
    }],
    ['4 (taking the marker off)', 'Fail Marker', (t: { dir: string }) => {
      fail.rename = stateJsonPath(t.dir);
      fail.skip = 1;
    }],
  ] as const)('a failure in step %s leaves the marker set, and a second import repairs', async (_, title, inject) => {
    const book = await target(title);
    inject(book);
    await expect(overwrite(book.state, FULL)).rejects.toThrow(/EBUSY/);
    /* As a reader finds it: a failed state write leaves the previous file in a backup. */
    const left = await readStateJsonWithRecovery(stateJsonPath(book.dir));
    expect(left?.sentencesPredateChapters).toBe(true);
    if (fail.rm === null) expect(existsSync(book.cache)).toBe(false);

    fail.rename = null;
    fail.rm = null;
    await overwrite(book.state, FULL);
    expect(filesOf(book.dir)).toEqual(replacedBy(FULL));
    expect(readState(book.dir)).not.toHaveProperty('sentencesPredateChapters');
    expect(existsSync(book.cache)).toBe(false);
  });

  it('a failure while the edits are placed still clears the analysis cache', async () => {
    const book = await target('Fail Edits');
    fail.rename = local(book.dir, EDITS);
    await expect(overwrite(book.state, FULL)).rejects.toThrow(/EBUSY/);
    expect(readState(book.dir).sentencesPredateChapters).toBe(true);
    expect(existsSync(book.cache)).toBe(false);
    expect(textOf(book.dir, 'cast.json')).toBe(LOCAL['cast.json']);
  });

  /* One file of each rename loop. */
  it.each([EDITS, 'cast.json'])('retries %s when it is locked for a moment', async (name) => {
    const book = await target(`Brief Lock ${name}`);
    fail.renameOnce = local(book.dir, name);
    await overwrite(book.state, FULL);
    expect(fail.renameOnce).toBeNull();
    expect(textOf(book.dir, EDITS)).toBe(BUNDLE_EDITS);
    expect(filesOf(book.dir)).toEqual(replacedBy(FULL));
  });

  it.each([
    'manuscript-hints.json',
    EDITS,
    REVIEW,
    'cast-merge-suggestions.json',
  ])('rides out a brief lock while it removes %s', async (name) => {
    const book = await target(`Locked Delete ${name}`);
    fail.rmOnce = local(book.dir, name);
    await overwrite(book.state, BUNDLE_CAST);
    expect(fail.rmOnce).toBeNull();
    expect(existsSync(local(book.dir, name))).toBe(false);
  });

  it.each([
    ['cast', 'Held Cast', withCastLock],
    ['cast history', 'Held History', withCastIdHistoryLock],
  ] as const)("waits while the book's %s lock is held", async (_, title, lock) => {
    const { state, dir } = await target(title);
    let release!: () => void;
    let taken!: () => void;
    const held = new Promise<void>((r) => (taken = r));
    const holder = lock(dir, () => {
      taken();
      return new Promise<void>((r) => (release = r));
    });
    await held;
    let settled = false;
    const run = overwrite(state, FULL).finally(() => (settled = true));
    try {
      /* Step 1 is done when the bundle's edits are in; step 2 then waits. */
      await vi.waitFor(() => expect(textOf(dir, EDITS)).toBe(BUNDLE_EDITS), { timeout: 5_000 });
      await new Promise((r) => setTimeout(r, 200));
      expect(settled).toBe(false);
      expect(textOf(dir, 'cast.json')).toBe(LOCAL['cast.json']);
      expect(textOf(dir, 'cast-merge-suggestions.json')).toBe(LOCAL['cast-merge-suggestions.json']);
      expect(readState(dir).sentencesPredateChapters).toBe(true);
    } finally {
      release();
      await holder;
      await run;
    }
    expect(filesOf(dir)).toEqual(replacedBy(FULL));
  });
});
