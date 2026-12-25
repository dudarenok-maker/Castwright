/* #6243 — mintVoiceCopy: a voice's files copied onto a fresh key, all or
   nothing. Real voice files in a temp workspace; the lazy import is so
   WORKSPACE_DIR is set before paths.ts binds. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Fails the copy of a source whose name ends with this (an EBUSY, not an ENOENT). */
const failCopyOf = vi.hoisted(() => ({ suffix: null as string | null }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const copyFile = async (src: unknown, dest: unknown, mode?: number) => {
    if (failCopyOf.suffix && String(src).endsWith(failCopyOf.suffix)) {
      throw Object.assign(new Error('EBUSY: resource busy or locked, copyfile'), { code: 'EBUSY' });
    }
    return actual.copyFile(src as string, dest as string, mode);
  };
  return { ...actual, default: { ...actual, copyFile }, copyFile };
});

let root: string;
let qwen: typeof import('./qwen-voice.js');

const qwenDir = () => join(root, 'voices', 'qwen');
const voiceFile = (name: string) => join(qwenDir(), name);
const voiceFiles = () => readdirSync(qwenDir()).sort();
const separated = (): string[] => {
  const dir = join(root, 'voices', 'separated');
  return existsSync(dir) ? readdirSync(dir) : [];
};

const SOURCE = 'qwen-u_source';
const FAMILY: Record<string, Buffer> = {
  [`${SOURCE}.pt`]: Buffer.from('BASE-PT'),
  [`${SOURCE}.json`]: Buffer.from('{"instruct":"a low voice"}'),
  [`${SOURCE}__1.7b.pt`]: Buffer.from('BASE-1.7B'),
  [`${SOURCE}__master.wav`]: Buffer.from('BASE-MASTER'),
  [`${SOURCE}__angry.pt`]: Buffer.from('ANGRY-PT'),
  [`${SOURCE}__angry.json`]: Buffer.from('{"instruct":"angry"}'),
};
const writeSource = (names: string[] = Object.keys(FAMILY)) => {
  for (const n of names) writeFileSync(voiceFile(n), FAMILY[n]);
};
const sourceIntact = (names: string[] = Object.keys(FAMILY)) => {
  for (const n of names) expect(readFileSync(voiceFile(n)).equals(FAMILY[n]), n).toBe(true);
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'audiobook-mint-voice-copy-'));
  process.env.WORKSPACE_DIR = root;
  process.env.USER_SETTINGS_FILE = join(root, 'user-settings.json');
  qwen = await import('./qwen-voice.js');
});

beforeEach(() => {
  failCopyOf.suffix = null;
  rmSync(join(root, 'voices'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(qwenDir(), { recursive: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  delete process.env.USER_SETTINGS_FILE;
});

describe('mintVoiceCopy', () => {
  it('copies the base and the variants onto a fresh key and leaves the source byte-identical', async () => {
    writeSource();
    const copy = await qwen.mintVoiceCopy(SOURCE, true);
    expect(copy.key).toBe(`qwen-${copy.voiceUuid}`);
    expect(copy.key).not.toBe(SOURCE);
    expect(copy.emotions).toEqual(['angry']);
    for (const [name, bytes] of Object.entries(FAMILY)) {
      const dest = name.replace(SOURCE, copy.key);
      expect(readFileSync(voiceFile(dest)).equals(bytes), dest).toBe(true);
    }
    sourceIntact();
    expect(separated()).toEqual([copy.voiceUuid]);
  });

  it('copies no variant when not asked to', async () => {
    writeSource();
    const copy = await qwen.mintVoiceCopy(SOURCE, false);
    expect(copy.emotions).toEqual([]);
    expect(voiceFiles().filter((n) => n.startsWith(`${copy.key}__angry`))).toEqual([]);
    expect(existsSync(voiceFile(`${copy.key}.pt`))).toBe(true);
  });

  it('undo removes every file and the separated record', async () => {
    writeSource();
    const copy = await qwen.mintVoiceCopy(SOURCE, true);
    await copy.undo();
    expect(voiceFiles()).toEqual(Object.keys(FAMILY).sort());
    expect(separated()).toEqual([]);
    sourceIntact();
  });

  it('throws when the voice has no base .pt and leaves nothing behind', async () => {
    const present = [`${SOURCE}.json`, `${SOURCE}__master.wav`, `${SOURCE}__angry.pt`];
    writeSource(present);
    await expect(qwen.mintVoiceCopy(SOURCE, true)).rejects.toBeInstanceOf(qwen.VoiceFilesMissingError);
    expect(voiceFiles()).toEqual([...present].sort());
    expect(separated()).toEqual([]);
    sourceIntact(present);
  });

  it('leaves nothing behind when a variant copy fails with EBUSY', async () => {
    writeSource();
    failCopyOf.suffix = '__angry.pt';
    await expect(qwen.mintVoiceCopy(SOURCE, true)).rejects.toMatchObject({ code: 'EBUSY' });
    expect(voiceFiles()).toEqual(Object.keys(FAMILY).sort());
    expect(separated()).toEqual([]);
    sourceIntact();
  });

  it('refuses while the source is being saved and leaves nothing behind', async () => {
    writeSource();
    await qwen.whileSaving(SOURCE, async () => {
      await expect(qwen.mintVoiceCopy(SOURCE, true)).rejects.toThrow('being saved right now');
    });
    expect(voiceFiles()).toEqual(Object.keys(FAMILY).sort());
    expect(separated()).toEqual([]);
  });
});
