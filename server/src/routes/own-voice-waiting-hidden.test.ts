/* #7007 step 2 -- `state.json`'s `voicesWaiting` note: a book with the note and no row in
   cast.json or the waiting file is a book that could not be read, so no design, Keep, copy,
   delete or cleanup touches the voice files it may use.
   Shared mocks and fixtures: __test-helpers__/own-voice-write-paths.ts. */
import {
  KEY,
  QWEN_KEY,
  app,
  bookDir,
  bookId,
  design,
  designed,
  libraryEntry,
  libSlot,
  post,
  ptOf,
  readPt,
  readRow,
  readRows,
  row,
  setupOwnVoiceApp,
  stateOf,
  unanalysed,
  world,
  writeBook,
  writePt,
  qwenVoicePtPath,
  type Row,
} from './__test-helpers__/own-voice-write-paths.js';
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';

setupOwnVoiceApp();

const SPARROW = 'wren-sparrow';
type Route = 'design' | 'Keep';
const ROUTES: Route[] = ['design', 'Keep'];

const waiting = (t: string) => join(bookDir(t), '.audiobook', 'cast-reuse-carryover.json');
const castFile = (t: string) => join(bookDir(t), '.audiobook', 'cast.json');
/* As a re-parse leaves a book: no cast.json, its rows in the reuse carryover, the note. */
function reparse(t: string) {
  renameSync(castFile(t), waiting(t));
  stateOf(t, { castConfirmed: false, voicesWaiting: true });
}
const hideWaiting = (t: string) => renameSync(waiting(t), `${waiting(t)}.hidden`);
const reparseAndHide = (t: string) => {
  reparse(t);
  hideWaiting(t);
};

/* Her own voice is marked, or her book's cast is not confirmed and she shares Wren's id. */
const WRITERS = {
  'a character marked as having her own voice': () =>
    world({ linked: false, mark: 'ownVoiceId', slot: true, here: false }),
  'an unconfirmed character': () => {
    world({ linked: false, mark: 'sharedVoiceId', slot: true, here: false });
    stateOf('Book Two', { castConfirmed: false });
  },
};
const marked = WRITERS['a character marked as having her own voice'];

/** Design the row in Book Two, or Keep a preview of it; `damage` happens before that request. */
async function write(route: Route, damage: () => unknown = () => {}) {
  const own = (path: string, body: Row) =>
    post('Book Two', `${SPARROW}/${path}`, { modelKey: QWEN_KEY, sampleVoiceId: SPARROW, ...body });
  if (route === 'design') {
    await damage();
    return own('design-voice', {});
  }
  const preview = await own('design-voice', { preview: true });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  await damage();
  return own('promote-voice', { previewVoiceId: preview.body.voiceId });
}

const refused = (res: { status: number; body: Row }) => {
  expect(res.status, JSON.stringify(res.body)).toBe(500);
  expect(res.body.error).toMatch(/"Book One" could not be read/);
  expect(res.body.error).toMatch(/analyse it/);
};

describe('a design or Keep while the waiting file of a noted book is hidden (#7007)', () => {
  it.each(ROUTES.flatMap((route) => Object.keys(WRITERS).map((who) => [route, who] as const)))(
    '%s of %s is refused and the waiting voice keeps its file',
    async (route, who) => {
      WRITERS[who as keyof typeof WRITERS]();
      const rows = readRows('Book Two');
      const res = await write(route, () => reparseAndHide('Book One'));
      refused(res);
      expect(readPt(KEY)).toBe('WREN-VOICE');
      expect(readRows('Book Two')).toEqual(rows);
    },
  );

  const STARTS = [0, 5, 10, 20, 35, 50, 75, 100, 150, 250];
  it.each(
    ROUTES.flatMap((route) =>
      [150, 500, 1000].flatMap((ms) => STARTS.map((start) => [route, ms, start] as const)),
    ),
  )('%s never loses the voice to a file hidden for %i ms from %i ms on', async (route, ms, start) => {
    marked();
    let back: Promise<void> | undefined;
    await write(route, () => {
      reparse('Book One');
      back = new Promise((done) => {
        const hide = () => {
          hideWaiting('Book One');
          setTimeout(() => {
            renameSync(`${waiting('Book One')}.hidden`, waiting('Book One'));
            done();
          }, ms);
        };
        if (start) setTimeout(hide, start);
        else hide();
      });
    });
    await back;
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });
});

describe('the other askers of a noted book whose waiting file is hidden (#7007)', () => {
  it('"Don\'t reuse" gives the character a voice of her own, as beside an unread book', async () => {
    world({ linked: true, mark: 'sharedVoiceId', slot: true, here: false });
    reparseAndHide('Book One');
    const res = await post('Book Two', `${SPARROW}/decline-voice-link`, { fromBookId: bookId('Book Zero') });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(600);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    if (res.status === 200) expect(readRow('Book Two', SPARROW).voiceUuid).not.toBe('wren-uuid');
  });

  it('an emotion design is refused', async () => {
    marked();
    reparseAndHide('Book One');
    const res = await design(`${SPARROW}/design-voice`, { sampleVoiceId: SPARROW, emotion: 'angry' });
    refused(res);
    expect(existsSync(qwenVoicePtPath(`${KEY}__angry`))).toBe(false);
    expect(readPt(KEY)).toBe('WREN-VOICE');
  });

  it('copying a voice through a link into that book is refused', async () => {
    marked();
    writeBook('Book Three', 3, [
      row('echo', {
        name: 'Echo',
        matchedFrom: { bookId: bookId('Book One'), characterId: 'wren', bookTitle: 'Book One' },
      }),
      designed('bob', 'bob-uuid'),
    ]);
    reparseAndHide('Book One');
    const before = readRows('Book Three');
    const res = await post('Book Three', 'bob/copy-voice', {
      sourceBookId: bookId('Book Three'),
      sourceCharacterId: 'echo',
      replace: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).toMatch(/could not be read|try again/i);
    expect(readRows('Book Three')).toEqual(before);
  });

  it('deleting a My voice is refused', async () => {
    marked();
    await libraryEntry();
    writeBook('Book One', 1, [row('wren', { name: 'Wren', voiceUuid: 'lib-1', ...libSlot })]);
    reparseAndHide('Book One');
    const res = await request(app).delete('/api/voice-library/lib-1?confirm=true');
    expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(res.body)).toMatch(/analyse that book/i);
    const { readEntry } = await import('../workspace/voice-library.js');
    expect(await readEntry('lib-1')).toBeTruthy();
  });

  it('the series scan lists it among the books it cannot read', async () => {
    marked();
    reparseAndHide('Book One');
    const { scanSeriesFullCharactersForBookId } = await import('../workspace/series-full-cast-scan.js');
    const scan = await scanSeriesFullCharactersForBookId(bookId('Book Two'));
    expect(scan.unconfirmed.map((b) => b.bookTitle)).toEqual(['Book One']);
  });
});

describe('the startup cleanup and a noted book (#7007)', () => {
  const HOUR = 3_600_000;
  function withMood() {
    marked();
    writeBook('Book One', 1, [
      designed('wren', 'wren-uuid', {
        name: 'Wren',
        overrideTtsVoices: {
          qwen: { name: KEY, variants: { angry: { name: `${KEY}__angry` } } },
        },
      }),
    ]);
    writePt(`${KEY}__angry`, 'ANGRY-VOICE');
    writePt('qwen-nobody__angry', 'ORPHAN');
  }
  const sweep = async () => {
    const { sweepOrphanVariantFiles } = await import('./qwen-voice.js');
    return sweepOrphanVariantFiles(HOUR, Date.now() + 2 * HOUR);
  };

  it('keeps every variant file while the waiting file is hidden', async () => {
    withMood();
    reparseAndHide('Book One');
    expect(await sweep()).toBe(0);
    expect(readPt(`${KEY}__angry`)).toBe('ANGRY-VOICE');
    expect(readPt('qwen-nobody__angry')).toBe('ORPHAN');
  });

  it('removes only the file nothing names while the waiting file is there', async () => {
    withMood();
    reparse('Book One');
    expect(await sweep()).toBe(1);
    expect(readPt(`${KEY}__angry`)).toBe('ANGRY-VOICE');
  });
});

describe('books the note does not stop (#7007)', () => {
  const succeeds = async (route: Route) => {
    const res = await write(route);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(readPt(KEY)).toBe('WREN-VOICE');
    expect(ptOf(readRow('Book Two', SPARROW))).toBeTruthy();
  };

  it.each(ROUTES)('%s beside a never-analysed book of the series', async (route) => {
    marked();
    writeBook('Book Nine', 9, []);
    rmSync(castFile('Book Nine'));
    stateOf('Book Nine', { castConfirmed: false });
    await succeeds(route);
  });

  it.each(ROUTES)('%s beside a book of the series imported from an old backup', async (route) => {
    marked();
    unanalysed();
    stateOf('Book Nine', { series: JSON.parse(readFileSync(join(bookDir('Book Two'), '.audiobook', 'state.json'), 'utf8')).series });
    await succeeds(route);
  });

  it.each(ROUTES)('%s beside a book with the note and a readable cast', async (route) => {
    marked();
    stateOf('Book One', { voicesWaiting: true });
    writeFileSync(waiting('Book One'), JSON.stringify({ characters: [] }));
    await succeeds(route);
  });
});
