import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPortableCast } from './portable-files.js';
import {
  SavedVoicesDamagedError,
  readSavedVoices,
  savedVoicesDamaged,
  savedVoicesTextDamaged,
  setAsideDamagedSavedVoices,
} from './saved-voices.js';

/* While set, every read of the waiting file fails with it. */
const busy = vi.hoisted(() => ({ code: '' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = async (...a: Parameters<typeof actual.readFile>) => {
    if (busy.code) throw Object.assign(new Error(`${busy.code}: injected`), { code: busy.code });
    return actual.readFile(...a);
  };
  return { ...actual, readFile, default: { ...actual, readFile } };
});

const FILE = 'cast-reuse-carryover.json';

const DAMAGED: Array<[string, unknown]> = [
  ['not JSON', null],
  ['a list', []],
  ['no characters', {}],
  ['characters not a list', { characters: {} }],
  ['a row that is null', { characters: [null] }],
  ['a row that is text', { characters: ['wren'] }],
  ['a row without an id', { characters: [{ name: 'Wren', voiceId: 'v' }] }],
  ['a row with an empty id', { characters: [{ id: '' }] }],
  ['a name that is not text', { characters: [{ id: 'w', name: 7 }] }],
  ['aliases that are not a list', { characters: [{ id: 'w', aliases: 'Wrennie' }] }],
  ['an alias that is not text', { characters: [{ id: 'w', aliases: [null] }] }],
  ['a voiceId that is not text', { characters: [{ id: 'w', voiceId: {} }] }],
  ['a voiceUuid that is not text', { characters: [{ id: 'w', voiceUuid: 1 }] }],
  ['voices that are a list', { characters: [{ id: 'w', overrideTtsVoices: [] }] }],
  ['a voice slot that is text', { characters: [{ id: 'w', overrideTtsVoices: { qwen: 'x' } }] }],
  ['one bad row among good ones', { characters: [{ id: 'a' }, { id: 1 }] }],
];
const GOOD: Array<[string, unknown]> = [
  ['no voices', { characters: [] }],
  ['a plain row', { characters: [{ id: 'w' }] }],
  [
    'a full row',
    {
      characters: [
        {
          id: 'w',
          name: 'Wren',
          aliases: ['W'],
          voiceId: 'v',
          voiceUuid: null,
          overrideTtsVoices: { qwen: { name: 'q' }, coqui: null },
        },
      ],
    },
  ],
];

describe('savedVoicesDamaged (#6868)', () => {
  it.each(DAMAGED)('%s is damaged', (_name, value) => {
    expect(savedVoicesDamaged(value)).toBe(true);
  });

  it.each(GOOD)('%s is not', (_name, value) => {
    expect(savedVoicesDamaged(value)).toBe(false);
  });

  /* An import places a file that is damaged or that this other check accepts: one that is
     neither would be dropped without a word. */
  it.each([...DAMAGED, ...GOOD])('the import has a place for a file with %s', (_name, value) => {
    const bytes = Buffer.from(value === null ? '{ broken' : JSON.stringify(value));
    expect(savedVoicesTextDamaged(bytes.toString('utf8')) || readPortableCast(bytes) !== null).toBe(true);
  });
});

describe('the waiting file on disk (#6868)', () => {
  let dir: string;
  const at = (name = FILE): string => join(dir, '.audiobook', name);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'saved-voices-'));
    mkdirSync(join(dir, '.audiobook'));
  });
  afterEach(() => {
    busy.code = '';
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('reads a good file, a missing one as null, and throws for a damaged one', async () => {
    expect(await readSavedVoices(dir)).toBeNull();
    writeFileSync(at(), '\ufeff{"characters":[{"id":"w"}]}');
    expect(await readSavedVoices(dir)).toEqual({ characters: [{ id: 'w' }] });
    for (const bytes of ['', '{ broken', 'null', '{"characters":{}}']) {
      writeFileSync(at(), bytes);
      await expect(readSavedVoices(dir), bytes).rejects.toBeInstanceOf(SavedVoicesDamagedError);
    }
  });

  it('keeps every damaged file under a name of its own, byte for byte', async () => {
    const all = Array.from({ length: 5 }, (_, i) => `{ broken ${i}`);
    for (const bytes of all) {
      writeFileSync(at(), bytes);
      expect(await setAsideDamagedSavedVoices(dir)).toBe(true);
    }
    const kept = readdirSync(join(dir, '.audiobook'));
    expect(kept).toHaveLength(5);
    for (const name of kept) expect(name).toMatch(/^cast-reuse-carryover\.damaged-\d{8}T\d{6}Z-[0-9a-f]{8}\.json$/);
    expect(kept.map((name) => readFileSync(at(name), 'utf8')).sort()).toEqual(all);
  });

  /* Nobody can say whether a busy file is damaged, so it never counts as "not damaged". */
  it('a busy file: an error, or kept under another name for a caller that replaces it', async () => {
    writeFileSync(at(), '{ broken');
    busy.code = 'EBUSY';
    await expect(setAsideDamagedSavedVoices(dir)).rejects.toThrow('EBUSY');
    expect(readdirSync(join(dir, '.audiobook'))).toEqual([FILE]);
    expect(await setAsideDamagedSavedVoices(dir, { orUnreadable: true })).toBe(true);
    const [name] = readdirSync(join(dir, '.audiobook'));
    expect(name).toMatch(/^cast-reuse-carryover\.damaged-/);
    expect(readFileSync(at(name), 'utf8')).toBe('{ broken');
  });

  it('leaves a good file and a missing one alone', async () => {
    expect(await setAsideDamagedSavedVoices(dir)).toBe(false);
    writeFileSync(at(), '{"characters":[]}');
    expect(await setAsideDamagedSavedVoices(dir)).toBe(false);
    expect(readdirSync(join(dir, '.audiobook'))).toEqual([FILE]);
  });
});
