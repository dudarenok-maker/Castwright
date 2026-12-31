import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/* #5426 — passthrough wrapper so a test can make one directory listing throw
   (an EPERM on a folder the scan cannot see into). voice-uuid-fork.ts binds
   `readdirSync` at its own module load, so a runtime spy could not reach it.
   Every other listing reaches the real `readdirSync`. */
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readdirSync: vi.fn(actual.readdirSync) };
});

/* #6862 — passthrough, so a test can hide one file for one look. */
vi.mock('./state-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./state-io.js')>();
  return { ...actual, readJson: vi.fn(actual.readJson) };
});

/* #5426 — passthrough wrapper over the book-move counters so a test can raise the
   epoch (or the in-flight count) mid-walk without running a real move. */
vi.mock('./book-op-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./book-op-lock.js')>();
  return { ...actual, bookMoveState: vi.fn(actual.bookMoveState) };
});

/* Make listing exactly `dirPath` throw an EPERM; `fired()` is the positive
   control, `undo()` restores the passthrough. */
async function failListingOf(dirPath: string, code = 'EPERM') {
  const fs = await import('node:fs');
  const real = await vi.importActual<typeof import('node:fs')>('node:fs');
  let fired = false;
  vi.mocked(fs.readdirSync).mockImplementation(((p: string, o: never) => {
    if (resolve(String(p)) === resolve(dirPath)) {
      fired = true;
      throw Object.assign(new Error(`${code}: injected listing failure, scandir`), { code });
    }
    return real.readdirSync(p, o);
  }) as unknown as typeof fs.readdirSync);
  return {
    undo: () => {
      vi.mocked(fs.readdirSync).mockImplementation(real.readdirSync);
    },
    fired: () => fired,
  };
}

type Mod = typeof import('./voice-uuid-fork.js');
let root: string;
let scan: Mod['scanVoiceHolders'];
let onDecline: Mod['mustSeparateOnDecline'];
let onDesign: Mod['mustSeparateOnDesign'];
let holdsUuid: Mod['holdsUuid'];
let holdsLegacyKey: Mod['holdsLegacyKey'];
let voiceHeldBy: Mod['voiceHeldBy'];
let namedQwenVoices: Mod['namedQwenVoices'];
let legacyKeyHolderBookIds: Mod['legacyKeyHolderBookIds'];
let ScanBlindError: typeof import('./scan-blind.js').ScanBlindError;

const U = 'uuid-shared';
const ONE_ID = 'book-one-id';
const TWO_ID = 'book-two-id';
const THREE_ID = 'book-three-id';

function book(title: string, bookId: string, chars: object[]): string {
  const dir = join(root, 'books', 'Author', 'Series', title);
  mkdirSync(join(dir, '.audiobook'), { recursive: true });
  writeFileSync(join(dir, '.audiobook', 'state.json'), JSON.stringify({
    bookId, manuscriptId: `m_${bookId}`, title, author: 'Author', series: 'Series',
    seriesPosition: 1, isStandalone: false, manuscriptFile: 'manuscript.txt',
    castConfirmed: true, chapters: [], language: 'en', coverGradient: ['#000', '#fff'],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  }));
  writeFileSync(join(dir, '.audiobook', 'cast.json'), JSON.stringify({ characters: chars }));
  return dir;
}
const tornCast = (dir: string) => writeFileSync(join(dir, '.audiobook', 'cast.json'), '{"characters":[');

function reset() {
  rmSync(join(root, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  mkdirSync(join(root, 'books'), { recursive: true });
}
const empty = { books: [], histories: async () => ({ schema: 1 as const, supersededBy: {} }), waiting: [], followers: [], heldElsewhere: false, waitingOnVoice: false, heldWaiting: false, holderBookIds: new Set<string>(), unreadableDirs: [] };

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'voice-uuid-fork-test-'));
  process.env.WORKSPACE_DIR = root;
  ({
    scanVoiceHolders: scan,
    mustSeparateOnDecline: onDecline,
    mustSeparateOnDesign: onDesign,
    holdsUuid,
    holdsLegacyKey,
    voiceHeldBy,
    namedQwenVoices,
    legacyKeyHolderBookIds,
  } = await import('./voice-uuid-fork.js'));
  ({ ScanBlindError } = await import('./scan-blind.js'));
});
afterAll(() => {
  delete process.env.WORKSPACE_DIR;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('scanVoiceHolders (#3992)', () => {
  it('splits other books holding the uuid into the chain that leads down to X (any depth) and everyone else', async () => {
    reset();
    book('One', ONE_ID, [{ id: 'c', voiceUuid: U }]);
    const two = book('Two', TWO_ID, [{ id: 'c', voiceUuid: U }]);
    book('Three', THREE_ID, [{ id: 'c', voiceUuid: U, matchedFrom: { bookId: TWO_ID, characterId: 'c' } }]);
    book('Four', 'book-four-id', [{ id: 'c', voiceUuid: U, matchedFrom: { bookId: THREE_ID, characterId: 'c' } }]);
    const s = await scan(two, { id: 'c' }, holdsUuid(U));
    expect(s.followers.map((f) => f.bookId)).toEqual([THREE_ID, 'book-four-id']); // breadth-first order
    expect(s.heldElsewhere).toBe(true); // One
    expect([...s.holderBookIds]).toEqual([ONE_ID]); // followers move with X: never holders (P10-1)
  });

  it('P10-1: a row in the declined book (fromBookId, or on declinedVoiceFrom) is never a follower; it cuts a cycle and holds the voice', async () => {
    reset();
    /* One <-> Two, and One -> Three -> Two: both cycles run through One. */
    book('One', ONE_ID, [{ id: 'c', voiceUuid: U, matchedFrom: { bookId: THREE_ID, characterId: 'c' } }]);
    const two = book('Two', TWO_ID, [{ id: 'c', voiceUuid: U, matchedFrom: { bookId: ONE_ID, characterId: 'c' } }]);
    book('Three', THREE_ID, [{ id: 'c', voiceUuid: U, matchedFrom: { bookId: TWO_ID, characterId: 'c' } }]);
    const unmarked = await scan(two, { id: 'c' }, holdsUuid(U));
    expect(unmarked.followers.map((f) => f.bookId)).toEqual([THREE_ID, ONE_ID]); // the cycle, without a decline
    for (const s of [
      await scan(two, { id: 'c' }, holdsUuid(U), ONE_ID),
      await scan(two, { id: 'c', declinedVoiceFrom: [ONE_ID] }, holdsUuid(U)),
    ]) {
      expect(s.followers.map((f) => f.bookId)).toEqual([THREE_ID]);
      expect(s.heldElsewhere).toBe(true);
      expect([...s.holderBookIds]).toEqual([ONE_ID]);
    }
  });

  it('a hop resolves through the MIDDLE book’s id history; a cycle terminates; a row off the voice cuts the chain', async () => {
    reset();
    const two = book('Two', TWO_ID, [{ id: 'c', voiceUuid: U, matchedFrom: { bookId: 'book-four-id', characterId: 'c' } }]);
    const three = book('Three', THREE_ID, [{ id: 'c3', voiceUuid: U, matchedFrom: { bookId: TWO_ID, characterId: 'c' } }]);
    writeFileSync(join(three, '.audiobook', 'cast-id-history.json'), JSON.stringify({ schema: 1, supersededBy: { 'old-c3': 'c3' } }));
    book('Four', 'book-four-id', [
      { id: 'c', voiceUuid: U, matchedFrom: { bookId: THREE_ID, characterId: 'old-c3' } },
      { id: 'self', voiceUuid: U, matchedFrom: { bookId: 'book-four-id' } }, // names itself
    ]);
    book('Five', 'book-five-id', [{ id: 'c', voiceUuid: 'elsewhere', matchedFrom: { bookId: TWO_ID, characterId: 'c' } }]);
    book('Six', 'book-six-id', [{ id: 'c', voiceUuid: U, matchedFrom: { bookId: 'book-five-id', characterId: 'c' } }]);
    const s = await scan(two, { id: 'c' }, holdsUuid(U));
    expect(s.followers.map((f) => `${f.bookId}/${f.characterId}`)).toEqual([`${THREE_ID}/c3`, 'book-four-id/c']);
    expect(s.heldElsewhere).toBe(true); // Four's `self`, and Six behind the row that left
  });

  it('only followers hold it: not held elsewhere', async () => {
    reset();
    const two = book('Two', TWO_ID, [{ id: 'c', voiceUuid: U }]);
    book('Three', THREE_ID, [{ id: 'c', voiceUuid: U, matchedFrom: { bookId: TWO_ID, characterId: 'c' } }]);
    const s = await scan(two, { id: 'c' }, holdsUuid(U));
    expect(s.followers).toHaveLength(1);
    expect(s.heldElsewhere).toBe(false);
  });

  it('a link that names another character, or no book (manual Assign), is no follower', async () => {
    reset();
    const two = book('Two', TWO_ID, [{ id: 'c', voiceUuid: U }, { id: 'other' }]);
    book('Three', THREE_ID, [{ id: 'c', voiceUuid: U, matchedFrom: { bookId: TWO_ID, characterId: 'other' } }]);
    book('Four', 'book-four-id', [{ id: 'c', voiceUuid: U, matchedFrom: { bookTitle: 'Two' } }]);
    const s = await scan(two, { id: 'c' }, holdsUuid(U));
    expect(s.followers).toEqual([]);
    expect(s.heldElsewhere).toBe(true);
  });

  it('a link with no characterId names the row with the same id; a retired id still resolves', async () => {
    reset();
    const two = book('Two', TWO_ID, [{ id: 'c', voiceUuid: U }]);
    mkdirSync(join(two, '.audiobook'), { recursive: true });
    writeFileSync(
      join(two, '.audiobook', 'cast-id-history.json'),
      JSON.stringify({ schema: 1, supersededBy: { 'old-c': 'c' } }),
    );
    book('Three', THREE_ID, [{ id: 'c', voiceUuid: U, matchedFrom: { bookId: TWO_ID } }]);
    book('Four', 'book-four-id', [{ id: 'c4', voiceUuid: U, matchedFrom: { bookId: TWO_ID, characterId: 'old-c' } }]);
    const s = await scan(two, { id: 'c' }, holdsUuid(U));
    expect(s.followers.map((f) => f.bookId).sort()).toEqual(['book-four-id', THREE_ID].sort());
  });

  it('a same-book sibling on the uuid is not "elsewhere"', async () => {
    reset();
    const two = book('Two', TWO_ID, [{ id: 'c', voiceUuid: U }, { id: 'd', voiceUuid: U }]);
    expect((await scan(two, { id: 'c' }, holdsUuid(U))).heldElsewhere).toBe(false);
  });

  it('the legacy key: a no-uuid row on the same voiceId ?? id holds it; one with a uuid does not', async () => {
    reset();
    book('One', ONE_ID, [{ id: 'c', voiceId: 'v' }]);
    book('Three', THREE_ID, [{ id: 'c', voiceId: 'v', voiceUuid: 'x' }]);
    const two = book('Two', TWO_ID, [{ id: 'c', voiceId: 'v' }]);
    const s = await scan(two, { id: 'c' }, holdsLegacyKey('v'));
    expect([...s.holderBookIds]).toEqual([ONE_ID]);
    expect(voiceHeldBy({ id: 'c', voiceId: 'v' })({ id: 'z', voiceId: 'v' })).toBe(true);
    expect(voiceHeldBy({ id: 'c', voiceUuid: U })({ id: 'z', voiceUuid: U })).toBe(true);
  });

  it('a book it cannot read is reported, never thrown', async () => {
    reset();
    const one = book('One', ONE_ID, [{ id: 'c', voiceUuid: U }]);
    const two = book('Two', TWO_ID, [{ id: 'c', voiceUuid: U }]);
    tornCast(one);
    const s = await scan(two, { id: 'c' }, holdsUuid(U));
    expect(s.unreadableDirs).toEqual([resolve(one)]);
    expect(s.heldElsewhere).toBe(false);
  });

  /* #5426 — a library folder the scan cannot list hides the books inside it, so
     the scan fails closed (ScanBlindError, the routes' retryable 409) rather than
     report it and let a decline separate. */
  describe.each([
    ['an author folder', () => join(root, 'books', 'Other Author')],
    ['a series folder', () => join(root, 'books', 'Author', 'Other Series')],
  ])('%s it cannot list makes the scan refuse', (_label, folderOf) => {
    it('scan throws ScanBlindError (path-free message, folder in detail); after undo it scans again', async () => {
      reset();
      book('One', ONE_ID, [{ id: 'c', voiceUuid: 'uuid-own' }]);
      const two = book('Two', TWO_ID, [{ id: 'c', voiceUuid: U }]);
      const folder = folderOf();
      mkdirSync(join(folder, 'Hidden', 'Three'), { recursive: true });
      /* control: no fault, nobody else holds U */
      const clean = await scan(two, { id: 'c' }, holdsUuid(U));
      expect(clean.unreadableDirs).toEqual([]);
      expect(onDecline({ voiceUuid: U }, clean, ONE_ID)).toBe(false);
      const fault = await failListingOf(folder);
      try {
        const err = await scan(two, { id: 'c' }, holdsUuid(U)).catch((e: unknown) => e);
        expect(fault.fired()).toBe(true);
        expect(err).toBeInstanceOf(ScanBlindError);
        expect((err as Error).message).not.toContain(folder);
        expect((err as InstanceType<typeof ScanBlindError>).detail).toContain(folder);
      } finally {
        fault.undo();
      }
      const after = await scan(two, { id: 'c' }, holdsUuid(U));
      expect(after.unreadableDirs).toEqual([]);
    });

    it('legacyKeyHolderBookIds stays lenient: returns without throwing and logs the folder', async () => {
      reset();
      const one = book('One', ONE_ID, [{ id: 'c', voiceId: 'v' }]);
      book('Two', TWO_ID, [{ id: 'c', voiceId: 'v' }]);
      const folder = folderOf();
      mkdirSync(join(folder, 'Hidden', 'Three'), { recursive: true });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const fault = await failListingOf(folder);
      try {
        expect(await legacyKeyHolderBookIds(one, 'v')).toEqual([TWO_ID]);
        expect(fault.fired()).toBe(true);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(folder));
      } finally {
        fault.undo();
        warn.mockRestore();
      }
    });
  });
});

describe('mustSeparateOnDecline (#3992 — the decline-time invariant)', () => {
  it('a row with no uuid always separates (a series mint would move the earlier legacy key)', () => {
    expect(onDecline({}, empty, ONE_ID)).toBe(true);
  });
  it('a uuid held by a non-follower in another book separates', () => {
    expect(onDecline({ voiceUuid: U }, { ...empty, heldElsewhere: true }, ONE_ID)).toBe(true);
  });
  it('a uuid only its followers (or nobody) hold stays', () => {
    expect(onDecline({ voiceUuid: U }, empty, ONE_ID)).toBe(false);
  });
  it('a book that cannot be read separates (copying writes no other book’s file)', () => {
    expect(onDecline({ voiceUuid: U }, { ...empty, unreadableDirs: ['x'] }, ONE_ID)).toBe(true);
  });
  it('a repeated decline of a row already off the voice it declined is a no-op, whoever holds its own voice now', () => {
    const row = { voiceUuid: 'own', declinedVoiceFrom: [ONE_ID], declinedVoiceUuids: [U] };
    expect(onDecline(row, { ...empty, unreadableDirs: ['x'] }, ONE_ID)).toBe(false);
    expect(onDecline(row, { ...empty, heldElsewhere: true }, ONE_ID)).toBe(false);
    // ...but a decline of a DIFFERENT book is a new decline
    expect(onDecline(row, { ...empty, unreadableDirs: ['x'] }, TWO_ID)).toBe(true);
    // ...and a row still on a voice it declined is not "already separated"
    expect(onDecline({ ...row, voiceUuid: U }, { ...empty, heldElsewhere: true }, ONE_ID)).toBe(true);
  });
});

describe('mustSeparateOnDesign (#3992 — rows declined before the route separated them)', () => {
  it('no marker never separates, whatever else holds the voice', () => {
    expect(onDesign({ voiceUuid: U }, { ...empty, heldElsewhere: true, holderBookIds: new Set([ONE_ID]) })).toBe(false);
    expect(onDesign({}, empty)).toBe(false);
  });
  it('a marked row with no uuid separates', () => {
    expect(onDesign({ declinedVoiceFrom: [ONE_ID] }, empty)).toBe(true);
  });
  it('a uuid on its own declined list separates while another book holds it, or a book is unreadable', () => {
    const row = { voiceUuid: U, declinedVoiceFrom: [TWO_ID], declinedVoiceUuids: [U] };
    expect(onDesign(row, { ...empty, heldElsewhere: true })).toBe(true);
    expect(onDesign(row, { ...empty, unreadableDirs: ['x'] })).toBe(true);
    expect(onDesign(row, empty)).toBe(false);
  });
  it('otherwise only a readable declined book holding the uuid separates it', () => {
    const row = { voiceUuid: U, declinedVoiceFrom: [ONE_ID] };
    expect(onDesign(row, { ...empty, heldElsewhere: true, holderBookIds: new Set([ONE_ID]) })).toBe(true);
    expect(onDesign(row, { ...empty, heldElsewhere: true, holderBookIds: new Set([THREE_ID]) })).toBe(false);
  });
  it('a row the route already separated (its uuid is not a declined one) never separates again, however its chain grows', () => {
    const row = { voiceUuid: 'own', declinedVoiceFrom: [ONE_ID], declinedVoiceUuids: [U] };
    expect(onDesign(row, { ...empty, heldElsewhere: true, holderBookIds: new Set([THREE_ID, 'book-four-id']), unreadableDirs: ['x'] })).toBe(false);
  });
});

describe('namedQwenVoices (#3992 P10-2, #4026)', () => {
  const angry = (name: string) => ({ overrideTtsVoices: { qwen: { name: 'base', variants: { angry: { name } } } } });
  const names = async () => [...((await namedQwenVoices()) ?? new Set(['<null>']))].sort();
  it('names a variant by its stored name, whatever key, link or marker the row has', async () => {
    reset();
    book('One', ONE_ID, [{ id: 'c', voiceId: 'v', voiceUuid: U, ...angry('stored-elsewhere') }]);
    /* #4026 — an unforked declined row and the book it declined share one uuid */
    book('Two', TWO_ID, [{ id: 'c', voiceId: 'v', voiceUuid: U, declinedVoiceFrom: [ONE_ID] }]);
    expect(await names()).toEqual(['base', `qwen-${U}`, `qwen-${U}__angry`, 'stored-elsewhere']);
  });
  it("names the render path's derived key: a uuid row's own, a legacy row's legacy key, never a uuid row's legacy key", async () => {
    reset();
    book('One', ONE_ID, [
      { id: 'c', voiceId: 'v', voiceUuid: U, ...angry('x') },
      { id: 'd', voiceId: 'w', ...angry('y') },
    ]);
    const n = await names();
    expect(n).toContain(`qwen-${U}__angry`);
    expect(n).toContain('qwen-w__angry'); // no uuid: the legacy key is the render key
    expect(n).not.toContain('qwen-v__angry'); // a uuid row never reads its legacy key
    expect(n).not.toContain(`qwen-${U}__sad`); // no sad slot
  });
  it('is null when a series folder is pruned after its author folder was listed (#5426), not an empty library', async () => {
    reset();
    book('One', ONE_ID, [{ id: 'c', voiceId: 'v', voiceUuid: U }]);
    const { undo, fired } = await failListingOf(join(root, 'books', 'Author', 'Series'), 'ENOENT');
    try {
      expect(await namedQwenVoices()).toBeNull();
      expect(fired()).toBe(true);
    } finally {
      undo();
    }
  });
  it('is null for a series folder that no longer exists, and an empty set when the books root does not exist yet (#5426)', async () => {
    reset();
    mkdirSync(join(root, 'books', 'Author', 'Series'), { recursive: true });
    const real = await vi.importActual<typeof import('node:fs')>('node:fs');
    const fs = await import('node:fs');
    /* The author folder lists a series that is gone by the time it is listed. */
    vi.mocked(fs.readdirSync).mockImplementation(((p: string, o: never) => {
      const names = real.readdirSync(p, o) as unknown[];
      if (resolve(String(p)) === resolve(join(root, 'books', 'Author'))) {
        rmSync(join(root, 'books', 'Author', 'Series'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
      return names;
    }) as unknown as typeof fs.readdirSync);
    try {
      expect(await namedQwenVoices()).toBeNull();
    } finally {
      vi.mocked(fs.readdirSync).mockImplementation(real.readdirSync);
    }
    rmSync(join(root, 'books'), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    expect(await namedQwenVoices()).toEqual(new Set());
    reset();
  });
  /* #6862 -- the startup sweep deletes the emotion files this set does not name. */
  it('names the voices a Re-parse left waiting when their file is hidden for one look', async () => {
    reset();
    const dir = book('One', ONE_ID, []);
    rmSync(join(dir, '.audiobook', 'cast.json'));
    const state = join(dir, '.audiobook', 'state.json');
    writeFileSync(state, readFileSync(state, 'utf8').replace('"castConfirmed":true', '"castConfirmed":false'));
    const waiting = join(dir, '.audiobook', 'cast-reuse-carryover.json');
    writeFileSync(waiting, JSON.stringify({ characters: [{ id: 'c', voiceUuid: U, ...angry('x') }] }));
    const real = await vi.importActual<typeof import('./state-io.js')>('./state-io.js');
    const { readJson } = await import('./state-io.js');
    let looks = 0;
    vi.mocked(readJson).mockImplementation(async (p) => (p === waiting && ++looks === 1 ? null : real.readJson(p)));
    try {
      expect(await names()).toContain(`qwen-${U}__angry`);
      expect(looks).toBe(2);
    } finally {
      vi.mocked(readJson).mockImplementation(real.readJson);
    }
  });
  it('is null when a book cannot be read', async () => {
    reset();
    const dir = book('One', ONE_ID, [{ id: 'c', voiceId: 'v', voiceUuid: U }]);
    expect(await names()).toEqual([`qwen-${U}`]);
    tornCast(dir);
    expect(await namedQwenVoices()).toBeNull();
  });
});

/* #5426 — a book folder moved while the voice walks run. A move is not an
   unlistable folder: the walk listed the series, then the book is gone (renamed)
   or sits where the walk will never look, and it would drop out as "no such
   book". scanVoiceHolders (decides a separation / link) refuses; namedQwenVoices
   (decides a delete) is null; legacyKeyHolderBookIds (planning) stays lenient. */
/* #6665 -- the books are read together; the answer is still in listing order. */
describe('the order of the other books (#6665)', () => {
  it('follows the library listing', async () => {
    reset();
    const self = book('Self', 'self-id', [{ id: 'c', voiceId: 'v' }]);
    for (const [title, id] of [['One', ONE_ID], ['Two', TWO_ID], ['Three', THREE_ID]])
      book(title, id, [{ id: 'c', voiceId: 'v' }]);
    /* Listed by folder name: One, Three, Two. */
    expect(await legacyKeyHolderBookIds(self, 'v')).toEqual([ONE_ID, THREE_ID, TWO_ID]);
  });
});

describe('a book moved during the walk (#5426)', () => {
  /* After the walk lists `listedDir`, run `fn` once (a rename of a book folder). */
  async function afterListing(listedDir: string, fn: () => void) {
    const fs = await import('node:fs');
    const real = await vi.importActual<typeof import('node:fs')>('node:fs');
    let fired = false;
    vi.mocked(fs.readdirSync).mockImplementation(((p: string, o: never) => {
      const names = real.readdirSync(p, o);
      if (resolve(String(p)) === resolve(listedDir) && !fired) {
        fired = true;
        fn();
      }
      return names;
    }) as unknown as typeof fs.readdirSync);
    return {
      undo: () => vi.mocked(fs.readdirSync).mockImplementation(real.readdirSync),
      fired: () => fired,
    };
  }
  const seriesDir = () => join(root, 'books', 'Author', 'Series');

  it('a book renamed between the series listing and its read: scan refuses, namedQwenVoices is null, both work after', async () => {
    reset();
    const one = book('One', ONE_ID, [{ id: 'c', voiceUuid: U }]);
    const two = book('Two', TWO_ID, [{ id: 'c', voiceUuid: U }]);
    const moved = join(seriesDir(), 'Two-moved');
    const { undo, fired } = await afterListing(seriesDir(), () => renameSync(two, moved));
    try {
      const err = await scan(one, { id: 'c' }, holdsUuid(U)).catch((e: unknown) => e);
      expect(fired()).toBe(true);
      expect(err).toBeInstanceOf(ScanBlindError);
    } finally {
      undo();
    }
    renameSync(moved, two);
    const { undo: undo2, fired: fired2 } = await afterListing(seriesDir(), () => renameSync(two, moved));
    try {
      expect(await namedQwenVoices()).toBeNull();
      expect(fired2()).toBe(true);
    } finally {
      undo2();
    }
    renameSync(moved, two);
    expect((await scan(one, { id: 'c' }, holdsUuid(U))).heldElsewhere).toBe(true);
    expect(await namedQwenVoices()).toContain(`qwen-${U}`);
  });

  it('legacyKeyHolderBookIds stays lenient for a renamed book: it returns without throwing', async () => {
    reset();
    const one = book('One', ONE_ID, [{ id: 'c', voiceId: 'v' }]);
    const two = book('Two', TWO_ID, [{ id: 'c', voiceId: 'v' }]);
    const { undo, fired } = await afterListing(seriesDir(), () => renameSync(two, join(seriesDir(), 'Two-moved')));
    try {
      expect(await legacyKeyHolderBookIds(one, 'v')).toEqual([]);
      expect(fired()).toBe(true);
    } finally {
      undo();
    }
  });

  it('a move in flight as the walk starts, or begun during it, refuses scan and nulls namedQwenVoices', async () => {
    reset();
    const one = book('One', ONE_ID, [{ id: 'c', voiceUuid: U }]);
    book('Two', TWO_ID, [{ id: 'c', voiceUuid: U }]);
    const lock = await import('./book-op-lock.js');
    const actual = await vi.importActual<typeof import('./book-op-lock.js')>('./book-op-lock.js');
    const state = vi.mocked(lock.bookMoveState);
    try {
      state.mockImplementation(() => ({ epoch: 0, inFlight: 1 }));
      await expect(scan(one, { id: 'c' }, holdsUuid(U))).rejects.toBeInstanceOf(ScanBlindError);
      expect(await namedQwenVoices()).toBeNull();
      let epoch = 0;
      state.mockImplementation(() => ({ epoch: epoch++, inFlight: 0 }));
      await expect(scan(one, { id: 'c' }, holdsUuid(U))).rejects.toBeInstanceOf(ScanBlindError);
      epoch = 0;
      expect(await namedQwenVoices()).toBeNull();
    } finally {
      state.mockImplementation(actual.bookMoveState);
    }
    expect((await scan(one, { id: 'c' }, holdsUuid(U))).heldElsewhere).toBe(true);
    expect(await namedQwenVoices()).toContain(`qwen-${U}`);
  });
});

describe('voiceFileRenderedOutside and a book that waits to be analysed again (#6836)', () => {
  async function outside(waitingRow: object) {
    const { voiceFileRenderedOutside } = await import('./voice-uuid-fork.js');
    const { castReuseCarryoverJsonPath } = await import('./paths.js');
    reset();
    const rows = [{ id: 'c', voiceUuid: U }];
    const one = book('One', ONE_ID, rows);
    const two = book('Two', TWO_ID, [waitingRow]);
    renameSync(join(two, '.audiobook', 'cast.json'), castReuseCarryoverJsonPath(two));
    return voiceFileRenderedOutside(one, rows, rows[0], new Map([[ONE_ID, ['c']]]));
  }

  it('counts a row there on the file', async () => {
    expect(await outside({ id: 'x', voiceUuid: U })).toBe(true);
  });

  it('counts a row there that follows a written row as that character', async () => {
    expect(await outside({ id: 'c', voiceUuid: U, matchedFrom: { bookId: ONE_ID, characterId: 'c' } })).toBe(false);
  });
});
