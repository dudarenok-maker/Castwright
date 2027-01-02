/* #4031 Task 8 - the jobs' locked cast I/O. Real files in a temp workspace; the
   cast and book locks are wrapped (not replaced) so a test can see WHICH lock a
   write ran under and inject an acquisition timeout. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin } from 'node:path';

const hooks = vi.hoisted(() => ({
  castFault: null as unknown,
  fingerprintFault: false,
  editsWriteFault: null as Error | null,
  castDepth: 0,
  maxCastDepth: 0,
  bookLockCastDepths: [] as number[],
  libraryProvenance: null as 'cloned' | 'designed' | null,
  /* The next read of this path fails (one look): no file, or `hideCode`. */
  hideOnce: null as string | null,
  hideCode: 'ENOENT',
  /* Every rename from or onto this path fails. */
  renameFault: null as string | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const readFile = async (...a: Parameters<typeof actual.readFile>) => {
    if (a[0] === hooks.hideOnce) {
      hooks.hideOnce = null;
      throw Object.assign(new Error(`${hooks.hideCode}: injected`), { code: hooks.hideCode });
    }
    return actual.readFile(...a);
  };
  const rename = async (...a: Parameters<typeof actual.rename>) => {
    if (hooks.renameFault && [a[0], a[1]].includes(hooks.renameFault)) {
      throw Object.assign(new Error('injected rename fault'), { code: 'EINVAL' });
    }
    return actual.rename(...a);
  };
  return { ...actual, readFile, rename, default: { ...actual, readFile, rename } };
});

vi.mock('./cast-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cast-lock.js')>();
  return {
    ...actual,
    withCastLock: async <T>(bookDir: string, fn: () => Promise<T>): Promise<T> => {
      if (hooks.castFault) throw hooks.castFault;
      return actual.withCastLock(bookDir, async () => {
        hooks.castDepth++;
        hooks.maxCastDepth = Math.max(hooks.maxCastDepth, hooks.castDepth);
        try {
          return await fn();
        } finally {
          hooks.castDepth--;
        }
      });
    },
  };
});

/* #5858 - the stale-link prune reads a linked copy's library manifest; `null` = no entry. */
vi.mock('./voice-library.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./voice-library.js')>();
  return {
    ...actual,
    readEntry: async (uuid: string) =>
      hooks.libraryProvenance
        ? ({ voiceUuid: uuid, name: 'copy', provenance: hooks.libraryProvenance } as unknown as Awaited<
            ReturnType<typeof actual.readEntry>
          >)
        : null,
  };
});

vi.mock('./cast-fingerprint.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cast-fingerprint.js')>();
  return {
    ...actual,
    readJsonWithStatus: async (path: string) =>
      hooks.fingerprintFault
        ? { value: null, status: actual.UNREADABLE }
        : actual.readJsonWithStatus(path),
  };
});

vi.mock('./ordered-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ordered-write.js')>();
  return {
    ...actual,
    writeJsonAtomicOrdered: async (path: string, value: unknown) => {
      if (hooks.editsWriteFault && path.endsWith('manuscript-edits.json')) throw hooks.editsWriteFault;
      return actual.writeJsonAtomicOrdered(path, value);
    },
  };
});

vi.mock('./book-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./book-lock.js')>();
  return {
    ...actual,
    withBookLock: async <T>(bookId: string, fn: () => Promise<T>): Promise<T> => {
      hooks.bookLockCastDepths.push(hooks.castDepth);
      return actual.withBookLock(bookId, fn);
    },
  };
});

import {
  allowRunWithoutSavedVoices,
  materialisePriorAtRunStart,
  persistPlannedCast,
  PriorCastUnreadableError,
  readPriorCastLockFree,
  writePlanSnapshot,
} from './analysis-cast-io.js';
import { LockAcquisitionTimeoutError } from './file-lock.js';
import { beginRunEpoch, runWithRunEpoch } from '../store/analysis-run-epoch.js';
import { withBookLock } from './book-lock.js';
import { castJsonPath, castReuseCarryoverJsonPath, manuscriptEditsJsonPath } from './paths.js';
import { castIdHistoryPath, loadCastIdHistoryWithStatus } from '../store/cast-id-history.js';
import { loadStoredSuggestions } from '../store/cast-merge-suggestions.js';
import { userOwnedFingerprint } from '../store/plan-overlay.js';
import type {
  MatchDecision,
  MatchPlan,
  RunAddedLedger,
  StoredSuggestion,
} from '../store/reanalysis-types.js';
import { castMergeSuggestionsJsonPath } from './paths.js';

const BOOK_ID = 'bk-1';

let workspaceRoot: string;
let bookDir: string;

type Row = { id: string } & Record<string, unknown>;

const row = (id: string, name: string, extra: Record<string, unknown> = {}): Row => ({
  id,
  name,
  role: 'secondary',
  color: 'halloran',
  lines: 1,
  scenes: 1,
  ...extra,
});
const roster = (...rows: Row[]): any[] => rows;
const sentences = (...ids: Array<string | [string, number]>): any[] =>
  ids.map((id, i) => {
    const [characterId, chapterId] = Array.isArray(id) ? id : [id, 1];
    return { characterId, chapterId, text: `line ${i}` };
  });

const join = (rawId: string, priorId: string, tier = 'id'): MatchDecision =>
  ({ kind: 'join', rawId, priorId, tier }) as MatchDecision;
const fresh = (rawId: string, id = rawId, suggest: string[] = []): MatchDecision => ({
  kind: 'new',
  rawId,
  id,
  minted: id !== rawId,
  suggest,
  inheritedDeclines: [],
});
const planOf = (...ds: MatchDecision[]): MatchPlan => ({
  version: 1,
  runToken: 'tok',
  decisions: Object.fromEntries(ds.map((d) => [d.rawId, d])),
});
const sug = (newRow: string, candidate: string): StoredSuggestion => ({
  sourceId: newRow,
  targetId: candidate,
  a: newRow < candidate ? newRow : candidate,
  b: newRow < candidate ? candidate : newRow,
  reason: 'same name',
  origin: 'plan',
  newRow,
  candidate,
});

const writeCast = (rows: Row[]): void =>
  writeFileSync(castJsonPath(bookDir), JSON.stringify({ characters: rows }));
const readCast = (): Row[] => JSON.parse(readFileSync(castJsonPath(bookDir), 'utf8')).characters;
const writeHistory = (h: Record<string, unknown>): void =>
  writeFileSync(castIdHistoryPath(bookDir), JSON.stringify({ schema: 1, supersededBy: {}, ...h }));
const writeSuggestions = (s: StoredSuggestion[]): void =>
  writeFileSync(castMergeSuggestionsJsonPath(bookDir), JSON.stringify({ suggestions: s }));
const ids = (rows: Array<{ id: string }>): string[] => rows.map((r) => r.id);

beforeEach(() => {
  workspaceRoot = mkdtempSync(pathJoin(tmpdir(), 'analysis-cast-io-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  bookDir = pathJoin(workspaceRoot, 'books', 'A', 'Standalones', 'Book');
  mkdirSync(pathJoin(bookDir, '.audiobook'), { recursive: true });
  hooks.castFault = null;
  hooks.libraryProvenance = null;
  hooks.hideOnce = null;
  hooks.hideCode = 'ENOENT';
  hooks.renameFault = null;
  hooks.fingerprintFault = false;
  hooks.editsWriteFault = null;
  hooks.castDepth = 0;
  hooks.maxCastDepth = 0;
  hooks.bookLockCastDepths = [];
});

afterEach(() => {
  rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('materialisePriorAtRunStart', () => {
  const base = { staleLinkKeys: new Map<string, never>(), runOwnedIds: new Set<string>(), ledger: {} as RunAddedLedger };

  it('A16: a carryover is written to cast.json at run start with ids, names, aliases and voices; its dismissal records stay readable', async () => {
    writeFileSync(
      castReuseCarryoverJsonPath(bookDir),
      JSON.stringify({
        characters: [
          row('olga', 'Ольга', {
            aliases: ['Оля'],
            voiceId: 'v_olga',
            voiceState: 'locked',
            overrideTtsVoices: { qwen: { name: 'q-olga' } },
          }),
        ],
      }),
    );
    writeHistory({ notSamePerson: [{ a: 'olga', b: 'olya', at: '2026-11-01T00:00:00.000Z' }] });

    const out = await materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base });

    expect(out.source).toBe('carryover');
    const [olga] = readCast();
    expect(olga).toMatchObject({
      id: 'olga',
      name: 'Ольга',
      aliases: ['Оля'],
      voiceId: 'v_olga',
      voiceState: 'locked',
      overrideTtsVoices: { qwen: { name: 'q-olga' } },
    });
    // The re-read the later snapshots do now has a file to read.
    expect((await readPriorCastLockFree(bookDir)).source).toBe('cast');
    // The dismissal record lives in cast-id-history, which this write never touches.
    const history = await loadCastIdHistoryWithStatus(bookDir);
    expect(history.status).toBe('ok');
    expect(history.history.notSamePerson).toEqual([{ a: 'olga', b: 'olya', at: '2026-11-01T00:00:00.000Z' }]);
    expect(hooks.maxCastDepth).toBe(1);
  });

  it.each(['ENOENT', 'EBUSY'])('#6862: a history that fails one look (%s) keeps two dismissed same-named rows apart', async (code) => {
    writeCast([row('ann-1', 'Ann Lee', { voiceUuid: 'U1' }), row('ann-2', 'Ann Lee', { voiceUuid: 'U2' })]);
    writeHistory({ notSamePerson: [{ a: 'ann-1', b: 'ann-2', at: '2026-11-01T00:00:00.000Z' }] });
    Object.assign(hooks, { hideOnce: castIdHistoryPath(bookDir), hideCode: code });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base });
    } finally {
      warn.mockRestore();
    }
    expect(hooks.hideOnce).toBeNull();
    expect(readCast().map((c) => [c.id, c.voiceUuid])).toEqual([
      ['ann-1', 'U1'],
      ['ann-2', 'U2'],
    ]);
  });

  it('the heal is written to cast.json, so a re-read does not undo it', async () => {
    writeCast([
      row('anton', 'Антон', { voiceState: 'tuned', voiceUuid: 'U1', lines: 40 }),
      row('антон', 'Антон', { voiceState: 'generated', lines: 2 }),
    ]);

    const out = await materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base });

    expect(out.healRetirements).toEqual([{ from: 'антон', to: 'anton' }]);
    expect(ids(out.prior)).toEqual(['anton']);
    expect(ids(readCast())).toEqual(['anton']);
    expect(ids((await readPriorCastLockFree(bookDir)).rows)).toEqual(['anton']);
  });

  it('the heal reads the open suggestions inside the lock and skips a pair that has one', async () => {
    writeCast([row('anton', 'Антон'), row('антон', 'Антон')]);
    writeSuggestions([sug('anton', 'антон')]);
    const out = await materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base });
    expect(out.healRetirements).toEqual([]);
    expect(ids(readCast())).toEqual(['anton', 'антон']);
  });

  it('an unreadable suggestions file disables the heal for the run instead of failing it', async () => {
    writeCast([row('anton', 'Антон'), row('антон', 'Антон')]);
    writeFileSync(castMergeSuggestionsJsonPath(bookDir), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const out = await materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base });
      expect(out.healRetirements).toEqual([]);
      expect(ids(readCast())).toEqual(['anton', 'антон']);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  describe('#6889: rows of different earlier entries, and a known gender', () => {
    const linked = (id: string, from: string, over: Record<string, unknown> = {}): Row =>
      row(id, 'Ann Lee', { matchedFrom: { bookId: from, characterId: id }, voiceUuid: `u-${id}`, ...over });
    const start = () => materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base });
    const pairs = async () => (await loadStoredSuggestions(bookDir)).map((s) => [s.a, s.b]);

    it('both rows keep their voices, and the book gets one question, however often it runs', async () => {
      writeCast([linked('ann-1', 'A'), linked('ann-2', 'B')]);
      for (let i = 0; i < 3; i++) {
        expect((await start()).healRetirements).toEqual([]);
        expect(readCast().map((c) => c.voiceUuid)).toEqual(['u-ann-1', 'u-ann-2']);
        expect(await pairs()).toEqual([['ann-1', 'ann-2']]);
      }
    });

    it.each([
      ['the app wrote', 'neutral', 'male', 'male'],
      ['the user set', 'female', 'neutral', 'female'],
    ])('a `neutral` that %s: the ledger still tells the app\'s gender from the user\'s', async (_label, wrote, gender, written) => {
      writeCast([row('ann-1', 'Ann Lee', { gender: 'neutral', lines: 9 }), row('ann-2', 'Ann Lee', { gender: 'male' })]);
      const ledger: RunAddedLedger = { 'ann-1': { state: 'added-once', gender: wrote }, 'ann-2': { state: 'added-once', gender: 'male' } };
      const out = await materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base, ledger });
      expect(readCast()).toMatchObject([{ id: 'ann-1', gender }]);
      expect(out.ledger['ann-1']).toEqual({ state: 'added-once', gender: written });
    });

    it('a question that is open already stays as it is', async () => {
      writeCast([linked('ann-1', 'A'), linked('ann-2', 'B')]);
      const open = sug('ann-1', 'ann-2');
      writeSuggestions([open]);
      await start();
      expect(await loadStoredSuggestions(bookDir)).toEqual([open]);
    });

    it('an answered pair is not asked about again', async () => {
      writeCast([linked('ann-1', 'A'), linked('ann-2', 'B')]);
      writeHistory({ notSamePerson: [{ a: 'ann-1', b: 'ann-2', at: '2026-11-01T00:00:00.000Z' }] });
      await start();
      expect(ids(readCast())).toEqual(['ann-1', 'ann-2']);
      expect(await pairs()).toEqual([]);
    });

    it('an unreadable suggestions file: both rows stay, and the file is not replaced', async () => {
      writeCast([linked('ann-1', 'A'), linked('ann-2', 'B')]);
      writeFileSync(castMergeSuggestionsJsonPath(bookDir), '{ not json');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await start();
      } finally {
        warn.mockRestore();
      }
      expect(ids(readCast())).toEqual(['ann-1', 'ann-2']);
      expect(readFileSync(castMergeSuggestionsJsonPath(bookDir), 'utf8')).toBe('{ not json');
    });

    it('a write of the question that fails leaves the run and the cast as they are; the next run asks', async () => {
      writeCast([linked('ann-1', 'A'), linked('ann-2', 'B')]);
      hooks.renameFault = castMergeSuggestionsJsonPath(bookDir);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await start();
        expect(warn).toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        hooks.renameFault = null;
      }
      expect(ids(readCast())).toEqual(['ann-1', 'ann-2']);
      expect(await pairs()).toEqual([]);
      await start();
      expect(await pairs()).toEqual([['ann-1', 'ann-2']]);
    });

    it.each([
      ['no audio', 'female', null],
      ['audio of the dropped row', 'neutral', { chapterId: 1, segments: [{ characterId: 'ann-2', sentenceIds: [1] }] }],
      ['a segments file that cannot be read', 'neutral', '{ not json'],
      ['audio of somebody else', 'female', { chapterId: 1, segments: [{ characterId: 'bo', sentenceIds: [1] }] }],
    ])('with %s the joined row ends up %s', async (_label, gender, segments) => {
      writeCast([row('ann-1', 'Ann Lee', { gender: 'neutral', lines: 9 }), row('ann-2', 'Ann Lee', { gender: 'female' })]);
      if (segments) {
        mkdirSync(pathJoin(bookDir, 'audio'));
        writeFileSync(
          pathJoin(bookDir, 'audio', '01-one.segments.json'),
          typeof segments === 'string' ? segments : JSON.stringify(segments),
        );
      }
      await start();
      expect(readCast().map((c) => [c.id, c.gender])).toEqual([['ann-1', gender]]);
    });
  });

  describe('#7033: two rows of one name with different voices', () => {
    const start = () => materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base });
    const voiced = () => ['ann-1', 'ann-2'].map((id) => row(id, 'Ann Lee', { voiceUuid: `u-${id}`, lines: 3 }));
    const pairs = async () => (await loadStoredSuggestions(bookDir)).map((s) => [s.a, s.b]);

    it('both keep everything, and the book gets one question, however often it runs', async () => {
      writeCast(voiced());
      for (let i = 0; i < 3; i++) {
        expect((await start()).healRetirements).toEqual([]);
        expect(readCast()).toEqual(voiced());
        expect(await pairs()).toEqual([['ann-1', 'ann-2']]);
      }
    });

    it('two with one voice and a third: one question, not one for the row that was joined', async () => {
      writeCast([...voiced(), { ...voiced()[0], id: 'ann-3', lines: 1 }]);
      await start();
      expect(ids(readCast())).toEqual(['ann-1', 'ann-2']);
      expect(await pairs()).toEqual([['ann-1', 'ann-2']]);
    });
  });

  it('writes nothing when there is nothing to change', async () => {
    writeCast([row('alice', 'Alice')]);
    const before = readFileSync(castJsonPath(bookDir), 'utf8');
    await materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base });
    expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(before);
  });

  /* #5858 - a pre-#5856 row holding a linked copy of a CLONED library voice keeps its voice
     fields when its link goes stale, and the relabel never reaches cast.json. */
  it('#5858: a stale link on a linked copy of a cloned voice keeps the voice fields, slot still designed on disk', async () => {
    hooks.libraryProvenance = 'cloned';
    writeCast([
      row('narrator', 'Narrator', {
        voiceId: 'old',
        voiceState: 'reused',
        ttsEngine: 'qwen',
        voiceUuid: 'copy-uuid',
        voiceStyle: 'a warm voice',
        overrideTtsVoices: { qwen: { name: 'qwen-lib-copy', libraryUuid: 'lib-copy', provenance: 'designed' } },
        matchedFrom: { bookId: 'old-book', characterId: 'narrator' },
      }),
    ]);
    await materialisePriorAtRunStart({
      bookDir,
      bookId: BOOK_ID,
      ...base,
      staleLinkKeys: new Map([['narrator\u0000old-book', { otherLanguage: true as const }]]),
    });
    const [written] = readCast();
    expect(written.matchedFrom).toBeUndefined();
    expect(written.voiceState).toBe('generated');
    expect(written.voiceId).toBe('narrator');
    expect(written.ttsEngine).toBe('qwen');
    expect(written.voiceUuid).toBe('copy-uuid');
    expect(written.voiceStyle).toBe('a warm voice');
    expect((written.overrideTtsVoices as { qwen: { provenance: string } }).qwen.provenance).toBe('designed');
  });

  it('R1: a run-added row the stale-link prune touches is compared first, then its fingerprint refreshed', async () => {
    const linked = row('narrator', 'Narrator', {
      voiceId: 'narrator',
      voiceState: 'reused',
      matchedFrom: { bookId: 'old-book', characterId: 'narrator' },
    });
    writeCast([linked]);
    const ledger: RunAddedLedger = { narrator: { state: 'run-owned', fp: userOwnedFingerprint(linked) } };
    const out = await materialisePriorAtRunStart({
      bookDir,
      bookId: BOOK_ID,
      ...base,
      staleLinkKeys: new Map([['narrator\u0000old-book', { otherLanguage: true as const }]]),
      ledger,
    });
    const [written] = readCast();
    expect(written.matchedFrom).toBeUndefined();
    expect(out.ledger.narrator).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(written) });
  });

  it('R1: a run-added row the user changed since the job last wrote it becomes added-once', async () => {
    const original = row('narrator', 'Narrator', {
      voiceState: 'reused',
      matchedFrom: { bookId: 'old-book', characterId: 'narrator' },
    });
    const ledger: RunAddedLedger = { narrator: { state: 'run-owned', fp: userOwnedFingerprint(original) } };
    writeCast([{ ...original, voiceId: 'user-picked' }]);
    const out = await materialisePriorAtRunStart({
      bookDir,
      bookId: BOOK_ID,
      ...base,
      staleLinkKeys: new Map([['narrator\u0000old-book', { otherLanguage: true as const }]]),
      ledger,
    });
    expect(out.ledger.narrator).toEqual({ state: 'added-once' });
  });
});

describe('writePlanSnapshot', () => {
  const alice = row('alice', 'Alice');
  const bob = row('bob', 'Bob');
  const carl = row('carl', 'Carl');
  const dina = row('dina', 'Dina');
  const snapshotPlan = (): MatchPlan =>
    planOf(join('alice', 'alice'), join('bob', 'bob'), join('carl', 'carl'), fresh('dina', 'dina', ['carl']));

  it('Q3: the Phase-0b snapshot writes the plan\'s suggestions', async () => {
    writeCast([alice, carl]);
    const out = await writePlanSnapshot({
      bookDir,
      bookId: BOOK_ID,
      roster: roster(alice, carl, dina),
      plan: snapshotPlan(),
      ledger: {},
      runSuggestions: [sug('dina', 'carl')],
    });
    expect(ids(readCast())).toEqual(['alice', 'carl', 'dina']);
    expect((await loadStoredSuggestions(bookDir)).map((s) => [s.a, s.b])).toEqual([['carl', 'dina']]);
    expect(out.addedPairs).toEqual([['carl', 'dina']]);
    expect(out.ledger.dina?.state).toBe('run-owned');
  });

  it('A13: a merge and a dismissal made after the plan survive the next snapshot', async () => {
    writeCast([alice, bob, carl]);
    const r = roster(alice, bob, carl, dina);
    const first = await writePlanSnapshot({
      bookDir,
      bookId: BOOK_ID,
      roster: r,
      plan: snapshotPlan(),
      ledger: {},
      runSuggestions: [sug('dina', 'carl')],
    });
    expect(ids(readCast())).toEqual(['alice', 'bob', 'carl', 'dina']);

    // The user merges bob into alice and dismisses carl/dina, mid-run.
    writeCast([
      { ...alice, aliases: ['Bobby'] },
      { ...carl, notLinkedTo: [{ bookId: BOOK_ID, characterId: 'dina' }] },
      readCast().find((c) => c.id === 'dina') as Row,
    ]);
    writeHistory({
      supersededBy: { bob: 'alice' },
      notSamePerson: [{ a: 'carl', b: 'dina', at: '2026-11-01T00:00:00.000Z' }],
    });
    writeSuggestions([]);

    const second = await writePlanSnapshot({
      bookDir,
      bookId: BOOK_ID,
      roster: r,
      plan: first.plan,
      ledger: first.ledger,
      runSuggestions: [sug('dina', 'carl')],
    });

    const cast = readCast();
    expect(ids(cast)).toEqual(['alice', 'carl', 'dina']); // bob is not re-added
    expect(cast.find((c) => c.id === 'alice')?.aliases).toEqual(expect.arrayContaining(['Bobby', 'Bob']));
    expect(cast.find((c) => c.id === 'carl')?.notLinkedTo).toEqual([{ bookId: BOOK_ID, characterId: 'dina' }]);
    expect(await loadStoredSuggestions(bookDir)).toEqual([]); // the dismissed pair is not re-suggested
    expect(second.addedPairs).toEqual([]);
    expect(hooks.maxCastDepth).toBe(1);
  });

  it('item 12: a snapshot re-mints a new id that went live on disk', async () => {
    // A route created `wren` after the plan chose to keep that raw id for a new row.
    writeCast([row('wren', 'Wren', { voiceId: 'user-voice' })]);
    const out = await writePlanSnapshot({
      bookDir,
      bookId: BOOK_ID,
      roster: roster(row('wren', 'Wren the Fresh')),
      plan: planOf(fresh('wren')),
      ledger: {},
      runSuggestions: [],
    });
    expect(out.idMap).toEqual({ wren: 'wren-n1' });
    expect(out.plan.decisions.wren).toMatchObject({ kind: 'new', id: 'wren-n1', minted: true });
    const cast = readCast();
    expect(ids(cast)).toEqual(['wren', 'wren-n1']);
    expect(cast[0]).toMatchObject({ name: 'Wren', voiceId: 'user-voice' }); // the live row is untouched
    expect(out.ledger['wren-n1']?.state).toBe('run-owned');
    expect(out.ledger.wren).toBeUndefined();
  });

  it('item 12: the re-minted id also follows the run\'s suggestions', async () => {
    writeCast([row('wren', 'Wren'), carl]);
    await writePlanSnapshot({
      bookDir,
      bookId: BOOK_ID,
      roster: roster(row('wren', 'Wren the Fresh')),
      plan: planOf(fresh('wren', 'wren', ['carl'])),
      ledger: {},
      runSuggestions: [sug('wren', 'carl')],
    });
    expect((await loadStoredSuggestions(bookDir)).map((s) => [s.a, s.b])).toEqual([['carl', 'wren-n1']]);
  });

  it('R2: a stopped main run\'s row the snapshot rewrites is compared, then refreshed, in mainLedger', async () => {
    writeCast([alice]);
    const mainLedger: RunAddedLedger = { alice: { state: 'run-owned', fp: userOwnedFingerprint(alice) } };
    const out = await writePlanSnapshot({
      bookDir,
      bookId: BOOK_ID,
      roster: roster(row('alice', 'Alice', { aliases: ['Al'] })),
      plan: planOf(join('alice', 'alice')),
      ledger: {},
      runSuggestions: [],
      mainLedger,
    });
    const [written] = readCast();
    expect(written.aliases).toEqual(['Al']);
    expect(out.mainLedger?.alice).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(written) });
  });

  it('R2: a main-run row the user changed since the main job wrote it becomes added-once', async () => {
    writeCast([{ ...alice, voiceId: 'user-picked' }]);
    const mainLedger: RunAddedLedger = { alice: { state: 'run-owned', fp: userOwnedFingerprint(alice) } };
    const out = await writePlanSnapshot({
      bookDir,
      bookId: BOOK_ID,
      roster: roster(row('alice', 'Alice', { aliases: ['Al'] })),
      plan: planOf(join('alice', 'alice')),
      ledger: {},
      runSuggestions: [],
      mainLedger,
    });
    expect(out.mainLedger?.alice).toEqual({ state: 'added-once' });
  });

  it.each([
    ['no audio', 'female', null],
    ['audio of the character', 'neutral', 'alice'],
  ])('#6889: a run-added `neutral` row, with %s, is written as %s', async (_label, gender, heard) => {
    const neutral = { ...alice, gender: 'neutral' };
    writeCast([neutral]);
    if (heard) {
      mkdirSync(pathJoin(bookDir, 'audio'));
      writeFileSync(
        pathJoin(bookDir, 'audio', '01-one.segments.json'),
        JSON.stringify({ chapterId: 1, segments: [{ characterId: heard, sentenceIds: [1] }] }),
      );
    }
    await writePlanSnapshot({
      bookDir,
      bookId: BOOK_ID,
      roster: roster({ ...alice, gender: 'female' }),
      plan: planOf(fresh('alice')),
      ledger: { alice: { state: 'run-owned', fp: userOwnedFingerprint(neutral) } },
      runSuggestions: [],
    });
    expect(readCast().map((c) => [c.id, c.gender])).toEqual([['alice', gender]]);
  });

  it('without a mainLedger it returns none', async () => {
    writeCast([alice]);
    const out = await writePlanSnapshot({
      bookDir,
      bookId: BOOK_ID,
      roster: roster(alice),
      plan: planOf(join('alice', 'alice')),
      ledger: {},
      runSuggestions: [],
    });
    expect(out.mainLedger).toBeUndefined();
  });
});

describe('persistPlannedCast', () => {
  const persistArgs = (over: Partial<Parameters<typeof persistPlannedCast>[0]> = {}) => ({
    bookDir,
    bookId: BOOK_ID,
    plan: planOf(join('olya', 'olga', 'name')),
    roster: roster(row('olga', 'Ольга')),
    sentences: sentences('olga'),
    ledger: {} as RunAddedLedger,
    runSuggestions: [] as StoredSuggestion[],
    runAddedPairs: [] as Array<[string, string]>,
    driftRefused: false,
    ...over,
  });

  it('the persist takes the book lock inside the cast lock and records no retirement under it', async () => {
    writeCast([row('olga', 'Ольга')]);
    const out = await persistPlannedCast(persistArgs());
    expect(hooks.bookLockCastDepths.length).toBeGreaterThan(0);
    expect(hooks.bookLockCastDepths.every((d) => d === 1)).toBe(true);
    expect(hooks.maxCastDepth).toBe(1);
    // The join's retirement is RETURNED for the caller to record after the lock;
    // nothing wrote cast-id-history.json here.
    expect(out.retirements).toEqual([{ from: 'olya', to: 'olga' }]);
    expect(existsSync(castIdHistoryPath(bookDir))).toBe(false);
  });

  it('a cast-lock timeout on the persist surfaces as LockAcquisitionTimeoutError', async () => {
    writeCast([row('olga', 'Ольга')]);
    const before = readFileSync(castJsonPath(bookDir), 'utf8');
    hooks.castFault = new LockAcquisitionTimeoutError('cast-key', 10);
    await expect(persistPlannedCast(persistArgs())).rejects.toBeInstanceOf(LockAcquisitionTimeoutError);
    expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(before);
  });

  it('A24: a drift-refused persist writes edits only and removes the run\'s added pairs', async () => {
    writeCast([row('alice', 'Alice'), row('carl', 'Carl')]);
    const castBefore = readFileSync(castJsonPath(bookDir), 'utf8');
    writeSuggestions([sug('alice', 'carl'), sug('alice', 'zed')]);
    await persistPlannedCast(
      persistArgs({
        plan: planOf(join('alice', 'alice'), join('carl', 'carl')),
        roster: roster(row('alice', 'Alice'), row('carl', 'Carl')),
        sentences: sentences('alice', 'carl'),
        runAddedPairs: [['alice', 'carl']],
        driftRefused: true,
      }),
    );
    expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(castBefore);
    const edits = JSON.parse(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8'));
    expect(edits.sentences.map((s: { characterId: string }) => s.characterId)).toEqual(['alice', 'carl']);
    expect((await loadStoredSuggestions(bookDir)).map((s) => [s.a, s.b])).toEqual([['alice', 'zed']]);
  });

  it('a drift-refused persist still reroutes a target the user deleted', async () => {
    writeCast([row('char-narrator', 'Narrator'), row('alice', 'Alice')]);
    const out = await persistPlannedCast(
      persistArgs({
        plan: planOf(join('alice', 'alice'), join('bob', 'bob')),
        roster: roster(row('alice', 'Alice'), row('bob', 'Bob')),
        sentences: sentences('alice', 'bob'),
        driftRefused: true,
      }),
    );
    expect(out.deletedTargets).toEqual(['bob']);
    const edits = JSON.parse(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8'));
    expect(edits.sentences[1]).toMatchObject({ characterId: 'char-narrator', priorCharacterId: 'bob' });
  });

  it('D1: a drift-refused persist appends the narrator row the cast lacks and nothing else (#4100)', async () => {
    const alice = row('alice', 'Alice', { voice: 'va' });
    writeCast([alice]);
    const ledger = {} as RunAddedLedger;
    const out = await persistPlannedCast(
      persistArgs({
        plan: planOf(join('narrator', 'narrator'), join('alice', 'alice')),
        roster: roster(row('narrator', 'Narrator'), row('alice', 'Alice')),
        sentences: sentences('narrator', 'narrator', 'alice', 'alice'),
        ledger,
        driftRefused: true,
      }),
    );
    const cast = readCast();
    expect(cast).toHaveLength(2);
    expect(cast[0]).toEqual(alice);
    expect(cast[1]).toMatchObject({ id: 'narrator', lines: 2, scenes: 1 });
    expect(out.ledger).toBe(ledger);
    expect(out.retirements).toEqual([]);
    const edits = JSON.parse(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8'));
    expect(edits.sentences.slice(0, 2)).toEqual([
      expect.objectContaining({ characterId: 'narrator' }),
      expect.objectContaining({ characterId: 'narrator' }),
    ]);
    expect(edits.sentences[0]).not.toHaveProperty('priorCharacterId');
    expect(edits.sentences[1]).not.toHaveProperty('priorCharacterId');
  });

  it('D2: a drift-refused persist with a narrator row already present leaves cast.json byte-for-byte alone', async () => {
    writeCast([row('narrator', 'Narrator'), row('alice', 'Alice')]);
    const before = readFileSync(castJsonPath(bookDir), 'utf8');
    await persistPlannedCast(
      persistArgs({
        plan: planOf(join('narrator', 'narrator'), join('alice', 'alice')),
        roster: roster(row('narrator', 'Narrator'), row('alice', 'Alice')),
        sentences: sentences('narrator', 'narrator', 'alice', 'alice'),
        driftRefused: true,
      }),
    );
    expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(before);
  });

  it('D3: a drift-refused persist re-creates a char-narrator row under its own id', async () => {
    writeCast([row('alice', 'Alice')]);
    await persistPlannedCast(
      persistArgs({
        plan: planOf(join('narrator', 'char-narrator', 'narrator'), join('alice', 'alice')),
        roster: roster(row('narrator', 'Narrator'), row('alice', 'Alice')),
        sentences: sentences('narrator', 'narrator', 'alice', 'alice'),
        driftRefused: true,
      }),
    );
    expect(ids(readCast())).toEqual(['alice', 'char-narrator']);
    const edits = JSON.parse(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8'));
    expect(edits.sentences.slice(0, 2).map((s: { characterId: string }) => s.characterId)).toEqual([
      'char-narrator',
      'char-narrator',
    ]);
  });

  it('D4: a drift-refused persist never appends a non-narrator new row', async () => {
    writeCast([row('narrator', 'Narrator')]);
    const before = readFileSync(castJsonPath(bookDir), 'utf8');
    await persistPlannedCast(
      persistArgs({
        plan: planOf(join('narrator', 'narrator'), fresh('zed')),
        roster: roster(row('narrator', 'Narrator'), row('zed', 'Zed')),
        sentences: sentences('narrator', 'zed'),
        driftRefused: true,
      }),
    );
    expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(before);
  });

  it.each([
    ['joins the one entry of its gender', [], 'pell-f'],
    ['stays a new row when a planned row has that entry', ['pell-f'], null],
  ])('#6893: a row added after Phase 0b %s', async (_label, planned, joined) => {
    const pell = (id: string, gender: string) => row(id, 'Pell Arden', { gender });
    writeCast([pell('pell-m', 'male'), pell('pell-f', 'female')]);
    await persistPlannedCast(
      persistArgs({
        plan: planOf(...planned.map((id) => join('woman-1', id, 'name'))),
        roster: roster(...planned.map((id) => pell(id, 'female')), pell('woman-2', 'female')),
        sentences: sentences(...planned, 'woman-2'),
      }),
    );
    const edits = JSON.parse(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8'));
    const speaker = edits.sentences.at(-1).characterId;
    if (joined) expect(speaker).toBe(joined);
    else expect(['pell-m', 'pell-f']).not.toContain(speaker);
    expect(readCast()).toHaveLength(joined ? 2 : 3);
  });

  it('a bucket row created after Phase 0b persists without a throw', async () => {
    writeCast([row('alice', 'Alice')]);
    const out = await persistPlannedCast(
      persistArgs({
        plan: planOf(join('alice', 'alice')),
        roster: roster(row('alice', 'Alice'), row('unknown-male', 'Unknown male')),
        sentences: sentences('alice', 'unknown-male'),
      }),
    );
    expect(ids(readCast())).toEqual(['alice', 'unknown-male']);
    expect(out.plan.decisions['unknown-male']).toMatchObject({ kind: 'new', id: 'unknown-male' });
  });

  it("PR #4103 pass 2 P2-1: a bucket row whose raw key a merge re-targeted is re-planned under its own id", async () => {
    writeCast([row('alice', 'Alice'), row('lord-vane', 'Lord Vane')]);
    writeHistory({ supersededBy: { 'unknown-male': 'lord-vane' }, supersededByKind: { 'unknown-male': 'user' } });
    const out = await persistPlannedCast(
      persistArgs({
        /* What a merge route's re-target left in a cache (before the route stopped doing it). */
        plan: planOf(join('alice', 'alice'), join('unknown-male', 'lord-vane', 'merge')),
        roster: roster(row('alice', 'Alice'), row('unknown-male', 'Unknown male')),
        sentences: sentences('alice', 'unknown-male', 'unknown-male'),
      }),
    );
    expect(ids(readCast()).sort()).toEqual(['alice', 'lord-vane', 'unknown-male']);
    expect(out.plan.decisions['unknown-male']).toMatchObject({ kind: 'new', id: 'unknown-male' });
    expect(out.sentences.map((s) => s.characterId)).toEqual(['alice', 'unknown-male', 'unknown-male']);
    expect(readCast().find((c) => c.id === 'lord-vane')!.aliases ?? []).toEqual([]);
  });

  it('item 11: a bucket id joins a prior bucket row and keeps its name', async () => {
    writeCast([row('unknown-male', 'Minor men'), row('alice', 'Alice')]);
    await persistPlannedCast(
      persistArgs({
        plan: planOf(join('alice', 'alice')),
        roster: roster(row('alice', 'Alice'), row('unknown-male', 'Unknown male')),
        sentences: sentences('unknown-male'),
      }),
    );
    expect(readCast().find((c) => c.id === 'unknown-male')?.name).toBe('Minor men');
  });

  it('a deleted target reroutes to the book\'s own narrator id, not a hard-coded one', async () => {
    writeCast([row('char-narrator', 'Narrator'), row('alice', 'Alice')]);
    const out = await persistPlannedCast(
      persistArgs({
        plan: planOf(join('narrator', 'char-narrator', 'narrator'), join('alice', 'alice'), join('bob', 'bob')),
        roster: roster(row('narrator', 'Narrator'), row('alice', 'Alice'), row('bob', 'Bob')),
        sentences: sentences('bob', 'alice'),
      }),
    );
    expect(out.deletedTargets).toEqual(['bob']);
    expect(out.sentences[0]).toMatchObject({ characterId: 'char-narrator', priorCharacterId: 'bob' });
    expect(ids(readCast())).not.toContain('bob');
  });

  it('a re-analysis leaves the linked-voice mark of a row unchanged (#6608)', async () => {
    const linkedVoice = {
      from: { bookId: 'b0', characterId: 'wren' },
      voiceUuid: 'u_wren',
      ttsEngine: 'qwen' as const,
      voiceStyle: 'warm, earnest',
      slots: { qwen: { name: 'qwen-u_wren' }, kokoro: { name: 'af_heart' } },
    };
    writeCast([{ ...{
      id: 'wren',
      name: 'Wren',
      role: 'character',
      color: '#abc',
      voiceUuid: 'u_wren',
      ttsEngine: 'qwen',
      voiceStyle: 'warm, earnest',
      matchedFrom: { bookId: 'b0', characterId: 'wren', bookTitle: 'One', confidence: 1 },
      overrideTtsVoices: { qwen: { name: 'qwen-u_wren' }, kokoro: { name: 'af_heart' } },
    }, linkedVoice }]);
    await persistPlannedCast(
      persistArgs({
        plan: planOf(join('wren', 'wren')),
        roster: roster(row('wren', 'Wren')),
        sentences: sentences('wren'),
      }),
    );
    expect(readCast().find((c) => c.id === 'wren')?.linkedVoice).toEqual(linkedVoice);
  });

  describe('the narrator is exempt from rule 13 (#4100)', () => {
    const edits = () =>
      JSON.parse(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8')).sentences as Array<{
        characterId: string;
      }>;

    it('P1 wiped char-narrator: the narrator lines land on the re-created row', async () => {
      writeCast([row('alice', 'Alice')]);
      const out = await persistPlannedCast(
        persistArgs({
          plan: planOf(join('narrator', 'char-narrator', 'narrator'), join('alice', 'alice')),
          roster: roster(row('narrator', 'Narrator'), row('alice', 'Alice')),
          sentences: sentences('narrator', 'narrator', 'alice'),
        }),
      );
      const cast = readCast();
      expect(ids(cast).sort()).toEqual(['alice', 'char-narrator']);
      expect(cast.find((c) => c.id === 'char-narrator')?.lines).toBe(2);
      expect(out.sentences.map((s) => s.characterId)).toEqual(['char-narrator', 'char-narrator', 'alice']);
      expect(out.sentences.some((s) => 'priorCharacterId' in s && s.priorCharacterId)).toBe(false);
      expect(out.deletedTargets).toEqual([]);
      expect(edits().map((s) => s.characterId)).toEqual(out.sentences.map((s) => s.characterId));
    });

    it('P2 wiped narrator (same id): the row comes back and keeps its lines', async () => {
      writeCast([row('alice', 'Alice')]);
      const out = await persistPlannedCast(
        persistArgs({
          plan: planOf(join('narrator', 'narrator'), join('alice', 'alice')),
          roster: roster(row('narrator', 'Narrator'), row('alice', 'Alice')),
          sentences: sentences('narrator', 'narrator', 'alice'),
        }),
      );
      expect(readCast().find((c) => c.id === 'narrator')?.lines).toBe(2);
      expect(out.sentences.map((s) => s.characterId)).toEqual(['narrator', 'narrator', 'alice']);
      expect(out.sentences.some((s) => 'priorCharacterId' in s && s.priorCharacterId)).toBe(false);
      expect(out.deletedTargets).toEqual([]);
    });

    it('P3 another row deleted too: only the non-narrator row is a deleted target', async () => {
      writeCast([row('alice', 'Alice')]);
      const out = await persistPlannedCast(
        persistArgs({
          plan: planOf(
            join('narrator', 'char-narrator', 'narrator'),
            join('alice', 'alice'),
            join('bob', 'bob'),
          ),
          roster: roster(row('narrator', 'Narrator'), row('alice', 'Alice'), row('bob', 'Bob')),
          sentences: sentences('narrator', 'narrator', 'bob', 'alice'),
        }),
      );
      expect(out.deletedTargets).toEqual(['bob']);
      expect(out.sentences.find((s) => s.priorCharacterId === 'bob')).toMatchObject({
        characterId: 'char-narrator',
      });
      expect(readCast().find((c) => c.id === 'char-narrator')?.lines).toBe(3);
    });

    it('P4 no retirement and no history file', async () => {
      writeCast([row('alice', 'Alice')]);
      const out = await persistPlannedCast(
        persistArgs({
          plan: planOf(join('narrator', 'char-narrator', 'narrator'), join('alice', 'alice')),
          roster: roster(row('narrator', 'Narrator'), row('alice', 'Alice')),
          sentences: sentences('narrator', 'narrator', 'alice'),
        }),
      );
      expect(out.retirements).toEqual([]);
      expect(existsSync(castIdHistoryPath(bookDir))).toBe(false);
    });
  });

  it('this run\'s narrator sentences take the prior narrator id and a merged-away target\'s take its survivor', async () => {
    writeCast([row('char-narrator', 'Narrator'), row('alice', 'Alice')]);
    writeHistory({ supersededBy: { bob: 'alice' } });
    const out = await persistPlannedCast(
      persistArgs({
        plan: planOf(join('narrator', 'char-narrator', 'narrator'), join('alice', 'alice'), join('bob', 'bob')),
        roster: roster(row('narrator', 'Narrator'), row('alice', 'Alice'), row('bob', 'Bob')),
        sentences: sentences('narrator', 'bob', 'alice'),
      }),
    );
    expect(out.sentences.map((s) => s.characterId)).toEqual(['char-narrator', 'alice', 'alice']);
    const edits = JSON.parse(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8'));
    expect(edits.sentences.map((s: { characterId: string }) => s.characterId)).toEqual([
      'char-narrator',
      'alice',
      'alice',
    ]);
    expect(out.deletedTargets).toEqual([]);
  });

  it('recounts lines and scenes from the final sentences', async () => {
    writeCast([row('char-narrator', 'Narrator'), row('alice', 'Alice')]);
    writeHistory({ supersededBy: { bob: 'alice' } });
    await persistPlannedCast(
      persistArgs({
        plan: planOf(join('narrator', 'char-narrator', 'narrator'), join('alice', 'alice'), join('bob', 'bob')),
        roster: roster(
          row('narrator', 'Narrator', { lines: 9, scenes: 9 }),
          row('alice', 'Alice', { lines: 9, scenes: 9 }),
          row('bob', 'Bob', { lines: 9, scenes: 9 }),
        ),
        sentences: sentences(['narrator', 1], ['bob', 2], ['alice', 2]),
      }),
    );
    const cast = readCast();
    expect(cast.find((c) => c.id === 'char-narrator')).toMatchObject({ lines: 1, scenes: 1 });
    expect(cast.find((c) => c.id === 'alice')).toMatchObject({ lines: 2, scenes: 1 });
  });

  describe('#4101 every cast row is recounted from the final sentences', () => {
    /** A row with no `lines` / `scenes` keys at all (`row` always seeds them). */
    const uncounted = (id: string, name: string): Row => ({ id, name, role: 'secondary', color: 'halloran' });
    const aliceOnly = (over: Partial<Parameters<typeof persistPlannedCast>[0]> = {}) =>
      persistArgs({
        plan: planOf(join('alice', 'alice')),
        roster: roster(row('alice', 'Alice')),
        sentences: sentences(['alice', 1]),
        ...over,
      });
    const onDisk = (id: string) => readCast().find((c) => c.id === id);

    it('a prior row the run omits and no sentence names goes to 0 lines and 0 scenes', async () => {
      writeCast([row('alice', 'Alice'), row('olga', 'Ольга', { lines: 3, scenes: 2 })]);
      const out = await persistPlannedCast(aliceOnly());
      expect(out.carriedForward.map((c) => c.id)).toEqual(['olga']);
      expect(onDisk('olga')).toMatchObject({ lines: 0, scenes: 0 });
      expect(out.characters.find((c) => c.id === 'olga')).toMatchObject({ lines: 0, scenes: 0 });
    });

    it('a user-added row the roster does not hold is counted from the sentences that name it', async () => {
      writeCast([row('alice', 'Alice'), uncounted('zed', 'Zed')]);
      const out = await persistPlannedCast(
        aliceOnly({ sentences: sentences(['alice', 1], ['zed', 1], ['zed', 2], ['zed', 2]) }),
      );
      expect(out.carriedForward.map((c) => c.id)).toEqual(['zed']);
      expect(onDisk('zed')).toMatchObject({ lines: 3, scenes: 2 });
    });

    it('with no sentences at all the on-disk cast keeps its counts', async () => {
      writeCast([
        row('alice', 'Alice', { lines: 9, scenes: 4 }),
        row('olga', 'Ольга', { lines: 3, scenes: 2 }),
      ]);
      await persistPlannedCast(aliceOnly({ roster: roster(uncounted('alice', 'Alice')), sentences: sentences() }));
      expect(onDisk('alice')).toMatchObject({ lines: 9, scenes: 4 });
      expect(onDisk('olga')).toMatchObject({ lines: 3, scenes: 2 });
    });

    it('control: a planned row is still counted from the sentences, whatever the roster and disk said', async () => {
      writeCast([row('alice', 'Alice', { lines: 9, scenes: 9 }), row('olga', 'Ольга')]);
      await persistPlannedCast(
        aliceOnly({
          roster: roster(row('alice', 'Alice', { lines: 7, scenes: 7 })),
          sentences: sentences(['alice', 1], ['alice', 3]),
        }),
      );
      expect(onDisk('alice')).toMatchObject({ lines: 2, scenes: 2 });
    });
  });

  it('item 12 (persist): a new id that went live on disk is re-minted and this run\'s sentences follow', async () => {
    writeCast([row('wren', 'Wren', { voiceId: 'user-voice' })]);
    const out = await persistPlannedCast(
      persistArgs({
        plan: planOf(fresh('wren')),
        roster: roster(row('wren', 'Wren the Fresh')),
        sentences: sentences('wren'),
      }),
    );
    expect(ids(readCast())).toEqual(['wren', 'wren-n1']);
    expect(readCast()[0]).toMatchObject({ name: 'Wren', voiceId: 'user-voice' });
    expect(out.sentences[0].characterId).toBe('wren-n1');
    expect(out.plan.decisions.wren).toMatchObject({ id: 'wren-n1', minted: true });
  });

  it('writes cast.json, the returned characters, the ledger-driven drop and the suggestions', async () => {
    const dropMe = row('ghost', 'Ghost');
    writeCast([row('alice', 'Alice'), dropMe]);
    const ledger: RunAddedLedger = { ghost: { state: 'run-owned', fp: userOwnedFingerprint(dropMe) } };
    const out = await persistPlannedCast(
      persistArgs({
        plan: planOf(join('alice', 'alice'), fresh('dina', 'dina', ['alice'])),
        roster: roster(row('alice', 'Alice'), row('dina', 'Dina')),
        sentences: sentences('alice', 'dina'),
        ledger,
        runSuggestions: [sug('dina', 'alice')],
      }),
    );
    expect(ids(readCast())).toEqual(['alice', 'dina']); // the run-added, unedited, unheld `ghost` is dropped
    expect(ids(out.characters)).toEqual(['alice', 'dina']);
    expect((await loadStoredSuggestions(bookDir)).map((s) => [s.a, s.b])).toEqual([['alice', 'dina']]);
  });

  it('R2: the subset persist refreshes the main run\'s ledger entry for a row it writes', async () => {
    const alice = row('alice', 'Alice');
    writeCast([alice]);
    const mainLedger: RunAddedLedger = { alice: { state: 'run-owned', fp: userOwnedFingerprint(alice) } };
    const out = await persistPlannedCast(
      persistArgs({
        plan: planOf(join('alice', 'alice')),
        roster: roster(row('alice', 'Alice', { aliases: ['Al'] })),
        sentences: sentences('alice'),
        mainLedger,
      }),
    );
    expect(out.mainLedger?.alice).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(readCast()[0]) });
  });

  describe('#5319 the emptied-chapter mark survives a persist', () => {
    type S = Record<string, unknown>;
    const sen = (id: number, chapterId: number, text: string): any => ({ id, chapterId, characterId: 'olga', text });
    const writeEdits = (data: unknown): void => writeFileSync(manuscriptEditsJsonPath(bookDir), JSON.stringify(data));
    const readEdits = (): { sentences: S[]; emptiedChapterIds?: number[] } =>
      JSON.parse(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8'));

    it('#5319 E1: the mark rides along while the chapter gets no sentence', async () => {
      writeCast([row('olga', 'Ольга')]);
      writeEdits({ sentences: [sen(1, 1, 'A.')], emptiedChapterIds: [3] });
      await persistPlannedCast(persistArgs({ sentences: [sen(1, 1, 'A.')] }));
      expect(readEdits().emptiedChapterIds).toEqual([3]);
    });

    it('#5319 E2: a chapter the persist gives a sentence loses its mark', async () => {
      writeCast([row('olga', 'Ольга')]);
      writeEdits({ sentences: [sen(1, 1, 'A.')], emptiedChapterIds: [3] });
      await persistPlannedCast(persistArgs({ sentences: [sen(1, 1, 'A.'), sen(1, 3, 'C.')] }));
      expect(readEdits()).not.toHaveProperty('emptiedChapterIds');
    });

    it('#5319 E3: with no mark on disk no emptiedChapterIds key is invented', async () => {
      writeCast([row('olga', 'Ольга')]);
      writeEdits({ sentences: [sen(1, 1, 'A.')] });
      await persistPlannedCast(persistArgs({ sentences: [sen(1, 1, 'A.')] }));
      expect(readEdits()).not.toHaveProperty('emptiedChapterIds');
    });

    it('#5319 E4: a drift-refused persist carries the mark too and leaves cast.json alone', async () => {
      writeCast([row('olga', 'Ольга')]);
      const castBefore = readFileSync(castJsonPath(bookDir), 'utf8');
      writeEdits({ sentences: [sen(1, 1, 'A.')], emptiedChapterIds: [3] });
      await persistPlannedCast(persistArgs({ sentences: [sen(1, 1, 'A.')], driftRefused: true }));
      expect(readEdits().emptiedChapterIds).toEqual([3]);
      expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(castBefore);
    });
  });

  describe('#4155 merge tombstones survive a re-analysis persist', () => {
    type S = Record<string, unknown>;
    const sen = (id: number, chapterId: number, text: string, extra: S = {}): any => ({
      id,
      chapterId,
      characterId: 'olga',
      text,
      ...extra,
    });
    const writeEdits = (data: unknown): void =>
      writeFileSync(manuscriptEditsJsonPath(bookDir), typeof data === 'string' ? data : JSON.stringify(data));
    const readEdits = (): { sentences: S[]; mergedAwayKeys?: string[] } =>
      JSON.parse(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8'));

    it('#4155 P1: a merge on disk survives; the survivor keeps its merged text and the line count follows', async () => {
      writeCast([row('olga', 'Ольга')]);
      writeEdits({ sentences: [sen(1, 1, 'A. B.')], mergedAwayKeys: ['1:2'] });
      const out = await persistPlannedCast(
        persistArgs({
          sentences: [sen(1, 1, 'A.', { instruct: 'softly', vocalization: true }), sen(2, 1, 'B.'), sen(3, 1, 'C.')],
        }),
      );
      const edits = readEdits();
      expect(edits.mergedAwayKeys).toEqual(['1:2']);
      expect(edits.sentences.map((x) => x.id)).toEqual([1, 3]);
      expect(edits.sentences[0].text).toBe('A. B.');
      expect(edits.sentences[0]).not.toHaveProperty('instruct');
      expect(edits.sentences[0]).not.toHaveProperty('vocalization');
      expect(out.sentences).toEqual(edits.sentences);
      expect(readCast().find((r) => r.id === 'olga')?.lines).toBe(2);
    });

    it('#4155 P2: a promote-to-title tombstone drops the sentence and leaves the others untouched', async () => {
      writeCast([row('olga', 'Ольга')]);
      writeEdits({ sentences: [sen(2, 1, 'B.')], mergedAwayKeys: ['1:1'] });
      await persistPlannedCast(persistArgs({ sentences: [sen(1, 1, 'Title words.'), sen(2, 1, 'B.')] }));
      const edits = readEdits();
      expect(edits.sentences).toEqual([sen(2, 1, 'B.')]);
      expect(edits.mergedAwayKeys).toEqual(['1:1']);
    });

    it('#4155 P3: a tombstone only folds within its own chapter', async () => {
      writeCast([row('olga', 'Ольга')]);
      writeEdits({ sentences: [sen(1, 2, 'C. D.')], mergedAwayKeys: ['2:2'] });
      await persistPlannedCast(
        persistArgs({ sentences: [sen(1, 1, 'A.'), sen(2, 1, 'B.'), sen(1, 2, 'C.'), sen(2, 2, 'D.')] }),
      );
      expect(readEdits().sentences).toEqual([sen(1, 1, 'A.'), sen(2, 1, 'B.'), sen(1, 2, 'C. D.')]);
    });

    it('#4155 P4: a drift-refused persist carries the tombstones too and leaves cast.json alone', async () => {
      writeCast([row('olga', 'Ольга')]);
      const castBefore = readFileSync(castJsonPath(bookDir), 'utf8');
      writeEdits({ sentences: [sen(1, 1, 'A. B.')], mergedAwayKeys: ['1:2'] });
      await persistPlannedCast(
        persistArgs({
          sentences: [sen(1, 1, 'A.', { instruct: 'softly', vocalization: true }), sen(2, 1, 'B.'), sen(3, 1, 'C.')],
          driftRefused: true,
        }),
      );
      const edits = readEdits();
      expect(edits.mergedAwayKeys).toEqual(['1:2']);
      expect(edits.sentences.map((x) => x.id)).toEqual([1, 3]);
      expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(castBefore);
    });

    it('#4155 P5: an unreadable edits file fails the persist closed and writes nothing', async () => {
      writeCast([row('olga', 'Ольга')]);
      writeEdits('{ not json');
      const castBefore = readFileSync(castJsonPath(bookDir), 'utf8');
      await expect(persistPlannedCast(persistArgs())).rejects.toThrow();
      expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(castBefore);
      expect(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8')).toBe('{ not json');
    });

    it.each([
      ['a non-array', 'nope'],
      ['a non-string entry', ['1:2', 7]],
    ])('#4155 P5b: %s mergedAwayKeys fails the persist closed and writes nothing', async (_n, bad) => {
      writeCast([row('olga', 'Ольга')]);
      const raw = JSON.stringify({ sentences: [sen(1, 1, 'A. B.')], mergedAwayKeys: bad });
      writeEdits(raw);
      const castBefore = readFileSync(castJsonPath(bookDir), 'utf8');
      await expect(persistPlannedCast(persistArgs())).rejects.toThrow(/malformed mergedAwayKeys/);
      expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(castBefore);
      expect(readFileSync(manuscriptEditsJsonPath(bookDir), 'utf8')).toBe(raw);
    });

    it('#4155 P6: with no edits file on disk no mergedAwayKeys key is invented', async () => {
      writeCast([row('olga', 'Ольга')]);
      await persistPlannedCast(persistArgs({ sentences: [sen(1, 1, 'A.')] }));
      expect(Object.keys(readEdits())).toEqual(['sentences']);
    });

    it('#4155 P7: the tombstone read is inside the book lock (a merge landing while the persist waits is seen)', async () => {
      writeCast([row('olga', 'Ольга')]);
      let held!: () => void;
      let release!: () => void;
      const acquired = new Promise<void>((r) => (held = r));
      const gate = new Promise<void>((r) => (release = r));
      // The holder is its own async context (the lock is re-entrant within one), so the persist,
      // started from outside it, really waits.
      const holder = withBookLock(BOOK_ID, async () => {
        held();
        await gate;
      });
      await acquired;
      const persisting = persistPlannedCast(persistArgs({ sentences: [sen(1, 1, 'A.'), sen(2, 1, 'B.')] }));
      // Let the persist run up to its wait on the book lock.
      await new Promise((r) => setTimeout(r, 50));
      writeEdits({ sentences: [sen(1, 1, 'A. B.')], mergedAwayKeys: ['1:2'] });
      release();
      await holder;
      await persisting;
      const edits = readEdits();
      expect(edits.mergedAwayKeys).toEqual(['1:2']);
      expect(edits.sentences.map((x) => x.id)).toEqual([1]);
      expect(readCast().find((r) => r.id === 'olga')?.lines).toBe(1);
    });

    it('#4155 P8: a drift-refused persist recounts a re-created narrator on the FOLDED sentences', async () => {
      writeCast([row('alice', 'Alice')]);
      writeEdits({ sentences: [sen(1, 1, 'A. B.')], mergedAwayKeys: ['1:2', '2:1'] });
      const nar = (id: number, chapterId: number, text: string): any => sen(id, chapterId, text, { characterId: 'narrator' });
      await persistPlannedCast(
        persistArgs({
          plan: planOf(join('narrator', 'narrator'), join('alice', 'alice')),
          roster: roster(row('narrator', 'Narrator'), row('alice', 'Alice')),
          sentences: [nar(1, 1, 'A.'), nar(2, 1, 'B.'), nar(1, 2, 'D.'), sen(3, 1, 'C.', { characterId: 'alice' })],
          driftRefused: true,
        }),
      );
      expect(readCast().find((r) => r.id === 'narrator')).toMatchObject({ lines: 1, scenes: 1 });
      const edits = readEdits();
      expect(edits.mergedAwayKeys).toEqual(['1:2', '2:1']);
      expect(edits.sentences.map((x) => `${x.chapterId}:${x.id}:${x.text}`)).toEqual(['1:1:A. B.', '1:3:C.']);
    });
  });
});

describe('fix round 1 (#4031 Task 8 review)', () => {
  const persistArgs = (over: Partial<Parameters<typeof persistPlannedCast>[0]> = {}) => ({
    bookDir,
    bookId: BOOK_ID,
    plan: planOf(),
    roster: roster(),
    sentences: sentences(),
    ledger: {} as RunAddedLedger,
    runSuggestions: [] as StoredSuggestion[],
    runAddedPairs: [] as Array<[string, string]>,
    driftRefused: false,
    ...over,
  });

  it('C1: a persist over a plan-applied roster never re-applies the plan (a joined prior id that is also a new row\'s raw key)', async () => {
    // fresh `wren:"Bob"` -> new `wren-n1`; fresh `w2:"Wren"` -> join `wren`.
    writeCast([row('wren', 'Wren', { lines: 5 }), row('bobby', 'Bob')]);
    const plan = planOf(
      { kind: 'new', rawId: 'wren', id: 'wren-n1', minted: true, suggest: ['bobby', 'wren'], inheritedDeclines: [] },
      join('w2', 'wren', 'name'),
    );
    const out = await persistPlannedCast(
      persistArgs({
        plan,
        roster: roster(row('wren-n1', 'Bob'), row('wren', 'Wren')),
        sentences: sentences('wren-n1', 'wren'),
      }),
    );
    expect(out.sentences.map((s) => s.characterId)).toEqual(['wren-n1', 'wren']);
    const cast = readCast();
    expect(cast.find((c) => c.id === 'wren')).toMatchObject({ name: 'Wren', lines: 1 });
    expect(cast.find((c) => c.id === 'wren-n1')).toMatchObject({ name: 'Bob', lines: 1 });
    expect(out.idMap).toEqual({});
  });

  describe('R2: the subset job honours the main run\'s ledger', () => {
    const dinaRow = row('dina', 'Dina');
    const mainLedgerFor = (r: Row): RunAddedLedger => ({ dina: { state: 'run-owned', fp: userOwnedFingerprint(r) } });

    it('a snapshot does not re-mint a row the main run added, and refreshes its mainLedger entry', async () => {
      writeCast([row('alice', 'Alice'), dinaRow]);
      const out = await writePlanSnapshot({
        bookDir,
        bookId: BOOK_ID,
        roster: roster(row('alice', 'Alice'), row('dina', 'Dina', { aliases: ['D'] })),
        plan: planOf(join('alice', 'alice'), fresh('dina')),
        ledger: {},
        runSuggestions: [],
        mainLedger: mainLedgerFor(dinaRow),
      });
      expect(out.idMap).toEqual({});
      expect(ids(readCast())).toEqual(['alice', 'dina']);
      expect(readCast()[1].aliases).toEqual(['D']);
      expect(out.mainLedger?.dina).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(readCast()[1]) });
    });

    it('a snapshot never re-adds a main-run row the user deleted (added-once)', async () => {
      writeCast([row('alice', 'Alice')]);
      const out = await writePlanSnapshot({
        bookDir,
        bookId: BOOK_ID,
        roster: roster(row('alice', 'Alice'), dinaRow),
        plan: planOf(join('alice', 'alice'), fresh('dina')),
        ledger: {},
        runSuggestions: [],
        mainLedger: { dina: { state: 'added-once' } },
      });
      expect(ids(readCast())).toEqual(['alice']);
      expect(out.idMap).toEqual({});
    });

    it('a persist does not re-mint a main-run row either, and keeps its own drops to its own ledger', async () => {
      writeCast([row('alice', 'Alice'), dinaRow]);
      const out = await persistPlannedCast(
        persistArgs({
          plan: planOf(join('alice', 'alice'), fresh('dina')),
          roster: roster(row('alice', 'Alice'), row('dina', 'Dina', { aliases: ['D'] })),
          sentences: sentences('alice', 'dina'),
          mainLedger: mainLedgerFor(dinaRow),
        }),
      );
      expect(ids(readCast())).toEqual(['alice', 'dina']);
      expect(out.sentences.map((s) => s.characterId)).toEqual(['alice', 'dina']);
      expect(out.mainLedger?.dina).toEqual({ state: 'run-owned', fp: userOwnedFingerprint(readCast()[1]) });
      expect(out.droppedRunAdded).toEqual([]);
    });
  });

  it('I2: a corrupt suggestions file does not make the snapshot throw after cast.json is written; the next snapshot does not re-mint', async () => {
    writeCast([row('alice', 'Alice')]);
    writeFileSync(castMergeSuggestionsJsonPath(bookDir), '{ nope');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const args = {
        bookDir,
        bookId: BOOK_ID,
        roster: roster(row('alice', 'Alice'), row('dina', 'Dina')),
        plan: planOf(join('alice', 'alice'), fresh('dina', 'dina', ['alice'])),
        runSuggestions: [sug('dina', 'alice')],
      };
      const first = await writePlanSnapshot({ ...args, ledger: {} });
      expect(first.addedPairs).toEqual([]);
      expect(first.ledger.dina?.state).toBe('run-owned');
      const second = await writePlanSnapshot({ ...args, plan: first.plan, ledger: first.ledger });
      expect(second.idMap).toEqual({});
      expect(ids(readCast())).toEqual(['alice', 'dina']);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  describe('I3: run start never overwrites an unreadable cast.json with a stale carryover', () => {
    const base = { staleLinkKeys: new Map<string, never>(), runOwnedIds: new Set<string>(), ledger: {} as RunAddedLedger };
    const stale = (): void =>
      writeFileSync(castReuseCarryoverJsonPath(bookDir), JSON.stringify({ characters: [row('old', 'Old')] }));

    it('an unparseable cast.json fails the run with a curated message and writes nothing', async () => {
      writeFileSync(castJsonPath(bookDir), '{"characters": [');
      stale();
      const before = readFileSync(castJsonPath(bookDir), 'utf8');
      await expect(materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base })).rejects.toMatchObject({
        name: 'PriorCastUnreadableError',
        reason: 'corrupt',
        message: expect.not.stringContaining(workspaceRoot),
      });
      expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(before);
    });

    it('an unreadable (EBUSY-style) cast.json does the same', async () => {
      writeCast([row('alice', 'Alice')]);
      stale();
      const before = readFileSync(castJsonPath(bookDir), 'utf8');
      hooks.fingerprintFault = true;
      await expect(materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base })).rejects.toMatchObject({
        name: 'PriorCastUnreadableError',
        reason: 'unreadable',
      });
      expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(before);
    });

    it.each(['{}', '{"other":1}', '{"characters":{}}', 'null', '[]'])(
      'a cast.json that parses but is not a cast (%s) is corrupt, not an empty cast',
      async (body) => {
        writeFileSync(castJsonPath(bookDir), body);
        stale();
        await expect(materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base })).rejects.toMatchObject({
          name: 'PriorCastUnreadableError',
          reason: 'corrupt',
        });
        expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(body);
      },
    );

    it('a cast.json that parses with an empty characters array still takes the carryover', async () => {
      writeCast([]);
      stale();
      const out = await materialisePriorAtRunStart({ bookDir, bookId: BOOK_ID, ...base });
      expect(out.source).toBe('carryover');
      expect(ids(readCast())).toEqual(['old']);
    });
  });

  /* #6862 -- mid-run, "no cast.json" would drop every row and voice the overlay does not plan. */
  it.each([
    ['writePlanSnapshot', writePlanSnapshot],
    ['persistPlannedCast', persistPlannedCast],
  ])('%s: a cast.json hidden for one look keeps every row and voice', async (_name, write) => {
    const voiced = [row('alice', 'Alice', { voiceUuid: 'U1' }), row('olga', 'Olga', { voiceUuid: 'U2' })];
    writeCast(voiced);
    hooks.hideOnce = castJsonPath(bookDir);
    await write(
      persistArgs({
        plan: planOf(join('alice', 'alice'), fresh('dina')),
        roster: roster(row('alice', 'Alice'), row('dina', 'Dina')),
        sentences: sentences('alice', 'dina'),
      }),
    );
    expect(hooks.hideOnce).toBeNull();
    expect(readCast().map((c) => [c.id, c.voiceUuid])).toEqual([
      ['alice', 'U1'],
      ['olga', 'U2'],
      ['dina', undefined],
    ]);
  });

  it.each([
    ['writePlanSnapshot', writePlanSnapshot],
    ['persistPlannedCast', persistPlannedCast],
  ])('%s: a cast.json absent at both looks is believed only by a run that has seen no rows', async (_name, write) => {
    const args = (): ReturnType<typeof persistArgs> =>
      persistArgs({ plan: planOf(fresh('dina')), roster: roster(row('dina', 'Dina')), sentences: sentences('dina') });
    writeCast([row('alice', 'Alice', { voiceUuid: 'U1' })]);
    await runWithRunEpoch(beginRunEpoch('m-6862'), async () => {
      await readPriorCastLockFree(bookDir);
      rmSync(castJsonPath(bookDir));
      await expect(write(args())).rejects.toMatchObject({ name: 'PriorCastUnreadableError', reason: 'unreadable' });
    });
    expect(existsSync(castJsonPath(bookDir))).toBe(false);
    // A first analysis: a run of its own that finds no cast, or an empty one, writes one.
    writeCast([]);
    await runWithRunEpoch(beginRunEpoch('m-6862'), async () => {
      await readPriorCastLockFree(bookDir);
      rmSync(castJsonPath(bookDir));
      await write(args());
    });
    expect(readCast().map((c) => c.id)).toEqual(['dina']);
  });

  it('a waiting file that held no voices may go away during the run', async () => {
    writeFileSync(castReuseCarryoverJsonPath(bookDir), JSON.stringify({ characters: [] }));
    await runWithRunEpoch(beginRunEpoch('m-6862'), async () => {
      expect(await readPriorCastLockFree(bookDir)).toEqual({ rows: [], source: 'carryover' });
      rmSync(castReuseCarryoverJsonPath(bookDir));
      expect(await readPriorCastLockFree(bookDir)).toEqual({ rows: [], source: 'none' });
    });
  });

  /* A non-fresh run replays the saved edits, so the merged-away bucket is in the roster with no line. */
  it.each(
    (['ENOENT', 'EBUSY'] as const).flatMap((code) => [
      ['writePlanSnapshot', code, writePlanSnapshot] as const,
      ['persistPlannedCast', code, persistPlannedCast] as const,
    ]),
  )('%s: a history that fails one look (%s) keeps "Unknown male" merged away', async (_name, code, write) => {
    writeCast([row('lord-vane', 'Lord Vane')]);
    writeHistory({ supersededBy: { 'unknown-male': 'lord-vane' }, supersededByKind: { 'unknown-male': 'user' } });
    Object.assign(hooks, { hideOnce: castIdHistoryPath(bookDir), hideCode: code });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await write(
        persistArgs({
          plan: planOf(join('lord-vane', 'lord-vane'), fresh('unknown-male')),
          roster: roster(row('lord-vane', 'Lord Vane'), row('unknown-male', 'Unknown male')),
          sentences: sentences('lord-vane'),
        }),
      );
    } finally {
      warn.mockRestore();
    }
    expect(hooks.hideOnce).toBeNull();
    expect(ids(readCast())).toEqual(['lord-vane']);
  });

  it('a first analysis knows the rows its own snapshot wrote', async () => {
    const args = persistArgs({ plan: planOf(fresh('dina')), roster: roster(row('dina', 'Dina')), sentences: sentences('dina') });
    await runWithRunEpoch(beginRunEpoch('m-6862'), async () => {
      await writePlanSnapshot(args);
      rmSync(castJsonPath(bookDir));
      await expect(persistPlannedCast(args)).rejects.toMatchObject({ reason: 'unreadable' });
    });
  });

  it('Minor 1: an edits-write failure after cast.json landed still hands the caller the outcome', async () => {
    writeCast([row('olga', 'Ольга')]);
    hooks.editsWriteFault = new Error('edits write failed'); // hits the write only; the tombstone read succeeds
    const err = await persistPlannedCast(
      persistArgs({
        plan: planOf(join('olya', 'olga', 'name')),
        roster: roster(row('olga', 'Ольга', { aliases: ['Оля'] })),
        sentences: sentences('olga'),
      }),
    ).then(
      () => null,
      (e: unknown) => e as { persistOutcome?: { retirements: unknown; written: unknown } },
    );
    expect(err).not.toBeNull();
    expect(err?.persistOutcome?.retirements).toEqual([{ from: 'olya', to: 'olga' }]);
    expect(err?.persistOutcome?.written).not.toBeNull();
    expect(readCast()[0].aliases).toEqual(['Оля']);
    expect(existsSync(manuscriptEditsJsonPath(bookDir))).toBe(false);
  });

  it('Minor 2: a degraded history records no retirements, and says so server-side', async () => {
    writeCast([row('olga', 'Ольга')]);
    writeFileSync(castIdHistoryPath(bookDir), '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const out = await persistPlannedCast(
        persistArgs({ plan: planOf(join('olya', 'olga', 'name')), roster: roster(row('olga', 'Ольга')), sentences: sentences('olga') }),
      );
      expect(out.retirements).toEqual([]);
      expect(warn.mock.calls.some((c) => /retirement/i.test(String(c[0])))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('Minor 2: the narrator join records no retirement', async () => {
    writeCast([row('char-narrator', 'Narrator')]);
    const out = await persistPlannedCast(
      persistArgs({
        plan: planOf(join('narrator', 'char-narrator', 'narrator')),
        roster: roster(row('narrator', 'Narrator')),
        sentences: sentences('narrator'),
      }),
    );
    expect(out.retirements).toEqual([]);
    expect(out.sentences[0].characterId).toBe('char-narrator');
  });

  it('Minor 3: an unreadable suggestions file is warned about when the persist plans a new row', async () => {
    writeCast([row('alice', 'Alice')]);
    writeFileSync(castMergeSuggestionsJsonPath(bookDir), '{ nope');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await persistPlannedCast(
        persistArgs({
          plan: planOf(join('alice', 'alice')),
          roster: roster(row('alice', 'Alice'), row('unknown-male', 'Unknown male')),
          sentences: sentences('alice'),
        }),
      );
      expect(warn.mock.calls.some((c) => /could not be read/i.test(String(c[0])))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('I1 (#4031 final review): a mid-run cast.json of the wrong shape is never overwritten', () => {
  const alice = row('alice', 'Alice');
  // '' and a truncated file are the realistic torn-write shapes (PR #4103 pass 1 M1).
  const damaged = ['{}', '{"characters":null}', '{"cast":[]}', '[]', '', '{"characters":[{"id":"al'];

  it.each(damaged)('writePlanSnapshot refuses %s and leaves the bytes alone', async (bytes) => {
    writeFileSync(castJsonPath(bookDir), bytes);
    const err = await writePlanSnapshot({
      bookDir,
      bookId: BOOK_ID,
      roster: roster(alice),
      plan: planOf(fresh('alice')),
      ledger: {},
      runSuggestions: [],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PriorCastUnreadableError);
    expect((err as PriorCastUnreadableError).reason).toBe('corrupt');
    expect((err as PriorCastUnreadableError).midRun).toBe(true);
    expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(bytes);
  });

  it.each(damaged)('persistPlannedCast refuses %s and leaves the bytes alone', async (bytes) => {
    writeFileSync(castJsonPath(bookDir), bytes);
    const err = await persistPlannedCast({
      bookDir,
      bookId: BOOK_ID,
      plan: planOf(fresh('alice')),
      roster: roster(alice),
      sentences: sentences('alice'),
      ledger: {},
      runSuggestions: [],
      runAddedPairs: [],
      driftRefused: false,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PriorCastUnreadableError);
    expect((err as PriorCastUnreadableError).reason).toBe('corrupt');
    expect((err as PriorCastUnreadableError).midRun).toBe(true);
    expect(readFileSync(castJsonPath(bookDir), 'utf8')).toBe(bytes);
  });

  it('an absent cast.json is still an empty cast (control)', async () => {
    const out = await writePlanSnapshot({
      bookDir,
      bookId: BOOK_ID,
      roster: roster(alice),
      plan: planOf(fresh('alice')),
      ledger: {},
      runSuggestions: [],
    });
    expect(ids(readCast())).toEqual(['alice']);
    expect(out.ledger.alice?.state).toBe('run-owned');
  });
});

describe('#6868 - the damaged file is kept aside by the final write only', () => {
  const persist = (rows: Row[], chosen = true, driftRefused = false) =>
    runWithRunEpoch(beginRunEpoch('m-6868'), async () => {
      if (chosen) allowRunWithoutSavedVoices();
      await persistPlannedCast({
        bookDir,
        bookId: BOOK_ID,
        plan: planOf(...rows.map((r) => fresh(r.id))),
        roster: roster(...rows),
        sentences: sentences(...ids(rows)),
        ledger: {},
        runSuggestions: [],
        runAddedPairs: [],
        driftRefused,
      });
    });

  it.each([false, true])('is renamed by a run without the choice over a written cast (drift refused: %s)', async (drift) => {
    writeCast([row('alice', 'Alice')]);
    writeFileSync(castReuseCarryoverJsonPath(bookDir), '{"characters":');
    await persist([row('alice', 'Alice')], false, drift);
    expect(existsSync(castReuseCarryoverJsonPath(bookDir))).toBe(false);
  });

  it('stays when the cast could not be written', async () => {
    writeFileSync(castReuseCarryoverJsonPath(bookDir), '{"characters":');
    hooks.renameFault = castJsonPath(bookDir);
    await expect(persist([row('alice', 'Alice')])).rejects.toThrow('injected rename fault');
    expect(readFileSync(castReuseCarryoverJsonPath(bookDir), 'utf8')).toBe('{"characters":');
  });

  it.each(['the rename fails', 'the file is busy'])('%s: that is logged, and the run still finishes', async (how) => {
    writeCast([row('alice', 'Alice')]);
    const waiting = castReuseCarryoverJsonPath(bookDir);
    writeFileSync(waiting, '{"characters":');
    if (how === 'the rename fails') hooks.renameFault = waiting;
    else Object.assign(hooks, { hideOnce: waiting, hideCode: 'EBUSY' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await persist([row('alice', 'Alice')], false);
      expect(warn.mock.calls.flat().join(' ')).toContain('could not be renamed yet');
    } finally {
      warn.mockRestore();
    }
    expect(readFileSync(waiting, 'utf8')).toBe('{"characters":');
  });

  it.each([
    ['stays, so that the next run asks again, when the cast has no characters', [] as Row[], true],
    ['is renamed when the cast has characters', [row('alice', 'Alice')], false],
  ])('%s', async (_case, rows, stays) => {
    writeFileSync(castReuseCarryoverJsonPath(bookDir), '{"characters":');
    await persist(rows);
    expect(existsSync(castReuseCarryoverJsonPath(bookDir))).toBe(stays);
  });
});
