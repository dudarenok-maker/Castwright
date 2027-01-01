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
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

/* Book Zero's voice is what Book Two's Wren Sparrow speaks with through her link; she has no slot.
   A German row links to her, and its book is re-parsed, so the row waits. */
function otherLanguageWorld() {
  writePt('qwen-zero-uuid', 'ZERO-VOICE');
  writeBook('Book Zero', 0, [designed('old', 'zero-uuid', { name: 'Elder Wren' })]);
  writeBook('Book Two', 2, [
    row(SPARROW, {
      name: 'Wren Sparrow',
      matchedFrom: { bookId: bookId('Book Zero'), characterId: 'old', bookTitle: 'Book Zero' },
    }),
  ]);
  writeBook('Book One', 1, [
    row('spatz', {
      name: 'Spatz',
      matchedFrom: { bookId: bookId('Book Two'), characterId: SPARROW, bookTitle: 'Book Two' },
    }),
  ]);
  stateOf('Book One', { language: 'de' });
}
const waitingRow = () => JSON.parse(readFileSync(waiting('Book One'), 'utf8')).characters[0] as Row;
const unhide = (t: string) => renameSync(`${waiting(t)}.hidden`, waiting(t));

describe('the step for speakers of another language and a noted book (#7007)', () => {
  it.each(ROUTES)('%s keeps the visible waiting row on the voice she had', async (route) => {
    otherLanguageWorld();
    const res = await write(route, () => reparse('Book One'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(waitingRow().overrideTtsVoices?.qwen?.name).toBe('qwen-zero-uuid');
  });

  it.each(ROUTES)('%s is refused while that waiting file is hidden', async (route) => {
    otherLanguageWorld();
    let rows: Row[] = [];
    let bytes = '';
    const res = await write(route, () => {
      rows = readRows('Book Two'); // after the Keep's preview
      reparse('Book One');
      bytes = readFileSync(waiting('Book One'), 'utf8');
      hideWaiting('Book One');
    });
    refused(res);
    expect(readRows('Book Two')).toEqual(rows);
    expect(readPt('qwen-zero-uuid')).toBe('ZERO-VOICE');
    unhide('Book One');
    expect(readFileSync(waiting('Book One'), 'utf8')).toBe(bytes);
  });

  it.each(ROUTES)('%s is not refused when the series has no book of another language', async (route) => {
    otherLanguageWorld();
    stateOf('Book One', { language: 'en' });
    /* The step still runs: the library holds a German book, in another series. */
    writeBook('Book Nine', 9, []);
    stateOf('Book Nine', { language: 'de', series: 'Another Series' });
    const elsewhere = join(bookDir('Book Nine'), '..', '..', 'Another Series');
    mkdirSync(elsewhere);
    renameSync(bookDir('Book Nine'), join(elsewhere, 'Book Nine'));
    const res = await write(route, () => reparseAndHide('Book One'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });

  it.each(ROUTES)('%s is not refused for a hidden book of another series', async (route) => {
    otherLanguageWorld();
    stateOf('Book One', { series: 'Another Series' });
    const res = await write(route, () => reparseAndHide('Book One'));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});

const stateFile = (t: string) => join(bookDir(t), '.audiobook', 'state.json');
/* state.json out of sight with the waiting file: alone, or beside the copy of it that an earlier
   write kept, from before the re-parse and so without the note. */
const STATE_LOSSES = {
  'with no backup': (t: string) => {
    reparseAndHide(t);
    renameSync(stateFile(t), `${stateFile(t)}.hidden`);
  },
  'with a backup from before the re-parse': (t: string) => {
    const before = readFileSync(stateFile(t), 'utf8');
    reparseAndHide(t);
    renameSync(stateFile(t), `${stateFile(t)}.hidden`);
    writeFileSync(`${stateFile(t)}.bak.1`, before);
  },
  'with a backup from before the cast was confirmed': (t: string) => {
    const before = JSON.parse(readFileSync(stateFile(t), 'utf8'));
    reparseAndHide(t);
    renameSync(stateFile(t), `${stateFile(t)}.hidden`);
    writeFileSync(`${stateFile(t)}.bak.1`, JSON.stringify({ ...before, castConfirmed: false }));
  },
};

describe.each(Object.entries(STATE_LOSSES))('state.json hidden with the waiting file, %s (#7007)', (_name, lose) => {
  it.each(ROUTES.flatMap((route) => Object.keys(WRITERS).map((who) => [route, who] as const)))(
    '%s of %s is refused and the waiting voice keeps its file',
    async (route, who) => {
      WRITERS[who as keyof typeof WRITERS]();
      const rows = readRows('Book Two');
      const res = await write(route, () => lose('Book One'));
      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.error).toMatch(/could not be read/);
      expect(readPt(KEY)).toBe('WREN-VOICE');
      expect(readRows('Book Two')).toEqual(rows);
    },
  );

  it('an emotion design is refused', async () => {
    marked();
    lose('Book One');
    const res = await design(`${SPARROW}/design-voice`, { sampleVoiceId: SPARROW, emotion: 'angry' });
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toMatch(/could not be read/);
    expect(existsSync(qwenVoicePtPath(`${KEY}__angry`))).toBe(false);
  });

  it('deleting a My voice is refused', async () => {
    marked();
    await libraryEntry();
    writeBook('Book One', 1, [row('wren', { name: 'Wren', voiceUuid: 'lib-1', ...libSlot })]);
    lose('Book One');
    const res = await request(app).delete('/api/voice-library/lib-1?confirm=true');
    expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
    const { readEntry } = await import('../workspace/voice-library.js');
    expect(await readEntry('lib-1')).toBeTruthy();
  });

  it('the startup cleanup keeps every variant file', async () => {
    marked();
    writePt(`${KEY}__angry`, 'ANGRY-VOICE');
    lose('Book One');
    const { sweepOrphanVariantFiles } = await import('./qwen-voice.js');
    expect(await sweepOrphanVariantFiles(3_600_000, Date.now() + 7_200_000)).toBe(0);
    expect(readPt(`${KEY}__angry`)).toBe('ANGRY-VOICE');
  });
});

describe('folders with no analysis to lose (#7007)', () => {
  it.each(ROUTES)('%s beside a never-analysed folder with no state.json', async (route) => {
    marked();
    mkdirSync(bookDir('Book Nine'), { recursive: true });
    writeFileSync(join(bookDir('Book Nine'), 'manuscript.txt'), 'placeholder');
    const res = await write(route);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  });
});