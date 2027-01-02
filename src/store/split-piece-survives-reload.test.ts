// @vitest-environment node
/* #7044 -- a split line's new piece survives a reload after a chapter change in a book with
   number gaps. Real manuscript reducer against the real book-state and chapter routers:
   the reducer numbers the piece, the server decides on reload which numbers it keeps. */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { manuscriptSlice, manuscriptActions, type ManuscriptState } from './manuscript-slice';

/* Imported by a computed path so the page's type check does not follow into the server. */
const server = (path: string) => import(/* @vite-ignore */ pathToFileURL(resolve('server/src', path)).href);

let root: string;
let url: string;
let close: () => void;
let makeBookId: (author: string, series: string, title: string) => string;
const env = { ...process.env };

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'audiobook-split-piece-test-'));
  process.env.WORKSPACE_DIR = root;
  process.env.USER_SETTINGS_FILE = join(root, 'user-settings.json');
  const express = createRequire(resolve('server/package.json'))('express');
  const app = express();
  app.use(express.json());
  app.use('/api/books', (await server('routes/book-state.ts')).bookStateRouter);
  app.use('/api/books', (await server('routes/chapters-restructure.ts')).chaptersRestructureRouter);
  ({ makeBookId } = await server('workspace/paths.ts'));
  const listener = app.listen(0, '127.0.0.1');
  await new Promise((done) => listener.once('listening', done));
  url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/api/books`;
  close = () => listener.close();
}, 60_000);

afterAll(() => {
  close?.();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  process.env = env;
});

const line = (chapterId: number, id: number) => ({
  id,
  chapterId,
  characterId: 'narr',
  text: `Chapter ${chapterId}, line ${id}.`,
});
/* Chapter one has six lines, the others three. */
const SENTENCES = [
  ...[1, 2, 3, 4, 5, 6].map((id) => line(1, id)),
  ...[1, 2, 3].map((id) => line(2, id)),
  ...[1, 2, 3].map((id) => line(3, id)),
];

async function seed(title: string) {
  const bookId = makeBookId('Split Test', 'Standalones', title);
  const dir = join(root, 'books', 'Split Test', 'Standalones', title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  const names = ['One', 'Two', 'Three'];
  const inBook = (file: string) => join(dir, '.audiobook', file);
  writeFileSync(
    join(dir, 'manuscript.md'),
    /* The chapter changes check the saved sentences against this text. */
    names
      .map((n, i) => `# Chapter ${n}\n\n${SENTENCES.filter((s) => s.chapterId === i + 1).map((s) => s.text).join('\n')}\n`)
      .join('\n'),
  );
  writeFileSync(
    inBook('state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `m_${bookId}`,
      title,
      author: 'Split Test',
      series: 'Standalones',
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.md',
      castConfirmed: true,
      language: null,
      schema: 1,
      chapters: names.map((n, i) => ({
        id: i + 1,
        uuid: `u-${i + 1}`,
        /* A generic title, so that the title refresh has something to change. */
        title: i === 1 ? 'Chapter 2' : `Chapter ${n}`,
        slug: `0${i + 1}-chapter-${n.toLowerCase()}`,
      })),
      coverGradient: ['#000', '#fff'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
  );
  writeFileSync(inBook('manuscript-edits.json'), JSON.stringify({ sentences: SENTENCES }));
  writeFileSync(inBook('cast.json'), JSON.stringify({ characters: [] }));

  const api = `${url}/${bookId}`;
  let slice: ManuscriptState = manuscriptSlice.getInitialState();
  const dispatch = (action: Parameters<typeof manuscriptSlice.reducer>[1]) => {
    slice = manuscriptSlice.reducer(slice, action);
  };
  const send = async (method: string, path: string, body: unknown) => {
    const res = await fetch(`${api}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return res.json();
  };
  return {
    dispatch,
    sentences: () => slice.sentences,
    load: async () => {
      const res = await (await fetch(`${api}/state`)).json();
      slice = manuscriptSlice.getInitialState();
      dispatch(
        manuscriptActions.hydrateFromBookState({
          state: res.state,
          sentences: res.manuscriptEdits.sentences,
          mergedAwayKeys: res.manuscriptEdits.mergedAwayKeys,
        }),
      );
    },
    save: () =>
      send('PUT', '/state', {
        slice: 'manuscript',
        patch: { sentences: slice.sentences, mergedAwayKeys: slice.mergedAwayKeys },
      }),
    change: async (path: string, body: unknown) => {
      const res = await send('POST', `/chapters/${path}`, body);
      /* A rename answers with the chapter only: the page keeps its sentences. */
      if (res.sentenceRemap) {
        dispatch(manuscriptActions.applyChapterRestructure({ sentenceRemap: res.sentenceRemap }));
      }
    },
    onDisk: () =>
      (JSON.parse(readFileSync(inBook('manuscript-edits.json'), 'utf8')) as { sentences: typeof SENTENCES })
        .sentences,
  };
}

describe('a split line after a chapter change in a book with number gaps (#7044)', () => {
  it.each([
    ['exclude', 'exclude', { chapterIds: [3], excluded: true }],
    ['rename', '3/rename', { title: 'Renamed' }],
    ['refresh-titles', 'refresh-titles', {}],
  ])('%s: the new piece survives a reload and the next save', async (name, path, body) => {
    const book = await seed(`Book ${name}`);
    await book.load();
    book.dispatch(manuscriptActions.mergeSentences({ chapterId: 1, sentenceIds: [4, 5] }));
    await book.save();
    await book.change(path, body);
    await book.save();
    book.dispatch(manuscriptActions.mergeSentences({ chapterId: 1, sentenceIds: [4, 6] }));
    await book.save();
    book.dispatch(
      manuscriptActions.splitSentence({
        chapterId: 2,
        sentenceId: 2,
        offsets: ['Chapter 2, '.length],
        characterIds: ['narr', 'narr'],
      }),
    );
    await book.save();

    await book.load();
    expect(book.sentences().map((s) => s.text)).toContain('line 2.');
    book.dispatch(
      manuscriptActions.setSentenceCharacter({ chapterId: 2, sentenceId: 1, characterId: 'sam' }),
    );
    await book.save();

    expect(book.onDisk().map((s) => s.text)).toContain('line 2.');
  });
});
