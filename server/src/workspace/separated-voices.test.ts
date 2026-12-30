/* PR #4007 pass 13 — the separated-voice record: one empty file per uuid under the
   workspace, read from disk every time (so it survives a restart), and failing
   closed when it cannot be read. */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const statFault = vi.hoisted(() => ({ code: null as string | null }));
const readFault = vi.hoisted(() => ({ once: false }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const stat = (async (...args: Parameters<typeof actual.stat>) => {
    if (statFault.code) throw Object.assign(new Error('injected stat failure'), { code: statFault.code });
    return actual.stat(...args);
  }) as typeof actual.stat;
  /* #6677 -- the next read does not see the record. */
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    if (readFault.once) {
      readFault.once = false;
      throw Object.assign(new Error('injected read failure'), { code: 'ENOENT' });
    }
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  return { ...actual, stat, readFile, default: { ...actual, stat, readFile } };
});

let workspaceRoot: string;
let mod: typeof import('./separated-voices.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'castwright-separated-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  mod = await import('./separated-voices.js');
});
afterEach(() => {
  statFault.code = null;
});
afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const recordPath = (u: string) => join(workspaceRoot, 'voices', 'separated', u);

describe('separated-voices', () => {
  it('records a uuid as one empty file, reads it back, and forgets it', async () => {
    expect(await mod.isSeparatedVoice('uA')).toBe(false);
    await mod.recordSeparatedVoice('uA');
    expect(existsSync(recordPath('uA'))).toBe(true);
    expect(await mod.isSeparatedVoice('uA')).toBe(true);
    expect(await mod.isSeparatedVoice('uB')).toBe(false);
    await mod.forgetSeparatedVoice('uA');
    expect(existsSync(recordPath('uA'))).toBe(false);
    expect(await mod.isSeparatedVoice('uA')).toBe(false);
  });

  it('reads a record a previous process wrote (nothing is cached in memory)', async () => {
    mkdirSync(join(workspaceRoot, 'voices', 'separated'), { recursive: true });
    writeFileSync(recordPath('uPrev'), '');
    expect(await mod.isSeparatedVoice('uPrev')).toBe(true);
  });

  it('recording twice is idempotent; forgetting an absent record does not throw', async () => {
    await mod.recordSeparatedVoice('uTwice');
    await mod.recordSeparatedVoice('uTwice');
    expect(await mod.isSeparatedVoice('uTwice')).toBe(true);
    await expect(mod.forgetSeparatedVoice('uNever')).resolves.toBeUndefined();
  });

  it('fails closed: a record that cannot be read (not ENOENT) counts as present', async () => {
    statFault.code = 'EACCES';
    expect(await mod.isSeparatedVoice('uUnreadable')).toBe(true);
    statFault.code = 'ENOENT';
    expect(await mod.isSeparatedVoice('uUnreadable')).toBe(false);
  });

  it('review pass 4: a stamped record is "own" only for the book and edit epoch it names', async () => {
    const own = { bookId: 'b1', editEpoch: 'e1' };
    await mod.recordSeparatedVoice('uStamped', own);
    expect(await mod.isSeparatedVoice('uStamped')).toBe(true); // every other reader still sees a record
    expect(await mod.isOwnSeparatedVoice('uStamped', own)).toBe(true);
    expect(await mod.isOwnSeparatedVoice('uStamped', { bookId: 'b2', editEpoch: 'e1' })).toBe(false);
    expect(await mod.isOwnSeparatedVoice('uStamped', { bookId: 'b1', editEpoch: 'e2' })).toBe(false);
  });

  it('review pass 4: an empty ("Don\'t reuse"), absent or unparseable record is never own', async () => {
    const own = { bookId: 'b1', editEpoch: '' };
    await mod.recordSeparatedVoice('uEmpty');
    expect(await mod.isOwnSeparatedVoice('uEmpty', own)).toBe(false);
    expect(await mod.isOwnSeparatedVoice('uAbsentOwn', own)).toBe(false);
    writeFileSync(recordPath('uGarbage'), '{not json');
    expect(await mod.isOwnSeparatedVoice('uGarbage', own)).toBe(false);
    expect(await mod.isSeparatedVoice('uGarbage')).toBe(true);
  });

  it('PR #4109 pass 3: only an empty record or a declined stamp is a "Don\'t reuse" voice', async () => {
    await mod.recordSeparatedVoice('uDecl');
    expect(mod.isDeclineSeparatedVoiceSync('uDecl', false)).toBe(true);
    await mod.recordSeparatedVoice('uOwn', { bookId: 'b1', editEpoch: 'e1' });
    expect(mod.isDeclineSeparatedVoiceSync('uOwn', false)).toBe(false);
    expect(mod.isDeclineSeparatedVoiceSync('uOwn', true)).toBe(true); // a legacy stamp a decliner holds
    expect(mod.isDeclineSeparatedVoiceSync('uNone', true)).toBe(false);
    writeFileSync(recordPath('uJunk'), '{not json');
    expect(mod.isDeclineSeparatedVoiceSync('uJunk', false)).toBe(true); // fails closed
  });

  it('PR #4109 pass 3: marking a decline flags a stamp (still own), writes an absent record, and undoes', async () => {
    const own = { bookId: 'b1', editEpoch: 'e1' };
    await mod.recordSeparatedVoice('uMark', own);
    const undo = await mod.markDeclineSeparatedVoice('uMark');
    expect(mod.isDeclineSeparatedVoiceSync('uMark', false)).toBe(true);
    expect(await mod.isOwnSeparatedVoice('uMark', own)).toBe(true);
    await undo!();
    expect(mod.isDeclineSeparatedVoiceSync('uMark', false)).toBe(false);
    expect(await mod.isOwnSeparatedVoice('uMark', own)).toBe(true);

    const undoNew = await mod.markDeclineSeparatedVoice('uFresh');
    expect(mod.isDeclineSeparatedVoiceSync('uFresh', false)).toBe(true);
    await undoNew!();
    expect(existsSync(recordPath('uFresh'))).toBe(false);

    await mod.recordSeparatedVoice('uAlready');
    expect(await mod.markDeclineSeparatedVoice('uAlready')).toBeUndefined();
  });

  it('#6677: a record hidden for one look is flagged, not overwritten', async () => {
    const own = { bookId: 'b1', editEpoch: 'e1' };
    await mod.recordSeparatedVoice('uHidden', own);
    readFault.once = true;
    await mod.markDeclineSeparatedVoice('uHidden');
    expect(readFault.once).toBe(false); // the fault fired
    expect(await mod.isOwnSeparatedVoice('uHidden', own)).toBe(true);
    expect(mod.isDeclineSeparatedVoiceSync('uHidden', false)).toBe(true);
  });

  it('#4104: an unconfirmed record for a book with no bookId is an unnamed stamp, not a "Don\'t reuse" one', async () => {
    await mod.recordSeparatedVoice('uUnnamed', mod.UNNAMED_OWN_STAMP);
    expect(await mod.isSeparatedVoice('uUnnamed')).toBe(true); // every other reader still sees a record
    expect(mod.isDeclineSeparatedVoiceSync('uUnnamed', false)).toBe(false);
    expect(mod.isDeclineSeparatedVoiceSync('uUnnamed', true)).toBe(true); // a decline-marked row on it
    expect(await mod.isOwnSeparatedVoice('uUnnamed', { bookId: 'b1', editEpoch: '' })).toBe(false);
    const undo = await mod.markDeclineSeparatedVoice('uUnnamed'); // a later decline flags it like any stamp
    expect(mod.isDeclineSeparatedVoiceSync('uUnnamed', false)).toBe(true);
    await undo!();
    expect(mod.isDeclineSeparatedVoiceSync('uUnnamed', false)).toBe(false);
  });
  it('a uuid cannot name a path outside the record folder', async () => {
    await mod.recordSeparatedVoice('../escape').catch(() => {}); // refused or sanitised, never outside
    expect(existsSync(join(workspaceRoot, 'voices', 'escape'))).toBe(false);
  });
});
