/* Plan 285 Task 1 — the revisions.json store core (spec §1). Pure store
   against a tempdir. Task 2 appends the two-phase op tests to this file. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  readRevisions,
  hasPendingForChapter,
  assertRevisionsResettable,
  resetRevisions,
  recordPending,
  dropPendingForChapter,
  reconcilePendingAfterRestructure,
  dismissDriftId,
  beginRevisionOp,
  commitRevisionOp,
  parseSelection,
  mintFileId,
  revisionsLockKey,
  toRevisionsState,
  entryMatchesChapter,
  type ChapterRef,
  type StoredRevision,
} from './revisions-store.js';
import { revisionsJsonPath, audioDir, stateJsonPath } from './paths.js';

let bookDir: string;
const CHAPTERS: ChapterRef[] = [
  { id: 1, slug: '01-one' },
  { id: 2, slug: '02-two' },
];

beforeEach(() => {
  bookDir = mkdtempSync(join(tmpdir(), 'revisions-store-'));
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  mkdirSync(audioDir(bookDir), { recursive: true });
});
afterEach(() => {
  rmSync(bookDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A second spelling of bookDir that `path.join` would have normalised away —
    built by string concatenation so only the store's own `path.resolve` can
    collapse it. */
const otherSpelling = () => `${bookDir}${sep}audio${sep}..`;

function seedRaw(value: unknown): void {
  writeFileSync(revisionsJsonPath(bookDir), JSON.stringify(value));
}
function onDisk(): Record<string, unknown> {
  return JSON.parse(readFileSync(revisionsJsonPath(bookDir), 'utf8'));
}
function serverEntry(chapterId: number, id = `revision:${chapterId}:1000`): StoredRevision {
  return {
    id,
    chapterId,
    characterId: 'narrator',
    triggeredBy: 'Narrator voice change',
    triggeredAgo: 'just now',
    oldDuration: '00:10',
    newDuration: '00:11',
    confidence: 1,
    playable: true,
    hasPreviousAudio: true,
    segments: [],
    origin: 'server',
  };
}
const EMPTY = {
  schema: 1,
  fileId: null,
  rev: 0,
  pending: [],
  dismissed: [],
  acceptedSelections: {},
  timeline: {},
};

describe('readRevisions — normalisation (never writes)', () => {
  it('reads a missing file as empty and does not create it', async () => {
    expect(await readRevisions(bookDir, CHAPTERS)).toEqual(EMPTY);
    expect(existsSync(revisionsJsonPath(bookDir))).toBe(false);
  });

  it('drops drift and legacy entries with no .previous.mp3; a later playable entry replaces a stuck one', async () => {
    writeFileSync(join(audioDir(bookDir), '01-one.previous.mp3'), 'PREV');
    seedRaw({
      drift: [{ id: 'd1' }],
      dismissed: ['x', 'x', 7],
      pending: [
        { id: 'a', chapterId: 1, characterId: 'c', playable: false, segments: [] },
        { id: 'b', chapterId: 2, characterId: 'c', playable: true, segments: [] },
        { id: 'c1', chapterId: 1, characterId: 'c', playable: true },
      ],
    });
    const before = readFileSync(revisionsJsonPath(bookDir), 'utf8');
    const file = await readRevisions(bookDir, CHAPTERS);
    expect(file).not.toHaveProperty('drift');
    expect(file.dismissed).toEqual(['x']);
    expect(file.pending).toEqual([
      { id: 'c1', chapterId: 1, characterId: 'c', playable: true, hasPreviousAudio: true, segments: [] },
    ]);
    expect(readFileSync(revisionsJsonPath(bookDir), 'utf8')).toBe(before);
  });

  it('plan 286 (OD20) — a legacy playable:false entry with .previous.mp3 is surfaced as playable and recovered; nothing is written', async () => {
    writeFileSync(join(audioDir(bookDir), '01-one.previous.mp3'), 'PREV');
    seedRaw({ pending: [{ id: 'splice-b-1-c', chapterId: 1, characterId: 'c', playable: false, hasPreviousAudio: true, segments: [] }] });
    const before = readFileSync(revisionsJsonPath(bookDir), 'utf8');
    const file = await readRevisions(bookDir, CHAPTERS);
    expect(file.pending).toEqual([{ id: 'splice-b-1-c', chapterId: 1, characterId: 'c', playable: true, hasPreviousAudio: true, recovered: true, segments: [] }]);
    expect(readFileSync(revisionsJsonPath(bookDir), 'utf8')).toBe(before);
  });

  it('plan 286 (OD20) — a legacy playable:true entry is not marked recovered', async () => {
    writeFileSync(join(audioDir(bookDir), '01-one.previous.mp3'), 'PREV');
    seedRaw({ pending: [{ id: 'revision:1:c', chapterId: 1, characterId: 'c', playable: true, segments: [] }] });
    expect((await readRevisions(bookDir, CHAPTERS)).pending[0]).not.toHaveProperty('recovered');
  });

  it('plan 286 (OD20) — a legacy playable:false entry without .previous.mp3 is still dropped', async () => {
    seedRaw({ pending: [{ id: 'splice-b-1-c', chapterId: 1, characterId: 'c', playable: false, segments: [] }] });
    expect((await readRevisions(bookDir, CHAPTERS)).pending).toEqual([]);
  });

  it('plan 286 (OD20) — the next unrelated store write persists it as playable:true, and the label survives', async () => {
    writeFileSync(join(audioDir(bookDir), '01-one.previous.mp3'), 'PREV');
    seedRaw({ pending: [{ id: 'splice-b-1-c', chapterId: 1, characterId: 'c', playable: false, hasPreviousAudio: true, segments: [] }] });
    await dismissDriftId(bookDir, CHAPTERS, 'unrelated-drift');
    const stored = (onDisk().pending as Array<Record<string, unknown>>)[0];
    expect(stored).toMatchObject({ id: 'splice-b-1-c', playable: true, recovered: true });
    expect((await readRevisions(bookDir, CHAPTERS)).pending[0]).toMatchObject({ id: 'splice-b-1-c', recovered: true });
  });

  it('plan 286 (OD20, pass 3 #5) — a stuck entry appended AFTER a playable one on the same chapter does not shadow it', async () => {
    writeFileSync(join(audioDir(bookDir), '01-one.previous.mp3'), 'PREV');
    seedRaw({ pending: [
      { id: 'revision:1:c', chapterId: 1, characterId: 'c', playable: true, hasPreviousAudio: true, segments: [] },
      { id: 'splice-b-1-c', chapterId: 1, characterId: 'c', playable: false, hasPreviousAudio: true, segments: [] },
    ] });
    const pending = (await readRevisions(bookDir, CHAPTERS)).pending;
    expect(pending.map((p) => p.id)).toEqual(['revision:1:c']);
    expect(pending[0]).not.toHaveProperty('recovered');
  });

  it('treats a legacy entry with no playable flag as playable (kept only when .previous.mp3 exists)', async () => {
    seedRaw({ pending: [{ id: 'old', chapterId: 1, characterId: 'c', segments: [] }] });
    expect((await readRevisions(bookDir, CHAPTERS)).pending).toEqual([]);
    writeFileSync(join(audioDir(bookDir), '01-one.previous.mp3'), 'PREV');
    expect((await readRevisions(bookDir, CHAPTERS)).pending.map((p) => p.id)).toEqual(['old']);
  });

  it('keeps server entries regardless of .previous and keeps only the LAST entry per chapter', async () => {
    seedRaw({ pending: [serverEntry(1, 'r1'), serverEntry(2, 'r2'), serverEntry(1, 'r3')] });
    const ids = (await readRevisions(bookDir, CHAPTERS)).pending.map((p) => p.id);
    expect(ids.sort()).toEqual(['r2', 'r3']);
  });

  it('drops prototype-polluting keys from acceptedSelections and timeline', async () => {
    writeFileSync(
      revisionsJsonPath(bookDir),
      '{"acceptedSelections":{"__proto__":{"0":"A"},"r1":{"0":"A","1":"Z"}},' +
        '"timeline":{"constructor":[{"id":"x","eventKind":"accepted"}]}}',
    );
    const file = await readRevisions(bookDir, CHAPTERS);
    expect(file.acceptedSelections).toEqual({ r1: { '0': 'A' } });
    expect(file.timeline).toEqual({});
    expect(({} as Record<string, unknown>)['0']).toBeUndefined();
  });
});

describe('hasPendingForChapter (plan 286)', () => {
  it('is true only for a chapter with a pending entry in the normalised view', async () => {
    seedRaw({ schema: 1, fileId: null, rev: 0, pending: [serverEntry(1, 'r1')], dismissed: [], acceptedSelections: {}, timeline: {} });
    expect(await hasPendingForChapter(bookDir, CHAPTERS, 1)).toBe(true);
    expect(await hasPendingForChapter(bookDir, CHAPTERS, 2)).toBe(false);
  });
  it('a legacy entry whose .previous.mp3 is gone does not count', async () => {
    seedRaw({ pending: [{ id: 'revision:1:narrator', chapterId: 1, characterId: 'narrator', playable: true, segments: [] }] });
    expect(await hasPendingForChapter(bookDir, CHAPTERS, 1)).toBe(false);
    writeFileSync(join(audioDir(bookDir), '01-one.previous.mp3'), 'PREV');
    expect(await hasPendingForChapter(bookDir, CHAPTERS, 1)).toBe(true);
  });
});

describe('refusals — the store never overwrites the original bytes', () => {
  it('a corrupt (unparseable) file THROWS, as on main, and no store write overwrites it', async () => {
    const corrupt = '{"pending": [';
    writeFileSync(revisionsJsonPath(bookDir), corrupt);
    await expect(readRevisions(bookDir, CHAPTERS)).rejects.toThrow(SyntaxError);
    await expect(recordPending(bookDir, CHAPTERS, serverEntry(1))).rejects.toThrow(SyntaxError);
    await expect(dismissDriftId(bookDir, CHAPTERS, 'd')).rejects.toThrow(SyntaxError);
    expect(readFileSync(revisionsJsonPath(bookDir), 'utf8')).toBe(corrupt);
  });

  it('a file from a NEWER schema refuses reads, writes, the resettable preflight and reset — never downgraded', async () => {
    seedRaw({ schema: 2, pending: [] });
    const before = readFileSync(revisionsJsonPath(bookDir), 'utf8');
    await expect(readRevisions(bookDir, CHAPTERS)).rejects.toThrow(/schema=2/);
    await expect(recordPending(bookDir, CHAPTERS, serverEntry(1))).rejects.toThrow(/schema=2/);
    await expect(assertRevisionsResettable(bookDir)).rejects.toThrow(/schema=2/);
    await expect(resetRevisions(bookDir)).rejects.toThrow(/schema=2/);
    expect(readFileSync(revisionsJsonPath(bookDir), 'utf8')).toBe(before);
  });

  it('a top level that is not a plain object (array, literal null, string or number) THROWS as corrupt — it is never read as missing', async () => {
    for (const body of ['[]', 'null', '"text"', '42']) {
      writeFileSync(revisionsJsonPath(bookDir), body);
      await expect(readRevisions(bookDir, CHAPTERS)).rejects.toThrow(SyntaxError);
      await expect(recordPending(bookDir, CHAPTERS, serverEntry(1))).rejects.toThrow(SyntaxError);
      expect(readFileSync(revisionsJsonPath(bookDir), 'utf8')).toBe(body);
      // corrupt ⇒ resettable: reset replaces it, as the old rm did
      await expect(assertRevisionsResettable(bookDir)).resolves.toBeUndefined();
    }
  });

  it('the resettable preflight passes for a missing, a v1 and a corrupt file', async () => {
    await expect(assertRevisionsResettable(bookDir)).resolves.toBeUndefined();
    seedRaw({ schema: 1, pending: [] });
    await expect(assertRevisionsResettable(bookDir)).resolves.toBeUndefined();
    writeFileSync(revisionsJsonPath(bookDir), '{"pending": [');
    await expect(assertRevisionsResettable(bookDir)).resolves.toBeUndefined();
  });

  it('a non-parse read failure propagates too (EISDIR)', async () => {
    mkdirSync(revisionsJsonPath(bookDir)); // a directory where the file should be
    await expect(readRevisions(bookDir, CHAPTERS)).rejects.toThrow();
    await expect(recordPending(bookDir, CHAPTERS, serverEntry(1))).rejects.toThrow();
  });

  it('reset REPLACES a corrupt file (as the old rm did)', async () => {
    writeFileSync(revisionsJsonPath(bookDir), '{"pending": [');
    const reset = await resetRevisions(bookDir);
    expect(onDisk()).toEqual({ ...EMPTY, fileId: reset.fileId });
  });
});

describe('fileId / rev / schema stamp', () => {
  it('mints `${15-digit zero-padded epoch}-${random}`', () => {
    expect(mintFileId(1234, 'abcd1234')).toBe('000000000001234-abcd1234');
    expect(mintFileId()).toMatch(/^\d{15}-[0-9a-f]{8}$/);
  });

  it('mints a fileId on the first write to a legacy file, stamps schema 1, and bumps rev on every write', async () => {
    seedRaw({ pending: [] });
    const first = await recordPending(bookDir, CHAPTERS, serverEntry(1));
    expect(first.fileId).toMatch(/^\d{15}-[0-9a-f]{8}$/);
    expect(first.rev).toBe(1);
    expect(onDisk()).toMatchObject({ schema: 1, fileId: first.fileId, rev: 1 });
    const second = await recordPending(bookDir, CHAPTERS, serverEntry(2));
    expect(second.fileId).toBe(first.fileId);
    expect(second.rev).toBe(2);
  });

  it('a no-op write does not bump rev', async () => {
    const a = await dismissDriftId(bookDir, CHAPTERS, 'drift:b:1:c:voice');
    const b = await dismissDriftId(bookDir, CHAPTERS, 'drift:b:1:c:voice');
    expect(b.rev).toBe(a.rev);
    const c = await dropPendingForChapter(bookDir, CHAPTERS, 2);
    expect(c.rev).toBe(a.rev);
  });

  it('reset writes an empty file with a NEW fileId and rev 0 — never deletes it', async () => {
    const written = await recordPending(bookDir, CHAPTERS, serverEntry(1));
    const reset = await resetRevisions(bookDir);
    expect(existsSync(revisionsJsonPath(bookDir))).toBe(true);
    expect(reset.fileId).not.toBe(written.fileId);
    expect(reset.fileId).toMatch(/^\d{15}-[0-9a-f]{8}$/);
    expect(onDisk()).toEqual({ ...EMPTY, fileId: reset.fileId });
  });

  it('reset creates the file when it is missing', async () => {
    const reset = await resetRevisions(bookDir);
    expect(onDisk()).toEqual({ ...EMPTY, fileId: reset.fileId });
  });
});

describe('recordPending / dropPendingForChapter', () => {
  it('upserts one entry per chapter and drops only the named chapter', async () => {
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'r1'));
    await recordPending(bookDir, CHAPTERS, serverEntry(2, 'r2'));
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'r3'));
    expect((await readRevisions(bookDir, CHAPTERS)).pending.map((p) => p.id).sort()).toEqual(['r2', 'r3']);
    await dropPendingForChapter(bookDir, CHAPTERS, 1);
    expect((await readRevisions(bookDir, CHAPTERS)).pending.map((p) => p.id)).toEqual(['r2']);
  });

  it('plan 286 / #3704 — reconcilePendingAfterRestructure drops touched chapters and keeps the rest', async () => {
    seedRaw({ schema: 1, fileId: '000000000000001-a', rev: 4, pending: [serverEntry(3, 'r3'), serverEntry(4, 'r4')], dismissed: [], acceptedSelections: {}, timeline: {} });
    const chapters: ChapterRef[] = [{ id: 3, slug: '03-c' }, { id: 4, slug: '04-d' }];
    const out = await reconcilePendingAfterRestructure(bookDir, chapters, [3], new Map());
    expect(out.pending.map((p) => p.id)).toEqual(['r4']);
    expect(onDisk().rev).toBe(5);
    expect((onDisk().pending as StoredRevision[]).map((p) => p.id)).toEqual(['r4']);
  });

  it('plan 286 / #3704 — reconcilePendingAfterRestructure is a no-op (no write) when nothing matches', async () => {
    seedRaw({ schema: 1, fileId: '000000000000001-a', rev: 4, pending: [serverEntry(1, 'r1'), serverEntry(2, 'r2')], dismissed: [], acceptedSelections: {}, timeline: {} });
    await reconcilePendingAfterRestructure(bookDir, CHAPTERS, [7], new Map([[8, 9]]));
    expect(onDisk().rev).toBe(4);
  });

  it('#3704 — a stamped entry moves to its chapter\'s new id, keeping id and stamps', async () => {
    const entry = { ...serverEntry(1, 'r1'), chapterUuid: 'u1', renderedAt: 't' };
    seedRaw({ schema: 1, fileId: '000000000000001-a', rev: 4, pending: [entry], dismissed: [], acceptedSelections: {}, timeline: {} });
    const NEW: ChapterRef[] = [
      { id: 1, slug: '01-b', uuid: 'u2', audioRenderedAt: 't' },
      { id: 2, slug: '02-a', uuid: 'u1', audioRenderedAt: 't' },
    ];
    await reconcilePendingAfterRestructure(bookDir, NEW, [1, 2], new Map([[1, 2]]));
    expect(onDisk().rev).toBe(5);
    expect(onDisk().pending).toEqual([{ ...entry, chapterId: 2 }]);
    expect((await readRevisions(bookDir, NEW)).pending).toEqual([{ ...entry, chapterId: 2 }]);
  });

  it('#3704 — a legacy (origin-less) entry moves too: .previous.mp3 is probed at the NEW slug', async () => {
    const { origin: _origin, ...legacy } = serverEntry(1, 'r1');
    seedRaw({ schema: 1, fileId: '000000000000001-a', rev: 4, pending: [legacy], dismissed: [], acceptedSelections: {}, timeline: {} });
    writeFileSync(join(audioDir(bookDir), '02-a.previous.mp3'), 'PREV');
    const NEW: ChapterRef[] = [{ id: 1, slug: '01-b' }, { id: 2, slug: '02-a' }];
    await reconcilePendingAfterRestructure(bookDir, NEW, [1, 2], new Map([[1, 2]]));
    expect((onDisk().pending as StoredRevision[]).map((p) => [p.id, p.chapterId])).toEqual([['r1', 2]]);
  });

  it('#3704 — a moved entry survives a stale orphan already sitting at its destination id', async () => {
    const moved = { ...serverEntry(1, 'r1'), chapterUuid: 'u1', renderedAt: 't' };
    const orphan = { ...serverEntry(4, 'r4'), chapterUuid: 'u-gone', renderedAt: 't' };
    seedRaw({ schema: 1, fileId: '000000000000001-a', rev: 4, pending: [moved, orphan], dismissed: [], acceptedSelections: {}, timeline: {} });
    const NEW: ChapterRef[] = [{ id: 4, slug: '04-a', uuid: 'u1', audioRenderedAt: 't' }];
    await reconcilePendingAfterRestructure(bookDir, NEW, [1], new Map([[1, 4]]));
    expect(onDisk().pending).toEqual([{ ...moved, chapterId: 4 }]);
  });

  it('#3704 — a swap {1->2, 2->1} with both sources pending re-keys both entries (moves win over destinations)', async () => {
    const e1 = { ...serverEntry(1, 'r1'), chapterUuid: 'u1', renderedAt: 't' };
    const e2 = { ...serverEntry(2, 'r2'), chapterUuid: 'u2', renderedAt: 't' };
    seedRaw({ schema: 1, fileId: '000000000000001-a', rev: 4, pending: [e1, e2], dismissed: [], acceptedSelections: {}, timeline: {} });
    const NEW: ChapterRef[] = [
      { id: 1, slug: '01-b', uuid: 'u2', audioRenderedAt: 't' },
      { id: 2, slug: '02-a', uuid: 'u1', audioRenderedAt: 't' },
    ];
    await reconcilePendingAfterRestructure(bookDir, NEW, [1, 2], new Map([[1, 2], [2, 1]]));
    expect((onDisk().pending as StoredRevision[]).map((p) => [p.id, p.chapterId]).sort()).toEqual([['r1', 2], ['r2', 1]]);
  });

  it('#3704 — a chain {1->2, 2->3} with every source pending re-keys every entry', async () => {
    const e1 = { ...serverEntry(1, 'r1'), chapterUuid: 'u1', renderedAt: 't' };
    const e2 = { ...serverEntry(2, 'r2'), chapterUuid: 'u2', renderedAt: 't' };
    seedRaw({ schema: 1, fileId: '000000000000001-a', rev: 4, pending: [e1, e2], dismissed: [], acceptedSelections: {}, timeline: {} });
    const NEW: ChapterRef[] = [
      { id: 2, slug: '02-a', uuid: 'u1', audioRenderedAt: 't' },
      { id: 3, slug: '03-b', uuid: 'u2', audioRenderedAt: 't' },
    ];
    await reconcilePendingAfterRestructure(bookDir, NEW, [1, 2, 3], new Map([[1, 2], [2, 3]]));
    expect((onDisk().pending as StoredRevision[]).map((p) => [p.id, p.chapterId]).sort()).toEqual([['r1', 2], ['r2', 3]]);
  });
});

describe('lock key', () => {
  it('normalises the key: two spellings of one bookDir share one lock', () => {
    expect(otherSpelling()).not.toBe(bookDir);
    expect(revisionsLockKey(otherSpelling())).toBe(revisionsLockKey(bookDir));
    expect(revisionsLockKey(bookDir).startsWith('revisions:')).toBe(true);
  });

  it('concurrent writes through two spellings lose no update', async () => {
    await Promise.all([
      recordPending(bookDir, CHAPTERS, serverEntry(1, 'r1')),
      recordPending(otherSpelling(), CHAPTERS, serverEntry(2, 'r2')),
    ]);
    const file = await readRevisions(bookDir, CHAPTERS);
    expect(file.pending.map((p) => p.id).sort()).toEqual(['r1', 'r2']);
    expect(file.rev).toBe(2);
  });
});

describe('parseSelection', () => {
  it('accepts absence and integer-keyed A/B maps', () => {
    expect(parseSelection(undefined)).toEqual({ ok: true, value: undefined });
    expect(parseSelection({ '0': 'A', '3': 'B' })).toEqual({ ok: true, value: { '0': 'A', '3': 'B' } });
  });

  it('rejects non-objects, non-integer keys, values outside A/B, and dangerous keys', () => {
    for (const bad of [
      null,
      ['A'],
      'A',
      { x: 'A' },
      { '-1': 'A' },
      { '1.5': 'A' },
      { '01': 'A' },
      { '0': 'C' },
      JSON.parse('{"__proto__":{"0":"A"}}'),
      JSON.parse('{"constructor":"A"}'),
    ]) {
      expect(parseSelection(bad).ok).toBe(false);
    }
  });
});

describe('toRevisionsState', () => {
  it('drops `schema` and stamps the bookId', () => {
    const state = toRevisionsState('book-1', {
      schema: 1,
      fileId: 'f',
      rev: 2,
      pending: [],
      dismissed: [],
      acceptedSelections: {},
      timeline: {},
    });
    expect(state).toEqual({
      bookId: 'book-1',
      fileId: 'f',
      rev: 2,
      pending: [],
      dismissed: [],
      acceptedSelections: {},
      timeline: {},
    });
  });
});

describe('beginRevisionOp / commitRevisionOp', () => {
  it('accept: removes the entry, records the selection, appends a reversible `accepted`', async () => {
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'r-old'));
    await commitRevisionOp(bookDir, CHAPTERS, 'reject', 'r-old');
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'r1'));
    const begin = await beginRevisionOp(bookDir, CHAPTERS, 'accept', 'r1');
    expect(begin.kind).toBe('proceed');
    if (begin.kind === 'proceed') expect(begin.chapter).toEqual({ id: 1, slug: '01-one' });
    const before = (await readRevisions(bookDir, CHAPTERS)).rev;
    const commit = await commitRevisionOp(bookDir, CHAPTERS, 'accept', 'r1', { '0': 'B' });
    expect(commit.kind).toBe('committed');
    expect(commit.file.rev).toBe(before + 1);
    expect(commit.file.pending).toEqual([]);
    expect(commit.file.acceptedSelections.r1).toEqual({ '0': 'B' });
    expect(commit.file.timeline['1'].map((t) => [t.id, t.eventKind, t.reversible])).toEqual([
      ['r-old', 'rejected', false],
      ['r1', 'accepted', true],
    ]);
  });

  it('a retried accept is idempotent on TimelineEntry.id and writes nothing', async () => {
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'r1'));
    const done = await commitRevisionOp(bookDir, CHAPTERS, 'accept', 'r1');
    expect((await beginRevisionOp(bookDir, CHAPTERS, 'accept', 'r1')).kind).toBe('already-done');
    const again = await commitRevisionOp(bookDir, CHAPTERS, 'accept', 'r1');
    expect(again.kind).toBe('already-done');
    expect(again.file.rev).toBe(done.file.rev);
    expect(again.file.timeline['1']).toHaveLength(1);
  });

  it('a reject does not treat an `accepted` timeline entry as its own', async () => {
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'r1'));
    await commitRevisionOp(bookDir, CHAPTERS, 'accept', 'r1');
    expect((await beginRevisionOp(bookDir, CHAPTERS, 'reject', 'r1')).kind).toBe('not-found');
    expect((await commitRevisionOp(bookDir, CHAPTERS, 'reject', 'r1')).kind).toBe('gone');
  });

  it('a reject writes no acceptedSelections entry, even when a selection is sent', async () => {
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'r1'));
    const commit = await commitRevisionOp(bookDir, CHAPTERS, 'reject', 'r1', { '0': 'A' });
    expect(commit.kind).toBe('committed');
    expect(commit.file.acceptedSelections).toEqual({});
    expect(onDisk().acceptedSelections).toEqual({});
  });

  it('drops an entry whose chapter no longer exists and answers not-found', async () => {
    await recordPending(bookDir, CHAPTERS, serverEntry(9, 'r9'));
    const before = (await readRevisions(bookDir, CHAPTERS)).rev;
    const begin = await beginRevisionOp(bookDir, CHAPTERS, 'accept', 'r9');
    expect(begin.kind).toBe('not-found');
    expect(begin.file.pending).toEqual([]);
    expect(begin.file.rev).toBe(before + 1);
  });

  it('unknown and prototype-polluting ids are not-found / gone and write nothing', async () => {
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'r1'));
    const rev = (await readRevisions(bookDir, CHAPTERS)).rev;
    for (const id of ['nope', '__proto__', 'constructor']) {
      expect((await beginRevisionOp(bookDir, CHAPTERS, 'accept', id)).kind).toBe('not-found');
      expect((await commitRevisionOp(bookDir, CHAPTERS, 'accept', id)).kind).toBe('gone');
    }
    expect((await readRevisions(bookDir, CHAPTERS)).rev).toBe(rev);
  });

  it('a pending entry whose id is __proto__ is never accepted, and no __proto__ selection is written', async () => {
    seedRaw({ pending: [serverEntry(1, '__proto__')] });
    const begin = await beginRevisionOp(bookDir, CHAPTERS, 'accept', '__proto__');
    expect(begin.kind).toBe('not-found');
    const commit = await commitRevisionOp(bookDir, CHAPTERS, 'accept', '__proto__', { '0': 'A' });
    expect(commit.kind).toBe('gone');
    expect(Object.prototype.hasOwnProperty.call(onDisk().acceptedSelections ?? {}, '__proto__')).toBe(false);
  });

  it('step 3 answers gone and writes nothing when a NEWER upsert replaced the entry', async () => {
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'revision:1:1000'));
    await beginRevisionOp(bookDir, CHAPTERS, 'accept', 'revision:1:1000');
    const upsert = await recordPending(bookDir, CHAPTERS, serverEntry(1, 'revision:1:2000'));
    const commit = await commitRevisionOp(bookDir, CHAPTERS, 'accept', 'revision:1:1000');
    expect(commit.kind).toBe('gone');
    expect(commit.file.rev).toBe(upsert.rev);
    expect(commit.file.pending.map((p) => p.id)).toEqual(['revision:1:2000']);
    expect(commit.file.timeline).toEqual({});
  });

  it('step 3 answers gone when an opposing op finished first', async () => {
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'r1'));
    await beginRevisionOp(bookDir, CHAPTERS, 'accept', 'r1');
    await beginRevisionOp(bookDir, CHAPTERS, 'reject', 'r1');
    expect((await commitRevisionOp(bookDir, CHAPTERS, 'reject', 'r1')).kind).toBe('committed');
    const late = await commitRevisionOp(bookDir, CHAPTERS, 'accept', 'r1');
    expect(late.kind).toBe('gone');
    expect(late.file.timeline['1'].map((t) => t.eventKind)).toEqual(['rejected']);
  });

  it('commits a server entry that a LATER legacy entry for the same chapter shadows in the stored view (no .previous.mp3)', async () => {
    seedRaw({
      pending: [serverEntry(1, 'r-srv'), { id: 'legacy-late', chapterId: 1, characterId: 'c', playable: true, segments: [] }],
    });
    expect((await beginRevisionOp(bookDir, CHAPTERS, 'accept', 'r-srv')).kind).toBe('proceed');
    const commit = await commitRevisionOp(bookDir, CHAPTERS, 'accept', 'r-srv', { '0': 'A' });
    expect(commit.kind).toBe('committed');
    expect(commit.file.timeline['1'].map((t) => [t.id, t.eventKind])).toEqual([['r-srv', 'accepted']]);
  });

  it('a reset while an op waits for its final write: gone, and nothing is written into the reset file', async () => {
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'r1'));
    await beginRevisionOp(bookDir, CHAPTERS, 'accept', 'r1');
    const reset = await resetRevisions(bookDir);
    const commit = await commitRevisionOp(bookDir, CHAPTERS, 'accept', 'r1', { '0': 'A' });
    expect(commit.kind).toBe('gone');
    expect(onDisk()).toEqual({ ...EMPTY, fileId: reset.fileId });
  });
});

describe('lock serialisation — accept racing recordPending', () => {
  it('commit queued first: committed, then the new entry lands', async () => {
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'revision:1:1000'));
    await beginRevisionOp(bookDir, CHAPTERS, 'accept', 'revision:1:1000');
    const [commit] = await Promise.all([
      commitRevisionOp(bookDir, CHAPTERS, 'accept', 'revision:1:1000'),
      recordPending(bookDir, CHAPTERS, serverEntry(1, 'revision:1:2000')),
    ]);
    expect(commit.kind).toBe('committed');
    const file = await readRevisions(bookDir, CHAPTERS);
    expect(file.pending.map((p) => p.id)).toEqual(['revision:1:2000']);
    expect(file.timeline['1'].map((t) => t.id)).toEqual(['revision:1:1000']);
    expect(file.rev).toBe(3);
  });

  it('upsert queued first: gone, and the new entry survives', async () => {
    await recordPending(bookDir, CHAPTERS, serverEntry(1, 'revision:1:1000'));
    await beginRevisionOp(bookDir, CHAPTERS, 'accept', 'revision:1:1000');
    const [, commit] = await Promise.all([
      recordPending(bookDir, CHAPTERS, serverEntry(1, 'revision:1:2000')),
      commitRevisionOp(bookDir, CHAPTERS, 'accept', 'revision:1:1000'),
    ]);
    expect(commit.kind).toBe('gone');
    const file = await readRevisions(bookDir, CHAPTERS);
    expect(file.pending.map((p) => p.id)).toEqual(['revision:1:2000']);
    expect(file.timeline).toEqual({});
    expect(file.rev).toBe(2);
  });
});

describe('identity stamps (#3400)', () => {
  const stamped = (over: Partial<StoredRevision> = {}): StoredRevision => ({
    ...serverEntry(1, 'r-s'),
    chapterUuid: 'u1',
    renderedAt: 't1',
    ...over,
  });
  const ch = (over: Partial<ChapterRef> = {}): ChapterRef[] => [
    { id: 1, slug: '01-one', uuid: 'u1', audioRenderedAt: 't1', ...over },
    { id: 2, slug: '02-two', uuid: 'u2' },
  ];

  it('a stamped entry is visible and proceeds while its chapter matches', async () => {
    seedRaw({ ...EMPTY, pending: [stamped()] });
    expect((await readRevisions(bookDir, ch())).pending.map((p) => p.id)).toEqual(['r-s']);
    expect((await beginRevisionOp(bookDir, ch(), 'accept', 'r-s')).kind).toBe('proceed');
  });

  it.each([
    ['a different uuid at the id (renumbered)', { uuid: 'other' }],
    ['a re-rendered chapter (render stamp moved)', { audioRenderedAt: 't2' }],
    ['a chapter with no render stamp', { audioRenderedAt: undefined }],
  ])('refuses and hides a stamped entry for %s, and the next write drops it', async (_n, over) => {
    seedRaw({ ...EMPTY, pending: [stamped()] });
    expect((await readRevisions(bookDir, ch(over))).pending).toEqual([]);
    expect((await beginRevisionOp(bookDir, ch(over), 'accept', 'r-s')).kind).toBe('not-found');
    await dismissDriftId(bookDir, ch(over), 'd1');
    expect((onDisk().pending as unknown[]).length).toBe(0);
  });

  describe("the previous take's time (E6)", () => {
    const widened = () => stamped({ takeId: 'b', previousTakeId: 'a', previousRenderedAt: 't0' });

    it.each([
      ["the new take's time", 't1'],
      ["the previous take's time (a restore stamped it)", 't0'],
    ])('matches a chapter carrying %s', async (_n, audioRenderedAt) => {
      seedRaw({ ...EMPTY, pending: [widened()] });
      expect((await readRevisions(bookDir, ch({ audioRenderedAt }))).pending.map((p) => p.id)).toEqual(['r-s']);
      expect((await beginRevisionOp(bookDir, ch({ audioRenderedAt }), 'reject', 'r-s')).kind).toBe('proceed');
    });

    it.each([
      ['a later render', 't2'],
      ['no render stamp', undefined],
    ])('does not match a chapter carrying %s', (_n, audioRenderedAt) => {
      expect(entryMatchesChapter(widened(), ch({ audioRenderedAt })[0])).toBe(false);
    });

    it.each([
      ['absent', stamped()],
      ['null', stamped({ previousRenderedAt: null })],
    ])('an entry whose previousRenderedAt is %s matches on renderedAt alone', (_n, entry) => {
      expect(entryMatchesChapter(entry, ch()[0])).toBe(true);
      expect(entryMatchesChapter(entry, ch({ audioRenderedAt: 't0' })[0])).toBe(false);
      /* Both sides absent is not a match. */
      expect(entryMatchesChapter(entry, ch({ audioRenderedAt: undefined })[0])).toBe(false);
      expect(entryMatchesChapter(entry, { ...ch()[0], audioRenderedAt: null as unknown as string })).toBe(false);
    });

    it("the previous take's time does not excuse a different chapter uuid", () => {
      expect(entryMatchesChapter(widened(), ch({ uuid: 'other', audioRenderedAt: 't0' })[0])).toBe(false);
    });
  });

  describe('normalisation of the take fields', () => {
    it.each([
      ['strings', { takeId: 'b', previousTakeId: 'a', previousRenderedAt: 't0' }],
      ['null previous fields', { takeId: 'b', previousTakeId: null, previousRenderedAt: null }],
    ])('round-trips %s through a store write', async (_n, fields) => {
      await recordPending(bookDir, ch(), stamped(fields));
      await dismissDriftId(bookDir, ch(), 'd1');
      expect((onDisk().pending as unknown[])[0]).toMatchObject(fields);
      expect((await readRevisions(bookDir, ch())).pending[0]).toMatchObject(fields);
    });

    it.each([
      ['takeId', 7],
      ['takeId', null],
      ['previousTakeId', 7],
      ['previousRenderedAt', { at: 't0' }],
    ])('drops a malformed %s (%j) and keeps the entry', async (key, value) => {
      seedRaw({ ...EMPTY, pending: [{ ...stamped(), [key]: value }] });
      const [entry] = (await readRevisions(bookDir, ch())).pending;
      expect(entry.id).toBe('r-s');
      expect(entry).not.toHaveProperty(key);
    });
  });

  describe('a stale caller snapshot never costs a sibling chapter its entry', () => {
    const sibling = (): StoredRevision => ({ ...serverEntry(2, 'r-sib'), chapterUuid: 'u2', renderedAt: 't2-new' });
    /* The caller's snapshot predates the sibling's render; state.json (the truth) already carries it. */
    const staleSnapshot = (): ChapterRef[] => [
      { id: 1, slug: '01-one', uuid: 'u1', audioRenderedAt: 't1' },
      { id: 2, slug: '02-two', uuid: 'u2', audioRenderedAt: 't2-old' },
    ];
    const seedState = (chapter2RenderedAt: string) =>
      writeFileSync(
        stateJsonPath(bookDir),
        JSON.stringify({
          chapters: [
            { id: 1, slug: '01-one', uuid: 'u1', audioRenderedAt: 't1' },
            { id: 2, slug: '02-two', uuid: 'u2', audioRenderedAt: chapter2RenderedAt },
          ],
        }),
      );

    it("recordPending for chapter 1 keeps chapter 2's fresh entry on disk", async () => {
      seedState('t2-new');
      seedRaw({ ...EMPTY, pending: [sibling()] });
      await recordPending(bookDir, staleSnapshot(), { ...serverEntry(1, 'r-one'), chapterUuid: 'u1', renderedAt: 't1' });
      expect((onDisk().pending as { id: string }[]).map((p) => p.id).sort()).toEqual(['r-one', 'r-sib']);
    });

    it('a genuinely mismatched entry is still dropped when state.json agrees with the snapshot', async () => {
      seedState('t2-old');
      seedRaw({ ...EMPTY, pending: [sibling()] });
      await recordPending(bookDir, staleSnapshot(), { ...serverEntry(1, 'r-one'), chapterUuid: 'u1', renderedAt: 't1' });
      expect((onDisk().pending as { id: string }[]).map((p) => p.id)).toEqual(['r-one']);
    });
  });

  it('a legacy entry (no stamps) is kept whatever the chapter carries', async () => {
    writeFileSync(join(audioDir(bookDir), '01-one.previous.mp3'), 'x');
    seedRaw({ ...EMPTY, pending: [{ ...serverEntry(1, 'r-l'), origin: undefined }] });
    expect((await readRevisions(bookDir, ch({ uuid: 'other', audioRenderedAt: 't9' }))).pending.map((p) => p.id)).toEqual(['r-l']);
  });
});

describe('previous take with a real extension (#4334)', () => {
  it('P5: the read view reports hasPreviousAudio: true for a legacy entry whose chapter has only .previous.ogg', async () => {
    writeFileSync(join(audioDir(bookDir), '01-one.previous.ogg'), 'PREV-OGG');
    seedRaw({ pending: [{ id: 'a', chapterId: 1, characterId: 'c', playable: true, segments: [] }] });
    const file = await readRevisions(bookDir, CHAPTERS);
    expect(file.pending).toEqual([
      { id: 'a', chapterId: 1, characterId: 'c', playable: true, hasPreviousAudio: true, segments: [] },
    ]);
  });
});
