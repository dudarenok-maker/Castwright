/* Integration tests for the voices router — the voice-family aggregation,
   the base-voice catalog endpoint, and the per-cast override write.

   Sets up a tempdir workspace with two books that share a character
   identity (same voiceId across series entries) so the override-write path
   has more than one cast.json to touch. Stubs global fetch so the base-
   voice catalog resolves deterministically. */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* #1981 Task 9 — hoisted `vi.mock` (NOT a runtime `vi.spyOn`) so the two
   fan-out race tests near the bottom of this file can deterministically
   intercept voices.ts's OWN `readJson` call (bound at voices.ts's own
   module-load time, before any runtime spy could attach to it) — same
   rationale as book-state-preserve-voices.test.ts's and qwen-voice.test.ts's
   own #1981 race tests. Defaults to a plain passthrough, so every other test
   in this file behaves exactly as if this mock weren't here; only the two
   race tests below override `mockImplementation` for the duration of their
   own `it`, then restore it. */
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return { ...actual, readJson: vi.fn(actual.readJson) };
});

/* #5269 — passthrough wrapper so one test can make a directory listing throw
   (an EPERM on a folder the scan cannot see into). voices.ts binds
   `readdirSync` at its own module load, so a runtime spy could not reach it. */
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

const AUTHOR = 'Della Renwick';
const SERIES = 'The Hollow Tide';
const BOOK_ONE = 'Book One';
const BOOK_TWO = 'Book Two';
/* A SECOND series under the same author, sharing the v_brann voiceId, used
   to prove a series-scoped override only touches the anchor book's
   series (plan 108). */
const OTHER_SERIES = 'The Undertow';
const OTHER_BOOK = 'Other Book';
/* Alpha/Beta's book identity and deliberately-seeded qwen override names
   (beforeAll in the "GET /api/voices — cross-book identity collision on a
   shared, no-voiceId id" describe below). Shared here — rather than
   declared inside that describe — so the "applyOverrideToCastFiles —
   standalone book-scoping (fs-61)" describe's cleanup and the
   position-independence check after it (fs-2077) restore/read exactly these
   literals instead of a second, independent copy that can drift out of sync
   with them (e.g. a future rename of the title moving the seed but not the
   restore). */
const ALPHA_AUTHOR = 'Alpha Author';
const ALPHA_TITLE = 'Alpha Book';
const BETA_AUTHOR = 'Beta Author';
const BETA_TITLE = 'Beta Book';
const ALPHA_QWEN_OVERRIDE_NAME = 'qwen-ALPHAUUID1';
const BETA_QWEN_OVERRIDE_NAME = 'qwen-BETAUUID1';
const SCOPE_TEST_AUTHOR = 'Ines Halvorsen';

let workspaceRoot: string;
let app: Express;
let bookOneId: string;
let bookTwoId: string;
let invalidateBaseVoiceCache: () => void;
let applyTierToCastFiles: (
  voiceId: string,
  ttsModelKey: 'qwen3-tts-1.7b' | null,
  seriesFilter?: { author: string; series: string },
) => Promise<number>;
let applyOverrideToCastFiles: typeof import('./voices.js').applyOverrideToCastFiles;
let hasClonedSlotAmongMatches: typeof import('./voices.js').hasClonedSlotAmongMatches;
let findClonedVoiceIdsAmongMatches: typeof import('./voices.js').findClonedVoiceIdsAmongMatches;
let writeVoiceStylePersona: typeof import('./cast-design.js').writeVoiceStylePersona;
let standaloneA: { bookDir: string };
let standaloneB: { bookDir: string };

function writeBookOnDisk(
  workspace: string,
  author: string,
  series: string,
  title: string,
  bookId: string,
  characters: object[],
  isStandalone = false,
) {
  const bookDir = join(workspace, 'books', author, series, title);
  mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(bookDir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId,
      manuscriptId: `m_${bookId}`,
      title,
      author,
      series,
      seriesPosition: null,
      isStandalone,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
  writeFileSync(join(bookDir, '.audiobook', 'cast.json'), JSON.stringify({ characters }));
  return bookDir;
}

/* #5426 — make listing exactly `dirPath` throw an fs error with `code` (EPERM,
   ENOENT, ...) through the hoisted `node:fs` passthrough above; every other
   listing still reaches the real `readdirSync`. `fired()` is the positive
   control (the fault was actually reached); `undo()` restores the passthrough. */
async function failListingOf(dirPath: string, code: string) {
  const fs = await import('node:fs');
  const real = await vi.importActual<typeof import('node:fs')>('node:fs');
  let fired = false;
  vi.mocked(fs.readdirSync).mockImplementation(((p: string, o: never) => {
    if (String(p) === dirPath) {
      fired = true;
      throw Object.assign(new Error(`${code}: injected listing failure, scandir`), { code });
    }
    return real.readdirSync(p, o);
  }) as unknown as typeof fs.readdirSync);
  return {
    undo: async () => {
      vi.mocked(fs.readdirSync).mockImplementation(real.readdirSync);
    },
    fired: () => fired,
  };
}

function readCastFromDisk(workspace: string, author: string, series: string, title: string) {
  const path = join(workspace, 'books', author, series, title, '.audiobook', 'cast.json');
  return JSON.parse(readFileSync(path, 'utf8')) as { characters: Array<Record<string, unknown>> };
}

/* A workspace-wide override write (no `scope` passed) reaches every book
   sharing the voiceId, including a cross-series one — so a per-describe
   cleanup that only enumerates the same-series books leaks state into
   whichever describe runs next. Cleanups that touch a cross-series book
   share this body; keep it in one place. */
function clearOverridesOnDisk(workspace: string, author: string, series: string, title: string) {
  const path = join(workspace, 'books', author, series, title, '.audiobook', 'cast.json');
  const cast = JSON.parse(readFileSync(path, 'utf8')) as {
    characters: Array<Record<string, unknown>>;
  };
  delete cast.characters[0].overrideTtsVoices;
  writeFileSync(path, JSON.stringify(cast));
}

/* Restores (rather than clears) a cast's first character's override — used
   to put back a deliberately-seeded fixture value after a workspace-wide
   write legitimately swept over it (fs-2077). */
function setOverrideOnDisk(
  workspace: string,
  author: string,
  series: string,
  title: string,
  override: Record<string, unknown>,
) {
  const path = join(workspace, 'books', author, series, title, '.audiobook', 'cast.json');
  const cast = JSON.parse(readFileSync(path, 'utf8')) as {
    characters: Array<Record<string, unknown>>;
  };
  cast.characters[0].overrideTtsVoices = override;
  writeFileSync(path, JSON.stringify(cast));
}

const realFetch = globalThis.fetch;

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-voices-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const {
    voicesRouter,
    applyTierToCastFiles: atcf,
    applyOverrideToCastFiles: aotcf,
    hasClonedSlotAmongMatches: hcsam,
    findClonedVoiceIdsAmongMatches: fcvim,
  } = await import('./voices.js');
  const paths = await import('../workspace/paths.js');
  const baseVoices = await import('../tts/base-voices.js');
  const castDesign = await import('./cast-design.js');
  applyTierToCastFiles = atcf;
  applyOverrideToCastFiles = aotcf;
  hasClonedSlotAmongMatches = hcsam;
  findClonedVoiceIdsAmongMatches = fcvim;
  writeVoiceStylePersona = castDesign.writeVoiceStylePersona;
  invalidateBaseVoiceCache = baseVoices.invalidateBaseVoiceCache;
  bookOneId = paths.makeBookId(AUTHOR, SERIES, BOOK_ONE);
  bookTwoId = paths.makeBookId(AUTHOR, SERIES, BOOK_TWO);

  /* Two books in the same series, both with a Brann character sharing
     voiceId 'v_brann'. The aggregator should fold these into one voice
     family; the override-write should touch both cast.json files. */
  writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE, bookOneId, [
    {
      id: 'char-brann',
      name: 'Brann',
      role: 'protagonist',
      color: 'magenta',
      voiceId: 'v_brann',
      gender: 'male',
      ageRange: 'teen',
      attributes: ['Male', 'Teen'],
      lines: 50,
      scenes: 5,
    },
  ]);
  writeBookOnDisk(workspaceRoot, AUTHOR, SERIES, BOOK_TWO, bookTwoId, [
    {
      id: 'char-brann',
      name: 'Brann',
      role: 'protagonist',
      color: 'magenta',
      voiceId: 'v_brann',
      gender: 'male',
      ageRange: 'teen',
      attributes: ['Male', 'Teen'],
      lines: 80,
      scenes: 7,
    },
  ]);
  /* Third book — DIFFERENT series, same author, same voiceId. A
     series-scoped write anchored on BOOK_ONE must NOT touch this one. */
  writeBookOnDisk(
    workspaceRoot,
    AUTHOR,
    OTHER_SERIES,
    OTHER_BOOK,
    paths.makeBookId(AUTHOR, OTHER_SERIES, OTHER_BOOK),
    [
      {
        id: 'char-brann',
        name: 'Brann',
        role: 'protagonist',
        color: 'magenta',
        voiceId: 'v_brann',
        gender: 'male',
        ageRange: 'teen',
        attributes: ['Male', 'Teen'],
        lines: 10,
        scenes: 1,
      },
    ],
  );

  /* fs-61 — two UNRELATED standalone books that both happen to use the bare
     id "narrator" (no explicit voiceId — the common case for a fresh,
     undesigned character). Every standalone shares the same synthetic
     (author, series) = ("Castwright", "Standalones") pair, so a caller with
     no seriesFilter must scope to exactly one book directory — otherwise
     designing "narrator" in one book silently overwrites the other's. */
  const standaloneABookId = paths.makeBookId('Castwright', 'Standalones', 'Standalone A');
  const standaloneBBookId = paths.makeBookId('Castwright', 'Standalones', 'Standalone B');
  writeBookOnDisk(
    workspaceRoot,
    'Castwright',
    'Standalones',
    'Standalone A',
    standaloneABookId,
    [{ id: 'narrator', name: 'Narrator', ttsEngine: 'qwen' }],
    true,
  );
  writeBookOnDisk(
    workspaceRoot,
    'Castwright',
    'Standalones',
    'Standalone B',
    standaloneBBookId,
    [{ id: 'narrator', name: 'Narrator', ttsEngine: 'qwen' }],
    true,
  );
  standaloneA = { bookDir: join(workspaceRoot, 'books', 'Castwright', 'Standalones', 'Standalone A') };
  standaloneB = { bookDir: join(workspaceRoot, 'books', 'Castwright', 'Standalones', 'Standalone B') };

  app = express();
  app.use(express.json());
  app.use('/api/voices', voicesRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

beforeEach(() => {
  invalidateBaseVoiceCache();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('GET /api/voices — aggregation', () => {
  it('#F10a: one book with an unreadable cast.json is skipped, the rest of the library is returned', async () => {
    writeBookOnDisk(workspaceRoot, 'Broken Author', 'Broken Series', 'Broken Book', 'b_broken', [
      { id: 'ghost', name: 'Ghost', role: 'extra', color: 'amber' },
    ]);
    const castPath = join(workspaceRoot, 'books', 'Broken Author', 'Broken Series', 'Broken Book', '.audiobook', 'cast.json');
    writeFileSync(castPath, '');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await request(app).get('/api/voices');
      expect(res.status).toBe(200);
      expect(res.body.voices.find((v: { id: string }) => v.id === 'v_brann')).toBeDefined();
      expect(JSON.stringify(res.body)).not.toContain(workspaceRoot);
      expect(errSpy).toHaveBeenCalled();
    } finally {
      rmSync(join(workspaceRoot, 'books', 'Broken Author'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('#6601: one book with a damaged state.json and no backup is skipped, the rest of the library is returned', async () => {
    writeBookOnDisk(workspaceRoot, 'Broken Author', 'Broken Series', 'Broken Book', 'b_broken', [
      { id: 'ghost', name: 'Ghost', role: 'extra', color: 'amber' },
    ]);
    const statePath = join(workspaceRoot, 'books', 'Broken Author', 'Broken Series', 'Broken Book', '.audiobook', 'state.json');
    writeFileSync(statePath, '{ not json');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await request(app).get('/api/voices');
      expect(res.status).toBe(200);
      expect(res.body.voices.find((v: { id: string }) => v.id === 'v_brann')).toBeDefined();
      expect(JSON.stringify(res.body)).not.toContain(workspaceRoot);
      expect(errSpy.mock.calls.some((args) => String(args[0]).includes('Broken Book'))).toBe(true);
    } finally {
      errSpy.mockRestore();
      rmSync(join(workspaceRoot, 'books', 'Broken Author'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('#5426: a folder the Voices list cannot list is skipped with a warning naming it, the rest still answers 200', async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    const firstId = makeBookId('Listing First Author', 'Standalones', 'Listing First Book');
    const secondId = makeBookId('Listing Second Author', 'Standalones', 'Listing Second Book');
    writeBookOnDisk(
      workspaceRoot,
      'Listing First Author',
      'Standalones',
      'Listing First Book',
      firstId,
      [{ id: 'char-first', voiceId: 'v_listing_first', name: 'First', attributes: [], lines: 1, scenes: 1 }],
      true,
    );
    writeBookOnDisk(
      workspaceRoot,
      'Listing Second Author',
      'Standalones',
      'Listing Second Book',
      secondId,
      [{ id: 'char-second', voiceId: 'v_listing_second', name: 'Second', attributes: [], lines: 1, scenes: 1 }],
      true,
    );
    const secondAuthorDir = join(workspaceRoot, 'books', 'Listing Second Author');
    const hasVoice = (body: { voices: Array<{ id: string }> }, id: string) =>
      body.voices.some((v) => v.id === id);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { undo, fired } = await failListingOf(secondAuthorDir, 'EPERM');
    try {
      const res = await request(app).get('/api/voices?engine=qwen');
      /* Positive control: the injected fault was actually reached. */
      expect(fired()).toBe(true);
      expect(res.status).toBe(200);
      expect(hasVoice(res.body, 'v_listing_first')).toBe(true);
      expect(hasVoice(res.body, 'v_listing_second')).toBe(false);
      expect(
        warnSpy.mock.calls.some((args) => String(args[0]).includes(secondAuthorDir)),
      ).toBe(true);

      /* Control: once the folder lists again, both books' voices appear. */
      await undo();
      const healed = await request(app).get('/api/voices?engine=qwen');
      expect(healed.status).toBe(200);
      expect(hasVoice(healed.body, 'v_listing_first')).toBe(true);
      expect(hasVoice(healed.body, 'v_listing_second')).toBe(true);
    } finally {
      await undo();
      warnSpy.mockRestore();
      rmSync(join(workspaceRoot, 'books', 'Listing First Author'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(secondAuthorDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('emits bookSeries alongside bookId so the voice-family-grouped UI can nest by series', async () => {
    const res = await request(app).get('/api/voices');
    expect(res.status).toBe(200);
    const v_brann = res.body.voices.find((v: { id: string }) => v.id === 'v_brann');
    expect(v_brann).toBeDefined();
    expect(v_brann.bookSeries).toBe(SERIES);
    /* usedIn === 3 — both same-series books plus the cross-series book
       share the same voiceId (the aggregator folds workspace-wide). */
    expect(v_brann.usedIn).toBe(3);
  });

  it('surfaces the character aliases + notLinkedTo on the derived voice (duplicate-detector reload fix)', async () => {
    /* The voices-view cross-book duplicate detector reads these straight
       off the library payload so it can suppress already-resolved pairs on
       the global #/voices tab WITHOUT hydrating any cast (plan 101 fix
       2026-05-26). Mutate the first-seen cast.json for v_brann, assert the
       payload carries both, then restore. */
    const castPath = join(
      workspaceRoot,
      'books',
      AUTHOR,
      SERIES,
      BOOK_ONE,
      '.audiobook',
      'cast.json',
    );
    const cast = JSON.parse(readFileSync(castPath, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    cast.characters[0].aliases = ['Wonderboy'];
    cast.characters[0].notLinkedTo = [{ bookId: bookTwoId, characterId: 'char-brann' }];
    writeFileSync(castPath, JSON.stringify(cast));

    const res = await request(app).get('/api/voices');
    const v_brann = res.body.voices.find((v: { id: string }) => v.id === 'v_brann');
    expect(v_brann.aliases).toEqual(['Wonderboy']);
    expect(v_brann.notLinkedTo).toEqual([{ bookId: bookTwoId, characterId: 'char-brann' }]);

    /* Restore. */
    delete cast.characters[0].aliases;
    delete cast.characters[0].notLinkedTo;
    writeFileSync(castPath, JSON.stringify(cast));
  });

  it('omits aliases/notLinkedTo when the character has none', async () => {
    const res = await request(app).get('/api/voices');
    const v_brann = res.body.voices.find((v: { id: string }) => v.id === 'v_brann');
    expect(v_brann.aliases).toBeUndefined();
    expect(v_brann.notLinkedTo).toBeUndefined();
  });

  it('exposes overrideTtsVoices map when cast.json carries one', async () => {
    /* Quick targeted write — bypass the PUT endpoint to isolate the read side. */
    const castPath = join(
      workspaceRoot,
      'books',
      AUTHOR,
      SERIES,
      BOOK_ONE,
      '.audiobook',
      'cast.json',
    );
    const cast = JSON.parse(readFileSync(castPath, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    cast.characters[0].overrideTtsVoices = { coqui: { name: 'Asya Anara' } };
    writeFileSync(castPath, JSON.stringify(cast));

    const res = await request(app).get('/api/voices');
    const v_brann = res.body.voices.find((v: { id: string }) => v.id === 'v_brann');
    expect(v_brann.overrideTtsVoices).toEqual({ coqui: { name: 'Asya Anara' } });
    /* Legacy field projects the active engine's slot for backwards-
       compatible clients. */
    expect(v_brann.overrideTtsVoice).toEqual({ engine: 'coqui', name: 'Asya Anara' });
    /* When override engine matches the (default) Coqui engine, ttsVoice
       must resolve to the override name. */
    expect(v_brann.ttsVoice.name).toBe('Asya Anara');

    /* Reset for the next test. */
    delete cast.characters[0].overrideTtsVoices;
    writeFileSync(castPath, JSON.stringify(cast));
  });

  it('migrates legacy singular overrideTtsVoice into the new map on read', async () => {
    /* Regression for the read-time normaliser. cast.json files written
       by older clients carry the singular field; the aggregator must
       transparently treat that as if the map slot were populated. */
    const castPath = join(
      workspaceRoot,
      'books',
      AUTHOR,
      SERIES,
      BOOK_ONE,
      '.audiobook',
      'cast.json',
    );
    const cast = JSON.parse(readFileSync(castPath, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    cast.characters[0].overrideTtsVoice = { engine: 'coqui', name: 'Damien Black' };
    delete cast.characters[0].overrideTtsVoices;
    writeFileSync(castPath, JSON.stringify(cast));

    const res = await request(app).get('/api/voices');
    const v_brann = res.body.voices.find((v: { id: string }) => v.id === 'v_brann');
    expect(v_brann.overrideTtsVoices).toEqual({ coqui: { name: 'Damien Black' } });
    expect(v_brann.ttsVoice.name).toBe('Damien Black');

    /* Cleanup. */
    delete cast.characters[0].overrideTtsVoice;
    writeFileSync(castPath, JSON.stringify(cast));
  });

  it('keeps a Kokoro override available when the response engine is Coqui', async () => {
    /* Per-engine pluralization: a cast carrying both a Coqui and a
       Kokoro slot must expose both on the response, so the UI tabs
       render correctly. ttsVoice resolves to the engine in the query. */
    const castPath = join(
      workspaceRoot,
      'books',
      AUTHOR,
      SERIES,
      BOOK_ONE,
      '.audiobook',
      'cast.json',
    );
    const cast = JSON.parse(readFileSync(castPath, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    cast.characters[0].overrideTtsVoices = {
      coqui: { name: 'Asya Anara' },
      kokoro: { name: 'am_onyx' },
    };
    writeFileSync(castPath, JSON.stringify(cast));

    const coquiRes = await request(app).get('/api/voices?engine=coqui');
    const fromCoqui = coquiRes.body.voices.find((v: { id: string }) => v.id === 'v_brann');
    expect(fromCoqui.ttsVoice.name).toBe('Asya Anara');
    expect(fromCoqui.overrideTtsVoices).toEqual({
      coqui: { name: 'Asya Anara' },
      kokoro: { name: 'am_onyx' },
    });

    const kokoroRes = await request(app).get('/api/voices?engine=kokoro');
    const fromKokoro = kokoroRes.body.voices.find((v: { id: string }) => v.id === 'v_brann');
    expect(fromKokoro.ttsVoice.name).toBe('am_onyx');
    expect(fromKokoro.overrideTtsVoices).toEqual({
      coqui: { name: 'Asya Anara' },
      kokoro: { name: 'am_onyx' },
    });

    /* Cleanup. */
    delete cast.characters[0].overrideTtsVoices;
    writeFileSync(castPath, JSON.stringify(cast));
  });

  it('surfaces voiceUuid on the derived Voice when the character carries one (srv-43)', async () => {
    /* Fail-before/pass-after regression guard: the aggregator MUST copy
       c.voiceUuid onto the derived Voice so the API contract stays honest.
       Mutate the first-seen cast.json for v_brann, assert the payload
       carries the uuid, then restore. */
    const castPath = join(
      workspaceRoot,
      'books',
      AUTHOR,
      SERIES,
      BOOK_ONE,
      '.audiobook',
      'cast.json',
    );
    const cast = JSON.parse(readFileSync(castPath, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    cast.characters[0].voiceUuid = 'U1';
    writeFileSync(castPath, JSON.stringify(cast));

    const res = await request(app).get('/api/voices');
    const v_brann = res.body.voices.find((v: { id: string }) => v.id === 'v_brann');
    expect(v_brann.voiceUuid).toBe('U1');

    /* Restore. */
    delete cast.characters[0].voiceUuid;
    writeFileSync(castPath, JSON.stringify(cast));
  });

  it('fs-38 Wave 1: normaliseCastCharacter does not strip libraryUuid/provenance from a slot', async () => {
    /* Pin the read-path pass-through in place: normaliseCastCharacter only
       touches the legacy-singular-field merge path — it must never drop
       extra fields (libraryUuid/provenance) a slot already carries, whether
       or not the legacy field is also present. Locks this in so a future
       "cleanup" of the merge logic can't silently narrow the slot back down
       to { name }. */
    const castPath = join(
      workspaceRoot,
      'books',
      AUTHOR,
      SERIES,
      BOOK_ONE,
      '.audiobook',
      'cast.json',
    );
    const cast = JSON.parse(readFileSync(castPath, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    cast.characters[0].overrideTtsVoices = {
      qwen: { name: 'qwen-lib1', libraryUuid: 'lib1', provenance: 'designed' },
    };
    writeFileSync(castPath, JSON.stringify(cast));

    const res = await request(app).get('/api/voices?engine=qwen');
    const v_brann = res.body.voices.find((v: { id: string }) => v.id === 'v_brann');
    expect(v_brann.overrideTtsVoices).toEqual({
      qwen: { name: 'qwen-lib1', libraryUuid: 'lib1', provenance: 'designed' },
    });

    /* Cleanup. */
    delete cast.characters[0].overrideTtsVoices;
    writeFileSync(castPath, JSON.stringify(cast));
  });

  it('fs-38 Wave 1, Task 16: the multi-book MERGE branch carries libraryUuid/provenance through, not just name', async () => {
    /* v_brann spans BOOK_ONE/BOOK_TWO/OTHER_BOOK (usedIn 3), so this exercises
       the cross-book fold at ~:373-379 (not the single-book direct-reference
       path already covered above). BOOK_ONE is the first-seen book (its cast
       is scanned before BOOK_TWO's — see the voiceUuid regression test above,
       which relies on the same ordering) and gets NO override here, so the
       qwen slot below is folded in entirely by the merge loop for BOOK_TWO —
       the exact branch that used to rebuild `{ name: val.name }` and drop the
       library-provenance fields. */
    const bookTwoPath = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK_TWO, '.audiobook', 'cast.json');
    const bookTwoCast = JSON.parse(readFileSync(bookTwoPath, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    bookTwoCast.characters[0].overrideTtsVoices = {
      qwen: { name: 'qwen-lib1', libraryUuid: 'lib1', provenance: 'designed' },
    };
    writeFileSync(bookTwoPath, JSON.stringify(bookTwoCast));

    const res = await request(app).get('/api/voices?engine=qwen');
    const v_brann = res.body.voices.find((v: { id: string }) => v.id === 'v_brann');
    expect(v_brann.usedIn).toBe(3);
    expect(v_brann.overrideTtsVoices).toEqual({
      qwen: { name: 'qwen-lib1', libraryUuid: 'lib1', provenance: 'designed' },
    });

    /* Cleanup. */
    delete bookTwoCast.characters[0].overrideTtsVoices;
    writeFileSync(bookTwoPath, JSON.stringify(bookTwoCast));
  });
});

describe('GET /api/voices?engine=qwen — generated flag', () => {
  /* A self-contained Qwen book: three designed-Qwen characters (one with
     rendered audio, one designed-but-unrendered, one with no designed
     voice at all) plus a Coqui-only character. The aggregator should stamp
     `generated:true` ONLY on the voice whose designed voiceId appears in a
     rendered segments snapshot. Lives in its own series so it can't disturb
     the v_brann aggregation/override tests above. */
  const Q_AUTHOR = 'Qwen Author';
  const Q_SERIES = 'Qwen Series';
  const Q_TITLE = 'Qwen Book';
  let sampleCacheDir: string;

  beforeAll(() => {
    const bookDir = join(workspaceRoot, 'books', Q_AUTHOR, Q_SERIES, Q_TITLE);
    mkdirSync(join(bookDir, '.audiobook'), { recursive: true });
    mkdirSync(join(bookDir, 'audio'), { recursive: true });
    writeFileSync(
      join(bookDir, '.audiobook', 'state.json'),
      JSON.stringify({
        bookId: 'qbook',
        manuscriptId: 'm_qbook',
        title: Q_TITLE,
        author: Q_AUTHOR,
        series: Q_SERIES,
        seriesPosition: null,
        isStandalone: false,
        manuscriptFile: 'manuscript.txt',
        castConfirmed: true,
        chapters: [
          { id: 1, slug: '01-one', title: 'One' },
          { id: 2, slug: '02-two', title: 'Two' },
        ],
        coverGradient: ['#000', '#fff'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );
    writeFileSync(join(bookDir, 'manuscript.txt'), 'placeholder');
    writeFileSync(
      join(bookDir, '.audiobook', 'cast.json'),
      JSON.stringify({
        characters: [
          {
            id: 'c-oduvan',
            name: 'Oduvan',
            voiceId: 'v_oduvan',
            ttsEngine: 'qwen',
            overrideTtsVoices: { qwen: { name: 'qwen-v_oduvan' } },
            attributes: [],
            lines: 10,
            scenes: 1,
          },
          {
            id: 'c-marlow',
            name: 'Marlow',
            voiceId: 'v_marlow',
            ttsEngine: 'qwen',
            overrideTtsVoices: { qwen: { name: 'qwen-v_marlow' } },
            attributes: [],
            lines: 10,
            scenes: 1,
          },
          {
            id: 'c-bo',
            name: 'Fenn',
            voiceId: 'v_fenn',
            ttsEngine: 'qwen',
            attributes: [],
            lines: 5,
            scenes: 1,
          },
          {
            id: 'c-marcus',
            name: 'Marcus',
            voiceId: 'v_marcus',
            overrideTtsVoices: { coqui: { name: 'Asya Anara' } },
            attributes: [],
            lines: 5,
            scenes: 1,
          },
        ],
      }),
    );
    /* Only chapter 1 rendered, and only Oduvan's bespoke voice appears in
       its snapshot. Marlow is designed but never rendered. */
    writeFileSync(
      join(bookDir, 'audio', '01-one.segments.json'),
      JSON.stringify({
        bookId: 'qbook',
        chapterId: 1,
        chapterTitle: 'One',
        synthesizedAt: new Date().toISOString(),
        segments: [],
        characterSnapshots: {
          'c-oduvan': { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-v_oduvan' },
        },
      }),
    );

    /* Point the voice-sample cache at a temp dir and drop a Marlow audition
       (`<scope>-qwen3-tts-0.6b-<hash>.mp3`, scope = voiceId v_marlow) so the
       aggregator stamps `sampled` on Marlow — designed + auditioned but never
       rendered. No file for Bo/Marcus → they stay un-sampled. */
    sampleCacheDir = join(workspaceRoot, 'sample-cache');
    mkdirSync(sampleCacheDir, { recursive: true });
    process.env.VOICE_SAMPLE_AUDIO_DIR = sampleCacheDir;
    writeFileSync(join(sampleCacheDir, 'v_marlow-qwen3-tts-0.6b-deadbeef.mp3'), 'fake-mp3');
  });

  afterAll(() => {
    delete process.env.VOICE_SAMPLE_AUDIO_DIR;
  });

  it('marks a designed Qwen voice generated when it appears in a rendered snapshot', async () => {
    const res = await request(app).get('/api/voices?engine=qwen');
    expect(res.status).toBe(200);
    const oduvan = res.body.voices.find((v: { id: string }) => v.id === 'v_oduvan');
    expect(oduvan.ttsVoice.name).toBe('qwen-v_oduvan');
    expect(oduvan.generated).toBe(true);
  });

  it('leaves a designed-but-unrendered Qwen voice without the generated flag', async () => {
    const res = await request(app).get('/api/voices?engine=qwen');
    const marlow = res.body.voices.find((v: { id: string }) => v.id === 'v_marlow');
    expect(marlow.ttsVoice.name).toBe('qwen-v_marlow');
    expect(marlow.generated).toBeFalsy();
  });

  it('never stamps generated on a voice with no designed Qwen voiceId', async () => {
    const res = await request(app).get('/api/voices?engine=qwen');
    const bo = res.body.voices.find((v: { id: string }) => v.id === 'v_fenn');
    expect(bo.ttsVoice.name).toBe(''); // no qwen override → undesigned
    expect(bo.generated).toBeFalsy();
  });

  it('does not scan segments (no generated flag) when the engine is not Qwen', async () => {
    /* Preset path must stay untouched — the segments scan only runs for the
       Qwen engine query, so even the rendered Oduvan voice carries no flag. */
    const res = await request(app).get('/api/voices?engine=coqui');
    const oduvan = res.body.voices.find((v: { id: string }) => v.id === 'v_oduvan');
    expect(oduvan.generated).toBeUndefined();
  });

  it('marks a designed Qwen voice sampled when a cached audition exists (not yet generated)', async () => {
    const res = await request(app).get('/api/voices?engine=qwen');
    const marlow = res.body.voices.find((v: { id: string }) => v.id === 'v_marlow');
    expect(marlow.sampled).toBe(true);
    expect(marlow.generated).toBeFalsy(); // sampled is the tier below generated
  });

  it('leaves a designed Qwen voice with no cached audition un-sampled', async () => {
    /* Bo is undesigned and Marcus is Coqui — but more directly: no
       `v_fenn`/`v_marcus` sample file was dropped, so neither is sampled. */
    const res = await request(app).get('/api/voices?engine=qwen');
    const bo = res.body.voices.find((v: { id: string }) => v.id === 'v_fenn');
    expect(bo.sampled).toBeFalsy();
  });

  it('does not stamp sampled when the engine is not Qwen', async () => {
    /* The sample-cache scan only runs for the Qwen engine query — the preset
       path stays byte-for-byte unchanged even though a v_marlow audition file
       exists on disk. */
    const res = await request(app).get('/api/voices?engine=coqui');
    const marlow = res.body.voices.find((v: { id: string }) => v.id === 'v_marlow');
    expect(marlow.sampled).toBeUndefined();
  });

  it('counts a 1.7B audition as sampled (#1839)', async () => {
    /* Once auditions follow the book's tier, the cached file is named
       <scope>-qwen3-tts-1.7b-<hash>.mp3. Anchoring the scan on the 0.6B literal
       dropped such a character out of the Sampled tier despite a good audition
       sitting on disk. Oduvan has no 0.6B file — only this one. */
    writeFileSync(join(sampleCacheDir, 'v_oduvan-qwen3-tts-1.7b-c0ffee.mp3'), 'fake-mp3');

    const res = await request(app).get('/api/voices?engine=qwen');
    const oduvan = res.body.voices.find((v: { id: string }) => v.id === 'v_oduvan');
    expect(oduvan.sampled).toBe(true);
  });

  it('srv-43 Wave 2: emits human display name (qwen-<voiceId>) and keeps generated flag keyed on storage key (qwen-<uuid>)', async () => {
    /* Fail-before/pass-after for the display-name / generated-flag split.
       A character carries BOTH a voiceId ('wren') AND a voiceUuid ('ABC123'),
       so the storage key is qwen-ABC123 while the human display is qwen-wren.
       The segment snapshot uses the STORAGE key — the aggregator must emit the
       human name on ttsVoice.name AND still resolve generated:true by looking
       up the storage key in renderedQwenNames. */
    const bookDir = join(workspaceRoot, 'books', Q_AUTHOR, Q_SERIES, Q_TITLE);

    /* Add a uuid-bearing character to the Qwen book's cast. */
    const castPath = join(bookDir, '.audiobook', 'cast.json');
    const cast = JSON.parse(readFileSync(castPath, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    cast.characters.push({
      id: 'c-wren',
      name: 'Wren',
      voiceId: 'wren',
      voiceUuid: 'ABC123',
      ttsEngine: 'qwen',
      /* The override name is the STORAGE key (qwen-<uuid>), as written by
         srv-43's qwen-voice route after a design session. */
      overrideTtsVoices: { qwen: { name: 'qwen-ABC123' } },
      attributes: [],
      lines: 3,
      scenes: 1,
    });
    writeFileSync(castPath, JSON.stringify(cast));

    /* Add a rendered segment snapshot using the STORAGE key (qwen-ABC123). */
    const segPath = join(bookDir, 'audio', '02-two.segments.json');
    writeFileSync(
      segPath,
      JSON.stringify({
        bookId: 'qbook',
        chapterId: 2,
        chapterTitle: 'Two',
        synthesizedAt: new Date().toISOString(),
        segments: [],
        characterSnapshots: {
          'c-wren': { voiceEngine: 'qwen', resolvedVoiceName: 'qwen-ABC123' },
        },
      }),
    );

    const res = await request(app).get('/api/voices?engine=qwen');
    expect(res.status).toBe(200);
    const wren = res.body.voices.find((v: { id: string }) => v.id === 'wren');
    expect(wren).toBeDefined();
    /* Display name must be the HUMAN form (qwen-<voiceId>), not the storage key. */
    expect(wren.ttsVoice.name).toBe('qwen-wren');
    /* Generated flag must be true even though ttsVoice.name !== the snapshot key. */
    expect(wren.generated).toBe(true);

    /* Cleanup: remove the added character and the chapter-2 snapshot. */
    cast.characters.pop();
    writeFileSync(castPath, JSON.stringify(cast));
    const { rmSync: rmFile } = await import('node:fs');
    rmFile(segPath);
  });
});

describe('GET /api/voices — languageCode on designed Qwen voices', () => {
  /* A designed Qwen voice whose sidecar manifest carries `language: "Russian"`
     must surface `languageCode: "ru"` on the derived voice. A preset voice
     (no qwen override, no manifest) must omit `languageCode` entirely.
     Uses the v_oduvan character from the Qwen series above (already in the
     workspace) — no new books required. */

  let qwenVoicesPath: string;

  beforeAll(async () => {
    const [{ qwenVoiceSidecarPath: sidecarPath }, { dirname }] = await Promise.all([
      import('../workspace/paths.js'),
      import('node:path'),
    ]);
    /* Oduvan's storage key (no uuid) → qwen-v_oduvan. */
    qwenVoicesPath = sidecarPath('qwen-v_oduvan');
    mkdirSync(dirname(qwenVoicesPath), { recursive: true });
    /* Write a manifest with Russian as the baked language. */
    writeFileSync(qwenVoicesPath, JSON.stringify({ voiceId: 'qwen-v_oduvan', instruct: 'persona', language: 'Russian' }));
  });

  afterAll(() => {
    rmSync(qwenVoicesPath, { force: true });
  });

  it('surfaces languageCode ru on a Russian-designed Qwen voice', async () => {
    const res = await request(app).get('/api/voices?engine=qwen');
    expect(res.status).toBe(200);
    const oduvan = res.body.voices.find((v: { id: string }) => v.id === 'v_oduvan');
    expect(oduvan).toBeDefined();
    expect(oduvan.languageCode).toBe('ru');
  });

  it('omits languageCode on a preset (non-Qwen-designed) voice', async () => {
    const res = await request(app).get('/api/voices');
    const v_brann = res.body.voices.find((v: { id: string }) => v.id === 'v_brann');
    expect(v_brann).toBeDefined();
    expect(v_brann.languageCode).toBeUndefined();
  });
});

describe('GET /api/voices — cross-book identity collision on a shared, no-voiceId id', () => {
  /* Real-world bug: the analyzer assigns the SAME literal id ('narrator',
     'unknown-male', 'unknown-female') to every book's narrator / auto-folded
     background-bucket character, and — unlike a deliberately reused voice —
     these never get an explicit `voiceId` (only a per-book `voiceUuid`).
     aggregateVoices used to key its workspace-wide fold on `c.voiceId ?? c.id`,
     so two totally unrelated standalone books both landed in the SAME
     acc-map slot purely by id coincidence, and one book's `generated` /
     `languageCode` / `voiceUuid` bled into the other's.

     Two standalone books, unrelated authors, both with a 'narrator' Qwen
     character and NO voiceId:
       - Alpha (English): rendered chapter 1 — narrator IS generated.
       - Beta (Russian): designed but never rendered — narrator is NOT
         generated.
     Querying with each book as currentBookId must return THAT book's own
     narrator (own languageCode, own voiceUuid, own generated status,
     usedIn:1) — never the other book's. */
  let alphaBookId: string;
  let betaBookId: string;

  let alphaManifestPath: string;
  let betaManifestPath: string;

  beforeAll(async () => {
    const [{ makeBookId, qwenVoiceSidecarPath }, { dirname }] = await Promise.all([
      import('../workspace/paths.js'),
      import('node:path'),
    ]);
    alphaBookId = makeBookId(ALPHA_AUTHOR, 'Standalones', ALPHA_TITLE);
    betaBookId = makeBookId(BETA_AUTHOR, 'Standalones', BETA_TITLE);

    const alphaDir = writeBookOnDisk(
      workspaceRoot,
      ALPHA_AUTHOR,
      'Standalones',
      ALPHA_TITLE,
      alphaBookId,
      [
        {
          id: 'narrator',
          name: 'Narrator',
          voiceUuid: 'ALPHAUUID1',
          ttsEngine: 'qwen',
          overrideTtsVoices: { qwen: { name: ALPHA_QWEN_OVERRIDE_NAME } },
          attributes: [],
          lines: 100,
          scenes: 1,
        },
      ],
      true,
    );
    /* Give Alpha a chapter and a rendered segments snapshot so its narrator
       is genuinely `generated`. writeBookOnDisk seeds state.json with an
       empty chapters array — rewrite it with one chapter. */
    const alphaStatePath = join(alphaDir, '.audiobook', 'state.json');
    const alphaState = JSON.parse(readFileSync(alphaStatePath, 'utf8'));
    alphaState.chapters = [{ id: 1, slug: '01-one', title: 'One' }];
    writeFileSync(alphaStatePath, JSON.stringify(alphaState));
    mkdirSync(join(alphaDir, 'audio'), { recursive: true });
    writeFileSync(
      join(alphaDir, 'audio', '01-one.segments.json'),
      JSON.stringify({
        bookId: alphaBookId,
        chapterId: 1,
        chapterTitle: 'One',
        synthesizedAt: new Date().toISOString(),
        segments: [],
        characterSnapshots: {
          narrator: { voiceEngine: 'qwen', resolvedVoiceName: ALPHA_QWEN_OVERRIDE_NAME },
        },
      }),
    );
    alphaManifestPath = qwenVoiceSidecarPath(ALPHA_QWEN_OVERRIDE_NAME);
    mkdirSync(dirname(alphaManifestPath), { recursive: true });
    writeFileSync(alphaManifestPath, JSON.stringify({ language: 'English' }));

    writeBookOnDisk(
      workspaceRoot,
      BETA_AUTHOR,
      'Standalones',
      BETA_TITLE,
      betaBookId,
      [
        {
          id: 'narrator',
          name: 'Рассказчик',
          voiceUuid: 'BETAUUID1',
          ttsEngine: 'qwen',
          overrideTtsVoices: { qwen: { name: BETA_QWEN_OVERRIDE_NAME } },
          attributes: [],
          lines: 200,
          scenes: 1,
        },
      ],
      true,
    );
    betaManifestPath = qwenVoiceSidecarPath(BETA_QWEN_OVERRIDE_NAME);
    mkdirSync(dirname(betaManifestPath), { recursive: true });
    writeFileSync(betaManifestPath, JSON.stringify({ language: 'Russian' }));
  });

  afterAll(() => {
    rmSync(alphaManifestPath, { force: true });
    rmSync(betaManifestPath, { force: true });
  });

  it("Alpha's own render status/language never bleeds onto Beta", async () => {
    const res = await request(app).get(`/api/voices?engine=qwen&currentBookId=${betaBookId}`);
    expect(res.status).toBe(200);
    const narrator = res.body.voices.find(
      (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === betaBookId,
    );
    expect(narrator).toBeDefined();
    expect(narrator.voiceUuid).toBe('BETAUUID1');
    expect(narrator.languageCode).toBe('ru');
    expect(narrator.generated).toBeFalsy();
    expect(narrator.usedIn).toBe(1);
  });

  it("Beta's own (unrendered) status never suppresses Alpha's real generated flag", async () => {
    const res = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
    expect(res.status).toBe(200);
    const narrator = res.body.voices.find(
      (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
    );
    expect(narrator).toBeDefined();
    expect(narrator.voiceUuid).toBe('ALPHAUUID1');
    expect(narrator.languageCode).toBe('en');
    expect(narrator.generated).toBe(true);
    expect(narrator.usedIn).toBe(1);
  });

  it('emits distinct familyKey values for two unrelated books sharing a bare id', async () => {
    const res = await request(app).get(`/api/voices?engine=qwen&currentBookId=${betaBookId}`);
    const alpha = res.body.voices.find(
      (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
    );
    const beta = res.body.voices.find(
      (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === betaBookId,
    );
    expect(alpha).toBeDefined();
    expect(beta).toBeDefined();
    expect(alpha.familyKey).toBeTruthy();
    expect(beta.familyKey).toBeTruthy();
    expect(alpha.familyKey).not.toBe(beta.familyKey);
  });

  it("pinning Alpha's narrator (by familyKey) never pins Beta's unrelated same-id narrator", async () => {
    const before = await request(app).get(`/api/voices?engine=qwen&currentBookId=${betaBookId}`);
    const alpha = before.body.voices.find(
      (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
    );
    try {
      const pinRes = await request(app)
        .put(`/api/voices/${encodeURIComponent(alpha.familyKey)}/pin`)
        .send({ pinned: true });
      expect(pinRes.status).toBe(204);

      const after = await request(app).get(`/api/voices?engine=qwen&currentBookId=${betaBookId}`);
      const alphaAfter = after.body.voices.find(
        (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
      );
      const betaAfter = after.body.voices.find(
        (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === betaBookId,
      );
      expect(alphaAfter.pinned).toBe(true);
      expect(betaAfter.pinned).toBeFalsy();
    } finally {
      await request(app)
        .put(`/api/voices/${encodeURIComponent(alpha.familyKey)}/pin`)
        .send({ pinned: false });
    }
  });

  it("a legacy bare-id pin (set before the familyKey migration) still surfaces as pinned, not silently lost", async () => {
    /* voices.json's `pinned` array is workspace-global and never rewritten
       on upgrade. A pin set before this fix stored the bare id ('narrator')
       — the only scheme that existed then. Simulate that by writing it
       directly (bypassing the PUT route, which now only ever writes
       familyKey values), then confirm the read side's legacy fallback
       still honours it instead of the pin silently vanishing. */
    const [{ voicesMetaPath }, { writeJsonAtomic }] = await Promise.all([
      import('../workspace/paths.js'),
      import('../workspace/state-io.js'),
    ]);
    try {
      await writeJsonAtomic(voicesMetaPath(), {
        pinned: ['narrator'],
        updatedAt: new Date().toISOString(),
      });
      const res = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
      const alpha = res.body.voices.find(
        (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
      );
      expect(alpha.pinned).toBe(true);
    } finally {
      await writeJsonAtomic(voicesMetaPath(), { pinned: [], updatedAt: new Date().toISOString() });
    }
  });

  it("a legacy bare-id pin is cleared by an unpin sent with the familyKey (#5269)", async () => {
    /* GET reads `pinned.has(familyKey) || pinned.has(bareId)`; the client
       unpins with the familyKey only, so the route must also drop the
       legacy bare-id entry or the voice re-pins itself on the next read. */
    const [{ voicesMetaPath }, { writeJsonAtomic }] = await Promise.all([
      import('../workspace/paths.js'),
      import('../workspace/state-io.js'),
    ]);
    try {
      await writeJsonAtomic(voicesMetaPath(), {
        pinned: ['narrator'],
        updatedAt: new Date().toISOString(),
      });
      const before = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
      const alpha = before.body.voices.find(
        (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
      );
      expect(alpha.pinned).toBe(true);
      const res = await request(app)
        .put(`/api/voices/${encodeURIComponent(alpha.familyKey)}/pin`)
        .send({ pinned: false });
      expect(res.status).toBe(204);
      const after = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
      const alphaAfter = after.body.voices.find(
        (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
      );
      expect(alphaAfter.pinned).toBeFalsy();
    } finally {
      await writeJsonAtomic(voicesMetaPath(), { pinned: [], updatedAt: new Date().toISOString() });
    }
  });

  it("an unpin of a voiceId-less voice leaves a bare id that another voice owns as its live familyKey (#5269)", async () => {
    /* A voiceId-bearing voice's familyKey IS its bare voiceId (cast-link-prior
       and series-reuse-link mint voiceId 'narrator' from a character id), so
       the bare `narrator` pin may be that voice's own current-scheme pin, not
       a legacy entry. Unpinning Alpha must not delete it. */
    const [{ voicesMetaPath, makeBookId }, { writeJsonAtomic }] = await Promise.all([
      import('../workspace/paths.js'),
      import('../workspace/state-io.js'),
    ]);
    const gammaId = makeBookId('Gamma Author', 'Standalones', 'Gamma Book');
    writeBookOnDisk(
      workspaceRoot,
      'Gamma Author',
      'Standalones',
      'Gamma Book',
      gammaId,
      [{ id: 'narrator', voiceId: 'narrator', name: 'Narrator', attributes: [], lines: 1, scenes: 1 }],
      true,
    );
    const find = (voices: Array<{ familyKey: string }>, key: string) =>
      voices.find((v) => v.familyKey === key) as { pinned?: boolean } | undefined;
    try {
      const seed = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
      const alpha = seed.body.voices.find(
        (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
      );
      expect(find(seed.body.voices, 'narrator')).toBeDefined();
      await writeJsonAtomic(voicesMetaPath(), {
        pinned: ['narrator'],
        updatedAt: new Date().toISOString(),
      });
      const res = await request(app)
        .put(`/api/voices/${encodeURIComponent(alpha.familyKey)}/pin`)
        .send({ pinned: false });
      expect(res.status).toBe(204);
      const after = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
      expect(find(after.body.voices, 'narrator')?.pinned).toBe(true);
    } finally {
      rmSync(join(workspaceRoot, 'books', 'Gamma Author'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await writeJsonAtomic(voicesMetaPath(), { pinned: [], updatedAt: new Date().toISOString() });
    }
  });

  describe.each([
    [
      'its book is not cast-confirmed',
      (bookDir: string) => {
        const p = join(bookDir, '.audiobook', 'state.json');
        const st = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
        st.castConfirmed = false;
        writeFileSync(p, JSON.stringify(st));
      },
      (bookDir: string) => {
        const p = join(bookDir, '.audiobook', 'state.json');
        const st = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
        st.castConfirmed = true;
        writeFileSync(p, JSON.stringify(st));
      },
    ],
    [
      'its cast.json is unreadable',
      (bookDir: string) => writeFileSync(join(bookDir, '.audiobook', 'cast.json'), '{"characters": ['),
      (bookDir: string) =>
        writeFileSync(
          join(bookDir, '.audiobook', 'cast.json'),
          JSON.stringify({
            characters: [
              { id: 'narrator', voiceId: 'narrator', name: 'Narrator', attributes: [], lines: 1, scenes: 1 },
            ],
          }),
        ),
    ],
  ])(
    'an unpin never deletes a bare id another voice owns, even when %s (#5269)',
    (_label, degrade, restore) => {
      it('keeps the owner pin so it is still pinned once the book is readable again', async () => {
        const [{ voicesMetaPath, makeBookId }, { writeJsonAtomic }] = await Promise.all([
          import('../workspace/paths.js'),
          import('../workspace/state-io.js'),
        ]);
        const gammaId = makeBookId('Gamma Author', 'Standalones', 'Gamma Book');
        const gammaDir = writeBookOnDisk(
          workspaceRoot,
          'Gamma Author',
          'Standalones',
          'Gamma Book',
          gammaId,
          [{ id: 'narrator', voiceId: 'narrator', name: 'Narrator', attributes: [], lines: 1, scenes: 1 }],
          true,
        );
        const find = (voices: Array<{ familyKey: string }>, key: string) =>
          voices.find((v) => v.familyKey === key) as { pinned?: boolean } | undefined;
        try {
          const seed = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
          const alpha = seed.body.voices.find(
            (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
          );
          await request(app).put('/api/voices/narrator/pin').send({ pinned: true }).expect(204);
          degrade(gammaDir);
          const res = await request(app)
            .put(`/api/voices/${encodeURIComponent(alpha.familyKey)}/pin`)
            .send({ pinned: false });
          expect(res.status).toBe(204);
          restore(gammaDir);
          const after = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
          expect(find(after.body.voices, 'narrator')?.pinned).toBe(true);
        } finally {
          rmSync(join(workspaceRoot, 'books', 'Gamma Author'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          await writeJsonAtomic(voicesMetaPath(), { pinned: [], updatedAt: new Date().toISOString() });
        }
      });
    },
  );

  it.each([0, 10])(
    'an unpin and a pin on another voice %i ms apart both land on disk (#5269)',
    async (delayMs) => {
      /* The pin route's voices.json load -> write is a read-modify-write: a
         pin on another voice that writes between an unpin's load and its write
         was overwritten by the unpin's stale set. The FIRST voices.json read is
         parked after it has read real bytes, so whichever request reads first
         holds a stale snapshot while the other writes. Unserialised that loses
         the other request's write in either order (the pin when the unpin
         parks; the unpin when the pin parks); serialised, both land. */
      const [{ voicesMetaPath }, stateIo] = await Promise.all([
        import('../workspace/paths.js'),
        import('../workspace/state-io.js'),
      ]);
      const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
        '../workspace/state-io.js',
      );
      const seed = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
      const keyFor = (bookId: string) =>
        seed.body.voices.find((v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === bookId)
          .familyKey as string;
      const alphaKey = keyFor(alphaBookId);
      const betaKey = keyFor(betaBookId);
      const metaPath = voicesMetaPath();
      try {
        await request(app).put(`/api/voices/${encodeURIComponent(alphaKey)}/pin`).send({ pinned: true }).expect(204);
        let parked = false;
        const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
          const value = await actual.readJson(path);
          if (!parked && path === metaPath) {
            parked = true;
            await new Promise((r) => setTimeout(r, 80));
          }
          return value;
        });
        try {
          const unpin = request(app)
            .put(`/api/voices/${encodeURIComponent(alphaKey)}/pin`)
            .send({ pinned: false })
            .then((r) => r);
          await new Promise((r) => setTimeout(r, delayMs));
          const pin = request(app)
            .put(`/api/voices/${encodeURIComponent(betaKey)}/pin`)
            .send({ pinned: true })
            .then((r) => r);
          const [a, b] = await Promise.all([unpin, pin]);
          expect([a.status, b.status]).toEqual([204, 204]);
        } finally {
          spy.mockImplementation(actual.readJson);
        }
        const onDisk = JSON.parse(readFileSync(metaPath, 'utf8')) as { pinned: string[] };
        expect(onDisk.pinned).toEqual([betaKey]);
      } finally {
        await actual.writeJsonAtomic(metaPath, { pinned: [], updatedAt: new Date().toISOString() });
      }
    },
  );

  describe.each([
    [
      'a folder it cannot list (EPERM)',
      async () => failListingOf(join(workspaceRoot, 'books', 'Gamma Author'), 'EPERM'),
    ],
    [
      'a book folder that vanishes between the listing and its cast read',
      async (gammaDir: string, actual: typeof import('../workspace/state-io.js')) => {
        const stateIo = await import('../workspace/state-io.js');
        let fired = false;
        const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
          if (path.startsWith(gammaDir)) {
            fired = true;
            rmSync(join(workspaceRoot, 'books', 'Gamma Author'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          }
          return actual.readJson(path);
        });
        return {
          undo: async () => {
            spy.mockImplementation(actual.readJson);
          },
          fired: () => fired,
        };
      },
    ],
  ])(
    'an unpin keeps a bare id it could not prove unowned when the scan meets %s (#5269)',
    (_label, arrange) => {
      it('leaves the bare pin on disk', async () => {
        const [{ voicesMetaPath, makeBookId }, actual] = await Promise.all([
          import('../workspace/paths.js'),
          vi.importActual<typeof import('../workspace/state-io.js')>('../workspace/state-io.js'),
        ]);
        const gammaId = makeBookId('Gamma Author', 'Standalones', 'Gamma Book');
        const gammaDir = writeBookOnDisk(
          workspaceRoot,
          'Gamma Author',
          'Standalones',
          'Gamma Book',
          gammaId,
          [{ id: 'narrator', voiceId: 'narrator', name: 'Narrator', attributes: [], lines: 1, scenes: 1 }],
          true,
        );
        const seed = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
        const alphaKey = seed.body.voices.find(
          (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
        ).familyKey as string;
        const metaPath = voicesMetaPath();
        const { undo, fired } = await arrange(gammaDir, actual);
        try {
          await actual.writeJsonAtomic(metaPath, {
            pinned: [alphaKey, 'narrator'],
            updatedAt: new Date().toISOString(),
          });
          await request(app)
            .put(`/api/voices/${encodeURIComponent(alphaKey)}/pin`)
            .send({ pinned: false })
            .expect(204);
          /* Positive control: the injected fault was actually reached. */
          expect(fired()).toBe(true);
          const onDisk = JSON.parse(readFileSync(metaPath, 'utf8')) as { pinned: string[] };
          expect(onDisk.pinned).toEqual(['narrator']);
        } finally {
          await undo();
          rmSync(join(workspaceRoot, 'books', 'Gamma Author'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          await actual.writeJsonAtomic(metaPath, { pinned: [], updatedAt: new Date().toISOString() });
        }
      });
    },
  );

  it('an unpin keeps a bare id when a sole-book author folder is pruned after the root listing (#5269)', async () => {
    /* The scan lists the library root, then reads Alpha's cast.json (parked
       here to prune Gamma's author folder, which holds its only book, the way
       moveBookFolder's rmdir does). Listing the pruned author folder is then
       ENOENT BELOW the library root: that is a blind spot, not an empty
       library, so the bare id must stay. */
    const [{ voicesMetaPath, makeBookId }, actual] = await Promise.all([
      import('../workspace/paths.js'),
      vi.importActual<typeof import('../workspace/state-io.js')>('../workspace/state-io.js'),
    ]);
    const stateIo = await import('../workspace/state-io.js');
    const gammaId = makeBookId('Gamma Author', 'Standalones', 'Gamma Book');
    writeBookOnDisk(
      workspaceRoot,
      'Gamma Author',
      'Standalones',
      'Gamma Book',
      gammaId,
      [{ id: 'narrator', voiceId: 'narrator', name: 'Narrator', attributes: [], lines: 1, scenes: 1 }],
      true,
    );
    const seed = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
    const alphaKey = seed.body.voices.find(
      (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
    ).familyKey as string;
    const metaPath = voicesMetaPath();
    let pruned = false;
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (!pruned && path.endsWith('cast.json')) {
        pruned = true;
        rmSync(join(workspaceRoot, 'books', 'Gamma Author'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
      return actual.readJson(path);
    });
    try {
      await actual.writeJsonAtomic(metaPath, {
        pinned: [alphaKey, 'narrator'],
        updatedAt: new Date().toISOString(),
      });
      await request(app)
        .put(`/api/voices/${encodeURIComponent(alphaKey)}/pin`)
        .send({ pinned: false })
        .expect(204);
      expect(pruned).toBe(true);
      const onDisk = JSON.parse(readFileSync(metaPath, 'utf8')) as { pinned: string[] };
      expect(onDisk.pinned).toEqual(['narrator']);
    } finally {
      spy.mockImplementation(actual.readJson);
      rmSync(join(workspaceRoot, 'books', 'Gamma Author'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await actual.writeJsonAtomic(metaPath, { pinned: [], updatedAt: new Date().toISOString() });
    }
  });

  /* #5425 -- the scan lists each directory level once, so a book moved by the
     REAL mover (moveBookFolder) from a folder the walk has not listed yet into
     one it already passed, or never listed, is invisible to it. Gamma Other
     stays behind in Gamma Author/Standalones so the source folder is not pruned
     (the pruned case is the test above). Each fault is parked on a gate the
     test resolves: no wall-clock ordering. */
  /* The fault fires on the first cast read under Alpha Author, not on whichever
     book the walk reaches first: readdirSync order is not promised (ext4 hashes
     it), and a Gamma-first walk would otherwise have the move empty Gamma's own
     folder under it and pass via the older "vanished mid-scan" branch with no
     fix at all. Alpha-first is the order the fault needs; a walk that reads
     Gamma first never fires, so the `moved === 1` control fails loudly. */
  const isAlphaCastRead = (path: string) =>
    path.endsWith('cast.json') && path.startsWith(join(workspaceRoot, 'books', ALPHA_AUTHOR));

  async function seedGammaMoveFixture() {
    const [{ voicesMetaPath, makeBookId }, actual, stateIo, lock] = await Promise.all([
      import('../workspace/paths.js'),
      vi.importActual<typeof import('../workspace/state-io.js')>('../workspace/state-io.js'),
      import('../workspace/state-io.js'),
      import('../workspace/book-op-lock.js'),
    ]);
    const gammaId = makeBookId('Gamma Author', 'Standalones', 'Gamma Book');
    writeBookOnDisk(
      workspaceRoot,
      'Gamma Author',
      'Standalones',
      'Gamma Book',
      gammaId,
      [{ id: 'narrator', voiceId: 'narrator', name: 'Narrator', attributes: [], lines: 1, scenes: 1 }],
      true,
    );
    writeBookOnDisk(
      workspaceRoot,
      'Gamma Author',
      'Standalones',
      'Gamma Other',
      makeBookId('Gamma Author', 'Standalones', 'Gamma Other'),
      [{ id: 'bystander', name: 'Bystander', attributes: [], lines: 1, scenes: 1 }],
      true,
    );
    const seed = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
    const alphaKey = seed.body.voices.find(
      (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
    ).familyKey as string;
    const moveGamma = (author: string) =>
      lock.withBookOp(gammaId, (b) =>
        lock.moveBookFolder(b, join(workspaceRoot, 'books', author, 'Standalones', 'Gamma Book'), (fresh) => ({
          ...fresh,
          author,
        })),
      );
    const cleanup = async () => {
      vi.mocked(stateIo.readJson).mockImplementation(actual.readJson);
      for (const author of ['Gamma Author', 'Aaron Author']) {
        rmSync(join(workspaceRoot, 'books', author), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
      rmSync(join(workspaceRoot, 'books', ALPHA_AUTHOR, 'Standalones', 'Gamma Book'), {
        recursive: true,
        force: true, maxRetries: 5, retryDelay: 100 });
      await actual.writeJsonAtomic(voicesMetaPath(), { pinned: [], updatedAt: new Date().toISOString() });
    };
    return { actual, stateIo, lock, gammaId, alphaKey, metaPath: voicesMetaPath(), moveGamma, cleanup };
  }

  it.each([
    ['a new author folder the walk never listed', 'Aaron Author'],
    ['an author folder the walk has already listed', ALPHA_AUTHOR],
  ])('an unpin keeps a bare id when its owner book moves mid-scan into %s (#5425)', async (_label, toAuthor) => {
    const fx = await seedGammaMoveFixture();
    let moved = 0;
    vi.mocked(fx.stateIo.readJson).mockImplementation(async (path: string) => {
      if (moved === 0 && isAlphaCastRead(path)) {
        moved++;
        await fx.moveGamma(toAuthor);
      }
      return fx.actual.readJson(path);
    });
    try {
      await fx.actual.writeJsonAtomic(fx.metaPath, {
        pinned: [fx.alphaKey, 'narrator'],
        updatedAt: new Date().toISOString(),
      });
      await request(app)
        .put(`/api/voices/${encodeURIComponent(fx.alphaKey)}/pin`)
        .send({ pinned: false })
        .expect(204);
      /* Positive control: the move really happened, through the real mover. */
      expect(moved).toBe(1);
      expect(
        readCastFromDisk(workspaceRoot, toAuthor, 'Standalones', 'Gamma Book').characters[0].voiceId,
      ).toBe('narrator');
      const onDisk = JSON.parse(readFileSync(fx.metaPath, 'utf8')) as { pinned: string[] };
      expect(onDisk.pinned).toEqual(['narrator']);
      const after = await request(app).get(`/api/voices?engine=qwen&currentBookId=${fx.gammaId}`);
      expect(
        (after.body.voices as Array<{ familyKey: string; pinned?: boolean }>).find((v) => v.familyKey === 'narrator')
          ?.pinned,
      ).toBe(true);
    } finally {
      await fx.cleanup();
    }
  });

  it('an unpin keeps a bare id when a book move is already in flight as the scan starts (#5425)', async () => {
    const fx = await seedGammaMoveFixture();
    const { withBookLock } = await import('../workspace/book-lock.js');
    /* Park the move inside the mover: holding Gamma's `book` lock stops it
       after it has counted itself in flight but before any fs change. */
    let releaseMove!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseMove = resolve;
    });
    const parked = withBookLock(fx.gammaId, () => gate);
    const move = fx.moveGamma('Aaron Author');
    let unparkedFromScan = 0;
    /* Without the in-flight check the scan walks on: its first cast read lets
       the parked move finish into a folder the walk never listed. */
    vi.mocked(fx.stateIo.readJson).mockImplementation(async (path: string) => {
      if (unparkedFromScan === 0 && isAlphaCastRead(path)) {
        unparkedFromScan++;
        releaseMove();
        await move;
      }
      return fx.actual.readJson(path);
    });
    try {
      await vi.waitFor(() => expect(fx.lock.bookMoveState().inFlight).toBe(1));
      await fx.actual.writeJsonAtomic(fx.metaPath, {
        pinned: [fx.alphaKey, 'narrator'],
        updatedAt: new Date().toISOString(),
      });
      await request(app)
        .put(`/api/voices/${encodeURIComponent(fx.alphaKey)}/pin`)
        .send({ pinned: false })
        .expect(204);
      releaseMove();
      await move;
      await parked;
      /* Positive control: the move was in flight and then really landed. */
      expect(fx.lock.bookMoveState().inFlight).toBe(0);
      expect(
        readCastFromDisk(workspaceRoot, 'Aaron Author', 'Standalones', 'Gamma Book').characters[0].voiceId,
      ).toBe('narrator');
      const onDisk = JSON.parse(readFileSync(fx.metaPath, 'utf8')) as { pinned: string[] };
      expect(onDisk.pinned).toEqual(['narrator']);
    } finally {
      releaseMove();
      await move.catch(() => undefined);
      await fx.cleanup();
    }
  });

  it('a book move that finished before the unpin does not blind its scan: an unowned bare id is still dropped (#5425)', async () => {
    const fx = await seedGammaMoveFixture();
    try {
      const epochBefore = fx.lock.bookMoveState().epoch;
      await fx.moveGamma('Aaron Author');
      /* Positive control: a real move happened and has fully finished. */
      expect(fx.lock.bookMoveState()).toEqual({ epoch: epochBefore + 1, inFlight: 0 });
      const orphanKey = `${alphaBookId}::legacy-orphan`;
      await fx.actual.writeJsonAtomic(fx.metaPath, {
        pinned: [orphanKey, 'legacy-orphan'],
        updatedAt: new Date().toISOString(),
      });
      await request(app)
        .put(`/api/voices/${encodeURIComponent(orphanKey)}/pin`)
        .send({ pinned: false })
        .expect(204);
      const onDisk = JSON.parse(readFileSync(fx.metaPath, 'utf8')) as { pinned: string[] };
      expect(onDisk.pinned).toEqual([]);
    } finally {
      await fx.cleanup();
    }
  });

  it('an ordinary unpin, whose bare id is not in voices.json, never runs the ownership scan (#5269)', async () => {
    /* The scan holds the voices.json lock while it walks the library, so it
       must only run when the bare id is actually pinned. */
    const [{ voicesMetaPath }, stateIo] = await Promise.all([
      import('../workspace/paths.js'),
      import('../workspace/state-io.js'),
    ]);
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    const seed = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
    const alphaKey = seed.body.voices.find(
      (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
    ).familyKey as string;
    const metaPath = voicesMetaPath();
    const castReads: string[] = [];
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (path.endsWith('cast.json')) castReads.push(path);
      return actual.readJson(path);
    });
    try {
      await actual.writeJsonAtomic(metaPath, { pinned: [alphaKey], updatedAt: new Date().toISOString() });
      await request(app)
        .put(`/api/voices/${encodeURIComponent(alphaKey)}/pin`)
        .send({ pinned: false })
        .expect(204);
      expect(castReads).toEqual([]);
      const onDisk = JSON.parse(readFileSync(metaPath, 'utf8')) as { pinned: string[] };
      expect(onDisk.pinned).toEqual([]);
    } finally {
      spy.mockImplementation(actual.readJson);
      await actual.writeJsonAtomic(metaPath, { pinned: [], updatedAt: new Date().toISOString() });
    }
  });

  it('an unpin followed at once by a re-pin of the same row ends pinned on disk, even with a slow ownership scan (#5269)', async () => {
    /* The unpin of a row whose legacy bare id is in voices.json runs the
       whole-library ownership scan. The scan's first cast.json read is parked
       on a gate; the re-pin is sent while it is parked. The route must claim
       its lock on arrival, so the re-pin queues BEHIND the unpin and the last
       click wins. (Claiming the lock only after the scan lets the re-pin
       write first and the unpin overwrite it: voices.json ends empty.) */
    const [{ voicesMetaPath }, stateIo] = await Promise.all([
      import('../workspace/paths.js'),
      import('../workspace/state-io.js'),
    ]);
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    const seed = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
    const alphaKey = seed.body.voices.find(
      (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
    ).familyKey as string;
    const metaPath = voicesMetaPath();
    try {
      await actual.writeJsonAtomic(metaPath, {
        pinned: [alphaKey, 'narrator'],
        updatedAt: new Date().toISOString(),
      });
      let openGate!: () => void;
      const gate = new Promise<void>((r) => (openGate = r));
      let scanStarted!: () => void;
      const started = new Promise<void>((r) => (scanStarted = r));
      let parked = false;
      const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
        if (!parked && path.endsWith('cast.json')) {
          parked = true;
          scanStarted();
          await gate;
        }
        return actual.readJson(path);
      });
      try {
        const unpin = request(app)
          .put(`/api/voices/${encodeURIComponent(alphaKey)}/pin`)
          .send({ pinned: false })
          .then((r) => r);
        await started;
        const pin = request(app)
          .put(`/api/voices/${encodeURIComponent(alphaKey)}/pin`)
          .send({ pinned: true })
          .then((r) => r);
        /* Give the re-pin its chance to run ahead: unserialised it completes
           while the scan is parked; serialised it is still queued, so the
           race resolves on the timer and the gate opens either way. */
        await Promise.race([pin, new Promise((r) => setTimeout(r, 100))]);
        openGate();
        const [a, b] = await Promise.all([unpin, pin]);
        expect([a.status, b.status]).toEqual([204, 204]);
      } finally {
        spy.mockImplementation(actual.readJson);
      }
      const onDisk = JSON.parse(readFileSync(metaPath, 'utf8')) as { pinned: string[] };
      expect(onDisk.pinned).toEqual([alphaKey]);
    } finally {
      await actual.writeJsonAtomic(metaPath, { pinned: [], updatedAt: new Date().toISOString() });
    }
  });

  it("bug #1411: Alpha's cached sample audition never marks Beta's un-sampled narrator as Sampled", async () => {
    /* Both narrators are voiceId-less, so the sample-cache scope falls back
       to `char-<id>` — bare, unscoped by book (unlike familyKey above, which
       IS book-scoped since #1410). A stray `char-narrator-*.mp3` dropped by
       Alpha's real audition matches Beta's `hasCachedQwenSample` prefix
       check too, purely because the workspace-global sample cache has no
       book boundary. */
    const sampleCacheDir = join(workspaceRoot, 'sample-cache-cross-book-1411');
    mkdirSync(sampleCacheDir, { recursive: true });
    process.env.VOICE_SAMPLE_AUDIO_DIR = sampleCacheDir;
    try {
      writeFileSync(join(sampleCacheDir, 'char-narrator-qwen3-tts-0.6b-deadbeef.mp3'), 'fake-mp3');
      const res = await request(app).get(`/api/voices?engine=qwen&currentBookId=${betaBookId}`);
      const beta = res.body.voices.find(
        (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === betaBookId,
      );
      expect(beta).toBeDefined();
      expect(beta.sampled).toBeFalsy();
    } finally {
      rmSync(sampleCacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      delete process.env.VOICE_SAMPLE_AUDIO_DIR;
    }
  });

  it('bug #1411: Alpha IS sampled from its own book-scoped cache file', async () => {
    const sampleCacheDir = join(workspaceRoot, 'sample-cache-cross-book-1411-own');
    mkdirSync(sampleCacheDir, { recursive: true });
    process.env.VOICE_SAMPLE_AUDIO_DIR = sampleCacheDir;
    try {
      writeFileSync(
        join(sampleCacheDir, `char-${alphaBookId}__narrator-qwen3-tts-0.6b-deadbeef.mp3`),
        'fake-mp3',
      );
      const res = await request(app).get(`/api/voices?engine=qwen&currentBookId=${alphaBookId}`);
      const alpha = res.body.voices.find(
        (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === alphaBookId,
      );
      const betaRes = await request(app).get(
        `/api/voices?engine=qwen&currentBookId=${betaBookId}`,
      );
      const beta = betaRes.body.voices.find(
        (v: { id: string; bookId: string }) => v.id === 'narrator' && v.bookId === betaBookId,
      );
      expect(alpha.sampled).toBe(true);
      expect(beta.sampled).toBeFalsy();
    } finally {
      rmSync(sampleCacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      delete process.env.VOICE_SAMPLE_AUDIO_DIR;
    }
  });
});

describe('GET /api/voices?currentBookId — inCurrentSeries scoping', () => {
  /* A self-contained author with: a two-book series (Trilogy), a same-author
     spinoff in a DIFFERENT series, and a standalone. Distinct voiceIds per
     book so each voice's source/inCurrentSeries can be asserted cleanly,
     independent of the v_brann aggregation above. The "Series" tab in the
     cast view filters on `inCurrentSeries`, so a standalone's tab must come
     up empty and a series book's tab must show only its own series' siblings
     — not every other book in the workspace. */
  const C_AUTHOR = 'Coast Author';
  const C_SERIES = 'Trilogy';
  const C_SPINOFF_SERIES = 'Spinoff Series';
  let bookAId: string;
  let bookBId: string;
  let spinoffId: string;
  let standaloneId: string;

  beforeAll(async () => {
    const paths = await import('../workspace/paths.js');
    bookAId = paths.makeBookId(C_AUTHOR, C_SERIES, 'Book A');
    bookBId = paths.makeBookId(C_AUTHOR, C_SERIES, 'Book B');
    spinoffId = paths.makeBookId(C_AUTHOR, C_SPINOFF_SERIES, 'Spinoff');
    standaloneId = paths.makeBookId(C_AUTHOR, 'Standalones', 'Lone Tale');
    const mkChar = (id: string, name: string, voiceId: string) => ({
      id,
      name,
      role: 'role',
      color: 'magenta',
      voiceId,
      gender: 'female',
      ageRange: 'adult',
      attributes: ['Female'],
      lines: 10,
      scenes: 1,
    });
    writeBookOnDisk(workspaceRoot, C_AUTHOR, C_SERIES, 'Book A', bookAId, [
      mkChar('char-alpha', 'Alpha', 'v_alpha'),
    ]);
    writeBookOnDisk(workspaceRoot, C_AUTHOR, C_SERIES, 'Book B', bookBId, [
      mkChar('char-beta', 'Beta', 'v_beta'),
    ]);
    writeBookOnDisk(workspaceRoot, C_AUTHOR, C_SPINOFF_SERIES, 'Spinoff', spinoffId, [
      mkChar('char-gamma', 'Gamma', 'v_gamma'),
    ]);
    writeBookOnDisk(
      workspaceRoot,
      C_AUTHOR,
      'Standalones',
      'Lone Tale',
      standaloneId,
      [mkChar('char-lone', 'Lone', 'v_lone')],
      true /* isStandalone */,
    );
  });

  const find = (voices: Array<{ id: string }>, id: string) =>
    voices.find((v) => v.id === id) as
      | { id: string; source: string; inCurrentSeries?: boolean }
      | undefined;

  it('flags a sibling-series voice inCurrentSeries when a series book is open', async () => {
    const res = await request(app).get(`/api/voices?currentBookId=${bookAId}`);
    expect(res.status).toBe(200);
    const beta = find(res.body.voices, 'v_beta');
    expect(beta).toBeDefined();
    /* Beta lives only in the sibling Book B — not the open book — so it's a
       library voice, but it IS in the open book's series. */
    expect(beta!.source).toBe('library');
    expect(beta!.inCurrentSeries).toBe(true);
    /* The open book's own voice is 'current'. */
    expect(find(res.body.voices, 'v_alpha')!.source).toBe('current');
  });

  it('does NOT flag a same-author different-series voice as inCurrentSeries', async () => {
    const res = await request(app).get(`/api/voices?currentBookId=${bookAId}`);
    const gamma = find(res.body.voices, 'v_gamma');
    expect(gamma!.source).toBe('library');
    /* Same author, different series → must stay out of the Series tab. */
    expect(gamma!.inCurrentSeries).toBeFalsy();
  });

  it('flags no voice inCurrentSeries when the open book is a standalone', async () => {
    const res = await request(app).get(`/api/voices?currentBookId=${standaloneId}`);
    expect(res.status).toBe(200);
    /* Sibling-series voices exist in the workspace, but the open standalone
       has no series, so the cast view's Series tab must come up empty. */
    expect(find(res.body.voices, 'v_beta')!.inCurrentSeries).toBeFalsy();
    expect(find(res.body.voices, 'v_alpha')!.inCurrentSeries).toBeFalsy();
    /* The standalone's own voice is still 'current'. */
    expect(find(res.body.voices, 'v_lone')!.source).toBe('current');
  });

  it('flags no voice inCurrentSeries when no book is open', async () => {
    const res = await request(app).get('/api/voices');
    expect(find(res.body.voices, 'v_beta')!.inCurrentSeries).toBeFalsy();
  });
});

describe('GET /api/voices — isNarratorId recognises both narrator id shapes (#1895)', () => {
  /* A standalone book whose narrator carries the promoted-cast-row id
     'char-narrator' rather than the bare 'narrator'. Name deliberately does
     NOT literal-match "Narrator" — isolates the id-based branch of
     isNarratorId (drives the `reusable` flag) from its by-name fallback. */
  let narratorBookId: string;

  beforeAll(async () => {
    const paths = await import('../workspace/paths.js');
    narratorBookId = paths.makeBookId('Narrator Author', 'Standalones', 'Narrator Book');
    writeBookOnDisk(
      workspaceRoot,
      'Narrator Author',
      'Standalones',
      'Narrator Book',
      narratorBookId,
      [{ id: 'char-narrator', name: 'The Storyteller', role: 'narrator', color: 'narrator' }],
      true /* isStandalone */,
    );
  });

  it('marks a char-narrator voice reusable, same as a bare-narrator one', async () => {
    const res = await request(app).get('/api/voices');
    expect(res.status).toBe(200);
    const voice = res.body.voices.find(
      (v: { id: string; bookId: string }) => v.id === 'char-narrator' && v.bookId === narratorBookId,
    );
    expect(voice).toBeDefined();
    expect(voice.reusable).toBe(true);
  });
});

describe('PUT /api/voices/:voiceId/override', () => {
  it('writes the override into overrideTtsVoices[engine] across every cast.json sharing the voiceId', async () => {
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'coqui', name: 'Asya Anara' } });
    expect(res.status).toBe(204);

    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const two = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_TWO);
    expect(one.characters[0].overrideTtsVoices).toEqual({ coqui: { name: 'Asya Anara' } });
    expect(two.characters[0].overrideTtsVoices).toEqual({ coqui: { name: 'Asya Anara' } });
    /* Legacy singular field must be removed on write so the cast.json
       has a single source of truth. */
    expect(one.characters[0].overrideTtsVoice).toBeUndefined();
    expect(two.characters[0].overrideTtsVoice).toBeUndefined();
  });

  it('pins ttsEngine to the override engine across the series (plan 108 — fixes wrong model in other books)', async () => {
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'qwen', name: 'qwen-v_brann' } });
    expect(res.status).toBe(204);

    /* Setting a Qwen voice override switches the character TO Qwen everywhere
       the voiceId appears — otherwise the voice slot propagates but the active
       engine stays wrong in books the approve's redux mirror never touched. */
    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const two = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_TWO);
    expect(one.characters[0].ttsEngine).toBe('qwen');
    expect(two.characters[0].ttsEngine).toBe('qwen');

    /* Cleanup — this describe accumulates state across tests; drop the slot we
       added so the following slot-merge test starts from a known shape. */
    await request(app).put('/api/voices/v_brann/override').send({ override: null });
  });

  it('preserves other engine slots when updating one engine', async () => {
    /* The per-engine map's whole point: setting the Coqui slot must not
       wipe a previously-set Kokoro slot. */
    await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'kokoro', name: 'am_onyx' } });
    await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'coqui', name: 'Asya Anara' } });

    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    expect(one.characters[0].overrideTtsVoices).toEqual({
      coqui: { name: 'Asya Anara' },
      kokoro: { name: 'am_onyx' },
    });

    /* Cleanup. */
    await request(app).put('/api/voices/v_brann/override').send({ override: null });
  });

  it('migrates legacy overrideTtsVoice on the first write that touches the cast', async () => {
    /* User flow: cast.json was written by an older client (legacy field),
       user opens the profile drawer and pins a Coqui voice → the write
       path normalises the legacy field into the map and removes it. */
    const castPath = join(
      workspaceRoot,
      'books',
      AUTHOR,
      SERIES,
      BOOK_ONE,
      '.audiobook',
      'cast.json',
    );
    const cast = JSON.parse(readFileSync(castPath, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    cast.characters[0].overrideTtsVoice = { engine: 'kokoro', name: 'am_michael' };
    delete cast.characters[0].overrideTtsVoices;
    writeFileSync(castPath, JSON.stringify(cast));

    await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'coqui', name: 'Asya Anara' } });

    const after = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    /* Both engines now in the map, legacy field gone. */
    expect(after.characters[0].overrideTtsVoices).toEqual({
      coqui: { name: 'Asya Anara' },
      kokoro: { name: 'am_michael' },
    });
    expect(after.characters[0].overrideTtsVoice).toBeUndefined();

    /* Cleanup. */
    await request(app).put('/api/voices/v_brann/override').send({ override: null });
  });

  it('clears every engine slot when override is null', async () => {
    await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'coqui', name: 'Asya Anara' } });
    await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'kokoro', name: 'am_onyx' } });
    const clear = await request(app).put('/api/voices/v_brann/override').send({ override: null });
    expect(clear.status).toBe(204);

    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const two = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_TWO);
    expect(one.characters[0].overrideTtsVoices).toBeUndefined();
    expect(two.characters[0].overrideTtsVoices).toBeUndefined();
    expect(one.characters[0].overrideTtsVoice).toBeUndefined();
    expect(two.characters[0].overrideTtsVoice).toBeUndefined();
  });

  it('preserves voiceUuid on both linked characters after an override-save (srv-43 regression guard)', async () => {
    /* The spread inside applyOverrideToCastFiles ({ ...normalised }) must carry
       voiceUuid forward; this test pins that invariant so a future allowlist
       rewrite cannot silently drop it. Both characters share voiceId v_brann and
       already carry voiceUuid 'U1' on disk. */
    const castPathOne = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK_ONE, '.audiobook', 'cast.json');
    const castPathTwo = join(workspaceRoot, 'books', AUTHOR, SERIES, BOOK_TWO, '.audiobook', 'cast.json');
    const castOne = JSON.parse(readFileSync(castPathOne, 'utf8')) as { characters: Array<Record<string, unknown>> };
    const castTwo = JSON.parse(readFileSync(castPathTwo, 'utf8')) as { characters: Array<Record<string, unknown>> };
    castOne.characters[0].voiceUuid = 'U1';
    castTwo.characters[0].voiceUuid = 'U1';
    writeFileSync(castPathOne, JSON.stringify(castOne));
    writeFileSync(castPathTwo, JSON.stringify(castTwo));
    /* The designed voice the name stands for (#6891). The row in the other series has no uuid,
       so the write stamps one on it: its cast is put back below. */
    const ptPath = join(workspaceRoot, 'voices', 'qwen', 'qwen-wren.pt');
    mkdirSync(join(workspaceRoot, 'voices', 'qwen'), { recursive: true });
    writeFileSync(ptPath, 'PT');
    const castPathOther = join(workspaceRoot, 'books', AUTHOR, OTHER_SERIES, OTHER_BOOK, '.audiobook', 'cast.json');
    const otherBefore = readFileSync(castPathOther, 'utf8');

    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'qwen', name: 'qwen-wren' } });
    expect(res.status).toBe(204);

    const afterOne = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const afterTwo = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_TWO);
    expect(afterOne.characters[0].voiceUuid).toBe('U1');
    expect(afterTwo.characters[0].voiceUuid).toBe('U1');

    /* Cleanup. */
    delete castOne.characters[0].voiceUuid;
    delete castTwo.characters[0].voiceUuid;
    writeFileSync(castPathOne, JSON.stringify(castOne));
    writeFileSync(castPathTwo, JSON.stringify(castTwo));
    writeFileSync(castPathOther, otherBefore);
    rmSync(ptPath);
    await request(app).put('/api/voices/v_brann/override').send({ override: null });
  });

  it('400 when override body is malformed', async () => {
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'nope', name: 'Asya Anara' } });
    expect(res.status).toBe(400);
  });

  it('404 when no character carries the voiceId', async () => {
    const res = await request(app)
      .put('/api/voices/v_does_not_exist/override')
      .send({ override: { engine: 'coqui', name: 'Asya Anara' } });
    expect(res.status).toBe(404);
  });
});

describe('PUT /api/voices/:voiceId/override — refuses to clear a cloned slot (fs-38 Wave 3c Task 4)', () => {
  function castPath(title: string) {
    return join(workspaceRoot, 'books', AUTHOR, SERIES, title, '.audiobook', 'cast.json');
  }

  function seedClonedSlot(path: string) {
    const cast = JSON.parse(readFileSync(path, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    cast.characters[0].overrideTtsVoices = {
      qwen: { name: 'brann-clone', libraryUuid: 'lib-clone-1', provenance: 'cloned' },
    };
    writeFileSync(path, JSON.stringify(cast));
  }

  afterEach(() => {
    /* Undo the cloned slot so later describe blocks in this file start
       clean — this suite writes the slot directly to disk, bypassing the
       route (which is the whole point: to seed a state the route itself
       must refuse to clear). */
    for (const title of [BOOK_ONE, BOOK_TWO]) {
      const path = castPath(title);
      const cast = JSON.parse(readFileSync(path, 'utf8')) as {
        characters: Array<Record<string, unknown>>;
      };
      delete cast.characters[0].overrideTtsVoices;
      writeFileSync(path, JSON.stringify(cast));
    }
    // This suite's workspace-wide writes also reach the cross-series book.
    clearOverridesOnDisk(workspaceRoot, AUTHOR, OTHER_SERIES, OTHER_BOOK);
  });

  it('409s a workspace-wide clear when a linked character carries a cloned slot, and writes nothing', async () => {
    seedClonedSlot(castPath(BOOK_TWO));
    const res = await request(app).put('/api/voices/v_brann/override').send({ override: null });
    expect(res.status).toBe(409);

    const two = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_TWO);
    const slot = (two.characters[0].overrideTtsVoices as Record<string, Record<string, unknown>>)
      ?.qwen;
    expect(slot?.provenance).toBe('cloned');
    expect(slot?.libraryUuid).toBe('lib-clone-1');
  });

  it('409s a series-scoped clear when the anchor character itself is cloned', async () => {
    seedClonedSlot(castPath(BOOK_ONE));
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: null, scope: 'series', bookId: bookOneId });
    expect(res.status).toBe(409);

    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const slot = (one.characters[0].overrideTtsVoices as Record<string, Record<string, unknown>>)
      ?.qwen;
    expect(slot?.provenance).toBe('cloned');
  });

  it('still clears normally when no linked character is cloned', async () => {
    await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'coqui', name: 'Asya Anara' } });
    const res = await request(app).put('/api/voices/v_brann/override').send({ override: null });
    expect(res.status).toBe(204);
    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    expect(one.characters[0].overrideTtsVoices).toBeUndefined();
  });

  /* GATE 2 I-B1 — the SET branch's half. `applyOverrideToCastFiles` pins
     `ttsEngine` to the incoming engine on every matching character, so a
     SET on engine B against a character cloned on engine A left the clone
     marker intact but INERT: `resolveCharacterEngine` routes every one of
     that character's lines to B's voice from then on, with no error and no
     `failed` entry. The clone survives on disk and stops being heard —
     Property 1's failure mode with the marker still in place. */
  it('[I-B1] 409s a SET on a different engine when a linked character is cloned on the other one, and writes nothing', async () => {
    seedClonedSlot(castPath(BOOK_TWO)); // cloned on QWEN
    const engineBefore = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_TWO).characters[0]
      .ttsEngine;
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'coqui', name: 'Asya Anara' } });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/different\s+engine/);

    /* Nothing was written anywhere in scope — not the coqui slot, and (the
       assertion that discriminates) not the `ttsEngine` retarget that would
       have muted the clone while leaving its marker in place. */
    const two = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_TWO);
    const slots = two.characters[0].overrideTtsVoices as Record<string, Record<string, unknown>>;
    expect(slots?.coqui).toBeUndefined();
    expect(slots?.qwen?.provenance).toBe('cloned');
    expect(two.characters[0].ttsEngine).toBe(engineBefore);
    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    expect(one.characters[0].overrideTtsVoices).toBeUndefined();
  });

  it('[I-B1] 409s a SERIES-scoped SET on a different engine too', async () => {
    seedClonedSlot(castPath(BOOK_ONE));
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'coqui', name: 'Asya Anara' }, scope: 'series', bookId: bookOneId });
    expect(res.status).toBe(409);

    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const slots = one.characters[0].overrideTtsVoices as Record<string, Record<string, unknown>>;
    expect(slots?.coqui).toBeUndefined();
    expect(slots?.qwen?.provenance).toBe('cloned');
  });

  it('[I-B1] still allows a SET on the SAME engine as the clone (the [DELTA-I5] wart, deliberately untouched)', async () => {
    /* The discriminating control: the guard keys off "cloned on a DIFFERENT
       engine", not "cloned at all". A same-engine SET preserves
       libraryUuid/provenance and keeps rendering the clone, so there is
       nothing to mute — refusing it would break the documented Task 16
       behaviour rather than close a hole. */
    seedClonedSlot(castPath(BOOK_ONE)); // cloned on QWEN
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'qwen', name: 'brann-redesigned' } });
    expect(res.status).toBe(204);

    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const slot = (one.characters[0].overrideTtsVoices as Record<string, Record<string, unknown>>)
      ?.qwen;
    expect(slot?.name).toBe('brann-redesigned');
    expect(slot?.provenance).toBe('cloned');
  });

  it('[I-B1] still allows a SET when no linked character is cloned at all', async () => {
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'coqui', name: 'Asya Anara' } });
    expect(res.status).toBe(204);
    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const slot = (one.characters[0].overrideTtsVoices as Record<string, Record<string, unknown>>)
      ?.coqui;
    expect(slot?.name).toBe('Asya Anara');
  });
});

describe('PUT /api/voices/:voiceId/override — clears a stale libraryUuid/provenance on an explicit pick (fs-38 Wave 3c Task 16, DELTA-I5)', () => {
  function castPath(title: string) {
    return join(workspaceRoot, 'books', AUTHOR, SERIES, title, '.audiobook', 'cast.json');
  }

  /* Direct-to-disk cleanup, not `override: null` via the route — a cloned
     slot seeded by these tests would make the route's own Task 4 guard
     (hasClonedSlotAmongMatches) refuse the clear with a 409, leaking state
     into later tests. Mirrors the cleanup pattern in the "refuses to clear
     a cloned slot" describe block above. */
  afterEach(() => {
    for (const title of [BOOK_ONE, BOOK_TWO]) {
      const path = castPath(title);
      const cast = JSON.parse(readFileSync(path, 'utf8')) as {
        characters: Array<Record<string, unknown>>;
      };
      delete cast.characters[0].overrideTtsVoices;
      writeFileSync(path, JSON.stringify(cast));
    }
    // This suite's workspace-wide writes also reach the cross-series book.
    clearOverridesOnDisk(workspaceRoot, AUTHOR, OTHER_SERIES, OTHER_BOOK);
  });

  it('[DELTA-I5] an explicit catalogue pick after a designed library assign clears the stale libraryUuid/provenance', async () => {
    /* Seed a DESIGNED coqui slot carrying a libraryUuid — the shape a
       voice-library assignment leaves behind. Written directly to disk
       (not via this route) because the route itself has no "assign a
       library voice" affordance yet; this reproduces the shape whatever
       does write it (fs-38 Wave 1 library-assign path) leaves on disk. */
    const path = castPath(BOOK_ONE);
    const cast = JSON.parse(readFileSync(path, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    cast.characters[0].overrideTtsVoices = {
      coqui: { name: 'Some Library Voice', libraryUuid: 'lib-uuid-1', provenance: 'designed' },
    };
    writeFileSync(path, JSON.stringify(cast));

    /* User now explicitly picks a stock catalogue voice for the same
       engine via the cast picker — this is the route under test. */
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'coqui', name: 'Asya Anara' } });
    expect(res.status).toBe(204);

    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const slot = (one.characters[0].overrideTtsVoices as Record<string, Record<string, unknown>>)
      ?.coqui;
    expect(slot?.name).toBe('Asya Anara');
    expect(slot?.libraryUuid).toBeUndefined();
    expect(slot?.provenance).toBeUndefined();
  });

  it('[DELTA-I5 known wart, deliberate carry-forward to Task 24/25] a CLONED slot is preserved even when the user explicitly picks a stock voice', async () => {
    /* Same shape as the previous test, except provenance is 'cloned' — the
       consented-clone-marker preserve gate (hasClonedProvenance) must
       refuse to erase libraryUuid/provenance here, even though the user's
       explicit pick still updates `name`. This means the character still
       RENDERS the clone despite the picker showing a stock voice — a
       known, deliberate wart. The real fix is an explicit "unassign
       library voice" affordance (Task 24/25), not a silent clear here:
       Phase 0 of this wave fixed seven live bugs that were all
       guard-less writes erasing a clone marker upstream of a resolver —
       this pins that this branch does not reintroduce that class. */
    const path = castPath(BOOK_ONE);
    const cast = JSON.parse(readFileSync(path, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    cast.characters[0].overrideTtsVoices = {
      coqui: { name: 'brann-clone', libraryUuid: 'lib-clone-1', provenance: 'cloned' },
    };
    writeFileSync(path, JSON.stringify(cast));

    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'coqui', name: 'Asya Anara' } });
    expect(res.status).toBe(204);

    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const slot = (one.characters[0].overrideTtsVoices as Record<string, Record<string, unknown>>)
      ?.coqui;
    expect(slot?.name).toBe('Asya Anara');
    expect(slot?.libraryUuid).toBe('lib-clone-1');
    expect(slot?.provenance).toBe('cloned');
  });

  it('leaves a slot with a name but no libraryUuid untouched (nothing to clear)', async () => {
    await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'coqui', name: 'Asya Anara' } });
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'coqui', name: 'Daisy Studious' } });
    expect(res.status).toBe(204);

    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const slot = (one.characters[0].overrideTtsVoices as Record<string, Record<string, unknown>>)
      ?.coqui;
    expect(slot).toEqual({ name: 'Daisy Studious' });
  });
});

describe('applyOverrideToCastFiles — direct-call coverage for the qwen half of the clearing change (fs-38 Wave 3c Task 16 fix round 1, I-2)', () => {
  /* The clearing change added in Task 16 lives inside applyOverrideToCastFiles,
     which has three non-test callers: this route's PUT /override (already
     covered, coqui-only, through the picker route above) AND the two
     consent-critical design flows — routes/cast-design.ts (bulk qwen
     design) and routes/single-design.ts (single-character qwen design) —
     which both call applyOverrideToCastFiles directly with `engine:
     'qwen'`. Nothing pinned that a provenance:'cloned' qwen slot survives
     THOSE calls. This exercises the same call shape directly (bypassing
     the HTTP route) and asserts on the real persisted cast.json, not on
     mock call arguments, per the coordinator's instruction. */
  function castPath(title: string) {
    return join(workspaceRoot, 'books', AUTHOR, SERIES, title, '.audiobook', 'cast.json');
  }

  afterEach(() => {
    for (const title of [BOOK_ONE, BOOK_TWO]) {
      const path = castPath(title);
      const cast = JSON.parse(readFileSync(path, 'utf8')) as {
        characters: Array<Record<string, unknown>>;
      };
      delete cast.characters[0].overrideTtsVoices;
      writeFileSync(path, JSON.stringify(cast));
    }
    // This suite's workspace-wide writes also reach the cross-series book.
    clearOverridesOnDisk(workspaceRoot, AUTHOR, OTHER_SERIES, OTHER_BOOK);
  });

  it('[I-2] a direct applyOverrideToCastFiles(qwen) call preserves libraryUuid/provenance on a CLONED qwen slot', async () => {
    const path = castPath(BOOK_ONE);
    const cast = JSON.parse(readFileSync(path, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    cast.characters[0].overrideTtsVoices = {
      qwen: { name: 'brann-qwen-clone', libraryUuid: 'lib-qwen-clone-1', provenance: 'cloned' },
    };
    writeFileSync(path, JSON.stringify(cast));

    await applyOverrideToCastFiles('v_brann', { engine: 'qwen', name: 'qwen-catalogue-pick' });

    const after = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const slot = (after.characters[0].overrideTtsVoices as Record<string, Record<string, unknown>>)
      ?.qwen;
    expect(slot?.name).toBe('qwen-catalogue-pick');
    expect(slot?.libraryUuid).toBe('lib-qwen-clone-1');
    expect(slot?.provenance).toBe('cloned');
  });
});

describe('PUT /api/voices/:voiceId/override — series scope (plan 108)', () => {
  async function resetAllCasts() {
    /* Clear all three casts between cases so the cross-series assertions
       start clean. Run before AND after each case: an earlier describe in
       this file could otherwise leak a dirty cross-series fixture into the
       first test here (afterEach alone only cleans up after this suite's
       own writes). */
    const res = await request(app).put('/api/voices/v_brann/override').send({ override: null });
    /* The Task-4 cloned-slot guard 409s a workspace-wide clear atomically,
       which would make this reset a silent no-op — assert it actually took.
       Every cloned-slot-seeding describe in this file deletes
       overrideTtsVoices in its own afterEach, so nothing cloned should ever
       survive into this reset (fs-2077). */
    expect(res.status).toBe(204);
    clearOverridesOnDisk(workspaceRoot, AUTHOR, OTHER_SERIES, OTHER_BOOK);
  }

  beforeEach(resetAllCasts);
  afterEach(resetAllCasts);

  it("writes ONLY to the anchor book's series, leaving other series untouched", async () => {
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({
        override: { engine: 'qwen', name: 'qwen-v_brann' },
        scope: 'series',
        bookId: bookOneId,
      });
    expect(res.status).toBe(204);

    /* Both same-series books got the Qwen designed voiceId. */
    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    const two = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_TWO);
    expect(one.characters[0].overrideTtsVoices).toEqual({ qwen: { name: 'qwen-v_brann' } });
    expect(two.characters[0].overrideTtsVoices).toEqual({ qwen: { name: 'qwen-v_brann' } });

    /* The cross-series book did NOT change. */
    const other = readCastFromDisk(workspaceRoot, AUTHOR, OTHER_SERIES, OTHER_BOOK);
    expect(other.characters[0].overrideTtsVoices).toBeUndefined();
  });

  it('defaults to a workspace-wide write when no scope is passed', async () => {
    await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'qwen', name: 'qwen-v_brann' } });
    /* All three books — including the cross-series one — get the override. */
    const other = readCastFromDisk(workspaceRoot, AUTHOR, OTHER_SERIES, OTHER_BOOK);
    expect(other.characters[0].overrideTtsVoices).toEqual({ qwen: { name: 'qwen-v_brann' } });
  });

  it("400s when scope is 'series' but bookId is missing", async () => {
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'qwen', name: 'qwen-v_brann' }, scope: 'series' });
    expect(res.status).toBe(400);
  });

  it('404s when the series-anchor bookId is unknown', async () => {
    const res = await request(app)
      .put('/api/voices/v_brann/override')
      .send({ override: { engine: 'qwen', name: 'qwen-v_brann' }, scope: 'series', bookId: 'nope' });
    expect(res.status).toBe(404);
  });
});

describe('GET /api/voices/base', () => {
  function mockSpeakersResponse(speakers: string[]) {
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const target =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      if (target.endsWith('/speakers')) {
        return new Response(JSON.stringify({ coqui: speakers }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('', { status: 404 });
    }) as unknown as typeof fetch;
  }

  it('merges sidecar /speakers (Coqui) with the static Gemini catalog', async () => {
    mockSpeakersResponse(['Asya Anara', 'Damien Black']);
    const res = await request(app).get('/api/voices/base');
    expect(res.status).toBe(200);
    const names = res.body.voices as Array<{ engine: string; name: string }>;
    const coqui = names.filter((v) => v.engine === 'coqui').map((v) => v.name);
    const gemini = names.filter((v) => v.engine === 'gemini').map((v) => v.name);
    expect(coqui).toContain('Asya Anara');
    expect(coqui).toContain('Damien Black');
    expect(gemini).toContain('Charon');
    expect(gemini.length).toBeGreaterThanOrEqual(30);
  });
});

describe('applyTierToCastFiles', () => {
  afterEach(async () => {
    /* Clear ttsModelKey from all books between cases so assertions start clean. */
    await applyTierToCastFiles('v_brann', null);
  });

  it('pins ttsModelKey across sibling books in the series', async () => {
    const n = await applyTierToCastFiles('v_brann', 'qwen3-tts-1.7b', {
      author: AUTHOR,
      series: SERIES,
    });
    expect(n).toBe(2);
    const two = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_TWO);
    expect(two.characters[0].ttsModelKey).toBe('qwen3-tts-1.7b');
  });

  it('clears ttsModelKey when passed null', async () => {
    await applyTierToCastFiles('v_brann', 'qwen3-tts-1.7b', { author: AUTHOR, series: SERIES });
    const n = await applyTierToCastFiles('v_brann', null, { author: AUTHOR, series: SERIES });
    expect(n).toBe(2);
    const one = readCastFromDisk(workspaceRoot, AUTHOR, SERIES, BOOK_ONE);
    expect(one.characters[0].ttsModelKey).toBeUndefined();
  });

  it('does not touch other-series books when seriesFilter is provided', async () => {
    await applyTierToCastFiles('v_brann', 'qwen3-tts-1.7b', { author: AUTHOR, series: SERIES });
    const other = readCastFromDisk(workspaceRoot, AUTHOR, OTHER_SERIES, OTHER_BOOK);
    expect(other.characters[0].ttsModelKey).toBeUndefined();
  });
});

/* fs-61 regression (2026-07-07): designing a character's voice in a
   standalone book computes no seriesFilter (a standalone has no series
   continuity) — before this fix, `applyOverrideToCastFiles` fell through to
   its workspace-wide walk, matching on the character's bare id ("narrator")
   and silently overwriting every OTHER standalone book's same-id character
   too, including a different-language one (a Qwen voice bakes its design
   language into the .pt, so this produced garbled audio). The design-flow
   callers (single-design.ts, cast-design.ts) now pass the calling book's
   directory so the write stays scoped to exactly that book (and skips the
   workspace walk entirely). */
describe('applyOverrideToCastFiles — standalone book-scoping (fs-61)', () => {
  afterEach(async () => {
    /* Reset both standalones' narrator override between cases. */
    await applyOverrideToCastFiles('narrator', null, undefined, standaloneA.bookDir);
    await applyOverrideToCastFiles('narrator', null, undefined, standaloneB.bookDir);

    /* The second test below (no seriesFilter, no onlyBookDir) is a genuine
       workspace-wide sweep that also reaches Alpha/Beta's own 'narrator'
       characters (same shared bare id, seeded in the "GET /api/voices —
       cross-book identity collision on a shared, no-voiceId id" describe's
       beforeAll) — those two books stay on disk for the rest of the file,
       so clearing (rather than restoring) their override here would just be
       a different way of destroying that describe's fixture. Put back the
       deliberately-seeded values instead of clearing them, so this describe
       leaves the shared fixture exactly as it found it rather than merely
       as it happens to be last (fs-2077). */
    setOverrideOnDisk(workspaceRoot, ALPHA_AUTHOR, 'Standalones', ALPHA_TITLE, {
      qwen: { name: ALPHA_QWEN_OVERRIDE_NAME },
    });
    setOverrideOnDisk(workspaceRoot, BETA_AUTHOR, 'Standalones', BETA_TITLE, {
      qwen: { name: BETA_QWEN_OVERRIDE_NAME },
    });
  });

  it('with no seriesFilter but an onlyBookDir, touches only that book', async () => {
    const { updated } = await applyOverrideToCastFiles(
      'narrator',
      { engine: 'qwen', name: 'qwen-standalone-a-voice' },
      undefined,
      standaloneA.bookDir,
    );
    expect(updated).toBe(1);

    const a = readCastFromDisk(workspaceRoot, 'Castwright', 'Standalones', 'Standalone A');
    expect(
      (a.characters[0].overrideTtsVoices as { qwen?: { name?: string } } | undefined)?.qwen?.name,
    ).toBe('qwen-standalone-a-voice');

    /* The sibling standalone — same bare id "narrator", unrelated book —
       must be untouched. This is the exact regression: before the fix this
       would also read 'qwen-standalone-a-voice'. */
    const b = readCastFromDisk(workspaceRoot, 'Castwright', 'Standalones', 'Standalone B');
    expect(b.characters[0].overrideTtsVoices).toBeUndefined();
  });

  it('with neither seriesFilter nor onlyBookDir, still sweeps the whole workspace (unchanged default)', async () => {
    const { updated } = await applyOverrideToCastFiles('narrator', {
      engine: 'qwen',
      name: 'qwen-workspace-wide',
    });
    /* Both standalones share the bare id "narrator" — the explicit,
       genuinely-global scope (only used by PUT /:voiceId/override's
       'workspace' scope) still matches every one, deliberately. (Other
       unrelated fixtures elsewhere in this file also use the bare id
       "narrator" and share this workspace, so `updated` counts more than just
       our two — assert our two specifically, not the total.) */
    expect(updated).toBeGreaterThanOrEqual(2);
    const a = readCastFromDisk(workspaceRoot, 'Castwright', 'Standalones', 'Standalone A');
    const b = readCastFromDisk(workspaceRoot, 'Castwright', 'Standalones', 'Standalone B');
    expect(
      (a.characters[0].overrideTtsVoices as { qwen?: { name?: string } } | undefined)?.qwen?.name,
    ).toBe('qwen-workspace-wide');
    expect(
      (b.characters[0].overrideTtsVoices as { qwen?: { name?: string } } | undefined)?.qwen?.name,
    ).toBe('qwen-workspace-wide');
  });
});

/* fs-2077 regression: position-independence for the fs-61 describe's cleanup
   above. A green file proves nothing here — the leak this guards against
   ("clears 2 of the 4 books its workspace-wide write actually touches") is
   invisible while fs-61 happens to be last in the file, exactly as it is
   today. This describe occupies the position a future describe would, and
   observes the fixture rather than trusting the file merely stayed green. */
describe('fixture cleanliness after applyOverrideToCastFiles — standalone book-scoping (fs-61) (fs-2077)', () => {
  it("Alpha and Beta's own narrator overrides still read their seeded values, not fs-61's workspace-wide write", () => {
    const alpha = readCastFromDisk(workspaceRoot, ALPHA_AUTHOR, 'Standalones', ALPHA_TITLE);
    const beta = readCastFromDisk(workspaceRoot, BETA_AUTHOR, 'Standalones', BETA_TITLE);
    expect(
      (alpha.characters[0].overrideTtsVoices as { qwen?: { name?: string } } | undefined)?.qwen
        ?.name,
    ).toBe(ALPHA_QWEN_OVERRIDE_NAME);
    expect(
      (beta.characters[0].overrideTtsVoices as { qwen?: { name?: string } } | undefined)?.qwen
        ?.name,
    ).toBe(BETA_QWEN_OVERRIDE_NAME);
  });
});

/* #1981 Task 9 — `forEachMatchingCastCharacter` is the fan-out writer behind
   voice-override propagation: one call can touch every book in a series (or
   the whole workspace), which makes it the worst place for a lost write —
   one unlocked collision silently drops an entire propagation. Both of its
   branches (the `onlyBookDir` fast path and the workspace/series walk) now
   take a per-book `withCastLock` around their own read-modify-write, with
   the `readJson` moved inside the lock. Each race below scripts the
   interleaving deterministically (the bare-`Promise.all` shape measured as
   low as 50% detection elsewhere on this branch — see cast-lock.race and
   qwen-voice.test.ts's own #1981 hardening notes) by intercepting the raced
   book's own `readJson` call, reading real bytes immediately (so the read
   genuinely happens-before the concurrent writer's write) but holding the
   JS-visible resolution open behind a manually-released gate. The concurrent
   writer gets a generous, one-directional head start: it completes fully
   when unlocked (the bug window) or queues behind the held lock when locked
   (the fix) — either way nothing depends on tuning a tight timing window. */
describe('#1981 Task 9 — forEachMatchingCastCharacter locks per book', () => {
  function narratorCastPath(bookDir: string): string {
    return join(bookDir, '.audiobook', 'cast.json');
  }

  function resetNarrator(bookDir: string): void {
    const path = narratorCastPath(bookDir);
    const cast = JSON.parse(readFileSync(path, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    const narrator = cast.characters.find((c) => c.id === 'narrator');
    if (narrator) {
      delete narrator.overrideTtsVoices;
      delete narrator.voiceStyle;
    }
    writeFileSync(path, JSON.stringify(cast));
  }

  afterEach(() => {
    resetNarrator(standaloneA.bookDir);
    resetNarrator(standaloneB.bookDir);
  });

  it('onlyBookDir fast path: a concurrent override write and a direct persona write to the same book both survive', async () => {
    const bookDir = standaloneA.bookDir;
    const castPath = narratorCastPath(bookDir);

    const stateIo = await import('../workspace/state-io.js');
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    let intercepted = false;
    let castReads = 0;
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      /* Park the SECOND read of this cast.json: the first is
         `hasClonedSlotAmongMatches`'s lock-free upfront scan, which runs before
         any lock is taken — parking there leaves the persona writer unblocked
         under ANY lock layout (even with the lock removed), so the test could
         not fail. The second is the in-lock read this test pins. */
      if (!intercepted && path === castPath && ++castReads === 2) {
        intercepted = true;
        const value = await actual.readJson(path); // real bytes, now — happens-before the persona write
        await gate; // hold the RESOLUTION open until released below
        return value;
      }
      return actual.readJson(path);
    });

    let n: number;
    let wrote: boolean;
    // Hoisted so the `finally` below can await them on the failure path
    // instead of leaving them orphaned and still running past the test.
    let overridePromise: Promise<{ updated: number; skipped: Array<{ bookDir: string; characterId: string; reason: string }> }> | undefined;
    let personaPromise: Promise<boolean> | undefined;
    try {
      overridePromise = applyOverrideToCastFiles(
        'narrator',
        { engine: 'qwen', name: 'qwen-fastpath-race' },
        undefined,
        bookDir,
      );
      // Let the override call reach (and get stuck behind) the intercepted
      // read. Poll rather than a fixed sleep — a direct function call has no
      // network/Express dispatch overhead ahead of the read (unlike an HTTP
      // race), so a fixed short window occasionally lands before the read
      // under system load; polling removes that flake without widening the
      // window for the common (fast) case.
      const deadline = Date.now() + 2000;
      while (!intercepted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(intercepted).toBe(true);

      personaPromise = writeVoiceStylePersona(bookDir, 'narrator', 'a fastpath persona');
      // Generous head start: completes fully when unlocked, queues harmlessly
      // behind the held lock when locked. Not a tight window either way.
      await new Promise((r) => setTimeout(r, 50));

      released();
      const [overrideResult, wroteResult] = await Promise.all([overridePromise, personaPromise]);
      n = overrideResult.updated;
      wrote = wroteResult;
    } finally {
      // Idempotent: also fires here so a throw ANYWHERE above (before the
      // happy-path call) still releases a held `readJson` rather than
      // leaving it stuck on `await gate` forever. Resolving an
      // already-resolved promise a second time is a no-op.
      released();
      // Not `mockRestore()` — this is a `vi.fn()` wrapper (from the hoisted
      // `vi.mock` factory above), not a `vi.spyOn` spy, so restore its
      // default passthrough behaviour explicitly.
      spy.mockImplementation(actual.readJson);
      // On the failure path (an assertion above threw) these are still
      // in-flight — await them so the test can't return while the walk
      // is still running against fixtures `afterAll` is about to delete.
      await Promise.allSettled([overridePromise, personaPromise]);
    }
    expect(n).toBe(1);
    expect(wrote).toBe(true);

    const after = JSON.parse(readFileSync(castPath, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    const narrator = after.characters.find((c) => c.id === 'narrator')!;
    expect(
      (narrator.overrideTtsVoices as Record<string, { name?: string }> | undefined)?.qwen?.name,
    ).toBe('qwen-fastpath-race');
    expect(narrator.voiceStyle).toBe('a fastpath persona');
  });

  it('workspace walk: a concurrent propagation and a direct persona write to a book in the match set both survive', async () => {
    // The walk touches every book whose bare id matches 'narrator' —
    // standaloneA AND standaloneB. Race the SECOND one it reaches (matched
    // by path, not call order, so this holds regardless of directory scan
    // order): one of possibly several books visited before it must not
    // hold this book's lock, and the concurrent direct writer must not
    // clobber (or be clobbered by) the walk's own write to it.
    const raceBookDir = standaloneB.bookDir;
    const raceCastPath = narratorCastPath(raceBookDir);

    const stateIo = await import('../workspace/state-io.js');
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    let intercepted = false;
    let raceCastReads = 0;
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      /* Park the SECOND read of this cast.json: the first is
         `hasClonedSlotAmongMatches`'s lock-free upfront scan, which runs before
         any lock is taken — parking there leaves the persona writer unblocked
         under ANY lock layout (even with the lock removed), so the test could
         not fail. The second is the in-lock read this test pins. */
      if (!intercepted && path === raceCastPath && ++raceCastReads === 2) {
        intercepted = true;
        const value = await actual.readJson(path); // real bytes, now — happens-before the persona write
        await gate; // hold the RESOLUTION open until released below
        return value;
      }
      return actual.readJson(path);
    });

    let n: number;
    let wrote: boolean;
    // Hoisted so the `finally` below can await them on the failure path
    // instead of leaving them orphaned and still running past the test.
    let walkPromise: Promise<{ updated: number; skipped: Array<{ bookDir: string; characterId: string; reason: string }> }> | undefined;
    let personaPromise: Promise<boolean> | undefined;
    try {
      walkPromise = applyOverrideToCastFiles('narrator', {
        engine: 'qwen',
        name: 'qwen-walk-race',
      });
      // The walk visits every book in this file's whole workspace fixture
      // before it necessarily reaches the raced one — poll instead of a
      // fixed sleep so this isn't tuned to today's fixture count.
      const deadline = Date.now() + 2000;
      while (!intercepted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(intercepted).toBe(true);

      personaPromise = writeVoiceStylePersona(raceBookDir, 'narrator', 'a walk persona');
      // Generous head start: completes fully when unlocked, queues harmlessly
      // behind the held lock when locked. Not a tight window either way.
      await new Promise((r) => setTimeout(r, 50));

      released();
      const [walkResult, wroteResult] = await Promise.all([walkPromise, personaPromise]);
      n = walkResult.updated;
      wrote = wroteResult;
    } finally {
      // Idempotent: also fires here so a throw ANYWHERE above (before the
      // happy-path call) still releases a held `readJson` rather than
      // leaving it stuck on `await gate` forever. Resolving an
      // already-resolved promise a second time is a no-op.
      released();
      spy.mockImplementation(actual.readJson);
      // On the failure path (an assertion above threw) these are still
      // in-flight — await them so the test can't return while the walk
      // is still running against fixtures `afterAll` is about to delete.
      await Promise.allSettled([walkPromise, personaPromise]);
    }
    /* Other unrelated fixtures elsewhere in this file also use the bare id
       'narrator' and share this workspace (see the fs-61 describe's own
       note above) — assert our two specifically, not the exact total. */
    expect(n).toBeGreaterThanOrEqual(2);
    expect(wrote).toBe(true);

    const after = JSON.parse(readFileSync(raceCastPath, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    const narrator = after.characters.find((c) => c.id === 'narrator')!;
    expect(
      (narrator.overrideTtsVoices as Record<string, { name?: string }> | undefined)?.qwen?.name,
    ).toBe('qwen-walk-race');
    expect(narrator.voiceStyle).toBe('a walk persona');

    // The OTHER book the walk touched also got the propagated override —
    // confirms the raced book's lock didn't stall or skip the rest of the walk.
    const otherAfter = JSON.parse(readFileSync(narratorCastPath(standaloneA.bookDir), 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    const otherNarrator = otherAfter.characters.find((c) => c.id === 'narrator')!;
    expect(
      (otherNarrator.overrideTtsVoices as Record<string, { name?: string }> | undefined)?.qwen
        ?.name,
    ).toBe('qwen-walk-race');
  });

  /* #1981 Task 9 fix round — F3. Neither test above actually pins the task's
     PRIMARY constraint: that each book gets its OWN `withCastLock` span,
     taken and released as the walk reaches it, rather than one lock hoisted
     around the entire directory walk. Both tests above stay green under that
     violation (a hoisted lock still serialises the SAME book against a
     concurrent writer on that SAME book — indistinguishable from the fix by
     either test above).

     The observable difference is instead about a book the walk ALSO
     touches, but hasn't reached yet: under per-book locking, an unrelated
     writer on that book is blocked only while ITS OWN write is in flight;
     under a single lock hoisted around the whole walk, that writer must wait
     for the ENTIRE walk, including whatever other book the walk is stuck on.
     This gates the held book's read (same scripted-interleaving technique as
     above) and fires an independent writer — `writeVoiceStylePersona`, which
     never goes through `forEachMatchingCastCharacter` at all — against a
     SECOND matching book, then asserts that writer settles WHILE the first
     book is still gated. */
  it('per-book lock: an independent writer on a different matching book is never blocked by another matching book still in flight', async () => {
    const heldBookDir = standaloneA.bookDir;
    const heldCastPath = narratorCastPath(heldBookDir);
    const targetBookDir = standaloneB.bookDir;

    const stateIo = await import('../workspace/state-io.js');
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    let intercepted = false;
    let heldReads = 0;
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      /* Park the SECOND read of the held book's cast.json: the first is
         `hasClonedSlotAmongMatches`'s lock-free upfront scan, which runs before
         the walk takes any lock — parking there would leave the writer unblocked
         under ANY lock layout, hoisted or not. The second is the walk's own
         in-lock read (the `withCastLock` span being pinned). */
      if (!intercepted && path === heldCastPath && ++heldReads === 2) {
        intercepted = true;
        const value = await actual.readJson(path); // real bytes, now — happens-before the target write
        await gate; // hold the RESOLUTION open until released below
        return value;
      }
      return actual.readJson(path);
    });

    let n: number;
    let writerSettled = false;
    // Hoisted so the `finally` below can await them on the failure path
    // instead of leaving them orphaned and still running past the test.
    let walkPromise: Promise<{ updated: number; skipped: Array<{ bookDir: string; characterId: string; reason: string }> }> | undefined;
    let writerPromise: Promise<boolean> | undefined;
    try {
      walkPromise = applyOverrideToCastFiles('narrator', {
        engine: 'qwen',
        name: 'qwen-hoist-check',
      });
      // Poll for the walk to reach (and get stuck behind) the held book's
      // read — regardless of directory scan order, same as the walk test above.
      const deadline = Date.now() + 2000;
      while (!intercepted && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(intercepted).toBe(true);

      writerPromise = writeVoiceStylePersona(
        targetBookDir,
        'narrator',
        'a hoist-check persona',
      ).then((w) => {
        writerSettled = true;
        return w;
      });

      // Order-based proof (no fixed sleep): wait for the writer to settle while
      // the walk's read is STILL parked on the gate — the gate is only released
      // after this await, so the writer settling here IS the ordering proof. The
      // 8 s race is a hang detector only, not an assertion about speed: when one
      // lock spans the whole walk the writer queues behind the gated walk, and
      // this fails loudly here instead of hanging to the test timeout.
      let writerTimer!: ReturnType<typeof setTimeout>;
      try {
        await Promise.race([
          writerPromise,
          new Promise<never>((_, rej) => {
            writerTimer = setTimeout(
              () => rej(new Error('DEADLOCK: writer blocked behind the in-flight walk')),
              8_000,
            );
          }),
        ]);
      } finally {
        clearTimeout(writerTimer);
      }

      // THE assertion: an unrelated matching book's own writer completed
      // WHILE this book's read is still gated — proving the walk does not
      // hold a single lock across every book it touches.
      expect(writerSettled).toBe(true);

      released();
      const walkResult = await walkPromise;
      n = walkResult.updated;
      await writerPromise;
    } finally {
      // Idempotent — see the finally block above for why.
      released();
      spy.mockImplementation(actual.readJson);
      // On the failure path (an assertion above threw) these are still
      // in-flight — await them so the test can't return while the walk
      // is still running against fixtures `afterAll` is about to delete.
      await Promise.allSettled([walkPromise, writerPromise]);
    }

    /* Other unrelated fixtures elsewhere in this file also use the bare id
       'narrator' and share this workspace — assert our two specifically. */
    expect(n).toBeGreaterThanOrEqual(2);

    const heldAfter = JSON.parse(readFileSync(heldCastPath, 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    const heldNarrator = heldAfter.characters.find((c) => c.id === 'narrator')!;
    expect(
      (heldNarrator.overrideTtsVoices as Record<string, { name?: string }> | undefined)?.qwen
        ?.name,
    ).toBe('qwen-hoist-check');

    const targetAfter = JSON.parse(readFileSync(narratorCastPath(targetBookDir), 'utf8')) as {
      characters: Array<Record<string, unknown>>;
    };
    const targetNarrator = targetAfter.characters.find((c) => c.id === 'narrator')!;
    expect(
      (targetNarrator.overrideTtsVoices as Record<string, { name?: string }> | undefined)?.qwen
        ?.name,
    ).toBe('qwen-hoist-check');
    expect(targetNarrator.voiceStyle).toBe('a hoist-check persona');
  });
});

it('hasClonedSlotAmongMatches is exported for reuse by qwen-voice.ts and single-design.ts', async () => {
  const mod = await import('./voices.js');
  expect(typeof mod.hasClonedSlotAmongMatches).toBe('function');
});

describe('hasClonedSlotAmongMatches — onlyBookDir scope (found under review)', () => {
  let bookOneDir: string;

  beforeEach(() => {
    bookOneDir = writeBookOnDisk(
      workspaceRoot, SCOPE_TEST_AUTHOR, 'Standalones', 'Onyx Reach', 'book-onyx',
      [{ id: 'narrator', name: 'Narrator' }], // no clone
      true,
    );
    writeBookOnDisk(
      workspaceRoot, SCOPE_TEST_AUTHOR, 'Standalones', 'Salt Line', 'book-salt',
      [{ id: 'narrator', name: 'Narrator', overrideTtsVoices: { coqui: { name: 'clone-x', provenance: 'cloned' } } }],
      true,
    );
  });

  it('with no seriesFilter but an onlyBookDir, scopes the scan to that one book — a clone in an unrelated standalone book sharing the same bare id must not cause a false refusal', async () => {
    const result = await hasClonedSlotAmongMatches('narrator', undefined, undefined, bookOneDir);
    expect(result).toBe(false);
  });
});

describe('hasClonedSlotAmongMatches — fails closed on a folder it cannot list (#5426)', () => {
  /* Own fixture: one confirmed book whose only character carries a consented
     clone on a voiceId no other fixture uses, so the walk has to reach this
     book to answer, and an unlistable folder above it HIDES the clone (the
     harm: today the gated write would go ahead over it). */
  const BLIND_AUTHOR = 'Wendeline Strachan';
  const BLIND_SERIES = 'The Glass Orchard';
  const BLIND_TITLE = 'First Frost';
  const PROBE_VOICE_ID = 'scan-blind-probe';

  beforeEach(() => {
    writeBookOnDisk(workspaceRoot, BLIND_AUTHOR, BLIND_SERIES, BLIND_TITLE, 'book-scan-blind', [
      {
        id: 'narrator',
        name: 'Narrator',
        voiceId: PROBE_VOICE_ID,
        overrideTtsVoices: { coqui: { name: 'clone-x', provenance: 'cloned' } },
      },
    ]);
  });

  afterEach(() => {
    rmSync(join(workspaceRoot, 'books', BLIND_AUTHOR), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  describe.each([
    ['the books root', () => join(workspaceRoot, 'books')],
    ['an author folder', () => join(workspaceRoot, 'books', BLIND_AUTHOR)],
    ['a series folder', () => join(workspaceRoot, 'books', BLIND_AUTHOR, BLIND_SERIES)],
  ])('an EPERM listing %s', (_label, dirOf) => {
    it('rejects with a path-free ScanBlindError instead of answering "no clone"', async () => {
      const { SCAN_BLIND_MESSAGE, ScanBlindError } = await import('../workspace/scan-blind.js');
      const { undo, fired } = await failListingOf(dirOf(), 'EPERM');
      let caught: unknown;
      try {
        await expect(hasClonedSlotAmongMatches(PROBE_VOICE_ID, undefined)).rejects.toBeInstanceOf(ScanBlindError);
        caught = await hasClonedSlotAmongMatches(PROBE_VOICE_ID, undefined).catch((e: unknown) => e);
        /* Positive control: the injected fault was actually reached. */
        expect(fired()).toBe(true);
      } finally {
        await undo();
      }
      const e = caught as InstanceType<typeof ScanBlindError>;
      expect(e.message).toBe(SCAN_BLIND_MESSAGE);
      expect(e.message).not.toContain(workspaceRoot);
      expect(e.detail).toBe(`cannot list ${dirOf()}`);
      /* Control: with the folder listable again the same call sees the clone. */
      await expect(hasClonedSlotAmongMatches(PROBE_VOICE_ID, undefined)).resolves.toBe(true);
    });
  });

  it('rejects on ENOENT below the books root (a series folder pruned after its author folder was listed)', async () => {
    const { ScanBlindError } = await import('../workspace/scan-blind.js');
    const { undo, fired } = await failListingOf(join(workspaceRoot, 'books', BLIND_AUTHOR, BLIND_SERIES), 'ENOENT');
    try {
      await expect(hasClonedSlotAmongMatches(PROBE_VOICE_ID, undefined)).rejects.toBeInstanceOf(ScanBlindError);
      expect(fired()).toBe(true);
    } finally {
      await undo();
    }
  });

  it('resolves false on ENOENT at the books root itself (an empty library is not a blind spot)', async () => {
    const { undo, fired } = await failListingOf(join(workspaceRoot, 'books'), 'ENOENT');
    try {
      await expect(hasClonedSlotAmongMatches(PROBE_VOICE_ID, undefined)).resolves.toBe(false);
      expect(fired()).toBe(true);
    } finally {
      await undo();
    }
  });
});

describe('findClonedVoiceIdsAmongMatches — fails closed on a folder it cannot list (#5426)', () => {
  /* Own fixture: one confirmed book whose only character carries a consented
     clone on a voiceId no other fixture uses. The bulk-design gate
     (cast-design.ts) skips a character whose voiceId is in this set, so an
     unlistable folder that HIDES the clone would let the design overwrite it. */
  const BLIND_AUTHOR = 'Rosalind Achterberg';
  const BLIND_SERIES = 'The Salt Lanterns';
  const BLIND_TITLE = 'Low Tide';
  const PROBE_VOICE_ID = 'scan-blind-batched-probe';

  beforeEach(() => {
    writeBookOnDisk(workspaceRoot, BLIND_AUTHOR, BLIND_SERIES, BLIND_TITLE, 'book-scan-blind-batched', [
      {
        id: 'narrator',
        name: 'Narrator',
        voiceId: PROBE_VOICE_ID,
        overrideTtsVoices: { coqui: { name: 'clone-y', provenance: 'cloned' } },
      },
    ]);
  });

  afterEach(() => {
    rmSync(join(workspaceRoot, 'books', BLIND_AUTHOR), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  describe.each([
    ['the books root', () => join(workspaceRoot, 'books')],
    ['an author folder', () => join(workspaceRoot, 'books', BLIND_AUTHOR)],
    ['a series folder', () => join(workspaceRoot, 'books', BLIND_AUTHOR, BLIND_SERIES)],
  ])('an EPERM listing %s', (_label, dirOf) => {
    it('rejects with a path-free ScanBlindError instead of answering "no clones"', async () => {
      const { SCAN_BLIND_MESSAGE, ScanBlindError } = await import('../workspace/scan-blind.js');
      const { undo, fired } = await failListingOf(dirOf(), 'EPERM');
      let caught: unknown;
      try {
        caught = await findClonedVoiceIdsAmongMatches(undefined).then(
          () => undefined,
          (e: unknown) => e,
        );
        /* Positive control: the injected fault was actually reached. */
        expect(fired()).toBe(true);
      } finally {
        await undo();
      }
      expect(caught).toBeInstanceOf(ScanBlindError);
      const e = caught as InstanceType<typeof ScanBlindError>;
      expect(e.message).toBe(SCAN_BLIND_MESSAGE);
      expect(e.message).not.toContain(workspaceRoot);
      expect(e.detail).toBe(`cannot list ${dirOf()}`);
      /* Control: with the folder listable again the same call sees the clone. */
      const found = await findClonedVoiceIdsAmongMatches(undefined);
      expect(found.has(PROBE_VOICE_ID)).toBe(true);
    });
  });
});

describe('forEachMatchingCastCharacter — fails closed on a folder it cannot list, before any write (#5426)', () => {
  /* Own fixture: two confirmed books sharing a voiceId no other fixture uses,
     in two author folders that sort one before the other. The fault is armed
     on the LATER author folder, so a walk that writes as it lists would change
     the earlier book before it reached the blind spot: the half-applied
     series write this guards against. */
  const EARLY_AUTHOR = 'Aaliyah Blindwater';
  const LATE_AUTHOR = 'Zoltan Blindwater';
  const BLIND_SERIES = 'Standalones';
  const EARLY_TITLE = 'Early Light';
  const LATE_TITLE = 'Late Light';
  const PROBE_VOICE_ID = 'scan-blind-fanout-probe';
  let earlyDir: string;
  let lateDir: string;
  let forEachMatchingCastCharacter: typeof import('./voices.js').forEachMatchingCastCharacter;

  const castBytes = (dir: string) => readFileSync(join(dir, '.audiobook', 'cast.json'));
  const lateAuthorDir = () => join(workspaceRoot, 'books', LATE_AUTHOR);
  const rename = <T extends object>(c: T): T => ({ ...c, name: 'Renamed By Fan-out' });

  beforeAll(async () => {
    ({ forEachMatchingCastCharacter } = await import('./voices.js'));
  });

  beforeEach(() => {
    const character = { id: 'narrator', name: 'Narrator', voiceId: PROBE_VOICE_ID };
    earlyDir = writeBookOnDisk(workspaceRoot, EARLY_AUTHOR, BLIND_SERIES, EARLY_TITLE, 'book-fanout-early', [
      character,
    ]);
    lateDir = writeBookOnDisk(workspaceRoot, LATE_AUTHOR, BLIND_SERIES, LATE_TITLE, 'book-fanout-late', [
      character,
    ]);
  });

  afterEach(() => {
    rmSync(join(workspaceRoot, 'books', EARLY_AUTHOR), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(join(workspaceRoot, 'books', LATE_AUTHOR), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /* Runs `call` with the later author folder unlistable; asserts it rejected
     with the path-free ScanBlindError, the fault was reached, and neither
     book's cast.json changed by a single byte. */
  async function expectBlindAndNothingWritten(call: () => Promise<unknown>): Promise<void> {
    const { SCAN_BLIND_MESSAGE, ScanBlindError } = await import('../workspace/scan-blind.js');
    const earlyBefore = castBytes(earlyDir);
    const lateBefore = castBytes(lateDir);
    const { undo, fired } = await failListingOf(lateAuthorDir(), 'EPERM');
    let caught: unknown;
    try {
      caught = await call().then(
        () => undefined,
        (e: unknown) => e,
      );
      /* Positive control: the injected fault was actually reached. */
      expect(fired()).toBe(true);
    } finally {
      await undo();
    }
    expect(caught).toBeInstanceOf(ScanBlindError);
    const e = caught as InstanceType<typeof ScanBlindError>;
    expect(e.message).toBe(SCAN_BLIND_MESSAGE);
    expect(e.message).not.toContain(workspaceRoot);
    /* The no-partial-write assertion. */
    expect(castBytes(earlyDir).equals(earlyBefore)).toBe(true);
    expect(castBytes(lateDir).equals(lateBefore)).toBe(true);
  }

  it('forEachMatchingCastCharacter rejects and writes neither book', async () => {
    await expectBlindAndNothingWritten(() =>
      forEachMatchingCastCharacter(PROBE_VOICE_ID, undefined, rename),
    );
    /* Retry control: with the folder listable again the identical call writes both. */
    const n = await forEachMatchingCastCharacter(
      PROBE_VOICE_ID,
      undefined,
      rename,
    );
    expect(n).toBe(2);
    expect(readCastFromDisk(workspaceRoot, EARLY_AUTHOR, BLIND_SERIES, EARLY_TITLE).characters[0].name).toBe(
      'Renamed By Fan-out',
    );
    expect(readCastFromDisk(workspaceRoot, LATE_AUTHOR, BLIND_SERIES, LATE_TITLE).characters[0].name).toBe(
      'Renamed By Fan-out',
    );
  });

  it('applyTierToCastFiles rejects and writes neither book', async () => {
    await expectBlindAndNothingWritten(() => applyTierToCastFiles(PROBE_VOICE_ID, 'qwen3-tts-1.7b'));
    /* Retry control. */
    await expect(applyTierToCastFiles(PROBE_VOICE_ID, 'qwen3-tts-1.7b')).resolves.toBe(2);
    expect(readCastFromDisk(workspaceRoot, EARLY_AUTHOR, BLIND_SERIES, EARLY_TITLE).characters[0].ttsModelKey).toBe(
      'qwen3-tts-1.7b',
    );
    expect(readCastFromDisk(workspaceRoot, LATE_AUTHOR, BLIND_SERIES, LATE_TITLE).characters[0].ttsModelKey).toBe(
      'qwen3-tts-1.7b',
    );
  });

  it('applyOverrideToCastFiles with a qwen override rejects and writes neither book', async () => {
    const override = { engine: 'qwen' as const, name: 'qwen-fanout-pick' };
    await expectBlindAndNothingWritten(() => applyOverrideToCastFiles(PROBE_VOICE_ID, override));
    /* Retry control. */
    const { updated } = await applyOverrideToCastFiles(PROBE_VOICE_ID, override);
    expect(updated).toBe(2);
    const early = readCastFromDisk(workspaceRoot, EARLY_AUTHOR, BLIND_SERIES, EARLY_TITLE);
    const late = readCastFromDisk(workspaceRoot, LATE_AUTHOR, BLIND_SERIES, LATE_TITLE);
    expect((early.characters[0].overrideTtsVoices as Record<string, { name: string }>).qwen.name).toBe(
      'qwen-fanout-pick',
    );
    expect((late.characters[0].overrideTtsVoices as Record<string, { name: string }>).qwen.name).toBe(
      'qwen-fanout-pick',
    );
  });

  it('the single-book branch (onlyBookDir, no filter) lists nothing and still writes with the fault armed', async () => {
    const lateBefore = castBytes(lateDir);
    const { undo } = await failListingOf(lateAuthorDir(), 'EPERM');
    let n: number;
    try {
      n = await forEachMatchingCastCharacter(
        PROBE_VOICE_ID,
        undefined,
        rename,
        earlyDir,
      );
    } finally {
      await undo();
    }
    expect(n).toBe(1);
    expect(readCastFromDisk(workspaceRoot, EARLY_AUTHOR, BLIND_SERIES, EARLY_TITLE).characters[0].name).toBe(
      'Renamed By Fan-out',
    );
    expect(castBytes(lateDir).equals(lateBefore)).toBe(true);
  });
});

describe('findClonedVoiceIdsAmongMatches', () => {
  /* Own dedicated fixture, same reasoning as Task 2's describe: this file's
     shared AUTHOR/SERIES/BOOK_ONE/BOOK_TWO fixture can't mint new voiceIds
     and is consumed by other describes. Mint via writeBookOnDisk
     (voices.test.ts:70-102) instead. */
  const SCAN_AUTHOR = 'Odalys Marchetti';
  const SCAN_SERIES = 'The Winter Ferry';
  let bookOneDir: string;

  beforeEach(() => {
    bookOneDir = writeBookOnDisk(
      workspaceRoot, SCAN_AUTHOR, SCAN_SERIES, 'Departure', 'book-scan-one',
      [
        {
          id: 'shared', name: 'Shared', voiceId: 'shared-voice-id',
          overrideTtsVoices: { coqui: { name: 'clone-x', provenance: 'cloned' } },
        },
        { id: 'uncloned', name: 'Uncloned', voiceId: 'uncloned-voice-id' },
      ],
    );
    writeBookOnDisk(
      workspaceRoot, SCAN_AUTHOR, SCAN_SERIES, 'Arrival', 'book-scan-two',
      [
        { id: 'shared', name: 'Shared', voiceId: 'shared-voice-id' }, // uncloned here
        { id: 'uncloned', name: 'Uncloned', voiceId: 'uncloned-voice-id' },
      ],
    );
  });

  it('returns the set of voiceIds cloned anywhere in the series scan, in one pass', async () => {
    const ids = await findClonedVoiceIdsAmongMatches({ author: SCAN_AUTHOR, series: SCAN_SERIES });
    expect(ids.has('shared-voice-id')).toBe(true);
    expect(ids.has('uncloned-voice-id')).toBe(false);
  });

  it('excludes a clone on the given excludeBookDir', async () => {
    // 'shared-voice-id' is cloned only on bookOneDir's own copy (seeded
    // above; 'Arrival' carries no clone at all). Excluding bookOneDir must
    // make the returned set NOT include it.
    const ids = await findClonedVoiceIdsAmongMatches({ author: SCAN_AUTHOR, series: SCAN_SERIES }, bookOneDir);
    expect(ids.has('shared-voice-id')).toBe(false);
  });
});

describe('applyOverrideToCastFiles — series-wide veto (v2)', () => {
  /* Fresh, dedicated fixture — do NOT reuse AUTHOR/SERIES/BOOK_ONE/BOOK_TWO
     (voices.test.ts:30-33): those books' cast.json already has fixed
     characters (char-brann / v_brann) seeded once in this file's top-level
     beforeAll and read by ~8 other describes; `setOverrideOnDisk` can only
     rewrite an EXISTING character's override, it cannot mint a character
     with a NEW voiceId like 'shared-voice-id'. This describe mints its own
     two books via this file's `writeBookOnDisk` helper (:70-102), each
     seeded with two characters whose ids/voiceIds this describe controls
     directly, and rewrites both books fresh in `beforeEach` so no test can
     leak state into another. */
  const VETO_AUTHOR = 'Petra Solberg';
  const VETO_SERIES = 'The Amber Coast';
  const VETO_BOOK_ONE = 'First Light';
  const VETO_BOOK_TWO = 'Second Light';
  let bookOneDir: string;
  let bookTwoDir: string;

  function seedVetoBooks(bookOneCloned: boolean, bookTwoCloned: boolean) {
    const charFor = (cloned: boolean) => [
      {
        id: 'shared',
        name: 'Shared',
        voiceId: 'shared-voice-id',
        ...(cloned ? { overrideTtsVoices: { coqui: { name: 'clone-x', provenance: 'cloned' } } } : {}),
      },
      { id: 'uncloned', name: 'Uncloned', voiceId: 'uncloned-voice-id' },
    ];
    bookOneDir = writeBookOnDisk(
      workspaceRoot, VETO_AUTHOR, VETO_SERIES, VETO_BOOK_ONE, 'book-veto-one',
      charFor(bookOneCloned),
    );
    bookTwoDir = writeBookOnDisk(
      workspaceRoot, VETO_AUTHOR, VETO_SERIES, VETO_BOOK_TWO, 'book-veto-two',
      charFor(bookTwoCloned),
    );
  }

  beforeEach(() => {
    seedVetoBooks(false, false);
  });

  it('refuses the ENTIRE propagation when a clone exists on a sibling book, not just that book', async () => {
    seedVetoBooks(true, false); // book one's 'shared' is cloned; book two's is not
    const result = await applyOverrideToCastFiles(
      'shared-voice-id',
      { engine: 'qwen', name: 'qwen-shared' },
      { author: VETO_AUTHOR, series: VETO_SERIES },
    );
    expect(result.updated).toBe(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].reason).toBe('already_cloned');
    expect(result.skipped[0].bookDir).toBe('(series-wide)');

    // CRITICAL: book two was NOT written either — the whole propagation was refused
    const two = readCastFromDisk(workspaceRoot, VETO_AUTHOR, VETO_SERIES, VETO_BOOK_TWO);
    expect(two.characters[0].overrideTtsVoices).toBeUndefined();
  });

  it('propagates normally when no clone exists anywhere in the series', async () => {
    seedVetoBooks(false, false);
    const result = await applyOverrideToCastFiles(
      'shared-voice-id',
      { engine: 'qwen', name: 'qwen-shared' },
      { author: VETO_AUTHOR, series: VETO_SERIES },
    );
    expect(result.updated).toBe(2);
    expect(result.skipped).toHaveLength(0);

    const one = readCastFromDisk(workspaceRoot, VETO_AUTHOR, VETO_SERIES, VETO_BOOK_ONE);
    const two = readCastFromDisk(workspaceRoot, VETO_AUTHOR, VETO_SERIES, VETO_BOOK_TWO);
    expect(
      (one.characters[0].overrideTtsVoices as Record<string, { name?: string }>)?.qwen?.name,
    ).toBe('qwen-shared');
    expect(
      (two.characters[0].overrideTtsVoices as Record<string, { name?: string }>)?.qwen?.name,
    ).toBe('qwen-shared');
  });

  it('reports the refusal with a workspace-wide sentinel when no seriesFilter is given', async () => {
    seedVetoBooks(true, false);
    const result = await applyOverrideToCastFiles(
      'shared-voice-id',
      { engine: 'qwen', name: 'qwen-shared' },
    );
    expect(result.updated).toBe(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].bookDir).toBe('(workspace-wide)');
  });

  it('catches a clone injected during the walk (residual-window backstop)', async () => {
    /* Seeds NEITHER book cloned. `hasClonedSlotAmongMatches` (the upfront
       scan) and forEachMatchingCastCharacter (the walk) each read book two's
       cast.json ONCE, in that order — the upfront scan first, the walk
       second. Injecting on any earlier read (e.g. book one's state, as an
       earlier version of this test did) races the UPFRONT scan itself: if
       the clone lands before that scan reaches book two, the whole request
       is refused upfront and the walk never runs at all, which is a
       different code path than the one this test claims to exercise.
       Keying strictly on book two's SECOND cast.json read pins the
       injection to the walk's own read, after the upfront scan has already
       passed cleanly on the pre-injection state. */
    seedVetoBooks(false, false);

    const stateIo = await import('../workspace/state-io.js');
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    const bookTwoCastPath = join(bookTwoDir, '.audiobook', 'cast.json');
    let bookTwoCastReads = 0;
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (path === bookTwoCastPath) {
        bookTwoCastReads += 1;
        if (bookTwoCastReads === 2) {
          const cast = JSON.parse(readFileSync(bookTwoCastPath, 'utf8'));
          cast.characters[0].overrideTtsVoices = {
            coqui: { name: 'clone-x', provenance: 'cloned' },
          };
          writeFileSync(bookTwoCastPath, JSON.stringify(cast));
        }
      }
      return actual.readJson(path);
    });

    try {
      const result = await applyOverrideToCastFiles(
        'shared-voice-id',
        { engine: 'qwen', name: 'qwen-shared' },
        { author: VETO_AUTHOR, series: VETO_SERIES },
      );
      expect(bookTwoCastReads).toBe(2);
      // The upfront scan passed (nothing cloned yet), but the residual
      // backstop inside the walk caught the injection on book two
      expect(result.skipped.length).toBeGreaterThanOrEqual(1);
      /* Book one still had no clone at write time, so it IS a genuine
         update — only book two was declined. A `mutate` that declines a
         match returns the SAME object by reference (see
         forEachMatchingCastCharacter's contract); `updated` must reflect
         only the genuine write, not every character the walk merely
         visited. Before that reference-equality fix, this returned 2
         (both "touched" books counted, including the declined one). */
      expect(result.updated).toBe(1);
    } finally {
      spy.mockImplementation(actual.readJson);
    }
  });

  it('refuses the entire propagation when EVERY matched character is residual-clone-skipped', async () => {
    /* Both books' cast.json is read twice each (upfront scan, then walk) —
       same reasoning as the test above. Injecting on each book's SECOND cast
       read means the upfront scan still passes cleanly on both (so this
       exercises the residual backstop declining every book, not the upfront
       refusal — a materially different path already covered by 'reports the
       refusal with a workspace-wide sentinel...' above). `updated` must land
       at exactly 0 so the two callers gating on `updated === 0 &&
       skipped.length > 0` (single-design.ts, cast-design.ts) see a genuine
       full refusal instead of a false "designed". */
    seedVetoBooks(false, false);

    const stateIo = await import('../workspace/state-io.js');
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    const bookOneCastPath = join(bookOneDir, '.audiobook', 'cast.json');
    const bookTwoCastPath = join(bookTwoDir, '.audiobook', 'cast.json');
    const castReads: Record<string, number> = { [bookOneCastPath]: 0, [bookTwoCastPath]: 0 };
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (path in castReads) {
        castReads[path] += 1;
        if (castReads[path] === 2) {
          const cast = JSON.parse(readFileSync(path, 'utf8'));
          cast.characters[0].overrideTtsVoices = {
            coqui: { name: 'clone-x', provenance: 'cloned' },
          };
          writeFileSync(path, JSON.stringify(cast));
        }
      }
      return actual.readJson(path);
    });

    try {
      const result = await applyOverrideToCastFiles(
        'shared-voice-id',
        { engine: 'qwen', name: 'qwen-shared' },
        { author: VETO_AUTHOR, series: VETO_SERIES },
      );
      expect(castReads[bookOneCastPath]).toBe(2);
      expect(castReads[bookTwoCastPath]).toBe(2);
      expect(result.updated).toBe(0);
      expect(result.skipped.length).toBeGreaterThanOrEqual(1);
    } finally {
      spy.mockImplementation(actual.readJson);
    }
  });
});

describe('PUT /api/voices/:voiceId/override — a retryable 409 when a library folder cannot be listed (#5426)', () => {
  /* Own fixture: two confirmed books sharing a voiceId no other fixture uses,
     in two author folders. The fault is armed on the LATER author folder; the
     series-scope request names the EARLIER author's book, so its series still
     resolves while the walk behind the write goes blind. */
  const EARLY_AUTHOR = 'Aaliyah Overridewater';
  const LATE_AUTHOR = 'Zoltan Overridewater';
  const BLIND_SERIES = 'The Blind Reach';
  const EARLY_TITLE = 'Early Reach';
  const LATE_TITLE = 'Late Reach';
  const PROBE_VOICE_ID = 'scan-blind-override-route-probe';
  let earlyBookId: string;

  const lateAuthorDir = () => join(workspaceRoot, 'books', LATE_AUTHOR);

  /* Every cast.json under the workspace, keyed by path, as raw bytes. */
  function snapshotAllCasts(): Map<string, Buffer> {
    const out = new Map<string, Buffer>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (entry.name === 'cast.json') out.set(p, readFileSync(p));
      }
    };
    walk(join(workspaceRoot, 'books'));
    return out;
  }

  beforeEach(async () => {
    const paths = await import('../workspace/paths.js');
    earlyBookId = paths.makeBookId(EARLY_AUTHOR, BLIND_SERIES, EARLY_TITLE);
    const lateBookId = paths.makeBookId(LATE_AUTHOR, BLIND_SERIES, LATE_TITLE);
    const character = { id: 'narrator', name: 'Narrator', voiceId: PROBE_VOICE_ID };
    writeBookOnDisk(workspaceRoot, EARLY_AUTHOR, BLIND_SERIES, EARLY_TITLE, earlyBookId, [character]);
    writeBookOnDisk(workspaceRoot, LATE_AUTHOR, BLIND_SERIES, LATE_TITLE, lateBookId, [character]);
  });

  afterEach(() => {
    rmSync(join(workspaceRoot, 'books', EARLY_AUTHOR), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(join(workspaceRoot, 'books', LATE_AUTHOR), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it.each([
    ['(a) a workspace-scope SET', () => ({ override: { engine: 'qwen', name: 'x' } })],
    ['(b) a workspace-scope CLEAR', () => ({ override: null })],
    [
      '(c) a series-scope SET',
      () => ({ override: { engine: 'qwen', name: 'x' }, scope: 'series', bookId: earlyBookId }),
    ],
  ])('%s answers 409 scan_blind, leaks no path, writes nothing, and (d) succeeds on retry', async (_label, makeBody) => {
    const { SCAN_BLIND_MESSAGE } = await import('../workspace/scan-blind.js');
    const body = makeBody();
    const before = snapshotAllCasts();
    expect(before.size).toBeGreaterThanOrEqual(2);
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { undo, fired } = await failListingOf(lateAuthorDir(), 'EPERM');
    let res: request.Response;
    try {
      res = await request(app).put(`/api/voices/${PROBE_VOICE_ID}/override`).send(body);
      /* Positive control: the injected fault was actually reached. */
      expect(fired()).toBe(true);
    } finally {
      await undo();
      silence.mockRestore();
    }
    expect(res.status).toBe(409);
    expect(res.body).toStrictEqual({ error: SCAN_BLIND_MESSAGE, code: 'scan_blind' });
    const serialised = JSON.stringify(res.body);
    expect(serialised).not.toContain(workspaceRoot);
    expect(serialised).not.toContain(JSON.stringify(workspaceRoot).slice(1, -1));
    expect(serialised).not.toContain(workspaceRoot.replace(/\\/g, '/'));
    /* Nothing written: every cast.json under the workspace is byte-identical. */
    const after = snapshotAllCasts();
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [p, bytes] of before) expect(after.get(p)!.equals(bytes)).toBe(true);

    /* (d) Retryable: with the folder listable again the identical request succeeds. */
    const retry = await request(app).put(`/api/voices/${PROBE_VOICE_ID}/override`).send(body);
    expect(retry.status).toBe(204);
  });
});

/* #5426 -- these walks list the author and series levels and then READ each
   listed book's state.json. A book folder renamed between the listing and the
   read reads as "no state.json" and used to drop out silently: the clone it
   carries went unseen and the write skipped it. Each walk must refuse instead. */
describe('a book folder renamed between the listing and the read fails the strict walks closed (#5426)', () => {
  const MOVER_AUTHOR = 'Isolde Vanishwater';
  const MOVER_SERIES = 'Standalones';
  const MOVER_TITLE = 'Moving Day';
  const PROBE_VOICE_ID = 'scan-blind-moved-probe';
  let moverDir: string;

  beforeEach(() => {
    moverDir = writeBookOnDisk(workspaceRoot, MOVER_AUTHOR, MOVER_SERIES, MOVER_TITLE, 'book-moved-probe', [
      {
        id: 'narrator',
        name: 'Narrator',
        voiceId: PROBE_VOICE_ID,
        overrideTtsVoices: { coqui: { name: 'clone-z', provenance: 'cloned' } },
      },
    ]);
  });

  afterEach(() => {
    rmSync(join(workspaceRoot, 'books', MOVER_AUTHOR), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /* After the walk lists the series folder, rename the book folder out from
     under it: its state.json read then finds nothing. `fired()` is the control.
     `nth` picks which listing of the series folder triggers it: the fan-out lists
     it twice (its pre-pass, then the walk itself), so only the second can race
     the walk's own state.json read. */
  async function renameBookAfterListing(nth = 1) {
    const fs = await import('node:fs');
    const real = await vi.importActual<typeof import('node:fs')>('node:fs');
    const seriesDir = join(workspaceRoot, 'books', MOVER_AUTHOR, MOVER_SERIES);
    let listings = 0;
    let fired = false;
    vi.mocked(fs.readdirSync).mockImplementation(((p: string, o: never) => {
      const names = real.readdirSync(p, o);
      if (String(p) === seriesDir && ++listings === nth) {
        fired = true;
        renameSync(moverDir, join(seriesDir, 'Moved Away'));
      }
      return names;
    }) as unknown as typeof fs.readdirSync);
    return {
      undo: () => vi.mocked(fs.readdirSync).mockImplementation(real.readdirSync),
      fired: () => fired,
    };
  }

  it('hasClonedSlotAmongMatches rejects with ScanBlindError instead of answering "no clone"', async () => {
    const { ScanBlindError } = await import('../workspace/scan-blind.js');
    const { undo, fired } = await renameBookAfterListing();
    try {
      await expect(hasClonedSlotAmongMatches(PROBE_VOICE_ID, undefined)).rejects.toBeInstanceOf(ScanBlindError);
      expect(fired()).toBe(true);
    } finally {
      undo();
    }
  });

  it('findClonedVoiceIdsAmongMatches rejects with ScanBlindError instead of answering "no clones"', async () => {
    const { ScanBlindError } = await import('../workspace/scan-blind.js');
    const { undo, fired } = await renameBookAfterListing();
    try {
      await expect(findClonedVoiceIdsAmongMatches(undefined)).rejects.toBeInstanceOf(ScanBlindError);
      expect(fired()).toBe(true);
    } finally {
      undo();
    }
  });

  it('forEachMatchingCastCharacter, called directly, rejects instead of skipping the renamed book', async () => {
    const { ScanBlindError } = await import('../workspace/scan-blind.js');
    const { forEachMatchingCastCharacter } = await import('./voices.js');
    const { undo, fired } = await renameBookAfterListing(2);
    try {
      await expect(
        forEachMatchingCastCharacter(PROBE_VOICE_ID, undefined, (c) => ({ ...c })),
      ).rejects.toBeInstanceOf(ScanBlindError);
      expect(fired()).toBe(true);
    } finally {
      undo();
    }
  });

  it('a book move in flight as the two clone scans start fails them closed; a finished one does not', async () => {
    const { ScanBlindError } = await import('../workspace/scan-blind.js');
    const lock = await import('../workspace/book-op-lock.js');
    const { withBookLock } = await import('../workspace/book-lock.js');
    const bookId = 'book-moved-probe';
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const parked = withBookLock(bookId, () => gate);
    const move = lock.withBookOp(bookId, (b) =>
      lock.moveBookFolder(b, join(workspaceRoot, 'books', MOVER_AUTHOR, MOVER_SERIES, 'Moved Away'), (fresh) => fresh),
    );
    try {
      await vi.waitFor(() => expect(lock.bookMoveState().inFlight).toBe(1));
      await expect(hasClonedSlotAmongMatches(PROBE_VOICE_ID, undefined)).rejects.toBeInstanceOf(ScanBlindError);
      await expect(findClonedVoiceIdsAmongMatches(undefined)).rejects.toBeInstanceOf(ScanBlindError);
    } finally {
      release();
      await move.catch(() => undefined);
      await parked;
    }
    expect(lock.bookMoveState().inFlight).toBe(0);
    /* Control: the move is over, so the walk is whole again and sees the clone. */
    await expect(hasClonedSlotAmongMatches(PROBE_VOICE_ID, undefined)).resolves.toBe(true);
  });
});

/* #6243 — `voiceOwner` names the character whose row holds the card's Qwen
   voice. Each card here scans its borrower first, so a card that keeps the first
   row's answer fails. */
describe('GET /api/voices — voiceOwner (#6243)', () => {
  const OWNER_AUTHOR = 'Card Owner Author';
  const qwen = (name: string) => ({ qwen: { name } });

  const book = (title: string, characters: object[]) =>
    writeBookOnDisk(workspaceRoot, OWNER_AUTHOR, 'Card Owner Series', title, `owner_${title}`, characters);
  const ownerOf = (bookTitle: string, characterId: string, character: string) => ({
    bookId: `owner_${bookTitle}`,
    characterId,
    character,
  });

  beforeAll(() => {
    /* Borrower without a slot. */
    book('A1', [
      { id: 'bob', name: 'Bob', voiceId: 'own-a' },
      { id: 'own-a', name: 'Ana', voiceId: 'own-a', overrideTtsVoices: qwen('qwen-own-a') },
    ]);
    /* Borrower with its own slot, in another book: an old Assign left a title-only matchedFrom. */
    book('B1', [
      {
        id: 'bea',
        name: 'Bea',
        voiceId: 'own-b',
        matchedFrom: { bookTitle: 'B2' },
        overrideTtsVoices: qwen('qwen-bea'),
      },
    ]);
    book('B2', [{ id: 'own-b', name: 'Ben', voiceId: 'own-b', overrideTtsVoices: qwen('qwen-own-b') }]);
    /* The same in the owner's book. */
    book('C1', [
      { id: 'cal', name: 'Cal', voiceId: 'own-c', overrideTtsVoices: qwen('qwen-cal') },
      { id: 'own-c', name: 'Cyn', voiceId: 'own-c', overrideTtsVoices: qwen('qwen-own-c') },
    ]);
    /* A borrower with a slot against a row with a full link. */
    book('D1', [
      {
        id: 'dot',
        name: 'Dot',
        voiceId: 'own-d',
        matchedFrom: { bookTitle: 'D2' },
        overrideTtsVoices: qwen('qwen-dot'),
      },
    ]);
    book('D2', [
      {
        id: 'dee',
        name: 'Dee',
        voiceId: 'own-d',
        matchedFrom: { bookId: 'owner_gone', characterId: 'dee' },
        overrideTtsVoices: qwen('qwen-own-d'),
      },
    ]);
    /* No Qwen slot anywhere on the card. */
    book('E1', [{ id: 'eve', name: 'Eve', voiceId: 'own-e', overrideTtsVoices: { kokoro: { name: 'af_bella' } } }]);
  });

  /* A full link that is scanned before the row it links to: it shares that row's voice. */
  it.each([
    ['its slot saved', { overrideTtsVoices: qwen('qwen-own-f') }],
    ['no slot on disk', {}],
  ])('names the row a link points at, not the linked row with %s', async (_, slot) => {
    const link = { bookId: 'owner_F2', characterId: 'own-f' };
    book('F1', [{ id: 'fay', name: 'Fay', voiceId: 'own-f', matchedFrom: link, ...slot }]);
    book('F2', [{ id: 'own-f', name: 'Fern', voiceId: 'own-f', overrideTtsVoices: qwen('qwen-own-f') }]);
    expect((await card('own-f')).voiceOwner).toEqual(ownerOf('F2', 'own-f', 'Fern'));
  });

  /* The book a link names can be gone: then a row that holds the slot itself is the better owner. */
  it('names a linked row with a slot on disk over one that only takes it from its link', async () => {
    const chain = { bookId: 'owner_G2', characterId: 'gus' };
    book('G1', [{ id: 'gil', name: 'Gil', voiceId: 'own-g', matchedFrom: chain }]);
    book('G2', [
      {
        id: 'gus',
        name: 'Gus',
        voiceId: 'own-g',
        matchedFrom: { bookId: 'owner_gone', characterId: 'gus' },
        overrideTtsVoices: qwen('qwen-own-g'),
      },
    ]);
    expect((await card('own-g')).voiceOwner).toEqual(ownerOf('G2', 'gus', 'Gus'));
  });

  async function card(voiceId: string, engine = 'qwen') {
    const res = await request(app).get(`/api/voices?engine=${engine}`);
    expect(res.status).toBe(200);
    const found = (res.body.voices as Array<Record<string, unknown>>).filter((v) => v.id === voiceId);
    expect(found).toHaveLength(1);
    return found[0];
  }

  it('names the row with the voice, not a borrower without a slot', async () => {
    const v = await card('own-a');
    expect(v.character).toBe('Bob');
    expect(v.voiceOwner).toEqual(ownerOf('A1', 'own-a', 'Ana'));
  });

  it('names the owner over a borrower with its own slot, in another book', async () => {
    expect((await card('own-b')).voiceOwner).toEqual(ownerOf('B2', 'own-b', 'Ben'));
  });

  it("names the owner over a borrower with its own slot, in the owner's book", async () => {
    expect((await card('own-c')).voiceOwner).toEqual(ownerOf('C1', 'own-c', 'Cyn'));
  });

  it('names a row with a full link over a borrower with a slot', async () => {
    expect((await card('own-d')).voiceOwner).toEqual(ownerOf('D2', 'dee', 'Dee'));
  });

  it('has no voiceOwner when no row has a Qwen slot', async () => {
    expect(await card('own-e')).not.toHaveProperty('voiceOwner');
  });

  it('keeps voiceOwner under another engine', async () => {
    expect((await card('own-a', 'kokoro')).voiceOwner).toEqual(ownerOf('A1', 'own-a', 'Ana'));
  });

  it('does not send the internal ownerRank', async () => {
    expect(await card('own-a')).not.toHaveProperty('ownerRank');
    expect(await card('own-e')).not.toHaveProperty('ownerRank');
  });
});

/* #6259 — an Assign pins one row. A card merges every row with the same voiceId, so it must not
   hand one row's preset pick to the others. */
describe('GET /api/voices — preset picks of rows that share a voiceId (#6259)', () => {
  const AUTHOR_6259 = 'Preset Pick Author';
  const pin = (name: string) => ({ ttsEngine: 'kokoro', overrideTtsVoices: { kokoro: { name } } });

  const book = (series: string, title: string, characters: object[]) =>
    writeBookOnDisk(workspaceRoot, AUTHOR_6259, series, title, `pp_${title}`, characters);
  const eliza = (voiceId: string, extra: object = {}) => ({
    id: 'eliza',
    name: 'Eliza',
    voiceId,
    gender: 'female',
    ...extra,
  });
  const marcus = (voiceId: string, extra: object = {}) => ({
    id: 'marcus',
    name: 'Marcus',
    voiceId,
    gender: 'male',
    ...extra,
  });

  async function card(voiceId: string) {
    const res = await request(app).get('/api/voices?engine=kokoro');
    expect(res.status).toBe(200);
    const found = (res.body.voices as Array<Record<string, any>>).filter((v) => v.id === voiceId);
    expect(found).toHaveLength(1);
    return found[0];
  }

  afterAll(() => {
    rmSync(join(workspaceRoot, 'books', AUTHOR_6259), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });

  it('a pin on a linked row of a later book does not reach the card', async () => {
    book('S1', 'S1 One', [eliza('pp-linked')]);
    book('S1', 'S1 Two', [
      eliza('pp-linked', {
        ...pin('am_onyx'),
        matchedFrom: { bookId: 'pp_S1 One', characterId: 'eliza' },
      }),
    ]);
    const v = await card('pp-linked');
    expect(v.overrideTtsVoices?.kokoro).toBeUndefined();
    expect(v.overrideTtsVoice).toBeNull();
    expect(v.ttsVoice.name).not.toBe('am_onyx');
  });

  it('a card formed from the assigned row reads and carries that row pin', async () => {
    book('S2', 'A Sequel', [eliza('pp-first', pin('am_onyx'))]);
    book('S2', 'Z Book', [eliza('pp-first')]);
    const v = await card('pp-first');
    expect(v.ttsVoice.name).toBe('am_onyx');
    expect(v.overrideTtsVoices.kokoro.name).toBe('am_onyx');
  });

  it.each([
    ['Eliza first', 'S3', [eliza('pp-S3'), marcus('pp-S3', pin('am_onyx'))], undefined],
    ['Marcus first', 'S4', [marcus('pp-S4', pin('am_onyx')), eliza('pp-S4')], 'am_onyx'],
  ])('Marcus on the borrowed voiceId, %s: the card agrees with itself', async (_, s, rows, slot) => {
    book(s, `${s} Book`, rows);
    const v = await card(`pp-${s}`);
    expect(v.overrideTtsVoices?.kokoro?.name).toBe(slot);
    if (slot) expect(v.ttsVoice.name).toBe(slot);
    else expect(v.ttsVoice.name).not.toBe('am_onyx');
  });

  it('keeps the first row own pin when another row has another', async () => {
    book('S5', 'S5 Book', [eliza('pp-own', pin('bf_emma')), marcus('pp-own', pin('am_onyx'))]);
    const v = await card('pp-own');
    expect(v.ttsVoice.name).toBe('bf_emma');
    expect(v.overrideTtsVoices.kokoro.name).toBe('bf_emma');
  });

  it('still merges Qwen, cloned and My voices slots from a later row', async () => {
    const slots = {
      qwen: { name: 'qwen-pp' },
      coqui: { name: 'Mine', libraryUuid: 'lib-1', provenance: 'imported' },
    };
    book('S6', 'S6 Book', [eliza('pp-merge'), marcus('pp-merge', { overrideTtsVoices: slots })]);
    book('S7', 'S7 Book', [
      eliza('pp-clone'),
      marcus('pp-clone', { overrideTtsVoices: { coqui: { name: 'c', provenance: 'cloned' } } }),
    ]);
    expect((await card('pp-merge')).overrideTtsVoices).toEqual(slots);
    expect((await card('pp-clone')).overrideTtsVoices.coqui.provenance).toBe('cloned');
  });
});
