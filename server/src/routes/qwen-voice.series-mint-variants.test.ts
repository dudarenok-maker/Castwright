/* #4037 — the series mint re-keys a legacy voice (`qwen-v_wren`) to a fresh
   `qwen-<uuid>`. It must carry the emotion variants (`qwen-v_wren__angry.*`) with
   the base family, or the stamped rows ask for a `qwen-<uuid>__angry` that does not
   exist (`voice_not_designed` at synth). A failed copy of any file leaves nothing
   behind and stamps nothing. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Fails any copy whose destination contains this text (an EBUSY from a scanner). */
const failCopyTo = vi.hoisted(() => ({ text: null as string | null }));
/* #6859 -- runs `fn` before the second copy attempt of the source `__master.wav`, the second look. */
const atSecondLook = vi.hoisted(() => ({ seen: 0, fn: null as (() => Promise<void>) | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const copyFile = async (src: unknown, dest: unknown, mode?: number) => {
    if (atSecondLook.fn && String(src).endsWith('qwen-v_wren__master.wav') && ++atSecondLook.seen === 2) {
      const fn = atSecondLook.fn;
      atSecondLook.fn = null;
      await fn();
    }
    if (failCopyTo.text && String(dest).includes(failCopyTo.text)) {
      throw Object.assign(new Error(`EBUSY: resource busy or locked, copyfile '${String(dest)}'`), {
        code: 'EBUSY',
        syscall: 'copyfile',
        path: String(dest),
      });
    }
    return actual.copyFile(src as string, dest as string, mode);
  };
  return { ...actual, default: { ...actual, copyFile }, copyFile };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const TITLES = ['Book One', 'Book Two'] as const;
type Title = (typeof TITLES)[number];

let workspaceRoot: string;
const ids = {} as Record<Title, string>;

const qwenDir = () => join(workspaceRoot, 'voices', 'qwen');
const bookDir = (title: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, title);
const castPath = (title: string) => join(bookDir(title), '.audiobook', 'cast.json');
const readRow = (title: string): Record<string, any> => JSON.parse(readFileSync(castPath(title), 'utf8')).characters[0];

const legacyRow = {
  id: 'wren',
  name: 'Wren',
  role: 'supporting',
  color: 'sky',
  voiceId: 'v_wren',
  voiceStyle: 'a bright voice',
  evidence: [{ quote: '"Hello there."' }],
  overrideTtsVoices: {
    qwen: { name: 'qwen-v_wren', variants: { angry: { name: 'qwen-v_wren__angry' } } },
  },
};

function writeBook(title: Title, row: Record<string, unknown>) {
  const dir = bookDir(title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: ids[title],
      manuscriptId: `m_${ids[title]}`,
      title,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: TITLES.indexOf(title) + 1,
      isStandalone: false,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      language: 'en',
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  writeFileSync(castPath(title), JSON.stringify({ characters: [row] }));
}

function seed() {
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(qwenDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  writeBook('Book One', { ...legacyRow });
  writeBook('Book Two', {
    ...legacyRow,
    matchedFrom: { bookId: ids['Book One'], characterId: 'wren', bookTitle: 'Book One', confidence: 1 },
  });
  mkdirSync(qwenDir(), { recursive: true });
  for (const f of [
    'qwen-v_wren.pt',
    'qwen-v_wren.json',
    'qwen-v_wren__1.7b.pt',
    'qwen-v_wren__master.wav',
    'qwen-v_wren__angry.pt',
    'qwen-v_wren__angry.json',
    'qwen-v_wren__angry__1.7b.pt',
    'qwen-v_wren__angry__master.wav',
  ]) {
    writeFileSync(join(qwenDir(), f), `bytes of ${f}`);
  }
}

const mint = async () => {
  const { ensureCharacterVoiceUuid } = await import('./qwen-voice.js');
  return ensureCharacterVoiceUuid(bookDir('Book Two'), 'wren', { author: AUTHOR, series: SERIES });
};

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-series-mint-variants-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  const { makeBookId } = await import('../workspace/paths.js');
  for (const t of TITLES) ids[t] = makeBookId(AUTHOR, SERIES, t);
});

beforeEach(() => {
  failCopyTo.text = null;
  atSecondLook.seen = 0;
  atSecondLook.fn = null;
  seed();
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('#4037 — the series mint copies a legacy voice’s emotion variants', () => {
  it('copies every variant file to qwen-<uuid>__<emotion>.* and the stamped rows name them', async () => {
    const uuid = await mint();
    expect(uuid).toBeTruthy();
    expect(readRow('Book One').voiceUuid).toBe(uuid);
    expect(readRow('Book Two').voiceUuid).toBe(uuid);

    for (const f of ['.pt', '.json', '__1.7b.pt', '__master.wav']) {
      expect(readFileSync(join(qwenDir(), `qwen-${uuid}__angry${f}`), 'utf8')).toBe(`bytes of qwen-v_wren__angry${f}`);
    }
    /* the base family copies as before, and the legacy files stay where they were */
    expect(existsSync(join(qwenDir(), `qwen-${uuid}.pt`))).toBe(true);
    expect(existsSync(join(qwenDir(), 'qwen-v_wren__angry.pt'))).toBe(true);
    for (const f of ['.pt', '.json', '__1.7b.pt', '__master.wav']) {
      for (const k of ['qwen-v_wren', 'qwen-v_wren__angry']) {
        expect(readFileSync(join(qwenDir(), `${k}${f}`), 'utf8')).toBe(`bytes of ${k}${f}`);
      }
    }
    /* exactly the base family and the angry family were written: the base's
       `__1.7b` / `__master` files are copied once, as base files, never again
       as if `1.7b` / `master` were emotions */
    expect(readdirSync(qwenDir()).filter((f) => f.startsWith(`qwen-${uuid}`)).sort()).toEqual(
      ['.pt', '.json', '__1.7b.pt', '__master.wav', '__angry.pt', '__angry.json', '__angry__1.7b.pt', '__angry__master.wav']
        .map((s) => `qwen-${uuid}${s}`)
        .sort(),
    );

    for (const t of TITLES) {
      expect(readRow(t).overrideTtsVoices.qwen.variants.angry.name).toBe(`qwen-${uuid}__angry`);
    }
  });

  it('re-keys the designing row’s variant names when its book is unconfirmed (stampOwnRow path)', async () => {
    const statePath = join(bookDir('Book Two'), '.audiobook', 'state.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ ...state, castConfirmed: false }));
    const uuid = await mint();
    /* the walk skips the unconfirmed designing book; stampOwnRow stamps it */
    expect(readRow('Book Two').voiceUuid).toBe(uuid);
    expect(readRow('Book Two').overrideTtsVoices.qwen.variants.angry.name).toBe(`qwen-${uuid}__angry`);
    expect(existsSync(join(qwenDir(), `qwen-${uuid}__angry.pt`))).toBe(true);
  });

  it('a failed variant copy stamps nothing and leaves no copy behind', async () => {
    failCopyTo.text = '__angry__1.7b.pt';
    await expect(mint()).rejects.toThrow(/EBUSY/);
    expect(readRow('Book One').voiceUuid).toBeUndefined();
    expect(readRow('Book Two').voiceUuid).toBeUndefined();
    expect(readRow('Book One').overrideTtsVoices.qwen.variants.angry.name).toBe('qwen-v_wren__angry');
    expect(readdirSync(qwenDir()).filter((f) => !f.startsWith('qwen-v_wren'))).toEqual([]);
  });
});

describe('#6859 — a clip that only the second look sees', () => {
  const master = () => join(qwenDir(), 'qwen-v_wren__master.wav');
  const newFiles = () => readdirSync(qwenDir()).filter((f) => !f.startsWith('qwen-v_wren'));

  it('brought by a redesign of the source: the mint refuses, leaving nothing, and a retry copies the new voice', async () => {
    const { whileSaving } = await import('./qwen-voice.js');
    rmSync(master());
    atSecondLook.fn = () =>
      whileSaving('qwen-v_wren', async () => {
        writeFileSync(join(qwenDir(), 'qwen-v_wren.pt'), 'redesigned');
        writeFileSync(master(), 'redesigned');
      });

    await expect(mint()).rejects.toThrow(/being saved right now/);
    expect(atSecondLook.fn).toBeNull(); // the redesign ran
    expect([readRow('Book One').voiceUuid, readRow('Book Two').voiceUuid]).toEqual([undefined, undefined]);
    expect(newFiles()).toEqual([]);

    const uuid = await mint();
    expect(readRow('Book Two').voiceUuid).toBe(uuid);
    for (const s of ['.pt', '__master.wav']) {
      expect(readFileSync(join(qwenDir(), `qwen-${uuid}${s}`), 'utf8')).toBe('redesigned');
    }
  });

  it('with no save in flight it is copied', async () => {
    rmSync(master());
    atSecondLook.fn = async () => writeFileSync(master(), 'late clip');

    const uuid = await mint();
    expect(atSecondLook.fn).toBeNull();
    expect(readRow('Book Two').voiceUuid).toBe(uuid);
    expect(readFileSync(join(qwenDir(), `qwen-${uuid}__master.wav`), 'utf8')).toBe('late clip');
  });
});
