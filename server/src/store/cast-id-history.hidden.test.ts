/* #6862 -- OneDrive or a virus scanner can hide or lock cast-id-history.json for a moment. A
   writer that took that for "no history" wrote an empty one over every recorded merge. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/* The next `left` reads of the history fail with `code` (the last one with `lastCode`, when set);
   every other read is real. */
const fault = vi.hoisted(() => ({ left: 0, code: '', lastCode: '' }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = async (...a: Parameters<typeof actual.readFile>) => {
    if (fault.left > 0 && String(a[0]).endsWith('cast-id-history.json')) {
      fault.left -= 1;
      const code = (fault.left === 0 && fault.lastCode) || fault.code;
      throw Object.assign(new Error(`${code}: injected`), { code });
    }
    return actual.readFile(...a);
  };
  return { ...actual, readFile, default: { ...actual, readFile } };
});

import {
  CastIdHistoryUnreadableError,
  castIdHistoryPath,
  dropSupersededIdsReclaimedByLiveCast,
  dropSupersededTargetsNoLongerLive,
  forgetSupersededId,
  recordNotSamePerson,
  rejectOrphanedId,
  rejectOrphanedPair,
  restoreSupersededId,
  retireCharacterId,
  stampRecordedAtSeqIfAbsent,
  undoRejectedPairs,
  unrejectOrphanedPair,
} from './cast-id-history.js';
import { dismissSuggestionDurably } from './cast-merge-suggestions.js';

const LIVE = ['olga', 'wren'];
const SEED = {
  schema: 1,
  supersededBy: { merged: 'olga', old: 'wren' },
  rejectedPairs: [{ from: 'ghost', to: 'olga' }],
  notSamePerson: [{ a: 'olga', b: 'wren', at: '2026-01-01T00:00:00.000Z' }],
};
/* Every writer. `creates` is what it has to record when there is no history at all. */
const WRITERS: Array<[string, (d: string) => Promise<unknown>, object | null]> = [
  ['retireCharacterId', (d) => retireCharacterId(d, 'new', 'wren'), { supersededBy: { new: 'wren' } }],
  ['rejectOrphanedId', (d) => rejectOrphanedId(d, 'x'), { rejected: ['x'] }],
  ['rejectOrphanedPair', (d) => rejectOrphanedPair(d, 'x', 'wren'), { rejectedPairs: [{ from: 'x', to: 'wren' }] }],
  ['recordNotSamePerson', (d) => recordNotSamePerson(d, 'p', 'q'), { notSamePerson: [{ a: 'p', b: 'q' }] }],
  ['restoreSupersededId', (d) => restoreSupersededId(d, 'x', 'wren', LIVE), { supersededBy: { x: 'wren' } }],
  ['dropSupersededIdsReclaimedByLiveCast', (d) => dropSupersededIdsReclaimedByLiveCast(d, LIVE), null],
  ['dropSupersededTargetsNoLongerLive', (d) => dropSupersededTargetsNoLongerLive(d, LIVE), null],
  ['forgetSupersededId', (d) => forgetSupersededId(d, 'old'), null],
  ['unrejectOrphanedPair', (d) => unrejectOrphanedPair(d, 'ghost', 'olga'), null],
  ['undoRejectedPairs', (d) => undoRejectedPairs(d, [{ from: 'ghost', to: 'olga' }], LIVE), null],
  ['stampRecordedAtSeqIfAbsent', (d) => stampRecordedAtSeqIfAbsent(d), null],
];

describe('#6862 - cast-id-history.json hidden or busy for a moment', () => {
  let dir: string;
  const text = (): string => readFileSync(castIdHistoryPath(dir), 'utf8');
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cih-hidden-'));
    mkdirSync(dirname(castIdHistoryPath(dir)), { recursive: true });
    writeFileSync(castIdHistoryPath(dir), JSON.stringify(SEED));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    Object.assign(fault, { left: 0, lastCode: '' });
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  describe.each(WRITERS)('%s', (name, write, creates) => {
    // The one-shot stamp looks once: it only skips a file it cannot read.
    it.runIf(name !== 'stampRecordedAtSeqIfAbsent').each(['ENOENT', 'EBUSY'])(
      'one failed look (%s) records what a healthy one does',
      async (code) => {
        const timeless = (): string => text().replace(/"2\d{3}-[^"]*Z"/g, '"at"');
        await write(dir);
        const healthy = timeless();
        writeFileSync(castIdHistoryPath(dir), JSON.stringify(SEED));
        Object.assign(fault, { left: 1, code });
        await write(dir);
        expect(fault.left).toBe(0);
        expect(timeless()).toBe(healthy);
        expect(healthy).toContain('"merged": "olga"');
      },
    );

    it('busy at both looks changes nothing', async () => {
      Object.assign(fault, { left: 2, code: 'EBUSY' });
      if (name === 'stampRecordedAtSeqIfAbsent') await write(dir); // skips a file it cannot read
      else await expect(write(dir)).rejects.toBeInstanceOf(CastIdHistoryUnreadableError);
      expect(text()).toBe(JSON.stringify(SEED));
    });

    /* A busy file exists, so "no such file" 50 ms later is a sync program replacing it. */
    it.runIf(name !== 'stampRecordedAtSeqIfAbsent')('busy, then hidden, changes nothing', async () => {
      Object.assign(fault, { left: 2, code: 'EPERM', lastCode: 'ENOENT' });
      await expect(write(dir)).rejects.toBeInstanceOf(CastIdHistoryUnreadableError);
      expect(fault.left).toBe(0);
      expect(text()).toBe(JSON.stringify(SEED));
    });

    it('with no history file, writes one only when it has something to record', async () => {
      rmSync(castIdHistoryPath(dir));
      await write(dir);
      if (creates) expect(JSON.parse(text())).toMatchObject(creates);
      else expect(existsSync(castIdHistoryPath(dir))).toBe(false);
    });

    it.runIf(creates === null)('hidden at both looks: with nothing to record it leaves the file alone', async () => {
      Object.assign(fault, { left: 2, code: 'ENOENT' });
      await write(dir);
      expect(JSON.parse(text())).toMatchObject(SEED);
    });
  });

  /* Without the record, the next analysis removes the links and a later one joins the two rows. */
  it.each(['ENOENT', 'EBUSY'])('one failed look (%s): a dismissed merge suggestion is still recorded', async (code) => {
    const castJson = join(dir, '.audiobook', 'cast.json');
    writeFileSync(castJson, JSON.stringify({ characters: [{ id: 'ann-1' }, { id: 'ann-2' }] }));
    Object.assign(fault, { left: 1, code });
    await dismissSuggestionDurably(dir, 'bk', 'ann-1', 'ann-2', () => {});
    expect(fault.left).toBe(0);
    expect(JSON.parse(text()).notSamePerson).toEqual([
      ...SEED.notSamePerson,
      expect.objectContaining({ a: 'ann-1', b: 'ann-2' }),
    ]);
    expect(JSON.parse(readFileSync(castJson, 'utf8')).characters[0].notLinkedTo).toHaveLength(1);
  });
});
