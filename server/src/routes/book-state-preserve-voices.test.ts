/* Durable guard regression — PUT /:bookId/state slice=cast must never strip a
   designed Qwen voice off a GENERATED character (the 2026-06-05 The Drowning Bell
   incident).

   A generated character stores its bespoke voice in `overrideTtsVoices.qwen`
   with NO `voiceId` (unlike a reused character). The srv-14 denormalise pass
   only fills voices for REUSED characters (it walks `matchedFrom`), so it can't
   protect a generated one. When the analysing→cast-confirm flow persisted a
   voiceless in-memory cast, the PUT overwrote cast.json and erased the designed
   voice. `preserveDesignedVoicesOnCastWrite` (wired ahead of the denormalise
   pass) fills the dropped voice-design fields from the on-disk character.

   Kept in its own fast-tier file (NOT book-state.test.ts, pinned slow) so the
   fixture setup doesn't compound the slow-run hook-timeout pressure. */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type Express } from 'express';
import request from 'supertest';

/* #1981 — hoisted `vi.mock` (NOT a runtime `vi.spyOn`) so the race test at
   the bottom of this file can deterministically intercept book-state.ts's
   OWN `readJson` call (bound at book-state.ts's own module-load time,
   before any runtime spy could attach to it). Defaults to a plain
   passthrough — every other test in this file behaves exactly as if this
   mock weren't here — so only the one race test below overrides
   `mockImplementation` for the duration of its own `it`, then restores it. */
vi.mock('../workspace/state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-io.js')>();
  return { ...actual, readJson: vi.fn(actual.readJson) };
});

/* #3773 — passthrough `vi.mock` of cast-lock so the cast-lock-alone race test
   can count `withCastLock` entries for the book (the premise pin: the second
   writer reached the cast lock while the route was parked inside it). */
vi.mock('../workspace/cast-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/cast-lock.js')>();
  return { ...actual, withCastLock: vi.fn(actual.withCastLock) };
});

const AUTHOR = 'Preserve Author';
const SERIES = 'Preserve Series';
const TITLE = 'Only Book';

let workspaceRoot: string;
let app: Express;
let bookId: string;
let bookDir: string;

function writeBook(dir: string, id: string, characters: unknown[]): void {
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    join(dir, '.audiobook', 'state.json'),
    JSON.stringify({
      bookId: id,
      manuscriptId: `m_${TITLE}`,
      title: TITLE,
      author: AUTHOR,
      series: SERIES,
      seriesPosition: 1,
      isStandalone: false,
      manuscriptFile: 'manuscript.txt',
      castConfirmed: true,
      chapters: [{ id: 1, title: 'Chapter 1', slug: 'chapter-one' }],
      coverGradient: ['#000', '#fff'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(dir, 'manuscript.txt'), 'placeholder');
  writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters }));
}

function onDiskCast(): { characters: Array<Record<string, unknown> & { id: string }> } {
  return JSON.parse(readFileSync(join(bookDir, '.audiobook', 'cast.json'), 'utf8'));
}

beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), 'audiobook-preserve-voices-test-'));
  process.env.WORKSPACE_DIR = workspaceRoot;

  const { bookStateRouter } = await import('./book-state.js');
  const { makeBookId } = await import('../workspace/paths.js');
  bookId = makeBookId(AUTHOR, SERIES, TITLE);
  bookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, TITLE);

  /* Berrin — a GENERATED character (no voiceId): her designed voice lives
     only in overrideTtsVoices.qwen. */
  writeBook(bookDir, bookId, [
    {
      id: 'berrin',
      name: 'Berrin',
      role: 'minor',
      color: '#abc',
      voiceState: 'generated',
      ttsEngine: 'qwen',
      overrideTtsVoices: { qwen: { name: 'qwen-berrin' } },
      voiceStyle: 'a wry, steady woman',
    },
  ]);

  app = express();
  app.use(express.json());
  app.use('/api/books', bookStateRouter);
});

afterAll(() => {
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

describe('book-state PUT cast — designed-voice preservation (durable strip guard)', () => {
  it('preserves a generated character\'s designed voice when the UI sends a voiceless cast', async () => {
    /* The strip payload: the cast-confirm flow re-derived the roster and lost
       Berrin's voice fields entirely. */
    const incoming = {
      slice: 'cast',
      patch: {
        characters: [{ id: 'berrin', name: 'Berrin', role: 'minor', color: '#abc', voiceState: 'generated' }],
      },
    };
    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send(incoming);
    expect(res.status).toBe(200);

    const berrin = onDiskCast().characters.find((c) => c.id === 'berrin')!;
    expect(berrin.overrideTtsVoices).toEqual({ qwen: { name: 'qwen-berrin' } });
    expect(berrin.ttsEngine).toBe('qwen');
    expect(berrin.voiceStyle).toBe('a wry, steady woman');
  });

  /* [#1899] — a wholesale cast PUT must never let a client restamp
     voiceUuid or plant a foreign clone-engine storage key with no consent
     check. Berrin has no clone/library voice at all on disk today; the
     attack tries to both restamp her voiceUuid AND assign a coqui slot
     shaped like a real cloned voice's storage key in one request. */
  it('[#1899] rejects a wholesale write that restamps voiceUuid and plants a foreign coqui clone key', async () => {
    const incoming = {
      slice: 'cast',
      patch: {
        characters: [
          {
            id: 'berrin',
            name: 'Berrin',
            role: 'minor',
            color: '#abc',
            voiceState: 'generated',
            voiceUuid: 'attacker-supplied-uuid',
            overrideTtsVoices: {
              qwen: { name: 'qwen-berrin' },
              coqui: { name: 'xtts-victim-uuid', libraryUuid: 'victim-uuid', provenance: 'cloned' },
            },
          },
        ],
      },
    };
    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send(incoming);
    /* GATE 2 (owner-directed) — a deliberate consent refusal is a 409, not
       the 500 this originally returned: a client's retry/telemetry logic must
       be able to tell "we refused you" from "we broke". */
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/doesn't match/);

    /* Nothing was written — Berrin's on-disk record is untouched, no
       voiceUuid and no foreign coqui slot. */
    const berrin = onDiskCast().characters.find((c) => c.id === 'berrin')!;
    expect(berrin.voiceUuid).toBeUndefined();
    expect(berrin.overrideTtsVoices).toEqual({ qwen: { name: 'qwen-berrin' } });
  });

  it('lets a deliberate re-design overwrite the on-disk voice (incoming wins)', async () => {
    const incoming = {
      slice: 'cast',
      patch: {
        characters: [
          {
            id: 'berrin',
            name: 'Berrin',
            role: 'minor',
            color: '#abc',
            voiceState: 'generated',
            ttsEngine: 'qwen',
            overrideTtsVoices: { qwen: { name: 'qwen-berrin-v2' } },
          },
        ],
      },
    };
    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send(incoming);
    expect(res.status).toBe(200);

    const berrin = onDiskCast().characters.find((c) => c.id === 'berrin')!;
    expect(berrin.overrideTtsVoices).toEqual({ qwen: { name: 'qwen-berrin-v2' } });
  });
});

/* [GATE 2 C-B1] — the erase/replace half of #1899, driven end to end through
   the real route rather than the guard function alone, because the defect was
   that the route's guard CHAIN let it through: `rejectForeignCloneKeys` only
   inspects what a write adds, and `preserveDesignedVoicesOnCastWrite` only
   restores a wholly-absent map, so a present map that dropped or overwrote a
   cloned slot got a 2xx and landed on disk.

   Its own book (and its own cast fixture) so it can't disturb the
   order-dependent describe above, which rewrites the shared book's cast on
   every request. */
describe('book-state PUT cast — a cloned slot survives a wholesale write (C-B1)', () => {
  const CLONE_TITLE = 'Clone Book';
  const clonedSlot = { name: 'xtts-real-person', libraryUuid: 'lib-123', provenance: 'cloned' };
  let cloneBookId: string;
  let cloneBookDir: string;

  function cloneCast(): { characters: Array<Record<string, unknown> & { id: string }> } {
    return JSON.parse(readFileSync(join(cloneBookDir, '.audiobook', 'cast.json'), 'utf8'));
  }

  function seedCast(): void {
    writeBook(cloneBookDir, cloneBookId, [
      {
        id: 'wren',
        name: 'Wren',
        role: 'major',
        color: '#abc',
        voiceState: 'generated',
        ttsEngine: 'coqui',
        overrideTtsVoices: { coqui: { ...clonedSlot } },
      },
    ]);
  }

  beforeAll(async () => {
    const { makeBookId } = await import('../workspace/paths.js');
    cloneBookId = makeBookId(AUTHOR, SERIES, CLONE_TITLE);
    cloneBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, CLONE_TITLE);
  });

  beforeEach(() => seedCast());

  it('[C-B1] restores the cloned slot when the incoming map omits it, and still 204s', async () => {
    /* The stale-tab shape: the client sends a present map that simply
       doesn't carry the coqui slot the assign route wrote. */
    const res = await request(app)
      .put(`/api/books/${cloneBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({
        slice: 'cast',
        patch: {
          characters: [
            {
              id: 'wren',
              name: 'Wren',
              role: 'major',
              color: '#abc',
              voiceState: 'generated',
              overrideTtsVoices: { qwen: { name: 'qwen-wren' } },
            },
          ],
        },
      });
    expect(res.status).toBe(200);

    const wren = cloneCast().characters.find((c) => c.id === 'wren')!;
    /* The marker is still on disk — this is the assertion the defect broke.
       The rest of the write (the qwen slot) landed as sent. */
    expect(wren.overrideTtsVoices).toEqual({ qwen: { name: 'qwen-wren' }, coqui: clonedSlot });
  });

  it('[C-B1] refuses with 409 when the write replaces the cloned slot with a catalogue voice', async () => {
    const res = await request(app)
      .put(`/api/books/${cloneBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({
        slice: 'cast',
        patch: {
          characters: [
            {
              id: 'wren',
              name: 'Wren',
              role: 'major',
              color: '#abc',
              voiceState: 'generated',
              overrideTtsVoices: { coqui: { name: 'Ana Florence' } },
            },
          ],
        },
      });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/consented cloned voice/);

    /* Refused means nothing persisted — not "persisted then patched back". */
    const wren = cloneCast().characters.find((c) => c.id === 'wren')!;
    expect(wren.overrideTtsVoices).toEqual({ coqui: clonedSlot });
  });

  it('[C-B1] still accepts an unchanged round-trip of the same cloned slot', async () => {
    const res = await request(app)
      .put(`/api/books/${cloneBookId}/state`)
      .set('Content-Type', 'application/json')
      .send({
        slice: 'cast',
        patch: {
          characters: [
            {
              id: 'wren',
              name: 'Wren',
              role: 'major',
              color: '#abc',
              voiceState: 'generated',
              description: 'edited',
              overrideTtsVoices: { coqui: { ...clonedSlot } },
            },
          ],
        },
      });
    expect(res.status).toBe(200);

    const wren = cloneCast().characters.find((c) => c.id === 'wren')!;
    expect(wren.overrideTtsVoices).toEqual({ coqui: clonedSlot });
    expect(wren.description).toBe('edited'); // ordinary cast edits still flow
  });
});

/* #1981 — book-state.ts's cast slice writes `body.patch` wholesale and is
   last-writer-wins BY CONTRACT, so "two PUTs, different characters, both
   survive" is the wrong shape to test here (it stays red even after the
   lock — Task 11 reasons the same thing for its own site). What the lock
   actually protects is the clone-consent guards inside `preserveDesignedVoices`
   (this file's whole point, see the header comment above): a cast PUT whose
   patch omits a character's `overrideTtsVoices`, raced against
   POST /voice-library/:voiceUuid/assign planting one on the SAME character.
   Unlocked, the PUT's `preserveDesignedVoices` read can land BEFORE assign's
   write, so `preserveDesignedVoicesOnCastWrite`'s existingChars snapshot has
   nothing to restore — the PUT's later write (still using that stale
   snapshot) overwrites cast.json with no override, silently erasing the one
   assign just planted. Locked, the PUT's read is inside the same cast lock
   assign takes, so it either fully precedes or fully follows assign's own
   write — never straddles it. */
describe('book-state PUT cast — #1981 race: stale cast PUT vs concurrent /assign', () => {
  const RACE_TITLE = 'Race Assign Book';
  const RACE_VOICE_UUID = 'race-voice-1';
  let raceBookId: string;
  let raceBookDir: string;
  let vl: typeof import('../workspace/voice-library.js');

  function raceCast(): { characters: Array<Record<string, unknown> & { id: string }> } {
    return JSON.parse(readFileSync(join(raceBookDir, '.audiobook', 'cast.json'), 'utf8'));
  }

  beforeAll(async () => {
    const [{ makeBookId }, { voiceLibraryRouter }, voiceLibMod] = await Promise.all([
      import('../workspace/paths.js'),
      import('./voice-library.js'),
      import('../workspace/voice-library.js'),
    ]);
    vl = voiceLibMod;
    raceBookId = makeBookId(AUTHOR, SERIES, RACE_TITLE);
    raceBookDir = join(workspaceRoot, 'books', AUTHOR, SERIES, RACE_TITLE);
    /* Same shared `app` the rest of this file uses — voice-library only
       answers under /api/voice-library, so this can't shadow the book-state
       routes the other describes exercise. */
    app.use('/api/voice-library', voiceLibraryRouter);
  });

  beforeEach(async () => {
    writeBook(raceBookDir, raceBookId, [
      { id: 'nova', name: 'Nova', role: 'minor', color: '#abc', voiceState: 'generated' },
    ]);
    await vl.writeEntry({
      voiceUuid: RACE_VOICE_UUID,
      name: 'Race Voice',
      provenance: 'imported',
      tags: [],
      pinned: false,
      engines: {},
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  });

  /* This pairing (a bespoke book-state PUT vs. the much heavier /assign route
     — readEntry + consent checks + findBookByBookId before it ever touches
     cast.json) has asymmetric preambles, so a bare `Promise.all` of two
     supertest calls doesn't reliably straddle the two writes the way the
     self-vs-self races elsewhere in this sweep do (those keep both sides'
     preambles symmetric — see cast-series-patch's and cast-aliases' race
     tests — which isn't an option for two different ROUTES). Instead,
     deterministically SCRIPT the interleaving: intercept the first `readJson`
     call against this book's cast.json (PUT's own, inside
     `preserveDesignedVoices`) and hold its resolution open behind a
     manually-released gate — real bytes are read now (so PUT's read
     genuinely happens-before /assign's write, matching the bug's
     precondition), only the JS-visible resolution is delayed. /assign then
     gets a generous, one-directional head start to either complete fully
     (unlocked — the bug window) or queue behind PUT's held lock (locked —
     the fix): either way the outcome doesn't depend on tuning a tight timing
     window, only on "long enough", which a generous setTimeout satisfies
     without flaking.

     supertest requests are LAZY — `request(app).post(...)` does not actually
     dispatch until the Test object is awaited/`.then()`'d (see the repo's own
     `r_supertest_request` note). Merely constructing `assignPromise` and
     holding it in a variable does NOT start it; a `.catch(() => {})` right
     after construction forces real dispatch now, decoupled from when the
     result is actually awaited below — without it, /assign's request doesn't
     even reach the network until the final `Promise.all`, by which point the
     gate has long since released and there is nothing left to race.

     [#2215] Waiting for PUT to *reach* the intercepted read used to be a
     fixed ~20ms wall-clock sleep followed by `expect(intercepted).toBe(true)`
     — a guess at how long PUT "should" take to get there, which is not a
     synchronisation primitive: under load (parallel vitest workers, a
     concurrent GPU job, a cold import) PUT can still be short of the
     interceptor when the sleep elapses, and the assertion goes red on
     ordering alone rather than on the behaviour under test. `interceptedSignal`
     replaces the guess with the real happens-before edge: the mock itself
     resolves it the instant PUT's readJson call reaches the interceptor, so
     the await returns as soon as that is true and no sooner — deterministic
     regardless of machine load.

     #3773 — Route-vs-route coverage only: the PUT and /assign both hold
     `book-op:<bookId>` (#3711), which by itself serialises them, so this
     stays green with a no-op cast lock; it does NOT prove the cast lock (the
     "#3773 — cast lock alone" test below does). It pins that the real stack,
     as wired, keeps the planted voice. */
  it('#1981 — a stale cast PUT does not erase a concurrently /assign-planted voice (end-to-end through book-op AND the cast lock)', async () => {
    const stateIo = await import('../workspace/state-io.js');
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    const { castJsonPath } = await import('../workspace/paths.js');
    const raceCastPath = castJsonPath(raceBookDir);
    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    let intercepted = false;
    let signalIntercepted!: () => void;
    const interceptedSignal = new Promise<void>((resolve) => {
      signalIntercepted = resolve;
    });
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (!intercepted && path === raceCastPath) {
        intercepted = true;
        const value = await actual.readJson(path); // real read, now — happens-before /assign's write
        /* Signalled AFTER the real read, not at interceptor entry (PR #2232
           review, finding 1). The invariant this edge exists to establish is
           "PUT's read genuinely happens-before /assign's write" — resolving on
           entry would release /assign while the read was still pending, which
           is harmless while the route holds withCastLock but gives the
           lock-removed mutation strictly LESS slack than the 20ms sleep did.
           Signal what the comment actually claims. */
        signalIntercepted();
        await gate; // hold the RESOLUTION open until released below
        return value;
      }
      return actual.readJson(path);
    });

    let resPut: request.Response;
    let resAssign: request.Response;
    try {
      const putPromise = request(app)
        .put(`/api/books/${raceBookId}/state`)
        .set('Content-Type', 'application/json')
        .send({
          slice: 'cast',
          patch: {
            characters: [
              { id: 'nova', name: 'Nova', role: 'minor', color: '#abc', voiceState: 'generated' },
            ],
          },
        });
      putPromise.catch(() => {}); // force dispatch now (see header comment)
      // Let PUT reach (and get stuck behind) the intercepted read.
      await interceptedSignal;
      expect(intercepted).toBe(true);

      const assignPromise = request(app)
        .post(`/api/voice-library/${RACE_VOICE_UUID}/assign`)
        .send({ bookId: raceBookId, characterId: 'nova' });
      assignPromise.catch(() => {}); // force dispatch now (see header comment)
      // Generous head start: completes fully when unlocked, queues harmlessly
      // behind PUT's held lock when locked. Not a tight window either way.
      await new Promise((r) => setTimeout(r, 50));

      released();
      [resPut, resAssign] = await Promise.all([putPromise, assignPromise]);
    } finally {
      // Not `mockRestore()` — this is a `vi.fn()` wrapper (from the hoisted
      // `vi.mock` factory above), not a `vi.spyOn` spy, so restore its
      // default passthrough behaviour explicitly.
      spy.mockImplementation(actual.readJson);
    }
    expect(resPut.status).toBe(200);
    expect(resAssign.status).toBe(200);

    const nova = raceCast().characters.find((c) => c.id === 'nova')!;
    expect((nova.overrideTtsVoices as Record<string, { name: string }> | undefined)?.qwen?.name).toBe(
      `qwen-${RACE_VOICE_UUID}`,
    );
  });

  /* #3773 — cast-lock-alone proof for the cast PUT. The route-level race above
     is NOT cast-lock proof: both handlers hold `book-op:<bookId>` (#3711),
     which serialises them on its own, so it stays green with `withCastLock`
     replaced by a no-op (confirmed: no-op cast lock green; no-op cast lock AND
     book-op red). Here the real PUT is parked at its in-lock cast.json read
     (inside `preserveDesignedVoices`) while the second writer,
     `persistEmotionVariant` (cast lock, NO book-op), plants an
     `overrideTtsVoices.qwen` variant on the SAME character. Invariant: the
     PUT's read+write is one cast-lock hold, so the planted override is either
     fully before it (restored by the guard) or fully after it — never erased
     by the PUT's stale snapshot. */
  it('#3773 — cast lock alone: a stale cast PUT does not erase an override planted by a cast-lock-only writer', async () => {
    const stateIo = await import('../workspace/state-io.js');
    const actual = await vi.importActual<typeof import('../workspace/state-io.js')>(
      '../workspace/state-io.js',
    );
    const { castJsonPath } = await import('../workspace/paths.js');
    const { persistEmotionVariant } = await import('./qwen-voice.js');
    const raceCastPath = castJsonPath(raceBookDir);
    const castLock = await import('../workspace/cast-lock.js');
    const castLockEntries = () =>
      vi.mocked(castLock.withCastLock).mock.calls.filter(([dir]) => dir === raceBookDir).length;
    const entriesBefore = castLockEntries();
    let released!: () => void;
    const gate = new Promise<void>((resolve) => {
      released = resolve;
    });
    let intercepted = false;
    let castReads = 0;
    let signalIntercepted!: () => void;
    const interceptedSignal = new Promise<void>((resolve) => {
      signalIntercepted = resolve;
    });
    /* The PUT's FIRST cast.json read is the in-lock one (inside
       `preserveDesignedVoices`): hold its resolution open behind the gate.
       Every cast.json read is counted, so the test can show the PUT was the
       only reader when it parked. */
    const spy = vi.mocked(stateIo.readJson).mockImplementation(async (path: string) => {
      if (path === raceCastPath) castReads += 1;
      if (path !== raceCastPath || intercepted) return actual.readJson(path);
      intercepted = true;
      const value = await actual.readJson(path); // real bytes, now — happens-before the second writer's write
      signalIntercepted();
      await gate;
      return value;
    });

    let resPut: request.Response;
    let second: unknown;
    let putPromise: request.Test | undefined;
    let secondPromise: Promise<unknown> | undefined;
    let hangTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      putPromise = request(app)
        .put(`/api/books/${raceBookId}/state`)
        .set('Content-Type', 'application/json')
        .send({
          slice: 'cast',
          patch: {
            characters: [
              { id: 'nova', name: 'Nova', role: 'minor', color: '#abc', voiceState: 'generated' },
            ],
          },
        });
      putPromise.catch(() => {}); // supertest is lazy — force real dispatch now
      await Promise.race([
        interceptedSignal,
        new Promise<never>((_, rej) => {
          hangTimer = setTimeout(
            () => rej(new Error('HANG: cast PUT never reached its in-lock cast.json read')),
            8_000,
          );
        }),
      ]);
      clearTimeout(hangTimer);
      expect(intercepted).toBe(true);
      expect(castReads).toBe(1); // only the parked PUT read so far

      secondPromise = persistEmotionVariant(raceBookDir, 'nova', 'angry', 'qwen-nova__angry');
      secondPromise.catch(() => {}); // force dispatch now
      // Generous head start: completes fully when unlocked (the bug window)
      // or queues behind the PUT's still-held lock when locked.
      await new Promise((r) => setTimeout(r, 50));
      /* Premise pin: the PUT's entry plus the second writer's own means the
         second writer reached the cast lock while the PUT was parked inside
         it. A book-op span before the lock leaves this at 1 — a read count
         cannot show that (the writer's lock-free early-out read comes
         first). */
      expect(castLockEntries() - entriesBefore).toBeGreaterThanOrEqual(2);

      released();
      [resPut, second] = await Promise.all([putPromise, secondPromise]);
    } finally {
      clearTimeout(hangTimer);
      released(); // idempotent — a throw above still releases the held read
      spy.mockImplementation(actual.readJson);
      await Promise.allSettled([putPromise, secondPromise]);
    }
    expect(resPut.status).toBe(200);
    expect(second).toBe('applied');

    const nova = raceCast().characters.find((c) => c.id === 'nova')!;
    const qwen = (nova.overrideTtsVoices as
      | { qwen?: { variants?: Record<string, { name: string }> } }
      | undefined)?.qwen;
    expect(qwen?.variants?.angry).toEqual({ name: 'qwen-nova__angry' });
  });
});

/* #2166 — the cast PUT is not a writer of notLinkedTo. persistence-middleware
   fires this PUT on nine ordinary cast actions carrying the whole redux
   roster, and cast-slice's `existing.notLinkedTo ?? inc.notLinkedTo` merge
   makes redux's array win — so without the server-owned pass a stale client
   re-PUTs edges the reconciliation just repaired. */
describe('book-state PUT cast — notLinkedTo is server-owned', () => {
  const seedCast = () =>
    writeBook(bookDir, bookId, [
      {
        id: 'mairin',
        name: 'Mairin',
        role: 'character',
        color: '#abc',
        notLinkedTo: [{ bookId, characterId: 'm2' }],
      },
    ]);

  beforeEach(() => seedCast());

  it('[P7] ignores a client-mutated notLinkedTo and keeps the on-disk value', async () => {
    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({
        slice: 'cast',
        patch: {
          characters: [
            {
              id: 'mairin',
              name: 'Mairin',
              role: 'character',
              color: '#abc',
              notLinkedTo: [{ bookId, characterId: 'HIJACK' }],
            },
          ],
        },
      });
    expect(res.status).toBe(200);

    const mairin = onDiskCast().characters.find((c) => c.id === 'mairin')!;
    expect(mairin.notLinkedTo).toEqual([{ bookId, characterId: 'm2' }]);
  });

  it('[P8] still persists every other field the same PUT carried', async () => {
    /* The collateral-freeze check: a pass that froze the WHOLE character
       would satisfy [P7] and be badly wrong. */
    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({
        slice: 'cast',
        patch: {
          characters: [
            {
              id: 'mairin',
              name: 'Mairin Renamed',
              role: 'lead',
              color: '#def',
              notLinkedTo: [{ bookId, characterId: 'HIJACK' }],
            },
          ],
        },
      });
    expect(res.status).toBe(200);

    const mairin = onDiskCast().characters.find((c) => c.id === 'mairin')!;
    expect(mairin.name).toBe('Mairin Renamed');
    expect(mairin.role).toBe('lead');
    expect(mairin.color).toBe('#def');
    expect(mairin.notLinkedTo).toEqual([{ bookId, characterId: 'm2' }]);
  });

  it('[P9] a repaired edge survives the next unrelated cast PUT', async () => {
    /* The oscillation the spec's review round found. Without Task 4, redux's
       `existing.notLinkedTo ?? inc.notLinkedTo` merge means the next ordinary
       cast edit re-PUTs the stale array and silently undoes the repair —
       which would make Task 3's reconciliation a coin-flip against the
       client rather than a fix. */
    const { reconcileRejectEdgesOnDisk } = await import('./analysis.js');

    // The stranded state: a same-book edge with NO rejectedPairs entry.
    expect(onDiskCast().characters[0].notLinkedTo).toEqual([{ bookId, characterId: 'm2' }]);

    await reconcileRejectEdgesOnDisk(bookDir, bookId, () => {});
    expect(onDiskCast().characters[0].notLinkedTo).toEqual([]);

    // What a client that hydrated BEFORE the repair would send next.
    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({
        slice: 'cast',
        patch: {
          characters: [
            {
              id: 'mairin',
              name: 'Mairin Renamed',
              role: 'character',
              color: '#abc',
              notLinkedTo: [{ bookId, characterId: 'm2' }],
            },
          ],
        },
      });
    expect(res.status).toBe(200);

    const mairin = onDiskCast().characters.find((c) => c.id === 'mairin')!;
    expect(mairin.notLinkedTo).toEqual([]);
    expect(mairin.name).toBe('Mairin Renamed');
  });
});

describe('book-state PUT state — titleSynthesized survives the chapters replace (#3628)', () => {
  it('keeps the server-only flag when the client sends chapters without it', async () => {
    const statePath = join(bookDir, '.audiobook', 'state.json');
    const onDisk = JSON.parse(readFileSync(statePath, 'utf8'));
    onDisk.chapters = [{ id: 1, title: 'Chapter 1', slug: 'chapter-one', titleSynthesized: true }];
    writeFileSync(statePath, JSON.stringify(onDisk));

    const res = await request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'state', patch: { chapters: [{ id: 1, title: 'Chapter 1', slug: 'chapter-one' }] } });
    expect(res.status).toBe(200);

    const after = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(after.chapters[0].titleSynthesized).toBe(true);
  });
});

/* #3992 — `declinedVoiceFrom` ("Don't reuse") is server-owned like notLinkedTo:
   the redux row never carries it, so a routine autosave must not erase it, and a
   client cannot forge one. */
describe('book-state PUT cast — declinedVoiceFrom is server-owned (#3992)', () => {
  const char = (extra: Record<string, unknown> = {}) => ({
    id: 'mairin',
    name: 'Mairin',
    role: 'character',
    color: '#abc',
    ...extra,
  });
  const put = (characters: object[]) =>
    request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'cast', patch: { characters } });

  it('keeps the on-disk marker when the client omits it (the autosave that follows declineMatch)', async () => {
    writeBook(bookDir, bookId, [char({ declinedVoiceFrom: ['earlier-book'] })]);
    const res = await put([char({ name: 'Mairin Renamed' })]);
    expect(res.status).toBe(200);
    const mairin = onDiskCast().characters.find((c) => c.id === 'mairin')!;
    expect(mairin.declinedVoiceFrom).toEqual(['earlier-book']);
    expect(mairin.name).toBe('Mairin Renamed');
  });

  it('ignores a client-forged or client-cleared marker', async () => {
    writeBook(bookDir, bookId, [char({ declinedVoiceFrom: ['earlier-book'] })]);
    await put([char({ declinedVoiceFrom: ['HIJACK'] })]);
    expect(onDiskCast().characters[0].declinedVoiceFrom).toEqual(['earlier-book']);
    await put([char({ declinedVoiceFrom: [] })]);
    expect(onDiskCast().characters[0].declinedVoiceFrom).toEqual(['earlier-book']);
  });

  it('cannot plant a marker on a row that has none', async () => {
    writeBook(bookDir, bookId, [char()]);
    await put([char({ declinedVoiceFrom: ['HIJACK'], declinedVoiceUuids: ['HIJACK'] })]);
    expect(onDiskCast().characters[0].declinedVoiceFrom).toBeUndefined();
    expect(onDiskCast().characters[0].declinedVoiceUuids).toBeUndefined();
  });

  it('keeps the declined voice uuids the same way (pass-2 V)', async () => {
    writeBook(bookDir, bookId, [char({ declinedVoiceFrom: ['earlier-book'], declinedVoiceUuids: ['u_shared'] })]);
    await put([char({ name: 'Renamed' })]);
    expect(onDiskCast().characters[0].declinedVoiceUuids).toEqual(['u_shared']);
    await put([char({ declinedVoiceUuids: ['HIJACK'] })]);
    expect(onDiskCast().characters[0].declinedVoiceUuids).toEqual(['u_shared']);
    await put([char({ declinedVoiceUuids: [] })]);
    expect(onDiskCast().characters[0].declinedVoiceUuids).toEqual(['u_shared']);
  });
});

/* #6283 — `sharedVoiceId` is server-owned: the cast save takes it from disk. */
describe('book-state PUT cast — sharedVoiceId is server-owned (#6283)', () => {
  const char = (extra: Record<string, unknown> = {}) => ({
    id: 'wren-sparrow',
    name: 'Wren Sparrow',
    role: 'character',
    color: '#abc',
    voiceId: 'wren',
    ...extra,
  });
  const put = (characters: object[]) =>
    request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'cast', patch: { characters } });

  it('keeps the on-disk mark when the client omits it', async () => {
    writeBook(bookDir, bookId, [char({ sharedVoiceId: 'wren' })]);
    const res = await put([char({ name: 'Renamed' })]);
    expect(res.status).toBe(200);
    expect(onDiskCast().characters[0]).toMatchObject({ name: 'Renamed', sharedVoiceId: 'wren' });
  });

  it.each(['HIJACK', '', null])('ignores a client that changes or clears the mark (%j)', async (value) => {
    writeBook(bookDir, bookId, [char({ sharedVoiceId: 'wren' })]);
    const res = await put([char({ sharedVoiceId: value })]);
    expect(res.status).toBe(200);
    expect(onDiskCast().characters[0].sharedVoiceId).toBe('wren');
  });

  it('cannot add a mark to a row that has none', async () => {
    writeBook(bookDir, bookId, [char()]);
    const res = await put([char({ sharedVoiceId: 'wren' })]);
    expect(res.status).toBe(200);
    expect(onDiskCast().characters[0]).not.toHaveProperty('sharedVoiceId');
  });

  it.each([undefined, 'HIJACK', '', null])(
    'keeps the on-disk ownVoiceId whatever the client sends (%j)',
    async (value) => {
      writeBook(bookDir, bookId, [char({ ownVoiceId: 'wren' })]);
      const res = await put([char({ ownVoiceId: value })]);
      expect(res.status).toBe(200);
      expect(onDiskCast().characters[0].ownVoiceId).toBe('wren');
    },
  );

  it('cannot add ownVoiceId to a row that has none', async () => {
    writeBook(bookDir, bookId, [char()]);
    const res = await put([char({ ownVoiceId: 'wren' })]);
    expect(res.status).toBe(200);
    expect(onDiskCast().characters[0]).not.toHaveProperty('ownVoiceId');
  });
});

/* #6608 — `linkedVoice` is server-owned too, and a row the disk lacks loses the client's one. */
describe('book-state PUT cast — linkedVoice is server-owned (#6608)', () => {
  const MARK = {
    from: { bookId: 'b0', characterId: 'wren' },
    voiceUuid: 'u_wren',
    ttsEngine: 'qwen' as const,
    voiceStyle: 'warm, earnest',
    slots: { qwen: { name: 'qwen-u_wren' }, kokoro: { name: 'af_heart' } },
  };
  const wren = (extra: Record<string, unknown> = {}) => ({
    ...{
      id: 'wren',
      name: 'Wren',
      role: 'character',
      color: '#abc',
      voiceUuid: 'u_wren',
      ttsEngine: 'qwen',
      voiceStyle: 'warm, earnest',
      matchedFrom: { bookId: 'b0', characterId: 'wren', bookTitle: 'One', confidence: 1 },
      overrideTtsVoices: { qwen: { name: 'qwen-u_wren' }, kokoro: { name: 'af_heart' } },
    },
    ...extra,
  });
  const put = (characters: object[]) =>
    request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'cast', patch: { characters } });

  it('keeps the on-disk mark when the client omits it', async () => {
    writeBook(bookDir, bookId, [wren({ linkedVoice: MARK })]);
    const res = await put([wren({ name: 'Renamed' })]);
    expect(res.status).toBe(200);
    expect(onDiskCast().characters[0].name).toBe('Renamed');
    expect(onDiskCast().characters[0].linkedVoice).toEqual(MARK);
  });

  it.each([{ from: { bookId: 'b9', characterId: 'bob' } }, null, {}])(
    'ignores a client that changes or clears the mark (%j)',
    async (value) => {
      writeBook(bookDir, bookId, [wren({ linkedVoice: MARK })]);
      const res = await put([wren({ linkedVoice: value })]);
      expect(res.status).toBe(200);
      expect(onDiskCast().characters[0].linkedVoice).toEqual(MARK);
    },
  );

  it('cannot add a mark to a row that has none', async () => {
    writeBook(bookDir, bookId, [wren()]);
    const res = await put([wren({ linkedVoice: MARK })]);
    expect(res.status).toBe(200);
    expect(onDiskCast().characters[0]).not.toHaveProperty('linkedVoice');
  });

  it.each([
    ['beside other rows', [{ id: 'bob', name: 'Bob', role: 'character', color: '#abc' }]],
    ['and the cast on disk is empty', []],
  ])('cannot add a mark on a new row %s', async (_label, onDisk) => {
    writeBook(bookDir, bookId, onDisk);
    const res = await put([wren({ linkedVoice: MARK })]);
    expect(res.status).toBe(200);
    expect(onDiskCast().characters[0].id).toBe('wren');
    expect(onDiskCast().characters[0]).not.toHaveProperty('linkedVoice');
  });
});

/* #3992 pass-3 — a fork drops the forked row's qwen `variants` on disk, but the
   redux row the client still holds carries them. The whole-roster cast PUT must
   not write them back under the NEW uuid (the render key `qwen-<new>__<emotion>`
   has no `.pt`, so every such line fails at synth). */
describe('book-state PUT cast — a forked row’s dropped variants stay dropped (#3992 pass 3)', () => {
  const stale = (extra: Record<string, unknown> = {}) => ({
    id: 'wren',
    name: 'Wren',
    role: 'character',
    color: '#abc',
    voiceUuid: 'u_shared',
    overrideTtsVoices: {
      qwen: { name: 'qwen-u_shared', variants: { angry: { name: 'qwen-u_shared__angry' } } },
    },
    ...extra,
  });
  const forked = (qwen: Record<string, unknown>) => ({
    id: 'wren',
    name: 'Wren',
    role: 'character',
    color: '#abc',
    voiceUuid: 'u_forked',
    overrideTtsVoices: { qwen },
  });
  const put = (characters: object[]) =>
    request(app)
      .put(`/api/books/${bookId}/state`)
      .set('Content-Type', 'application/json')
      .send({ slice: 'cast', patch: { characters } });

  it('takes the qwen slot from disk when the incoming row carries the pre-fork uuid', async () => {
    writeBook(bookDir, bookId, [forked({ name: 'qwen-u_forked' })]);
    expect((await put([stale()])).status).toBe(200);
    const wren = onDiskCast().characters[0] as Record<string, any>;
    expect(wren.voiceUuid).toBe('u_forked');
    expect(wren.overrideTtsVoices.qwen).toEqual({ name: 'qwen-u_forked' });
  });

  it('control: an incoming row on the SAME uuid keeps its variants (incoming wins)', async () => {
    writeBook(bookDir, bookId, [forked({ name: 'qwen-u_forked' })]);
    const row = stale({ voiceUuid: 'u_forked' });
    expect((await put([row])).status).toBe(200);
    const wren = onDiskCast().characters[0] as Record<string, any>;
    expect(wren.overrideTtsVoices.qwen.variants.angry.name).toBe('qwen-u_shared__angry');
  });

  it('failure path: a disk row with no qwen slot leaves the incoming one alone (no crash, no invention)', async () => {
    writeBook(bookDir, bookId, [{ ...forked({}), overrideTtsVoices: undefined }]);
    expect((await put([stale()])).status).toBe(200);
    const wren = onDiskCast().characters[0] as Record<string, any>;
    expect(wren.voiceUuid).toBe('u_forked');
    expect(wren.overrideTtsVoices.qwen.name).toBe('qwen-u_shared');
  });
});
