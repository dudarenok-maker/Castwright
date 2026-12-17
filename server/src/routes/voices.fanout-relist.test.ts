/* #5426 PR #5487 review passes 2-3 -- the move counter in the cast walks of
   routes/voices.ts. A REAL `moveBookFolder` is fired from a hook on the walk's
   own lock-free state.json read (`onRead`, keyed on the exact path being read),
   so the move lands where the walk is in the middle of looking.

   ORDER INDEPENDENCE. The walks list the library with `readdirSync`, whose order
   is the platform's (NTFS and ext4 differ), and production does not sort. So no
   test here names a folder by where it would sort: three authors are seeded and
   their roles (first / second / third walked) are read back from the very
   listing the walk will use (`listed`), and every hook is keyed on a path built
   from those roles. The same tests pass with `readdirSync` reversed.

   fan-out (`forEachMatchingCastCharacter`) re-list:
     1. a sibling moved OUT of the series (skipped, #3711) and then back;
     2. a second move during the re-list itself, into a folder it already listed;
     3. duplicate-bookId twins (#3714), one moved into an already-listed folder;
     4. a plain move into an already-listed folder;
     5. a written book that moved on afterwards is NOT refused (handledIds);
     6. duplicate twins both written + an unrelated move is refused (fail closed, #5552);
     P4. a twin moved into the first author's slot while its old folder is removed,
         then the walk would resolve having skipped it: refused (#5552);
     7. a confirmed book with no bookId + an unrelated move is NOT refused;
     8. a move in flight as the walk starts refuses; a vanished listed folder refuses.
   The two clone scans carry the same epoch guard (9, 10). */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STATE_BACKUP_KEEP } from '../workspace/state-migrate.js';

interface Hook {
  path: string;
  nth: number;
  seen: number;
  when: 'before' | 'after';
  fn: () => Promise<void> | void;
}
const hooks = vi.hoisted(() => [] as Hook[]);

vi.mock('../workspace/state-migrate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace/state-migrate.js')>();
  const fire = async (path: string, when: 'before' | 'after') => {
    for (const h of hooks) {
      if (h.path !== path || h.when !== when) continue;
      h.seen += 1;
      if (h.seen === h.nth) await h.fn();
    }
  };
  return {
    ...actual,
    readStateJsonWithRecovery: async (path: string) => {
      await fire(path, 'before');
      const out = await actual.readStateJsonWithRecovery(path);
      await fire(path, 'after');
      return out;
    },
  };
});

const VOICE_ID = 'voice-1';
const CLONED = { coqui: { name: 'clone-z', provenance: 'cloned' } };

let workspaceRoot: string;
let paths: typeof import('../workspace/paths.js');
let bookOp: typeof import('../workspace/book-op-lock.js');
let voices: typeof import('./voices.js');
let scanBlind: typeof import('../workspace/scan-blind.js');
let bookLock: typeof import('../workspace/book-lock.js');

beforeAll(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'audiobook-fanout-relist-'));
  process.env.WORKSPACE_DIR = workspaceRoot;
  /* Sequential imports -- a Promise.all of dynamic imports races vi.mock factories (#2083). */
  paths = await import('../workspace/paths.js');
  bookOp = await import('../workspace/book-op-lock.js');
  voices = await import('./voices.js');
  scanBlind = await import('../workspace/scan-blind.js');
  bookLock = await import('../workspace/book-lock.js');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterAll(() => {
  vi.restoreAllMocks();
  if (workspaceRoot) rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env.WORKSPACE_DIR;
});

afterEach(() => {
  hooks.length = 0;
  rmSync(join(workspaceRoot, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  bookOp.__bookDirIndexForTest().clear();
  bookOp.__duplicateBookIdsForTest().clear();
});

function seed(
  author: string,
  series: string,
  title: string,
  bookId: string | null,
  castConfirmed: boolean,
  slots?: object,
): string {
  const dir = join(paths.BOOKS_ROOT, author, series, title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(
    paths.stateJsonPath(dir),
    JSON.stringify({
      ...(bookId ? { bookId } : {}),
      title,
      author,
      series,
      isStandalone: false,
      castConfirmed,
      chapters: [],
      language: 'en',
    }),
  );
  writeFileSync(
    paths.castJsonPath(dir),
    JSON.stringify({
      characters: [{ id: 'alice', name: 'Alice', voiceId: VOICE_ID, ...(slots ? { overrideTtsVoices: slots } : {}) }],
    }),
  );
  return dir;
}

/* The listing order the walk will see, from the same `readdirSync`. */
const listed = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

/* Three authors (first / second / third WALKED), each with one unconfirmed
   book `K` in series `S`. The confirmed `X` sits in series `S2` of the author
   that is `xAt`-th walked, with an unconfirmed sibling `Y` that keeps `S2` from
   being pruned when X leaves. */
function threeAuthors(xAt: 1 | 2 = 2, xSlots?: object) {
  for (const a of ['Au1', 'Au2', 'Au3']) seed(a, 'S', 'K', `${a}__s__k`.toLowerCase(), false);
  const [a0, a1, a2] = listed(paths.BOOKS_ROOT);
  const home = xAt === 1 ? a1 : a2;
  const x = seed(home, 'S2', 'X', 'x-book', true, xSlots);
  seed(home, 'S2', 'Y', 'y-book', false);
  const k = (a: string) => join(paths.BOOKS_ROOT, a, 'S', 'K');
  return { a0, a1, a2, x, k0: k(a0), k1: k(a1), k2: k(a2) };
}

const moveBook = (bookId: string, from: string, to: [string, string, string]) => async () => {
  await bookOp.withBookOp(
    bookId,
    (b) =>
      bookOp.moveBookFolder(b, join(paths.BOOKS_ROOT, ...to), (f) => ({
        ...f,
        author: to[0],
        series: to[1],
        title: to[2],
      })),
    { hintDir: from },
  );
};

const onRead = (path: string, nth: number, fn: () => Promise<void> | void, when: 'before' | 'after' = 'after') =>
  hooks.push({ path, nth, seen: 0, when, fn });
const onReadOf = (dir: string, nth: number, fn: () => Promise<void> | void, when: 'before' | 'after' = 'after') =>
  onRead(paths.stateJsonPath(dir), nth, fn, when);
const fired = () => hooks.every((h) => h.seen >= h.nth);
const touched = (c: object) => ({ ...c, touched: true });
const wasWritten = (dir: string): boolean =>
  (JSON.parse(readFileSync(paths.castJsonPath(dir), 'utf8')) as { characters: Array<{ touched?: boolean }> })
    .characters[0].touched === true;
const at = (...p: string[]) => join(paths.BOOKS_ROOT, ...p);

describe('forEachMatchingCastCharacter re-list: a confirmed, in-scope book no step wrote is refused', () => {
  it('1. a sibling moved out of the series (skipped) and back before the walk ends', async () => {
    /* B is the book in the MIDDLE of its series' listing, so one read follows its
       step whichever way the platform lists. */
    for (const t of ['T1', 'T2', 'T3']) seed('Au', 'S', t, `au__s__${t}`, true);
    const [, mid, last] = listed(at('Au', 'S'));
    const b = at('Au', 'S', mid);
    const bId = `au__s__${mid}`;
    /* Out: right after the walk's lock-free read of B, before its book-op step. */
    onReadOf(b, 1, moveBook(bId, b, ['Au', 'T', mid]));
    /* Back: right after the walk's read of the book after it, once B's step has skipped it. */
    onReadOf(at('Au', 'S', last), 1, moveBook(bId, at('Au', 'T', mid), ['Au', 'S', mid]));

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, { author: 'Au', series: 'S' }, touched as never),
    ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(wasWritten(b)).toBe(false); // the book it refused for was never written
  });

  it('2. a second move during the re-list, into a folder the re-list already listed', async () => {
    const { a0, a1, x, k0, k1 } = threeAuthors();
    /* The main walk is in the second author's series (its titles already listed): X jumps in. */
    onReadOf(k1, 1, moveBook('x-book', x, [a1, 'S', 'X']));
    /* The re-list's first read is K of the first author, whose series it has just listed:
       X (not yet reached) jumps into it. */
    onReadOf(k0, 2, moveBook('x-book', at(a1, 'S', 'X'), [a0, 'S', 'X2']));

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never),
    ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(wasWritten(at(a0, 'S', 'X2'))).toBe(false);
  });

  it('3. duplicate-bookId twins: the moved twin is not skipped because the other twin was written', async () => {
    const id = 'dup__twin';
    for (const a of ['Au1', 'Au2', 'Au3']) seed(a, 'S', 'P', `${a}__p`.toLowerCase(), false);
    const [a0, a1, a2] = listed(paths.BOOKS_ROOT);
    const t1 = seed(a1, 'S', 'T', id, true);
    const t2 = seed(a2, 'S', 'T', id, true);
    /* The main walk is in the first author's series (already listed): the second author's twin jumps in. */
    onReadOf(at(a0, 'S', 'P'), 1, moveBook(id, t1, [a0, 'S', 'T']));

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never),
    ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(wasWritten(t2)).toBe(true); // the twin the walk reached later was written
    expect(wasWritten(at(a0, 'S', 'T'))).toBe(false);
  });

  it('4. a book moved into a folder the walk had already listed is refused, never silently skipped', async () => {
    const { a0, a1, x, k1 } = threeAuthors();
    onReadOf(k1, 1, moveBook('x-book', x, [a0, 'S', 'X']));

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never),
    ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(wasWritten(at(a0, 'S', 'X'))).toBe(false);
    expect(a1).not.toBe(a0);
  });

  it('P4. duplicate-bookId twin moved into an already-listed folder while the other twin vanishes: refused (#5552)', async () => {
    const id = 'dup__twin';
    for (const a of ['Au1', 'Au2', 'Au3']) seed(a, 'S', 'P', `${a}__p`.toLowerCase(), false);
    const [a0, a1, a2] = listed(paths.BOOKS_ROOT);
    const t1 = seed(a0, 'S', 'T', id, true);
    const t2 = seed(a2, 'S', 'T', id, true);
    /* T1 is written first; on the second author's book the first twin disappears and the
       other twin moves into its slot, so a resolve would have hidden the moved twin. */
    onReadOf(at(a1, 'S', 'P'), 1, async () => {
      rmSync(t1, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await moveBook(id, t2, [a0, 'S', 'T'])();
    });

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never),
    ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(wasWritten(at(a0, 'S', 'T'))).toBe(false); // what a resolve would have hidden
  });

  /* P4 with T2's state.json recoverable from a backup slot (`.bak.1` to `.bak.STATE_BACKUP_KEEP`, every
     slot the recovering readers use): the holder count must read it as a twin, not as "no book". */
  const SLOTS = Array.from({ length: STATE_BACKUP_KEEP }, (_, i) => i + 1);
  it.each(
    SLOTS.flatMap((slot) => [
      [slot, 'corrupt main', (sp: string) => writeFileSync(sp, '{ not json')] as const,
      [slot, 'missing main (stranded book)', (sp: string) => rmSync(sp)] as const,
    ]),
  )('P4c. twin T2 recoverable from .bak.%i (%s): counted as a holder, so any epoch rise refuses (#5552)', async (slot, _n, break_) => {
    const id = 'dup__twin';
    for (const a of ['Au1', 'Au2', 'Au3']) seed(a, 'S', 'P', `${a}__p`.toLowerCase(), false);
    const [a0, a1, a2] = listed(paths.BOOKS_ROOT);
    const t1 = seed(a0, 'S', 'T', id, true);
    const t2 = seed(a2, 'S', 'T', id, true);
    const sp = paths.stateJsonPath(t2);
    writeFileSync(`${sp}.bak.${slot}`, readFileSync(sp, 'utf8'));
    break_(sp);
    onReadOf(at(a1, 'S', 'P'), 1, async () => {
      rmSync(t1, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await moveBook(id, t2, [a0, 'S', 'T'])();
    });

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never),
    ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(wasWritten(at(a0, 'S', 'T'))).toBe(false);
  });
});

describe('forEachMatchingCastCharacter re-list: a mid-walk move that hid no book is NOT refused', () => {
  it('5. a book written by its step and moved on afterwards is skipped by its bookId', async () => {
    /* X is walked (second author) and written; the move comes while the third author is read. */
    const { a0, x, k2 } = threeAuthors(1);
    onReadOf(k2, 1, moveBook('x-book', x, [a0, 'S', 'X']));

    await expect(voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never)).resolves.toBe(1);
    expect(fired()).toBe(true);
    expect(wasWritten(at(a0, 'S', 'X'))).toBe(true);
  });

  it('5b. an unrelated book with a corrupt but recoverable main is counted, not uncertain: the move does not refuse (#5552)', async () => {
    const { a0, x, k2 } = threeAuthors(1);
    const sp = paths.stateJsonPath(k2);
    writeFileSync(`${sp}.bak.1`, readFileSync(sp, 'utf8'));
    writeFileSync(sp, '{ not json');
    onReadOf(k2, 1, moveBook('x-book', x, [a0, 'S', 'X']));

    await expect(voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never)).resolves.toBe(1);
    expect(fired()).toBe(true);
    expect(wasWritten(at(a0, 'S', 'X'))).toBe(true);
  });

  it('6. duplicate-bookId twins both written, then an unrelated move: refused (fail closed, #5552)', async () => {
    const id = 'dup__twin';
    for (const a of ['Au1', 'Au2', 'Au3']) seed(a, 'S', 'P', `${a}__p`.toLowerCase(), false);
    const [a0, a1, a2] = listed(paths.BOOKS_ROOT);
    const t1 = seed(a1, 'S', 'T', id, true);
    const t2 = seed(a2, 'S', 'T', id, true);
    /* An unconfirmed book moves while the second twin is read: the epoch rises, nothing is hidden. */
    onReadOf(t2, 1, moveBook(`${a0}__p`.toLowerCase(), at(a0, 'S', 'P'), [a0, 'S', 'P2']));

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never),
    ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
    expect(wasWritten(t1)).toBe(true);
    expect(wasWritten(t2)).toBe(true);
  });

  it('7. a confirmed book with no bookId, then an unrelated move: not refused', async () => {
    for (const a of ['Au1', 'Au2', 'Au3']) seed(a, 'S', 'P', `${a}__p`.toLowerCase(), false);
    const [a0, a1] = listed(paths.BOOKS_ROOT);
    const legacy = seed(a1, 'S', 'L', null, true);
    onReadOf(legacy, 1, moveBook(`${a0}__p`.toLowerCase(), at(a0, 'S', 'P'), [a0, 'S', 'P2']));

    await expect(voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never)).resolves.toBe(1);
    expect(fired()).toBe(true);
    expect(wasWritten(legacy)).toBe(true);
  });

  it('9s. a series-scoped fan-out with a confirmed book in another series and an unrelated mid-walk move: not refused', async () => {
    const { a0, a2, x, k0, k1 } = threeAuthors(2);
    /* Z is confirmed but outside the series filter: no step handles it, so only the re-list's scope test clears it. */
    const z = seed(a0, 'S3', 'Z', 'z-book', true);
    /* Each of these differs from the filter on ONE axis only, so a scope test that checks just
       the author, just the series, or drops the standalone exclusion lets one of them through. */
    const sameAuthor = seed(a2, 'S3', 'ZA', 'za-book', true);
    const sameSeries = seed(a0, 'S2', 'ZS', 'zs-book', true);
    const standalone = seed(a2, 'S2', 'ZT', 'zt-book', true);
    const standaloneState = paths.stateJsonPath(standalone);
    writeFileSync(
      standaloneState,
      JSON.stringify({ ...JSON.parse(readFileSync(standaloneState, 'utf8')), isStandalone: true }),
    );
    /* An unconfirmed book moves while the second author is read: the epoch rises, nothing in scope is hidden. */
    onReadOf(k1, 1, moveBook(`${a0}__s__k`.toLowerCase(), k0, [a0, 'S', 'K2']));

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, { author: a2, series: 'S2' }, touched as never),
    ).resolves.toBe(1);
    expect(fired()).toBe(true);
    expect(wasWritten(x)).toBe(true);
    for (const d of [z, sameAuthor, sameSeries, standalone]) expect(wasWritten(d)).toBe(false);
  });
});

describe('forEachMatchingCastCharacter: the walk refuses on its own guards', () => {
  it('8a. a book move in flight as the walk starts refuses it, with nothing written', async () => {
    const { x } = threeAuthors();
    /* An unconfirmed book is mid-move: the mover is parked on the book lock after it counted itself in flight. */
    const mover = seed('Au1', 'S', 'M', 'mover-book', false);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const parked = bookLock.withBookLock('mover-book', () => gate);
    const moving = bookOp.withBookOp('mover-book', (b) =>
      bookOp.moveBookFolder(b, at('Au1', 'S', 'M2'), (f) => f),
    );
    try {
      await vi.waitFor(() => expect(bookOp.bookMoveState().inFlight).toBe(1));
      await expect(
        voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never),
      ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    } finally {
      release();
      await moving.catch(() => undefined);
      await parked;
    }
    expect(wasWritten(x)).toBe(false);
    expect(mover).toBeTruthy();
  });

  it('8b. a listed book folder gone when its state.json is read refuses (no epoch involved)', async () => {
    const { x } = threeAuthors();
    /* A raw rename (Explorer-style), just before the walk reads X: no move counter rises. */
    onReadOf(x, 1, () => renameSync(x, `${x}-gone`), 'before');

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never),
    ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
  });

  it('8c. a listed folder gone during the re-list refuses', async () => {
    const { a0, a1, k0 } = threeAuthors();
    /* An unconfirmed book moves during the main walk, so the re-list runs; its read of the
       first author's K is then preceded by a raw rename of the second author's K. */
    onReadOf(join(paths.BOOKS_ROOT, a1, 'S', 'K'), 1, moveBook(`${a0}__s__k`.toLowerCase(), k0, [a0, 'S', 'K2']));
    const vanish = join(paths.BOOKS_ROOT, a1, 'S', 'K');
    onReadOf(vanish, 2, () => renameSync(vanish, `${vanish}-gone`), 'before');

    await expect(
      voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never),
    ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
  });
});

describe('the two clone scans refuse when a move hid a book from the walk', () => {
  it('9. hasClonedSlotAmongMatches: control answers true; a book moved into a listed folder refuses', async () => {
    const { a0, x, k1 } = threeAuthors(2, CLONED);
    await expect(voices.hasClonedSlotAmongMatches(VOICE_ID, undefined)).resolves.toBe(true);
    onReadOf(k1, 1, moveBook('x-book', x, [a0, 'S', 'X']));
    await expect(voices.hasClonedSlotAmongMatches(VOICE_ID, undefined)).rejects.toBeInstanceOf(
      scanBlind.ScanBlindError,
    );
    expect(fired()).toBe(true);
  });

  it('10. findClonedVoiceIdsAmongMatches: control finds the clone; a book moved into a listed folder refuses', async () => {
    const { a0, x, k1 } = threeAuthors(2, CLONED);
    expect([...(await voices.findClonedVoiceIdsAmongMatches(undefined))]).toEqual([VOICE_ID]);
    onReadOf(k1, 1, moveBook('x-book', x, [a0, 'S', 'X']));
    await expect(voices.findClonedVoiceIdsAmongMatches(undefined)).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    expect(fired()).toBe(true);
  });
});

/* PR #5487 review pass 3. */
async function writtenOrRefused(): Promise<'written' | 'refused'> {
  try {
    await voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never);
    return 'written';
  } catch (e) {
    expect(e).toBeInstanceOf(scanBlind.ScanBlindError);
    return 'refused';
  }
}

describe('forEachMatchingCastCharacter: a folder that changed hands is not read as already handled (pass 3 A)', () => {
  it('11a. through the step: W written, W renamed away, X renamed onto its folder before X is reached', async () => {
    const { a0, a2 } = threeAuthors();
    const w = seed(a0, 'S', 'W', 'w-book', true);
    const x = seed(a2, 'S', 'X', 'xx-book', true);
    onReadOf(x, 1, async () => {
      await moveBook('w-book', w, [a0, 'S', 'W2'])();
      await moveBook('xx-book', x, [a0, 'S', 'W'])();
    });

    const outcome = await writtenOrRefused();
    expect(fired()).toBe(true);
    if (outcome === 'written') expect(wasWritten(at(a0, 'S', 'W'))).toBe(true);
    expect(wasWritten(at(a0, 'S', 'W2'))).toBe(true);
  });

  it('11b. through the re-list: Q written and renamed away, C (never stepped) renamed onto its folder', async () => {
    const { a0, a2, k1 } = threeAuthors();
    const q = seed(a0, 'S', 'Q', 'q-book', true);
    const c = seed(a2, 'S', 'C', 'c-book', true);
    onReadOf(k1, 1, async () => {
      await moveBook('q-book', q, [a0, 'S', 'Q2'])();
      await moveBook('c-book', c, [a0, 'S', 'Q'])();
    });

    const outcome = await writtenOrRefused();
    expect(fired()).toBe(true);
    expect(outcome).toBe('refused');
  });
});

describe('forEachMatchingCastCharacter: a move counted before the re-list but landing during it (pass 3 B)', () => {
  it('12. a parked second move of the hidden book lands in a folder the re-list already listed', async () => {
    const { a0, a1, x, k0, k1 } = threeAuthors();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let parked: Promise<void> | undefined;
    let moving: Promise<unknown> | undefined;
    onReadOf(k1, 1, async () => {
      await moveBook('x-book', x, [a1, 'S', 'X'])();
      parked = bookLock.withBookLock('x-book', () => gate);
      moving = bookOp.withBookOp(
        'x-book',
        (b) => bookOp.moveBookFolder(b, at(a0, 'S', 'X2'), (f) => ({ ...f, author: a0, series: 'S', title: 'X2' })),
        { hintDir: at(a1, 'S', 'X') },
      );
      await vi.waitFor(() => expect(bookOp.bookMoveState().inFlight).toBe(1));
      setTimeout(() => release(), 30);
    });
    /* The re-list's read of the first author's K (its series is already listed): the parked move lands. */
    onReadOf(k0, 2, async () => {
      release();
      await moving?.catch(() => undefined);
    });

    try {
      await expect(
        voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never),
      ).rejects.toBeInstanceOf(scanBlind.ScanBlindError);
    } finally {
      release();
      await moving?.catch(() => undefined);
      await parked;
    }
    expect(wasWritten(at(a0, 'S', 'X2'))).toBe(false);
  });
});

describe('forEachMatchingCastCharacter: a move still in flight when the walk ends is waited out (#5426 pass 4 E)', () => {
  it('P2. a rename counted in flight during the last read lands during the re-list: every in-scope book is written', async () => {
    for (const a of ['Au1', 'Au2', 'Au3', 'Au4']) seed(a, 'S', 'C', `${a}__c`.toLowerCase(), true);
    const walked = listed(paths.BOOKS_ROOT);
    const first = walked[0];
    const last = walked[walked.length - 1];
    /* The last-walked book is the unconfirmed one: the walk's final read is of it. */
    const lastDir = at(last, 'S', 'C');
    writeFileSync(
      paths.stateJsonPath(lastDir),
      JSON.stringify({ bookId: `${last}__c`.toLowerCase(), title: 'C', author: last, series: 'S', isStandalone: false, castConfirmed: false, chapters: [], language: 'en' }),
    );
    const firstId = `${first}__c`.toLowerCase();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let parked: Promise<void> | undefined;
    let moving: Promise<unknown> | undefined;
    onReadOf(lastDir, 1, async () => {
      parked = bookLock.withBookLock(firstId, () => gate);
      moving = bookOp.withBookOp(
        firstId,
        (b) => bookOp.moveBookFolder(b, at(first, 'S', 'C-renamed'), (f) => ({ ...f, title: 'C-renamed' })),
        { hintDir: at(first, 'S', 'C') },
      );
      await vi.waitFor(() => expect(bookOp.bookMoveState().inFlight).toBe(1));
      setTimeout(() => release(), 30);
    });

    try {
      await expect(voices.forEachMatchingCastCharacter(VOICE_ID, undefined, touched as never)).resolves.toBe(3);
    } finally {
      release();
      await moving?.catch(() => undefined);
      await parked;
    }
    expect(fired()).toBe(true);
    for (const a of walked.slice(0, -1)) {
      expect(wasWritten(at(a, 'S', a === first ? 'C-renamed' : 'C'))).toBe(true);
    }
  });
});
