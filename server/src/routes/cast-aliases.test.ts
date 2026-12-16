/* Integration tests for the cast-aliases router.

   Sets up a tempdir workspace with a fake book whose cast has one
   over-merged alias ("Garrow" sitting on "Saltgrave Figure"), plus a
   matching chapterCast snapshot that originally listed "Garrow" as a
   separate character in two specific chapters. Drives the unlink-alias
   route and asserts:
     - cast.json: alias dropped from source; a new standalone character
       minted with the right inherited identity fields
     - response: impactedChapters lists ONLY the chapters where Garrow
       originally appeared, with candidate sentence IDs pulled from
       manuscript-edits.json (only sentences currently attributed to the
       source)
     - manuscript-edits.json is NOT mutated (sentence rewrites happen
       client-side via the reattribute modal calling setSentenceCharacter)

   Also exercises add-alias for the happy + dedup paths.

   Mirrors cast-merge.test.ts's lazy-import pattern: defer module imports
   until WORKSPACE_DIR is set so paths.ts captures the right root. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import request from 'supertest';

const AUTHOR = 'Test Author';
const SERIES = 'Standalones';
const TITLE = 'Cast Aliases Book';
const MANUSCRIPT_ID = 'm_aliases_test';

let workspaceRoot: string;
let bookDir: string;
let app: Express;
let bookId: string;
let cachePath: string;

/* #3773 — cast-lock-alone proofs. Every add-/unlink-/repoint-alias handler
   takes `book-op:<bookId>` BEFORE `withCastLock`, so two ROUTE calls race-for-
   race are serialised by book-op alone and the route-vs-route tests below stay
   green with `withCastLock` replaced by a no-op (confirmed: no-op cast lock
   green; no-op cast lock AND book-op red). The helper below parks the REAL
   route at its in-lock cast.json read and drives the second writer BELOW
   book-op — `persistEmotionVariant` takes the cast lock and no book-op — so
   only the cast lock separates the two. `vi.mock`s are hoisted passthroughs:
   `readJson` so the route's own read (bound at module load) can be parked,
   `withKeyLock` so the test can pin that the second writer took no book-op. */
const { lockKeyLog } = vi.hoisted(() => ({
  lockKeyLog: { on: false, keys: [] as string[] },
}));
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return { ...actual, readJson: vi.fn(actual.readJson) };
});
vi.mock('../workspace/file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/file-lock.js')>();
  return {
    ...actual,
    withKeyLock: ((key: string, ...rest: unknown[]) => {
      if (lockKeyLog.on) lockKeyLog.keys.push(key);
      return (actual.withKeyLock as (...a: unknown[]) => unknown)(key, ...rest);
    }) as typeof actual.withKeyLock,
  };
});

async function raceRouteAgainstCastLockOnlyWriter(opts: {
  castPath: string;
  startRoute: () => request.Test;
  startSecondWriter: () => Promise<unknown>;
}): Promise<{ resRoute: request.Response; second: unknown; windowKeys: string[] }> {
  const stateIo = await import('../workspace/state-io.js');
  const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
    '../workspace/state-io.js',
  );
  let released!: () => void;
  const gate = new Promise<void>((resolve) => {
    released = resolve;
  });
  let intercepted = false;
  let signalRead!: () => void;
  const readReached = new Promise<void>((resolve) => {
    signalRead = resolve;
  });
  /* The handler's FIRST cast.json read is the in-lock one (no upfront
     lock-free read): hold its resolution open behind the gate. */
  const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
    if (path !== opts.castPath || intercepted) return actual.readJson(path);
    intercepted = true;
    signalRead();
    const value = await actual.readJson(path); // real bytes, now — happens-before the second writer's write
    await gate;
    return value;
  });

  let resRoute: request.Response;
  let second: unknown;
  let windowKeys: string[] = [];
  let routePromise: request.Test | undefined;
  let secondPromise: Promise<unknown> | undefined;
  try {
    routePromise = opts.startRoute();
    routePromise.catch(() => {}); // supertest is lazy — force real dispatch now
    let reachTimer!: ReturnType<typeof setTimeout>;
    try {
      await Promise.race([
        readReached,
        new Promise<never>((_, rej) => {
          reachTimer = setTimeout(
            () => rej(new Error('HANG: the route never reached its in-lock cast.json read')),
            8_000,
          );
        }),
      ]);
    } finally {
      clearTimeout(reachTimer);
    }
    expect(intercepted).toBe(true);

    lockKeyLog.keys = [];
    lockKeyLog.on = true;
    secondPromise = opts.startSecondWriter();
    secondPromise.catch(() => {}); // force dispatch now (see above)
    // Generous head start: completes fully when unlocked (the bug window)
    // or queues behind the route's still-held lock when locked.
    await new Promise((r) => setTimeout(r, 50));
    lockKeyLog.on = false;
    windowKeys = [...lockKeyLog.keys];

    released();
    [resRoute, second] = await Promise.all([routePromise, secondPromise]);
  } finally {
    lockKeyLog.on = false;
    released(); // idempotent — a throw above still releases the held read
    spy.mockImplementation(actual.readJson);
    await Promise.allSettled([routePromise, secondPromise]);
  }
  return { resRoute, second, windowKeys };
}

const sourceCharacter = {
  id: 'saltgrave-figure',
  name: 'Saltgrave Figure',
  role: 'antagonist',
  color: 'eliza',
  gender: 'male',
  ageRange: 'adult',
  lines: 8,
  scenes: 3,
  /* These four aliases all came from an over-aggressive auto-fold step.
     "Garrow" is the one the test exercises — he's actually a real
     standalone cast member whose dialogue got folded into Saltgrave. */
  aliases: ['Sior', 'Jurek', 'Garrow', 'Shopkeeper'],
};

const otherCharacter = {
  id: 'wren',
  name: 'Wren',
  role: 'protagonist',
  color: 'halloran',
};

/* Manuscript-edits sentences. Chapter 1 has three lines attributed to
   Saltgrave (all candidates for un-link). Chapter 2 has two more (one
   in a chapter Garrow never appeared in originally, so it should NOT
   show as a candidate). Chapter 3 has one Wren line (untouched). */
const editsSentences = [
  { id: 1, chapterId: 1, characterId: 'saltgrave-figure', text: 'The shopkeeper laughed.' },
  { id: 2, chapterId: 1, characterId: 'saltgrave-figure', text: '"Garrow said that?"' },
  { id: 3, chapterId: 1, characterId: 'saltgrave-figure', text: '"He is one of us."' },
  { id: 4, chapterId: 2, characterId: 'saltgrave-figure', text: 'A new line.' },
  { id: 5, chapterId: 4, characterId: 'saltgrave-figure', text: 'Chapter 4 line.' },
  { id: 6, chapterId: 3, characterId: 'wren', text: 'I have to find him.' },
];

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-cast-aliases-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const [{ castAliasesRouter }, { makeBookId }] = await Promise.all([
    import('./cast-aliases.js'),
    import('../workspace/paths.js'),
  ]);
  bookId = makeBookId(AUTHOR, SERIES, TITLE);

  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: MANUSCRIPT_ID,
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: null,
      isStandalone: true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [
        { id: 1, title: 'One', slug: '01-one' },
        { id: 2, title: 'Two', slug: '02-two' },
        { id: 3, title: 'Three', slug: '03-three' },
        { id: 4, title: 'Four', slug: '04-four' },
      ],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(
    join(bookDir, '.audiobook', 'cast.json'),
    JSON.stringify({ characters: [sourceCharacter, otherCharacter] }),
  );
  writeFileSync(
    join(bookDir, '.audiobook', 'manuscript-edits.json'),
    JSON.stringify({ sentences: editsSentences }),
  );

  /* Phase 0a chapterCast: chapters 1 and 4 originally listed "Garrow" in
     their roster; chapter 2 did not (so the chapter-2 sentence currently
     attributed to Saltgrave should NOT surface as a candidate). Chapter
     3 only had Wren. */
  const testFileDir = dirname(fileURLToPath(import.meta.url));
  cachePath = resolve(testFileDir, '..', '..', 'handoff', 'cache', `${MANUSCRIPT_ID}.json`);
  mkdirSync(dirname(cachePath), { recursive: true });
  writeFileSync(
    cachePath,
    JSON.stringify({
      chapterCast: {
        1: [
          { id: 'garrow', name: 'Garrow', role: 'minor', color: 'halloran' },
          { id: 'wren', name: 'Wren', role: 'protagonist', color: 'halloran' },
        ],
        2: [{ id: 'wren', name: 'Wren', role: 'protagonist', color: 'halloran' }],
        3: [{ id: 'wren', name: 'Wren', role: 'protagonist', color: 'halloran' }],
        4: [{ id: 'garrow', name: 'Garrow', role: 'minor', color: 'halloran' }],
      },
      chapters: {},
      updatedAt: new Date().toISOString(),
    }),
  );

  app = express();
  app.use(express.json());
  app.use('/api/books', castAliasesRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
  if (cachePath) rmSync(cachePath, { force: true });
});

function readDisk<T>(rel: string): T {
  return JSON.parse(readFileSync(join(bookDir, '.audiobook', rel), 'utf8')) as T;
}

interface UnlinkRes {
  newCharacter: {
    id: string;
    name: string;
    aliases?: string[];
    gender?: string;
    ageRange?: string;
  };
  impactedChapters: Array<{ chapterId: number; candidateSentenceIds: number[] }>;
}

describe('cast-aliases router — unlink-alias', () => {
  it('strips the alias from the source, mints a standalone character, returns impacted chapters', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/unlink-alias`)
      .set('Content-Type', 'application/json')
      .send({ sourceCharacterId: 'saltgrave-figure', aliasName: 'Garrow' });

    expect(res.status).toBe(200);
    const body = res.body as UnlinkRes;

    /* New standalone character minted. Id is the slug of the alias; name
       preserves chip casing; gender + ageRange inherited from the source
       so the voice picker has something to work with on day one. */
    expect(body.newCharacter.id).toBe('garrow');
    expect(body.newCharacter.name).toBe('Garrow');
    expect(body.newCharacter.gender).toBe('male');
    expect(body.newCharacter.ageRange).toBe('adult');
    expect(body.newCharacter.aliases).toEqual([]);

    /* Impacted chapters derived from chapterCast: chapters 1 and 4 (NOT
       chapter 2 which never had Garrow in its Phase 0a roster). */
    expect(body.impactedChapters.map((c) => c.chapterId)).toEqual([1, 4]);
    /* Chapter 1 candidate sentences = all Saltgrave-attributed lines in
       chapter 1 (ids 1, 2, 3). Chapter 4 has one (id 5). */
    expect(body.impactedChapters[0].candidateSentenceIds).toEqual([1, 2, 3]);
    expect(body.impactedChapters[1].candidateSentenceIds).toEqual([5]);

    /* cast.json on disk: source's aliases trimmed, new character appended. */
    const cast = readDisk<{
      characters: Array<{ id: string; aliases?: string[] }>;
    }>('cast.json');
    expect(cast.characters.map((c) => c.id)).toEqual(['saltgrave-figure', 'wren', 'garrow']);
    const source = cast.characters.find((c) => c.id === 'saltgrave-figure')!;
    expect(source.aliases).toEqual(['Sior', 'Jurek', 'Shopkeeper']);

    /* manuscript-edits.json is NOT mutated — reattribution is the user's
       explicit per-sentence choice via the modal, not a server-side
       rewrite. Every sentence still points where it did before. */
    const edits = readDisk<{ sentences: Array<{ id: number; characterId: string }> }>(
      'manuscript-edits.json',
    );
    expect(edits.sentences.find((s) => s.id === 1)!.characterId).toBe('saltgrave-figure');
    expect(edits.sentences.find((s) => s.id === 5)!.characterId).toBe('saltgrave-figure');
  });

  it('mints a collision-suffixed id when the slug already exists', async () => {
    /* Seed an existing character whose id is the slug-of-target alias so the
       mint helper has to suffix. */
    const cast = readDisk<{ characters: Array<{ id: string; name: string; aliases?: string[] }> }>(
      'cast.json',
    );
    cast.characters.unshift({
      id: 'shopkeeper',
      name: 'A different Shopkeeper',
      aliases: [],
    });
    /* Put Shopkeeper back on Saltgrave as an alias to unlink. */
    const nev = cast.characters.find((c) => c.id === 'saltgrave-figure')!;
    nev.aliases = ['Sior', 'Jurek', 'Shopkeeper'];
    writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify(cast));

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/unlink-alias`)
      .send({ sourceCharacterId: 'saltgrave-figure', aliasName: 'Shopkeeper' });

    expect(res.status).toBe(200);
    const body = res.body as UnlinkRes;
    /* Existing 'shopkeeper' is left in place; the new mint suffixes to
       'shopkeeper-2'. */
    expect(body.newCharacter.id).toBe('shopkeeper-2');
    const updated = readDisk<{ characters: Array<{ id: string }> }>('cast.json');
    expect(updated.characters.some((c) => c.id === 'shopkeeper')).toBe(true);
    expect(updated.characters.some((c) => c.id === 'shopkeeper-2')).toBe(true);
  });

  it('400s when sourceCharacterId or aliasName is missing', async () => {
    const r1 = await request(app)
      .post(`/api/books/${bookId}/cast/unlink-alias`)
      .send({ aliasName: 'Garrow' });
    expect(r1.status).toBe(400);

    const r2 = await request(app)
      .post(`/api/books/${bookId}/cast/unlink-alias`)
      .send({ sourceCharacterId: 'saltgrave-figure' });
    expect(r2.status).toBe(400);
  });

  it('404s when the source character is not in the cast', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/unlink-alias`)
      .send({ sourceCharacterId: 'ghost', aliasName: 'Garrow' });
    expect(res.status).toBe(404);
  });

  it('404s when the alias is not on the source character', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/unlink-alias`)
      .send({ sourceCharacterId: 'wren', aliasName: 'Garrow' });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/not on/);
  });

  it('404s when the book is unknown', async () => {
    const res = await request(app)
      .post(`/api/books/no-such-book/cast/unlink-alias`)
      .send({ sourceCharacterId: 'saltgrave-figure', aliasName: 'Garrow' });
    expect(res.status).toBe(404);
  });
});

describe('cast-aliases router — add-alias', () => {
  /* Seed a clean cast for the add-alias tests — re-write rather than
     depending on prior describe-block state. */
  beforeAll(() => {
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          {
            id: 'wren',
            name: 'Wren',
            role: 'protagonist',
            color: 'halloran',
            aliases: ['Foster'],
          },
        ],
      }),
    );
  });

  it('appends a new alias and dedupes case-insensitively', async () => {
    const r1 = await request(app)
      .post(`/api/books/${bookId}/cast/add-alias`)
      .send({ characterId: 'wren', aliasName: 'Sofi' });
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({ characterId: 'wren', alias: 'Sofi', alreadyPresent: false });
    /* cast.json on disk reflects the append. */
    const c1 = readDisk<{ characters: Array<{ id: string; aliases?: string[] }> }>(
      'cast.json',
    ).characters.find((c) => c.id === 'wren')!;
    expect(c1.aliases).toEqual(['Foster', 'Sofi']);

    /* Idempotent re-add: lowercased dedup is honoured, response flags
       alreadyPresent=true, on-disk list still length 2. */
    const r2 = await request(app)
      .post(`/api/books/${bookId}/cast/add-alias`)
      .send({ characterId: 'wren', aliasName: 'sofi' });
    expect(r2.status).toBe(200);
    expect(r2.body).toMatchObject({ alreadyPresent: true });
    const c2 = readDisk<{ characters: Array<{ id: string; aliases?: string[] }> }>(
      'cast.json',
    ).characters.find((c) => c.id === 'wren')!;
    expect(c2.aliases).toEqual(['Foster', 'Sofi']);
  });

  it('400s when the alias matches the character\'s own name', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/add-alias`)
      .send({ characterId: 'wren', aliasName: 'Wren' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/own name/);
  });

  it('400s when either field is missing', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/add-alias`)
      .send({ characterId: 'wren' });
    expect(res.status).toBe(400);
  });

  it('404s when the character is unknown', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/add-alias`)
      .send({ characterId: 'ghost', aliasName: 'Foo' });
    expect(res.status).toBe(404);
  });
});

describe('cast-aliases router — repoint-alias', () => {
  beforeEach(() => {
    /* Re-seed a clean two-character cast (Garrow on Saltgrave, Wren empty)
       so this block is independent of the unlink block's mutations. */
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({ characters: [sourceCharacter, otherCharacter] }),
    );
  });

  it('moves the alias from source to target, returns impacted chapters, does not mutate edits', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/repoint-alias`)
      .set('Content-Type', 'application/json')
      .send({ sourceCharacterId: 'saltgrave-figure', aliasName: 'Garrow', targetCharacterId: 'wren' });

    expect(res.status).toBe(200);
    expect(res.body.alreadyPresent).toBe(false);
    expect(res.body.impactedChapters.map((c: { chapterId: number }) => c.chapterId)).toEqual([1, 4]);
    expect(res.body.impactedChapters[0].candidateSentenceIds).toEqual([1, 2, 3]);

    const cast = readDisk<{ characters: Array<{ id: string; name: string; aliases?: string[] }> }>('cast.json');
    // No new character minted — roster length unchanged.
    expect(cast.characters.map((c) => c.id)).toEqual(['saltgrave-figure', 'wren']);
    expect(cast.characters.find((c) => c.id === 'saltgrave-figure')!.aliases).toEqual(['Sior', 'Jurek', 'Shopkeeper']);
    expect(cast.characters.find((c) => c.id === 'wren')!.aliases).toEqual(['Garrow']);

    const edits = readDisk<{ sentences: Array<{ id: number; characterId: string }> }>('manuscript-edits.json');
    expect(edits.sentences.find((s) => s.id === 1)!.characterId).toBe('saltgrave-figure');
  });

  it('is idempotent when the target already carries the alias (alreadyPresent, still strips source)', async () => {
    // Pre-seed Garrow onto wren too.
    const cast = readDisk<{ characters: Array<{ id: string; aliases?: string[] }> }>('cast.json');
    cast.characters.find((c) => c.id === 'wren')!.aliases = ['Garrow'];
    writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify(cast));

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/repoint-alias`)
      .send({ sourceCharacterId: 'saltgrave-figure', aliasName: 'Garrow', targetCharacterId: 'wren' });

    expect(res.status).toBe(200);
    expect(res.body.alreadyPresent).toBe(true);
    const after = readDisk<{ characters: Array<{ id: string; aliases?: string[] }> }>('cast.json');
    expect(after.characters.find((c) => c.id === 'saltgrave-figure')!.aliases).toEqual(['Sior', 'Jurek', 'Shopkeeper']);
    expect(after.characters.find((c) => c.id === 'wren')!.aliases).toEqual(['Garrow']); // no dup
  });

  it('treats alias === target primary name as alreadyPresent (strip, no 400)', async () => {
    // Rename wren's alias case: move "Wren" (matches wren.name) — strip from source, no append, no error.
    const cast = readDisk<{ characters: Array<{ id: string; name: string; aliases?: string[] }> }>('cast.json');
    cast.characters.find((c) => c.id === 'saltgrave-figure')!.aliases = ['Sior', 'Wren'];
    writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify(cast));

    const res = await request(app)
      .post(`/api/books/${bookId}/cast/repoint-alias`)
      .send({ sourceCharacterId: 'saltgrave-figure', aliasName: 'Wren', targetCharacterId: 'wren' });

    expect(res.status).toBe(200);
    expect(res.body.alreadyPresent).toBe(true);
    const after = readDisk<{ characters: Array<{ id: string; name: string; aliases?: string[] }> }>('cast.json');
    expect(after.characters.find((c) => c.id === 'saltgrave-figure')!.aliases).toEqual(['Sior']);
    expect(after.characters.find((c) => c.id === 'wren')!.aliases ?? []).toEqual([]); // name already covers it
  });

  it('400s when target === source', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/repoint-alias`)
      .send({ sourceCharacterId: 'saltgrave-figure', aliasName: 'Garrow', targetCharacterId: 'saltgrave-figure' });
    expect(res.status).toBe(400);
  });

  it('404s on unknown target', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/repoint-alias`)
      .send({ sourceCharacterId: 'saltgrave-figure', aliasName: 'Garrow', targetCharacterId: 'ghost' });
    expect(res.status).toBe(404);
  });

  it('404s when the alias is not on the source', async () => {
    const res = await request(app)
      .post(`/api/books/${bookId}/cast/repoint-alias`)
      .send({ sourceCharacterId: 'saltgrave-figure', aliasName: 'Nobody', targetCharacterId: 'wren' });
    expect(res.status).toBe(404);
  });
});

/* #1981 — a dedicated book (this file's shared book has no beforeEach reset,
   so its aliases are already consumed by the tests above by the time this
   runs) with two characters that carry no aliases yet, so two concurrent
   add-alias calls race that book's cast.json without any of the other
   describes' order-dependent state. Spawned into the same workspaceRoot —
   a fresh mkdtemp would be invisible to the route's frozen BOOKS_ROOT. */
describe('#1981 — two add-alias calls for one book overlap', () => {
  const RACE_TITLE = 'Cast Aliases Race Book';
  let raceBookId: string;
  let raceBookDir: string;

  beforeAll(async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    raceBookId = makeBookId(AUTHOR, SERIES, RACE_TITLE);
    raceBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, RACE_TITLE);
    mkdirSync(join(raceBookDir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(raceBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: raceBookId,
        manuscriptId: 'm_aliases_race_test',
        title: RACE_TITLE,
        author: AUTHOR,
        series: SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(join(raceBookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(raceBookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'race-x', name: 'Race X', role: 'character', color: 'unset', aliases: [] },
          { id: 'race-y', name: 'Race Y', role: 'character', color: 'unset', aliases: [] },
        ],
      }),
    );
  });

  it('keeps both aliases when two add-alias calls for one book overlap (end-to-end through book-op AND the cast lock)', async () => {
    /* Route-level coverage only: both calls hold `book-op:<bookId>`, which by
       itself serialises them — this stays green with a no-op cast lock
       (#3773), so it does NOT prove the cast lock; the '#3773 — cast lock
       alone' test below does. It pins that the real stack, as wired, keeps
       both writes. */
    const [resX, resY] = await Promise.all([
      request(app)
        .post(`/api/books/${raceBookId}/cast/add-alias`)
        .send({ characterId: 'race-x', aliasName: 'Xander' }),
      request(app)
        .post(`/api/books/${raceBookId}/cast/add-alias`)
        .send({ characterId: 'race-y', aliasName: 'Yara' }),
    ]);
    expect(resX.status).toBe(200);
    expect(resY.status).toBe(200);

    const cast = JSON.parse(
      readFileSync(join(raceBookDir, '.audiobook', 'cast.json'), 'utf8'),
    ) as { characters: Array<{ id: string; aliases?: string[] }> };
    const x = cast.characters.find((c) => c.id === 'race-x')!;
    const y = cast.characters.find((c) => c.id === 'race-y')!;
    expect(x.aliases).toEqual(['Xander']);
    expect(y.aliases).toEqual(['Yara']);
  });

  it('#3773 — cast lock alone: an add-alias and a cast-lock-only writer on a different character both survive', async () => {
    writeFileSync(
      join(raceBookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'race-x', name: 'Race X', role: 'character', color: 'unset', aliases: [] },
          { id: 'race-y', name: 'Race Y', role: 'character', color: 'unset', aliases: [] },
        ],
      }),
    );
    const { persistEmotionVariant } = await import('./qwen-voice.js');
    const { resRoute, second, windowKeys } = await raceRouteAgainstCastLockOnlyWriter({
      castPath: join(raceBookDir, '.audiobook', 'cast.json'),
      startRoute: () =>
        request(app)
          .post(`/api/books/${raceBookId}/cast/add-alias`)
          .send({ characterId: 'race-x', aliasName: 'Xander' }),
      startSecondWriter: () =>
        persistEmotionVariant(raceBookDir, 'race-y', 'angry', 'qwen-race-y__angry'),
    });
    /* Premise pin: while the route was parked, the second writer queued on
       the cast lock only — it took no `book-op:` key. If someone later wraps
       it in book-op the two serialise on that again and this test decays. */
    expect(windowKeys.filter((k) => k.startsWith('book-op:'))).toEqual([]);
    expect(resRoute.status).toBe(200);
    expect(second).toBe('applied');

    const cast = JSON.parse(
      readFileSync(join(raceBookDir, '.audiobook', 'cast.json'), 'utf8'),
    ) as {
      characters: Array<{
        id: string;
        aliases?: string[];
        overrideTtsVoices?: { qwen?: { variants?: Record<string, { name: string }> } };
      }>;
    };
    const byId = Object.fromEntries(cast.characters.map((c) => [c.id, c]));
    /* the route's own mutation survived the second writer's write ... */
    expect(byId['race-x'].aliases).toEqual(['Xander']);
    /* ... and the second writer's own mutation survived the route's write —
       the lost-update this test pins. */
    expect(byId['race-y'].overrideTtsVoices?.qwen?.variants?.angry).toEqual({
      name: 'qwen-race-y__angry',
    });
  });
});

/* #1981 review fix round — the review found unlink-alias's and repoint-alias's
   locks unproven: Task 6's mutation-verify shimmed the whole module, so it
   only ever reddened the add-alias test above and left these two with no
   coverage. Own dedicated race + own individually-scoped mutation check
   each (below), matching the add-alias race's symmetric-preamble shape:
   both characters carry exactly one alias each and no series/journal/cache
   entanglement, so neither concurrent call gets a head start. */
describe('#1981 — two unlink-alias calls for one book overlap', () => {
  const RACE_TITLE = 'Cast Aliases Unlink Race Book';
  let raceBookId: string;
  let raceBookDir: string;

  beforeAll(async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    raceBookId = makeBookId(AUTHOR, SERIES, RACE_TITLE);
    raceBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, RACE_TITLE);
    mkdirSync(join(raceBookDir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(raceBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: raceBookId,
        manuscriptId: 'm_aliases_unlink_race_test',
        title: RACE_TITLE,
        author: AUTHOR,
        series: SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(join(raceBookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(raceBookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'src-p', name: 'Source P', role: 'character', color: 'unset', aliases: ['AliasP'] },
          { id: 'src-q', name: 'Source Q', role: 'character', color: 'unset', aliases: ['AliasQ'] },
        ],
      }),
    );
  });

  it('keeps both new characters when two unlink-alias calls for one book overlap (end-to-end through book-op AND the cast lock)', async () => {
    /* Route-level coverage only: both calls hold `book-op:<bookId>`, which by
       itself serialises them — this stays green with a no-op cast lock
       (#3773), so it does NOT prove the cast lock; the '#3773 — cast lock
       alone' test below does. It pins that the real stack, as wired, keeps
       both writes. */
    const [resP, resQ] = await Promise.all([
      request(app)
        .post(`/api/books/${raceBookId}/cast/unlink-alias`)
        .send({ sourceCharacterId: 'src-p', aliasName: 'AliasP' }),
      request(app)
        .post(`/api/books/${raceBookId}/cast/unlink-alias`)
        .send({ sourceCharacterId: 'src-q', aliasName: 'AliasQ' }),
    ]);
    expect(resP.status).toBe(200);
    expect(resQ.status).toBe(200);

    const cast = JSON.parse(
      readFileSync(join(raceBookDir, '.audiobook', 'cast.json'), 'utf8'),
    ) as { characters: Array<{ id: string; aliases?: string[] }> };
    const ids = cast.characters.map((c) => c.id);
    expect(ids).toContain('aliasp');
    expect(ids).toContain('aliasq');
    expect(cast.characters.find((c) => c.id === 'src-p')?.aliases).toEqual([]);
    expect(cast.characters.find((c) => c.id === 'src-q')?.aliases).toEqual([]);
  });

  it('#3773 — cast lock alone: an unlink-alias and a cast-lock-only writer on a different character both survive', async () => {
    writeFileSync(
      join(raceBookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'src-p', name: 'Source P', role: 'character', color: 'unset', aliases: ['AliasP'] },
          { id: 'src-q', name: 'Source Q', role: 'character', color: 'unset', aliases: ['AliasQ'] },
        ],
      }),
    );
    const { persistEmotionVariant } = await import('./qwen-voice.js');
    const { resRoute, second, windowKeys } = await raceRouteAgainstCastLockOnlyWriter({
      castPath: join(raceBookDir, '.audiobook', 'cast.json'),
      startRoute: () =>
        request(app)
          .post(`/api/books/${raceBookId}/cast/unlink-alias`)
          .send({ sourceCharacterId: 'src-p', aliasName: 'AliasP' }),
      startSecondWriter: () =>
        persistEmotionVariant(raceBookDir, 'src-q', 'angry', 'qwen-src-q__angry'),
    });
    /* Premise pin: while the route was parked, the second writer queued on
       the cast lock only — it took no `book-op:` key. If someone later wraps
       it in book-op the two serialise on that again and this test decays. */
    expect(windowKeys.filter((k) => k.startsWith('book-op:'))).toEqual([]);
    expect(resRoute.status).toBe(200);
    expect(second).toBe('applied');

    const cast = JSON.parse(
      readFileSync(join(raceBookDir, '.audiobook', 'cast.json'), 'utf8'),
    ) as {
      characters: Array<{
        id: string;
        aliases?: string[];
        overrideTtsVoices?: { qwen?: { variants?: Record<string, { name: string }> } };
      }>;
    };
    const byId = Object.fromEntries(cast.characters.map((c) => [c.id, c]));
    /* the route's own mutation survived: alias dropped, new character minted */
    expect(byId['src-p'].aliases).toEqual([]);
    expect(Object.keys(byId)).toContain('aliasp');
    /* the second writer's own mutation survived — the lost-update this test pins */
    expect(byId['src-q'].overrideTtsVoices?.qwen?.variants?.angry).toEqual({
      name: 'qwen-src-q__angry',
    });
    expect(byId['src-q'].aliases).toEqual(['AliasQ']);
  });
});

describe('#1981 — two repoint-alias calls for one book overlap', () => {
  const RACE_TITLE = 'Cast Aliases Repoint Race Book';
  let raceBookId: string;
  let raceBookDir: string;

  beforeAll(async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    raceBookId = makeBookId(AUTHOR, SERIES, RACE_TITLE);
    raceBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, RACE_TITLE);
    mkdirSync(join(raceBookDir, '.audiobook'), { recursive: true });
    writeFileSync(
      join(raceBookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: raceBookId,
        manuscriptId: 'm_aliases_repoint_race_test',
        title: RACE_TITLE,
        author: AUTHOR,
        series: SERIES,
        seriesPosition: null,
        isStandalone: true,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(join(raceBookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(raceBookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'src-m', name: 'Source M', role: 'character', color: 'unset', aliases: ['AliasM'] },
          { id: 'tgt-m', name: 'Target M', role: 'character', color: 'unset', aliases: [] },
          { id: 'src-n', name: 'Source N', role: 'character', color: 'unset', aliases: ['AliasN'] },
          { id: 'tgt-n', name: 'Target N', role: 'character', color: 'unset', aliases: [] },
        ],
      }),
    );
  });

  it('keeps both repoints when two repoint-alias calls for one book overlap (end-to-end through book-op AND the cast lock)', async () => {
    /* Route-level coverage only: both calls hold `book-op:<bookId>`, which by
       itself serialises them — this stays green with a no-op cast lock
       (#3773), so it does NOT prove the cast lock; the '#3773 — cast lock
       alone' test below does. It pins that the real stack, as wired, keeps
       both writes. */
    const [resM, resN] = await Promise.all([
      request(app)
        .post(`/api/books/${raceBookId}/cast/repoint-alias`)
        .send({ sourceCharacterId: 'src-m', aliasName: 'AliasM', targetCharacterId: 'tgt-m' }),
      request(app)
        .post(`/api/books/${raceBookId}/cast/repoint-alias`)
        .send({ sourceCharacterId: 'src-n', aliasName: 'AliasN', targetCharacterId: 'tgt-n' }),
    ]);
    expect(resM.status).toBe(200);
    expect(resN.status).toBe(200);

    const cast = JSON.parse(
      readFileSync(join(raceBookDir, '.audiobook', 'cast.json'), 'utf8'),
    ) as { characters: Array<{ id: string; aliases?: string[] }> };
    const byId = Object.fromEntries(cast.characters.map((c) => [c.id, c]));
    expect(byId['src-m'].aliases).toEqual([]);
    expect(byId['tgt-m'].aliases).toEqual(['AliasM']);
    expect(byId['src-n'].aliases).toEqual([]);
    expect(byId['tgt-n'].aliases).toEqual(['AliasN']);
  });

  it('#3773 — cast lock alone: a repoint-alias and a cast-lock-only writer on a different character both survive', async () => {
    writeFileSync(
      join(raceBookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          { id: 'src-m', name: 'Source M', role: 'character', color: 'unset', aliases: ['AliasM'] },
          { id: 'tgt-m', name: 'Target M', role: 'character', color: 'unset', aliases: [] },
          { id: 'src-n', name: 'Source N', role: 'character', color: 'unset', aliases: ['AliasN'] },
          { id: 'tgt-n', name: 'Target N', role: 'character', color: 'unset', aliases: [] },
        ],
      }),
    );
    const { persistEmotionVariant } = await import('./qwen-voice.js');
    const { resRoute, second, windowKeys } = await raceRouteAgainstCastLockOnlyWriter({
      castPath: join(raceBookDir, '.audiobook', 'cast.json'),
      startRoute: () =>
        request(app)
          .post(`/api/books/${raceBookId}/cast/repoint-alias`)
          .send({ sourceCharacterId: 'src-m', aliasName: 'AliasM', targetCharacterId: 'tgt-m' }),
      startSecondWriter: () =>
        persistEmotionVariant(raceBookDir, 'tgt-n', 'angry', 'qwen-tgt-n__angry'),
    });
    /* Premise pin: while the route was parked, the second writer queued on
       the cast lock only — it took no `book-op:` key. If someone later wraps
       it in book-op the two serialise on that again and this test decays. */
    expect(windowKeys.filter((k) => k.startsWith('book-op:'))).toEqual([]);
    expect(resRoute.status).toBe(200);
    expect(second).toBe('applied');

    const cast = JSON.parse(
      readFileSync(join(raceBookDir, '.audiobook', 'cast.json'), 'utf8'),
    ) as {
      characters: Array<{
        id: string;
        aliases?: string[];
        overrideTtsVoices?: { qwen?: { variants?: Record<string, { name: string }> } };
      }>;
    };
    const byId = Object.fromEntries(cast.characters.map((c) => [c.id, c]));
    /* the route's own mutation survived: alias moved src-m -> tgt-m */
    expect(byId['src-m'].aliases).toEqual([]);
    expect(byId['tgt-m'].aliases).toEqual(['AliasM']);
    /* the second writer's own mutation survived — the lost-update this test pins */
    expect(byId['tgt-n'].overrideTtsVoices?.qwen?.variants?.angry).toEqual({
      name: 'qwen-tgt-n__angry',
    });
  });
});
