/* #4037 (book-scoped sibling) — the standalone (non-series) mint re-keys a legacy
   voice (`qwen-v_wren`) to a fresh `qwen-<uuid>`. It must carry the base family and
   the emotion variants with it, or the stamped row names a `qwen-<uuid>.pt` /
   `qwen-<uuid>__angry` that does not exist. A failed copy stamps nothing and leaves
   no copy behind. */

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

let workspaceRoot: string;
const qwenDir = () => join(workspaceRoot, 'voices', 'qwen');
const bookDir = () => join(workspaceRoot, 'books', 'standalone');
const castPath = () => join(bookDir(), '.audiobook', 'cast.json');
const readRow = (): Record<string, any> => JSON.parse(readFileSync(castPath(), 'utf8')).characters[0];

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

function seed() {
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  rmSync(qwenDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(bookDir(), '.audiobook'), { recursive: true });
  writeFileSync(castPath(), JSON.stringify({ characters: [{ ...legacyRow }] }));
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
  return ensureCharacterVoiceUuid(bookDir(), 'wren');
};

beforeAll(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-standalone-mint-variants-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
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

describe('#4037 — the book-scoped mint copies a legacy voice’s base family and emotion variants', () => {
  it('copies base + variant files to the new key and the stamped row names them', async () => {
    const uuid = await mint();
    expect(uuid).toBeTruthy();
    expect(readRow().voiceUuid).toBe(uuid);

    for (const f of ['.pt', '.json', '__1.7b.pt', '__master.wav']) {
      expect(readFileSync(join(qwenDir(), `qwen-${uuid}${f}`), 'utf8')).toBe(`bytes of qwen-v_wren${f}`);
      expect(readFileSync(join(qwenDir(), `qwen-${uuid}__angry${f}`), 'utf8')).toBe(`bytes of qwen-v_wren__angry${f}`);
    }
    expect(existsSync(join(qwenDir(), 'qwen-v_wren.pt'))).toBe(true);
    expect(readRow().overrideTtsVoices.qwen.variants.angry.name).toBe(`qwen-${uuid}__angry`);
    expect(readRow().overrideTtsVoices.qwen.name).toBe(`qwen-${uuid}`);
  });

  it('a failed variant copy stamps nothing and leaves no copy behind', async () => {
    failCopyTo.text = '__angry__1.7b.pt';
    await expect(mint()).rejects.toThrow(/EBUSY/);
    expect(readRow().voiceUuid).toBeUndefined();
    expect(readRow().overrideTtsVoices.qwen.variants.angry.name).toBe('qwen-v_wren__angry');
    expect(readdirSync(qwenDir()).filter((f) => !f.startsWith('qwen-v_wren'))).toEqual([]);
  });

  it('with nothing designed under the legacy key, the row is stamped and nothing is copied', async () => {
    /* the base was never designed; a lone variant of it is no reason to copy anything */
    for (const f of ['.pt', '.json', '__1.7b.pt', '__master.wav']) rmSync(join(qwenDir(), `qwen-v_wren${f}`));
    const uuid = await mint();
    expect(readRow().voiceUuid).toBe(uuid);
    expect(readdirSync(qwenDir()).filter((f) => !f.startsWith('qwen-v_wren__angry'))).toEqual([]);
    expect(readdirSync(qwenDir())).toHaveLength(4);
    expect(readRow().overrideTtsVoices.qwen.variants.angry.name).toBe('qwen-v_wren__angry');
    expect(readRow().overrideTtsVoices.qwen.name).toBe('qwen-v_wren');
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
    expect([readRow().voiceUuid]).toEqual([undefined]);
    expect(newFiles()).toEqual([]);

    const uuid = await mint();
    expect(readRow().voiceUuid).toBe(uuid);
    for (const s of ['.pt', '__master.wav']) {
      expect(readFileSync(join(qwenDir(), `qwen-${uuid}${s}`), 'utf8')).toBe('redesigned');
    }
  });

  it('with no save in flight it is copied', async () => {
    rmSync(master());
    atSecondLook.fn = async () => writeFileSync(master(), 'late clip');

    const uuid = await mint();
    expect(atSecondLook.fn).toBeNull();
    expect(readRow().voiceUuid).toBe(uuid);
    expect(readFileSync(join(qwenDir(), `qwen-${uuid}__master.wav`), 'utf8')).toBe('late clip');
  });
});
