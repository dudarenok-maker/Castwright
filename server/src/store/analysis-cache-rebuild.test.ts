/* Unit tests for rebuildCacheFromEdits — plan 70c.

   The helper reads <library>/.analysis-cache/{manuscriptId}.json via
   loadAnalysisCache / saveAnalysisCache, so the test points the cache
   resolution at a tempdir by spoofing the module's CACHE_DIR constant via
   the WORKSPACE_DIR env knob is NOT applicable (cache is resolved relative
   to the server source root, not workspace). Instead we use a unique
   manuscriptId per test and clean up after. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { rebuildCacheFromEdits, refreshCacheFromEdits, refreshCacheFromSavedEdits } from './analysis-cache-rebuild.js';
import {
  cachePath,
  clearAnalysisCache,
  loadAnalysisCache,
  saveAnalysisCache,
} from './analysis-cache.js';
import { textHashForStale } from '../audio/segments-io.js';
import { stripAudioTags } from '../tts/text-normalize.js';

let tmp: string;
let editsPath: string;
let manuscriptId: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'audiobook-cache-rebuild-'));
  editsPath = join(tmp, 'manuscript-edits.json');
  manuscriptId = `m_rebuild_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
});

afterEach(async () => {
  await clearAnalysisCache(manuscriptId);
  if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('rebuildCacheFromEdits', () => {
  it('groups manuscript-edits.json sentences by chapterId in the stored order, not by id (#7092)', async () => {
    writeFileSync(
      editsPath,
      JSON.stringify({
        sentences: [
          { id: 1, chapterId: 1, characterId: 'narr', text: 'A1 head,' },
          { id: 7, chapterId: 1, characterId: 'sam', text: 'A1 tail.' },
          { id: 2, chapterId: 1, characterId: 'narr', text: 'A2' },
          { id: 1, chapterId: 2, characterId: 'sam', text: 'B1' },
        ],
      }),
    );

    await rebuildCacheFromEdits(manuscriptId, editsPath);
    const cache = await loadAnalysisCache(manuscriptId);

    expect(Object.keys(cache.chapters).sort()).toEqual(['1', '2']);
    expect(cache.chapters[1].map((s) => s.id)).toEqual([1, 7, 2]);
    expect(cache.chapters[1].map((s) => s.text)).toEqual(['A1 head,', 'A1 tail.', 'A2']);
    expect(cache.chapters[2][0].characterId).toBe('sam');
  });

  it('carries forward prior chapterCast / castDurations / stage1 / failedChapterIds', async () => {
    /* Seed a cache with metadata-only fields, then rebuild from edits.
       The metadata must persist so the analyzer's observed-rate samples
       and Phase 0 roster aren't lost on every restructure. */
    await saveAnalysisCache(manuscriptId, {
      chapters: {},
      chapterCast: { 1: [{ id: 'narr', name: 'Narrator', role: 'narrator', color: '#fff' }] },
      castDurations: { 1: 12345 },
      stage2Durations: { 1: 6789 },
      failedChapterIds: [2],
      stage1: {
        characters: [{ id: 'narr', name: 'Narrator', role: 'narrator', color: '#fff' }],
        chapters: [{ id: 1, title: 'One' }],
      },
    });
    writeFileSync(
      editsPath,
      JSON.stringify({
        sentences: [{ id: 1, chapterId: 1, characterId: 'narr', text: 'x' }],
      }),
    );

    await rebuildCacheFromEdits(manuscriptId, editsPath);
    const cache = await loadAnalysisCache(manuscriptId);

    expect(cache.chapterCast).toBeDefined();
    expect(cache.castDurations).toEqual({ 1: 12345 });
    expect(cache.stage2Durations).toEqual({ 1: 6789 });
    expect(cache.failedChapterIds).toEqual([2]);
    expect(cache.stage1?.characters[0].id).toBe('narr');
    expect(cache.chapters[1]).toHaveLength(1);
  });

  it('replace mode clears the cache when manuscript-edits.json has zero sentences', async () => {
    /* Seed a cache, then rebuild from an empty edits file — there is
       nothing to populate from, so dropping the cache is the right
       answer rather than serving stale chapters. */
    await saveAnalysisCache(manuscriptId, {
      chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'narr', text: 'stale' }] },
    });
    writeFileSync(editsPath, JSON.stringify({ sentences: [] }));

    await rebuildCacheFromEdits(manuscriptId, editsPath, { mode: 'replace' });
    const cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapters).toEqual({});
  });

  it('#3506 replace mode with a remap and zero sentences carries the records instead of clearing', async () => {
    /* A book paused before any Phase 1 roll: a cast per chapter, no takes. */
    const cast = (id: string) => [{ id, name: id, role: 'minor', color: '#fff' }];
    await saveAnalysisCache(manuscriptId, {
      chapters: {},
      chapterCast: { 1: cast('a'), 2: cast('b'), 3: cast('c') },
      castDurations: { 1: 11, 2: 12, 3: 13 },
    });
    writeFileSync(editsPath, JSON.stringify({ sentences: [] }));

    /* A reorder [3, 1, 2], with new chapter 1 (old 3) reset as a merge would. */
    await rebuildCacheFromEdits(manuscriptId, editsPath, {
      mode: 'replace',
      remap: {
        idMap: new Map([
          [1, 2],
          [2, 3],
          [3, 1],
        ]),
        resetNewIds: new Set([1]),
      },
    });
    const cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapters).toEqual({});
    expect(cache.chapterCast).toEqual({ 2: cast('a'), 3: cast('b') });
    expect(cache.castDurations).toEqual({ 2: 11, 3: 12 });
    expect(cache.pendingAttributionChapterIds).toEqual([1]);
  });

  it('#3506 replace mode with a remap and zero sentences leaves an absent cache absent', async () => {
    writeFileSync(editsPath, JSON.stringify({ sentences: [] }));
    await rebuildCacheFromEdits(manuscriptId, editsPath, {
      mode: 'replace',
      remap: { idMap: new Map([[1, 1]]), resetNewIds: new Set([1]) },
    });
    expect(existsSync(cachePath(manuscriptId))).toBe(false);
  });

  /* #3507 + #3506 — a restructure passes both: the remap moves the chapter-keyed records and a
     no-text chapter's `[]` take follows its chapter, in the same op, once per nonce. */
  it('#3507 a remap with carryNoText keeps the no-text [] take under its new id, with and without sentences', async () => {
    const cast = (id: string) => [{ id, name: id, role: 'minor', color: '#fff' }];
    /* Chapter 1 has text, 2 is no-text, 3 is no-text. A reorder [2, 3, 1]: old 2 -> 1, 3 -> 2, 1 -> 3. */
    const seed = () =>
      saveAnalysisCache(manuscriptId, {
        chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'narr', text: 'A1' }], 2: [], 3: [] },
        chapterCast: { 1: cast('a'), 2: cast('b') },
      });
    const opts = {
      mode: 'replace' as const,
      carryNoText: { 2: 1, 3: 2, 1: 3 },
      remap: { idMap: new Map([[2, 1], [3, 2], [1, 3]]), resetNewIds: new Set<number>(), nonce: 'n-1' },
    };

    await seed();
    writeFileSync(editsPath, JSON.stringify({ sentences: [{ id: 1, chapterId: 3, characterId: 'narr', text: 'A1' }] }));
    await rebuildCacheFromEdits(manuscriptId, editsPath, opts);
    let cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapters).toEqual({ 1: [], 2: [], 3: [{ id: 1, chapterId: 3, characterId: 'narr', text: 'A1' }] });
    expect(cache.chapterCast).toEqual({ 1: cast('b'), 3: cast('a') });

    /* A replay over the stamped cache is skipped whole. */
    await rebuildCacheFromEdits(manuscriptId, editsPath, opts);
    expect((await loadAnalysisCache(manuscriptId)).chapters).toEqual(cache.chapters);
    expect((await loadAnalysisCache(manuscriptId)).chapterCast).toEqual(cache.chapterCast);

    /* A book whose included chapters are all no-text has no sentences at all. */
    await clearAnalysisCache(manuscriptId);
    await saveAnalysisCache(manuscriptId, { chapters: { 1: [], 2: [] } });
    writeFileSync(editsPath, JSON.stringify({ sentences: [] }));
    await rebuildCacheFromEdits(manuscriptId, editsPath, {
      mode: 'replace',
      carryNoText: { 1: 2, 2: 1 },
      remap: { idMap: new Map([[1, 2], [2, 1]]), resetNewIds: new Set<number>() },
    });
    cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapters).toEqual({ 1: [], 2: [] });

    /* A merge of two no-text chapters resets its survivor, but it has nothing to attribute: not pending. */
    await clearAnalysisCache(manuscriptId);
    await saveAnalysisCache(manuscriptId, { chapters: { 1: [], 2: [], 3: [] } });
    await rebuildCacheFromEdits(manuscriptId, editsPath, {
      mode: 'replace',
      carryNoText: { 1: 1, 2: 1, 3: 2 },
      remap: { idMap: new Map([[1, 1], [3, 2]]), resetNewIds: new Set([1]) },
    });
    cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapters).toEqual({ 1: [], 2: [] });
    expect(cache.pendingAttributionChapterIds ?? []).toEqual([]);
  });

  /* #3506 pass 2 — the remap is not idempotent, so a nonce makes it apply once:
     the first rebuild remaps and stamps it, a second one with the same nonce
     leaves the records alone. A remap without a nonce applies every time, as before. */
  it('#3506 a remap with a nonce applies once; without one it applies every time', async () => {
    const cast = (id: string) => [{ id, name: id, role: 'minor', color: '#fff' }];
    const reorder = { idMap: new Map([[1, 2], [2, 3], [3, 1]]), resetNewIds: new Set<number>() };
    writeFileSync(editsPath, JSON.stringify({ sentences: [] }));
    const seed = () =>
      saveAnalysisCache(manuscriptId, { chapters: {}, chapterCast: { 1: cast('a'), 2: cast('b') } });

    await seed();
    for (let i = 0; i < 2; i++) {
      await rebuildCacheFromEdits(manuscriptId, editsPath, {
        mode: 'replace',
        remap: { ...reorder, nonce: 'n-1' },
      });
    }
    let cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapterCast).toEqual({ 2: cast('a'), 3: cast('b') });
    expect(cache.restructureRemapNonce).toBe('n-1');

    /* A different restructure's nonce remaps again. */
    await rebuildCacheFromEdits(manuscriptId, editsPath, {
      mode: 'replace',
      remap: { ...reorder, nonce: 'n-2' },
    });
    cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapterCast).toEqual({ 1: cast('b'), 3: cast('a') });

    await clearAnalysisCache(manuscriptId);
    await seed();
    for (let i = 0; i < 2; i++) {
      await rebuildCacheFromEdits(manuscriptId, editsPath, { mode: 'replace', remap: reorder });
    }
    cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapterCast).toEqual({ 1: cast('b'), 3: cast('a') });
    expect(cache.restructureRemapNonce).toBeUndefined();
  });

  it('replace mode clears the cache when manuscript-edits.json is missing', async () => {
    await saveAnalysisCache(manuscriptId, {
      chapters: { 1: [{ id: 1, chapterId: 1, characterId: 'narr', text: 'stale' }] },
    });
    /* editsPath never written — readJson returns null and the helper
       treats that as an empty sentence list. */
    await rebuildCacheFromEdits(manuscriptId, editsPath, { mode: 'replace' });
    const cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapters).toEqual({});
  });

  it('is idempotent — calling twice produces the same cache contents', async () => {
    writeFileSync(
      editsPath,
      JSON.stringify({
        sentences: [
          { id: 1, chapterId: 1, characterId: 'narr', text: 'A1' },
          { id: 2, chapterId: 1, characterId: 'narr', text: 'A2' },
        ],
      }),
    );

    await rebuildCacheFromEdits(manuscriptId, editsPath);
    const first = await loadAnalysisCache(manuscriptId);
    await rebuildCacheFromEdits(manuscriptId, editsPath);
    const second = await loadAnalysisCache(manuscriptId);

    expect(second.chapters).toEqual(first.chapters);
  });
});

describe('rebuildCacheFromEdits — overlay (plan 287 spec 2.2)', () => {
  const s = (id: number, chapterId: number, text: string) => ({ id, chapterId, characterId: 'narr', text });
  const stage1 = {
    characters: [{ id: 'narr', name: 'Narrator', role: 'narrator' as const, color: '#fff' }],
    chapters: [{ id: 1, title: 'One' }],
  };

  it('keeps a [] key and an excluded chapter; a carried chapter replaces wholesale; an absent non-excluded non-empty chapter is removed; P, records and takesPersisted untouched', async () => {
    await saveAnalysisCache(manuscriptId, {
      stage1,
      chapters: {
        1: [s(1, 1, 'keep'), s(2, 1, 'tombstoned')],
        2: [],
        3: [s(1, 3, 'excluded take')],
        4: [s(1, 4, 'emptied by the user')],
      },
      pendingAttributionChapterIds: [1],
      failedChapterIds: [2],
      failedChapterErrors: { '2': { code: 'attribution-incomplete', message: 'm', remediation: 'r', phase: 'attribution' } },
      takesPersisted: false,
      confirmReached: true,
    });
    /* The user deleted sentence 2 of chapter 1 (tombstoned, so the edits omit it)
       and every sentence of chapter 4. */
    writeFileSync(editsPath, JSON.stringify({ sentences: [s(1, 1, 'keep')] }));

    await rebuildCacheFromEdits(manuscriptId, editsPath, { excludedChapterIds: [3] });
    const cache = await loadAnalysisCache(manuscriptId);

    expect(cache.chapters[1].map((x) => x.text)).toEqual(['keep']);
    expect(Object.hasOwn(cache.chapters, 2)).toBe(true);
    expect(cache.chapters[2]).toEqual([]);
    expect(cache.chapters[3].map((x) => x.text)).toEqual(['excluded take']);
    expect(Object.hasOwn(cache.chapters, 4)).toBe(false);
    expect(cache.pendingAttributionChapterIds).toEqual([1]);
    expect(cache.failedChapterIds).toEqual([2]);
    expect(cache.failedChapterErrors?.['2']?.phase).toBe('attribution');
    expect(cache.takesPersisted).toBe(false);
    expect(cache.confirmReached).toBe(true);
  });

  it('overlay rebuild with an edits file that has no sentences keeps stage1, P, records and both flags; replace mode still clears', async () => {
    const seed = {
      stage1,
      chapters: { 1: [] as never[], 2: [s(1, 2, 'gone')] },
      pendingAttributionChapterIds: [1],
      failedChapterIds: [1],
      failedChapterErrors: { '1': { code: 'analyzer-timeout', message: 'm', remediation: 'r', phase: 'cast' as const } },
      takesPersisted: false,
      confirmReached: true as const,
    };
    await saveAnalysisCache(manuscriptId, seed);
    writeFileSync(editsPath, JSON.stringify({ sentences: [] }));

    await rebuildCacheFromEdits(manuscriptId, editsPath);
    const overlaid = await loadAnalysisCache(manuscriptId);
    expect(overlaid.stage1?.characters[0].id).toBe('narr');
    expect(overlaid.chapters).toEqual({ 1: [] });
    expect(overlaid.pendingAttributionChapterIds).toEqual([1]);
    expect(overlaid.failedChapterIds).toEqual([1]);
    expect(overlaid.failedChapterErrors?.['1']?.phase).toBe('cast');
    expect(overlaid.takesPersisted).toBe(false);
    expect(overlaid.confirmReached).toBe(true);

    await saveAnalysisCache(manuscriptId, seed);
    await rebuildCacheFromEdits(manuscriptId, editsPath, { mode: 'replace' });
    const replaced = await loadAnalysisCache(manuscriptId);
    expect(replaced.chapters).toEqual({});
    expect(replaced.stage1).toBeUndefined();
  });

  it("replace mode drops a prior [] key (restructure renumbers ids)", async () => {
    await saveAnalysisCache(manuscriptId, { chapters: { 1: [s(1, 1, 'a')], 2: [] } });
    writeFileSync(editsPath, JSON.stringify({ sentences: [s(1, 1, 'a')] }));
    await rebuildCacheFromEdits(manuscriptId, editsPath, { mode: 'replace' });
    const cache = await loadAnalysisCache(manuscriptId);
    expect(Object.keys(cache.chapters)).toEqual(['1']);
  });
});

describe('rebuildCacheFromEdits — cache version (#4031)', () => {
  const edits = { sentences: [{ id: 1, chapterId: 1, characterId: 'narr', text: 'x' }] };

  it('Review Focus 1: rebuilding a loaded legacy cache keeps it legacy; a loaded v2 cache stays v2', async () => {
    writeFileSync(editsPath, JSON.stringify(edits));
    await saveAnalysisCache(manuscriptId, { chapters: { 1: [] } });
    await rebuildCacheFromEdits(manuscriptId, editsPath);
    expect((await loadAnalysisCache(manuscriptId)).version).toBeUndefined();

    await saveAnalysisCache(manuscriptId, { chapters: { 1: [] }, version: 2 });
    await rebuildCacheFromEdits(manuscriptId, editsPath);
    expect((await loadAnalysisCache(manuscriptId)).version).toBe(2);
  });

  it('rebuilding with no prior cache file stamps version 2', async () => {
    writeFileSync(editsPath, JSON.stringify(edits));
    await rebuildCacheFromEdits(manuscriptId, editsPath);
    expect((await loadAnalysisCache(manuscriptId)).version).toBe(2);
  });
});

/* Plan 290 (#3837) — the stale-evidence marker gates the rebuild (M28). */
describe('refreshCacheFromEdits', () => {
  const s = (id: number, chapterId: number, text: string) => ({ id, chapterId, characterId: 'narr', text });
  const seed = { chapters: { 1: [s(1, 1, 'old-a')], 2: [s(1, 2, 'old-b')], 3: [] as never[] } };
  const edits = { sentences: [s(1, 1, 'new-a'), s(2, 1, 'new-a2')] };

  it('marker set + replace removes the cache file', async () => {
    await saveAnalysisCache(manuscriptId, seed);
    writeFileSync(editsPath, JSON.stringify(edits));
    expect(existsSync(cachePath(manuscriptId))).toBe(true);
    const out = await refreshCacheFromEdits(
      { manuscriptId, sentencesPredateChapters: true },
      editsPath,
      { mode: 'replace' },
    );
    expect(out).toBe('cleared');
    expect(existsSync(cachePath(manuscriptId))).toBe(false);
  });

  it('marker set + overlay leaves a seeded cache byte-identical', async () => {
    await saveAnalysisCache(manuscriptId, seed);
    writeFileSync(editsPath, JSON.stringify(edits));
    const before = readFileSync(cachePath(manuscriptId));
    const out = await refreshCacheFromEdits(
      { manuscriptId, sentencesPredateChapters: true },
      editsPath,
      { mode: 'overlay', excludedChapterIds: [2] },
    );
    expect(out).toBe('skipped');
    expect(readFileSync(cachePath(manuscriptId)).equals(before)).toBe(true);
  });

  it.each(['overlay', 'replace'] as const)(
    'no marker rebuilds exactly as rebuildCacheFromEdits does (%s)',
    async (mode) => {
      await saveAnalysisCache(manuscriptId, seed);
      writeFileSync(editsPath, JSON.stringify(edits));
      await rebuildCacheFromEdits(manuscriptId, editsPath, { mode, excludedChapterIds: [2] });
      const expected = await loadAnalysisCache(manuscriptId);

      await saveAnalysisCache(manuscriptId, seed);
      const out = await refreshCacheFromEdits({ manuscriptId }, editsPath, {
        mode,
        excludedChapterIds: [2],
      });
      expect(out).toBe('rebuilt');
      const got = await loadAnalysisCache(manuscriptId);
      expect({ ...got, updatedAt: undefined }).toEqual({ ...expected, updatedAt: undefined });
      expect(got.chapters[1].map((x) => x.text)).toEqual(['new-a', 'new-a2']);
    },
  );
});

/* #5214 — the copy of a book's saved edits into the cache is skipped when they hold no sentences. */
describe('refreshCacheFromSavedEdits', () => {
  const s = (id: number, chapterId: number, text: string) => ({ id, chapterId, characterId: 'narr', text });

  it('saved edits with no sentences leave the cached takes byte-identical', async () => {
    const bookDir = join(tmp, 'book');
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    await saveAnalysisCache(manuscriptId, { chapters: { 1: [s(1, 1, 'kept')], 2: [s(1, 2, 'kept-too')] } });
    writeFileSync(join(bookDir, '.audiobook', 'manuscript-edits.json'), JSON.stringify({ sentences: [] }));
    const before = readFileSync(cachePath(manuscriptId));
    expect(await refreshCacheFromSavedEdits({ manuscriptId }, bookDir, {})).toBe('no-edits');
    expect(readFileSync(cachePath(manuscriptId)).equals(before)).toBe(true);
  });
});

/* #5232 — `onlyChaptersWithTakes`: before Confirm the saved edits only replace takes the cache already holds. */
describe('rebuildCacheFromEdits onlyChaptersWithTakes', () => {
  const s = (id: number, chapterId: number, text: string) => ({ id, chapterId, characterId: 'narr', text });
  const edits = { sentences: [s(1, 1, 'edited-1'), s(1, 2, 'edited-2'), s(1, 4, 'edited-4')] };
  const seed = {
    chapters: { 1: [s(1, 1, 'cached-1')], 2: [s(1, 2, 'cached-2')], 3: [s(1, 3, 'cached-3')] },
    pendingAttributionChapterIds: [2],
  };

  it('replaces a held take; leaves a pending take, an uncarried take and an absent chapter alone', async () => {
    await saveAnalysisCache(manuscriptId, seed);
    writeFileSync(editsPath, JSON.stringify(edits));
    await rebuildCacheFromEdits(manuscriptId, editsPath, { onlyChaptersWithTakes: true });
    const cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapters[1].map((x) => x.text)).toEqual(['edited-1']);
    expect(cache.chapters[2].map((x) => x.text)).toEqual(['cached-2']);
    expect(cache.chapters[3].map((x) => x.text)).toEqual(['cached-3']);
    expect(Object.keys(cache.chapters).sort()).toEqual(['1', '2', '3']);
    expect(cache.pendingAttributionChapterIds).toEqual([2]);
  });

  it('the default overlay gives every edited chapter a take, so the option is what restricts it', async () => {
    await saveAnalysisCache(manuscriptId, seed);
    writeFileSync(editsPath, JSON.stringify(edits));
    await rebuildCacheFromEdits(manuscriptId, editsPath);
    expect(Object.keys((await loadAnalysisCache(manuscriptId)).chapters).sort()).toEqual(['1', '2', '4']);
  });

  it('through refreshCacheFromSavedEdits, a chapter the cache does not hold gains no key', async () => {
    const bookDir = join(tmp, 'book');
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    await saveAnalysisCache(manuscriptId, { chapters: { 1: [s(1, 1, 'cached-1')] } });
    writeFileSync(join(bookDir, '.audiobook', 'manuscript-edits.json'), JSON.stringify(edits));
    expect(await refreshCacheFromSavedEdits({ manuscriptId }, bookDir, { onlyChaptersWithTakes: true })).toBe('rebuilt');
    const cache = await loadAnalysisCache(manuscriptId);
    expect(Object.keys(cache.chapters)).toEqual(['1']);
    expect(cache.chapters[1][0].text).toBe('edited-1');
  });
});

/* #5437 — a hand-edited `sentences` entry that is not an object is dropped, the same way
   `sentencesOf` drops it, instead of throwing a TypeError or laying zero sentences over the cache. */
describe('a non-object entry in the saved edits (#5437)', () => {
  const s = (id: number, chapterId: number, text: string) => ({ id, chapterId, characterId: 'narr', text });
  const seed = () =>
    saveAnalysisCache(manuscriptId, { chapters: { 1: [s(1, 1, 'cached-1')], 2: [s(1, 2, 'cached-2')] } });
  const savedEdits = (body: unknown) => {
    const bookDir = join(tmp, 'book');
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    writeFileSync(join(bookDir, '.audiobook', 'manuscript-edits.json'), JSON.stringify(body));
    return bookDir;
  };

  it('rebuildCacheFromEdits (overlay) skips a null entry and keeps the real one', async () => {
    await seed();
    writeFileSync(editsPath, JSON.stringify({ sentences: [null, s(1, 1, 'edited-1')] }));

    await expect(rebuildCacheFromEdits(manuscriptId, editsPath)).resolves.toBeUndefined();
    const cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapters[1].map((x) => x.text)).toEqual(['edited-1']);
  });

  it('rebuildCacheFromEdits (replace) treats [null] like [] and clears the cache', async () => {
    await seed();
    writeFileSync(editsPath, JSON.stringify({ sentences: [null] }));

    await expect(rebuildCacheFromEdits(manuscriptId, editsPath, { mode: 'replace' })).resolves.toBeUndefined();
    const cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapters).toEqual({});
  });

  it('refreshCacheFromSavedEdits returns no-edits for only non-object entries and leaves the cache byte-identical', async () => {
    await seed();
    const before = readFileSync(cachePath(manuscriptId));

    expect(await refreshCacheFromSavedEdits({ manuscriptId }, savedEdits({ sentences: [null] }), {})).toBe('no-edits');
    expect(readFileSync(cachePath(manuscriptId)).equals(before)).toBe(true);

    expect(await refreshCacheFromSavedEdits({ manuscriptId }, savedEdits({ sentences: [null, 7, 'x'] }), {})).toBe(
      'no-edits',
    );
    expect(readFileSync(cachePath(manuscriptId)).equals(before)).toBe(true);
  });

  it('refreshCacheFromEdits (overlay) over [null] or [] skips and leaves the cache byte-identical, as the Generate, re-record and QA-repair guards need', async () => {
    await seed();
    const before = readFileSync(cachePath(manuscriptId));

    for (const body of [{ sentences: [null] }, { sentences: [null, 7, 'x'] }, { sentences: [] }]) {
      writeFileSync(editsPath, JSON.stringify(body));
      expect(await refreshCacheFromEdits({ manuscriptId }, editsPath, { excludedChapterIds: [] })).toBe('skipped');
      expect(readFileSync(cachePath(manuscriptId)).equals(before)).toBe(true);
    }
  });

  it('an entry without a numeric chapterId ([{}], [[]]) counts as no sentence in every path and keeps the cache', async () => {
    await seed();
    const before = readFileSync(cachePath(manuscriptId));

    for (const entry of [{}, [], { chapterId: '1' }, { chapterId: null }]) {
      const body = { sentences: [entry] };
      expect(await refreshCacheFromSavedEdits({ manuscriptId }, savedEdits(body), {})).toBe('no-edits');
      writeFileSync(editsPath, JSON.stringify(body));
      expect(await refreshCacheFromEdits({ manuscriptId }, editsPath, { excludedChapterIds: [] })).toBe('skipped');
      expect(readFileSync(cachePath(manuscriptId)).equals(before)).toBe(true);
    }

    // Beside a real sentence it is dropped, not grouped under an "undefined" chapter key.
    writeFileSync(editsPath, JSON.stringify({ sentences: [{}, [], s(1, 1, 'edited-1')] }));
    await rebuildCacheFromEdits(manuscriptId, editsPath);
    expect(Object.keys((await loadAnalysisCache(manuscriptId)).chapters)).toEqual(['1']);
  });

  it('rebuildCacheFromEdits (replace) treats [{}] like [] and clears the cache', async () => {
    await seed();
    writeFileSync(editsPath, JSON.stringify({ sentences: [{}] }));
    await rebuildCacheFromEdits(manuscriptId, editsPath, { mode: 'replace' });
    expect((await loadAnalysisCache(manuscriptId)).chapters).toEqual({});
  });

  it('refreshCacheFromEdits (replace) over [null] still clears, like []', async () => {
    await seed();
    writeFileSync(editsPath, JSON.stringify({ sentences: [null] }));

    expect(await refreshCacheFromEdits({ manuscriptId }, editsPath, { mode: 'replace' })).toBe('rebuilt');
    expect((await loadAnalysisCache(manuscriptId)).chapters).toEqual({});
  });

  it('refreshCacheFromSavedEdits rebuilds from the object entries and applies the overlay rule', async () => {
    await seed();

    expect(
      await refreshCacheFromSavedEdits({ manuscriptId }, savedEdits({ sentences: [null, s(1, 1, 'edited-1')] }), {}),
    ).toBe('rebuilt');
    const cache = await loadAnalysisCache(manuscriptId);
    expect(cache.chapters[1].map((x) => x.text)).toEqual(['edited-1']);
    expect(Object.hasOwn(cache.chapters, 2)).toBe(false);
  });
});

describe('#6708 — a chapter whose saved sentences keep a voice tag', () => {
  it('does not read as edited after it is rendered, once or again', async () => {
    const sentences = [
      { id: 1, chapterId: 1, characterId: 'mara', text: '“[excited] Run!”' },
      { id: 2, chapterId: 1, characterId: 'narr', text: 'said[emphatic]  Tom.' },
    ];
    writeFileSync(editsPath, JSON.stringify({ sentences }));
    /* The Generate view's own check. A computed path: the server build's root is
       server/src, so it cannot import the frontend statically. */
    const viewCheck = new URL('../../../src/lib/stale-chapters.ts', import.meta.url).href;
    const { isChapterTextEditedSinceRender } = (await import(/* @vite-ignore */ viewCheck)) as {
      isChapterTextEditedSinceRender: (
        rendered: Record<number, string>,
        current: Array<{ id: number; text: string }>,
      ) => boolean;
    };

    for (let render = 1; render <= 2; render++) {
      await rebuildCacheFromEdits(manuscriptId, editsPath);
      const cached = (await loadAnalysisCache(manuscriptId))!.chapters[1];
      /* The hash a render stamps (synthesise-chapter.ts). */
      const stamped = Object.fromEntries(
        cached.map((s) => [s.id, textHashForStale(stripAudioTags(s.text))]),
      );
      expect(isChapterTextEditedSinceRender(stamped, sentences)).toBe(false);
    }
  });
});
