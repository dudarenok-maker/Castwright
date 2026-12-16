/* #3507 — an edits-journal replay rebuilds the analysis cache in 'replace' mode
   like the restructure route does, so it must carry a no-text chapter's `[]` key
   to its new id too. The cache is real here (not mocked): a merge of chapters 1
   and 2 renumbers the no-text chapter 3 to id 2, and `isNoTextChapter` must hold
   there after the replay. */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyMerge, chapterIdMapByUuid, restructureIdMapByUuid, type RestructureSentence } from './restructure.js';
import type { BookStateJson } from './scan.js';
import type { ChapterHint } from '../store/manuscripts.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = join(resolve(__dirname, '..', '..'), 'handoff', 'cache');
const MANUSCRIPT_ID = 'm_journal_notext_carry_test';
const cachePath = join(CACHE_DIR, `${MANUSCRIPT_ID}.json`);

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'restructure-journal-notext-test-'));
  process.env.WORKSPACE_DIR = root;
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (existsSync(cachePath)) rmSync(cachePath, { force: true });
  delete process.env.WORKSPACE_DIR;
});

const sha = (b: string): string => createHash('sha256').update(b).digest('hex');
const sentence = (chapterId: number, id: number): RestructureSentence => ({
  id,
  chapterId,
  characterId: 'narrator',
  text: `c${chapterId}s${id}`,
});

function makeState(): BookStateJson {
  const titles = ['One', 'Two', 'Three', 'Four'];
  return {
    bookId: 'test-book',
    manuscriptId: MANUSCRIPT_ID,
    title: 'Test',
    author: 'Tester',
    series: 'Standalones',
    seriesPosition: null,
    isStandalone: true,
    manuscriptFile: 'manuscript.txt',
    castConfirmed: false,
    chapters: titles.map((t, i) => ({
      id: i + 1,
      title: t,
      slug: `0${i + 1}-${t.toLowerCase()}`,
      uuid: `uuid-${i + 1}`,
    })),
    coverGradient: ['#000', '#fff'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as BookStateJson;
}

const hints = (): ChapterHint[] => [
  { id: 1, title: 'One', body: 'a' },
  { id: 2, title: 'Two', body: 'b' },
  { id: 3, title: 'Three', body: '* * *' },
  { id: 4, title: 'Four', body: 'd' },
];

/** A crashed merge (default chapters 1+2): the new state landed, the edits and the cache did not.
    `chapterFourAnalysed: false` leaves chapter 4 with no sentences in the edits and no cache key. */
async function crashedMerge(carry: boolean, chapterIds = [1, 2], chapterFourAnalysed = true) {
  const dir = join(root, `book-${carry ? 'carry' : 'bare'}-${chapterIds.join('-')}-${chapterFourAnalysed}`);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  const oldState = makeState();
  const oldSentences = (chapterFourAnalysed ? [1, 2, 4] : [1, 2]).flatMap((c) => [sentence(c, 1), sentence(c, 2)]);
  const result = applyMerge(oldState, hints(), oldSentences, { chapterIds });
  const editsBytes = JSON.stringify({ sentences: oldSentences });
  writeFileSync(join(dir, '.audiobook', 'manuscript-edits.json'), editsBytes);
  writeFileSync(join(dir, '.audiobook', 'state.json'), JSON.stringify(result.state));

  const { saveAnalysisCache } = await import('../store/analysis-cache.js');
  await saveAnalysisCache(MANUSCRIPT_ID, {
    stage1: { characters: [], chapters: [] },
    chapters: {
      1: [sentence(1, 1)],
      2: [sentence(2, 1)],
      3: [],
      ...(chapterFourAnalysed ? { 4: [sentence(4, 1)] } : {}),
    },
  } as never);

  const mod = await import('./restructure-edits-journal.js');
  /* The route's current shape (chapters-restructure.ts): the cache remap and its nonce ride the
     journal too, with the merge survivor reset. A replay then takes the `remap` branch of the rebuild. */
  const idMap = chapterIdMapByUuid(oldState.chapters, result.state.chapters);
  await mod.writeRestructureEditsJournal(dir, {
    editsSha256: sha(editsBytes),
    chapters: result.state.chapters.map((c) => ({ id: c.id, uuid: c.uuid! })),
    remap: result.remap,
    cacheRemap: { idMap: [...idMap], resetNewIds: [idMap.get(chapterIds[0])!] },
    nonce: `nonce-${dir}`,
    ...(carry
      ? { carryNoText: restructureIdMapByUuid(oldState.chapters, result.state.chapters, result.mergedSources) }
      : {}),
  });
  return { dir, result, mod };
}

describe('journal replay keeps a no-text chapter no-text (#3507)', () => {
  it('N1 the replayed cache holds [] at the no-text chapter new id. Red if: the replay passes no carryNoText', async () => {
    const { dir, result, mod } = await crashedMerge(true);
    const newId = result.state.chapters.find((c) => c.uuid === 'uuid-3')!.id;
    expect(newId).toBe(2);
    expect(await mod.replayRestructureEditsJournal(dir, 'test-book')).toBe('replayed');
    const { loadAnalysisCache, isNoTextChapter } = await import('../store/analysis-cache.js');
    const cache = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(isNoTextChapter(cache, newId)).toBe(true);
  });

  it('N2 a journal without the map (written before this fix) still replays. Red if: the field is made required', async () => {
    const { dir, mod } = await crashedMerge(false);
    expect(await mod.replayRestructureEditsJournal(dir, 'test-book')).toBe('replayed');
  });

  it('N4 a replayed merge of the no-text chapter with an unanalysed chapter is not no-text. Red if: the map carries the survivor alone', async () => {
    const { dir, result, mod } = await crashedMerge(true, [3, 4], false);
    expect(await mod.replayRestructureEditsJournal(dir, 'test-book')).toBe('replayed');
    const { loadAnalysisCache, isNoTextChapter } = await import('../store/analysis-cache.js');
    const cache = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(isNoTextChapter(cache, result.state.chapters.find((c) => c.uuid === 'uuid-3')!.id)).toBe(false);
  });

  it('N5 a replayed merge of two no-text chapters stays no-text', async () => {
    const { saveAnalysisCache } = await import('../store/analysis-cache.js');
    const { dir, result, mod } = await crashedMerge(true, [3, 4], false);
    await saveAnalysisCache(MANUSCRIPT_ID, {
      stage1: { characters: [], chapters: [] },
      chapters: { 1: [sentence(1, 1)], 2: [sentence(2, 1)], 3: [], 4: [] },
    } as never);
    expect(await mod.replayRestructureEditsJournal(dir, 'test-book')).toBe('replayed');
    const { loadAnalysisCache, isNoTextChapter } = await import('../store/analysis-cache.js');
    const cache = await loadAnalysisCache(MANUSCRIPT_ID);
    expect(isNoTextChapter(cache, result.state.chapters.find((c) => c.uuid === 'uuid-3')!.id)).toBe(true);
  });

  it('N3 restructureIdMapByUuid maps old id to new id by uuid and skips a dropped or uuid-less chapter', () => {
    const old = [
      { id: 1, uuid: 'a' },
      { id: 2, uuid: 'b' },
      { id: 3 },
    ] as BookStateJson['chapters'];
    const next = [{ id: 1, uuid: 'b' }] as BookStateJson['chapters'];
    expect(restructureIdMapByUuid(old, next)).toEqual({ 2: 1 });
  });

  it('N6 restructureIdMapByUuid maps every merged member to the survivor', () => {
    const old = [
      { id: 1, uuid: 'a' },
      { id: 2, uuid: 'b' },
      { id: 3, uuid: 'c' },
    ] as BookStateJson['chapters'];
    const next = [
      { id: 1, uuid: 'a' },
      { id: 2, uuid: 'b' },
    ] as BookStateJson['chapters'];
    expect(restructureIdMapByUuid(old, next, { survivorUuid: 'b', oldIds: [2, 3] })).toEqual({ 1: 1, 2: 2, 3: 2 });
  });
});
