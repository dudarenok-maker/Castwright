/* Integration tests for the cast/link-prior router.

   Seeds two the Hollow Tide books on disk — the current ("source") book contains
   the analyzer-named full-form character ("Hartwell Brennan Vale"); the
   prior ("target") book contains the canonical short form ("Hart"). The
   tests assert:

   - Success path appends source's name to target's aliases (case-insensitive
     dedup), writes target's cast.json atomically, and returns matchedFrom
     + voiceId for the frontend's applyManualMatch dispatch.
   - Idempotency: re-calling with the same body is a no-op on disk.
   - Series guard: a book in a different series, a standalone, or an
     unknown bookId all return 404.
   - Missing source/target character ids return 404.

   Same lazy-import pattern as the sibling route tests so WORKSPACE_DIR
   is set before paths.ts binds BOOKS_ROOT. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';
import copiedSlots from '../__fixtures__/manual-link-copied-slots.json' with { type: 'json' };

/* #1981 fix-round Finding 2 — hoisted `vi.mock` (NOT a runtime `vi.spyOn`) so
   the AB/BA deadlock test at the bottom of this file can deterministically
   intercept this route's OWN `findBookByBookId` calls (bound at scan.js's
   own module-load time). Defaults to a plain passthrough — every other test
   in this file behaves exactly as if this mock weren't here. Same shape as
   cast-not-linked-to.test.ts's own `#1981` deadlock test — see that test's
   header comment for why a bare `Promise.all` of two live requests can't
   reliably exercise this path. */
vi.mock('../workspace/scan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/scan.js')>();
  return { ...actual, findBookByBookId: vi.fn(actual.findBookByBookId) };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const KEEPER_BOOK = 'The Hollow Tide';
const NEW_BOOK = 'New the Hollow Tide Book';
const OTHER_BOOK = 'Other Series Book';
const STANDALONE = 'Some Standalone';

let workspaceRoot: string;
let app: Express;
/* Real book-state router for the link-then-PUT product flow (#3842). */
let putApp: Express;
let keeperBookId: string;
let newBookId: string;
let otherBookId: string;
let standaloneBookId: string;

const initialKeeperCast = [
  { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
  {
    id: 'hart',
    name: 'Hart',
    role: 'character',
    color: 'unset',
    voiceId: 'v_hart',
    aliases: ['Hartwell'],
  },
  { id: 'wren', name: 'Wren', role: 'character', color: 'unset', voiceId: 'v_wren' },
];

const initialNewBookCast = [
  { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
  {
    id: 'hartwell-brennan-vale',
    name: 'Hartwell Brennan Vale',
    role: 'character',
    color: 'unset',
    aliases: ['Bren'],
  },
];

function writeBookOnDisk(
  workspace: string,
  author: string,
  series: string,
  title: string,
  bookId: string,
  characters: object[],
  opts: { isStandalone?: boolean } = {},
) {
  const dir = join(workspace, 'books', author, series, title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `m_${bookId}`,
      title,
      author,
      series,
      seriesPosition: null,
      isStandalone: opts.isStandalone === true,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters }));
  return dir;
}

function readCast(
  workspace: string,
  author: string,
  series: string,
  title: string,
): { characters: Array<Record<string, unknown>> } {
  const path = join(workspace, 'books', author, series, title, '.audiobook', 'cast.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-cast-link-prior-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const { castLinkPriorRouter } = await import('./cast-link-prior.js');
  const { makeBookId } = await import('../workspace/paths.js');
  keeperBookId = makeBookId(AUTHOR, SERIES, KEEPER_BOOK);
  newBookId = makeBookId(AUTHOR, SERIES, NEW_BOOK);
  otherBookId = makeBookId(AUTHOR, 'Different Series', OTHER_BOOK);
  standaloneBookId = makeBookId(AUTHOR, SERIES, STANDALONE);

  app = express();
  app.use(express.json());
  app.use('/api/books', castLinkPriorRouter);
  /* The two ways a row is left with a voiceUuid and no slot (#6304). */
  const { castDeclineVoiceLinkRouter } = await import('./cast-decline-voice-link.js');
  app.use('/api/books', castDeclineVoiceLinkRouter);
  const { voiceLibraryRouter } = await import('./voice-library.js');
  app.use('/api/voice-library', voiceLibraryRouter);

  const { bookStateRouter } = await import('./book-state.js');
  putApp = express();
  putApp.use(express.json());
  putApp.use('/api/books', bookStateRouter);
});

/* Re-seed the books before every test so the alias-mutation cases don't
   bleed into each other. Cheap (4 books × 2 small files each). */
beforeEach(() => {
  writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, initialKeeperCast);
  writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, initialNewBookCast);
  writeBookOnDisk(workspaceRoot, AUTHOR, 'Different Series', OTHER_BOOK, otherBookId, [
    { id: 'unrelated', name: 'Unrelated', role: 'character', color: 'unset' },
  ]);
  writeBookOnDisk(
    workspaceRoot,
    AUTHOR,
    SERIES,
    STANDALONE,
    standaloneBookId,
    [{ id: 'lonely', name: 'Lonely', role: 'character', color: 'unset' }],
    { isStandalone: true },
  );
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

function callLink(bookId: string, body: object) {
  return request(app)
    .post(`/api/books/${bookId}/cast/link-prior`)
    .set('Content-Type', 'application/json')
    .send({ confirmLastVoice: true, ...body });
}

describe('POST /api/books/:bookId/cast/link-prior', () => {
  it('rejects when any of the three body ids are missing', async () => {
    const res = await callLink(newBookId, { sourceCharacterId: 'hartwell-brennan-vale' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/required/i);
  });

  it('rejects when targetBookId equals the path bookId', async () => {
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: newBookId,
      targetCharacterId: 'hartwell-brennan-vale',
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/differ/i);
  });

  it('returns 404 when the source book is unknown', async () => {
    const res = await callLink('nope', {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/source book/i);
  });

  it('returns 404 when the target book is unknown', async () => {
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: 'nope',
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/target book/i);
  });

  it('returns 404 when target book is in a different series', async () => {
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: otherBookId,
      targetCharacterId: 'unrelated',
    });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/series-mate/i);
  });

  it('returns 404 when target book is a standalone', async () => {
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: standaloneBookId,
      targetCharacterId: 'lonely',
    });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/series-mate/i);
  });

  it('returns 404 when the source character is unknown', async () => {
    const res = await callLink(newBookId, {
      sourceCharacterId: 'missing',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/source character/i);
  });

  it('returns 404 when the target character is unknown', async () => {
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'missing',
    });
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/target character/i);
  });

  it('appends source.name to target.aliases on disk and returns matchedFrom + voiceId', async () => {
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      followers: { moved: [], kept: [], failed: [] },
      matchedFrom: {
        bookId: keeperBookId,
        characterId: 'hart',
        bookTitle: KEEPER_BOOK,
        confidence: 1,
        byHand: true,
      },
      voiceId: 'v_hart',
      castVoices: [
        { id: 'narrator', voiceId: null },
        { id: 'hartwell-brennan-vale', voiceId: 'v_hart' },
      ],
    });

    const hartOnDisk = readCast(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK).characters.find(
      (c) => c.id === 'hart',
    );
    expect(hartOnDisk).toBeDefined();
    expect(hartOnDisk?.aliases).toEqual(['Hartwell', 'Hartwell Brennan Vale', 'Bren']);
  });

  it('does not duplicate aliases on a repeat call (case-insensitive dedup)', async () => {
    /* First call adds Hartwell Brennan Vale + Bren. Second call should be
       a no-op on disk. The route still returns 200 with matchedFrom so
       the frontend can re-dispatch applyManualMatch idempotently. */
    await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    const beforeSecond = readCast(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK);
    const res2 = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    const afterSecond = readCast(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK);
    expect(res2.status).toBe(200);
    expect(afterSecond).toEqual(beforeSecond);
  });

  /* #6243 — an old Assign left Hart holding Wren's voice id. */
  it('links to a row that only borrowed its voice id by that row, not by the borrowed id', async () => {
    const wren = {
      ...initialKeeperCast[2],
      id: 'wren',
      voiceId: 'wren',
      voiceUuid: 'u-wren',
      overrideTtsVoices: { qwen: { name: 'qwen-u-wren' } },
    };
    const hart = { ...initialKeeperCast[1], voiceId: 'wren' };
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [hart, wren]);
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(200);
    expect(res.body.voiceId).toBe('hart');
    const linked = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters[1];
    expect(linked.voiceId).toBe('hart');
    /* The target itself only learns the name: the link does not repair it. */
    const target = readCast(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK).characters[0];
    expect(target.voiceId).toBe('wren');
    expect(target.aliases).toContain('Hartwell Brennan Vale');
  });

  it("unifies the source character's voiceId to the target's key (plan 122)", async () => {
    const before = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
      (c) => c.id === 'hartwell-brennan-vale',
    );
    expect(before?.voiceId).toBeUndefined();
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(200);
    /* The source now shares the target's series-override write key — aliases
       alone never did that, so a later "Propose voices" approve would skip
       this book. Other source fields are untouched. */
    const after = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
      (c) => c.id === 'hartwell-brennan-vale',
    );
    expect(after?.voiceId).toBe('v_hart');
    expect(after?.name).toBe('Hartwell Brennan Vale');
    expect(after?.aliases).toEqual(['Bren']);
  });

  it("denormalises the target's designed qwen voice onto the source (reused-voice consistency)", async () => {
    /* Regression for the reused-Qwen-voice bug: linking a source character to a
       target that carries a designed qwen voice must copy the target's
       ttsEngine + overrideTtsVoices onto the source so it no longer resolves to
       '' (Kokoro fallback) at generation. Re-seed the keeper target (hart) with a
       designed qwen voice, then link the new book's full-form character to it. */
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
      {
        id: 'hart',
        name: 'Hart',
        role: 'character',
        color: 'unset',
        voiceId: 'v_hart',
        aliases: ['Hartwell'],
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-hart' } },
        voiceStyle: 'a quirky, earnest boy genius',
      },
    ]);
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(200);
    const after = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
      (c) => c.id === 'hartwell-brennan-vale',
    ) as
      | { ttsEngine?: string; overrideTtsVoices?: { qwen?: { name: string } }; voiceStyle?: string }
      | undefined;
    expect(after?.ttsEngine).toBe('qwen');
    expect(after?.overrideTtsVoices?.qwen?.name).toBe('qwen-hart');
    /* The persona rides along the voice denormalise (srv-18). */
    expect(after?.voiceStyle).toBe('a quirky, earnest boy genius');
  });

  it('links a tuned row: it takes the voice of the one it is linked to (plan 317)', async () => {
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      designedHart({ voiceStyle: 'a quirky, earnest boy genius' }),
    ]);
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      bareHartwell({ voiceId: 'v_mine', voiceState: 'tuned', ttsEngine: null }),
    ]);
    const res = await linkHartwell();
    expect(res.status).toBe(200);
    expect(res.body.voiceId).toBe('v_hart');
    expect(savedRow(NEW_BOOK, 'hartwell-brennan-vale')).toMatchObject({
      voiceId: 'v_hart',
      voiceState: 'tuned',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-hart' } },
      voiceStyle: 'a quirky, earnest boy genius',
      matchedFrom: { bookId: keeperBookId, characterId: 'hart', byHand: true },
    });
  });

  it('the cast PUT the same click sends leaves a linked tuned row on the voice of the link (plan 317)', async () => {
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [designedHart()]);
    const mine = bareHartwell({ voiceId: 'v_mine', voiceState: 'tuned', ttsEngine: null });
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [mine]);
    const res = await linkHartwell();
    expect(res.status).toBe(200);

    /* A tab loaded before the link PUTs the row as it held it. */
    const put = await request(putApp)
      .put(`/api/books/${newBookId}/state`)
      .send({ slice: 'cast', patch: { characters: [{ ...mine, ...res.body.profile }] } });
    expect(put.status).toBe(200);

    expect(savedRow(NEW_BOOK, 'hartwell-brennan-vale')).toMatchObject({
      voiceId: 'v_hart',
      matchedFrom: { bookId: keeperBookId, characterId: 'hart', byHand: true },
      overrideTtsVoices: { qwen: { name: 'qwen-hart' } },
    });
  });

  it.each(['locked'] as const)(
    'keeps a %s source voice on disk, as applyManualMatch does, while still merging the profile (#3842)',
    async (voiceState) => {
      writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
        { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
        {
          id: 'hart',
          name: 'Hart',
          role: 'character',
          color: 'unset',
          voiceId: 'v_hart',
          description: 'a quirky, earnest boy genius',
          ttsEngine: 'qwen',
          overrideTtsVoices: { qwen: { name: 'qwen-hart' } },
          voiceStyle: 'a quirky, earnest boy genius',
        },
      ]);
      writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
        {
          id: 'hartwell-brennan-vale',
          name: 'Hartwell Brennan Vale',
          role: 'character',
          color: 'unset',
          voiceId: 'v_mine',
          voiceState,
          ttsEngine: null,
        },
      ]);
      const res = await callLink(newBookId, {
        sourceCharacterId: 'hartwell-brennan-vale',
        targetBookId: keeperBookId,
        targetCharacterId: 'hart',
      });
      expect(res.status).toBe(200);
      const after = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
        (c) => c.id === 'hartwell-brennan-vale',
      ) as Record<string, unknown> & { overrideTtsVoices?: unknown };
      /* The user's voice fields are untouched... */
      expect(after.voiceId).toBe('v_mine');
      expect(after.voiceState).toBe(voiceState);
      expect(after.ttsEngine).toBeNull();
      expect(after.overrideTtsVoices).toBeUndefined();
      expect(after.voiceStyle).toBeUndefined();
      /* ...while the profile merge applyManualMatch also applies still lands. */
      expect(after.description).toBe('a quirky, earnest boy genius');
    },
  );

  it.each(['locked'] as const)(
    'link then the cast PUT the same click sends leaves a %s row on its own voice (#3842)',
    async (voiceState) => {
      writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
        { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
        {
          id: 'hart',
          name: 'Hart',
          role: 'character',
          color: 'unset',
          voiceId: 'v_hart',
          description: 'a quirky, earnest boy genius',
          ttsEngine: 'qwen',
          overrideTtsVoices: { qwen: { name: 'qwen-hart' } },
          voiceStyle: 'a quirky, earnest boy genius',
        },
      ]);
      const mine = {
        id: 'hartwell-brennan-vale',
        name: 'Hartwell Brennan Vale',
        role: 'character',
        color: 'unset',
        voiceId: 'v_mine',
        voiceState,
        ttsEngine: null,
      };
      writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [mine]);

      const res = await callLink(newBookId, {
        sourceCharacterId: 'hartwell-brennan-vale',
        targetBookId: keeperBookId,
        targetCharacterId: 'hart',
      });
      expect(res.status).toBe(200);
      /* The echoed voiceId is the one kept on the row, not the target's. */
      expect(res.body.voiceId).toBe('v_mine');

      /* applyManualMatch's output for a locked/tuned row: the row as the
         client held it, plus the merged profile, and NO matchedFrom (see
         cast-slice.test.ts). persistence-middleware PUTs exactly this. */
      const clientRow = { ...mine, ...res.body.profile };
      const put = await request(putApp)
        .put(`/api/books/${newBookId}/state`)
        .set('Content-Type', 'application/json')
        .send({ slice: 'cast', patch: { characters: [clientRow] } });
      expect(put.status).toBe(200);

      const after = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
        (c) => c.id === 'hartwell-brennan-vale',
      ) as Record<string, unknown>;
      expect(after.voiceId).toBe('v_mine');
      expect(after.voiceState).toBe(voiceState);
      expect(after.ttsEngine).toBeNull();
      expect(after.overrideTtsVoices).toBeUndefined();
      expect(after.voiceStyle).toBeUndefined();
      expect(after.matchedFrom).toBeUndefined();
      expect(after.description).toBe('a quirky, earnest boy genius');
    },
  );

  it("does not clobber the source's own persona when denormalising (srv-18)", async () => {
    /* The source already carries a hand-edited persona — the link must keep it,
       even while it adopts the target's designed voice. */
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
      {
        id: 'hartwell-brennan-vale',
        name: 'Hartwell Brennan Vale',
        role: 'character',
        color: 'unset',
        aliases: ['Bren'],
        voiceStyle: 'my own edited persona',
      },
    ]);
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
      {
        id: 'hart',
        name: 'Hart',
        role: 'character',
        color: 'unset',
        voiceId: 'v_hart',
        aliases: ['Hartwell'],
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-hart' } },
        voiceStyle: 'the target persona',
      },
    ]);
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(200);
    const after = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
      (c) => c.id === 'hartwell-brennan-vale',
    ) as { voiceStyle?: string; overrideTtsVoices?: { qwen?: { name: string } } } | undefined;
    expect(after?.voiceStyle).toBe('my own edited persona');
    expect(after?.overrideTtsVoices?.qwen?.name).toBe('qwen-hart');
  });

  /* #6304 — the render reads a designed voice from `qwen-<voiceUuid>`, so a
     copied slot without the uuid resolves to a different file. */
  const designedHart = (extra: object = {}) => ({
    id: 'hart',
    name: 'Hart',
    role: 'character',
    color: 'unset',
    voiceId: 'v_hart',
    ttsEngine: 'qwen',
    overrideTtsVoices: { qwen: { name: 'qwen-hart' } },
    ...extra,
  });
  const linkHartwell = () =>
    callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
  const savedRow = (title: string, id: string) =>
    readCast(workspaceRoot, AUTHOR, SERIES, title).characters.find((c) => c.id === id) as {
      id: string;
      voiceId?: string;
      voiceUuid?: string;
      overrideTtsVoices?: { qwen?: { name: string } };
    };

  it("copies the target's voiceUuid with its designed voice, so both rows render one file (#6304)", async () => {
    const { qwenStorageKey } = await import('../tts/voice-mapping.js');
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      designedHart({ voiceUuid: 'u1' }),
    ]);
    const res = await linkHartwell();
    expect(res.status).toBe(200);
    const source = savedRow(NEW_BOOK, 'hartwell-brennan-vale');
    const target = savedRow(KEEPER_BOOK, 'hart');
    expect(source.voiceUuid).toBe('u1');
    expect(qwenStorageKey(source, source.id)).toBe(qwenStorageKey(target, target.id));
  });

  it('writes no voiceUuid key when the target voice has none (#6304)', async () => {
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [designedHart()]);
    const res = await linkHartwell();
    expect(res.status).toBe(200);
    const source = savedRow(NEW_BOOK, 'hartwell-brennan-vale');
    expect(source.overrideTtsVoices?.qwen?.name).toBe('qwen-hart');
    expect(source).not.toHaveProperty('voiceUuid');
  });

  it("leaves a source's own designed voice and voiceUuid alone (#6304)", async () => {
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      designedHart({ voiceUuid: 'u1' }),
    ]);
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      {
        id: 'hartwell-brennan-vale',
        name: 'Hartwell Brennan Vale',
        role: 'character',
        color: 'unset',
        voiceUuid: 'own-uuid',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-own' } },
      },
    ]);
    const res = await linkHartwell();
    expect(res.status).toBe(200);
    const source = savedRow(NEW_BOOK, 'hartwell-brennan-vale');
    expect(source.voiceUuid).toBe('own-uuid');
    expect(source.overrideTtsVoices?.qwen?.name).toBe('qwen-own');
  });

  /* #6304 — a row with no slot of its own can still carry a voiceUuid; the copied
     slot's identity wins over it. */
  const bareHartwell = (extra: object = {}) => ({
    id: 'hartwell-brennan-vale',
    name: 'Hartwell Brennan Vale',
    role: 'character',
    color: 'unset',
    ...extra,
  });
  it('a re-linked row is no longer on a voice of its own, even when nothing else changes (#6283)', async () => {
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [designedHart()]);
    expect((await linkHartwell()).status).toBe(200);
    const linked = savedRow(NEW_BOOK, 'hartwell-brennan-vale');
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [{ ...linked, ownVoiceId: 'v_hart' }]);
    expect((await linkHartwell()).status).toBe(200);
    expect(savedRow(NEW_BOOK, 'hartwell-brennan-vale')).toEqual(linked);
  });

  it('a locked row keeps its own voice through a hand link (#6283)', async () => {
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [designedHart()]);
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      bareHartwell({ voiceId: 'v_hart', ownVoiceId: 'v_hart', voiceState: 'locked' }),
    ]);
    expect((await linkHartwell()).status).toBe(200);
    expect(savedRow(NEW_BOOK, 'hartwell-brennan-vale')).toMatchObject({ ownVoiceId: 'v_hart' });
  });

  async function expectOneVoiceFile(uuid: string | undefined) {
    const { qwenStorageKey } = await import('../tts/voice-mapping.js');
    const source = savedRow(NEW_BOOK, 'hartwell-brennan-vale');
    const target = savedRow(KEEPER_BOOK, 'hart');
    expect(qwenStorageKey(source, source.id)).toBe(qwenStorageKey(target, target.id));
    expect(source.voiceUuid).toBe(uuid);
  }

  it('after "Don\'t reuse" of a wrong match, a hand link lands on the target\'s voice file (#6304)', async () => {
    const middle = 'Middle Book';
    const { makeBookId } = await import('../workspace/paths.js');
    const middleBookId = makeBookId(AUTHOR, SERIES, middle);
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      designedHart({ voiceUuid: 'u1' }),
    ]);
    const middleDir = writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, middle, middleBookId, [
      { id: 'harl', name: 'Harl', role: 'character', color: 'unset', voiceId: 'v_harl' },
    ]);
    /* A leftover uuid gives way only in a voices folder that can be read. */
    mkdirSync(join(workspaceRoot, 'voices', 'qwen'), { recursive: true });
    try {
      writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
        bareHartwell({
          voiceId: 'v_harl',
          voiceState: 'reused',
          matchedFrom: { bookId: middleBookId, characterId: 'harl', bookTitle: middle, confidence: 1 },
        }),
      ]);
      const declined = await request(app)
        .post(`/api/books/${newBookId}/cast/hartwell-brennan-vale/decline-voice-link`)
        .send({ fromBookId: middleBookId });
      expect(declined.status, JSON.stringify(declined.body)).toBe(200);
      expect(savedRow(NEW_BOOK, 'hartwell-brennan-vale').voiceUuid).toBeTruthy();

      expect((await linkHartwell()).status).toBe(200);
      await expectOneVoiceFile('u1');
    } finally {
      rmSync(middleDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('after a My voices voice is unassigned, a hand link lands on the target\'s voice file (#6304)', async () => {
    /* A leftover uuid gives way only in a voices folder that can be read. */
    mkdirSync(join(workspaceRoot, 'voices', 'qwen'), { recursive: true });
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      designedHart({ voiceUuid: 'u1' }),
    ]);
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      bareHartwell({
        voiceUuid: 'u2',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-lib1', libraryUuid: 'lib1' } },
      }),
    ]);
    const unassigned = await request(app).delete(
      `/api/voice-library/lib1/assign?bookId=${newBookId}&characterId=hartwell-brennan-vale`,
    );
    expect(unassigned.body.cleared).toEqual(['qwen']);

    expect((await linkHartwell()).status).toBe(200);
    await expectOneVoiceFile('u1');
  });

  it('removes a leftover voiceUuid when the target has none, and the next cast save keeps it gone (#6304)', async () => {
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [designedHart()]);
    mkdirSync(join(workspaceRoot, 'voices', 'qwen'), { recursive: true });
    const before = bareHartwell({ voiceUuid: 'leftover' });
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [before]);

    const res = await linkHartwell();
    expect(res.status).toBe(200);
    await expectOneVoiceFile(undefined);
    const [answered] = res.body.castVoices;
    expect(answered.voiceUuid).toBeUndefined();
    expect(answered.overrideTtsVoices).toEqual({ qwen: { name: 'qwen-hart' } });

    /* The browser holds the old uuid: it takes the answer's voice, then its autosave writes
       the row. */
    const client: Record<string, unknown> = {
      ...before,
      voiceId: res.body.voiceId,
      matchedFrom: res.body.matchedFrom,
      voiceState: 'reused',
      overrideTtsVoices: answered.overrideTtsVoices,
    };
    delete client.voiceUuid;
    const put = await request(putApp)
      .put(`/api/books/${newBookId}/state`)
      .send({ slice: 'cast', patch: { characters: [client] } });
    expect(put.status).toBe(200);
    await expectOneVoiceFile(undefined);
  });

  /* #6304 — the link copies every slot of the target; the browser's next cast
     save must keep them. The fixture is what cast-slice.test.ts feeds the reducer. */
  it.each(copiedSlots.cases)(
    'keeps the copied engine picks through the next cast save, from a browser row with $name (#6304)',
    async ({ before, after }) => {
      writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
        designedHart({ voiceUuid: 'u1', ttsEngine: 'kokoro', overrideTtsVoices: copiedSlots.targetSlots }),
      ]);
      const row = bareHartwell(before ? { overrideTtsVoices: before } : {});
      writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [row]);

      const res = await linkHartwell();
      expect(res.status).toBe(200);
      const answered = res.body.castVoices.find((v: { id: string }) => v.id === row.id);
      expect(answered.overrideTtsVoices).toEqual(after);

      const put = await request(putApp)
        .put(`/api/books/${newBookId}/state`)
        .send({
          slice: 'cast',
          patch: {
            characters: [
              {
                ...row,
                voiceId: res.body.voiceId,
                matchedFrom: res.body.matchedFrom,
                voiceState: 'reused',
                voiceUuid: answered.voiceUuid,
                overrideTtsVoices: after,
              },
            ],
          },
        });
      expect(put.status).toBe(200);
      expect(savedRow(NEW_BOOK, 'hartwell-brennan-vale').overrideTtsVoices).toEqual(after);
      await expectOneVoiceFile('u1');
    },
  );

  /* #6304 — Four follows Three, which declined a wrong match and was then linked
     by hand: Four has no slot and a leftover uuid, and takes Three's voice. */
  it('a later book that follows the hand-linked row plays the same voice (#6304)', async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    const { qwenStorageKey } = await import('../tts/voice-mapping.js');
    const { hydrateCastReusedVoices } = await import('../tts/hydrate-reused-voice-workspace.js');
    const middleBookId = makeBookId(AUTHOR, SERIES, 'Middle Book');
    const laterBookId = makeBookId(AUTHOR, SERIES, 'Later Book');
    const link = (bookId: string, characterId: string) => ({
      voiceId: 'v_harl',
      voiceState: 'reused',
      matchedFrom: { bookId, characterId, bookTitle: 'Earlier', confidence: 1 },
    });
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      designedHart({ voiceUuid: 'u1', overrideTtsVoices: { qwen: { name: 'qwen-u1' } } }),
    ]);
    const extra = [
      writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, 'Middle Book', middleBookId, [
        { id: 'harl', name: 'Harl', role: 'character', color: 'unset', voiceId: 'v_harl' },
      ]),
    ];
    try {
      writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
        bareHartwell(link(middleBookId, 'harl')),
      ]);
      const four = bareHartwell(link(newBookId, 'hartwell-brennan-vale'));
      /* A leftover uuid gives way only in a voices folder that can be read. */
      mkdirSync(join(workspaceRoot, 'voices', 'qwen'), { recursive: true });
      extra.push(writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, 'Later Book', laterBookId, [four]));
      const declined = await request(app)
        .post(`/api/books/${newBookId}/cast/hartwell-brennan-vale/decline-voice-link`)
        .send({ fromBookId: middleBookId });
      expect(declined.status, JSON.stringify(declined.body)).toBe(200);
      const leftover = savedRow('Later Book', 'hartwell-brennan-vale').voiceUuid;
      expect(leftover).toBeTruthy();
      expect((await linkHartwell()).status).toBe(200);

      const followed = savedRow('Later Book', 'hartwell-brennan-vale');
      const [played] = await hydrateCastReusedVoices([followed]);
      expect(qwenStorageKey(played, played.id)).toBe('qwen-u1');
      /* Plan 317: the link moves her with Three, and what was Three's uuid on her is lent. */
      expect(followed.voiceUuid).toBe('u1');
      expect(followed.overrideTtsVoices?.qwen?.name).toBe('qwen-u1');

      /* Plan 317: a save cannot tell this leftover from a voice designed for Four and never saved,
         so Four's own cast save writes her row as it is. The render still plays Three's voice. */
      writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, 'Later Book', laterBookId, [
        { ...four, voiceUuid: leftover },
      ]);
      const onDisk = savedRow('Later Book', 'hartwell-brennan-vale');
      const put = await request(putApp)
        .put(`/api/books/${laterBookId}/state`)
        .send({ slice: 'cast', patch: { characters: [onDisk] } });
      expect(put.status).toBe(200);
      const after = savedRow('Later Book', 'hartwell-brennan-vale');
      expect(after.voiceUuid).toBe(leftover);
      expect(after.overrideTtsVoices).toBeUndefined();
      const [still] = await hydrateCastReusedVoices([after]);
      expect(qwenStorageKey(still, still.id)).toBe('qwen-u1');
    } finally {
      for (const dir of extra) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("falls back to the target's id when the target has no voiceId", async () => {
    /* Re-seed keeper with a target carrying NO voiceId — the canonical key is
       then the target's id, and the source should adopt it. */
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
      { id: 'maerin', name: 'Maerin', role: 'character', color: 'unset' },
    ]);
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      { id: 'maerin-vell', name: 'Maerin Vell', role: 'character', color: 'unset' },
    ]);
    const res = await callLink(newBookId, {
      sourceCharacterId: 'maerin-vell',
      targetBookId: keeperBookId,
      targetCharacterId: 'maerin',
    });
    expect(res.status).toBe(200);
    expect(res.body.voiceId).toBe('maerin');
    const after = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
      (c) => c.id === 'maerin-vell',
    );
    expect(after?.voiceId).toBe('maerin');
  });

  it('merges the target profile (quotes, attributes, description, tone, gender, age) onto an empty source', async () => {
    /* The carry-over fix: a roster-linked row with NO profile of its own
       (The Floodmark's "Dame Linnet") must inherit the canonical character's
       representative quotes + descriptors at link time, not just its voice. */
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
      {
        id: 'hart',
        name: 'Hart',
        role: 'character',
        color: 'unset',
        voiceId: 'v_hart',
        aliases: ['Hartwell'],
        evidence: [{ quote: 'Technopath stuff!', note: 'gadget talk' }],
        attributes: ['inventive', 'loyal'],
        description: 'A boy-genius technopath.',
        tone: { default: 'earnest' },
        gender: 'male',
        ageRange: 'teen',
      },
    ]);
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(200);
    /* Response echoes the merged profile so the open drawer updates without
       a reload. */
    expect(res.body.profile).toBeDefined();
    expect(res.body.profile.evidence).toHaveLength(1);
    expect(res.body.profile.attributes).toEqual(['inventive', 'loyal']);
    expect(res.body.profile.description).toBe('A boy-genius technopath.');
    /* Source on disk inherited the profile. */
    const after = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
      (c) => c.id === 'hartwell-brennan-vale',
    ) as Record<string, unknown> | undefined;
    expect((after?.evidence as unknown[])?.length).toBe(1);
    expect(after?.attributes).toEqual(['inventive', 'loyal']);
    expect(after?.description).toBe('A boy-genius technopath.');
    expect(after?.tone).toEqual({ default: 'earnest' });
    expect(after?.gender).toBe('male');
    expect(after?.ageRange).toBe('teen');
  });

  it("unions quotes/attributes source-first and never clobbers the source's own description", async () => {
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      {
        id: 'hartwell-brennan-vale',
        name: 'Hartwell Brennan Vale',
        role: 'character',
        color: 'unset',
        aliases: ['Bren'],
        evidence: [{ quote: 'Source line.', note: 'own' }],
        attributes: ['witty'],
        description: "The source's own description.",
      },
    ]);
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
      {
        id: 'hart',
        name: 'Hart',
        role: 'character',
        color: 'unset',
        voiceId: 'v_hart',
        evidence: [{ quote: 'Target line.', note: 'canon' }],
        attributes: ['witty', 'brave'],
        description: 'A different, longer canonical description.',
      },
    ]);
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(200);
    const after = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
      (c) => c.id === 'hartwell-brennan-vale',
    ) as Record<string, unknown> | undefined;
    const quotes = (after?.evidence as Array<{ quote: string }>).map((e) => e.quote);
    expect(quotes).toEqual(['Source line.', 'Target line.']); // source-first union
    expect(after?.attributes).toEqual(['witty', 'brave']); // dedup, source-first
    expect(after?.description).toBe("The source's own description."); // never clobbered
  });

  it('Task 6a: does not plant the target qwen slot onto a coqui-cloned source', async () => {
    /* Headline regression: the source has a real cloned voice on coqui (no
       qwen slot of its own — `sourceHasQwen` would read false). Linking it
       to a qwen-designed target must NOT denormalise the target's qwen
       slot onto it (that would plant another character's designed voice on
       a real person's cloned record) and must NOT retarget `ttsEngine` to
       qwen either — the source has no ttsEngine of its own, so the old
       `source.ttsEngine ?? target.ttsEngine ?? 'qwen'` fallback chain would
       have force-moved it. */
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      {
        id: 'hartwell-brennan-vale',
        name: 'Hartwell Brennan Vale',
        role: 'character',
        color: 'unset',
        aliases: ['Bren'],
        overrideTtsVoices: {
          coqui: { name: 'xtts-real-person', libraryUuid: 'lib-123', provenance: 'cloned' },
        },
      },
    ]);
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
      {
        id: 'hart',
        name: 'Hart',
        role: 'character',
        color: 'unset',
        voiceId: 'v_hart',
        aliases: ['Hartwell'],
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-hart', provenance: 'designed' } },
        voiceStyle: 'a quirky, earnest boy genius',
      },
    ]);
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(200);
    const after = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
      (c) => c.id === 'hartwell-brennan-vale',
    ) as
      | {
          ttsEngine?: string;
          overrideTtsVoices?: {
            qwen?: { name: string };
            coqui?: { name: string; libraryUuid?: string; provenance?: string };
          };
        }
      | undefined;
    /* The target's qwen slot must never land on the persisted source record. */
    expect(after?.overrideTtsVoices?.qwen).toBeUndefined();
    /* The source's own cloned coqui slot must survive untouched. */
    expect(after?.overrideTtsVoices?.coqui).toEqual({
      name: 'xtts-real-person',
      libraryUuid: 'lib-123',
      provenance: 'cloned',
    });
    /* ttsEngine must not be retargeted to qwen either. */
    expect(after?.ttsEngine).toBeUndefined();
  });

  it('Task 6a: a cloned slot with a missing/non-string libraryUuid still counts as cloned and is protected', async () => {
    /* Fail-safe case: a malformed cloned slot (no usable libraryUuid) must
       still be read as "cloned" by the guard — characterHasClonedSlot does
       not validate libraryUuid, deliberately, so a malformed record isn't
       clobbered. */
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      {
        id: 'hartwell-brennan-vale',
        name: 'Hartwell Brennan Vale',
        role: 'character',
        color: 'unset',
        aliases: ['Bren'],
        overrideTtsVoices: {
          coqui: { name: 'xtts-real-person', provenance: 'cloned' },
        },
      },
    ]);
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
      {
        id: 'hart',
        name: 'Hart',
        role: 'character',
        color: 'unset',
        voiceId: 'v_hart',
        aliases: ['Hartwell'],
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-hart', provenance: 'designed' } },
      },
    ]);
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(200);
    const after = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
      (c) => c.id === 'hartwell-brennan-vale',
    ) as
      | { ttsEngine?: string; overrideTtsVoices?: { qwen?: { name: string } } }
      | undefined;
    expect(after?.overrideTtsVoices?.qwen).toBeUndefined();
    expect(after?.ttsEngine).toBeUndefined();
  });

  it('[#1885] does not denormalise a CLONED target voice onto the source (consent-scan bypass)', async () => {
    /* Distinct from Task 6a (which protects a source that's ALREADY cloned
       from being overwritten). This is the other half: this route is a
       MANUAL link — the client supplies targetCharacterId directly, so
       nothing upstream (unlike the auto-matcher's candidate list, which
       library-cast-scan.ts already filters to exclude any character
       carrying a cloned slot) stops the target itself from being a real
       person's consented clone. Discriminating fixture: the SOURCE has no
       voice at all (so `sourceHasQwen` is false and denormalisation would
       otherwise fire); only the TARGET carries the cloned slot. */
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      { id: 'narrator', name: 'Narrator', role: 'narrator', color: 'unset' },
      {
        id: 'hart',
        name: 'Hart',
        role: 'character',
        color: 'unset',
        voiceId: 'v_hart',
        aliases: ['Hartwell'],
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-hart', libraryUuid: 'lib-hart', provenance: 'cloned' } },
        voiceStyle: 'a quirky, earnest boy genius',
      },
    ]);
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(200);
    const after = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
      (c) => c.id === 'hartwell-brennan-vale',
    ) as { ttsEngine?: string; overrideTtsVoices?: { qwen?: { name: string } }; voiceStyle?: string } | undefined;
    /* The target's cloned qwen slot must never land on the source. */
    expect(after?.overrideTtsVoices?.qwen).toBeUndefined();
    expect(after?.ttsEngine).toBeUndefined();
    expect(after?.voiceStyle).toBeUndefined();
    /* The target's OWN cloned voice on disk is untouched (this route only
       ever writes voiceId/aliases/profile onto the target, never voice
       fields). */
    const hartOnDisk = readCast(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK).characters.find(
      (c) => c.id === 'hart',
    ) as { overrideTtsVoices?: { qwen?: { provenance?: string } } } | undefined;
    expect(hartOnDisk?.overrideTtsVoices?.qwen?.provenance).toBe('cloned');
  });

  it('drops target.name from the alias pool (no self-alias)', async () => {
    /* Edge case: source.aliases already contains the target's name.
       After the merge, target.aliases should NOT list its own name. */
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      {
        id: 'hartwell-brennan-vale',
        name: 'Hartwell Brennan Vale',
        role: 'character',
        color: 'unset',
        aliases: ['Hart'],
      },
    ]);
    const res = await callLink(newBookId, {
      sourceCharacterId: 'hartwell-brennan-vale',
      targetBookId: keeperBookId,
      targetCharacterId: 'hart',
    });
    expect(res.status).toBe(200);
    const hartOnDisk = readCast(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK).characters.find(
      (c) => c.id === 'hart',
    );
    /* "Hart" was in source's aliases, but it equals target.name → filtered. */
    expect(hartOnDisk?.aliases).not.toContain('Hart');
    expect(hartOnDisk?.aliases).toContain('Hartwell Brennan Vale');
  });

  /* #1981 fix-round Finding 2 — this route now holds withCastLocks([source,
     target]) across its read-through-write span, same as cast-not-linked-to
     and library-cast-override. Only cast-not-linked-to had a route-level
     AB/BA regression test; this closes the gap for cast-link-prior.

     Two concurrent calls with the path bookId and body.targetBookId in
     opposite roles: call 1 links keeperBookId/hart -> newBookId's
     hartwell-brennan-vale (raw lock order [keeperDir, newDir]); call 2 links
     newBookId/narrator -> keeperBookId's wren (raw lock order [newDir,
     keeperDir]) — the reverse. Without withCastLocks's `.sort()` this is a
     classic AB/BA. The two calls touch four DISJOINT character records (call
     1 writes newBookId's hartwell-brennan-vale + keeperBookId's hart; call 2
     writes keeperBookId's wren + newBookId's narrator), so the outcome is
     assertable regardless of which call's critical section the lock lets run
     first.

     Same deterministic-barrier shape as cast-not-linked-to.test.ts's `#1981`
     test: intercept BOTH requests' SECOND `findBookByBookId` call (each
     request's target-book lookup, immediately preceding withCastLocks) and
     hold each open until both have arrived. Because the fixture books are
     the same two ids in swapped roles, the second-ever lookup of keeperBookId
     is deterministically call 2's target lookup, and the second-ever lookup
     of newBookId is deterministically call 1's target lookup — true
     regardless of which physical request reaches that point first. */
  it('#1981 — two concurrent calls with the books in opposite argument order do not deadlock', async () => {
    const scan = await import('../workspace/scan.js');
    const actual = await vi.importActual<typeof import('../workspace/scan.js')>(
      '../workspace/scan.js',
    );
    const seen: Record<string, number> = {};
    let arrived = 0;
    let releaseBoth!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const spy = vi.mocked(scan.findBookByBookId).mockImplementation(async (id: string) => {
      seen[id] = (seen[id] ?? 0) + 1;
      const isSecondLookup = seen[id] === 2 && (id === keeperBookId || id === newBookId);
      const result = await actual.findBookByBookId(id); // real read, now
      if (isSecondLookup) {
        arrived += 1;
        /* A slow runner disk (fsync per write, #3694) stretches this window; the
           barrier must tolerate it, so simulate it on every run - but on the SHARED
           release, never per request: a per-request sleep lets the first request
           take both cast locks before the second wakes, and the AB/BA interleaving
           this test exists to force never happens (it then passes without .sort()). */
        if (arrived === 2) setTimeout(releaseBoth, 2500);
        await gate; // hold the RESOLUTION open until both requests arrive
      }
      return result;
    });

    let results: [{ status: number }, { status: number }];
    let deadlockTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      results = (await Promise.race([
        Promise.all([
          callLink(keeperBookId, {
            sourceCharacterId: 'hart',
            targetBookId: newBookId,
            targetCharacterId: 'hartwell-brennan-vale',
          }),
          callLink(newBookId, {
            sourceCharacterId: 'narrator',
            targetBookId: keeperBookId,
            targetCharacterId: 'wren',
          }),
        ]),
        /* Wall-clock detector: generous enough for a slow, fsyncing runner disk
           (#3694: 2 s false-tripped on the Windows leg) yet under the 15 s
           testTimeout, so a lock that never releases still fails HERE. */
        new Promise((_resolve, reject) => {
          deadlockTimer = setTimeout(() => reject(new Error('DEADLOCK')), 12_000);
        }),
      ])) as [{ status: number }, { status: number }];
    } finally {
      clearTimeout(deadlockTimer);
      // Not `mockRestore()` — this is a `vi.fn()` wrapper (from the hoisted
      // `vi.mock` factory above), not a `vi.spyOn` spy, so restore its
      // default passthrough behaviour explicitly.
      spy.mockImplementation(actual.findBookByBookId);
    }

    expect(results[0].status).toBe(200);
    expect(results[1].status).toBe(200);

    /* Both mutations survived on disk — call 1's target write (newBookId's
       hartwell-brennan-vale gained hart's name + alias) and source write
       (keeperBookId's hart adopted the target's canonical voiceId key). */
    const hartwellOnDisk = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
      (c) => c.id === 'hartwell-brennan-vale',
    );
    expect(hartwellOnDisk?.aliases).toEqual(
      expect.arrayContaining(['Bren', 'Hart', 'Hartwell']),
    );
    const hartOnDisk = readCast(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK).characters.find(
      (c) => c.id === 'hart',
    );
    expect(hartOnDisk?.voiceId).toBe('hartwell-brennan-vale');

    /* Call 2's target write (keeperBookId's wren gained narrator's name as
       an alias) and source write (newBookId's narrator adopted wren's
       voiceId). */
    const wrenOnDisk = readCast(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK).characters.find(
      (c) => c.id === 'wren',
    );
    expect(wrenOnDisk?.aliases).toContain('Narrator');
    const narratorOnDisk = readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find(
      (c) => c.id === 'narrator',
    );
    expect(narratorOnDisk?.voiceId).toBe('v_wren');
  });
});

/* #5811 — a LINKED COPY of a cloned voice (#5766: a `designed`-labelled cast slot
   whose library entry is `cloned`) must be refused by the manual link exactly as
   a real `provenance: 'cloned'` slot is: the prior book's row is relabelled on a
   COPY (never in place, so book 1's cast.json is not rewritten) before the guard. */
describe('POST /api/books/:bookId/cast/link-prior — linked clone copies (#5811)', () => {
  const linkedSlot = () => ({ name: 'qwen-lib-copy', libraryUuid: 'lib-copy', provenance: 'designed' });
  const libEntry = (provenance: 'cloned' | 'designed') => ({
    voiceUuid: 'lib-copy',
    name: 'copy',
    provenance,
    tags: [],
    pinned: false,
    engines: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    consent: {
      personName: 'Real Person',
      relationship: 'self',
      permittedUse: 'personal',
      attestedAt: '2026-01-01T00:00:00.000Z',
      attestedBy: 'Real Person',
    },
  });
  async function seedLibraryEntry(provenance: 'cloned' | 'designed') {
    const { entryDir } = await import('../workspace/voice-library.js');
    mkdirSync(entryDir('lib-copy'), { recursive: true });
    writeFileSync(join(entryDir('lib-copy'), 'voice.json'), JSON.stringify(libEntry(provenance)));
  }
  async function removeLibraryEntry() {
    const { entryDir } = await import('../workspace/voice-library.js');
    rmSync(entryDir('lib-copy'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  const keeperPath = () => join(workspaceRoot, 'books', AUTHOR, SERIES, KEEPER_BOOK, '.audiobook', 'cast.json');
  const seedBooks = (sourceExtra: object = {}) => {
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'character',
        color: 'unset',
        voiceId: 'wren',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: linkedSlot() },
        voiceStyle: 'a poised teenage girl',
      },
    ]);
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      { id: 'wren-new', name: 'Wren', role: 'character', color: 'unset', ...sourceExtra },
    ]);
  };
  const body = () => ({ sourceCharacterId: 'wren-new', targetBookId: keeperBookId, targetCharacterId: 'wren' });
  const wrenNew = () =>
    readCast(workspaceRoot, AUTHOR, SERIES, NEW_BOOK).characters.find((c) => c.id === 'wren-new') as {
      overrideTtsVoices?: unknown;
      ttsEngine?: string;
      voiceStyle?: string;
      voiceUuid?: string;
    };

  it('refuses to denormalise a linked copy of a cloned entry, and never rewrites book 1', async () => {
    await seedLibraryEntry('cloned');
    seedBooks();
    const before = readFileSync(keeperPath(), 'utf8');
    const res = await callLink(newBookId, body());
    expect(res.status).toBe(200);
    expect(wrenNew().overrideTtsVoices).toBeUndefined();
    expect(wrenNew().ttsEngine).toBeUndefined();
    expect(wrenNew().voiceStyle).toBeUndefined();
    expect(readFileSync(keeperPath(), 'utf8')).toBe(before);
  });

  it('when the link DOES rewrite book 1 (alias write), the linked slot is saved still `designed`', async () => {
    await seedLibraryEntry('cloned');
    seedBooks();
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      { id: 'wren-new', name: 'Wrenna', role: 'character', color: 'unset' },
    ]);
    const res = await callLink(newBookId, body());
    expect(res.status).toBe(200);
    const wren = readCast(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK).characters[0] as {
      aliases?: string[];
      overrideTtsVoices?: { qwen?: { provenance?: string } };
    };
    expect(wren.aliases).toContain('Wrenna');
    expect(wren.overrideTtsVoices?.qwen?.provenance).toBe('designed');
  });

  it('refuses the relink-after-decline adopt of a linked copy', async () => {
    await seedLibraryEntry('cloned');
    seedBooks({ declinedVoiceFrom: [keeperBookId], voiceUuid: 'own-uuid' });
    const before = readFileSync(keeperPath(), 'utf8');
    const res = await callLink(newBookId, body());
    expect(res.status).toBe(200);
    expect(wrenNew().overrideTtsVoices).toBeUndefined();
    expect(wrenNew().voiceUuid).toBe('own-uuid');
    expect(readFileSync(keeperPath(), 'utf8')).toBe(before);
  });

  it('control: a designed entry still denormalises onto the source', async () => {
    await seedLibraryEntry('designed');
    seedBooks();
    const res = await callLink(newBookId, body());
    expect(res.status).toBe(200);
    expect((wrenNew().overrideTtsVoices as { qwen?: { name: string } }).qwen?.name).toBe('qwen-lib-copy');
  });

  it("copies a library slot without the target's voiceUuid: the slot names its own file (#6304)", async () => {
    await seedLibraryEntry('designed');
    seedBooks();
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'character',
        color: 'unset',
        voiceId: 'wren',
        voiceUuid: 'b1-uuid',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: linkedSlot() },
      },
    ]);
    const res = await callLink(newBookId, body());
    expect(res.status).toBe(200);
    expect((wrenNew().overrideTtsVoices as { qwen?: { name: string } }).qwen?.name).toBe('qwen-lib-copy');
    expect(wrenNew()).not.toHaveProperty('voiceUuid');
  });

  it("drops the row's leftover voiceUuid when it copies a library slot (plan 317)", async () => {
    await seedLibraryEntry('designed');
    seedBooks();
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      { id: 'wren-new', name: 'Wren', role: 'character', color: 'unset', voiceUuid: 'own-uuid' },
    ]);
    const res = await callLink(newBookId, body());
    expect(res.status).toBe(200);
    expect((wrenNew().overrideTtsVoices as { qwen?: { name: string } }).qwen?.name).toBe('qwen-lib-copy');
    expect(wrenNew()).not.toHaveProperty('voiceUuid');
  });

  it('control: no manifest and no bytes (nothing to be a clone of) still denormalises', async () => {
    await removeLibraryEntry();
    seedBooks();
    const res = await callLink(newBookId, body());
    expect(res.status).toBe(200);
    expect((wrenNew().overrideTtsVoices as { qwen?: { name: string } }).qwen?.name).toBe('qwen-lib-copy');
  });

  const bookPath = (title: string) => join(workspaceRoot, 'books', AUTHOR, SERIES, title, '.audiobook', 'cast.json');
  /* A torn manifest for lib-copy plus its .pt: "not a clone" cannot be proven. */
  async function withUnreadableManifest(run: () => Promise<void>) {
    await removeLibraryEntry();
    const { entryDir } = await import('../workspace/voice-library.js');
    const { qwenVoicePtPath } = await import('../workspace/paths.js');
    mkdirSync(entryDir('lib-copy'), { recursive: true });
    writeFileSync(join(entryDir('lib-copy'), 'voice.json'), '{ not json');
    const pt = qwenVoicePtPath('qwen-lib-copy');
    mkdirSync(join(pt, '..'), { recursive: true });
    writeFileSync(pt, 'x');
    try {
      await run();
    } finally {
      rmSync(pt, { force: true });
      await removeLibraryEntry();
    }
  }

  it('an unreadable manifest with the voice bytes on disk is a retryable 503 that writes nothing (as voice-library does)', async () => {
    await withUnreadableManifest(async () => {
      seedBooks();
      const beforeBook1 = readFileSync(bookPath(KEEPER_BOOK), 'utf8');
      const beforeBook2 = readFileSync(bookPath(NEW_BOOK), 'utf8');
      const res = await callLink(newBookId, body());
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/try again/i);
      expect(readFileSync(bookPath(KEEPER_BOOK), 'utf8')).toBe(beforeBook1);
      expect(readFileSync(bookPath(NEW_BOOK), 'utf8')).toBe(beforeBook2);
    });
  });

  it('the same 503 on the relink-after-decline arm (a designed target slot, torn manifest): no silent missed adopt', async () => {
    await withUnreadableManifest(async () => {
      seedBooks({ declinedVoiceFrom: [keeperBookId], voiceUuid: 'own-uuid' });
      const beforeBook1 = readFileSync(bookPath(KEEPER_BOOK), 'utf8');
      const beforeBook2 = readFileSync(bookPath(NEW_BOOK), 'utf8');
      const res = await callLink(newBookId, body());
      expect(res.status).toBe(503);
      expect(readFileSync(bookPath(KEEPER_BOOK), 'utf8')).toBe(beforeBook1);
      expect(readFileSync(bookPath(NEW_BOOK), 'utf8')).toBe(beforeBook2);
    });
  });

  it('a book-2 row holding a linked copy relinks to the book it declined: its copy is kept, as a real clone is', async () => {
    await seedLibraryEntry('cloned');
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, KEEPER_BOOK, keeperBookId, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'character',
        color: 'unset',
        voiceId: 'wren',
        voiceUuid: 'b1-uuid',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: { name: 'qwen-b1-uuid' } },
      },
    ]);
    writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, NEW_BOOK, newBookId, [
      {
        id: 'wren-new',
        name: 'Wren',
        role: 'character',
        color: 'unset',
        declinedVoiceFrom: [keeperBookId],
        voiceUuid: 'own-uuid',
        ttsEngine: 'qwen',
        overrideTtsVoices: { qwen: linkedSlot() },
      },
    ]);
    const before = readFileSync(keeperPath(), 'utf8');
    const res = await callLink(newBookId, body());
    expect(res.status).toBe(200);
    expect((wrenNew().overrideTtsVoices as { qwen?: { name: string } }).qwen?.name).toBe('qwen-lib-copy');
    expect(wrenNew().voiceUuid).toBe('own-uuid');
    expect(res.body.castVoices[0].overrideTtsVoices.qwen.name).toBe('qwen-lib-copy');
    expect(readFileSync(keeperPath(), 'utf8')).toBe(before);
  });

  /* The book-state PUT's denormalise is a SAVE path: it writes the spread voice into
     cast.json, so it fails closed on an unreadable manifest too. */
  async function putReusedRow() {
    seedBooks();
    const row = {
      id: 'wren-new',
      name: 'Wren',
      role: 'character',
      color: 'unset',
      voiceId: 'wren',
      voiceState: 'reused',
      matchedFrom: { bookId: keeperBookId, characterId: 'wren', bookTitle: KEEPER_BOOK, confidence: 1 },
    };
    const put = await request(putApp)
      .put(`/api/books/${newBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'cast', patch: { characters: [row] } });
    expect(put.status).toBe(200);
  }

  it('PUT cast: control, a designed entry denormalises the linked voice into the saved row', async () => {
    await seedLibraryEntry('designed');
    await putReusedRow();
    expect((wrenNew().overrideTtsVoices as { qwen?: { name: string } }).qwen?.name).toBe('qwen-lib-copy');
  });

  it('PUT cast: an unreadable manifest with the voice bytes on disk saves no voice (fails closed)', async () => {
    await withUnreadableManifest(async () => {
      await putReusedRow();
      expect(wrenNew().overrideTtsVoices).toBeUndefined();
      expect(wrenNew().ttsEngine).toBeUndefined();
    });
  });
});
